import { ChallengeAuth } from "./auth/challenge-auth.js";
import { loadConfig, saveConfig } from "./config.js";
import { bindingForRoom, loadBindings, sessionLabel, type BindingStore } from "./bindings.js";
import { openSession } from "./piweb.js";
import { logVerification } from "./transports/verification.js";
import { TransportManager } from "./transports/manager.js";
import { MatrixProvider } from "./transports/matrix.js";
import type { ExternalMessage } from "./types.js";

/**
 * Process-wide bridge host.
 *
 * A Matrix device is used by exactly **one** client — two clients on one access
 * token regenerate one-time keys and break E2EE (see CHANGELOG). So "one
 * connection per binding" cannot mean one Matrix client per pi session; it has
 * to be one client that multiplexes, which is what this host is.
 *
 * The host lives on `global`, not on a pi session runtime:
 *
 *   - it is created by the first extension instance in the process and reused by
 *     every other one (all pi-web sessions, subsessions, and a `/reload` of any
 *     of them),
 *   - the transport therefore survives a session being stopped or reloaded,
 *   - each session registers an *endpoint* and gets only the messages of the
 *     room it is bound to,
 *   - bindings are on disk, so after a restart a room goes back to the session
 *     it was bound to — the initial connect only decides the binding of rooms
 *     that are still unassociated.
 *
 * Messages for a bound session that is not currently loaded are queued here and
 * flushed when that session registers again.
 */

export type HostLogLevel = "info" | "warning" | "error";

export interface HostHooks {
  /** Session UI notification (TUI / pi-web notice). */
  notify: (message: string, level?: HostLogLevel) => void;
  /** `/shutdown` from the chat: stops the session that owns the host. */
  shutdown: () => void;
  /** Text for the chat's `/session` admin command. */
  sessionInfo: () => string;
}

export interface SessionEndpoint {
  /** Transcript file (identity of the session). */
  sessionFile: string;
  sessionId?: string;
  cwd?: string;
  name: () => string | undefined;
  /** Hand a message to this session's agent (its own idle/compaction queueing). */
  deliver: (message: ExternalMessage) => void;
}

/** Bound messages are held rather than dropped while their session is unloaded. */
const MAX_QUEUED_PER_SESSION = 32;
const QUEUE_NOTICE_INTERVAL_MS = 60_000;
/** A session that just refused to open must not be asked again on every message. */
const WAKE_RETRY_INTERVAL_MS = 30_000;

export class BridgeHost {
  readonly transportManager = new TransportManager();
  readonly auth: ChallengeAuth;
  readonly endpoints = new Map<string, SessionEndpoint>();
  private readonly hooks = new Map<string, HostHooks>();
  private readonly queued = new Map<string, ExternalMessage[]>();
  /** Sessions currently being opened, so one message does not start N opens. */
  private readonly waking = new Set<string>();
  private readonly wakeAttemptedAt = new Map<string, number>();
  private readonly queueNoticedAt = new Map<string, number>();
  private matrix: MatrixProvider | undefined;
  private establishingSession: string | undefined;
  private ownerSession: string | undefined;
  private transportConnected = false;

  private readonly readBindings: () => BindingStore;

  /** `loadBindings` is injectable so tests can point at a temporary file. */
  constructor(options: { loadBindings?: () => BindingStore } = {}) {
    this.readBindings = options.loadBindings ?? (() => loadBindings());
    this.auth = new ChallengeAuth(
      (code, username) => this.notifyAll(`🔐 Challenge code for @${username}: ${code}`, "info"),
      (message, level) => this.notifyAll(message, level),
      undefined,
      this.saveAuthState,
      () => this.firstHook()?.shutdown(),
      () => this.firstHook()?.sessionInfo() ?? "No active pi session"
    );
  }

  /**
   * Hooks used by chat admin commands (`/shutdown`, `/session`): the session
   * that established the bridge, else whichever session is loaded first.
   */
  private firstHook(): HostHooks | undefined {
    const owner = this.establishingSession;
    if (owner !== undefined) {
      const hooks = this.hooks.get(owner);
      if (hooks !== undefined) return hooks;
    }
    return this.hooks.values().next().value;
  }

  private saveAuthState = (): void => {
    const config = loadConfig();
    config.auth = this.auth.exportConfig();
    saveConfig(config);
  };

