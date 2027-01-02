import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { OrcaAdapter } from '@adapters/orca/OrcaAdapter'
import { adapterRegistry } from '@adapters/registry'
import { orcaHistoryHash } from '@shared/orcaHistory'
import type { PlatformAdapter, PlatformId, SendReceipt } from '@adapters/types'
import type { Bot, BotAccount, ChatMediaPart, ChatMessage } from '@/types'
import { collectNeedsYou } from '@/workspace/canvasModel'
import { collectLiveRuns } from '@/workspace/liveRunsModel'
import { getEventBot } from '@/services/sessionEvents'
import { disambiguateGrokBotName, grokNamesForOtherAccounts, materializeAccounts, newCueBotName, syncedCueBotName, uniqueGroupName } from './botNaming'
import { groupChatSidebarBots, workspaceSidebarBots } from '@/lib/sidebarSections'
import { usePrefsStore } from './prefsStore'
import { cancelPlatformTurn, clearMuseSessionTranscripts, flushWorkspacePersistence, formatMuseNewSessionError, poolAccountIds, PROXY_POOL_PLATFORMS, proxyPoolArgsForAccounts, uniqueBotName, useBotStore } from './botStore'
import { SEND_HARD_TIMEOUT_MS, SEND_STILL_PENDING_TEXT, SEND_TIMEOUT_TEXT } from './delivery'
import {
  antigravityHistory, cueHistory, dotHistory, grokHistory, harkHistory, hermesHistory, mergeHydratedMessages, orcaHistory,
  mergeIncomingReply, mergeReplyDelta, museHistory, reconcileOrcaHistory, sameChatMessage
} from './historyNormalizers'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const bot: Bot = {
  id: 'bot',
  name: 'Test Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds: ['account-a', 'account-b'],
  activeAccountId: 'account-a',
  activeSessionId: 'initial',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const row = (id: string) => ({ id, role: 'user', text: id, createdAt: 1 })
const hermesHistoryResponse = (id: string) => ({ ok: true, data: [row(id)] })
const grokHistoryResponse = (id: string) => ({ ok: true, data: { hydrated: [row(id)] } })
const store = useBotStore.getState

function mockHermesSend(sendMessage: PlatformAdapter['sendMessage']) {
  const adapter = new HermesAdapter()
  const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(sendMessage)
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return send
}

const chatMessage = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  ...row(id), role: 'user', botId: bot.id, accountId: bot.activeAccountId, ...patch
})
const connected = (platformId: PlatformId, id = bot.activeAccountId): BotAccount => ({
  id, platformId, displayName: id, handle: '', status: 'online'
})

describe('bot naming', () => {
  it('uses case-insensitive suffixes and keeps the group and bot whitespace rules', () => {
    const groups = [{ id: 'group-a', name: 'NEW SECTION' }, { id: 'group-b', name: ' New section 2 ' }]
    expect(uniqueGroupName(groups)).toBe('New section 2')
    expect(uniqueBotName([{ name: ' BOT ' }, { name: 'bot 2' }], '   ')).toBe('Bot 3')
  })

  it('qualifies cross-account Grok names against the current batch', () => {
    const bots: Bot[] = [
      { ...bot, platformId: 'grok', accountIds: ['other-account'], name: ' Editor ' },
      { ...bot, platformId: 'grok', name: 'Local' }
    ]
    const otherNames = grokNamesForOtherAccounts(bots, 'account-a')
    expect(disambiguateGrokBotName(bots, ' Local ', otherNames, 'work')).toBe('Local')
    expect(disambiguateGrokBotName(bots, 'Editor', otherNames, 'work')).toBe('Editor (work)')
    bots.push({ ...bot, platformId: 'grok', name: 'EDITOR (WORK)' })
    expect(disambiguateGrokBotName(bots, 'Editor', otherNames, 'work')).toBe('Editor (work) 2')
  })

  it('names new and upgraded Cue bots while preserving custom names', () => {
    const placeholder = { name: 'Cue · work', selectedAgentId: 'cue_default_account-a' }
    const agent = { id: 'editor', name: ' Editor ' }
    expect(newCueBotName([placeholder], ' Cue Bot ', 'work')).toBe('Cue · work 2')
    expect(syncedCueBotName([{ name: 'cue · editor (work)' }], placeholder, agent, 'work')).toBe('Cue · Editor (work) 2')
    expect(syncedCueBotName([], { ...placeholder, name: 'Custom' }, agent, 'work')).toBe('Custom')
  })

  it('reuses account partitions and assigns a platform name to unnamed drafts with a partition', () => {
    const existing = connected('dot', 'existing')
    const draft = { displayName: ' ', handle: ' ', accountId: existing.id }
    const result = materializeAccounts('dot', [
      { ...draft, key: 'first' },
      { ...draft, key: 'duplicate' },
      { ...draft, key: 'blank', accountId: undefined },
      { ...draft, key: 'new', accountId: 'partition', importKey: 'fingerprint' }
    ], { [existing.id]: existing })
    expect(result).toEqual({
      ids: ['existing', 'partition'],
      created: { partition: { id: 'partition', platformId: 'dot', displayName: 'Dot', handle: '', status: 'offline', importKey: 'fingerprint' } }
    })
  })

  it('preserves existing proxy slots during targeted assignment', () => {
    const accounts = { dot: connected('dot', 'dot'), muse: connected('meta-muse', 'muse'), hermes: connected('hermes', 'hermes') }
    expect([...PROXY_POOL_PLATFORMS]).toEqual(['meta-muse', 'grok', 'dot', 'hark', 'gemini', 'qwen', 'doubao', 'gemini-web', 'antigravity', 'cue', 'today', 'fo'])
    expect(poolAccountIds(accounts)).toMatchObject({ assignableIds: ['muse', 'dot'], keepIds: ['dot', 'hermes'] })
    expect(proxyPoolArgsForAccounts(accounts, ['dot', 'new', 'dot', 'hermes'])).toEqual({
      accountIds: ['dot', 'new'], keepIds: ['muse', 'hermes']
    })
  })
})

