import type { MiniAppApprovalDecisionView, MiniAppDecideResult, MiniAppView } from './miniApps'

export const DISPATCH_MCP_CHANNEL = 'botark:dispatch-mcp'
export const DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL = 'botark:dispatch-mcp:decisions-changed'
/** Renderer -> main: live bot-request / room-turn lifecycle events for the Active Runs Registry (#219 Phase 3). */
export const DISPATCH_MCP_RUN_EVENT_CHANNEL = 'botark:dispatch-mcp:run-event'
/** Main -> renderer: request/response bridge for room listings, room messages, and stop_run. */
export const DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL = 'botark:dispatch-mcp:runtime-request'
export const DISPATCH_MCP_RUNTIME_RESULT_CHANNEL = 'botark:dispatch-mcp:runtime-result'
/** Local desktop Live Runs panel (primary window main frame only; not gated by external Dispatch tokens). */
export const DISPATCH_RUNS_LIST_CHANNEL = 'dispatch:runs:list'
export const DISPATCH_RUNS_STOP_CHANNEL = 'dispatch:runs:stop'
/** Main -> renderer push carrying a fresh `DesktopLiveRunsSnapshot` whenever the Active Runs Registry changes. */
export const DISPATCH_RUNS_CHANGED_CHANNEL = 'dispatch:runs:changed'

export const DISPATCH_DOT_INSTRUCTION =
  'When I ask you to delegate to a BotArk agent or collaboration room, call delegate_task with only the current task content.'

/** Upper bound for any single id component inside a Dispatch target (accountId, agentId). */
export const DISPATCH_TARGET_ID_MAX_CHARS = 256
/** Upper bound for a local collaboration room id used as a Dispatch target. */
export const DISPATCH_ROOM_ID_MAX_CHARS = 128
/** Upper bound for an explicitly allowlisted Meta Muse conversation id (`sessionId`). */
export const DISPATCH_SESSION_ID_MAX_CHARS = 256
/**
 * Maximum length of a canonical Dispatch target id (`session:meta-muse:<accountId>:<sessionId>`),
 * derived from the sanitizer limits so target resolution never rejects a valid allowlisted id.
 */
export const DISPATCH_CANONICAL_TARGET_ID_MAX_CHARS =
  'session:meta-muse:'.length + DISPATCH_TARGET_ID_MAX_CHARS + 1 + DISPATCH_SESSION_ID_MAX_CHARS
/** Upper bound on Meta Muse conversations listed per account in the Settings continuation picker. */
export const DISPATCH_MUSE_SESSIONS_MAX_LIST = 100

export type DispatchTargetKind = 'bot' | 'room' | 'session'

/**
 * How a delegated `delegate_task` reaches its target:
 * - `fresh`: a brand-new isolated session / stateless completion per task (default for every bot target)
 * - `continue`: appends only the new task text to one explicitly allowlisted existing Meta Muse conversation
 */
export type DispatchTargetMode = 'fresh' | 'continue'

/**
 * Bot platforms eligible as direct Dispatch MCP delegation targets (#376).
 * Every entry has an existing fresh, isolated single-task send path in the main process
 * with fail-closed per-account proxy resolution:
 * - `grok`: fresh `StartFreshGrokBotConversation` per delegated task
 * - `gemini` / `qwen` / `doubao`: stateless, history-free, tool-free `isolated*Complete`
 * - `meta-muse`: brand-new Muse `session.start` per delegated task (no prior session id,
 *   no BotArk/Muse history reads, Sentinel approvals fail closed). Continuing an existing Muse
 *   conversation requires a separate, explicitly picked `{ kind: 'session' }` target.
 */
export const DISPATCH_DELEGATABLE_BOT_PLATFORMS = ['grok', 'gemini', 'qwen', 'doubao', 'meta-muse'] as const
export type DispatchDelegatableBotPlatform = (typeof DISPATCH_DELEGATABLE_BOT_PLATFORMS)[number]

/**
 * Platforms that must never run inside an externally delegated room turn (#376):
 * - `fo` (Fo by Wajo) places real-world phone calls, sends email, and makes bookings.
 * - `gemini-web` drives an interactive embedded Google web session with web tools.
 */
export const DISPATCH_EXCLUDED_ROOM_MEMBER_PLATFORMS: readonly string[] = ['fo', 'gemini-web'] as const

