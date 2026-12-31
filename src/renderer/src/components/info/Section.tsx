import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ChevronRight } from 'lucide-react'
import { Collapse } from '@/components/ui/Collapse'
import { cn } from '@/lib/cn'
import { usePrefsStore } from '@/store/prefsStore'

/** Default open state for Sections below; rarely used panes wrap themselves in `<SectionsCollapsed>`. */
const DefaultOpen = createContext(true)

export function SectionsCollapsed({ children }: { children: ReactNode }) {
  return <DefaultOpen.Provider value={false}>{children}</DefaultOpen.Provider>
}

const STORE_KEY = 'bothub.info.sections'

export interface SectionHeightResize {
  /** Saved card height in px, or null for automatic flex sizing. */
  value: number | null
  min: number
  max: number
  label: string
  title?: string
  /** Called with a clamped height on commit, or null when reset to auto (double-click). */
  onChange: (next: number | null) => void
}

const DRAG_THRESHOLD_PX = 4

function clampHeight(value: number, min: number, max: number): number {
  return Math.round(Math.min(max, Math.max(min, value)))
}

function SectionHeightGrip({
  sectionRef,
  cardRef,
  resize
}: {
  sectionRef: RefObject<HTMLElement | null>
  cardRef: RefObject<HTMLDivElement | null>
  resize: SectionHeightResize
}) {
  const { value, min, max, label, title, onChange } = resize
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ pointerId: number; y: number; height: number; next: number; started: boolean } | null>(null)
  const frame = useRef<number | null>(null)
  const grip = useRef<HTMLDivElement>(null)
  const valueRef = useRef(value)
  valueRef.current = value
  const boundsRef = useRef({ min, max })
  boundsRef.current = { min, max }

  const clearTransientStyles = () => {
    sectionRef.current?.style.removeProperty('flex-shrink')
    sectionRef.current?.style.removeProperty('min-height')
  }

  const syncSavedHeight = (saved: number | null) => {
    if (cardRef.current) {
      if (saved !== null) cardRef.current.style.height = `${saved}px`
      else cardRef.current.style.removeProperty('height')
    }
    clearTransientStyles()
    if (grip.current) {
      if (saved !== null) grip.current.setAttribute('aria-valuenow', String(saved))
      else grip.current.removeAttribute('aria-valuenow')
    }
  }

  const beginDrag = (current: { height: number; started: boolean }) => {
    if (current.started) return
    current.started = true
    if (sectionRef.current) {
      sectionRef.current.style.flexShrink = '0'
      sectionRef.current.style.minHeight = '0px'
    }
    if (cardRef.current) cardRef.current.style.height = `${current.height}px`
    setDragging(true)
  }

  const endDrag = (commit: boolean) => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    if (!current.started) return
    if (commit) {
      if (cardRef.current) cardRef.current.style.height = `${current.next}px`
      grip.current?.setAttribute('aria-valuenow', String(current.next))
      if (current.next === valueRef.current) clearTransientStyles()
      onChange(current.next)
    } else {
      syncSavedHeight(valueRef.current)
    }
    setDragging(false)
  }

  useLayoutEffect(() => {
    if (drag.current?.started) return
    clearTransientStyles()
    if (value === null) cardRef.current?.style.removeProperty('height')
  }, [value, sectionRef, cardRef])

  useLayoutEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    if (drag.current?.started) syncSavedHeight(valueRef.current)
  }, [])

  const measureRawHeight = () =>
    Math.round(valueRef.current ?? (cardRef.current?.getBoundingClientRect().height || min))

  return (
    <div
      ref={grip}
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value ?? undefined}
      title={title}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        event.preventDefault()
        const startHeight = measureRawHeight()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        drag.current = { pointerId: event.pointerId, y: event.clientY, height: startHeight, next: startHeight, started: false }
      }}
      onPointerMove={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        const deltaY = event.clientY - current.y
        if (!current.started) {
          if (Math.abs(deltaY) < DRAG_THRESHOLD_PX) return
          beginDrag(current)
        }
        const bounds = boundsRef.current
        current.next = clampHeight(current.height + deltaY, bounds.min, bounds.max)
        if (frame.current !== null) return
        frame.current = requestAnimationFrame(() => {
          frame.current = null
          if (cardRef.current) cardRef.current.style.height = `${current.next}px`
          grip.current?.setAttribute('aria-valuenow', String(current.next))
        })
      }}
      onPointerUp={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        const deltaY = event.clientY - current.y
        if (!current.started && Math.abs(deltaY) < DRAG_THRESHOLD_PX) {
          endDrag(false)
          return
        }
        beginDrag(current)
        const bounds = boundsRef.current
        current.next = clampHeight(current.height + deltaY, bounds.min, bounds.max)
        endDrag(true)
      }}
      onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) endDrag(false) }}
      onPointerCancel={(event) => { if (drag.current?.pointerId === event.pointerId) endDrag(false) }}
      onDoubleClick={() => {
        if (drag.current) endDrag(false)
        syncSavedHeight(null)
        onChange(null)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        onChange(clampHeight(measureRawHeight() + (event.key === 'ArrowDown' ? 24 : -24), min, max))
      }}
      className={cn(
        'no-drag group flex h-2.5 shrink-0 touch-none cursor-row-resize items-center justify-center rounded-b-lg outline-none select-none',
        dragging && 'cursor-row-resize'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'h-[3px] w-9 rounded-full bg-ink-muted/35 transition-[width,background-color] duration-150',
          'group-hover:w-12 group-hover:bg-ink-muted/75 group-focus-visible:w-12 group-focus-visible:bg-accent-600',
          dragging && 'w-12 bg-accent-600 group-hover:bg-accent-600'
        )}
      />
    </div>
  )
}

