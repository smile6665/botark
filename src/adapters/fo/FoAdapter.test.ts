import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FO_MAX_CONSECUTIVE_POLL_FAILURES,
  FO_MIN_POLL_INTERVAL_MS,
  FO_POLL_BACKOFF_BASE_MS,
  FO_POLL_WAIT_SECONDS,
  type FoAskResult
} from '@shared/fo'
import { ReplyWatchdog } from '@/store/replyWatchdog'
import { FoAdapter, foPollBackoffMs } from './FoAdapter'
import { AdapterError, type AdapterEvent } from '../types'

type FoBridgeMock = {
  authStatus: ReturnType<typeof vi.fn>
  listAccounts: ReturnType<typeof vi.fn>
  configure: ReturnType<typeof vi.fn>
  clearAuth: ReturnType<typeof vi.fn>
  forgetConversation: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  reply: ReturnType<typeof vi.fn>
}

describe('FoAdapter', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  let bridge: FoBridgeMock

  beforeEach(() => {
    bridge = {
      authStatus: vi.fn(),
      listAccounts: vi.fn(),
      configure: vi.fn(),
      clearAuth: vi.fn(),
      forgetConversation: vi.fn(),
      ask: vi.fn(),
      reply: vi.fn()
    }
    ;(globalThis as { window?: unknown }).window = { electron: { fo: bridge } }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = originalWindow
  })

  it('lists signed-in accounts and prunes cleared ones', async () => {
    const adapter = new FoAdapter()
    bridge.listAccounts
      .mockResolvedValueOnce([{ accountId: 'acc_a', signedIn: true, displayName: 'Fo', conversationId: 'c1' }])
      .mockResolvedValueOnce([])
    expect((await adapter.listAccounts()).map((a) => a.id)).toEqual(['acc_a'])
    expect(adapter.getConversationId('acc_a')).toBe('c1')
    expect(await adapter.listAccounts()).toEqual([])
    expect(adapter.getConversationId('acc_a')).toBeUndefined()
  })

  it('prunes conversation epoch counters for accounts no longer listed', async () => {
    const adapter = new FoAdapter()
    const epochs = (adapter as unknown as { conversationEpochByAccount: Map<string, number> })
      .conversationEpochByAccount
    bridge.listAccounts.mockResolvedValueOnce([
      { accountId: 'acc_a', signedIn: true, displayName: 'Fo' },
      { accountId: 'acc_b', signedIn: true, displayName: 'Fo' }
    ])
    await adapter.listAccounts()
    adapter.clearConversation('acc_a')
    adapter.clearConversation('acc_b')
    adapter.clearConversation('acc_never_listed')
    expect([...epochs.keys()].sort()).toEqual(['acc_a', 'acc_b', 'acc_never_listed'])

    bridge.listAccounts.mockResolvedValueOnce([{ accountId: 'acc_b', signedIn: true, displayName: 'Fo' }])
    await adapter.listAccounts()
    expect([...epochs.keys()]).toEqual(['acc_b'])
  })

  it('polls get_fo_reply while working and emits the final reply once', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1', reply: 'Calling…' })
    bridge.reply
      .mockResolvedValueOnce({ ok: true, status: 'working', conversationId: 'c1', reply: 'Still calling…' })
      .mockResolvedValueOnce({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Booked for Tuesday' })

    const delivery = adapter.sendMessage({
      conversationId: 'bot-1',
      accountId: 'acc_a',
      text: 'Book a dentist'
    })
    // One interval before the first poll, one between the two polls.
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS * 2)
    const receipt = await delivery

    expect(receipt.sessionId).toBe('c1')
    expect(receipt.noReply).toBe(false)
    expect(bridge.ask).toHaveBeenCalledTimes(1)
    expect(bridge.reply).toHaveBeenCalledTimes(2)
    expect(bridge.reply).toHaveBeenCalledWith({
      accountId: 'acc_a',
      conversationId: 'c1',
      waitSeconds: FO_POLL_WAIT_SECONDS
    })
    const messages = events.filter((e) => e.type === 'message')
    expect(messages).toHaveLength(1)
    expect(messages[0].type === 'message' && messages[0].message.text).toBe('Booked for Tuesday')
    // Follow-ups continue the remembered Fo conversation.
    bridge.ask.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })
    await adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', sessionId: 'c1', text: 'Thanks' })
    expect(bridge.ask).toHaveBeenLastCalledWith({
      accountId: 'acc_a',
      text: 'Thanks',
      conversationId: 'c1',
      newConversation: false
    })
  })

  it('keeps the reply watchdog alive across more than 4 minutes of working polls (B1)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const startedAt = Date.now()
    const adapter = new FoAdapter()
    const events: AdapterEvent[] = []
    const watchdog = new ReplyWatchdog()
    let busy = false
    adapter.subscribe((event) => {
      events.push(event)
      if (event.type === 'typing' && event.isTyping) watchdog.touch('bot-1')
      if (event.type === 'activity') {
        watchdog.touch('bot-1')
        busy = event.activity.busy
      }
    })
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1', reply: 'Calling dentist…' })
    // Each get_fo_reply waits 40s server-side; seven of them span 4m40s.
    let polls = 0
    bridge.reply.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40_000))
      polls += 1
      if (polls <= 7) return { ok: true, status: 'working', conversationId: 'c1', reply: `Still working (${polls})` }
      return { ok: true, status: 'complete', conversationId: 'c1', reply: 'Booked' }
    })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Book a dentist' })
    // Initial ask_fo -> first poll spacing.
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    // Cross the old 3m16s stall threshold and keep going past 4 minutes.
    for (let step = 0; step < 7; step++) {
      await vi.advanceTimersByTimeAsync(40_000)
      expect(watchdog.stalled(['bot-1'], () => busy)).toEqual([])
    }
    expect(Date.now() - startedAt).toBeGreaterThan(4 * 60_000)
    expect(busy).toBe(true)
    await vi.advanceTimersByTimeAsync(40_000)
    const receipt = await delivery

    expect(receipt.noReply).toBe(false)
    expect(bridge.reply).toHaveBeenCalledTimes(8)
    const typingOn = events.filter((e) => e.type === 'typing' && e.isTyping)
    const busyActivity = events.filter((e) => e.type === 'activity' && e.activity.busy)
    // Initial working ask + 7 working polls each refresh typing and busy activity.
    expect(typingOn).toHaveLength(8)
    expect(busyActivity).toHaveLength(8)
    expect(events.some((e) => e.type === 'activity' && !e.activity.busy)).toBe(true)
  })

  it('enforces a minimum interval between polls when the server returns immediately (B3)', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply
      .mockResolvedValueOnce({ ok: true, status: 'working', conversationId: 'c1' })
      .mockResolvedValueOnce({ ok: true, status: 'working', conversationId: 'c1' })
      .mockResolvedValueOnce({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    // ask_fo -> first poll is spaced by FO_MIN_POLL_INTERVAL_MS too.
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS - 1)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(bridge.reply).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    await delivery
    expect(bridge.reply).toHaveBeenCalledTimes(3)
  })

  it('waits FO_MIN_POLL_INTERVAL_MS before the first poll after ask_fo returns working', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1', reply: 'On it' })
    bridge.reply.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.ask).toHaveBeenCalledTimes(1)
    expect(bridge.reply).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS - 1)
    expect(bridge.reply).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    const receipt = await delivery
    expect(receipt.noReply).toBe(false)
  })

  it('does not add extra delay before the first poll when ask_fo already took longer than the interval', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    bridge.ask.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, FO_MIN_POLL_INTERVAL_MS * 3))
      return { ok: true, status: 'working', conversationId: 'c1' }
    })
    bridge.reply.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS * 3)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    await delivery
  })

  it('aborts cleanly while waiting out the first-poll interval', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const controller = new AbortController()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply.mockResolvedValue({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Done' })

    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi', signal: controller.signal
    })
    const settled = delivery.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(bridge.reply).not.toHaveBeenCalled()
    controller.abort()
    const error = await settled
    expect((error as Error).name).toBe('AbortError')
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS * 5)
    expect(bridge.reply).not.toHaveBeenCalled()
    expect(adapter.getStatus('acc_a')).toBe('online')
  })

  it('backs off exponentially on 429/5xx and still delivers the reply (B3)', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply
      .mockResolvedValueOnce({ ok: false, status: 429, message: 'Fo is rate limiting requests. Try again shortly.' })
      .mockResolvedValueOnce({ ok: false, status: 503, message: 'Fo is temporarily unavailable. Try again shortly.' })
      .mockResolvedValueOnce({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Recovered' })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(FO_POLL_BACKOFF_BASE_MS - 1)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(bridge.reply).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(FO_POLL_BACKOFF_BASE_MS * 2 - 1)
    expect(bridge.reply).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    const receipt = await delivery
    expect(bridge.reply).toHaveBeenCalledTimes(3)
    expect(receipt.noReply).toBe(false)
  })

  it('caps consecutive transient poll failures and reports no-reply (B3)', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply.mockResolvedValue({ ok: false, status: 500, message: 'Fo is temporarily unavailable. Try again shortly.' })

    const delivery = adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    const settled = delivery.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(60_000)
    const error = await settled
    expect(error).toBeInstanceOf(AdapterError)
    expect((error as AdapterError).code).toBe('no-reply')
    expect(bridge.reply).toHaveBeenCalledTimes(FO_MAX_CONSECUTIVE_POLL_FAILURES)
    expect(adapter.getStatus('acc_a')).toBe('online')
  })

  it('aborts immediately while sleeping in poll backoff (B3)', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const controller = new AbortController()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply.mockResolvedValue({ ok: false, status: 429, message: 'rate limited' })

    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi', signal: controller.signal
    })
    const settled = delivery.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    controller.abort()
    const error = await settled
    expect((error as Error).name).toBe('AbortError')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(bridge.reply).toHaveBeenCalledTimes(1)
  })

  it('bounds backoff delay with jitter at the 30s cap', () => {
    expect(foPollBackoffMs(1, () => 0)).toBe(2_000)
    expect(foPollBackoffMs(2, () => 0.5)).toBe(4_500)
    expect(foPollBackoffMs(3, () => 0)).toBe(8_000)
    expect(foPollBackoffMs(4, () => 0)).toBe(16_000)
    expect(foPollBackoffMs(5, () => 0.999)).toBe(30_000)
    expect(foPollBackoffMs(9, () => 0.999)).toBe(30_000)
  })

  it('passes the accepted conversationId to onAccepted before polling finishes (B4)', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const controller = new AbortController()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c-early' })
    let markReplyCalled!: () => void
    const replyCalled = new Promise<void>((resolve) => { markReplyCalled = resolve })
    let finishReply!: (value: FoAskResult) => void
    bridge.reply.mockImplementation(() => {
      markReplyCalled()
      return new Promise<FoAskResult>((resolve) => { finishReply = resolve })
    })
    const accepted = vi.fn()
    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Call the dentist',
      signal: controller.signal, onAccepted: accepted
    })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    await replyCalled
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(accepted).toHaveBeenCalledWith('c-early')
    expect(adapter.getConversationId('acc_a')).toBe('c-early')
    controller.abort()
    await expect(delivery).rejects.toMatchObject({ name: 'AbortError' })
    finishReply({ ok: true, status: 'complete', conversationId: 'c-early', reply: 'Late' })
    // Stop keeps the remembered conversation for the next follow-up.
    expect(adapter.getConversationId('acc_a')).toBe('c-early')
  })

  it('hydrates, resets, and clears the remembered conversation on connect (B4)', async () => {
    const adapter = new FoAdapter()
    bridge.authStatus.mockResolvedValueOnce({ accountId: 'acc_a', signedIn: true, conversationId: 'c-old' })
    expect(await adapter.connect('acc_a')).toBe('online')
    expect(adapter.getConversationId('acc_a')).toBe('c-old')
    // Rekey to a different Wajo account clears the stored conversation in Main.
    bridge.authStatus.mockResolvedValueOnce({ accountId: 'acc_a', signedIn: true })
    expect(await adapter.connect('acc_a')).toBe('online')
    expect(adapter.getConversationId('acc_a')).toBeUndefined()
    adapter.clearConversation('acc_a')
    expect(adapter.getConversationId('acc_a')).toBeUndefined()
  })

  it('does not re-cache a forgotten conversation when an in-flight poll resolves after clearConversation', async () => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const controller = new AbortController()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c-old' })
    let finishPoll!: (value: FoAskResult) => void
    bridge.reply.mockImplementationOnce(() => new Promise<FoAskResult>((resolve) => { finishPoll = resolve }))
    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi', signal: controller.signal
    })
    const settled = delivery.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    expect(adapter.getConversationId('acc_a')).toBe('c-old')

    // User clicks "New conversation" while the poll is still running.
    adapter.clearConversation('acc_a')
    expect(adapter.getConversationId('acc_a')).toBeUndefined()
    controller.abort()
    await settled
    finishPoll({ ok: true, status: 'complete', conversationId: 'c-old', reply: 'Late' })
    await Promise.resolve()
    expect(adapter.getConversationId('acc_a')).toBeUndefined()

    // Also when the turn is not aborted and keeps polling to completion.
    const adapter2 = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c-old' })
    bridge.reply.mockReset()
    bridge.reply
      .mockImplementationOnce(() => new Promise<FoAskResult>((resolve) => { finishPoll = resolve }))
      .mockResolvedValueOnce({ ok: true, status: 'complete', conversationId: 'c-old', reply: 'Done' })
    const delivery2 = adapter2.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    adapter2.clearConversation('acc_a')
    finishPoll({ ok: true, status: 'working', conversationId: 'c-old', reply: 'Still working' })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    await delivery2
    expect(adapter2.getConversationId('acc_a')).toBeUndefined()
  })

  it.each(['ask', 'reply'] as const)('stops waiting during %s and ignores its eventual response', async (stage) => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    const controller = new AbortController()
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    let markCalled!: () => void
    const called = new Promise<void>((resolve) => { markCalled = resolve })
    type MockFoReply = { ok: boolean; status: string; conversationId: string; reply: string }
    let complete!: (value: MockFoReply) => void
    const pending = new Promise<MockFoReply>((resolve) => { complete = resolve })
    if (stage === 'reply') {
      bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    }
    bridge[stage].mockImplementation(() => {
      markCalled()
      return pending
    })
    const accepted = vi.fn()
    const delivery = adapter.sendMessage({
      conversationId: 'bot-1', accountId: 'acc_a', text: 'Hello',
      signal: controller.signal, onAccepted: accepted
    })
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    await called
    controller.abort()
    await expect(delivery).rejects.toMatchObject({ name: 'AbortError' })
    complete({ ok: true, status: 'complete', conversationId: 'c1', reply: 'Late' })
    await pending
    expect(events.some((e) => e.type === 'message')).toBe(false)
    expect(accepted).toHaveBeenCalledTimes(stage === 'ask' ? 0 : 1)
    if (stage === 'reply') expect(adapter.getStatus('acc_a')).toBe('online')
  })

  it('surfaces a failed turn as no-reply, not as unsent', async () => {
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'failed', conversationId: 'c1', reply: 'No openings' })
    await expect(
      adapter.sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Book' })
    ).rejects.toMatchObject({ code: 'no-reply' })
  })

  it.each([401, 403])('maps HTTP %s during ask to not-connected without polling', async (status) => {
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: false, status, message: 'Fo rejected the API key' })
    const error = await adapter
      .sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AdapterError)
    expect((error as AdapterError).code).toBe('not-connected')
    expect(bridge.reply).not.toHaveBeenCalled()
    expect(adapter.getStatus('acc_a')).toBe('offline')
  })

  it.each([401, 403])('maps HTTP %s during poll to not-connected without retrying (B3)', async (status) => {
    vi.useFakeTimers()
    const adapter = new FoAdapter()
    bridge.ask.mockResolvedValue({ ok: true, status: 'working', conversationId: 'c1' })
    bridge.reply.mockResolvedValue({ ok: false, status, message: 'Fo rejected the API key' })
    const settled = adapter
      .sendMessage({ conversationId: 'bot-1', accountId: 'acc_a', text: 'Hi' })
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(FO_MIN_POLL_INTERVAL_MS)
    const error = await settled
    expect(error).toBeInstanceOf(AdapterError)
    expect((error as AdapterError).code).toBe('not-connected')
    expect(bridge.reply).toHaveBeenCalledTimes(1)
    expect(adapter.getStatus('acc_a')).toBe('offline')
  })
})
