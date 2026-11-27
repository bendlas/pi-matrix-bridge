import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CRYPTO_DB_PREFIX, deleteCryptoDatabases, restoreCryptoStore } from "./crypto-store.js";

describe('deleteCryptoDatabases', () => {
  it('removes our databases and leaves foreign ones alone', async () => {
    const ours = `${CRYPTO_DB_PREFIX}::matrix-sdk-crypto`;
    const foreign = 'someone-else';
    for (const name of [ours, foreign]) {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore('core');
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error);
      });
    }
    const dropped = await deleteCryptoDatabases();
    expect(dropped).toContain(ours);
    const remaining = (await indexedDB.databases()).map((d) => d.name);
    expect(remaining).toContain(foreign);
    expect(remaining).not.toContain(ours);
  });
});

describe('snapshot device binding', () => {
  it('refuses a snapshot written by another device instead of restoring it', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    const store = { name: 'core', keyPath: 'key', autoIncrement: false, indexes: [], records: [] };
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        deviceId: 'CONTOXFROGBOT',
        databases: [{ name: `${CRYPTO_DB_PREFIX}::matrix-sdk-crypto`, version: 1, stores: [store] }],
      })
    );
    const skips: string[] = [];
    const restored = await restoreCryptoStore(file, {
      deviceId: 'CONTOXFROGBOT-2',
      onSkip: (reason) => skips.push(reason),
    });
    expect(restored).toBe(false);
    expect(skips[0]).toContain('CONTOXFROGBOT-2');
    fs.rmSync(file, { force: true });
  });

  it('accepts a snapshot for the expected device', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        deviceId: 'CONTOXFROGBOT',
        databases: [],
      })
    );
    expect(await restoreCryptoStore(file, { deviceId: 'CONTOXFROGBOT' })).toBe(true);
    fs.rmSync(file, { force: true });
  });

  it('refuses a snapshot whose identity the server no longer holds (deleted + re-created device)', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        deviceId: 'CONTOXFROGBOT',
        ed25519: 'OLDIDENTITYOLDIDENTITYOLDIDENTITYOLDIDENTITY',
        databases: [],
      })
    );
    const skips: string[] = [];
    const restored = await restoreCryptoStore(file, {
      deviceId: 'CONTOXFROGBOT', // same device id, new device
      ed25519: undefined,
      onSkip: (reason) => skips.push(reason),
    });
    expect(restored).toBe(false);
    expect(skips[0]).toContain('OLDIDENTITYOLDIDENTITY');
    fs.rmSync(file, { force: true });
  });

  it('refuses a snapshot written under the same device id but a different identity', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        deviceId: 'CONTOXFROGBOT',
        ed25519: 'OLDIDENTITY',
        databases: [],
      })
    );
    expect(
      await restoreCryptoStore(file, { deviceId: 'CONTOXFROGBOT', ed25519: 'NEWIDENTITY' })
    ).toBe(false);
    fs.rmSync(file, { force: true });
  });

  it('restores when the snapshot identity matches the server', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        createdAt: new Date().toISOString(),
        deviceId: 'CONTOXFROGBOT',
        ed25519: 'SAME',
        databases: [],
      })
    );
    expect(await restoreCryptoStore(file, { deviceId: 'CONTOXFROGBOT', ed25519: 'SAME' })).toBe(true);
    fs.rmSync(file, { force: true });
  });

  it('still restores a legacy snapshot that carries no device id', async () => {
    const file = path.join(os.tmpdir(), `crypto-snap-${process.pid}-${Math.random()}.json`);
    fs.writeFileSync(file, JSON.stringify({ version: 1, createdAt: new Date().toISOString(), databases: [] }));
    expect(await restoreCryptoStore(file, { deviceId: 'anything' })).toBe(true);
    fs.rmSync(file, { force: true });
  });
});