export function isDispatchDelegatableBotPlatform(value: unknown): value is DispatchDelegatableBotPlatform {
  return typeof value === 'string' && (DISPATCH_DELEGATABLE_BOT_PLATFORMS as readonly string[]).includes(value)
}

/**
 * A local collaboration room may be allowlisted and delegated to only when it has at least one
 * bot member and no member belongs to an excluded platform (`fo`, `gemini-web`).
 */
export function isRoomEligibleDispatchTarget(room: {
  members: readonly { platformId?: string; platform?: string }[]
}): boolean {
  if (room.members.length === 0) return false
  return room.members.every(
    (member) => !DISPATCH_EXCLUDED_ROOM_MEMBER_PLATFORMS.includes(member.platformId ?? member.platform ?? '')
  )
}

export interface DispatchBotTarget {
  /** Discriminant; omitted on legacy persisted Grok entries (always means `'bot'`). */
  kind?: 'bot'
  /** Bot platform; omitted on legacy persisted Grok entries (always means `'grok'`). */
  platformId?: DispatchDelegatableBotPlatform
  accountId: string
  /** Grok agent id. Required for `grok`; omitted for account-scoped platforms (`gemini`, `qwen`, `doubao`, `meta-muse`). */
  agentId?: string
}

export interface DispatchRoomTarget {
  kind: 'room'
  roomId: string
}

/**
 * Explicit per-conversation opt-in (#376 follow-up): lets authorized external agents append new
 * tasks to one specific existing Meta Muse conversation. Never synthesized from a `bot` target
 * or on upgrade — the user must pick each conversation individually in Settings.
 */
export interface DispatchMuseSessionTarget {
  kind: 'session'
  platformId: 'meta-muse'
  accountId: string
  sessionId: string
}

/**
 * A single allowlisted delegation target. Legacy Grok-only configs persist `{ accountId, agentId }`
 * and keep working unchanged; non-Grok bots, rooms, and continuable Muse conversations use explicit
 * `kind`/`platformId` discriminants.
 */
export type DispatchAgentTarget = DispatchBotTarget | DispatchRoomTarget | DispatchMuseSessionTarget

export function isDispatchRoomTarget(target: DispatchAgentTarget): target is DispatchRoomTarget {
  return target.kind === 'room'
}

export function isDispatchSessionTarget(target: DispatchAgentTarget): target is DispatchMuseSessionTarget {
  return target.kind === 'session'
}

export function isDispatchBotTarget(target: DispatchAgentTarget): target is DispatchBotTarget {
  return target.kind !== 'room' && target.kind !== 'session'
}

export function dispatchBotPlatform(target: DispatchBotTarget): DispatchDelegatableBotPlatform {
  return target.platformId ?? 'grok'
}

/**
 * Canonical, collision-free MCP `agent_id` for an allowlisted target:
 * - Grok bot: `${accountId}:${agentId}` (unchanged legacy form)
 * - Account-scoped bot (`gemini`, `qwen`, `doubao`, `meta-muse`): `bot:${platformId}:${accountId}`
 * - Collaboration room: `room:${roomId}`
 * - Continuable Meta Muse conversation: `session:meta-muse:${accountId}:${sessionId}`
 */
export function canonicalDispatchTargetId(target: DispatchAgentTarget): string {
  if (isDispatchRoomTarget(target)) return `room:${target.roomId.trim()}`
  if (isDispatchSessionTarget(target)) {
    return `session:meta-muse:${target.accountId.trim()}:${target.sessionId.trim()}`
  }
  const platform = dispatchBotPlatform(target)
  if (platform === 'grok') return `${target.accountId.trim()}:${(target.agentId ?? '').trim()}`
  return `bot:${platform}:${target.accountId.trim()}`
}

export interface DispatchGrokAgentOption {
  accountId: string
  agentId: string
  /** Canonical MCP `agent_id` exposed by `list_agents`. */
  id: string
  name: string
  description: string
  accountLabel: string
}

/**
 * Allowlist-picker entry for any delegatable target (Grok bot, stateless API bot, Meta Muse account,
 * continuable Meta Muse conversation, or local room).
 */