describe('bot name locking', () => {
  const storageMap = new Map<string, string>()
  const memoryStorage = {
    get length() { return storageMap.size },
    key: (i: number) => [...storageMap.keys()][i] ?? null,
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)) },
    removeItem: (k: string) => { storageMap.delete(k) },
    clear: () => { storageMap.clear() }
  }

  const makePlatformBot = (
    id: string,
    platformId: PlatformId,
    accountId: string,
    name: string,
    selectedAgentId?: string
  ): Bot => ({
    ...bot,
    id,
    platformId,
    name,
    accountIds: [accountId],
    activeAccountId: accountId,
    ...(selectedAgentId ? { selectedAgentId } : {})
  })

  function stubRosters(rosters: Record<string, Array<{ id: string; name: string; isGroup?: boolean }>>) {
    vi.stubGlobal('window', {
      electron: {
        cue: {
          authStatus: async () => ({ signedIn: true, handle: 'work' }),
          rpc: async ({ accountId, op }: { accountId: string; op: string }) =>
            op === 'listAgents' ? { ok: true, data: rosters[accountId] ?? [] } : { ok: false }
        }
      }
    })
    vi.spyOn(adapterRegistry, 'get').mockImplementation((platformId: PlatformId) => {
      if (platformId !== 'grok' && platformId !== 'ds-bot') return undefined
      return {
        listCachedAgents: (accountId: string) => rosters[accountId] ?? [],
        refreshAgents: async (accountId: string) => rosters[accountId] ?? [],
        bindConversationAgent: vi.fn()
      } as unknown as PlatformAdapter
    })
  }

  beforeEach(() => {
    storageMap.clear()
    vi.stubGlobal('localStorage', memoryStorage)
    useBotStore.setState({
      bots: [], messages: {}, accounts: {}, groups: [{ id: 'g-work', name: 'Work' }],
      dismissedGrokAgents: {}, dismissedDsBotAgents: {}, selectedBotId: null
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    storageMap.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('locks user-renamed bots so Cue, Grok, and DS Bot roster syncs preserve names across restarts', async () => {
    const cueAcc = { ...connected('cue', 'acc-cue'), handle: 'work' }
    const grokAcc = { ...connected('grok', 'acc-grok'), handle: 'work' }
    const dsAcc = { ...connected('ds-bot', 'acc-ds'), handle: 'work' }
    useBotStore.setState({
      accounts: { [cueAcc.id]: cueAcc, [grokAcc.id]: grokAcc, [dsAcc.id]: dsAcc },
      bots: [
        makePlatformBot('bot-cue', 'cue', cueAcc.id, 'Cue · work', 'cue_default_acc-cue'),
        makePlatformBot('bot-grok', 'grok', grokAcc.id, 'Grok Bot', 'grok-1'),
        makePlatformBot('bot-grok-placeholder', 'grok', grokAcc.id, 'Grok Bot'),
        makePlatformBot('bot-ds', 'ds-bot', dsAcc.id, 'DS Bot'),
        makePlatformBot('bot-ds-exact', 'ds-bot', dsAcc.id, 'DS Bot', 'ds-1')
      ]
    })

    store().renameBot('bot-cue', 'My Cue')
    store().renameBot('bot-grok', 'My Grok')
    store().renameBot('bot-grok-placeholder', 'My Grok Placeholder')
    store().renameBot('bot-ds', 'My DS Placeholder')
    store().renameBot('bot-ds-exact', 'My DS')
    expect(store().bots.every((b) => b.nameLocked === true)).toBe(true)

    flushWorkspacePersistence()
    useBotStore.setState({ bots: [], accounts: {} })
    await useBotStore.persist.rehydrate()
    expect(store().bots.map((b) => [b.id, b.name, b.nameLocked])).toEqual([
      ['bot-cue', 'My Cue', true],
      ['bot-grok', 'My Grok', true],
      ['bot-grok-placeholder', 'My Grok Placeholder', true],
      ['bot-ds', 'My DS Placeholder', true],
      ['bot-ds-exact', 'My DS', true]
    ])

    stubRosters({
      'acc-cue': [{ id: 'editor', name: 'Editor' }],
      'acc-grok': [{ id: 'grok-1', name: 'Grok Editor' }, { id: 'grok-2', name: 'Grok Writer' }],
      'acc-ds': [{ id: 'ds-1', name: 'DS Helper' }, { id: 'ds-2', name: 'DS Coder' }]
    })
    await store().syncCueAccountBots(cueAcc.id)
    await store().syncGrokAccountBots(grokAcc.id)
    await store().syncDsBotAccountBots(dsAcc.id)

    const names = Object.fromEntries(store().bots.map((b) => [b.id, b.name]))
    expect(names['bot-cue']).toBe('My Cue')
    expect(names['bot-grok']).toBe('My Grok')
    expect(names['bot-grok-placeholder']).toBe('My Grok Placeholder')
    expect(names['bot-ds']).toBe('My DS Placeholder')
    expect(names['bot-ds-exact']).toBe('My DS')
  })

  it('keeps programmatic renames unlocked so roster sync still upgrades generic names', async () => {
    const cueAcc = { ...connected('cue', 'acc-cue'), handle: 'work' }
    const grokAcc = { ...connected('grok', 'acc-grok'), handle: 'work' }
    const dsAcc = { ...connected('ds-bot', 'acc-ds'), displayName: 'work' }
    useBotStore.setState({
      accounts: { [cueAcc.id]: cueAcc, [grokAcc.id]: grokAcc, [dsAcc.id]: dsAcc },
      bots: [
        makePlatformBot('bot-cue', 'cue', cueAcc.id, 'Cue', 'cue_default_acc-cue'),
        makePlatformBot('bot-grok-exact', 'grok', grokAcc.id, 'Grok', 'grok-1'),
        makePlatformBot('bot-grok-placeholder', 'grok', grokAcc.id, 'Grok'),
        makePlatformBot('bot-ds-exact', 'ds-bot', dsAcc.id, 'DS Bot', 'ds-1'),
        makePlatformBot('bot-ds-placeholder', 'ds-bot', dsAcc.id, 'DS Bot')
      ]
    })

    store().renameBot('bot-cue', 'Cue · work', { lock: false })
    store().renameBot('bot-grok-exact', 'Grok Bot', { lock: false })
    store().renameBot('bot-grok-placeholder', 'Grok Bot 2', { lock: false })
    store().renameBot('bot-ds-exact', 'DS Bot', { lock: false })
    store().renameBot('bot-ds-placeholder', 'DS Bot 2', { lock: false })
    expect(store().bots.every((b) => b.nameLocked === false)).toBe(true)

    store().renameBot('bot-cue', 'Locked Once')
    expect(store().bots.find((b) => b.id === 'bot-cue')?.nameLocked).toBe(true)
    store().renameBot('bot-cue', 'Cue · work', { lock: false })
    expect(store().bots.find((b) => b.id === 'bot-cue')?.nameLocked).toBe(false)
    store().renameBot('bot-cue', '   ')
    expect(store().bots.find((b) => b.id === 'bot-cue')?.name).toBe('Cue · work')

    stubRosters({
      'acc-cue': [{ id: 'editor', name: 'Editor' }],
      'acc-grok': [{ id: 'grok-1', name: 'Editor' }, { id: 'grok-2', name: 'Writer' }],
      'acc-ds': [{ id: 'ds-1', name: 'Helper' }, { id: 'ds-2', name: 'Coder' }]
    })
    await store().syncCueAccountBots(cueAcc.id)
    await store().syncGrokAccountBots(grokAcc.id)
    await store().syncDsBotAccountBots(dsAcc.id)

    const names = Object.fromEntries(store().bots.map((b) => [b.id, b.name]))
    expect(names['bot-cue']).toBe('Cue · Editor (work)')
    expect(names['bot-grok-exact']).toBe('Editor')
    expect(names['bot-grok-placeholder']).toBe('Writer')
    expect(names['bot-ds-exact']).toBe('Helper')
    expect(names['bot-ds-placeholder']).toBe('Coder')
  })

  it('marks Grok rooms and DS Bot group chats separately from workspace bots', async () => {
    const grokAcc = { ...connected('grok', 'acc-grok'), handle: 'work' }
    const dsAcc = { ...connected('ds-bot', 'acc-ds'), displayName: 'work' }
    useBotStore.setState({
      accounts: { [grokAcc.id]: grokAcc, [dsAcc.id]: dsAcc },
      bots: [],
      groups: [{ id: 'g-work', name: 'Workspace' }]
    })
    stubRosters({
      'acc-grok': [
        { id: 'agent-1', name: 'Editor' },
        { id: 'room-1', name: 'Research Room', isGroup: true }
      ],
      'acc-ds': [
        { id: 'bot:chief', name: 'Chief' },
        { id: 'room:dev', name: 'Dev Group' }
      ]
    })

    await store().syncGrokAccountBots(grokAcc.id)
    await store().syncDsBotAccountBots(dsAcc.id)

    const bots = store().bots
    expect(groupChatSidebarBots(bots).map((b) => b.name).sort()).toEqual(['Dev Group', 'Research Room'])
    expect(workspaceSidebarBots(bots).map((b) => b.name).sort()).toEqual(['Chief', 'Editor'])
    expect(bots.every((b) => b.groupId === 'g-work')).toBe(true)
  })

  it('still disambiguates unlocked bot names across accounts while respecting locked names', async () => {
    const personalGrok = { ...connected('grok', 'acc-grok-1'), handle: 'personal' }
    const workGrok = { ...connected('grok', 'acc-grok-2'), handle: 'work' }
    const personalDs = { ...connected('ds-bot', 'acc-ds-1'), displayName: 'personal' }
    const workDs = { ...connected('ds-bot', 'acc-ds-2'), displayName: 'work' }
    const personalCue = { ...connected('cue', 'acc-cue-1'), handle: 'work' }
    const workCue = { ...connected('cue', 'acc-cue-2'), handle: 'work' }
    useBotStore.setState({
      accounts: {
        [personalGrok.id]: personalGrok, [workGrok.id]: workGrok,
        [personalDs.id]: personalDs, [workDs.id]: workDs,
        [personalCue.id]: personalCue, [workCue.id]: workCue
      },
      bots: [
        makePlatformBot('grok-1', 'grok', personalGrok.id, 'Grok Bot'),
        makePlatformBot('grok-2', 'grok', workGrok.id, 'Grok Bot', 'agent-editor'),
        makePlatformBot('ds-1', 'ds-bot', personalDs.id, 'DS Bot'),
        makePlatformBot('ds-2', 'ds-bot', workDs.id, 'DS Bot', 'agent-helper'),
        makePlatformBot('cue-1', 'cue', personalCue.id, 'Cue', 'cue_default_acc-cue-1'),
        makePlatformBot('cue-2', 'cue', workCue.id, 'Cue 2', 'cue_default_acc-cue-2')
      ]
    })

    stubRosters({
      'acc-grok-1': [{ id: 'agent-editor', name: 'Editor' }],
      'acc-grok-2': [{ id: 'agent-editor', name: 'Editor' }],
      'acc-ds-1': [{ id: 'agent-helper', name: 'Helper' }],
      'acc-ds-2': [{ id: 'agent-helper', name: 'Helper' }],
      'acc-cue-1': [{ id: 'agent-editor', name: 'Editor' }],
      'acc-cue-2': [{ id: 'agent-editor', name: 'Editor' }]
    })

    await store().syncGrokAccountBots(personalGrok.id)
    await store().syncDsBotAccountBots(personalDs.id)
    await store().syncCueAccountBots(personalCue.id)
    store().renameBot('grok-1', 'Editor')
    store().renameBot('ds-1', 'Helper')

    await store().syncGrokAccountBots(workGrok.id)
    await store().syncDsBotAccountBots(workDs.id)
    await store().syncCueAccountBots(workCue.id)

    const names = Object.fromEntries(store().bots.map((b) => [b.id, b.name]))
    expect(names['grok-1']).toBe('Editor')
    expect(names['grok-2']).toBe('Editor (work)')
    expect(names['ds-1']).toBe('Helper')
    expect(names['ds-2']).toBe('Helper (work)')
    expect(names['cue-1']).toBe('Cue · Editor (work)')
    expect(names['cue-2']).toBe('Cue · Editor (work) 2')

    store().renameBot('grok-2', 'Editor')
    await store().syncGrokAccountBots(workGrok.id)
    expect(store().bots.find((b) => b.id === 'grok-2')?.name).toBe('Editor')
  })
})

describe('history normalizers', () => {
  const { id: botId, activeAccountId: accountId } = bot
  const media: ChatMediaPart[] = [{ kind: 'image', path: 'image' }]
  const tools: NonNullable<ChatMessage['tools']> = [{ id: 'tool', name: 'Search', status: 'completed' }]

  it('maps Hark content, narration, and tool calls with stable role-specific IDs', () => {
    const messages = harkHistory({ messages: [
      { id: 'ask', role: 'USER', content: '  question ', createdAt: 0 },
      { id: 'blank', role: 'assistant', content: ' ' },
      { id: 'reply', role: 'assistant', narration: 'Searching', media, createdAt: '2026-01-01T00:00:00Z',
        toolCalls: [{ dispatchId: 'tool', name: 'Search', status: 'failed' }] },
      { id: 'thought', role: 'assistant', thought: 'x'.repeat(145), createdAt: 1 }
    ] }, botId, accountId)
    expect(messages).toMatchObject([
      { id: 'hark_u_ask', role: 'user', text: 'question', createdAt: 0, delivery: 'sent' },
      { id: 'hark_reply', role: 'bot', text: '', media, createdAt: Date.UTC(2026, 0, 1),
        tools: [{ id: 'tool', name: 'Search', status: 'errored', summary: 'Searching' }] },
      { id: 'hark_thought', tools: [{ id: 'hark_thought_thought', name: 'Thinking', summary: 'x'.repeat(140) }] }
    ])
  })

  it('normalizes Dot prefixes and retains media-only rows', () => {
    const messages = dotHistory([
      { id: 'dot_dot_u_ask', role: 'user', text: ' question ', createdAtMs: 1 },
      { id: 'dot_u_dot_reply', role: 'bot', text: ' ', createdAtMs: 2, media },
      { id: 'blank', role: 'bot', text: ' ' }
    ], botId, accountId)
    expect(messages).toMatchObject([
      { id: 'dot_u_ask', role: 'user', text: 'question', createdAt: 1, delivery: 'sent' },
      { id: 'dot_reply', role: 'bot', text: '', createdAt: 2, media }
    ])
  })

  it('keeps Cue zero timestamps and filters invalid rows', () => {
    const messages = cueHistory([
      null,
      { id: 7, role: 'user', text: 'invalid' },
      { id: 'unknown-role', role: 'assistant', text: 'invalid' },
      { id: 'blank', role: 'bot', text: ' ' },
      { id: 'valid', role: 'user', text: ' question ', createdAtMs: 0 }
    ], botId, accountId, 'agent')
    expect(messages).toEqual([
      { id: 'valid', botId, accountId, agentId: 'agent', role: 'user', text: 'question', createdAt: 0, delivery: 'sent' }
    ])
  })

  it('maps Orca Home history with synthesized ordering timestamps when entries have none', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    expect(orcaHistory({}, botId, accountId)).toBeUndefined()
    expect(orcaHistory({ sessionId: 'chat-home', messages: [] }, botId, accountId)).toEqual([])
    const messages = orcaHistory({
      sessionId: 'chat-home',
      messages: [
        null,
        { id: '', role: 'user', text: 'no id' },
        { id: 'orca_h_a_0', role: 'user', text: 'hello' },
        { id: 'orca_h_b_0', role: 'assistant', text: 'Hi there.' },
        { id: 'orca_h_c_0', role: 'system', text: 'ignored' },
        { id: 'orca_h_d_0', role: 'assistant', text: 'Dated.', createdAt: 500_000 }
      ]
    }, botId, accountId)
    expect(messages).toEqual([
      { id: 'orca_h_a_0', botId, accountId, role: 'user', text: 'hello', createdAt: 498_000, delivery: 'sent' },
      { id: 'orca_h_b_0', botId, accountId, role: 'bot', text: 'Hi there.', createdAt: 499_000, delivery: undefined },
      { id: 'orca_h_d_0', botId, accountId, role: 'bot', text: 'Dated.', createdAt: 500_000, delivery: undefined }
    ])
    // No real timestamps at all: latest anchors at now, 1s apart, in order.
    const undated = orcaHistory([
      { id: 'orca_h_a_0', role: 'user', text: 'hello' },
      { id: 'orca_h_b_0', role: 'assistant', text: 'Hi there.' }
    ], botId, accountId)
    expect(undated?.map((m) => m.createdAt)).toEqual([999_000, 1_000_000])
    vi.restoreAllMocks()
  })

  it('synthesizes Orca timestamps across long mixed dated and undated histories in one pass', () => {
    vi.spyOn(Date, 'now').mockReturnValue(500_000)
    const rows = [
      { id: 'pre_0', role: 'user', text: 'before anchor 0' },
      { id: 'pre_1', role: 'assistant', text: 'before anchor 1' },
      { id: 'anchor', role: 'assistant', text: 'anchor', createdAt: 100_000 },
      ...Array.from({ length: 2_000 }, (_, i) => ({ id: `u_${i}`, role: 'user' as const, text: `undated ${i}` })),
      { id: 'dated_later', role: 'assistant', text: 'real later', createdAt: 900_000 },
      { id: 'after_later', role: 'user', text: 'after real' }
    ]
    const messages = orcaHistory(rows, botId, accountId)!
    expect(messages).toHaveLength(rows.length)
    expect(messages[0]!.createdAt).toBe(98_000)
    expect(messages[1]!.createdAt).toBe(99_000)
    expect(messages[2]!.createdAt).toBe(100_000)
    expect(messages[3]!.createdAt).toBe(101_000)
    for (let i = 402; i <= 2_002; i++) {
      expect(messages[i]!.createdAt).toBe(500_000)
    }
    expect(messages[2_003]!.createdAt).toBe(900_000)
    expect(messages[2_004]!.createdAt).toBe(500_000)
    vi.restoreAllMocks()
  })

  it('reconciles Orca sliding-window history so repeated "ok" messages never collide or duplicate', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    const sessionId = 'chat-home'
    const okHash = orcaHistoryHash(sessionId, 'user', 'ok')
    // Simulate main's window-local occurrence numbering as the newest-3 window slides.
    const windowIds = (rows: Array<{ role: 'user' | 'assistant'; text: string }>) => {
      const counts = new Map<string, number>()
      return rows.map((r) => {
        const hash = orcaHistoryHash(sessionId, r.role, r.text)
        const n = counts.get(hash) ?? 0
        counts.set(hash, n + 1)
        return { id: `orca_h_${hash}_${n}`, role: r.role, text: r.text }
      })
    }

    const w1 = orcaHistory(windowIds([
      { role: 'user', text: 'ok' },
      { role: 'assistant', text: 'hi' },
      { role: 'user', text: 'ok' }
    ]), botId, accountId)!
    let merged = mergeHydratedMessages([], reconcileOrcaHistory(w1, [], accountId, sessionId))
    expect(merged.map((m) => m.id)).toEqual([
      `orca_h_${okHash}_0`,
      `orca_h_${orcaHistoryHash(sessionId, 'assistant', 'hi')}_0`,
      `orca_h_${okHash}_1`
    ])

    // Window slides: first "ok" falls off; main provisionally renumbers second "ok" to _0.
    nowSpy.mockReturnValue(11_000)
    const w2 = orcaHistory(windowIds([
      { role: 'assistant', text: 'hi' },
      { role: 'user', text: 'ok' },
      { role: 'assistant', text: 'there' }
    ]), botId, accountId)!
    merged = mergeHydratedMessages(merged, reconcileOrcaHistory(w2, merged, accountId, sessionId))
    expect(merged.map((m) => m.id)).toEqual([
      `orca_h_${okHash}_0`,
      `orca_h_${orcaHistoryHash(sessionId, 'assistant', 'hi')}_0`,
      `orca_h_${okHash}_1`,
      `orca_h_${orcaHistoryHash(sessionId, 'assistant', 'there')}_0`
    ])

    // Window slides again and a brand-new "ok" arrives at the tail: it must get _2, never reuse _0/_1.
    nowSpy.mockReturnValue(12_000)
    const w3 = orcaHistory(windowIds([
      { role: 'user', text: 'ok' },
      { role: 'assistant', text: 'there' },
      { role: 'user', text: 'ok' }
    ]), botId, accountId)!
    merged = mergeHydratedMessages(merged, reconcileOrcaHistory(w3, merged, accountId, sessionId))
    expect(merged.map((m) => m.text)).toEqual(['ok', 'hi', 'ok', 'there', 'ok'])
    expect(merged.map((m) => m.id)).toEqual([
      `orca_h_${okHash}_0`,
      `orca_h_${orcaHistoryHash(sessionId, 'assistant', 'hi')}_0`,
      `orca_h_${okHash}_1`,
      `orca_h_${orcaHistoryHash(sessionId, 'assistant', 'there')}_0`,
      `orca_h_${okHash}_2`
    ])
    expect(new Set(merged.map((m) => m.id)).size).toBe(5)
    expect(merged.map((m) => m.createdAt)).toEqual([...merged.map((m) => m.createdAt)].sort((a, b) => a - b))
    vi.restoreAllMocks()
  })

  it('distinguishes missing Grok history from an empty transcript and preserves row coercions', () => {
    expect(grokHistory({}, botId, accountId, 'agent')).toBeUndefined()
    expect(grokHistory({ hydrated: [] }, botId, accountId, 'agent')).toEqual([])
    expect(grokHistory({ hydrated: [{ role: 'user', text: false, createdAt: '20', media, tools: [] }] }, botId, accountId, 'agent')).toEqual([
      { id: 'grok_h_0', botId, accountId, agentId: 'agent', role: 'user', text: 'false', createdAt: 20,
        delivery: 'sent', media, tools: [] }
    ])
  })

  it('keeps the distinct Muse, Hermes, and Antigravity attachment fields', () => {
    const message = { id: 'reply', text: ' reply ', createdAt: 0, media, tools }
    expect(museHistory([{ ...message, role: 'bot', widgets: [] }], botId, accountId)).toMatchObject([
      { ...message, role: 'bot', widgets: [] }
    ])
    const rows = [{ ...message, role: 'assistant' }]
    expect(hermesHistory(rows, botId, accountId)).toMatchObject([{ ...message, role: 'bot' }])
    expect(antigravityHistory({ messages: rows }, botId, accountId)).toEqual([
      { id: 'reply', botId, accountId, role: 'bot', text: ' reply ', createdAt: 0, delivery: undefined, tools }
    ])
  })

  it('keeps an in-flight send ID and hydrates a live placeholder with a legacy Dot ID', () => {
    const pending = chatMessage('msg_pending', { text: ' question ', delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })
    const live = chatMessage('dot_dot_reply', { role: 'bot', text: '[消息内容较大…]', createdAt: 10, media })
    const otherAccount = chatMessage('other', { accountId: 'another-account' })
    const existing = [pending, live, otherAccount]
    const hydrated = [
      chatMessage('stored', { text: 'question', createdAt: 2, delivery: 'sent' }),
      chatMessage('dot_reply', { role: 'bot', text: 'hydrated reply', createdAt: 11 })
    ]
    expect(mergeHydratedMessages(existing, [])).toBe(existing)
    expect(mergeHydratedMessages(existing, hydrated, [pending, otherAccount])).toMatchObject([
      { id: 'msg_pending', text: 'question', createdAt: 2, delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT },
      { id: 'dot_reply', text: 'hydrated reply', createdAt: 10, media }
    ])
  })

  it('merges media by path and detects a shallowly identical final reply', () => {
    const previous = chatMessage('reply', { role: 'bot', text: 'streamed', media: [{ kind: 'file', path: 'image', name: 'Original' }] })
    const incoming = { id: 'reply', conversationId: botId, accountId, text: '[Message body omitted]', createdAt: 2,
      media: [{ kind: 'image' as const, path: 'image', name: 'Replacement', mimeType: 'image/png' }] }
    const reply = mergeIncomingReply(previous, incoming, bot, false)
    expect(reply).toMatchObject({ text: 'streamed', createdAt: 1, media: [
      { kind: 'image', path: 'image', name: 'Original', mimeType: 'image/png' }
    ] })
    const repeated = mergeIncomingReply(reply, incoming, bot, false)
    expect(repeated.media).toBe(reply.media)
    expect(sameChatMessage(reply, repeated)).toBe(true)
    const final = mergeIncomingReply(reply, { ...incoming, text: '' }, bot, true)
    expect(final.text).toBe('')
    expect(mergeReplyDelta(final, { text: 'late snapshot', media: incoming.media }, true)).toBe(final)
  })

  it('replaces leftover FollowUp tags with cleaned text when draft-insert widgets arrive', () => {
    const previous = chatMessage('reply', {
      role: 'bot',
      text: 'OK\n<FollowUp label="继续" query="请继续"/>'
    })
    const widgets = [{
      kind: 'gemini_web_follow_ups' as const,
      widgetId: 'reply_followups',
      items: [{ label: '继续', query: '请继续' }]
    }]
    const incoming = {
      id: 'reply',
      conversationId: botId,
      accountId,
      text: 'OK',
      createdAt: 2,
      richWidgets: widgets
    }
    expect(mergeIncomingReply(previous, incoming, bot, false)).toMatchObject({
      text: 'OK',
      richWidgets: widgets
    })
    expect(mergeReplyDelta(previous, { text: 'OK', richWidgets: widgets }, false)).toMatchObject({
      text: 'OK',
      richWidgets: widgets
    })
  })

  it('dedupes Dot signed attachment URLs across syncs and refreshes the card URL in place', () => {
    const signedUrl = (sig: string, exp: string, file = 'file-pelican/pelican-ride.html') =>
      `https://files.oaiusercontent.com/${file}?st=2026-12-16T08%3A00%3A00Z&se=${exp}&sp=r&sv=2024-08-04&sr=b&sig=${sig}`
    const syncRows = (sig: string, exp: string) => dotHistory([
      {
        id: 'reply', role: 'bot', text: 'Done', createdAtMs: 10,
        media: [
          { kind: 'file', path: signedUrl(sig, exp), name: 'pelican-ride.html', imageId: 'file-pelican', mimeType: 'text/html' },
          { kind: 'file', path: signedUrl(`chart-${sig}`, exp, 'file-chart/chart.png'), name: 'chart.png', imageId: 'file-chart', mimeType: 'image/png' }
        ]
      }
    ], botId, accountId)

    let messages = mergeHydratedMessages([], syncRows('sig-1', '2026-12-16T09%3A00%3A00Z'))
    expect(messages[0]?.media?.map((m) => m.name)).toEqual(['pelican-ride.html', 'chart.png'])

    for (let i = 2; i <= 5; i += 1) {
      const before = messages[0]!
      messages = mergeHydratedMessages(messages, syncRows(`sig-${i}`, `2026-12-16T1${i}%3A00%3A00Z`))
      expect(messages[0]?.media).toHaveLength(2)
      expect(messages[0]?.media?.map((m) => m.name)).toEqual(['pelican-ride.html', 'chart.png'])
      expect(messages[0]?.media?.[0]?.path).toBe(signedUrl(`sig-${i}`, `2026-12-16T1${i}%3A00%3A00Z`))
      expect(messages[0]?.media?.[0]?.imageId).toBe('file-pelican')
      expect(before.media).toHaveLength(2)
    }

    const settled = messages[0]!
    expect(mergeHydratedMessages(messages, syncRows('sig-5', '2026-12-16T15%3A00%3A00Z'))[0]?.media).toBe(settled.media)

    const liveUrl = signedUrl('sig-live', '2026-12-16T18%3A00%3A00Z')
    const viaReply = mergeIncomingReply(settled, {
      id: settled.id, conversationId: botId, accountId, text: 'Done', createdAt: 20,
      media: [{ kind: 'file', path: liveUrl, name: 'pelican-ride.html', mimeType: 'text/html' }]
    }, bot, false)
    expect(viaReply.media?.map((m) => [m.name, m.path])).toEqual([
      ['pelican-ride.html', liveUrl],
      ['chart.png', settled.media?.[1]?.path]
    ])
    expect(viaReply.media?.[0]?.imageId).toBe('file-pelican')
    expect(viaReply.media?.[1]).toBe(settled.media?.[1])

    const deltaUrl = signedUrl('sig-delta', '2026-12-16T19%3A00%3A00Z')
    const viaDelta = mergeReplyDelta(viaReply, {
      text: 'Done',
      media: [{ kind: 'file', path: deltaUrl, name: 'pelican-ride.html', mimeType: 'text/html', imageId: 'file-pelican' }]
    }, true)
    expect(viaDelta.media).toHaveLength(2)
    expect(viaDelta.media?.[0]?.path).toBe(deltaUrl)
  })

  it('collapses already-duplicated signed attachment cards on the next sync and upgrades dotfile refs', () => {
    const signedUrl = (n: number) =>
      `https://files.oaiusercontent.com/file-pelican/pelican-ride.html?se=2026-12-16T10%3A${String(n % 60).padStart(2, '0')}%3A00Z&sig=sig-${n}&sv=2024-08-04&sp=r`
    const notes: ChatMediaPart = { kind: 'file', path: 'https://files.oaiusercontent.com/file-notes/notes.md?sig=notes-1&se=1', name: 'notes.md', mimeType: 'text/markdown' }
    const duplicated: ChatMediaPart[] = [
      ...Array.from({ length: 76 }, (_, i) => ({ kind: 'file' as const, path: signedUrl(i), name: 'pelican-ride.html', mimeType: 'text/html' })),
      notes
    ]
    const existing = [chatMessage('dot_reply', { role: 'bot', text: 'Here is your file', createdAt: 10, media: duplicated })]
    const freshPath = signedUrl(77)
    const hydrated = dotHistory([{
      id: 'reply', role: 'bot', text: 'Here is your file', createdAtMs: 10,
      media: [
        { kind: 'file', path: 'dotfile://file-pelican', name: 'pelican-ride.html', imageId: 'file-pelican', mimeType: 'text/html' },
        { kind: 'file', path: freshPath, name: 'pelican-ride.html', imageId: 'file-pelican', mimeType: 'text/html' },
        notes
      ]
    }], botId, accountId)
    expect(hydrated[0]?.media).toHaveLength(2)
    const merged = mergeHydratedMessages(existing, hydrated)
    expect(merged[0]?.media?.map((m) => m.name)).toEqual(['pelican-ride.html', 'notes.md'])
    expect(merged[0]?.media?.[0]).toMatchObject({ path: freshPath, imageId: 'file-pelican', mimeType: 'text/html' })
    expect(merged[0]?.media?.[1]).toBe(notes)
  })

  it('keeps distinct files and unsigned query-param URLs as separate attachment cards', () => {
    const previous = chatMessage('reply', {
      role: 'bot',
      text: 'files',
      media: [
        { kind: 'file', path: 'https://app.hark.com/api/files/file-1?download=1', name: 'hark.md' },
        { kind: 'file', path: 'https://example.com/report.html?page=1', name: 'page-1' },
        { kind: 'file', path: 'https://example.com/download?token=file-a', name: 'token-a' },
        { kind: 'file', path: 'https://chatgpt.com/backend-api/estuary/content?id=file_a&sig=abc&expires=1', name: 'dot-a' },
        { kind: 'image', path: 'https://files.manuscdn.com/out.png', name: 'out.png', imageId: 'cue_img_1' }
      ]
    })
    const incoming = {
      id: 'reply', conversationId: botId, accountId, text: 'files', createdAt: 2,
      media: [
        { kind: 'file' as const, path: 'https://app.hark.com/api/files/file-1?download=0', name: 'hark-preview' },
        { kind: 'file' as const, path: 'https://example.com/report.html?page=2', name: 'page-2' },
        { kind: 'file' as const, path: 'https://example.com/download?token=file-b', name: 'token-b' },
        { kind: 'file' as const, path: 'https://chatgpt.com/backend-api/estuary/content?id=file_b&sig=xyz&expires=99', name: 'dot-b' },
        { kind: 'image' as const, path: 'https://files.manuscdn.com/out-2.png', name: 'out-2.png', imageId: 'cue_img_2' }
      ]
    }
    const merged = mergeIncomingReply(previous, incoming, bot, false)
    expect(merged.media?.map((m) => m.name)).toEqual([
      'hark.md', 'page-1', 'token-a', 'dot-a', 'out.png',
      'hark-preview', 'page-2', 'token-b', 'dot-b', 'out-2.png'
    ])
  })
})

