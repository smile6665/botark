import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MuseHistoryMessageView } from '@shared/ipc'
import type { Bot, BotAccount, ChatMediaPart, ChatMessage } from '@/types'
import { clearMuseSessionTranscripts, flushWorkspacePersistence, useBotStore } from './botStore'
import { historyRefreshCoordinator } from './historyRefresh'

const museBot: Bot = {
  id: 'bot_muse',
  name: 'Muse',
  emoji: '',
  description: '',
  platformId: 'meta-muse',
  groupId: 'g',
  accountIds: ['acc_muse'],
  activeAccountId: 'acc_muse',
  activeSessionId: 'sess_1',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const museAccount: BotAccount = {
  id: 'acc_muse',
  platformId: 'meta-muse',
  displayName: 'Muse',
  handle: '',
  status: 'online'
}

const puppyPart = (path = 'workspace/generated/puppy.png', imageId = 'puppy_1'): ChatMediaPart => ({
  kind: 'image',
  path,
  name: 'puppy.png',
  imageId,
  mimeType: 'image/png'
})

function seedStreamedTurn(now: number) {
  const userMsg: ChatMessage = {
    id: 'muse_user_u1',
    botId: museBot.id,
    accountId: museAccount.id,
    role: 'user',
    text: '生成一只小狗在草坪上的图片',
    createdAt: now,
    delivery: 'sent'
  }
  useBotStore.setState({
    bots: [museBot],
    accounts: { [museAccount.id]: museAccount },
    messages: { [museBot.id]: [userMsg] },
    typing: {},
    selectedBotId: museBot.id
  })
  const s = useBotStore.getState()
  s.receiveMessage({
    id: 'muse_native_a1',
    conversationId: museBot.id,
    accountId: museAccount.id,
    text: '生成好了，Magic。',
    createdAt: now + 500
  })
  s.applyMessageDelta(
    'muse_native_a2',
    museBot.id,
    museAccount.id,
    '小狗在草坪上',
    undefined,
    undefined,
    [puppyPart('https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=live&se=9')]
  )
  s.receiveMessage({
    id: 'muse_native_a2',
    conversationId: museBot.id,
    accountId: museAccount.id,
    text: '小狗在草坪上',
    createdAt: now + 800,
    media: [puppyPart('/fs/raw/workspace/generated/puppy.png')]
  })
}

/** History attributes the turn's generated image to the first bubble and strips the presentation carrier. */
function historyRowsWithToolAttachment(now: number): MuseHistoryMessageView[] {
  return [
    { id: 'muse_user_u1', role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now },
    { id: 'muse_native_a1', role: 'bot', text: '生成好了，Magic。', createdAt: now + 500, media: [puppyPart()] },
    { id: 'muse_native_a2', role: 'bot', text: '小狗在草坪上', createdAt: now + 800 }
  ]
}

function turnMediaPaths(botId = museBot.id): string[][] {
  return (useBotStore.getState().messages[botId] ?? [])
    .filter((m) => m.role === 'bot')
    .map((m) => m.media?.map((p) => p.path) ?? [])
}

function makeLocalStorage() {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() }
  }
}

