import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { GeminiInfoSections } from '@/components/gemini/GeminiInfoSections'
import { QwenInfoSections } from '@/components/qwen/QwenInfoSections'
import { DoubaoInfoSections } from '@/components/doubao/DoubaoInfoSections'
import { GeminiWebAccountSection, GeminiWebConversationsSection } from '@/components/gemini-web/GeminiWebInfoSections'
import { setRoomAdministrator, useRooms } from '@/rooms/roomStore'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Pencil, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { TodayQuotaSection, TodayIdeasSection, TodayConnectorsSection, TodayTasksSection, TodayAutomationsSection, TodayMemoriesSection } from '@/components/today/TodayInfoSections'
import { ApprovalsSection } from '@/components/muse/ApprovalsSection'
import { AgentDiagnosticSection } from '@/components/muse/AgentDiagnosticSection'
import { ComputerSection } from '@/components/muse/ComputerSection'
import { GoalsSection } from '@/components/muse/GoalsSection'
import { IdeaCardsSection } from '@/components/muse/IdeaCardsSection'
import {
  GrokAccountAuthSection,
  GrokAgentsAndRoomsSection,
  GrokAutomationsSection,
  GrokComputerSection,
  GrokConnectorsAndMcpSection,
  GrokFilesSection,
  GrokMemoriesAndSkillsSection,
  GrokMembersSection,
  GrokSessionsSection,
  GrokTasksAndSubagentsSection
} from '@/components/grok/GrokInfoSections'
import {
  HarkBillingSection,
  HarkComputerSection,
  HarkConnectorsSection,
  HarkConversationsSection,
  HarkHomeCardsSection,
  HarkInviteAndSessionsSection,
  HarkLibrarySection,
  HarkScheduledTasksSection
} from '@/components/hark/HarkInfoSections'
import {
  DotCredentialsAndQuotaSection,
  DotGoalAndThreadsSection,
  DotLibrarySection,
  DotOrbitProfilesSection
} from '@/components/dot/DotInfoSections'
import {
  HermesJobsSection,
  HermesServerSection,
  HermesSessionsSection,
  HermesSkillsSection,
  HermesToolsetsSection
} from '@/components/hermes/HermesInfoSections'
import {
  AntigravityAccountAndModelSection,
  AntigravityAgentsSection,
  AntigravityConversationsSection,
  AntigravityEnvironmentsSection
} from '@/components/antigravity/AntigravityInfoSections'
import {
  CueAccountAuthSection,
  CueAgentContactsSection,
  CueAgentsSection,
  CueAutomationsSection,
  CueComputerSection,
  CueConnectorsSection,
  CueFilesSection,
  CueOverviewSection,
  CueSessionsSection,
  CueSkillsSection
} from '@/components/cue/CueInfoSections'
import {
  DsBotMemorySection,
  DsBotQuestionsSection,
  DsBotSchedulesSection,
  DsBotServerSection,
  DsBotTeamRosterSection,
  DsBotUsageSection
} from '@/components/dsbot/DsBotInfoSections'
import { MemorySection } from '@/components/muse/MemorySection'
import { PermissionsSection } from '@/components/muse/PermissionsSection'
import { SkillsSection } from '@/components/muse/SkillsSection'
import { ConnectorsSection } from '@/components/muse/ConnectorsSection'
import { FilesSection } from '@/components/muse/FilesSection'
import { InviteSection } from '@/components/muse/InviteSection'
import { PeersSection } from '@/components/muse/PeersSection'
import { SharedAgentsSection } from '@/components/muse/SharedAgentsSection'
import { ProxySection } from '@/components/muse/ProxySection'
import { BackgroundOnlineSection } from '@/components/muse/BackgroundOnlineSection'
import { QuotaSection } from '@/components/muse/QuotaSection'
import { SchedulesSection } from '@/components/muse/SchedulesSection'
import { SessionsSection } from '@/components/muse/SessionsSection'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { useGlide } from '@/hooks/useGlide'
import { useTransitionPresence } from '@/hooks/useTransitionPresence'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { getBotAccounts } from '@/lib/selectors'
import { shortcutLabel } from '@/lib/shortcuts'
import { openSidebarVisibilitySettings } from '@/lib/sidebarEntryNavigation'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'
import {
  isSidebarEntryVisible,
  shouldShowSidebarHint,
  type SidebarEntryContext,
  type SidebarEntryId
} from '@shared/sidebarVisibility'
import type { Bot, BotAccount } from '@/types'
import { AccountList } from './AccountList'
import { MemoryEditor } from './MemoryEditor'
import { EmptyLine, Section, SectionsCollapsed } from './Section'
import {
  getPlatformInspector,
  resolveInspectorTab,
  type InspectorTabId,
  type InspectorTabSpec
} from './platformInspector'
import { t } from '@/lib/i18n'

