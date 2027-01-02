# Gemini Web (`gemini.google.com`) in BotArk

BotArk supports two independent ways to use Google Gemini:

| Mode | Platform ID | Entry point | Credentials | Best for |
| :--- | :--- | :--- | :--- | :--- |
| **Gemini API Key** | `gemini` | AI Studio API Key (`aistudio.google.com/apikey`) | Keychain-encrypted API key (`internal.gemini.*` vault prefix) | Programmatic Gemini API (`generativelanguage.googleapis.com/v1beta/`), multimodal uploads, local SQLite sessions |
| **Gemini Web** | `gemini-web` | `https://gemini.google.com/app` | Isolated Chromium `persist:` partition Google cookies (or cURL / Cookie / JSON import) | Google AI Pro / Ultra web subscriptions, **Gems** (custom apps), linked Google services, and `gemini.google.com` cloud conversations |

The two modes do **not** share bots, account IDs, vault keys, or session stores. Existing `gemini` bots and configs continue to use the Gemini API without any migration.

## Architecture

Follows the Google Antigravity (`src/main/antigravity/`) web-session pattern:

```
Renderer UI / Collaboration Room
  └── GeminiWebAdapter (`src/adapters/gemini-web/GeminiWebAdapter.ts`)
        └── window.electron.geminiWeb (`src/preload/index.ts`, `src/shared/bridge.ts`)
              └── IPC (`src/main/gemini-web/geminiWebIpc.ts`)
                    ├── geminiWebLogin.ts       — isolated BrowserWindow + Google OAuth UA guard
                    ├── geminiWebCredentials.ts — cURL / Cookie / JSON import with rollback
                    ├── geminiWebClient.ts      — ses.fetch on partitionForAccount(accountId)
                    │     ├── geminiWebProtocol.ts    — pure bootstrap / batchexecute / StreamGenerate parsers
                    │     └── geminiWebAttachments.ts — browser-safe image validation & Scotty upload helpers
                    └── (geminiWebAttachments.ts is also imported by GeminiWebAdapter and attachmentDraft.ts)
```

Shared Google first-party helpers (`src/main/googleFirstPartyAuth.ts` and
`src/main/googleCookieImport.ts`) are reused by both Antigravity and Gemini Web:

