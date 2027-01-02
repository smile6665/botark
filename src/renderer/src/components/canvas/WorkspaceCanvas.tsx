import { useCallback, useMemo, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, Coffee, CornerDownLeft, Search, Send } from 'lucide-react'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { AccountAvatar } from '@/components/ui/Avatar'
import { ArkPromptSparkSvg, ArkRelayOrbSvg, ArkWorkspaceVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { t } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { submitCanvasBrief, openCanvasSource } from './canvasNavigation'
import { ArtifactsGallery } from './ArtifactsGallery'
import { NeedsYouCard } from './NeedsYouCard'
import { WorkingNowCard } from './WorkingNowCard'
import { useWorkspaceApprovals } from './useWorkspaceApprovals'
import { ScheduledPromptsCard } from '@/components/schedules/ScheduledPromptsCard'
import { LiveRunsPanel } from '@/components/workspace/LiveRunsPanel'
import { QuotaOverviewStrip } from '@/components/workspace/QuotaOverviewStrip'
import { collectWorkspaceDecisionItems, WorkspaceDecisionInbox } from '@/components/workspace/DecisionInbox'
import { WorkspaceRoomsCard } from './WorkspaceRoomsCard'
import { useNormalizedQuotas, useQuotaSnapshots } from '@/components/workspace/quotaSnapshotStore'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useRooms } from '@/rooms/roomStore'
import {
  collectArtifacts,
  collectNeedsYou,
  collectWorkingNow,
  memoizeWorkspaceSelector,
  summarizeCanvas,
  type ArtifactItem,
  type CollectArtifactsInput,
  type CollectNeedsYouInput,
  type CollectWorkingNowInput,
  type NeedsYouItem,
  type WorkingItem
} from '@/workspace/canvasModel'
import type { BotAccount } from '@/types'
import type { DecisionItem } from '@/workspace/decisionsModel'
import {
  buildBriefTargets,
  canSubmitBrief,
  formatCanvasSummaryLine,
  greetingPeriodForHour,
  needsYouSource,
  pickDefaultBriefTargetKey,
  resolveBriefTarget,
  resolveNeedsYouSourceName,
  type CanvasLens
} from './canvasView'

const selectNeedsYou = memoizeWorkspaceSelector((input: CollectNeedsYouInput) => collectNeedsYou(input))
const selectWorkingNow = memoizeWorkspaceSelector((input: CollectWorkingNowInput) => collectWorkingNow(input))
const selectArtifacts = memoizeWorkspaceSelector((input: CollectArtifactsInput) => collectArtifacts(input))
const selectSummary = memoizeWorkspaceSelector(
  (input: {
    needsYou: readonly NeedsYouItem[]
    working: readonly WorkingItem[]
    artifacts: readonly ArtifactItem[]
    accounts: Record<string, BotAccount>
  }) => summarizeCanvas(input)
)

