import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, shouldAutoConnect } from "./config.js";
import { extractTextFromMessage, extractThinkingFromMessage, formatAskQuestions, formatThinking, formatToolCall, formatToolResult, hasToolCalls, splitMessage } from "./formatting.js";
import { answerHint, buildAskOutcome, parseAskAnswers, renderAskAnswersText } from "./ask.js";
import { formatContextUsage } from "./formatting.js";
import { chatCommand } from "./chat-commands.js";
import { queueReason } from "./delivery.js";
import { createPendingMessages } from "./pending-messages.js";
import { logVerification } from "./transports/verification.js";
import type { AskRequest } from "./ask.js";
import { bind, bindingForRoom, bindingForSession, loadBindings, resolveRoute, saveBindings, sessionLabel } from "./bindings.js";
import type { RoomBinding } from "./bindings.js";
import { getHost, type HostHooks } from "./host.js";
import { acquireLock, readLockFile, releaseLock } from "./lock.js";
import type { ExternalMessage, PendingRemoteChat, TransportStatus } from "./types.js";
import { findBridgeCommand, type BridgeCommandContext, type CommandUI } from "./commands.js";
import { openMainMenu } from "./ui/main-menu.js";
import { createStatusWidget } from "./ui/status-widget.js";

/**
 * Custom message type pi-web uses to record answers to an ask_user question set.
 * Sending it from here makes the transcript (and the web UI reading it) agree
 * with a submission made in the browser form.
 */
const ASK_USER_ANSWERS_CUSTOM_TYPE = "pi-web.ask.answers";

/** The question set the chat may still answer, if one is outstanding. */
let pendingAsk: AskRequest | null = null;

/**
 * Command that performs the reload. pi cannot reload while the agent runs and a
 * chat message arrives outside any command handler, so the reload is dispatched
 * as a command: immediately when idle, from `agent_settled` when mid-turn.
 */
const RELOAD_COMMAND = "bridge-reload";

/** Set when a chat asked to reload during a turn. */
let reloadRequested = false;

/** Deferred `!compact`, run once the current turn settles. */
let compactRequestedFor: { chatId: string; transport: string } | null = null;

/** An ask answer set accepted during a turn, to be submitted once it settles. */
let queuedAskOutcome: {
  outcome: ReturnType<typeof buildAskOutcome>;
  chat: ExternalMessage;
} | null = null;

/** Chat messages that arrived while pi refused prompts (compaction in flight). */
const pendingChatMessages = createPendingMessages<ExternalMessage>();
let compactionInFlight = false;

/** Min interval between in-place edits of a live streamed message. */
const STREAM_EDIT_THROTTLE_MS = 900;

/** Tracks one edit-in-place streamed message (thinking or response) for a turn. */
interface StreamState {
  msgId: string | null;
  lastText: string;
  lastEditAt: number;
}

/**
 * pi-matrix-bridge extension
 * Bridges Matrix into pi.
 */
