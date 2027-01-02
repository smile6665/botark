import type { StateId } from '@meowsora/bloub-react'

/**
 * Hard cap on simultaneously mounted WebGL `<BloubBot>` players across the whole
 * renderer. Chromium caps active WebGL contexts (~16/page) and Bloub falls back
 * to one direct WebGL2 context per canvas when `bitmaprenderer` transfer is
 * unavailable, so only focal avatars (room speaker stage, focused Live Run row,
 * open Decision Inbox card) may hold a WebGL slot; everything else renders an
 * engine-sampled SVG frame.
 */
export const MAX_WEBGL_AVATARS = 3

/** Hard cap on concurrently animating low-fps `createEngine()` SVG avatars. */
export const MAX_ANIMATED_ENGINE_AVATARS = 6

/** Low-fps cadence for engine-rendered SVG avatars (4 fps). */
export const ENGINE_FRAME_INTERVAL_MS = 250

export type FocalAvatarPriority = 'room-stage' | 'decision-card' | 'live-run-focus' | 'room-cluster'

const FOCAL_PRIORITY_WEIGHT: Record<FocalAvatarPriority, number> = {
  'room-stage': 30,
  'decision-card': 20,
  'live-run-focus': 10,
  'room-cluster': 5
}

/** Animation weight per Bloub state; `0` means list avatars hold a static poster frame. */
export function engineAnimationWeight(state: StateId): number {
  switch (state) {
    case 'speak':
      return 5
    case 'work':
      return 4
    case 'think':
      return 3
    case 'listen':
      return 2
    case 'idle':
    case 'sleep':
    default:
      return 0
  }
}

interface SlotRequest {
  readonly weight: number
  readonly seq: number
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}

/**
 * Grants a bounded number of slots to the highest-weight requesters (ties broken
 * by registration order) and notifies subscribers only when the granted set changes.
 */
export class SlotPool {
  private readonly requests = new Map<string, SlotRequest>()
  private readonly listeners = new Set<() => void>()
  private granted: ReadonlySet<string> = new Set()
  private nextSeq = 0

  constructor(private readonly capacity: number) {}

  request(id: string, weight: number): void {
    const existing = this.requests.get(id)
    if (existing && existing.weight === weight) return
    this.requests.set(id, { weight, seq: existing?.seq ?? this.nextSeq++ })
    this.recompute()
  }

  release(id: string): void {
    if (!this.requests.delete(id)) return
    this.recompute()
  }

  has(id: string): boolean {
    return this.granted.has(id)
  }

  get size(): number {
    return this.granted.size
  }

  get requestCount(): number {
    return this.requests.size
  }

  /** Bound so it can be passed straight to `useSyncExternalStore`. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  reset(): void {
    this.requests.clear()
    this.nextSeq = 0
    if (this.granted.size === 0) return
    this.granted = new Set()
    this.emit()
  }

  private recompute(): void {
    const ranked = [...this.requests.entries()]
      .filter(([, req]) => req.weight > 0)
      .sort((a, b) => (b[1].weight - a[1].weight) || (a[1].seq - b[1].seq))
      .slice(0, this.capacity)
      .map(([id]) => id)
    const next = new Set(ranked)
    if (sameMembers(this.granted, next)) return
    this.granted = next
    this.emit()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

export type TickerListener = (nowMs: number) => void

/**
 * Single shared interval for all low-fps engine avatars. Starts on the first
 * subscriber, stops as soon as the last one unsubscribes, and skips ticks while
 * the document is hidden so background windows do no avatar work.
 */
export class SharedFrameTicker {
  private readonly listeners = new Set<TickerListener>()
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly intervalMs = ENGINE_FRAME_INTERVAL_MS,
    private readonly now: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    private readonly isHidden: () => boolean = () => typeof document !== 'undefined' && document.hidden === true
  ) {}

  get subscriberCount(): number {
    return this.listeners.size
  }

  get running(): boolean {
    return this.timer !== undefined
  }

  subscribe(listener: TickerListener): () => void {
    this.listeners.add(listener)
    if (this.timer === undefined) {
      this.timer = setInterval(() => this.tick(), this.intervalMs)
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0 && this.timer !== undefined) {
        clearInterval(this.timer)
        this.timer = undefined
      }
    }
  }

  /** Exposed for deterministic tests; production uses the interval. */
  tick(): void {
    if (this.listeners.size === 0 || this.isHidden()) return
    const at = this.now()
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener(at)
    }
  }
}

export class AvatarBudget {
  readonly webglSlots: SlotPool
  readonly engineSlots: SlotPool
  readonly ticker: SharedFrameTicker

  constructor(options: { maxWebgl?: number; maxAnimatedEngines?: number; ticker?: SharedFrameTicker } = {}) {
    this.webglSlots = new SlotPool(options.maxWebgl ?? MAX_WEBGL_AVATARS)
    this.engineSlots = new SlotPool(options.maxAnimatedEngines ?? MAX_ANIMATED_ENGINE_AVATARS)
    this.ticker = options.ticker ?? new SharedFrameTicker()
  }

  requestWebgl(id: string, priority: FocalAvatarPriority): void {
    this.webglSlots.request(id, FOCAL_PRIORITY_WEIGHT[priority])
  }

  releaseWebgl(id: string): void {
    this.webglSlots.release(id)
  }

  reset(): void {
    this.webglSlots.reset()
    this.engineSlots.reset()
  }
}

/** Process-wide budget shared by every avatar surface. */
export const avatarBudget = new AvatarBudget()