  notifyAll(message: string, level: HostLogLevel = "info"): void {
    for (const hooks of this.hooks.values()) {
      try {
        hooks.notify(message, level);
      } catch {
        // A session whose context is tearing down must not break the others.
      }
    }
  }

  /** Session that established the transport (auto-binds free rooms). */
  get establishingSessionFile(): string | undefined {
    return this.establishingSession;
  }

  /** Session that asked for the current connection (releases the lock). */
  get connectionOwnerSession(): string | undefined {
    return this.ownerSession;
  }

  get isConnected(): boolean {
    return this.transportConnected;
  }

  /** Add the Matrix transport once per process and load auth into the host. */
  ensureMatrix(): MatrixProvider | undefined {
    if (this.matrix !== undefined) return this.matrix;

    const config = loadConfig();
    if (config.auth) this.auth.loadFromConfig(config.auth);
    if (!config.matrix?.homeserverUrl || !config.matrix?.accessToken) return undefined;

    const provider = new MatrixProvider(config.matrix, this.auth);
    provider.onVerificationNotification((message, level) => this.notifyAll(message, level));
    this.matrix = provider;
    this.transportManager.addTransport(provider);
    this.transportManager.onMessage((message) => this.dispatch(message));
    this.transportManager.onError((error, transport) => {
      this.notifyAll(`❌ ${transport} error: ${error.message}`, "error");
    });
    return provider;
  }

  /**
   * Adopt a Matrix provider created by a session (re-configuration).
   *
   * `addTransport` replaces the provider registered under the same type, so the
   * previous one must already be disconnected — the caller stops it first.
   */
  adoptMatrix(provider: MatrixProvider): MatrixProvider {
    this.matrix = provider;
    this.transportManager.addTransport(provider);
    return provider;
  }

  async connect(establishingSession: string): Promise<void> {
    if (this.establishingSession === undefined) this.establishingSession = establishingSession;
    this.ownerSession = establishingSession;
    logVerification(
      `host connect: owner=${establishingSession} establishing=${this.establishingSession ?? "-"}`
    );
    await this.transportManager.connectAll();
    this.transportConnected = true;
  }

  async disconnect(): Promise<void> {
    await this.transportManager.disconnectAll();
    this.transportConnected = false;
    this.ownerSession = undefined;
  }

  /** Register a session runtime; flushes messages queued for it. */
  register(endpoint: SessionEndpoint, hooks: HostHooks): void {
    this.endpoints.set(endpoint.sessionFile, endpoint);
    this.hooks.set(endpoint.sessionFile, hooks);
    logVerification(
      `host register: session=${endpoint.sessionFile} loaded=${this.endpoints.size} establishing=${this.establishingSession ?? "-"}`
    );
    if (this.establishingSession === undefined) this.establishingSession = endpoint.sessionFile;

    const pending = this.queued.get(endpoint.sessionFile);
    if (pending === undefined || pending.length === 0) return;
    this.queued.delete(endpoint.sessionFile);
    this.queueNoticedAt.delete(endpoint.sessionFile);
    logVerification(`queue flush: session=${endpoint.sessionFile} messages=${pending.length}`);
    const bindings = this.readBindings();
    for (const message of pending) {
      const current = bindingForRoom(bindings, message.chatId);
      if (current !== undefined && current.sessionFile !== endpoint.sessionFile) {
        // Rebound while it was queued: not ours to answer any more.
        logVerification(`queue drop: room=${message.chatId} was rebound to ${current.sessionFile}`);
        continue;
      }
      endpoint.deliver(message);
    }
  }

  /** Unregister a session runtime. The transport stays up on purpose. */
  unregister(sessionFile: string, hooks: HostHooks): void {
    if (this.endpoints.get(sessionFile) !== undefined) this.endpoints.delete(sessionFile);
    if (this.hooks.get(sessionFile) === hooks) this.hooks.delete(sessionFile);
    logVerification(
      `host unregister: session=${sessionFile} loaded=${this.endpoints.size}`
    );
  }

