# BotArk Privacy & Outbound Network Inventory

Last verified against commit `1fdd65c40bb46a2d0ec5e5ccbbc5143618f39934` (`main`, v0.28.0); the **App update check** entry and local-store list were subsequently updated for the `autoCheckForUpdates` setting, the **Dispatch MCP — Cloudflare quick tunnel** entries were updated for explicit public-tunnel opt-in, the **PeerSync** notes were updated for `botark://peer-invite` deep links, and the **Platform connectivity probe** entry was added for the on-demand per-account RTT check.

This document lists every outbound network connection the BotArk desktop app (`src/main/**`, `src/adapters/**`, `src/renderer/**`) can make, when each one fires, what it sends, whether it is on by default, and how to turn it off. Every entry was verified against the source code; the grep commands at the end let you re-check any claim yourself.

Scope notes:

- This inventory covers the Electron desktop app. The companion iOS/Android apps (`ios/`, `android/`) and the marketing site (`site/`) are separate codebases.
- Several features launch external programs you install or configure (`cloudflared`, `tailscale`, the `orca` CLI, stdio MCP servers) or open URLs in your OS browser. Those programs make their own network connections under their own policies; where BotArk invokes them, that is called out explicitly.

## Zero telemetry

BotArk has no analytics, crash-reporting, or usage-beacon code, and operates no BotArk backend server.

- No telemetry or crash SDK is imported anywhere in `src/` (no Sentry, PostHog, Mixpanel, Amplitude, Segment, Bugsnag, Datadog, New Relic, `crashReporter`, or `navigator.sendBeacon`).
- Uncaught errors in the main process are written to the local console only (`src/main/index.ts:217-223`).
- The renderer's Content-Security-Policy (`src/renderer/index.html:9`) restricts `connect-src` to `'self' ws: http://localhost:*` and `img-src` / `media-src` to `'self' data: blob:`, so UI code cannot quietly fetch remote origins; platform traffic goes through the Electron main process.
- The only connection BotArk initiates **without** you adding an account or enabling a feature is the GitHub Releases update check described below.

Third-party platforms you sign in to (for example Meta Muse, Google, OpenAI, Hark, or Manus) run their own telemetry inside their own web pages and APIs when BotArk loads them. That traffic is between your machine and that platform, under that platform's privacy policy.

## Summary table

