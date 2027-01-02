import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Moon, Palette, Sun } from 'lucide-react'
import { runtimePlatform } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, useBotStore } from '@/store/botStore'
import { resolveThemeMode, usePrefsStore } from '@/store/prefsStore'
import { t, useT } from '@/lib/i18n'
import { WindowControlsEndProvider } from '@/components/layout/windowControls'

interface AppShellProps {
  sidebar: ReactNode
  main: ReactNode
  aside: ReactNode
  asideOpen: boolean
}

function useResolvedDark(): boolean {
  const theme = usePrefsStore((s) => s.theme)
  const [dark, setDark] = useState(() => resolveThemeMode(theme) === 'dark')
  useEffect(() => {
    const sync = () => setDark(resolveThemeMode(theme) === 'dark')
    sync()
    if (theme !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    if (typeof query.addEventListener !== 'function') return
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [theme])
  return dark
}

function ClaudeCodeTitlebar() {
  const tr = useT()
  const isDark = useResolvedDark()
  const setTheme = usePrefsStore((s) => s.setTheme)
  const setUiStyle = usePrefsStore((s) => s.setUiStyle)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const activeBotName = useBotStore((s) => s.bots.find((b) => b.id === s.selectedBotId)?.name)
  const crumb = activeBotName ? `~/botark/${activeBotName}` : '~/workspace/botark'

  return (
    <header
      className={cn(
        'cc-chrome-bar drag-region window-controls-end flex shrink-0 items-center justify-between border-b px-3 text-xs select-none',
        runtimePlatform === 'darwin' ? 'h-[46px] pl-[78px]' : 'window-controls-start h-[38px]'
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="cc-accent-soft flex size-5 items-center justify-center rounded-md border">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" />
            </svg>
          </span>
          <span className="font-semibold tracking-tight text-ink">BotArk</span>
        </div>
        <button
          type="button"
          onClick={() => setSettingsOpen(true, 'general')}
          title={tr('Interface style')}
          className="no-drag hidden shrink-0 items-center gap-1.5 rounded border border-line bg-surface px-2 py-0.5 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink sm:inline-flex"
        >
          <span className="size-1.5 rounded-full bg-accent-600" aria-hidden />
          <span>claude-code theme</span>
        </button>
        <span className="hidden truncate font-mono text-[11px] text-ink-muted md:inline">{crumb}</span>
      </div>

      <div className="no-drag flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setUiStyle('default')}
          title={tr('Switch to Default style')}
          aria-label={tr('Switch to Default style')}
          className="flex h-6 items-center gap-1 rounded-md border border-line bg-surface px-2 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink"
        >
          <Palette className="size-3" aria-hidden />
          <span className="hidden sm:inline">{tr('Default')}</span>
        </button>
        <button
          type="button"
          onClick={() => setTheme(isDark ? 'light' : 'dark')}
          title={tr('Toggle light / dark theme')}
          aria-label={tr('Toggle light / dark theme')}
          className="flex h-6 items-center gap-1.5 rounded-md border border-line bg-surface px-2 font-mono text-[11px] text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink"
        >
          {isDark ? <Sun className="size-3.5" aria-hidden /> : <Moon className="size-3.5" aria-hidden />}
          <span className="hidden sm:inline">{isDark ? 'Dark' : 'Light'}</span>
        </button>
      </div>
    </header>
  )
}

function dragWidth(start: { x: number; width: number }, clientX: number): number {
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, start.width + clientX - start.x)))
}

/**
 * Right-edge grip of the sidebar: drag to resize, double-click to reset,
 * ←/→ when focused.
 */
function SidebarGrip({ sidebarRef }: { sidebarRef: RefObject<HTMLElement | null> }) {
  const width = useBotStore((s) => s.sidebarWidth)
  const setWidth = useBotStore((s) => s.setSidebarWidth)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ pointerId: number; x: number; width: number; next: number } | null>(null)
  const frame = useRef<number | null>(null)
  const grip = useRef<HTMLDivElement>(null)

  const endDrag = (commit: boolean) => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    if (commit) setWidth(current.next)
    const savedWidth = useBotStore.getState().sidebarWidth
    if (sidebarRef.current) {
      sidebarRef.current.style.width = `${savedWidth}px`
      sidebarRef.current.style.removeProperty('transition-property')
    }
    grip.current?.setAttribute('aria-valuenow', String(savedWidth))
    setDragging(false)
  }

  useLayoutEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    if (drag.current) sidebarRef.current?.style.removeProperty('transition-property')
  }, [sidebarRef])

  return (
    <div
      ref={grip}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('Resize sidebar')}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointerId: event.pointerId, x: event.clientX, width, next: width }
        sidebarRef.current?.style.setProperty('transition-property', 'none')
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        current.next = dragWidth(current, event.clientX)
        if (frame.current !== null) return
        frame.current = requestAnimationFrame(() => {
          frame.current = null
          if (sidebarRef.current) sidebarRef.current.style.width = `${current.next}px`
          grip.current?.setAttribute('aria-valuenow', String(current.next))
        })
      }}
      onPointerUp={(event) => {
        const current = drag.current
        if (!current || event.pointerId !== current.pointerId) return
        current.next = dragWidth(current, event.clientX)
        endDrag(true)
      }}
      onLostPointerCapture={(event) => { if (drag.current?.pointerId === event.pointerId) endDrag(false) }}
      onPointerCancel={(event) => { if (drag.current?.pointerId === event.pointerId) endDrag(false) }}
      onDoubleClick={() => setWidth(SIDEBAR_DEFAULT)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          setWidth(width + (event.key === 'ArrowRight' ? 16 : -16))
        }
      }}
      className={cn(
        'no-drag group absolute inset-y-0 -right-[3px] z-10 w-1.5 touch-none cursor-col-resize outline-none',
        dragging && 'cursor-col-resize'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'absolute inset-y-0 left-[2px] w-[2px] rounded-full bg-transparent transition-colors duration-150',
          'group-hover:bg-line-strong group-focus-visible:bg-accent-600',
          dragging && 'bg-accent-600 group-hover:bg-accent-600'
        )}
      />
    </div>
  )
}

