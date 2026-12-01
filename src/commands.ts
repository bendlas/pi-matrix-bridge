/**
 * commands.ts — one implementation per `/matrix-bridge` subcommand.
 *
 * The slash command and the interactive menu both dispatch through this table,
 * so a new subcommand only has to be added once. Slash commands pass their
 * arguments straight in; the menu collects the same arguments with prompts via
 * each command's optional `prompt()`. Anything the menu can do is therefore
 * exactly what the slash command does.
 */

import type { ChallengeAuth } from "./auth/challenge-auth.js";
import {
  bind,
  bindingForRoom,
  bindingForSession,
  formatBinding,
  loadBindings,
  saveBindings,
  sessionLabel,
  unbindByRoom,
  type BindRequest,
} from "./bindings.js";
import { loadConfig, saveConfig } from "./config.js";
import type { BridgeHost } from "./host.js";
import { acquireLock, currentOwner, readLockFile, releaseLock } from "./lock.js";
import { MatrixProvider } from "./transports/matrix.js";
import type { TransportManager } from "./transports/manager.js";
import { logVerification } from "./transports/verification.js";

// ── Types ───────────────────────────────────────────────────────────────────

export type NotifyLevel = "info" | "warning" | "error";

/** The slice of pi's UI the commands use (`ExtensionUIContext` satisfies it). */
export interface CommandUI {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, level: NotifyLevel): void;
}

export interface BridgeCommandContext {
  ui: CommandUI;
  host: BridgeHost;
  transportManager: TransportManager;
  auth: ChallengeAuth;
  updateWidget(): void;
  sessionKey(): string;
  /** Binding fields describing the current session (file, id, name, cwd). */
  sessionRequest(): Omit<BindRequest, "roomId" | "transport" | "boundAt">;
  /** Room that last messaged this session, if any. */
  lastChat(): { chatId: string; transport: string } | null;
  /** Best-effort notice into a room (never throws). */
  notifyRoom(roomId: string, transport: string, text: string): void;
  /** Slash-only subcommands that stay in the session extension (help output). */
  extraHelp?: string[];
  /** True when the menu drives the command, so usage errors can prompt instead. */
  interactive: boolean;
}

export interface BridgeCommand {
  name: string;
  /** One-line description for help and the menu. */
  summary: string;
  usage?: string;
  /**
   * Menu entry. Commands without one stay slash-only (they are per-connection
   * actions the menu handles itself, or they only make sense from chat).
   */
  menu?: string;
  /** Menu: collect arguments with prompts. `undefined` cancels. */
  prompt?(ctx: BridgeCommandContext): Promise<string[] | undefined>;
  run(args: string[], ctx: BridgeCommandContext): Promise<void>;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Owner label for a lock owner (session file or `session:…`/`instance:…`). */
export function ownerLabel(owner: string | undefined): string {
  if (!owner) return "none";
  return owner.startsWith("session:") || owner.startsWith("instance:")
    ? owner
    : sessionLabel({ sessionFile: owner });
}

function matrixTransport(ctx: BridgeCommandContext): MatrixProvider | undefined {
  const transport = ctx.transportManager.getTransport("matrix");
  return transport instanceof MatrixProvider ? transport : undefined;
}

function splitFlags(args: string[]): { flags: Set<string>; words: string[] } {
  const flags = new Set<string>();
  const words: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--")) flags.add(arg);
    else words.push(arg);
  }
  return { flags, words };
}

/** Pick one of a fixed set; the menu cancels on Escape, the slash path refuses. */
async function choose(
  ctx: BridgeCommandContext,
  title: string,
  options: string[]
): Promise<string | undefined> {
  if (options.length === 0) return undefined;
  if (options.length === 1) return options[0];
  return ctx.ui.select(title, options);
}

// ── connection ──────────────────────────────────────────────────────────────

const connect: BridgeCommand = {
  name: "connect",
  summary: "Connect to Matrix (--force to take over another process)",
  usage: "connect [--force]",
  async run(args, ctx) {
    const force = args.includes("--force");
    if (ctx.host.ensureMatrix() === undefined) {
      ctx.ui.notify(
        "❌ Matrix is not configured. Run /matrix-bridge configure matrix first.",
        "error"
      );
      return;
    }
    if (ctx.host.isConnected) {
      ctx.ui.notify("✅ Already connected (the connection belongs to this pi process).", "info");
      return;
    }
    if (!acquireLock({ owner: ctx.sessionKey(), force })) {
      const owner = ownerLabel(readLockFile()?.owner);
      ctx.ui.notify(
        `⚠️ ${owner} already holds the connection. Run /matrix-bridge connect --force to take it over.`,
        "warning"
      );
      return;
    }
    try {
      await ctx.host.connect(ctx.sessionKey());
      ctx.ui.notify("✅ Connected to all configured transports", "info");
      ctx.updateWidget();
    } catch (err) {
      releaseLock(ctx.sessionKey());
      ctx.ui.notify(`❌ Connection failed: ${(err as Error).message}`, "error");
    }
  },
};