describe('Muse generated image rehydration deduplication (#173)', () => {
  beforeEach(() => {
    historyRefreshCoordinator.clear()
    clearMuseSessionTranscripts()
  })

  afterEach(() => {
    flushWorkspacePersistence()
    historyRefreshCoordinator.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('does not duplicate the presentation image on a later history poll when history attributes it to the first bubble', async () => {
    const now = Date.now()
    seedStreamedTurn(now)
    expect(turnMediaPaths()).toEqual([[], ['workspace/generated/puppy.png']])

    vi.stubGlobal('window', {
      electron: { muse: { loadSessionHistory: vi.fn().mockResolvedValue(historyRowsWithToolAttachment(now)) } }
    })
    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })

    const paths = turnMediaPaths()
    expect(paths.flat()).toHaveLength(1)
    expect(paths).toEqual([['workspace/generated/puppy.png'], []])
  })

  it('does not duplicate the image after persisting to localStorage, rehydrating, and refreshing on reload', async () => {
    const storage = makeLocalStorage()
    vi.stubGlobal('localStorage', storage)
    const now = Date.now()
    seedStreamedTurn(now)
    flushWorkspacePersistence()

    useBotStore.setState({ messages: {} })
    await useBotStore.persist.rehydrate()
    expect(turnMediaPaths()).toEqual([[], ['workspace/generated/puppy.png']])

    vi.stubGlobal('window', {
      electron: { muse: { loadSessionHistory: vi.fn().mockResolvedValue(historyRowsWithToolAttachment(now)) } }
    })
    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'select' })

    expect(turnMediaPaths().flat()).toHaveLength(1)
  })

  it('does not duplicate the image when switching bots or switching Muse conversations and coming back', async () => {
    const now = Date.now()
    const otherBot: Bot = { ...museBot, id: 'bot_other', accountIds: ['acc_other'], activeAccountId: 'acc_other' }
    seedStreamedTurn(now)
    useBotStore.setState((s) => ({
      bots: [museBot, otherBot],
      accounts: { ...s.accounts, acc_other: { ...museAccount, id: 'acc_other' } }
    }))
    const loadSessionHistory = vi.fn().mockImplementation(async (_acc: string, sessionId: string) =>
      sessionId === 'sess_1'
        ? historyRowsWithToolAttachment(now)
        : [{ id: 'muse_user_other', role: 'user' as const, text: 'other chat', createdAt: now }]
    )
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })

    useBotStore.getState().selectBot(otherBot.id)
    useBotStore.getState().selectBot(museBot.id)
    await vi.waitFor(() => {
      expect(turnMediaPaths()).toEqual([['workspace/generated/puppy.png'], []])
    })

    await useBotStore.getState().switchMuseSession(museBot.id, 'sess_2')
    await useBotStore.getState().switchMuseSession(museBot.id, 'sess_1')
    expect(turnMediaPaths().flat()).toHaveLength(1)
  })

  it('does not duplicate when a delayed presentation bubble streams while a history load is in flight', async () => {
    const now = Date.now()
    let resolveHistory!: (rows: MuseHistoryMessageView[]) => void
    const loadSessionHistory = vi.fn().mockReturnValue(new Promise<MuseHistoryMessageView[]>((resolve) => {
      resolveHistory = resolve
    }))
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      messages: {
        [museBot.id]: [
          { id: 'muse_user_u1', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_a1', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '生成好了，Magic。', createdAt: now + 500 }
        ]
      },
      selectedBotId: museBot.id
    })

    const refresh = useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'poll' })
    useBotStore.getState().receiveMessage({
      id: 'muse_native_a2',
      conversationId: museBot.id,
      accountId: museAccount.id,
      text: '小狗在草坪上',
      createdAt: now + 800,
      media: [puppyPart('https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=late&se=10')]
    })
    resolveHistory(historyRowsWithToolAttachment(now))
    await refresh

    expect(turnMediaPaths().flat()).toHaveLength(1)
  })

  it('preserves distinct images in one turn, repeated images across separate turns, and media missing from stale history', async () => {
    const now = Date.now()
    const second = puppyPart('workspace/generated/puppy_night.png', 'puppy_2')
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      messages: {
        [museBot.id]: [
          { id: 'muse_user_u1', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '生成两张图', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_a1', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '第一张', createdAt: now + 100 },
          { id: 'muse_native_a2', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '两张都在这里', createdAt: now + 200, media: [puppyPart(), second] },
          { id: 'muse_user_u2', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '再发一次第一张', createdAt: now + 300, delivery: 'sent' },
          { id: 'muse_native_a3', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '好的', createdAt: now + 400, media: [puppyPart()] },
          { id: 'muse_user_u3', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '刚生成还未入历史', createdAt: now + 500, delivery: 'sent' },
          { id: 'muse_native_a4', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '新图', createdAt: now + 600, media: [puppyPart('workspace/generated/fresh.png', 'fresh_1')] }
        ]
      },
      selectedBotId: museBot.id
    })
    const rows: MuseHistoryMessageView[] = [
      { id: 'muse_user_u1', role: 'user', text: '生成两张图', createdAt: now },
      { id: 'muse_native_a1', role: 'bot', text: '第一张', createdAt: now + 100, media: [puppyPart()] },
      { id: 'muse_native_a2', role: 'bot', text: '两张都在这里', createdAt: now + 200, media: [second] },
      { id: 'muse_user_u2', role: 'user', text: '再发一次第一张', createdAt: now + 300 },
      { id: 'muse_native_a3', role: 'bot', text: '好的', createdAt: now + 400, media: [puppyPart()] },
      { id: 'muse_user_u3', role: 'user', text: '刚生成还未入历史', createdAt: now + 500 },
      { id: 'muse_native_a4', role: 'bot', text: '新图', createdAt: now + 600 }
    ]
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory: vi.fn().mockResolvedValue(rows) } } })

    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })

    expect(turnMediaPaths()).toEqual([
      ['workspace/generated/puppy.png'],
      ['workspace/generated/puppy_night.png'],
      ['workspace/generated/puppy.png'],
      ['workspace/generated/fresh.png']
    ])
  })

  it('heals an already-duplicated persisted turn on the next Muse history merge', async () => {
    const now = Date.now()
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      messages: {
        [museBot.id]: [
          { id: 'muse_user_u1', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_a1', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '生成好了，Magic。', createdAt: now + 500, media: [puppyPart()] },
          { id: 'muse_native_a2', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '小狗在草坪上', createdAt: now + 800, media: [puppyPart()] }
        ]
      },
      selectedBotId: museBot.id
    })
    vi.stubGlobal('window', {
      electron: { muse: { loadSessionHistory: vi.fn().mockResolvedValue(historyRowsWithToolAttachment(now)) } }
    })

    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })

    expect(turnMediaPaths()).toEqual([['workspace/generated/puppy.png'], []])
  })

  it('deduplicates when history attributes the image to a later bubble than the local stream or a live fallback ID', async () => {
    const now = Date.now()
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      messages: {
        [museBot.id]: [
          { id: 'muse_user_u1', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_a1', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '生成好了，Magic。', createdAt: now + 500, media: [puppyPart()] },
          { id: 'muse_native_a2', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '小狗在草坪上', createdAt: now + 800 }
        ]
      },
      selectedBotId: museBot.id
    })
    const rows: MuseHistoryMessageView[] = [
      { id: 'muse_user_u1', role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now },
      { id: 'muse_native_a1', role: 'bot', text: '生成好了，Magic。', createdAt: now + 500 },
      { id: 'muse_native_a2', role: 'bot', text: '小狗在草坪上', createdAt: now + 800, media: [puppyPart()] }
    ]
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory: vi.fn().mockResolvedValue(rows) } } })

    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })

    expect(turnMediaPaths()).toEqual([[], ['workspace/generated/puppy.png']])
  })

  it('never strips every copy when a settled textless attachment user turn loses its hydrated boundary (#173)', async () => {
    const now = Date.now()
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      messages: {
        [museBot.id]: [
          { id: 'muse_user_u1', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now, delivery: 'sent' },
          { id: 'muse_native_b1', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '生成好了，Magic。', createdAt: now + 500, media: [puppyPart()] },
          { id: 'msg_u2', botId: museBot.id, accountId: museAccount.id, role: 'user', text: '', createdAt: now + 1000, delivery: 'sent', attachments: [{ id: 'att_1', name: 'puppy.png', size: 12, mimeType: 'image/png' }] },
          { id: 'muse_native_b2', botId: museBot.id, accountId: museAccount.id, role: 'bot', text: '小狗在草坪上', createdAt: now + 1500, media: [puppyPart()] }
        ]
      },
      selectedBotId: museBot.id
    })

    // Without a hydrated u2 row, b1 and b2 become adjacent remote owners of the same image.
    const missingBoundaryRows: MuseHistoryMessageView[] = [
      { id: 'muse_user_u1', role: 'user', text: '生成一只小狗在草坪上的图片', createdAt: now },
      { id: 'muse_native_b1', role: 'bot', text: '生成好了，Magic。', createdAt: now + 500, media: [puppyPart()] },
      { id: 'muse_native_b2', role: 'bot', text: '小狗在草坪上', createdAt: now + 1500, media: [puppyPart()] }
    ]
    const loadSessionHistory = vi.fn().mockResolvedValueOnce(missingBoundaryRows)
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })
    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })
    expect(turnMediaPaths().flat()).toHaveLength(1)
    expect(turnMediaPaths()).toEqual([['workspace/generated/puppy.png'], []])

    // With the textless attachment user row retained in history, both turns keep their own image.
    const boundedRows: MuseHistoryMessageView[] = [
      missingBoundaryRows[0]!,
      missingBoundaryRows[1]!,
      { id: 'muse_user_u2', role: 'user', text: '[puppy.png]', createdAt: now + 1000 },
      missingBoundaryRows[2]!
    ]
    loadSessionHistory.mockResolvedValueOnce(boundedRows)
    await useBotStore.getState().refreshBotHistory(museBot.id, { reason: 'manual' })
    expect(turnMediaPaths()).toEqual([
      ['workspace/generated/puppy.png'],
      ['workspace/generated/puppy.png']
    ])
  })
})
