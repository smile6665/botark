import type { AdapterEvent } from '@adapters/types'
import type { Bot } from '@/types'

let indexedBots: readonly Bot[] | undefined
let botsById = new Map<string, Bot>()
const MAX_TRACKED_TURN_BOTS = 256
const activeTurnSessions = new Map<string, { accountId: string; sessions: Set<string> }>()

/** Track server-allocated/rotated session ids for an in-flight turn so stream events are not dropped. */
export function trackActiveTurnSession(botId: string, accountId: string, sessionId?: string): void {
  if (!sessionId) return
  let entry = activeTurnSessions.get(botId)
  if (!entry || entry.accountId !== accountId) entry = { accountId, sessions: new Set() }
  entry.sessions.add(sessionId)
  activeTurnSessions.delete(botId)
  activeTurnSessions.set(botId, entry)
  if (activeTurnSessions.size > MAX_TRACKED_TURN_BOTS) {
    const oldest = activeTurnSessions.keys().next().value
    if (oldest !== undefined) activeTurnSessions.delete(oldest)
  }
}

export function hasActiveTurnSession(botId: string, accountId: string, sessionId?: string): boolean {
  if (!sessionId) return false
  const entry = activeTurnSessions.get(botId)
  return Boolean(entry && entry.accountId === accountId && entry.sessions.has(sessionId))
}

export function clearActiveTurnSessions(botId: string): void {
  activeTurnSessions.delete(botId)
}

function botById(bots: readonly Bot[], id: string): Bot | undefined {
  if (indexedBots !== bots) {
    indexedBots = bots
    botsById = new Map(bots.map((bot) => [bot.id, bot]))
  }
  return botsById.get(id)
}

export function getEventBot(
  bots: readonly Bot[],
  accountId: string,
  conversationId?: string,
  sessionId?: string
): Bot | undefined {
  if (conversationId?.startsWith('room-turn-')) return
  const matches = (bot: Bot) =>
    bot.activeAccountId === accountId &&
    (bot.platformId === 'today' || bot.platformId === 'fo' || !sessionId || !bot.activeSessionId || bot.activeSessionId === sessionId ||
      hasActiveTurnSession(bot.id, accountId, sessionId))
  // Adapters use accountId only when there is no explicit bot ID.
  if (conversationId && conversationId !== accountId) {
    const bot = botById(bots, conversationId)
    return bot && matches(bot) ? bot : undefined
  }
  if (sessionId) {
    const exact = bots.find((bot) => bot.activeAccountId === accountId && bot.activeSessionId === sessionId)
    if (exact) return exact
  }
  return bots.find(matches)
}

export function belongsToSelectedSession(event: AdapterEvent, bots: Bot[]): boolean {
  switch (event.type) {
    case 'message': {
      const message = event.message
      return Boolean(getEventBot(bots, message.accountId, message.conversationId, message.sessionId))
    }
    case 'typing':
    case 'message_delta':
      return Boolean(getEventBot(bots, event.accountId, event.conversationId, event.sessionId))
    case 'activity':
      return Boolean(getEventBot(bots, event.accountId, undefined, event.sessionId))
    default:
      return true
  }
}