const disconnect: BridgeCommand = {
  name: "disconnect",
  summary: "Disconnect from Matrix",
  async run(_args, ctx) {
    await ctx.host.disconnect();
    releaseLock(
      ctx.host.connectionOwnerSession ?? ctx.host.establishingSessionFile ?? ctx.sessionKey()
    );
    ctx.ui.notify("🔌 Disconnected from all transports", "info");
    ctx.updateWidget();
  },
};

const configure: BridgeCommand = {
  name: "configure",
  summary: "Configure Matrix (homeserver URL + access token)",
  usage: "configure matrix <homeserver-url> <access-token>",
  menu: "Configure Matrix",
  async prompt(ctx) {
    const url = await ctx.ui.input("Matrix homeserver URL (e.g. https://matrix.org)");
    if (!url) return undefined;
    const token = await ctx.ui.input("Matrix access token");
    if (!token) return undefined;
    return ["matrix", url, token];
  },
  async run(args, ctx) {
    const { words } = splitFlags(args);
    const platform = words[0];
    if (!platform) {
      ctx.ui.notify("Usage: /matrix-bridge configure matrix <homeserver-url> <access-token>", "error");
      return;
    }
    if (platform.toLowerCase() !== "matrix") {
      ctx.ui.notify(`❌ Unknown platform: ${platform}`, "error");
      return;
    }

    const [homeserverUrl, ...rest] = words.slice(1);
    const accessToken = rest.join(" ");
    if (!homeserverUrl || !accessToken) {
      ctx.ui.notify("Usage: /matrix-bridge configure matrix <homeserver-url> <access-token>", "error");
      return;
    }

    const config = loadConfig();
    config.matrix = { homeserverUrl, accessToken };
    saveConfig(config);

    // A re-configure replaces the transport (and its device), so the previous
    // provider is stopped, not stacked.
    const previous = matrixTransport(ctx);
    if (previous !== undefined) await previous.disconnect().catch(() => {});

    const provider = new MatrixProvider(config.matrix, ctx.auth);
    provider.onVerificationNotification((message, level) => {
      ctx.ui.notify(message, level);
    });
    ctx.host.adoptMatrix(provider);

    if (acquireLock({ owner: ctx.sessionKey() })) {
      try {
        await ctx.host.connect(ctx.sessionKey());
        ctx.ui.notify("✅ Matrix configured and connected", "info");
      } catch (err) {
        releaseLock(ctx.sessionKey());
        ctx.ui.notify(`⚠️ Matrix setup error: ${(err as Error).message}`, "error");
      }
    } else {
      ctx.ui.notify(
        "✅ Matrix configured (another process holds the connection — run /matrix-bridge connect later)",
        "info"
      );
    }
    ctx.updateWidget();
  },
};

// ── bindings ────────────────────────────────────────────────────────────────

