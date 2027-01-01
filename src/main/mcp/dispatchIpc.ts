import type { ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL,
  dispatchBotPlatform,
  isDispatchBotTarget,
  isDispatchRoomTarget,
  type DispatchAgentTarget,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchTailscaleStatusView,
  type DispatchTokenView,
  type DispatchTunnelMode
} from '@shared/dispatchMcp'
import { listGrokAccountIds } from '../grok/grokSandAuth'
import { MiniAppApprovalCoordinator } from '../miniapps/approvals'
import { MiniAppService } from '../miniapps/service'
import { MiniAppStore } from '../miniapps/store'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { deleteVaultSecret, getVaultSecret, setVaultSecret } from '../securityVault'
import {
  CloudflareAccessVerifier,
  normalizeCloudflareAccessAudience,
  normalizeCloudflareAccessConfig,
  normalizeCloudflareAccessTeamDomain
} from './cloudflareAccess'
import {
  normalizeCloudflaredTunnelToken,
  normalizeNamedTunnelPublicUrl,
  startCloudflaredNamedTunnel,
  startCloudflaredQuickTunnel,
  stopCloudflaredTunnel
} from './cloudflaredTunnel'
import { DispatchApprovalCoordinator, DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS } from './dispatchApprovals'
import { DispatchAuditLog } from './dispatchAuditLog'
import { effectiveDispatchTargets, isHardDeniedDispatchCategory, resolveDispatchCategoryPolicy, sanitizeDispatchCategoryPolicies } from './dispatchPolicy'
import {
  clearDispatchRuntimeState,
  getActiveRunsRegistry,
  getRendererRoomMessages,
  listRendererRooms,
  registerDispatchRuntimeIpc,
  stopRendererRun
} from './dispatchRuntimeBridge'
import {
  listAllDispatchTargetOptions,
  listAllowedDispatchTargets,
  runDelegatedDispatchTask
} from './dispatchTargets'
import {
  dispatchTokenHashMatches,
  extractDispatchBearerToken,
  generateDispatchToken,
  hashDispatchToken,
  startDispatchMcpServer,
  type DispatchAuthResult,
  type RunningDispatchServer
} from './dispatchServer'
import { registerLiveRunsIpc, resetLiveRunsIpcForTests } from './liveRunsIpc'
import {
  loadDispatchMcpConfig,
  sanitizeDispatchMiniAppIds,
  sanitizeDispatchTargets,
  saveDispatchMcpConfig,
  type StoredDispatchMcpConfig,
  type StoredDispatchToken
} from './dispatchStore'
import {
  buildTailscaleServeMcpUrl,
  detectTailscaleStatus,
  isValidTailscalePort,
  readTailscaleServeMarker,
  setupTailscaleServe,
  teardownTailscaleServe,
  type TailscaleDetectDeps,
  type TailscaleServeDeps
} from './tailscaleTunnel'

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
const LOOPBACK_HOST = '127.0.0.1'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const MIN_ENV_TOKEN_LEN = 16
const LAST_USED_PERSIST_INTERVAL_MS = 30_000
export const DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY = 'internal.dispatch.cloudflare-tunnel-token'

/**
 * Optional environment variables for server / headless deployments (ignored for manual UI starts):
 * - `BOTARK_DISPATCH_AUTOSTART=1` — start automatically when the app is ready (no tunnel unless enabled below).
 * - `BOTARK_DISPATCH_PERSISTENT=1` — disable idle auto-shutdown and omit `expiresAt`.
 * - `BOTARK_DISPATCH_IDLE_TIMEOUT_MS=<ms>` — validated non-negative integer (`0` = persistent, `> 0` = custom idle timeout).
 * - `BOTARK_DISPATCH_HOST` — listener bind address (defaults to `127.0.0.1`).
 * - `BOTARK_DISPATCH_PORT` — fixed listener port (`1..65535`; invalid/unset uses an ephemeral port).
 * - `BOTARK_DISPATCH_TOKEN_SHA256` (preferred 64-char hex digest) or `BOTARK_DISPATCH_TOKEN` (>= 16 chars, hashed in memory only).
 * - `BOTARK_DISPATCH_TUNNEL=1` — opt in to starting a `cloudflared` quick tunnel during headless autostart
 *   (intentionally skips the desktop confirmation dialog).
 */
export interface DispatchServerEnvConfig {
  autostart: boolean
  persistent: boolean
  tunnel: boolean
  host: string
  port: number
  /** Custom idle timeout in milliseconds parsed from `BOTARK_DISPATCH_IDLE_TIMEOUT_MS` (`0` = persistent). */
  idleTimeoutMs?: number
  /** Pre-hashed or in-memory SHA-256 digest derived from env; plaintext is never persisted or logged. */
  tokenSha256?: string
  /** Warning if an env token was supplied but rejected (e.g. too short). */
  tokenWarning?: string
  /** Validation warnings for any ignored env values. */
  warnings: string[]
}

function isEnvTruthy(raw: string | undefined): boolean {
  return Boolean(raw && /^(1|true|yes|on)$/i.test(raw.trim()))
}

export function readDispatchServerEnvConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): DispatchServerEnvConfig {
  const warnings: string[] = []
  const rawPort = env['BOTARK_DISPATCH_PORT']?.trim()
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 0
  const port =
    rawPort && /^\d+$/.test(rawPort) && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535
      ? parsedPort
      : 0
  if (rawPort && port === 0) {
    warnings.push('BOTARK_DISPATCH_PORT must be an integer between 1 and 65535; ignoring.')
  }

  const host = env['BOTARK_DISPATCH_HOST']?.trim() || LOOPBACK_HOST
  const rawIdle = env['BOTARK_DISPATCH_IDLE_TIMEOUT_MS']?.trim()
  let parsedIdleTimeoutMs: number | undefined
  if (rawIdle) {
    const n = Number(rawIdle)
    if (/^\d+$/.test(rawIdle) && Number.isSafeInteger(n) && n >= 0) {
      parsedIdleTimeoutMs = n
    } else {
      warnings.push('BOTARK_DISPATCH_IDLE_TIMEOUT_MS must be a non-negative integer; ignoring.')
    }
  }
  const persistent = isEnvTruthy(env['BOTARK_DISPATCH_PERSISTENT']) || parsedIdleTimeoutMs === 0

  let tokenSha256: string | undefined
  let tokenWarning: string | undefined
  const envHash = env['BOTARK_DISPATCH_TOKEN_SHA256']?.trim()
  const envToken = env['BOTARK_DISPATCH_TOKEN']?.trim()
  if (envHash) {
    if (SHA256_HEX_RE.test(envHash)) {
      tokenSha256 = envHash.toLowerCase()
    } else {
      tokenWarning = 'BOTARK_DISPATCH_TOKEN_SHA256 must be a 64-character hex SHA-256 digest; ignoring.'
      warnings.push(tokenWarning)
    }
  } else if (envToken) {
    if (envToken.length >= MIN_ENV_TOKEN_LEN) {
      tokenSha256 = hashDispatchToken(envToken)
    } else {
      tokenWarning = `BOTARK_DISPATCH_TOKEN must be at least ${MIN_ENV_TOKEN_LEN} characters; ignoring.`
      warnings.push(tokenWarning)
    }
  }

  return {
    autostart: isEnvTruthy(env['BOTARK_DISPATCH_AUTOSTART']),
    persistent,
    tunnel: isEnvTruthy(env['BOTARK_DISPATCH_TUNNEL']),
    host,
    port,
    ...(parsedIdleTimeoutMs !== undefined ? { idleTimeoutMs: parsedIdleTimeoutMs } : {}),
    ...(tokenSha256 ? { tokenSha256 } : {}),
    ...(tokenWarning ? { tokenWarning } : {}),
    warnings
  }
}

