import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { turnPrompt } from '@/rooms/model'
import {
  addRoom,
  branchRoom,
  deleteRoom,
  flushRoomPersistence,
  getBranchParentRoom,
  isRoomRunning,
  sendBranchConclusionToParent,
  stopRoom,
  submitBrief,
  useRooms
} from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'

describe('Area 3 (#272): Branch a local room from any message', () => {
  beforeEach(() => {
    electronHarness.reset()
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() { return storage.size },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)) },
      removeItem: (key: string) => { storage.delete(key) }
    })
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
    useBotStore.setState({
      bots: [
        { id: 'muse', name: 'Muse', platformId: 'dot', accountIds: ['acc_muse'], activeAccountId: 'acc_muse' } as Bot,
        { id: 'dot', name: 'Dot', platformId: 'dot', accountIds: ['acc_dot'], activeAccountId: 'acc_dot' } as Bot
      ],
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      messages: {},
      groups: [{ id: 'g1', name: 'Workspace' }]
    })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [] })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('branches from message k, isolates sessions/memory/prompts, sends confirmed conclusion back to parent, and survives reload', async () => {
    const sent: OutgoingMessage[] = []
    const listeners = new Set<(msg: IncomingMessage) => void>()
    const sendMessage = vi.fn(async (msg: OutgoingMessage): Promise<SendReceipt> => {
      sent.push(msg)
      let text: string
      if (msg.text.includes('Human brief: Draft launch plan')) {
        text = msg.accountId === 'acc_muse'
          ? 'Decision: keep initial launch budget at $1M. @Dot please review'
          : '[FINAL]\nPOST_BRANCH_ONLY final launch plan at $2M.'
      } else {
        text = '[FINAL]\nHalf-budget branch conclusion: focus on enterprise tier first.'
      }
      const sessionId = msg.sessionId ?? `sess-${msg.accountId}-${sent.length}`
      for (const emit of listeners) {
        emit({
          id: `r-${sent.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId,
          text,
          createdAt: 100 + sent.length
        })
      }
      return { messageId: `rcpt-${sent.length}`, acceptedAt: 100 + sent.length, sessionId }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: (msg: IncomingMessage) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      sendMessage
    } as unknown as PlatformAdapter)

    const workspaceManage = vi.fn(async () => ({ tools: [] }))
    vi.stubGlobal('window', { electron: { workspace: { manage: workspaceManage } } })

    // 1. Run parent room to completion (3 messages: User, Muse, Dot [FINAL]).
    const parent = addRoom('Launch Plan', ['muse', 'dot'], 'auto', 6)
    await submitBrief(parent.id, 'Draft launch plan')
    const parentAfter = useRooms.getState().rooms.find((r) => r.id === parent.id)!
    expect(parentAfter.messages).toHaveLength(3)
    expect(parentAfter.finalId).toBe(parentAfter.messages[2]!.id)
    expect(parentAfter.memory?.coveredCount).toBe(3)
    expect(parentAfter.members.every((m) => Boolean(m.sessionId) && Boolean(m.briefKey))).toBe(true)
    expect(parentAfter.members.map((m) => m.cursor)).toEqual([2, 3])

    // 2. Branch from Muse's first reply (index 1) before Dot's $2M final.
    sendMessage.mockClear()
    workspaceManage.mockClear()
    const branchPointId = parentAfter.messages[1]!.id
    const branched = (await branchRoom(parent.id, branchPointId))!
    expect(branched).toBeDefined()
    expect(branched.mode).toBe('manual')
    expect(branched.messages.map((m) => m.id)).toEqual(parentAfter.messages.slice(0, 2).map((m) => m.id))
    expect(branched.branchOrigin).toMatchObject({
      parentRoomId: parent.id,
      parentMessageId: branchPointId,
      branchedAtMessageCount: 2
    })
    expect(branched.members.every((m) => m.sessionId === undefined && m.cursor === 0 && m.briefKey === undefined)).toBe(true)
    expect(branched.memory?.coveredCount).toBe(2)
    expect(JSON.stringify(branched.memory)).not.toContain('POST_BRANCH_ONLY')
    expect(turnPrompt(branched, branched.members[0]!)).not.toContain('POST_BRANCH_ONLY')
    expect(turnPrompt(branched, branched.members[0]!)).not.toContain(parent.id)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(workspaceManage).not.toHaveBeenCalled()

    // 3. Run a half-budget premise in the branch: fresh session, no post-branch leakage.
    await submitBrief(branched.id, '@Muse What if the budget were half?')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    const branchTurnPrompt = sendMessage.mock.calls[0]![0]
    expect(branchTurnPrompt.sessionId).toBeUndefined()
    expect(branchTurnPrompt.text).toContain('keep initial launch budget at $1M')
    expect(branchTurnPrompt.text).toContain('What if the budget were half?')
    expect(branchTurnPrompt.text).not.toContain('POST_BRANCH_ONLY')
    expect(branchTurnPrompt.text).not.toContain(parent.id)

    const branchedAfter = useRooms.getState().rooms.find((r) => r.id === branched.id)!
    const conclusion = branchedAfter.messages.at(-1)!
    expect(conclusion.final).toBe(true)

    // 4. User-confirmed conclusion back to parent: user-attributed + provenance, no auto-turn.
    sendMessage.mockClear()
    const result = sendBranchConclusionToParent(branched.id, conclusion.id)
    expect(result.ok).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled()
    expect(isRoomRunning(parent.id)).toBe(false)

    const parentWithConclusion = useRooms.getState().rooms.find((r) => r.id === parent.id)!
    const posted = parentWithConclusion.messages.at(-1)!
    expect(posted.author).toBe('User')
    expect(posted.text).toContain('Half-budget branch conclusion: focus on enterprise tier first.')
    expect(posted.text).toContain(`[Branch: ${branchedAfter.title} · Muse]`)
    expect(posted.branchSource).toEqual({
      roomId: branched.id,
      roomTitle: branchedAfter.title,
      messageId: conclusion.id,
      author: 'Muse'
    })

    // 5. Persistence round-trip preserves branchOrigin and branchSource.
    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    const reloadedBranch = useRooms.getState().rooms.find((r) => r.id === branched.id)!
    const reloadedParent = useRooms.getState().rooms.find((r) => r.id === parent.id)!
    expect(reloadedBranch.branchOrigin).toEqual(branched.branchOrigin)
    expect(reloadedBranch.mode).toBe('manual')
    expect(reloadedParent.messages.at(-1)?.branchSource).toEqual(posted.branchSource)
    expect(getBranchParentRoom(reloadedBranch)?.id).toBe(parent.id)

    // 6. Deleted parent degrades cleanly.
    deleteRoom(parent.id)
    const orphanBranch = useRooms.getState().rooms.find((r) => r.id === branched.id)!
    expect(orphanBranch).toBeDefined()
    expect(getBranchParentRoom(orphanBranch)).toBeUndefined()
    expect(sendBranchConclusionToParent(orphanBranch.id, conclusion.id)).toEqual({ ok: false, reason: 'parent-missing' })
  })
})
