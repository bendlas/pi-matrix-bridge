#!/usr/bin/env bash
# Rebuild the Matrix bridge device from scratch.
#
# Why: one-time-key ids come from a counter starting at 0. Reusing a device id
# with a fresh crypto store therefore collides with the retired identity's keys
# forever ("400 One time key … already exists"), and peers encrypt to keys the
# new account cannot use. A new device id gives a clean key-id space.
#
# The access token is never printed: it goes straight from the login response
# into the 0600 config file, and the old token is revoked by deleting its device.
#
# Usage: scripts/rebuild-device.sh [new-device-id] [old-device-id]
set -euo pipefail

CONFIG="${HOME}/.pi/matrix-bridge.json"
SNAP="${HOME}/.pi/matrix-bridge-crypto.json"
STORE="${HOME}/.pi/matrix-bridge-crypto"
LOCK="${HOME}/.pi/matrix-bridge.lock"

NEW_DEVICE="${1:-CONTOXFROGBOT-2}"
OLD_DEVICE="${2:-CONTOXFROGBOT}"
FROM_FILE="/tmp/matrix-bridge-login.$$.json"
trap 'rm -f "$FROM_FILE"' EXIT

die() { printf '✖ %s\n' "$*" >&2; exit 1; }
step() { printf '\n▸ %s\n' "$*"; }

[[ -f "$CONFIG" ]] || die "no config at $CONFIG"

HS=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["matrix"]["homeserverUrl"].rstrip("/"))' "$CONFIG")
OLD_TOKEN=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["matrix"]["accessToken"])' "$CONFIG")

step "homeserver $HS"
WHO=$(curl -fsS -H "Authorization: Bearer ${OLD_TOKEN}" "$HS/_matrix/client/v3/account/whoami") \
  || die "current token is not usable; log in manually, set matrix.accessToken in $CONFIG, then rerun"
USER_ID=$(python3 -c 'import json,sys;print(json.load(sys.stdin)["user_id"])' <<<"$WHO")
printf '  account %s\n' "$USER_ID"

step "new device $NEW_DEVICE (old: $OLD_DEVICE)"
printf '  Matrix password for %s: ' "$USER_ID"
IFS= read -r -s PW
printf '\n'
[[ -n "$PW" ]] || die "empty password"

# Login creates the device and puts the token only into this file (mode 600).
umask 077
MPW="$PW" MUSR="$USER_ID" MDEV="$NEW_DEVICE" MHS="$HS" python3 - "$FROM_FILE" <<'PY'
import json, os, sys, urllib.request

body = json.dumps({
    "type": "m.login.password",
    "identifier": {"type": "m.id.user", "user": os.environ["MUSR"].split(":")[0].lstrip("@")},
    "password": os.environ["MPW"],
    "device_id": os.environ["MDEV"],
    "initial_device_display_name": "pi matrix bridge",
}).encode()
req = urllib.request.Request(os.environ["MHS"] + "/_matrix/client/v3/login", data=body,
                             headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req) as resp:
    data = json.load(resp)
with open(sys.argv[1], "w") as fh:
    os.fchmod(fh.fileno(), 0o600)
    json.dump(data, fh)
PY
NEW_TOKEN=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["access_token"])' "$FROM_FILE")
GOT_DEVICE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["device_id"])' "$FROM_FILE")
[[ "$GOT_DEVICE" == "$NEW_DEVICE" ]] || die "server assigned device '$GOT_DEVICE', wanted '$NEW_DEVICE'"
printf '  logged in as device %s\n' "$GOT_DEVICE"

step "writing $CONFIG"
MTOK="$NEW_TOKEN" python3 - "$CONFIG" <<'PY'
import json, os, sys, tempfile

path = sys.argv[1]
cfg = json.load(open(path))
cfg.setdefault("matrix", {})["accessToken"] = os.environ["MTOK"]
cfg["autoConnect"] = True
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
with os.fdopen(fd, "w") as fh:
    os.fchmod(fh.fileno(), 0o600)
    json.dump(cfg, fh, indent=2)
    fh.write("\n")
os.replace(tmp, path)
PY
chmod 600 "$CONFIG"
printf '  token stored (0600), autoConnect on\n'

step "deleting old device $OLD_DEVICE (this revokes the leaked token)"
MTOK="$NEW_TOKEN" MPW="$PW" MDEV="$OLD_DEVICE" MHS="$HS" MUSR="$USER_ID" python3 - <<'PY'
import json, os, sys, urllib.error, urllib.request

HS, TOK, DEV, PW = os.environ["MHS"], os.environ["MTOK"], os.environ["MDEV"], os.environ["MPW"]
LOCALPART = os.environ["MUSR"].split(":")[0].lstrip("@")
URL = HS + "/_matrix/client/v3/delete_devices"

def post(payload):
    req = urllib.request.Request(URL, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer " + TOK})
    try:
        with urllib.request.urlopen(req) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as err:
        return json.load(err)

result = post({"devices": [DEV]})
session = result.get("session")
if session is None:
    print("  deleted")
else:
    result = post({"devices": [DEV], "auth": {
        "type": "m.login.password",
        "identifier": {"type": "m.id.user", "user": LOCALPART},
        "password": PW,
        "session": session,
    }})
    if result.get("errcode"):
        sys.exit("✖ delete failed: %s %s" % (result.get("errcode"), result.get("error")))
    print("  deleted")
PY

step "retiring the old crypto store (identities' keys are unusable)"
STAMP=$(date +%Y%m%d-%H%M%S)
for p in "$SNAP" "$STORE" "$LOCK"; do
  [[ -e "$p" ]] || continue
  mv "$p" "$p.broken-$STAMP"
  printf '  %s -> %s.broken-%s\n' "$p" "$p" "$STAMP"
done

step "new token's device"
curl -fsS -H "Authorization: Bearer ${NEW_TOKEN}" "$HS/_matrix/client/v3/account/whoami" \
  | python3 -c 'import json,sys;d=json.load(sys.stdin);print("  %s device=%s" % (d["user_id"], d.get("device_id")))'

printf '\n✔ device rebuilt. Now reload pi (browser /reload, or /matrix-bridge connect in the TUI).\n'
printf '  Then verify the new session from Element: send /verify auto on in the chat, then verify\n'
printf '  the "pi matrix bridge" session with the emoji comparison.\n'
