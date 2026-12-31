import { memo, useMemo } from 'react'
import { LayoutGrid } from 'lucide-react'
import { desktopCopy } from '@/lib/desktopCopy'
import { cn } from '@/lib/cn'
import { shortcutLabel } from '@/lib/shortcuts'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { collectNeedsYou, memoizeWorkspaceSelector } from '@/workspace/canvasModel'

const selectNeedsYouCount = memoizeWorkspaceSelector((input: {
  bots: Parameters<typeof collectNeedsYou>[0]['bots']
  accounts: Parameters<typeof collectNeedsYou>[0]['accounts']
  messages: Parameters<typeof collectNeedsYou>[0]['messages']
  rooms: Parameters<typeof collectNeedsYou>[0]['rooms']
  roomErrors: Parameters<typeof collectNeedsYou>[0]['roomErrors']
}) => collectNeedsYou(input).filter((item) => item.kind !== 'final').length)

export const WorkspaceNavButton = memo(function WorkspaceNavButton({ compact = false }: { compact?: boolean }) {
  const canvasOpen = useBotStore((s) => s.canvasOpen)
  const openCanvas = useBotStore((s) => s.openCanvas)
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const messages = useBotStore((s) => s.messages)
  const rooms = useRooms((s) => s.rooms)
  const roomErrors = useRooms((s) => s.errors)
  const count = useMemo(
    () => selectNeedsYouCount({ bots, accounts, messages, rooms, roomErrors }),
    [bots, accounts, messages, rooms, roomErrors]
  )
  const label = desktopCopy('工作台', 'Workspace')
  const title = `${label} · ${shortcutLabel('W', { shift: true })}`

  if (compact) {
    return (
      <button
        type="button"
        title={title}
        aria-label={label}
        aria-current={canvasOpen ? 'page' : undefined}
        onClick={openCanvas}
        className={cn(
          'no-drag press relative mb-1.5 grid shrink-0 place-items-center transition-colors',
          isClaude ? 'size-9 rounded-lg' : 'size-10 rounded-full',
          canvasOpen ? (isClaude ? 'cc-accent-soft border' : 'bg-active text-ink') : 'text-ink-secondary hover:bg-hover hover:text-ink'
        )}
      >
        <LayoutGrid className="size-[18px]" aria-hidden />
        {count > 0 && (
          <span className="absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-accent-600 px-1 text-[9.5px] leading-4 font-semibold text-white ring-2 ring-canvas">
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
    )
  }

  return (
    <button
      type="button"
      title={title}
      aria-current={canvasOpen ? 'page' : undefined}
      onClick={openCanvas}
      className={cn(
        'no-drag press mb-1.5 flex h-9 w-full shrink-0 items-center gap-2.5 px-2.5 text-left text-[13px] font-medium transition-colors',
        isClaude ? 'rounded-lg' : 'rounded-xl',
        canvasOpen ? (isClaude ? 'cc-row-active text-ink' : 'bg-active text-ink') : 'text-ink hover:bg-hover'
      )}
    >
      <LayoutGrid className="size-4 shrink-0 text-ink-secondary" aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0 ? (
        <span className="grid min-w-5 shrink-0 place-items-center rounded-full bg-accent-50 px-1.5 text-[11px] leading-5 font-semibold text-accent-600">
          {count > 99 ? '99+' : count}
        </span>
      ) : (
        <span className="shrink-0 text-[11px] text-ink-muted">{shortcutLabel('W', { shift: true })}</span>
      )}
    </button>
  )
})