describe('platform cancellation', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['Gateway refused to stop', 'Gateway refused to stop'],
    ['', '未能确认停止 Hermes 运行']
  ])('rejects an unconfirmed Hermes stop with %j', async (message, expected) => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, message })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await expect(cancelPlatformTurn(bot)).rejects.toThrow(expected)
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ accountId: bot.activeAccountId, op: 'stopRun' })
  })

  it('passes the selected session to Muse and propagates its cancellation error', async () => {
    const cancelChat = vi.fn().mockRejectedValue(new Error('Muse cancel failed'))
    vi.stubGlobal('window', { electron: { muse: { cancelChat } } })
    await expect(cancelPlatformTurn({ ...bot, platformId: 'meta-muse' })).rejects.toThrow('Muse cancel failed')
    expect(cancelChat).toHaveBeenCalledExactlyOnceWith(bot.activeAccountId, bot.activeSessionId)
  })

  it('attempts both Hark cancellations even if one rejects', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('Pause failed')).mockResolvedValueOnce({ ok: true })
    vi.stubGlobal('window', { electron: { hark: { rpc } } })
    await expect(cancelPlatformTurn({ ...bot, platformId: 'hark' })).resolves.toBeUndefined()
    expect(rpc.mock.calls.flat()).toEqual(['/messages/pause-agent', '/messages/stop-tool'].map((path) => ({
      accountId: bot.activeAccountId, op: 'call', method: 'POST', path, body: { conversationId: bot.activeSessionId }
    })))
  })

  it('ignores failed Grok, Dot, and Antigravity cancellation requests', async () => {
    const failure = new Error('Already stopped')
    const grok = vi.fn().mockRejectedValue(failure)
    const dot = vi.fn().mockRejectedValue(failure)
    const antigravity = vi.fn().mockRejectedValue(failure)
    vi.stubGlobal('window', { electron: {
      grok: { rpc: grok }, dot: { rpc: dot }, antigravity: { cancelRun: antigravity }
    } })
    await cancelPlatformTurn({ ...bot, platformId: 'grok' })
    expect(grok).not.toHaveBeenCalled()
    await expect(cancelPlatformTurn({ ...bot, platformId: 'grok', selectedAgentId: 'agent' })).resolves.toBeUndefined()
    await expect(cancelPlatformTurn({ ...bot, platformId: 'dot' })).resolves.toBeUndefined()
    await expect(cancelPlatformTurn({ ...bot, platformId: 'antigravity' })).resolves.toBeUndefined()
    expect(grok).toHaveBeenCalledExactlyOnceWith({
      accountId: bot.activeAccountId, op: 'call', method: 'InterruptGrokBotAgentRun',
      params: { agent_id: 'agent', reason: 'user_interrupt', session_id: bot.activeSessionId }
    })
    expect(dot).toHaveBeenCalledExactlyOnceWith({ accountId: bot.activeAccountId, op: 'cancelTurn' })
    expect(antigravity).toHaveBeenCalledExactlyOnceWith(bot.activeAccountId)
  })

  it('wires Orca stopRun into cancelPlatformTurn and aborts in-flight 1-1 sends on cancelGeneration', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { stopped: true } })
    vi.stubGlobal('window', { electron: { orca: { rpc, onEvent: () => () => undefined } } })
    const orcaBot = { ...bot, platformId: 'orca' as const }
    await cancelPlatformTurn(orcaBot)
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ accountId: orcaBot.activeAccountId, op: 'stopRun' })

    let seenSignal: AbortSignal | undefined
    const adapter = new OrcaAdapter()
    const sendSpy = vi.spyOn(adapter, 'sendMessage').mockImplementation(async (msg) => {
      seenSignal = msg.signal
      msg.signal?.throwIfAborted()
      return await new Promise<SendReceipt>((_resolve, reject) => {
        msg.signal?.addEventListener('abort', () => reject(new DOMException('Orca CLI command aborted', 'AbortError')), { once: true })
      })
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    const account = connected('orca')
    useBotStore.setState({
      bots: [orcaBot],
      accounts: { [account.id]: account },
      messages: {},
      typing: {}
    })
    const sending = store().sendMessage(orcaBot.id, 'stop me')
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenSignal?.aborted).toBe(false)
    await store().cancelGeneration(orcaBot.id)
    await sending
    expect(seenSignal?.aborted).toBe(true)
    expect(store().typing[orcaBot.id]).toBeUndefined()
    expect(store().messages[orcaBot.id]?.[0]).toMatchObject({ delivery: 'failed', error: '已停止 Orca 运行' })
    sendSpy.mockRestore()
  })
})