function QuickBriefComposer() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const [chosenKey, setChosenKey] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()

  const targets = useMemo(() => buildBriefTargets(bots, rooms), [bots, rooms])
  const fallbackKey = pickDefaultBriefTargetKey(bots, rooms, selectedBotId) ?? ''
  const targetKey = resolveBriefTarget(chosenKey, targets) ? chosenKey : fallbackKey
  const target = resolveBriefTarget(targetKey, targets)
  const ready = canSubmitBrief(draft, target) && !sending

  const send = useCallback(async () => {
    if (!target || !draft.trim() || sending) return
    setSending(true)
    setError(undefined)
    try {
      await submitCanvasBrief(target, draft)
      setDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }, [target, draft, sending])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    void send()
  }

  return (
    <section className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
          <ArkPromptSparkSvg className="size-4 text-accent-600" />
          {desktopCopy('快速下达任务', 'Quick brief')}
        </span>
        <label className="relative ml-auto inline-flex items-center">
          <span className="sr-only">{desktopCopy('选择接收方', 'Choose recipient')}</span>
          <select
            value={targetKey}
            onChange={(event) => setChosenKey(event.target.value)}
            aria-label={desktopCopy('选择接收方', 'Choose recipient')}
            className="h-7 max-w-[220px] appearance-none truncate rounded-full border border-line bg-surface pr-7 pl-2.5 text-[12px] font-medium text-ink outline-none hover:bg-hover focus:border-accent-300"
          >
            {bots.length > 0 && (
              <optgroup label={desktopCopy('Bots', 'Bots')}>
                {bots.map((bot) => (
                  <option key={bot.id} value={`bot:${bot.id}`}>
                    {bot.name}
                  </option>
                ))}
              </optgroup>
            )}
            {rooms.length > 0 && (
              <optgroup label={desktopCopy('协作房间', 'Rooms')}>
                {rooms.map((room) => (
                  <option key={room.id} value={`room:${room.id}`}>
                    {room.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-ink-muted" aria-hidden />
        </label>
      </div>
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        placeholder={
          target?.kind === 'room'
            ? desktopCopy('给房间下达任务，可用 @成员名 指定协作者…', 'Brief the room; use @member to direct a collaborator…')
            : desktopCopy('想让 Bot 帮你做什么？', 'What would you like this bot to work on?')
        }
        aria-label={desktopCopy('任务内容', 'Brief message')}
        className="mt-2.5 w-full resize-none rounded-xl border border-line bg-sunken/30 px-3 py-2 text-[13px] leading-5 text-ink outline-none placeholder:text-ink-faint focus:border-accent-300 focus:bg-surface focus:ring-3 focus:ring-accent-100"
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-[11px] text-ink-faint">
          <CornerDownLeft className="size-3" aria-hidden />
          {desktopCopy('Enter 发送 · Shift+Enter 换行', 'Enter to send · Shift+Enter for newline')}
        </span>
        <IconButton
          tone="primary"
          label={sending ? t('Sending…') : t('Send message')}
          disabled={!ready}
          onClick={() => void send()}
        >
          <Send />
        </IconButton>
      </div>
      {error && <p className="mt-1.5 text-[12px] text-status-error-ink">{desktopNotice(error)}</p>}
    </section>
  )
}

function AccountsHealthCard({ accounts, workingCount }: { accounts: Record<string, BotAccount>; workingCount: number }) {
  useDesktopLocale()
  const connectAccount = useBotStore((s) => s.connectAccount)
  const all = useMemo(() => Object.values(accounts), [accounts])
  const onlineCount = useMemo(
    () => all.filter((account) => account.status === 'online' || account.status === 'busy' || account.status === 'attention').length,
    [all]
  )
  const errorAccounts = useMemo(() => all.filter((account) => account.status === 'error'), [all])

  return (
    <section className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex items-center justify-between">
        <h3 className="text-[13px] font-semibold text-ink">{desktopCopy('账号状态', 'Accounts')}</h3>
        <span className="text-[11px] text-ink-muted tabular-nums">{all.length}</span>
      </div>
      <div className="mt-2.5 grid grid-cols-3 gap-2">
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="size-1.5 rounded-full bg-status-online" />
            {desktopCopy('在线', 'Online')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{onlineCount}</p>
        </div>
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="size-1.5 animate-pulse rounded-full bg-status-busy" />
            {desktopCopy('工作中', 'Working')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{workingCount}</p>
        </div>
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="size-1.5 rounded-full bg-status-error" />
            {desktopCopy('异常', 'Error')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{errorAccounts.length}</p>
        </div>
      </div>
      {errorAccounts.length > 0 ? (
        <ul className="mt-2.5 flex flex-col gap-1.5">
          {errorAccounts.map((account) => (
            <li key={account.id} className="flex items-center gap-2 rounded-xl border border-line px-2.5 py-2">
              <AccountAvatar name={account.displayName} size="xs" status="error" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium text-ink">{account.label || account.displayName}</p>
                <p className="truncate text-[11px] text-status-error-ink">
                  {desktopNotice(account.statusDetail) || account.handle}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={account.pending}
                onClick={() => void connectAccount(account.id)}
              >
                {account.pending ? desktopCopy('连接中…', 'Connecting…') : desktopCopy('重连', 'Reconnect')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2.5 text-[11.5px] text-ink-muted">
          {desktopCopy('所有账号连接正常，无需处理。', 'All accounts are healthy.')}
        </p>
      )}
    </section>
  )
}

export function WorkspaceCanvas() {
  useDesktopLocale()
  const locale = usePrefsStore((s) => s.locale)
  const lens = useBotStore((s) => s.canvasLens)
  const setLens = useBotStore((s) => s.setCanvasLens)

  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const messages = useBotStore((s) => s.messages)
  const typing = useBotStore((s) => s.typing)
  const activity = useBotStore((s) => s.activity)
  const webSessionByBot = useBotStore((s) => s.webSessionByBot)
  const openPalette = useBotStore((s) => s.openPalette)
  const rooms = useRooms((s) => s.rooms)
  const roomErrors = useRooms((s) => s.errors)
  const speakers = useRooms((s) => s.speakers)
  const turnProgress = useRooms((s) => s.turnProgress)
  const liveReplies = useRooms((s) => s.liveReplies)

  const { approvals, decide, busyKey, error: approvalError } = useWorkspaceApprovals(true)
  const accountList = useMemo(() => Object.values(accounts), [accounts])
  useQuotaSnapshots(accountList, lens === 'overview')
  const { list: quotaList, byAccount: quotaByAccount } = useNormalizedQuotas()

  const needsYou = useMemo(
    () => selectNeedsYou({ bots, accounts, messages, rooms, roomErrors, approvals }),
    [bots, accounts, messages, rooms, roomErrors, approvals]
  )
  const [externalDecisions, setExternalDecisions] = useState<readonly DecisionItem[]>([])
  const decisionItems = useMemo(() => {
    const mapped = collectWorkspaceDecisionItems(approvals)
    const byId = new Map<string, DecisionItem>()
    for (const item of [...mapped, ...externalDecisions]) {
      if (!byId.has(item.id)) byId.set(item.id, item)
    }
    return [...byId.values()]
  }, [approvals, externalDecisions])
  const nonApprovalNeedsYou = useMemo(() => {
    const handledApprovalKeys = new Set(
      decisionItems.map((item) => (item.approvalId ? `${item.accountId}:${item.approvalId}` : item.id))
    )
    return needsYou.filter(
      (item) => item.kind !== 'approval' || !handledApprovalKeys.has(`${item.accountId}:${item.approval.id}`)
    )
  }, [needsYou, decisionItems])
  const working = useMemo(
    () =>
      selectWorkingNow({
        bots,
        accounts,
        messages,
        typing,
        activity,
        rooms,
        speakers,
        turnProgress,
        liveReplies,
        webSessionByBot
      }),
    [bots, accounts, messages, typing, activity, rooms, speakers, turnProgress, liveReplies, webSessionByBot]
  )
  const artifacts = useMemo(() => selectArtifacts({ bots, messages, rooms }), [bots, messages, rooms])
  const summary = useMemo(
    () => selectSummary({ needsYou, working, artifacts, accounts }),
    [needsYou, working, artifacts, accounts]
  )

  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms])

  const handleOpenNeedsYou = useCallback((item: NeedsYouItem) => {
    openCanvasSource(needsYouSource(item))
  }, [])
  const handleOpenWorking = useCallback((item: WorkingItem) => {
    openCanvasSource(item)
  }, [])

  const period = greetingPeriodForHour(new Date().getHours())
  const greeting =
    period === 'morning'
      ? desktopCopy('早上好', 'Good morning')
      : period === 'afternoon'
        ? desktopCopy('下午好', 'Good afternoon')
        : desktopCopy('晚上好', 'Good evening')

  const lensOptions: ReadonlyArray<SegmentedOption<CanvasLens>> = [
    { value: 'overview', label: desktopCopy('总览', 'Overview') },
    {
      value: 'artifacts',
      label: desktopCopy('产物', 'Artifacts'),
      badge: (
        <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] leading-3 font-semibold text-ink-secondary tabular-nums">
          {summary.artifactCount}
        </span>
      )
    }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main">
      <PaneHeader className="justify-between border-b border-line px-4">
        <div className="flex items-center gap-2">
          <ArkWorkspaceVaultSvg className="size-[18px] text-ink" />
          <h1 className="text-[15px] font-semibold tracking-tight text-ink">{desktopCopy('工作台', 'Workspace')}</h1>
        </div>
        <div className="flex items-center gap-2">
          <SegmentedControl
            size="sm"
            value={lens}
            onValueChange={setLens}
            options={lensOptions}
            aria-label={desktopCopy('工作台视图', 'Workspace view')}
          />
          <IconButton label={desktopCopy('搜索与命令', 'Search & commands')} shortcut={shortcutLabel('K')} onClick={() => openPalette()}>
            <Search />
          </IconButton>
        </div>
      </PaneHeader>

      {lens === 'artifacts' ? (
        <ArtifactsGallery artifacts={artifacts} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto flex max-w-[1080px] flex-col gap-5">
            <div>
              <h2 className="text-[20px] leading-7 font-semibold tracking-tight text-ink">{greeting}</h2>
              <p className="mt-0.5 text-[13px] text-ink-muted">{formatCanvasSummaryLine(summary, locale)}</p>
            </div>

            <QuickBriefComposer />

            <WorkspaceRoomsCard />

            <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <section className="flex min-w-0 flex-col gap-2.5">
                <div className="flex items-center gap-2 px-0.5">
                  <ArkRelayOrbSvg className="size-4 text-status-attention-ink" />
                  <h3 className="text-[13.5px] font-semibold text-ink">{desktopCopy('待你处理', 'Needs you')}</h3>
                  <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
                    {summary.needsYouCount + externalDecisions.filter((d) => d.status === 'pending').length}
                  </span>
                </div>
                {approvalError && (
                  <p className="rounded-lg bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink">
                    {desktopNotice(approvalError)}
                  </p>
                )}
                <WorkspaceDecisionInbox
                  approvals={approvals}
                  onExternalItemsChange={setExternalDecisions}
                  showHeader={false}
                  hideWhenEmpty
                />
                {nonApprovalNeedsYou.length === 0 && decisionItems.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-10 text-center">
                    <span className="grid size-10 place-items-center rounded-full bg-status-online/12 text-status-online-ink">
                      <Check className="size-5" aria-hidden />
                    </span>
                    <p className="mt-2.5 text-[13.5px] font-medium text-ink">{desktopCopy('都处理好了', "You're all caught up")}</p>
                    <p className="mt-0.5 max-w-[300px] text-[12px] leading-5 text-ink-muted">
                      {desktopCopy(
                        '没有待审批的请求、发送失败的消息或未读回复。',
                        'No pending approvals, failed deliveries, or unread replies.'
                      )}
                    </p>
                  </div>
                ) : nonApprovalNeedsYou.length > 0 ? (
                  <div className="flex flex-col gap-2.5">
                    {nonApprovalNeedsYou.map((item) => (
                      <NeedsYouCard
                        key={item.id}
                        item={item}
                        sourceName={resolveNeedsYouSourceName(item, bots, rooms)}
                        busyKey={busyKey}
                        onDecide={decide}
                        onOpen={handleOpenNeedsYou}
                      />
                    ))}
                  </div>
                ) : null}
              </section>

              <div className="flex min-w-0 flex-col gap-5">
                <LiveRunsPanel approvals={approvals} quotas={quotaByAccount} />

                <ScheduledPromptsCard />

                <section className="flex min-w-0 flex-col gap-2.5">
                  <div className="flex items-center gap-2 px-0.5">
                    <span className="size-2 animate-pulse rounded-full bg-status-busy" />
                    <h3 className="text-[13.5px] font-semibold text-ink">{desktopCopy('正在运行', 'Working now')}</h3>
                    <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
                      {summary.workingCount}
                    </span>
                  </div>
                  {working.length === 0 ? (
                    <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3.5 text-ink-muted shadow-soft">
                      <Coffee className="size-4 shrink-0" aria-hidden />
                      <p className="text-[12.5px]">{desktopCopy('当前没有正在运行的任务。', 'No agents are running right now.')}</p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {working.map((item) => {
                        const speakerId = item.targetKind === 'bot' ? item.botId : item.speakerBotId
                        return (
                          <WorkingNowCard
                            key={item.id}
                            item={item}
                            bot={speakerId ? botsById.get(speakerId) : undefined}
                            room={item.targetKind === 'room' ? roomsById.get(item.roomId) : undefined}
                            onOpen={handleOpenWorking}
                          />
                        )
                      })}
                    </div>
                  )}
                </section>

                <QuotaOverviewStrip quotas={quotaList} />

                <AccountsHealthCard accounts={accounts} workingCount={summary.workingCount} />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
