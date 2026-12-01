import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import http, { type Server } from 'http';
import { join } from 'path';
import { tmpdir } from 'os';

describe('pi-web session wake-up', () => {
  let dir: string;
  let socketPath: string;
  let server: Server;
  let mod: typeof import('../src/piweb');

  const requests: { path?: string; method?: string }[] = [];
  let statusCode = 200;
  let body = '{"status":"idle"}';

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'matrix-bridge-piweb-'));
    socketPath = join(dir, 'sessiond.sock');
    requests.length = 0;
    statusCode = 200;
    body = '{"status":"idle"}';

    server = http.createServer((req, res) => {
      requests.push({ path: req.url, method: req.method });
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    mod = await import('../src/piweb.js');
  });

  afterEach(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens a stopped session through the daemon status endpoint', async () => {
    const result = await mod.openSession(
      { sessionId: 'abc-123', cwd: '/home/me/work' },
      { socketPath }
    );

    expect(result).toBe('opened');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      path: '/sessions/abc-123/status?cwd=%2Fhome%2Fme%2Fwork',
    });
  });

  it('reports a refused open instead of throwing', async () => {
    statusCode = 404;
    body = '{"error":"Session not found"}';

    expect(await mod.openSession({ sessionId: 'gone', cwd: '/work' }, { socketPath })).toBe(
      'failed'
    );
  });

  it('reports a missing socket instead of throwing', async () => {
    expect(
      await mod.openSession({ sessionId: 'abc', cwd: '/work' }, { socketPath: join(dir, 'no.sock') })
    ).toBe('failed');
  });

  it('takes the socket path from the environment, falling back to the data dir', () => {
    const explicit = '/run/user/1000/pi-web/sessiond.sock';
    expect(mod.sessiondSocketPath({ PI_WEB_SESSIOND_SOCKET: explicit })).toBe(explicit);
    expect(mod.sessiondSocketPath({ PI_WEB_DATA_DIR: dir })).toBe(join(dir, 'sessiond.sock'));
    expect(mod.sessiondSocketPath({ PI_WEB_DATA_DIR: join(dir, 'empty') })).toBeUndefined();
  });
});