const STATUS_LABEL: Record<string, string> = {
  online: 'Online',
  busy: 'Busy',
  attention: 'Needs attention',
  offline: 'Offline',
  error: 'Error'
}
const STATUS_DOT: Record<string, string> = {
  online: 'bg-status-online',
  busy: 'bg-status-attention',
  attention: 'bg-status-attention',
  offline: 'bg-ink-muted',
  error: 'bg-status-error'
}

/** Compact header row: avatar (click: appearance editor), name (click: rename), status, platform & protocol badge. */
function BotHero({ bot, account }: { bot: Bot; account?: BotAccount }) {
  const renameBot = useBotStore((s) => s.renameBot)
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const [editing, setEditing] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const inspector = getPlatformInspector(bot.platformId)
  const status = account?.status ?? 'offline'

  return (
    <div className="flex shrink-0 items-center gap-3 px-4 pb-3">
      <button
        type="button"
        onClick={() => setAvatarEditorOpen(true)}
        aria-label={t('Bot appearance')}
        title={t('Bot appearance')}
        className={cn(
          'press-icon shrink-0',
          isClaude ? 'flex size-11 items-center justify-center rounded-xl border border-line bg-surface' : 'rounded-full'
        )}
      >
        <span key={`${bot.avatar ?? 'mark'}:${bot.avatarShape ?? ''}:${bot.avatarColor ?? ''}`} className="inline-flex animate-mark-pop">
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            status={status}
            isWorking={typing}
            followPointer
            size="md"
            ringClassName="ring-main"
          />
        </span>
      </button>
      <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} />
      <div className="min-w-0 flex-1">
        {editing ? (
          <InlineEdit
            value={bot.name}
            label={t('Bot name')}
            className="h-7 text-[15px] font-semibold"
            onCommit={(name) => renameBot(bot.id, name)}
            onDone={() => setEditing(false)}
          />
        ) : (
          <p className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">{bot.name}</p>
        )}
        <p className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-secondary">
          <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT[status] ?? 'bg-ink-muted')} />
          <span className="shrink-0">{t(STATUS_LABEL[status] ?? status)}</span>
          <span className={cn('truncate text-ink-muted', isClaude && 'font-mono text-[11px]')}>· {inspector.displayName}</span>
        </p>
      </div>
      <IconButton label={t('Rename')} className="shrink-0" onClick={() => setEditing(true)}>
        <Pencil />
      </IconButton>
    </div>
  )
}

function Tabs({
  tabs,
  platformKey,
  tab,
  onChange
}: {
  tabs: ReadonlyArray<InspectorTabSpec>
  platformKey: string
  tab: InspectorTabId
  onChange: (tab: InspectorTabId) => void
}) {
  const glide = useGlide<HTMLDivElement>(`${platformKey}:${tab}:${tabs.length}`, { axis: 'x' })
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  return (
    <div
      ref={glide.ref}
      role="tablist"
      aria-label={t('Details panels')}
      className={cn(
        'relative mx-4 flex shrink-0 p-0.5',
        isClaude ? 'rounded-lg border border-line bg-main' : 'rounded-[10px] bg-hover'
      )}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const delta = event.key === 'ArrowRight' ? 1 : -1
        const idx = Math.max(0, tabs.findIndex((item) => item.id === tab))
        const next = tabs[(idx + delta + tabs.length) % tabs.length]!.id
        onChange(next)
        glide.ref.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
      }}
    >
      {glide.thumb && (
        <span aria-hidden className="absolute top-0.5 bottom-0.5 rounded-lg bg-surface shadow-float" style={glide.thumb} />
      )}
      {tabs.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="tab"
          data-tab={id}
          aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={cn(
            'press relative h-[30px] min-w-0 flex-1 rounded-lg px-1 text-[12px] tracking-tight whitespace-nowrap transition-colors',
            tab === id ? 'text-ink' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t(label)}
        </button>
      ))}
    </div>
  )
}

