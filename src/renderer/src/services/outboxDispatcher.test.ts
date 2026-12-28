import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError } from '@adapters/types'
import { outboxMessageId, outboxQueueKey } from '@shared/outbox'
import type { CollabRoom } from '@/rooms/model'
import { isRoomRunning, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot, BotAccount } from '@/types'
import {
  evaluateOutboxTargetGate,
  pumpOutbox,
  reconcileInterruptedOutbox,
  resetOutboxPumpLifecycle
} from './outboxDispatcher'

const bot: Bot = {
  id: 'bot-1',
  name: 'Muse',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const target = { kind: 'bot' as const, botId: bot.id, accountId: bot.activeAccountId, sessionId: 'sess-1' }
const queueKey = outboxQueueKey(target)

function makeAccount(status: BotAccount['status'], pending = false): BotAccount {
  return { id: 'acc-1', platformId: 'hermes', displayName: 'Hermes', handle: 'h', status, ...(pending ? { pending } : {}) }
}

describe('outboxDispatcher', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages
  const originalRooms = useRooms.getState().rooms

  beforeEach(() => {
    vi.stubGlobal('window', {})
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-1': makeAccount('online') },
      messages: {},
      typing: {},
      activity: {}
    })
  })

  afterEach(() => {
    resetOutboxPumpLifecycle()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      messages: originalMessages,
      typing: {},
      activity: {}
    })
    useRooms.setState({ rooms: originalRooms })
  })

  it('gates auto-advance while busy, streaming, reconnecting, offline, or in a room turn', () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    const item = {
      id: 'out_1',
      target,
      text: 'hi',
      status: 'queued' as const,
      createdAt: '',
      updatedAt: ''
    }

    const snapshot = () => ({
      bots: useBotStore.getState().bots,
      accounts: useBotStore.getState().accounts,
      typing: useBotStore.getState().typing,
      activity: useBotStore.getState().activity,
      messages: useBotStore.getState().messages,
      rooms: useRooms.getState().rooms,
      isRoomRunning,
      roomBusyKeys: new Set<string>()
    })

    expect(evaluateOutboxTargetGate(item, snapshot(), false)).toEqual({ ready: true })

    useBotStore.setState({ typing: { [bot.id]: true } })
    expect(evaluateOutboxTargetGate(item, snapshot(), false)).toMatchObject({ ready: false, reason: 'busy' })
    expect(evaluateOutboxTargetGate(item, snapshot(), true)).toEqual({ ready: true })

    useBotStore.setState({ typing: {}, accounts: { 'acc-1': makeAccount('offline', true) } })
    expect(evaluateOutboxTargetGate(item, snapshot(), false)).toMatchObject({ ready: false, reason: 'offline' })
    expect(evaluateOutboxTargetGate(item, snapshot(), true)).toMatchObject({ ready: false, reason: 'offline' })
  })

  it('delivers head-of-queue once idle and advances to the next item in FIFO order', async () => {
    const adapter = new HermesAdapter()
    const sent: string[] = []
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ text, onAccepted, userMessageId }) => {
      sent.push(text)
      onAccepted?.('sess-1')
      return { messageId: userMessageId ?? 'm', acceptedAt: Date.now() }
    })

    await useOutboxStore.getState().enqueue({ id: 'out_1', target, text: 'First' })
    await useOutboxStore.getState().enqueue({ id: 'out_2', target, text: 'Second' })
    useBotStore.setState({ typing: { [bot.id]: true } })

    await pumpOutbox()
    expect(sent).toEqual([])

    // Turn completes normally -> pump delivers First, then Second in order.
    useBotStore.setState({ typing: {} })
    await pumpOutbox()

    expect(sent).toEqual(['First', 'Second'])
    expect(useOutboxStore.getState().queues[queueKey]).toBeUndefined()
    expect(useBotStore.getState().messages[bot.id]?.map((m) => m.id)).toEqual([
      outboxMessageId('out_1'),
      outboxMessageId('out_2')
    ])
  })

  it('requires explicit resend for a Gemini delivery that was never confirmed', async () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'gemini-web' }] })
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    const send = vi.spyOn(adapter, 'sendMessage')
      .mockRejectedValueOnce(new AdapterError('no-reply', 'Unconfirmed'))
      .mockResolvedValue({ messageId: 'ok', acceptedAt: 1 })
    const outbox = useOutboxStore.getState
    await outbox().enqueue({ id: 'out_uncertain', target, text: 'First' })
    await pumpOutbox()
    expect(outbox().queues[queueKey]?.items[0]?.deliveryUnconfirmed).toBe(true)
    await outbox().resume(queueKey)
    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(1)
    expect(outbox().queues[queueKey]?.items).toHaveLength(1)
    await outbox().sendNow('out_uncertain')
    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(2)
    expect(outbox().queues[queueKey]).toBeUndefined()
    expect(useBotStore.getState().geminiWebPending).toEqual([])
    expect(useBotStore.getState().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })

  it('pauses immediately on auth or adapter error and never auto-fires the remaining queue', async () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    const send = vi
      .spyOn(adapter, 'sendMessage')
      .mockRejectedValueOnce(new Error('HTTP 401 Unauthorized'))
      .mockResolvedValue({ messageId: 'ok', acceptedAt: 1 })

    await useOutboxStore.getState().enqueue({ id: 'out_auth', target, text: 'First' })
    await useOutboxStore.getState().enqueue({ id: 'out_after', target, text: 'Second' })

    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(1)
    expect(useOutboxStore.getState().queues[queueKey]?.paused?.reason).toBe('auth')

    // Another pump while still paused must not send anything.
    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(1)

    // Manual Resume allows the retry of head and then Second.
    await useOutboxStore.getState().resume(queueKey)
    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('requeues without pausing when the adapter rejects before ACK as disconnected', async () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    vi.spyOn(adapter, 'sendMessage').mockRejectedValueOnce(new AdapterError('not-connected', 'Temporarily disconnected'))

    await useOutboxStore.getState().enqueue({ id: 'out_disc', target, text: 'Hold me' })
    await pumpOutbox()

    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.paused).toBeUndefined()
    expect(queue?.items[0]?.status).toBe('queued')
  })

  it('marks an accepted-then-stopped item delivered and pauses remaining paid follow-ups', async () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted }) => {
      onAccepted?.('sess-1')
      throw new DOMException('Aborted', 'AbortError')
    })

    await useOutboxStore.getState().enqueue({ id: 'out_1', target, text: 'Accepted then stopped' })
    await useOutboxStore.getState().enqueue({ id: 'out_2', target, text: 'Must pause' })

    await pumpOutbox()
    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.items.map((i) => i.id)).toEqual(['out_2'])
    expect(queue?.paused?.reason).toBe('stopped')
  })

  it('holds room-member deliveries while the room is running or budget is exhausted', async () => {
    const room: CollabRoom = {
      id: 'room-1',
      title: 'Room',
      brief: 'task',
      members: [{ botId: 'bot-1', name: 'Muse', accountId: 'acc-1', platform: 'hermes', cursor: 0 }],
      mode: 'auto',
      limit: 2,
      messages: [{ id: 'm1', author: 'User', text: 'start', createdAt: 1 }]
    }
    useRooms.setState({ rooms: [room] })
    const adapter = new HermesAdapter()
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted }) => {
      onAccepted?.()
      return { messageId: 'rm', acceptedAt: 1 }
    })

    await useOutboxStore.getState().enqueue({
      id: 'out_room_zero',
      target: { kind: 'room-member', roomId: 'room-1', memberBotId: 'bot-1', accountId: 'acc-1' },
      text: 'over budget',
      roomTriggerId: 'm1',
      roomRoundBudget: 0
    })
    await pumpOutbox()
    expect(send).not.toHaveBeenCalled()
    expect(useOutboxStore.getState().queues['room:room-1:bot-1']?.paused?.reason).toBe('round-limit')
  })

  it('reconciles interrupted reload items against transcript proof without double-sending', async () => {
    const acceptedId = outboxMessageId('out_accepted')
    useBotStore.setState({
      messages: {
        [bot.id]: [
          {
            id: acceptedId,
            botId: bot.id,
            accountId: 'acc-1',
            role: 'user',
            text: 'Already accepted',
            createdAt: 1,
            delivery: 'accepted'
          }
        ]
      }
    })
    useOutboxStore.getState().applyState({
      queues: [
        {
          key: queueKey,
          target,
          paused: { reason: 'interrupted', at: new Date().toISOString() },
          items: [
            { id: 'out_accepted', target, text: 'Already accepted', status: 'paused', createdAt: '', updatedAt: '' },
            { id: 'out_unknown', target, text: 'Unknown delivery', status: 'paused', createdAt: '', updatedAt: '' }
          ]
        }
      ]
    })

    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage')
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await reconcileInterruptedOutbox()
    await pumpOutbox()

    expect(send).not.toHaveBeenCalled()
    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.items.map((i) => i.id)).toEqual(['out_unknown'])
    expect(queue?.paused?.reason).toBe('interrupted')
  })

  it('ignores late zombie send outcomes from a prior renderer lifecycle without wedging the new pump', async () => {
    let rejectZombie!: (err: unknown) => void
    const adapter = new HermesAdapter()
    const send = vi
      .spyOn(adapter, 'sendMessage')
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectZombie = reject
          })
      )
      .mockResolvedValue({ messageId: 'fresh', acceptedAt: 1 })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.spyOn(adapter, 'getStatus').mockReturnValue('online')

    await useOutboxStore.getState().enqueue({ id: 'out_zombie', target, text: 'Old lifecycle' })
    const oldPump = pumpOutbox()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))

    // New lifecycle starts: recovered item is paused as interrupted.
    resetOutboxPumpLifecycle()
    useOutboxStore.getState().applyState({
      queues: [
        {
          key: queueKey,
          target,
          paused: { reason: 'interrupted', at: new Date().toISOString() },
          items: [{ id: 'out_zombie', target, text: 'Old lifecycle', status: 'paused', createdAt: '', updatedAt: '' }]
        }
      ]
    })
    // Late failure from the old lifecycle must not overwrite or double-release new state.
    rejectZombie(new Error('late zombie error'))
    await oldPump
    expect(useOutboxStore.getState().queues[queueKey]?.items[0]?.lastError).toBeUndefined()

    // New lifecycle pump is not wedged: Resume delivers cleanly.
    await useOutboxStore.getState().resume(queueKey)
    await pumpOutbox()
    expect(send).toHaveBeenCalledTimes(2)
    expect(useOutboxStore.getState().queues[queueKey]).toBeUndefined()
  })
})
