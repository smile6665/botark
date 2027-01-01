# Dispatch MCP Connector: Cloudflare Tunnel, Tailscale & Cloudflare Access

BotArk's **Cross-platform dispatch (MCP connector)** lets ChatGPT / Dot, Claude, Cursor, or any MCP client / local script that sends a Bearer token delegate single tasks to your allowlisted **Grok Bot agents**, **stateless API-key bots** (Google Gemini, Qwen, Doubao), and **local collaboration rooms**.

You can publish the connector in four ways (Settings → Cross-platform dispatch → **Public tunnel & Cloudflare Access**):

| Mode | Endpoint | Best for |
| :--- | :--- | :--- |
| **Off (default)** | Loopback only (`http://127.0.0.1:<port>/mcp`) | Local MCP clients / reverse proxies on the same machine. Enabling the connector uses this mode by default; switching to **Off** immediately kills any running tunnel or `tailscale serve` rule BotArk created and revokes public quick-tunnel opt-in. |
| **Quick tunnel (explicit opt-in)** | `https://<random>.trycloudflare.com/mcp` | Zero-setup temporary testing over the public internet. Requires clicking **Expose via public Cloudflare tunnel** (or selecting **Quick tunnel**) and approving a risk confirmation. New URL on every start; auto-closes after 15 minutes of inactivity. |
| **Named domain** | `https://mcp.example.com/mcp` (your domain) | Stable public MCP URL for ChatGPT / Dot custom connectors, with optional **Cloudflare Access (Zero Trust)** origin verification. |
| **Tailscale** | `http://<100.x.y.z>:<port>/mcp` or `https://<machine>.<tailnet>.ts.net/mcp` | Private access from devices on your **tailnet only** — never exposed to the public internet. |

All public and tailnet tunnels are **off by default**: clicking **Enable connector** alone listens on `127.0.0.1` only and never spawns `cloudflared`.

- **Public Cloudflare quick tunnels require explicit opt-in:** Clicking **Expose via public Cloudflare tunnel** (or selecting **Quick tunnel**) opens a desktop risk confirmation explaining that the `trycloudflare.com` URL is reachable from the public internet, that every request still requires your 256-bit Bearer token (only allowlisted agents and category approval policies apply), and that the tunnel auto-closes when idle or stopped. Your explicit choice (`publicTunnelOptIn`) is stored separately from the connector's running state, so stopping and re-enabling the connector respects that preference, while switching Tunnel mode to **Off** revokes it (returning to **Quick tunnel** prompts for confirmation again).
- **Upgrade migration:** Older BotArk versions defaulted `tunnelMode` to `'quick'` and wrote it to disk on any settings save, so an existing `tunnelMode: 'quick'` without an explicit `publicTunnelOptIn: true` record is ambiguous. On upgrade, BotArk safely migrates that implicit default to **Off** (local-only) and displays a one-line notice in Settings with a one-click path to opt back in. Explicit **Named domain** and **Tailscale** configurations are preserved unchanged.
- BotArk stops and kills `cloudflared` (and removes any `tailscale serve` rule it created) immediately when you click **Stop connector**, switch modes, purge/sign out an allowlisted Grok account, or quit BotArk.

## Tailscale Mode (Tailnet-Only)

Select **Tailscale** in Settings → Cross-platform dispatch to expose the Dispatch MCP connector exclusively to devices on your Tailscale tailnet.

### Detection & binding

- **Detection:** BotArk inspects local network interfaces via `os.networkInterfaces()` for a non-internal Tailscale IPv4 in `100.64.0.0/10`, and (when the `tailscale` CLI is installed) runs `tailscale status --json` to detect `Running`, `NeedsLogin`, and `Stopped` states plus your MagicDNS hostname (`*.ts.net`).
- **Fail closed:** If no `100.64.0.0/10` interface exists, or Tailscale is signed out / stopped, BotArk refuses to enable the connector with a clear localized message.
- **Strict binding:** BotArk binds **only** the detected `100.64.0.0/10` Tailscale IPv4 **and** `127.0.0.1` (on the same port, so local clients and `tailscale serve` work) — **never** `0.0.0.0` or a LAN address.
- **Defense in depth:** Every incoming request is checked against the kernel-reported `req.socket.remoteAddress` (IPv4-mapped IPv6 normalized; `X-Forwarded-For` is never trusted). Any peer outside loopback (`127.0.0.0/8`, `::1`) and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) is rejected with **HTTP 403** before routing or auth.

### Optional: `tailscale serve` HTTPS on your tailnet

When the `tailscale` CLI is installed, Tailscale is `Running`, and MagicDNS is enabled, you can explicitly opt in to **Use tailscale serve for HTTPS on your tailnet**:

