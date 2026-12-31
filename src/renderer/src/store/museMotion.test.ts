import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { clearMotion, evictMotion, rememberMotion, useMuseMotion } from '@/store/museMotion'
import type { Bot, BotAccount } from '@/types'

const POSTER = 'data:image/png;base64,POSTER'

function clip(tag: string) {
  return { avatarDataUrl: POSTER, motion: { idle: `data:video/mp4;base64,${tag}` } }
}

function seedMuse(botId: string, accountIds: string[]) {
  const bot: Bot = {
    id: botId,
    name: 'Muse',
    emoji: '',
    description: '',
    platformId: 'meta-muse',
    groupId: 'g1',
    accountIds,
    activeAccountId: accountIds[0],
    activeSessionId: 'sess_1',
    avatar: POSTER,
    avatarMode: 'muse',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
  const accounts: Record<string, BotAccount> = Object.fromEntries(
    accountIds.map((id) => [id, { id, platformId: 'meta-muse' as const, status: 'online' as const, handle: `@${id}`, displayName: id }])
  )
  useBotStore.setState((s) => ({
    bots: [...s.bots.filter((b) => b.id !== botId), bot],
    accounts: { ...s.accounts, ...accounts },
    selectedBotId: botId,
    messages: {},
    typing: {},
    activity: {}
  }))
  return bot
}

describe('Muse motion clip cache eviction', () => {
  beforeEach(() => {
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(undefined)
    vi.stubGlobal('localStorage', {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    })
    clearMotion()
    useBotStore.setState({ bots: [], accounts: {}, selectedBotId: null, messages: {}, typing: {}, activity: {} })
  })

  afterEach(() => {
    clearMotion()
    flushWorkspacePersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('retains clips on incomplete sync only for the same account and still', () => {
    const read = () => useMuseMotion.getState().entries.get('bot')?.clips
    rememberMotion('bot', 'a', clip('OLD'))
    rememberMotion('bot', 'a', { avatarDataUrl: POSTER })
    expect(read()).toEqual(clip('OLD').motion)
    rememberMotion('bot', 'a', { avatarDataUrl: POSTER + '2' })
    expect(read()).toBeUndefined()
    rememberMotion('bot', 'a', clip('OLD'))
    rememberMotion('bot', 'b', { avatarDataUrl: POSTER })
    expect(read()).toBeUndefined()
  })

  it.each(['muse', 'still', 'photo'] as const)('keeps only user photos when switching accounts from %s', (mode) => {
    const bot = seedMuse('multi', ['a', 'b'])
    const store = useBotStore.getState()
    const syncIdentity = vi.fn(async () => ({}))
    vi.stubGlobal('window', { electron: { muse: { syncIdentity } } })
    store.setBotAvatar(bot.id, POSTER, mode)
    rememberMotion(bot.id, 'a', clip('OLD'))
    store.setActiveAccount(bot.id, 'b')
    const next = useBotStore.getState().bots[0]!
    expect(next.avatar).toBe(mode === 'photo' ? POSTER : undefined)
    expect(next.avatarMode).toBe(mode === 'muse' ? undefined : mode)
    if (mode === 'photo') expect(syncIdentity).not.toHaveBeenCalled()
    else expect(syncIdentity).toHaveBeenCalledWith('b')
    expect(useMuseMotion.getState().entries.has(bot.id)).toBe(false)
  })

  it('bounds the LRU to 6 entries and evicts by botId, accountId, or both', () => {
    for (let i = 1; i <= 7; i++) rememberMotion(`bot_${i}`, `acc_${i}`, clip(`C${i}`))
    expect([...useMuseMotion.getState().entries.keys()]).toEqual([
      'bot_2', 'bot_3', 'bot_4', 'bot_5', 'bot_6', 'bot_7'
    ])

    rememberMotion('bot_shared', 'acc_2', clip('SHARED'))
    evictMotion({ accountId: 'acc_2' })
    expect(useMuseMotion.getState().entries.has('bot_2')).toBe(false)
    expect(useMuseMotion.getState().entries.has('bot_shared')).toBe(false)
    expect(useMuseMotion.getState().entries.has('bot_3')).toBe(true)

    evictMotion({ botId: 'bot_3', accountId: 'acc_other' })
    expect(useMuseMotion.getState().entries.has('bot_3')).toBe(true)
    evictMotion({ botId: 'bot_3' })
    expect(useMuseMotion.getState().entries.has('bot_3')).toBe(false)

    clearMotion()
    expect(useMuseMotion.getState().entries.size).toBe(0)
  })

  it('evicts a removed bot even when its account stays signed in on another bot', async () => {
    seedMuse('bot_a', ['acc_shared'])
    seedMuse('bot_b', ['acc_shared'])
    rememberMotion('bot_a', 'acc_shared', clip('A'))
    rememberMotion('bot_b', 'acc_shared', clip('B'))
    vi.stubGlobal('window', { electron: {} })

    await useBotStore.getState().removeBot('bot_a')

    expect(useMuseMotion.getState().entries.has('bot_a')).toBe(false)
    expect(useMuseMotion.getState().entries.get('bot_b')?.clips?.idle).toBe('data:video/mp4;base64,B')
  })

  it('evicts the detached account clip on removeAccountFromBot while keeping other bots', () => {
    seedMuse('bot_multi', ['acc_1', 'acc_2'])
    seedMuse('bot_other', ['acc_1'])
    rememberMotion('bot_multi', 'acc_2', clip('MULTI_2'))
    rememberMotion('bot_other', 'acc_1', clip('OTHER_1'))

    useBotStore.getState().removeAccountFromBot('bot_multi', 'acc_2')

    expect(useMuseMotion.getState().entries.has('bot_multi')).toBe(false)
    expect(useMuseMotion.getState().entries.get('bot_other')?.clips?.idle).toBe('data:video/mp4;base64,OTHER_1')
  })

  it('evicts every clip for an account on signOutAccount, including one cached mid-flight', async () => {
    seedMuse('bot_1', ['acc_out'])
    seedMuse('bot_2', ['acc_out'])
    seedMuse('bot_keep', ['acc_keep'])
    rememberMotion('bot_1', 'acc_out', clip('OUT_1'))
    rememberMotion('bot_2', 'acc_out', clip('OUT_2'))
    rememberMotion('bot_keep', 'acc_keep', clip('KEEP'))

    let releaseSignOut!: () => void
    const signOut = vi.fn(() => new Promise<void>((resolve) => { releaseSignOut = resolve }))
    const setProxy = vi.fn(async () => ({ mode: 'direct' as const, hasPassword: false }))
    vi.stubGlobal('window', { electron: { muse: { signOut, setProxy } } })

    const pending = useBotStore.getState().signOutAccount('acc_out')
    expect(useMuseMotion.getState().entries.has('bot_1')).toBe(false)
    expect(useMuseMotion.getState().entries.has('bot_2')).toBe(false)

    // Wait until signOut IPC is actually in flight, then simulate a late identity event.
    await vi.waitFor(() => expect(signOut).toHaveBeenCalledOnce())
    rememberMotion('bot_1', 'acc_out', clip('LATE'))
    expect(useMuseMotion.getState().entries.has('bot_1')).toBe(true)
    releaseSignOut()
    await pending

    expect(useMuseMotion.getState().entries.has('bot_1')).toBe(false)
    expect(useMuseMotion.getState().entries.has('bot_2')).toBe(false)
    expect(useMuseMotion.getState().entries.get('bot_keep')?.clips?.idle).toBe('data:video/mp4;base64,KEEP')
  })

  it('evicts clips on removeAndClearAccount and clears all clips on resetWorkspace', async () => {
    seedMuse('bot_main', ['acc_keep', 'acc_drop'])
    rememberMotion('bot_main', 'acc_drop', clip('DROP'))
    const signOut = vi.fn(async () => undefined)
    const setProxy = vi.fn(async () => ({ mode: 'direct' as const, hasPassword: false }))
    vi.stubGlobal('window', { electron: { muse: { signOut, setProxy } } })

    await useBotStore.getState().removeAndClearAccount('bot_main', 'acc_drop')
    expect(useMuseMotion.getState().entries.has('bot_main')).toBe(false)

    rememberMotion('bot_main', 'acc_keep', clip('KEEP'))
    await useBotStore.getState().resetWorkspace()
    expect(useMuseMotion.getState().entries.size).toBe(0)
  })
})