export interface DispatchTargetOption {
  /** Canonical MCP `agent_id` exposed by `list_agents`. */
  id: string
  kind: DispatchTargetKind
  /** `'grok' | 'gemini' | 'qwen' | 'doubao' | 'meta-muse'` for bots/sessions; `'room'` for collaboration rooms. */
  platformId: string
  name: string
  description: string
  accountLabel: string
  target: DispatchAgentTarget
  /** `'fresh'` for isolated bot targets; `'continue'` for explicitly allowlisted Muse conversations. */
  mode?: DispatchTargetMode
  /** Last-updated timestamp (ms) of a continuable Muse conversation, when known. */
  sessionUpdatedAtMs?: number
  memberCount?: number
  roomMode?: 'manual' | 'auto'
}

/** Main-process-internal Meta Muse conversation row returned by `sessions.list` for the continuation picker. */
export interface DispatchMuseSessionSnapshot {
  sessionId: string
  title: string
  updatedAtMs?: number
}

export type DispatchOperationCategory = 'read' | 'send' | 'manage' | 'tools' | 'file' | 'credentials' | 'payment'

export const DISPATCH_OPERATION_CATEGORIES: readonly DispatchOperationCategory[] = [
  'read',
  'send',
  'manage',
  'tools',
  'file',
  'credentials',
  'payment'
] as const

export type DispatchPolicyMode = 'allow' | 'ask' | 'deny'

export type DispatchCategoryPolicies = Record<DispatchOperationCategory, DispatchPolicyMode>

/**
 * Safe defaults for external AI callers (#219, #298):
 * - `read`: allow (still strictly scoped to each token's allowlist)
 * - `send`: ask (human confirmation via Decision Inbox before delegating)
 * - `manage`: deny (Step 3 management APIs stay off until explicitly enabled)
 * - `tools`: ask (mini app submissions & calls require user approval unless explicitly allowed)
 * - `file`: deny
 * - `credentials` / `payment`: hard-denied, never exposed to external AI callers
 */
export const DEFAULT_DISPATCH_CATEGORY_POLICIES: DispatchCategoryPolicies = {
  read: 'allow',
  send: 'ask',
  manage: 'deny',
  tools: 'ask',
  file: 'deny',
  credentials: 'deny',
  payment: 'deny'
}

export type DispatchTokenKind = 'default' | 'named' | 'env'

export type DispatchTunnelMode = 'off' | 'quick' | 'named' | 'tailscale'

export interface DispatchNamedTunnelConfigView {
  /** Configured HTTPS origin (e.g. `https://mcp.example.com`); never contains credentials. */
  publicUrl: string
  hasToken: boolean
  persistent: boolean
}

export interface DispatchCloudflareAccessView {
  enabled: boolean
  teamDomain: string
  audience: string
}

export type DispatchTailscaleBackendState =
  | 'running'
  | 'needs_login'
  | 'stopped'
  | 'not_installed'
  | 'unavailable'

export interface DispatchTailscaleConfigView {
  /** Explicit opt-in to `tailscale serve` HTTPS on the tailnet (requires the Tailscale CLI). */
  serveHttps: boolean
  /** Tailnet HTTPS port for `tailscale serve` (default 443). */
  httpsPort: number
}

export interface DispatchTailscaleStatusView {
  /** True when a local `tailscale` CLI binary was found. */
  cliInstalled: boolean
  /** Normalized Tailscale daemon / interface state. */
  backendState: DispatchTailscaleBackendState
  /** Sanitized raw `BackendState` string from `tailscale status --json` (diagnostics only). */
  rawBackendState?: string
  /** Local Tailscale IPv4 in `100.64.0.0/10` discovered via `os.networkInterfaces()`. */
  tailscaleIpv4?: string
  /** MagicDNS hostname (`*.ts.net`) reported by the Tailscale CLI, trailing dot stripped. */
  dnsName?: string
  /** True when a `100.64.0.0/10` interface exists and Tailscale is not logged out or stopped. */
  canBind: boolean
  /** True when `tailscale serve` HTTPS can be configured (CLI installed, Running, MagicDNS name, IPv4 present). */
  serveAvailable: boolean
}

export interface DispatchTokenView {
  id: string
  label: string
  kind: DispatchTokenKind
  createdAtMs: number
  allowedTargets: DispatchAgentTarget[]
  /** Optional per-token mini-app allowlist. Omitted = inherit all approved mini apps; `[]` = none. */
  allowedMiniApps?: string[]
  revokedAtMs?: number
  lastUsedAtMs?: number
  /** True only when the legacy default token is still held in this process's memory. */
  sessionRevealable?: boolean
}