interface ActiveConnector {
  server: RunningDispatchServer
  tunnel: ChildProcessByStdio<null, Readable, Readable> | null
  tunnelMode: DispatchTunnelMode
  mcpUrl: string
  tailscaleServeActive?: boolean
  persistent: boolean
  idleTimeoutMs: number
  expiresAt?: number
  idleTimer: ReturnType<typeof setTimeout> | null
  /** SHA-256 hash committed after a headless server starts cleanly (memory only); cleared by explicit UI token rotation. */
  envTokenHash?: string
  envTokenCreatedAtMs?: number
}

let cachedConfig: StoredDispatchMcpConfig | undefined
/** Kept only in main-process memory for the current session so the user can copy the default token; never logged or written to disk. */
let sessionToken: string | undefined
/** Last start/autostart failure surfaced in `stateView()` until a successful start or explicit stop. */
let lastRuntimeError: string | undefined
interface PendingStart {
  generation: number
  promise?: Promise<DispatchMcpStateView>
  abortController: AbortController
  server?: RunningDispatchServer
  tunnel?: ChildProcessByStdio<null, Readable, Readable> | null
  tailscaleServeCreated?: boolean
}

let active: ActiveConnector | undefined
let pendingStart: PendingStart | undefined
let stopGeneration = 0
let currentOwner: (() => BrowserWindow | null) | null = null
let tunnelEnabled = true
let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
let approvalTimeoutMs = DISPATCH_APPROVAL_DEFAULT_TIMEOUT_MS
let registered = false
let auditLog: DispatchAuditLog | undefined
let approvals: DispatchApprovalCoordinator | undefined
let miniAppService: MiniAppService | undefined
let hasVaultTunnelToken = false
let vaultTunnelTokenLoaded = false
let accessVerifier: CloudflareAccessVerifier | undefined
let accessVerifierKey = ''
let tailscaleServeQueue: Promise<unknown> = Promise.resolve()
let tailscaleRecoveryPromise: Promise<void> | undefined
let tailscaleDetectDepsOverride: TailscaleDetectDeps | undefined
let tailscaleServeDepsOverride: TailscaleServeDeps | undefined
const lastUsedPersistedAt = new Map<string, number>()

function withTailscaleServeLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tailscaleServeQueue.then(fn, fn)
  tailscaleServeQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function config(): StoredDispatchMcpConfig {
  if (!cachedConfig) cachedConfig = loadDispatchMcpConfig()
  return cachedConfig
}

function persist(next: StoredDispatchMcpConfig): void {
  cachedConfig = saveDispatchMcpConfig(next)
}

async function ensureVaultTunnelTokenLoaded(): Promise<boolean> {
  if (!vaultTunnelTokenLoaded) {
    const existing = await getVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY).catch(() => null)
    hasVaultTunnelToken = Boolean(existing)
    vaultTunnelTokenLoaded = true
  }
  return hasVaultTunnelToken
}

async function verifyAccessRequest(
  headers: import('node:http').IncomingHttpHeaders
): Promise<{ ok: true; identity?: string } | { ok: false; reason: string }> {
  const access = config().cloudflareAccess
  if (!access.enabled) return { ok: true }
  try {
    const issuer = normalizeCloudflareAccessTeamDomain(access.teamDomain)
    const audience = normalizeCloudflareAccessAudience(access.audience)
    const key = `${issuer}\0${audience}`
    if (!accessVerifier || accessVerifierKey !== key) {
      accessVerifier = new CloudflareAccessVerifier({ teamDomain: issuer, audience })
      accessVerifierKey = key
    }
    return await accessVerifier.verifyRequestHeaders(headers)
  } catch {
    return { ok: false, reason: 'access_misconfigured' }
  }
}

function getAuditLog(): DispatchAuditLog {
  if (!auditLog) auditLog = new DispatchAuditLog()
  return auditLog
}

function notifyDecisionsChanged(): void {
  for (const win of BrowserWindow.getAllWindows?.() ?? []) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL)
    } catch {
      /* renderer may be reloading */
    }
  }
}

function getApprovals(): DispatchApprovalCoordinator {
  if (!approvals) {
    approvals = new DispatchApprovalCoordinator({
      timeoutMs: approvalTimeoutMs,
      onChanged: notifyDecisionsChanged
    })
  }
  return approvals
}

function getMiniAppService(): MiniAppService {
  if (!miniAppService) {
    miniAppService = new MiniAppService({
      store: new MiniAppStore(),
      approvals: new MiniAppApprovalCoordinator({
        timeoutMs: approvalTimeoutMs,
        onChanged: notifyDecisionsChanged
      }),
      isCallerActive,
      getCallerMiniAppScope: resolveCallerMiniAppScope,
      onAudit: (entry) => getAuditLog().record(entry),
      onChanged: notifyDecisionsChanged
    })
  }
  return miniAppService
}

export function purgeMiniApps(): void {
  getMiniAppService().purge()
}

function hasActiveStoredToken(cfg: StoredDispatchMcpConfig): boolean {
  return cfg.tokens.some((t) => t.revokedAtMs === undefined)
}

function defaultToken(cfg: StoredDispatchMcpConfig): StoredDispatchToken | undefined {
  return cfg.tokens.find((t) => t.kind === 'default' && t.revokedAtMs === undefined)
}

function isDefaultTokenRevealable(cfg: StoredDispatchMcpConfig): boolean {
  const def = defaultToken(cfg)
  return Boolean(sessionToken && def && dispatchTokenHashMatches(hashDispatchToken(sessionToken), def.tokenSha256))
}

function ensureSessionToken(): string {
  const cfg = config()
  const existing = defaultToken(cfg)
  if (sessionToken && existing && dispatchTokenHashMatches(hashDispatchToken(sessionToken), existing.tokenSha256)) {
    return sessionToken
  }
  const token = generateDispatchToken()
  const now = Date.now()
  const others = cfg.tokens.filter((t) => t.kind !== 'default' || t.revokedAtMs !== undefined)
  const entry: StoredDispatchToken = {
    id: 'default',
    label: 'Default',
    kind: 'default',
    tokenSha256: hashDispatchToken(token),
    createdAtMs: now,
    allowedTargets: [...cfg.allowedTargets]
  }
  persist({
    ...cfg,
    tokens: [entry, ...others]
  })
  sessionToken = token
  return token
}

function authenticateCaller(header: string | string[] | undefined): DispatchAuthResult {
  const raw = extractDispatchBearerToken(header)
  if (!raw) return { status: 'unauthorized' }
  const suppliedHash = hashDispatchToken(raw)
  const cfg = config()

  for (const token of cfg.tokens) {
    if (!dispatchTokenHashMatches(suppliedHash, token.tokenSha256)) continue
    if (token.revokedAtMs !== undefined) {
      return { status: 'revoked', tokenId: token.id, tokenLabel: token.label }
    }
    const now = Date.now()
    token.lastUsedAtMs = now
    const prevPersist = lastUsedPersistedAt.get(token.id) ?? 0
    if (now - prevPersist >= LAST_USED_PERSIST_INTERVAL_MS) {
      lastUsedPersistedAt.set(token.id, now)
      persist(cfg)
    }
    return {
      status: 'ok',
      caller: {
        tokenId: token.id,
        credentialId: token.tokenSha256,
        tokenLabel: token.label,
        kind: token.kind,
        allowedTargets: effectiveDispatchTargets(cfg.allowedTargets, token.allowedTargets),
        ...(token.allowedMiniApps !== undefined ? { allowedMiniApps: [...token.allowedMiniApps] } : {})
      }
    }
  }

  const envHash = active?.envTokenHash
  if (envHash && dispatchTokenHashMatches(suppliedHash, envHash)) {
    return {
      status: 'ok',
      caller: {
        tokenId: 'env',
        credentialId: envHash,
        tokenLabel: 'Environment token',
        kind: 'env',
        allowedTargets: [...cfg.allowedTargets]
      }
    }
  }
  if (active?.server.isCredentialRevoked(suppliedHash)) {
    return { status: 'revoked', tokenId: 'revoked', tokenLabel: 'Revoked token' }
  }
  return { status: 'unauthorized' }
}

