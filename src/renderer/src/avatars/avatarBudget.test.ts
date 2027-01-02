import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AvatarBudget,
  ENGINE_FRAME_INTERVAL_MS,
  MAX_ANIMATED_ENGINE_AVATARS,
  MAX_WEBGL_AVATARS,
  SharedFrameTicker,
  SlotPool,
  engineAnimationWeight
} from './avatarBudget'

afterEach(() => {
  vi.useRealTimers()
})

describe('SlotPool', () => {
  it('never grants more than its capacity and prefers higher weights, then registration order', () => {
    const pool = new SlotPool(3)
    pool.request('a', 10)
    pool.request('b', 30)
    pool.request('c', 20)
    pool.request('d', 10)
    pool.request('e', 5)

    expect(pool.size).toBe(3)
    expect(pool.has('b')).toBe(true)
    expect(pool.has('c')).toBe(true)
    expect(pool.has('a')).toBe(true)
    expect(pool.has('d')).toBe(false)
    expect(pool.has('e')).toBe(false)
  })

  it('ignores zero-weight requests and promotes waiters when a slot frees up', () => {
    const pool = new SlotPool(2)
    const listener = vi.fn()
    pool.subscribe(listener)

    pool.request('idle', 0)
    expect(pool.size).toBe(0)
    expect(listener).not.toHaveBeenCalled()

    pool.request('first', 10)
    pool.request('second', 10)
    // Reaching capacity notified twice; a third equal-weight waiter does not change the granted set.
    pool.request('third', 10)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(pool.has('third')).toBe(false)

    pool.release('first')
    expect(listener).toHaveBeenCalledTimes(3)
    expect(pool.has('third')).toBe(true)
  })

  it('returns to zero slots and listeners after 30 request/release cycles', () => {
    const pool = new SlotPool(MAX_WEBGL_AVATARS)
    for (let cycle = 0; cycle < 30; cycle++) {
      const unsub = pool.subscribe(() => undefined)
      pool.request(`avatar-${cycle}`, 30)
      expect(pool.size).toBe(1)
      pool.release(`avatar-${cycle}`)
      unsub()
    }
    expect(pool.size).toBe(0)
    expect(pool.requestCount).toBe(0)
  })
})

describe('AvatarBudget', () => {
  it('caps simultaneous WebGL focal avatars at 3 across room, decision, and live-run surfaces', () => {
    const budget = new AvatarBudget()
    budget.requestWebgl('live-1', 'live-run-focus')
    budget.requestWebgl('live-2', 'live-run-focus')
    budget.requestWebgl('decision-1', 'decision-card')
    budget.requestWebgl('room-stage', 'room-stage')
    budget.requestWebgl('cluster-1', 'room-cluster')
    budget.requestWebgl('cluster-2', 'room-cluster')

    expect(budget.webglSlots.size).toBe(MAX_WEBGL_AVATARS)
    expect(budget.webglSlots.size).toBeLessThanOrEqual(3)
    expect(budget.webglSlots.has('room-stage')).toBe(true)
    expect(budget.webglSlots.has('decision-1')).toBe(true)
    expect(budget.webglSlots.has('live-1')).toBe(true)
    expect(budget.webglSlots.has('live-2')).toBe(false)

    budget.reset()
    expect(budget.webglSlots.size).toBe(0)
  })

  it('gives idle and sleeping avatars zero animation weight so lists stay static', () => {
    expect(engineAnimationWeight('idle')).toBe(0)
    expect(engineAnimationWeight('sleep')).toBe(0)
    expect(engineAnimationWeight('listen')).toBeGreaterThan(0)
    expect(engineAnimationWeight('think')).toBeGreaterThan(engineAnimationWeight('listen'))
    expect(engineAnimationWeight('speak')).toBeGreaterThan(engineAnimationWeight('think'))
    expect(MAX_ANIMATED_ENGINE_AVATARS).toBeLessThanOrEqual(6)
  })
})

describe('SharedFrameTicker', () => {
  it('runs a single <=4 fps interval, skips ticks while hidden, and stops when the last subscriber leaves', () => {
    vi.useFakeTimers()
    let hidden = false
    let clock = 1_000
    const ticker = new SharedFrameTicker(ENGINE_FRAME_INTERVAL_MS, () => clock, () => hidden)
    expect(ENGINE_FRAME_INTERVAL_MS).toBeGreaterThanOrEqual(250)
    expect(ticker.running).toBe(false)

    const a = vi.fn()
    const b = vi.fn()
    const unsubA = ticker.subscribe(a)
    const unsubB = ticker.subscribe(b)
    expect(ticker.running).toBe(true)
    expect(ticker.subscriberCount).toBe(2)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(ENGINE_FRAME_INTERVAL_MS)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)

    hidden = true
    clock += 5_000
    vi.advanceTimersByTime(ENGINE_FRAME_INTERVAL_MS * 4)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)

    hidden = false
    vi.advanceTimersByTime(ENGINE_FRAME_INTERVAL_MS)
    expect(a).toHaveBeenCalledTimes(2)
    expect(a).toHaveBeenLastCalledWith(6_000)

    unsubA()
    expect(ticker.running).toBe(true)
    unsubB()
    expect(ticker.running).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
