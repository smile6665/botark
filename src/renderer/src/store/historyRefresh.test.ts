import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { PlatformAdapter, PlatformId } from '@adapters/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import {
  HISTORY_FOCUS_MIN_GAP_MS,
  HISTORY_POLL_INTERVAL_MS,
  HISTORY_SELECT_MIN_GAP_MS,
  HistoryRefreshCoordinator,
  LIVE_STREAM_FRESH_MS,
  historyRefreshCoordinator,
  shouldRefreshHistory
} from './historyRefresh'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const makeBot = (platformId: PlatformId, id = `bot_${platformId}`, patch: Partial<Bot> = {}): Bot => ({
  id,
  name: `Test ${platformId}`,
  emoji: '',
  description: '',
  platformId,
  groupId: 'g-work',
  accountIds: [`acc_${platformId}`],
  activeAccountId: `acc_${platformId}`,
  activeSessionId: 'session-1',
  ...(platformId === 'grok' || platformId === 'ds-bot' || platformId === 'cue' ? { selectedAgentId: 'agent-1' } : {}),
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0,
  ...patch
})

const onlineAccount = (bot: Bot): BotAccount => ({
  id: bot.activeAccountId,
  platformId: bot.platformId,
  displayName: bot.name,
  handle: '',
  status: 'online'
})

describe('history refresh policy', () => {
  it('throttles repeat selections without blocking a later refresh', () => {
    const base = { platformId: 'meta-muse' as const, now: 10_000, lastHydratedAt: 10_000 - HISTORY_SELECT_MIN_GAP_MS + 1 }
    expect(shouldRefreshHistory({ ...base, reason: 'select' })).toBe(false)
    expect(shouldRefreshHistory({ ...base, reason: 'select', now: 10_000 + 1 })).toBe(true)
    expect(shouldRefreshHistory({ ...base, reason: 'manual' })).toBe(true)
  })

  it('skips redundant focus and poll reloads while a live-stream platform is fresh', () => {
    const now = 100_000
    const freshLive = { platformId: 'grok' as const, now, lastHydratedAt: now - 90_000, lastLiveEventAt: now - 5_000 }
    expect(shouldRefreshHistory({ ...freshLive, reason: 'focus' })).toBe(false)
    expect(shouldRefreshHistory({ ...freshLive, reason: 'poll' })).toBe(false)
    expect(shouldRefreshHistory({ ...freshLive, reason: 'focus', now: now + LIVE_STREAM_FRESH_MS })).toBe(true)
    expect(shouldRefreshHistory({ ...freshLive, reason: 'poll', now: now + LIVE_STREAM_FRESH_MS })).toBe(true)
    expect(shouldRefreshHistory({
      platformId: 'meta-muse', now, lastHydratedAt: now - 90_000, lastLiveEventAt: now - 5_000, reason: 'poll'
    })).toBe(false)
  })

  it('polls request-scoped platforms and avoids racing an active local stream', () => {
    const now = 100_000
    expect(shouldRefreshHistory({
      platformId: 'antigravity', reason: 'poll', now, lastHydratedAt: now - HISTORY_FOCUS_MIN_GAP_MS
    })).toBe(true)
    expect(shouldRefreshHistory({
      platformId: 'meta-muse', reason: 'poll', now, lastHydratedAt: now - HISTORY_POLL_INTERVAL_MS,
      lastLiveEventAt: now - 1_000, typing: true
    })).toBe(false)
    expect(shouldRefreshHistory({
      platformId: 'dot', reason: 'focus', now, lastHydratedAt: now - HISTORY_POLL_INTERVAL_MS
    })).toBe(true)
  })

  it('deduplicates concurrent requests for the same selection token only', async () => {
    const coordinator = new HistoryRefreshCoordinator(() => 1_000)
    const tokenA = Symbol('a')
    const tokenB = Symbol('b')
    const taskA = vi.fn(async () => 'a')
    const taskB = vi.fn(async () => 'b')
    const [first, second, third] = await Promise.all([
      coordinator.run('scope', tokenA, taskA),
      coordinator.run('scope', tokenA, taskA),
      coordinator.run('scope', tokenB, taskB)
    ])
    expect([first, second, third]).toEqual(['a', 'a', 'b'])
    expect(taskA).toHaveBeenCalledTimes(1)
    expect(taskB).toHaveBeenCalledTimes(1)
    expect(coordinator.isLoading('scope')).toBe(false)
  })
})

