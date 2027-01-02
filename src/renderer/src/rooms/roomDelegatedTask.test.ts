import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import {
  flushRoomPersistence,
  stopRoom,
  stopRoomIfOwned,
  submitBrief,
  submitDelegatedRoomTask,
  useRooms
} from './roomStore'
import { handleDispatchRuntimeRequest } from '@/services/dispatchRuntimeBridge'

function member(botId: string, name: string, platform: RoomMember['platform'] = 'qwen'): RoomMember {
  return { botId, name, platform, accountId: `acc_${botId}`, cursor: 0 }
}

function makeRoom(overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room_del',
    title: 'Delivery Squad',
    brief: '',
    members: [member('alpha', 'Alpha'), member('beta', 'Beta')],
    mode: 'auto',
    limit: 4,
    messages: [],
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function installAdapter(respond: (msg: OutgoingMessage) => Promise<string>) {
  const sent: OutgoingMessage[] = []
  let emit!: (msg: IncomingMessage) => void
  vi.spyOn(adapterRegistry, 'get').mockReturnValue({
    getStatus: () => 'online',
    onMessage: (listener: typeof emit) => {
      emit = listener
      return () => undefined
    },
    sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
      sent.push(msg)
      const text = await respond(msg)
      emit({ ...msg, text, createdAt: Date.now(), id: `reply_${sent.length}` })
      return { messageId: `receipt_${sent.length}`, acceptedAt: Date.now() }
    }
  } as unknown as PlatformAdapter)
  return sent
}