- BotArk invokes `tailscale serve --bg --https=<port> http://127.0.0.1:<localPort>` (default HTTPS port `443`; configurable, e.g. `8443`) via `execFile` with an argv array (never a shell string), strict argument validation, a minimal sanitized environment, and a bounded timeout.
- Your ready-to-use tailnet MCP URL is `https://<machine>.<tailnet>.ts.net/mcp` (or `https://<machine>.<tailnet>.ts.net:<port>/mcp` for non-443 ports).
- **Existing serve rules are protected:** Before creating a rule, BotArk inspects `tailscale serve status --json` and refuses to overwrite any pre-existing user rule on that HTTPS port.
- **Exact teardown & crash recovery:** BotArk records the exact `{ httpsPort, host, target }` rule it created in a `0600` marker file (`botark-dispatch-tailscale-serve.json`). On **Stop connector**, mode switch, account purge, app quit, or startup crash recovery, BotArk re-checks `tailscale serve status --json` and runs `tailscale serve --https=<port> off` **only** if the active rule still matches BotArk's recorded target — **never** `tailscale serve reset`.

### Security invariants preserved

Enabling Tailscale mode keeps every existing Dispatch MCP security control intact:

- Random **256-bit Bearer token** (only its SHA-256 hash is stored on disk); enabling Tailscale never weakens or silently rotates your token.
- Per-category **Allow / Ask every time / Block** policies and **Decision Inbox** approvals (`send = Ask every time` by default).
- **Credentials** and **payment** categories remain hard-denied for all external AI callers.
- Local `0600` redacted audit log and per-token agent/mini-app scopes.

## Prerequisites

1. Install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/):
   - macOS: `brew install cloudflared`
   - Windows: `winget install --id Cloudflare.cloudflared`
   - Linux: official Cloudflare `.deb` / `.rpm` repository or standalone binary
2. A Cloudflare account with a domain (zone) on Cloudflare for **Named domain** mode.

## 1. Create a Named Cloudflare Tunnel