function NotesAndProxyCollapsed({
  bot,
  onUpdateNotes,
  extraBeforeProxy
}: {
  bot: Bot
  onUpdateNotes: (botId: string, notes: string) => void
  extraBeforeProxy?: React.ReactNode
}) {
  return (
    <SectionsCollapsed>
      {extraBeforeProxy}
      {bot.activeAccountId && <ProxySection accountId={bot.activeAccountId} />}
      {bot.activeAccountId && bot.platformId === 'meta-muse' && <BackgroundOnlineSection accountId={bot.activeAccountId} />}
      <Section title={t('Notes')} count={(bot.memory ?? []).length || undefined}>
        <div className="flex flex-col gap-2">
          <MemoryEditor bot={bot} />
          <textarea
            value={bot.notes}
            onChange={(event) => onUpdateNotes(bot.id, event.target.value)}
            placeholder={t('Private notes')}
            aria-label={t('Notes')}
            rows={2}
            className="block w-full resize-none border-t border-line pt-2 bg-transparent text-[12.5px] leading-[18px] text-ink outline-none placeholder:text-ink-muted"
          />
        </div>
      </Section>
    </SectionsCollapsed>
  )
}

function SignInRequiredSection({
  title,
  platformName,
  bot,
  accounts
}: {
  title: string
  platformName: string
  bot: Bot
  accounts: BotAccount[]
}) {
  return (
    <>
      <Section title={title}>
        <EmptyLine>{t('Sign in to {name} to use this panel', { name: platformName })}</EmptyLine>
      </Section>
      <Section title={t('Accounts')} flush>
        <AccountList bot={bot} accounts={accounts} />
      </Section>
    </>
  )
}

export function InfoPanel() {
  const open = useBotStore((s) => s.infoPanelOpen && !s.settingsOpen)
  const { ref, present } = useTransitionPresence(open)
  const bot = useBotStore((s) => present ? s.bots.find((b) => b.id === s.selectedBotId) : undefined)
  const [requestedTab, setTab] = useState<InspectorTabId>('overview')

  return bot ? (
    <div
      ref={ref}
      inert={!open}
      className={cn('flex min-h-0 flex-1 flex-col transition-opacity duration-150 motion-reduce:transition-none', !open && 'opacity-0')}
    >
      <OpenInfoPanel bot={bot} requestedTab={requestedTab} setTab={setTab} />
    </div>
  ) : null
}