/**
 * Three columns: the sidebar on the canvas, then the conversation and the
 * details panel on one surface. Claude Code style adds the slim warm chrome
 * bar above the three panes and tightens the rail and inspector widths.
 */
export function AppShell({ sidebar, main, aside, asideOpen }: AppShellProps) {
  const sidebarRef = useRef<HTMLElement>(null)
  const sidebarWidth = useBotStore((s) => s.sidebarWidth)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const collapsedWidth = isClaude ? 58 : 68
  const inspectorWidthClass = isClaude ? 'w-[320px]' : 'w-[300px]'

  return (
    <div className={cn('flex h-full w-full overflow-hidden bg-canvas text-ink', isClaude && 'flex-col')}>
      {isClaude && <ClaudeCodeTitlebar />}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <nav
          ref={sidebarRef}
          aria-label={t('Bots')}
          style={{ width: sidebarCollapsed ? collapsedWidth : sidebarWidth }}
          className={cn(
            'relative flex shrink-0 flex-col border-r bg-canvas transition-[width] duration-[240ms] ease-flow motion-reduce:transition-none',
            isClaude ? 'cc-rail border-line' : 'border-ink/[0.12]'
          )}
        >
          {sidebar}
          {!sidebarCollapsed && <SidebarGrip sidebarRef={sidebarRef} />}
        </nav>

        <div className="flex min-w-0 flex-1">
          <div className="flex min-w-0 flex-1 overflow-hidden bg-main">
            <main className="flex min-w-0 flex-1 flex-col">
              <WindowControlsEndProvider end={!isClaude && !asideOpen}>{main}</WindowControlsEndProvider>
            </main>
            {/* Keep the content at its final width while the edge moves. */}
            <aside
              aria-label={t('Bot details')}
              aria-hidden={!asideOpen}
              inert={!asideOpen}
              className={cn(
                'flex shrink-0 flex-col overflow-hidden border-line transition-[width] ease-flow motion-reduce:transition-none',
                isClaude ? 'cc-panel' : 'bg-main',
                asideOpen ? `${inspectorWidthClass} border-l duration-[240ms]` : 'w-0 duration-200'
              )}
            >
              <div
                className={cn(
                  'flex h-full flex-col transition-[opacity,translate] ease-flow motion-reduce:transition-none',
                  inspectorWidthClass,
                  asideOpen ? 'translate-x-0 opacity-100 duration-200' : 'translate-x-2 opacity-0 duration-150'
                )}
              >
                <WindowControlsEndProvider end={!isClaude && asideOpen}>{aside}</WindowControlsEndProvider>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </div>
  )
}