- Gemini Web authenticates `GET /app` and same-origin RPCs with Google session cookies
  (`SID` / `__Secure-1PSID` / `SAPISID` on `.google.com`, plus host-only `OSID` on
  `gemini.google.com` required since Google's late-2026 cookie contract) and the `SNlM0e`
  (`at`) token. Unlike Antigravity's cross-origin `clients6.google.com` gRPC-Web calls,
  `GET /app` navigations do **not** send `Authorization: SAPISIDHASH` (stale signing cookies
  or clock skew would trigger HTTP 401).
- Credential import scopes `OSID` / `__Secure-OSID` host-only to `gemini.google.com`,
  `LSID` / `__Host-*` to `accounts.google.com`, and session cookies to `.google.com`.
  Accepted formats: Cookie header, multi-line DevTools request headers, cURL (bash / cmd /
  ANSI-C `$'...'`), DevTools Cookies-table TSV, Netscape `cookies.txt`, and Cookie-Editor JSON.
- Multi-account `authuser` probing (`preferred` → saved → `0`, `1`, `2`, `3`) falls back on
  HTTP 401/403/404 and `/u/<n>` → `/app` redirects; the verified index is stored as an HttpOnly
  cookie on the reserved origin `gemini-web.botark.invalid` inside the account's partition.
- Per-account proxy routing via `applyProxyToPartition(accountId)` before every request.
- Cookies, tokens, account IDs, and emails never cross into logs; redacted `[gemini-web-auth]`
  diagnostics are written to `logs/gemini-web-auth.log`.

## Protocol notes

Gemini Web's frontend (`BardChatUi`) uses Google's Wiz bootstrap + `batchexecute` / `StreamGenerate` RPC transport:

1. **Session probe & bootstrap (`GET /app`, `/u/<n>/app`, or `/app/<id>`)**
   - Sent with browser navigation headers (`Accept: text/html,...`, `Sec-Fetch-Mode: navigate`),
     following safe Google redirects manually (`ServiceLogin?osid=1` → `accounts/SetOSID` → `/app?pli=1`)
     and retrying once when `Set-Cookie` rotates the session mid-bootstrap.
   - `WIZ_global_data` supplies the anti-CSRF token `SNlM0e` (`at`), build label `cfb2h` (`bl`),
     session ID `FdrFJe` (`f.sid`), account language `TuX5cc`, and email `oPEP7c`.
   - `AF_initDataCallback({key: 'ds:...', data: [...]})` embeds recent conversations and, on
     `/app/<id>`, the conversation turns.
   - Parsed with a safe JS-literal reader (`parseJsLiteral`) — no `eval` — with full-block field
     fallback for large (`>150 KiB`) `WIZ_global_data` objects.
   - Sign-in detection is driven by the final redirect URL and actual Google sign-in page DOM/flow
     markers (`GlifWebSignIn`, non-BardChatUi `eptZe`), never by `accounts.google.com/ServiceLogin`
     links embedded in the signed-in OneBar account menu.

2. **RPC transport (`POST /u/<n>?/_/BardChatUi/data/batchexecute?rpcids=<id>&source-path=...&f.sid=...&bl=...&rt=c`)**
   - Form body: `f.req=<urlencoded [[ [rpcId, JSON.stringify(payload), null, "generic"] ]]>&at=<SNlM0e>&`.
   - Response: XSSI prefix `)]}'` followed by `<length>\n<json>\n` frames containing
     `["wrb.fr", rpcId, "<inner JSON string>", ...]` envelopes (or `["e", code, ...]` errors).
   - `GeminiWebBatchexecuteParser` reassembles arbitrarily split chunks, skips null-payload
     keepalive frames, and enforces frame size limits.

3. **RPCs used**
   - `StreamGenerate` (`POST /_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate`):
     `f.req=JSON.stringify([null, JSON.stringify(inner)])&at=<SNlM0e>`, with `inner[0]` prompt,
     `inner[1]` language, `inner[2]` `[c_id, r_id, rc_id, ...]` cursor, and `inner[19]` optional Gem ID.
     When outgoing image attachments are present, `inner[0][3]` carries one
     `[[<uploadedFileRef>, 1, null, <mimeType>], <filename>, null, null, null, null, null, null, [0]]`
     tuple per uploaded image (text-only turns keep `inner[0][3] = null`).
     Streamed candidate snapshots are reassembled by `GeminiWebStreamAccumulator`.
   - `MaZiqc`: conversation list. Recent chats use `[pageSize, pageToken, [0, null, 1]]`;
     pinned chats are a separate category `[pageSize, null, [1, null, 1]]`. The first page
     fetches both, marks pinned rows (`entry[2] === true`), and sorts pinned chats first.
     Falls back to `/app` bootstrap conversations if the recent list is empty or rotated.
   - Conversation history: `/app/<id>` `AF_initDataCallback` primary, `hNvQHb`
     (`ListConversationTurns`, newest-first normalized to chronological) RPC fallback.
   - `MUAZcd` (`UpdateConversation`, `[null, [["title"]], [c_id, title]]` or
     `[null, [["pinned"]], [c_id, title|null, pinned]]`) / `GzXR5e`
     (`DeleteConversation`, `[c_id]`): rename / pin / delete conversation.
   - Gems: optional Gem ID or `https://gemini.google.com/gem/<id>` URL bootstraps from the Gem page.

4. **Outgoing image attachments (`content-push.googleapis.com/upload/` Scotty resumable upload)**
   - Before `StreamGenerate`, the main process validates every attachment up front:
     **PNG, JPEG, WebP, and GIF only**, at most **10 images per message**, at most **20 MiB per image**,
     non-empty base64 bytes, and magic-byte sniffing (`sniffMediaMimeFromBytes`) so a PDF/SVG/video
     renamed to `.png` is rejected before any bytes leave the machine.
   - Uploads run sequentially inside the account's isolated Electron partition (`ses.fetch` after
     `applyProxyToPartition(accountId)`), authenticated with partition Google cookies and a fresh
     `Authorization: SAPISIDHASH ...` header signed for `https://gemini.google.com` (adjusted by the
     observed Google `Date` clock offset). Cookie and Authorization values are never logged.
   - Step 1 (`POST https://content-push.googleapis.com/upload/?[authuser=N]`): sends
     `push-id: feeds/mcudyrk2a4khkz`, `x-tenant-id: bard-storage`, `x-goog-upload-protocol: resumable`,
     `x-goog-upload-command: start`, `x-goog-upload-header-content-length`, and
     `x-goog-upload-header-content-type` with an empty body.
   - Step 2 (`POST <x-goog-upload-url>`): validates that the returned session URL is HTTPS on
     `content-push.googleapis.com` (exact host or subdomain, no embedded credentials, redirects
     disabled via `redirect: 'error'`), then sends `x-goog-upload-command: upload, finalize` and
     `x-goog-upload-offset: 0` with the raw image bytes.
   - The finalize body (`x-goog-upload-status: final`) returns the file token (bare `/contrib/...`
     token, `lh3.googleusercontent.com` URL, or XSSI/JSON-wrapped token), which is validated and
     inserted into `StreamGenerate` `inner[0][3]` as
     `[[<fileRef>, 1, null, <mimeType>], <filename>, null, null, null, null, null, null, [0]]`.
   - Uploading emits a neutral `uploading` busy activity but **does not** fire `onAccepted`;
     acceptance still happens only when `StreamGenerate` acknowledges the turn, so failed or
     cancelled uploads remain safe to retry. `cancelRun` aborts any in-flight upload `fetch`.

