import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Clock,
  Coffee,
  Gauge,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Square,
  WifiOff,
  Wrench
} from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { desktopNotice } from '@/lib/desktopCopy'
import { useLocale, useT } from '@/lib/i18n'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { retryRoomBrief, stopRoom, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { memoizeWorkspaceSelector } from '@/workspace/canvasModel'
import {
  collectLiveRuns,
  formatRunElapsed,
  type CollectLiveRunsInput,
  type LiveRunApprovalEntry,
  type LiveRunItem,
  type LiveRunWaitingOn
} from '@/workspace/liveRunsModel'
import { formatQuotaFleetSummary, type AccountQuotaSummary } from '@/workspace/quotaOverview'
import { AccountQuotaHint, QuotaStatusBadge } from './AccountQuotaHint'
import { useNormalizedQuotas } from './quotaSnapshotStore'

const selectLiveRuns = memoizeWorkspaceSelector((input: CollectLiveRunsInput) => collectLiveRuns(input))

export async function stopLiveRun(run: LiveRunItem): Promise<void> {
  if (run.kind === 'room') {
    stopRoom(run.roomId)
    return
  }
  await useBotStore.getState().cancelGeneration(run.botId)
}

export async function retryLiveRun(run: LiveRunItem): Promise<void> {
  if (run.kind === 'room') {
    await retryRoomBrief(run.roomId)
    return
  }
  if (run.retryMessageId) {
    await useBotStore.getState().retryMessage(run.botId, run.retryMessageId)
  }
}

async function switchBotToRunSession(bot: Bot, sessionId: string): Promise<void> {
  const store = useBotStore.getState()
  switch (bot.platformId) {
    case 'meta-muse':
      await store.switchMuseSession(bot.id, sessionId)
      break
    case 'antigravity':
      await store.switchAntigravitySession(bot.id, sessionId)
      break
    case 'hark':
      await store.switchHarkSession(bot.id, sessionId)
      break
    case 'gemini':
      await store.switchGeminiSession(bot.id, sessionId)
      break
    case 'qwen':
      await store.switchQwenSession(bot.id, sessionId)
      break
    case 'doubao':
      await store.switchDoubaoSession(bot.id, sessionId)
      break
    case 'gemini-web':
      await store.switchGeminiWebSession(bot.id, sessionId)
      break
    case 'hermes':
      await store.switchHermesSession(bot.id, sessionId)
      break
    default:
      break
  }
}

export function jumpToLiveRun(run: LiveRunItem): void {
  const store = useBotStore.getState()
  const targetId = run.kind === 'room' ? run.roomId : run.botId
  // Ensure Jump opens the native conversation before selectBot reads webSessionByBot,
  // preserving the previous bot's remembered web-session state and avoiding a second refreshBotHistory.
  useBotStore.setState((s) => ({
    ...(s.selectedBotId === targetId && s.webSessionOpen
      ? { webSessionOpen: false, webSessionTargetUrl: null }
      : {}),
    webSessionByBot: { ...(s.webSessionByBot ?? {}), [targetId]: false }
  }))
  store.selectBot(targetId)
  if (run.kind === 'bot' && run.sessionId) {
    const current = useBotStore.getState().bots.find((b) => b.id === run.botId)
    if (current && current.activeSessionId !== run.sessionId) {
      void switchBotToRunSession(current, run.sessionId)
    }
  }
}

function useActiveClock(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setNow(Date.now())
    }
    const timer = setInterval(tick, intervalMs)
    const onVisibility = () => tick()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active, intervalMs])
  return now
}

const WAITING_TONE: Record<LiveRunWaitingOn, string> = {
  approval: 'bg-status-attention/12 text-status-attention-ink',
  quota: 'bg-status-error/10 text-status-error-ink',
  failed: 'bg-status-error/10 text-status-error-ink',
  stalled: 'bg-status-attention/12 text-status-attention-ink',
  retrying: 'bg-status-busy/12 text-status-busy-ink',
  running: 'bg-status-online/10 text-status-online-ink'
}

function WaitingIcon({ waitingOn }: { waitingOn: LiveRunWaitingOn }) {
  const cls = 'size-3 shrink-0'
  switch (waitingOn) {
    case 'approval':
      return <ShieldAlert className={cls} aria-hidden />
    case 'quota':
      return <Gauge className={cls} aria-hidden />
    case 'failed':
      return <AlertCircle className={cls} aria-hidden />
    case 'stalled':
      return <Clock className={cls} aria-hidden />
    case 'retrying':
      return <WifiOff className={cls} aria-hidden />
    case 'running':
      return <Loader2 className={cn(cls, 'animate-spin')} aria-hidden />
  }
}

interface LiveRunRowProps {
  run: LiveRunItem
  bot?: Bot
  elapsedLabel: string
  quota?: AccountQuotaSummary
  busyAction: string | undefined
  onStop: (run: LiveRunItem) => void | Promise<void>
  onRetry: (run: LiveRunItem) => void | Promise<void>
  onJump: (run: LiveRunItem) => void
}