| Feature | Destination | When it fires | Data sent | Default | How to disable |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **App update check** | `api.github.com`, `github.com` (plus GitHub's release-asset CDN when `electron-updater` downloads an update) | 8 s after launch, then every 4 h while **Automatically check for updates** is on; also on manual "Check for updates" | `GET` for latest release manifest/tag; `User-Agent: BotArk/<version>` on the API fallback. No account or device data | **On** | Turn off **Settings → General → Automatically check for updates** (manual "Check for updates" still works); or block `github.com` / `api.github.com` (and GitHub's asset CDN) in a firewall or proxy |
| **Meta Muse** | `muse.ai`, `hatch.metaaivm.com` (`wss://…/v1/noise`), Meta/Google/Apple SSO hosts in login windows, plus public HTTPS media/avatar URLs returned by Muse | While a Muse account is signed in: login, chat, control plane, 12 s session heartbeat, 60 s quota poll, artifact/avatar fetches | Session cookies (only to `muse.ai`), chat prompts/attachments, device `node_id`, `GET` for media | Off until you add a Muse account | Sign out / remove the account |
| **Muse batch OTP inbox** | User-supplied inbox URL (e.g. a temp-mail page) | Only during batch email-OTP auto-login | `GET` of the inbox page you entered | Off | Don't use batch auto-login |
| **Grok Bot** | `api2.cursor.sh`, `cursor.com`, `authenticator.cursor.sh`, optional xAI issuer (e.g. `auth.grok.com`), plus Cursor-issued presigned storage URLs for attachments/agent files | While a Grok account is signed in: login, token refresh, Connect-RPC calls, file upload & download | OAuth tokens (only to `api2.cursor.sh` and, for xAI accounts, the xAI issuer — never to storage hosts), chat prompts, raw attachment bytes (`PUT`), download `GET` | Off until you add a Grok account | Sign out / remove the account |
| **ChatGPT Dot** | `chatgpt.com`, `ws.chatgpt.com` (WSS), `codex-cloud-backend.chatgpt.com` (WSS), `auth.openai.com`, Google/Apple/Microsoft SSO hosts in login windows, plus dynamic storage hosts for files (`*.blob.core.windows.net`, `*.oaiusercontent.com`, redirect targets) | While a Dot account is signed in: login, token refresh, room REST/SSE, Celsius WS, native turns, file upload & download | OAuth tokens/cookies (only to `chatgpt.com`, `codex-cloud-backend.chatgpt.com`, `auth.openai.com` — never to storage hosts), chat prompts, rate-limit reads, raw attachment bytes (`PUT`), download `GET` | Off until you add a Dot account | Sign out / remove the account |
| **Hark** | `app.hark.com`, plus Hark-issued presigned S3 upload/download URLs | While a Hark account is signed in: login, chat/SSE, file upload & download | Session cookies, chat prompts, attachment bytes | Off until you add a Hark account | Sign out / remove the account |
| **Hermes** | User-configured `baseUrl` (default `http://127.0.0.1:8642`) | While a Hermes account is connected: health/capabilities, sessions, chat stream | `API_SERVER_KEY` (if set), chat prompts | Off until you add a Hermes account (default target is loopback) | Remove the Hermes account |
| **Cue (Manus)** | `cue.im`, `api.manus.im` (HTTPS + `wss://…/socket.io/`), `api.manus.ai`, Google/Apple/Microsoft SSO hosts in login windows, allowlisted media CDNs, plus the presigned `upload_url` host returned by `api.manus.ai/v2` | While a Cue account is signed in: login, chat socket, quota, file upload, media fetch | Session token/cookies (only to `cue.im` / `manus.im` / `manus.ai`), chat prompts, raw attachment bytes (`PUT`), media requests | Off until you add a Cue account | Sign out / remove the account |
| **Google Antigravity** | `antigravity.google.com`, `aicode.clients6.google.com`, Google sign-in hosts | While an Antigravity account is signed in: login, gRPC-Web RPC, streaming | Google session cookies (SAPISIDHASH-signed), chat prompts | Off until you add an account | Sign out / remove the account |
| **Orca** | None directly from BotArk (spawns local `orca` CLI) | On Orca account actions | None from BotArk; the `orca` CLI handles any Remote Orca Server you select | Off until you add an Orca account | Remove the Orca account |
| **DS Bot / DSH** | User-configured MCP/Channel URL (default `127.0.0.1:8797` / `127.0.0.1:3080`) or `wss://relay.dsbot.app/v1/link` (or self-hosted relay) | While a DS Bot account is connected: MCP calls, channel SSE, Noise relay | Client token or Noise-encrypted payloads, chat prompts | Off until you add an account | Remove the DS Bot account |
| **Today.ai** | `api.today.ai`, `auth.today.ai` | While a Today account is connected: OAuth login/refresh, API calls | OAuth tokens, requests you make | Off until you add an account | Remove the Today account |
| **Google Gemini (API key)** | `generativelanguage.googleapis.com` (or your custom `baseUrl`) | On model list / chat turns | API key, chat prompts & attachments | Off until you add an account | Remove the account |
| **Gemini Web** | `gemini.google.com`, `content-push.googleapis.com`, allowlisted Google media hosts, Google sign-in hosts | While a Gemini Web account is signed in: bootstrap, `batchexecute`, `StreamGenerate`, image upload | Google session cookies (SAPISIDHASH-signed), prompts & images | Off until you add an account | Sign out / remove the account |
| **Qwen (DashScope)** | `dashscope.aliyuncs.com` or `dashscope-intl.aliyuncs.com` | On model list / chat turns | API key, chat prompts | Off until you add an account | Remove the account |
| **Doubao (Volcengine Ark)** | `ark.cn-beijing.volces.com` | On model list / chat turns | API key, chat prompts | Off until you add an account | Remove the account |
| **Proxy health check** | `www.cloudflare.com/cdn-cgi/trace`, fallback `www.gstatic.com/generate_204` | Only when you click **Test** on an account proxy or proxy pool | Empty `GET` through the proxy under test; reads exit IP/country from the trace body | Off (manual) | Don't click Test; no background probing exists |
| **Platform connectivity probe** | The account platform's own canonical API endpoint (e.g. `muse.ai`, `chatgpt.com`, `api2.cursor.sh`, `app.hark.com`, `generativelanguage.googleapis.com`, `dashscope.aliyuncs.com`, `ark.cn-beijing.volces.com`, `gemini.google.com`, `aicode.clients6.google.com`, `api.manus.im`, `api.today.ai`, `mcp.api.wajo.ai`) | Only when you click **Test connectivity** in an account's Proxy panel or in **Settings → Bot Connections** | Unauthenticated `GET` (no API keys, cookies, tokens, or account credentials; redirects not followed) through that account's own egress (its configured proxy, or direct/system when none); measures round-trip time only | Off (manual) | Don't click **Test connectivity**; no background or periodic probing exists |
| **Slack bridge** | Slack Web API + Socket Mode WSS URL (via `@slack/web-api` / `@slack/socket-mode` defaults) | When you click **Connect** with Slack tokens (and on renderer reload within the same session) | App/bot tokens, messages posted to bound channels | Off | Disconnect / Forget in the room's Slack panel |
| **MCP Hub (remote servers)** | User-configured HTTP/SSE MCP URLs; local stdio commands | On manual start, or at launch only for servers with explicit `autoStart` consent | MCP JSON-RPC, configured headers; stdio children do their own I/O | Off | Stop/disable the server or clear its auto-start |
| **Dispatch MCP — loopback** | Binds `127.0.0.1:<ephemeral>` | When you enable the connector (or `BOTARK_DISPATCH_AUTOSTART=1`) | Inbound MCP calls authenticated by bearer token | Off | Stop the connector |
| **Dispatch MCP — Cloudflare quick tunnel** | `*.trycloudflare.com` via local `cloudflared` | Only after you explicitly choose **Expose via public Cloudflare tunnel** (or Tunnel mode = Quick), confirm the risk dialog, and enable the connector | Outbound tunnel from `cloudflared` carrying authenticated MCP traffic | **Off** (connector defaults to local-only `127.0.0.1`; public quick tunnel requires explicit opt-in) | Switch Tunnel mode to **Off** (revokes opt-in and stops any running tunnel), or stop the connector |
| **Dispatch MCP — Cloudflare named tunnel** | Your own tunnel hostname via local `cloudflared` | When Tunnel mode = Named and you enable the connector | Same as above, using your `TUNNEL_TOKEN` | Off | Set Tunnel mode to Off, or stop the connector |
| **Dispatch MCP — Cloudflare Access** | `<your-team>.cloudflareaccess.com/cdn-cgi/access/certs` | Only when Cloudflare Access verification is configured, on inbound requests | `GET` for the public JWKS signing keys | Off | Disable Cloudflare Access in Dispatch MCP settings |
| **Dispatch MCP — Tailscale** | Tailnet interface bind + optional `tailscale serve` | When Tunnel mode = Tailscale and you enable the connector | Authenticated MCP traffic over your tailnet | Off | Set Tunnel mode to Off, or stop the connector |
| **Workspace Portal** | Binds `127.0.0.1:<ephemeral>`; optional `*.trycloudflare.com` quick tunnel | On demand when a room member needs web-based workspace access | Password-protected portal to allowlisted workspace files | Off; public tunnel requires an explicit confirmation dialog | Close the portal / decline the tunnel prompt |
| **Mobile Sync** | Listens on port `19472` for paired iOS/Android devices (LAN / Tailscale) | Only after you enable Mobile Sync; auto-starts on later launches while enabled | AES-256-GCM encrypted sync payloads to paired devices | Off | Turn off Mobile Sync in Settings |
| **PeerSync** | LAN / Tailscale peers (`ws://<host>:<port>/peer-sync/v1`); optional self-hosted relay | Only after you start PeerSync or pair with a peer | End-to-end encrypted envelopes to paired peers | Off (relay also off) | Stop PeerSync; disable/clear the relay |
| **Bitwarden / Vaultwarden** | `vault.bitwarden.com` or your self-hosted HTTPS URL | Only when you unlock/sync the vault with your master password | API `client_id`/`client_secret`, device id/name; vault stays end-to-end encrypted | Off | Disconnect Bitwarden in Password Vault settings |
| **KeePass (`.kdbx`)** | None — local file only | Never | Nothing | Local only | n/a |
| **External links** | Whatever `http(s)` URL you click | On click, handed to the OS browser via `shell.openExternal` | Handled by your browser, not BotArk | On click | Don't click |