5. **Acceptance, cancellation & recovery**
   - The adapter fires `onAccepted` once `StreamGenerate` acknowledges the turn; any error or
     cancellation after acceptance is surfaced as `no-reply` (`AbortError` on cancel) so
     collaboration rooms never blindly re-send. Pre-acceptance errors (401/403/502) and
     Stop-before-acceptance (499) never fire `onAccepted` and leave the prompt retryable.
   - Stop aborts the in-flight `StreamGenerate` stream. (Gemini Web has no documented standalone
     cancel RPC; closing the stream stops waiting for further chunks locally.)
   - If the stream drops mid-turn after acceptance, the client falls back to reading
     `/app/<c_id>` history to recover the assistant reply; if a stream yields no payload at all
     (e.g. housekeeping-only frames), the turn fails fast with a terminal 502 error instead of hanging.

6. **Media proxy (`fetchMedia`)**
   - Renderer CSP (`img-src 'self' data: blob:`) blocks direct `https:` image loads, so
     `MediaPreview` routes Google media URLs through `geminiWeb.rpc({ action: 'fetchMedia' })`.
   - `fetchGeminiWebMedia` downloads through the account partition's `ses.fetch` strictly limited
     to HTTPS on `googleusercontent.com`, `ggpht.com`, `gstatic.com`, and `storage.googleapis.com`
     (exact host or subdomain, no URL credentials, redirects re-validated on every hop) with a
     20 MiB byte cap, returning `{ dataBase64, mimeType, filename }` for `data:`/`blob:` preview.

## Verification status (honest matrix)

| Area | Status |
| :--- | :--- |
| `WIZ_global_data` / `AF_initDataCallback` bootstrap extraction (no `eval`) | Unit-tested with recorded-shape fixtures |
| `batchexecute` request encoding & incremental chunk framing (every split boundary, errors, size cap) | Unit-tested |
| `StreamGenerate` candidate reassembly (cumulative + delta chunks, drafts, thoughts, media metadata) | Unit-tested with recorded-shape fixtures |
| Conversation list & transcript normalization (markdown/code, attachments, follow-up cursor) | Unit-tested |
| Cookie / cURL / Windows cmd / JSON import & rollback on failed verification | Unit-tested |
| Session probe across multi-account `authuser` indices & expired-session detection | Unit-tested with mocked `ses.fetch` |
| Adapter registration, streaming events, abort, `no-reply`, error mapping, mobile gating & API Key coexistence | Unit-tested |
| Outgoing image upload request builders, Scotty response parsing, magic-byte/MIME/count/size validation, host allowlist | Unit-tested with realistic fixtures (no live Google account) |
| `StreamGenerate` attachment encoding (`inner[0][3]`), upload-before-stream ordering, pre-acceptance upload abort & error mapping, adapter/IPC/composer gating | Unit-tested with mocked `ses.fetch` / bridge |
| **Live Google sign-in at `gemini.google.com` (embedded window + passkey/compat fallback)** | **Needs live Google account verification** |
| **Live resumable image upload (`content-push.googleapis.com/upload/` tenant/headers/token shape) & `StreamGenerate` multimodal turn** | **Needs live Google AI Pro/Ultra account verification (see manual checklist)** |
| **Outgoing PDF / text / audio / video uploads** | **Not supported in MVP; document ingestion RPC pipeline needs live-account verification** |
| **Current production RPC IDs (`hNvQHb`, `MaZiqc`, `khRoWe`, `z6a0Od`, `ST9vvd`) and candidate field indices** | **Needs live verification against a signed-in session** |
| **Live Gem (`/gem/<id>`) streaming & linked-service tool output shapes** | **Needs live Google AI Pro/Ultra verification** |