const LiveRunRow = memo(function LiveRunRow({
  run,
  bot,
  elapsedLabel,
  quota,
  busyAction,
  onStop,
  onRetry,
  onJump
}: LiveRunRowProps) {
  const t = useT()
  const room = useRooms((s) => (run.kind === 'room' ? s.rooms.find((r) => r.id === run.roomId) : undefined))
  const waitingLabel = t(`liveRuns.waiting.${run.waitingOn}`)
  const detail = run.waitingDetail ? desktopNotice(run.waitingDetail) : undefined
  const showQuotaHint = run.waitingOn === 'quota' && Boolean(run.accountId)

  const toolText = run.tool
    ? run.tool.status === 'running'
      ? t('liveRuns.toolRunning', { name: run.tool.name })
      : run.tool.status === 'errored'
        ? t('liveRuns.toolErrored', { name: run.tool.name })
        : t('liveRuns.toolCompleted', { name: run.tool.name })
    : undefined

  const stopping = busyAction === `stop:${run.id}`
  const retrying = busyAction === `retry:${run.id}`

  return (
    <div
      data-testid={`live-run-${run.id}`}
      data-waiting-on={run.waitingOn}
      className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft"
    >
      <div className="flex items-start gap-2.5">
        {run.kind === 'room' && room ? (
          <RoomAvatarCluster members={room.members} size="md" />
        ) : (
          <BotAvatar
            seed={run.botId ?? run.speakerBotId ?? run.id}
            avatar={bot?.avatar}
            avatarShape={bot?.avatarShape}
            avatarColor={bot?.avatarColor}
            platformId={run.platformId}
            size="md"
            isWorking={run.isRunning}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="truncate text-[13.5px] leading-5 font-medium text-ink">{run.title}</p>
              {run.kind === 'room' && run.speakerName && (
                <span className="shrink-0 text-[11.5px] text-ink-muted">
                  {t('liveRuns.speaking', { name: run.speakerName })}
                </span>
              )}
            </div>
            <span
              className="shrink-0 text-[11px] text-ink-muted tabular-nums"
              title={run.timingApproximate ? t('liveRuns.approximateTime') : undefined}
            >
              {elapsedLabel}
            </span>
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium',
                WAITING_TONE[run.waitingOn]
              )}
            >
              <WaitingIcon waitingOn={run.waitingOn} />
              {waitingLabel}
            </span>
            {run.accountId && (
              <span className="truncate text-[11px] text-ink-muted">{run.accountLabel}</span>
            )}
            {quota && <QuotaStatusBadge quota={quota} />}
            {run.progress && (
              <span className="text-[11px] text-ink-muted tabular-nums">
                {t('liveRuns.turnProgress', { turn: run.progress.current, limit: run.progress.total })}
              </span>
            )}
          </div>

          {run.summary && (
            <p className={cn('mt-1.5 line-clamp-2 text-[12px] leading-4 text-ink-secondary', run.isRunning && run.waitingOn === 'running' && 'shimmer-text')}>
              {run.summary}
            </p>
          )}
          {detail && detail !== run.summary && (
            <p className="mt-1 line-clamp-2 text-[11.5px] leading-4 text-ink-muted">{detail}</p>
          )}
          {toolText && (
            <span className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-full bg-sunken px-2 py-0.5 font-mono text-[10.5px] text-ink-secondary">
              <Wrench className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{toolText}</span>
            </span>
          )}

          {showQuotaHint && (
            <AccountQuotaHint
              className="mt-2"
              platformId={run.platformId}
              currentAccountId={run.accountId}
              botId={run.botId}
            />
          )}

          <div className="mt-2.5 flex items-center justify-end gap-1.5">
            {run.canStop && (
              <IconButton
                disabled={stopping}
                label={t('liveRuns.stopRun', { name: run.title })}
                onClick={() => void onStop(run)}
              >
                <Square />
              </IconButton>
            )}
            {run.canRetry && (
              <IconButton
                disabled={retrying}
                label={t('liveRuns.retryRun', { name: run.title })}
                onClick={() => void onRetry(run)}
              >
                <RotateCcw className={cn(retrying && 'animate-spin')} />
              </IconButton>
            )}
            <Button
              size="sm"
              variant="secondary"
              aria-label={t('liveRuns.jumpTo', { name: run.title })}
              onClick={() => onJump(run)}
            >
              {t('liveRuns.jump')}
              <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
})

export interface LiveRunsPanelProps {
  approvals?: readonly LiveRunApprovalEntry[]
  quotas?: Readonly<Record<string, AccountQuotaSummary | undefined>>
  onStop?: (run: LiveRunItem) => void | Promise<void>
  onRetry?: (run: LiveRunItem) => void | Promise<void>
  onJump?: (run: LiveRunItem) => void
}

export function LiveRunsPanel({ approvals, quotas: quotasProp, onStop, onRetry, onJump }: LiveRunsPanelProps = {}) {
  const t = useT()
  const locale = useLocale()
  const bots = useBotStore((s) => s.bots)
  const accountsMap = useBotStore((s) => s.accounts)
  const messages = useBotStore((s) => s.messages)
  const typing = useBotStore((s) => s.typing)
  const activity = useBotStore((s) => s.activity)
  const chatActionErrors = useBotStore((s) => s.chatActionErrors)
  const rooms = useRooms((s) => s.rooms)
  const speakers = useRooms((s) => s.speakers)
  const turnProgress = useRooms((s) => s.turnProgress)
  const liveReplies = useRooms((s) => s.liveReplies)
  const roomErrors = useRooms((s) => s.errors)
  const [busyAction, setBusyAction] = useState<string>()
  const busyRef = useRef<string | undefined>(undefined)

  const normalized = useNormalizedQuotas()
  const byAccount = quotasProp ?? normalized.byAccount
  const quotaList = useMemo(
    () =>
      quotasProp
        ? (Object.values(quotasProp).filter(Boolean) as AccountQuotaSummary[])
        : normalized.list,
    [quotasProp, normalized.list]
  )
  const fleetSummary = useMemo(
    () => formatQuotaFleetSummary(quotaList, Date.now(), t),
    [quotaList, t]
  )

  const runs = useMemo(
    () =>
      selectLiveRuns({
        bots,
        accounts: accountsMap,
        messages,
        typing,
        activity,
        rooms,
        speakers,
        turnProgress,
        liveReplies,
        roomErrors,
        chatActionErrors,
        approvals,
        quotas: byAccount
      }),
    [
      bots,
      accountsMap,
      messages,
      typing,
      activity,
      rooms,
      speakers,
      turnProgress,
      liveReplies,
      roomErrors,
      chatActionErrors,
      approvals,
      byAccount
    ]
  )

  const hasActiveRun = useMemo(() => runs.some((run) => run.isRunning), [runs])
  const now = useActiveClock(hasActiveRun)
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const unknownElapsed = t('liveRuns.elapsedUnknown')

  const runAction = useCallback(
    async (kind: 'stop' | 'retry', run: LiveRunItem, fn: (r: LiveRunItem) => void | Promise<void>) => {
      const key = `${kind}:${run.id}`
      if (busyRef.current === key) return
      busyRef.current = key
      setBusyAction(key)
      try {
        await fn(run)
      } finally {
        if (busyRef.current === key) busyRef.current = undefined
        setBusyAction((current) => (current === key ? undefined : current))
      }
    },
    []
  )

  const handleStop = useCallback(
    (run: LiveRunItem) => runAction('stop', run, onStop ?? stopLiveRun),
    [runAction, onStop]
  )
  const handleRetry = useCallback(
    (run: LiveRunItem) => runAction('retry', run, onRetry ?? retryLiveRun),
    [runAction, onRetry]
  )
  const handleJump = useCallback((run: LiveRunItem) => (onJump ?? jumpToLiveRun)(run), [onJump])

  return (
    <section aria-label={t('liveRuns.title')} className="flex min-w-0 flex-col gap-2.5">
      <div className="flex min-w-0 items-center gap-2 px-0.5">
        <Activity className="size-4 shrink-0 text-status-busy-ink" aria-hidden />
        <h3 className="shrink-0 text-[13.5px] font-semibold text-ink">{t('liveRuns.title')}</h3>
        <span className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
          {runs.length}
        </span>
        {fleetSummary && (
          <span
            data-testid="live-runs-quota-summary"
            title={fleetSummary}
            className="ml-auto min-w-0 truncate text-[11px] leading-4 text-ink-muted tabular-nums"
          >
            {fleetSummary}
          </span>
        )}
      </div>
      {runs.length === 0 ? (
        <div className="flex items-start gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3.5 text-ink-muted shadow-soft">
          <Coffee className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium text-ink-secondary">{t('liveRuns.empty')}</p>
            <p className="mt-0.5 text-[11.5px] leading-4 text-ink-muted">{t('liveRuns.emptyHint')}</p>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {runs.map((run) => {
            const botId = run.kind === 'bot' ? run.botId : run.speakerBotId
            return (
              <LiveRunRow
                key={run.id}
                run={run}
                bot={botId ? botsById.get(botId) : undefined}
                elapsedLabel={formatRunElapsed(run.startedAt, now, locale, run.timingApproximate) ?? unknownElapsed}
                quota={run.accountId ? byAccount[run.accountId] : undefined}
                busyAction={busyAction}
                onStop={handleStop}
                onRetry={handleRetry}
                onJump={handleJump}
              />
            )
          })}
        </div>
      )}
    </section>
  )
}
