import type { PlatformId } from '@adapters/types'
import type { Bot } from '@/types'

export type HistoryRefreshReason = 'select' | 'focus' | 'poll' | 'manual'

export const HISTORY_SELECT_MIN_GAP_MS = 1_500
export const HISTORY_FOCUS_MIN_GAP_MS = 5_000
export const HISTORY_POLL_INTERVAL_MS = 30_000
export const LIVE_STREAM_FRESH_MS = 60_000

const LIVE_STREAM_PLATFORMS: ReadonlySet<PlatformId> = new Set(['grok', 'dot', 'cue', 'ds-bot', 'meta-muse'])
const MAX_TRACKED_BOTS = 512

export function hasLiveHistoryStream(platformId: PlatformId): boolean {
  return LIVE_STREAM_PLATFORMS.has(platformId)
}

export function historyScopeKey(
  bot: Pick<Bot, 'id' | 'activeAccountId' | 'selectedAgentId' | 'activeSessionId' | 'hermesSessionKey'>
): string {
  return JSON.stringify([
    bot.id,
    bot.activeAccountId,
    bot.selectedAgentId ?? '',
    bot.activeSessionId ?? '',
    bot.hermesSessionKey ?? ''
  ])
}

export function shouldRefreshHistory(opts: {
  platformId: PlatformId
  reason: HistoryRefreshReason
  now: number
  lastHydratedAt?: number
  lastLiveEventAt?: number
  typing?: boolean
}): boolean {
  const { platformId, reason, now, lastHydratedAt = 0, lastLiveEventAt = 0, typing = false } = opts
  if (reason === 'manual') return true
  if ((reason === 'focus' || reason === 'poll') && typing && now - lastLiveEventAt < LIVE_STREAM_FRESH_MS) {
    return false
  }
  if (reason === 'select') return now - lastHydratedAt >= HISTORY_SELECT_MIN_GAP_MS

  const live = hasLiveHistoryStream(platformId)
  if (live && now - lastLiveEventAt < LIVE_STREAM_FRESH_MS) return false
  if (reason === 'focus') return now - lastHydratedAt >= HISTORY_FOCUS_MIN_GAP_MS
  if (!live) return now - lastHydratedAt >= HISTORY_FOCUS_MIN_GAP_MS
  return now - Math.max(lastHydratedAt, lastLiveEventAt) >= LIVE_STREAM_FRESH_MS
}

export class HistoryRefreshCoordinator {
  private readonly inFlight = new Map<string, { token: unknown; promise: Promise<unknown> }>()
  private readonly hydratedAt = new Map<string, { botId: string; at: number }>()
  private readonly liveAt = new Map<string, number>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  shouldRefresh(
    bot: Pick<Bot, 'id' | 'platformId' | 'activeAccountId' | 'selectedAgentId' | 'activeSessionId' | 'hermesSessionKey'>,
    reason: HistoryRefreshReason,
    typing = false
  ): boolean {
    return shouldRefreshHistory({
      platformId: bot.platformId,
      reason,
      now: this.now(),
      lastHydratedAt: this.hydratedAt.get(historyScopeKey(bot))?.at,
      lastLiveEventAt: this.liveAt.get(bot.id),
      typing
    })
  }

  run<T>(key: string, token: unknown, task: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key)
    if (pending && pending.token === token) return pending.promise as Promise<T>
    const request: { token: unknown; promise: Promise<T> } = { token, promise: undefined as unknown as Promise<T> }
    request.promise = (async () => task())().finally(() => {
      if (this.inFlight.get(key) === request) this.inFlight.delete(key)
    })
    this.inFlight.set(key, request)
    return request.promise
  }

  isLoading(key: string): boolean {
    return this.inFlight.has(key)
  }

  markHydrated(
    bot: Pick<Bot, 'id' | 'activeAccountId' | 'selectedAgentId' | 'activeSessionId' | 'hermesSessionKey'>
  ): void {
    const at = this.now()
    const key = historyScopeKey(bot)
    this.hydratedAt.delete(key)
    this.hydratedAt.set(key, { botId: bot.id, at })
    if (this.hydratedAt.size > MAX_TRACKED_BOTS) {
      const oldest = this.hydratedAt.keys().next().value
      if (oldest !== undefined) this.hydratedAt.delete(oldest)
    }
    this.touchLive(bot.id, at)
  }

  touchLive(botId: string, at = this.now()): void {
    this.liveAt.delete(botId)
    this.liveAt.set(botId, at)
    if (this.liveAt.size > MAX_TRACKED_BOTS) {
      const oldest = this.liveAt.keys().next().value
      if (oldest !== undefined) this.liveAt.delete(oldest)
    }
  }

  forgetBot(botId: string): void {
    this.liveAt.delete(botId)
    for (const [key, entry] of [...this.hydratedAt.entries()]) {
      if (entry.botId === botId) this.hydratedAt.delete(key)
    }
  }

  clear(): void {
    this.hydratedAt.clear()
    this.liveAt.clear()
  }
}

export const historyRefreshCoordinator = new HistoryRefreshCoordinator()
