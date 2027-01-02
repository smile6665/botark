import { describe, expect, it, vi } from 'vitest'
import { runIsolatedDispatch } from './bot-runner'

describe('isolated dispatch timeout', () => {
  it('aborts a hanging model call and returns a clear timeout', async () => {
    vi.useFakeTimers()
    try {
      const complete = vi.fn(() => new Promise<string>(() => undefined))
      const run = runIsolatedDispatch({
        roomId: 'room-a',
        messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
        timeoutMs: 30,
        model: { complete }
      })
      const rejected = expect(run).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(30)
      await rejected
      expect(complete).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts the signal handed to the provider when the dispatch times out', async () => {
    let seen: AbortSignal | undefined
    await expect(runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
      timeoutMs: 30,
      model: {
        complete: (_prompt, signal) => {
          seen = signal
          return new Promise(() => undefined)
        }
      }
    })).rejects.toThrow(/timed out/)
    expect(seen?.aborted).toBe(true)
  })

  it('cancels when the caller aborts and ignores a late model reply', async () => {
    const abort = new AbortController()
    let release: ((text: string) => void) | undefined
    const pending = new Promise<string>((resolve) => { release = resolve })
    const run = runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
      timeoutMs: 5_000,
      signal: abort.signal,
      model: { complete: () => pending }
    })
    abort.abort()
    await expect(run).rejects.toThrow(/cancelled/)
    release!('late')
  })
})