function OpenInfoPanel({
  bot,
  requestedTab,
  setTab
}: {
  bot: Bot
  requestedTab: InspectorTabId
  setTab: (tab: InspectorTabId) => void
}) {
  useDesktopLocale()
  const [activeAccount, ...accounts] = useBotStore(
    useShallow((s) => [s.accounts[bot.activeAccountId], ...getBotAccounts(bot, s.accounts)] as const)
  )
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const updateNotes = useBotStore((s) => s.updateNotes)
  const coordinationRoomId = useRooms((s) => s.rooms.find((r) => r.coordinatorId === bot.id)?.id)
  const inspector = getPlatformInspector(bot.platformId)
  const activeTab = resolveInspectorTab(bot.platformId, requestedTab)
  const activeTabLabel = inspector.tabs.find((item) => item.id === activeTab)?.label ?? 'Overview'

  const prefs = useSidebarVisibilityStore((s) => s.prefs)
  const hydrated = useSidebarVisibilityStore((s) => s.hydrated)
  const activeEntry = useSidebarVisibilityStore((s) => s.activeEntry)
  const closeEntry = useSidebarVisibilityStore((s) => s.closeEntry)
  const dismissHint = useSidebarVisibilityStore((s) => s.dismissHint)
  const museRpcAvailable = Boolean(getBridge()?.muse?.rpc)
  const entryContext = useMemo<SidebarEntryContext>(
    () => ({
      botPlatformId: bot.platformId,
      accountPlatformId: activeAccount?.platformId,
      museRpcAvailable
    }),
    [bot.platformId, activeAccount?.platformId, museRpcAvailable]
  )
  const visibleActiveEntry =
    hydrated && activeEntry && isSidebarEntryVisible(prefs, activeEntry, entryContext) ? activeEntry : null
  const [revealKeys, setRevealKeys] = useState<Partial<Record<SidebarEntryId, number>>>({})
  const [pendingReveal, setPendingReveal] = useState<{ entry: SidebarEntryId; seq: number } | null>(null)
  const revealSeq = useRef(0)
  const entryRefs = useRef<Partial<Record<SidebarEntryId, HTMLDivElement | null>>>({})

  // Keep the inspector off hidden/unsupported panels: fall back to Overview and
  // hand focus back to the conversation. For visible panels jumped to from ⌘K,
  // queue a reveal that runs once the Overview DOM has committed.
  useEffect(() => {
    if (!hydrated || !activeEntry) return
    if (!visibleActiveEntry) {
      setPendingReveal(null)
      closeEntry()
      setTab('overview')
      if (!useBotStore.getState().settingsOpen && typeof window !== 'undefined') {
        window.dispatchEvent?.(new Event('bothub:focus-composer'))
      }
      return
    }
    setTab('overview')
    setPendingReveal({ entry: visibleActiveEntry, seq: ++revealSeq.current })
  }, [hydrated, activeEntry, visibleActiveEntry, closeEntry, setTab])

  // Apply the queued reveal only after Overview is mounted: a freshly mounted
  // Section must observe revealKey *changing* (it ignores its initial value),
  // and the scroll target only exists in the DOM after the tab switch commits.
  useEffect(() => {
    if (!pendingReveal || activeTab !== 'overview') return
    const { entry, seq } = pendingReveal
    setPendingReveal(null)
    if (!isSidebarEntryVisible(prefs, entry, entryContext)) return
    setRevealKeys((prev) => ({ ...prev, [entry]: seq }))
    entryRefs.current[entry]?.scrollIntoView?.({ block: 'nearest' })
  }, [pendingReveal, activeTab, prefs, entryContext])

  const showEntry = (entry: SidebarEntryId): boolean =>
    hydrated && Boolean(bot.activeAccountId) && isSidebarEntryVisible(prefs, entry, entryContext)

  const entryProps = (entry: SidebarEntryId) => ({
    revealKey: revealKeys[entry],
    onOpenChange: (open: boolean) => {
      const store = useSidebarVisibilityStore.getState()
      if (open) store.openEntry(entry)
      else if (store.activeEntry === entry) store.closeEntry()
    }
  })

  const wrapEntry = (entry: SidebarEntryId, node: React.ReactNode) => (
    <div
      key={entry}
      data-sidebar-entry={entry}
      ref={(el) => {
        entryRefs.current[entry] = el
      }}
    >
      {node}
    </div>
  )

  const collapsedMuseEntries = (['goals', 'suggestions', 'museMemory', 'museSkills'] as const).filter(showEntry)
  const isMuseOverview = activeTab === 'overview' && bot.platformId === 'meta-muse' && Boolean(bot.activeAccountId)

  return (
    <>
      <PaneHeader className="pr-3">
        <IconButton
          label={t('Close details')}
          shortcut={shortcutLabel('I')}
          className="no-drag ml-auto"
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className={cn('min-h-0 flex-1 overflow-y-auto', isMuseOverview ? 'flex flex-col' : 'pb-4')}>
        <BotHero key={bot.id} bot={bot} account={activeAccount} />
        <Tabs
          tabs={inspector.tabs}
          platformKey={bot.platformId}
          tab={activeTab}
          onChange={(next) => {
            closeEntry()
            setTab(next)
          }}
        />

        <div
          key={`${bot.id}:${activeTab}`}
          className={cn(
            'animate-pane-in',
            isMuseOverview && 'flex min-h-0 flex-1 flex-col [&>*:not([data-section-constrain])]:shrink-0'
          )}
        >
          {activeTab === 'overview' ? (
            <>
              <Section title={desktopCopy("协作调度", "Collaboration")}>
                <label className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" checked={Boolean(coordinationRoomId)}
                    onChange={(e) => setRoomAdministrator(bot.id, e.target.checked)} />{desktopCopy("设为管理员", "Set as Administrator")}</label>
                {coordinationRoomId && (
                  <button type="button" className="mt-2 text-[12px] text-accent-600"
                    onClick={() => useBotStore.getState().selectBot(coordinationRoomId)}>{desktopCopy("打开调度对话", "Open coordination chat")}</button>
                )}
              </Section>
              {bot.platformId === 'today' && bot.activeAccountId && (
                <>
                  <TodayQuotaSection accountId={bot.activeAccountId} />
                  <TodayIdeasSection accountId={bot.activeAccountId} />
                  <TodayConnectorsSection accountId={bot.activeAccountId} />
                  <TodayTasksSection accountId={bot.activeAccountId} />
                  <TodayAutomationsSection accountId={bot.activeAccountId} />
                  <TodayMemoriesSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'meta-muse' && bot.activeAccountId && (
                <>
                  <QuotaSection accountId={bot.activeAccountId} />
                  <ApprovalsSection accountId={bot.activeAccountId} />
                  <SessionsSection accountId={bot.activeAccountId} />
                  <SchedulesSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'grok' && bot.activeAccountId && (
                <>
                  <GrokAccountAuthSection accountId={bot.activeAccountId} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="grok" />
                  <GrokSessionsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <GrokTasksAndSubagentsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                  <GrokAutomationsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                  <GrokMemoriesAndSkillsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                </>
              )}
              {bot.platformId === 'hark' && bot.activeAccountId && (
                <>
                  <HarkBillingSection accountId={bot.activeAccountId} />
                  <HarkHomeCardsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HarkConversationsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HarkScheduledTasksSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'dot' && bot.activeAccountId && (
                <>
                  <DotCredentialsAndQuotaSection accountId={bot.activeAccountId} botId={bot.id} />
                  <DotOrbitProfilesSection accountId={bot.activeAccountId} botId={bot.id} />
                </>
              )}
              {bot.platformId === 'gemini' && <GeminiInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'qwen' && <QwenInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'doubao' && <DoubaoInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'gemini-web' && bot.activeAccountId && (
                <>
                  <GeminiWebAccountSection accountId={bot.activeAccountId} />
                  <GeminiWebConversationsSection
                    botId={bot.id}
                    accountId={bot.activeAccountId}
                    activeSessionId={bot.activeSessionId}
                  />
                </>
              )}
              {bot.platformId === 'hermes' && bot.activeAccountId && (
                <>
                  <HermesServerSection accountId={bot.activeAccountId} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="hermes" />
                  <HermesSessionsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HermesJobsSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'antigravity' && bot.activeAccountId && (
                <>
                  <AntigravityAccountAndModelSection accountId={bot.activeAccountId} />
                  <AntigravityConversationsSection
                    botId={bot.id}
                    accountId={bot.activeAccountId}
                    activeSessionId={bot.activeSessionId}
                  />
                </>
              )}
              {bot.platformId === 'cue' && bot.activeAccountId && (
                <>
                  <CueAccountAuthSection accountId={bot.activeAccountId} />
                  <CueOverviewSection bot={bot} account={activeAccount} />
                  <CueSessionsSection accountId={bot.activeAccountId} bot={bot} />
                  <CueAutomationsSection accountId={bot.activeAccountId} />
                  <CueSkillsSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'ds-bot' && bot.activeAccountId && (
                <>
                  <DsBotServerSection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="ds-bot" />
                  <DsBotQuestionsSection accountId={bot.activeAccountId} />
                  <DsBotUsageSection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
                  <DsBotSchedulesSection accountId={bot.activeAccountId} />
                </>
              )}

              <Section title={t('Accounts')} flush>
                <AccountList bot={bot} accounts={accounts} />
              </Section>

              {showEntry('connectors') &&
                wrapEntry('connectors', <ConnectorsSection accountId={bot.activeAccountId} {...entryProps('connectors')} />)}
              {bot.platformId === 'hark' && bot.activeAccountId && (
                <HarkConnectorsSection accountId={bot.activeAccountId} />
              )}

              {hydrated && shouldShowSidebarHint(prefs, entryContext) && (
                <div
                  data-sidebar-hint
                  className="mx-3 mt-2.5 flex items-center gap-1.5 rounded-xl border border-line bg-surface px-3 py-2"
                >
                  <p className="min-w-0 flex-1 text-[12px] leading-[17px] text-ink-secondary">
                    {t('Some advanced entries are hidden to keep this panel tidy.')}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void dismissHint().catch(() => undefined)
                      openSidebarVisibilitySettings()
                    }}
                    className="press shrink-0 rounded-lg px-2 py-1 text-[12px] font-medium text-accent-600 hover:bg-hover"
                  >
                    {t('Customize')}
                  </button>
                  <IconButton
                    label={t('Dismiss')}
                    className="shrink-0"
                    onClick={() => void dismissHint().catch(() => undefined)}
                  >
                    <X />
                  </IconButton>
                </div>
              )}

              <NotesAndProxyCollapsed
                bot={bot}
                onUpdateNotes={updateNotes}
                extraBeforeProxy={
                  collapsedMuseEntries.length > 0 ? (
                    <>
                      {collapsedMuseEntries.map((entry) => {
                        if (entry === 'goals') {
                          return wrapEntry('goals', <GoalsSection accountId={bot.activeAccountId} {...entryProps('goals')} />)
                        }
                        if (entry === 'suggestions') {
                          return wrapEntry(
                            'suggestions',
                            <IdeaCardsSection accountId={bot.activeAccountId} {...entryProps('suggestions')} />
                          )
                        }
                        if (entry === 'museMemory') {
                          return wrapEntry(
                            'museMemory',
                            <MemorySection accountId={bot.activeAccountId} {...entryProps('museMemory')} />
                          )
                        }
                        return wrapEntry(
                          'museSkills',
                          <SkillsSection accountId={bot.activeAccountId} {...entryProps('museSkills')} />
                        )
                      })}
                    </>
                  ) : undefined
                }
              />
            </>
          ) : !bot.activeAccountId ? (
            <SignInRequiredSection
              title={t(activeTabLabel)}
              platformName={inspector.displayName}
              bot={bot}
              accounts={accounts}
            />
          ) : activeTab === 'memory' ? (
            bot.platformId === 'ds-bot' ? (
              <DsBotMemorySection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
            ) : (
              <DotGoalAndThreadsSection accountId={bot.activeAccountId} />
            )
          ) : activeTab === 'library' ? (
            bot.platformId === 'meta-muse' ? (
              <FilesSection accountId={bot.activeAccountId} />
            ) : bot.platformId === 'grok' ? (
              <GrokFilesSection
                accountId={bot.activeAccountId}
                agentId={bot.selectedAgentId}
              />
            ) : bot.platformId === 'cue' ? (
              <CueFilesSection
                accountId={bot.activeAccountId}
                sessionId={bot.activeSessionId}
              />
            ) : bot.platformId === 'hark' ? (
              <HarkLibrarySection botId={bot.id} key={bot.activeAccountId + (bot.activeSessionId ?? '')} accountId={bot.activeAccountId} />
            ) : (
              <DotLibrarySection accountId={bot.activeAccountId} />
            )
          ) : activeTab === 'computer' ? (
            bot.platformId === 'meta-muse' ? (
              <>
                <ComputerSection accountId={bot.activeAccountId} />
                <PermissionsSection accountId={bot.activeAccountId} />
                <SectionsCollapsed>
                  <AgentDiagnosticSection accountId={bot.activeAccountId} />
                </SectionsCollapsed>
              </>
            ) : bot.platformId === 'grok' ? (
              <>
                <GrokComputerSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                />
                <GrokConnectorsAndMcpSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                />
              </>
            ) : bot.platformId === 'cue' ? (
              <>
                <CueComputerSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                  sessionId={bot.activeSessionId}
                />
                <CueConnectorsSection accountId={bot.activeAccountId} />
              </>
            ) : bot.platformId === 'hermes' ? (
              <>
                <HermesSkillsSection accountId={bot.activeAccountId} />
                <HermesToolsetsSection accountId={bot.activeAccountId} />
              </>
            ) : bot.platformId === 'antigravity' ? (
              <AntigravityEnvironmentsSection accountId={bot.activeAccountId} />
            ) : (
              <HarkComputerSection key={bot.activeAccountId + (bot.activeSessionId ?? '')} accountId={bot.activeAccountId} botId={bot.id} />
            )
          ) : (
            /* activeTab === 'members' — Muse Sharing / Grok & Cue Agents / Hark Devices / Antigravity Agents */
            <>
              {bot.platformId === 'meta-muse' ? (
                <>
                  <SharedAgentsSection accountId={bot.activeAccountId} />
                  <InviteSection accountId={bot.activeAccountId} />
                  <SectionsCollapsed>
                    <PeersSection accountId={bot.activeAccountId} />
                  </SectionsCollapsed>
                </>
              ) : bot.platformId === 'grok' ? (
                <>
                  <GrokAgentsAndRoomsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <GrokMembersSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                </>
              ) : bot.platformId === 'cue' ? (
                <>
                  <CueAgentsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <CueAgentContactsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    sessionId={bot.activeSessionId}
                  />
                </>
              ) : bot.platformId === 'antigravity' ? (
                <AntigravityAgentsSection accountId={bot.activeAccountId} />
              ) : bot.platformId === 'ds-bot' ? (
                <DsBotTeamRosterSection accountId={bot.activeAccountId} />
              ) : (
                <HarkInviteAndSessionsSection accountId={bot.activeAccountId} />
              )}
            </>
          )}
          {isMuseOverview && <div aria-hidden className="h-4 shrink-0" />}
        </div>
      </div>
    </>
  )
}