describe('section ordering', () => {
  const groups = [
    { id: 'group-a', name: 'A' },
    { id: 'group-b', name: 'B' },
    { id: 'group-c', name: 'C' }
  ]
  const ids = () => store().groups.map((g) => g.id)
  let original: typeof groups

  beforeEach(() => {
    original = store().groups
    useBotStore.setState({ groups })
  })

  afterEach(() => {
    useBotStore.setState({ groups: original })
    flushWorkspacePersistence()
  })

  it('creates a local section without adding anything to the workspace bots or group chats', () => {
    const originalBots = store().bots
    const botsBefore = [{ ...bot, groupId: 'group-a' }]
    useBotStore.setState({ bots: botsBefore })
    try {
      const id = store().addGroup('Research')
      expect(store().groups.some((g) => g.id === id && g.name === 'Research')).toBe(true)
      expect(store().bots).toBe(botsBefore)
    } finally {
      useBotStore.setState({ bots: originalBots })
    }
  })

  it('moves a section before another section', () => {
    store().reorderGroup('group-c', 'group-a')
    expect(ids()).toEqual(['group-c', 'group-a', 'group-b'])
    store().reorderGroup('group-c', 'group-b')
    expect(ids()).toEqual(['group-a', 'group-c', 'group-b'])
  })

  it('moves a section to the end with a null anchor and ignores no-ops', () => {
    const before = store().groups
    store().reorderGroup('group-a', 'group-b')
    expect(ids()).toEqual(['group-a', 'group-b', 'group-c'])
    expect(store().groups).toBe(before)

    store().reorderGroup('group-a', null)
    expect(ids()).toEqual(['group-b', 'group-c', 'group-a'])
    store().reorderGroup('group-a', 'group-a')
    store().reorderGroup('missing', 'group-b')
    expect(ids()).toEqual(['group-b', 'group-c', 'group-a'])
  })
})

