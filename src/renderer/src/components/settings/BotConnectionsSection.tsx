import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowLeft, Loader2, LogOut, MoreHorizontal, Pencil, Pin, PinOff, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { redactProxyCredentials, type PlatformConnectivityResult } from '@shared/platformConnectivity'
import { DsBotAccountsSettingsPanel } from '@/components/dsbot/DsBotAccountsSettingsPanel'
import { GeminiAccountsSettingsPanel } from '@/components/gemini/GeminiAccountsSettingsPanel'
import { QwenAccountsSettingsPanel } from '@/components/qwen/QwenAccountsSettingsPanel'
import { DoubaoAccountsSettingsPanel } from '@/components/doubao/DoubaoAccountsSettingsPanel'
import { HermesAccountsSettingsPanel } from '@/components/hermes/HermesAccountsSettingsPanel'
import { OrcaAccountsSettingsPanel } from '@/components/orca/OrcaAccountsSettingsPanel'
import { TodayAccountsSettingsPanel } from '@/components/today/TodayAccountsSettingsPanel'
import { FoAccountsSettingsPanel } from '@/components/fo/FoAccountsSettingsPanel'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { Select } from '@/components/ui/Select'
import { StatusBadge } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { formatConnectivityBadge, formatConnectivitySummary } from '@/lib/connectivityCopy'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import {
  PlatformAccountsSection,
  isOnlineStatus,
  PLATFORM_LABELS,
  useDotStoredMeta,
  type MuseProxyPool
} from './PlatformAccountsSection'
import {
  PLATFORM_SETTINGS_ENTRIES,
  isPlatformSettingsTab,
  platformSettingsEntryForTab
} from './settingsTabs'
import type { SettingsActivity, SettingsTab } from './SettingsView'

interface BotConnectionsSectionProps {
  active: boolean
  tab: SettingsTab
  accountsByPlatform: ReadonlyMap<PlatformId, BotAccount[]>
  botsByAccountId: ReadonlyMap<string, Bot[]>
  activity: SettingsActivity
  credentialRevision: number
  proxyPool: MuseProxyPool
  dot: Pick<ReturnType<typeof useDotStoredMeta>, 'dotMetaMap' | 'refresh'>
  onSelectTab: (tab: SettingsTab) => void
}