export default function (pi: ExtensionAPI): void {
  // Process-wide: the Matrix client, its auth and every loaded session runtime
  // live on the host, so a session being stopped or reloaded cannot take the
  // connection (or another room's delivery) down with it.
  const host = getHost();
  const transportManager = host.transportManager;
  const auth = host.auth;
  let pendingRemoteChat: PendingRemoteChat | null = null;
  let ctx: ExtensionContext;
  let hooks: HostHooks | undefined;
  /** Most recent chat this session saw, for a bare `/matrix-bridge bind`. */
  let lastChat: { chatId: string; transport: string } | null = null;

  /**
   * Identity of this pi session for the 1:1 bindings: its transcript file,
   * which survives restarts and `/resume`. Ephemeral sessions (no file) fall
   * back to the session id, which is only as stable as the process.
   */
  function sessionKey(): string {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file) return file;
    return `session:${ctx?.sessionManager?.getSessionId?.() ?? "unknown"}`;
  }

  function sessionDisplayName(): string | undefined {
    try {
      return ctx.sessionManager.getSessionName();
    } catch {
      return undefined;
    }
  }

  function sessionRequest() {
    const key = sessionKey();
    return {
      sessionFile: key,
      sessionId: ctx?.sessionManager?.getSessionId?.(),
      sessionName: sessionDisplayName(),
      cwd: ctx?.sessionManager?.getCwd?.(),
    };
  }

  /** Owner recorded in the lock file (may be another process/session). */
  function readLockOwner(): string | undefined {
    try {
      return readLockFile()?.owner;
    } catch {
      return undefined;
    }
  }

  /** Owner label for a lock owner string (session file or `instance:…`). */
  function ownerLabel(owner: string | undefined): string {
    if (!owner) return "none";
    return owner.startsWith("session:") || owner.startsWith("instance:")
      ? owner
      : sessionLabel({ sessionFile: owner });
  }

  /** Send into a room, best-effort: a notice must never break routing. */
  function noticeRoom(roomId: string, transport: string, text: string): void {
    transportManager.sendMessage(roomId, transport, text).catch(() => {});
  }

  /**
   * Outbound guard: only the session that currently owns a room may answer it.
   *
   * `lastChat` (and the streaming bookkeeping built on it) remembers where a
   * message came from. That memory must not outrank the binding: if the room was
   * rebound to another session meanwhile, this session's replies must stop here
   * instead of landing in someone else's room.
   */
  function roomIsOurs(chatId: string): boolean {
    const binding = bindingForRoom(loadBindings(), chatId);
    return binding !== undefined && binding.sessionFile === sessionKey();
  }

  function sendTo(chatId: string, transport: string, text: string): Promise<string> {
    if (!roomIsOurs(chatId)) {
      logVerification(
        `outbound dropped: room=${chatId} is no longer bound to this session (${sessionKey()})`
      );
      return Promise.resolve("");
    }
    return transportManager.sendMessage(chatId, transport, text);
  }

  /**
   * Adapter that hands the shared subcommands (./commands.ts) everything they
   * need from this session runtime. The interactive menu builds the same
   * context, so menu and slash command run identical code.
   */
  function bridgeContext(context: ExtensionContext): BridgeCommandContext {
    return {
      ui: context.ui as unknown as CommandUI,
      host,
      transportManager,
      auth,
      updateWidget,
      sessionKey,
      sessionRequest,
      lastChat: () => lastChat,
      notifyRoom: noticeRoom,
      interactive: false,
    };
  }

  /** Last refusal notice per room, so retries do not spam the room. */
  const refusalNoticedAt = new Map<string, number>();
  const REFUSAL_NOTICE_INTERVAL_MS = 60_000;

  function noticeRefusal(roomId: string, transport: string, text: string): void {
    const now = Date.now();
    const last = refusalNoticedAt.get(roomId);
    if (last !== undefined && now - last < REFUSAL_NOTICE_INTERVAL_MS) return;
    refusalNoticedAt.set(roomId, now);
    noticeRoom(roomId, transport, text);
  }

  /**
   * Decide who serves an inbound room message, creating the 1:1 association
   * when both sides are free.
   *
   * The bridge holds one Matrix connection, so only the session that owns the
   * transport can serve a room. A room bound to another session is therefore
   * refused here (with a notice in the room) instead of being answered by the
   * wrong session — which is what used to happen.
   */
  function routeInbound(
    roomId: string,
    transport: string
  ): { deliver: true; binding: RoomBinding } | { deliver: false; binding: RoomBinding | undefined; reason: "foreign" | "conflict" } {
    const key = sessionKey();
    const store = loadBindings();
    const decision = resolveRoute(store, roomId, key);

    if (decision.action === "deliver") return { deliver: true, binding: decision.binding };
    if (decision.action === "foreign") return { deliver: false, binding: decision.binding, reason: "foreign" };
    if (decision.action === "session-busy") return { deliver: false, binding: decision.binding, reason: "conflict" };

    const outcome = bind(store, { roomId, transport, ...sessionRequest() });
    if (outcome.kind === "conflict") {
      // Another process bound the room between the read and the write.
      return { deliver: false, binding: outcome.conflicts[0], reason: "conflict" };
    }
    saveBindings(store);
    logVerification(`binding created: room=${roomId} session=${key}`);
    return { deliver: true, binding: outcome.binding };
  }

  // Live streaming state — thinking and the response each get one message that's
  // edited in place as tokens arrive, so the user can read along and steer/stop.
  const thinkingStream: StreamState = { msgId: null, lastText: "", lastEditAt: 0 };
  const responseStream: StreamState = { msgId: null, lastText: "", lastEditAt: 0 };
  let streamEditInFlight = false;
  let turnShowThinking = false;
  // The response message renders the streamed text plus per-tool blocks. Each
  // block shows the call the moment the tool starts running (some take seconds),
  // then gets its output appended when the tool finishes. Keyed by toolCallId so
  // parallel tools pair correctly.
  let streamedText = "";
  let toolEntries: { id: string; text: string }[] = [];
  let turnShowTools = false;

  /**
   * Update status widget
   */
  function updateWidget(): void {
    const config = loadConfig();

    if (config.showWidget === false) {
      ctx.ui.setWidget("matrix-bridge-status", undefined);
      return;
    }

    const stats = auth.getStats();
    const transports: TransportStatus[] = transportManager
      .getStatus()
      .map((s) => ({
        type: s.type,
        connected: s.connected,
      }));

    const widget = createStatusWidget(transports, stats.usersByTransport);
    if (widget) {
      ctx.ui.setWidget("matrix-bridge-status", [widget]);
    } else {
      ctx.ui.setWidget("matrix-bridge-status", undefined);
    }
  }

  /**
   * Build the read-only summary shown by the `/session` admin command.
   * Everything here is on the base ExtensionContext (plus pi.getThinkingLevel).
   */
  function formatSessionInfo(): string {
    const sm = ctx.sessionManager;
    const usage = ctx.getContextUsage();

    const lines = [
      "━━━ Session ━━━",
      `Model: ${ctx.model?.name ?? "unknown"}`,
      `Thinking: ${pi.getThinkingLevel()}`,
    ];

    if (usage) {
      const tokens = usage.tokens != null ? usage.tokens.toLocaleString() : "?";
      const window = usage.contextWindow.toLocaleString();
      const pct = usage.percent != null ? ` (${usage.percent.toFixed(0)}%)` : "";
      lines.push(`Context: ${tokens} / ${window}${pct}`);
    }

    lines.push(`Entries: ${sm.getEntries().length}`);
    const name = sm.getSessionName();
    if (name) lines.push(`Name: ${name}`);
    lines.push(`Status: ${ctx.isIdle() ? "idle" : "working"}`);
    const binding = bindingForSession(loadBindings(), sessionKey());
    lines.push(`Room: ${binding ? `${binding.transport}:${binding.roomId}` : "none"}`);

    return lines.join("\n");
  }

  /**
   * /shutdown — the ack reply is already sent; gracefully stop pi. Under a
   * systemd unit with Restart=always this relaunches into a fresh session.
   */
  function handleShutdown(): void {
    ctx.shutdown();
  }

  /**
   * Send or edit-in-place a streamed message, throttling edits. The first push
   * sends immediately; later pushes for the same stream edit the same message.
   */
  async function pushStream(
    chat: PendingRemoteChat,
    state: StreamState,
    text: string,
    force = false
  ): Promise<void> {
    if (!text || text === state.lastText) return;
    const now = Date.now();
    if (!force && state.msgId && now - state.lastEditAt < STREAM_EDIT_THROTTLE_MS) return;

    if (!state.msgId) {
      state.msgId = await sendTo(chat.chatId, chat.transport, text);
    } else {
      await transportManager.editMessage(chat.chatId, chat.transport, state.msgId, text);
    }
    state.lastText = text;
    state.lastEditAt = now;
  }

  /**
   * Render the response message: the streamed text plus each tool's call line
   * (and its output once it finishes), in start order.
   */
  function renderResponse(): string {
    const parts: string[] = [];
    if (streamedText) parts.push(streamedText);
    if (toolEntries.length) parts.push(toolEntries.map((e) => e.text).join("\n"));
    return parts.join("\n\n");
  }

  /**
   * Push the current response render to its message. `force` bypasses the edit
   * throttle (used when a tool starts/finishes, so it appears immediately).
   */
  async function pushResponse(chat: PendingRemoteChat, force = false): Promise<void> {
    await pushStream(chat, responseStream, renderResponse(), force);
  }

  /**
   * Hand a chat message to the agent, queueing it while compaction runs.
   *
   * `prompt()` throws "Cannot submit a prompt while compaction is in progress"
   * before it considers `deliverAs`, so mid-compaction messages have to wait;
   * the rejection used to be unhandled and the message vanished.
   */
  function forwardToAgent(msg: ExternalMessage): void {
    const reason = queueReason(ctx.isIdle(), compactionInFlight);
    if (reason) {
      pendingChatMessages.push(msg);
      logVerification(`chat event queued (${reason}): queue=${pendingChatMessages.size()}`);
      if (reason === "compaction") {
        // A turn looks busy on its own; compaction can run while nothing visibly
        // happens, so say why the message is waiting.
        transportManager
          .sendMessage(
            msg.chatId,
            msg.transport,
            `⏳ Compaction is running — queued (${pendingChatMessages.size()} waiting).`
          )
          .catch(() => {});
      }
      return;
    }

    pendingRemoteChat = {
      chatId: msg.chatId,
      transport: msg.transport,
      username: msg.username,
      messageId: msg.messageId,
    };

    const taggedMessage = `[📱 @${msg.username} via ${msg.transport}]: ${msg.content}`;
    // Never `deliverAs: "followUp"`: pi would run the message as a separate turn
    // after `turn_end`, which is exactly where the routing to this chat is
    // cleared again — the follow-up turn's answer would go nowhere. Queuing in
    // the bridge and delivering when settled keeps routing and delivery together.
    //
    // `pi.sendUserMessage()` returns void, so a rejection inside pi cannot be
    // observed here — hence the guard above rather than a catch here.
    logVerification(`chat event -> agent: room=${msg.chatId}`);
    pi.sendUserMessage(taggedMessage);
  }

  /**
   * Submit an ask answer set as the custom message the browser form produces.
   *
   * Routing is set first: turn_end clears it after sending a reply, so a turn
   * started later would have nowhere to send its answer.
   */
  function submitAskOutcome(outcome: ReturnType<typeof buildAskOutcome>, chat: ExternalMessage): void {
    pendingRemoteChat = {
      chatId: chat.chatId,
      transport: chat.transport,
      username: chat.username,
      messageId: chat.messageId,
    };
    pi.sendMessage(
      {
        customType: ASK_USER_ANSWERS_CUSTOM_TYPE,
        content: renderAskAnswersText(outcome),
        display: true,
        details: outcome,
      },
      { triggerTurn: true }
    );
  }

  /**
   * Replay chat messages held back by a compaction.
   *
   * Only sends once the session is genuinely idle: `session_compact` is emitted
   * *before* pi clears its manual-compaction state, so a prompt from that
   * handler is still refused. Retries until the session settles instead of
   * dropping the queued messages.
   */
  function flushPendingChatMessages(attempt = 0): void {
    if (compactionInFlight || pendingChatMessages.size() === 0) return;
    if (!ctx.isIdle()) {
      if (attempt < 120) {
        setTimeout(() => flushPendingChatMessages(attempt + 1), 500);
      } else {
        logVerification(`chat queue STUCK: ${pendingChatMessages.size()} message(s) not delivered`);
      }
      return;
    }
    const queued = pendingChatMessages.drain();
    logVerification(`chat queue flushing: ${queued.length} message(s)`);
    for (const message of queued) {
      forwardToAgent(message);
    }
  }

  /**
   * Compact the context and report the result into the chat that asked for it.
   *
   * `ctx.compact()` is fire-and-forget with callbacks, so the outcome is only
   * known later — the chat gets a "compacting" line and then the result, which
   * matters because a compaction that silently fails would look like nothing
   * happened.
   */
  function runCompaction(chatId: string, transport: string): void {
    const before = ctx.getContextUsage();
    const reply = (text: string): void => {
      transportManager
        .sendMessage(chatId, transport, text)
        .catch((err) => ctx.ui.notify(`Failed to send compaction status: ${(err as Error).message}`, "warning"));
    };

    reply(`🗜️ Compacting${before ? ` (was ${formatContextUsage(before)})` : ""}…`);
    logVerification("chat command: compact");

    try {
      ctx.compact({
        onComplete: () => {
          const after = ctx.getContextUsage();
          reply(`✅ Context compacted${after ? ` — now ${formatContextUsage(after)}` : ""}.`);
          logVerification("chat command: compact done");
        },
        onError: (err: Error) => {
          reply(`❌ Compaction failed: ${err.message}`);
          logVerification(`chat command: compact FAILED: ${err.message}`);
        },
      });
    } catch (err) {
      reply(`❌ Compaction failed: ${(err as Error).message}`);
      logVerification(`chat command: compact FAILED: ${(err as Error).message}`);
    }
  }

  /**
   * Force the response message to re-render immediately, guarded against
   * overlapping edits. Used by tool start/end events. If a render is already in
   * flight the new state is still captured in toolEntries and shown by the next
   * render (or turn_end), so nothing is lost.
   */
  async function flushResponse(): Promise<void> {
    if (!pendingRemoteChat || streamEditInFlight) return;
    const chat = pendingRemoteChat;
    streamEditInFlight = true;
    try {
      await pushResponse(chat, true);
      transportManager.sendTyping(chat.chatId, chat.transport).catch(() => {});
    } catch (_err) {
      // best-effort
    } finally {
      streamEditInFlight = false;
    }
  }

  /**
   * Initialize extension
   */
  /**
   * Chat-driven reload. Registered as a command because that is the only place
   * `ctx.reload()` may be awaited; a chat message arrives from the Matrix sync
   * loop, where pi is not in a reloadable context.
   */
  pi.registerCommand(RELOAD_COMMAND, {
    description: "Reload extensions, skills, prompts and themes (used by the chat !reload)",
    handler: async (_args, commandContext) => {
      await commandContext.reload();
      return;
    },
  });

  pi.on("agent_settled", () => {
    if (queuedAskOutcome) {
      const held = queuedAskOutcome;
      queuedAskOutcome = null;
      logVerification("ask answers: submitting held outcome");
      submitAskOutcome(held.outcome, held.chat);
      return;
    }
    flushPendingChatMessages();
    if (compactRequestedFor) {
      const target = compactRequestedFor;
      compactRequestedFor = null;
      runCompaction(target.chatId, target.transport);
    }
    if (!reloadRequested) return;
    reloadRequested = false;
    // Dispatch as a command, not model input, so no turn is started for it.
    pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
  });

  /**
   * Serve one inbound message for *this* session.
   *
   * The host already looked up the room's binding and only calls this
   * endpoint for the session the room belongs to (or for an unbound room,
   * where this endpoint creates the association).
   */
  async function handleInboundMessage(msg: ExternalMessage): Promise<void> {
    lastChat = { chatId: msg.chatId, transport: msg.transport };

    const route = routeInbound(msg.chatId, msg.transport);
    if (!route.deliver) {
      const session = ownerLabel(sessionKey());
      if (route.reason === "foreign" && route.binding) {
        logVerification(
          `chat event refused: room=${msg.chatId} is bound to ${sessionLabel(route.binding)}`
        );
        noticeRefusal(
          msg.chatId,
          msg.transport,
          [
            `🔗 This room belongs to pi session **${sessionLabel(route.binding)}**`,
            route.binding.cwd ? ` (${route.binding.cwd})` : "",
            `, but the Matrix connection is currently held by **${session}**. The message was not delivered.`,
            "",
            `Move the connection there with \`/matrix-bridge connect --force\` in that session,`,
            `or take this room over with \`/matrix-bridge bind --force\` in the session holding the connection.`,
          ].join("")
        );
      } else {
        logVerification(
          `chat event refused: session ${sessionKey()} is already bound to room ${route.binding?.roomId}`
        );
        noticeRefusal(
          msg.chatId,
          msg.transport,
          [
            `🔗 This room is not bound, and pi session **${session}** already serves`,
            route.binding ? ` **${route.binding.transport}:${route.binding.roomId}**.` : " another room.",
            " The message was not delivered.",
            "",
            "Run `/matrix-bridge bind --force` in this session to move it here.",
          ].join("")
        );
      }
      return;
    }

    // "stop" interrupts the current turn. Accept a bare word or a / or !
    // prefix ("stop", "/stop", "!stop"). It's a reserved word for any
    // authorized user (onMessage only fires post-auth) and is not forwarded
    // to the agent.
    const stripped = msg.content.trim().replace(/^[/!]/, "").toLowerCase();
    if (stripped === "stop") {
      if (!ctx.isIdle()) ctx.abort();
      // Clear the typing indicator left over from the interrupted turn so the
      // client stops showing the "thinking" animation immediately.
      transportManager.stopTyping(msg.chatId, msg.transport).catch(() => {});
      transportManager
        .sendMessage(msg.chatId, msg.transport, "⏹️ Stopped the current turn.")
        .catch((err) =>
          ctx.ui.notify(`Failed to send stop ack: ${(err as Error).message}`, "error")
        );
      return;
    }

    // Answers to an outstanding ask_user question set are delivered as the
    // same custom message the browser form produces, so the agent and the web
    // UI both see a submitted answer rather than stray chat text.
    if (pendingAsk) {
      const ask = pendingAsk;
      const skip = stripped === "skip";
      const answers = skip ? [] : parseAskAnswers(msg.content, ask);
      if (skip || answers) {
        const outcome = buildAskOutcome(
          ask,
          answers ?? [],
          new Date().toISOString(),
          skip ? "cancelled" : "submitted"
        );
        const reason = queueReason(ctx.isIdle(), compactionInFlight);
        if (reason) {
          // Submitting now would start a turn after this one ends, where the
          // routing has already been cleared. Hold the outcome instead and
          // submit it once the agent settles; the ask stays answered.
          queuedAskOutcome = { outcome, chat: msg };
          pendingAsk = null;
          await transportManager
            .sendMessage(
              msg.chatId,
              msg.transport,
              reason === "compaction"
                ? "⏳ Compaction is running — answers held until it finishes."
                : "⏳ Answers held until the current turn finishes."
            )
            .catch(() => {});
          return;
        }
        pendingAsk = null;
        submitAskOutcome(outcome, msg);
        transportManager
          .sendMessage(
            msg.chatId,
            msg.transport,
            `✅ ${skip ? "Skipped" : "Answers submitted"} (${outcome.answeredCount}/${outcome.questions.length} answered).`
          )
          .catch((err) =>
            ctx.ui.notify(`Failed to send answer ack: ${(err as Error).message}`, "error")
          );
        return;
      }
    }

    // `!reload` / `/reload` from the chat reloads pi (extensions, skills,
    // prompts). Acknowledge first: the reload tears this runtime down.
    const command = chatCommand(msg.content);

    if (command?.name === "compact") {
      if (ctx.isIdle()) {
        runCompaction(msg.chatId, msg.transport);
      } else {
        // Compacting mid-turn would race the running request; defer it.
        compactRequestedFor = { chatId: msg.chatId, transport: msg.transport };
        await transportManager
          .sendMessage(msg.chatId, msg.transport, "🗜️ Compacting once this turn finishes…")
          .catch(() => {});
      }
      return;
    }

    if (command?.name === "steer") {
      const instruction = command.arg.trim();
      if (!instruction) {
        await transportManager
          .sendMessage(msg.chatId, msg.transport, "Usage: `!steer <instruction for the running turn>`")
          .catch(() => {});
        return;
      }
      if (compactionInFlight) {
        pendingChatMessages.push({ ...msg, content: instruction });
        await transportManager
          .sendMessage(
            msg.chatId,
            msg.transport,
            `⏳ Compaction is running — queued as a normal message (${pendingChatMessages.size()} waiting).`
          )
          .catch(() => {});
        return;
      }
      if (ctx.isIdle()) {
        // Nothing to steer into; deliver it rather than swallow it.
        forwardToAgent({ ...msg, content: instruction });
        await transportManager
          .sendMessage(msg.chatId, msg.transport, "▶️ No turn running — sent as a normal message.")
          .catch(() => {});
        return;
      }
      pendingRemoteChat = {
        chatId: msg.chatId,
        transport: msg.transport,
        username: msg.username,
        messageId: msg.messageId,
      };
      logVerification("chat command: steer");
      pi.sendUserMessage(`[📱 @${msg.username} via ${msg.transport}]: ${instruction}`, {
        deliverAs: "steer",
      });
      await transportManager
        .sendMessage(msg.chatId, msg.transport, "🎯 Steered into the running turn.")
        .catch(() => {});
      return;
    }

    if (command?.name === "reload") {
      const idle = ctx.isIdle();
      logVerification(`chat command: ${RELOAD_COMMAND} (${idle ? "idle" : "mid-turn"})`);
      // Await the ack: reload tears this runtime down (the process-wide host and
      // its transport survive), and an un-awaited send is lost, leaving the
      // room silent about a successful reload.
      try {
        await sendTo(
          msg.chatId,
          msg.transport,
          idle
            ? "🔄 Reloading the pi runtime…"
            : "🔄 Reloading once this turn finishes…"
        );
      } catch (err) {
        ctx.ui.notify(`Failed to send reload ack: ${(err as Error).message}`, "warning");
      }
      if (idle) {
        pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
      } else {
        // Mid-turn: the settled handler dispatches once the turn ends, so the
        // reload cannot interrupt running work.
        reloadRequested = true;
      }
      return;
    }

    forwardToAgent(msg);
  }

  pi.on("session_start", async (_event, context) => {
    ctx = context;
    lastChat = null;

    // This session runtime joins the process-wide host. It gets only the
    // messages of the room it is bound to; the host queues messages for bound
    // sessions that are not loaded and flushes them on register().
    hooks = {
      notify: (message, level) => ctx.ui.notify(message, level ?? "info"),
      shutdown: handleShutdown,
      sessionInfo: formatSessionInfo,
    };
    const endpoint = {
      sessionFile: sessionKey(),
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.sessionManager.getCwd(),
      name: sessionDisplayName,
      deliver: (msg: ExternalMessage) => {
        void handleInboundMessage(msg).catch((err) => {
          ctx.ui.notify(`❌ Inbound routing failed: ${(err as Error).message}`, "error");
        });
      },
    };
    host.register(endpoint, hooks);

    const config = loadConfig();
    if (host.ensureMatrix() === undefined) {
      updateWidget();
      return;
    }

    // Auto-connect if configured and this process does not hold the connection
    // yet. The transport is process-wide, so only the first session to ask
    // connects; a later session never restarts or steals it.
    if (host.isConnected) {
      updateWidget();
      return;
    }
    if (!shouldAutoConnect(config)) {
      updateWidget();
      return;
    }
    if (!acquireLock({ owner: sessionKey() })) {
      const owner = readLockOwner();
      logVerification(
        `auto-connect skipped: transport owner is ${ownerLabel(owner)} — this session is ${ownerLabel(sessionKey())}`
      );
      ctx.ui.notify(
        `ℹ️ matrix-bridge: ${ownerLabel(owner)} already holds the connection — skipping auto-connect here`,
        "info"
      );
      updateWidget();
      return;
    }
    try {
      await host.connect(sessionKey());
      updateWidget();
    } catch (err) {
      releaseLock(sessionKey());
      ctx.ui.notify(`⚠️ Some transports failed to connect: ${(err as Error).message}`, "warning");
    }

    updateWidget();
  });

  // pi refuses prompts while compacting, so track it and hold chat messages.
  pi.on("session_before_compact", () => {
    compactionInFlight = true;
  });

  const afterCompaction = (): void => {
    compactionInFlight = false;
    // One tick later: emission precedes pi clearing its compaction state.
    setTimeout(() => flushPendingChatMessages(), 0);
  };

  pi.on("session_compact", afterCompaction);
  pi.on("session_compact_failed", afterCompaction);

  /**
   * Handle turn start - send typing indicator
   */
  pi.on("turn_start", async (_event, _context) => {
    // Reset per-turn streaming state and cache the toggle for the hot path
    // (message_update fires per token — avoid a config file read each time).
    thinkingStream.msgId = null;
    thinkingStream.lastText = "";
    thinkingStream.lastEditAt = 0;
    responseStream.msgId = null;
    responseStream.lastText = "";
    responseStream.lastEditAt = 0;
    streamEditInFlight = false;
    streamedText = "";
    toolEntries = [];
    const cfg = loadConfig();
    turnShowThinking = cfg.hideThinking !== true;
    turnShowTools = cfg.hideToolCalls !== true;

    if (pendingRemoteChat) {
      try {
        await transportManager.sendTyping(
          pendingRemoteChat.chatId,
          pendingRemoteChat.transport
        );
      } catch (_err) {
        // Ignore typing indicator errors
      }
    }
  });

  /**
   * Stream live — edit a 💭 message as the reasoning grows and a separate
   * message as the response text grows, so the user can follow along and
   * steer/stop a wrong turn before it commits.
   */
  pi.on("message_update", async (event, _context) => {
    if (!pendingRemoteChat || streamEditInFlight) return;

    const message = event.message as AssistantMessage;
    if (!Array.isArray(message?.content)) return;

    const chat = pendingRemoteChat;
    streamEditInFlight = true;
    try {
      if (turnShowThinking) {
        const thinking = extractThinkingFromMessage(message);
        if (thinking) await pushStream(chat, thinkingStream, formatThinking(thinking));
      }

      streamedText = extractTextFromMessage(message).trim();
      await pushResponse(chat);

      // Keep the typing indicator alive alongside the streamed messages.
      if (thinkingStream.msgId || responseStream.msgId) {
        transportManager.sendTyping(chat.chatId, chat.transport).catch(() => {});
      }
    } catch (_err) {
      // Streaming is best-effort — ignore transient send/edit errors.
    } finally {
      streamEditInFlight = false;
    }
  });

  /**
   * Show each tool call the moment it starts running (some tools take seconds),
   * appended to the live response message.
   */
  pi.on("tool_execution_start", async (event, _context) => {
    if (!pendingRemoteChat || !turnShowTools) return;

    // Record first so it's never lost — turn_end renders from toolEntries even if
    // the live edit below is skipped (e.g. a render is mid-flight).
    toolEntries.push({ id: event.toolCallId, text: formatToolCall(event.toolName, event.args) });
    await flushResponse();
  });

  /**
   * Append each tool's output under its call line once it finishes.
   */
  pi.on("tool_execution_end", async (event, _context) => {
    if (!pendingRemoteChat || !turnShowTools) return;

    const entry = toolEntries.find((e) => e.id === event.toolCallId);
    if (!entry) return;
    const output = formatToolResult(event.result, event.isError);
    if (output) entry.text += `\n${output}`;
    await flushResponse();
  });

  /**
   * Mirror ask_user requests into the chat.
   *
   * ask_user posts an interactive form in pi-web, terminates the run, and
   * delivers the answers later as a follow-up message. From Matrix the room
   * would otherwise see only a tool-call line and could not answer at all, so
   * the questions are rendered here as lettered options. A plain reply in the
   * chat then reaches the agent as a normal message, which is exactly what the
   * follow-up would have looked like.
   */
  pi.on("tool_result", async (event, _context) => {
    if (event.toolName !== "ask_user" || event.isError) return;
    const ask = (event.details as { ask?: { questions?: unknown[] } } | undefined)?.ask;
    if (!ask?.questions?.length) return;

    // Remembered so a reply in the chat can be delivered as a real answer; the
    // question set itself is durable in the transcript, but only this process
    // can submit an outcome.
    pendingAsk = ask as unknown as AskRequest;

    const chat = pendingRemoteChat;
    if (!chat) return; // ask was not started from a chat turn

    try {
      await sendTo(
        chat.chatId,
        chat.transport,
        `${formatAskQuestions(ask as Parameters<typeof formatAskQuestions>[0])}\n\n${answerHint()}`
      );
    } catch (err) {
      ctx.ui.notify(`⚠️ Could not post questions to chat: ${(err as Error).message}`, "warning");
    }
  });

  /**
   * Handle turn end - send response back to messenger
   */
  pi.on("turn_end", async (event, _context) => {
    if (!pendingRemoteChat) return;
    const chat = pendingRemoteChat;

    try {
      const message = event.message as AssistantMessage;
      const hasPendingTools = hasToolCalls(message);
      const config = loadConfig();

      // Finalize the streamed thinking message — the last live edit may have
      // been throttled, so push the complete reasoning once the turn ends.
      if (!config.hideThinking && thinkingStream.msgId) {
        const finalThinking = formatThinking(extractThinkingFromMessage(message));
        if (finalThinking !== thinkingStream.lastText) {
          await transportManager
            .editMessage(chat.chatId, chat.transport, thinkingStream.msgId, finalThinking)
            .catch(() => {});
        }
      }

      // Final response = streamed text plus the per-tool blocks (call + output)
      // accumulated from the tool execution events this turn.
      streamedText = extractTextFromMessage(message).trim();
      const fullText = renderResponse();

      if (!fullText) {
        // Nothing to send this turn (e.g. pure thinking, or hidden tool calls);
        // keep pendingRemoteChat so a future turn's response routes correctly.
        return;
      }

      if (responseStream.msgId) {
        // Finalize the streamed response message in place.
        if (fullText !== responseStream.lastText) {
          await transportManager.editMessage(
            chat.chatId,
            chat.transport,
            responseStream.msgId,
            fullText
          );
        }
      } else {
        // Nothing was streamed (e.g. a tool-only turn) — send it now, chunked.
        for (const chunk of splitMessage(fullText, 4000)) {
          await sendTo(chat.chatId, chat.transport, chunk);
        }
      }

      if (!hasPendingTools) {
        pendingRemoteChat = null;
      }
    } catch (err) {
      const transport = pendingRemoteChat?.transport ?? "unknown";
      ctx.ui.notify(
        `Failed to send response to ${transport}: ${(err as Error).message}`,
        "error"
      );
      pendingRemoteChat = null;
    }
  });

  /**
   * Cleanup on session exit — leave the process-wide host, nothing else.
   */
  pi.on("session_shutdown", async (_event, _context) => {
    // Only this runtime leaves the host. The transport (and the lock) stay with
    // the process so rooms bound to a session that is currently unloaded keep
    // queueing instead of being dropped; /matrix-bridge disconnect is the
    // explicit way to stop the connection.
    if (hooks !== undefined) host.unregister(sessionKey(), hooks);
    hooks = undefined;
  });

  /**
   * /matrix-bridge command - show status or manage connections
   */
  pi.registerCommand("matrix-bridge", {
    description: "Manage the Matrix bridge (menu|help|status|connect|disconnect|bind|unbind|binding|bindings|configure|verify|widget)",
    handler: async (args: string, context) => {
      const parts = args.trim().split(/\s+/).filter(p => p.length > 0);
      const subcommand = parts[0] || "";

    // No subcommand → open interactive menu
    if (!subcommand || subcommand === "menu") {
      const { interactive: _slash, ...menuContext } = bridgeContext(context);
      await openMainMenu(menuContext);
      return;
    }

    // Every shared subcommand lives in ./commands.ts, so the interactive menu
    // and the slash command cannot drift apart.
    const command = findBridgeCommand(subcommand);
    if (command !== undefined) {
      await command.run(parts.slice(1), bridgeContext(context));
      return;
    }
    context.ui.notify(`Unknown subcommand: ${subcommand}. Run /matrix-bridge help`, "warning");
    },
  });
}
