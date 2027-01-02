import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { translate } from '@/lib/i18n'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { useBotStore } from '@/store/botStore'
import { selectRoomOutboxQueues, useOutboxStore } from '@/store/outboxStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { useSchedulesStore } from '@/store/schedulesStore'
import type { Bot, BotAccount } from '@/types'
import {
  isHumanRoomMessage,
  turnPrompt,
  type CollabRoom,
  type RoomMember,
  type RoomMessage
} from './model'
import {
  buildBranchConclusionMessage,
  canBranchRoom,
  createBranchedRoom,
  defaultBranchConclusionId,
  listBranchConclusionCandidates,
  normalizeRoomBranchOrigin
} from './roomBranch'
import { advanceRoomMemory, rebuildRoomMemory, roomMemoryBlock } from './roomMemory'
import {
  branchRoom,
  canBranchRoomById,
  deleteRoom,
  flushRoomPersistence,
  getBranchParentRoom,
  isRoomRunning,
  sendBranchConclusionToParent,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'

const BRANCH_I18N_KEYS = [
  'Branch from here',
  'Branch of {room}',
  'Branched from {room}',
  'Branched from {room} (deleted)',
  'Parent room',
  'Open parent room',
  '{count} messages',
  'Send conclusion…',
  'Send conclusion to parent room',
  'Send to parent',
  'Post a selected reply from this branch into {room} as a message from you.',
  'Conclusion message',
  'The parent room no longer exists.',
  'No assistant replies in this branch yet.',
  'Could not send this conclusion.',
  'Sent to {room}',
  'View parent room',
  'From branch: {room}',
  'Open branch room',
  'This parent room is linked to Slack ({channel}); sending will also post this conclusion to that channel.'
] as const

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() }
  }
}

const PARENT_MEMBERS: RoomMember[] = [
  {
    botId: 'bot-muse',
    accountId: 'acc-muse',
    platform: 'meta-muse',
    name: 'Muse',
    sessionId: 'parent-muse-session',
    cursor: 6,
    briefKey: 'brief-parent-1'
  },
  {
    botId: 'bot-dot',
    accountId: 'acc-dot',
    platform: 'dot',
    name: 'Dot',
    sessionId: 'parent-dot-session',
    cursor: 6,
    briefKey: 'brief-parent-2'
  },
  {
    botId: 'bot-hermes',
    accountId: 'acc-hermes',
    platform: 'hermes',
    name: 'Hermes',
    sessionId: 'parent-hermes-session',
    hermesSessionKey: 'parent-hermes-key',
    cursor: 6,
    briefKey: 'brief-parent-3'
  }
]

const PARENT_MESSAGES: RoomMessage[] = [
  { id: 'm0', author: 'User', text: '决定：预算上限为 100 万美元。', createdAt: 100 },
  { id: 'm1', author: 'Muse', authorBotId: 'bot-muse', text: '建议分两阶段投入。', createdAt: 101 },
  { id: 'm2', author: 'Dot', authorBotId: 'bot-dot', text: '第一阶段先验证核心假设。', createdAt: 102 },
  { id: 'm3', author: 'User', text: '决定：POST_BRANCH_SECRET 把预算翻倍到 200 万美元。', createdAt: 103 },
  { id: 'm4', author: 'Hermes', authorBotId: 'bot-hermes', text: '[FINAL]\nPOST_BRANCH_SECRET 最终方案已按 200 万定稿。', final: true, createdAt: 104 }
]

function seedParentRoom(overrides: Partial<CollabRoom> = {}): CollabRoom {
  const base: CollabRoom = {
    id: 'room-parent',
    title: 'Budget Review',
    pinned: true,
    avatarShape: 'circle',
    avatarColor: '#336699',
    members: PARENT_MEMBERS.map((m) => ({ ...m })),
    messages: PARENT_MESSAGES.map((m) => ({ ...m })),
    mode: 'auto',
    limit: 10,
    brief: 'POST_BRANCH_SECRET 把预算翻倍到 200 万美元。',
    finalId: 'm4',
    createdAt: 50,
    promptBudget: { preset: 'large', maxChars: 24_000 },
    ...overrides
  }
  const withMemory = advanceRoomMemory(base, { now: 200 })
  return {
    ...withMemory,
    memory: withMemory.memory ? { ...withMemory.memory, notes: 'POST_BRANCH_SECRET private memory note' } : undefined
  }
}

