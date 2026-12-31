import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { Collapse } from '@/components/ui/Collapse'
import { cn } from '@/lib/cn'

/** Default open state for Sections below; rarely used panes wrap themselves in `<SectionsCollapsed>`. */
const DefaultOpen = createContext(true)

export function SectionsCollapsed({ children }: { children: ReactNode }) {
  return <DefaultOpen.Provider value={false}>{children}</DefaultOpen.Provider>
}

const STORE_KEY = 'bothub.info.sections'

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
  openMinHeightClassName
}: SectionProps) {
  const inherited = useContext(DefaultOpen)
  const [open, setOpen] = useState(() => readOpen(title, defaultOpen ?? inherited))
  const lastRevealKey = useRef(revealKey)
  useEffect(() => {
    if (revealKey === undefined || revealKey === lastRevealKey.current) return
    lastRevealKey.current = revealKey
    setOpen(true)
    writeOpen(title, true)
  }, [revealKey])
  return (
    <section
      data-section-constrain={constrainHeight || undefined}
      className={cn(
        'px-3 pt-2.5',
        constrainHeight && 'flex min-h-0 flex-col',
        constrainHeight && open && openMinHeightClassName,
        className
      )}
    >
      <header className="group flex h-7 shrink-0 items-center gap-1 rounded-lg pr-1 transition-colors hover:bg-hover/60">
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
          <h3 className="truncate text-[12px] font-semibold tracking-tight text-ink-secondary">{title}</h3>
          {count !== undefined && count > 0 && (
            <span className="rounded-full bg-hover px-1.5 text-[10.5px] leading-4 font-medium text-ink-muted tabular-nums">
              {count}
            </span>
          )}
        </button>
        {action && open && <div className="flex shrink-0 animate-fade-in items-center">{action}</div>}
      </header>
      <Collapse open={open} constrainHeight={constrainHeight}>
        <div
          className={cn(
            'mt-1 overflow-hidden rounded-xl border border-line bg-surface',
            !flush && 'px-3 py-2.5',
            constrainHeight && 'flex min-h-0 flex-col'
          )}
        >
          {children}
        </div>
      </Collapse>
    </section>
  )
}

/** One-line placeholder for an empty card. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-0.5 text-[12px] text-ink-muted">{children}</p>
}