export function BotConnectionsSection({
  active,
  tab,
  accountsByPlatform,
  botsByAccountId,
  activity,
  credentialRevision,
  proxyPool,
  dot,
  onSelectTab
}: BotConnectionsSectionProps) {
  const tr = useT()
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const selectBot = useBotStore((s) => s.selectBot)
  const renameBot = useBotStore((s) => s.renameBot)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)
  const togglePinBot = useBotStore((s) => s.togglePinBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const removeBot = useBotStore((s) => s.removeBot)

  const [searchQuery, setSearchQuery] = useState('')
  const [platformFilter, setPlatformFilter] = useState<'all' | PlatformId>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline'>('all')
  const [editingBotId, setEditingBotId] = useState<string | null>(null)
  const [editingBotName, setEditingBotName] = useState('')
  const [openMenuBotId, setOpenMenuBotId] = useState<string | null>(null)
  const [confirmDeleteBotId, setConfirmDeleteBotId] = useState<string | null>(null)
  const [connectivity, setConnectivity] = useState<Record<string, PlatformConnectivityResult>>({})
  const [probingAccounts, setProbingAccounts] = useState<ReadonlySet<string>>(() => new Set())
  const cancelRename = useRef(false)
  const composingRename = useRef(false)
  const mounted = useRef(true)
  const inFlightProbes = useRef<Set<string>>(new Set())

  useEffect(() => {
    mounted.current = true
    const inFlight = inFlightProbes.current
    return () => {
      mounted.current = false
      inFlight.clear()
    }
  }, [])

  const probeAccountConnectivity = useCallback(async (accountId: string, platformId: PlatformId) => {
    const testPlatformConnectivity = getBridge()?.muse?.testPlatformConnectivity
    if (!testPlatformConnectivity || inFlightProbes.current.has(accountId)) return
    inFlightProbes.current.add(accountId)
    setProbingAccounts((prev) => new Set(prev).add(accountId))
    try {
      const result = await testPlatformConnectivity(accountId, platformId)
      if (mounted.current) setConnectivity((prev) => ({ ...prev, [accountId]: result }))
    } catch (err) {
      if (mounted.current) {
        setConnectivity((prev) => ({
          ...prev,
          [accountId]: {
            ok: false,
            platformId,
            egress: 'direct',
            reason: 'network',
            detail: redactProxyCredentials(err instanceof Error ? err.message : String(err)),
            checkedAt: Date.now()
          }
        }))
      }
    } finally {
      inFlightProbes.current.delete(accountId)
      if (mounted.current) {
        setProbingAccounts((prev) => {
          const next = new Set(prev)
          next.delete(accountId)
          return next
        })
      }
    }
  }, [])

  const filteredBots = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return bots.filter((bot) => {
      if (platformFilter !== 'all' && bot.platformId !== platformFilter) return false
      const acc = accounts[bot.activeAccountId]
      const isOnline = isOnlineStatus(acc?.status)
      if (statusFilter === 'online' && !isOnline) return false
      if (statusFilter === 'offline' && isOnline) return false
      if (!q) return true
      const hay = `${bot.name} ${acc?.displayName ?? ''} ${acc?.handle ?? ''} ${bot.activeAccountId}`.toLowerCase()
      return hay.includes(q)
    })
  }, [bots, accounts, searchQuery, platformFilter, statusFilter])

  const botCounts = new Map<PlatformId, number>()
  for (const bot of bots) botCounts.set(bot.platformId, (botCounts.get(bot.platformId) ?? 0) + 1)

  const showingPlatform = isPlatformSettingsTab(tab)
  const activePlatform = platformSettingsEntryForTab(tab)
  const platformEntries = PLATFORM_SETTINGS_ENTRIES.map((entry) => {
    const platformAccounts = accountsByPlatform.get(entry.id) ?? []
    return {
      ...entry,
      accounts: platformAccounts,
      onlineCount: platformAccounts.filter((account) => isOnlineStatus(account.status)).length
    }
  })

  const platformCards = (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
      {platformEntries.map((platform) => (
        <button
          key={platform.id}
          type="button"
          onClick={() => onSelectTab(platform.tab)}
          className="press flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 text-left shadow-hairline transition-colors hover:border-line-strong hover:bg-hover/50"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {platformIcon(platform.id) && (
              <img
                src={platformIcon(platform.id)}
                alt=""
                aria-hidden
                draggable={false}
                className="size-7 shrink-0 rounded-lg object-cover ring-1 ring-line"
              />
            )}
            <div className="min-w-0">
              <span className="block truncate text-[13.5px] font-semibold tracking-tight text-ink">
                {PLATFORM_LABELS[platform.id]}
              </span>
              <span className="block truncate text-[11px] text-ink-muted">{tr(platform.desc)}</span>
            </div>
          </div>
          <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
            {platform.onlineCount}/{platform.accounts.length}
          </span>
        </button>
      ))}
    </div>
  )

  return (
    <div
      className={cn(
        'flex-col gap-5',
        active ? 'flex animate-veil-in' : 'hidden'
      )}
      data-settings-panel="bot-connections"
    >
      {active && (!showingPlatform ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-[17px] font-semibold tracking-tight text-ink">
                {tr('Bot Connections')}
              </h2>
              <p className="mt-1 max-w-xl text-[13px] text-ink-secondary">
                {tr('Connect accounts, import credentials, and manage every bot in one place.')}
              </p>
            </div>
            <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
              <Plus className="size-3.5" />
              {tr('New bot')}
            </Button>
          </div>

          <div className="flex flex-col gap-2.5">
            <h3 className="text-[13px] font-semibold text-ink-secondary">{tr('Platforms')}</h3>
            {platformCards}
          </div>

          <div className="flex flex-col gap-2.5">
            <h3 className="text-[13px] font-semibold text-ink-secondary">
              {tr('All bots')}
              <span className="ml-1.5 text-[11px] font-normal text-ink-muted tabular-nums">
                {bots.length}
              </span>
            </h3>
            <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/40 px-4 py-2.5">
                <div className="relative min-w-[200px] flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted" />
                  <input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={tr('Search bots, emails, handles, or account IDs…')}
                    className="h-8 w-full rounded-xl border border-line bg-canvas pr-3 pl-8 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-accent-600"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Select
                    size="sm"
                    variant="pill"
                    value={platformFilter}
                    onValueChange={(next) => setPlatformFilter(next)}
                    className="min-w-36"
                    options={[
                      { value: 'all', label: tr('All platforms ({count})', { count: bots.length }) },
                      { value: 'meta-muse', label: `Meta Muse (${botCounts.get('meta-muse') ?? 0})` },
                      { value: 'dot', label: `ChatGPT Dot (${botCounts.get('dot') ?? 0})` },
                      { value: 'grok', label: `Grok Bot (${botCounts.get('grok') ?? 0})` },
                      { value: 'hark', label: `Hark Pro (${botCounts.get('hark') ?? 0})` },
                      { value: 'hermes', label: `Hermes (${botCounts.get('hermes') ?? 0})` },
                      { value: 'antigravity', label: `Antigravity (${botCounts.get('antigravity') ?? 0})` },
                      { value: 'cue', label: `Cue (${botCounts.get('cue') ?? 0})` },
                      { value: 'gemini', label: `Gemini API Key (${botCounts.get('gemini') ?? 0})` },
                      { value: 'qwen', label: `Qwen API Key (${botCounts.get('qwen') ?? 0})` },
                      { value: 'doubao', label: `Doubao API Key (${botCounts.get('doubao') ?? 0})` },
                      { value: 'gemini-web', label: `Gemini Web (${botCounts.get('gemini-web') ?? 0})` },
                      { value: 'ds-bot', label: `DS Bot (${botCounts.get('ds-bot') ?? 0})` },
                      { value: 'orca', label: `Orca (${botCounts.get('orca') ?? 0})` },
                      { value: 'today', label: `${PLATFORM_LABELS.today} (${botCounts.get('today') ?? 0})` },
                      { value: 'fo', label: `Fo (${botCounts.get('fo') ?? 0})` }
                    ]}
                  />
                  <Select
                    size="sm"
                    variant="pill"
                    value={statusFilter}
                    onValueChange={(next) => setStatusFilter(next)}
                    className="min-w-28"
                    options={[
                      { value: 'all', label: tr('All statuses') },
                      { value: 'online', label: tr('Online only') },
                      { value: 'offline', label: tr('Offline or unavailable') }
                    ]}
                  />
                </div>
              </div>

              {filteredBots.length === 0 ? (
                <div className="py-12 text-center">
                  <p className="text-[13.5px] font-medium text-ink">
                    {bots.length === 0 ? tr('No bots in this workspace yet') : tr('No bots match your filters')}
                  </p>
                  <p className="mt-1 text-[12px] text-ink-muted">
                    {bots.length === 0
                      ? tr('Add or import accounts from a platform tab. Credentials are encrypted using system storage.')
                      : tr('Clear the search or change the platform filter.')}
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-line">
                  {filteredBots.map((bot) => {
                    const acc = accounts[bot.activeAccountId]
                    const dotMeta = bot.platformId === 'dot' ? dot.dotMetaMap[bot.activeAccountId] : undefined
                    const isEditing = editingBotId === bot.id
                    const groupChat = isGroupChatBot(bot)
                    return (
                      <li
                        key={bot.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-hover/30"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <BotAvatar
                            seed={bot.id}
                            avatar={bot.avatar}
                            avatarShape={bot.avatarShape}
                            avatarColor={bot.avatarColor}
                            emoji={bot.emoji}
                            platformId={bot.platformId}
                            status={acc?.status ?? 'offline'}
                            size="md"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              {isEditing ? (
                                <form
                                  className="inline-flex items-center gap-1"
                                  onSubmit={(e) => {
                                    e.preventDefault()
                                    if (composingRename.current) return
                                    if (!cancelRename.current && editingBotName.trim()) {
                                      renameBot(bot.id, editingBotName.trim())
                                    }
                                    setEditingBotId(null)
                                  }}
                                >
                                  <input
                                    autoFocus
                                    value={editingBotName}
                                    onChange={(e) => setEditingBotName(e.target.value)}
                                    onCompositionStart={() => { composingRename.current = true }}
                                    onCompositionEnd={() => { composingRename.current = false }}
                                    onKeyDown={(e) => {
                                      if (composingRename.current || e.nativeEvent.isComposing || e.keyCode === 229) return
                                      if (e.key === 'Escape') {
                                        e.preventDefault()
                                        cancelRename.current = true
                                        setEditingBotId(null)
                                      }
                                    }}
                                    onBlur={() => {
                                      if (!cancelRename.current && editingBotName.trim()) {
                                        renameBot(bot.id, editingBotName.trim())
                                      }
                                      setEditingBotId(null)
                                    }}
                                    className="h-6 rounded border border-accent-600 bg-canvas px-2 text-[13px] font-medium text-ink outline-none"
                                  />
                                </form>
                              ) : (
                                <span className="truncate text-[14px] font-medium text-ink">{bot.name}</span>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  cancelRename.current = false
                                  composingRename.current = false
                                  setEditingBotId(bot.id)
                                  setEditingBotName(bot.name)
                                }}
                                className="rounded p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
                                title={tr('Rename bot')}
                              >
                                <Pencil className="size-3" />
                              </button>
                              <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary">
                                {platformIcon(bot.platformId) && (
                                  <img
                                    src={platformIcon(bot.platformId)}
                                    alt=""
                                    aria-hidden
                                    draggable={false}
                                    className="size-3 shrink-0 rounded-[3px] object-cover"
                                  />
                                )}
                                {PLATFORM_LABELS[bot.platformId] ?? bot.platformId}
                              </span>
                              {groupChat && (
                                <span className="rounded-md bg-accent-50 px-1.5 py-0.5 text-[10.5px] font-medium text-accent-600">
                                  {tr('Platform group')}
                                </span>
                              )}
                              {acc && <StatusBadge status={acc.status} />}
                              {acc && probingAccounts.has(acc.id) && (
                                <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                                  <Loader2 className="size-3 animate-spin" aria-hidden />
                                  {tr('connectivity.testing')}
                                </span>
                              )}
                              {acc && !probingAccounts.has(acc.id) && connectivity[acc.id] && (
                                <span
                                  data-testid={`connectivity-badge-${acc.id}`}
                                  title={formatConnectivitySummary(connectivity[acc.id]!, tr)}
                                  className={cn(
                                    'inline-flex items-center rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums',
                                    connectivity[acc.id]!.ok
                                      ? 'bg-status-online/10 text-status-online-ink'
                                      : 'bg-status-error/10 text-status-error'
                                  )}
                                >
                                  {formatConnectivityBadge(connectivity[acc.id]!, tr)}
                                </span>
                              )}
                              {dotMeta?.hasRefreshToken && (
                                <span className="rounded-md bg-status-online/10 px-1.5 py-0.5 text-[10.5px] font-medium text-status-online-ink">
                                  {tr('Automatic token renewal')}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11.5px] text-ink-muted">
                              <span className="font-mono text-[11px]">
                                {acc?.handle || dotMeta?.handle || PLATFORM_LABELS[bot.platformId]}
                              </span>
                              {dotMeta?.planType && (
                                <>
                                  <span>·</span>
                                  <span className="uppercase">{dotMeta.planType}</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {!groupChat && (
                            <Select
                              size="xs"
                              variant="pill"
                              value={bot.groupId}
                              onValueChange={(next) => moveBotToGroup(bot.id, next)}
                              title={tr('Change group')}
                              className="max-w-32"
                              options={groups.map((g) => ({ value: g.id, label: g.name }))}
                            />
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setSettingsOpen(false)
                              selectBot(bot.id)
                            }}
                          >
                            {tr('Chat')}
                          </Button>
                          <Menu
                            open={openMenuBotId === bot.id}
                            onOpenChange={(open) => {
                              setOpenMenuBotId((current) => (open ? bot.id : current === bot.id ? null : current))
                              setConfirmDeleteBotId((current) => (open ? null : current === bot.id ? null : current))
                            }}
                          >
                            <MenuTrigger
                              aria-label={tr('More actions for {name}', { name: bot.name })}
                              className="press-icon grid size-7 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
                            >
                              <MoreHorizontal className="size-4" />
                            </MenuTrigger>
                            <MenuContent align="end" side="bottom" className="min-w-40">
                              {(!groupChat || bot.pinned) && (
                                <MenuItem onSelect={() => togglePinBot(bot.id)}>
                                  {bot.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
                                  {bot.pinned ? tr('Unpin') : tr('Pin to sidebar')}
                                </MenuItem>
                              )}
                              {acc && getBridge()?.muse?.testPlatformConnectivity && (
                                <MenuItem
                                  disabled={probingAccounts.has(acc.id)}
                                  onSelect={() => void probeAccountConnectivity(acc.id, bot.platformId)}
                                >
                                  <Activity aria-hidden /> {tr('connectivity.test')}
                                </MenuItem>
                              )}
                              {acc && (
                                <MenuItem
                                  disabled={acc.pending}
                                  onSelect={() => void connectAccount(acc.id)}
                                >
                                  <RefreshCw aria-hidden /> {tr('Reconnect')}
                                </MenuItem>
                              )}
                              {acc && (
                                <MenuItem
                                  disabled={acc.pending}
                                  onSelect={() => void signOutAccount(acc.id)}
                                >
                                  <LogOut aria-hidden /> {tr('Sign out')}
                                </MenuItem>
                              )}
                              <MenuSeparator />
                              <MenuItem
                                danger
                                className={cn(confirmDeleteBotId === bot.id && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
                                onSelect={(event) => {
                                  if (confirmDeleteBotId !== bot.id) {
                                    event.preventDefault()
                                    setConfirmDeleteBotId(bot.id)
                                    return
                                  }
                                  void removeBot(bot.id)
                                }}
                              >
                                <Trash2 aria-hidden /> {confirmDeleteBotId === bot.id ? tr('Click again to delete') : tr('Delete bot')}
                              </MenuItem>
                            </MenuContent>
                          </Menu>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => onSelectTab('bot-connections')}
                className="press inline-flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                {tr('Bot Connections')}
              </button>
              <h2 className="mt-2 text-[17px] font-semibold tracking-tight text-ink">
                {activePlatform ? PLATFORM_LABELS[activePlatform.id] : tr('Bot Connections')}
              </h2>
            </div>
            <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
              <Plus className="size-3.5" />
              {tr('New bot')}
            </Button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {platformEntries.map((platform) => {
              const selected = tab === platform.tab
              return (
                <button
                  key={platform.id}
                  type="button"
                  onClick={() => onSelectTab(platform.tab)}
                  aria-current={selected ? 'page' : undefined}
                  className={cn(
                    'press inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[12px] font-medium transition-colors',
                    selected
                      ? 'border-accent-600/40 bg-accent-50 text-accent-600'
                      : 'border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  {platformIcon(platform.id) && (
                    <img
                      src={platformIcon(platform.id)}
                      alt=""
                      aria-hidden
                      draggable={false}
                      className="size-4 shrink-0 rounded-[4px] object-cover ring-1 ring-line"
                    />
                  )}
                  <span className="truncate">{PLATFORM_LABELS[platform.id]}</span>
                  <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-muted tabular-nums">
                    {platform.accounts.length}
                  </span>
                </button>
              )
            })}
          </div>
        </>
      ))}

      <PlatformAccountsSection
        tab={tab}
        accountsByPlatform={accountsByPlatform}
        botsByAccountId={botsByAccountId}
        activity={activity}
        credentialRevision={credentialRevision}
        proxyPool={proxyPool}
        dot={dot}
      />
      {tab === 'gemini-accounts' && <GeminiAccountsSettingsPanel />}
      {tab === 'qwen-accounts' && <QwenAccountsSettingsPanel />}
      {tab === 'doubao-accounts' && <DoubaoAccountsSettingsPanel />}
      {tab === 'hermes-accounts' && <HermesAccountsSettingsPanel />}
      {tab === 'ds-bot-accounts' && <DsBotAccountsSettingsPanel />}
      {tab === 'orca-accounts' && <OrcaAccountsSettingsPanel />}
      {tab === 'today-accounts' && <TodayAccountsSettingsPanel />}
      {tab === 'fo-accounts' && <FoAccountsSettingsPanel />}
    </div>
  )
}