## Per-area notes

### 1. App updates

Source: `src/main/updater.ts`, `src/main/updateCheck.ts`, `src/main/updateCheckPreferencesStore.ts`, `electron-builder.config.cjs:127-137`.

- `startAutoUpdater()` is called once the app is ready (`src/main/index.ts`). When `autoCheckForUpdates` is enabled (the default), it runs a first background check **8 seconds** after startup and repeats every **4 hours** (`CHECK_INTERVAL_MS`). When disabled, no startup or periodic timer is scheduled, any pending timer or in-flight background check is cancelled, and background checks do not open the update popup; a native update download that has already started is not cancelled by opting out.
- On packaged builds that support in-place updates (Developer ID-signed macOS, Windows, and Linux AppImage with `app-update.yml` present), `electron-updater` queries the GitHub Releases feed configured in `electron-builder.config.cjs` (`provider: github`, `owner: qybaihe`, `repo: botark`). On those builds `autoUpdater.autoDownload` is enabled while automatic checks are on (or during a manual check) and `autoInstallOnAppQuit` is `true` (`src/main/updater.ts`), so a newer release is downloaded in the background and installed on quit.
- On unsigned macOS builds, `.deb` installs, unpackaged dev runs, or if the native manifest check fails, BotArk falls back to `GET https://api.github.com/repos/qybaihe/botark/releases/latest` with headers `Accept: application/vnd.github+json` and `User-Agent: BotArk/<currentVersion>` (`src/main/updater.ts`). In that path, "Update now" opens `https://github.com/qybaihe/botark/releases/tag/v<version>` in your browser via `shell.openExternal`.
- No account data, identifiers, or usage information are sent; GitHub sees your IP address and the version string in the User-Agent.
- **Disabling:** turn off **Settings → General → Automatically check for updates** (`autoCheckForUpdates`, persisted atomically at mode `0600` in `update-check-preferences.json`, default `true`). Turning it off stops automatic background checks immediately without an app restart; manual **Check for updates** still works when you click it. To block manual checks and downloads as well, block `github.com` and `api.github.com` (and GitHub's release-asset CDN) for BotArk at the OS firewall or proxy level.

### 2. Platform adapters

Adapters are inert until you add an account for that platform. Removing or signing out of the account stops its timers, sockets, and embedded views.

**Meta Muse** (`src/main/muse/**`, `src/main/muse-native/**`)
- `https://muse.ai` — HTTPS control plane (`/api/auth/check`, `/api/hatch/*`), usage/quota Server Action and page discovery (`src/main/muse-native/quota.ts`), invites (`/api/hatch/invite`), VM wake (`/api/hatch/vm/wake`), and the embedded login/web session.
- `wss://hatch.metaaivm.com/v1/noise` — native `Noise_XX_25519_ChaChaPoly_SHA256` gateway WebSocket (`src/main/muse-native/gateway.ts:21`), the default transport. Setting `BOTHUB_MUSE_TRANSPORT=hook` switches to the legacy embedded-`WebContentsView` transport (`src/main/muse-native/index.ts:51-53`).
- Background traffic while signed in: a **12-second** session heartbeat (`src/main/muse/museSessionManager.ts:510-512`) and a **60-second** quota poll (`src/main/muse/museSessionManager.ts:114,1873-1875`).
- **Batch email-OTP auto-login** (`src/main/muse/museAutoLogin.ts:99-145`) opens the **web inbox URL you supply** in a hidden window to read the one-time code. The placeholder suggests `https://generator.email/...`, but BotArk only ever visits the URL you enter.
- **Artifact / media downloads:** when a Muse artifact resolves to an HTTPS URL rather than a workspace path, BotArk fetches it directly (`src/main/muse-native/artifacts.ts:359-368`). The URL guard accepts **any** credential-free `https:` URL outside loopback and private IP ranges — it is not restricted to `muse.ai` (`src/main/muse-native/artifacts.ts:162-179`). Requests go through the account's Chromium partition, but `muse.ai` `Origin`/`Referer`/client-hint headers are only added for `muse.ai` URLs (`src/main/muse/museSessionManager.ts:1738-1753`).
- **Avatar fetch:** if the account's profile `avatarRef` is an `http(s)://` URL, BotArk `GET`s it through the account partition (`src/main/muse-native/identity.ts:189-200`).
- **Login-window SSO hosts:** the embedded Muse login window and its OAuth popups allow `muse.ai`, `meta.ai`, `metaaivm.com`, `meta.com`, `facebook.com`, `fbcdn.net`, `instagram.com`, `cdninstagram.com`, `google.com`, `googleusercontent.com`, `gstatic.com`, `googleapis.com`, `apple.com`, and `icloud.com` (`src/main/muse/museLoginHelpers.ts:6-21`).

**Grok Bot** (`src/main/grok/**`)
- `https://api2.cursor.sh` — Connect-RPC service `aiserver.v1.GrokBotService` (`src/main/grok/connectClient.ts:19-20`), plus `/auth/poll`, `/auth/exchange_user_api_key`, and `/oauth/token` (`src/main/grok/grokSandAuth.ts:37,298,598`).
- `https://cursor.com/loginDeepControl?...` — deep-control sign-in page (`src/main/grok/grokSandAuth.ts:80`).
- `https://authenticator.cursor.sh` — one-click browser auth entry point (`src/adapters/platforms.ts:33`, `src/adapters/grokbot/GrokBotAdapter.ts:448`).
- Optional xAI identity issuer (for example `https://auth.grok.com`): when an account authenticates through xAI, token refresh posts to `<issuer>/oauth2/token` (`src/main/grok/grokSandAuth.ts:553-555`).
- **Attachment and agent-file storage:** Cursor's RPCs return **presigned storage URLs**, and BotArk transfers raw bytes directly to/from whatever host they name — `PUT` for chat attachments (`PresignGrokBotAttachmentUploadParts`, `src/main/grok/connectClient.ts:706-719`) and agent files (`BeginGrokBotAgentFileUpload`, `src/main/grok/connectClient.ts:781-797`), and `GET` for downloads resolved via `ResolveGrokBotAttachmentReads` (`src/main/grok/grokRpc.ts:565-618`). Those transfers carry only the headers Cursor specifies (plus `Content-Type`); BotArk's OAuth bearer token is not attached.

**ChatGPT Dot** (`src/main/dot/**`)
- `https://chatgpt.com` — `/dots` login, `/api/auth/session`, and `/backend-api/*` Calpico room REST/SSE (`src/main/dot/dotAuth.ts:19`, `src/main/dot/dotClient.ts:83`).
- `wss://ws.chatgpt.com/...` — Celsius realtime WebSocket. The exact URL is returned by `GET /backend-api/celsius/ws/user` and rejected unless its scheme is `wss:` (`src/main/dot/dotClient.ts:1252-1265`).
- `wss://codex-cloud-backend.chatgpt.com/` — native app-server WebSocket used for `gpt-6-astra` turns and `account/rateLimits/read`, which receives the account access token as an `openai-bearer.<accessToken>` entry in `Sec-WebSocket-Protocol` (`src/main/dot/dotClient.ts:84,1550-1556,1644-1645`, `src/main/dot/dotAuth.ts:1000-1002`).
- `https://auth.openai.com/oauth/token` — OAuth token refresh (`src/main/dot/dotAuth.ts:20,570`).
- **Attachment uploads:** `POST /backend-api/files` returns a dynamic `upload_url`, and BotArk `PUT`s the raw file bytes straight to that host (`src/main/dot/dotClient.ts:875-911`). The code explicitly recognizes Azure Blob Storage (`*.blob.core.windows.net`), `files.oaiusercontent.com`, and `sdmnt*.oaiusercontent.com` to add `x-ms-blob-type: BlockBlob` (`src/main/dot/dotClient.ts:898-902`), and does not restrict the `upload_url` to a fixed host list. Only `Content-Type` (and the blob header) is sent — no Dot token.
- **Attachment downloads:** BotArk `GET`s the download URL resolved from Dot's library/room metadata and follows up to **5 redirects** to any `https:` host without embedded credentials (`src/main/dot/dotClient.ts:716-735`). Dot session credentials are attached **only** when the URL's origin is `https://chatgpt.com`; every other host receives just a `User-Agent` header (`src/main/dot/dotAuth.ts:992-994`).
- **Login-window SSO hosts:** the embedded Dot login window allows `chatgpt.com`, `openai.com`, `oaistatic.com`, `oaiusercontent.com`, `auth0.com`, `google.com`, `googleusercontent.com`, `gstatic.com`, `googleapis.com`, `youtube.com`, `apple.com`, `icloud.com`, `live.com`, `microsoftonline.com`, and `cloudflare.com` (`src/main/dot/dotLogin.ts:19-20`).

**Hark** (`src/main/hark/**`)
- `https://app.hark.com` — `/login` and `/api/*` REST + Sync SSE (`src/main/hark/harkClient.ts:22-24`).
- Attachment uploads/downloads use **presigned S3 URLs issued by Hark** (`/files/upload/.../presign`, `/files/download`), so the storage host is chosen by Hark at runtime (`src/main/hark/harkClient.ts:570-595,680-698`).

**Hermes** (`src/main/hermes/**`)
- User-configured `baseUrl` (`http://` or `https://` only), defaulting to `http://127.0.0.1:8642` and auto-detected from `~/.hermes` / `$HERMES_HOME` (`src/main/hermes/hermesStore.ts:54-73,286-303`).
- Paths used: `/health`, `/api/sessions`, `/api/sessions/<id>/chat/stream`, and `/v1/chat/completions` (`src/main/hermes/hermesClient.ts:1224,1440`).
- LAN or remote Hermes servers work the same way; point `baseUrl` at loopback to keep traffic on the machine.

**Cue by Manus** (`src/main/cue/**`)
- `https://cue.im` — login page and desktop OAuth handoff (`cuedev://` callback) (`src/main/cue/cueAuth.ts:24`, `src/main/cue/cueDesktopHandoff.ts:30-57`).
- `https://api.manus.im` — Connect-RPC API, quota endpoints, and `wss://api.manus.im/socket.io/` chat socket (`src/main/cue/cueAuth.ts:26`, `src/main/cue/cueChatSocket.ts:2`).
- `https://api.manus.ai/v2` — Manus Open API (`src/main/cue/cueOpenApi.ts:12`).
- Media downloads are restricted to an explicit host allowlist (`*.cue.im`, `*.manus.im`, `*.manus.ai`, `*.manuscdn.com`, `*.amazonaws.com`, `*.cloudfront.net`, `*.r2.cloudflarestorage.com`, `*.storage.googleapis.com`), and credentials are only ever attached to `cue.im` / `manus.im` / `manus.ai` (`src/main/cue/cueClient.ts:317-319`).
- **Attachment uploads (separate from the download allowlist):** in Manus Open API mode, `file.upload` against `https://api.manus.ai/v2` returns an `upload_url`, and BotArk `PUT`s the raw bytes to it (`src/main/cue/cueOpenApi.ts:184-213`). That host is chosen by the server and is **not** checked against `CUE_MEDIA_ALLOWED_HOST` (only `http:`/`https:` is enforced, with redirects refused). The request goes through the account proxy with only `Content-Type` — `cueFetcherForAccount` adds no auth headers (`src/main/cue/cueAuth.ts:194-210`).
- **Login-window SSO hosts:** the embedded Cue login window allows `cue.im`, `manus.im`, `manus.ai`, `manuscdn.com`, `google.com`, `googleusercontent.com`, `gstatic.com`, `googleapis.com`, `youtube.com`, `apple.com`, `icloud.com`, `microsoft.com`, `microsoftonline.com`, `msftauth.net`, `msauth.net`, `live.com`, `cloudflare.com`, `hcaptcha.com`, `stripe.com`, and `chromiumapp.org` (`src/main/cue/cueLogin.ts:39-40`).

**Google Antigravity** (`src/main/antigravity/**`)
- `https://antigravity.google.com` — isolated Google sign-in partition (`src/main/antigravity/antigravityProtocol.ts:26`).
- `https://aicode.clients6.google.com/$rpc/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/*` — gRPC-Web (JSPB) RPCs including `GetUserProfile` and `StreamAgentStateUpdates` (`src/main/antigravity/antigravityProtocol.ts:27-29`, `src/main/antigravity/antigravityClient.ts:323,774`).
- Google sign-in may traverse `accounts.google.com`, `www.google.com`, and `accounts.youtube.com` (the last only for cookie cleanup during sign-in retry, `src/main/antigravity/antigravityLogin.ts:179`).
- `antigravity.botark.invalid` is a synthetic local cookie key (`.invalid` TLD) used to remember the Google `authuser` index; it is never contacted over the network (`src/main/antigravity/antigravityClient.ts:90`).

**Orca** (`src/main/orca/orcaClient.ts`)
- BotArk makes **no** network requests for Orca. It runs the local `orca` CLI via `execFile` with an argument array and `--json` output. If you configure a paired Remote Orca Server, it is passed as `--environment <host>` and the `orca` CLI itself manages that connection.

**DS Bot / DSH** (`src/main/dsbot/**`)
- **MCP mode:** `http://127.0.0.1:8797/mcp` by default, or any `http(s)://…/mcp` URL you enter (`src/main/dsbot/dsBotStore.ts:20,83`).
- **Channel mode:** `http://127.0.0.1:3080` (DSH Web) by default, or a URL you enter.
- **Relay mode:** `wss://relay.dsbot.app/v1/link` by default, or a self-hosted relay from the pairing link, using `Noise_IK_25519_ChaChaPoly_SHA256` end-to-end encryption (`src/main/dsbot/dsBotNoise.ts:23-26`).

**Today.ai** (`src/main/today/todayClient.ts`)
- `https://api.today.ai` — REST API (default, overridable per account).
- `https://auth.today.ai` — OAuth `/api/auth/oauth2/authorize` (opened in your system browser) and `/api/auth/oauth2/token` (refresh).
- During OAuth login (`todayOpenLogin()`), a temporary callback listener binds `127.0.0.1` on an ephemeral port on **all platforms** (`src/main/today/todayClient.ts:747-765`). Only the `.desktop` handler that forwards the `today-connector://` callback to that listener via `curl` is Linux-specific (`src/main/today/todayClient.ts:767-778`).

**Google Gemini (API key)** (`src/main/gemini/**`)
- `https://generativelanguage.googleapis.com/v1beta/*` by default (`src/shared/gemini.ts:1`). A custom `baseUrl` is accepted (`src/main/gemini/geminiStore.ts:40-44`).
- Google Search grounding produces `https://www.google.com/search?...` links that are rendered as clickable links, not fetched by BotArk (`src/main/gemini/geminiClient.ts:140`).

**Gemini Web** (`src/main/gemini-web/**`)
- `https://gemini.google.com` — `/app` bootstrap, `/_/BardChatUi/data/batchexecute`, and `/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate` (`src/main/gemini-web/geminiWebProtocol.ts:25-29`).
- `https://content-push.googleapis.com/upload/` — resumable image uploads (`src/main/gemini-web/geminiWebAttachments.ts:12-13`).
- Media downloads are limited to `googleusercontent.com`, `ggpht.com`, `gstatic.com`, and `storage.googleapis.com` (`src/main/gemini-web/geminiWebAttachments.ts:22`).
- Sign-in may traverse `accounts.google.com`, `www.google.com`, and `consent.google.com`.
- `gemini-web.botark.invalid` is a synthetic local cookie key (`.invalid` TLD), never contacted (`src/main/gemini-web/geminiWebClient.ts:106`).

**Qwen / DashScope** (`src/main/qwen/**`)
- `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` (China) or `https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions` (International). Both are hard-allowlisted; custom API addresses are rejected (`src/main/qwen/qwenClient.ts:22-25,40-42`, `src/main/qwen/qwenStore.ts:44`).

**Doubao / Volcengine Ark** (`src/main/doubao/**`)
- `https://ark.cn-beijing.volces.com/api/v3/chat/completions`, fixed in `src/shared/doubao.ts:2`.

### 3. Quota / usage probes and proxy health checks

- **Muse quota:** `https://muse.ai` Server Action + HTML discovery (`src/main/muse-native/quota.ts`). Runs automatically every 60 s per signed-in Muse account and on manual refresh.
- **Dot rate limits:** `account/rateLimits/read` over `wss://codex-cloud-backend.chatgpt.com/`, on demand (`src/main/dot/dotIpc.ts:270-271`).
- **Antigravity quota:** parsed out of the normal `aicode.clients6.google.com` RPC responses; there is no separate quota endpoint (`src/main/antigravity/antigravityProtocol.ts:465-468`).
- **Cue quota:** `fetchCueQuota` against `https://api.manus.im` / `https://api.manus.ai/v2`, on demand (`src/main/cue/cueClient.ts:437`, `src/main/cue/cueIpc.ts:236-238`).
- **DS Bot usage:** `getUsage` over whichever DS Bot transport you configured (`src/main/dsbot/dsBotIpc.ts:212`).
- **Per-account proxy health checks** (`src/main/proxyHealthCheck.ts:11-14`): `GET https://www.cloudflare.com/cdn-cgi/trace`, falling back to `https://www.gstatic.com/generate_204`. Requests go through the exact proxy being tested (or direct if testing direct) with an empty body and `Accept: text/plain, */*;q=0.1`, and the exit IP/country are parsed from the Cloudflare trace response. These probes fire **only** when you click Test on an account proxy or Test / Test all in the Proxy Pool (`src/main/muse/museIpc.ts:309-324`). Startup proxy restoration (`applyAllStoredProxies`) configures Chromium proxy rules and local bridges without sending any probe (`src/main/muse/accountProxy.ts:758-780`).
- **Per-account platform connectivity probes** (`src/main/platformConnectivityProbe.ts`): `GET` to the platform's canonical official API endpoint, reusing each adapter's existing endpoint constant (`PLATFORM_CONNECTIVITY_ENDPOINTS`; user-supplied URLs are never accepted, and local/user-gateway platforms — Hermes, DS Bot, Orca — are not probed). Requests route through the exact same egress as real account traffic (`loadAccountProxyUrl`, or `resolveDotProxyUrl` for Dot, plus `proxyFetch`): the account's own proxy when configured, or direct/system when not. If a configured proxy cannot be decrypted or is invalid, the probe **fails closed** and never falls back to a direct connection. Each request sends only `Accept` and `Cache-Control` headers with `credentials: 'omit'` and `redirect: 'manual'` (no API keys, cookies, tokens, or account credentials, and no redirects are followed), times out after 8 s, and records only the round-trip time and HTTP status class. Proxy credentials are stripped from any diagnostic detail (`redactProxyCredentials`). These probes fire **only** when you click **Test connectivity** in an account's Proxy panel or in **Settings → Bot Connections** (`src/main/muse/museIpc.ts`, `MUSE_CHANNELS.testPlatformConnectivity`); there is no background or periodic probing.

### 4. Embedded web sessions and external links

- Platform login and web sessions run in isolated Chromium `WebContentsView`s with per-account `persist:bothub-account-*` partitions (`src/main/webContentsViewManager.ts:63-67`). Loading a platform page also loads whatever subresources (CDNs, fonts, analytics) that platform's own page requests.
- Links opened from the main window are denied an Electron window and handed to your OS browser via `shell.openExternal` (`src/main/index.ts:308-311`). The Muse bridge exposes two such handlers: `openExternal` only accepts `https://muse.ai` / `https://www.muse.ai` URLs (`src/main/muse/museIpc.ts:382-388`), while `openHttps` hands **any** `https://` URL to the OS browser (`src/main/muse/museIpc.ts:390-396`) — used, for example, by Hark connector-link cards in chat.

### 5. Slack bridge

Source: `src/main/slack/slackIpc.ts`.

- Uses `@slack/web-api` and `@slack/socket-mode` (`package.json:61-62`), dynamically imported only on connect (`src/main/slack/slackIpc.ts:228`). BotArk does not override either SDK's base URL, so requests go to the SDK defaults: the Slack Web API (`auth.test`, `chat.postMessage`) and the `wss://` Socket Mode URL that Slack returns from `apps.connections.open`.
- Connects only when you supply an App Token (`xapp-…`) and Bot Token (`xoxb-…`) and click Connect. After a renderer reload it resumes only if it was already connected in the same session (`sessionStorage`, `src/renderer/src/App.tsx:273-283`); it does not auto-connect across app restarts.
- Tokens are stored in the `safeStorage` vault under `internal.slack.tokens`. Disconnect or Forget in a room's Slack panel stops the socket and deletes them.

### 6. MCP Hub (user-configured MCP servers)

Source: `src/main/mcp/hub.ts`, `src/renderer/src/services/mcpAutoStart.ts`.

- **Remote servers:** BotArk connects to any Streamable HTTP or SSE MCP URL you configure or import (`src/main/mcp/hub.ts:973-1016`), routing non-loopback URLs through `proxyFetch` (`src/main/mcp/hub.ts:786-797`).
- **Local stdio servers:** BotArk spawns the command you configure (`src/main/mcp/hub.ts:960-972`). Those child processes run outside BotArk's sandbox and may make their own network requests (for example `npx` / `uvx` downloading packages).
- **Auto-start:** servers only start at launch if you explicitly enabled `autoStart` for them; imported configs default to `autoStart: false` (`src/renderer/src/services/mcpAutoStart.ts:6-8,69-78`).
- BotArk also exposes a loopback-only workspace MCP endpoint at `http://127.0.0.1:<ephemeral>/mcp` guarded by a random bearer token (`src/main/mcp/hub.ts:1146-1195`).

### 7. Optional remote exposure (all off by default)

**Dispatch MCP connector** (`src/main/mcp/dispatchIpc.ts`, `dispatchServer.ts`, `cloudflaredTunnel.ts`, `tailscaleTunnel.ts`, `cloudflareAccess.ts`)
- Off until you enable it in Settings, or set `BOTARK_DISPATCH_AUTOSTART=1` for headless deployments (`src/main/mcp/dispatchIpc.ts:84-90,1006-1032`). Headless autostart binds `127.0.0.1` with no tunnel unless `BOTARK_DISPATCH_TUNNEL=1` is also set.
- Default bind is `127.0.0.1` on an ephemeral port (`src/main/mcp/dispatchServer.ts:48,439`), with a 15-minute idle auto-shutdown (`DEFAULT_IDLE_TIMEOUT_MS`, `src/main/mcp/dispatchIpc.ts:75`).
- **Cloudflare quick tunnel (explicit opt-in):** spawns `cloudflared tunnel --url http://127.0.0.1:<port> --no-autoupdate`, producing a temporary `https://<random>.trycloudflare.com` URL reachable from the public internet (`src/main/mcp/cloudflaredTunnel.ts:11,193`). Enabling the connector from Settings defaults to **local-only** (`tunnelMode: 'off'`, `publicTunnelOptIn: false`, `src/main/mcp/dispatchStore.ts:161-163,234-250`) and never spawns `cloudflared`. Opening a public quick tunnel requires an explicit **Expose via public Cloudflare tunnel** action (or selecting **Quick tunnel**) followed by a native risk-confirmation dialog explaining public-internet reachability, mandatory Bearer token auth, and idle/stop auto-close (`src/main/mcp/dispatchIpc.ts:564-596,1325-1354`). The explicit opt-in (`publicTunnelOptIn`) is stored separately from the connector's running state, so stopping and re-enabling the connector respects that choice, while switching Tunnel mode to **Off** revokes it. Upgrading from an older config that only had the implicit `tunnelMode: 'quick'` default migrates to local-only (`'off'`) and shows a one-line notice in Settings; explicit `named` and `tailscale` choices are preserved (`src/main/mcp/dispatchStore.ts:233-243`).
- **Cloudflare named tunnel:** spawns `cloudflared tunnel --no-autoupdate --url <localUrl> run` with `TUNNEL_TOKEN` in a minimal environment, publishing on your own hostname (`src/main/mcp/cloudflaredTunnel.ts:264-268`). Named tunnels default to persistent (no idle shutdown).
- **Cloudflare Access (optional):** when configured, BotArk verifies inbound `Cf-Access-Jwt-Assertion` headers and fetches `https://<your-team>.cloudflareaccess.com/cdn-cgi/access/certs` (`src/main/mcp/cloudflareAccess.ts:54,189-190`).
- **Tailscale mode:** binds the listener to the machine's Tailscale IPv4 plus a loopback companion (`src/main/mcp/dispatchIpc.ts:864`), and optionally runs `tailscale serve --bg --https=<port> http://127.0.0.1:<port>` (`src/main/mcp/tailscaleTunnel.ts:658`).
- BotArk never downloads `cloudflared` or `tailscale`; it only uses binaries already present in bundled resources, `userData/bin`, Homebrew/system paths, or `PATH` (`src/main/mcp/cloudflaredTunnel.ts:166-184`), and always passes `--no-autoupdate` to `cloudflared`.
- **Delegation targets (#376):** external callers can only reach targets you explicitly allowlist in **Settings → Cross-platform dispatch → Allowed bots & rooms**: Grok Bot agents (fresh conversation per task), Meta Muse accounts (opt-in; each delegated task creates a **new session in your Muse account** via `session.start` and sends only the single task text to `muse.ai` / `wss://hatch.metaaivm.com/v1/noise` — no BotArk or prior Muse chat history is sent, your open Muse chat is untouched, Muse's own account-level cloud settings and quota still apply, and any Muse Sentinel approval cancels the task instead of auto-approving), **individual continuable Meta Muse conversations** (explicit per-conversation opt-in; opening the picker fetches your conversation titles via Muse `sessions.list`, and each delegated task appends only the new task text to that exact conversation so the external agent participates in that conversation's history — BotArk returns only the post-delegation reply and refuses with `session_busy` while you or another delegation is using that conversation), stateless API-key bots (Google Gemini, Qwen, Doubao — history-free, tool-free single completions), and local collaboration rooms (only the single delegated task text is posted into that room's normal orchestration). Each bot task goes directly to that platform's own API endpoint through that account's configured proxy (fail-closed: an unreadable proxy blocks the call rather than falling back to direct). **Fo by Wajo** (real-world phone calls, email, bookings) and **Gemini Web** (interactive embedded Google web session) are excluded both as direct targets and inside delegated rooms. See `docs/dispatch-mcp/README.md` §7 for the full included/excluded platform list.

**Workspace Portal** (`src/main/mcp/workspacePortal.ts`)
- Binds `127.0.0.1` on an ephemeral port (`src/main/mcp/workspacePortal.ts:40,660`).
- Publishing a public `trycloudflare.com` quick tunnel requires an explicit confirmation dialog first (`src/main/mcp/workspacePortal.ts:31,538`).

**Mobile Sync** (`src/main/mobileSync/**`)
- Off on a fresh install (`enabled: false` when `mobile-sync-enabled.json` is absent, `src/main/mobileSync/mobileSyncPrefs.ts:42`). Once you enable it, it auto-starts on subsequent launches until you turn it off (`src/main/index.ts:423`).
- Serves HTTP + WebSocket on port `19472` (`src/main/mobileSync/mobileSyncServer.ts:102`), listening on `::` (dual-stack) or `0.0.0.0` and enforcing an application-layer peer-address gate:
  - `'tailscale-localhost'` allows only loopback (`127.0.0.0/8`, `::1`) and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) peers (`src/main/mobileSync/mobileSyncBindPolicy.ts:4-11`).
  - `'all'` also allows plain-LAN peers. On a fresh install this is the default **when no Tailscale interface is detected**; upgrades from older builds keep `'all'` with a one-time switch hint (`src/main/mobileSync/mobileSyncPrefs.ts:4-14`).
- Sync payloads are encrypted with AES-256-GCM (`src/main/mobileSync/mobileSyncCrypto.ts:1-6`), and paired device tokens are stored only as SHA-256 hashes (`src/main/mobileSync/mobileSyncServer.ts:1759`).

**PeerSync** (`src/main/peersync/**`)
- Off until you start it or pair with a peer (`src/main/peersync/ipc.ts:104-140`).
- Binds specific LAN/Tailscale interface addresses discovered on the host — never `0.0.0.0`, and never loopback outside tests (`src/main/peersync/hosts.ts:1-6`, `src/main/peersync/service.ts:375-376`), serving `/peer-sync/v1`.
- Dials invited peers at `ws://<host>:<port>/peer-sync/v1` (`src/main/peersync/dial.ts:27`).
- **`botark://peer-invite` deep links:** packaged builds register the `botark` URL scheme with the OS (macOS `Info.plist`, Windows `HKCU\Software\Classes\botark`, Linux `.desktop` + `xdg-mime`; unpackaged dev runs do not register) (`electron-builder.config.cjs`, `src/main/peersync/deepLink.ts`). When you click a `botark://peer-invite` link in a browser, chat app, or other program, the OS hands the full link — which contains the inviter's public keys, LAN/Tailscale endpoint hints, and a one-time pairing secret — to BotArk locally. BotArk validates it with the same rules as a pasted invite and only pre-fills the **Pair a desktop** dialog for your review; it never starts PeerSync, connects to the peer, or accepts an invite from a link, and never logs the link. Pairing still requires you to select **Listen** and **Pair**, and no messages are exchanged until you verify the 6-digit security code and both desktops select **Accept**. Malformed or unknown `botark://` links are ignored.
- **Optional self-hosted relay:** disabled by default (`src/main/peersync/relay-config.ts:2,30`). Remote relays must use `wss://`; `ws://` is accepted only for loopback, LAN, or Tailscale hosts (`src/main/peersync/relay/url.ts:122`). The standalone relay (`npm run peer-sync-relay`) binds `127.0.0.1:38472` by default (`src/main/peersync/relay/cli.ts:34-35`).

### 8. Password vault

- **Bitwarden / Vaultwarden** (`src/main/credentials/bitwardenProvider.ts`): defaults to `https://vault.bitwarden.com`, or any self-hosted HTTPS URL you enter (plain HTTP is accepted only for loopback hosts, `src/main/credentials/bitwardenProvider.ts:76-80`). Saving the connection settings performs **no** network I/O (`configure()`, `src/main/credentials/bitwardenProvider.ts:423-456`). Network requests happen only when you unlock/sync with your master password: `POST <server>/identity/connect/token` (sending `client_id`, `client_secret`, a random device identifier, device type, and `device_name: "BotArk"`) followed by `GET <server>/api/sync` (`src/main/credentials/bitwardenProvider.ts:516-544`). Vault items remain end-to-end encrypted and are decrypted locally.
- **KeePass `.kdbx`** (`src/main/credentials/kdbxProvider.ts`): reads and (with explicit per-database opt-in) writes a local file path only. No network code exists in this provider.
- **Local encrypted vault** (`src/main/credentials/localVaultProvider.ts`): local only.

### 9. Local-only services and OS secret storage

- **Loopback listeners:** Dispatch MCP (`127.0.0.1`), MCP Hub workspace endpoint (`127.0.0.1`), Workspace Portal (`127.0.0.1`), the per-account HTTPS/authenticated proxy bridge (`src/main/localProxyBridge.ts:363`), and the Today.ai OAuth callback (`127.0.0.1`).
- **Mini-app sandbox** (`src/main/miniapps/sandbox.ts`, `sandboxWorkerSource.ts`): runs in a separate Node child process with no `require`, `process`, `Buffer`, `fetch`, or other host/network globals exposed (`src/main/miniapps/sandboxWorkerSource.ts:21`).
- **Local workspace files:** confined to folders you explicitly allowlist, with `realpath` symlink checks (`src/main/mcp/workspaceFiles.ts`).
- **OS secret storage:** tokens and vault secrets are encrypted with Electron `safeStorage` — macOS Keychain, Windows DPAPI, or the Linux Secret Service (gnome-keyring / KWallet). On Linux, if `safeStorage` falls back to the hardcoded-key `basic_text` backend, BotArk **refuses** to write secrets rather than storing them in plaintext (`src/main/safeStorageGuard.ts:9-22,44-52`). This is entirely local.

### 10. What is stored locally, and how to wipe it

All BotArk state lives under Electron's `userData` directory:

- macOS: `~/Library/Application Support/botark`
- Windows: `%APPDATA%\botark`
- Linux: `~/.config/botark`
- Portable mode: `BotArkData/` next to the executable (marked by `.botark-portable`), or any path passed via `--user-data-dir` (`src/main/portableDataDir.ts:4-6`)

JSON stores are written atomically with mode **`0600`** by default (`src/main/jsonFile.ts:18,23`). On macOS and Linux, `hardenVaultFilePermissions()` runs at every launch and repairs group/other permission bits back to `0600` on the sensitive stores (`src/main/securityVault.ts:385-403`, called from `src/main/index.ts:401`). Windows honors the read-only ACL bit instead.

| Store | Contents |
| :--- | :--- |
| `bothub-vault.json` | `safeStorage`-encrypted key/value vault: Slack tokens, Today credentials, Dispatch tunnel token, API keys, Dot memory snapshots |
| `botark-credential-vault.json` | Local encrypted password-vault entries |
| `botark-credential-bitwarden.json` | Bitwarden/Vaultwarden server URL, email, `client_id`, device id (the `client_secret` stays in the OS keychain) |
| `botark-credential-kdbx.json` | Path to your local `.kdbx` file and its write opt-in (never the database itself) |
| `botark-credential-policies.json`, `botark-credential-audit.json` | Vault scope policies and local access audit log |
| `grok-sand-tokens.json`, `dot-accounts.json`, `cue-tokens.json`, `hermes-accounts.json`, `dsbot-accounts.json`, `today-accounts.json`, `orca-accounts.json` | Per-platform encrypted credentials and endpoint config |
| `muse-account-proxy.json`, `muse-proxy-pool.json` | Encrypted per-account proxy credentials and proxy pool |
| `mcp-registry.json`, `mcp-tool-approvals.json` | MCP server definitions (secrets encrypted) and remembered tool approvals |
| `mobile-sync-devices.json`, `mobile-sync-enabled.json` | Paired mobile device IDs with **SHA-256 token hashes** (never raw tokens); enabled flag and bind mode |
| `botark-dispatch-mcp.json`, `botark-dispatch-audit.json`, `botark-dispatch-tailscale-serve.json` | Dispatch MCP config with **SHA-256 token hashes**, local audit log, `tailscale serve` ownership marker |
| `peer-sync/` | `identity.json`, `peers.json`, `rooms/`, `seen.json`, `outbox.json`, `sessions.json`, `invite-ledger.json`, `listen.json`, `relay.json` |
| `gemini-sessions.sqlite`, `qwen-sessions.sqlite`, `doubao-sessions.sqlite` | Local chat history for the API-key platforms |
| `botark-mini-apps.json`, `botark-prompt-templates.json`, `schedules.json`, `outbox.json`, `notifications.json`, `slack-rooms.json`, `tray.json`, `update-preferences.json`, `update-check-preferences.json`, `workspace-portal-prefs.json` | Feature preferences and local state |
| `muse-native-devices.json`, `grok-machine-ids.json`, `cue-device-ids.json` | Stable per-account device identifiers sent to those platforms |
| `antigravity-auth.log`, `gemini-web-auth.log` | Local sign-in diagnostic logs (no cookies or tokens) |
| Chromium profile (`Local Storage`, `Partitions/bothub-account-*`) | Workspace/chat/room state (`bothub-workspace-v1`, `botark-collaboration-rooms`) and per-account web session cookies |

**Wiping data:**

- **Settings → General → Clear saved credentials** (`src/renderer/src/components/settings/GeneralSettingsSection.tsx:37-370`, `src/renderer/src/store/botStore.ts:4068-4098`): signs out every account, wipes per-account Chromium partitions, clears platform token stores, the proxy pool, mini-apps, public vault secrets, and collaboration rooms.
- **Settings → General → Factory reset** (`GeneralSettingsSection.tsx:318-359`, `botStore.ts:4100-4133`): everything above, plus resets the workspace to defaults, removes `bothub-workspace-v1` from `localStorage`, wipes prompt templates, and clears Gemini API chat history. (Qwen and Doubao SQLite histories are cleared per account from their own settings, or by deleting `userData`.)
- **Complete wipe:** quit BotArk and delete the entire `userData` directory listed above. Note that the Windows NSIS uninstaller intentionally keeps `userData` (`deleteAppDataOnUninstall: false`, `electron-builder.config.cjs:113`).

## Verifying this document yourself

Run these from the repository root to reproduce the inventory:

```bash
# Telemetry / crash-reporting SDKs (expect no output; exit status 1)
grep -rniE "\b(sentry|posthog|mixpanel|amplitude|crashReporter|sendBeacon|bugsnag|datadog|newrelic)\b" src/

# Every outbound network primitive in non-test source
grep -rnE "\bfetch\(|proxyFetch|new WebSocket|http\.request|https\.request|net\.connect|shell\.openExternal" src/ --exclude="*.test.*"

# Every listening server
grep -rnE "createServer|WebSocketServer|\.listen\(" src/main --exclude="*.test.*"

# Every hardcoded URL/host literal in main-process and adapter code
grep -rnoE "https?://[a-zA-Z0-9._-]+|wss?://[a-zA-Z0-9._-]+" src/main src/adapters src/shared --exclude="*.test.*" --exclude="i18n.*.ts" --exclude="pslSnapshot.ts"

# External binaries BotArk may spawn
grep -rnE "cloudflared|tailscale" src/main --exclude="*.test.*"
```

If you find a network call that is not documented here, please report it via [GitHub Issues](https://github.com/qybaihe/botark/issues) (or [SECURITY.md](./SECURITY.md) for anything sensitive) so this inventory can be corrected.
