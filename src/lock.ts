import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Single-instance connection guard.
 *
 * Two layers:
 *  1. global flag  — one owner per Node.js process. This is the layer that
 *                    matters inside a multi-session host (pi-web runs every
 *                    session in one process): a second session must not steal
 *                    the Matrix connection from the one that already has it.
 *  2. lock file    — one owner per machine, across processes (headless pi
 *                    alongside pi-web, sub-agents in child processes).
 *
 * The owner is an opaque identity string. The bridge passes the session
 * transcript file, so:
 *   - the *same* session reconnecting (e.g. after `/reload`) is not blocked,
 *   - a *different* session is blocked, with `force` as the explicit takeover.
 *
 * The instance id below only identifies this loaded copy of the module. It is
 * deliberately *not* stored on `global`: when it was, every extension instance
 * in the process shared it, so layer 1 could never see a different owner and
 * each pi session silently took the connection over from the previous one.
 */

const LOCK_PATH = path.join(os.homedir(), ".pi", "matrix-bridge.lock");

const g = global as any;
const instanceId: string = Math.random().toString(36).slice(2);

export interface AcquireOptions {
  /** Identity of the caller (the bridge passes the session transcript file). */
  owner?: string;
  /** Take the lock even if another live owner holds it. */
  force?: boolean;
}

export interface LockHolder {
  pid: number;
  owner: string;
}

interface LockState {
  pid: number;
  owner: string;
  instanceId: string;
  since: string;
}

function callerId(options?: AcquireOptions): string {
  return options?.owner ?? `instance:${instanceId}`;
}

/** Read the lock file without throwing; tolerates the legacy `pid:owner` form. */
export function readLockFile(lockPath: string = LOCK_PATH): LockHolder | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf-8").trim();
  } catch {
    return undefined;
  }
  if (raw === "") return undefined;

  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Partial<LockState>;
      if (typeof parsed.pid !== "number" || typeof parsed.owner !== "string") return undefined;
      return { pid: parsed.pid, owner: parsed.owner };
    } catch {
      return undefined;
    }
  }

  const colon = raw.indexOf(":");
  if (colon === -1) return undefined;
  const pid = parseInt(raw.slice(0, colon), 10);
  if (Number.isNaN(pid)) return undefined;
  return { pid, owner: raw.slice(colon + 1) };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(options: AcquireOptions = {}): boolean {
  const owner = callerId(options);
  const force = options.force === true;

  // Layer 1: same-process guard via a global flag
  if (g.__matrixBridgeConnected === true) {
    const currentOwner: string | undefined = g.__matrixBridgeOwner;
    // Same owner: idempotent re-acquire (e.g. reconnect after `/reload`).
    if (currentOwner === owner) return true;
    if (!force) return false;
  }

  // Layer 2: cross-process guard via the lock file
  try {
    const holder = readLockFile();
    if (holder !== undefined && holder.pid !== process.pid && processAlive(holder.pid) && !force) {
      return false;
    }
    // Either no lock, a stale lock (dead pid), our own pid (the global flag
    // above is authoritative within the process), or an explicit takeover.
    const configDir = path.join(os.homedir(), ".pi");
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    }
    const state: LockState = {
      pid: process.pid,
      owner,
      instanceId,
      since: new Date().toISOString(),
    };
    fs.writeFileSync(LOCK_PATH, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  } catch {
    // lock file mechanics failed — fall through, the global flag is set below
  }

  g.__matrixBridgeConnected = true;
  g.__matrixBridgeOwner = owner;
  return true;
}

/**
 * Release the lock — but only for the owner that took it.
 *
 * Unconditional release was a second source of the "random session" behaviour:
 * the shutdown of *any* session cleared the flag, so the next session to start
 * could take a connection that another live session was still serving.
 */
export function releaseLock(owner?: string): void {
  const caller = owner ?? `instance:${instanceId}`;
  if (g.__matrixBridgeOwner !== caller) return;
  g.__matrixBridgeConnected = false;
  g.__matrixBridgeOwner = undefined;
  try {
    const holder = readLockFile();
    if (holder !== undefined && holder.pid === process.pid && holder.owner === caller) {
      fs.unlinkSync(LOCK_PATH);
    }
  } catch {
    // ignore
  }
}

/** Current owner string, if this process holds the lock. */
export function currentOwner(): string | undefined {
  return g.__matrixBridgeConnected === true ? g.__matrixBridgeOwner : undefined;
}
