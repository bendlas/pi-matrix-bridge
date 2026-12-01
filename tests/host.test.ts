import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ExternalMessage } from '../src/types';
import type { HostHooks, SessionEndpoint } from '../src/host';

vi.mock('../src/piweb.js', () => ({
  openSession: vi.fn(async () => 'opened'),
  sessiondSocketPath: () => '/tmp/fake-sessiond.sock',
}));

const ROOM_A = '!roomA:example.org';
const ROOM_B = '!roomB:example.org';
const S1 = '/sessions/2026-01-01_aaa.jsonl';
const S2 = '/sessions/2026-01-02_bbb.jsonl';

const message = (roomId: string, body = 'hello'): ExternalMessage => ({
  chatId: roomId,
  transport: 'matrix',
  content: body,
  username: 'herwig',
  userId: '@herwig:example.org',
  timestamp: new Date('2026-01-01T00:00:00Z'),
  messageId: `$evt-${roomId}-${body}`,
  isGroupChat: false,
});

function endpoint(sessionFile: string, received: ExternalMessage[]): SessionEndpoint {
  return {
    sessionFile,
    sessionId: sessionFile.slice(-10, -6),
    cwd: '/work',
    name: () => undefined,
    deliver: (msg) => received.push(msg),
  };
}

function hooks(): HostHooks & { notifications: string[] } {
  const notifications: string[] = [];
  return {
    notifications,
    notify: (msg) => notifications.push(msg),
    shutdown: () => {},
    sessionInfo: () => 'info',
  };
}

describe('BridgeHost routing', () => {
  let dir: string;
  let bindingsFile: string;
  let mod: typeof import('../src/host');
  let bindings: typeof import('../src/bindings');

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'matrix-bridge-host-'));
    bindingsFile = join(dir, 'bindings.json');
    vi.resetModules();
    mod = await import('../src/host');
    bindings = await import('../src/bindings');
  });

  afterEach(() => {
    delete (global as Record<string, unknown>).__matrixBridgeHost;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Bind through the module under test's own store file. */
  function bindRoom(roomId: string, sessionFile: string): void {
    const store = bindings.emptyStore();
    bindings.bind(store, {
      roomId,
      transport: 'matrix',
      sessionFile,
      sessionId: sessionFile === S2 ? 'bbb' : 'aaa',
      cwd: sessionFile === S2 ? '/work' : '/home/me',
    });
    bindings.saveBindings(store, bindingsFile);
  }

  function hostWith(): InstanceType<typeof mod.BridgeHost> {
    return new mod.BridgeHost({ loadBindings: () => bindings.loadBindings(bindingsFile) });
  }

  it('delivers an unbound room to the establishing session', () => {
    const host = hostWith();
    const s1: ExternalMessage[] = [];
    host.register(endpoint(S1, s1), hooks());

    host.dispatch(message(ROOM_A));
    expect(s1.map((m) => m.messageId)).toEqual([message(ROOM_A).messageId]);
  });

  it('routes each room to its own bound session (concurrent bindings)', () => {
    bindRoom(ROOM_A, S1);
    bindRoom(ROOM_B, S2);
    const host = hostWith();
    const s1: ExternalMessage[] = [];
    const s2: ExternalMessage[] = [];
    host.register(endpoint(S1, s1), hooks());
    host.register(endpoint(S2, s2), hooks());

    host.dispatch(message(ROOM_A, 'a'));
    host.dispatch(message(ROOM_B, 'b'));

    expect(s1.map((m) => m.content)).toEqual(['a']);
    expect(s2.map((m) => m.content)).toEqual(['b']);
  });

  it('never delivers a bound room to another session, even if it started first', () => {
    bindRoom(ROOM_A, S1);
    const host = hostWith();
    const s1: ExternalMessage[] = [];
    const s2: ExternalMessage[] = [];
    // S2 establishes the process, S1 owns ROOM_A.
    host.register(endpoint(S2, s2), hooks());
    host.register(endpoint(S1, s1), hooks());

    host.dispatch(message(ROOM_A));
    expect(s2).toEqual([]);
    expect(s1).toHaveLength(1);
  });

  it('binds a free room to the establishing session, not to the latest one', () => {
    const host = hostWith();
    const s1: ExternalMessage[] = [];
    const s2: ExternalMessage[] = [];
    host.register(endpoint(S1, s1), hooks());
    host.register(endpoint(S2, s2), hooks());

    host.dispatch(message(ROOM_B));
    expect(s1).toHaveLength(1);
    expect(s2).toEqual([]);
  });

  it('queues for a bound session that is not loaded and flushes on register', () => {
    bindRoom(ROOM_A, S2);
    const host = hostWith();
    const s1: ExternalMessage[] = [];
    host.register(endpoint(S1, s1), hooks());

    host.dispatch(message(ROOM_A, 'while-away'));
    expect(s1).toEqual([]);

    const s2: ExternalMessage[] = [];
    host.register(endpoint(S2, s2), hooks());
    expect(s2.map((m) => m.content)).toEqual(['while-away']);
  });

  it('opens the bound session instead of letting the message wait', async () => {
    bindRoom(ROOM_A, S2);
    const piweb = await import('../src/piweb.js');
    vi.mocked(piweb.openSession).mockClear();

    const host = hostWith();
    host.register(endpoint(S1, []), hooks());
    host.dispatch(message(ROOM_A, 'wake-up'));

    expect(piweb.openSession).toHaveBeenCalledWith({
      sessionId: 'bbb',
      cwd: '/work',
    });

    // Opening is only half the job: once the session loads, the message is
    // delivered through the normal path.
    await new Promise((resolve) => setImmediate(resolve));
    const s2: ExternalMessage[] = [];
    host.register(endpoint(S2, s2), hooks());
    expect(s2.map((m) => m.content)).toEqual(['wake-up']);
  });

  it('asks the daemon once per session while it is being opened', async () => {
    bindRoom(ROOM_A, S2);
    const piweb = await import('../src/piweb.js');
    vi.mocked(piweb.openSession).mockClear();

    const host = hostWith();
    host.register(endpoint(S1, []), hooks());
    host.dispatch(message(ROOM_A, 'one'));
    host.dispatch(message(ROOM_A, 'two'));

    await new Promise((resolve) => setImmediate(resolve));
    expect(vi.mocked(piweb.openSession).mock.calls).toHaveLength(1);
  });

  it('drops a queued message whose room was rebound meanwhile', () => {
    bindRoom(ROOM_A, S2);
    const host = hostWith();
    host.register(endpoint(S1, []), hooks());
    host.dispatch(message(ROOM_A));

    // ROOM_A moves to S1 before S2 comes back.
    bindRoom(ROOM_A, S1);
    const s2: ExternalMessage[] = [];
    host.register(endpoint(S2, s2), hooks());
    expect(s2).toEqual([]);
  });

  it('unregister leaves the other sessions (and the transport) alone', () => {
    bindRoom(ROOM_A, S2);
    const host = hostWith();
    const h1 = hooks();
    const s1: ExternalMessage[] = [];
    host.register(endpoint(S1, s1), h1);
    host.unregister(S1, h1);

    const s2: ExternalMessage[] = [];
    host.register(endpoint(S2, s2), hooks());
    host.dispatch(message(ROOM_A));
    expect(s2).toHaveLength(1);
  });
});
