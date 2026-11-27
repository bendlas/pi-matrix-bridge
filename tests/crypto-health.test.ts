import { describe, expect, it } from 'vitest';
import { assessCryptoHealth, formatCryptoHealth, sameKey } from '../src/crypto-health.js';

const local = { ed25519: 'LOCALKEYLOCALKEYLOCALKEYLOCALKEYLOCALKEY000', curve25519: 'LOCALCURVE' };

describe('assessCryptoHealth', () => {
  it('is healthy when keys agree and one-time keys exist', () => {
    expect(
      assessCryptoHealth({ local, server: { ...local }, oneTimeKeyCount: 48 })
    ).toBeNull();
  });

  it('reports a device whose keys the server never received', () => {
    const problem = assessCryptoHealth({ local, server: undefined, oneTimeKeyCount: 0 });
    expect(problem?.kind).toBe('device-keys-missing');
  });

  it('reports an identity that differs from the server (the reused-device-id failure)', () => {
    const problem = assessCryptoHealth({
      local,
      server: { ed25519: 'SERVERKEYSERVERKEYSERVERKEYSERVERKEY000000', curve25519: 'LOCALCURVE' },
      oneTimeKeyCount: 49,
    });
    expect(problem?.kind).toBe('identity-mismatch');
    // The detail names both ends, otherwise the log cannot be acted on.
    expect(problem?.detail).toContain('LOCALKEYLOCA');
    expect(problem?.detail).toContain('SERVERKEYSER');
  });

  it('reports a curve25519 mismatch even when ed25519 agrees', () => {
    const problem = assessCryptoHealth({
      local,
      server: { ed25519: local.ed25519, curve25519: 'OTHERCURVE' },
      oneTimeKeyCount: 10,
    });
    expect(problem?.kind).toBe('identity-mismatch');
  });

  it('reports zero one-time keys, which is what makes Olm sessions impossible', () => {
    const problem = assessCryptoHealth({ local, server: { ...local }, oneTimeKeyCount: 0 });
    expect(problem?.kind).toBe('no-one-time-keys');
  });
});

describe('formatCryptoHealth', () => {
  it('summarises a healthy device in one line', () => {
    expect(formatCryptoHealth(48, null)).toBe('crypto health ok (one-time keys on server: 48)');
  });

  it('leads with a warning marker when unhealthy', () => {
    const line = formatCryptoHealth(0, { kind: 'no-one-time-keys', detail: 'nothing published' });
    expect(line).toContain('⚠');
    expect(line).toContain('no-one-time-keys');
  });
});

describe('sameKey', () => {
  it('treats padded and unpadded spellings of a key as equal', () => {
    expect(sameKey('bWGV+XwJ9cY5nZ66x/Zw9g4ggTUa1nP4erU3yuGdhx4', 'bWGV+XwJ9cY5nZ66x/Zw9g4ggTUa1nP4erU3yuGdhx4=')).toBe(true);
    expect(sameKey('AQK6E/vOOIqn2R2QSYr6JduJ5cm8pN3gdFfgHCt1/6A', 'AQK6E/vOOIqn2R2QSYr6JduJ5cm8pN3gdFfgHCt1/6A=')).toBe(true);
  });

  it('still separates genuinely different keys', () => {
    expect(sameKey('AAAA', 'BBBB')).toBe(false);
    expect(sameKey(undefined, 'BBBB')).toBe(false);
  });
});

describe('assessCryptoHealth with real-world key spelling', () => {
  const key = 'bWGV+XwJ9cY5nZ66x/Zw9g4ggTUa1nP4erU3yuGdhx4';
  it('does not report a mismatch for a padding difference alone', () => {
    expect(
      assessCryptoHealth({
        local: { ed25519: 'AQK6E/vOOIqn2R2QSYr6JduJ5cm8pN3gdFfgHCt1/6A', curve25519: key },
        server: { ed25519: 'AQK6E/vOOIqn2R2QSYr6JduJ5cm8pN3gdFfgHCt1/6A=', curve25519: `${key}=` },
        oneTimeKeyCount: 100,
      })
    ).toBeNull();
  });
});