function readOpen(title: string, fallback: boolean): boolean {
  try {
    const map = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') as Record<string, boolean>
    return typeof map[title] === 'boolean' ? map[title]! : fallback
  } catch {
    return fallback
  }
}

function writeOpen(title: string, open: boolean) {
  try {
    const map = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') as Record<string, boolean>
    map[title] = open
    localStorage.setItem(STORE_KEY, JSON.stringify(map))
  } catch {
    /* storage unavailable: state stays in memory */
  }
}

interface SectionProps {
  title: string
  count?: number
  action?: ReactNode
  children: ReactNode
  /** Rows inside run edge to edge (they pad themselves). */
  flush?: boolean
  className?: string
  /** Override the inherited default open state. */
  defaultOpen?: boolean
  /** Bump to a new value to force the section open (e.g. command-palette jump). */
  revealKey?: number
  /** Notified whenever the user toggles the section. */
  onOpenChange?: (open: boolean) => void
  /** Cap expanded height to remaining flex-column space so inner content scrolls instead of the panel. */
  constrainHeight?: boolean
  /** Minimum height class applied only while expanded under constrainHeight. */
  openMinHeightClassName?: string
  /** Optional bottom drag handle to resize the expanded card height. */
  heightResize?: SectionHeightResize
}

/** Collapsible titled card — the details panel's only building block. Open state persists per title. */
export function Section({
  title,
  count,
  action,
  children,
  flush = false,
  className,
  defaultOpen,
  revealKey,
  onOpenChange,
  constrainHeight = false,
  openMinHeightClassName,
  heightResize
}: SectionProps) {
  const inherited = useContext(DefaultOpen)
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const [open, setOpen] = useState(() => readOpen(title, defaultOpen ?? inherited))
  const lastRevealKey = useRef(revealKey)
  const sectionRef = useRef<HTMLElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const hasCustomHeight = Boolean(heightResize && heightResize.value !== null)
  useEffect(() => {
    if (revealKey === undefined || revealKey === lastRevealKey.current) return
    lastRevealKey.current = revealKey
    setOpen(true)
    writeOpen(title, true)
  }, [revealKey])
  const card = (
    <div
      ref={heightResize ? cardRef : undefined}
      style={hasCustomHeight ? { height: heightResize!.value! } : undefined}
      className={cn(
        isClaude
          ? 'overflow-hidden border-t border-line bg-main'
          : cn(!heightResize && 'mt-1', 'overflow-hidden rounded-xl border border-line bg-surface'),
        !flush && 'px-3 py-2.5',
        constrainHeight && 'flex min-h-0 flex-col',
        hasCustomHeight && 'shrink-0'
      )}
    >
      {children}
    </div>
  )
  const headerEl = (
    <header
      className={cn(
        'group flex shrink-0 items-center gap-1 transition-colors',
        isClaude ? 'h-9 px-2.5 hover:bg-surface-hover' : 'h-7 rounded-lg pr-1 hover:bg-hover/60'
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open)
          writeOpen(title, !open)
          onOpenChange?.(!open)
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ink/20"
      >
        <ChevronRight
          aria-hidden
          className={cn('size-3.5 shrink-0 text-ink-muted transition-transform duration-200 ease-flow', open && 'rotate-90')}
        />
        <h3 className={cn('truncate text-[12px] font-semibold tracking-tight', isClaude ? 'text-ink' : 'text-ink-secondary')}>{title}</h3>
        {count !== undefined && count > 0 && (
          <span
            className={cn(
              'px-1.5 text-[10.5px] leading-4 font-medium text-ink-muted tabular-nums',
              isClaude ? 'rounded-md border border-line bg-surface font-mono text-[10px]' : 'rounded-full bg-hover'
            )}
          >
            {count}
          </span>
        )}
      </button>
      {action && open && <div className="flex shrink-0 animate-fade-in items-center">{action}</div>}
    </header>
  )
  const bodyEl = (
    <Collapse open={open} constrainHeight={constrainHeight}>
      {heightResize ? (
        <div className={cn(!isClaude && 'mt-1', constrainHeight && 'flex min-h-0 flex-col')}>
          {card}
          <SectionHeightGrip sectionRef={sectionRef} cardRef={cardRef} resize={heightResize} />
        </div>
      ) : (
        card
      )}
    </Collapse>
  )
  return (
    <section
      ref={heightResize ? sectionRef : undefined}
      data-section-constrain={constrainHeight || undefined}
      className={cn(
        'px-3',
        isClaude ? 'pt-2' : 'pt-2.5',
        constrainHeight && 'flex min-h-0 flex-col',
        constrainHeight && open && !hasCustomHeight && openMinHeightClassName,
        constrainHeight && (!open || hasCustomHeight || !openMinHeightClassName) && 'shrink-0',
        heightResize && open && !isClaude && '-mb-1',
        className
      )}
    >
      {isClaude ? (
        <div className={cn('cc-panel overflow-hidden rounded-xl border', constrainHeight && 'flex min-h-0 flex-col')}>
          {headerEl}
          {bodyEl}
        </div>
      ) : (
        <>
          {headerEl}
          {bodyEl}
        </>
      )}
    </section>
  )
}

/** One-line placeholder for an empty card. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-0.5 text-[12px] text-ink-muted">{children}</p>
}