describe('session navigation', () => {
  beforeEach(() => {
    usePrefsStore.getState().setLocale('en')
    useBotStore.setState({
      bots: [bot], messages: {}, accounts: {}, replyingTo: {}, typing: {}, activity: {},
      chatActionErrors: {}, museNewSessionErrors: {}, conversationEpochs: {}, hermesSessionErrors: {}, selectedBotId: bot.id
    })
    clearMuseSessionTranscripts()
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps the selected Gemini transcript when an older history load completes late', async () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'gemini' }], messages: { [bot.id]: [chatMessage('previous')] } })
    const slow = deferred<ReturnType<typeof row>[]>()
    const getHistory = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce([row('latest')])
    const deleteSession = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('window', { electron: { gemini: { getHistory, deleteSession } } })
    const first = store().switchGeminiSession(bot.id, 'old')
    await store().switchGeminiSession(bot.id, 'new')
    slow.resolve([row('stale')])
    await first
    expect(store().bots[0]?.activeSessionId).toBe('new')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['latest'])
    await store().deleteGeminiSession(bot.id, 'new')
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().messages[bot.id]).toEqual([])
  })

  it('keeps one card per Dot HTML attachment across repeated room history syncs with rotated signatures', async () => {
    const account = connected('dot')
    const dotBot = { ...bot, platformId: 'dot' as const, activeSessionId: 'room-1' }
    const signedUrl = (n: number) =>
      `https://files.oaiusercontent.com/file-1/pelican-ride.html?se=2026-12-16T1${n}%3A00%3A00Z&sig=sig-${n}&sv=2024-08-04&sp=r&sr=b`
    let revision = 0
    const rpc = vi.fn().mockImplementation(async () => ({
      ok: true,
      data: {
        roomId: 'room-1',
        messages: [{
          id: 'm-reply', roomId: 'room-1', role: 'bot', text: 'Your standalone HTML is ready',
          createdAtMs: 100,
          media: [{ kind: 'file', path: signedUrl(revision), name: 'pelican-ride.html', mimeType: 'text/html', imageId: 'file-1' }]
        }]
      }
    }))
    vi.stubGlobal('window', { electron: { dot: { rpc } } })
    useBotStore.setState({
      bots: [dotBot], accounts: { [account.id]: account }, messages: { [bot.id]: [] }, typing: {}
    })
    for (revision = 1; revision <= 4; revision += 1) {
      await store().refreshBotHistory(bot.id)
      const media = store().messages[bot.id]?.[0]?.media
      expect(media).toHaveLength(1)
      expect(media?.[0]?.path).toBe(signedUrl(revision))
    }
  })

  it('drops observer snapshots from the previous Hark session or account', () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'hark' }] })
    const history = [{ id: 'visible', role: 'assistant', content: 'fixture' }]
    store().applyHarkHistory(bot.id, bot.activeAccountId, 'old', history)
    store().applyHarkHistory(bot.id, 'other', 'initial', history)
    expect(store().messages[bot.id]).toBeUndefined()
    store().applyHarkHistory(bot.id, bot.activeAccountId, 'initial', history)
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['hark_visible'])
  })

  it('keeps the selected Hark project when an earlier snapshot arrives late', async () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'hark' }] })
    const pending = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, data: { conversationId: 'new', messages: [] } })
    vi.stubGlobal('window', { electron: { hark: { rpc } } })
    const first = store().switchHarkSession(bot.id, 'previous')
    await store().switchHarkSession(bot.id, 'new')
    pending.resolve({ ok: true, data: { conversationId: 'previous', messages: [row('stale')] } })
    await first
    expect(store().bots[0]?.activeSessionId).toBe('new')
    expect(store().messages[bot.id]).toEqual([])
  })

  it('keeps the most recently selected Hermes history when requests finish out of order', async () => {
    const first = deferred<ReturnType<typeof hermesHistoryResponse>>()
    const second = deferred<ReturnType<typeof hermesHistoryResponse>>()
    const rpc = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const firstLoad = store().switchHermesSession(bot.id, 'session-a')
    const secondLoad = store().switchHermesSession(bot.id, 'session-b')
    second.resolve(hermesHistoryResponse('message-b'))
    await secondLoad
    first.resolve(hermesHistoryResponse('message-a'))
    await firstLoad

    expect(store().bots[0]?.activeSessionId).toBe('session-b')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['message-b'])
  })

  it('restores a previously opened Muse transcript immediately when switching back', async () => {
    const account = connected('meta-muse')
    const museBot: Bot = { ...bot, platformId: 'meta-muse', activeSessionId: 'sess_voice' }
    const voiceRows = [
      { id: 'u_voice', role: 'user' as const, text: '今晚吃什么', createdAt: 1 },
      { id: 'b_voice', role: 'bot' as const, text: '', createdAt: 2, media: [{ kind: 'file' as const, path: 'workspace/messages/voice.mp3', mimeType: 'audio/mpeg' }] }
    ]
    const textLoad = deferred<typeof voiceRows>()
    const voiceReload = deferred<typeof voiceRows>()
    const loadSessionHistory = vi.fn()
      .mockResolvedValueOnce(voiceRows)
      .mockReturnValueOnce(textLoad.promise)
      .mockReturnValueOnce(voiceReload.promise)
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })
    useBotStore.setState({
      bots: [museBot],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] }
    })

    await store().switchMuseSession(bot.id, 'sess_voice')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['u_voice', 'b_voice'])

    const toText = store().switchMuseSession(bot.id, 'sess_text')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['u_voice', 'b_voice'])
    textLoad.resolve([{ id: 'u_text', role: 'user', text: '普通文字对话', createdAt: 3 }])
    await toText
    expect(store().messages[bot.id]?.map((m) => m.text)).toEqual(['普通文字对话'])

    const backToVoice = store().switchMuseSession(bot.id, 'sess_voice')
    expect(store().bots[0]?.activeSessionId).toBe('sess_voice')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['u_voice', 'b_voice'])
    expect(store().messages[bot.id]?.[1]?.media?.[0]?.path).toBe('workspace/messages/voice.mp3')
    voiceReload.resolve(voiceRows)
    await backToVoice
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['u_voice', 'b_voice'])
  })

  it('keeps the latest request when the same Muse session is selected twice', async () => {
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse' }],
      messages: { [bot.id]: [chatMessage('previous')] }
    })
    const first = deferred<ReturnType<typeof row>[]>()
    const second = deferred<ReturnType<typeof row>[]>()
    const loadSessionHistory = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    vi.stubGlobal('window', { electron: { muse: { loadSessionHistory } } })

    const firstLoad = store().switchMuseSession(bot.id, 'session-a')
    const secondLoad = store().switchMuseSession(bot.id, 'session-a')
    expect(store().isShowingPreviousTranscript(bot.id)).toBe(true)
    second.resolve([row('fresh')])
    await secondLoad
    expect(store().isShowingPreviousTranscript(bot.id)).toBe(false)
    first.resolve([row('stale')])
    await firstLoad

    expect(store().isShowingPreviousTranscript(bot.id)).toBe(false)
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['fresh'])
  })

  it.each([
    [
      'lifecycle rejection',
      () => Promise.reject(new Error("Error invoking remote method 'bothub:muse:sessions:start': Error: invalid session origin or lifecycle")),
      'invalid session origin or lifecycle',
      { kind: 'provider', raw: "Error invoking remote method 'bothub:muse:sessions:start': Error: invalid session origin or lifecycle" }
    ],
    [
      'JSON error payload',
      () => Promise.reject(new Error('Error invoking remote method \'bothub:muse:sessions:start\': Error: session.start: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}')),
      'invalid session origin or lifecycle',
      { kind: 'provider', raw: 'Error invoking remote method \'bothub:muse:sessions:start\': Error: session.start: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}' }
    ],
    ['null session id', () => Promise.resolve({ sessionId: null }), 'Muse returned no session ID', { kind: 'no-session-id' }],
    ['blank session id', () => Promise.resolve({ sessionId: '   ' }), 'Muse returned no session ID', { kind: 'no-session-id' }],
    ['missing bridge', undefined, 'Muse connection unavailable', { kind: 'unavailable' }]
  ] as const)(
    'keeps the current Muse conversation and surfaces an actionable error when session.start fails (%s) (#294)',
    async (_label, startSession, expectedReason, expectedDescriptor) => {
      const account = connected('meta-muse')
      const previous = [chatMessage('kept')]
      useBotStore.setState({
        bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: 'sess-existing' }],
        accounts: { [account.id]: account },
        messages: { [bot.id]: previous },
        conversationEpochs: { [bot.id]: 3 }
      })
      const sendMessage = vi.fn(async () => ({ messageId: 'mm_out', acceptedAt: 1, sessionId: 'sess-existing' }))
      vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)
      vi.stubGlobal('window', { electron: { muse: startSession ? { startSession } : {} } })

      await store().startNewMuseSession(bot.id)
      expect(store().bots[0]?.activeSessionId).toBe('sess-existing')
      expect(store().messages[bot.id]).toEqual(previous)
      expect(store().conversationEpochs[bot.id]).toBe(3)
      expect(store().chatActionErrors[bot.id]).toContain(expectedReason)
      expect(store().chatActionErrors[bot.id]).toContain('Your current chat is still open.')
      expect(store().museNewSessionErrors[bot.id]).toEqual(expectedDescriptor)

      await store().sendMessage(bot.id, '几点了')
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-existing' }))
      expect(store().bots[0]?.activeSessionId).toBe('sess-existing')
    }
  )

  it('still lets an implicit first send on an unallocated Muse bot allocate its session from ACK (#255)', async () => {
    const account = connected('meta-muse')
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] }
    })
    const sendMessage = vi.fn(async (msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      msg.onAccepted?.('allocated-by-stream')
      return { messageId: 'mm_out', acceptedAt: 1, sessionId: 'allocated-by-stream' }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    await store().sendMessage(bot.id, '几点了')
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: undefined }))
    expect(store().bots[0]?.activeSessionId).toBe('allocated-by-stream')
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('does not bump the draft epoch or strand queued follow-ups when startNewMuseSession fails (#294 / #262)', async () => {
    const { evaluateBotOutboxTargetMatch } = await import('@/services/outboxDispatcher')
    const account = connected('meta-muse')
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] },
      conversationEpochs: { [bot.id]: 7 }
    })
    vi.stubGlobal('window', {
      electron: { muse: { startSession: vi.fn().mockRejectedValue(new Error('invalid session origin or lifecycle')) } }
    })

    await store().startNewMuseSession(bot.id)
    expect(store().conversationEpochs[bot.id]).toBe(7)
    const match = evaluateBotOutboxTargetMatch(
      { kind: 'bot', botId: bot.id, accountId: account.id },
      store().bots[0],
      store().getConversationEpoch(bot.id),
      7
    )
    expect(match.ok).toBe(true)
  })

  it('ignores a stale session.start failure after switching sessions and keeps in-flight ACK binding on failure (#294)', async () => {
    const account = connected('meta-muse')
    const slowStart = deferred<{ sessionId: string | null }>()
    const startSession = vi.fn()
      .mockReturnValueOnce(slowStart.promise)
      .mockRejectedValueOnce(new Error('invalid session origin or lifecycle'))
    const loadSessionHistory = vi.fn().mockResolvedValue([row('fresh')])
    vi.stubGlobal('window', { electron: { muse: { startSession, loadSessionHistory } } })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] }
    })
    const sendMessage = vi.fn(async (msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      msg.onAccepted?.('bound-after-failed-new-chat')
      return { messageId: 'mm_out', acceptedAt: 1, sessionId: 'bound-after-failed-new-chat' }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const staleNewChat = store().startNewMuseSession(bot.id)
    await store().switchMuseSession(bot.id, 'session-b')
    slowStart.reject(new Error('invalid session origin or lifecycle'))
    await staleNewChat
    expect(store().bots[0]?.activeSessionId).toBe('session-b')
    expect(store().chatActionErrors[bot.id]).toBeUndefined()

    useBotStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === bot.id ? { ...b, activeSessionId: undefined } : b)) }))
    const sending = store().sendMessage(bot.id, 'second')
    await store().startNewMuseSession(bot.id)
    await sending
    expect(store().bots[0]?.activeSessionId).toBe('bound-after-failed-new-chat')
    expect(store().chatActionErrors[bot.id]).toContain('invalid session origin or lifecycle')
  })

  it('deduplicates overlapping startNewMuseSession calls so two rejections preserve the original draft ACK binding (#294 review)', async () => {
    const account = connected('meta-muse')
    const pendingStart = deferred<{ sessionId: string | null }>()
    const startSession = vi.fn().mockReturnValue(pendingStart.promise)
    vi.stubGlobal('window', { electron: { muse: { startSession } } })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] }
    })
    const sendMessage = vi.fn(async (msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      msg.onAccepted?.('draft-ack-session')
      return { messageId: 'mm_out', acceptedAt: 1, sessionId: 'draft-ack-session' }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const sending = store().sendMessage(bot.id, 'first')
    const first = store().startNewMuseSession(bot.id)
    const second = store().startNewMuseSession(bot.id)
    expect(startSession).toHaveBeenCalledTimes(1)

    pendingStart.reject(new Error('invalid session origin or lifecycle'))
    await Promise.all([first, second])
    await sending
    expect(store().bots[0]?.activeSessionId).toBe('draft-ack-session')

    startSession.mockResolvedValueOnce({ sessionId: 'fresh-after-retry' })
    await store().startNewMuseSession(bot.id)
    expect(startSession).toHaveBeenCalledTimes(2)
    expect(store().bots[0]?.activeSessionId).toBe('fresh-after-retry')
  })

  it('clears the Muse new-chat banner on signOutAccount and ignores a pending session.start disposed mid-flight (#294 review)', async () => {
    const account = connected('meta-muse')
    const pendingStart = deferred<{ sessionId: string | null }>()
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error('invalid session origin or lifecycle'))
      .mockReturnValueOnce(pendingStart.promise)
      .mockReturnValueOnce(pendingStart.promise)
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(undefined)
    vi.stubGlobal('window', {
      electron: { muse: { startSession, signOut: vi.fn().mockResolvedValue(undefined), setProxy: vi.fn().mockResolvedValue({ mode: 'direct', hasPassword: false }) } }
    })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: 'sess-existing' }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [chatMessage('kept')] }
    })

    // Repro A: visible Retry banner is cleared on sign-out.
    await store().startNewMuseSession(bot.id)
    expect(store().museNewSessionErrors[bot.id]).toBeDefined()
    await store().signOutAccount(account.id)
    expect(store().museNewSessionErrors[bot.id]).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()

    // Repro B: late rejection (and late resolve) from a disposed account is ignored.
    useBotStore.setState((s) => ({ accounts: { ...s.accounts, [account.id]: { ...account, status: 'online' } } }))
    const rejectedFlight = store().startNewMuseSession(bot.id)
    await store().signOutAccount(account.id)
    pendingStart.reject(new Error('Muse account disposed'))
    await rejectedFlight
    expect(store().museNewSessionErrors[bot.id]).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
    expect(store().bots[0]?.activeSessionId).toBe('sess-existing')
  })

  it('re-localizes client-side Muse new-session failure reasons when the locale changes (#294 review)', async () => {
    const account = connected('meta-muse')
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: 'sess-existing' }],
      accounts: { [account.id]: account },
      messages: { [bot.id]: [chatMessage('kept')] }
    })
    vi.stubGlobal('window', { electron: { muse: { startSession: async () => ({ sessionId: null }) } } })
    usePrefsStore.getState().setLocale('en')
    await store().startNewMuseSession(bot.id)

    const descriptor = store().museNewSessionErrors[bot.id]!
    usePrefsStore.getState().setLocale('zh')
    expect(formatMuseNewSessionError(descriptor)).toContain('Muse 未返回会话 ID')
    expect(formatMuseNewSessionError(descriptor)).toContain('无法新建会话')
    usePrefsStore.getState().setLocale('ja')
    expect(formatMuseNewSessionError(descriptor)).toContain('Muse からセッション ID が返されませんでした')
    expect(formatMuseNewSessionError(descriptor)).toContain('新しい会話を開始できませんでした')
  })

  it('starts a fresh New chat attempt after switching session or account during a slow session.start (#294 review)', async () => {
    const accA = connected('meta-muse', 'acc_a')
    const accB = connected('meta-muse', 'acc_b')
    const museBot: Bot = {
      ...bot, platformId: 'meta-muse', accountIds: ['acc_a', 'acc_b'], activeAccountId: 'acc_a', activeSessionId: 'sess_a1'
    }
    const slowFirstA = deferred<{ sessionId: string | null }>()
    const slowSecondA = deferred<{ sessionId: string | null }>()
    const liveBStart = deferred<{ sessionId: string | null }>()
    const startSession = vi.fn()
      .mockReturnValueOnce(slowFirstA.promise)
      .mockResolvedValueOnce({ sessionId: 'sess_a_fresh' })
      .mockReturnValueOnce(slowSecondA.promise)
      .mockReturnValueOnce(liveBStart.promise)
    vi.stubGlobal('window', {
      electron: { muse: { startSession, loadSessionHistory: vi.fn().mockResolvedValue([]) } }
    })
    useBotStore.setState({
      bots: [museBot],
      accounts: { acc_a: accA, acc_b: accB },
      messages: { [bot.id]: [chatMessage('kept', { accountId: 'acc_a' })] }
    })

    try {
      // Switching sessions invalidates the slow attempt so a new click runs immediately.
      const staleSessionAttempt = store().startNewMuseSession(bot.id)
      await store().switchMuseSession(bot.id, 'sess_a2')
      const freshSessionAttempt = store().startNewMuseSession(bot.id)
      expect(startSession).toHaveBeenCalledTimes(2)
      await freshSessionAttempt
      expect(store().bots[0]?.activeSessionId).toBe('sess_a_fresh')
      slowFirstA.resolve({ sessionId: 'sess_a_stale' })
      await staleSessionAttempt
      expect(store().bots[0]?.activeSessionId).toBe('sess_a_fresh')

      // Switching accounts starts a fresh attempt on acc_b; a stale acc_a completion must not evict it.
      const staleAccountAttempt = store().startNewMuseSession(bot.id)
      store().setActiveAccount(bot.id, 'acc_b')
      const liveB = store().startNewMuseSession(bot.id)
      expect(startSession.mock.calls.map(([id]) => id)).toEqual(['acc_a', 'acc_a', 'acc_a', 'acc_b'])
      slowSecondA.resolve({ sessionId: 'sess_stale_from_a' })
      await staleAccountAttempt

      // liveB is still pending: clicking again must deduplicate onto liveB rather than starting a second acc_b call.
      const dedupedB = store().startNewMuseSession(bot.id)
      expect(dedupedB).toBe(liveB)
      expect(startSession).toHaveBeenCalledTimes(4)
      liveBStart.resolve({ sessionId: 'sess_b_new' })
      await Promise.all([liveB, dedupedB])
      expect(store().bots[0]?.activeAccountId).toBe('acc_b')
      expect(store().bots[0]?.activeSessionId).toBe('sess_b_new')
    } finally {
      slowFirstA.resolve({ sessionId: 'cleanup' })
      slowSecondA.resolve({ sessionId: 'cleanup' })
      liveBStart.resolve({ sessionId: 'cleanup' })
      await Promise.resolve()
    }
  })

  it('preserves an active acc_a draft send ACK when inactive secondary acc_b signs out (#294 review)', async () => {
    const accA = connected('meta-muse', 'acc_a')
    const accB = connected('meta-muse', 'acc_b')
    const museBot: Bot = {
      ...bot, platformId: 'meta-muse', accountIds: ['acc_a', 'acc_b'], activeAccountId: 'acc_a', activeSessionId: undefined
    }
    const pendingAck = deferred<SendReceipt>()
    let capturedMsg!: Parameters<PlatformAdapter['sendMessage']>[0]
    const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      capturedMsg = msg
      return pendingAck.promise
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)
    vi.stubGlobal('window', {
      electron: {
        muse: {
          signOut: vi.fn().mockResolvedValue(undefined),
          setProxy: vi.fn().mockResolvedValue({ mode: 'direct', hasPassword: false }),
          startSession: vi.fn().mockRejectedValue(new Error('invalid session origin or lifecycle'))
        }
      }
    })
    useBotStore.setState({
      bots: [museBot],
      accounts: { acc_a: accA, acc_b: accB },
      messages: { [bot.id]: [] }
    })

    const sending = store().sendMessage(bot.id, 'hello from acc_a draft')
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
    await store().startNewMuseSession(bot.id)
    expect(store().museNewSessionErrors[bot.id]).toBeDefined()

    await store().signOutAccount('acc_b')
    capturedMsg.onAccepted?.('acc_a_allocated')
    pendingAck.resolve({ messageId: 'mm_a', acceptedAt: 1, sessionId: 'acc_a_allocated' })
    await sending

    expect(store().bots[0]?.activeSessionId).toBe('acc_a_allocated')
    expect(store().accounts.acc_b?.status).toBe('offline')
    expect(store().accounts.acc_a?.status).toBe('online')
  })


  it('collapses a truncated local Muse reply into the fuller hydrated reply from the same turn (#255)', () => {
    const now = Date.now()
    const userLocal = chatMessage('msg_1', { text: '几点了', createdAt: now, delivery: 'sent' })
    const partialLocal = chatMessage('muse_stream_local', { role: 'bot', text: '11', createdAt: now + 3000 })
    const hydrated = museHistory([
      { id: 'muse_user_u1', role: 'user', text: '几点了', createdAt: now },
      { id: 'muse_native_a1', role: 'bot', text: '11点51，爸爸 🥰', createdAt: now + 1000 }
    ], bot.id, bot.activeAccountId)
    const merged = mergeHydratedMessages([userLocal, partialLocal], hydrated, [userLocal, partialLocal])
    expect(merged.filter((m) => m.role === 'bot').map((m) => [m.id, m.text])).toEqual([
      ['muse_native_a1', '11点51，爸爸 🥰']
    ])
  })

  it('pairs live Muse image uploads one-to-one even for repeated filenames and empty captions', () => {
    const now = Date.now()
    const local = [0, 1].map(i => chatMessage('msg_' + i, {
      text: '', createdAt: now + i * 5000, delivery: 'accepted',
      attachments: [{ id: String(i), name: 'photo.png', mimeType: 'image/png', dataBase64: 'AAAA', size: 3 }]
    }))
    const history = [0, 1].map(i => chatMessage('muse_user_' + i, {
      text: '', createdAt: now + i * 5000 + 100,
      media: [{ kind: 'image', path: 'workspace/' + i + '/photo.png' }]
    }))
    const first = mergeHydratedMessages(local, history, [])
    expect(first).toMatchObject(local.map((m, i) => ({ id: m.id, media: history[i]!.media, attachments: m.attachments })))
    expect(mergeHydratedMessages(first, history)).toHaveLength(2)
    const persisted = { ...local[0]!, attachments: [{ ...local[0]!.attachments![0]!, dataBase64: undefined }] }
    expect(mergeHydratedMessages([persisted], history.slice(0, 1))).toMatchObject([
      { text: '', media: history[0]!.media }
    ])
    const unrelated = chatMessage('muse_user_other', {
      text: '', createdAt: now, media: [{ kind: 'image', path: 'workspace/other.png' }]
    })
    expect(mergeHydratedMessages([persisted], [unrelated], [])).toHaveLength(2)
  })

  it('retains an image-only upload across repeated Muse filename echoes', () => {
    const now = Date.now()
    const attachments = [{ id: 'img', name: 'photo.png', mimeType: 'image/png', dataBase64: 'AAAA', size: 3 }]
    const local = chatMessage('msg_upload', { text: '', attachments, createdAt: now, delivery: 'sent' })
    const history = [chatMessage('muse_user_echo', { text: '[photo.png]', createdAt: now + 3000 })]
    const first = mergeHydratedMessages([local], history)
    expect(first).toMatchObject([{ id: 'muse_user_echo', text: '', attachments }])
    expect(mergeHydratedMessages(first, history)).toMatchObject([{ text: '', attachments }])
  })

  it('does not collapse a fallback Muse prefix bubble across different user turns (#255 review)', () => {
    const now = Date.now()
    const u1 = chatMessage('msg_1', { text: 'Thanks', createdAt: now, delivery: 'sent' })
    const b1 = chatMessage('muse_stream_turn1', { role: 'bot', text: 'OK', createdAt: now + 1000 })
    const u2 = chatMessage('msg_2', { text: 'Give me plan B', createdAt: now + 2000, delivery: 'sent' })
    const hydrated = museHistory([
      { id: 'muse_user_u1', role: 'user', text: 'Thanks', createdAt: now },
      { id: 'muse_user_u2', role: 'user', text: 'Give me plan B', createdAt: now + 2000 },
      { id: 'muse_native_a2', role: 'bot', text: 'OK, here is plan B', createdAt: now + 3000 }
    ], bot.id, bot.activeAccountId)
    const merged = mergeHydratedMessages([u1, b1, u2], hydrated, [u1, b1, u2])
    expect(merged.filter((m) => m.role === 'bot').map((m) => [m.id, m.text])).toEqual([
      ['muse_stream_turn1', 'OK'],
      ['muse_native_a2', 'OK, here is plan B']
    ])
  })

  it('prefers fuller hydrated Muse text over a truncated live bubble with the same ID (#255)', () => {
    const now = Date.now()
    const userLocal = chatMessage('msg_1', { text: '几点了', createdAt: now, delivery: 'sending' })
    const truncatedLive = chatMessage('muse_native_a1', { role: 'bot', text: '11', createdAt: now + 2000 })
    const hydrated = museHistory([
      { id: 'muse_user_u1', role: 'user', text: '几点了', createdAt: now },
      { id: 'muse_native_a1', role: 'bot', text: '11点51，爸爸 🥰', createdAt: now + 1000 }
    ], bot.id, bot.activeAccountId)
    const merged = mergeHydratedMessages([userLocal, truncatedLive], hydrated, [userLocal])
    expect(merged.filter((m) => m.role === 'bot').map((m) => [m.id, m.text])).toEqual([
      ['muse_native_a1', '11点51，爸爸 🥰']
    ])
  })

  it('does not shrink a completed Muse reply when a stale partial prefix arrives (#255)', () => {
    const previous = chatMessage('muse_native_a1', { role: 'bot', text: '11点51，爸爸 🥰', createdAt: 10 })
    const merged = mergeIncomingReply(previous, {
      id: 'muse_native_a1', conversationId: bot.id, accountId: bot.activeAccountId, text: '11', createdAt: 20
    }, bot, false)
    expect(merged.text).toBe('11点51，爸爸 🥰')
  })

  it('binds an ACK-allocated Muse sessionId immediately even if the turn later fails or is stopped (#255 review)', async () => {
    const account = connected('meta-muse')
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account }
    })
    const sendMessage = vi.fn(async (msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      msg.onAccepted?.('allocated-at-ack')
      throw new Error('gateway dropped mid-reply')
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    await store().sendMessage(bot.id, '几点了')
    expect(store().bots[0]?.activeSessionId).toBe('allocated-at-ack')
  })

  it('binds a rotated Muse sessionId on acceptance before stream deltas arrive (#255 review)', async () => {
    const account = connected('meta-muse')
    const pending = deferred<SendReceipt>()
    let sessionAtDelta: string | undefined
    const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      msg.onAccepted?.('fresh_sess')
      sessionAtDelta = store().bots[0]?.activeSessionId
      store().receiveMessage({
        id: 'muse_native_a1', conversationId: bot.id, accountId: account.id,
        sessionId: 'fresh_sess', text: '11点51，爸爸 🥰', createdAt: Date.now()
      })
      return pending.promise
    })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: 'stale_sess' }],
      accounts: { [account.id]: account }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const sending = store().sendMessage(bot.id, '几点了')
    await vi.waitFor(() => expect(sessionAtDelta).toBeDefined())
    expect(sessionAtDelta).toBe('fresh_sess')
    pending.resolve({ messageId: 'mm_out', acceptedAt: 1, sessionId: 'fresh_sess' })
    await sending
    expect(store().bots[0]?.activeSessionId).toBe('fresh_sess')
    expect(store().messages[bot.id]?.some((m) => m.id === 'muse_native_a1' && m.text === '11点51，爸爸 🥰')).toBe(true)
  })

  it.each([undefined, 'stale_sess'])(
    'binds only the newest send session on rapid double-send ACKs (initial: %s) (#255 review)',
    async (initialSessionId) => {
      const account = connected('meta-muse')
      const calls: Array<{ msg: Parameters<PlatformAdapter['sendMessage']>[0]; done: ReturnType<typeof deferred<SendReceipt>> }> = []
      const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
        const done = deferred<SendReceipt>()
        calls.push({ msg, done })
        return done.promise
      })
      useBotStore.setState({
        bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: initialSessionId }],
        accounts: { [account.id]: account }
      })
      vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

      const first = store().sendMessage(bot.id, 'first')
      const second = store().sendMessage(bot.id, 'second')
      await vi.waitFor(() => expect(calls).toHaveLength(2))

      calls[0]!.msg.onAccepted?.('sess_1')
      expect(store().bots[0]?.activeSessionId).toBe(initialSessionId)

      calls[1]!.msg.onAccepted?.('sess_2')
      expect(store().bots[0]?.activeSessionId).toBe('sess_2')
      expect(getEventBot(store().bots, account.id, bot.id, 'sess_1')).toBeUndefined()
      store().receiveMessage({
        id: 'muse_native_a2', conversationId: bot.id, accountId: account.id,
        sessionId: 'sess_2', text: 'Second reply', createdAt: Date.now()
      })
      calls[0]!.done.reject(new Error('Muse turn superseded'))
      calls[1]!.done.resolve({ messageId: 'mm_2', acceptedAt: 2, sessionId: 'sess_2' })
      await Promise.all([first, second])
      expect(store().bots[0]?.activeSessionId).toBe('sess_2')
      expect(store().messages[bot.id]?.some((m) => m.id === 'muse_native_a2')).toBe(true)
    }
  )

  it('ignores an older send ACK arriving after the newer send ACK (#255 review)', async () => {
    const account = connected('meta-muse')
    const calls: Array<{ msg: Parameters<PlatformAdapter['sendMessage']>[0]; done: ReturnType<typeof deferred<SendReceipt>> }> = []
    const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      const done = deferred<SendReceipt>()
      calls.push({ msg, done })
      return done.promise
    })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const first = store().sendMessage(bot.id, 'first')
    const second = store().sendMessage(bot.id, 'second')
    await vi.waitFor(() => expect(calls).toHaveLength(2))

    calls[1]!.msg.onAccepted?.('sess_2')
    expect(store().bots[0]?.activeSessionId).toBe('sess_2')
    calls[0]!.msg.onAccepted?.('sess_1')
    expect(store().bots[0]?.activeSessionId).toBe('sess_2')
    expect(getEventBot(store().bots, account.id, bot.id, 'sess_1')).toBeUndefined()

    calls[0]!.done.reject(new Error('Muse turn superseded'))
    calls[1]!.done.resolve({ messageId: 'mm_2', acceptedAt: 2, sessionId: 'sess_2' })
    await Promise.all([first, second])
    expect(store().bots[0]?.activeSessionId).toBe('sess_2')
  })

  it('rejects a stopped draft send late ACK and binds the immediate resend session (#255 review)', async () => {
    const account = connected('meta-muse')
    const calls: Array<{ msg: Parameters<PlatformAdapter['sendMessage']>[0]; done: ReturnType<typeof deferred<SendReceipt>> }> = []
    const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      const done = deferred<SendReceipt>()
      calls.push({ msg, done })
      return done.promise
    })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse', activeSessionId: undefined }],
      accounts: { [account.id]: account }
    })
    vi.stubGlobal('window', { electron: { muse: { cancelChat: vi.fn().mockResolvedValue({ ok: true }) } } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const first = store().sendMessage(bot.id, 'first')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    await store().cancelGeneration(bot.id)
    const second = store().sendMessage(bot.id, 'resend')
    await vi.waitFor(() => expect(calls).toHaveLength(2))

    calls[0]!.msg.onAccepted?.('sess_stopped')
    expect(store().bots[0]?.activeSessionId).toBeUndefined()

    calls[1]!.msg.onAccepted?.('sess_resend')
    expect(store().bots[0]?.activeSessionId).toBe('sess_resend')
    calls[0]!.done.reject(new Error('Muse turn superseded'))
    calls[1]!.done.resolve({ messageId: 'mm_2', acceptedAt: 2, sessionId: 'sess_resend' })
    await Promise.all([first, second])
    expect(store().bots[0]?.activeSessionId).toBe('sess_resend')
  })

  it('lets parallel sends to two different bots bind their sessions independently (#255 review)', async () => {
    const accountA = connected('meta-muse', 'acc_a')
    const accountB = connected('meta-muse', 'acc_b')
    const botA: Bot = { ...bot, id: 'bot_a', platformId: 'meta-muse', accountIds: ['acc_a'], activeAccountId: 'acc_a', activeSessionId: undefined }
    const botB: Bot = { ...bot, id: 'bot_b', platformId: 'meta-muse', accountIds: ['acc_b'], activeAccountId: 'acc_b', activeSessionId: undefined }
    const calls = new Map<string, { msg: Parameters<PlatformAdapter['sendMessage']>[0]; done: ReturnType<typeof deferred<SendReceipt>> }>()
    const sendMessage = vi.fn((msg: Parameters<PlatformAdapter['sendMessage']>[0]) => {
      const done = deferred<SendReceipt>()
      calls.set(msg.conversationId, { msg, done })
      return done.promise
    })
    useBotStore.setState({
      bots: [botA, botB],
      accounts: { acc_a: accountA, acc_b: accountB }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({ sendMessage } as unknown as PlatformAdapter)

    const sendA = store().sendMessage('bot_a', 'hello A')
    const sendB = store().sendMessage('bot_b', 'hello B')
    await vi.waitFor(() => expect(calls.size).toBe(2))

    calls.get('bot_a')!.msg.onAccepted?.('sess_a')
    calls.get('bot_b')!.msg.onAccepted?.('sess_b')
    expect(store().bots.find((b) => b.id === 'bot_a')?.activeSessionId).toBe('sess_a')
    expect(store().bots.find((b) => b.id === 'bot_b')?.activeSessionId).toBe('sess_b')

    calls.get('bot_a')!.done.resolve({ messageId: 'mm_a', acceptedAt: 1, sessionId: 'sess_a' })
    calls.get('bot_b')!.done.resolve({ messageId: 'mm_b', acceptedAt: 1, sessionId: 'sess_b' })
    await Promise.all([sendA, sendB])
  })

  it('clears a pending quote, active typing and busy activity when switching sessions within one bot', async () => {
    const account = { ...connected('meta-muse'), status: 'busy' as const }
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'meta-muse' }], accounts: { [account.id]: account },
      messages: { [bot.id]: [chatMessage('kept')] },
      typing: { [bot.id]: true },
      activity: { [account.id]: { code: 'work', text: 'Working', busy: true, emoji: null } }
    })
    store().setReplyTarget(bot.id, { messageId: 'kept', entryId: 'kept', quote: 'old quote', role: 'user' })
    vi.stubGlobal('window', { electron: { muse: { startSession: async () => ({ sessionId: 'new' }) } } })
    await store().startNewMuseSession(bot.id)

    expect(store().bots[0]?.activeSessionId).toBe('new')
    expect(store().messages[bot.id]).toEqual([])
    expect(store().replyingTo[bot.id]).toBeUndefined()
    expect(store().typing[bot.id]).toBeUndefined()
    expect(store().activity[account.id]).toBeUndefined()
    expect(store().accounts[account.id]?.status).toBe('online')
  })

  it.each(['meta-muse', 'hermes', 'antigravity'] as const)(
    'merges %s history with messages sent and streamed during a history load',
    async (platformId) => {
      const history = deferred<unknown>()
      const account = connected(platformId)
      useBotStore.setState({
        bots: [{ ...bot, platformId }], accounts: { [account.id]: account },
        messages: { [bot.id]: [chatMessage('old transcript')] }
      })
      vi.spyOn(adapterRegistry, 'get').mockReturnValue({
        sendMessage: async () => ({ acceptedAt: 10, messageId: 'sent', sessionId: 'selected' })
      } as unknown as PlatformAdapter)
      vi.stubGlobal('window', { electron: {
        muse: { loadSessionHistory: () => history.promise },
        hermes: { rpc: () => history.promise },
        antigravity: { rpc: () => history.promise }
      } })
      const load = platformId === 'meta-muse' ? store().switchMuseSession
        : platformId === 'hermes' ? store().switchHermesSession : store().switchAntigravitySession
      const loading = load(bot.id, 'selected')
      const now = Date.now()
      await store().sendMessage(bot.id, 'repeat')
      await store().sendMessage(bot.id, 'repeat')
      store().applyMessageDelta('streaming', bot.id, account.id, 'current streaming text')
      store().applyMessageDelta('local-answer', bot.id, account.id, 'final snapshot with a different ID')
      const rows = [
        { ...row('history'), createdAt: now - 1000 },
        { ...row('stored-user'), text: 'repeat', createdAt: now },
        { ...row('streaming'), role: platformId === 'meta-muse' ? 'bot' : 'assistant', text: 'stale', createdAt: now },
        { ...row('remote-answer'), role: platformId === 'meta-muse' ? 'bot' : 'assistant', text: 'final snapshot with a different ID', createdAt: now },
        { ...row('later-history'), createdAt: now + 20_000 }
      ]
      history.resolve(platformId === 'meta-muse' ? rows
        : { ok: true, data: platformId === 'hermes' ? rows : { messages: rows } })
      await loading
      const messages = store().messages[bot.id] ?? []
      expect(messages.map((message) => message.text)).toEqual([
        'history', 'repeat', 'repeat', 'current streaming text', 'final snapshot with a different ID', 'later-history'
      ])
      expect(messages.filter((message) => message.id === 'streaming')).toHaveLength(1)
      expect(messages.filter((message) => message.id === 'local-answer')).toHaveLength(1)
      expect(messages.filter((message) => message.text === 'repeat').map((message) => message.delivery)).toEqual(['sent', 'sent'])
    }
  )

  it('does not let a Cue history request block or replace history for a different agent', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    const latest = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(latest.promise)
    const account = connected('cue')
    useBotStore.setState({ bots: [{ ...bot, platformId: 'cue', selectedAgentId: 'a', activeSessionId: undefined }], accounts: { [account.id]: account } })
    vi.stubGlobal('window', { electron: { cue: { rpc } } })
    const pending = store().hydrateCueBotHistory(bot.id)
    store().setSelectedAgent(bot.id, 'b')
    store().setSelectedAgent(bot.id, 'a')
    const response = (sessionId: string) => ({ ok: true, data: {
      sessionId, messages: [{ id: sessionId, text: sessionId, role: 'bot', createdAtMs: 1 }]
    } })
    latest.resolve(response('new-a'))
    await latest.promise
    second.resolve(response('old-b'))
    first.resolve(response('old-a'))
    await pending
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(store().bots[0]?.activeSessionId).toBe('new-a')
    expect(store().messages[bot.id]?.map((message) => message.id)).toEqual(['new-a'])
  })

  it('hydrates Orca Home history without duplicating turns already sent from BotArk', async () => {
    const account = connected('orca')
    const history = {
      ok: true,
      data: {
        sessionId: 'chat-home',
        messages: [
          { id: 'orca_h_a_0', role: 'user', text: 'hello' },
          { id: 'orca_h_b_0', role: 'assistant', text: 'Hi there.' },
          { id: 'orca_h_c_0', role: 'assistant', text: 'Latest from Orca app.' }
        ]
      }
    }
    const rpc = vi.fn().mockResolvedValue(history)
    vi.stubGlobal('window', { electron: { orca: { rpc } } })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'orca', activeSessionId: 'stale-automation-thread' }],
      accounts: { [account.id]: account },
      messages: {
        [bot.id]: [
          chatMessage('msg_local', { text: 'hello', createdAt: 10, delivery: 'sent' }),
          chatMessage('orcam_local', { role: 'bot', text: 'Hi there.', createdAt: 20 })
        ]
      }
    })
    expect(await store().hydrateOrcaBotHistory(bot.id)).toBe(3)
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ accountId: account.id, op: 'getHistory' })
    expect(store().bots[0]?.activeSessionId).toBe('chat-home')
    expect(store().messages[bot.id]?.map((m) => m.text)).toEqual([
      'hello', 'Hi there.', 'Latest from Orca app.'
    ])
    const firstIds = store().messages[bot.id]?.map((m) => m.id)
    const firstTimes = store().messages[bot.id]?.map((m) => m.createdAt)
    // Re-hydration (poll/focus) is a no-op: same ids, same timestamps.
    expect(await store().hydrateOrcaBotHistory(bot.id)).toBe(3)
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(firstIds)
    expect(store().messages[bot.id]?.map((m) => m.createdAt)).toEqual(firstTimes)
    // Real local send times are adopted instead of re-anchoring to hydration time.
    expect(firstTimes?.slice(0, 2)).toEqual([10, 20])
  })

  it('adopts Orca hydrated replies over premature no-reply flags and survives sliding windows', async () => {
    const account = connected('orca')
    const sessionId = 'chat-home'
    const windowIds = (rows: Array<{ role: 'user' | 'assistant'; text: string }>) => {
      const counts = new Map<string, number>()
      return rows.map((r) => {
        const hash = orcaHistoryHash(sessionId, r.role, r.text)
        const n = counts.get(hash) ?? 0
        counts.set(hash, n + 1)
        return { id: `orca_h_${hash}_${n}`, role: r.role, text: r.text }
      })
    }
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          sessionId,
          messages: windowIds([
            { role: 'user', text: 'ok' },
            { role: 'assistant', text: 'Sure.' },
            { role: 'user', text: 'ok' },
            { role: 'assistant', text: 'Sure.' }
          ])
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          sessionId,
          messages: windowIds([
            { role: 'assistant', text: 'Sure.' },
            { role: 'user', text: 'ok' },
            { role: 'assistant', text: 'Sure.' }
          ])
        }
      })
    vi.stubGlobal('window', { electron: { orca: { rpc } } })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'orca', activeSessionId: sessionId }],
      accounts: { [account.id]: account },
      messages: {
        [bot.id]: [
          chatMessage('msg_1', { text: 'ok', createdAt: 100, delivery: 'sent' }),
          chatMessage('orcam_1', { role: 'bot', text: 'Sure.', createdAt: 200 }),
          chatMessage('msg_2', { text: 'ok', createdAt: 300, delivery: 'no-reply', error: 'No reply' }),
          chatMessage('orcam_2', { role: 'bot', text: 'Sure.', createdAt: 400 })
        ]
      }
    })
    await store().hydrateOrcaBotHistory(bot.id)
    expect(store().messages[bot.id]).toHaveLength(4)
    expect(store().messages[bot.id]?.map((m) => m.createdAt)).toEqual([100, 200, 300, 400])
    expect(store().messages[bot.id]?.[2]).toMatchObject({ role: 'user', delivery: 'sent', error: undefined })

    await store().hydrateOrcaBotHistory(bot.id)
    expect(store().messages[bot.id]).toHaveLength(4)
    expect(new Set(store().messages[bot.id]?.map((m) => m.id)).size).toBe(4)
  })

  it('rejects a Hark snapshot that identifies a different session', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'unrequested', messages: [] } })
    const messages = [chatMessage('kept')]
    useBotStore.setState({ bots: [{ ...bot, platformId: 'hark' }], messages: { [bot.id]: messages } })
    vi.stubGlobal('window', { electron: { hark: { rpc } } })
    await expect(store().switchHarkSession(bot.id, 'asked')).rejects.toThrow('Hark returned a different conversation')
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().messages[bot.id]).toBe(messages)
  })

  it('keeps a Hark project selection in flight when the account reconnects', async () => {
    const account = connected('hark')
    const project = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(project.promise)
      .mockResolvedValue({ ok: true, data: { conversationId: 'incorrect-refresh', messages: [] } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      connect: async () => 'online'
    } as unknown as PlatformAdapter)
    vi.stubGlobal('window', { electron: { hark: { rpc } } })
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'hark', activeSessionId: undefined }], accounts: { [account.id]: account }
    })
    const switching = store().switchHarkSession(bot.id, 'project')
    await store().connectAccount(account.id)
    project.resolve({ ok: true, data: { conversationId: 'project', messages: [] } })
    await switching
    expect(rpc).toHaveBeenCalledOnce()
    expect(store().bots[0]?.activeSessionId).toBe('project')
  })

  it('does not repopulate a fresh Antigravity chat with history from the previous session', async () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'antigravity' }] })
    const pending = deferred<{ ok: boolean; data: { messages: ReturnType<typeof row>[] } }>()
    vi.stubGlobal('window', { electron: { antigravity: { rpc: () => pending.promise } } })

    const loading = store().switchAntigravitySession(bot.id, 'previous')
    store().startNewAntigravitySession(bot.id)
    pending.resolve({ ok: true, data: { messages: [row('previous-message')] } })
    await loading

    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().messages[bot.id]).toEqual([])
  })

  it('does not let a pending Hermes creation undo a subsequent history selection', async () => {
    const pending = deferred<{ ok: boolean; data: { id: string } }>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(hermesHistoryResponse('kept'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const creating = store().startNewHermesSession(bot.id)
    await store().switchHermesSession(bot.id, 'existing')
    pending.resolve({ ok: true, data: { id: 'new' } })
    await creating

    expect(store().bots[0]?.activeSessionId).toBe('existing')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['kept'])
  })

  it('ignores history from before an account switch, even after switching back', async () => {
    const pending = deferred<ReturnType<typeof hermesHistoryResponse>>()
    vi.stubGlobal('window', { electron: { hermes: { rpc: () => pending.promise } } })

    const loading = store().switchHermesSession(bot.id, 'session-a')
    store().setActiveAccount(bot.id, 'account-b')
    store().setActiveAccount(bot.id, 'account-a')
    pending.resolve(hermesHistoryResponse('stale'))
    await loading

    expect(store().messages[bot.id]).toBeUndefined()
  })

  it('ignores a Grok transcript from the first visit after returning to the same agent', async () => {
    useBotStore.setState({ bots: [{ ...bot, platformId: 'grok', selectedAgentId: 'initial-agent' }] })
    const first = deferred<ReturnType<typeof grokHistoryResponse>>()
    const latest = deferred<ReturnType<typeof grokHistoryResponse>>()
    const rpc = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ ok: false })
      .mockReturnValueOnce(latest.promise)
    vi.stubGlobal('window', { electron: { grok: { rpc } } })

    store().setSelectedAgent(bot.id, 'agent-a')
    store().setSelectedAgent(bot.id, 'agent-b')
    store().setSelectedAgent(bot.id, 'agent-a')
    latest.resolve(grokHistoryResponse('new-transcript'))
    await latest.promise
    first.resolve(grokHistoryResponse('stale-transcript'))
    await first.promise

    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['new-transcript'])
  })

  it('records a late send receipt without changing the session selected after that send', async () => {
    const receipt = deferred<SendReceipt>()
    mockHermesSend(() => receipt.promise)

    const sending = store().sendMessage(bot.id, 'Hi')
    await store().switchHermesSession(bot.id, 'selected')
    receipt.resolve({ messageId: 'remote', acceptedAt: 1, sessionId: 'old-send-session' })
    await sending

    expect(store().bots[0]?.activeSessionId).toBe('selected')
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })

  it('adopts a session assigned by the current send', async () => {
    mockHermesSend(async () => ({ messageId: 'remote', acceptedAt: 1, sessionId: 'assigned-by-platform' }))

    await store().sendMessage(bot.id, 'Hi')

    expect(store().bots[0]?.activeSessionId).toBe('assigned-by-platform')
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })

  it.each(['receipt', 'error'] as const)('holds delivery through timeout until a late %s settles', async (outcome) => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const retry = deferred<SendReceipt>()
    let oldAcceptance: (() => void) | undefined
    const sent = mockHermesSend((message) => {
      if (!oldAcceptance) {
        oldAcceptance = message.onAccepted
        return first.promise
      }
      return retry.promise
    })
    const sending = store().sendMessage(bot.id, 'Keep one transport open')
    const id = store().messages[bot.id]![0]!.id
    await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
    await sending
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })

    await store().retryMessage(bot.id, id)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })
    if (outcome === 'receipt') {
      first.resolve({ messageId: 'first', acceptedAt: 2, sessionId: 'initial' })
      await first.promise
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
      await store().retryMessage(bot.id, id)
      expect(sent).toHaveBeenCalledTimes(1)
    } else {
      first.reject(new Error('transport went away'))
      await first.promise.catch(() => undefined)
      expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_TIMEOUT_TEXT })
      const retrying = store().retryMessage(bot.id, id)
      oldAcceptance?.()
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sending')
      expect(sent).toHaveBeenCalledTimes(2)
      retry.resolve({ messageId: 'retry', acceptedAt: 3 })
      await retrying
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
    }
  })

  it.each([false, true])('marks a turn superseded by a newer message as neutral without retry or failure cards (accepted: %s)', async (acceptedFirst) => {
    const museBot = { ...bot, platformId: 'meta-muse' as const }
    const account = connected('meta-muse')
    useBotStore.setState({
      bots: [museBot],
      accounts: { [account.id]: account },
      typing: { [museBot.id]: true }
    })
    const first = deferred<SendReceipt>()
    const second = deferred<SendReceipt>()
    const sends: Array<Parameters<PlatformAdapter['sendMessage']>[0]> = []
    const sent = mockHermesSend((message) => {
      sends.push(message)
      return sends.length === 1 ? first.promise : second.promise
    })
    const workspace = () => ({
      bots: store().bots,
      accounts: store().accounts,
      messages: store().messages,
      typing: store().typing,
      activity: store().activity,
      rooms: [],
      roomErrors: {},
      speakers: {},
      turnProgress: {},
      liveReplies: {}
    })

    const firstSend = store().sendMessage(museBot.id, '即时账户那个选项')
    const secondSend = store().sendMessage(museBot.id, '不保留助记词')
    const [firstMsg, secondMsg] = store().messages[museBot.id]!
    if (acceptedFirst) sends[0]!.onAccepted?.()
    first.reject(new Error("Error invoking remote method 'bothub:muse:rpc': Error: Muse turn superseded"))
    await firstSend

    expect(store().messages[museBot.id]?.[0]).toMatchObject({ delivery: 'superseded', error: undefined })
    expect(collectNeedsYou(workspace()).filter((item) => item.kind === 'failed' || item.kind === 'no-reply')).toEqual([])
    expect(collectLiveRuns(workspace()).filter((run) => run.waitingOn === 'failed')).toEqual([])

    await store().retryMessage(museBot.id, firstMsg!.id)
    expect(sent).toHaveBeenCalledTimes(2)

    sends[1]!.onAccepted?.()
    store().receiveMessage({
      id: 'reply-2', conversationId: museBot.id, accountId: account.id, text: 'Answered follow-up', createdAt: Date.now()
    })
    second.resolve({ messageId: secondMsg!.id, acceptedAt: Date.now() })
    store().finishReply(museBot.id)
    await secondSend

    expect(store().messages[museBot.id]?.map((m) => [m.delivery, m.error])).toEqual([
      ['superseded', undefined],
      ['sent', undefined],
      [undefined, undefined]
    ])
    expect(store().typing[museBot.id]).toBeUndefined()
    expect(collectNeedsYou(workspace()).filter((item) => item.kind === 'failed' || item.kind === 'no-reply')).toEqual([])
    expect(collectLiveRuns(workspace()).filter((run) => run.waitingOn === 'failed')).toEqual([])
  })

  it('marks a Muse option-chip turn superseded by a newer send as neutral and keeps genuine option failures red', async () => {
    const museBot = { ...bot, platformId: 'meta-muse' as const }
    const account = connected('meta-muse')
    const host: ChatMessage = {
      id: 'host-1', botId: museBot.id, accountId: account.id, role: 'bot', text: 'Choose an option', createdAt: 1,
      widgets: [{ kind: 'option', widgetId: 'w1', baseVersion: 1, options: ['Option A', 'Option B'], buttonStyle: 'dotted_lines' }]
    }
    useBotStore.setState({
      bots: [museBot],
      accounts: { [account.id]: account },
      messages: { [museBot.id]: [host] }
    })
    const optionTurn = deferred<void>()
    const followUp = deferred<SendReceipt>()
    const selectOptionWidget = vi.fn(() => optionTurn.promise)
    const adapter = new HermesAdapter()
    const send = vi.spyOn(adapter, 'sendMessage').mockImplementation(() => followUp.promise)
    Object.assign(adapter, { selectOptionWidget })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

    const picking = store().selectChatOption(museBot.id, host.id, 'w1', 'Option A', 0)
    const optMsg = store().messages[museBot.id]!.at(-1)!
    expect(optMsg).toMatchObject({ role: 'user', text: 'Option A', delivery: 'sending' })
    expect(store().messages[museBot.id]![0]!.widgets?.[0]?.selectedText).toBe('Option A')

    const sending = store().sendMessage(museBot.id, 'Follow-up instead')
    optionTurn.reject(new Error("Error invoking remote method 'bothub:muse:select-option': Error: Muse turn superseded"))
    await picking

    expect(store().messages[museBot.id]?.find((m) => m.id === optMsg.id)).toMatchObject({
      delivery: 'superseded',
      error: undefined
    })
    expect(store().messages[museBot.id]![0]!.widgets?.[0]?.selectedText).toBeUndefined()
    expect(store().accounts[account.id]?.status).not.toBe('error')
    const workspace = {
      bots: store().bots,
      accounts: store().accounts,
      messages: store().messages,
      typing: store().typing,
      activity: store().activity,
      rooms: [],
      roomErrors: {},
      speakers: {},
      turnProgress: {},
      liveReplies: {}
    }
    expect(collectNeedsYou(workspace).filter((item) => item.kind === 'failed' || item.kind === 'no-reply')).toEqual([])
    expect(collectLiveRuns(workspace).filter((run) => run.waitingOn === 'failed')).toEqual([])

    followUp.resolve({ messageId: 'remote-follow-up', acceptedAt: Date.now() })
    await sending
    expect(send).toHaveBeenCalledOnce()

    selectOptionWidget.mockRejectedValueOnce(new Error('HTTP 500 widget write failed'))
    await store().selectChatOption(museBot.id, host.id, 'w1', 'Option B', 1)
    expect(store().messages[museBot.id]?.at(-1)).toMatchObject({
      role: 'user',
      text: 'Option B',
      delivery: 'failed',
      error: 'HTTP 500 widget write failed'
    })
  })

  it('finishes removing a Cue account after its connect settles and discards the refresh already in flight', async () => {
    const connection = deferred<'online'>()
    const roster = deferred<unknown>()
    const account = connected('cue')
    const rpc = vi.fn().mockReturnValue(roster.promise)
    const disconnect = vi.fn().mockResolvedValue(undefined)
    const clearAuth = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      connect: () => connection.promise, disconnect
    } as unknown as PlatformAdapter)
    vi.stubGlobal('window', { electron: { cue: { rpc, clearAuth } } })
    useBotStore.setState({ bots: [{ ...bot, platformId: 'cue', accountIds: [account.id] }], accounts: { [account.id]: account } })
    const refresh = store().syncCueAccountBots(account.id)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith({ op: 'listAgents', accountId: account.id }))
    const connecting = store().connectAccount(account.id)
    const removing = store().removeBot(bot.id)
    roster.resolve({ ok: true, data: [{ id: 'agent', name: 'Agent' }] })
    expect(await refresh).toBe(0)
    expect(store().bots).toEqual([])
    expect(store().accounts[account.id]).toBeUndefined()
    connection.resolve('online')
    await Promise.all([connecting, removing])
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(clearAuth).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(store().bots).toEqual([])
  })

  it('does not recreate a deleted Cue bot from a shared account roster already loading', async () => {
    const account = connected('cue')
    const roster = deferred<unknown>()
    const first = { ...bot, platformId: 'cue' as const, accountIds: [account.id], selectedAgentId: 'gone' }
    useBotStore.setState({
      bots: [first, { ...first, id: 'kept', selectedAgentId: 'kept' }], accounts: { [account.id]: account }
    })
    const rpc = vi.fn().mockReturnValue(roster.promise)
    vi.stubGlobal('window', { electron: { cue: { rpc } } })
    const refresh = store().syncCueAccountBots(account.id)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalled())
    await store().removeBot(first.id)
    roster.resolve({ ok: true, data: [{ id: 'gone' }, { id: 'kept' }] })
    expect(await refresh).toBe(0)
    expect(store().bots.map((item) => item.id)).toEqual(['kept'])
    expect(store().accounts[account.id]).toBeDefined()
  })

  it.each([
    { ok: false, status: 503, message: 'Gateway temporarily unavailable' },
    { ok: true, data: {} }
  ])('keeps the Hermes session and history when creation fails with %j', async (response) => {
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => response } } })
    const previous = { ...row('existing-message'), role: 'user' as const, botId: bot.id, accountId: bot.activeAccountId }
    useBotStore.setState({ messages: { [bot.id]: [previous] } })

    expect(await store().startNewHermesSession(bot.id)).toBe(false)
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().messages[bot.id]).toEqual([previous])
    expect(store().hermesSessionErrors[bot.id]).toBeTruthy()
  })

  it('gives each new legacy Hermes chat its own key without reusing a cached native session', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'old-native-session', text: 'old reply' } })
      .mockResolvedValueOnce({ ok: false, status: 404, message: 'Not supported' })
      .mockResolvedValueOnce({ ok: true, data: { text: 'new reply' } })
      .mockResolvedValueOnce({ ok: false, status: 405, message: 'Not supported' })
      .mockResolvedValueOnce({ ok: true, data: { text: 'another reply' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => undefined } } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(new HermesAdapter())

    await store().sendMessage(bot.id, 'Old conversation')
    expect(store().bots[0]?.activeSessionId).toBe('old-native-session')
    expect(await store().startNewHermesSession(bot.id)).toBe(true)
    const firstKey = store().bots[0]?.hermesSessionKey
    expect(firstKey).toBeTruthy()
    expect(store().messages[bot.id]).toEqual([])
    await store().sendMessage(bot.id, 'First legacy chat')
    expect(rpc).toHaveBeenNthCalledWith(3, expect.objectContaining({
      sessionId: undefined, sessionKey: firstKey
    }))

    expect(await store().startNewHermesSession(bot.id)).toBe(true)
    const secondKey = store().bots[0]?.hermesSessionKey
    expect(secondKey).toBeTruthy()
    expect(secondKey).not.toBe(firstKey)
    await store().sendMessage(bot.id, 'Second legacy chat')
    expect(rpc).toHaveBeenNthCalledWith(5, expect.objectContaining({
      sessionId: undefined, sessionKey: secondKey
    }))
  })
})

