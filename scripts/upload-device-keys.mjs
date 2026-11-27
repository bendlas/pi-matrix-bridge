#!/usr/bin/env node
// Re-advertise the bridge device's own identity keys to the homeserver.
//
// The Rust crypto machine uploads device keys once, when it creates its account.
// If the server loses them — device deleted and re-minted with the same id, an
// admin cleanup, a 400 back when the account was rejected — the machine keeps
// replenishing one-time keys but never re-uploads its device keys, so the device
// has encryption keys nobody can see. Element then says:
//
//   "This device doesn't support encryption and thus can't be verified."
//
// This script signs the identity already present in the crypto snapshot with the
// snapshot's own Ed25519 key and uploads it. Only public keys and a signature are
// sent or printed; the private keys never leave the process. Idempotent: if the
// server already holds the same identity nothing changes.
//
// Usage: node scripts/upload-device-keys.mjs [--dry-run] [--snapshot PATH]
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const snapshotArg = args.indexOf("--snapshot");
const snapshotPath =
  snapshotArg === -1
    ? path.join(os.homedir(), ".pi", "matrix-bridge-crypto.json")
    : args[snapshotArg + 1];

const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".pi", "matrix-bridge.json"), "utf8"));
const homeserverUrl = String(config.matrix.homeserverUrl).replace(/\/$/, "");
const accessToken = config.matrix.accessToken;

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

if (!fs.existsSync(snapshotPath)) fail(`no crypto snapshot at ${snapshotPath} — connect the bridge first`);

const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
const core = snapshot.databases?.find((db) => db.stores?.some((s) => s.name === "core"))
  ?.stores.find((s) => s.name === "core");
const record = core?.records?.find((r) => JSON.stringify(r.key) === '"account"');
if (!record) fail(`snapshot ${snapshotPath} has no crypto account record`);
const account = JSON.parse(Buffer.from(record.value.v ?? record.value, "base64").toString("utf8"));
const pickle = account.pickle;
if (!pickle?.signing_key?.Normal || !pickle?.diffie_hellman_key) {
  fail("snapshot account does not look like a vodozemac pickle (signing_key / diffie_hellman_key)");
}

// Matrix keys are base64 *without* padding. Sending the padded form looks
// identical to a human and to a decoder, but breaks every string comparison
// (Element included), so the device appears to have a different key.
const unpadded = (buffer) => Buffer.from(buffer).toString("base64").replace(/=+$/, "");

const user = account.user_id;
const device = account.device_id;

// vodozemac stores raw 32-byte keys; wrap them into PKCS#8 so node can use them.
const ed25519 = crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(pickle.signing_key.Normal)]),
  format: "der",
  type: "pkcs8",
});
const ed25519Public = unpadded(
  crypto.createPublicKey(ed25519).export({ format: "der", type: "spki" }).subarray(-32),
);
const curve25519 = crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(pickle.diffie_hellman_key)]),
  format: "der",
  type: "pkcs8",
});
const curve25519Public = unpadded(
  crypto.createPublicKey(curve25519).export({ format: "der", type: "spki" }).subarray(-32),
);

// Canonical JSON as defined by the Matrix spec: sorted keys, no whitespace.
const canonical = (value) =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
          .join(",")}}`
      : JSON.stringify(value);

const deviceKeys = {
  algorithms: ["m.olm.v1.curve25519-aes-sha2", "m.megolm.v1.aes-sha2"],
  device_id: device,
  keys: { [`curve25519:${device}`]: curve25519Public, [`ed25519:${device}`]: ed25519Public },
  user_id: user,
};
const signature = unpadded(
  crypto.sign(null, Buffer.from(canonical(deviceKeys), "utf8"), ed25519),
);
const payload = {
  device_keys: {
    ...deviceKeys,
    signatures: { [user]: { [`ed25519:${device}`]: signature } },
  },
};

async function api(method, endpoint, body) {
  const response = await fetch(homeserverUrl + endpoint, {
    method,
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json };
}

const who = await api("GET", "/_matrix/client/v3/account/whoami");
if (who.status !== 200) fail(`token rejected: ${who.json.errcode} ${who.json.error}`);
if (who.json.device_id !== device) {
  fail(`token belongs to device ${who.json.device_id}, snapshot to ${device} — fix the config or the snapshot`);
}

console.log(`account ${user}, device ${device}`);
console.log(`  snapshot identity: ed25519 ${ed25519Public} curve25519 ${curve25519Public}`);

const query = await api("POST", "/_matrix/client/v3/keys/query", { device_keys: { [user]: [] } });
const published = query.json.device_keys?.[user]?.[device]?.keys?.[`ed25519:${device}`];
console.log(`  server identity  : ${published ? `ed25519 ${published}` : "none published"}`);

if (published === ed25519Public) {
  console.log("✔ nothing to do: the server already holds this exact identity");
  process.exit(0);
}
if (published) {
  console.log("  the server holds a *different* identity for this device — uploading ours replaces it");
}
if (dryRun) {
  console.log("(dry run: not uploading)");
  process.exit(0);
}

const upload = await api("POST", "/_matrix/client/v3/keys/upload", payload);
if (upload.status !== 200) {
  fail(`upload failed: HTTP ${upload.status} ${upload.json.errcode ?? ""} ${upload.json.error ?? ""}`);
}
console.log(`✔ uploaded: HTTP ${upload.status}`);

const after = await api("POST", "/_matrix/client/v3/keys/query", { device_keys: { [user]: [] } });
const now = after.json.device_keys?.[user]?.[device];
console.log(
  now
    ? `✔ server now publishes device ${device} (algorithms: ${now.algorithms?.join(", ")}, keys: ${Object.keys(now.keys).join(", ")})`
    : "✖ upload reported success but the device still has no keys — check the homeserver",
);
if (now?.algorithms?.includes("m.megolm.v1.aes-sha2")) {
  console.log("  Element should now offer verification for this device (reload the bridge to pick up the new state)");
}