export type DispatchAuditDecision = 'allow' | 'approved' | 'denied' | 'timeout' | 'revoked' | 'out_of_scope'
export type DispatchAuditOutcome = 'ok' | 'error' | 'pending'

export interface DispatchAuditEntry {
  id: string
  timestampMs: number
  tokenId: string
  tokenLabel: string
  /** Verified Cloudflare Access email/sub when Access is enabled; raw JWTs are never stored. */
  accessIdentity?: string
  clientAddress: string
  tool: string
  category: DispatchOperationCategory
  target?: string
  /** Distinguishes fresh isolated delegations from continuable-conversation delegations. */
  targetMode?: DispatchTargetMode
  /** Truncated and secret-redacted summary; raw tokens and full message bodies are never stored. */
  summary?: string
  decision: DispatchAuditDecision
  outcome: DispatchAuditOutcome
  errorCategory?: string
}

export interface DispatchApprovalDecisionView {
  id: string
  tokenId: string
  tokenLabel: string
  clientAddress: string
  tool: string
  category: DispatchOperationCategory
  target?: string
  agentName?: string
  accountLabel?: string
  summary: string
  createdAtMs: number
  expiresAtMs: number
  status: 'pending'
}

export interface DispatchDecideResult {
  ok: boolean
  optionId?: string
  alreadyResolved?: boolean
  code?: 'invalid_option' | 'unknown_decision' | 'already_resolved' | 'decision_expired'
  message?: string
}

export interface DispatchMcpConfigView {
  allowedTargets: DispatchAgentTarget[]
  /** Backward-compatible mirror of `categoryPolicies.send === 'ask'`. */
  confirmEachTask: boolean
  categoryPolicies: DispatchCategoryPolicies
  hasToken: boolean
  tokenCreatedAtMs?: number
  tokens: DispatchTokenView[]
  tunnelMode?: DispatchTunnelMode
  /** True only after the user explicitly opted in to exposing the connector via a public Cloudflare quick tunnel. */
  publicTunnelOptIn?: boolean
  /** True when an older config's implicit quick-tunnel default was migrated to local-only on load. */
  legacyQuickTunnelNotice?: boolean
  namedTunnel?: DispatchNamedTunnelConfigView
  cloudflareAccess?: DispatchCloudflareAccessView
  tailscale?: DispatchTailscaleConfigView
}

export interface DispatchMcpRuntimeView {
  running: boolean
  /** Active MCP endpoint (Cloudflare HTTPS URL, tailnet URL, or loopback URL) when running. */
  mcpUrl?: string
  /** Configured named-tunnel or Tailscale HTTPS MCP URL shown for copying before the connector is started. */
  configuredMcpUrl?: string
  tunnelMode?: DispatchTunnelMode
  /** Loopback URL, kept in main-process diagnostics only when needed. */
  expiresAt?: number
  error?: string
}

export interface DispatchMcpStateView {
  config: DispatchMcpConfigView
  runtime: DispatchMcpRuntimeView
  /** Populated on `listAgents` for the allowlist picker in Settings (bots and collaboration rooms). */
  agents?: DispatchTargetOption[]
  /** Present only when the current process generated or revealed the default session token. */
  token?: string
  /** Identifies which token entry `token` belongs to (currently `default`). */
  tokenId?: string
  /** Copy-once plaintext for a newly issued named token; never persisted or returned again. */
  issuedToken?: { id: string; label: string; token: string }
  auditLog?: DispatchAuditEntry[]
  decisions?: DispatchApprovalDecisionView[]
  decisionResult?: DispatchDecideResult
  miniApps?: MiniAppView[]
  miniAppDecisions?: MiniAppApprovalDecisionView[]
  miniAppDecisionResult?: MiniAppDecideResult
  /** Local Tailscale detection snapshot for Settings → Cross-platform dispatch. */
  tailscaleStatus?: DispatchTailscaleStatusView
}

