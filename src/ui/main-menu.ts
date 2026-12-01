/**
 * main-menu.ts — Interactive main menu for /matrix-bridge.
 *
 * The menu is a thin front end over the shared command table in
 * `../commands.ts`: every entry calls the exact same handler the slash command
 * calls, and collects missing arguments with its `prompt()`. Nothing is
 * reachable here that `/matrix-bridge <cmd>` cannot do, and nothing new needs to
 * be added twice.
 */

import {
  findBridgeCommand,
  menuCommands,
  type BridgeCommand,
  type BridgeCommandContext,
} from "../commands.js";

// ── Types ───────────────────────────────────────────────────────────────────

/** Everything except `interactive`, which the menu sets itself. */
export type MenuContext = Omit<BridgeCommandContext, "interactive">;

type MenuChoice = { label: string; run: () => Promise<void> };

// ── Status ──────────────────────────────────────────────────────────────────

function getStatusLine(ctx: MenuContext): string {
  const status = ctx.transportManager.getStatus();
  const stats = ctx.auth.getStats();

  if (status.length === 0) return "No transports configured";

  const transportLines = status.map((s) => `  ${s.connected ? "●" : "○"} ${s.type}`).join("\n");
  const lines = [transportLines, `  Trusted users: ${stats.trustedUsers}`];

  const own = ctx.sessionKey();
  const bindings = ctx.host.endpoints.size;
  lines.push(`  Loaded sessions: ${bindings}  (this: ${own.split("/").pop() ?? own})`);
  return lines.join("\n");
}

// ── Actions ─────────────────────────────────────────────────────────────────

async function runCommand(command: BridgeCommand, ctx: MenuContext): Promise<void> {
  const full = { ...ctx, interactive: true } as BridgeCommandContext;
  const args = command.prompt === undefined ? [] : await command.prompt(full);
  if (args === undefined) return; // cancelled
  await command.run(args, full);
}

async function doConnectAction(ctx: MenuContext): Promise<void> {
  const connected = ctx.transportManager.getStatus().some((s) => s.connected);
  const command = findBridgeCommand(connected ? "disconnect" : "connect");
  if (command === undefined) return;
  await runCommand(command, ctx);
}

// ── Main menu ───────────────────────────────────────────────────────────────

export async function openMainMenu(ctx: MenuContext): Promise<void> {
  const menu = async (): Promise<void> => {
    const connected = ctx.transportManager.getStatus().some((s) => s.connected);

    const choices: MenuChoice[] = [
      {
        label: connected ? "Disconnect" : "Connect",
        run: () => doConnectAction(ctx),
      },
    ];

    for (const command of menuCommands()) {
      // Connection entries are the single dynamic Connect/Disconnect row above.
      if (command.name === "connect" || command.name === "disconnect") continue;
      choices.push({ label: command.menu ?? command.name, run: () => runCommand(command, ctx) });
    }

    const title = `Matrix Bridge\n${getStatusLine(ctx)}`;
    const picked = await ctx.ui.select(title, choices.map((c) => c.label));
    if (!picked) return;

    const choice = choices.find((c) => c.label === picked);
    if (choice === undefined) return;

    await choice.run();
    return menu();
  };

  await menu();
}
