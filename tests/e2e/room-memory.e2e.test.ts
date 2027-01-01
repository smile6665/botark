import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter } from '@adapters/types'
import { MobileSnapshotJsonEncoder } from '@main/mobileSync/snapshotJson'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import {
  applyMobileSnapshotPatch,
  diffMobileSnapshots,
  parsePairingUri,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { roomMarkdown } from '@/rooms/model'
import { DEFAULT_PROMPT_MAX_CHARS } from '@/rooms/roomMemory'
import { addMemberToRoom, addRoom, continueRoom, flushRoomPersistence, roomRunFinished, submitBrief, useRooms } from '@/rooms/roomStore'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { useBotStore } from '@/store/botStore'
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
  replyFor: (message: OutgoingMessage, turn: number) => string,
  opts: { sessionId?: string; latencyMs?: number } = {}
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
      if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs))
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
      return {
        messageId: `${id}_sent_${turn}`,
        acceptedAt: Date.now(),
        sessionId: opts.sessionId ?? message.sessionId
      }
    }
  }
}

const bigCode = (tag: string) => `\`\`\`ts\nexport const ${tag} = ${'`'.repeat(0)}1;\n\`\`\`\n`.repeat(120)

describe('Issue #238 E2E: bounded per-room memory & sliding prompt window', () => {
  const persisted = new Map<string, string>()

  beforeEach(() => {
    electronHarness.reset()
    persisted.clear()
    vi.stubGlobal('localStorage', {
      get length() { return persisted.size },
      key: (i: number) => [...persisted.keys()][i] ?? null,
      getItem: (k: string) => persisted.get(k) ?? null,
      setItem: (k: string, v: string) => { persisted.set(k, String(v)) },
      removeItem: (k: string) => { persisted.delete(k) }
    })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, externalAudiences: {} })
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, groups: [{ id: 'g1', name: 'Workspace' }] })
  })

  afterEach(() => {
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('runs a 24-turn multi-bot room with [TOOL], [HANDOFF], Hark plain frame, persistence reload, and mobile snapshot parity', async () => {
    const workspaceRun = vi.fn().mockResolvedValue('Workspace notes: keep rollout behind flag rooms.memory')
    vi.stubGlobal('window', {
      electron: {
        muse: { startSession: async () => ({ sessionId: 'muse-e2e-sess' }) },
        hark: { rpc: async () => ({ ok: true, data: { conversationId: 'hark-e2e-conv' } }) },
        workspace: {
          manage: async () => ({ tools: [{ name: 'read', description: 'Read file', inputSchema: { type: 'object' } }] }),
          run: workspaceRun
        },
        workspacePortal: {
          manage: async () => ({ running: false })
        }
      }
    })

    let museTurns = 0
    let dotTurns = 0
    const muse = createAgent('meta-muse', 'Muse', (_msg, turn) => {
      museTurns = turn
      if (turn === 1) {
        return [
          '[DECISION] Use bounded per-room memory with zero extra LLM calls.',
          '[CONSTRAINT] Keep sharded persistence and mobile sync compatible.',
          'Primary module: `src/renderer/src/rooms/roomMemory.ts`.',
          '',
          '@Dot please read the workspace notes and audit the plan.',
          bigCode('musePlan')
        ].join('\n')
      }
      if (turn >= 8) return '[FINAL]\nRelease approved with room memory enabled.'
      return `[HANDOFF] ["dot"]\nFollow-up audit round ${turn}.\n\n${bigCode(`muse${turn}`)}`
    }, { sessionId: 'muse-e2e-sess' })

    const dot = createAgent('dot', 'Dot', (msg, turn) => {
      dotTurns = turn
      if (turn === 1 && !msg.text.includes('[Tool] Workspace notes')) {
        return '[TOOL] {"name":"read","args":{"path":"notes.md"}}'
      }
      return `@Hark please verify plain-frame context (round ${turn}).\n\n${bigCode(`dot${turn}`)}`
    }, { sessionId: 'dot-e2e-thread' })

    // Hark has no preset sessionId: it gets a plain assistant frame and relies on room memory past 20 messages.
    const hark = createAgent('hark', 'Hark', (msg, turn) => {
      if (turn >= 6) {
        return '@Muse plain frame retained all early decisions and artifacts.'
      }
      return `@Muse plain check ${turn} complete.\n\n${bigCode(`hark${turn}`)}`
    })

    vi.spyOn(adapterRegistry, 'list').mockReturnValue([muse, dot, hark])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'meta-muse' ? muse : id === 'dot' ? dot : id === 'hark' ? hark : undefined
    )
    useBotStore.setState({
      bots: [makeBot('muse', 'meta-muse', 'Muse'), makeBot('dot', 'dot', 'Dot'), makeBot('hark', 'hark', 'Hark')],
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: 'm', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'd', status: 'online' },
        acc_hark: { id: 'acc_hark', platformId: 'hark', displayName: 'Hark', handle: 'h', status: 'online' }
      }
    })

    const room = addRoom('Room Memory E2E', ['muse', 'dot', 'hark'], 'auto', 24)
    await submitBrief(room.id, '@Muse audit the room memory rollout', {
      references: [{ label: 'docs/rollout-plan.md', text: 'Rollout must preserve all six locales and routing markers.' }]
    })
    // Default relay loop-prevention caps pause long autonomous chains; continue to finish all 24 steps.
    while (useRooms.getState().roundLimitPauses[room.id]) {
      await continueRoom(room.id)
    }

    expect(museTurns).toBeGreaterThanOrEqual(8)
    expect(dotTurns).toBeGreaterThanOrEqual(8)
    expect(workspaceRun).toHaveBeenCalledOnce()

    const allPrompts = [...muse.prompts, ...dot.prompts, ...hark.prompts]
    expect(allPrompts.length).toBeGreaterThan(20)
    for (const msg of allPrompts) {
      expect(msg.text.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
    }

    // Hark plain frames never leak room protocol markers, even after >20 turns.
    expect(hark.prompts.length).toBeGreaterThanOrEqual(6)
    for (const msg of hark.prompts) {
      expect(msg.text).toContain('Please help with the user’s request')
      expect(msg.text).not.toMatch(/Collaboration room:|Members:|\[FINAL\]|\[HANDOFF\]|Bot IDs:/)
    }
    // First Hark turn (before its cursor advanced) received Muse's early decision & artifact in plain form.
    expect(hark.prompts[0]!.text).toContain('Use bounded per-room memory with zero extra LLM calls.')
    expect(hark.prompts[0]!.text).toContain('src/renderer/src/rooms/roomMemory.ts')

    // A bot joining after >20 messages is seeded from bounded room memory, not the truncated raw tail.
    const beforeJoin = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(beforeJoin.messages.length).toBeGreaterThan(20)
    expect(roomMarkdown(beforeJoin)).toContain('Release approved with room memory enabled.')
    const grok = createAgent('grok', 'Grok', () => '[FINAL]\nLate joiner confirmed the early decision and artifact.')
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
      id === 'grok' ? grok : id === 'meta-muse' ? muse : id === 'dot' ? dot : id === 'hark' ? hark : undefined
    )
    useBotStore.setState((s) => ({
      bots: [...s.bots, makeBot('grok', 'grok', 'Grok')],
      accounts: {
        ...s.accounts,
        acc_grok: { id: 'acc_grok', platformId: 'grok', displayName: 'Grok', handle: 'g', status: 'online' }
      }
    }))
    expect(addMemberToRoom(room.id, 'grok').ok).toBe(true)
    await submitBrief(room.id, '@Grok review the agreed plan so far')
    const lateJoinPrompt = grok.prompts[0]!.text
    expect(lateJoinPrompt).toContain('Use bounded per-room memory with zero extra LLM calls.')
    expect(lateJoinPrompt).toContain('Keep sharded persistence and mobile sync compatible.')
    expect(lateJoinPrompt).toContain('src/renderer/src/rooms/roomMemory.ts')
    expect(lateJoinPrompt.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)

    const settled = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(settled.messages.length).toBeGreaterThan(20)
    expect(settled.finalId).toBe(settled.messages.at(-1)?.id)
    expect(settled.memory?.coveredCount).toBe(settled.messages.length)
    expect(settled.members.find((m) => m.botId === 'muse')).toMatchObject({ sessionId: 'muse-e2e-sess' })
    expect(settled.members.find((m) => m.botId === 'muse')!.cursor).toBeGreaterThan(0)
    expect(settled.members.find((m) => m.botId === 'dot')!.cursor).toBeGreaterThan(0)
    expect(roomMarkdown(settled)).toContain('Late joiner confirmed the early decision and artifact.')
    expect(roomMarkdown(settled, beforeJoin.finalId)).toContain('Release approved with room memory enabled.')

    // Reload from sharded localStorage: bounded memory survives and matches mobile snapshot + canonical JSON encoder.
    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    const rehydrated = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(rehydrated.memory?.decisions.map((d) => d.text)).toContain('Use bounded per-room memory with zero extra LLM calls.')
    expect(rehydrated.memory?.artifacts.map((a) => a.ref)).toContain('src/renderer/src/rooms/roomMemory.ts')

    const snapshot = createMobileSnapshotBuilder()(undefined, {})
    const synced = snapshot.rooms?.find((r) => r.id === room.id)
    expect(synced?.messages.map((m) => m.id)).toEqual(rehydrated.messages.slice(-60).map((m) => m.id))
    expect(synced?.memory?.decisions).toContain('[Muse] Use bounded per-room memory with zero extra LLM calls.')
    expect(synced?.memory?.artifacts).toContain('src/renderer/src/rooms/roomMemory.ts')
    const encoder = new MobileSnapshotJsonEncoder()
    expect(encoder.encodeSnapshotEvent(snapshot, 1, ['room-create-v1'])).toBe(
      JSON.stringify({ type: 'snapshot', snapshot, snapshotRevision: 1, capabilities: ['room-create-v1'] })
    )
  })

  it('streams bounded room memory to a paired mobile client created via room-create-v1 over incremental patches', async () => {
    let stopBridge: (() => void) | undefined
    let server: MobileSyncServer | undefined
    try {
      let step = 0
      const grok = createAgent('grok', 'Grok', () => {
        step++
        if (step === 1) return '[DECISION] Mobile rooms sync local memory.\nArtifact: `docs/mobile-memory.md`\n\n@Muse continue.'
        if (step >= 23) return '[FINAL]\nMobile sync verified.'
        return `@Muse mobile step ${step}\n\n${bigCode(`grok${step}`)}`
      }, { latencyMs: 2 })
      const muse = createAgent('meta-muse', 'Muse', () => {
        step++
        if (step >= 23) return '[FINAL]\nMobile sync verified.'
        return `@Grok ack ${step}\n\n${bigCode(`muse${step}`)}`
      }, { latencyMs: 2 })
      vi.spyOn(adapterRegistry, 'list').mockReturnValue([grok, muse])
      vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'grok' ? grok : id === 'meta-muse' ? muse : undefined))
      useBotStore.setState({
        bots: [makeBot('bot_grok', 'grok', 'Grok'), makeBot('bot_muse', 'meta-muse', 'Muse')],
        accounts: {
          acc_bot_grok: { id: 'acc_bot_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
          acc_bot_muse: { id: 'acc_bot_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
        }
      })

      let stateListener: ((state: import('@shared/mobileSync').MobileSyncStateView) => void) | undefined
      let createRoomListener: ((cmd: MobileRoomCreateCommand) => MobileRoomCreateResult) | undefined
      server = new MobileSyncServer({
        defaultPort: 0,
        onCreateRoom: async (cmd) => createRoomListener?.(cmd) ?? { ok: false, status: 503, code: 'unavailable', message: 'no renderer' },
        refreshSnapshot: async () => { stateListener?.({ ...server!.getState(), snapshotRequestId: 'refresh' }) },
        onStateChange: (st) => stateListener?.(st)
      })
      const pushSnapshot = vi.fn((update: MobileWorkspaceSnapshotUpdate) => {
        const { snapshotRequestId, publishSnapshot, syncEpoch, syncRevision, ...workspace } = update
        server!.updateSnapshot(workspace, snapshotRequestId ? Boolean(publishSnapshot) : true, {
          epoch: typeof syncEpoch === 'string' ? syncEpoch : undefined,
          revision: typeof syncRevision === 'number' ? syncRevision : undefined
        })
      })
      const pushSnapshotPatch = vi.fn((patch: MobileWorkspaceSnapshotPatch) => { server!.applySnapshotPatch(patch) })
      vi.stubGlobal('window', {
        electron: {
          mobileSync: {
            getState: async () => server!.getState(),
            pushSnapshot,
            pushSnapshotPatch,
            pushEvent: (ev: import('@shared/mobileSync').MobileBridgeLiveEvent) => server!.broadcastLiveEvent(ev),
            onStateChanged: (cb: typeof stateListener) => { stateListener = cb; return () => { stateListener = undefined } },
            onCommand: () => () => undefined,
            onSendCommand: () => () => undefined,
            onSendRoomCommand: () => () => undefined,
            onCreateRoomCommand: (cb: typeof createRoomListener) => { createRoomListener = cb; return () => { createRoomListener = undefined } }
          }
        }
      })
      stopBridge = startMobileSyncBridge()
      const started = await server.start()
      stateListener?.(server.getState())
      const pair = parsePairingUri(started.pairUri!)!
      const base = `http://127.0.0.1:${started.port}`

      const pairRes = await fetch(`${base}/api/mobile/v1/pair?caps=orca-platform-v1,extended-platforms-v1,room-create-v1,room-memory-v1,snapshot-patch-v1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: pair.token, deviceName: 'Memory Phone', deviceModel: 'iPhone' })
      })
      const paired = (await pairRes.json()) as { deviceToken: string }

      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}&caps=orca-platform-v1,extended-platforms-v1,room-create-v1,room-memory-v1,snapshot-patch-v1`)
      let phoneSnapshot: MobileWorkspaceSnapshot | undefined
      let revision = 0
      let unsubscribeRelayContinue: (() => void) | undefined
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('WS snapshot timeout')), 5_000)
          ws.on('message', (raw) => {
            const env = JSON.parse(String(raw)) as {
              type: string
              snapshot?: MobileWorkspaceSnapshot
              snapshotRevision?: number
              patch?: MobileWorkspaceSnapshotPatch
            }
            if (env.type === 'snapshot' && env.snapshot) {
              phoneSnapshot = env.snapshot
              revision = env.snapshotRevision ?? 0
              clearTimeout(timer)
              resolve()
            }
          })
          ws.on('error', reject)
        })

        let roomId = ''
        unsubscribeRelayContinue = useRooms.subscribe((state) => {
          if (roomId && state.roundLimitPauses[roomId] && !state.speakers[roomId]) {
            void continueRoom(roomId)
          }
        })
        const finalPromise = new Promise<MobileWorkspaceSnapshot>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Final room memory sync timeout')), 8_000)
          ws.on('message', (raw) => {
            const env = JSON.parse(String(raw)) as { type: string; patch?: MobileWorkspaceSnapshotPatch; snapshot?: MobileWorkspaceSnapshot }
            if (env.type === 'snapshot_patch' && env.patch && phoneSnapshot) {
              phoneSnapshot = applyMobileSnapshotPatch(phoneSnapshot, env.patch)
              revision = env.patch.revision
            } else if (env.type === 'snapshot' && env.snapshot) {
              phoneSnapshot = env.snapshot
            }
            const synced = phoneSnapshot?.rooms?.find((r) => r.id === roomId)
            if (synced?.isFinal) {
              clearTimeout(timer)
              resolve(phoneSnapshot!)
            }
          })
          void revision
        })

        const createRes = await fetch(`${base}/api/mobile/v1/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.deviceToken}` },
          body: JSON.stringify({
            title: 'Mobile Memory Run',
            goal: '[CONSTRAINT] Keep prompts bounded on mobile-created rooms. @Grok start',
            memberIds: ['bot_grok', 'bot_muse'],
            mode: 'auto',
            turnLimit: 24,
            clientRequestId: 'mem_e2e_mobile_1'
          })
        })
        expect(createRes.status).toBe(201)
        roomId = ((await createRes.json()) as { roomId: string }).roomId

        const finalSnap = await finalPromise
        unsubscribeRelayContinue?.()
        await roomRunFinished(roomId)
        const syncedRoom = finalSnap.rooms?.find((r) => r.id === roomId)
        const desktopRoom = useRooms.getState().rooms.find((r) => r.id === roomId)!
        expect(desktopRoom.messages.length).toBeGreaterThan(20)
        expect(syncedRoom?.memory?.decisions).toContain('[Grok] Mobile rooms sync local memory.')
        expect(syncedRoom?.memory?.artifacts).toContain('docs/mobile-memory.md')
        expect(syncedRoom?.memory?.notes).toBeUndefined()
        // Compact `room-memory-v1` wire form omits verbose digest / archivedDecisions.
        expect(syncedRoom?.memory && 'digest' in syncedRoom.memory).toBe(false)
        expect(syncedRoom?.memory && 'archivedDecisions' in syncedRoom.memory).toBe(false)
        for (const msg of [...grok.prompts, ...muse.prompts]) {
          expect(msg.text.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
        }
        const lateMuse = muse.prompts.at(-1)!.text
        expect(lateMuse).toContain('Mobile rooms sync local memory.')
        expect(lateMuse).toContain('docs/mobile-memory.md')
      } finally {
        unsubscribeRelayContinue?.()
        ws.terminate()
      }
    } finally {
      stopBridge?.()
      await server?.stop()
    }
  })
})