export type DispatchMcpRequest =
  | { op: 'getState' }
  | { op: 'listAgents' }
  | { op: 'setAllowlist'; targets: DispatchAgentTarget[] }
  | { op: 'setConfirmEachTask'; enabled: boolean }
  | { op: 'setCategoryPolicy'; category: DispatchOperationCategory; policy: DispatchPolicyMode }
  | { op: 'issueToken'; label: string; targets: DispatchAgentTarget[]; miniApps?: string[] }
  | { op: 'setTokenMiniAppScope'; tokenId: string; miniApps?: string[] }
  | { op: 'revokeToken'; tokenId: string }
  | { op: 'revealToken' }
  | { op: 'rotateToken' }
  | { op: 'listAuditLog' }
  | { op: 'clearAuditLog' }
  | { op: 'listPendingDecisions' }
  | { op: 'decideApproval'; decisionId: string; optionId: string }
  | { op: 'listMiniApps' }
  | { op: 'approveMiniApp'; appId: string; digest?: string }
  | { op: 'rejectMiniApp'; appId: string }
  | { op: 'revokeMiniApp'; appId: string }
  | { op: 'deleteMiniApp'; appId: string }
  | { op: 'listPendingMiniAppDecisions' }
  | { op: 'decideMiniAppApproval'; decisionId: string; optionId: string }
  | { op: 'purgeMiniApps' }
  | { op: 'setTunnelMode'; mode: DispatchTunnelMode }
  | { op: 'dismissLegacyTunnelNotice' }
  | { op: 'setNamedTunnelConfig'; publicUrl: string; tunnelToken?: string; clearToken?: boolean; persistent?: boolean }
  | { op: 'setCloudflareAccess'; enabled: boolean; teamDomain: string; audience: string }
  | { op: 'setTailscaleConfig'; serveHttps?: boolean; httpsPort?: number }
  | { op: 'refreshTailscaleStatus' }
  | { op: 'start' }
  | { op: 'stop' }

export interface DispatchMcpBridge {
  request(request: DispatchMcpRequest): Promise<DispatchMcpStateView>
  onDecisionsChanged?(listener: () => void): () => void
}

/* -------------------------------------------------------------------------- */
/* Phase 3 (#219): live runs registry, room inspection & stop_run             */
/* -------------------------------------------------------------------------- */

/** Upper bound on rooms returned by `list_rooms`. */
export const DISPATCH_ROOMS_MAX_LIST = 200
/** Upper bound on Meta Muse accounts returned by `list_muse_accounts`. */
export const DISPATCH_MUSE_ACCOUNTS_MAX_LIST = 64
/** Raw room-message window the renderer sends so main can filter excluded rows and still fill a page. */
export const DISPATCH_ROOM_SCAN_LIMIT = 400

export type DispatchActiveRunKind = 'bot' | 'room'

export type DispatchActiveRunPhase =
  | 'queued'
  | 'connecting'
  | 'streaming'
  | 'waiting_tool'
  | 'waiting_approval'
  | 'retrying'

export const DISPATCH_ACTIVE_RUN_PHASES: readonly DispatchActiveRunPhase[] = [
  'queued',
  'connecting',
  'streaming',
  'waiting_tool',
  'waiting_approval',
  'retrying'
] as const

/**
 * Renderer -> main lifecycle payload for an in-flight bot request or room turn.
 * `accountId`, `agentId`, and `sessionId` are main-process-only correlation fields
 * used for scope evaluation and are never returned by any Dispatch MCP tool.
 */
export interface DispatchActiveRunEventInput {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  accountId?: string
  agentId?: string
  roomId?: string
  sessionId?: string
  phase: DispatchActiveRunPhase
  startedAt?: number
  /** Short non-sensitive status label (phase or tool name) — never prompt text or message content. */
  lastSummary?: string
}

export type DispatchRunLifecycleEvent =
  | { op: 'upsert'; run: DispatchActiveRunEventInput }
  | { op: 'end'; runId: string }

/** Public, whitelisted room member projection returned by `list_rooms`. */
export interface DispatchRoomMemberView {
  botId: string
  name: string
  platformId: string
  online: boolean
}

/** Public, whitelisted room projection returned by `list_rooms`. */
export interface DispatchRoomView {
  roomId: string
  name: string
  mode: 'manual' | 'auto'
  memberCount: number
  members: DispatchRoomMemberView[]
  messageCount: number
  lastActivityAt?: number
  activeRunId?: string
}

export type DispatchRoomMessageRole = 'user' | 'assistant' | 'member'

/** Public, whitelisted room message projection returned by `get_room_messages`. */
export interface DispatchRoomMessageView {
  id: string
  author: string
  role: DispatchRoomMessageRole
  createdAt?: number
  text: string
}

/**
 * Internal renderer -> main room snapshot. `members[].accountId` / `agentId` exist solely so the
 * main process can evaluate token scope and are stripped before any MCP response is built.
 */