function isCallerActive(tokenId: string, credentialId?: string): boolean {
  if (tokenId === 'env') {
    return Boolean(active?.envTokenHash && (!credentialId || active.envTokenHash === credentialId))
  }
  const token = config().tokens.find((t) => t.id === tokenId)
  return Boolean(token && token.revokedAtMs === undefined && (!credentialId || token.tokenSha256 === credentialId))
}

function resolveCallerEffectiveScope(tokenId: string, credentialId?: string): DispatchAgentTarget[] | undefined {
  const cfg = config()
  if (tokenId === 'env') {
    return active?.envTokenHash && (!credentialId || active.envTokenHash === credentialId)
      ? [...cfg.allowedTargets]
      : undefined
  }
  const token = cfg.tokens.find((t) => t.id === tokenId)
  if (!token || token.revokedAtMs !== undefined || (credentialId && token.tokenSha256 !== credentialId)) {
    return undefined
  }
  return effectiveDispatchTargets(cfg.allowedTargets, token.allowedTargets)
}

function resolveCallerMiniAppScope(tokenId: string, credentialId?: string): readonly string[] | undefined {
  const cfg = config()
  if (tokenId === 'env') {
    return active?.envTokenHash && (!credentialId || active.envTokenHash === credentialId) ? undefined : []
  }
  const token = cfg.tokens.find((t) => t.id === tokenId)
  if (!token || token.revokedAtMs !== undefined || (credentialId && token.tokenSha256 !== credentialId)) {
    return []
  }
  return token.allowedMiniApps !== undefined ? [...token.allowedMiniApps] : undefined
}

function touchConnector(): void {
  if (!active) return
  if (active.idleTimer) {
    clearTimeout(active.idleTimer)
    active.idleTimer = null
  }
  if (active.persistent || active.idleTimeoutMs <= 0) {
    active.expiresAt = undefined
    return
  }
  active.expiresAt = Date.now() + active.idleTimeoutMs
  active.idleTimer = setTimeout(() => {
    void stopDispatchConnector()
  }, active.idleTimeoutMs)
  active.idleTimer.unref?.()
}

function tokenViews(cfg: StoredDispatchMcpConfig): DispatchTokenView[] {
  const revealable = isDefaultTokenRevealable(cfg)
  const views: DispatchTokenView[] = cfg.tokens.map((t) => ({
    id: t.id,
    label: t.label,
    kind: t.kind,
    createdAtMs: t.createdAtMs,
    allowedTargets: t.allowedTargets.map((target) => ({ ...target })),
    ...(t.allowedMiniApps !== undefined ? { allowedMiniApps: [...t.allowedMiniApps] } : {}),
    ...(t.revokedAtMs !== undefined ? { revokedAtMs: t.revokedAtMs } : {}),
    ...(t.lastUsedAtMs !== undefined ? { lastUsedAtMs: t.lastUsedAtMs } : {}),
    ...(t.kind === 'default' && revealable ? { sessionRevealable: true } : {})
  }))
  if (active?.envTokenHash) {
    views.unshift({
      id: 'env',
      label: 'Environment token',
      kind: 'env',
      createdAtMs: active.envTokenCreatedAtMs ?? Date.now(),
      allowedTargets: cfg.allowedTargets.map((target) => ({ ...target }))
    })
  }
  return views
}

function stateView(
  opts: { includeToken?: boolean; error?: string; tailscaleStatus?: DispatchTailscaleStatusView } = {}
): DispatchMcpStateView {
  const cfg = config()
  const envHash = active?.envTokenHash
  const def = defaultToken(cfg)
  const error = opts.error ?? (!active ? lastRuntimeError : undefined)
  const revealable = isDefaultTokenRevealable(cfg)
  let configuredMcpUrl: string | undefined
  if (!active) {
    if (cfg.tunnelMode === 'tailscale') {
      if (cfg.tailscale.serveHttps && opts.tailscaleStatus?.dnsName) {
        try {
          configuredMcpUrl = buildTailscaleServeMcpUrl(opts.tailscaleStatus.dnsName, cfg.tailscale.httpsPort)
        } catch {
          configuredMcpUrl = undefined
        }
      }
    } else if (cfg.namedTunnel.publicUrl) {
      configuredMcpUrl = `${cfg.namedTunnel.publicUrl}/mcp`
    }
  }
  return {
    config: {
      allowedTargets: cfg.allowedTargets.map((target) => ({ ...target })),
      confirmEachTask: cfg.categoryPolicies.send === 'ask',
      categoryPolicies: { ...cfg.categoryPolicies },
      hasToken: Boolean(envHash || hasActiveStoredToken(cfg)),
      ...(def ? { tokenCreatedAtMs: def.createdAtMs } : {}),
      tokens: tokenViews(cfg),
      tunnelMode: cfg.tunnelMode,
      publicTunnelOptIn: cfg.publicTunnelOptIn,
      ...(cfg.legacyQuickTunnelNotice ? { legacyQuickTunnelNotice: true } : {}),
      namedTunnel: {
        publicUrl: cfg.namedTunnel.publicUrl,
        hasToken: hasVaultTunnelToken,
        persistent: cfg.namedTunnel.persistent
      },
      cloudflareAccess: { ...cfg.cloudflareAccess },
      tailscale: { ...cfg.tailscale }
    },
    runtime: {
      running: Boolean(active),
      ...(active ? { mcpUrl: active.mcpUrl } : {}),
      ...(configuredMcpUrl ? { configuredMcpUrl } : {}),
      tunnelMode: active ? active.tunnelMode : cfg.tunnelMode,
      ...(active?.expiresAt !== undefined ? { expiresAt: active.expiresAt } : {}),
      ...(error ? { error } : {})
    },
    ...(opts.tailscaleStatus ? { tailscaleStatus: opts.tailscaleStatus } : {}),
    ...(opts.includeToken && sessionToken && !envHash && revealable ? { token: sessionToken, tokenId: 'default' } : {})
  }
}

async function withTailscaleStatus(
  opts: { includeToken?: boolean; error?: string; status?: DispatchTailscaleStatusView } = {}
): Promise<DispatchMcpStateView> {
  const status = opts.status ?? (await detectTailscaleStatus(tailscaleDetectDepsOverride))
  return stateView({
    ...(opts.includeToken !== undefined ? { includeToken: opts.includeToken } : {}),
    ...(opts.error !== undefined ? { error: opts.error } : {}),
    tailscaleStatus: status
  })
}

function tailscaleUnavailableMessage(status: DispatchTailscaleStatusView): string {
  if (status.backendState === 'not_installed') {
    return nativeDisplayCopy(
      '未检测到 Tailscale。请先安装 Tailscale 并连接到你的 Tailnet 后再启用 Tailscale 模式。',
      'Tailscale was not detected. Install Tailscale and connect to your tailnet before enabling Tailscale mode.'
    )
  }
  if (status.backendState === 'needs_login') {
    return nativeDisplayCopy(
      'Tailscale 尚未登录。请先登录 Tailscale 并连接到你的 Tailnet 后再开启连接器。',
      'Tailscale is not signed in. Sign in to Tailscale and connect to your tailnet before enabling the connector.'
    )
  }
  return nativeDisplayCopy(
    '未找到活跃的 Tailscale 接口（100.64.0.0/10）。请先连接 Tailscale 到你的 Tailnet 后再开启连接器。',
    'No active Tailscale interface (100.64.0.0/10) was found. Connect Tailscale to your tailnet before enabling the connector.'
  )
}

