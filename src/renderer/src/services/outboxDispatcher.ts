import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus } from '@adapters/types'
import { outboxMessageId, outboxQueueKey, type OutboxItem, type OutboxQueue, type OutboxTarget } from '@shared/outbox'
import type { CollabRoom } from '@/rooms/model'
import {
  deliverQueuedRoomMemberTurn,
  getRoomBusyAccountKeys,
  isRoomMemberUnavailable,
  isRoomRunning,
  useRooms
} from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot, BotAccount, BotActivity, ChatMessage } from '@/types'

export interface OutboxGateSnapshot {
  bots: readonly Bot[]
  accounts: Record<string, BotAccount | undefined>
  typing: Record<string, boolean | undefined>
  activity: Record<string, BotActivity | undefined>
  messages: Record<string, ChatMessage[] | undefined>
  rooms: readonly CollabRoom[]
  isRoomRunning: (roomId: string) => boolean
  roomBusyKeys: ReadonlySet<string>
  getConversationEpoch?: (botId: string) => number
  getItemDraftEpoch?: (itemId: string) => number | undefined
}

export type OutboxGateResult =
  | { ready: true }
  | { ready: false; reason: 'busy' | 'offline' | 'missing' | 'room-running' | 'account' | 'conversation'; detail: string }

export type BotOutboxTargetMatch = { ok: true } | { ok: false; reason: 'account' | 'conversation'; detail: string }

/**
 * Conversation-scoped match for a 1:1 queued follow-up. `undefined` sessionId
 * (fresh draft / New Chat) is a distinct conversation state: only the exact
 * same draft epoch may send while unallocated, and first-ACK session allocation
 * explicitly rebinds that draft's queued items.
 */
export function evaluateBotOutboxTargetMatch(
  target: Extract<OutboxTarget, { kind: 'bot' }>,
  bot: Bot | undefined,
  currentEpoch?: number,
  itemEpoch?: number
): BotOutboxTargetMatch {
  if (!bot) return { ok: false, reason: 'conversation', detail: 'Target bot no longer exists' }
  if (bot.activeAccountId !== target.accountId) {
    return { ok: false, reason: 'account', detail: 'Bot is using a different account' }
  }
  if ((target.agentId ?? null) !== (bot.selectedAgentId ?? null)) {
    return { ok: false, reason: 'conversation', detail: 'Bot is using a different agent' }
  }
  if ((target.hermesSessionKey ?? null) !== (bot.hermesSessionKey ?? null)) {
    return { ok: false, reason: 'conversation', detail: 'Bot is in a different conversation' }
  }
  if ((target.sessionId ?? null) !== (bot.activeSessionId ?? null)) {
    return { ok: false, reason: 'conversation', detail: 'Bot is in a different conversation' }
  }
  if (
    !target.sessionId &&
    !bot.activeSessionId &&
    itemEpoch !== undefined &&
    currentEpoch !== undefined &&
    itemEpoch !== currentEpoch
  ) {
    return { ok: false, reason: 'conversation', detail: 'Bot is in a different draft conversation' }
  }
  return { ok: true }
}

function isConnected(status: ConnectionStatus | undefined): boolean {
  return status === 'online' || status === 'attention' || status === 'busy'
}

function hasOtherUnfinishedOutbound(bot: Bot, list: readonly ChatMessage[] | undefined, ownMessageId: string): boolean {
  if (!list?.length) return false
  const start = Math.max(0, list.length - 20)
  for (let i = list.length - 1; i >= start; i--) {
    const message = list[i]!
    if (message.id === ownMessageId || message.accountId !== bot.activeAccountId) continue
    if (bot.selectedAgentId && message.agentId && message.agentId !== bot.selectedAgentId) continue
    if (message.role === 'bot') return false
    if (message.role === 'user') {
      return message.delivery === 'sending' || message.delivery === 'accepted'
    }
  }
  return false
}

export function snapshotOutboxGate(): OutboxGateSnapshot {
  const bots = useBotStore.getState()
  return {
    bots: bots.bots,
    accounts: bots.accounts,
    typing: bots.typing,
    activity: bots.activity,
    messages: bots.messages,
    rooms: useRooms.getState().rooms,
    isRoomRunning,
    roomBusyKeys: getRoomBusyAccountKeys(),
    getConversationEpoch: (botId) => bots.getConversationEpoch(botId),
    getItemDraftEpoch: (itemId) => useOutboxStore.getState().getDraftEpoch(itemId)
  }
}

