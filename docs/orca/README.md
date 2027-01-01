# Orca bots in BotArk (native `orca` CLI adapter)

BotArk can chat with [Orca](https://orca.dev/docs/bots) bots through the
documented `orca` CLI — no reverse-engineered WebSocket protocol and no
extra relay. One BotArk bot is bound to one Orca bot on one Orca host.

## Setup

1. Install Orca and create a bot (Orca sidebar → **Bots** → **+**).
2. Register the CLI: Orca **Settings → General → Orca CLI**, then verify in
   a terminal:

   ```bash
   command -v orca        # Linux: command -v orca-ide
   orca status --json
   orca bot list --json
   ```

   Orca must be running (or start it headless with `orca serve`).
3. In BotArk: **New bot → Orca**. BotArk runs `orca status` + `orca bot list`
   and shows the bots it found; pick one (or type its name) and continue.
   Open the bot's chat in Orca at least once — BotArk messages the bot's
   Home chat (never its most recent automation thread).

Optional fields in the connect form:

- **Paired host (`--environment`)**: name of a paired
  [Remote Orca Server](https://orca.dev/docs/remote-servers) (e.g. over
  Tailscale). Empty means the local Orca runtime.
- **Binary path**: full path to the `orca` executable if it is not on
  `PATH` (on Linux the default name is `orca-ide`).

No credentials are entered or stored in BotArk. The CLI talks to the Orca
runtime under your own login; account config (binary path, host, bot name)
is kept in `orca-accounts.json` in BotArk's user-data directory.

## How a message flows

All commands run in the Electron main process via `execFile` with an
argument array (never a shell), always with `--json`:

| Step | Command |
| :--- | :--- |
| Detect / connect | `orca status --json`, `orca bot list --json` |
| Find the bot's chat | `orca bot chats --bot <name> --json` |
| Sync history | `orca agent read orca_session_id:<id> --limit 100 --json` (Home chat) |
| Send | `orca agent send orca_session_id:<id> "<text>" --json` |
| Wait for the turn | `orca agent wait <request-id> --timeout <seconds> --json` |
| Read the reply | `orca agent read orca_session_id:<id> --limit 100 --json` |

History syncs from the bot's Home chat: BotArk hydrates the transcript
(latest 100 messages, the CLI `--limit` maximum) when you select the bot,
when its account connects, on window focus, every 30s while the bot is
selected, and via the chat-header sync button — so messages sent from the
Orca app appear without chatting in BotArk first. Tool entries and literal
`NO_REPLY` entries are skipped. Verified `agent read` entries carry no ids
or timestamps, so BotArk derives content-based ids and reconciles them
against previously synced messages as the 100-entry window slides — repeated
messages never collide or duplicate, and first-seen ordering times are
preserved.

`agent send` reporting acceptance is surfaced to the UI immediately; a
later wait/read failure is reported as "accepted, no reply" so the message
is never silently re-sent. A `timed_out` wait likewise resolves as
no-reply rather than an error.

## Collaboration rooms

Orca bots join collaboration rooms like any other platform. Every room
turn goes through a **dedicated per-room chat** — never the owner's Home
chat:

- Before a member's first turn, BotArk resolves its room chat: an existing
  chat id persisted with the room member is re-validated (`orca bot chats
  --bot <name> --json`), and must still exist, be open, and explicitly not
  Home (`home: false`); otherwise a fresh dedicated chat is created with
  `orca orchestration send --to bot:<name> --chat new --type handoff`, and
  the exact created chat is verified from the send result / before-after
  chat-list diff (never guessed by recency).
- The turn itself is sent with `orca agent send orca_session_id:<chatId>`
  and awaited with `orca agent wait` exactly like a 1-1 chat. The member's
  persisted session id doubles as its room chat binding, so follow-up turns
  reuse the same dedicated chat; clearing the room transcript (or branching
  a room) resets it and the next turn ensures a chat again.
- Main-side validation re-lists the bot's chats before every room send and
  rejects missing, closed, Home (`home: true`), or home-unspecified chats as
  room targets, so room prompts can never land in the owner's Home
  conversation even if a stale binding is somehow persisted. Writing a
  replacement chat resets the member's context cursor so the new chat gets
  the full brief and room history, not a delta prompt.
- History sync stays on the Home chat for the 1-1 conversation; room
  transcripts are local to BotArk.

## Limitations

- **Approvals / "needs you"** are not exposed by the documented CLI
  surface yet; answer them in the Orca app. This is the main follow-up.
- **Attachments** are not supported (text only).
- Replies are not streamed token-by-token; the full reply appears when the
  turn finishes (`agent wait` + `agent read`).
- **Leading `--`**: the Orca CLI argument parser treats any token starting
  with `--` as a flag and does not support `--` end-of-options, so BotArk
  rejects `--`-prefixed bot names, paired hosts, and message texts with a
  clear validation error instead of letting the CLI reinterpret them.
- One Orca bot per BotArk bot; add the platform again for another bot/host.
- Today bots stay 1-1 only (no room support).

## Phone sync (iOS / Android companions)

Orca bots sync to the mobile companions over the same LAN Mobile Sync bridge
as every other platform: the bot, its account status, and its Home-chat
history appear on the phone, and messages sent from the phone are relayed
through the desktop's Orca adapter (so the desktop must be running and
paired; the phone never talks to Orca directly). Replies arrive as full
messages when the turn finishes, matching the desktop behavior above.

Older companion builds decode platform IDs as a closed enum without
`orca`, so sync is capability-gated: updated apps advertise
`orca-platform-v1` (WebSocket `caps` query param / `hello` capabilities, and
`caps` on the pair and snapshot HTTP endpoints). Clients that do not
advertise it keep working unchanged — the desktop strips Orca bots,
accounts, and messages from their snapshots, omits the Orca platform from
room members, withholds snapshot patches (which could reintroduce Orca
entries) in favor of full filtered snapshots, and skips Orca live events.
The offline `.botark-sync` bundle likewise omits Orca, since bundle import
has no capability handshake; live sync adds Orca back for updated apps.
When creating collaboration rooms from the phone (`room-create-v1`), Orca bots
are eligible members like any other platform; their room traffic follows the
same dedicated-chat routing described above.

## Schema verification

The parsers in `src/main/orca/orcaClient.ts` accept the verified envelopes
plus legacy/bare variants and are pinned by fixture tests in
`src/main/orca/orcaClient.test.ts`:

- `status`, `bot list`, `bot chats`, `agent send`, and `agent read` were
  verified against Orca v1.4.305 (2026-12-13): envelope
  `{ id, ok, result, _meta }`, send request id at `result.receipt.requestId`,
  read entries under `result.entries` with `kind`/`role`/`text`.
- `agent wait` and error envelopes were verified against Orca v1.4.309
  (2026-12-14): wait verdicts return `{ ok: true, result: { requestId, status, reason } }`
  (`status`: `done` / `timed_out` / `unproven` / `fenced` / `refused`, with
  exit code 0 for `done`, 2 for `timed_out`, 1 otherwise); CLI failures
  return `{ ok: false, error: { code, message } }`.

## Testing a CI build

The CI workflow packages macOS (and Windows) installers on pull requests
and uploads them as run artifacts (`botark-macos-latest`, kept 3 days).
The macOS build is unsigned: download the artifact from the workflow run,
unzip it, and open the `.dmg`/app with right-click → Open the first time.
