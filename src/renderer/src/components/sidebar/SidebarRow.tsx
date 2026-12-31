import { useEffect, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { Menu, MenuContent, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { useOverlayLock } from '@/lib/overlay'
import { usePrefsStore } from '@/store/prefsStore'

export type SidebarRowLayout = 'expanded' | 'pinned' | 'collapsed'

interface SidebarRowProps {
  layout: SidebarRowLayout
  selected: boolean
  menuOpen: boolean
  onMenuOpenChange?: (open: boolean) => void
  menuTriggerLabel?: string
  menuContent?: ReactNode
  menuContentClassName?: string
  renaming: boolean
  title: string
  /** Optional rich title node; defaults to a plain truncated span. */
  titleNode?: ReactNode
  /** Inline title editor shown while renaming. */
  titleEditor?: ReactNode
  timeLabel?: string
  preview?: ReactNode
  previewWorking?: boolean
  fallback?: ReactNode
  unread?: number
  avatar: ReactNode
  onClick: () => void
  /** Tooltip/title on the row button (used by the compact rail). */
  titleAttr?: string
  rowRef?: RefObject<HTMLButtonElement | null>
  rootRef?: RefObject<HTMLDivElement | null>
  fresh?: boolean
  onPointerMove?: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerLeave?: () => void
}

/**
 * Grok Bot ("Sand") sidebar row, shared by bots, collaboration rooms and
 * PeerSync group rooms so every workspace entry has the same layout,
 * typography, hover/selected states, unread badge and context menu.
 */
export function SidebarRow({
  layout,
  selected,
  menuOpen,
  onMenuOpenChange,
  menuTriggerLabel,
  menuContent,
  menuContentClassName,
  renaming,
  title,
  titleNode,
  titleEditor,
  timeLabel,
  preview,
  previewWorking = false,
  fallback,
  unread = 0,
  avatar,
  onClick,
  titleAttr,
  rowRef,
  rootRef,
  fresh = false,
  onPointerMove,
  onPointerLeave
}: SidebarRowProps) {
  const isPinnedTile = layout === 'pinned'
  const isCollapsedRail = layout === 'collapsed'
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')

  // Keep the native WebContentsView detached for the whole menu → inline rename
  // handoff. If the view re-attaches while the input is open, Electron moves
  // native focus to it ~750ms later and the input blurs shut before the user
  // can type. Holding one lock across both states avoids the re-attach.
  useOverlayLock(!isCollapsedRail && (menuOpen || renaming))

  // Rows live inside a draggable <li>/tile; disable dragging while renaming so
  // selecting text in the input doesn't start a row drag.
  useEffect(() => {
    if (!renaming) return
    const draggableParent = rootRef?.current?.parentElement
    if (!draggableParent?.draggable) return
    draggableParent.draggable = false
    return () => {
      draggableParent.draggable = true
    }
  }, [renaming, rootRef])

  const unreadBadge = (size: 'tile' | 'rail' | 'row') =>
    unread > 0 ? (
      <span
        className={cn(
          'grid place-items-center rounded-full bg-accent-600 font-semibold text-white tabular-nums',
          size === 'row'
            ? 'h-[18px] min-w-[18px] shrink-0 px-1.5 text-[11px] font-medium transition-opacity duration-100 group-focus-within:opacity-0 group-hover:opacity-0'
            : size === 'tile'
              ? 'absolute -top-0.5 -right-1 h-[18px] min-w-[18px] px-1 text-[10px] shadow-soft'
              : 'absolute -top-1 -right-1 h-4 min-w-4 px-1 text-[10px]',
          size === 'row' && menuOpen && 'opacity-0'
        )}
      >
        {unread > (size === 'rail' ? 9 : 99) ? (size === 'rail' ? '9+' : '99+') : unread}
      </span>
    ) : null

  const body = isPinnedTile ? (
    <>
      <div className="relative flex items-center justify-center pt-1">
        {avatar}
        {unreadBadge('tile')}
      </div>
      {renaming && titleEditor ? (
        titleEditor
      ) : (
        <span className="mt-1.5 block w-full truncate text-center text-[12px] leading-4 font-medium text-ink">
          {titleNode ?? title}
        </span>
      )}
    </>
  ) : isCollapsedRail ? (
    <div className="relative flex items-center justify-center">
      {avatar}
      {unreadBadge('rail')}
    </div>
  ) : (
    <>
      {avatar}
      <span className="min-w-0 flex-1">
        {renaming && titleEditor ? (
          titleEditor
        ) : (
          <span className="flex items-baseline justify-between gap-1.5">
            {titleNode ?? (
              <span className="truncate text-[14px] leading-5 font-medium text-ink">{title}</span>
            )}
            {timeLabel && (
              <span className="shrink-0 text-[11px] leading-4 text-ink-faint tabular-nums group-hover:opacity-0">
                {timeLabel}
              </span>
            )}
          </span>
        )}
        {preview ? (
          <span
            className={cn(
              'block truncate text-[12.5px] leading-[17px]',
              previewWorking ? 'shimmer-text font-medium' : 'text-ink-secondary'
            )}
          >
            {preview}
          </span>
        ) : (
          <span className="block truncate text-[12px] leading-[17px] text-ink-faint">
            {fallback}
          </span>
        )}
      </span>
      {unreadBadge('row')}
    </>
  )

  const rowClass = isPinnedTile
    ? cn(
        'press flex w-full flex-col items-center justify-center px-2 py-2.5 transition-colors duration-[120ms]',
        isClaude ? 'rounded-xl' : 'rounded-2xl',
        selected ? (isClaude ? 'cc-row-active' : 'bg-active shadow-hairline') : 'bg-ink/[0.035] hover:bg-hover',
        menuOpen && !selected && 'bg-hover'
      )
    : isCollapsedRail
      ? cn(
          'press flex items-center justify-center rounded-xl transition-colors duration-[120ms]',
          isClaude ? 'size-10 p-0.5' : 'size-11',
          selected ? (isClaude ? 'cc-agent-active' : 'bg-active') : 'hover:bg-hover'
        )
      : cn(
          'flex min-h-[54px] w-full items-center gap-2.5 p-2 pr-3 text-left transition-colors duration-[120ms]',
          isClaude ? 'rounded-lg' : 'rounded-[11px]',
          selected ? (isClaude ? 'cc-row-active' : 'bg-active') : 'hover:bg-hover',
          menuOpen && !selected && 'bg-hover'
        )

  return (
    <div
      ref={rootRef}
      className={cn('group relative', fresh && 'animate-step-in')}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onContextMenu={(event) => {
        if (renaming || isCollapsedRail) return
        event.preventDefault()
        onMenuOpenChange?.(true)
      }}
    >
      {renaming && !isCollapsedRail ? (
        <div className={rowClass}>{body}</div>
      ) : (
        <button
          ref={rowRef}
          type="button"
          data-bot-row
          title={titleAttr}
          onClick={onClick}
          aria-current={selected ? 'page' : undefined}
          className={cn(rowClass, 'focus-visible:outline-offset-[-2px]')}
        >
          {body}
        </button>
      )}

      {menuContent && !renaming && !isCollapsedRail && (
        <Menu open={menuOpen} onOpenChange={onMenuOpenChange}>
          <MenuTrigger
            aria-label={menuTriggerLabel}
            className={cn(
              'press-icon absolute grid size-6 place-items-center rounded-full text-ink-secondary',
              isPinnedTile ? 'top-1.5 right-1.5' : 'top-1/2 right-2 size-7 -translate-y-1/2',
              'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
              'hover:bg-active hover:text-ink data-[state=open]:bg-active'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </MenuTrigger>
          <MenuContent align="start" side="bottom" className={menuContentClassName}>
            {menuContent}
          </MenuContent>
        </Menu>
      )}
    </div>
  )
}
