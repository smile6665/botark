import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { roomMarkdown, turnPrompt, type CollabRoom, type RoomMember } from './model'
import { DEFAULT_MEMORY_MAX_CHARS, DEFAULT_PROMPT_MAX_CHARS } from './roomMemory'
import {
  appendSpontaneousBotMessage,
  clearRoomTranscript,
  continueRoom,
  flushRoomPersistence,
  resetRoomMemory,
  stopRoom,
  submitBrief,
  updateRoomMemoryNotes,
  useRooms
} from './roomStore'

const KEY = 'botark-collaboration-rooms'

function createMemoryStorage(maxShardChars = Infinity) {
  const map = new Map<string, string>()
  return {
    map,
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key.startsWith(`${KEY}:room:`) && value.length > maxShardChars) {
        throw new DOMException('Storage is full', 'QuotaExceededError')
      }
      map.set(key, String(value))
    },
    removeItem: (key: string) => { map.delete(key) }
  }
}

const roster: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 },
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', cursor: 0 }
]

describe('room memory store & sharded persistence integration', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage())
    const room: CollabRoom = {
      id: 'room-int', title: 'Memory Integration', members: roster, mode: 'auto', limit: 24, brief: '', messages: []
    }
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    useBotStore.setState({
      bots: roster.map((m) => ({
        id: m.botId, name: m.name, platformId: m.platform,
        accountIds: [m.accountId], activeAccountId: m.accountId
      } as Bot))
    })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('maintains bounded memory over a >20-turn run while preserving cursor advancement, session continuity, and routing', async () => {
    const prompts: Array<{ accountId: string; sessionId?: string; hermesSessionKey?: string; text: string }> = []
    const counters: Record<string, number> = {}
    let emit!: (msg: IncomingMessage) => void
    vi.stubGlobal('window', { electron: { muse: { startSession: async () => ({ sessionId: 'muse-sess-1' }) } } })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        prompts.push({
          accountId: msg.accountId,
          sessionId: msg.sessionId,
          hermesSessionKey: msg.hermesSessionKey,
          text: msg.text
        })
        const n = (counters[msg.accountId] = (counters[msg.accountId] ?? 0) + 1)
        const nextBot = msg.accountId === 'acc_muse' ? 'Dot' : msg.accountId === 'acc_dot' ? 'Grok' : 'Muse'
        const text = msg.accountId === 'acc_muse' && n === 1
          ? `[DECISION] Adopt deterministic room memory.\n[CONSTRAINT] Preserve [HANDOFF] markers.\nCreated \`src/renderer/src/rooms/roomMemory.ts\`.\n\n@${nextBot} please implement step ${n}.\n\n${'```ts\nconst patch = 1;\n```\n'.repeat(80)}`
          : n >= 8 && msg.accountId === 'acc_grok'
            ? '[FINAL]\nAll 24 steps verified against the agreed decision.'
            : `@${nextBot} step ${n} report\n\n${'```ts\nconst reportLine = "ok";\n```\n'.repeat(90)}`
        emit({ id: `r_${msg.accountId}_${n}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: n })
        // Dot returns a persistent thread session; Muse uses startSession; Grok stays sessionless.
        return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: msg.accountId === 'acc_dot' ? 'dot-thread-1' : msg.sessionId }
      }
    } as unknown as PlatformAdapter)

    await submitBrief('room-int', '@Muse start the 24-step implementation')
    // Default relay loop-prevention caps pause long autonomous chains; continue to finish all 24 steps.
    while (useRooms.getState().roundLimitPauses['room-int']) {
      await continueRoom('room-int')
    }

    const room = useRooms.getState().rooms[0]!
    expect(room.messages.length).toBeGreaterThan(20)
    expect(room.finalId).toBe(room.messages.at(-1)?.id)
    expect(room.memory?.coveredCount).toBe(room.messages.length)
    expect(JSON.stringify(room.memory).length).toBeLessThanOrEqual(DEFAULT_MEMORY_MAX_CHARS + 1_000)

    // Session-backed members advance cursors and reuse upstream sessions; sessionless Grok keeps cursor 0.
    expect(room.members.find((m) => m.botId === 'muse')).toMatchObject({ sessionId: 'muse-sess-1' })
    expect(room.members.find((m) => m.botId === 'muse')!.cursor).toBeGreaterThan(0)
    expect(room.members.find((m) => m.botId === 'dot')).toMatchObject({ sessionId: 'dot-thread-1' })
    expect(room.members.find((m) => m.botId === 'grok')?.cursor).toBe(0)
    expect(prompts.filter((p) => p.accountId === 'acc_muse').slice(1).every((p) => p.sessionId === 'muse-sess-1')).toBe(true)

    // Every dispatched prompt respects the hard budget, and late sessionless turns retain early decisions/artifacts.
    for (const p of prompts) expect(p.text.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
    const lateGrok = prompts.filter((p) => p.accountId === 'acc_grok').at(-1)!
    expect(lateGrok.text).toContain('Adopt deterministic room memory.')
    expect(lateGrok.text).toContain('Preserve [HANDOFF] markers.')
    expect(lateGrok.text).toContain('src/renderer/src/rooms/roomMemory.ts')
    expect(roomMarkdown(room)).toContain('All 24 steps verified against the agreed decision.')
  })

  it('surfaces missed peer decisions when more than a recent window of messages arrive since a session member cursor', () => {
    const messages = [
      { id: 'm0', author: 'User', text: 'Coordinate the release' },
      { id: 'm1', author: 'Muse', authorBotId: 'muse', text: 'My earlier turn already in Muse session' },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `peer_${i}`,
        author: 'Dot',
        authorBotId: 'dot',
        text: i === 2
          ? '[DECISION] Pin Electron 45.7 for release.\nSee `build/release-45.md`.'
          : `Peer update ${i}\n\n${'x'.repeat(2_000)}`
      }))
    ]
    const base = useRooms.getState().rooms[0]!
    const sessionMuse: RoomMember = { ...roster[0]!, sessionId: 'sess-1', cursor: 2 }
    const prompt = turnPrompt({ ...base, messages }, sessionMuse, messages.at(-1))
    expect(prompt).toContain('Pin Electron 45.7 for release.')
    expect(prompt).toContain('build/release-45.md')
    expect(prompt).not.toContain('My earlier turn already in Muse session')
    expect(prompt.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
  })

  it('persists room memory across reload and retains early decisions even when shard quota compaction trims message bodies', async () => {
    const storage = createMemoryStorage(6_000)
    vi.stubGlobal('localStorage', storage)
    const messages = [
      { id: 'early_u', author: 'User', text: 'Plan the storage migration' },
      { id: 'early_d', author: 'Muse', authorBotId: 'muse', text: '[DECISION] Use per-room sharded keys.\nSpec: `docs/sharding-spec.md`' },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `bulk_${i}`,
        author: 'Dot',
        authorBotId: 'dot',
        text: `Report ${i}\n\n${'Z'.repeat(2_000)}`
      }))
    ]
    useRooms.setState((s) => ({
      rooms: [{ ...s.rooms[0]!, messages: messages.slice(0, 2) }]
    }))
    resetRoomMemory('room-int')
    updateRoomMemoryNotes('room-int', 'Keep pinned rule across reloads')
    flushRoomPersistence()

    await useRooms.persist.rehydrate()
    const restored = useRooms.getState().rooms[0]!
    expect(restored.memory?.notes).toBe('Keep pinned rule across reloads')
    expect(restored.memory?.decisions.map((d) => d.text)).toContain('Use per-room sharded keys.')

    // Now simulate a large transcript hitting shard quota compaction during flush.
    for (const bulk of messages.slice(2)) appendSpontaneousBotMessage('dot', bulk.text)
    flushRoomPersistence()
    await useRooms.persist.rehydrate()

    const compacted = useRooms.getState().rooms[0]!
    expect(compacted.messages.length).toBeLessThan(messages.length)
    expect(compacted.memory?.decisions.map((d) => d.text)).toContain('Use per-room sharded keys.')
    expect(compacted.memory?.artifacts.map((a) => a.ref)).toContain('docs/sharding-spec.md')
    const prompt = turnPrompt(compacted, { ...roster[2]!, cursor: 0 })
    expect(prompt).toContain('Use per-room sharded keys.')
    expect(prompt).toContain('docs/sharding-spec.md')
    expect(prompt).toContain('Keep pinned rule across reloads')

    resetRoomMemory('room-int')
    expect(useRooms.getState().rooms[0]?.memory?.notes).toBeUndefined()
    clearRoomTranscript('room-int')
    expect(useRooms.getState().rooms[0]?.memory).toBeUndefined()
    expect(storage.getItem(KEY)).toBeTruthy()
  })

  it('resets cursor and sends full framing, brief, and memory after an adapter rotates the upstream sessionId', async () => {
    const prompts: OutgoingMessage[] = []
    let emit!: (msg: IncomingMessage) => void
    let rotate = false
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => { emit = listener; return () => {} },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        prompts.push(msg)
        const n = prompts.length
        const text = n === 1
          ? '[DECISION] Keep rotated sessions seeded from room memory.\nArtifact: `docs/rotation.md`\n\n@Dot noted.'
          : msg.accountId === 'acc_muse' ? '[FINAL]\nRotation verified.' : 'Ack.'
        emit({ id: `rot_${n}`, conversationId: msg.conversationId, accountId: msg.accountId, text, createdAt: n })
        const rotatedSession = msg.accountId === 'acc_muse' && rotate ? 'muse-sess-rotated' : msg.sessionId
        return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: rotatedSession }
      }
    } as unknown as PlatformAdapter)

    // Seed Muse with an established upstream session and early history.
    useRooms.setState((s) => ({
      rooms: [{
        ...s.rooms[0]!,
        members: s.rooms[0]!.members.map((m) => m.botId === 'muse' ? { ...m, sessionId: 'muse-sess-original' } : m)
      }]
    }))
    await submitBrief('room-int', '@Muse establish the decision')
    expect(prompts[0]?.sessionId).toBe('muse-sess-original')
    expect(useRooms.getState().rooms[0]?.members[0]?.cursor).toBeGreaterThan(0)

    rotate = true
    const secondBrief = 'Follow-up brief with critical middle requirement: '.concat('must preserve routing markers. '.repeat(12))
    await submitBrief('room-int', `@Muse ${secondBrief}`)

    const musePrompts = prompts.filter((p) => p.accountId === 'acc_muse')
    const rotationTurn = musePrompts[1]!
    expect(rotationTurn.sessionId).toBe('muse-sess-original')
    const afterRotation = useRooms.getState().rooms[0]!.members[0]!
    expect(afterRotation.sessionId).toBe('muse-sess-rotated')
    expect(afterRotation.cursor).toBe(0)

    // Next turn on the rotated empty session must receive full framing, full brief, and room memory.
    rotate = false
    await submitBrief('room-int', '@Muse confirm the plan on the new session')
    const nextTurn = prompts.filter((p) => p.accountId === 'acc_muse').at(-1)!
    expect(nextTurn.sessionId).toBe('muse-sess-rotated')
    expect(nextTurn.text).toContain('To ask a teammate to speak next')
    expect(nextTurn.text).not.toContain('(full brief earlier in session)')
    expect(nextTurn.text).toContain('Keep rotated sessions seeded from room memory.')
    expect(nextTurn.text).toContain('docs/rotation.md')
  })
})
