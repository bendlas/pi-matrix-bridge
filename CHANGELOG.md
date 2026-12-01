# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Sessions are opened on demand.** A message for a room whose session pi-web
  has stopped now resumes that session instead of waiting for it to be opened by
  hand: the bridge asks the local session daemon to open it (`GET
  /sessions/:id/status` over `~/.pi-web/sessiond.sock`), the session's extension
  registers, and the queued message is delivered normally. Retries are limited
  to one attempt per session per 30 s; without a daemon or when the open is
  refused, the message stays queued with the previous notice.
- **A process-wide bridge host** (`src/host.ts`). One Matrix client per process
  multiplexes per-binding channels into the pi sessions that own them, so
  several rooms can be served at once by different sessions without a second
  Matrix device (two clients on one access token break E2EE). The host lives on
  `global`, survives `/reload` and session teardown, queues messages for bound
  sessions that are not loaded (flushed on `session_start`), and makes the
  transport independent of any single session. Bindings are on disk, so after a
  restart each room returns to its original session; only still-unbound rooms
  are decided by connect order.
- **Room ↔ pi session bindings** (`~/.pi/matrix-bridge-bindings.json`), 1:1 in
  both directions. The first message a room sends binds it to the session that
  serves the transport, but only when neither side is already associated;
  otherwise the message is *not* delivered and the room is told who owns it.
  `--force` rebinds and notifies every affected room; `/matrix-bridge binding`
  shows this session's room, `/matrix-bridge bindings` lists all associations,
  and `/session` + `/matrix-bridge status` report them too. Sessions are
  identified by their transcript file, which is stable across restarts and
  `/resume`.

### Fixed
- **Outbound replies are binding-checked.** A session's remembered "last room"
  no longer outranks the association: every send verifies the room still belongs
  to that session and is dropped (and logged) otherwise. Before, a session that
  had once received a message kept posting into a room that had since been
  rebound to a different session.
- **Room ids are canonicalised.** `!room:server` and a hand-typed `room:server`
  are the same room; both forms are normalised on bind, lookup, unbind and load,
  and duplicate records for one room are merged on load. A binding typed without
  the leading `!` used to leave the real room id unbound, so the next inbound
  message auto-bound it to a second session.
- **The interactive menu mirrors the slash commands.** `/matrix-bridge <cmd>`
  and its menu entry run the same handler (`src/commands.ts`); the menu only
  prompts for missing arguments. Binding commands and device verification are no
  longer slash-only.