describe('selected agent group classification', () => {
  const initialBots = useBotStore.getState().bots
  const initialAccounts = useBotStore.getState().accounts

  afterEach(() => {
    flushWorkspacePersistence()
    useBotStore.setState({ bots: initialBots, accounts: initialAccounts, messages: {} })
    vi.restoreAllMocks()
  })

  it('updates isGroup when switching between a Grok room and a regular agent before roster sync', () => {
    const account = connected('grok')
    const grokBot: Bot = {
      ...bot,
      id: 'bot_grok_group',
      platformId: 'grok',
      accountIds: [account.id],
      activeAccountId: account.id,
      selectedAgentId: 'room-1',
      isGroup: true
    }
    useBotStore.setState({ bots: [grokBot], accounts: { [account.id]: account }, messages: {} })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      listCachedAgents: () => [
        { id: 'room-1', name: 'Room', isGroup: true },
        { id: 'agent-1', name: 'Agent', isGroup: false }
      ],
      bindConversationAgent: vi.fn()
    } as unknown as PlatformAdapter)

    store().setSelectedAgent(grokBot.id, 'agent-1')
    expect(store().bots[0]?.selectedAgentId).toBe('agent-1')
    expect(store().bots[0]?.isGroup).toBeUndefined()

    store().setSelectedAgent(grokBot.id, 'room-1')
    expect(store().bots[0]?.selectedAgentId).toBe('room-1')
    expect(store().bots[0]?.isGroup).toBe(true)
  })

  it('clears stale isGroup when switching a Grok room bot to an uncached regular agent, but keeps it on same-agent reselect', () => {
    const account = connected('grok')
    const grokBot: Bot = {
      ...bot,
      id: 'bot_grok_group_uncached',
      platformId: 'grok',
      accountIds: [account.id],
      activeAccountId: account.id,
      selectedAgentId: 'room-uncached',
      isGroup: true
    }
    useBotStore.setState({ bots: [grokBot], accounts: { [account.id]: account }, messages: {} })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      listCachedAgents: () => [],
      bindConversationAgent: vi.fn()
    } as unknown as PlatformAdapter)

    store().setSelectedAgent(grokBot.id, 'room-uncached')
    expect(store().bots[0]?.isGroup).toBe(true)

    store().setSelectedAgent(grokBot.id, 'new-regular-agent')
    expect(store().bots[0]?.selectedAgentId).toBe('new-regular-agent')
    expect(store().bots[0]?.isGroup).toBeUndefined()
  })

  it('updates isGroup when switching between a DS Bot room and a regular member', () => {
    const account = connected('ds-bot')
    const dsBot: Bot = {
      ...bot,
      id: 'bot_ds_member',
      platformId: 'ds-bot',
      accountIds: [account.id],
      activeAccountId: account.id,
      selectedAgentId: 'bot:chief'
    }
    useBotStore.setState({ bots: [dsBot], accounts: { [account.id]: account }, messages: {} })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      listCachedAgents: () => [
        { id: 'bot:chief', name: 'Chief' },
        { id: 'room:dev', name: 'Dev Group' }
      ],
      bindConversationAgent: vi.fn()
    } as unknown as PlatformAdapter)

    store().setSelectedAgent(dsBot.id, 'room:dev')
    expect(store().bots[0]?.isGroup).toBe(true)

    store().setSelectedAgent(dsBot.id, 'bot:chief')
    expect(store().bots[0]?.isGroup).toBeUndefined()
  })
})
