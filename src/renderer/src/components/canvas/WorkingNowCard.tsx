import { memo } from 'react'
import { ArrowRight, Square, Wrench } from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { t } from '@/lib/i18n'
import { stopRoom } from '@/rooms/roomStore'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import type { CollabRoom } from '@/rooms/model'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import type { WorkingItem } from '@/workspace/canvasModel'

export interface WorkingNowCardProps {
  item: WorkingItem
  bot?: Bot
  room?: CollabRoom
  onOpen: (item: WorkingItem) => void
}

export const WorkingNowCard = memo(function WorkingNowCard({ item, bot, room, onOpen }: WorkingNowCardProps) {
  useDesktopLocale()
  const cancelGeneration = useBotStore((s) => s.cancelGeneration)
  const progress = item.targetKind === 'room' ? item.progress : undefined
  const progressRatio = progress && progress.total > 0
    ? Math.min(1, Math.max(0, progress.current / progress.total))
    : undefined

  const handleStop = () => {
    if (item.targetKind === 'room') stopRoom(item.roomId)
    else void cancelGeneration(item.botId)
  }

  return (
    <div className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex items-start gap-2.5">
        {bot ? (
          <BotAvatar
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            size="md"
            isWorking
          />
        ) : room ? (
          <RoomAvatarCluster members={room.members} size="md" />
        ) : (
          <BotAvatar seed={item.targetId} platformId={item.platformId} size="md" isWorking />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[14px] leading-5 font-medium text-ink">{item.name}</p>
            {progress && (
              <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                {desktopCopy('第 {0}/{1} 轮', 'Turn {0}/{1}', [progress.current, progress.total])}
              </span>
            )}
          </div>
          <p className="shimmer-text mt-0.5 truncate text-[12.5px] leading-[18px] text-ink-secondary">{item.statusText}</p>
          {item.detail && <p className="mt-1 line-clamp-2 text-[12px] leading-4 text-ink-muted">{item.detail}</p>}
          {item.targetKind === 'bot' && item.toolName && (
            <span className="mt-1.5 inline-flex max-w-full items-center gap-1 rounded-full bg-sunken px-2 py-0.5 font-mono text-[11px] text-ink-secondary">
              <Wrench className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{item.toolName}</span>
            </span>
          )}
          {progressRatio !== undefined && progress && (
            <div
              className="mt-2 h-1.5 overflow-hidden rounded-full bg-sunken"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.current}
            >
              <div
                className="h-full rounded-full bg-accent-500 transition-[width] duration-300 ease-out"
                style={{ width: `${Math.round(progressRatio * 100)}%` }}
              />
            </div>
          )}
          <div className="mt-2.5 flex items-center justify-end gap-1.5">
            <IconButton label={t('Stop')} onClick={handleStop}>
              <Square />
            </IconButton>
            <Button size="sm" variant="secondary" onClick={() => onOpen(item)}>
              {desktopCopy('打开', 'Open')}
              <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
})
