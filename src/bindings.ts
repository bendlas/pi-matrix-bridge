import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * 1:1 association between a chat room and the pi session that serves it.
 *
 * The bridge used to have no association at all: whichever pi session happened
 * to hold the transport connection received every room. Bindings make delivery
 * addressable — a room always belongs to exactly one session, and a session to
 * at most one room.
 *
 * The session is identified by its transcript file, which is stable across
 * restarts (the pi session id is embedded in it, and a `/resume` keeps the same
 * file). `sessionFile` is therefore the key; `sessionId`/`sessionName` are
 * display data that may be absent for old records.
 */
export const BINDINGS_VERSION = 1;

export interface RoomBinding {
  /** Room / chat id as the transport reports it. */
  roomId: string;
  /** Transport type, e.g. "matrix". */
  transport: string;
  /** Absolute path of the bound session transcript — the identity of the session. */
  sessionFile: string;
  /** pi session id (also embedded in the transcript file name). */
  sessionId?: string;
  /** Human-readable session name, if the session has one. */
  sessionName?: string;
  /** Working directory of the bound session, for display. */
  cwd?: string;
  /** ISO timestamp of the binding. */
  boundAt: string;
}

export interface BindingStore {
  version: number;
  bindings: RoomBinding[];
}

export interface BindRequest {
  roomId: string;
  transport: string;
  sessionFile: string;
  sessionId?: string;
  sessionName?: string;
  cwd?: string;
  /** Overrides the timestamp (tests). */
  boundAt?: string;
}

/**
 * - `bound`      the association was created
 * - `updated`    the association already existed and display data changed
 * - `unchanged`  the association already existed, nothing to do
 * - `conflict`   a 1:1 constraint is violated and `force` was not given
 */
export type BindOutcomeKind = "bound" | "updated" | "unchanged" | "conflict";

export interface BindOutcome {
  kind: BindOutcomeKind;
  binding: RoomBinding;
  /** Records dropped because `force` moved them (the other sides of the 1:1). */
  removed: RoomBinding[];
  /** Records that blocked the bind (present only for `kind: "conflict"`). */
  conflicts: RoomBinding[];
}

/**
 * Canonical room id.
 *
 * Matrix room ids are `!opaque:server`, and the leading `!` is part of the id —
 * but it is easy to drop when copying one by hand. Both forms therefore name
 * the same room, and treating them as different rooms is how one room ends up
 * with two bindings. Everything that touches a room id goes through this.
 */
export function canonicalRoomId(roomId: string): string {
  const trimmed = roomId.trim();
  if (trimmed === "") return trimmed;
  return trimmed.startsWith("!") ? trimmed : `!${trimmed}`;
}

export function bindingsPath(): string {
  return path.join(os.homedir(), ".pi", "matrix-bridge-bindings.json");
}

export function emptyStore(): BindingStore {
  return { version: BINDINGS_VERSION, bindings: [] };
}

function isValidBinding(value: unknown): value is { roomId: string; transport: string; sessionFile: string; [k: string]: unknown } {
  if (typeof value !== "object" || value === null) return false;
  const b = value as Partial<RoomBinding>;
  return (
    typeof b.roomId === "string" &&
    b.roomId.length > 0 &&
    typeof b.transport === "string" &&
    typeof b.sessionFile === "string" &&
    b.sessionFile.length > 0
  );
}

/** Load the store, tolerating a missing or unreadable file (start empty). */
export function loadBindings(file: string = bindingsPath()): BindingStore {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return emptyStore();
  }

  try {
    const parsed = JSON.parse(raw) as Partial<BindingStore>;
    const bindings = (Array.isArray(parsed.bindings) ? parsed.bindings.filter(isValidBinding) : []).map(
      (binding) => ({ ...binding, roomId: canonicalRoomId(binding.roomId) }) as RoomBinding
    );
    return { version: BINDINGS_VERSION, bindings: normalizeBindings(bindings) };
  } catch {
    return emptyStore();
  }
}

