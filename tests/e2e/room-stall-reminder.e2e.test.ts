import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter } from '@adapters/types'
import { desktopNotice } from '@/lib/desktopCopy'
import { STALL_REMINDER_NOTICE, STALL_REMINDER_PROMPT_LINE } from '@/rooms/roomStallReminder'
import {
  addRoom,
  continueRoom,
  flushRoomPersistence,
  setRoomAdministrator,
  stopRoom,
  submitBrief,
  updateRoomConfig,
  useRooms
} from '@/rooms/roomStore'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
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

describe('Issue #330 E2E: stall reminder and escalation pause in autonomous rooms', () => {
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
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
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

  it('reminds once, escalates with its own pause reason, mirrors no counters to mobile or prompts, survives reload, and resumes to [FINAL] with outbox intact', async () => {
    let allowFinish = false
    const alpha = createAgent('dot', 'Alpha', (_msg, turn) =>
      allowFinish ? '[FINAL]\nConsensus deliverable after stall review.' : `@Beta status ping ${turn}`
    )
    const beta = createAgent('grok', 'Beta', (_msg, turn) => `@Alpha status pong ${turn}`)

    vi.spyOn(adapterRegistry, 'list').mockReturnValue([alpha, beta])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'dot' ? alpha : id === 'grok' ? beta : undefined))
    useBotStore.setState({
      bots: [makeBot('alpha', 'dot', 'Alpha'), makeBot('beta', 'grok', 'Beta')],
      accounts: {
        acc_alpha: { id: 'acc_alpha', platformId: 'dot', displayName: 'Alpha', handle: 'a', status: 'online' },
        acc_beta: { id: 'acc_beta', platformId: 'grok', displayName: 'Beta', handle: 'b', status: 'online' }
      }
    })

    const room = addRoom('Stall E2E', ['alpha', 'beta'], 'auto', 24)
    updateRoomConfig(room.id, { maxRelayHops: 15, maxRevisitsPerMember: 10, stallRemindAfter: 2, stallEscalateAfter: 2 })
    await submitBrief(room.id, '@Alpha start autonomous review')

    expect(alpha.prompts).toHaveLength(2)
    expect(beta.prompts).toHaveLength(2)
    const pausedState = useRooms.getState()
    const pausedRoom = pausedState.rooms[0]!
    expect(pausedState.roundLimitPauses[room.id]).toMatchObject({ reason: 'stall-escalated', limit: 4 })
    expect(pausedRoom.stallState).toEqual({ turns: 4, reminded: true, remindedAtTurn: 2 })
    expect(pausedRoom.messages.filter((m) => m.stallReminder)).toHaveLength(1)
    expect(desktopNotice(pausedState.errors[room.id])).toBe(
      'Room stalled (4 turns without progress). Still awaiting: @Alpha'
    )

    // Every provider prompt is free of stall counters/thresholds and of the Chinese diagnostic;
    // turn 3 saw the single gentle nudge in the English prompt-scaffolding language.
    for (const prompt of [...alpha.prompts, ...beta.prompts]) {
      expect(prompt.text).not.toContain('stallState')
      expect(prompt.text).not.toContain('stallRemindAfter')
      expect(prompt.text).not.toContain('stallEscalateAfter')
      expect(prompt.text).not.toContain(STALL_REMINDER_NOTICE)
    }
    expect(alpha.prompts[1]!.text).toContain(`[BotArk] ${STALL_REMINDER_PROMPT_LINE}`)

    // Mobile snapshot carries the pause error but never leaks internal stall counters or settings.
    const snap = createMobileSnapshotBuilder()(undefined, {})
    const mobileRoom = snap.rooms?.find((r) => r.id === room.id)
    expect(mobileRoom?.error).toContain('讨论已停滞（连续 4 轮无新进展）')
    expect(mobileRoom).not.toHaveProperty('stallState')
    expect(mobileRoom).not.toHaveProperty('stallRemindAfter')
    expect(mobileRoom).not.toHaveProperty('stallEscalateAfter')

    // Settings and counters survive persistence reload; a queued outbox follow-up is preserved across Continue.
    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    expect(useRooms.getState().rooms[0]).toMatchObject({
      stallRemindAfter: 2,
      stallEscalateAfter: 2,
      stallState: { turns: 4, reminded: true, remindedAtTurn: 2 }
    })

    await useOutboxStore.getState().enqueue({
      id: 'out_e2e_stall',
      target: { kind: 'room-member', roomId: room.id, memberBotId: 'beta', accountId: 'acc_beta' },
      text: 'Queued follow-up while stalled',
      roomTriggerId: pausedRoom.messages[0]!.id,
      roomRoundBudget: 2
    })

    allowFinish = true
    await continueRoom(room.id)
    expect(alpha.prompts).toHaveLength(3)
    expect(useRooms.getState().roundLimitPauses[room.id]).toBeUndefined()
    const finished = useRooms.getState().rooms[0]!
    expect(finished.stallState).toBeUndefined()
    expect(finished.finalId).toBe(finished.messages.at(-1)?.id)
    expect(finished.messages.at(-1)?.text).toContain('Consensus deliverable after stall review.')
    expect(useOutboxStore.getState().queues['room:' + room.id + ':beta']?.items.map((i) => i.id)).toEqual(['out_e2e_stall'])
  })

  it('escalates a stalling coordinator room that relay caps cannot bound, while leaving manual and disabled rooms untouched', async () => {
    const admin = createAgent('dot', 'Admin', (_msg, turn) => (turn % 2 === 1 ? '@Worker please check' : '@Helper please check'))
    const worker = createAgent('grok', 'Worker', () => 'On it.')
    const helper = createAgent('hermes', 'Helper', () => 'Looking now.')

    vi.spyOn(adapterRegistry, 'list').mockReturnValue([admin, worker, helper])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'dot' ? admin : id === 'grok' ? worker : id === 'hermes' ? helper : undefined
    )
    useBotStore.setState({
      bots: [makeBot('admin', 'dot', 'Admin'), makeBot('worker', 'grok', 'Worker'), makeBot('helper', 'hermes', 'Helper')],
      accounts: {
        acc_admin: { id: 'acc_admin', platformId: 'dot', displayName: 'Admin', handle: 'a', status: 'online' },
        acc_worker: { id: 'acc_worker', platformId: 'grok', displayName: 'Worker', handle: 'w', status: 'online' },
        acc_helper: { id: 'acc_helper', platformId: 'hermes', displayName: 'Helper', handle: 'h', status: 'online' }
      }
    })

    const coordRoomId = setRoomAdministrator('admin', true)!
    updateRoomConfig(coordRoomId, { stallRemindAfter: 2, stallEscalateAfter: 2 })
    await submitBrief(coordRoomId, 'Triage the incident')

    const coordState = useRooms.getState()
    expect(coordState.roundLimitPauses[coordRoomId]).toMatchObject({ reason: 'stall-escalated', limit: 4 })
    expect(coordState.rooms.find((r) => r.id === coordRoomId)?.relayChain?.hops ?? 0).toBeLessThanOrEqual(1)

    // Disabled autonomous room runs the exact same short loop to [FINAL] without reminders or pauses.
    let count = 0
    const alpha = createAgent('dot', 'Alpha', () => (++count === 7 ? '[FINAL]\nDone' : `@Beta step ${count}`))
    const beta = createAgent('grok', 'Beta', () => `@Alpha step ${++count}`)
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'dot' ? alpha : id === 'grok' ? beta : undefined))
    useBotStore.setState({
      bots: [makeBot('alpha', 'dot', 'Alpha'), makeBot('beta', 'grok', 'Beta')],
      accounts: {
        acc_alpha: { id: 'acc_alpha', platformId: 'dot', displayName: 'Alpha', handle: 'a', status: 'online' },
        acc_beta: { id: 'acc_beta', platformId: 'grok', displayName: 'Beta', handle: 'b', status: 'online' }
      }
    })
    const disabledRoom = addRoom('Disabled Stall E2E', ['alpha', 'beta'], 'auto', 12)
    updateRoomConfig(disabledRoom.id, { maxRelayHops: 15, maxRevisitsPerMember: 10, stallRemindAfter: 0 })
    await submitBrief(disabledRoom.id, '@Alpha go')
    const disabledState = useRooms.getState().rooms.find((r) => r.id === disabledRoom.id)!
    expect(disabledState.finalId).toBe(disabledState.messages.at(-1)?.id)
    expect(disabledState.messages.some((m) => m.stallReminder)).toBe(false)
    expect(disabledState.stallState).toBeUndefined()
    expect(useRooms.getState().roundLimitPauses[disabledRoom.id]).toBeUndefined()
  })
})
