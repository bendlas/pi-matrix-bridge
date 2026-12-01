/**
 * piweb.ts — open a stopped pi-web session from the bridge.
 *
 * A room is bound to a session, not to a running process. When pi-web has
 * stopped that session (idle reclaim, manual stop, daemon restart), the bridge
 * should not make the room wait: it asks the local pi-web session daemon to
 * open the session, the session runtime starts, its bridge extension registers
 * with the host, and the queued message is delivered through the normal path —
 * with routing, streaming and tool rendering intact.
 *
 * The daemon listens on a unix socket (`~/.pi-web/sessiond.sock` by default)
 * and needs no token from local processes. `GET /api/sessions/:id/status` is
 * used deliberately: it calls the daemon's `getOrOpen`, i.e. it *opens* a
 * stopped session without submitting a prompt. Prompting here would either
 * duplicate the queued message or start a turn whose reply has no room to go
 * to (the bridge's chat context is only set when it delivers a message).
 */

import fs from "fs";
import http from "http";
import { homedir } from "os";
import { join } from "path";
import { logVerification } from "./transports/verification.js";

export type OpenResult = "opened" | "unavailable" | "failed";

export interface SessionRef {
  sessionId: string;
  cwd: string;
}

/** Socket of the session daemon that hosts this bridge, if there is one. */
export function sessiondSocketPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.PI_WEB_SESSIOND_SOCKET;
  if (explicit !== undefined && explicit !== "") return explicit;
  const dataDir = env.PI_WEB_DATA_DIR ?? join(homedir(), ".pi-web");
  const candidate = join(dataDir, "sessiond.sock");
  return fs.existsSync(candidate) ? candidate : undefined;
}

interface DaemonResponse {
  statusCode: number;
  body: string;
}

function request(
  socketPath: string,
  method: string,
  path: string,
  timeoutMs: number
): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path, method, headers: { accept: "application/json" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") })
        );
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on("close", () => clearTimeout(timer));
    req.end();
  });
}

/**
 * Ask the session daemon to open (resume) a stopped session.
 *
 * Never throws: a missing daemon or a refused open is a normal condition in a
 * plain `pi` run or for an archived session, and the caller falls back to
 * keeping the message queued.
 */
export async function openSession(
  ref: SessionRef,
  options: { socketPath?: string; timeoutMs?: number } = {}
): Promise<OpenResult> {
  const socketPath = options.socketPath ?? sessiondSocketPath();
  if (socketPath === undefined) {
    logVerification(`wake: session=${ref.sessionId} unavailable (no pi-web session daemon)`);
    return "unavailable";
  }

  const query = new URLSearchParams({ cwd: ref.cwd });
  // The `/api` prefix belongs to the web/API server; the daemon socket serves
  // the bare route paths.
  const path = `/sessions/${encodeURIComponent(ref.sessionId)}/status?${query.toString()}`;
  try {
    const response = await request(socketPath, "GET", path, options.timeoutMs ?? 120_000);
    if (response.statusCode === 200) {
      logVerification(`wake: session=${ref.sessionId} opened via ${socketPath}`);
      return "opened";
    }
    const detail = response.body.slice(0, 300).replace(/\s+/g, " ");
    logVerification(
      `wake: session=${ref.sessionId} failed (status=${response.statusCode}): ${detail}`
    );
    return "failed";
  } catch (err) {
    logVerification(`wake: session=${ref.sessionId} failed: ${(err as Error).message}`);
    return "failed";
  }
}
