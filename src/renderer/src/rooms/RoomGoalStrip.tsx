import { useMemo, useState } from 'react'
import { Check, ChevronDown, ChevronUp, CircleDashed, Loader2, Target, XCircle } from 'lucide-react'
import { AgentAvatar } from '@/avatars/AgentAvatar'
import { ArkConsensusSealSvg } from '@/components/ui/ArkGlyphs'
import { StatusDot } from '@/components/ui/Status'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import {
  deriveRoomTasks,
  type RoomMemberStatus,
  type RoomTask,
  type RoomTaskSnapshot,
  type RoomTaskState
} from '@/workspace/roomTasks'
import type { CollabRoom, RoomMember } from './model'
import { focusRoomMessage } from './roomFocus'
import { useRooms } from './roomStore'

export const MAX_VISIBLE_ROOM_TASKS = 8

export type RoomStripChip =
  | { kind: 'working'; count: number; label: string }
  | { kind: 'open'; count: number; label: string }
  | { kind: 'waiting'; count: number; label: string }
  | { kind: 'failed'; count: number; label: string }
  | { kind: 'final'; label: string }

export interface RoomStripSummary {
  goal: string
  chips: RoomStripChip[]
  visibleTasks: RoomTask[]
  hiddenTaskCount: number
  isFinal: boolean
}

const stripCollapsedByRoom = new Map<string, boolean>()

export function collectOnlineBotIds(
  accounts: Readonly<Record<string, BotAccount>>,
  bots: readonly Bot[]
): Set<string> {
  const online = new Set<string>()
  for (const bot of bots) {
    if (isOnlineAccountStatus(accounts[bot.activeAccountId]?.status)) online.add(bot.id)
  }
  return online
}

export function summarizeRoomStrip(snapshot: RoomTaskSnapshot): RoomStripSummary {
  const chips: RoomStripChip[] = []
  const { counts } = snapshot

  if (counts.working > 0) {
    chips.push({
      kind: 'working',
      count: counts.working,
      label: desktopCopy('{0} 进行中', '{0} working', [counts.working])
    })
  } else if (counts.open > 0) {
    chips.push({
      kind: 'open',
      count: counts.open,
      label: desktopCopy('{0} 待处理', '{0} open', [counts.open])
    })
  }

  const waitingCount = snapshot.members.filter((member) => member.state === 'waiting').length
  if (waitingCount > 0) {
    chips.push({
      kind: 'waiting',
      count: waitingCount,
      label: desktopCopy('{0} 待回复', '{0} waiting', [waitingCount])
    })
  }

  if (counts.failed > 0) {
    chips.push({
      kind: 'failed',
      count: counts.failed,
      label: desktopCopy('{0} 失败', '{0} failed', [counts.failed])
    })
  }

  if (snapshot.isFinal) {
    chips.push({
      kind: 'final',
      label: desktopCopy('定稿', 'Final')
    })
  }

  const visibleTasks = snapshot.tasks.slice(-MAX_VISIBLE_ROOM_TASKS)
  return {
    goal: snapshot.goal,
    chips,
    visibleTasks,
    hiddenTaskCount: snapshot.tasks.length - visibleTasks.length,
    isFinal: snapshot.isFinal
  }
}

export function formatTaskAssignedBy(assignedBy: string): string {
  const trimmed = assignedBy.trim()
  const isPlainAuthor = trimmed === 'User' || trimmed === 'BotArk' || trimmed.startsWith('Slack ')
  const author = isPlainAuthor ? trimmed : `@${trimmed.replace(/^@+/, '')}`
  return desktopCopy('来自 {0}', 'from {0}', [author])
}

export function memberLiveStatusText(member: RoomMemberStatus): string | undefined {
  switch (member.state) {
    case 'working':
      return desktopCopy('正在工作…', 'Working…')
    case 'waiting':
      return desktopCopy('任务排队中', 'Task queued')
    case 'done':
      return desktopCopy('已完成', 'Done')
    case 'failed':
      return desktopCopy('失败', 'Failed')
    case 'idle':
      return member.role === 'coordinator'
        ? desktopCopy('管理员 · 决定由谁回复', 'Coordinator · picks who answers')
        : undefined
    default: {
      const _exhaustive: never = member.state
      return _exhaustive
    }
  }
}

