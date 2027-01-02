/**
 * Delay before a hovered Live Run row takes over the WebGL focal slot. Long
 * enough that sweeping the pointer across a list of rows commits at most one
 * transition (when the pointer settles) instead of mounting and destroying a
 * `<BloubBot>` WebGL player for every row crossed.
 */
export const LIVE_RUN_HOVER_FOCUS_DELAY_MS = 175

export interface HoverFocusDebouncer {
  /** Pointer entered `id`; commits after the delay if the pointer settles there. */
  hoverEnter(id: string): void
  /** Pointer left `id`; cancels a pending enter, or reverts to the lead row after the delay. */
  hoverLeave(id: string): void
  /** Keyboard focus is deliberate and commits immediately. */
  focus(id: string): void
  blur(id: string): void
  getFocusedId(): string | null
  dispose(): void
}

export function createHoverFocusDebouncer(
  onChange: (id: string | null) => void,
  delayMs = LIVE_RUN_HOVER_FOCUS_DELAY_MS
): HoverFocusDebouncer {
  let focusedId: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const commit = (next: string | null) => {
    if (next === focusedId) return
    focusedId = next
    onChange(next)
  }

  const schedule = (next: string | null) => {
    clear()
    if (next === focusedId) return
    timer = setTimeout(() => {
      timer = undefined
      commit(next)
    }, delayMs)
  }

  return {
    hoverEnter(id) {
      schedule(id)
    },
    hoverLeave(id) {
      // Leaving an uncommitted row cancels its pending enter without touching the
      // current slot; leaving the committed row schedules a revert that a quick
      // enter on the next row cancels, avoiding an intermediate jump to the lead row.
      schedule(focusedId === id ? null : focusedId)
    },
    focus(id) {
      clear()
      commit(id)
    },
    blur(id) {
      clear()
      if (focusedId === id) commit(null)
    },
    getFocusedId: () => focusedId,
    dispose: clear
  }
}
