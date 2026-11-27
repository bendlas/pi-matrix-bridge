/**
 * Crypto health checks.
 *
 * Background: for 17 days the bridge could not publish one-time keys at all —
 * the device id had been reused by a new Olm account, so every upload hit
 * "One time key … already exists" — and nothing on our side noticed. The bridge
 * kept syncing and snapshotting, so the log looked healthy while nobody could
 * establish an Olm session with it. These checks make that state loud.
 */
/**
 * Matrix keys are base64 without padding, but not every producer agrees (the SDK
 * omits it, naive encoders add it). Compare the decoded bytes: two spellings of
 * the same key are the same key, and a padding difference is not an identity
 * mismatch.
 */
export function sameKey(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const normalize = (value: string) => value.trim().replace(/=+$/, "");
  return normalize(a) === normalize(b);
}

export interface OwnDeviceKeys {
  ed25519?: string;
  curve25519?: string;
}

export interface CryptoHealthInput {
  /** Our own device keys as the local crypto store knows them. */
  local: OwnDeviceKeys;
  /** The same device's keys as the server reports them (undefined if absent). */
  server: OwnDeviceKeys | undefined;
  /** One-time keys the server holds for this device. */
  oneTimeKeyCount: number;
}

export type CryptoHealthProblem =
  | { kind: "device-keys-missing"; detail: string }
  | { kind: "identity-mismatch"; detail: string }
  | { kind: "no-one-time-keys"; detail: string };

/**
 * Judge a device's E2EE health.
 *
 * A missing or mismatched identity key means peers encrypt to keys we cannot
 * use. Zero one-time keys means peers cannot start an Olm session with us at
 * all — the state that produced the upload spam.
 */
export function assessCryptoHealth(input: CryptoHealthInput): CryptoHealthProblem | null {
  const { local, server, oneTimeKeyCount } = input;

  if (!server) {
    return {
      kind: "device-keys-missing",
      detail: "the server has no device keys for this device (upload is failing)",
    };
  }
  if (local.ed25519 && server.ed25519 && !sameKey(local.ed25519, server.ed25519)) {
    return {
      kind: "identity-mismatch",
      detail:
        `local identity ${local.ed25519} ≠ server ${server.ed25519} ` +
        "(peers encrypt to a key we cannot decrypt)",
    };
  }
  if (local.curve25519 && server.curve25519 && !sameKey(local.curve25519, server.curve25519)) {
    return {
      kind: "identity-mismatch",
      detail: `local curve25519 ${local.curve25519} ≠ server ${server.curve25519}`,
    };
  }
  if (oneTimeKeyCount === 0) {
    return {
      kind: "no-one-time-keys",
      detail: "no one-time keys published — peers cannot establish an Olm session",
    };
  }
  return null;
}

/** One-line health summary for the verification log. */
export function formatCryptoHealth(
  oneTimeKeyCount: number,
  problem: CryptoHealthProblem | null
): string {
  if (!problem) return `crypto health ok (one-time keys on server: ${oneTimeKeyCount})`;
  return `crypto health ⚠ ${problem.kind}: ${problem.detail}`;
}
