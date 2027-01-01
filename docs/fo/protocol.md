# Fo by Wajo — Integration Notes

Fo is Wajo's personal action agent (calls, email, bookings, purchases with
approval). BotArk connects to it through Wajo's **official MCP server**, so Fo
appears as a regular sidebar bot next to the other platforms.

## Endpoint & Auth

| Item | Value |
| :--- | :--- |
| MCP endpoint | `POST https://mcp.api.wajo.ai/fo` (streamable HTTP) |
| Auth | `X-API-Key: wak_…` header |
| Plan required | **OG Fo or higher** — Fo Mini cannot connect to MCP |
| Key source | Wajo web → Settings → Fo MCP |

The key is entered in the New bot flow, verified in the main process against
`list_fo_conversations` before anything is stored, and kept in the encrypted
vault (`internal.fo.<accountId>`). It never returns to the renderer. Traffic
goes through `proxyFetch` with the per-account proxy, fail-closed, like every
other platform.

## Tools Used

| Tool | Use in BotArk |
| :--- | :--- |
| `ask_fo` | Send a task/message to Fo |
| `get_fo_reply` | Poll while a turn is `working` |
| `list_fo_conversations` | Key verification on connect / rekey only |

`get_fo_conversation` is not exposed over IPC; BotArk keeps the local chat
transcript for each Fo bot.

## Turn Lifecycle

1. Sending a chat message calls `ask_fo`. As soon as `ask_fo` accepts the turn,
   the returned Fo `conversationId` is bound as the bot's session id, so
   follow-ups continue the same Fo thread even after Stop or an app restart.
   On reconnect, a bot without a bound session hydrates the remembered
   conversation from the vault.
2. Clicking **New conversation** in the chat header clears the remembered Fo
   conversation (in the vault and in the adapter) and starts a fresh chat; the
   next message sends `newConversation: true`.
3. If the turn comes back `working`, BotArk polls `get_fo_reply` (40 s
   server-side wait per call, at least 1 s between client polls, 15 min overall
   deadline) instead of re-sending — re-sending would start a second task. Each
   `working` poll emits `typing` + busy `activity` so the reply watchdog never
   marks an active Fo turn as stalled. 429 / 5xx / transient poll failures back
   off exponentially with jitter (2 s → 30 s cap, up to 5 consecutive
   failures); HTTP 401/403 during ask or poll maps to `not-connected`.
4. Unknown non-terminal statuses (e.g. `running`, `queued`, `processing`,
   `waiting_approval`) keep polling until the deadline instead of emitting
   progress text as a final reply. Explicit error payloads (`isError`, `error`,
   `ok: false`) and `failed` turns are reported as failures (`no-reply` once
   accepted), never as not-sent: the task may already have been accepted by Fo.
5. The store's hard send timeout for Fo is 17 min (`FO_SEND_HARD_TIMEOUT_MS`),
   longer than the adapter's 75 s ask + 15 min poll deadline, so the adapter's
   own terminal status always wins.
6. Stop ends the local wait and ignores any late reply in BotArk. It does
   not cancel a task in Wajo; check Wajo before retrying an external action.

## Key Management

- Replacing the API key with a **different** Wajo key clears the remembered
  `conversationId` (it belongs to the previous Wajo account) and detaches the
  bot's bound session so the next message starts a fresh thread.
- An in-flight turn that finishes after a rekey or Disconnect/Remove never
  writes its stale credentials or conversation back to the vault.
- **Disconnect** in Settings → Fo only pauses the connection; the key stays in
  the vault and **Reconnect** restores it. **Remove key** deletes the stored
  key after a confirmation prompt.

## Scope & Limitations

- Fo approvals for calls, email and purchases stay in Wajo; BotArk only
  relays the task text and the reply.
- Fo bots are 1:1 only: they are excluded from collaboration rooms, PeerSync
  isolated dispatch, and mobile sync (companion apps use a closed platform
  enum that does not include `fo`).

## Icon

Wajo publishes no public SVG brand asset on wajo.ai, so
`src/renderer/src/assets/platforms/fo.svg` is a simple redraw of Fo's face
mark (two oval eyes and a smile). Happy to swap in an official asset if Wajo
provides one.
