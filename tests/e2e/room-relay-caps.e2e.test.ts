import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter } from '@adapters/types'
import { desktopNotice } from '@/lib/desktopCopy'
import { addRoom, continueRoom, flushRoomPersistence, stopRoom, submitBrief, updateRoomConfig, useRooms } from '@/rooms/roomStore'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'

function makeBot(id: string, platformId: Bot['platformId'], name: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function createAgent(
  id: PlatformAdapter['id'],
  name: string,
  replyFor: (message: OutgoingMessage, turn: number) => string
): PlatformAdapter & { prompts: OutgoingMessage[] } {
  const listeners = new Set<AdapterListener>()
  const prompts: OutgoingMessage[] = []
  return {
    id,
    name,
    prompts,
    listAccounts: async () => [],
    connect: async () => 'online',
    disconnect: async () => {},
    getStatus: () => 'online',
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onMessage: (listener) => {
      const wrapped: AdapterListener = (ev) => { if (ev.type === 'message') listener(ev.message) }
      listeners.add(wrapped)
      return () => listeners.delete(wrapped)
    },
    sendMessage: async (message) => {
      prompts.push(message)
      message.onAccepted?.()
      const turn = prompts.length
      const text = replyFor(message, turn)
      for (const listener of listeners) {
        listener({
          type: 'message',
          message: {
            id: `${id}_reply_${turn}`,
            conversationId: message.conversationId,
            accountId: message.accountId,
            text,
            createdAt: Date.now()
          }
        })
      }
      return { messageId: `${id}_sent_${turn}`, acceptedAt: Date.now(), sessionId: `${id}-sess` }
    }
  }
}

describe('Issue #330 E2E: relay loop-prevention caps in autonomous rooms', () => {
  const persisted = new Map<string, string>()
  const initialLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    electronHarness.reset()
    persisted.clear()
    usePrefsStore.setState({ locale: 'en' })
    vi.stubGlobal('localStorage', {
      get length() { return persisted.size },
      key: (i: number) => [...persisted.keys()][i] ?? null,
      getItem: (k: string) => persisted.get(k) ?? null,
      setItem: (k: string, v: string) => { persisted.set(k, String(v)) },
      removeItem: (k: string) => { persisted.delete(k) }
    })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {}, externalAudiences: {} })
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, groups: [{ id: 'g1', name: 'Workspace' }] })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('halts A↔B ping-pong at maxRevisitsPerMember, mirrors the pause reason to mobile without internal counters, and resumes to [FINAL] across reload', async () => {
    let allowFinish = false
    const alpha = createAgent('dot', 'Alpha', (_msg, turn) =>
      allowFinish ? '[FINAL]\nPing-pong resolved after continuation.' : `@Beta ping ${turn}`
    )
    const beta = createAgent('grok', 'Beta', (_msg, turn) => `@Alpha pong ${turn}`)

    vi.spyOn(adapterRegistry, 'list').mockReturnValue([alpha, beta])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'dot' ? alpha : id === 'grok' ? beta : undefined))
    useBotStore.setState({
      bots: [makeBot('alpha', 'dot', 'Alpha'), makeBot('beta', 'grok', 'Beta')],
      accounts: {
        acc_alpha: { id: 'acc_alpha', platformId: 'dot', displayName: 'Alpha', handle: 'a', status: 'online' },
        acc_beta: { id: 'acc_beta', platformId: 'grok', displayName: 'Beta', handle: 'b', status: 'online' }
      }
    })

    const room = addRoom('Relay E2E', ['alpha', 'beta'], 'auto', 24)
    await submitBrief(room.id, '@Alpha start autonomous review')

    // Default caps (maxRevisitsPerMember=3, maxRelayHops=6): 6 turns run, then revisit cap pauses before hop 6.
    expect(alpha.prompts).toHaveLength(3)
    expect(beta.prompts).toHaveLength(3)
    const pausedState = useRooms.getState()
    expect(pausedState.roundLimitPauses[room.id]).toMatchObject({ reason: 'max-revisits', limit: 3 })
    expect(pausedState.rooms[0]?.relayChain).toEqual({ hops: 5, memberTurns: { alpha: 3, beta: 3 } })
    expect(desktopNotice(pausedState.errors[room.id])).toBe(
      'Per-member relay limit reached (3) for @Alpha. Still awaiting: @Alpha'
    )

    // Mobile snapshot carries the pause error but never leaks internal relay counters or cap settings.
    const snap = createMobileSnapshotBuilder()(undefined, {})
    const mobileRoom = snap.rooms?.find((r) => r.id === room.id)
    expect(mobileRoom?.error).toContain('单成员接力已达 3 次上限')
    expect(mobileRoom).not.toHaveProperty('relayChain')
    expect(mobileRoom).not.toHaveProperty('maxRelayHops')

    // Settings and chain counters survive persistence reload; Continue resumes to [FINAL].
    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    expect(useRooms.getState().rooms[0]?.relayChain).toEqual({ hops: 5, memberTurns: { alpha: 3, beta: 3 } })

    allowFinish = true
    await continueRoom(room.id)
    expect(alpha.prompts).toHaveLength(4)
    expect(useRooms.getState().roundLimitPauses[room.id]).toBeUndefined()
    const finished = useRooms.getState().rooms[0]!
    expect(finished.finalId).toBe(finished.messages.at(-1)?.id)
    expect(finished.messages.at(-1)?.text).toContain('Ping-pong resolved after continuation.')
  })

  it('enforces allowRelayReturn=false while allowing forward A→B→C handoffs', async () => {
    const alpha = createAgent('dot', 'Alpha', () => '@Beta please inspect')
    const beta = createAgent('grok', 'Beta', () => '@Alpha @Gamma please take over')
    const gamma = createAgent('hermes', 'Gamma', () => '[FINAL]\nGamma completed the chain')

    vi.spyOn(adapterRegistry, 'list').mockReturnValue([alpha, beta, gamma])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'dot' ? alpha : id === 'grok' ? beta : id === 'hermes' ? gamma : undefined
    )
    useBotStore.setState({
      bots: [makeBot('alpha', 'dot', 'Alpha'), makeBot('beta', 'grok', 'Beta'), makeBot('gamma', 'hermes', 'Gamma')],
      accounts: {
        acc_alpha: { id: 'acc_alpha', platformId: 'dot', displayName: 'Alpha', handle: 'a', status: 'online' },
        acc_beta: { id: 'acc_beta', platformId: 'grok', displayName: 'Beta', handle: 'b', status: 'online' },
        acc_gamma: { id: 'acc_gamma', platformId: 'hermes', displayName: 'Gamma', handle: 'g', status: 'online' }
      }
    })

    const room = addRoom('No Return E2E', ['alpha', 'beta', 'gamma'], 'auto', 12)
    updateRoomConfig(room.id, { allowRelayReturn: false })
    await submitBrief(room.id, '@Alpha kick off')

    expect(alpha.prompts).toHaveLength(1)
    expect(beta.prompts).toHaveLength(1)
    expect(gamma.prompts).toHaveLength(1)
    const settled = useRooms.getState().rooms[0]!
    expect(settled.allowRelayReturn).toBe(false)
    expect(settled.finalId).toBe(settled.messages.at(-1)?.id)
    expect(useRooms.getState().roundLimitPauses[room.id]).toBeUndefined()
  })
})