const bindCommand: BridgeCommand = {
  name: "bind",
  summary: "Associate this session with a room (default: the room that last messaged it)",
  usage: "bind [<roomId>] [--force]",
  menu: "Bind this session to a room",
  async prompt(ctx) {
    const last = ctx.lastChat();
    const options: string[] = [];
    if (last !== null) options.push(`Last room that messaged this session (${last.chatId})`);
    options.push("Enter a room id…");

    const choice = await choose(ctx, "Bind this session to which room?", options);
    if (choice === undefined) return undefined;

    let roomId: string | undefined;
    if (choice.startsWith("Last room")) {
      roomId = last?.chatId;
    } else {
      roomId = await ctx.ui.input("Matrix room id", "!room:example.org");
    }
    if (!roomId) return undefined;

    const mode = await choose(ctx, "Move existing associations?", [
      "Bind (refuse if either side is taken)",
      "Bind with --force (move, and tell both rooms)",
    ]);
    if (mode === undefined) return undefined;
    return mode.includes("--force") ? [roomId, "--force"] : [roomId];
  },
  async run(args, ctx) {
    const { flags, words } = splitFlags(args);
    const force = flags.has("--force");
    const roomArg = words.join(" ").trim();
    const last = ctx.lastChat();
    const roomId = roomArg || last?.chatId;
    const transport = roomArg ? (last?.transport ?? "matrix") : last?.transport;

    if (!roomId || !transport) {
      ctx.ui.notify(
        "Usage: /matrix-bridge bind [<roomId>] [--force] — without a room id, uses the last room that messaged this session.",
        "warning"
      );
      return;
    }

    const key = ctx.sessionKey();
    const store = loadBindings();
    const previousRoom = bindingForRoom(store, roomId);
    const previousSession = bindingForSession(store, key);
    const outcome = bind(store, { roomId, transport, ...ctx.sessionRequest() }, { force });

    if (outcome.kind === "conflict") {
      const blockers = outcome.conflicts.map((b) =>
        b.roomId === roomId
          ? `room ${b.transport}:${b.roomId} belongs to session ${sessionLabel(b)}`
          : `session ${sessionLabel(b)} already serves room ${b.transport}:${b.roomId}`
      );
      ctx.ui.notify(
        `⚠️ Not bound: ${blockers.join("; ")}.\nAdd --force to move it (both rooms will be told).`,
        "warning"
      );
      return;
    }

    saveBindings(store);
    const bound = outcome.binding;
    logVerification(
      `binding ${outcome.kind}: room=${bound.roomId} session=${key} removed=${outcome.removed.map((b) => b.roomId).join(",") || "-"}`
    );

    if (outcome.kind !== "unchanged") {
      const wasSession = previousRoom && previousRoom.sessionFile !== key ? previousRoom : undefined;
      ctx.notifyRoom(
        bound.roomId,
        bound.transport,
        wasSession
          ? `🔗 Rebound to pi session **${sessionLabel(bound)}**${bound.cwd ? ` (${bound.cwd})` : ""} — previously **${sessionLabel(wasSession)}**.`
          : `🔗 Bound to pi session **${sessionLabel(bound)}**${bound.cwd ? ` (${bound.cwd})` : ""}.`
      );
      for (const removed of outcome.removed) {
        if (removed.roomId === bound.roomId) continue;
        ctx.notifyRoom(
          removed.roomId,
          removed.transport,
          `🔗 Unbound from pi session **${sessionLabel(removed)}**: that session now serves **${bound.transport}:${bound.roomId}**. Messages here are not delivered until this room is bound again.`
        );
      }
    }

    const summary =
      outcome.kind === "unchanged"
        ? `Already bound: ${formatBinding(bound)}`
        : `${outcome.kind === "updated" ? "Updated" : previousSession ? "Rebound" : "Bound"}: ${formatBinding(bound)}`;
    ctx.ui.notify(summary, "info");
    if (outcome.removed.length > 0) {
      ctx.ui.notify(
        `Moved: ${outcome.removed
          .map((b) => `${b.transport}:${b.roomId} (was ${sessionLabel(b)})`)
          .join(", ")}`,
        "info"
      );
    }
  },
};

const unbind: BridgeCommand = {
  name: "unbind",
  summary: "Remove a room ↔ session association (default: this session's)",
  usage: "unbind [<roomId>] [--force]",
  menu: "Unbind a room",
  async prompt(ctx) {
    const store = loadBindings();
    if (store.bindings.length === 0) {
      ctx.ui.notify("No associations yet.", "info");
      return undefined;
    }
    const sorted = store.bindings.slice().sort((a, b) => a.roomId.localeCompare(b.roomId));
    const labels = sorted.map(
      (b) => `${b.transport}:${b.roomId} ↔ ${sessionLabel(b)}${b.sessionFile === ctx.sessionKey() ? " (this session)" : ""}`
    );
    const choice = await choose(ctx, "Which association should be removed?", labels);
    if (choice === undefined) return undefined;
    const target = sorted[labels.indexOf(choice)];
    if (target.sessionFile === ctx.sessionKey()) return [target.roomId];

    const confirm = await choose(ctx, "That room belongs to another session. Remove it anyway?", [
      "Cancel",
      "Remove with --force (the room is told)",
    ]);
    if (confirm === undefined || confirm === "Cancel") return undefined;
    return [target.roomId, "--force"];
  },
  async run(args, ctx) {
    const { flags, words } = splitFlags(args);
    const force = flags.has("--force");
    const roomArg = words.join(" ").trim();
    const key = ctx.sessionKey();
    const store = loadBindings();
    const target = roomArg ? bindingForRoom(store, roomArg) : bindingForSession(store, key);

    if (target === undefined) {
      ctx.ui.notify(
        roomArg ? `No association for ${roomArg}.` : "This session is not bound to a room.",
        "info"
      );
      return;
    }
    if (target.sessionFile !== key && !force) {
      ctx.ui.notify(
        `⚠️ ${target.transport}:${target.roomId} is bound to ${sessionLabel(target)}. Run /matrix-bridge unbind ${target.roomId} --force to remove it.`,
        "warning"
      );
      return;
    }

    unbindByRoom(store, target.roomId);
    saveBindings(store);
    logVerification(`binding removed: room=${target.roomId} session=${target.sessionFile}`);
    ctx.notifyRoom(
      target.roomId,
      target.transport,
      `🔗 Unbound from pi session **${sessionLabel(target)}**. Messages here are not delivered until this room is bound again.`
    );
    ctx.ui.notify(`Removed: ${formatBinding(target)}`, "info");
  },
};

