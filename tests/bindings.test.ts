import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  bind,
  canonicalRoomId,
  bindingForRoom,
  bindingForSession,
  emptyStore,
  formatBinding,
  formatBindings,
  loadBindings,
  normalizeBindings,
  resolveRoute,
  saveBindings,
  sessionLabel,
  unbindByRoom,
  unbindBySession,
} from '../src/bindings';

const ROOM_A = '!roomA:example.org';
const ROOM_B = '!roomB:example.org';
const SESSION_1 = '/home/u/.pi/agent/sessions/--home-u-work--/2026-01-01T00-00-00_abc111.jsonl';
const SESSION_2 = '/home/u/.pi/agent/sessions/--home-u-work--/2026-01-02T00-00-00_def222.jsonl';

const req = (roomId: string, sessionFile: string, extra: Record<string, unknown> = {}) => ({
  roomId,
  transport: 'matrix',
  sessionFile,
  sessionId: sessionFile.includes('abc111') ? 'abc111' : 'def222',
  cwd: '/home/u/work',
  boundAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

describe('bindings', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'matrix-bridge-bindings-'));
    file = join(dir, 'matrix-bridge-bindings.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('binds an unassociated room to a session', () => {
    const store = emptyStore();
    const outcome = bind(store, req(ROOM_A, SESSION_1));

    expect(outcome.kind).toBe('bound');
    expect(outcome.removed).toEqual([]);
    expect(bindingForRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_1);
    expect(bindingForSession(store, SESSION_1)?.roomId).toBe(ROOM_A);
    expect(outcome.binding.boundAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('is idempotent for the same pair', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    const again = bind(store, req(ROOM_A, SESSION_1));
    expect(again.kind).toBe('unchanged');
    expect(store.bindings).toHaveLength(1);
  });

  it('refreshes display data without moving boundAt', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    const updated = bind(store, req(ROOM_A, SESSION_1, {
      sessionName: 'Refactor',
      boundAt: '2026-02-02T00:00:00.000Z',
    }));
    expect(updated.kind).toBe('updated');
    expect(updated.binding.sessionName).toBe('Refactor');
    expect(updated.binding.boundAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('refuses a second room for an already-bound session', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    const outcome = bind(store, req(ROOM_B, SESSION_1));

    expect(outcome.kind).toBe('conflict');
    expect(outcome.conflicts.map((b) => b.roomId)).toEqual([ROOM_A]);
    expect(bindingForRoom(store, ROOM_B)).toBeUndefined();
    expect(bindingForRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_1);
  });

  it('refuses a room that already belongs to another session', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    const outcome = bind(store, req(ROOM_A, SESSION_2));

    expect(outcome.kind).toBe('conflict');
    expect(outcome.conflicts.map((b) => b.sessionFile)).toEqual([SESSION_1]);
    expect(bindingForRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_1);
  });

  it('--force moves both sides and reports what was dropped', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    bind(store, req(ROOM_B, SESSION_2));

    // session 2 takes room A: drops session 1's hold on A and session 2's hold on B
    const outcome = bind(store, req(ROOM_A, SESSION_2), { force: true });

    expect(outcome.kind).toBe('bound');
    expect(outcome.removed.map((b) => b.roomId).sort()).toEqual([ROOM_A, ROOM_B].sort());
    expect(bindingForRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_2);
    expect(bindingForRoom(store, ROOM_B)).toBeUndefined();
    expect(bindingForSession(store, SESSION_1)).toBeUndefined();
    expect(store.bindings).toHaveLength(1);
  });

  it('normalizes hand-edited duplicates to 1:1, last record wins', () => {
    const dupes = normalizeBindings([
      { roomId: ROOM_A, transport: 'matrix', sessionFile: SESSION_1, boundAt: 'a' },
      { roomId: ROOM_B, transport: 'matrix', sessionFile: SESSION_1, boundAt: 'b' },
      { roomId: ROOM_A, transport: 'matrix', sessionFile: SESSION_2, boundAt: 'c' },
    ]);
    // Record 2 moves SESSION_1 to ROOM_B (freeing ROOM_A), record 3 then
    // gives ROOM_A to SESSION_2: both associations are valid and 1:1.
    expect(dupes).toHaveLength(2);
    expect(dupes.find((b) => b.roomId === ROOM_A)?.sessionFile).toBe(SESSION_2);
    expect(dupes.find((b) => b.roomId === ROOM_B)?.sessionFile).toBe(SESSION_1);
  });

  it('unbinds by room and by session', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    expect(unbindByRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_1);
    expect(store.bindings).toEqual([]);

    bind(store, req(ROOM_B, SESSION_2));
    expect(unbindBySession(store, SESSION_2)?.roomId).toBe(ROOM_B);
    expect(unbindBySession(store, SESSION_2)).toBeUndefined();
  });

  it('round-trips through disk atomically and drops malformed records', () => {
    const store = emptyStore();
    bind(store, req(ROOM_A, SESSION_1));
    saveBindings(store, file);

    expect(JSON.parse(readFileSync(file, 'utf-8')).version).toBe(1);
    expect(loadBindings(file).bindings).toHaveLength(1);

    writeFileSync(file, JSON.stringify({
      version: 1,
      bindings: [store.bindings[0], { roomId: 42 }, { transport: 'matrix' }],
    }));
    expect(loadBindings(file).bindings).toHaveLength(1);
  });

  it('starts empty for a missing or corrupt store', () => {
    expect(loadBindings(join(dir, 'nope.json')).bindings).toEqual([]);
    writeFileSync(file, 'not json');
    expect(loadBindings(file).bindings).toEqual([]);
  });

  it('resolves inbound routing for the four cases', () => {
    const store = emptyStore();
    expect(resolveRoute(store, ROOM_A, SESSION_1)).toEqual({ action: 'bind' });

    bind(store, req(ROOM_A, SESSION_1));
    expect(resolveRoute(store, ROOM_A, SESSION_1)).toMatchObject({ action: 'deliver' });
    expect(resolveRoute(store, ROOM_A, SESSION_2)).toMatchObject({ action: 'foreign' });
    expect(resolveRoute(store, ROOM_B, SESSION_1)).toMatchObject({ action: 'session-busy' });
  });

  it('treats a room id with and without its leading ! as the same room', () => {
    const bare = ROOM_A.replace(/^!/, '');
    expect(canonicalRoomId(bare)).toBe(ROOM_A);

    // A hand-typed bind without the ! must not shadow the real room id.
    const store = emptyStore();
    bind(store, req(bare, SESSION_1));
    expect(bindingForRoom(store, ROOM_A)?.sessionFile).toBe(SESSION_1);

    // ...and the two forms must not be able to hold two bindings at once.
    const outcome = bind(store, req(ROOM_A, SESSION_2), { force: true });
    expect(outcome.kind).toBe('bound');
    expect(store.bindings).toHaveLength(1);
    expect(store.bindings[0].roomId).toBe(ROOM_A);
  });

  it('merges hand-written duplicate room ids on load', () => {
    writeFileSync(file, JSON.stringify({
      version: 1,
      bindings: [
        { roomId: ROOM_A.replace(/^!/, ''), transport: 'matrix', sessionFile: SESSION_1, boundAt: 'a' },
        { roomId: ROOM_A, transport: 'matrix', sessionFile: SESSION_2, boundAt: 'b' },
      ],
    }));
    const store = loadBindings(file);
    expect(store.bindings).toHaveLength(1);
    expect(store.bindings[0]).toMatchObject({ roomId: ROOM_A, sessionFile: SESSION_2 });
  });

  it('labels and formats associations for humans', () => {
    const store = emptyStore();
    const outcome = bind(store, req(ROOM_A, SESSION_1, { sessionName: 'Payments' }));
    expect(sessionLabel(outcome.binding)).toBe('Payments (abc111)');
    expect(sessionLabel({ sessionFile: SESSION_2 })).toBe('def222');
    expect(formatBinding(outcome.binding)).toContain(`matrix:${ROOM_A}`);
    expect(formatBindings(store)[0]).toContain('Payments');
    expect(formatBindings(emptyStore())).toEqual(['No associations yet.']);
  });
});