function StripChip({ chip }: { chip: RoomStripChip }) {
  switch (chip.kind) {
    case 'working':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-1.5 py-0.5 text-[11px] font-medium text-accent-600">
          <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent-600" />
          <span className="shimmer-text">{chip.label}</span>
        </span>
      )
    case 'open':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary tabular-nums">
          {chip.label}
        </span>
      )
    case 'waiting':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-sunken px-1.5 py-0.5 text-[11px] text-ink-muted tabular-nums">
          {chip.label}
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-status-error/10 px-1.5 py-0.5 text-[11px] font-medium text-status-error tabular-nums">
          {chip.label}
        </span>
      )
    case 'final':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-online/10 px-1.5 py-0.5 text-[11px] font-medium text-status-online-ink">
          <ArkConsensusSealSvg className="size-3" />
          {chip.label}
        </span>
      )
    default: {
      const _exhaustive: never = chip
      return _exhaustive
    }
  }
}

export function RoomTaskStateBadge({ state }: { state: RoomTaskState }) {
  switch (state) {
    case 'working':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-600">
          <Loader2 aria-hidden className="size-3 animate-spin text-accent-600" />
          <span className="shimmer-text">{desktopCopy('进行中', 'Working')}</span>
        </span>
      )
    case 'queued':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
          <CircleDashed aria-hidden className="size-3" />
          {desktopCopy('排队中', 'Queued')}
        </span>
      )
    case 'done':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 text-[11px] font-medium text-status-online-ink">
          <Check aria-hidden className="size-3" />
          {desktopCopy('已完成', 'Done')}
        </span>
      )
    case 'failed':
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[11px] font-medium text-status-error">
          <XCircle aria-hidden className="size-3" />
          {desktopCopy('失败', 'Failed')}
        </span>
      )
    default: {
      const _exhaustive: never = state
      return _exhaustive
    }
  }
}

