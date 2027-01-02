import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoAdapter } from '@adapters/fo/FoAdapter'
import { adapterRegistry } from '@adapters/registry'
import {
  FO_ASK_TIMEOUT_MS,
  FO_MIN_POLL_INTERVAL_MS,
  FO_REPLY_DEADLINE_MS,
  FO_SEND_HARD_TIMEOUT_MS,
  type FoAskResult
} from '@shared/fo'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { SEND_HARD_TIMEOUT_MS, SEND_STILL_PENDING_TEXT, sendHardTimeoutMs } from './delivery'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const foAccount: BotAccount = {
  id: 'acc_fo',
  platformId: 'fo',
  displayName: 'Fo',
  handle: 'Fo · Wajo',
  status: 'online'
}

const foBot: Bot = {
  id: 'bot_fo',
  name: 'Fo',
  emoji: '',
  description: '',
  platformId: 'fo',
  groupId: 'g-work',
  accountIds: ['acc_fo'],
  activeAccountId: 'acc_fo',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const store = useBotStore.getState

describe('Fo store integration', () => {
  let adapter: FoAdapter
  let bridge: {
    authStatus: ReturnType<typeof vi.fn>
    listAccounts: ReturnType<typeof vi.fn>
    configure: ReturnType<typeof vi.fn>
    clearAuth: ReturnType<typeof vi.fn>
    forgetConversation: ReturnType<typeof vi.fn>
    ask: ReturnType<typeof vi.fn>
    reply: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    bridge = {
      authStatus: vi.fn(),
      listAccounts: vi.fn(),
      configure: vi.fn(),
      clearAuth: vi.fn(),
      forgetConversation: vi.fn().mockResolvedValue({ accountId: 'acc_fo', signedIn: true }),
      ask: vi.fn(),
      reply: vi.fn()
    }
    vi.stubGlobal('window', { electron: { fo: bridge } })
    adapter = new FoAdapter()
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'fo' ? adapter : undefined))
    useBotStore.setState({
      bots: [{ ...foBot }],
      accounts: { [foAccount.id]: { ...foAccount } },
      messages: {},
      typing: {},
      activity: {},
      groups: [{ id: 'g-work', name: 'Work' }],
      selectedBotId: foBot.id
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('binds the Fo conversation as soon as ask_fo accepts, so Stop keeps the thread (B4)', async () => {
    vi.useFakeTimers()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c-early' })
    let markReply!: () => void
    const replyCalled = new Promise<void>((resolve) => { markReply = resolve })
    const pendingReply = deferred<FoAskResult>()
    bridge.reply.mockImplementation(() => {
      markReply()
      return pendingReply.promise
    })

    const sending = store().sendMessage(foBot.id, 'Call the dentist')
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    await replyCalled
    // Bound before sendMessage resolves (not only in applyReceipt).
    expect(store().bots[0]?.activeSessionId).toBe('c-early')

    await store().cancelGeneration(foBot.id)
    await sending
    pendingReply.resolve({ ok: true, status: 'complete', conversationId: 'c-early', reply: 'Late' })
    await pendingReply.promise

    expect(store().bots[0]?.activeSessionId).toBe('c-early')
    expect(store().messages[foBot.id]?.some((m) => m.role === 'bot')).toBe(false)

    bridge.ask.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c-early', reply: 'Confirmed' })
    await store().sendMessage(foBot.id, 'Any update?')
    expect(bridge.ask).toHaveBeenLastCalledWith({
      accountId: 'acc_fo',
      text: 'Any update?',
      conversationId: 'c-early',
      newConversation: false
    })
  })

  it('hydrates a missing Fo session from the remembered conversation on connect (B4)', async () => {
    bridge.authStatus.mockResolvedValue({
      accountId: 'acc_fo', signedIn: true, displayName: 'Fo', handle: 'Fo · Wajo', conversationId: 'c-remembered'
    })
    await store().connectAccount('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBe('c-remembered')
    // An explicit binding is never overwritten by a later reconnect.
    useBotStore.setState({ bots: [{ ...foBot, activeSessionId: 'c-explicit' }] })
    await store().connectAccount('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBe('c-explicit')
  })

  it('detaches the bound Fo conversation on rekey without clearing local messages (B4)', async () => {
    useBotStore.setState({
      bots: [{ ...foBot, activeSessionId: 'c-old' }],
      messages: {
        [foBot.id]: [{ id: 'm1', botId: foBot.id, accountId: 'acc_fo', role: 'user', text: 'Hi', createdAt: 1, delivery: 'sent' }]
      }
    })
    store().detachFoConversation(foBot.id)
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().messages[foBot.id]).toHaveLength(1)
  })

  it('starts a fresh Fo conversation via startNewFoSession and forgets it in Main (M6)', async () => {
    bridge.authStatus.mockResolvedValue({ accountId: 'acc_fo', signedIn: true, conversationId: 'c-old' })
    await store().connectAccount('acc_fo')
    useBotStore.setState({
      messages: {
        [foBot.id]: [{ id: 'm1', botId: foBot.id, accountId: 'acc_fo', role: 'user', text: 'Hi', createdAt: 1, delivery: 'sent' }]
      }
    })

    await store().startNewFoSession(foBot.id)
    expect(bridge.forgetConversation).toHaveBeenCalledWith('acc_fo')
    expect(adapter.getConversationId('acc_fo')).toBeUndefined()
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().messages[foBot.id]).toEqual([])

    // A reconnect must not resurrect the forgotten conversation.
    bridge.authStatus.mockResolvedValue({ accountId: 'acc_fo', signedIn: true })
    await store().connectAccount('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBeUndefined()

    bridge.ask.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c-new', reply: 'Fresh' })
    await store().sendMessage(foBot.id, 'New task')
    expect(bridge.ask).toHaveBeenLastCalledWith({
      accountId: 'acc_fo',
      text: 'New task',
      conversationId: undefined,
      newConversation: true
    })
    expect(store().bots[0]?.activeSessionId).toBe('c-new')
  })

  it('does not re-bind or re-cache a forgotten Fo thread when an in-flight turn finishes after startNewFoSession', async () => {
    vi.useFakeTimers()
    bridge.authStatus.mockResolvedValue({ accountId: 'acc_fo', signedIn: true, conversationId: 'c-old' })
    await store().connectAccount('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBe('c-old')

    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c-old' })
    const pendingReply = deferred<FoAskResult>()
    bridge.reply.mockImplementation(() => pendingReply.promise)
    const sending = store().sendMessage(foBot.id, 'Book a table')
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)

    // User clicks "New conversation" while the turn is still polling.
    await store().startNewFoSession(foBot.id)
    expect(bridge.forgetConversation).toHaveBeenCalledWith('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(adapter.getConversationId('acc_fo')).toBeUndefined()

    // Stop waiting locally and let the old poll resolve late with the forgotten thread.
    await store().cancelGeneration(foBot.id)
    await sending
    pendingReply.resolve({ ok: true, status: 'complete', conversationId: 'c-old', reply: 'Booked' })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)

    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(adapter.getConversationId('acc_fo')).toBeUndefined()
    // Reconnecting with Main reporting no remembered thread must not resurrect c-old.
    bridge.authStatus.mockResolvedValue({ accountId: 'acc_fo', signedIn: true })
    await store().connectAccount('acc_fo')
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
  })

  it('gives Fo sends a hard timeout beyond the adapter ask + poll deadline (M7)', async () => {
    expect(sendHardTimeoutMs('fo')).toBe(FO_SEND_HARD_TIMEOUT_MS)
    expect(sendHardTimeoutMs('fo')).toBeGreaterThan(FO_ASK_TIMEOUT_MS + FO_REPLY_DEADLINE_MS)
    expect(sendHardTimeoutMs('hermes')).toBe(SEND_HARD_TIMEOUT_MS)
    expect(sendHardTimeoutMs(undefined)).toBe(SEND_HARD_TIMEOUT_MS)

    vi.useFakeTimers()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    // Fo turn finishes at 13 minutes — past the default 12-minute store timeout.
    const askAt = Date.now()
    const replyAt = askAt + SEND_HARD_TIMEOUT_MS + 60_000
    bridge.reply.mockImplementation(async () => {
      const wait = replyAt - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      return { ok: true, status: 'complete', conversationId: 'c1', reply: 'Booked after 13 minutes' }
    })

    const sending = store().sendMessage(foBot.id, 'Book a flight')
    await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
    // Still waiting at 12 minutes: the store must not have timed out first.
    expect(store().messages[foBot.id]?.find((m) => m.role === 'user')?.error).not.toBe(SEND_STILL_PENDING_TEXT)
    expect(store().messages[foBot.id]?.find((m) => m.role === 'user')?.delivery).toBe('accepted')
    await vi.advanceTimersByTimeAsync(60_000 + FO_MIN_POLL_INTERVAL_MS)
    await sending
    expect(Date.now() - askAt).toBeGreaterThanOrEqual(replyAt - askAt)
    const userMessage = store().messages[foBot.id]?.find((m) => m.role === 'user')
    expect(userMessage?.delivery).toBe('sent')
    expect(userMessage?.error).toBeUndefined()
  })
})
