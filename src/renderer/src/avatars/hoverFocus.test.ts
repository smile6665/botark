import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_RUN_HOVER_FOCUS_DELAY_MS, createHoverFocusDebouncer } from './hoverFocus'

afterEach(() => {
  vi.useRealTimers()
})

describe('createHoverFocusDebouncer', () => {
  it('commits zero focal changes when sweeping the pointer across 6 Live Run rows', () => {
    vi.useFakeTimers()
    const changes: Array<string | null> = []
    const focus = createHoverFocusDebouncer((id) => changes.push(id))

    // Sweep across 6 rows, dwelling 40ms on each (well under the debounce delay).
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) {
      focus.hoverEnter(id)
      vi.advanceTimersByTime(40)
      focus.hoverLeave(id)
    }
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS * 2)

    expect(changes).toEqual([])
    expect(focus.getFocusedId()).toBeNull()
  })

  it('commits exactly one change once the pointer settles on a row', () => {
    vi.useFakeTimers()
    const changes: Array<string | null> = []
    const focus = createHoverFocusDebouncer((id) => changes.push(id))

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      focus.hoverEnter(id)
      vi.advanceTimersByTime(40)
      focus.hoverLeave(id)
    }
    focus.hoverEnter('r6')
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS - 1)
    expect(changes).toEqual([])

    vi.advanceTimersByTime(1)
    expect(changes).toEqual(['r6'])
    expect(focus.getFocusedId()).toBe('r6')
  })

  it('moves directly from one settled row to the next without jumping back to the lead row', () => {
    vi.useFakeTimers()
    const changes: Array<string | null> = []
    const focus = createHoverFocusDebouncer((id) => changes.push(id))

    focus.hoverEnter('r1')
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS)
    expect(changes).toEqual(['r1'])

    // Slide onto r2 within the debounce window: no intermediate null commit.
    focus.hoverLeave('r1')
    vi.advanceTimersByTime(30)
    focus.hoverEnter('r2')
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS)
    expect(changes).toEqual(['r1', 'r2'])

    // Leaving the list entirely reverts to the lead row (null) after the delay.
    focus.hoverLeave('r2')
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS)
    expect(changes).toEqual(['r1', 'r2', null])
  })

  it('applies keyboard focus and blur immediately and cancels pending hover timers', () => {
    vi.useFakeTimers()
    const changes: Array<string | null> = []
    const focus = createHoverFocusDebouncer((id) => changes.push(id))

    focus.hoverEnter('r1')
    focus.focus('r3')
    expect(changes).toEqual(['r3'])
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS * 2)
    expect(changes).toEqual(['r3'])

    focus.blur('r2')
    expect(changes).toEqual(['r3'])
    focus.blur('r3')
    expect(changes).toEqual(['r3', null])
  })

  it('cancels any pending hover commit on dispose', () => {
    vi.useFakeTimers()
    const changes: Array<string | null> = []
    const focus = createHoverFocusDebouncer((id) => changes.push(id))

    focus.hoverEnter('r1')
    focus.dispose()
    vi.advanceTimersByTime(LIVE_RUN_HOVER_FOCUS_DELAY_MS * 2)
    expect(changes).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})