function seedBotsAndAccounts() {
  const bots: Bot[] = PARENT_MEMBERS.map((m) => ({
    id: m.botId,
    name: m.name,
    emoji: '',
    description: '',
    platformId: m.platform,
    groupId: 'g1',
    accountIds: [m.accountId],
    activeAccountId: m.accountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }))
  const accounts: Record<string, BotAccount> = Object.fromEntries(
    PARENT_MEMBERS.map((m) => [
      m.accountId,
      { id: m.accountId, platformId: m.platform, displayName: m.name, handle: m.name.toLowerCase(), status: 'online' as const }
    ])
  )
  useBotStore.setState({ bots, accounts, typing: {}, activity: {}, messages: {}, selectedBotId: 'room-parent' })
}

function mockAdapter(respond?: (msg: OutgoingMessage) => string) {
  const sent: OutgoingMessage[] = []
  const listeners = new Set<(msg: IncomingMessage) => void>()
  const sendMessage = vi.fn(async (msg: OutgoingMessage): Promise<SendReceipt> => {
    sent.push(msg)
    const text = respond?.(msg) ?? '[FINAL]\nBranch conclusion ready.'
    const sessionId = msg.sessionId ?? `fresh-${msg.accountId}-${sent.length}`
    for (const emit of listeners) {
      emit({ id: `reply-${sent.length}`, conversationId: msg.conversationId, accountId: msg.accountId, sessionId, text, createdAt: 300 + sent.length })
    }
    return { messageId: `rcpt-${sent.length}`, acceptedAt: 300 + sent.length, sessionId }
  })
  vi.spyOn(adapterRegistry, 'get').mockReturnValue({
    getStatus: () => 'online',
    onMessage: (listener: (msg: IncomingMessage) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    sendMessage
  } as unknown as PlatformAdapter)
  return { sent, sendMessage }
}

describe('Room branching (#272)', () => {
  const initialLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    vi.stubGlobal('localStorage', memoryStorage())
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
    useOutboxStore.setState({ queues: {} })
    useSchedulesStore.setState({ schedules: [], history: {} })
    seedBotsAndAccounts()
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [] })
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('copies messages [0..k] inclusive, excludes messages > k, and leaves the parent untouched', async () => {
    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })

    const branched = await branchRoom(parent.id, 'm2')
    expect(branched).toBeDefined()
    expect(branched!.id).not.toBe(parent.id)
    expect(branched!.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2'])
    expect(branched!.messages.map((m) => m.text)).toEqual([
      '决定：预算上限为 100 万美元。',
      '建议分两阶段投入。',
      '第一阶段先验证核心假设。'
    ])
    expect(JSON.stringify(branched!.messages)).not.toContain('POST_BRANCH_SECRET')
    expect(branched!.branchOrigin).toEqual({
      parentRoomId: parent.id,
      parentMessageId: 'm2',
      branchedAtMessageCount: 3,
      branchedAt: expect.any(Number),
      parentRoomTitle: 'Budget Review'
    })
    expect(branched!.title).toBe('Branch of Budget Review')
    expect(branched!.limit).toBe(10)
    expect(branched!.promptBudget).toEqual({ preset: 'large', maxChars: 24_000 })

    const storedParent = useRooms.getState().rooms.find((r) => r.id === parent.id)!
    expect(storedParent.messages).toHaveLength(5)
    expect(storedParent.finalId).toBe('m4')
    expect(storedParent.brief).toContain('POST_BRANCH_SECRET')
    expect(storedParent.members[0]?.sessionId).toBe('parent-muse-session')
  })

  it('rebuilds room.memory strictly from [0..k] so no post-branch content leaks into memory or prompts', () => {
    const parent = seedParentRoom()
    expect(parent.memory?.coveredCount).toBe(5)
    expect(JSON.stringify(parent.memory)).toContain('POST_BRANCH_SECRET')

    const branched = createBranchedRoom(parent, 'm2', { now: 500 })!
    expect(branched.memory).toBeDefined()
    expect(branched.memory!.coveredCount).toBe(3)
    expect(branched.memory!.foldedCount).toBe(3)
    expect(branched.memory!.notes).toBeUndefined()
    expect(branched.memory!.digest.map((d) => d.messageId)).toEqual(['m0', 'm1', 'm2'])
    expect(JSON.stringify(branched.memory)).not.toContain('POST_BRANCH_SECRET')
    expect(JSON.stringify(branched.memory)).not.toContain('200 万')

    const renderedMemory = roomMemoryBlock(branched.memory, { maxChars: 4_000, includeArchive: true })
    expect(renderedMemory).toContain('100 万美元')
    expect(renderedMemory).not.toContain('POST_BRANCH_SECRET')

    const prompt = turnPrompt(branched, branched.members[0]!)
    expect(prompt).toContain('100 万美元')
    expect(prompt).not.toContain('POST_BRANCH_SECRET')
    expect(prompt).not.toContain('200 万')
    // Parent link metadata is never injected into provider payloads.
    expect(prompt).not.toContain(parent.id)
    expect(prompt).not.toContain('m2')
  })

  it('resets every member session via freshRoomSession and defaults to manual mode with clean room state', () => {
    const parent = seedParentRoom()
    const branched = createBranchedRoom(parent, 'm2', { now: 500 })!

    expect(branched.mode).toBe('manual')
    expect(branched.brief).toBe('')
    expect(branched.finalId).toBeUndefined()
    expect(branched.pinned).toBeUndefined()
    expect(branched.unread).toBeUndefined()
    expect(branched.coordinatorId).toBeUndefined()
    expect(branched.slackParent).toBeUndefined()
    expect(branched.slackChannel).toBeUndefined()
    expect(branched.slackThread).toBeUndefined()

    expect(branched.members).toHaveLength(3)
    for (const member of branched.members) {
      expect(member.cursor).toBe(0)
      expect(member.sessionId).toBeUndefined()
      expect(member.briefKey).toBeUndefined()
    }
    expect(branched.members[0]?.hermesSessionKey).toBeUndefined()
    expect(branched.members[1]?.hermesSessionKey).toBeUndefined()
    expect(branched.members[2]?.hermesSessionKey).toBeTruthy()
    expect(branched.members[2]?.hermesSessionKey).not.toBe('parent-hermes-key')
  })

  it('does not inherit outbox, roundLimitPauses, streaming state, schedules, or attached workspace, and fires nothing on branch', async () => {
    const { sendMessage } = mockAdapter()
    const workspaceManage = vi.fn(async () => ({ tools: [] }))
    vi.stubGlobal('window', { electron: { workspace: { manage: workspaceManage } } })

    const parent = seedParentRoom()
    useRooms.setState({
      rooms: [parent],
      speakers: { [parent.id]: 'Muse' },
      liveReplies: { [parent.id]: { id: 'live-1', author: 'Muse', authorBotId: 'bot-muse', text: 'streaming...' } },
      turnProgress: { [parent.id]: { turn: 3, limit: 10 } },
      roundLimitPauses: { [parent.id]: { limit: 10, pending: [{ botId: 'bot-dot', triggerId: 'm2' }] } },
      errors: { [parent.id]: '已达 10 轮上限' }
    })
    useOutboxStore.setState({
      queues: {
        [`room:${parent.id}:bot-dot`]: {
          key: `room:${parent.id}:bot-dot`,
          target: { kind: 'room-member', roomId: parent.id, memberBotId: 'bot-dot', accountId: 'acc-dot' },
          items: [
            {
              id: 'out-1',
              target: { kind: 'room-member', roomId: parent.id, memberBotId: 'bot-dot', accountId: 'acc-dot' },
              text: 'queued parent follow-up',
              status: 'queued',
              createdAt: new Date(10).toISOString(),
              updatedAt: new Date(10).toISOString()
            }
          ],
          paused: { reason: 'round-limit', at: new Date(10).toISOString() }
        }
      }
    })
    useSchedulesStore.setState({
      schedules: [
        {
          id: 'sched-1',
          name: 'Parent daily check',
          enabled: true,
          target: { kind: 'room', id: parent.id },
          prompt: 'Daily summary',
          schedule: { kind: 'daily', time: '09:00' },
          timezone: 'UTC',
          nextRunAt: null,
          lastRunAt: null,
          lastFiredSlot: null,
          missedRunPolicy: 'skip',
          graceMinutes: 30,
          createdAt: new Date(1).toISOString(),
          updatedAt: new Date(1).toISOString()
        }
      ]
    })

    const branched = (await branchRoom(parent.id, 'm2'))!
    const state = useRooms.getState()

    expect(sendMessage).not.toHaveBeenCalled()
    expect(workspaceManage).not.toHaveBeenCalled()
    expect(isRoomRunning(branched.id)).toBe(false)
    expect(state.speakers[branched.id]).toBeUndefined()
    expect(state.liveReplies[branched.id]).toBeUndefined()
    expect(state.turnProgress[branched.id]).toBeUndefined()
    expect(state.roundLimitPauses[branched.id]).toBeUndefined()
    expect(state.errors[branched.id]).toBeUndefined()

    // Parent runtime state remains intact.
    expect(state.speakers[parent.id]).toBe('Muse')
    expect(state.roundLimitPauses[parent.id]?.limit).toBe(10)

    expect(selectRoomOutboxQueues(parent.id)(useOutboxStore.getState())).toHaveLength(1)
    expect(selectRoomOutboxQueues(branched.id)(useOutboxStore.getState())).toEqual([])
    expect(useSchedulesStore.getState().schedules.filter((s) => s.target.kind === 'room' && s.target.id === branched.id)).toEqual([])
  })

  it('refuses to branch PeerSync (non-local), coordinator, Slack-forked, or Slack-bound rooms', async () => {
    const local = seedParentRoom()
    const coordinator = seedParentRoom({ id: 'room-coord', coordinatorId: 'bot-muse' })
    const slackFork = seedParentRoom({ id: 'room-slack-fork', slackParent: 'room-parent', slackThread: '1.0', slackChannel: 'C1' })
    const slackBound = seedParentRoom({ id: 'room-slack-bound' })

    useRooms.setState({
      rooms: [local, coordinator, slackFork, slackBound],
      slackDestinations: { 'room-slack-bound': { channel: 'C9' } }
    })

    expect(canBranchRoom(local, useRooms.getState())).toBe(true)
    expect(canBranchRoomById(local.id)).toBe(true)
    expect(canBranchRoomById('peersync-room-abc')).toBe(false)
    expect(await branchRoom('peersync-room-abc', 'm2')).toBeUndefined()
    expect(canBranchRoomById(coordinator.id)).toBe(false)
    expect(await branchRoom(coordinator.id, 'm2')).toBeUndefined()
    expect(canBranchRoomById(slackFork.id)).toBe(false)
    expect(await branchRoom(slackFork.id, 'm2')).toBeUndefined()
    expect(canBranchRoomById(slackBound.id)).toBe(false)
    expect(await branchRoom(slackBound.id, 'm2')).toBeUndefined()
    expect(await branchRoom(local.id, 'nonexistent-message')).toBeUndefined()

    // PeerSync multi-owner room UI never mounts local RoomView branching controls.
    const peerRoomViewSrc = readFileSync(new URL('../components/peers/PeerRoomView.tsx', import.meta.url), 'utf8')
    expect(peerRoomViewSrc).not.toContain('branchRoom')
    expect(peerRoomViewSrc).not.toContain('room-branch-from-here')
  })

  it('resolves parent link when parent exists and degrades cleanly when parent is deleted', async () => {
    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })
    const branched = (await branchRoom(parent.id, 'm1'))!

    expect(getBranchParentRoom(branched)?.id).toBe(parent.id)

    deleteRoom(parent.id)
    const survivingBranch = useRooms.getState().rooms.find((r) => r.id === branched.id)
    expect(survivingBranch).toBeDefined()
    expect(getBranchParentRoom(survivingBranch)).toBeUndefined()
    expect(survivingBranch?.branchOrigin?.parentRoomTitle).toBe('Budget Review')
  })

  it('sends a user-confirmed assistant conclusion back to the parent with provenance and never auto-sends', async () => {
    const { sent, sendMessage } = mockAdapter()
    vi.stubGlobal('window', {
      electron: {
        muse: { startSession: async () => ({ sessionId: 'branch-muse-session' }) }
      }
    })

    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })
    const branched = (await branchRoom(parent.id, 'm2'))!

    // Continue in the branch: only the @mentioned member runs with a fresh session and [0..k] context.
    await submitBrief(branched.id, '@Muse 如果预算减半呢？')
    expect(sent).toHaveLength(1)
    expect(sent[0]?.sessionId).toBe('branch-muse-session')
    expect(sent[0]?.text).toContain('100 万美元')
    expect(sent[0]?.text).not.toContain('POST_BRANCH_SECRET')
    expect(sent[0]?.text).not.toContain(parent.id)

    const afterTurn = useRooms.getState().rooms.find((r) => r.id === branched.id)!
    const conclusionMsg = afterTurn.messages.at(-1)!
    expect(conclusionMsg.author).toBe('Muse')
    expect(conclusionMsg.final).toBe(true)
    expect(defaultBranchConclusionId(afterTurn)).toBe(conclusionMsg.id)
    expect(listBranchConclusionCandidates(afterTurn).some((c) => c.message.id === conclusionMsg.id)).toBe(true)

    sendMessage.mockClear()
    const parentCountBefore = useRooms.getState().rooms.find((r) => r.id === parent.id)!.messages.length
    const result = sendBranchConclusionToParent(branched.id, conclusionMsg.id)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    // Never triggers a bot turn in the parent room.
    expect(sendMessage).not.toHaveBeenCalled()
    expect(isRoomRunning(parent.id)).toBe(false)

    const updatedParent = useRooms.getState().rooms.find((r) => r.id === parent.id)!
    expect(updatedParent.messages).toHaveLength(parentCountBefore + 1)
    const posted = updatedParent.messages.at(-1)!
    expect(posted.id).toBe(result.message.id)
    expect(posted.author).toBe('User')
    expect(isHumanRoomMessage(posted)).toBe(true)
    expect(posted.text).toBe(`[Branch: ${afterTurn.title} · Muse]\n\nBranch conclusion ready.`)
    expect(posted.branchSource).toEqual({
      roomId: branched.id,
      roomTitle: afterTurn.title,
      messageId: conclusionMsg.id,
      author: 'Muse'
    })
    expect(updatedParent.memory?.coveredCount).toBe(updatedParent.messages.length)
  })

  it('handles missing parent, non-branch rooms, and non-assistant messages safely when sending conclusions', async () => {
    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })
    const branched = (await branchRoom(parent.id, 'm2'))!

    expect(sendBranchConclusionToParent(parent.id, 'm1')).toEqual({ ok: false, reason: 'not-a-branch' })
    expect(sendBranchConclusionToParent(branched.id, 'm0')).toEqual({ ok: false, reason: 'not-assistant-message' })
    expect(sendBranchConclusionToParent(branched.id, 'missing-id')).toEqual({ ok: false, reason: 'message-missing' })

    // Add a notice and a [TOOL] request to verify neither can be sent as a conclusion.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === branched.id ? {
        ...r,
        messages: [
          ...r.messages,
          { id: 'notice-1', author: 'BotArk', notice: true, text: 'Muse 本轮未送达。' },
          { id: 'tool-1', author: 'Muse', authorBotId: 'bot-muse', text: '[TOOL] {"name":"read","args":{}}' }
        ]
      } : r)
    }))
    expect(sendBranchConclusionToParent(branched.id, 'notice-1')).toEqual({ ok: false, reason: 'not-assistant-message' })
    expect(sendBranchConclusionToParent(branched.id, 'tool-1')).toEqual({ ok: false, reason: 'not-assistant-message' })

    const parentMessagesBefore = useRooms.getState().rooms.find((r) => r.id === parent.id)!.messages
    deleteRoom(parent.id)
    expect(sendBranchConclusionToParent(branched.id, 'm1')).toEqual({ ok: false, reason: 'parent-missing' })
    expect(parentMessagesBefore).toHaveLength(5)
  })

  it('round-trips branchOrigin and branchSource across persistence reload and rejects malformed branchOrigin', async () => {
    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })
    const branched = (await branchRoom(parent.id, 'm2'))!
    const sent = sendBranchConclusionToParent(branched.id, 'm1')
    expect(sent.ok).toBe(true)

    flushRoomPersistence()
    await useRooms.persist.rehydrate()

    const rehydratedBranch = useRooms.getState().rooms.find((r) => r.id === branched.id)
    const rehydratedParent = useRooms.getState().rooms.find((r) => r.id === parent.id)
    expect(rehydratedBranch?.branchOrigin).toEqual(branched.branchOrigin)
    expect(rehydratedBranch?.mode).toBe('manual')
    expect(rehydratedBranch?.messages.map((m) => m.id)).toEqual(['m0', 'm1', 'm2'])
    expect(rehydratedBranch?.memory?.coveredCount).toBe(3)
    expect(rehydratedParent?.messages.at(-1)?.branchSource).toEqual(sent.ok ? sent.message.branchSource : undefined)

    expect(normalizeRoomBranchOrigin({ parentRoomId: '', parentMessageId: 'm1' })).toBeUndefined()
    expect(normalizeRoomBranchOrigin({ parentRoomId: 'r1' })).toBeUndefined()
    expect(normalizeRoomBranchOrigin('bad')).toBeUndefined()
  })

  it('mirrors a compact branchOrigin into mobile snapshots while leaving the parent snapshot untouched', async () => {
    const parent = seedParentRoom()
    useRooms.setState({ rooms: [parent] })
    const build = createMobileSnapshotBuilder()

    const before = build(undefined, {})
    const branched = (await branchRoom(parent.id, 'm2'))!
    const afterBranch = build(undefined, {})

    const parentSnapBefore = before.rooms?.find((r) => r.id === parent.id)
    const parentSnapAfter = afterBranch.rooms?.find((r) => r.id === parent.id)
    const branchSnap = afterBranch.rooms?.find((r) => r.id === branched.id)

    // Parent snapshot object is structurally shared (untouched by branching).
    expect(parentSnapAfter).toBe(parentSnapBefore)
    expect(parentSnapAfter).not.toHaveProperty('branchOrigin')
    expect(branchSnap).toBeDefined()
    expect(branchSnap?.branchOrigin).toEqual({
      parentRoomId: parent.id,
      parentMessageId: 'm2',
      parentRoomTitle: parent.title,
      branchedAt: branched.branchOrigin!.branchedAt
    })
    // Desktop-internal fields stay off the mobile wire.
    expect(branchSnap?.branchOrigin).not.toHaveProperty('branchedAtMessageCount')
    expect(branchSnap?.mode).toBe('manual')

    // Adding branchOrigin to an existing room updates only that room's branchOrigin field.
    const sameRoomWithOrigin: CollabRoom = {
      ...useRooms.getState().rooms.find((r) => r.id === parent.id)!,
      branchOrigin: { parentRoomId: 'other-room', parentMessageId: 'x', branchedAtMessageCount: 1, branchedAt: 1 }
    }
    useRooms.setState((s) => ({ rooms: s.rooms.map((r) => r.id === parent.id ? sameRoomWithOrigin : r) }))
    const afterOriginEdit = build(undefined, {})
    expect(afterOriginEdit.rooms?.find((r) => r.id === parent.id)).toEqual({
      ...parentSnapBefore,
      branchOrigin: { parentRoomId: 'other-room', parentMessageId: 'x', branchedAt: 1 }
    })
    expect(afterOriginEdit.rooms?.find((r) => r.id === parent.id)?.messages).toBe(parentSnapBefore?.messages)
  })

  it('rebuildRoomMemory matches branch memory for the same truncated slice', () => {
    const parent = seedParentRoom()
    const branched = createBranchedRoom(parent, 'm2', { now: 777 })!
    const reference = rebuildRoomMemory({ ...branched, memory: parent.memory }, { now: 777 })
    expect(branched.memory).toEqual(reference.memory)
  })

  it('buildBranchConclusionMessage strips [FINAL] prefix and records provenance', () => {
    const parent = seedParentRoom()
    const branched = createBranchedRoom(parent, 'm4', { id: 'branch-final', now: 500 })!
    const built = buildBranchConclusionMessage(branched, 'm4', { id: 'post-out', now: 600 })
    expect(built).toEqual({
      ok: true,
      message: {
        id: 'post-out',
        author: 'User',
        text: `[Branch: ${branched.title} · Hermes]\n\nPOST_BRANCH_SECRET 最终方案已按 200 万定稿。`,
        branchSource: {
          roomId: 'branch-final',
          roomTitle: branched.title,
          messageId: 'm4',
          author: 'Hermes'
        },
        createdAt: 600
      }
    })
  })

  it.each(['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const)('provides non-empty translations with intact placeholders for all branch keys in %s', (locale: Locale) => {
    for (const key of BRANCH_I18N_KEYS) {
      const rendered = translate(locale, key)
      expect(rendered.trim().length, `${locale}:${key}`).toBeGreaterThan(0)
      if (locale !== 'en') {
        expect(rendered, `${locale}:${key} should be translated`).not.toBe(key)
      }
      const expectedSlots = (key.match(/\{[^{}]+\}/g) ?? []).sort()
      const actualSlots = (rendered.match(/\{[^{}]+\}/g) ?? []).sort()
      expect(actualSlots, `${locale}:${key}`).toEqual(expectedSlots)
    }
  })

  it('uses the standard Korean 본내기/볼내기 verb stem (U+BCF4) without U+BCC2 typos', () => {
    const sendKeys = [
      'Send conclusion…',
      'Send conclusion to parent room',
      'Send to parent',
      'Could not send this conclusion.',
      'Sent to {room}'
    ]
    for (const key of sendKeys) {
      const ko = translate('ko', key)
      expect(ko, key).not.toContain('\uBCC2')
      expect(ko, key).toContain('\uBCF4')
    }
    expect(translate('ko', 'Send conclusion…')).toBe(`결론 ${translate('ko', 'Send')}…`)
  })
})