export interface DispatchRoomSnapshotMember extends DispatchRoomMemberView {
  accountId: string
  agentId?: string
}

export interface DispatchRoomSnapshot {
  roomId: string
  name: string
  mode: 'manual' | 'auto'
  members: DispatchRoomSnapshotMember[]
  messageCount: number
  lastActivityAt?: number
}

/** Internal renderer -> main message snapshot; main re-applies every exclusion and redaction rule. */
export interface DispatchRoomMessageSnapshot {
  id: string
  author: string
  authorBotId?: string
  role: DispatchRoomMessageRole
  createdAt?: number
  text: string
  notice?: boolean
  localOnly?: boolean
  hasMedia?: boolean
}

export interface DispatchRoomMessagesSnapshot {
  roomId: string
  messages: DispatchRoomMessageSnapshot[]
  hasMore: boolean
}

/**
 * Renderer-side outcome of a delegated room task (`run_room_task`).
 * `messages` holds only raw rows appended after the delegated post; main re-applies every
 * exclusion, redaction, and size cap before returning text to the external caller.
 */
export interface DispatchRoomTaskResult {
  roomId: string
  roomName: string
  messages: DispatchRoomMessageSnapshot[]
  /** True when the room loop paused on a round/relay/stall guard before finishing. */
  paused?: boolean
}

/**
 * Whitelisted Meta Muse account row reported by the desktop renderer for the Dispatch target
 * catalog (#376). Carries only the local account id and a display label — never cookies,
 * tokens, session ids, or chat content.
 */
export interface DispatchMuseAccountSnapshot {
  accountId: string
  label: string
}

export type DispatchRendererRuntimeRequest =
  | { op: 'list_rooms' }
  | { op: 'list_muse_accounts' }
  | { op: 'get_room_messages'; roomId: string; limit: number; before?: string }
  | { op: 'stop_run'; runId: string; kind: DispatchActiveRunKind; roomId?: string; botId?: string }
  | { op: 'run_room_task'; roomId: string; task: string; runTag: string }

export type DispatchRendererRuntimeResponse =
  | { op: 'list_rooms'; ok: true; rooms: DispatchRoomSnapshot[] }
  | { op: 'list_muse_accounts'; ok: true; accounts: DispatchMuseAccountSnapshot[] }
  | { op: 'get_room_messages'; ok: true; page: DispatchRoomMessagesSnapshot | null }
  | { op: 'stop_run'; ok: true; stopped: boolean }
  | { op: 'run_room_task'; ok: true; result: DispatchRoomTaskResult }
  | { op: DispatchRendererRuntimeRequest['op']; ok: false; error: string; message: string }

export interface DispatchRuntimeBridge {
  pushRunEvent(event: DispatchRunLifecycleEvent): void
  onRequest(
    listener: (
      request: DispatchRendererRuntimeRequest
    ) => Promise<DispatchRendererRuntimeResponse> | DispatchRendererRuntimeResponse
  ): () => void
}

/* -------------------------------------------------------------------------- */
/* Desktop Live Runs overview panel (local IPC over the Active Runs Registry) */
/* -------------------------------------------------------------------------- */

/**
 * Whitelisted live-run row for the local desktop Live Runs panel. Mirrors `ActiveRunView`
 * minus internal correlation fields (`accountId`, `agentId`, `sessionId`, owner ids); the
 * renderer computes ticking `elapsedMs` / `stuck` from `startedAt` / `lastActivityAt`.
 */
export interface DesktopLiveRunView {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  botName: string
  platformId: string
  roomId?: string
  phase: DispatchActiveRunPhase
  startedAt: number
  lastActivityAt: number
  stuck: boolean
  lastSummary: string
}

export interface DesktopLiveRunsSnapshot {
  runs: DesktopLiveRunView[]
  stuckThresholdMs: number
  /** Main-process clock reading when the snapshot was produced. */
  now: number
}

export type DesktopLiveRunStopCode = 'invalid_run_id' | 'not_found' | 'unavailable'

export interface DesktopLiveRunStopResult {
  ok: boolean
  stopped: boolean
  code?: DesktopLiveRunStopCode
  message?: string
}

export interface DispatchRunsBridge {
  list(): Promise<DesktopLiveRunsSnapshot>
  stop(runId: string): Promise<DesktopLiveRunStopResult>
  onChanged(listener: (snapshot: DesktopLiveRunsSnapshot) => void): () => void
}