  /** Handle one authorized inbound Matrix message (transport entry point). */
  dispatch(message: ExternalMessage): void {
    const store = this.readBindings();
    const binding = bindingForRoom(store, message.chatId);

    if (binding === undefined) {
      // No association yet: this is the "initial connect determines the
      // session" case. The host was established by a session, which serves
      // unbound rooms; bindings themselves are created by the endpoint, so it
      // can reject a session that is already bound to another room.
      const owner = this.establishingSession;
      const endpoint = owner === undefined ? undefined : this.endpoints.get(owner);
      if (endpoint !== undefined) {
        logVerification(
          `host route: room=${message.chatId} unbound -> establishing session=${owner}`
        );
        endpoint.deliver(message);
        return;
      }
      this.refuseUnknown(message, owner);
      return;
    }

    const endpoint = this.endpoints.get(binding.sessionFile);
    if (endpoint !== undefined) {
      logVerification(
        `host route: room=${message.chatId} -> bound session=${binding.sessionFile}`
      );
      endpoint.deliver(message);
      return;
    }

    this.enqueue(binding.sessionFile, message, binding);
  }

  private refuseUnknown(message: ExternalMessage, owner: string | undefined): void {
    logVerification(
      `chat event refused: room=${message.chatId} has no binding and no session is available to create one`
    );
    const text = owner
      ? `🔗 This room is not bound, and the session that established the bridge (${sessionLabel({ sessionFile: owner })}) is not running. Open that session (or run \`/matrix-bridge bind\` in the one that should serve this room) and send again.`
      : "🔗 This room is not bound and no pi session is available. Open a session and run `/matrix-bridge bind` there.";
    this.noticeRefusal(message.chatId, message.transport, text);
  }

  private enqueue(sessionFile: string, message: ExternalMessage, binding: ReturnType<typeof bindingForRoom>): void {
    const queue = this.queued.get(sessionFile) ?? [];
    queue.push(message);
    while (queue.length > MAX_QUEUED_PER_SESSION) queue.shift();
    this.queued.set(sessionFile, queue);
    logVerification(
      `chat event queued: room=${message.chatId} is bound to ${sessionFile}, which is not running (queue=${queue.length})`
    );

    void this.openQueuedSession(sessionFile, binding, message, queue.length);
  }

  /**
   * Open the session a room is bound to instead of letting the message wait.
   *
   * Opening is enough: the session runtime starts, its bridge extension
   * registers with this host, and `register()` flushes the queue through the
   * normal delivery path. The message is therefore never itself used as a
   * prompt — that would either duplicate it or start a turn whose reply has no
   * chat context to go back to.
   */
  private async openQueuedSession(
    sessionFile: string,
    binding: ReturnType<typeof bindingForRoom>,
    message: ExternalMessage,
    queueLength: number
  ): Promise<void> {
    const label = binding !== undefined ? sessionLabel(binding) : sessionFile;
    const sessionId = binding?.sessionId;
    const cwd = binding?.cwd;

    const now = Date.now();
    const lastAttempt = this.wakeAttemptedAt.get(sessionFile) ?? 0;
    const canTry =
      sessionId !== undefined &&
      cwd !== undefined &&
      !this.waking.has(sessionFile) &&
      now - lastAttempt >= WAKE_RETRY_INTERVAL_MS;

    let result: "opened" | "unavailable" | "failed" | "skipped" = "skipped";
    if (canTry) {
      this.waking.add(sessionFile);
      this.wakeAttemptedAt.set(sessionFile, now);
      try {
        result = await openSession({ sessionId, cwd });
      } finally {
        this.waking.delete(sessionFile);
      }
    }

    // A successful open is followed by the session's own queue notice once it
    // registers, so the room only needs to hear about the cases that wait.
    if (result === "opened") {
      this.queueNoticedAt.delete(sessionFile);
      this.transportManager
        .sendMessage(
          message.chatId,
          message.transport,
          `⏳ pi session **${label}** was not running — starting it (${queueLength} message(s) waiting).`
        )
        .catch(() => {});
      return;
    }

    if (Date.now() - (this.queueNoticedAt.get(sessionFile) ?? 0) < QUEUE_NOTICE_INTERVAL_MS) return;
    this.queueNoticedAt.set(sessionFile, Date.now());
    this.transportManager
      .sendMessage(
        message.chatId,
        message.transport,
        `⏳ pi session **${label}** is not running — message queued (${queueLength} waiting). It is delivered when that session is opened.`
      )
      .catch(() => {});
  }


  private noticeRefusal(roomId: string, transport: string, text: string): void {
    this.transportManager.sendMessage(roomId, transport, text).catch(() => {});
  }
}

const g = global as unknown as { __matrixBridgeHost?: BridgeHost };

/** The process-wide host, created on first use. */
export function getHost(): BridgeHost {
  if (g.__matrixBridgeHost === undefined) g.__matrixBridgeHost = new BridgeHost();
  return g.__matrixBridgeHost;
}