async function confirmQuickTunnelOptIn(owner: BrowserWindow): Promise<boolean> {
  const idleMinutes = Math.max(1, Math.round(idleTimeoutMs / 60_000))
  const choice = await dialog.showMessageBox(owner, {
    type: 'warning',
    message: nativeDisplayCopy(
      '通过公网 Cloudflare 隧道暴露调度连接器？',
      'Expose the dispatch connector via a public Cloudflare tunnel?'
    ),
    detail:
      nativeDisplayCopy(
        '开启后，任何知道该临时 URL（https://<随机子域>.trycloudflare.com/mcp）的人都可从公共互联网访问此 MCP 端点。\n\n',
        'Anyone who has the temporary URL (https://<random>.trycloudflare.com/mcp) can reach this MCP endpoint from the public internet.\n\n'
      ) +
      nativeDisplayCopy(
        '• 每个请求仍必须携带随机 256 位 Bearer Token（本地仅存哈希），且仅可访问你允许的智能体与群聊并遵守类别审批策略。\n',
        '• Every request still requires your random 256-bit Bearer token (only its hash is stored on disk), and only your allowlisted bots, rooms, and category approval policies apply.\n'
      ) +
      nativeDisplayCopy(
        '• 空闲 {0} 分钟后，或点击停止连接器、切换为关闭、退出 BotArk 时自动关闭。\n',
        '• The tunnel closes automatically after {0} minutes of inactivity, or immediately when you click Stop connector, switch tunnel mode Off, or quit BotArk.\n',
        [idleMinutes]
      ) +
      nativeDisplayCopy(
        '• 切换为“关闭”会撤销此授权；仅开启连接器本身绝不会自动打开公网隧道。',
        '• Switching tunnel mode Off revokes this opt-in; enabling the connector alone never opens a public tunnel.'
      ),
    buttons: [
      nativeDisplayCopy('取消', 'Cancel'),
      nativeDisplayCopy('通过公网 Cloudflare 隧道暴露', 'Expose via public Cloudflare tunnel')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return choice.response === 1
}

async function confirmPublicTunnel(
  owner: BrowserWindow,
  agentCount: number,
  mode: DispatchTunnelMode = 'quick',
  publicUrl?: string,
  persistent = false,
  tailscaleInfo?: { ipv4: string; serveOrigin?: string }
): Promise<boolean> {
  const idleMinutes = Math.max(1, Math.round(idleTimeoutMs / 60_000))
  const accessOn = config().cloudflareAccess.enabled
  const intro =
    mode === 'tailscale' && tailscaleInfo
      ? tailscaleInfo.serveOrigin
        ? nativeDisplayCopy(
            '开启后将仅在你的 Tailscale Tailnet 内通过 {0}/mcp 发布专用 MCP 连接器（绝不暴露到公网），供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {1} 个 BotArk 委派目标（智能体与群聊）。\n\n',
            'This publishes a dedicated MCP connector at {0}/mcp exclusively on your Tailscale tailnet (never the public internet) so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed BotArk targets (bots and rooms).\n\n',
            [tailscaleInfo.serveOrigin, agentCount]
          )
        : nativeDisplayCopy(
            '开启后将把专用 MCP 连接器绑定到本机 Tailscale 地址（{0}）及 127.0.0.1，仅你的 Tailnet 内设备可访问（绝不暴露到公网），供你把任务委派给已授权的 {1} 个 BotArk 委派目标（智能体与群聊）。\n\n',
            'This binds a dedicated MCP connector to your Tailscale interface ({0}) and 127.0.0.1 — reachable only from devices on your Tailscale tailnet, never from the public internet — so you can delegate tasks to your {1} allowed BotArk targets (bots and rooms).\n\n',
            [tailscaleInfo.ipv4, agentCount]
          )
      : mode === 'named' && publicUrl
        ? nativeDisplayCopy(
            '开启后将通过你自己的 Cloudflare 命名隧道在 {0}/mcp 发布可从公共互联网访问的专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {1} 个 BotArk 委派目标（智能体与群聊）。\n\n',
            'This publishes a dedicated MCP connector at {0}/mcp through your own named Cloudflare Tunnel, reachable from the public internet, so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed BotArk targets (bots and rooms).\n\n',
            [publicUrl, agentCount]
          )
        : nativeDisplayCopy(
            '开启后将通过临时公网 HTTPS 隧道（trycloudflare.com）发布一个可从公共互联网访问的专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {0} 个 BotArk 委派目标（智能体与群聊）。\n\n',
            'This publishes a dedicated MCP connector through a temporary public HTTPS tunnel (trycloudflare.com) reachable from the public internet so you can delegate tasks from a ChatGPT / Dot private chat to your {0} allowed BotArk targets (bots and rooms).\n\n',
            [agentCount]
          )
  const closing =
    mode === 'tailscale'
      ? nativeDisplayCopy(
          '• 仅允许回环地址与 Tailscale（100.64.0.0/10）来源访问，其他地址一律拒绝（HTTP 403）；点击停止、切换模式、删除账号或退出 BotArk 时立即关闭并移除 BotArk 创建的 tailscale serve 规则',
          '• Accepts only loopback and Tailscale (100.64.0.0/10) peers (all others receive HTTP 403); closes immediately when you click Stop, switch modes, remove an account, or quit BotArk, removing any tailscale serve rule BotArk created.'
        )
      : persistent
        ? nativeDisplayCopy(
            '• 持续运行（无空闲自动关闭）；点击停止、切换为关闭、删除账号或退出应用时立即关闭',
            '• Runs persistently (no idle auto-shutdown); closes immediately when you click Stop, switch tunnel Off, remove an account, or quit BotArk.'
          )
        : nativeDisplayCopy(
            '• 空闲 {0} 分钟后或点击停止、退出 BotArk 时自动关闭',
            '• Closes automatically after {0} minutes of inactivity, when you click Stop, or when BotArk quits.',
            [idleMinutes]
          )
  const accessNote = accessOn
    ? nativeDisplayCopy(
        '\n• 已在源站启用 Cloudflare Access JWT 校验，绕过 Access 的直连请求将被拒绝（403）',
        '\n• Cloudflare Access JWT verification is enforced at the origin; direct requests bypassing Access are rejected (403).'
      )
    : ''
  const choice = await dialog.showMessageBox(owner, {
    type: 'question',
    message: nativeDisplayCopy(
      '为 ChatGPT / Dot 开启 BotArk 跨平台调度连接器？',
      'Enable the BotArk dispatch connector for ChatGPT / Dot?'
    ),
    detail:
      intro +
      nativeDisplayCopy(
        '• 仅允许访问你在设置中勾选的目标；除非你明确勾选了可续接的 Meta Muse 会话，否则智能体任务都在全新独立会话中运行\n• 每个请求都必须携带随机 256 位 Bearer Token（本地仅存哈希）\n',
        '• Only the targets you checked in Settings are reachable; bot tasks run in a fresh, isolated session unless you explicitly allowlisted a continuable Meta Muse conversation.\n• Every request requires a random 256-bit Bearer token (only its hash is stored on disk).\n'
      ) +
      closing +
      accessNote,
    buttons: [
      nativeDisplayCopy('取消', 'Cancel'),
      nativeDisplayCopy('开启连接器', 'Enable connector')
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  return choice.response === 1
}

async function listAllowedAgents(targets: readonly DispatchAgentTarget[]) {
  return listAllowedDispatchTargets(targets)
}

async function startConnectorInternal(
  owner: BrowserWindow | null,
  pending: PendingStart,
  options: { envConfig?: DispatchServerEnvConfig; headless?: boolean } = {}
): Promise<DispatchMcpStateView> {
  const { generation } = pending
  const isCurrent = (): boolean => generation === stopGeneration && !pending.abortController.signal.aborted
  const isHeadless = options.headless === true
  const cfg = config()
  // Apply env overrides strictly for headless autostart; manual UI starts always use explicit desktop defaults.
  const envCfg = isHeadless ? (options.envConfig ?? readDispatchServerEnvConfig()) : undefined
  let host = envCfg?.host ?? LOOPBACK_HOST
  const port = envCfg?.port ?? 0
  const requestedTunnelMode: DispatchTunnelMode = envCfg
    ? envCfg.tunnel
      ? 'quick'
      : 'off'
    : tunnelEnabled
      ? cfg.tunnelMode
      : 'off'
  // Fail closed: interactive starts never open a public quick tunnel without an explicit opt-in.
  const tunnelMode: DispatchTunnelMode =
    !envCfg && requestedTunnelMode === 'quick' && !cfg.publicTunnelOptIn ? 'off' : requestedTunnelMode
  const namedPersistent = !envCfg && tunnelMode === 'named' && cfg.namedTunnel.persistent
  const effectiveIdleTimeoutMs = envCfg
    ? (envCfg.persistent ? 0 : (envCfg.idleTimeoutMs ?? idleTimeoutMs))
    : namedPersistent
      ? 0
      : idleTimeoutMs
  const persistent = Boolean(envCfg?.persistent || namedPersistent || effectiveIdleTimeoutMs <= 0)

  const failStart = (error: string, status?: DispatchTailscaleStatusView): Promise<DispatchMcpStateView> => {
    lastRuntimeError = error
    emitConnectorState(Boolean(active))
    return withTailscaleStatus({ error, ...(status ? { status } : {}) })
  }

  if (cfg.allowedTargets.length === 0) {
    return failStart(
      nativeDisplayCopy(
        '请先在下方勾选至少一个允许委派的智能体或群聊。',
        'Select at least one bot or room below before enabling the connector.'
      )
    )
  }
  if (active) {
    touchConnector()
    const hasEnvToken = Boolean(active.envTokenHash)
    if (!hasEnvToken) ensureSessionToken()
    return withTailscaleStatus({ includeToken: !hasEnvToken })
  }

  let namedTunnelToken: string | undefined
  if (tunnelMode === 'named') {
    if (!cfg.namedTunnel.publicUrl) {
      return failStart(
        nativeDisplayCopy(
          '请先填写命名隧道的公网域名（例如 https://mcp.example.com）。',
          'Enter your named tunnel public hostname (e.g. https://mcp.example.com) before enabling the connector.'
        )
      )
    }
    const storedToken = await getVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY).catch(() => null)
    if (!isCurrent()) return stateView()
    if (!storedToken) {
      hasVaultTunnelToken = false
      vaultTunnelTokenLoaded = true
      return failStart(
        nativeDisplayCopy(
          '请先保存 Cloudflare Tunnel 令牌（Token）后再开启命名隧道。',
          'Save your Cloudflare Tunnel token before enabling the named tunnel.'
        )
      )
    }
    hasVaultTunnelToken = true
    vaultTunnelTokenLoaded = true
    namedTunnelToken = storedToken
  }

  let tailscaleStatus: DispatchTailscaleStatusView | undefined
  let tailscaleServeOrigin: string | undefined
  if (tunnelMode === 'tailscale') {
    if (tailscaleRecoveryPromise) await tailscaleRecoveryPromise.catch(() => undefined)
    if (!isCurrent()) return stateView()
    tailscaleStatus = await detectTailscaleStatus(tailscaleDetectDepsOverride)
    if (!isCurrent()) return stateView()
    if (!tailscaleStatus.canBind || !tailscaleStatus.tailscaleIpv4) {
      return failStart(tailscaleUnavailableMessage(tailscaleStatus), tailscaleStatus)
    }
    if (cfg.tailscale.serveHttps) {
      if (!tailscaleStatus.cliInstalled) {
        return failStart(
          nativeDisplayCopy(
            '未找到 tailscale CLI，无法启用 tailscale serve HTTPS。请安装 Tailscale CLI 或关闭 tailscale serve HTTPS。',
            'The tailscale CLI is required for tailscale serve HTTPS. Install the Tailscale CLI or turn off tailscale serve HTTPS.'
          ),
          tailscaleStatus
        )
      }
      if (!tailscaleStatus.serveAvailable || !tailscaleStatus.dnsName) {
        return failStart(
          nativeDisplayCopy(
            'tailscale serve HTTPS 需要 Tailscale 处于已连接状态并已启用 MagicDNS。',
            'tailscale serve HTTPS requires Tailscale to be connected with MagicDNS enabled.'
          ),
          tailscaleStatus
        )
      }
      tailscaleServeOrigin = new URL(
        buildTailscaleServeMcpUrl(tailscaleStatus.dnsName, cfg.tailscale.httpsPort)
      ).origin
    }
    host = tailscaleStatus.tailscaleIpv4
  }

  if (tunnelMode !== 'off' && !isHeadless) {
    if (!owner) {
      return failStart(nativeDisplayCopy('已取消开启跨平台调度连接器。', 'Connector setup was canceled.'), tailscaleStatus)
    }
    const approved = await confirmPublicTunnel(
      owner,
      cfg.allowedTargets.length,
      tunnelMode,
      cfg.namedTunnel.publicUrl,
      persistent,
      tunnelMode === 'tailscale' && tailscaleStatus?.tailscaleIpv4
        ? { ipv4: tailscaleStatus.tailscaleIpv4, ...(tailscaleServeOrigin ? { serveOrigin: tailscaleServeOrigin } : {}) }
        : undefined
    )
    if (!isCurrent()) return stateView()
    if (!approved) {
      return failStart(nativeDisplayCopy('已取消开启跨平台调度连接器。', 'Connector setup was canceled.'), tailscaleStatus)
    }
  }

  // Commit the env token onto `active` only after the listener (and optional tunnel) start cleanly.
  const candidateEnvTokenHash = isHeadless ? envCfg?.tokenSha256 : undefined
  if (isHeadless) {
    if (!candidateEnvTokenHash && !hasActiveStoredToken(config())) {
      return failStart(
        'Set BOTARK_DISPATCH_TOKEN_SHA256 (or configure a token in Settings) before enabling headless autostart.'
      )
    }
  } else {
    ensureSessionToken()
  }

  let connector: ActiveConnector | undefined
  let server: RunningDispatchServer
  try {
    server = await startDispatchMcpServer({
      authenticate: authenticateCaller,
      verifyAccess: verifyAccessRequest,
      isCallerActive,
      getCallerScope: resolveCallerEffectiveScope,
      getCallerMiniAppScope: resolveCallerMiniAppScope,
      getPolicy: (category) => resolveDispatchCategoryPolicy(config().categoryPolicies, category),
      listAgents: listAllowedAgents,
      runTask: (target, task, signal) => runDelegatedDispatchTask(target, task, signal),
      requestApproval: (request) => getApprovals().requestApproval({ ...request, timeoutMs: approvalTimeoutMs }),
      onAudit: (entry) => getAuditLog().record(entry),
      submitMiniApp: (input, caller, clientAddress, accessIdentity) =>
        getMiniAppService().submitFromCaller(input, caller, clientAddress, accessIdentity),
      listMiniApps: (caller) => getMiniAppService().listForCaller(caller),
      callMiniApp: (appId, input, caller, clientAddress, opts) =>
        getMiniAppService().callFromCaller(appId, input, caller, clientAddress, opts),
      checkMiniAppCallable: (appId, caller) => getMiniAppService().checkCallable(appId, caller),
      getMiniAppName: (appId) => getMiniAppService().store.get(appId)?.name,
      activeRuns: getActiveRunsRegistry(),
      listRooms: listRendererRooms,
      getRoomMessages: getRendererRoomMessages,
      stopRun: stopRendererRun,
      host,
      port,
      ...(tunnelMode === 'tailscale' ? { remoteAddressPolicy: 'tailscale' as const, alsoListenLoopback: true } : {}),
      onActivity: touchConnector
    })
  } catch (error) {
    namedTunnelToken = undefined
    if (!isCurrent()) return stateView()
    return failStart(error instanceof Error ? error.message : String(error), tailscaleStatus)
  }
  pending.server = server
  if (!isCurrent()) {
    namedTunnelToken = undefined
    await server.close()
    return stateView()
  }

  let tunnel: ChildProcessByStdio<null, Readable, Readable> | null = null
  let mcpUrl = server.mcpUrl
  if (tunnelMode === 'quick' || tunnelMode === 'named') {
    const hooks = {
      signal: pending.abortController.signal,
      onSpawn: (proc: ChildProcessByStdio<null, Readable, Readable>) => {
        pending.tunnel = proc
        if (!isCurrent()) stopCloudflaredTunnel(proc)
      }
    }
    try {
      const handle =
        tunnelMode === 'named' && namedTunnelToken
          ? await startCloudflaredNamedTunnel(
              {
                localUrl: server.localUrl,
                publicUrl: cfg.namedTunnel.publicUrl,
                tunnelToken: namedTunnelToken
              },
              hooks
            )
          : await startCloudflaredQuickTunnel(server.localUrl, hooks)
      tunnel = handle.proc
      pending.tunnel = tunnel
      mcpUrl = `${handle.publicUrl}/mcp`
    } catch (error) {
      namedTunnelToken = undefined
      await server.close()
      if (!isCurrent()) return stateView()
      return failStart(error instanceof Error ? error.message : String(error))
    }
  } else if (tunnelMode === 'tailscale') {
    mcpUrl = server.tailscaleMcpUrl ?? `http://${host}:${server.port}/mcp`
    if (cfg.tailscale.serveHttps && tailscaleStatus?.dnsName) {
      try {
        const serveHandle = await withTailscaleServeLock(() =>
          setupTailscaleServe(
            {
              localPort: server.port,
              httpsPort: cfg.tailscale.httpsPort,
              dnsName: tailscaleStatus.dnsName!,
              signal: pending.abortController.signal
            },
            tailscaleServeDepsOverride
          )
        )
        pending.tailscaleServeCreated = true
        mcpUrl = serveHandle.mcpUrl
      } catch (error) {
        await withTailscaleServeLock(() => teardownTailscaleServe(tailscaleServeDepsOverride).catch(() => undefined))
        await server.close()
        if (!isCurrent()) return stateView()
        return failStart(error instanceof Error ? error.message : String(error), tailscaleStatus)
      }
    }
  }
  namedTunnelToken = undefined
  if (!isCurrent()) {
    stopCloudflaredTunnel(tunnel)
    if (pending.tailscaleServeCreated) {
      pending.tailscaleServeCreated = false
      await withTailscaleServeLock(() => teardownTailscaleServe(tailscaleServeDepsOverride).catch(() => undefined))
    }
    await server.close()
    return stateView()
  }

  lastRuntimeError = undefined
  connector = {
    server,
    tunnel,
    tunnelMode,
    mcpUrl,
    ...(pending.tailscaleServeCreated ? { tailscaleServeActive: true } : {}),
    persistent,
    idleTimeoutMs: effectiveIdleTimeoutMs,
    ...(persistent ? {} : { expiresAt: Date.now() + effectiveIdleTimeoutMs }),
    idleTimer: null,
    ...(candidateEnvTokenHash ? { envTokenHash: candidateEnvTokenHash, envTokenCreatedAtMs: Date.now() } : {})
  }
  active = connector
  emitConnectorState(true)
  tunnel?.once('exit', () => {
    if (active === connector) void stopDispatchConnector()
  })
  touchConnector()
  return withTailscaleStatus({
    includeToken: !connector.envTokenHash,
    ...(tailscaleStatus ? { status: tailscaleStatus } : {})
  })
}

function launchConnectorStart(
  owner: BrowserWindow | null,
  options: {
    envConfig?: DispatchServerEnvConfig
    headless?: boolean
    onSettled?: (view: DispatchMcpStateView) => DispatchMcpStateView
    onError?: (message: string) => void
  } = {}
): Promise<DispatchMcpStateView> {
  const pending: PendingStart = {
    generation: stopGeneration,
    abortController: new AbortController()
  }
  const run = startConnectorInternal(owner, pending, options)
    .then((view) => (options.onSettled ? options.onSettled(view) : view))
    .catch((error: unknown) => {
      if (pending.generation !== stopGeneration || pending.abortController.signal.aborted) return stateView()
      const msg = error instanceof Error ? error.message : String(error)
      options.onError?.(msg)
      lastRuntimeError = msg
      emitConnectorState(Boolean(active))
      return stateView({ error: msg })
    })
    .finally(() => {
      if (pendingStart === pending) pendingStart = undefined
    })
  pending.promise = run
  pendingStart = pending
  return run
}

/**
 * Start the dispatch MCP server automatically in Linux server / headless deployments
 * when `BOTARK_DISPATCH_AUTOSTART=1` is set. Defaults to loopback-only with no tunnel.
 */
export async function maybeStartDispatchConnectorFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<DispatchMcpStateView | null> {
  const envCfg = readDispatchServerEnvConfig(env)
  for (const warning of envCfg.warnings) {
    console.warn(`[dispatch] ${warning}`)
  }
  if (!envCfg.autostart) return null
  if (pendingStart && pendingStart.generation === stopGeneration && pendingStart.promise) return pendingStart.promise

  return launchConnectorStart(currentOwner?.() ?? null, {
    envConfig: envCfg,
    headless: true,
    onSettled: (view) => {
      if (view.runtime.running && active) {
        console.info(
          `[dispatch] listening on ${active.mcpUrl} (health: ${active.server.healthUrl}, persistent=${active.persistent})`
        )
      } else if (view.runtime.error) {
        lastRuntimeError = view.runtime.error
        console.warn(`[dispatch] autostart skipped: ${view.runtime.error}`)
      }
      return view
    },
    onError: (msg) => console.error(`[dispatch] autostart failed: ${msg}`)
  })
}

let connectorStateListener: ((running: boolean) => void) | null = null

/** Additive read-only observer for background tray status (#324); never alters connector lifecycle. */
export function setDispatchConnectorStateListener(listener: ((running: boolean) => void) | null): void {
  connectorStateListener = listener
}

function emitConnectorState(running: boolean): void {
  try {
    connectorStateListener?.(running)
  } catch {
    /* status observers must never break connector start/stop */
  }
}

export async function stopDispatchConnector(opts: { awaitPending?: boolean } = {}): Promise<void> {
  stopGeneration += 1
  lastRuntimeError = undefined
  const inflight = pendingStart
  const connector = active
  active = undefined
  emitConnectorState(false)
  approvals?.cancelAll()
  miniAppService?.stopAll()
  if (inflight) {
    inflight.abortController.abort()
    stopCloudflaredTunnel(inflight.tunnel)
    inflight.tailscaleServeCreated = false
  }
  const closes: Promise<void>[] = []
  if (inflight?.server) closes.push(inflight.server.close())
  if (connector) {
    if (connector.idleTimer) clearTimeout(connector.idleTimer)
    stopCloudflaredTunnel(connector.tunnel)
    connector.tailscaleServeActive = false
    if (connector.server !== inflight?.server) closes.push(connector.server.close())
  }
  closes.push(withTailscaleServeLock(() => teardownTailscaleServe(tailscaleServeDepsOverride).then(() => undefined).catch(() => undefined)))
  await Promise.allSettled(closes)
  if (opts.awaitPending && inflight?.promise) {
    await inflight.promise.catch(() => undefined)
  }
}

/**
 * Immediately tears down any running public tunnel / connector when an account backing the
 * allowlist is signed out or purged (`'*'` clears all targets, including rooms).
 */
export async function handleDispatchAccountPurged(accountId: string): Promise<void> {
  const id = typeof accountId === 'string' ? accountId.trim() : ''
  if (!id) return
  if (id === '*') miniAppService?.purge()
  const cfg = config()
  const hasGrokTargets = cfg.allowedTargets.some(
    (t) => isDispatchBotTarget(t) && dispatchBotPlatform(t) === 'grok'
  )
  const affectsAllowlist =
    id === '*' || cfg.allowedTargets.some((t) => !isDispatchRoomTarget(t) && t.accountId === id)
  const noGrokAccountsLeft = id !== '*' && hasGrokTargets && listGrokAccountIds().length === 0
  if (!affectsAllowlist && !noGrokAccountsLeft) return
  await stopDispatchConnector({ awaitPending: true })
  const matches = (target: DispatchAgentTarget): boolean => {
    if (id === '*') return false
    if (isDispatchRoomTarget(target)) return true
    return target.accountId !== id
  }
  persist({
    ...cfg,
    allowedTargets: cfg.allowedTargets.filter(matches),
    tokens: cfg.tokens.map((t) => ({
      ...t,
      allowedTargets: t.allowedTargets.filter(matches)
    }))
  })
}

function sanitizeNewTokenLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80)
}

export function registerDispatchMcpIpc(owner: () => BrowserWindow | null): void {
  currentOwner = owner
  registerDispatchRuntimeIpc(owner)
  registerLiveRunsIpc(owner, { stopLocalRun: (runId) => active?.server.stopLocalRun(runId) === true })
  if (!tailscaleRecoveryPromise) {
    // Startup crash recovery: if BotArk previously crashed after creating a `tailscale serve` rule,
    // remove only that exact recorded rule (never user-owned serve rules).
    tailscaleRecoveryPromise = withTailscaleServeLock(async () => {
      if (!readTailscaleServeMarker(tailscaleServeDepsOverride?.markerPath)) return
      await teardownTailscaleServe(tailscaleServeDepsOverride).catch(() => undefined)
    })
  }
  if (registered) return
  registered = true

  ipcMain.handle(DISPATCH_MCP_CHANNEL, async (event, request: DispatchMcpRequest): Promise<DispatchMcpStateView> => {
    const win = owner()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    switch (request.op) {
      case 'getState':
        await ensureVaultTunnelTokenLoaded()
        return withTailscaleStatus()
      case 'listAgents': {
        const [agents] = await Promise.all([listAllDispatchTargetOptions(), ensureVaultTunnelTokenLoaded()])
        return { ...(await withTailscaleStatus()), agents }
      }
      case 'setAllowlist': {
        const cfg = config()
        const targets = sanitizeDispatchTargets(request.targets)
        persist({
          ...cfg,
          allowedTargets: targets,
          tokens: cfg.tokens.map((t) => (t.kind === 'default' && t.revokedAtMs === undefined ? { ...t, allowedTargets: targets } : t))
        })
        return stateView()
      }
      case 'setConfirmEachTask': {
        const cfg = config()
        persist({
          ...cfg,
          categoryPolicies: sanitizeDispatchCategoryPolicies({
            ...cfg.categoryPolicies,
            send: request.enabled ? 'ask' : 'allow'
          })
        })
        return stateView()
      }
      case 'setCategoryPolicy': {
        const cfg = config()
        const category = request.category
        const policy = isHardDeniedDispatchCategory(category) ? 'deny' : request.policy
        persist({
          ...cfg,
          categoryPolicies: sanitizeDispatchCategoryPolicies({
            ...cfg.categoryPolicies,
            [category]: policy
          })
        })
        return stateView()
      }
      case 'issueToken': {
        const label = sanitizeNewTokenLabel(request.label)
        if (!label) throw new Error('Token label is required')
        const cfg = config()
        // Store only targets already in the global allowlist so widening it later never widens existing tokens.
        const targets = effectiveDispatchTargets(cfg.allowedTargets, sanitizeDispatchTargets(request.targets))
        const allowedMiniApps = sanitizeDispatchMiniAppIds(request.miniApps)
        const token = generateDispatchToken()
        const id = `tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        const entry: StoredDispatchToken = {
          id,
          label,
          kind: 'named',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: Date.now(),
          allowedTargets: targets,
          ...(allowedMiniApps !== undefined ? { allowedMiniApps } : {})
        }
        persist({ ...cfg, tokens: [...cfg.tokens, entry] })
        return {
          ...stateView(),
          issuedToken: { id, label, token }
        }
      }
      case 'setTokenMiniAppScope': {
        const tokenId = typeof request.tokenId === 'string' ? request.tokenId.trim() : ''
        const cfg = config()
        const index = cfg.tokens.findIndex((t) => t.id === tokenId && t.revokedAtMs === undefined)
        if (index >= 0) {
          const nextScope = sanitizeDispatchMiniAppIds(request.miniApps)
          const prev = cfg.tokens[index]!
          const { allowedMiniApps: _removed, ...rest } = prev
          cfg.tokens[index] = nextScope !== undefined ? { ...rest, allowedMiniApps: nextScope } : rest
          persist({ ...cfg, tokens: [...cfg.tokens] })
        }
        return stateView()
      }
      case 'revokeToken': {
        const tokenId = typeof request.tokenId === 'string' ? request.tokenId.trim() : ''
        const cfg = config()
        if (tokenId === 'env') {
          if (active?.envTokenHash) {
            const revokedEnvHash = active.envTokenHash
            active.envTokenHash = undefined
            active.server.abortToken(revokedEnvHash)
            approvals?.cancelForToken('env')
            miniAppService?.cancelForToken('env', revokedEnvHash)
          }
          return stateView()
        }
        const index = cfg.tokens.findIndex((t) => t.id === tokenId)
        if (index >= 0 && cfg.tokens[index]!.revokedAtMs === undefined) {
          const revokedHash = cfg.tokens[index]!.tokenSha256
          cfg.tokens[index] = { ...cfg.tokens[index]!, revokedAtMs: Date.now() }
          persist({ ...cfg, tokens: [...cfg.tokens] })
          active?.server.abortToken(revokedHash)
          approvals?.cancelForToken(tokenId)
          miniAppService?.cancelForToken(tokenId, revokedHash)
          if (cfg.tokens[index]!.kind === 'default') sessionToken = undefined
        }
        return stateView()
      }
      case 'listAuditLog':
        return { ...stateView(), auditLog: getAuditLog().list(50) }
      case 'clearAuditLog':
        getAuditLog().clear()
        return { ...stateView(), auditLog: [] }
      case 'listPendingDecisions':
        return { ...stateView(), decisions: getApprovals().list() }
      case 'decideApproval': {
        const decisionId = typeof request.decisionId === 'string' ? request.decisionId : ''
        const optionId = typeof request.optionId === 'string' ? request.optionId : ''
        const decisionResult = await getApprovals().decide(decisionId, optionId)
        return { ...stateView(), decisionResult }
      }
      case 'listMiniApps':
        return { ...stateView(), miniApps: getMiniAppService().listApps() }
      case 'approveMiniApp': {
        const appId = typeof request.appId === 'string' ? request.appId.trim().toLowerCase() : ''
        const digest = typeof request.digest === 'string' ? request.digest.trim() : undefined
        const miniAppDecisionResult = getMiniAppService().approveFromSettings(appId, digest)
        return { ...stateView(), miniApps: getMiniAppService().listApps(), miniAppDecisionResult }
      }
      case 'rejectMiniApp': {
        const appId = typeof request.appId === 'string' ? request.appId.trim().toLowerCase() : ''
        const miniAppDecisionResult = getMiniAppService().rejectFromSettings(appId)
        return { ...stateView(), miniApps: getMiniAppService().listApps(), miniAppDecisionResult }
      }
      case 'revokeMiniApp': {
        const appId = typeof request.appId === 'string' ? request.appId.trim().toLowerCase() : ''
        getMiniAppService().revoke(appId)
        return { ...stateView(), miniApps: getMiniAppService().listApps() }
      }
      case 'deleteMiniApp': {
        const appId = typeof request.appId === 'string' ? request.appId.trim().toLowerCase() : ''
        getMiniAppService().delete(appId)
        return { ...stateView(), miniApps: getMiniAppService().listApps() }
      }
      case 'listPendingMiniAppDecisions':
        return { ...stateView(), miniAppDecisions: getMiniAppService().listPendingDecisions() }
      case 'decideMiniAppApproval': {
        const decisionId = typeof request.decisionId === 'string' ? request.decisionId : ''
        const optionId = typeof request.optionId === 'string' ? request.optionId : ''
        const miniAppDecisionResult = await getMiniAppService().decideApproval(decisionId, optionId)
        return { ...stateView(), miniAppDecisionResult }
      }
      case 'purgeMiniApps':
        getMiniAppService().purge()
        return { ...stateView(), miniApps: [] }
      case 'revealToken': {
        if (active?.envTokenHash) return stateView({ includeToken: false })
        return stateView({ includeToken: isDefaultTokenRevealable(config()) })
      }
      case 'rotateToken': {
        const cfg = config()
        const now = Date.now()
        // Retire the outgoing default credential under a unique historical id so callers get 401 token_revoked
        // while the replacement 'default' slot stays unpoisoned on the running server.
        const retained = cfg.tokens
          .filter((t) => !(t.id === 'default' && t.revokedAtMs === undefined))
          .map((t) =>
            t.kind === 'default' && t.revokedAtMs === undefined
              ? { ...t, id: `default_${randomUUID().replace(/-/g, '').slice(0, 12)}`, revokedAtMs: now }
              : t
          )
        const outgoingDefault = cfg.tokens.find((t) => t.id === 'default' && t.revokedAtMs === undefined)
        // Explicit UI token rotation supersedes a running headless connector's env token in place.
        if (active?.envTokenHash) {
          const previousEnvHash = active.envTokenHash
          active.envTokenHash = undefined
          active.server.abortToken(previousEnvHash)
          approvals?.cancelForToken('env')
          miniAppService?.cancelForToken('env', previousEnvHash)
        }
        // Abort only the outgoing credential hash, never the recycled 'default' slot id.
        if (outgoingDefault) {
          active?.server.abortToken(outgoingDefault.tokenSha256)
          miniAppService?.cancelForToken('default', outgoingDefault.tokenSha256)
        }
        approvals?.cancelForToken('default')
        const token = generateDispatchToken()
        const entry: StoredDispatchToken = {
          id: 'default',
          label: 'Default',
          kind: 'default',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: now,
          allowedTargets: [...cfg.allowedTargets]
        }
        persist({
          ...cfg,
          tokens: [entry, ...retained]
        })
        sessionToken = token
        return stateView({ includeToken: true })
      }
      case 'setTunnelMode': {
        const mode = request.mode
        if (mode !== 'off' && mode !== 'quick' && mode !== 'named' && mode !== 'tailscale') {
          return withTailscaleStatus({ error: 'Invalid tunnel mode.' })
        }
        if (mode === 'quick' && !config().publicTunnelOptIn) {
          const approved = await confirmQuickTunnelOptIn(win)
          if (!approved) {
            return withTailscaleStatus()
          }
        }
        if (pendingStart || (active && active.tunnelMode !== mode)) {
          await stopDispatchConnector()
        }
        persist({
          ...config(),
          tunnelMode: mode,
          publicTunnelOptIn: mode === 'quick',
          legacyQuickTunnelNotice: false
        })
        return withTailscaleStatus()
      }
      case 'dismissLegacyTunnelNotice': {
        const cfg = config()
        if (cfg.legacyQuickTunnelNotice) {
          persist({ ...cfg, legacyQuickTunnelNotice: false })
        }
        return stateView()
      }
      case 'setNamedTunnelConfig': {
        let publicUrl: string
        try {
          publicUrl = normalizeNamedTunnelPublicUrl(request.publicUrl)
        } catch (err) {
          return stateView({ error: err instanceof Error ? err.message : String(err) })
        }
        const prev = config()
        let tokenChanged = false
        if (typeof request.tunnelToken === 'string' && request.tunnelToken.trim()) {
          let cleanToken: string
          try {
            cleanToken = normalizeCloudflaredTunnelToken(request.tunnelToken)
          } catch (err) {
            return stateView({ error: err instanceof Error ? err.message : String(err) })
          }
          try {
            await setVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY, cleanToken)
          } catch (err) {
            return stateView({ error: err instanceof Error ? err.message : String(err) })
          }
          hasVaultTunnelToken = true
          vaultTunnelTokenLoaded = true
          tokenChanged = true
        } else if (request.clearToken) {
          await deleteVaultSecret(DISPATCH_CLOUDFLARED_TOKEN_VAULT_KEY)
          hasVaultTunnelToken = false
          vaultTunnelTokenLoaded = true
          tokenChanged = true
        }
        const persistent = typeof request.persistent === 'boolean' ? request.persistent : prev.namedTunnel.persistent
        const namedConfigChanged =
          tokenChanged || publicUrl !== prev.namedTunnel.publicUrl || persistent !== prev.namedTunnel.persistent
        if (
          namedConfigChanged &&
          ((active && active.tunnelMode === 'named') || (pendingStart && prev.tunnelMode === 'named'))
        ) {
          await stopDispatchConnector()
        }
        persist({
          ...config(),
          namedTunnel: { publicUrl, persistent }
        })
        return stateView()
      }
      case 'setCloudflareAccess': {
        let nextAccess: StoredDispatchMcpConfig['cloudflareAccess']
        try {
          nextAccess = request.enabled
            ? normalizeCloudflareAccessConfig({
                enabled: true,
                teamDomain: request.teamDomain,
                audience: request.audience
              })
            : { ...config().cloudflareAccess, enabled: false }
        } catch (err) {
          return stateView({ error: err instanceof Error ? err.message : String(err) })
        }
        persist({
          ...config(),
          cloudflareAccess: nextAccess
        })
        return stateView()
      }
      case 'setTailscaleConfig': {
        const prev = config()
        if (request.serveHttps !== undefined && typeof request.serveHttps !== 'boolean') {
          return withTailscaleStatus({
            error: nativeDisplayCopy(
              'tailscale serve HTTPS 开关必须是布尔值。',
              'tailscale serve HTTPS toggle must be a boolean.'
            )
          })
        }
        if (request.httpsPort !== undefined && !isValidTailscalePort(request.httpsPort)) {
          return withTailscaleStatus({
            error: nativeDisplayCopy(
              'Tailscale HTTPS 端口必须是 1–65535 之间的整数。',
              'Tailscale HTTPS port must be an integer between 1 and 65535.'
            )
          })
        }
        const serveHttps = request.serveHttps ?? prev.tailscale.serveHttps
        const httpsPort = request.httpsPort ?? prev.tailscale.httpsPort
        const changed = serveHttps !== prev.tailscale.serveHttps || httpsPort !== prev.tailscale.httpsPort
        if (
          changed &&
          ((active && active.tunnelMode === 'tailscale') || (pendingStart && prev.tunnelMode === 'tailscale'))
        ) {
          await stopDispatchConnector()
        }
        persist({
          ...config(),
          tailscale: { serveHttps, httpsPort }
        })
        return withTailscaleStatus()
      }
      case 'refreshTailscaleStatus':
        return withTailscaleStatus()
      case 'start': {
        if (pendingStart && pendingStart.generation === stopGeneration && pendingStart.promise) return pendingStart.promise
        return launchConnectorStart(win)
      }
      case 'stop': {
        await stopDispatchConnector()
        return withTailscaleStatus()
      }
      default:
        throw new Error('Unknown dispatch connector operation')
    }
  })
}

/** Test hooks */
export function setDispatchTunnelEnabled(enabled: boolean): void {
  tunnelEnabled = enabled
}

export function setDispatchIdleTimeoutMs(ms: number): void {
  idleTimeoutMs = ms
}

export function setDispatchApprovalTimeoutMs(ms: number): void {
  approvalTimeoutMs = Math.max(1, ms)
  if (approvals) {
    approvals.cancelAll()
    approvals = undefined
  }
  if (miniAppService) {
    miniAppService.stopAll()
    miniAppService = undefined
  }
}

export function setDispatchTailscaleDepsForTests(deps: {
  detect?: TailscaleDetectDeps
  serve?: TailscaleServeDeps
}): void {
  tailscaleDetectDepsOverride = deps.detect
  tailscaleServeDepsOverride = deps.serve
}

export function resetDispatchMcpForTests(): void {
  stopGeneration += 1
  pendingStart?.abortController.abort()
  stopCloudflaredTunnel(pendingStart?.tunnel)
  void pendingStart?.server?.close().catch(() => undefined)
  pendingStart = undefined
  cachedConfig = undefined
  sessionToken = undefined
  lastRuntimeError = undefined
  approvals?.cancelAll()
  approvals = undefined
  miniAppService?.stopAll()
  miniAppService = undefined
  auditLog = undefined
  clearDispatchRuntimeState()
  resetLiveRunsIpcForTests()
  hasVaultTunnelToken = false
  vaultTunnelTokenLoaded = false
  accessVerifier = undefined
  accessVerifierKey = ''
  tailscaleServeQueue = Promise.resolve()
  tailscaleRecoveryPromise = undefined
  tailscaleDetectDepsOverride = undefined
  tailscaleServeDepsOverride = undefined
  lastUsedPersistedAt.clear()
}