const binding: BridgeCommand = {
  name: "binding",
  summary: "Show this session's room",
  menu: "Show this session's room",
  async run(_args, ctx) {
    const own = bindingForSession(loadBindings(), ctx.sessionKey());
    const lines = ["━━━ This session ━━━", `Session: ${ownerLabel(ctx.sessionKey())}`];
    lines.push(`Room: ${own ? formatBinding(own) : "none"}`);
    lines.push(`Transport owner: ${ownerLabel(readLockFile()?.owner)}`);
    ctx.ui.notify(lines.join("\n"), "info");
  },
};

const bindings: BridgeCommand = {
  name: "bindings",
  summary: "List all room ↔ session associations",
  menu: "List all associations",
  async run(_args, ctx) {
    const store = loadBindings();
    const lines = ["━━━ Room ↔ session associations ━━━"];
    if (store.bindings.length === 0) {
      lines.push("No associations yet.");
    } else {
      for (const b of store.bindings.slice().sort((a, b) => a.roomId.localeCompare(b.roomId))) {
        const live = ctx.host.endpoints.has(b.sessionFile)
          ? "loaded"
          : "not loaded (messages queue)";
        lines.push(`• ${b.transport}:${b.roomId} ↔ ${sessionLabel(b)} — ${live}`);
      }
    }
    lines.push("", `This session: ${ownerLabel(ctx.sessionKey())}`);
    const owner = currentOwner() ?? readLockFile()?.owner;
    if (owner !== undefined) lines.push(`Transport owner: ${ownerLabel(owner)}`);
    lines.push(`Transport: ${ctx.host.isConnected ? "connected (process-wide)" : "disconnected"}`);
    lines.push(`Loaded sessions: ${ctx.host.endpoints.size}`);
    ctx.ui.notify(lines.join("\n"), "info");
  },
};

// ── crypto ──────────────────────────────────────────────────────────────────

const VERIFY_ACTIONS = [
  "List pending verifications",
  "Start verification with a device…",
  "Accept a verification by id…",
  "Report a mismatch by id…",
  "Cancel a verification by id…",
  "Auto-confirm SAS: on",
  "Auto-confirm SAS: off",
  "Cross-sign a device without SAS…",
];