describe('botStore history refresh integration', () => {
  beforeEach(() => {
    historyRefreshCoordinator.clear()
    useBotStore.setState({
      bots: [], accounts: {}, messages: {}, typing: {}, activity: {}, replyingTo: {},
      chatActionErrors: {}, hermesSessionErrors: {}, selectedBotId: null,
      settingsOpen: false, canvasOpen: false, webSessionOpen: false, webSessionByBot: {}
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    {
      platform: 'grok' as const,
      bridgeKey: 'grok' as const,
      response: (now: number) => ({ ok: true, data: { hydrated: [{ id: 'remote-1', role: 'assistant', text: 'from outside', createdAt: now }] } }),
      expectedId: 'remote-1'
    },
    {
      platform: 'dot' as const,
      bridgeKey: 'dot' as const,
      response: (now: number) => ({ ok: true, data: { roomId: 'session-1', messages: [{ id: 'm1', role: 'bot', text: 'from outside', createdAtMs: now }] } }),
      expectedId: 'dot_m1'
    },
    {
      platform: 'meta-muse' as const,
      bridgeKey: 'muse' as const,
      response: (now: number) => [{ id: 'remote-1', role: 'bot' as const, text: 'from outside', createdAt: now }],
      expectedId: 'remote-1'
    },
    {
      platform: 'hark' as const,
      bridgeKey: 'hark' as const,
      response: (now: number) => ({ ok: true, data: { conversationId: 'session-1', messages: [{ id: 'm1', role: 'assistant', content: 'from outside', createdAt: now }] } }),
      expectedId: 'hark_m1'
    },
    {
      platform: 'antigravity' as const,
      bridgeKey: 'antigravity' as const,
      response: (now: number) => ({ ok: true, data: { messages: [{ id: 'remote-1', role: 'assistant', text: 'from outside', createdAt: now }] } }),
      expectedId: 'remote-1'
    },
    {
      platform: 'gemini' as const,
      bridgeKey: 'gemini' as const,
      response: (now: number) => [{ id: 'remote-1', role: 'model' as const, text: 'from outside', createdAt: now }],
      expectedId: 'remote-1'
    },
    {
      platform: 'hermes' as const,
      bridgeKey: 'hermes' as const,
      response: (now: number) => ({ ok: true, data: [{ id: 'remote-1', role: 'assistant', text: 'from outside', createdAt: now }] }),
      expectedId: 'remote-1'
    },
    {
      platform: 'ds-bot' as const,
      bridgeKey: 'dsBot' as const,
      response: (now: number) => ({ ok: true, data: [{ id: 'remote-1', role: 'assistant', text: 'from outside', createdAt: now }] }),
      expectedId: 'remote-1'
    },
    {
      platform: 'cue' as const,
      bridgeKey: 'cue' as const,
      response: (now: number) => ({ ok: true, data: { sessionId: 'session-1', messages: [{ id: 'remote-1', role: 'bot', text: 'from outside', createdAtMs: now }] } }),
      expectedId: 'remote-1'
    }
  ])('selecting an already-online $platform bot pulls the latest remote history', async ({ platform, bridgeKey, response, expectedId }) => {
    const now = Date.now()
    const bot = makeBot(platform)
    const other = makeBot('hermes', 'other-bot')
    const payload = response(now)
    const fetcher = bridgeKey === 'muse'
      ? { loadSessionHistory: vi.fn().mockResolvedValue(payload) }
      : bridgeKey === 'gemini'
        ? { getHistory: vi.fn().mockResolvedValue(payload) }
        : { rpc: vi.fn().mockResolvedValue(payload) }
    vi.stubGlobal('window', { electron: { [bridgeKey]: fetcher } })
    useBotStore.setState({
      bots: [other, bot],
      accounts: { [bot.activeAccountId]: onlineAccount(bot), [other.activeAccountId]: onlineAccount(other) },
      messages: { [bot.id]: [{ id: 'cached', botId: bot.id, accountId: bot.activeAccountId, role: 'user', text: 'cached', createdAt: now - 120_000, delivery: 'sent' }] },
      selectedBotId: other.id
    })

    useBotStore.getState().selectBot(bot.id)
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages[bot.id]?.map((m) => m.id)).toEqual(['cached', expectedId])
    })
  })

  it('deduplicates concurrent focus/poll refreshes and preserves messages sent while loading', async () => {
    const bot = makeBot('antigravity')
    const account = onlineAccount(bot)
    const pending = deferred<{ ok: boolean; data: { messages: unknown[] } }>()
    const rpc = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('window', { electron: { antigravity: { rpc } } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      sendMessage: async () => ({ messageId: 'sent-1', acceptedAt: 20, sessionId: bot.activeSessionId })
    } as unknown as PlatformAdapter)
    useBotStore.setState({
      bots: [bot],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] },
      selectedBotId: bot.id
    })

    const first = useBotStore.getState().refreshBotHistory(bot.id, { reason: 'focus' })
    const second = useBotStore.getState().refreshBotHistory(bot.id, { reason: 'poll' })
    expect(rpc).toHaveBeenCalledTimes(1)

    await useBotStore.getState().sendMessage(bot.id, 'sent during refresh')
    useBotStore.getState().applyMessageDelta('live-reply', bot.id, account.id, 'streaming live reply')
    pending.resolve({
      ok: true,
      data: {
        messages: [
          { id: 'external', role: 'assistant', text: 'external catch-up', createdAt: 5 },
          { id: 'live-reply', role: 'assistant', text: 'stale partial', createdAt: 25 }
        ]
      }
    })
    await Promise.all([first, second])

    const messages = useBotStore.getState().messages[bot.id] ?? []
    expect(messages.map((m) => [m.id, m.text, m.delivery])).toEqual([
      ['external', 'external catch-up', undefined],
      [expect.stringMatching(/^msg_/), 'sent during refresh', 'sent'],
      ['live-reply', 'streaming live reply', undefined]
    ])
    expect(useBotStore.getState().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('keeps the cached transcript and clears stale unread errors when a background refresh fails', async () => {
    const bot = makeBot('meta-muse')
    const cached: ChatMessage[] = [{
      id: 'kept', botId: bot.id, accountId: bot.activeAccountId, role: 'bot', text: 'kept', createdAt: 1
    }]
    const loadSessionHistory = vi.fn().mockRejectedValue(new Error('temporary network blip'))
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })
    useBotStore.setState({
      bots: [bot], accounts: { [bot.activeAccountId]: onlineAccount(bot) },
      messages: { [bot.id]: cached }, selectedBotId: bot.id
    })

    await expect(useBotStore.getState().refreshBotHistory(bot.id, { reason: 'focus' })).resolves.toBeUndefined()
    expect(useBotStore.getState().messages[bot.id]).toBe(cached)
    expect(useBotStore.getState().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('does not bind or overwrite a fresh unsent session on Muse, Antigravity, Gemini, or Hermes', async () => {
    for (const platform of ['meta-muse', 'antigravity', 'gemini', 'hermes'] as const) {
      const bot = makeBot(platform, `fresh_${platform}`, { activeSessionId: undefined })
      const rpc = vi.fn()
      const loadSessionHistory = vi.fn()
      const getHistory = vi.fn()
      vi.stubGlobal('window', { electron: {
        muse: { loadSessionHistory }, antigravity: { rpc }, gemini: { getHistory }, hermes: { rpc }
      } })
      useBotStore.setState({ bots: [bot], accounts: { [bot.activeAccountId]: onlineAccount(bot) }, selectedBotId: bot.id })
      await useBotStore.getState().refreshBotHistory(bot.id, { reason: 'manual' })
      expect(rpc).not.toHaveBeenCalled()
      expect(loadSessionHistory).not.toHaveBeenCalled()
      expect(getHistory).not.toHaveBeenCalled()
    }
  })

  it('hydrates the selected Muse bot when its account reconnects on startup', async () => {
    const bot = makeBot('meta-muse')
    const loadSessionHistory = vi.fn().mockResolvedValue([{ id: 'startup', role: 'bot', text: 'missed while closed', createdAt: 10 }])
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ connect: async () => 'online' } as unknown as PlatformAdapter)
    useBotStore.setState({
      bots: [bot],
      accounts: { [bot.activeAccountId]: { ...onlineAccount(bot), status: 'offline' } },
      selectedBotId: bot.id
    })

    await useBotStore.getState().connectAccount(bot.activeAccountId)
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages[bot.id]?.map((m) => m.id)).toEqual(['startup'])
    })
    expect(loadSessionHistory).toHaveBeenCalledExactlyOnceWith(bot.activeAccountId, bot.activeSessionId)
  })
})