export function evaluateOutboxTargetGate(
  item: OutboxItem,
  snapshot: OutboxGateSnapshot,
  force: boolean
): OutboxGateResult {
  const target = item.target
  if (target.kind === 'bot') {
    const { botId, accountId } = target
    const bot = snapshot.bots.find((candidate) => candidate.id === botId)
    if (!bot) return { ready: false, reason: 'missing', detail: 'Target bot no longer exists' }
    const account = snapshot.accounts[accountId]
    if (!account) return { ready: false, reason: 'offline', detail: 'Bot has no connected account' }
    const match = evaluateBotOutboxTargetMatch(
      target,
      bot,
      snapshot.getConversationEpoch?.(botId),
      snapshot.getItemDraftEpoch?.(item.id) ?? item.draftEpoch
    )
    if (!match.ok) return { ready: false, reason: match.reason, detail: match.detail }
    const adapterStatus = adapterRegistry.get(bot.platformId)?.getStatus(accountId)
    const busyInRoom =
      snapshot.roomBusyKeys.has(accountId) ||
      Boolean(bot.selectedAgentId && snapshot.roomBusyKeys.has(`${accountId}::${bot.selectedAgentId}`))
    const busy =
      busyInRoom ||
      snapshot.typing[bot.id] === true ||
      snapshot.activity[accountId]?.busy === true ||
      account.status === 'busy' ||
      adapterStatus === 'busy' ||
      hasOtherUnfinishedOutbound(bot, snapshot.messages[bot.id], outboxMessageId(item.id))
    if (busy && !force) return { ready: false, reason: 'busy', detail: 'Bot is busy with an active turn' }
    if (account.pending) return { ready: false, reason: 'offline', detail: 'Bot account is reconnecting' }
    if (!isConnected(account.status) && !isConnected(adapterStatus)) {
      return { ready: false, reason: 'offline', detail: 'Bot account is offline' }
    }
    return { ready: true }
  }

  const room = snapshot.rooms.find((candidate) => candidate.id === target.roomId)
  if (!room) return { ready: false, reason: 'missing', detail: 'Target room no longer exists' }
  const member = room.members.find((candidate) => candidate.botId === target.memberBotId)
  if (!member) return { ready: false, reason: 'missing', detail: 'Room member no longer exists' }
  if (snapshot.isRoomRunning(room.id)) {
    return { ready: false, reason: 'room-running', detail: 'Room already has an active turn' }
  }
  if (isRoomMemberUnavailable(member)) {
    const account = snapshot.accounts[member.accountId]
    const adapterStatus = adapterRegistry.get(member.platform)?.getStatus(member.accountId)
    const offline =
      account?.pending ||
      ((!adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error') &&
        (!account || account.status === 'offline' || account.status === 'error'))
    return {
      ready: false,
      reason: offline ? 'offline' : 'busy',
      detail: offline ? 'Room member is offline' : 'Room member is busy'
    }
  }
  return { ready: true }
}

const inFlightItems = new Set<string>()
let pumping = false
let pumpQueued = false
let lifecycleEpoch = 0

/** Invalidate any zombie sends from a previous renderer lifecycle (reload / bridge restart). */
export function resetOutboxPumpLifecycle(): void {
  lifecycleEpoch += 1
  pumping = false
  pumpQueued = false
  inFlightItems.clear()
}

async function deliverClaimedItem(queueKey: string, claimed: OutboxItem, epoch: number, force: boolean): Promise<boolean> {
  const outbox = useOutboxStore.getState()
  let ackSent = false
  const onAccepted = () => {
    if (ackSent || epoch !== lifecycleEpoch) return
    ackSent = true
    void useOutboxStore.getState().ack(claimed.id).catch(() => undefined)
  }
  try {
    const outcome =
      claimed.target.kind === 'bot'
        ? await useBotStore.getState().sendOutboxMessage(
            claimed.target.botId,
            {
              itemId: claimed.id,
              ...(force ? { explicitResend: true } : {}),
              accountId: claimed.target.accountId,
              ...(claimed.target.sessionId ? { sessionId: claimed.target.sessionId } : {}),
              ...(claimed.target.agentId ? { agentId: claimed.target.agentId } : {}),
              text: claimed.text,
              ...(claimed.attachments?.length ? { attachments: claimed.attachments } : {}),
              ...(claimed.replyToId ? { replyToId: claimed.replyToId } : {}),
              ...(claimed.replyQuote ? { replyQuote: claimed.replyQuote } : {})
            },
            { onAccepted }
          )
        : await deliverQueuedRoomMemberTurn(claimed, { onAccepted })

    // Main already reconciled in-flight items on renderer reload; ignore late zombie outcomes.
    if (epoch !== lifecycleEpoch) return false
    const queuesNow = useOutboxStore.getState().queues
    const latestQueue = Object.hasOwn(queuesNow, queueKey) ? queuesNow[queueKey] : undefined
    if (outcome.accepted) {
      await useOutboxStore.getState().release(claimed.id, 'delivered')
      if (!outcome.ok && outcome.failureKind && outcome.failureKind !== 'superseded' && latestQueue && latestQueue.items.length > 1) {
        const reason =
          outcome.failureKind === 'stopped'
            ? 'stopped'
            : outcome.failureKind === 'auth'
              ? 'auth'
              : 'adapter-error'
        await useOutboxStore.getState().pause(queueKey, reason, outcome.error)
      }
      return outcome.ok
    }

    if ('deliveryUnconfirmed' in outcome && outcome.deliveryUnconfirmed) {
      await useOutboxStore.getState().release(claimed.id, 'failed', {
        reason: 'delivery-unconfirmed', error: outcome.error
      })
      return false
    }
    if (outcome.failureKind === 'busy-offline') {
      await useOutboxStore.getState().release(claimed.id, 'requeue')
      return false
    }
    if (outcome.failureKind === 'stopped') {
      await useOutboxStore.getState().release(claimed.id, 'stopped', {
        ...(outcome.error ? { error: outcome.error } : {}),
        reason: 'stopped'
      })
      return false
    }
    const reason =
      outcome.error === 'Room round limit reached'
        ? 'round-limit'
        : outcome.failureKind === 'auth'
          ? 'auth'
          : 'adapter-error'
    await useOutboxStore.getState().release(claimed.id, 'failed', {
      error: outcome.error || 'Failed to send follow-up',
      reason
    })
    return false
  } catch (error) {
    if (epoch !== lifecycleEpoch) return false
    const detail = error instanceof Error ? error.message : String(error)
    await outbox.release(claimed.id, 'failed', { error: detail, reason: 'adapter-error' }).catch(() => undefined)
    return false
  }
}

async function runPumpPass(epoch: number): Promise<boolean> {
  let progressed = false
  const keys = Object.keys(useOutboxStore.getState().queues).sort()
  for (const key of keys) {
    if (epoch !== lifecycleEpoch) return false
    const outbox = useOutboxStore.getState()
    const queue: OutboxQueue | undefined = Object.hasOwn(outbox.queues, key) ? outbox.queues[key] : undefined
    if (!queue || queue.paused) continue
    const head = queue.items[0]
    if (!head || head.status !== 'queued' || inFlightItems.has(head.id)) continue
    const keyForHead = outboxQueueKey(head.target)
    const force = outbox.isForceSend(head.id)
    if (head.deliveryUnconfirmed && !force) {
      await outbox.pause(keyForHead, 'delivery-unconfirmed', head.lastError)
      continue
    }
    const gate = evaluateOutboxTargetGate(head, snapshotOutboxGate(), force)
    if (!gate.ready) {
      if (gate.reason === 'missing') {
        await outbox.pause(keyForHead, 'adapter-error', gate.detail).catch(() => undefined)
      }
      continue
    }
    outbox.clearForceSend(head.id)
    inFlightItems.add(head.id)
    try {
      const claimed = await useOutboxStore.getState().claim(head.id)
      if (!claimed || epoch !== lifecycleEpoch) continue
      if (await deliverClaimedItem(keyForHead, claimed, epoch, force)) progressed = true
    } finally {
      inFlightItems.delete(head.id)
    }
  }
  return progressed
}

/** Drain ready head-of-queue items; safe to call concurrently (calls serialize). */
export async function pumpOutbox(): Promise<void> {
  if (pumping) {
    pumpQueued = true
    return
  }
  const epoch = lifecycleEpoch
  pumping = true
  try {
    do {
      pumpQueued = false
      const maxPasses = Object.values(useOutboxStore.getState().queues).reduce((sum, q) => sum + q.items.length, 0) + 1
      for (let pass = 0; pass < maxPasses && epoch === lifecycleEpoch; pass++) {
        if (!(await runPumpPass(epoch))) break
      }
    } while (pumpQueued && epoch === lifecycleEpoch)
  } finally {
    if (epoch === lifecycleEpoch) pumping = false
  }
}

/**
 * After a renderer reload, clear recovered `interrupted` items only when the
 * persisted workspace transcript proves the adapter accepted them. Unproven
 * items stay `paused` for explicit user Resume (and remain idempotent by id).
 */
export async function reconcileInterruptedOutbox(): Promise<void> {
  const outbox = useOutboxStore.getState()
  const botState = useBotStore.getState()
  for (const queue of Object.values(outbox.queues)) {
    if (queue.paused?.reason !== 'interrupted') continue
    for (const item of queue.items) {
      const target = item.target
      if (target.kind !== 'bot') continue
      const bot = botState.bots.find((candidate) => candidate.id === target.botId)
      if (target.sessionId && bot?.activeSessionId !== target.sessionId) continue
      if (target.hermesSessionKey && bot?.hermesSessionKey !== target.hermesSessionKey) continue
      const message = botState.messages[target.botId]?.find(
        (candidate) =>
          candidate.id === outboxMessageId(item.id) &&
          candidate.role === 'user' &&
          candidate.accountId === target.accountId &&
          candidate.text.trim() === item.text.trim() &&
          (!target.agentId || candidate.agentId === target.agentId) &&
          (candidate.attachments?.length ?? 0) === (item.attachments?.length ?? 0)
      )
      if (
        message && !message.deliveryUnconfirmed && !item.deliveryUnconfirmed &&
        (message.delivery === 'sent' ||
          message.delivery === 'accepted' ||
          message.delivery === 'no-reply' ||
          message.delivery === 'superseded')
      ) {
        await useOutboxStore.getState().release(item.id, 'delivered').catch(() => undefined)
      }
    }
  }
}