describe('submitDelegatedRoomTask (#376)', () => {
  beforeEach(() => {
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useRooms.setState({
      rooms: [],
      speakers: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      liveReplies: {},
      turnProgress: {}
    })
    useBotStore.setState({
      bots: [
        { id: 'alpha', name: 'Alpha', platformId: 'qwen', accountIds: ['acc_alpha'], activeAccountId: 'acc_alpha' } as Bot,
        { id: 'beta', name: 'Beta', platformId: 'qwen', accountIds: ['acc_beta'], activeAccountId: 'acc_beta' } as Bot,
        { id: 'caller', name: 'Caller', platformId: 'fo', accountIds: ['acc_caller'], activeAccountId: 'acc_caller' } as Bot
      ]
    })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('posts only the single task text and returns only replies appended after the delegated post', async () => {
    const priorHistory = { id: 'old_1', author: 'Alpha', authorBotId: 'alpha', text: 'PRIVATE EARLIER SECRET', createdAt: 1 }
    const otherRoom = makeRoom({
      id: 'room_other',
      title: 'Other Room',
      messages: [{ id: 'other_1', author: 'Beta', authorBotId: 'beta', text: 'OTHER ROOM DATA', createdAt: 1 }]
    })
    useRooms.setState({ rooms: [makeRoom({ messages: [priorHistory] }), otherRoom] })
    const sent = installAdapter(async () => '[FINAL] Delegated deliverable')

    const outcome = await submitDelegatedRoomTask('room_del', 'Draft the release checklist', { runTag: 'dispatch-room:t1' })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('Draft the release checklist')
    expect(outcome.replies.map((m) => m.text)).toEqual(['[FINAL] Delegated deliverable'])
    const serialized = JSON.stringify(outcome.replies)
    expect(serialized).not.toContain('PRIVATE EARLIER SECRET')
    expect(serialized).not.toContain('OTHER ROOM DATA')
    // Other room transcripts remain untouched.
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_other')!.messages).toHaveLength(1)
  })

  it('refuses an already-busy room with a clear error without interrupting the active turn', async () => {
    useRooms.setState({ rooms: [makeRoom()] })
    const gate = deferred<string>()
    const sent = installAdapter(async () => gate.promise)

    const userTurn = submitBrief('room_del', '@Alpha user turn in progress')
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const beforeCount = useRooms.getState().rooms[0]!.messages.length

    const outcome = await submitDelegatedRoomTask('room_del', 'External task', { runTag: 'dispatch-room:t2' })
    expect(outcome).toMatchObject({ ok: false, error: 'room_busy' })
    // No delegated post was appended and the user's turn is still running.
    expect(useRooms.getState().rooms[0]!.messages).toHaveLength(beforeCount)
    expect(sent).toHaveLength(1)

    gate.resolve('[FINAL] User turn done')
    await userTurn
    expect(useRooms.getState().rooms[0]!.messages.at(-1)?.text).toBe('[FINAL] User turn done')
  })

  it('refuses a paused room (round/relay/stall guard) without clearing the pause', async () => {
    useRooms.setState({
      rooms: [makeRoom()],
      roundLimitPauses: { room_del: { limit: 4, pending: [{ botId: 'alpha', triggerId: 'm1' }] } }
    })
    const sent = installAdapter(async () => '[FINAL] never')
    const outcome = await submitDelegatedRoomTask('room_del', 'External task', { runTag: 'dispatch-room:t3' })
    expect(outcome).toMatchObject({ ok: false, error: 'room_paused' })
    expect(sent).toHaveLength(0)
    expect(useRooms.getState().roundLimitPauses['room_del']).toBeDefined()
  })

  it('refuses a room with queued outbox messages instead of clearing the user queue', async () => {
    useRooms.setState({ rooms: [makeRoom()] })
    useOutboxStore.setState({
      queues: {
        'room:room_del:alpha': {
          key: 'room:room_del:alpha',
          target: { kind: 'room-member', roomId: 'room_del', memberBotId: 'alpha' },
          items: [
            {
              id: 'q1',
              target: { kind: 'room-member', roomId: 'room_del', memberBotId: 'alpha' },
              text: 'queued follow-up',
              status: 'queued',
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString()
            }
          ]
        }
      } as never
    })
    const sent = installAdapter(async () => '[FINAL] never')
    const outcome = await submitDelegatedRoomTask('room_del', 'External task', { runTag: 'dispatch-room:t4' })
    expect(outcome).toMatchObject({ ok: false, error: 'room_busy' })
    expect(sent).toHaveLength(0)
    expect(useOutboxStore.getState().queues['room:room_del:alpha']?.items).toHaveLength(1)
  })

  it('refuses rooms containing an excluded Fo member fail-closed', async () => {
    useRooms.setState({
      rooms: [makeRoom({ members: [member('alpha', 'Alpha'), member('caller', 'Caller', 'fo')] })]
    })
    const sent = installAdapter(async () => '[FINAL] never')
    const outcome = await submitDelegatedRoomTask('room_del', 'Book a table by phone', { runTag: 'dispatch-room:t5' })
    expect(outcome).toMatchObject({ ok: false, error: 'excluded_platform' })
    expect(sent).toHaveLength(0)
  })

  it('refuses rooms containing an excluded Gemini Web member fail-closed with zero sends (B1)', async () => {
    useBotStore.setState((s) => ({
      bots: [
        ...s.bots,
        { id: 'gw', name: 'GeminiWeb', platformId: 'gemini-web', accountIds: ['acc_gw'], activeAccountId: 'acc_gw' } as Bot
      ]
    }))
    useRooms.setState({
      rooms: [makeRoom({ members: [member('alpha', 'Alpha'), member('gw', 'GeminiWeb', 'gemini-web')] })]
    })
    const sent = installAdapter(async () => '[FINAL] never')
    const outcome = await submitDelegatedRoomTask('room_del', 'Search the web for news', { runTag: 'dispatch-room:t5gw' })
    expect(outcome).toMatchObject({ ok: false, error: 'excluded_platform' })
    expect(sent).toHaveLength(0)
    // No delegated post was appended to the room transcript.
    expect(useRooms.getState().rooms[0]!.messages).toHaveLength(0)
  })

  it('refuses empty, missing, and unmentioned manual-mode rooms with clear errors', async () => {
    useRooms.setState({ rooms: [makeRoom({ id: 'room_empty', members: [] }), makeRoom({ id: 'room_manual', mode: 'manual' })] })
    const sent = installAdapter(async () => '[FINAL] never')
    expect(await submitDelegatedRoomTask('room_empty', 'Hi', { runTag: 't' })).toMatchObject({ ok: false, error: 'room_empty' })
    expect(await submitDelegatedRoomTask('room_missing', 'Hi', { runTag: 't' })).toMatchObject({ ok: false, error: 'room_not_found' })
    expect(await submitDelegatedRoomTask('room_manual', 'Hi everyone', { runTag: 't' })).toMatchObject({
      ok: false,
      error: 'room_manual_mode'
    })
    expect(sent).toHaveLength(0)
  })

  it('stopRoomIfOwned aborts the delegated run but never stops a later user turn', async () => {
    useRooms.setState({ rooms: [makeRoom()] })
    const firstGate = deferred<string>()
    const secondGate = deferred<string>()
    let call = 0
    const sent = installAdapter(async (msg) => {
      call += 1
      const gate = call === 1 ? firstGate : secondGate
      return await new Promise<string>((resolve, reject) => {
        msg.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        void gate.promise.then(resolve)
      })
    })

    const delegated = submitDelegatedRoomTask('room_del', 'Delegated long task', { runTag: 'dispatch-room:owned' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    // A mismatched tag cannot stop the run.
    expect(stopRoomIfOwned('room_del', 'dispatch-room:other')).toBe(false)
    expect(stopRoomIfOwned('room_del', 'dispatch-room:owned')).toBe(true)
    await delegated

    // A subsequent user turn must not be stopped by a late abort of the old tag.
    const userTurn = submitBrief('room_del', '@Alpha follow-up')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(stopRoomIfOwned('room_del', 'dispatch-room:owned')).toBe(false)
    secondGate.resolve('[FINAL] User follow-up done')
    await userTurn
    expect(useRooms.getState().rooms[0]!.messages.at(-1)?.text).toBe('[FINAL] User follow-up done')
  })

  it('bridges run_room_task and owned stop_run through handleDispatchRuntimeRequest', async () => {
    useRooms.setState({ rooms: [makeRoom()] })
    installAdapter(async () => '[FINAL] Bridged reply')
    const res = await handleDispatchRuntimeRequest({
      op: 'run_room_task',
      roomId: 'room_del',
      task: 'Ship it',
      runTag: 'dispatch-room:bridge'
    })
    expect(res).toMatchObject({
      op: 'run_room_task',
      ok: true,
      result: { roomId: 'room_del', roomName: 'Delivery Squad', messages: [{ text: '[FINAL] Bridged reply' }] }
    })

    const busyErr = await handleDispatchRuntimeRequest({
      op: 'run_room_task',
      roomId: 'room_missing',
      task: 'Ship it',
      runTag: 'dispatch-room:bridge2'
    })
    expect(busyErr).toMatchObject({ op: 'run_room_task', ok: false, error: 'room_not_found' })
  })
})