function RoomTaskRow({
  roomId,
  task,
  bot,
  member,
  status
}: {
  roomId: string
  task: RoomTask
  bot?: Bot
  member?: RoomMember
  status?: BotAccount['status']
}) {
  return (
    <li>
      <button
        type="button"
        onClick={() => focusRoomMessage(roomId, task.responseMessageId ?? task.triggerMessageId)}
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-hover"
      >
        <span className="relative inline-flex shrink-0">
          <AgentAvatar
            botId={task.assigneeBotId}
            name={task.assigneeName}
            avatar={bot?.avatar}
            platformId={member?.platform ?? bot?.platformId}
            state={task.state === 'working' ? 'think' : task.state === 'queued' ? 'listen' : 'idle'}
            animate={task.state === 'working' || task.state === 'queued'}
            size={24}
            ringClassName="ring-surface"
          />
          {status && status !== 'online' && (
            <StatusDot
              status={status}
              className={cn('absolute -top-0.5 -left-0.5 size-2 ring-[1.5px] ring-surface', status === 'busy' && 'animate-pulse')}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] leading-[17px] text-ink">{task.prompt}</span>
          <span className="block truncate text-[11px] leading-[15px] text-ink-muted">
            {task.assigneeName} · {formatTaskAssignedBy(task.assignedBy)}
          </span>
        </span>
        <RoomTaskStateBadge state={task.state} />
      </button>
    </li>
  )
}

export function RoomGoalStrip({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const speaker = useRooms((s) => s.speakers[room.id])
  const error = useRooms((s) => s.errors[room.id])
  const accounts = useBotStore((s) => s.accounts)
  const bots = useBotStore((s) => s.bots)

  const onlineBotIds = useMemo(() => collectOnlineBotIds(accounts, bots), [accounts, bots])
  const snapshot = useMemo(
    () => deriveRoomTasks(room, { speaker, error, onlineBotIds }),
    [room, speaker, error, onlineBotIds]
  )
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const membersById = useMemo(() => new Map(room.members.map((m) => [m.botId, m])), [room.members])

  const [toggle, setToggle] = useState<{ roomId: string; collapsed: boolean } | null>(null)
  const collapsed =
    toggle?.roomId === room.id
      ? toggle.collapsed
      : (stripCollapsedByRoom.get(room.id) ?? snapshot.tasks.length === 0)

  if (room.messages.length === 0) return null

  const summary = summarizeRoomStrip(snapshot)
  const toggleCollapsed = () => {
    const next = !collapsed
    stripCollapsedByRoom.set(room.id, next)
    setToggle({ roomId: room.id, collapsed: next })
  }

  if (collapsed) {
    return (
      <div className="shrink-0 px-6">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={false}
          className="mx-auto mt-2 flex w-full max-w-[780px] items-center gap-2 rounded-xl border border-line bg-surface/80 px-3 py-2 text-left text-[12.5px] transition-colors hover:bg-surface"
        >
          <Target aria-hidden className="size-3.5 shrink-0 text-accent-600" />
          <span className="shrink-0 font-medium text-ink-muted">{desktopCopy('目标', 'Goal')}</span>
          <span className="min-w-0 flex-1 truncate text-ink">{summary.goal}</span>
          <span className="flex shrink-0 items-center gap-1">
            {summary.chips.map((chip) => (
              <StripChip key={chip.kind} chip={chip} />
            ))}
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-ink-muted" />
        </button>
      </div>
    )
  }

  return (
    <div className="shrink-0 px-6">
      <div className="mx-auto mt-2 w-full max-w-[780px] rounded-xl border border-line bg-surface/80 text-[12.5px]">
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-expanded={true}
          className="flex w-full items-start gap-2 px-3 py-2 text-left"
        >
          <Target aria-hidden className="mt-0.5 size-3.5 shrink-0 text-accent-600" />
          <span className="min-w-0 flex-1">
            <span className="block text-[11px] font-medium text-ink-muted">{desktopCopy('目标', 'Goal')}</span>
            <span className="line-clamp-2 break-words text-ink">{summary.goal}</span>
          </span>
          {summary.chips.length > 0 && (
            <span className="flex shrink-0 items-center gap-1 pt-0.5">
              {summary.chips.map((chip) => (
                <StripChip key={chip.kind} chip={chip} />
              ))}
            </span>
          )}
          <ChevronUp aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ink-muted" />
        </button>

        {summary.visibleTasks.length === 0 ? (
          <p className="border-t border-line px-3 py-2.5 text-[12px] text-ink-muted">
            {desktopCopy('暂无任务', 'No tasks yet')}
          </p>
        ) : (
          <ul
            aria-label={desktopCopy('任务清单', 'Task checklist')}
            className="max-h-[224px] space-y-0.5 overflow-y-auto border-t border-line px-2 py-1.5"
          >
            {summary.visibleTasks.map((task) => {
              const bot = botsById.get(task.assigneeBotId)
              return (
                <RoomTaskRow
                  key={task.id}
                  roomId={room.id}
                  task={task}
                  bot={bot}
                  member={membersById.get(task.assigneeBotId)}
                  status={bot ? accounts[bot.activeAccountId]?.status : undefined}
                />
              )
            })}
          </ul>
        )}

        {summary.hiddenTaskCount > 0 && (
          <p className="border-t border-line px-3 py-1.5 text-[11px] text-ink-muted tabular-nums">
            {desktopCopy(
              '显示最近 {0} 项任务 · 另有 {1} 项较早任务',
              'Showing latest {0} tasks · {1} earlier',
              [summary.visibleTasks.length, summary.hiddenTaskCount]
            )}
          </p>
        )}
      </div>
    </div>
  )
}
