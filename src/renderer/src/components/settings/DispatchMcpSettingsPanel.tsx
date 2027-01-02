import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, Code2, Copy, Eye, EyeOff, Globe, KeyRound, Lock, Plus, Power, RefreshCw, RotateCw, ScrollText, ShieldCheck, Trash2, X } from 'lucide-react'
import {
  canonicalDispatchTargetId,
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  DISPATCH_DOT_INSTRUCTION,
  DISPATCH_OPERATION_CATEGORIES,
  isDispatchSessionTarget,
  isRoomEligibleDispatchTarget,
  type DispatchAgentTarget,
  type DispatchAuditDecision,
  type DispatchAuditEntry,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchOperationCategory,
  type DispatchPolicyMode,
  type DispatchTargetOption,
  type DispatchTokenView,
  type DispatchTunnelMode
} from '@shared/dispatchMcp'
import { PLATFORMS } from '@adapters/platforms'
import { escapeMiniAppDisplayText, type MiniAppStatus, type MiniAppView } from '@shared/miniApps'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl'
import { StatusBadge } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useT, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'

type CopyTarget = 'url' | 'tailscale-url' | 'token' | 'issued-token' | 'instruction'

const HARD_DENIED_CATEGORIES: ReadonlySet<DispatchOperationCategory> = new Set(['credentials', 'payment'])

const CATEGORY_DESCRIPTION_KEYS: Record<DispatchOperationCategory, string> = {
  read: 'List allowed agents, in-scope rooms, live runs, connector status, and task results',
  send: 'Delegate tasks and send messages to allowed agents',
  manage: 'Stop active runs and create or edit bots, room members, pins, groups, and settings',
  tools: 'Submit and run compute-only mini apps in an isolated sandbox',
  file: 'Read, upload, or delete local files',
  credentials: 'Passwords, verification codes, passkeys, and linked cards',
  payment: 'Purchases, transfers, and checkouts'
}

function targetKey(target: DispatchAgentTarget): string {
  return canonicalDispatchTargetId(target)
}

function targetPlatformBadge(option: DispatchTargetOption, tr: TFn): string {
  if (option.kind === 'room') return tr('Room')
  return PLATFORMS.find((platform) => platform.id === option.platformId)?.name ?? option.platformId
}

function formatSessionUpdatedAt(ms: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
  } catch {
    return new Date(ms).toLocaleString()
  }
}

function categoryLabel(category: DispatchOperationCategory, tr: TFn): string {
  switch (category) {
    case 'read':
      return tr('Read status, lists & results')
    case 'send':
      return tr('Send messages & delegate tasks')
    case 'manage':
      return tr('Manage bots, rooms & settings')
    case 'tools':
      return tr('Mini apps & sandboxed tools')
    case 'file':
      return tr('File access & deletion')
    case 'credentials':
      return tr('Credentials, codes & passkeys')
    case 'payment':
      return tr('Payments & cards')
  }
}

function miniAppStatusLabel(status: MiniAppStatus, tr: TFn): string {
  switch (status) {
    case 'pending':
      return tr('Pending review')
    case 'approved':
      return tr('Approved')
    case 'rejected':
      return tr('Rejected')
    case 'revoked':
      return tr('Revoked')
  }
}

function miniAppStatusClass(status: MiniAppStatus): string {
  switch (status) {
    case 'approved':
      return 'bg-status-online/12 text-status-online-ink'
    case 'pending':
      return 'bg-status-attention/12 text-status-attention-ink'
    case 'rejected':
    case 'revoked':
      return 'bg-status-error/10 text-status-error'
  }
}

function decisionBadgeLabel(decision: DispatchAuditDecision, tr: TFn): string {
  switch (decision) {
    case 'allow':
      return tr('Allowed')
    case 'approved':
      return tr('Approved')
    case 'denied':
      return tr('Denied')
    case 'timeout':
      return tr('Timed out')
    case 'revoked':
      return tr('Revoked')
    case 'out_of_scope':
      return tr('Out of scope')
  }
}

function decisionBadgeClass(decision: DispatchAuditDecision): string {
  if (decision === 'allow' || decision === 'approved') return 'bg-status-online/12 text-status-online-ink'
  if (decision === 'timeout' || decision === 'out_of_scope') return 'bg-status-attention/12 text-status-attention-ink'
  return 'bg-status-error/10 text-status-error'
}

function tokenDisplayLabel(token: DispatchTokenView, tr: TFn): string {
  if (token.kind === 'env') return tr('Environment token')
  if (token.kind === 'default' && token.label === 'Default') return tr('Default token')
  return token.label
}

