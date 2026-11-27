#!/usr/bin/env bash
# Local half of a Matrix bridge device rebuild.
#
# The device itself is deleted and re-minted by you (MAS / Element), because that
# is where authentication lives. This script then:
#   1. takes the access token without echoing it,
#   2. refuses a token whose device id is not the one we expect,
#   3. checks the server holds no one-time keys for that device — the whole point
#      of deleting it first, since one-time-key ids are a counter from 0 and one
#      leftover key makes every upload fail with "already exists" forever,
#   4. writes the token into the 0600 config and enables autoConnect,
#   5. moves the dead crypto store aside (its keys belonged to the deleted device).
#
# Usage:
#   scripts/rebuild-device.sh [--device CONTOXFROGBOT] [--drain] [--keep-store]
#
#   --device ID    device id the new token must belong to (default CONTOXFROGBOT)
#   --drain        claim leftover one-time keys instead of refusing to continue
#   --keep-store   do not move the old crypto store aside
#
# The token may also be supplied as MATRIX_ACCESS_TOKEN (no prompt).
set -euo pipefail

CONFIG="${HOME}/.pi/matrix-bridge.json"
SNAP="${HOME}/.pi/matrix-bridge-crypto.json"
STORE="${HOME}/.pi/matrix-bridge-crypto"
LOCK="${HOME}/.pi/matrix-bridge.lock"
REPORT=$(mktemp "${TMPDIR:-/tmp}/matrix-bridge-rebuild.XXXXXX.json")
trap 'rm -f "$REPORT"' EXIT

DEVICE="CONTOXFROGBOT"
DRAIN=0
KEEP_STORE=0

die()  { printf '\n✖ %s\n' "$*" >&2; exit 1; }
step() { printf '\n▸ %s\n' "$*"; }
ok()   { printf '  ✔ %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --device) DEVICE="${2:?--device needs a value}"; shift 2 ;;
    --drain) DRAIN=1; shift ;;
    --keep-store) KEEP_STORE=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -f "$CONFIG" ]] || die "no config at $CONFIG — create it with {\"matrix\":{\"homeserverUrl\":\"…\"}} first"
HS=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["matrix"]["homeserverUrl"].rstrip("/"))' "$CONFIG")

step "homeserver: $HS"
step "expected device: $DEVICE"

if [[ -n "${MATRIX_ACCESS_TOKEN:-}" ]]; then
  TOKEN="$MATRIX_ACCESS_TOKEN"
  ok "token taken from MATRIX_ACCESS_TOKEN"
else
  printf '  Paste the new access token (input hidden): '
  IFS= read -r -s TOKEN
  printf '\n'
fi
[[ -n "$TOKEN" ]] || die "no token supplied"

# The token travels in the environment only, so it never appears in a command
# line (visible to ps) nor in any output this script prints.
export MTOKEN="$TOKEN" MHS="$HS" MDEVICE="$DEVICE" MREPORT="$REPORT" MDRAIN="$DRAIN"

step "checking token and server-side key state"
python3 - <<'PY'
import json, os, sys, time, urllib.error, urllib.request

HS, TOK, DEV = os.environ["MHS"], os.environ["MTOKEN"], os.environ["MDEVICE"]
DRAIN = os.environ["MDRAIN"] == "1"

def call(path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        HS + path, data=data, method="POST" if body is not None else "GET",
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOK})
    try:
        with urllib.request.urlopen(req) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as err:
        try:
            return json.load(err)
        except Exception:
            return {"errcode": "HTTP%d" % err.code, "error": str(err)}

who = call("/_matrix/client/v3/account/whoami")
if who.get("errcode"):
    sys.exit("✖ token rejected: %s %s\n  (a deleted device's token dies with it; mint a fresh one)"
             % (who.get("errcode"), who.get("error")))
user_id, got = who["user_id"], who.get("device_id")
print("  account: %s" % user_id)
print("  device : %s" % got)
if got != DEV:
    sys.exit("✖ token belongs to device %r, expected %r\n"
             "  mint a token for %r, or rerun with --device %r" % (got, DEV, DEV, got))

def key_count():
    counts = call("/_matrix/client/v3/keys/upload", {}).get("one_time_key_counts", {})
    return counts.get("signed_curve25519", 0)

stale = key_count()
print("  one-time keys on server for this device: %d" % stale)

if stale and not DRAIN:
    sys.exit("✖ this device id still owns %d one-time key(s).\n"
             "  Either the old device was not deleted (its keys live on), or the\n"
             "  deletion happened but keys were re-uploaded since. Reusing the id now\n"
             "  reproduces the 'already exists' loop. Delete the device so the keys go\n"
             "  with it, or rerun with --drain to claim them as this account." % stale)

claimed = 0
while stale and claimed < 200:
    call("/_matrix/client/v3/keys/claim",
         {"one_time_keys": {user_id: {DEV: "signed_curve25519"}}})
    claimed += 1
    time.sleep(0.15)
    stale = key_count()

if claimed:
    print("  claimed %d key(s); server now reports %d" % (claimed, stale))
if stale:
    sys.exit("✖ still %d key(s) after %d claims — refusing to continue" % (stale, claimed))

json.dump({"user_id": user_id, "device_id": got, "stale": stale, "claimed": claimed},
          open(os.environ["MREPORT"], "w"))
PY
ok "token verified for device $DEVICE, no stale one-time keys"

step "writing $CONFIG (mode 0600, autoConnect on)"
MTOK="$TOKEN" python3 - "$CONFIG" <<'PY'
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
ok "token stored, autoConnect on"

if [[ $KEEP_STORE -eq 1 ]]; then
  step "keeping the old crypto store (--keep-store)"
else
  step "retiring the dead crypto store (its keys belonged to the deleted device)"
  STAMP=$(date +%Y%m%d-%H%M%S)
  for p in "$SNAP" "$STORE" "$LOCK"; do
    [[ -e "$p" ]] || continue
    mv "$p" "$p.broken-$STAMP"
    ok "$p -> $p.broken-$STAMP"
  done
fi

step "summary"
python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print("  account %s, device %s, stale keys %d (claimed %d)" % (d["user_id"], d["device_id"], d["stale"], d["claimed"]))' "$REPORT"

cat <<'MSG'

✔ Local half done. Next:
  1. reload pi (browser /reload)
  2. expect in ~/.pi/matrix-bridge-verify.log:
       connect: crypto store starting empty
       connect: client created … device=CONTOXFROGBOT
       crypto health ok (one-time keys on server: N)     ← N climbs to ~50
       disconnect: matrix client stopped                 ← only for a superseded client
  3. re-verify the device from Element (emoji comparison), then send a message
     and confirm the bridge answers with no "decryption failed" in the log.
MSG