## MVP limitations

- **Outgoing attachments (images only)**: direct sends from BotArk support **PNG, JPEG, WebP, and GIF**
  images (up to **10 images** per message, **20 MiB** each), including image-only messages without text.
  PDFs, plain-text/code files, audio, video, SVG, and AVIF are rejected up front with a localized
  `unsupported` error because Gemini Web's non-image document ingestion pipeline could not be verified
  without a live Google account. You can still upload those files in the built-in Gemini Web session
  (`WebSessionPane`); image and file metadata from cloud conversations is parsed and synced into BotArk.
- **Stop generation** aborts the local `StreamGenerate` HTTP stream; Gemini Web does not expose a
  documented standalone cancel RPC in `batchexecute`.
- **Mobile sync**: `gemini-web` is desktop-only alongside `gemini`, because iOS/Android companions
  do not yet decode `'gemini-web'` in their platform enum. Gemini Web bots can still join desktop
  collaboration rooms (their room-member `platformId` is omitted in mobile snapshots).

## Manual test checklist (requires a Google account)

1. **Coexistence**: open an existing **Google Gemini (API Key)** bot; confirm its saved API key,
   model list, and local conversations still load and stream.
2. **Add Gemini Web**: **New bot → Gemini Web (网页版)** → sign in with Google in the pop-up window
   at `gemini.google.com/app`. Confirm the window closes automatically and the account shows online.
3. **Paste import**: sign out, choose **Open in system browser → Paste credentials**, paste a
   `Copy as cURL` from a `gemini.google.com` `batchexecute` request, and confirm verification succeeds.
   Paste invalid cookies and confirm previous session cookies are preserved.
4. **Send & stream**: send a prompt asking for markdown and a fenced code block; confirm progressive
   `message_delta` updates and final formatting.
5. **Follow-up & new chat**: send a follow-up in the same chat (confirm it threads onto `c_...`),
   then click **New conversation** and confirm a fresh chat starts.
6. **Stop**: click Stop mid-stream; confirm typing clears, the account returns online, and the next
   message sends cleanly.
7. **History sync**: open `gemini.google.com` in a browser, send a message with an image, then click
   **Sync conversation** / switch to that conversation in the right inspector (`⌘I`). Confirm turns,
   code blocks, and image metadata appear. Rename and delete a conversation from the inspector.
8. **Multi-account**: add a second Google account on Gemini Web; confirm cookies, proxies, and
   conversations stay isolated and both can stream in parallel.
9. **Session expiry & rate limit**: clear Google cookies externally and send a message (expect a
   re-login prompt, not a silent failure); verify 429 surfaces a retryable rate-limit message.
10. **Collaboration room**: add a Gemini Web bot to a room, run a round, and stop a slow turn;
    confirm the room does not double-send accepted prompts.
11. **Outgoing image upload**: attach a PNG, JPEG, WebP, and GIF via `+`, drag-and-drop, and paste;
    ask Gemini to describe each image, and confirm the reply actually references the image content.
    Open `gemini.google.com` in a browser and confirm the uploaded image appears in the same cloud chat.
12. **Image-only & multi-image turns**: send an image with no prompt text, then send 2–10 images in one
    message and confirm all are analyzed. Attach 11 images and confirm the 11th is flagged until you
    remove one (at which point it becomes sendable).
13. **Attachment guardrails**: attach a PDF / `.txt` / SVG (expect a localized images-only chip error and
    Send disabled), and an image over 20 MiB (expect the 20 MB limit error). Confirm removing the blocked
    chip re-enables Send without losing typed text.
14. **Stop during upload & expired session**: attach a large image on a slow connection and click Stop
    while it uploads; confirm the turn is not marked accepted (`onAccepted` does not fire) and the next
    message works. Expire/revoke the Google session and send an image; confirm a clear re-login error
    rather than a silent drop. (Collaboration rooms currently send text-only prompts for all platforms;
    the same pre-acceptance semantics keep room turns safe if room attachments are enabled later.)
