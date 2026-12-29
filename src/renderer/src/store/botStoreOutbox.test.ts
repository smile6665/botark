import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError } from '@adapters/types'
import { outboxMessageId, outboxQueueKey } from '@shared/outbox'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { useOutboxStore } from './outboxStore'

const bot: Bot = {
  id: 'bot-outbox',
  name: 'Outbox Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-outbox'],
  activeAccountId: 'acc-outbox',
  activeSessionId: 'sess-1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = {
  id: 'acc-outbox',
  platformId: 'hermes',
  displayName: 'Hermes',
  handle: 'hermes',
  status: 'online'
}

const queueKey = outboxQueueKey({ kind: 'bot', botId: bot.id, accountId: account.id })

describe('botStore outbox integration', () => {
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalMessages = useBotStore.getState().messages

  beforeEach(() => {
    vi.stubGlobal('window', {})
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useBotStore.setState({
      bots: [bot],
      accounts: { [account.id]: account },
      messages: {},
      typing: {},
      activity: {},
      replyingTo: {}
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      messages: originalMessages,
      typing: {},
      activity: {},
      replyingTo: {}
    })
  })

  it('preserves unconfirmed Gemini messages without acknowledging or resending on resume', async () => {
    const target: Bot = { ...bot, platformId: 'gemini-web', activeSessionId: 'c_A' }
    const rpc = vi.fn(async () => ({ ok: true, data: { messages: [] } }))
    vi.stubGlobal('window', { electron: { geminiWeb: { rpc } } })
    useBotStore.setState({ bots: [target], accounts: { [account.id]: { ...account, platformId: 'gemini-web' } } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockRejectedValue(new AdapterError('no-reply', 'Unconfirmed'))
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    const get = useBotStore.getState
    const input = { itemId: 'item', accountId: account.id, text: 'queued', sessionId: 'c_A' }
    const onAccepted = vi.fn()
    const dispatch = () => get().sendOutboxMessage(bot.id, input, { onAccepted })
    await dispatch()
    await get().sendMessage(bot.id, 'direct')
    expect(await dispatch()).toMatchObject({ ok: false, accepted: false })
    await get().switchGeminiWebSession(bot.id, 'c_B')
    expect(get().messages[bot.id]).toEqual([])
    await get().switchGeminiWebSession(bot.id, 'c_A')
    expect(get().messages[bot.id]?.map(m => m.text)).toEqual(['queued', 'direct'])
    expect(await dispatch()).toMatchObject({ ok: false, accepted: false })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(2)
    await get().deleteGeminiWebSession(bot.id, 'c_A')
    await get().switchGeminiWebSession(bot.id, 'c_A')
    expect(get().messages[bot.id]).toEqual([])
  })

  it('sendOutboxMessage is idempotent by item id and fires onAccepted before reply completion', async () => {
    const adapter = new HermesAdapter()
    let finishReply!: () => void
    const acceptedOrder: string[] = []
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ onAccepted, userMessageId }) => {
      acceptedOrder.push('adapter-send')
      onAccepted?.('sess-1')
      await new Promise<void>((resolve) => {
        finishReply = () => {
          acceptedOrder.push('reply-done')
          resolve()
        }
      })
      return { messageId: userMessageId ?? 'remote-1', acceptedAt: Date.now() }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    const pending = useBotStore.getState().sendOutboxMessage(
      bot.id,
      {
        itemId: 'out_item_1',
        accountId: account.id,
        text: 'Queued prompt',
        attachments: [{ id: 'a1', name: 'a.txt', size: 2, mimeType: 'text/plain', dataBase64: 'aGk=' }]
      },
      { onAccepted: () => acceptedOrder.push('hook-accepted') }
    )
    await vi.waitFor(() => expect(acceptedOrder).toContain('hook-accepted'))
    expect(acceptedOrder).not.toContain('reply-done')

    // A duplicate call while in flight must never invoke the adapter twice.
    const duplicate = await useBotStore.getState().sendOutboxMessage(bot.id, {
      itemId: 'out_item_1',
      accountId: account.id,
      text: 'Queued prompt'
    })
    expect(duplicate).toMatchObject({ ok: true, accepted: true, messageId: outboxMessageId('out_item_1') })
    expect(send).toHaveBeenCalledTimes(1)

    finishReply!()
    const result = await pending
    expect(acceptedOrder.indexOf('hook-accepted')).toBeLessThan(acceptedOrder.indexOf('reply-done'))
    expect(result.ok).toBe(true)
    expect(useBotStore.getState().messages[bot.id]).toHaveLength(1)
    expect(useBotStore.getState().messages[bot.id]?.[0]?.scheduleId).toBeUndefined()
  })

  it('auto-enqueues a connected send rejected specifically as disconnected without leaving a failed bubble', async () => {
    const adapter = new HermesAdapter()
    vi.spyOn(adapter, 'sendMessage').mockRejectedValue(new AdapterError('not-connected', 'Hermes is disconnected'))
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await useBotStore.getState().sendMessage(bot.id, 'Hold this until reconnect')

    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.items).toHaveLength(1)
    expect(queue?.items[0]?.text).toBe('Hold this until reconnect')
    expect(queue?.paused).toBeUndefined()
    expect(useBotStore.getState().messages[bot.id] ?? []).toHaveLength(0)
  })

  it('pauses existing bot queue on adapter/auth failure instead of auto-enqueueing', async () => {
    await useOutboxStore.getState().enqueue({
      id: 'out_waiting',
      target: { kind: 'bot', botId: bot.id, accountId: account.id },
      text: 'Paid follow-up'
    })
    const adapter = new HermesAdapter()
    vi.spyOn(adapter, 'sendMessage').mockRejectedValue(new Error('HTTP 401 Unauthorized'))
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await useBotStore.getState().sendMessage(bot.id, 'Trigger auth error')

    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.items.map((i) => i.id)).toEqual(['out_waiting'])
    expect(queue?.paused?.reason).toBe('auth')
  })

  it('pauses the bot queue immediately on explicit cancelGeneration', async () => {
    await useOutboxStore.getState().enqueue({
      id: 'out_after_stop',
      target: { kind: 'bot', botId: bot.id, accountId: account.id },
      text: 'Do not auto-fire after Stop'
    })
    await useBotStore.getState().cancelGeneration(bot.id)
    expect(useOutboxStore.getState().queues[queueKey]?.paused?.reason).toBe('stopped')
  })

  it('auto-queues Gemini Web sends when the account is busy instead of calling the adapter or dropping input', async () => {
    const target: Bot = { ...bot, platformId: 'gemini-web', activeSessionId: 'c_busy' }
    const busyAccount: BotAccount = { ...account, platformId: 'gemini-web', status: 'busy' }
    useBotStore.setState({ bots: [target], accounts: { [account.id]: busyAccount } })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage')
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await useBotStore.getState().sendMessage(bot.id, 'Follow up while busy')

    expect(send).not.toHaveBeenCalled()
    const queue = useOutboxStore.getState().queues[queueKey]
    expect(queue?.items).toHaveLength(1)
    expect(queue?.items[0]?.text).toBe('Follow up while busy')
    expect(useBotStore.getState().messages[bot.id] ?? []).toHaveLength(0)
  })

  it('refuses to blindly resend a direct (non-outbox) deliveryUnconfirmed message on retryMessage', async () => {
    const target: Bot = { ...bot, platformId: 'gemini-web', activeSessionId: 'c_unconf' }
    useBotStore.setState({
      bots: [target],
      accounts: { [account.id]: { ...account, platformId: 'gemini-web' } },
      messages: {
        [bot.id]: [{
          id: 'm_direct_unconf',
          botId: bot.id,
          accountId: account.id,
          sessionId: 'c_unconf',
          role: 'user',
          text: 'Ambiguous POST',
          createdAt: 1,
          delivery: 'no-reply',
          deliveryUnconfirmed: true,
          error: '送达未确认，请先检查历史记录后再决定是否重发'
        }]
      }
    })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage')
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await useBotStore.getState().retryMessage(bot.id, 'm_direct_unconf')

    expect(send).not.toHaveBeenCalled()
    expect(useBotStore.getState().messages[bot.id]?.[0]).toMatchObject({
      delivery: 'no-reply',
      deliveryUnconfirmed: true
    })
  })

  it('keeps retryMessage available for non-Gemini-Web bots even if deliveryUnconfirmed is set directly', async () => {
    useBotStore.setState({
      bots: [bot],
      accounts: { [account.id]: account },
      messages: {
        [bot.id]: [{
          id: 'm_hermes_unconf',
          botId: bot.id,
          accountId: account.id,
          sessionId: bot.activeSessionId,
          role: 'user',
          text: 'Retryable on other platform',
          createdAt: 1,
          delivery: 'no-reply',
          deliveryUnconfirmed: true,
          error: 'No reply'
        }]
      }
    })
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockResolvedValue({ messageId: 'm_hermes_unconf', acceptedAt: Date.now() })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    await useBotStore.getState().retryMessage(bot.id, 'm_hermes_unconf')

    expect(send).toHaveBeenCalledTimes(1)
  })
})