- The transport lock no longer lets a second pi session take the connection
  over. `instanceId` lived on `global`, so every extension instance in the
  process shared it, layer 1 (`owner !== instanceId`) could never fire, and the
  layer-2 PID check skips its own PID — every session's `session_start` therefore
  acquired the lock and the newest session silently replaced the previous
  session's Matrix client (`connect: stopping the previous client in this
  process`). Messages then landed in whichever session had started last. The
  owner is now the session identity (transcript file); the same session may
  reconnect (e.g. `/reload`), a different one is refused, and `--force` is the
  explicit takeover. `releaseLock()` is owner-scoped: the shutdown of an
  unrelated session can no longer clear a live session's lock.

### Fixed
- Matrix keys are base64 **without** padding. The repair upload initially sent the
  padded form (`…dhx4=`): identical bytes, but every string comparison — Element's
  and our own health check — then sees a different key, so Element keeps the
  device listed as impossible to verify and our log reports `identity-mismatch`
  between two identical fingerprints. Keys are now uploaded unpadded and
  `sameKey()` compares them ignoring padding; mismatch details print the full
  fingerprints instead of the same 12-character prefix twice.
- A refused crypto snapshot now also deletes the in-process IndexedDB databases.
  fake-indexeddb lives in memory and survives a module reload, so moving the
  snapshot file aside was not enough: the next client reopened the previous
  account and the "rebuild" quietly kept the dead identity.
- `scripts/upload-device-keys.mjs` re-advertises the device keys the crypto
  machine already holds. The machine uploads them once, when it creates its
  account; if the server loses them (device deleted and re-minted, rejected
  upload, admin cleanup) it keeps replenishing one-time keys but never re-uploads
  device keys, which Element reports as "This device doesn't support encryption
  and thus can't be verified".
- Debug logging no longer hides key-upload failures. The tracing logger only kept
  lines matching `verif|sas`, so a rejected `POST /keys/upload` left no trace:
  the device ended up with one-time keys but **no device keys**, which Element
  reports as "This device doesn't support encryption and thus can't be verified".
  HTTP traffic for `keys/upload|query|claim` and any non-2xx response is now logged
  at its level, and an unhealthy crypto check raises a pi notification once per
  distinct problem instead of only writing a log line.
- The first crypto health check runs 10s after connect instead of immediately, so
  the SDK's initial key upload is not raced by the probe.
- The crypto snapshot records the device id and the Ed25519 identity it belongs
  to, and `restoreCryptoStore` refuses a snapshot that does not match what the
  server currently publishes for that device (logged, then starts empty). Same
  device id can be re-created (delete + mint), so the id alone is not enough: a
  restored dead identity would re-upload one-time keys the server never had and
  cannot serve. `scripts/rebuild-device.sh` performs the local half of a rebuild:
  token from a hidden prompt, device id and leftover one-time keys verified,
  config written 0600, dead store moved aside.
- Only one Matrix client per process, enforced. After `/reload` the extension
  module is new but the process, the PID and the global instance id are not, so
  the lock's in-process layer (`owner !== instanceId`) let the fresh instance
  connect while the previous client kept syncing — two clients on one device and
  one IndexedDB crypto store. They regenerated and re-uploaded one-time-key ids
  with different key material, which the server rejects with "already exists",
  and neither could decrypt. `claimTransportSlot()` stops the previous client
  before the new one starts; `disconnect` is logged now too (previously 8
  connects and 0 disconnects were invisible in the log).
- The bridge now checks E2EE health at connect and every 10 minutes, logging
  `crypto health ok (one-time keys on server: 48)` or a warning naming the
  failure: device keys missing on the server, local identity ≠ server identity,
  or zero published one-time keys. Cause: the device id had been reused by a new
  Olm account after the matrix-js-sdk switch, so every one-time-key upload was
  rejected with "already exists" for 17 days — no Olm session could be
  established and inbound messages could not be decrypted, while the sync loop
  and the crypto snapshots kept looking healthy. Cleanup: drain the retired
  identity's one-time keys (claim them as yourself) so the current account can
  publish again.
- Replies to a message that arrived mid-turn are routed back to the chat again.
  Such a message was handed to pi with `deliverAs: "followUp"`, which starts it
  as a separate turn *after* `turn_end` — and `turn_end` is where the reply is
  sent and the routing cleared, so the follow-up turn's answer had no
  destination and vanished. Chat messages are now queued by the bridge and
  delivered at `agent_settled`, and `ask_user` answers submitted mid-turn are
  held the same way instead of starting an unrouted turn.
- A chat message sent during a compaction is no longer lost. `prompt()` throws
  "Cannot submit a prompt while compaction is in progress" *before* it looks at
  `deliverAs`, and since `pi.sendUserMessage()` returns void the rejection was
  unhandled — the message disappeared with no trace. Inbound messages are now
  queued and replayed in order once the session is genuinely idle. `!ask`
  answers are held back the same way instead of being consumed and dropped.

### Added
- `!steer <instruction>` sends the text as a `steer` message so it lands inside
  the running turn instead of after it (`followUp`, which is the default for
  mid-turn messages). Idle, there is nothing to steer into, so it is delivered
  as a normal message; during a compaction it is queued, never dropped.
- `!compact` over chat compacts the context and reports usage before and after
  (`42,100 / 200,000 (21%)`), deferring to `agent_settled` when a turn is running
  because compacting mid-request races the running call. Tokens are unknown right
  after a compaction, which is stated rather than printed as NaN.
- `!reload` over chat reloads the pi runtime (extensions, skills, prompts). It is
  dispatched as the `bridge-reload` command: immediately when the agent is idle,
  otherwise from `agent_settled`, because pi cannot reload mid-turn. Requires
  pi ≥ 1.4.0 for `agent_settled` and `expandPromptTemplates`; the dev dependency
  now matches the runtime.
- `autoConnect` config flag: `"autoConnect": true` in `~/.pi/matrix-bridge.json`
  connects the transport when the session starts, without needing the
  `PI_MATRIX_BRIDGE_AUTO_CONNECT` env var (which still overrides it, so a systemd
  unit can force the bridge dormant or live regardless of user config).
- **`ask_user` questions reach the chat.** When the agent posts a question set the
  room now gets it too, as lettered options (`1a`, `2 <text>`) with the option
  values the model will see, plus a hint that a plain reply works. Before this,
  an ask was a browser-only form: the run ended, the room showed a tool line, and
  there was no way to answer from Matrix. A reply typed in the chat is delivered
  to the agent as an ordinary message, which is what the browser form's follow-up
  would have been anyway, so no extra plumbing is needed to route answers back.
- **A comment continues over line breaks and semicolons**: prose after an answer
  is appended to that answer's comment instead of failing the whole parse, so
  `1a ~ a note\nspanning lines` works and an answer typed after a long note is no
  longer folded into it.
- **Answers typed in the chat are submitted as real answers.** `1a 2c` selects
  options, `1a ~ note` adds a comment, `2: free text` answers with custom text,
  `/skip` skips the set. A structured answer is delivered as pi-web's own
  `pi-web.ask.answers` custom message, so the transcript and the web form agree
  instead of leaving a stray chat message. Parsing is strict — every segment must
  parse, and unknown questions or unoffered options fall back to a plain message
  — because a normal message must never be swallowed by a guess. The outstanding
  set lives in memory, so after a bridge restart replies simply go through as
  ordinary messages again.
- **Device verification (SAS/emoji).** The bridge can now be verified from Element
  like any other session: `/matrix-bridge verify` lists pending verifications and
  shows the 7 emoji, `verify accept <id>` confirms the match (completing
  verification), `verify mismatch <id>` / `verify cancel <id>` abort. The bridge
  auto-accepts the request and starts SAS but never confirms on its own — you
  compare the emoji and confirm. Fixes
  [#1](https://github.com/rolznz/pi-matrix-bridge/issues/1).
- **`/matrix-bridge verify start <device>` / `verify auto on|off`.** Start a
  verification from the bridge (instead of waiting for Element) and optionally
  auto-confirm the SAS. Rust crypto times out a SAS after 60s, which is short for
  "compare emoji here, click *They match* in Element"; auto-confirm leaves only the
  Element click. The same actions are available in chat as `/verify …`.
- **Matrix-native formatting.** Outbound messages now render as real Matrix HTML:
  fenced code blocks (3+ backticks, including a still-open fence mid-stream),
  inline code, bold/italic/links, and `||spoiler||` → `<span data-mx-spoiler>`.
  Plain text is HTML-escaped, so literal `<tag>` stays visible.
- **Reasoning is sent as a spoiler** (`💭 ||…||`) — collapsed in Element until
  tapped, so long thinking no longer buries the answer. Toggle unchanged
  (`/togglethinking`, `hideThinking`).
- **`/html` escape hatch** — a message whose first line is `/html` is passed
  through verbatim as `formatted_body`, with a tag-stripped plain-text `body`.

### Changed
- **Matrix transport now uses `matrix-js-sdk` (Rust/WASM crypto)** instead of
  `matrix-bot-sdk`. Its Node crypto bindings cannot do interactive verification or
  encrypted to-device messages, which made device verification impossible. Behaviour
  is otherwise unchanged (same commands, rate-limit queue, streaming, formatting).
- **Crypto state is snapshotted to `~/.pi/matrix-bridge-crypto.json`** (mode 0600)
  because matrix-js-sdk's Rust store is IndexedDB/in-memory in Node. The old native
  store (`~/.pi/matrix-bridge-crypto/`, `~/.pi/matrix-bridge-store.json`) is ignored:
  after upgrading, verify the session once and revoke the stale device in Element.
- **Node.js 22+ is now required** (matrix-js-sdk 45 drops older releases).
- **Multi-line tool output is fenced as a code block** (`↳` then a fence whose
  length grows past any backticks in the output), so indentation, diffs and
  markdown-ish characters in tool results stay literal.

## [0.5.0] - 2026-06-07

### Added
- **Rate-limit handling.** Outbound sends and edits are routed through a single
  serialized queue; on a Matrix `429` (`M_LIMIT_EXCEEDED`) the bridge pauses all
  sends, waits the server-requested `retry_after`, then retries the same message
  — so nothing is silently dropped and ordering is preserved. The first message
  after a backoff carries a `⏳ *(delayed — rate limited)*` note, typing
  indicators are suppressed while rate-limited, and rapid in-place edits to the
  same message are coalesced so a backoff doesn't flush stale intermediate edits.
  Automatic — nothing to configure.
- **Live streaming.** Both the model's reasoning (💭) and its response stream
  into Matrix messages that are edited in place (throttled) as they grow, via the
  `message_update` event — so a remote user can read where a turn is heading and
  `stop`/steer before it commits. Each tool call (🔧) is shown the moment it
  starts running (via `tool_execution_start`) and its output (↳, truncated) is
  appended when it finishes (via `tool_execution_end`), paired by tool-call id.
  Thinking is on by default (toggle with
  `/togglethinking` or `/matrix-bridge togglethinking`, or `"hideThinking": true`);
  the response always streams. Adds `editMessage` to the transport interface
  (Matrix `m.replace` edits) and makes `sendMessage` return the message id.
- **`/shutdown` admin command** (trusted users, DM only). Stops pi; under a
  systemd unit with `Restart=always` this relaunches into a fresh session.
- **`stop` reserved word** (any authorized user) — interrupts the current turn
  via `ctx.abort()`. Accepts `stop`, `/stop`, or `!stop`.
- **`/session` admin command** — read-only session info (model, context usage,
  thinking level, entry count, idle status).
- Admin commands now accept either a `/` or `!` prefix (e.g. `/help` or `!help`).
- `scripts/install-systemd.sh` — installs a `systemd --user` unit for the
  headless/always-on deployment (sets `PI_MATRIX_BRIDGE_AUTO_CONNECT=1`,
  `Restart=always`, enables lingering). Documented in the README.

### Changed
- **Forked and renamed to `pi-matrix-bridge`.** This is a Matrix-only fork of
  [tintinweb/pi-messenger-bridge](https://github.com/tintinweb/pi-messenger-bridge) (MIT).
- **Renamed the `msg-bridge` identifier to `matrix-bridge`** — the command is now
  `/matrix-bridge`, the config file is `~/.pi/matrix-bridge.json`, the lock is
  `~/.pi/matrix-bridge.lock`, and the Matrix store/crypto dirs are
  `~/.pi/matrix-bridge-store.json` / `~/.pi/matrix-bridge-crypto`. **Existing
  instances must rename these files** (e.g. `mv ~/.pi/msg-bridge.json
  ~/.pi/matrix-bridge.json`) or reconfigure; renaming the crypto dir otherwise
  means the bot's E2EE device must be re-verified.
- Unified all env vars under the `PI_MATRIX_BRIDGE_` prefix (e.g. the Matrix creds
  `PI_MATRIX_HOMESERVER`/`PI_MATRIX_ACCESS_TOKEN` →
  `PI_MATRIX_BRIDGE_HOMESERVER`/`PI_MATRIX_BRIDGE_ACCESS_TOKEN`).
- **Activation is now a single switch: `PI_MATRIX_BRIDGE_AUTO_CONNECT`, defaulting
  OFF.** The plugin doesn't connect on startup unless it's set to `1` — so a
  desktop pi with the plugin installed stays dormant (no connection, no widget,
  no notices) while a headless instance sets the var to own the bot. Connect a
  dormant instance on demand with `/matrix-bridge connect`.
- `autoConnect` moved out of persisted config to that env var; `/matrix-bridge
  connect`/`disconnect` no longer write a persisted preference.
- The status widget now renders only when a transport is actually connected.

### Fixed
- **Remove Matrix-Bot-SDK logs.** matrix-bot-sdk logs to
  the console (`[INFO] [CryptoClient] …` etc.), which wrote over pi's interactive
  render — the crypto logs emitted while decrypting a message landed exactly where
  that message's bubble should appear, so it never showed. The SDK logger is now
  silenced, and the bridge's own `console.*` status lines (connect/disconnect,
  E2EE, init errors) were removed; real connection failures still surface via the
  transport error handler.

### Removed
- Removed the `adminUserId` concept and its "🔐 … is now the admin" notice. It
  was write-only state (set, persisted, loaded, but never read — admin DM
  commands gate on trusted users), and the notice fired on the first message of
  every fresh session, colliding with that message's render in the pi TUI.
- Dropped the unused `debug` option — the `config.debug` field and the
  `MSG_BRIDGE_DEBUG`/`PI_MATRIX_BRIDGE_DEBUG` env var were vestigial after the
  non-Matrix transports were removed (nothing read them).
- Removed the Telegram, WhatsApp, Slack, and Discord transports and their dependencies
  (`node-telegram-bot-api`, `@whiskeysockets/baileys`, `@slack/bolt`, `discord.js`,
  `qrcode-terminal`). Only the Matrix transport (`matrix-bot-sdk`) remains.

## [0.4.0] - 2026-05-09

### Added
- Matrix transport via `matrix-bot-sdk` — works with Element X, Element Web, FluffyChat, any Matrix client. Auto-joins rooms, group chat support with mention detection, optional E2EE (Rust SDK crypto store). Set `"encryption": false` in the `matrix` config to disable E2EE (thanks @jchidley)
- `hideToolCalls` config option, `/msg-bridge toggletools` pi command, and matching `/toggletools` DM admin command — trusted users can hide/show tool call summaries in their replies from either side
- Empty-message guard in all transports (Discord, Telegram, Slack, WhatsApp, Matrix) to prevent provider errors on whitespace-only payloads

### Changed
- Tool call summaries now wrap the tool name in inline-code backticks (`🔧 \`hud_canvas\` (...)`), rendering as code across all 5 transports and avoiding Telegram's underscore-escape backslashes leaking into messages
- Migrated peer dependencies from deprecated `@mariozechner/pi-{ai,coding-agent,tui}` to `@earendil-works/pi-{ai,coding-agent,tui}` (>=0.74). The `@mariozechner` packages were deprecated upstream with the message "please use @earendil-works/pi-coding-agent instead going forward"
- Tightened peer constraints from `*` to `>=0.74` and removed the duplicated entries from devDependencies (npm auto-installs peers in dev)
- Bumped devDependency floors: `@biomejs/biome` ^2.4.14, `@types/node` ^25.6.2, `typescript` ^6.0.3, `vitest` ^4.1.5