describe('adapterBridge focus and visibility refresh', () => {
  let stop: (() => void) | undefined
  let listeners: Record<string, (() => void) | undefined>
  let visibilityState: 'visible' | 'hidden'
  let docListeners: Record<string, (() => void) | undefined>

  beforeEach(() => {
    vi.useFakeTimers()
    historyRefreshCoordinator.clear()
    listeners = {}
    docListeners = {}
    visibilityState = 'visible'
    vi.stubGlobal('window', {
      addEventListener: (name: string, cb: () => void) => { listeners[name] = cb },
      removeEventListener: (name: string) => { delete listeners[name] }
    })
    vi.stubGlobal('document', {
      get visibilityState() { return visibilityState },
      addEventListener: (name: string, cb: () => void) => { docListeners[name] = cb },
      removeEventListener: (name: string) => { delete docListeners[name] }
    })
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([])
    const bot = makeBot('antigravity')
    useBotStore.setState({
      bots: [bot], accounts: { [bot.activeAccountId]: onlineAccount(bot) },
      selectedBotId: bot.id, settingsOpen: false, canvasOpen: false, webSessionOpen: false
    })
  })

  afterEach(() => {
    stop?.()
    stop = undefined
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('refreshes the open chat on window focus, visibility return, and visible polling, then cleans up', () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    useBotStore.setState({ refreshBotHistory: refresh })
    const botId = useBotStore.getState().selectedBotId!
    stop = startAdapterBridge()

    listeners['focus']?.()
    expect(refresh).toHaveBeenCalledExactlyOnceWith(botId, { reason: 'focus' })

    visibilityState = 'hidden'
    docListeners['visibilitychange']?.()
    vi.advanceTimersByTime(HISTORY_POLL_INTERVAL_MS)
    expect(refresh).toHaveBeenCalledTimes(1)

    visibilityState = 'visible'
    docListeners['visibilitychange']?.()
    expect(refresh).toHaveBeenCalledTimes(2)

    useBotStore.setState({ settingsOpen: true })
    vi.advanceTimersByTime(HISTORY_POLL_INTERVAL_MS)
    expect(refresh).toHaveBeenCalledTimes(2)

    useBotStore.setState({ settingsOpen: false })
    vi.advanceTimersByTime(HISTORY_POLL_INTERVAL_MS)
    expect(refresh).toHaveBeenLastCalledWith(botId, { reason: 'poll' })
    expect(refresh).toHaveBeenCalledTimes(3)

    stop()
    stop = undefined
    expect(listeners['focus']).toBeUndefined()
    expect(docListeners['visibilitychange']).toBeUndefined()
    vi.advanceTimersByTime(HISTORY_POLL_INTERVAL_MS * 2)
    expect(refresh).toHaveBeenCalledTimes(3)
  })
})