export function DispatchMcpSettingsPanel() {
  useDesktopLocale()
  const tr = useT()
  const bots = useBotStore((s) => s.bots)
  const grokBots = useMemo(() => bots.filter((b) => b.platformId === 'grok'), [bots])
  const accounts = useBotStore((s) => s.accounts)
  const [state, setState] = useState<DispatchMcpStateView | null>(null)
  const [catalog, setCatalog] = useState<DispatchTargetOption[]>([])
  const rooms = useRooms((s) => s.rooms)
  const [issuedToken, setIssuedToken] = useState<DispatchMcpStateView['issuedToken']>()
  const [tokenLabel, setTokenLabel] = useState('')
  const [scopeOverride, setScopeOverride] = useState<Set<string> | null>(null)
  const [miniAppScopeOverride, setMiniAppScopeOverride] = useState<Set<string> | null>(null)
  const [expandedMiniAppId, setExpandedMiniAppId] = useState<string | null>(null)
  const [confirmDeleteMiniAppId, setConfirmDeleteMiniAppId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadingAgents, setLoadingAgents] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [copied, setCopied] = useState<CopyTarget | null>(null)
  const [error, setError] = useState<string>()
  const [publicUrlDraft, setPublicUrlDraft] = useState('')
  const [tunnelTokenDraft, setTunnelTokenDraft] = useState('')
  const [tailscalePortDraft, setTailscalePortDraft] = useState('443')
  const [teamDomainDraft, setTeamDomainDraft] = useState('')
  const [audienceDraft, setAudienceDraft] = useState('')
  const [accessDraftOpen, setAccessDraftOpen] = useState(false)
  const mounted = useRef(false)
  const tunnelConfigHydrated = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // `setAllowlist`, `setCategoryPolicy`, and `stop` return a state view without
  // `token`; keep the current session's revealed/generated token only while that
  // exact token entry is still active (not revoked, rotated away, or absent).
  const applyState = useCallback((next: DispatchMcpStateView) => {
    setState((prev) => {
      let token = next.token
      let tokenId = next.token ? (next.tokenId ?? 'default') : undefined
      if (!token && prev?.token && next.config.hasToken) {
        const ownerId = prev.tokenId ?? 'default'
        const list = next.config.tokens
        const owner = list?.find((entry) => entry.id === ownerId)
        if (list === undefined || (owner && owner.revokedAtMs === undefined)) {
          token = prev.token
          tokenId = ownerId
        }
      }
      if (!token && prev?.token) setShowToken(false)
      const auditLog = next.auditLog ?? prev?.auditLog
      const miniApps = next.miniApps ?? prev?.miniApps
      const tailscaleStatus = next.tailscaleStatus ?? prev?.tailscaleStatus
      return {
        ...next,
        token,
        tokenId,
        ...(auditLog !== undefined ? { auditLog } : {}),
        ...(miniApps !== undefined ? { miniApps } : {}),
        ...(tailscaleStatus !== undefined ? { tailscaleStatus } : {})
      }
    })
    if (next.issuedToken) setIssuedToken(next.issuedToken)
  }, [])

  const loadState = useCallback(async () => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge) return
    try {
      const next = await bridge.request({ op: 'getState' })
      if (!mounted.current) return
      applyState(next)
      setError(next.runtime.error)
      const audited = await bridge.request({ op: 'listAuditLog' })
      if (!mounted.current) return
      applyState(audited)
      const apps = await bridge.request({ op: 'listMiniApps' })
      if (!mounted.current) return
      applyState(apps)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    }
  }, [applyState])

  const refreshMiniApps = useCallback(async () => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge) return
    try {
      const next = await bridge.request({ op: 'listMiniApps' })
      if (mounted.current) applyState(next)
    } catch {
      /* keep current list */
    }
  }, [applyState])

  useEffect(() => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge?.onDecisionsChanged) return
    return bridge.onDecisionsChanged(() => {
      void refreshMiniApps()
    })
  }, [refreshMiniApps])

  const refreshAgents = useCallback(async () => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge) return
    setLoadingAgents(true)
    try {
      const next = await bridge.request({ op: 'listAgents' })
      if (mounted.current && next.agents) setCatalog(next.agents)
    } catch {
      /* cached Grok bots from the workspace store remain selectable */
    } finally {
      if (mounted.current) setLoadingAgents(false)
    }
  }, [])

  useEffect(() => {
    void loadState()
    void refreshAgents()
  }, [loadState, refreshAgents])

  useEffect(() => {
    if (!state || tunnelConfigHydrated.current) return
    tunnelConfigHydrated.current = true
    setPublicUrlDraft(state.config.namedTunnel?.publicUrl ?? '')
    setTailscalePortDraft(String(state.config.tailscale?.httpsPort ?? 443))
    setTeamDomainDraft(state.config.cloudflareAccess?.teamDomain ?? '')
    setAudienceDraft(state.config.cloudflareAccess?.audience ?? '')
  }, [state])

  const allowedTargets = useMemo(() => state?.config.allowedTargets ?? [], [state?.config.allowedTargets])

  const options = useMemo(() => {
    const byId = new Map<string, DispatchTargetOption>()
    for (const bot of grokBots) {
      const accountId = bot.activeAccountId
      const agentId = bot.selectedAgentId
      if (!accountId || !agentId) continue
      const target: DispatchAgentTarget = { accountId, agentId }
      const id = canonicalDispatchTargetId(target)
      byId.set(id, {
        id,
        kind: 'bot',
        platformId: 'grok',
        name: bot.name || 'Grok Bot',
        description: '',
        accountLabel: accounts[accountId]?.displayName || accounts[accountId]?.handle || accountId,
        target
      })
    }
    for (const agent of catalog) byId.set(agent.id, agent)
    for (const room of rooms) {
      if (!room || !room.id || !isRoomEligibleDispatchTarget(room)) continue
      const target: DispatchAgentTarget = { kind: 'room', roomId: room.id }
      const id = canonicalDispatchTargetId(target)
      const memberCount = room.members.length
      const memberPlatforms = [...new Set(room.members.map((member) =>
        PLATFORMS.find((platform) => platform.id === member.platform)?.name ?? member.platform
      ))]
      byId.set(id, {
        id,
        kind: 'room',
        platformId: 'room',
        name: room.title || 'Room',
        description: memberPlatforms.join(' · '),
        accountLabel: `${memberCount}`,
        target,
        memberCount,
        roomMode: room.mode === 'manual' ? 'manual' : 'auto'
      })
    }
    // Keep explicitly allowlisted continuable conversations visible and removable even when
    // `sessions.list` no longer returns them (deleted upstream or account temporarily offline).
    for (const target of allowedTargets) {
      if (!isDispatchSessionTarget(target)) continue
      const id = canonicalDispatchTargetId(target)
      if (byId.has(id)) continue
      const account = accounts[target.accountId]
      byId.set(id, {
        id,
        kind: 'session',
        platformId: 'meta-muse',
        name: target.sessionId,
        description: '',
        accountLabel: account?.label || account?.displayName || account?.handle || target.accountId,
        target,
        mode: 'continue'
      })
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  }, [grokBots, accounts, catalog, rooms, allowedTargets])

  const hasMuseOptions = useMemo(() => options.some((option) => option.platformId === 'meta-muse'), [options])

  const missingSessionIds = useMemo(() => {
    const known = new Set(catalog.map((option) => option.id))
    const missing = new Set<string>()
    for (const target of allowedTargets) {
      if (!isDispatchSessionTarget(target)) continue
      const id = canonicalDispatchTargetId(target)
      if (!known.has(id)) missing.add(id)
    }
    return missing
  }, [catalog, allowedTargets])

  const optionGroups = useMemo(() => {
    const grok = options.filter((option) => option.kind === 'bot' && option.platformId === 'grok')
    const otherBots = options.filter((option) => option.kind === 'bot' && option.platformId !== 'grok')
    const museSessions = options
      .filter((option) => option.kind === 'session')
      .sort((a, b) => (b.sessionUpdatedAtMs ?? 0) - (a.sessionUpdatedAtMs ?? 0))
    const roomOptions = options.filter((option) => option.kind === 'room')
    return [
      { key: 'grok', labelKey: 'Grok Bot agents', items: grok },
      { key: 'other-bots', labelKey: 'Other platform bots', items: otherBots },
      { key: 'muse-sessions', labelKey: 'Continuable Meta Muse conversations', items: museSessions },
      { key: 'rooms', labelKey: 'Collaboration rooms', items: roomOptions }
    ].filter((group) => group.items.length > 0 || (group.key === 'muse-sessions' && hasMuseOptions))
  }, [options, hasMuseOptions])

  const allowedSet = useMemo(() => new Set(allowedTargets.map(targetKey)), [allowedTargets])
  const policies = state?.config.categoryPolicies ?? DEFAULT_DISPATCH_CATEGORY_POLICIES
  const tokens = useMemo(() => state?.config.tokens ?? [], [state?.config.tokens])
  const auditLog = useMemo(() => state?.auditLog ?? [], [state?.auditLog])
  const miniApps = useMemo(() => state?.miniApps ?? [], [state?.miniApps])
  const approvedMiniApps = useMemo(() => miniApps.filter((app) => app.status === 'approved'), [miniApps])

  const runOp = async (request: DispatchMcpRequest) => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const next = await bridge.request(request)
      if (!mounted.current) return
      applyState(next)
      if (next.runtime.error) setError(next.runtime.error)
      if (next.token) setShowToken(true)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const toggleTarget = (option: DispatchTargetOption) => {
    const key = option.id
    const next = allowedSet.has(key)
      ? allowedTargets.filter((t) => targetKey(t) !== key)
      : [...allowedTargets, option.target]
    setScopeOverride(null)
    void runOp({ op: 'setAllowlist', targets: next })
  }

  const effectiveScopeKeys = useMemo(
    () => scopeOverride ?? new Set(allowedTargets.map(targetKey)),
    [scopeOverride, allowedTargets]
  )

  const toggleScopeTarget = (id: string) => {
    setScopeOverride((prev) => {
      const next = new Set(prev ?? allowedTargets.map(targetKey))
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleMiniAppScope = (id: string) => {
    setMiniAppScopeOverride((prev) => {
      const next = new Set(prev ?? approvedMiniApps.map((app) => app.id))
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const issueScopedToken = () => {
    const label = tokenLabel.trim()
    if (!label || busy) return
    const targets = allowedTargets.filter((t) => effectiveScopeKeys.has(targetKey(t)))
    const miniAppScope =
      miniAppScopeOverride !== null ? approvedMiniApps.map((app) => app.id).filter((id) => miniAppScopeOverride.has(id)) : undefined
    setTokenLabel('')
    setScopeOverride(null)
    setMiniAppScopeOverride(null)
    void runOp({
      op: 'issueToken',
      label,
      targets,
      ...(miniAppScope !== undefined ? { miniApps: miniAppScope } : {})
    })
  }

  const saveNamedTunnel = async (overrides: { clearToken?: boolean; persistent?: boolean } = {}) => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge || busy) return
    const publicUrl = (overrides.clearToken ? (state?.config.namedTunnel?.publicUrl || publicUrlDraft) : publicUrlDraft).trim()
    if (!publicUrl) {
      setError(tr('Enter your public tunnel hostname (e.g. https://mcp.example.com).'))
      return
    }
    const draftToken = tunnelTokenDraft.trim()
    setBusy(true)
    setError(undefined)
    try {
      const next = await bridge.request({
        op: 'setNamedTunnelConfig',
        publicUrl,
        ...(draftToken && !overrides.clearToken ? { tunnelToken: draftToken } : {}),
        ...(overrides.clearToken ? { clearToken: true } : {}),
        ...(overrides.persistent !== undefined ? { persistent: overrides.persistent } : {})
      })
      if (!mounted.current) return
      applyState(next)
      if (next.runtime.error) {
        setError(next.runtime.error)
      } else {
        setPublicUrlDraft(next.config.namedTunnel?.publicUrl ?? publicUrl)
        if (draftToken || overrides.clearToken) setTunnelTokenDraft('')
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const saveAccessSettings = async (enabled: boolean) => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const next = await bridge.request({
        op: 'setCloudflareAccess',
        enabled,
        teamDomain: teamDomainDraft.trim(),
        audience: audienceDraft.trim()
      })
      if (!mounted.current) return
      applyState(next)
      if (next.runtime.error) {
        setError(next.runtime.error)
        if (enabled) setAccessDraftOpen(true)
      } else if (next.config.cloudflareAccess) {
        setTeamDomainDraft(next.config.cloudflareAccess.teamDomain)
        setAudienceDraft(next.config.cloudflareAccess.audience)
        if (!enabled) setAccessDraftOpen(false)
      }
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : String(err))
        if (enabled) setAccessDraftOpen(true)
      }
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const saveTailscaleConfig = async (overrides: { serveHttps?: boolean; httpsPort?: number } = {}) => {
    const bridge = getBridge()?.dispatchMcp
    if (!bridge || busy) return
    const currentServe = state?.config.tailscale?.serveHttps ?? false
    const serveHttps = overrides.serveHttps ?? currentServe
    let httpsPort = state?.config.tailscale?.httpsPort ?? 443
    if (overrides.httpsPort !== undefined) {
      httpsPort = overrides.httpsPort
    } else if (serveHttps) {
      const trimmed = tailscalePortDraft.trim()
      if (!/^\d{1,5}$/.test(trimmed) || Number(trimmed) < 1 || Number(trimmed) > 65_535) {
        setError(tr('Tailscale HTTPS port must be an integer between 1 and 65535.'))
        return
      }
      httpsPort = Number(trimmed)
    }
    setBusy(true)
    setError(undefined)
    try {
      const next = await bridge.request({
        op: 'setTailscaleConfig',
        serveHttps,
        httpsPort
      })
      if (!mounted.current) return
      applyState(next)
      if (next.runtime.error) {
        setError(next.runtime.error)
      } else if (next.config.tailscale) {
        setTailscalePortDraft(String(next.config.tailscale.httpsPort))
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const accessEnabled = Boolean(state?.config.cloudflareAccess?.enabled)
  const accessFormOpen = accessEnabled || accessDraftOpen

  const handleAccessModeChange = (next: 'off' | 'on') => {
    if (busy) return
    if (next === 'off') {
      setAccessDraftOpen(false)
      if (accessEnabled) void saveAccessSettings(false)
      return
    }
    setAccessDraftOpen(true)
    if (!accessEnabled && teamDomainDraft.trim() && audienceDraft.trim()) {
      void saveAccessSettings(true)
    }
  }

  const copyText = (text: string, kind: CopyTarget) => {
    void navigator.clipboard.writeText(text).then(() => {
      if (!mounted.current) return
      setCopied(kind)
      setTimeout(() => {
        if (mounted.current) setCopied((cur) => (cur === kind ? null : cur))
      }, 1800)
    }).catch((err) => {
      if (mounted.current) setError(err instanceof Error && err.message ? err.message : tr('Clipboard unavailable'))
    })
  }

  const policyOptions = useMemo<ReadonlyArray<SegmentedOption<DispatchPolicyMode>>>(
    () => [
      { value: 'allow', label: tr('Allow') },
      { value: 'ask', label: tr('Ask every time') },
      { value: 'deny', label: tr('Block') }
    ],
    [tr]
  )

  const tunnelModeOptions = useMemo<ReadonlyArray<SegmentedOption<DispatchTunnelMode>>>(
    () => [
      { value: 'off', label: tr('Off') },
      { value: 'quick', label: tr('Quick tunnel') },
      { value: 'named', label: tr('Named domain') },
      { value: 'tailscale', label: tr('Tailscale') }
    ],
    [tr]
  )

  const running = Boolean(state?.runtime.running)
  const tunnelMode = state?.config.tunnelMode ?? 'off'
  const showLegacyTunnelNotice = Boolean(state?.config.legacyQuickTunnelNotice)
  const namedTunnel = state?.config.namedTunnel
  const tailscaleConfig = state?.config.tailscale
  const tailscaleStatus = state?.tailscaleStatus
  const tailscaleServeEnabled = Boolean(tailscaleConfig?.serveHttps)
  const mcpUrl = state?.runtime.mcpUrl
  const displayMcpUrl =
    mcpUrl ??
    (tunnelMode === 'named' || (tunnelMode === 'tailscale' && tailscaleServeEnabled)
      ? state?.runtime.configuredMcpUrl
      : undefined)
  const token = state?.token
  const expiryText = state?.runtime.expiresAt
    ? new Date(state.runtime.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : undefined

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-[18px] font-semibold tracking-tight text-ink">
              {tr('Cross-platform dispatch (MCP connector)')}
            </h2>
            <StatusBadge status={running ? 'online' : 'offline'} label={running ? tr('Enabled') : tr('Off')} />
          </div>
          <p className="mt-1 max-w-[620px] text-[13px] text-ink-secondary">
            {tr('Delegate a single task from ChatGPT / Dot, Claude, Cursor, or a local script to an authorized BotArk bot or collaboration room over a secure MCP connector.')}
          </p>
        </div>
        {running ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runOp({ op: 'stop' })}>
            <Power />{tr('Stop connector')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || allowedSet.size === 0}
            onClick={() => void runOp({ op: 'start' })}
          >
            <Power />{tr('Enable connector')}
          </Button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {desktopNotice(error)}
        </div>
      )}

      {/* Delegation target allowlist (Grok bots, stateless API bots, and local collaboration rooms) */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft" data-dispatch-allowlist="true">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[14px] font-semibold text-ink">{tr('Allowed bots & rooms')}</h3>
            <p className="mt-0.5 text-[12.5px] text-ink-secondary">
              {tr('Only checked targets are visible to external AI apps. Bot tasks run in a fresh, isolated session with only the task text unless you explicitly check a continuable Meta Muse conversation below; room tasks post only that text through the room’s normal orchestration.')}
            </p>
            <p className="mt-0.5 text-[12.5px] text-ink-muted">
              {tr('Local rooms and live runs follow the same scope: a room is visible when it is checked above or when every bot member is an allowed bot.')}
            </p>
            {hasMuseOptions && (
              <p className="mt-0.5 text-[12.5px] text-ink-muted" data-dispatch-muse-note="true">
                {tr('Meta Muse tasks create a new session in your Muse account with only the task text (BotArk chat history is never shared). Your Muse account’s cloud settings and quota still apply, and any Muse approval request stops the task instead of auto-approving.')}
              </p>
            )}
          </div>
          <IconButton label={tr('Refresh')} disabled={loadingAgents} onClick={() => void refreshAgents()}>
            <RefreshCw className={loadingAgents ? 'animate-spin' : undefined} />
          </IconButton>
        </div>

        {options.length === 0 ? (
          <p className="mt-4 rounded-xl bg-main px-3.5 py-3 text-[12.5px] text-ink-muted ring-1 ring-line/60">
            {tr('No delegatable bots or rooms found yet. Connect a Grok Bot, Meta Muse, Gemini, Qwen, or Doubao account, or create a collaboration room, then refresh this list.')}
          </p>
        ) : (
          <div className="mt-3 flex flex-col gap-3">
            {optionGroups.map((group) => (
              <div key={group.key} data-allowlist-group={group.key}>
                <div className="mb-1 px-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-muted">
                  {tr(group.labelKey)}
                </div>
                {group.key === 'muse-sessions' && (
                  <div
                    role="note"
                    data-dispatch-muse-continue-warning="true"
                    className="mb-2 flex items-start gap-2 rounded-xl border border-status-attention/30 bg-status-attention/8 px-3.5 py-2.5 text-[12px] text-ink-secondary"
                  >
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-attention-ink" aria-hidden />
                    <span>
                      {tr('External AI agents you authorize can see and append to the history of each conversation you check below. Only check specific conversations you want to share — there is no switch to expose all conversations. Uncheck a conversation to revoke access.')}
                    </span>
                  </div>
                )}
                {group.items.length === 0 ? (
                  <p className="rounded-xl bg-main px-3.5 py-2.5 text-[12px] text-ink-muted ring-1 ring-line/60">
                    {tr('No Meta Muse conversations found yet. Open Meta Muse in BotArk, then refresh this list.')}
                  </p>
                ) : (
                <ul className="flex flex-col divide-y divide-line/60 rounded-xl bg-main ring-1 ring-line/60">
                  {group.items.map((option) => {
                    const checked = allowedSet.has(option.id)
                    const isSession = option.kind === 'session'
                    const sessionMissing = isSession && missingSessionIds.has(option.id)
                    const subtitle =
                      option.kind === 'room'
                        ? `${option.roomMode === 'manual' ? tr('Manual @') : tr('Auto')} · ${tr('{count} members', { count: option.memberCount ?? 0 })}`
                        : sessionMissing
                          ? `${option.accountLabel} · ${tr('Unavailable Meta Muse conversation (it may have been deleted); uncheck to remove it.')}`
                          : isSession && option.sessionUpdatedAtMs
                            ? `${option.accountLabel} · ${tr('Updated {time}', { time: formatSessionUpdatedAt(option.sessionUpdatedAtMs) })}`
                            : option.accountLabel
                    return (
                      <li key={option.id} data-allowlist-target={option.id}>
                        <label className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5 hover:bg-hover/50">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={() => toggleTarget(option)}
                            className="mt-0.5 size-4 shrink-0 accent-accent-600"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-ink">{option.name}</span>
                              <span className="shrink-0 rounded-full bg-accent-600/10 px-1.5 py-0.5 text-[10px] font-medium text-accent-700">
                                {targetPlatformBadge(option, tr)}
                              </span>
                              {isSession && (
                                <span
                                  data-dispatch-continue-badge="true"
                                  className="shrink-0 rounded-full bg-status-attention/12 px-1.5 py-0.5 text-[10px] font-medium text-status-attention-ink"
                                >
                                  {tr('Continue')}
                                </span>
                              )}
                            </span>
                            <span className="block truncate text-[11.5px] text-ink-muted">
                              {subtitle}
                              {!isSession && option.description ? ` · ${option.description}` : ''}
                            </span>
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Per-category approval policies */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent-600" />
          <div>
            <h3 className="text-[14px] font-semibold text-ink">{tr('Category approval policies')}</h3>
            <p className="mt-0.5 text-[12.5px] text-ink-secondary">
              {tr('Choose how external AI callers are approved per action category. “Ask every time” sends an approval card to your Decision inbox and auto-denies on timeout. Changes apply immediately.')}
            </p>
          </div>
        </div>

        <ul className="mt-3.5 flex flex-col divide-y divide-line/60 rounded-xl bg-main ring-1 ring-line/60">
          {DISPATCH_OPERATION_CATEGORIES.map((category) => {
            const label = categoryLabel(category, tr)
            const hardDenied = HARD_DENIED_CATEGORIES.has(category)
            return (
              <li key={category} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                    {hardDenied && <Lock className="size-3.5 shrink-0 text-ink-muted" />}
                    <span>{label}</span>
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-ink-muted">{tr(CATEGORY_DESCRIPTION_KEYS[category])}</p>
                </div>
                {hardDenied ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-status-error/10 px-2.5 py-1 text-[11.5px] font-medium text-status-error">
                    <Lock className="size-3" />
                    {tr('Always blocked')}
                  </span>
                ) : (
                  <SegmentedControl<DispatchPolicyMode>
                    size="xs"
                    aria-label={label}
                    value={policies[category]}
                    options={policyOptions}
                    onValueChange={(policy) => {
                      if (!busy) void runOp({ op: 'setCategoryPolicy', category, policy })
                    }}
                  />
                )}
              </li>
            )
          })}
        </ul>
      </section>

      {/* Agent-built mini apps (#298) */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft" data-mini-apps-section="true">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Code2 className="mt-0.5 size-4 shrink-0 text-accent-600" />
            <div>
              <h3 className="text-[14px] font-semibold text-ink">{tr('Agent-built mini apps')}</h3>
              <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                {tr('Compute-only JavaScript mini apps submitted by AI agents. Each app runs in an isolated process sandbox with schema-validated input and output, and any code or schema change requires fresh approval. Revoking stops in-flight calls immediately.')}
              </p>
            </div>
          </div>
          <IconButton label={tr('Refresh')} disabled={busy} onClick={() => void refreshMiniApps()}>
            <RefreshCw />
          </IconButton>
        </div>

        {miniApps.length === 0 ? (
          <p className="mt-3.5 rounded-xl bg-main px-3.5 py-3 text-[12.5px] text-ink-muted ring-1 ring-line/60">
            {tr('No mini apps registered yet. External AI agents can submit compute-only mini apps via submit_mini_app for your review in Decision inbox.')}
          </p>
        ) : (
          <ul className="mt-3.5 flex flex-col divide-y divide-line/60 rounded-xl bg-main ring-1 ring-line/60">
            {miniApps.map((app: MiniAppView) => {
              const expanded = expandedMiniAppId === app.id
              const lastUsedText = app.lastUsedAtMs
                ? new Date(app.lastUsedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                : undefined
              return (
                <li key={app.id} className="px-3.5 py-3" data-mini-app-row={app.id}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-ink">{escapeMiniAppDisplayText(app.name)}</span>
                        <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-medium', miniAppStatusClass(app.status))}>
                          {miniAppStatusLabel(app.status, tr)}
                        </span>
                        <span className="rounded-full bg-accent-600/10 px-2 py-0.5 text-[10.5px] font-medium text-accent-700">
                          {tr('Compute-only')}
                        </span>
                      </div>
                      {app.description && (
                        <p className="mt-0.5 text-[12px] text-ink-secondary">{escapeMiniAppDisplayText(app.description)}</p>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-ink-muted">
                        <code className="font-mono text-ink-secondary">{escapeMiniAppDisplayText(app.id)}</code>
                        <span title={app.digest}>{tr('Digest: {digest}', { digest: `${app.digest.slice(0, 12)}…` })}</span>
                        <span>{tr('Author: {author}', { author: escapeMiniAppDisplayText(app.authorTokenLabel) })}</span>
                        <span>{tr('{count} calls', { count: app.callCount })}</span>
                        {lastUsedText && <span>{tr('Last used {time}', { time: lastUsedText })}</span>}
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={expanded}
                        onClick={() => setExpandedMiniAppId((cur) => (cur === app.id ? null : app.id))}
                      >
                        {expanded ? tr('Hide code') : tr('View code')}
                        <ChevronDown className={cn('size-3.5 transition-transform', expanded && 'rotate-180')} />
                      </Button>
                      {app.status === 'pending' && (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy}
                            onClick={() => void runOp({ op: 'approveMiniApp', appId: app.id, digest: app.digest })}
                          >
                            {tr('Approve')}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() => void runOp({ op: 'rejectMiniApp', appId: app.id })}
                          >
                            {tr('Reject')}
                          </Button>
                        </>
                      )}
                      {(app.status === 'approved' || app.status === 'pending') && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void runOp({ op: 'revokeMiniApp', appId: app.id })}
                          className="text-status-error hover:bg-status-error/8"
                        >
                          {tr('Revoke')}
                        </Button>
                      )}
                      {(app.status === 'revoked' || app.status === 'rejected') && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void runOp({ op: 'approveMiniApp', appId: app.id, digest: app.digest })}
                        >
                          {tr('Re-approve')}
                        </Button>
                      )}
                      {confirmDeleteMiniAppId === app.id ? (
                        <Button
                          size="sm"
                          variant="danger-confirm"
                          disabled={busy}
                          onBlur={() => setConfirmDeleteMiniAppId(null)}
                          onClick={() => {
                            setConfirmDeleteMiniAppId(null)
                            void runOp({ op: 'deleteMiniApp', appId: app.id })
                          }}
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                          {tr('Confirm delete')}
                        </Button>
                      ) : (
                        <IconButton
                          tone="danger"
                          label={tr('Delete mini app {name}', { name: escapeMiniAppDisplayText(app.name) })}
                          disabled={busy}
                          onClick={() => setConfirmDeleteMiniAppId(app.id)}
                        >
                          <Trash2 />
                        </IconButton>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <div className="mt-2.5 grid gap-2.5 rounded-xl bg-surface p-3 ring-1 ring-line/60 sm:grid-cols-2">
                      <div>
                        <span className="block text-[11px] font-medium text-ink-muted">{tr('Input schema')}</span>
                        <pre className="mt-1 max-h-36 overflow-auto rounded-lg bg-main p-2 font-mono text-[11px] text-ink-secondary">
                          {escapeMiniAppDisplayText(JSON.stringify(app.inputSchema, null, 2))}
                        </pre>
                      </div>
                      <div>
                        <span className="block text-[11px] font-medium text-ink-muted">{tr('Output schema')}</span>
                        <pre className="mt-1 max-h-36 overflow-auto rounded-lg bg-main p-2 font-mono text-[11px] text-ink-secondary">
                          {escapeMiniAppDisplayText(JSON.stringify(app.outputSchema, null, 2))}
                        </pre>
                      </div>
                      <div className="sm:col-span-2">
                        <span className="block text-[11px] font-medium text-ink-muted">{tr('Source code')}</span>
                        <pre className="mt-1 max-h-56 overflow-auto rounded-lg bg-main p-2.5 font-mono text-[11.5px] whitespace-pre text-ink">
                          <code>{escapeMiniAppDisplayText(app.code)}</code>
                        </pre>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {/* Public tunnel & optional Cloudflare Access (#245) */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Globe className="mt-0.5 size-4 shrink-0 text-accent-600" />
            <div>
              <h3 className="text-[14px] font-semibold text-ink">{tr('Public tunnel & Cloudflare Access')}</h3>
              <p className="mt-0.5 max-w-[540px] text-[12.5px] text-ink-secondary">
                {tr('Choose how external AI apps reach BotArk: local-only, a temporary trycloudflare.com URL, your own domain via a named Cloudflare Tunnel, or your tailnet via Tailscale.')}
              </p>
            </div>
          </div>
          <SegmentedControl<DispatchTunnelMode>
            size="xs"
            aria-label={tr('Tunnel mode')}
            value={tunnelMode}
            options={tunnelModeOptions}
            onValueChange={(mode) => {
              if (!busy) void runOp({ op: 'setTunnelMode', mode })
            }}
          />
        </div>

        {showLegacyTunnelNotice && (
          <div
            role="status"
            data-legacy-tunnel-notice="true"
            className="mt-3 flex items-start justify-between gap-2.5 rounded-xl border border-status-attention/30 bg-status-attention/8 px-3.5 py-2.5 text-[12px] text-ink-secondary"
          >
            <span>
              {tr('Public Cloudflare quick tunnels are now opt-in. The connector now starts on 127.0.0.1 only — choose Expose via public Cloudflare tunnel if you still need a public URL.')}
            </span>
            <IconButton
              label={tr('Dismiss')}
              disabled={busy}
              onClick={() => void runOp({ op: 'dismissLegacyTunnelNotice' })}
            >
              <X />
            </IconButton>
          </div>
        )}

        {tunnelMode === 'off' && (
          <div className="mt-3 flex flex-col gap-2.5 rounded-xl bg-main px-3.5 py-3 ring-1 ring-line/60">
            <p className="text-[12px] text-ink-muted">
              {tr('Tunnel is off. Enabling the connector listens on 127.0.0.1 only; switching to Off immediately stops any running tunnel.')}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line/60 pt-2.5">
              <p className="min-w-0 flex-1 text-[11.5px] text-ink-muted">
                {tr('Opens a temporary public https://….trycloudflare.com URL reachable from the internet. Requires a risk confirmation; Bearer token auth still applies.')}
              </p>
              <Button
                size="sm"
                variant="secondary"
                data-expose-public-tunnel="true"
                disabled={busy}
                onClick={() => void runOp({ op: 'setTunnelMode', mode: 'quick' })}
              >
                <Globe className="size-3.5" />
                {tr('Expose via public Cloudflare tunnel')}
              </Button>
            </div>
          </div>
        )}

        {tunnelMode === 'quick' && (
          <p className="mt-3 rounded-xl bg-main px-3.5 py-2.5 text-[12px] text-ink-muted ring-1 ring-line/60">
            {tr('Public internet URL (https://….trycloudflare.com) protected by your Bearer token. Generates a new URL each time you enable the connector and auto-closes after 15 minutes of inactivity or when stopped.')}
          </p>
        )}

        {tunnelMode === 'named' && (
          <div className="mt-4 flex flex-col gap-3 rounded-xl bg-main p-3.5 ring-1 ring-line/60">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-secondary">{tr('Public hostname (your domain)')}</label>
              <input
                type="text"
                data-named-url-input="true"
                value={publicUrlDraft}
                disabled={busy}
                onChange={(event) => setPublicUrlDraft(event.target.value)}
                placeholder="https://mcp.example.com"
                aria-label={tr('Public hostname (your domain)')}
                className="h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12px] text-ink"
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-secondary">{tr('Cloudflare Tunnel token')}</label>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  data-named-token-input="true"
                  value={tunnelTokenDraft}
                  disabled={busy}
                  onChange={(event) => setTunnelTokenDraft(event.target.value)}
                  placeholder={
                    namedTunnel?.hasToken
                      ? tr('Saved in OS keychain — paste a new token to replace it')
                      : tr('Paste tunnel token from Zero Trust → Networks → Tunnels')
                  }
                  aria-label={tr('Cloudflare Tunnel token')}
                  className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 font-mono text-[12px] text-ink"
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !publicUrlDraft.trim() || (!tunnelTokenDraft.trim() && !namedTunnel?.hasToken)}
                  onClick={() => void saveNamedTunnel()}
                >
                  {tr('Save tunnel settings')}
                </Button>
                {namedTunnel?.hasToken && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void saveNamedTunnel({ clearToken: true })}
                    className="text-status-error hover:bg-status-error/8"
                  >
                    {tr('Clear token')}
                  </Button>
                )}
              </div>
              <p className="mt-1.5 text-[11.5px] text-ink-muted">
                {tr('Encrypted in your OS keychain and passed to cloudflared tunnel run via environment variable (never command-line arguments or logs). Point your tunnel public hostname to any local HTTP port; BotArk forwards it automatically.')}
              </p>
            </div>
            <label className="flex cursor-pointer items-center gap-2.5 text-[12.5px] text-ink-secondary">
              <input
                type="checkbox"
                data-named-persistent-input="true"
                checked={namedTunnel?.persistent ?? true}
                disabled={busy}
                onChange={(event) => void saveNamedTunnel({ persistent: event.target.checked })}
                className="size-4 shrink-0 accent-accent-600"
              />
              {tr('Keep running without idle auto-shutdown (persistent mode)')}
            </label>
          </div>
        )}

        {tunnelMode === 'tailscale' && (
          <div className="mt-4 flex flex-col gap-3 rounded-xl bg-main p-3.5 ring-1 ring-line/60" data-tailscale-section="true">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className="flex items-center gap-2"
                data-tailscale-status={
                  tailscaleStatus?.canBind && !tailscaleStatus.cliInstalled
                    ? 'unverified'
                    : (tailscaleStatus?.backendState ?? 'unknown')
                }
              >
                <span
                  className={cn(
                    'size-2 shrink-0 rounded-full',
                    tailscaleStatus?.canBind
                      ? tailscaleStatus.cliInstalled
                        ? 'bg-status-online'
                        : 'bg-status-attention'
                      : tailscaleStatus?.backendState === 'needs_login'
                        ? 'bg-status-attention'
                        : 'bg-status-error'
                  )}
                />
                <span className="text-[12.5px] font-medium text-ink">
                  {!tailscaleStatus || tailscaleStatus.backendState === 'not_installed'
                    ? tr('Tailscale not detected. Install Tailscale and sign in to your tailnet.')
                    : tailscaleStatus.backendState === 'needs_login'
                      ? tr('Tailscale is installed but not signed in. Sign in to Tailscale to join your tailnet.')
                      : !tailscaleStatus.canBind
                        ? tr('Tailscale is not connected. Start Tailscale and connect to your tailnet.')
                        : !tailscaleStatus.cliInstalled
                          ? tr('100.64.0.0/10 interface detected (Tailscale CLI not found — unverified)')
                          : tr('Connected to Tailscale · {ip}', { ip: tailscaleStatus.tailscaleIpv4 ?? '' })}
                </span>
                {tailscaleStatus?.canBind && (tailscaleStatus.dnsName || !tailscaleStatus.cliInstalled) && (
                  <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary ring-1 ring-line/60">
                    {tailscaleStatus.dnsName ?? tailscaleStatus.tailscaleIpv4}
                  </code>
                )}
              </div>
              <IconButton
                data-tailscale-refresh="true"
                label={tr('Refresh')}
                disabled={busy}
                onClick={() => void runOp({ op: 'refreshTailscaleStatus' })}
              >
                <RefreshCw />
              </IconButton>
            </div>

            <p className="text-[11.5px] text-ink-muted">
              {tailscaleStatus?.tailscaleIpv4
                ? tailscaleStatus.cliInstalled
                  ? tr('Binds only your Tailscale IP ({ip}) and 127.0.0.1 — never 0.0.0.0 or a LAN address. Requests from outside loopback and 100.64.0.0/10 are rejected with HTTP 403.', { ip: tailscaleStatus.tailscaleIpv4 })
                  : tr('Binds only the detected 100.64.0.0/10 IP ({ip}) and 127.0.0.1 — never 0.0.0.0 or a LAN address. Requests from outside loopback and 100.64.0.0/10 are rejected with HTTP 403.', { ip: tailscaleStatus.tailscaleIpv4 })
                : tr('Binds only your detected Tailscale IP (100.64.0.0/10) and 127.0.0.1 — never 0.0.0.0 or a LAN address. Fails closed when Tailscale is disconnected.')}
            </p>

            {displayMcpUrl && (
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink-secondary">
                  {tr('Tailnet MCP URL')}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    data-tailscale-url-input="true"
                    value={displayMcpUrl}
                    aria-label={tr('Tailnet MCP URL')}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 font-mono text-[12px] text-ink"
                  />
                  <IconButton
                    data-tailscale-copy-url="true"
                    label={copied === 'tailscale-url' ? tr('Copied') : tr('Copy')}
                    onClick={() => copyText(displayMcpUrl, 'tailscale-url')}
                  >
                    {copied === 'tailscale-url' ? <Check className="text-status-online" /> : <Copy />}
                  </IconButton>
                </div>
              </div>
            )}

            <div className="border-t border-line/60 pt-3">
              <label className="flex cursor-pointer items-center gap-2.5 text-[12.5px] text-ink-secondary">
                <input
                  type="checkbox"
                  data-tailscale-serve-toggle="true"
                  checked={tailscaleServeEnabled}
                  disabled={busy || (!tailscaleServeEnabled && !tailscaleStatus?.cliInstalled)}
                  onChange={(event) => void saveTailscaleConfig({ serveHttps: event.target.checked })}
                  className="size-4 shrink-0 accent-accent-600"
                />
                {tr('Use tailscale serve for HTTPS on your tailnet (requires Tailscale CLI)')}
              </label>
              {!tailscaleStatus?.cliInstalled && (
                <p className="mt-1.5 text-[11.5px] text-ink-muted">
                  {tr('Install the Tailscale CLI to enable HTTPS via tailscale serve, or use direct tailnet HTTP binding.')}
                </p>
              )}
              {tailscaleServeEnabled && (
                <div className="mt-2.5 flex flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <label className="shrink-0 text-[12px] font-medium text-ink-secondary">
                      {tr('Tailnet HTTPS port')}
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      data-tailscale-port-input="true"
                      value={tailscalePortDraft}
                      disabled={busy}
                      onChange={(event) => setTailscalePortDraft(event.target.value)}
                      placeholder="443"
                      aria-label={tr('Tailnet HTTPS port')}
                      className="h-8 w-24 rounded-lg border border-line bg-surface px-2.5 font-mono text-[12px] text-ink"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      data-tailscale-save="true"
                      disabled={busy || !tailscalePortDraft.trim()}
                      onClick={() => void saveTailscaleConfig()}
                    >
                      {tr('Save Tailscale settings')}
                    </Button>
                  </div>
                  <p className="text-[11.5px] text-ink-muted">
                    {tr('BotArk runs tailscale serve --bg --https=<port> http://127.0.0.1:<port> and removes only its own rule on Stop, mode switch, or quit (never tailscale serve reset).')}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {(tunnelMode === 'quick' || tunnelMode === 'named' || accessEnabled) && (
          <div className="mt-4 border-t border-line/60 pt-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-ink-muted" />
                <div>
                  <h4 className="text-[13px] font-semibold text-ink">{tr('Cloudflare Access (Zero Trust) verification')}</h4>
                  <p className="mt-0.5 text-[12px] text-ink-secondary">
                    {tr('Optional additive layer: BotArk verifies the Cf-Access-Jwt-Assertion RS256 signature, issuer, AUD tag, and expiry at the origin, so direct requests bypassing Cloudflare Access are rejected with HTTP 403. BotArk Bearer auth, scopes, and approvals still apply.')}
                  </p>
                </div>
              </div>
              <SegmentedControl<'off' | 'on'>
                size="xs"
                aria-label={tr('Cloudflare Access verification')}
                value={accessFormOpen ? 'on' : 'off'}
                options={[
                  { value: 'off', label: tr('Off') },
                  { value: 'on', label: tr('On') }
                ]}
                onValueChange={handleAccessModeChange}
              />
            </div>

            {accessFormOpen && (
              <div className="mt-3 flex flex-col gap-2.5 rounded-xl bg-main p-3.5 ring-1 ring-line/60">
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink-secondary">{tr('Access team domain')}</label>
                    <input
                      type="text"
                      data-access-team-input="true"
                      value={teamDomainDraft}
                      disabled={busy}
                      onChange={(event) => setTeamDomainDraft(event.target.value)}
                      placeholder="myteam.cloudflareaccess.com"
                      aria-label={tr('Access team domain')}
                      className="h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12px] text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink-secondary">{tr('Application AUD tag')}</label>
                    <input
                      type="text"
                      data-access-aud-input="true"
                      value={audienceDraft}
                      disabled={busy}
                      onChange={(event) => setAudienceDraft(event.target.value)}
                      placeholder="4714c1358e65fe4b…"
                      aria-label={tr('Application AUD tag')}
                      className="h-9 w-full rounded-lg border border-line bg-surface px-3 font-mono text-[12px] text-ink"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11.5px] text-ink-muted">
                    {tr('HTTPS only (*.cloudflareaccess.com). Verified identity (email/sub) is recorded in the audit log; raw JWTs are never stored.')}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || !teamDomainDraft.trim() || !audienceDraft.trim()}
                    onClick={() => void saveAccessSettings(true)}
                  >
                    {tr('Save Access settings')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Credentials & connection */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[14px] font-semibold text-ink">{tr('Connector URL & access token')}</h3>
            <p className="mt-0.5 text-[12.5px] text-ink-secondary">
              {running
                ? expiryText
                  ? tunnelMode === 'named'
                    ? tr('Named Cloudflare Tunnel is running. Auto-closes around {time} when idle.', { time: expiryText })
                    : tunnelMode === 'tailscale'
                      ? tr('Tailscale tailnet connector is running. Auto-closes around {time} when idle.', { time: expiryText })
                      : tunnelMode === 'off'
                        ? tr('Local connector is running on 127.0.0.1 only (no public tunnel). Auto-closes around {time} when idle.', { time: expiryText })
                        : tr('Temporary public HTTPS tunnel via cloudflared. Auto-closes around {time} when idle.', { time: expiryText })
                  : tr('Connector is running in persistent mode (no idle auto-shutdown). Only a SHA-256 hash of the token is stored on disk.')
                : tunnelMode === 'named'
                  ? tr('Enable the connector to publish your named Cloudflare Tunnel endpoint. Only a SHA-256 hash of the token is stored on disk.')
                  : tunnelMode === 'tailscale'
                    ? tailscaleServeEnabled
                      ? tr('Enable the connector to publish an HTTPS MCP endpoint on your Tailscale tailnet via tailscale serve. Only a SHA-256 hash of the token is stored on disk.')
                      : tr('Enable the connector to bind to your Tailscale IP and 127.0.0.1 (tailnet only, never public internet). Only a SHA-256 hash of the token is stored on disk.')
                    : tunnelMode === 'off'
                      ? tr('Enable the connector to listen on loopback (127.0.0.1) without a public tunnel. Only a SHA-256 hash of the token is stored on disk.')
                      : tr('Enable the connector to publish a temporary public HTTPS MCP endpoint via cloudflared. Only a SHA-256 hash of the token is stored on disk.')}
            </p>
          </div>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runOp({ op: 'rotateToken' })}>
            <RotateCw />{tr('Regenerate token')}
          </Button>
        </div>

        <div className="mt-4 flex flex-col gap-3">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-secondary">
              {displayMcpUrl && !displayMcpUrl.startsWith('https://') ? tr('MCP URL') : tr('HTTPS MCP URL')}
            </label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                value={displayMcpUrl ?? ''}
                placeholder={tr('Enable the connector to generate a URL')}
                className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-main px-3 font-mono text-[12px] text-ink"
              />
              <IconButton
                label={copied === 'url' ? tr('Copied') : tr('Copy')}
                disabled={!displayMcpUrl}
                onClick={() => displayMcpUrl && copyText(displayMcpUrl, 'url')}
              >
                {copied === 'url' ? <Check className="text-status-online" /> : <Copy />}
              </IconButton>
            </div>
            {!running && displayMcpUrl && (
              <p className="mt-1 text-[11.5px] text-ink-muted">
                {tunnelMode === 'tailscale'
                  ? tr('Configured Tailscale HTTPS URL — click Enable connector to start serving traffic on your tailnet.')
                  : tr('Configured named tunnel URL — click Enable connector to start serving traffic.')}
              </p>
            )}
          </div>

          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-secondary">{tr('Bearer token')}</label>
            <div className="flex items-center gap-2">
              <input
                type={showToken && token ? 'text' : 'password'}
                readOnly
                value={token ?? (state?.config.hasToken ? '••••••••••••••••••••••••' : '')}
                placeholder={tr('Regenerate or enable to create a token')}
                className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-main px-3 font-mono text-[12px] text-ink"
              />
              {token ? (
                <>
                  <IconButton
                    label={tr('Toggle token visibility')}
                    active={showToken}
                    aria-pressed={showToken}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? <EyeOff /> : <Eye />}
                  </IconButton>
                  <IconButton
                    label={copied === 'token' ? tr('Copied') : tr('Copy')}
                    onClick={() => copyText(token, 'token')}
                  >
                    {copied === 'token' ? <Check className="text-status-online" /> : <Copy />}
                  </IconButton>
                </>
              ) : state?.config.hasToken ? (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runOp({ op: 'revealToken' })}>
                  {tr('Show')}
                </Button>
              ) : null}
            </div>
            {state?.config.hasToken && !token && (
              <p className="mt-1 text-[11.5px] text-ink-muted">
                {tr('This token was created in a previous session and cannot be displayed again. Click Regenerate token to issue a new one.')}
              </p>
            )}
          </div>

          {/* Scoped tokens */}
          <div className="mt-2 border-t border-line/60 pt-4">
            <div className="flex items-center gap-2">
              <KeyRound className="size-4 text-ink-muted" />
              <div>
                <h4 className="text-[13px] font-semibold text-ink">{tr('Scoped access tokens')}</h4>
                <p className="mt-0.5 text-[12px] text-ink-secondary">
                  {tr('Issue separate named tokens for each AI app, limited to specific agents and revocable at any time. Full tokens are shown only once.')}
                </p>
              </div>
            </div>

            {issuedToken && (
              <div className="mt-3 rounded-xl border border-status-online/30 bg-status-online/8 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-status-online-ink">
                    {tr('Copy “{label}” now — it will not be shown again', { label: issuedToken.label })}
                  </span>
                  <div className="flex items-center gap-1">
                    <IconButton
                      label={copied === 'issued-token' ? tr('Copied') : tr('Copy')}
                      onClick={() => copyText(issuedToken.token, 'issued-token')}
                    >
                      {copied === 'issued-token' ? <Check className="text-status-online" /> : <Copy />}
                    </IconButton>
                    <IconButton label={tr('Dismiss')} onClick={() => setIssuedToken(undefined)}>
                      <X />
                    </IconButton>
                  </div>
                </div>
                <code className="mt-2 block break-all rounded-lg bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink select-all">
                  {issuedToken.token}
                </code>
              </div>
            )}

            <div className="mt-3 flex flex-col gap-2 rounded-xl bg-main p-3 ring-1 ring-line/60">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  data-token-label-input="true"
                  value={tokenLabel}
                  disabled={busy}
                  onChange={(event) => setTokenLabel(event.target.value)}
                  placeholder={tr('Token name (e.g. Claude Desktop)')}
                  aria-label={tr('Token name (e.g. Claude Desktop)')}
                  className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] text-ink"
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !tokenLabel.trim() || allowedTargets.length === 0 || effectiveScopeKeys.size === 0}
                  onClick={issueScopedToken}
                >
                  <Plus />{tr('Issue token')}
                </Button>
              </div>
              {allowedTargets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11.5px] text-ink-muted">{tr('Scope:')}</span>
                  {options.filter((opt) => allowedSet.has(opt.id)).map((opt) => {
                    const activeScope = effectiveScopeKeys.has(opt.id)
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={activeScope}
                        disabled={busy}
                        onClick={() => toggleScopeTarget(opt.id)}
                        className={cn(
                          'rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition-colors',
                          activeScope
                            ? 'bg-accent-600/12 text-accent-700 ring-1 ring-accent-600/30'
                            : 'bg-surface text-ink-muted ring-1 ring-line hover:text-ink'
                        )}
                      >
                        {opt.kind === 'session' ? `${opt.name} · ${tr('Continue')}` : opt.name}
                      </button>
                    )
                  })}
                </div>
              )}
              {approvedMiniApps.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11.5px] text-ink-muted">{tr('Mini app scope:')}</span>
                  {approvedMiniApps.map((app) => {
                    const activeScope = miniAppScopeOverride === null || miniAppScopeOverride.has(app.id)
                    return (
                      <button
                        key={app.id}
                        type="button"
                        aria-pressed={activeScope}
                        disabled={busy}
                        onClick={() => toggleMiniAppScope(app.id)}
                        className={cn(
                          'rounded-full px-2.5 py-0.5 text-[11.5px] font-medium transition-colors',
                          activeScope
                            ? 'bg-accent-600/12 text-accent-700 ring-1 ring-accent-600/30'
                            : 'bg-surface text-ink-muted ring-1 ring-line hover:text-ink'
                        )}
                      >
                        {app.name}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {tokens.length > 0 && (
              <ul className="mt-2.5 flex flex-col divide-y divide-line/60 rounded-xl bg-main ring-1 ring-line/60">
                {tokens.map((item) => {
                  const revoked = item.revokedAtMs !== undefined
                  return (
                    <li key={item.id} className="flex items-center justify-between gap-3 px-3.5 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className={cn('truncate text-[12.5px] font-medium', revoked ? 'text-ink-muted line-through' : 'text-ink')}>
                            {tokenDisplayLabel(item, tr)}
                          </span>
                          <span
                            className={cn(
                              'rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                              revoked ? 'bg-sunken text-ink-muted' : 'bg-status-online/12 text-status-online-ink'
                            )}
                          >
                            {revoked ? tr('Revoked') : tr('Active')}
                          </span>
                        </div>
                        <span className="mt-0.5 block truncate text-[11px] text-ink-muted">
                          {item.kind === 'env'
                            ? tr('All allowed targets · from environment')
                            : tr('{count} targets in scope', { count: item.allowedTargets.length })}
                          {item.allowedMiniApps !== undefined
                            ? ` · ${tr('{count} mini apps in scope', { count: item.allowedMiniApps.length })}`
                            : ''}
                        </span>
                      </div>
                      {!revoked && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void runOp({ op: 'revokeToken', tokenId: item.id })}
                          className="text-status-error hover:bg-status-error/8"
                        >
                          {tr('Revoke')}
                        </Button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      </section>

      {/* Recent audit log */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <ScrollText className="mt-0.5 size-4 shrink-0 text-ink-muted" />
            <div>
              <h3 className="text-[14px] font-semibold text-ink">{tr('Recent audit log')}</h3>
              <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                {tr('Local record of external AI calls, policy decisions, and token scope checks. Secrets and full message bodies are never stored.')}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <IconButton label={tr('Refresh')} disabled={busy} onClick={() => void runOp({ op: 'listAuditLog' })}>
              <RefreshCw />
            </IconButton>
            <Button size="sm" variant="ghost" disabled={busy || auditLog.length === 0} onClick={() => void runOp({ op: 'clearAuditLog' })}>
              {tr('Clear')}
            </Button>
          </div>
        </div>

        {auditLog.length === 0 ? (
          <p className="mt-3 rounded-xl bg-main px-3.5 py-3 text-[12.5px] text-ink-muted ring-1 ring-line/60">
            {tr('No external AI API calls recorded yet.')}
          </p>
        ) : (
          <ul className="mt-3 flex max-h-[320px] flex-col divide-y divide-line/60 overflow-y-auto rounded-xl bg-main ring-1 ring-line/60">
            {auditLog.map((entry: DispatchAuditEntry) => (
              <li key={entry.id} className="px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                  <span className="text-ink-faint tabular-nums">
                    {new Date(entry.timestampMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  </span>
                  <span className="font-medium text-ink">{entry.tokenLabel}</span>
                  {entry.accessIdentity && (
                    <span className="rounded-full bg-accent-600/10 px-2 py-0.5 text-[10.5px] font-medium text-accent-700">
                      {entry.accessIdentity}
                    </span>
                  )}
                  <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">{entry.tool}</code>
                  <span className="text-ink-muted">{categoryLabel(entry.category, tr)}</span>
                  {entry.targetMode && (
                    <span
                      data-audit-target-mode={entry.targetMode}
                      className={cn(
                        'rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                        entry.targetMode === 'continue'
                          ? 'bg-status-attention/12 text-status-attention-ink'
                          : 'bg-sunken text-ink-muted'
                      )}
                    >
                      {entry.targetMode === 'continue' ? tr('Continue') : tr('Fresh')}
                    </span>
                  )}
                  <span className={cn('ml-auto rounded-full px-2 py-0.5 text-[10.5px] font-medium', decisionBadgeClass(entry.decision))}>
                    {decisionBadgeLabel(entry.decision, tr)}
                  </span>
                </div>
                {(entry.target || entry.summary) && (
                  <p className="mt-1 truncate text-[12px] text-ink-secondary" title={entry.summary ?? entry.target}>
                    {entry.target ? <span className="font-mono text-[11px] text-ink-muted">{entry.target} · </span> : null}
                    {entry.summary}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Dot setup steps */}
      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <h3 className="text-[14px] font-semibold text-ink">{tr('Connect from ChatGPT / Dot')}</h3>
        <ol className="mt-2.5 list-decimal space-y-1.5 pl-5 text-[12.5px] leading-relaxed text-ink-secondary">
          <li>{tr('Check the bots and rooms above. By default the connector listens on 127.0.0.1 only; for ChatGPT / Dot cloud access, explicitly choose Expose via public Cloudflare tunnel, Named domain (requires cloudflared, e.g. `brew install cloudflared` on macOS, `winget install --id Cloudflare.cloudflared` on Windows, or official apt/.deb/.rpm packages or binary on Linux), or Tailscale, then click Enable connector.')}</li>
          <li>{tr('In ChatGPT / Dot, open Settings → Connectors → Advanced / Developer mode, choose Add MCP server (custom connector), and paste the HTTPS MCP URL above.')}</li>
          <li>{tr('Set authentication to Bearer token (Authorization header) and paste the access token above.')}</li>
          <li>{tr('Start a private Dot chat and ask naturally, for example: "Use my BotArk research agent to summarize today’s AI news." Dot will call list_agents, delegate_task, and get_task_result for you.')}</li>
        </ol>

        <div className="mt-4 rounded-xl bg-main p-3.5 ring-1 ring-line/60">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-ink">{tr('Suggested Dot instruction')}</span>
            <IconButton
              label={copied === 'instruction' ? tr('Copied') : tr('Copy')}
              onClick={() => copyText(DISPATCH_DOT_INSTRUCTION, 'instruction')}
            >
              {copied === 'instruction' ? <Check className="text-status-online" /> : <Copy />}
            </IconButton>
          </div>
          <p className="mt-1.5 font-mono text-[12px] leading-relaxed text-ink-secondary">{DISPATCH_DOT_INSTRUCTION}</p>
        </div>
      </section>
    </div>
  )
}