### Fixed
- `sendUserMessage` crash when a remote message arrives mid-turn — messages are now queued via `{ deliverAs: "followUp" }` so each remote message gets its own turn after the current one finishes, instead of being interleaved into it (fixes #10)
- `pendingRemoteChat` no longer cleared on tool-call-only turns, so the next response reaches the right chat
- Whitespace-only assistant responses no longer trigger Discord's "Cannot send an empty message" error
- Telegram MarkdownV1 parse errors on stray special chars (e.g. snake_case tool names like `hud_canvas` triggering `400 Bad Request: can't parse entities`). `formatForTelegram` now lifts valid markdown patterns into sentinel placeholders, escapes literal `_*[\``, then restores

## [0.3.0] - 2026-03-25

### Added
- Interactive menu (`/msg-bridge` with no args) — configure, connect, widget, help via `ui.select()`
- Single-instance connection guard to prevent duplicate polling / 409 conflicts (fixes #2)
  - Layer 1: global flag for same-process re-entrant calls (sub-agents)
  - Layer 2: PID lock file (`~/.pi/msg-bridge.lock`) for cross-process duplicates
- Session shutdown handler — releases lock and disconnects transports on exit
- Lock check on `/msg-bridge configure` connect calls to prevent bypassing the guard
- Test suite (vitest): config, lock, and formatting modules
- CI workflow (GitHub Actions: lint + typecheck + test)
- Biome linter configuration

### Fixed
- Discord DM messages not received — added required `Partials.Channel` and `Partials.Message` to client options (fixes #5, thanks @chr15m)
- Transport errors now show clean messages instead of full stack traces

### Changed
- Extracted `config.ts`, `lock.ts`, `formatting.ts`, `ui/main-menu.ts` from index.ts
- Moved `@mariozechner/pi-*` packages to peerDependencies
- Updated devDependencies: typescript ^6.0.2, @types/node ^25.3.0, @biomejs/biome ^2.4.8, vitest ^4.1.1
- `prepublishOnly` now runs lint and typecheck before build
- Applied `npm audit fix` for transitive dependency vulnerabilities

## [0.2.1] - 2026-02-11

### Changed
- Package renamed from `pi-msg-bridge` to `pi-messenger-bridge` for better clarity
- Updated all repository URLs and documentation to reflect new package name
- Command remains `/msg-bridge` for brevity and ease of use

## [0.2.0] - 2026-02-11

### Added
- WhatsApp integration via Baileys library with QR code authentication
- Slack integration with Socket Mode support
- Discord integration with Message Content intent support
- Debug mode for troubleshooting (config.debug or MSG_BRIDGE_DEBUG env var)
- Non-blocking async transport initialization for faster startup
- Widget toggle command (`/msg-bridge widget`)
- Help command with full command reference
- Automatic invalid session cleanup (WhatsApp 401 handling)
- Session detection to prevent QR spam on startup

### Changed
- Renamed from "remote-pilot" to "msg-bridge" throughout codebase
- Command changed from `/remote` to `/msg-bridge`
- Config file moved from `~/.pi/msg-bridge/config.json` to `~/.pi/msg-bridge.json`
- WhatsApp auth directory: `~/.pi/msg-bridge-whatsapp-auth/`
- All debug output now behind debug flag (no spam by default)
- Status widget only shows connected transports
- Environment variables now override config file settings

### Security
- Config file permissions enforced: chmod 600 for files, 700 for directories
- Config directory permissions validated on startup with warnings
- WhatsApp auth directory created with secure permissions (700)
- Invalid WhatsApp sessions automatically cleared on 401 errors

### Fixed
- QR code display for WhatsApp (using qrcode-terminal instead of Baileys built-in)
- Tool call formatting now shows actual parameters instead of speculation
- Username extraction from WhatsApp messages
- Connection state tracking for accurate widget display
- Startup performance (transports load in background)

### Dependencies
- Added: @whiskeysockets/baileys, qrcode-terminal, @slack/bolt, discord.js
- Known vulnerabilities in transitive dependencies (node-telegram-bot-api, discord.js) - low impact for this use case

## [0.1.0] - 2026-02-10

### Added
- Initial MVP release
- Event-driven architecture using `pi.sendUserMessage()` and `turn_end` events
- Telegram bot integration with polling support
- Challenge-based authentication (6-digit codes)
- Trusted user management
- Admin commands for user and channel management
- Status widget showing connection status
- Commands: `/remote`, `/remote connect`, `/remote disconnect`, `/remote configure`
- Environment variable and file-based configuration
- Support for group chats with mention detection
- Channel authorization modes: all, mentions, trusted-only

### Security
- 6-digit challenge codes with 2-minute expiry
- 3-attempt limit with 5-minute blocking
- First authenticated user becomes admin
- Trusted user validation on all messages

[unreleased]: https://github.com/rolznz/pi-matrix-bridge/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/rolznz/pi-matrix-bridge/releases/tag/v0.5.0
[0.4.0]: https://github.com/tintinweb/pi-messenger-bridge/releases/tag/v0.4.0
[0.1.0]: https://github.com/tintinweb/pi-messenger-bridge/releases/tag/v0.1.0
