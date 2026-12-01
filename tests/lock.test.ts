import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const S1 = '/sessions/2026-01-01_aaa.jsonl';
const S2 = '/sessions/2026-01-02_bbb.jsonl';

describe('lock', () => {
  let tmpDir: string;
  const g = global as any;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'matrix-bridge-lock-'));
    delete g.__matrixBridgeInstanceId;
    delete g.__matrixBridgeConnected;
    delete g.__matrixBridgeOwner;
    vi.resetModules();
  });

  afterEach(() => {
    delete g.__matrixBridgeConnected;
    delete g.__matrixBridgeOwner;
    delete g.__matrixBridgeInstanceId;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function importLock(lockDir: string) {
    vi.doMock('os', async () => {
      const actual = await vi.importActual<typeof import('os')>('os');
      return { ...actual, homedir: () => lockDir };
    });
    return await import('../src/lock');
  }

  const lockPath = () => join(tmpDir, '.pi', 'matrix-bridge.lock');

  it('acquires lock and writes the owner to the lock file', async () => {
    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(g.__matrixBridgeConnected).toBe(true);

    const state = JSON.parse(readFileSync(lockPath(), 'utf-8'));
    expect(state.pid).toBe(process.pid);
    expect(state.owner).toBe(S1);
  });

  it('is idempotent for the same owner', async () => {
    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(g.__matrixBridgeOwner).toBe(S1);
  });

  it('lets the same session re-acquire from a fresh module (e.g. /reload)', async () => {
    const first = await importLock(tmpDir);
    first.acquireLock({ owner: S1 });

    vi.resetModules();
    const second = await importLock(tmpDir);
    expect(second.acquireLock({ owner: S1 })).toBe(true);
  });

  it('blocks a second pi session in the same process (layer 1)', async () => {
    const first = await importLock(tmpDir);
    expect(first.acquireLock({ owner: S1 })).toBe(true);

    // Fresh module = a different extension instance, as in another pi session.
    vi.resetModules();
    const second = await importLock(tmpDir);
    expect(second.acquireLock({ owner: S2 })).toBe(false);
    expect(g.__matrixBridgeOwner).toBe(S1);
  });

  it('takes over from another session in the same process with force', async () => {
    const first = await importLock(tmpDir);
    first.acquireLock({ owner: S1 });

    vi.resetModules();
    const second = await importLock(tmpDir);
    expect(second.acquireLock({ owner: S2, force: true })).toBe(true);
    expect(g.__matrixBridgeOwner).toBe(S2);
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).owner).toBe(S2);
  });

  it('release clears state and removes the lock file', async () => {
    const { acquireLock, releaseLock } = await importLock(tmpDir);
    acquireLock({ owner: S1 });

    releaseLock(S1);
    expect(g.__matrixBridgeConnected).toBe(false);
    expect(g.__matrixBridgeOwner).toBeUndefined();
    expect(existsSync(lockPath())).toBe(false);
  });

  it('acquire → release → re-acquire works', async () => {
    const { acquireLock, releaseLock } = await importLock(tmpDir);

    expect(acquireLock({ owner: S1 })).toBe(true);
    releaseLock(S1);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(existsSync(lockPath())).toBe(true);
  });

  it('overwrites a stale lock from a dead process (layer 2)', async () => {
    mkdirSync(join(tmpDir, '.pi'), { recursive: true });
    // PID 2^30 — well above any real PID on Linux/macOS
    writeFileSync(lockPath(), '1073741824:stale-owner');

    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).owner).toBe(S1);
  });

  it('takes over a lock left by a previous incarnation reusing our PID', async () => {
    mkdirSync(join(tmpDir, '.pi'), { recursive: true });
    // Same PID, unknown owner, and no in-process flag: a restart left this
    // behind (containers reuse low PIDs — the session daemon is PID 2 here).
    writeFileSync(lockPath(), `${process.pid}:previous-incarnation`);

    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1 })).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), 'utf-8')).owner).toBe(S1);
  });

  it('blocks when another live process holds the lock', async () => {
    mkdirSync(join(tmpDir, '.pi'), { recursive: true });
    // A parent process is always alive and is never us (PID 1 in containers).
    const livePid = process.ppid && process.ppid !== process.pid ? process.ppid : 1;
    writeFileSync(
      lockPath(),
      JSON.stringify({ pid: livePid, owner: '/sessions/other.jsonl', instanceId: 'x', since: 'now' }),
    );

    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1 })).toBe(false);
  });

  it('takes over a live foreign process with force', async () => {
    mkdirSync(join(tmpDir, '.pi'), { recursive: true });
    const livePid = process.ppid && process.ppid !== process.pid ? process.ppid : 1;
    writeFileSync(lockPath(), `${livePid}:other-process`);

    const { acquireLock } = await importLock(tmpDir);
    expect(acquireLock({ owner: S1, force: true })).toBe(true);
  });

  it('releaseLock is a no-op for a non-owner', async () => {
    const { acquireLock, releaseLock } = await importLock(tmpDir);
    acquireLock({ owner: S1 });

    releaseLock(S2);
    expect(g.__matrixBridgeConnected).toBe(true);
    expect(g.__matrixBridgeOwner).toBe(S1);
    expect(existsSync(lockPath())).toBe(true);
  });

  it('defaults the owner to this module instance', async () => {
    const { acquireLock, releaseLock, currentOwner } = await importLock(tmpDir);
    expect(acquireLock()).toBe(true);
    expect(currentOwner()).toMatch(/^instance:/);
    releaseLock();
    expect(g.__matrixBridgeConnected).toBe(false);
  });

  it('creates .pi directory if missing', async () => {
    const { acquireLock } = await importLock(tmpDir);
    expect(existsSync(join(tmpDir, '.pi'))).toBe(false);

    acquireLock({ owner: S1 });
    expect(existsSync(join(tmpDir, '.pi'))).toBe(true);
  });
});
