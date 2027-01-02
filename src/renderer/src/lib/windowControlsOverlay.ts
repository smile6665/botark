export interface TitlebarAreaRect {
  x: number
  width: number
}

export interface WindowControlsInsets {
  start: number
  end: number
}

/** Caption-button insets from the overlay's draggable titlebar rectangle. */
export function windowControlsInsets(rect: TitlebarAreaRect, innerWidth: number): WindowControlsInsets {
  const start = Math.max(0, rect.x)
  const end = Math.max(0, innerWidth - rect.x - rect.width)
  return { start, end }
}

interface WindowControlsOverlayLike {
  visible: boolean
  getTitlebarAreaRect: () => TitlebarAreaRect
  addEventListener?: (type: 'geometrychange', listener: () => void) => void
  removeEventListener?: (type: 'geometrychange', listener: () => void) => void
}

function overlayApi(): WindowControlsOverlayLike | undefined {
  if (typeof navigator === 'undefined') return undefined
  return (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike }).windowControlsOverlay
}

function applyInsets(root: HTMLElement, insets: WindowControlsInsets): void {
  root.style.setProperty('--wco-safe-start', `${insets.start}px`)
  root.style.setProperty('--wco-safe-end', `${insets.end}px`)
  root.dataset.wcoStart = insets.start > 0 ? '1' : '0'
  root.dataset.wcoEnd = insets.end > 0 ? '1' : '0'
  const side = insets.start > 0 && insets.end === 0 ? 'start' : 'end'
  window.electron?.setDisplayCaptionSide?.(side)
}

/** Keep CSS safe-area insets in sync with native caption buttons. */
export function startWindowControlsOverlaySync(): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => undefined
  const root = document.documentElement
  const overlay = overlayApi()

  const sync = (): void => {
    if (overlay?.visible) {
      applyInsets(root, windowControlsInsets(overlay.getTitlebarAreaRect(), window.innerWidth))
      return
    }
    applyInsets(root, { start: 0, end: 0 })
  }

  sync()
  overlay?.addEventListener?.('geometrychange', sync)
  window.addEventListener('resize', sync)
  return () => {
    overlay?.removeEventListener?.('geometrychange', sync)
    window.removeEventListener('resize', sync)
  }
}