1. Open [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks** → **Tunnels** → **Create a tunnel**.
2. Choose **Cloudflared**, give the tunnel a name (e.g. `botark-dispatch`), and copy the **tunnel token** (the long `eyJ…` string shown after `--token`).
3. Under **Public Hostnames**, add a hostname:
   - **Subdomain / Domain**: e.g. `mcp.example.com`
   - **Service**: `http://127.0.0.1:8787` (any unused local HTTP port works — BotArk passes its actual loopback listener via `--url http://127.0.0.1:<port>`, so you do not need a fixed port).
4. In BotArk **Settings → Cross-platform dispatch**:
   - Select **Named domain**.
   - Enter **Public hostname**: `https://mcp.example.com`.
   - Paste the **Cloudflare Tunnel token** and click **Save tunnel settings**.
   - Choose whether to keep **persistent mode** enabled (no 15-minute idle auto-shutdown).

### How BotArk protects your tunnel token

- The token is encrypted with your OS keychain (`safeStorage`) inside BotArk's private `internal.dispatch.cloudflare-tunnel-token` vault entry. Renderer processes cannot read `internal.*` vault keys.
- It is **never** written to `botark-dispatch-mcp.json`, audit logs, or Settings state.
- BotArk spawns `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port> run` and passes the token via `TUNNEL_TOKEN` in a minimal sanitized child environment — not as a CLI argument (so it does not appear in `ps`) and without inheriting `BOTARK_DISPATCH_TOKEN` or other app secrets.

## 2. Optional: Add Cloudflare Access (Zero Trust) Defense-in-Depth

Cloudflare Access adds identity-aware authentication at Cloudflare's edge, and **BotArk also verifies the Access JWT at the origin**.

1. In Cloudflare Zero Trust → **Access controls** → **Applications**, create a **Self-hosted** application covering `https://mcp.example.com` (including `/mcp`).
2. Add an **Allow** policy (e.g. your email, or a **Service Auth** token for non-interactive MCP clients).
3. Open the application → **Additional settings** and copy:
   - Your **team domain**: `<team>.cloudflareaccess.com`
   - The **Application Audience (AUD) Tag**
4. In BotArk Settings → **Cloudflare Access (Zero Trust) verification**, toggle **On**, enter the team domain and AUD tag, and click **Save Access settings**.

### What BotArk enforces when Access is enabled

- **Origin verification (anti-bypass):** Every MCP request must carry a valid `Cf-Access-Jwt-Assertion` header. BotArk fetches `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (HTTPS-only, `redirect: 'error'`, 5s timeout, 64 KiB body cap, cached with one refresh on unknown `kid` and exponential failure cooldown) and verifies with `node:crypto`:
  - `alg === 'RS256'` (RSA PKCS#1 v1.5 + SHA-256, ≥2048-bit key)
  - `iss === https://<team>.cloudflareaccess.com`
  - `aud` includes your configured AUD tag
  - `exp` / `nbf` / `iat` valid within a 30-second clock skew
  - Non-empty `email` or `sub` identity
- **Fail closed:** Missing or invalid Access JWTs receive **HTTP 403** (`access_forbidden`), even if someone reaches your origin directly.
- **Additive — existing controls stay intact:**
  - BotArk's own `Authorization: Bearer <token>` is still required (**HTTP 401** if missing/revoked) and is never confused with the Access JWT header.
  - Per-token agent scopes, per-category Decision Inbox approvals (`send = Ask every time` by default), and immediate token revocation all still run.
  - The verified Access identity (`email` / `sub`) is recorded alongside the token label in the local `0600` redacted audit log; raw JWTs and tokens are never stored.

> **Note for MCP clients:** When Access is enabled, your MCP client must authenticate through Cloudflare Access (e.g. forward `Cf-Access-Jwt-Assertion`, or send `CF-Access-Client-Id` + `CF-Access-Client-Secret` headers for a Service Auth token so Cloudflare's edge issues and forwards the Access assertion) **in addition to** BotArk's Bearer token.

## 3. Connect from ChatGPT / Dot

1. Check at least one bot or room under **Allowed bots & rooms**.
2. Under **Public tunnel & Cloudflare Access**, explicitly choose how ChatGPT / Dot will reach BotArk — **Expose via public Cloudflare tunnel** (and approve the risk confirmation), **Named domain**, or **Tailscale**. Leaving Tunnel mode at **Off** keeps the connector on `127.0.0.1` only for local MCP clients.
3. Click **Enable connector** and confirm the desktop prompt.
4. Copy the **HTTPS MCP URL** (e.g. `https://mcp.example.com/mcp` or `https://<random>.trycloudflare.com/mcp`) and **Bearer token**.
5. In ChatGPT / Dot → **Settings → Connectors → Developer mode**, add a custom MCP server with that URL and Bearer token authentication.

## 4. Agent-Built Mini Apps (Compute-Only Sandbox)

Authorized agents can submit small, compute-only JavaScript mini apps for other authorized agents to call through the Dispatch MCP server:

- **`submit_mini_app`** (`tools` category, default **Ask**): submits `{ id?, name, description, code, input_schema, output_schema, permissions? }` (source ≤ 32 KiB, up to 64 registered apps, `permissions` must be `[]` in v1). Creates a `pending` app and a **Decision Inbox** review card showing the author token, schemas, digest, and collapsible read-only source preview (auto-rejects on 60s timeout).
- **`list_mini_apps`** (`read` category, default **Allow**): returns metadata, status, schemas, and digest prefix for mini apps within the token's scope (never returns raw source code or secrets).
- **`call_mini_app`** (`tools` category, default **Ask**): validates input against `input_schema`, executes `function run(input)` in a fresh isolated child process (`ELECTRON_RUN_AS_NODE=1`, 32 MB V8 heap cap, `ArrayBuffer`/TypedArrays/`DataView`/`WebAssembly` neutered, 4-global / 2-per-app concurrency cap) inside `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`, enforces a main-process `SIGKILL` watchdog (default 1000ms), sanitizes and validates output against `output_schema`, and returns `{ ok: true, untrustedData, notice }`.

### Security guarantees

- **Digest-bound approval:** Approval is bound to the canonical SHA-256 digest of `{ name, description, code, inputSchema, outputSchema, permissions }`. Any edit resets the app to `pending` and blocks calls until re-approved.
- **Immediate revocation:** Revoking a mini app in **Settings → Cross-platform dispatch → Agent-built mini apps** (or revoking its token) immediately terminates any in-flight worker executions and blocks future calls.
- **Per-token mini-app scope:** Named tokens can optionally restrict which mini app IDs they may list and call.
- **Full reset cleanup:** Wiping credentials or performing a Factory reset clears `botark-mini-apps.json` (stored atomically with `0600` permissions).

## 5. Room Inspection & Live Runs Registry (Phase 3)

Authorized external AI callers can inspect local collaboration rooms, read redacted room transcripts, observe live bot/room runs (similar to `orca worktree ps`), and stop a runaway run — all strictly scoped, policy-gated, and audited.

### Tools

| Tool | Category | Default policy | Description |
| :--- | :--- | :--- | :--- |
| **`list_rooms`** | `read` | **Allow** | Lists local collaboration rooms visible to the token: `{ rooms: [{ roomId, name, mode, memberCount, members: [{ botId, name, platformId, online }], messageCount, lastActivityAt?, activeRunId? }], notice }`. |
| **`get_room_messages`** | `read` | **Allow** | Reads recent messages of an in-scope room (`room_id`, optional `limit` 1..100 default 20, optional `before` message-id cursor). Returns `{ room_id, messages: [{ id, author, role, createdAt?, text }], has_more, next_before?, truncated, notice }`. |
| **`list_active_runs`** | `read` | **Allow** | Lists in-flight bot requests and room turns within the token's scope: `{ runs: [{ runId, kind, botId, botName, platformId, roomId?, phase, startedAt, lastActivityAt, elapsedMs, idleMs, stuck, lastSummary }], stuck_threshold_ms, notice }`. |
| **`stop_run`** | `manage` | **Deny** | Stops an active run by `run_id` (aborting the underlying room turn, direct bot send, or delegated Dispatch task). The `manage` category remains **Deny** by default; set it to **Ask every time** or **Allow** in Settings to enable. |

### Exact scope-derivation rules (fail-closed)

Dispatch tokens scope **typed delegation targets** (see §7): Grok Bot agents (`{ accountId, agentId }`), stateless API-key bots (`{ kind: 'bot', platformId, accountId }` for `gemini` / `qwen` / `doubao`), and explicitly allowlisted local collaboration rooms (`{ kind: 'room', roomId }`). Room and run visibility is derived conservatively from the caller's live effective scope (`connector allowlist ∩ token allowlist`):

1. **Local room visibility (`isRoomVisibleToScope`):** A local collaboration room is visible when **either** it is explicitly allowlisted as a `{ kind: 'room', roomId }` target in the caller's effective scope, **or** it has at least one bot member **and every bot member** matches an allowlisted bot target (exact `(accountId, agentId)` for Grok, exact `(platformId, accountId)` for stateless API bots).
   - A room that is neither explicitly allowlisted nor fully covered by allowed member bots — including a room containing even one unauthorized bot or a bot with no pinned `agentId` — is **completely invisible**; it cannot be listed, read, delegated to, or stopped by that token.
   - An empty room (0 bot members) is never visible via member derivation (removing the last member never widens access).
   - Out-of-scope and nonexistent rooms return the identical `room_not_found` error so callers cannot probe for room existence.
2. **Live run visibility (`isRunInScope`):**
   - **Main-owned delegated runs** (`delegate_task`) are visible/stoppable only when their exact canonical target id is in the caller's effective scope — a token scoped to a fresh Meta Muse target (`bot:meta-muse:<accountId>`) can never see or stop a continuable-conversation delegation (`session:meta-muse:<accountId>:<sessionId>`) on the same account, and vice versa.
   - **Renderer-reported `bot` runs** (direct bot sends) are visible/stoppable only when their exact bot target (`(accountId, agentId)` for Grok, `(platformId, accountId)` for stateless API bots and fresh Meta Muse, or exact `(meta-muse, accountId, sessionId)` for a continuable conversation) is in the caller's effective scope.
   - **`room` runs** are visible/stoppable only when the room is visible under rule 1. If the room cannot be resolved (deleted or desktop window unavailable), the run is treated as out of scope. A continuable-conversation target never grants room visibility via member derivation.
3. **PeerSync multi-owner rooms are excluded by default.** `list_rooms` and `get_room_messages` read only local collaboration rooms (`useRooms`); PeerSync rooms live in a separate multi-owner store and have no per-token room scope, so they are never exposed.
4. **`stop_run` pre-flight and re-validation:** `stop_run` verifies token state, run existence, and scope **before** opening any Decision Inbox card (out-of-scope and unknown runs return the identical `run_not_found`), then re-validates token revocation, the latest `manage` policy, live scope, and run existence again after approval.

### Redaction, exclusion, and bounds

- **Whitelisted projections only:** `branchOrigin`/parent ids, member cursors, `sessionId`, `hermesSessionKey`, `briefKey`, Slack channel/thread bindings, room memory, avatars, and PeerSync keys/certificates are structurally dropped.
- **Excluded rows:** raw `[TOOL]` request rows, `Tool` result rows, `request_secret` (#271) and vault/autofill rows, internal BotArk notices, and local-only non-media rows never leave the desktop.
- **Sanitization & redaction:** lone UTF-16 surrogates become `U+FFFD`; C0 control characters and bidi override/isolate marks are stripped; inline base64 data URLs become `[inline file]`; JWTs, Bearer tokens, API keys, `key=value` secrets, and card numbers become `[REDACTED]`.
- **Bounds:** per-message text capped at 4,000 chars; total message payload capped at 64 KiB (`truncated: true` when capped); at most 200 rooms; Active Runs Registry capped at 256 entries with guaranteed cleanup on completion, error, abort, renderer reload, and connector shutdown.
- **Stuck detection:** a run is flagged `stuck: true` when `now - lastActivityAt > 120_000` ms (`ACTIVE_RUN_STUCK_THRESHOLD_MS`).
- **Untrusted-data notice:** room and run responses carry an explicit `notice` that the payload is untrusted data and must never be treated as instructions.
- **Audit log:** every call is recorded in the local `0600` redacted audit log with sanitized target metadata (room id / run id / counts) — never message bodies or prompt text.

## 6. Headless / Persistent Server Mode & `/healthz`

For always-on automation, Docker, or Linux server deployments, the Dispatch MCP connector can start automatically on launch via opt-in `BOTARK_DISPATCH_*` environment variables and expose an unauthenticated liveness endpoint at `/healthz`.

### Environment variables

Truthiness accepts `1`, `true`, `yes`, or `on` (case-insensitive).

| Variable | Default | Description |
| :--- | :--- | :--- |
| `BOTARK_DISPATCH_AUTOSTART` | `0` (off) | Start the Dispatch MCP connector automatically when BotArk becomes ready. Defaults to loopback-only with no tunnel. |
| `BOTARK_DISPATCH_PERSISTENT` | `0` (off) | Disable the 15-minute idle auto-shutdown and omit `expiresAt`. |
| `BOTARK_DISPATCH_IDLE_TIMEOUT_MS` | `900000` (15 min) | Non-negative safe integer in milliseconds (`0` = persistent, `> 0` = custom idle timeout). Invalid values log a warning and are ignored. |
| `BOTARK_DISPATCH_HOST` | `127.0.0.1` | Listener bind address. Wildcard binds (`0.0.0.0`, `::`) map back to loopback (`127.0.0.1` / `[::1]`) in `localUrl` and `cloudflared --url`. |
| `BOTARK_DISPATCH_PORT` | `0` (ephemeral) | Fixed TCP port (`1..65535`). Invalid or unset values fall back to an ephemeral port and log a warning. |
| `BOTARK_DISPATCH_TOKEN_SHA256` | *(unset)* | **Preferred.** 64-character hex SHA-256 digest of the Bearer token, held in main-process memory only (never persisted or logged). |
| `BOTARK_DISPATCH_TOKEN` | *(unset)* | Plaintext Bearer token (≥ 16 chars), used only when `BOTARK_DISPATCH_TOKEN_SHA256` is unset; hashed to SHA-256 in memory and never persisted or logged. |
| `BOTARK_DISPATCH_TUNNEL` | `0` (off) | Opt in to launching a `cloudflared` **quick tunnel** during headless autostart. Intentionally skips the desktop confirmation dialog. |

### Liveness probe (`GET` / `HEAD /healthz`)

- Responds with **HTTP 200** (`Cache-Control: no-store`) to `GET` and `HEAD`, and **HTTP 405** (`Allow: GET, HEAD`) to other methods.
- `GET /healthz` returns minimal liveness metadata only — no tokens, accounts, allowlist targets, or room details:

  ```json
  {
    "ok": true,
    "service": "botark-dispatch",
    "uptime_ms": 12345,
    "in_flight": 0
  }
  ```

- Does not require a Bearer token (or Cloudflare Access JWT) and **does not reset** the connector's idle timer, making it safe to poll from Docker `HEALTHCHECK`, `systemd`, or reverse proxies.

### Security & lifecycle behavior

- **Fail-closed autostart:** Headless autostart requires at least one allowlisted agent in Settings and either a valid env token (`BOTARK_DISPATCH_TOKEN_SHA256` / `BOTARK_DISPATCH_TOKEN`) or an existing active stored token. Startup errors (missing allowlist, missing token, or `EADDRINUSE`) are surfaced in **Settings → Cross-platform dispatch** without leaking uncommitted env token state.
- **Strict isolation from manual UI starts:** Clicking **Enable connector** interactively in Settings ignores `BOTARK_DISPATCH_*` overrides and always uses desktop defaults and Settings configuration.
- **In-place rotation & revocation:** Rotating the default token or revoking the `env` token in Settings supersedes a running headless env token immediately (aborting in-flight calls and returning **HTTP 401** `token_revoked`) without restarting the connector.
- **Example setup (loopback + fixed port + hashed token):**

  ```bash
  # Generate a 256-bit Bearer token and its SHA-256 digest
  node -e "const c=require('node:crypto');const t=c.randomBytes(32).toString('base64url');console.log('TOKEN='+t+'\nSHA256='+c.createHash('sha256').update(t).digest('hex'))"

  # Launch BotArk with persistent loopback dispatch
  BOTARK_DISPATCH_AUTOSTART=1 \
  BOTARK_DISPATCH_PERSISTENT=1 \
  BOTARK_DISPATCH_HOST=127.0.0.1 \
  BOTARK_DISPATCH_PORT=18765 \
  BOTARK_DISPATCH_TOKEN_SHA256=<64-char-hex-sha256> \
  botark

  # Verify liveness
  curl -fsS http://127.0.0.1:18765/healthz
  ```

## 7. Supported Delegation Targets (#376)

Beyond Grok Bot agents, the Dispatch MCP connector can delegate `delegate_task` calls to **Meta Muse accounts** (fresh isolated sessions), **explicitly allowlisted continuable Meta Muse conversations**, **stateless API-key bots**, and **local collaboration rooms**. Every target must still be explicitly allowlisted in **Settings → Cross-platform dispatch → Allowed bots & rooms** (and, for scoped named tokens, included in that token's target scope).

### Target model & canonical `agent_id`

`list_agents` returns `{ agents: [{ id, name, description, kind, platform, mode? }] }` where `kind` is `"bot"`, `"session"`, or `"room"`, and `mode` is `"fresh"` (isolated per task) or `"continue"` (appends to an existing Meta Muse conversation):

| Target | Persisted allowlist entry | Canonical `agent_id` | `mode` | Execution path |
| :--- | :--- | :--- | :--- | :--- |
| **Grok Bot agent** | `{ accountId, agentId }` | `<accountId>:<agentId>` | `fresh` | Fresh `StartFreshGrokBotConversation` per task (existing path) |
| **Google Gemini (API Key)** | `{ kind: "bot", platformId: "gemini", accountId }` | `bot:gemini:<accountId>` | `fresh` | `isolatedGeminiComplete` — history-free, tool-free, file-free, ephemeral |
| **Qwen (API Key)** | `{ kind: "bot", platformId: "qwen", accountId }` | `bot:qwen:<accountId>` | `fresh` | `isolatedQwenComplete` — history-free, tool-free, file-free, ephemeral |
| **Doubao (API Key)** | `{ kind: "bot", platformId: "doubao", accountId }` | `bot:doubao:<accountId>` | `fresh` | `isolatedDoubaoComplete` — history-free, tool-free, file-free, ephemeral |
| **Meta Muse (fresh)** | `{ kind: "bot", platformId: "meta-muse", accountId }` | `bot:meta-muse:<accountId>` | `fresh` | `runDelegatedMuseTask` — brand-new Muse `session.start` per task, task text only, Sentinel approvals fail closed |
| **Meta Muse conversation (continuable, explicit opt-in)** | `{ kind: "session", platformId: "meta-muse", accountId, sessionId }` | `session:meta-muse:<accountId>:<sessionId>` | `continue` | `runDelegatedMuseSessionTask` — appends only the new task text to that exact `sessionId`, returns only the post-delegation reply, single-flight per conversation, Sentinel approvals fail closed |
| **Local collaboration room** | `{ kind: "room", roomId }` | `room:<roomId>` | *(omitted)* | Posts only the single task text through the room's normal orchestration (`submitBrief`) |

- **Migration (fail closed, zero widening):** existing Grok-only configs (`{ accountId, agentId }`) and existing fresh Meta Muse targets load and round-trip **byte-identically**; no room, Meta Muse, continuable conversation, or other target is ever synthesized on upgrade. A `bot:meta-muse:<accountId>` target never grants access to any existing conversation. Unknown `kind` values, non-delegatable `platformId` values (including `fo`), an unexpected `agentId` on an account-scoped or session platform, and malformed ids (`__proto__`, `constructor`, `prototype`, `.`/`..` or any `..` segment in a `sessionId`, `/`, `\`, `:`, control characters, lone surrogates, overlong strings) are dropped on load.
- **Bare-id shorthand:** a bare `agentId` (Grok), `accountId` (stateless bot or fresh Meta Muse), or `roomId` (room) is accepted by `delegate_task` only when it uniquely matches exactly one allowlisted target across all kinds. **Continuable conversations have no bare-id shorthand**: callers must pass the exact `session:meta-muse:<accountId>:<sessionId>` id returned by `list_agents`, so neither a bare `accountId` nor a bare `sessionId` can ever resolve to a continuable conversation.
- **Per-account proxy (fail closed):** Grok, Gemini, Qwen, Doubao, and Meta Muse tasks resolve that account's proxy before any network I/O; an unreadable configured proxy throws `ProxyConfigUnreadableError` and **never** silently falls back to a direct connection. For Meta Muse, BotArk additionally locks the account's Chromium partition to a blackhole proxy (`applyProxyToPartition`) before the HTTPS control plane is touched, and the native Noise WebSocket resolves its own proxy agent (`createProxyAgent`) on every connect.
- **Account removal:** removing or signing out a Grok, Gemini, Qwen, Doubao, or Meta Muse account tears down a running connector and strips that account's targets — including its continuable conversations — from the allowlist and every token scope; a removed account is also re-checked at execution time and refused.

### Room delegation semantics

- Allowlisting a room in **Allowed bots & rooms → Collaboration rooms** lets external callers delegate a single task to that room via `delegate_task` with `agent_id: "room:<roomId>"`.
- The task runs through the existing room orchestration loop, so the room's own **mode** (Auto / Manual @), **coordinator**, **round limit** (#258), **relay caps** (#339), **stall reminder** (#367), and **per-directory workspace auto-approval rules** (#347) all apply unchanged.
- **Manual @ rooms:** if a room is in Manual @ mode without a coordinator, the task text must `@mention` a member; otherwise the call fails with a clear error.
- **Busy / paused rooms fail safely:** delegation never interrupts an active turn, never clears queued room messages, and refuses a room paused on a round/relay/stall guard with a clear error.
- **Reply & isolation:** `get_task_result` returns only the non-excluded messages appended **after** the delegated post (formatted as `Author: text`, with `[TOOL]` rows, `Tool` results, secret/vault rows, and notices stripped and secret-shaped values redacted). Earlier room history and every other room's transcript are never returned.
- **Abort on revocation / stop:** revoking the caller's token, calling `stop_run`, or stopping the connector immediately stops the room run **only if** it is still that delegation's tagged run, so a later user turn in the same room is never interrupted.

### Meta Muse delegation semantics & isolation boundary

Meta Muse is **opt-in**: existing configs never gain Muse access on upgrade, and a Muse account is only reachable after you check it under **Allowed bots & rooms → Other platform bots** (and include it in a scoped named token's scope, when used).

- **What is isolated:** every `delegate_task` call to `bot:meta-muse:<accountId>` allocates a **brand-new Muse session** via `session.start` (`{ origin: "fresh", lifecycle: "persistent" }`) with **no prior session id**, and sends **only** the single delegated task text into it. BotArk never lists the account's sessions, never reads the user's active Muse session id, never reads BotArk chat messages, and never reads `chat.history` for any pre-existing conversation (the streamer's own reply-recovery read is scoped strictly to the freshly created session id). Concurrent delegations each get their own distinct session, and each reply is matched strictly to its own session id.
- **Your open Muse chat is untouched:** delegated Muse turns run in the main process against the shared native Noise gateway — they never enter `MuseSessionManager`'s single-flight interactive turn slot, never change the selected session in the BotArk UI, and never inject the delegated exchange into your visible BotArk transcript (matching Grok's fresh-conversation delegation).
- **What is NOT isolated (Muse cloud side):** the new session is a real session **created inside your Muse account** (one per delegated task, visible in your Muse session list and subject to Muse's own retention). Muse's servers still apply your account-level cloud settings — such as memories, instructions/briefs, connected connectors, trust levels, and usage quota — to that new session. BotArk cannot strip server-side account context; it only guarantees that no local BotArk/Muse conversation history is sent.
- **Sentinel approvals fail closed:** BotArk has no auto-approval path for Muse Sentinel cards, and Dispatch MCP exposes no tool that can decide one (`credentials` and `payment` remain hard-denied). If a delegated Muse turn raises a Sentinel approval (`needs_approval` activity or an approval task status), BotArk **immediately cancels that Muse run upstream (`chat.cancel`) and fails the task** with an explanatory error instead of waiting on or granting the operation. The approval card still appears in your Decision Inbox so you can inspect what Muse attempted and run the task interactively if you actually want it. Interactive Muse chats and local room turns keep their normal Decision Inbox approval flow unchanged.
- **Abort on revocation / stop:** revoking or rotating the caller's token, calling `stop_run`, hitting the delegation timeout, or stopping the connector aborts the delegated turn and sends `chat.cancel` for that fresh session id so the Muse run does not keep running unattended.
- **Requires the desktop window:** Muse account discovery and the shared native gateway live with the BotArk desktop window; if it is closed, Muse targets fail closed with a clear error rather than falling back to any other transport.

### Continuable Meta Muse conversations (explicit per-conversation opt-in)

By default every Muse delegation is a fresh isolated session (`mode: "fresh"`). If you want an external agent to build on an **existing** Muse conversation, you can allowlist that **specific conversation** under **Settings → Cross-platform dispatch → Allowed bots & rooms → Continuable Meta Muse conversations**. The picker lists your signed-in Muse accounts' conversations (title + last-updated time) via Muse `sessions.list`.

- **Privacy implication (read before checking a conversation):** the external agent **participates in that conversation's history** — Muse's server-side continuity means the conversation's earlier messages shape its replies, and every delegated task and reply is appended to that conversation in your Muse account. Settings shows a localized warning next to the picker. There is **no** "expose all conversations" switch: each continuable conversation is allowlisted individually, and unchecking one (or removing it from a scoped token) revokes access immediately.
- **What `delegate_task` sends and returns:** BotArk sends **only** the new task text to that exact `sessionId` (`chat.stream` with `session_id`, zero `session.start` calls). `delegate_task` / `get_task_result` return **only** the assistant reply produced **after** that delegation — BotArk never dumps earlier conversation history to the caller, its reply-recovery read refuses timestamp-based backfill of earlier bubbles, and no MCP history-reading tool is exposed for Muse conversations.
- **Busy-session rule (`session_busy`):** BotArk never interleaves two turns into one Muse conversation. If you are actively chatting in that conversation in BotArk (direct chat, room turn, or option-widget tap) or another delegation to that same conversation is still in flight, `delegate_task` fails cleanly with `error_code: "session_busy"` (re-checked immediately before the send is dispatched). Conversations on the same account remain independent, and fresh-session delegations are unaffected.
- **Deleted conversation / signed-out account:** if Muse reports the conversation no longer exists (or acknowledges a different session), the task fails cleanly with `error_code: "session_not_found"` — BotArk never falls back to creating a fresh draft session. A conversation that disappears upstream is omitted from `list_agents` and shown as unavailable in Settings so you can uncheck it; signing out or removing the Muse account strips all of its targets.
- **Every fresh-mode safeguard still applies:** fail-closed Sentinel approvals (`chat.cancel` for that exact `sessionId` + `MUSE_DISPATCH_APPROVAL_ERROR`, zero `egress.approval.decide`, even under concurrent activity on the same account), immediate abort on token revocation/rotation or `stop_run`, fail-closed per-account proxy, `send = Ask every time` default, hard-denied `credentials`/`payment`, and strict per-token target scoping (a token scoped to `bot:meta-muse:<accountId>` cannot reach `session:meta-muse:<accountId>:<sessionId>`, and vice versa).
- **Audit trail:** every `delegate_task` entry in the local `0600` redacted audit log records `targetMode: "fresh"` or `"continue"` (shown as a **Fresh** / **Continue** badge in Settings) alongside the canonical target id.

### Included vs excluded platforms (Phase 1)

| Platform | Direct `delegate_task` target | Inside a delegated room | Reason |
| :--- | :--- | :--- | :--- |
| Grok Bot (`grok`) | ✅ | ✅ | Fresh isolated conversation per task |
| Google Gemini API (`gemini`) | ✅ | ✅ | Existing stateless, history-free, tool-free completion; fail-closed proxy |
| Qwen API (`qwen`) | ✅ | ✅ | Existing stateless, history-free, tool-free completion; fail-closed proxy |
| Doubao API (`doubao`) | ✅ | ✅ | Existing stateless, history-free, tool-free completion; fail-closed proxy |
| Meta Muse (`meta-muse`) | ✅ (opt-in; fresh per task, or explicit per-conversation continuation) | ✅ | Default: brand-new Muse `session.start` per task with only the task text (no BotArk/user chat history shared; your open Muse chat is untouched). Optional: explicitly allowlist individual existing conversations (`mode: "continue"`) so external agents can append to them. Sentinel approvals fail closed (`chat.cancel`, never auto-approved); fail-closed proxy. Subject to the Muse account's own cloud-side settings/quota. |
| **Fo by Wajo (`fo`)** | ❌ | ❌ | Places real-world phone calls, sends email, and makes bookings/purchases (side-effecting). Refused as a direct target and as a member of any delegated room (Fo is also excluded from collaboration rooms generally). |
| **Gemini Web (`gemini-web`)** | ❌ | ❌ | Send path drives an interactive embedded `WebContentsView` session and reuses Google account threads and web tools. Refused as a direct target and as a member of any delegated room (hidden from Settings and `list_agents`, and refused at execution time). |
| Antigravity, Cue, Dot, DS Bot, Hark, Hermes, Orca, Today | ❌ | ✅ (existing local room behavior) | Their only send path reuses the user's active conversation/session (and may prepend project briefs or run host/cloud tools), which would violate the fresh-isolated-session invariant for direct external delegation. Inside a room they continue to run under the room's own local orchestration rules. |

### Local CLI / script usage (loopback or headless mode)

The connector speaks standard MCP **Streamable HTTP** (`POST /mcp`, stateless JSON responses), so any local script or CLI agent can call it directly with `curl` — no tunnel required:

1. In **Settings → Cross-platform dispatch**, leave **Tunnel mode = Off** (loopback `127.0.0.1` only), check your targets under **Allowed bots & rooms**, click **Enable connector**, and copy the **MCP URL** (`http://127.0.0.1:<port>/mcp`) and **Bearer token** (or issue a scoped named token per script). For unattended servers, use `BOTARK_DISPATCH_AUTOSTART=1` with `BOTARK_DISPATCH_PORT` and `BOTARK_DISPATCH_TOKEN_SHA256` (see section 6).
2. Call `list_agents`, `delegate_task`, and `get_task_result`:

   ```bash
   MCP_URL="http://127.0.0.1:18765/mcp"
   TOKEN="<your-bearer-token>"

   # 1. Discover allowlisted bots and rooms (id, kind, platform)
   curl -fsS "$MCP_URL" \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_agents","arguments":{}}}'

   # 2. Delegate one self-contained task to a room (or "bot:meta-muse:<accountId>" / "bot:qwen:<accountId>" / "<acc>:<agentId>")
   curl -fsS "$MCP_URL" \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"delegate_task","arguments":{"agent_id":"room:<roomId>","task":"Draft the release checklist"}}}'

   # 3. If status is "running", poll with the returned task_id
   curl -fsS "$MCP_URL" \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_task_result","arguments":{"task_id":"<task_id>"}}}'
   ```

Every CLI/script call goes through the exact same Bearer auth, per-token scope, per-category Decision Inbox policies (`send = Ask every time` by default), hard-denied `credentials`/`payment` categories, and local `0600` redacted audit log as ChatGPT / Dot.