const verify: BridgeCommand = {
  name: "verify",
  summary: "Device verification (list, accept, start, sign, auto on|off)",
  usage: "verify [list|start <device>|auto on|off|sign <device>|accept <id>|mismatch <id>|cancel <id>]",
  menu: "Verify this device (E2EE)…",
  async prompt(ctx) {
    const transport = matrixTransport(ctx);
    if (transport === undefined || !transport.isConnected || !transport.encryptionEnabled) {
      // Let run() explain precisely why verification is unavailable.
      return ["list"];
    }

    const pending = transport.listVerifications();
    const header =
      pending.length === 0
        ? "No verification in progress — start one in Element under Settings → Sessions."
        : `Pending: ${pending.map((v) => `${v.userId} ${v.deviceId ?? ""} [${v.phase}]`).join(", ")}`;
    ctx.ui.notify(header, "info");

    const choice = await choose(ctx, "Device verification", VERIFY_ACTIONS);
    if (choice === undefined) return undefined;

    if (choice.startsWith("List")) return ["list"];
    if (choice.includes("Auto-confirm SAS: on")) return ["auto", "on"];
    if (choice.includes("Auto-confirm SAS: off")) return ["auto", "off"];

    if (choice.startsWith("Start") || choice.startsWith("Cross-sign")) {
      const device = await ctx.ui.input(
        "Device id to verify",
        "e.g. FROGBOT — see Element → Settings → Sessions"
      );
      if (!device) return undefined;
      return [choice.startsWith("Start") ? "start" : "sign", device];
    }

    const action = choice.startsWith("Accept")
      ? "accept"
      : choice.startsWith("Report")
        ? "mismatch"
        : "cancel";

    if (pending.length === 0) {
      const id = await ctx.ui.input("Verification id");
      return id ? [action, id] : undefined;
    }
    const labels = pending.map(
      (v) => `${v.id} — ${v.userId} ${v.deviceId ?? ""} [${v.phase}]`
    );
    const picked = await choose(ctx, `Which verification should be ${action}ed?`, labels);
    if (picked === undefined) return undefined;
    return [action, pending[labels.indexOf(picked)].id];
  },
  async run(args, ctx) {
    const transport = matrixTransport(ctx);
    if (transport === undefined) {
      ctx.ui.notify(
        "❌ Matrix is not configured. Run /matrix-bridge configure matrix first.",
        "error"
      );
      return;
    }
    if (!transport.isConnected) {
      ctx.ui.notify("⚠️ Matrix is not connected. Run /matrix-bridge connect first.", "warning");
      return;
    }
    if (!transport.encryptionEnabled) {
      ctx.ui.notify(
        "⚠️ E2EE is disabled for this transport — device verification is unavailable.",
        "warning"
      );
      return;
    }

    const action = (args[0] ?? "list").toLowerCase();
    const id = args.slice(1).join(" ").trim();
    try {
      switch (action) {
        case "list": {
          const pending = transport.listVerifications();
          if (pending.length === 0) {
            ctx.ui.notify(
              [
                "No device verification in progress.",
                "Start one in Element: Settings → Sessions → select this session → Verify.",
                `(bridge device: ${transport.deviceId ?? "unknown"})`,
              ].join("\n"),
              "info"
            );
          } else {
            const lines = ["━━━ Pending verifications ━━━"];
            for (const v of pending) {
              lines.push(`${v.id}  ${v.userId} ${v.deviceId ?? ""}  [${v.phase}]`);
              if (v.emoji?.length) lines.push(`  emoji: ${v.emoji.join(" ")}`);
              if (v.decimal?.length) lines.push(`  numbers: ${v.decimal.join(" ")}`);
            }
            ctx.ui.notify(lines.join("\n"), "info");
          }
          break;
        }
        case "accept":
          if (!id) {
            ctx.ui.notify("Usage: /matrix-bridge verify accept <id>", "error");
            break;
          }
          await transport.acceptVerification(id);
          break;
        case "start":
          if (!id) {
            ctx.ui.notify("Usage: /matrix-bridge verify start <deviceId>", "error");
            break;
          }
          await transport.startVerification(id);
          break;
        case "auto": {
          const value = id.toLowerCase();
          if (value !== "on" && value !== "off") {
            ctx.ui.notify("Usage: /matrix-bridge verify auto on|off", "error");
            break;
          }
          transport.setVerificationAutoConfirm(value === "on");
          break;
        }
        case "sign":
          if (!id) {
            ctx.ui.notify("Usage: /matrix-bridge verify sign <deviceId>", "error");
            break;
          }
          await transport.crossSignDevice(id);
          break;
        case "mismatch":
          if (!id) {
            ctx.ui.notify("Usage: /matrix-bridge verify mismatch <id>", "error");
            break;
          }
          await transport.mismatchVerification(id);
          break;
        case "cancel":
          if (!id) {
            ctx.ui.notify("Usage: /matrix-bridge verify cancel <id>", "error");
            break;
          }
          await transport.cancelVerification(id);
          break;
        default:
          ctx.ui.notify(
            "Usage: /matrix-bridge verify [list|start <device>|auto on|off|sign <device>|accept <id>|mismatch <id>|cancel <id>]",
            "warning"
          );
      }
    } catch (err) {
      ctx.ui.notify(`❌ ${(err as Error).message}`, "error");
    }
  },
};

// ── display ─────────────────────────────────────────────────────────────────

