# pi-matrix-bridge

Bridge [Matrix](https://matrix.org) into pi — talk to your pi coding agent from any Matrix client.

Remote users can interact with your pi coding agent via Element, FluffyChat, or any other Matrix app.

> Matrix-only fork of [tintinweb/pi-messenger-bridge](https://github.com/tintinweb/pi-messenger-bridge) (MIT). The original supports Telegram, WhatsApp, Slack, Discord, and Matrix; this fork keeps Matrix only.

## Features

- 💬 Matrix support (Element X, Element Web, FluffyChat, any homeserver)
- 🔐 Challenge-based authentication (6-digit codes)
- 🎛️ Interactive menu (`/matrix-bridge`) for setup and management
- 🔒 Single-instance guard — prevents duplicate bot polling with sub-agents
- 📊 Live status widget (toggleable)
- 💾 Persistent config (auth state, auto-connect, widget preference)
- 🔧 Tool call visibility for remote users
- 💭 Live streaming — thinking and the response stream into editable messages so you can steer/stop mid-turn
- 🎨 Matrix-native formatting — fenced code blocks, inline code, spoilers for reasoning, and an `/html` escape hatch
- ⏳ Rate-limit handling — backs off and retries on Matrix 429s so messages are never silently dropped
- 📝 Multi-turn conversation support
- 🔑 Secure permissions (chmod 600 for config files, 700 for directories)

## Setup

### 1. Install

```bash
pi install npm:pi-matrix-bridge
```

### 2. Configure Matrix

Works with any Matrix homeserver — Element X, Element Web, FluffyChat, etc. The bot auto-joins rooms it's invited to.

1. Register a bot account on your homeserver (or reuse an existing user)
2. Get a **dedicated** access token by logging in via the API (see below)
3. Note your homeserver URL (e.g. `https://matrix.org`)

> **Generate a fresh token — don't reuse an existing one.** Reusing the access
> token from a client you're already signed into (e.g. Element Web's
> **Settings → Help & About → Advanced**) shares that client's device and crypto
> store, which causes E2EE key conflicts and decryption failures. Instead, log in
> via the API to mint a brand-new device + token just for the bridge:
>
> ```bash
> curl -XPOST 'https://matrix.org/_matrix/client/v3/login' \
>   -H 'Content-Type: application/json' \
>   -d '{
>     "type": "m.login.password",
>     "identifier": { "type": "m.id.user", "user": "your_username" },
>     "password": "YOUR_ACCOUNT_PASSWORD",
>     "initial_device_display_name": "pi-matrix-bridge"
>   }'
> ```
>
> Replace `your_username`, the password, and the homeserver URL. The JSON
> response contains `access_token` (use it below) and a fresh `device_id`. To
> revoke it later, log that device out from your Matrix client.

```bash
/matrix-bridge configure matrix <homeserver-url> <access-token>
```

Or set via environment variables:
```bash
export PI_MATRIX_BRIDGE_HOMESERVER="https://matrix.org"
export PI_MATRIX_BRIDGE_ACCESS_TOKEN="syt_..."
```

E2EE is **on by default**. The bot's device is a normal Matrix session, so you can
verify it from Element (or any client that supports SAS) like any other session:

1. In Element: **Settings → Sessions** (or "Security & Privacy → Sessions"), find the
   session named with `initial_device_display_name` (e.g. `pi-matrix-bridge`) and
   choose **Verify session**.
2. The bridge auto-accepts and shows 7 emoji in your pi terminal (and, as a fallback,
   numbers). Compare them with what Element shows.
3. If they match: `/matrix-bridge verify accept <id>` in pi (the id is in the emoji
   message, or run `/matrix-bridge verify` to list pending verifications). If they
   don't: `/matrix-bridge verify mismatch <id>`.

Both sides must confirm for verification to complete, so the bridge never confirms
on its own — you are the one comparing the emoji. Once verified, the session shows
as verified/cross-signed in Element and room keys are shared normally.

> **Verification and the crypto store.** The device's identity keys live in
> `~/.pi/matrix-bridge-crypto.json` (mode 0600 — it holds room keys). Keep that file:
> if it is deleted, the bridge generates new keys for the same device on the next
> start and you have to verify the session again. See
> [Crypto store](#crypto-store) in Troubleshooting.

Set `"encryption": false` in the `matrix` config to disable — useful for non-encrypted rooms only, or to bypass crypto-store/server desync (e.g. `M_UNKNOWN: One time key … already exists`). **Caveat:** with E2EE off, the homeserver sees plaintext, and the bot can't participate in encrypted rooms at all.

### 3. Connect

```bash
/matrix-bridge connect
```

### 4. Authenticate Users

When a user messages your bot for the first time, they'll receive a 6-digit challenge code.
The code is displayed in your pi terminal. Share it with the user (e.g., via DM).

The user enters the code in the bot chat to become a trusted user.

## Commands

| Command | Description |
|---|---|
| `/matrix-bridge` | Open interactive menu (configure, connect, widget, help) |
| `/matrix-bridge status` | Show connection and user status |
| `/matrix-bridge connect` | Connect to Matrix |
| `/matrix-bridge disconnect` | Disconnect from Matrix |
| `/matrix-bridge configure matrix <homeserver-url> <access-token>` | Set Matrix credentials via CLI |
| `/matrix-bridge verify` | List pending device verifications (emoji/numeric SAS) |
| `/matrix-bridge verify accept <id>` | Confirm the SAS values matched — completes verification |
| `/matrix-bridge verify mismatch <id>` | Report that the SAS values did not match |
| `/matrix-bridge connect` | Connect to Matrix. `--force` takes the connection over from another session |
| `/matrix-bridge disconnect` | Disconnect |
| `/matrix-bridge bind [room] [--force]` | Associate this session with a room (no room id = the last room that messaged this session) |
| `/matrix-bridge unbind [room] [--force]` | Remove an association |
| `/matrix-bridge binding` | Show this session's room |
| `/matrix-bridge bindings` | List every room ↔ session association, and whether its session is loaded |
| `/matrix-bridge verify cancel <id>` | Abort a verification |
| `/matrix-bridge widget` | Toggle status widget on/off |
| `/matrix-bridge toggletools` | Toggle tool call visibility in remote messages |
| `/matrix-bridge togglethinking` | Toggle live thinking (💭) visibility |
| `/matrix-bridge help` | Show command reference |

### Admin commands (in DM with the bot)

Trusted users can DM the bot directly to manage state. Reply with `/help` for the full list. Commands accept either a `/` or `!` prefix (e.g. `/help` or `!help`).

| Command | Description |
|---|---|
| `/help` | Show admin command reference |
| `/trusted` | List trusted users |
| `/revoke <userId>` | Revoke trust for a user |
| `/channels` | List enabled channels |
| `/enable <chatId> <all\|mentions\|trusted-only>` | Enable a channel |
| `/disable <chatId>` | Disable a channel |
| `/toggletools` | Toggle tool call visibility in replies |
| `/togglethinking` | Toggle live thinking (💭) visibility |
| `/session` | Show current session info (model, context usage, status) |
| `/shutdown` | Stop pi — under systemd this restarts into a fresh session ([see below](#headless-always-on-systemd)) |

Any authorized user (not just admins) can also send:

| Message | Description |
|---|---|
| `stop` | Interrupt the current turn. Also accepts `/stop` or `!stop`. |

## Room ↔ session associations (bindings)

A Matrix **device** is used by exactly one client — two clients on one access
token regenerate one-time keys and break E2EE. So the bridge runs **one client
per pi process** and multiplexes: each binding is its own channel into the
session that owns it. Several rooms can therefore be live at the same time,
each answered by its own pi session, without a second Matrix login.

The client lives on a process-wide host (`src/host.ts`) rather than on a pi
session runtime:

- the first session in the process creates it; every other session (all pi-web
  sessions, subsessions, a `/reload`) joins the same host,
- stopping or reloading a session does not tear the Matrix connection down,
- messages for a bound session that is not loaded are queued in memory and
  flushed when that session is opened again.

**1:1 by construction.** A room belongs to at most one session, and a session to
at most one room. The association is stored in
`~/.pi/matrix-bridge-bindings.json`:

```json
{
  "version": 1,
  "bindings": [
    {
      "roomId": "!abc:example.org",
      "transport": "matrix",
      "sessionFile": "/home/me/.pi/agent/sessions/--home-me-work--/2026-01-01T10-00-00_3f1c.jsonl",
      "sessionId": "3f1c",
      "sessionName": "Payments refactor",
      "cwd": "/home/me/work",
      "boundAt": "2026-01-01T10:02:11.000Z"
    }
  ]
}
```

The **transcript file** is the session identity: it survives restarts, `/resume`
and model changes, so after a restart every room goes back to the session it was
bound to. Edit the file by hand if you prefer — duplicate claims are normalised
to 1:1 on load (last record wins).

**Automatic first bind.** A room with no association is bound to the session
that established the bridge (the first session to connect in this process) —
the only point where "which session" is decided by connect order. From then on
the binding decides, not the connection.

**Concurrent bindings.** Binds are per room:

| situation | behaviour |
|---|---|
| room unbound, session free | bind, deliver |
| room bound to a loaded session | deliver to that session |
| room bound to an unloaded session | queue (max 32), tell the room, flush on open |
| room bound to a session in another pi process | queued here; cross-process delivery is not implemented |

**Rebinding.** `--force` moves both sides. Every affected room is told in chat:
the room that gains a session (`🔗 Rebound … — previously …`) and the room that
loses one (`🔗 Unbound … that session now serves …`). Nothing changes silently.

**Auto-open instead of waiting.** A room bound to a session that pi-web has
stopped does not have to wait for someone to click it: the bridge asks the local
pi-web session daemon to open that session (`GET /sessions/:id/status`, which is
the daemon's `getOrOpen` — it resumes the runtime without submitting a prompt).
The session starts, its bridge extension registers with the host, and the queued
message is delivered through the normal path, so routing, streaming and tool
rendering all work. One open attempt per session at a time, retried at most every
30 s. When there is no daemon (plain `pi`) or the open is refused (archived
session, unknown cwd), the message stays queued and the room is told.

**Outbound is binding-checked.** Replies go to a room only while this session owns
it. If the room was rebound, the old session's streaming updates are dropped
(`outbound dropped: …` in the log) instead of landing in the new owner's room —
remembering where a message came from never outranks the association.

**The interactive menu runs the same code.** `/matrix-bridge` opens a menu whose
entries (Status, Configure, Bind, Unbind, Show binding, List associations,
Verify…, Widget, Toggles, Help) call the handlers in `src/commands.ts`; the menu
only supplies the arguments the slash command takes. Adding a subcommand means
adding one entry there — the menu picks it up.

**Inspect.** `/matrix-bridge binding` shows this session's room and which session
holds the transport; `/matrix-bridge bindings` lists every association with
whether its session is currently loaded; `/session` (asked from the chat)
includes the room; `/matrix-bridge status` shows the transport owner, this
session's room, the number of associations and the number of loaded sessions.

**Transport ownership** is process-wide and sticky: a second pi session in the
same process can no longer steal the connection (the lock used to be keyed by a
process-global instance id, so it never blocked anything). `connect --force` is
an explicit takeover across processes, and `/matrix-bridge disconnect` stops it.
Stopping a pi session does neither: the host keeps running as long as the pi
process does.

## Live streaming

Both the model's **thinking** (💭) and its **response** stream into messages that are edited in place (token-by-token, throttled) as they're generated — so you can read where a turn is heading and `stop` (or steer) before it commits to a wrong action. Each **tool call** (🔧) appears the moment it starts running (handy for tools that take a few seconds), and its **output** (↳, truncated) is appended when it finishes. The typing indicator stays active alongside them.

Thinking is **on by default** — toggle with `/togglethinking` (DM admin) or `/matrix-bridge togglethinking`, or set `"hideThinking": true` in the config. (The response always streams.) Reasoning is wrapped in a Matrix **spoiler**, so it stays collapsed in Element until tapped — the answer doesn't get buried under long reasoning.

## Formatting

Messages are sent as Matrix `m.text` with a `formatted_body` (`org.matrix.custom.html`), so clients render real formatting instead of raw markdown:

- **Code blocks** — ```` ```lang ```` fences become `<pre><code class="language-lang">`. An unterminated fence (a block still being streamed) renders as code up to the end of the message, so it doesn't flash raw backticks. Fences longer than three backticks work, and embedded fences are preserved.
- **Inline code** — `` `x` `` becomes `<code>`.
- **Bold / italic / links** — `**bold**`, `*italic*`, `[text](url)`.
- **Spoilers** — `||hidden||` becomes Matrix's native `<span data-mx-spoiler>` (tap to reveal). Used for the model's 💭 reasoning.
- **Tool output** — multi-line tool output is wrapped in a fence (the fence grows past any backticks in the output), so indentation, diffs and markdown-ish characters stay literal.
- **Raw HTML** — ordinary text is HTML-escaped, so `<tag>` stays visible. To send arbitrary Matrix HTML, start the message with `/html` on its own line (or `/html <p>…</p>`); the rest is passed through as `formatted_body` verbatim, with a tag-stripped plain-text fallback as `body`. Useful for formatting the bridge doesn't translate (tables, headings, `<hr>`, custom spoilers).

## Rate-limit handling

Matrix homeservers return `429 Too Many Requests` (with a `retry_after_ms` hint) when you send too fast — and live streaming, which edits messages many times per turn, makes bursts common. Rather than letting a rate-limited message silently vanish, the bridge routes every outbound send and edit through a single serialized queue:

- On a 429 it pauses all sends, waits the server-requested `retry_after`, then retries the same message — so nothing is dropped, and ordering is preserved.
- The first message delivered after a backoff carries a small note (`⏳ *(delayed — rate limited)*`) so you know a delay occurred.
- Typing indicators are suppressed while rate-limited (they'd only add load), and rapid in-place edits to the same message are coalesced so a backoff doesn't flush a run of stale intermediate edits.

This is automatic — there's nothing to configure.

## Configuration

Config is stored at `~/.pi/matrix-bridge.json` with secure permissions (chmod 600).

Example config:
```json
{
  "matrix": { "homeserverUrl": "https://matrix.org", "accessToken": "syt_...", "encryption": true },
  "auth": {
    "trustedUsers": ["matrix:@alice:matrix.org"]
  },
  "showWidget": true
}
```

## Environment Variables

Environment variables override file config:

- `PI_MATRIX_BRIDGE_AUTO_CONNECT` — connect on startup; overrides `autoConnect` from the config file in both directions (set it to `0` to force the bridge dormant). **Defaults to off** unless `"autoConnect": true` is set in `~/.pi/matrix-bridge.json`. With neither set the plugin stays dormant (no connection) and you connect with `/matrix-bridge connect`. See [Headless / always-on](#headless-always-on-systemd).
- `PI_MATRIX_BRIDGE_HOMESERVER` — Matrix homeserver URL (e.g. `https://matrix.org`)
- `PI_MATRIX_BRIDGE_ACCESS_TOKEN` — Matrix access token

### Commands over chat

Matrix has no command protocol — Element treats an unknown `/foo` as ordinary
text — so the bridge accepts the community `!command` convention (and `/`, where
pi-web's own command set leaves the name free) from a trusted user's DM:

- `!reload` — reload extensions, skills and prompts. Dispatched immediately when
  the agent is idle, otherwise deferred to `agent_settled` so a running turn is
  never interrupted.
- `!compact` — compact the context and report the usage before and after.
  Deferred to the end of the turn if the agent is busy, because compacting
  mid-request races the running call.
- `!steer <instruction>` — inject the instruction into the *running* turn instead
  of waiting behind it (`followUp`). With no turn running there is nothing to
  steer into, so it is delivered as a normal message rather than swallowed.
- `!help`, `!session`, `stop`, `!matrix-bridge verify …` — see `/help`.

A message that arrives while a turn runs, or while a compaction runs, is queued
rather than handed to pi's `followUp`: that mechanism starts the message as a
separate turn *after* `turn_end`, which is where the reply to the previous turn
is sent and the routing back to the chat is cleared — so the follow-up's answer
had nowhere to go. The bridge queues instead and delivers once the agent has
settled, which keeps routing and delivery together. `⏳ Compaction is running —
queued (1 waiting)` tells the sender when the wait is not obvious.

Answering an `ask_user` question set works as a plain reply: `1a 2c` picks
options, `1a ~ note` adds a comment, `2: free text` answers with custom text and
`/skip` skips the set. Anything that does not parse is forwarded to the agent as
a normal message.

### Crypto health

`~/.pi/matrix-bridge-verify.log` gets a `crypto health …` line at connect and
every 10 minutes: server one-time-key count, plus a warning when the device keys
are missing server-side, when the local identity differs from the server's, or
when no one-time keys are published (peers then cannot start an Olm session at
all). One-time-key IDs are generated from a counter starting at 0, so **never
reuse a device id with a new crypto store**: the old identity's keys stay on the
server until claimed, and every upload of the new identity collides.

### Rebuilding the device

Order matters. **Delete the device before reusing its id.** One-time-key ids are
a counter starting at 0, and Synapse deletes a device's keys together with the
device; if the old device survives (or its keys do), every upload of the new
account collides with them — `400 One time key … already exists` — and peers keep
encrypting to a key nobody can use.

1. **Delete** device `CONTOXFROGBOT` (MAS, or as `@frogbot` in Element:
   Settings → Sessions → that session → sign out). Its device keys and one-time
   keys go with it, and its access token dies.
2. **Mint** a fresh access token for a device whose id is exactly
   `CONTOXFROGBOT` (MAS compatibility token). Any other id works too, as long as
   you pass `--device <id>`.
3. Run `scripts/rebuild-device.sh [--device ID] [--drain] [--keep-store]`. It
   reads the token from a hidden prompt (or `MATRIX_ACCESS_TOKEN`), refuses a
   token whose device id differs, refuses to continue if the server still holds
   one-time keys for that device (`--drain` claims them instead), writes the
   token into the 0600 config, and moves the dead crypto store aside as
   `*.broken-<timestamp>`. The token is never printed and never lands on a
   command line.
4. **Reload pi.** Expect in `~/.pi/matrix-bridge-verify.log`:
   `connect: crypto store starting empty`, `crypto health ok (one-time keys on
   server: N)`, and `disconnect: matrix client stopped` for any superseded client.
5. **Re-verify** the device from Element (emoji comparison), then send a message
   and confirm the bridge answers with no `decryption failed` in the log.

If a device has one-time keys but no device keys on the server, Element reports
`This device doesn't support encryption and thus can't be verified`. That is the
Rust machine refusing to re-upload device keys it already advertised once; run
`node scripts/upload-device-keys.mjs` to sign and re-advertise the identity from
the crypto snapshot (`--dry-run` first if you want to see what it would upload —
it only ever sends public keys and one signature).

Matrix keys are base64 **without padding**. A padded key decodes to the same bytes
and still breaks every comparison (Element's and ours), so the device is reported
as unverifiable while both sides print the same prefix. `sameKey()` compares
ignoring padding for exactly that reason.

A snapshot is restored only if its recorded device id *and* Ed25519 identity match
what the server currently publishes for that device: a deleted-and-recreated
device comes back with no keys, so a pickle left over from the previous
incarnation is refused (and logged) instead of resurrecting a dead identity.

## Security

- Config file: `~/.pi/matrix-bridge.json` (chmod 600 - owner read/write only)
- Config directory: `~/.pi/` (chmod 700 - owner only)
- Environment variables take precedence over config file
- Challenge-based authentication for all new users
- Transport-namespaced user IDs prevent impersonation

## Troubleshooting

### Crypto store

The Rust crypto store is kept in-process and snapshotted to
`~/.pi/matrix-bridge-crypto.json` (mode 0600) every few seconds while the bridge is
connected, plus on disconnect. That file is what keeps the device's identity keys,
verification/trust state, and megolm sessions stable across restarts.

- **Upgrading from 0.5.x:** the old native store (`~/.pi/matrix-bridge-crypto/`,
  `~/.pi/matrix-bridge-store.json`) is no longer used. The bridge device keeps its
  device ID but gets new identity keys, so verify the session once more, and revoke
  the stale device in Element (**Settings → Sessions → log out**). You can then
  delete the old files.
- **Reset:** delete `~/.pi/matrix-bridge-crypto.json` to start from a clean crypto
  store. The device is then unverified and needs verifying again.
- **Corrupt snapshot:** startup fails with a clear error instead of silently
  generating new keys (which would un-verify the device without warning). Delete the
  file to recover.
- **Backups:** the snapshot contains your room keys — treat it like a session token.

**`⚠️ Matrix setup error: M_UNKNOWN: One time key signed_curve25519:… already exists`**

The bot's crypto store has drifted out of sync with the homeserver (the device's one-time keys no longer match).

1. Stop `pi`
2. Delete the crypto store snapshot: `rm ~/.pi/matrix-bridge-crypto.json`
3. Mint a **fresh access token / device** and reconfigure with it:

```bash
curl -XPOST 'https://matrix.org/_matrix/client/v3/login' \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "m.login.password",
    "identifier": { "type": "m.id.user", "user": "your_username" },
    "password": "YOUR_ACCOUNT_PASSWORD",
    "initial_device_display_name": "pi-matrix-bridge"
  }'
```

Then set the new `access_token` (via `/matrix-bridge configure matrix <homeserver> <token>` or `PI_MATRIX_BRIDGE_ACCESS_TOKEN`) and reconnect, and verify the new session (`/matrix-bridge verify`). Alternatively, set `"encryption": false` in the `matrix` config to bypass E2EE entirely (the homeserver then sees plaintext).

## Architecture

Uses pi's native `sendUserMessage()` and `turn_end` events for two-way communication.
No tool-loop hacks needed — this is the pi-native way.

Single-instance connection guard prevents duplicate polling when sub-agents spawn
(global flag + PID lock file at `~/.pi/matrix-bridge.lock`).

## Headless / always-on (systemd)

Run pi as a dedicated, always-on Matrix endpoint you can talk to from your phone — including starting a fresh conversation remotely.

### Activation

The plugin **does not connect on startup unless `PI_MATRIX_BRIDGE_AUTO_CONNECT=1` or `"autoConnect": true` is in the config file**. This lets a dedicated headless instance own the bot (it sets the env var) while a desktop pi with the same plugin installed stays dormant — no connection, no status widget, no notices. The desktop can still connect on demand with `/matrix-bridge connect`.

### Install the service

The bundled installer writes a `systemd --user` unit, enables lingering (so it runs without an active login), and starts it:

```bash
./scripts/install-systemd.sh
```

Options: `--name` (unit name, default `pi-matrix-bridge`), `--workdir` (the agent's working directory — **required**; prompted if omitted), `--pi` (path to the `pi` binary), and `--uninstall`. If `PI_MATRIX_BRIDGE_HOMESERVER` / `PI_MATRIX_BRIDGE_ACCESS_TOKEN` are exported in your shell, they're baked into the unit; otherwise pi reads `~/.pi/matrix-bridge.json`.

The generated unit sets `PI_MATRIX_BRIDGE_AUTO_CONNECT=1`, `Restart=always`, and `RestartSec=2`. Manage it with:

```bash
systemctl --user status pi-matrix-bridge
journalctl --user -u pi-matrix-bridge -f
```

### `/shutdown` = fresh session

pi runs headless in "print" mode, but the bridge's open sockets keep the process alive as a daemon. The `/shutdown` admin command stops that process; with `Restart=always`, systemd relaunches pi, and since there's no `--continue`/`--resume`, it comes back in a **brand-new session**. The restart *is* the new session — no PTY, no tmux, no hacks.

> **Note:** `/shutdown` resets the conversation for everyone and causes a few seconds of downtime. That's fine for a single-user mobile bridge. Without a supervisor, `/shutdown` simply stops pi — exactly what the name says.

## Development

```bash
npm install
npm run build        # compile TypeScript
npm run typecheck    # type-check without emitting
npm run test         # run tests
npm run lint         # biome lint
npm run lint:fix     # biome lint with auto-fix
```

## Credits

Forked from [tintinweb/pi-messenger-bridge](https://github.com/tintinweb/pi-messenger-bridge) by tintinweb and contributors (MIT). This fork strips it down to Matrix only.

## License

MIT — see [LICENSE](LICENSE).
