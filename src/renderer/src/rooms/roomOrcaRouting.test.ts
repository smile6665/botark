import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter, PlatformId } from '@adapters/types'
import type { OrcaRpcRequest, OrcaRpcResponse } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import type { CollabRoom } from './model'
import { getRoomBusyAccountKeys, isRoomRunning, stopRoom, submitBrief, useRooms } from './roomStore'

/**
 * Collaboration-room routing for Orca bots:
 *
 * - the first turn asks main for the member's dedicated chat (`ensureRoomChat`),
 * - the send carries that chat id as its session id,
 * - the persisted member session id is the dedicated chat id, and Home is
 *   never resolved for room traffic (main validates/creates chats itself).
 */
describe('Collaboration room Orca dedicated-chat routing', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  const originals = new Map<string, PlatformAdapter | undefined>()

  const listeners = new Set<AdapterListener & { id?: string }>()
  const sentMessages: OutgoingMessage[] = []
  const rpcCalls: OrcaRpcRequest[] = []
  let suppressOrcaReply = false
  const ensureReplacements = new Map<string, string>()
  let holdEnsure: Promise<OrcaRpcResponse> | undefined

  const replyFrom = (id: PlatformId): PlatformAdapter => ({
    id,
    name: id,
    listAccounts: async () => [],
    connect: async () => 'online',
    disconnect: async () => undefined,
    getStatus: () => 'online',
    subscribe: (l) => {
      const tagged = Object.assign(l, { id })
      listeners.add(tagged)
      return () => listeners.delete(tagged)
    },
    onMessage: (cb) =>
      replyFrom(id).subscribe((e) => {
        if (e.type === 'message') cb(e.message)
      }),
    sendMessage: async (msg) => {
      sentMessages.push(msg)
      const isOrca = id === 'orca'
      if (isOrca) {
        expect(msg.sessionId).toBeTruthy()
        expect(msg.sessionId).not.toBe('home-chat')
      }
      if (isOrca && suppressOrcaReply) {
        return { messageId: `req_${sentMessages.length}`, acceptedAt: Date.now(), sessionId: msg.sessionId }
      }
      // The reply is delivered on the room-turn conversation id, exactly as
      // memberReply's onMessage listener collects it.
      const replyText = isOrca ? 'Orca room reply [FINAL]' : '@Orcy please look at this'
      for (const l of listeners) {
        if (l.id !== id) continue
        l({
          type: 'message',
          message: {
            id: `m_${sentMessages.length}`,
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            sessionId: msg.sessionId,
            text: replyText,
            createdAt: Date.now()
          }
        })
      }
      return { messageId: `req_${sentMessages.length}`, acceptedAt: Date.now(), sessionId: msg.sessionId }
    }
  })

  const rpc = vi.fn(async (req: OrcaRpcRequest): Promise<OrcaRpcResponse> => {
    rpcCalls.push(req)
    if (req.op === 'ensureRoomChat') {
      if (holdEnsure) {
        const held = holdEnsure
        holdEnsure = undefined
        return held
      }
      // Main resolves/creates a dedicated chat; Home is never returned here
      // (enforced by orcaClient tests below).
      const requested = typeof req.chatId === 'string' ? req.chatId : undefined
      return { ok: true, data: { chatId: (requested && ensureReplacements.get(requested)) ?? requested ?? 'room-chat-1' } }
    }
    if (req.op === 'stopRun') return { ok: true, data: { stopped: true } }
    return { ok: true, data: {} }
  })

  const registryMap = () => adapterRegistry as unknown as { adapters: Map<string, PlatformAdapter> }

  beforeEach(() => {
    listeners.clear()
    sentMessages.length = 0
    rpcCalls.length = 0
    suppressOrcaReply = false
    holdEnsure = undefined
    ensureReplacements.clear()
    for (const platform of ['meta-muse', 'orca'] as const) {
      originals.set(platform, registryMap().adapters.get(platform))
      registryMap().adapters.set(platform, replyFrom(platform))
    }
    ;(globalThis as { window?: unknown }).window = {
      electron: {
        orca: { rpc }
      }
    }
    useRooms.setState({
      rooms: [],
      speakers: {},
      turnProgress: {},
      errors: {},
      externalAudiences: {}
    })
    useBotStore.setState({
      bots: [
        { id: 'bot_muse', name: 'Muse', platformId: 'meta-muse', accountIds: ['acc_m1'], activeAccountId: 'acc_m1' } as Bot,
        { id: 'bot_orca', name: 'Orcy', platformId: 'orca', accountIds: ['acc_o1'], activeAccountId: 'acc_o1' } as Bot
      ],
      accounts: {
        acc_m1: { id: 'acc_m1', platformId: 'meta-muse', displayName: 'Muse', handle: 'm', status: 'online' },
        acc_o1: { id: 'acc_o1', platformId: 'orca', displayName: 'Orcy', handle: 'o', status: 'online' }
      },
      typing: {},
      activity: {}
    })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    for (const [platform, adapter] of originals) {
      if (adapter) registryMap().adapters.set(platform, adapter)
      else registryMap().adapters.delete(platform)
    }
    originals.clear()
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  it('routes room turns through a dedicated chat and persists its id, never Home', async () => {
    const muse = { name: 'Muse', botId: 'bot_muse', platform: 'meta-muse' as const, accountId: 'acc_m1', cursor: 0 }
    const orcaMember = { name: 'Orcy', botId: 'bot_orca', platform: 'orca' as const, accountId: 'acc_o1', cursor: 0 }
    const room: CollabRoom = {
      id: 'room-orca', title: 'Orca room', brief: '', members: [muse, orcaMember], mode: 'auto', limit: 4, messages: []
    }
    useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))

    // Muse's reply mentions Orcy so a second turn goes to the Orca member.
    await submitBrief(room.id, `@${muse.name} hi`)
    const err = useRooms.getState().errors[room.id]
    expect(err ?? '').not.toContain('Orcy')
    const posted = useRooms.getState().rooms.find((r) => r.id === room.id)!.messages
    expect(posted.some((m) => m.author === 'Orcy' && m.text.includes('Orca room reply'))).toBe(true)

    expect(rpc).toHaveBeenCalled()
    const ensures = rpcCalls.filter((r) => r.op === 'ensureRoomChat')
    expect(ensures.length).toBeGreaterThanOrEqual(1)
    expect(sentMessages.length).toBeGreaterThanOrEqual(2)

    const orcaTurn = sentMessages.find((m) => m.conversationId.startsWith('room-turn-') && m.accountId === 'acc_o1')
    expect(orcaTurn).toBeTruthy()
    expect(orcaTurn?.sessionId).toBe('room-chat-1')
    expect(orcaTurn?.sessionId).not.toBe('home-chat')
    expect(orcaTurn?.text).toContain('Collaboration room')

    const after = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(after.members.find((m) => m.botId === 'bot_orca')?.sessionId).toBe('room-chat-1')

    // Follow-up turn reuses the persisted dedicated chat id.
    const ensureCount = rpcCalls.filter((r) => r.op === 'ensureRoomChat').length
    await submitBrief(room.id, `@Orcy again`)
    expect(sentMessages.at(-1)?.sessionId).toBe('room-chat-1')
    expect(rpcCalls.filter((r) => r.op === 'ensureRoomChat').length).toBe(ensureCount + 1)
  })

  it('resets cursor and full context when a stale Orca room chat is replaced', async () => {
    suppressOrcaReply = true
    ensureReplacements.set('stale-chat', 'fresh-chat')
    const orcaMember = {
      name: 'Orcy',
      botId: 'bot_orca',
      platform: 'orca' as const,
      accountId: 'acc_o1',
      sessionId: 'stale-chat',
      cursor: 3,
      briefKey: 'stale-brief'
    }
    const room: CollabRoom = {
      id: 'room-orca-replace',
      title: 'Orca replace room',
      brief: 'old brief',
      members: [orcaMember],
      mode: 'auto',
      limit: 2,
      messages: [
        { id: 'm1', author: 'User', text: 'EARLIER CONTEXT ALPHA' },
        { id: 'm2', author: 'Orcy', authorBotId: 'bot_orca', text: 'EARLIER REPLY BETA' },
        { id: 'm3', author: 'User', text: 'EARLIER CONTEXT GAMMA' }
      ]
    }
    useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))

    await submitBrief(room.id, '@Orcy please continue')

    const ensure = rpcCalls.find((r) => r.op === 'ensureRoomChat')
    expect(ensure).toMatchObject({ chatId: 'stale-chat', scope: room.id })
    const sent = sentMessages.at(-1)
    expect(sent?.sessionId).toBe('fresh-chat')
    // The brand-new chat must receive the full context, not a delta prompt.
    expect(sent?.text).toContain('EARLIER CONTEXT ALPHA')
    expect(sent?.text).toContain('EARLIER REPLY BETA')
    expect(sent?.text).toContain('EARLIER CONTEXT GAMMA')
    const afterMember = useRooms.getState().rooms.find((r) => r.id === room.id)!.members[0]!
    expect(afterMember.sessionId).toBe('fresh-chat')
    expect(afterMember.cursor).toBe(0)
    expect(afterMember.briefKey).toBeUndefined()
  })

  it('cancels the platform prep turn on Stop during ensureRoomChat without sending or sticking busy', async () => {
    const orcaMember = { name: 'Orcy', botId: 'bot_orca', platform: 'orca' as const, accountId: 'acc_o1', cursor: 0 }
    const room: CollabRoom = {
      id: 'room-orca-stop-prep', title: 'Orca stop prep', brief: '', members: [orcaMember], mode: 'auto', limit: 2, messages: []
    }
    useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))

    let finishEnsure!: (res: OrcaRpcResponse) => void
    const heldEnsure = new Promise<OrcaRpcResponse>((resolve) => { finishEnsure = resolve })
    holdEnsure = heldEnsure

    const running = submitBrief(room.id, '@Orcy start')
    await vi.waitFor(() => expect(rpcCalls.some((r) => r.op === 'ensureRoomChat')).toBe(true))
    expect(useRooms.getState().speakers[room.id]).toBe('Orcy')

    stopRoom(room.id)
    await running

    // Stop during preparation must tell main to cancel the in-flight ensureRoomChat.
    expect(rpcCalls.some((r) => r.op === 'stopRun' && r.accountId === 'acc_o1')).toBe(true)
    // Nothing was sent, and no busy/typing/speaker state is left behind.
    expect(sentMessages.filter((m) => m.accountId === 'acc_o1')).toHaveLength(0)
    const state = useRooms.getState()
    expect(state.speakers[room.id]).toBeUndefined()
    expect(state.liveReplies[room.id]).toBeUndefined()
    expect(state.turnProgress[room.id]).toBeUndefined()
    expect(state.errors[room.id]).toBeUndefined()
    expect(isRoomRunning(room.id)).toBe(false)
    expect(getRoomBusyAccountKeys().size).toBe(0)

    // A late ensureRoomChat resolution must not send, bind a session, or post an error.
    finishEnsure({ ok: true, data: { chatId: 'late-room-chat' } })
    await heldEnsure
    await Promise.resolve()
    expect(sentMessages.filter((m) => m.accountId === 'acc_o1')).toHaveLength(0)
    const after = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(after.members[0]?.sessionId).toBeUndefined()
    expect(after.messages.some((m) => m.notice)).toBe(false)

    // The member is immediately usable for a fresh turn.
    await submitBrief(room.id, '@Orcy try again')
    expect(sentMessages.filter((m) => m.accountId === 'acc_o1')).toHaveLength(1)
  })
})