const status: BridgeCommand = {
  name: "status",
  summary: "Show connection, trust and binding status",
  menu: "Status",
  async run(_args, ctx) {
    const stats = ctx.auth.getStats();
    const transports = ctx.transportManager.getStatus();
    const lines = [
      "━━━ Matrix Bridge Status ━━━",
      "",
      "Transports:",
      ...transports.map((s) => `  ${s.connected ? "●" : "○"} ${s.type}`),
      "",
      `Trusted Users: ${stats.trustedUsers}`,
    ];

    if (stats.trustedUsers > 0) {
      for (const [transport, userIds] of Object.entries(stats.usersByTransport)) {
        if (userIds.length > 0) lines.push(`  └─ ${transport}: ${userIds.join(", ")}`);
      }
    }

    const matrix = matrixTransport(ctx);
    if (matrix !== undefined && matrix.isConnected) {
      lines.push("", `Device: ${matrix.deviceId ?? "unknown"}`);
      lines.push(`E2EE: ${matrix.encryptionEnabled ? "on" : "off"}`);
    }

    const store = loadBindings();
    const own = bindingForSession(store, ctx.sessionKey());
    lines.push("", `Channels: ${stats.channels}`);
    lines.push(`Transport owner: ${ownerLabel(currentOwner() ?? readLockFile()?.owner)}`);
    lines.push(`This session's room: ${own ? `${own.transport}:${own.roomId}` : "none"}`);
    lines.push(`Associations: ${store.bindings.length}`);
    lines.push(`Loaded sessions: ${ctx.host.endpoints.size}`);
    lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    ctx.ui.notify(lines.join("\n"), "info");
  },
};

const widget: BridgeCommand = {
  name: "widget",
  summary: "Toggle the status widget",
  menu: "Toggle status widget",
  async run(_args, ctx) {
    const config = loadConfig();
    config.showWidget = config.showWidget === false;
    saveConfig(config);
    ctx.ui.notify(
      `📊 Status widget ${config.showWidget !== false ? "shown" : "hidden"}`,
      "info"
    );
    ctx.updateWidget();
  },
};

const toggletools: BridgeCommand = {
  name: "toggletools",
  summary: "Toggle tool-call visibility in remote messages",
  async run(_args, ctx) {
    const config = loadConfig();
    config.hideToolCalls = !config.hideToolCalls;
    saveConfig(config);
    ctx.ui.notify(
      `🔧 Tool calls ${config.hideToolCalls ? "hidden" : "shown"} in remote messages`,
      "info"
    );
  },
};

const togglethinking: BridgeCommand = {
  name: "togglethinking",
  summary: "Toggle live thinking (💭) visibility in remote messages",
  async run(_args, ctx) {
    const config = loadConfig();
    config.hideThinking = !config.hideThinking;
    saveConfig(config);
    ctx.ui.notify(
      `💭 Live thinking ${config.hideThinking ? "hidden" : "shown"} in remote messages`,
      "info"
    );
  },
};

// ── registry ────────────────────────────────────────────────────────────────

/** `/matrix-bridge help` as a command, so the menu can open it too. */
export const help: BridgeCommand = {
  name: "help",
  summary: "Show this help",
  menu: "Help",
  async run(_args, ctx) {
    ctx.ui.notify(helpText(ctx.extraHelp ?? []), "info");
  },
};

/** Every shared subcommand, in help/menu order. */
export const BRIDGE_COMMANDS: readonly BridgeCommand[] = [
  connect,
  disconnect,
  configure,
  status,
  binding,
  bindings,
  bindCommand,
  unbind,
  verify,
  widget,
  toggletools,
  togglethinking,
  help,
];

const BY_NAME = new Map<string, BridgeCommand>(BRIDGE_COMMANDS.map((c) => [c.name, c]));

export function findBridgeCommand(name: string): BridgeCommand | undefined {
  return BY_NAME.get(name.trim().toLowerCase());
}

/** Commands shown in the interactive menu (connect/disconnect are menu-driven). */
export function menuCommands(): BridgeCommand[] {
  return BRIDGE_COMMANDS.filter((c) => c.menu !== undefined);
}

/** Full command list for `/matrix-bridge help`. */
export function helpText(extra: string[] = []): string {
  const lines = ["━━━ Matrix Bridge Commands ━━━"];
  lines.push("  /matrix-bridge                   Open interactive menu");
  lines.push("  /matrix-bridge help              Show this help");
  for (const command of BRIDGE_COMMANDS) {
    if (command.name === "help") continue;
    const usage = command.usage ?? command.name;
    const pad = usage.length < 32 ? " ".repeat(34 - usage.length) : "\n" + " ".repeat(34);
    lines.push(`  /matrix-bridge ${usage}${pad}${command.summary}`);
  }
  if (extra.length > 0) {
    lines.push("");
    lines.push(...extra);
  }
  lines.push("", "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  return lines.join("\n");
}