/** Write the store atomically (0600 — it contains no secrets, but it is ours). */
export function saveBindings(store: BindingStore, file: string = bindingsPath()): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const payload = JSON.stringify({ version: BINDINGS_VERSION, bindings: store.bindings }, null, 2);
  fs.writeFileSync(tmp, `${payload}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Enforce 1:1 even if the file was edited by hand: last record wins per side. */
export function normalizeBindings(bindings: RoomBinding[]): RoomBinding[] {
  const byRoom = new Map<string, RoomBinding>();
  const bySession = new Map<string, RoomBinding>();
  for (const raw of bindings) {
    const binding = { ...raw, roomId: canonicalRoomId(raw.roomId) };
    const priorRoom = byRoom.get(binding.roomId);
    if (priorRoom !== undefined) bySession.delete(priorRoom.sessionFile);
    const priorSession = bySession.get(binding.sessionFile);
    if (priorSession !== undefined) byRoom.delete(priorSession.roomId);
    byRoom.set(binding.roomId, binding);
    bySession.set(binding.sessionFile, binding);
  }
  return [...byRoom.values()];
}

/**
 * Decide how an inbound room message is handled for `sessionFile`, without
 * side effects.
 *
 * - `deliver`       the room belongs to this session
 * - `bind`          both sides are free: the caller creates the association
 * - `foreign`       the room belongs to another session (do not deliver)
 * - `session-busy`  this session already serves another room (do not deliver)
 */
export type RouteDecision =
  | { action: "deliver"; binding: RoomBinding }
  | { action: "bind" }
  | { action: "foreign"; binding: RoomBinding }
  | { action: "session-busy"; binding: RoomBinding };

export function resolveRoute(
  store: BindingStore,
  roomId: string,
  sessionFile: string
): RouteDecision {
  const room = bindingForRoom(store, roomId);
  if (room !== undefined) {
    return room.sessionFile === sessionFile
      ? { action: "deliver", binding: room }
      : { action: "foreign", binding: room };
  }
  const own = bindingForSession(store, sessionFile);
  if (own !== undefined) return { action: "session-busy", binding: own };
  return { action: "bind" };
}

export function bindingForRoom(
  store: BindingStore,
  roomId: string
): RoomBinding | undefined {
  const canonical = canonicalRoomId(roomId);
  return store.bindings.find((b) => b.roomId === canonical);
}

export function bindingForSession(
  store: BindingStore,
  sessionFile: string
): RoomBinding | undefined {
  return store.bindings.find((b) => b.sessionFile === sessionFile);
}

/**
 * Create the association, enforcing 1:1.
 *
 * Without `force`, any record already claiming the room or the session blocks
 * the bind and is reported in `conflicts`. With `force`, both are dropped (and
 * returned in `removed`, so the caller can tell the affected rooms).
 */
export function bind(
  store: BindingStore,
  request: BindRequest,
  options: { force?: boolean; now?: string } = {}
): BindOutcome {
  const now = request.boundAt ?? options.now ?? new Date().toISOString();
  const binding: RoomBinding = {
    roomId: canonicalRoomId(request.roomId),
    transport: request.transport,
    sessionFile: request.sessionFile,
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    ...(request.sessionName === undefined ? {} : { sessionName: request.sessionName }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    boundAt: now,
  };

  const roomOwner = bindingForRoom(store, binding.roomId);
  const sessionOwner = bindingForSession(store, binding.sessionFile);
  const conflicts: RoomBinding[] = [];
  if (roomOwner !== undefined && roomOwner.sessionFile !== binding.sessionFile) conflicts.push(roomOwner);
  if (sessionOwner !== undefined && sessionOwner.roomId !== binding.roomId) conflicts.push(sessionOwner);

  if (conflicts.length > 0 && options.force !== true) {
    return { kind: "conflict", binding, removed: [], conflicts };
  }

  // Same room, same session: refresh display data, keep the original boundAt.
  if (roomOwner !== undefined && sessionOwner !== undefined && roomOwner.roomId === binding.roomId && roomOwner.sessionFile === binding.sessionFile) {
    const refreshed: RoomBinding = { ...roomOwner, ...stripUndefined(binding), boundAt: roomOwner.boundAt };
    const changed = JSON.stringify(refreshed) !== JSON.stringify(roomOwner);
    store.bindings = store.bindings.map((b) => (b === roomOwner ? refreshed : b));
    return { kind: changed ? "updated" : "unchanged", binding: refreshed, removed: [], conflicts: [] };
  }

  const removed = store.bindings.filter(
    (b) => b.roomId === binding.roomId || b.sessionFile === binding.sessionFile
  );
  store.bindings = store.bindings
    .filter((b) => b.roomId !== binding.roomId && b.sessionFile !== binding.sessionFile)
    .concat(binding);
  return { kind: "bound", binding, removed, conflicts: [] };
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined)
  ) as Partial<T>;
}

/** Remove the association owned by a room. Returns the removed record. */
export function unbindByRoom(store: BindingStore, roomId: string): RoomBinding | undefined {
  const canonical = canonicalRoomId(roomId);
  const existing = bindingForRoom(store, canonical);
  if (existing === undefined) return undefined;
  store.bindings = store.bindings.filter((b) => b.roomId !== canonical);
  return existing;
}

/** Remove the association owned by a session. Returns the removed record. */
export function unbindBySession(
  store: BindingStore,
  sessionFile: string
): RoomBinding | undefined {
  const existing = bindingForSession(store, sessionFile);
  if (existing === undefined) return undefined;
  store.bindings = store.bindings.filter((b) => b.sessionFile !== sessionFile);
  return existing;
}

/** Short label for a bound session, for chat and TUI output. */
export function sessionLabel(binding: Pick<RoomBinding, "sessionFile" | "sessionId" | "sessionName">): string {
  if (binding.sessionName) return `${binding.sessionName} (${binding.sessionId ?? shortSessionId(binding.sessionFile)})`;
  return binding.sessionId ?? shortSessionId(binding.sessionFile);
}

function shortSessionId(sessionFile: string): string {
  const base = path.basename(sessionFile).replace(/\.jsonl$/, "");
  // Transcript names look like `<ISO>_<sessionId>`; prefer the id part.
  const underscore = base.lastIndexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

export function formatBinding(binding: RoomBinding): string {
  const room = binding.roomId;
  const cwd = binding.cwd ? ` · ${binding.cwd}` : "";
  return `${binding.transport}:${room} ↔ ${sessionLabel(binding)}${cwd}`;
}

/** One line per association, or a single explanatory line when empty. */
export function formatBindings(store: BindingStore): string[] {
  if (store.bindings.length === 0) return ["No associations yet."];
  return store.bindings
    .slice()
    .sort((a, b) => a.roomId.localeCompare(b.roomId))
    .map((b) => `• ${formatBinding(b)}`);
}
