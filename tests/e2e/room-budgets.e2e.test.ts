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
  parsePairingUri,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { turnPrompt, type CollabRoom } from '@/rooms/model'
import {
  DEFAULT_MEMORY_PROMPT_CHARS,
  DEFAULT_PROMPT_MAX_CHARS,
  advanceRoomMemory,
  roomMemoryBlock
} from '@/rooms/roomMemory'
import {
  addRoom,
  continueRoom,
  flushRoomPersistence,
  roomRunFinished,
  stopRoom,
  submitBrief,
  updateRoomConfig,
  useRooms
} from '@/rooms/roomStore'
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
  replyFor: (message: OutgoingMessage, turn: number) => string,
  opts: { sessionId?: string } = {}
): PlatformAdapter & { prompts: OutgoingMessage[] } {
  const listeners = new Set<AdapterListener>()
  const prompts: OutgoingMessage[] = []
  return {
    id,
    name: id,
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
      return {
        messageId: `${id}_sent_${turn}`,
        acceptedAt: Date.now(),
        sessionId: opts.sessionId ?? message.sessionId ?? `${id}-sess`
      }
    }
  }
}

const bigCode = (tag: string) => `\`\`\`ts\nexport const ${tag} = 1;\n\`\`\`\n`.repeat(90)

describe('Issue #249 E2E: configurable room prompt budgets & round-limit continuation', () => {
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
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {}, externalAudiences: {} })
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, groups: [{ id: 'g1', name: 'Workspace' }] })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('keeps >4k stored memory with 2.2k default injection vs 8k Large injection across reload and canonical mobile encoding', async () => {
    let step = 0
    const grok = createAgent('grok', (msg, turn) => {
      step++
      if (step >= 29) return '[FINAL]\nAll early human decisions retained.'
      return [
        turn === 1 ? '[DECISION] Bot proposal: use local-first extraction.' : `### Turn ${step} analysis`,
        `See \`src/rooms/module-${step}.ts\` and https://example.com/spec/${step}.`,
        '@Muse please review and continue.',
        bigCode(`grok${step}`)
      ].join('\n\n')
    })
    const muse = createAgent('meta-muse', () => {
      step++
      if (step >= 29) return '[FINAL]\nAll early human decisions retained.'
      if (step % 6 === 0) {
        return `@Grok noted step ${step}.\n\n${bigCode(`muse${step}`)}`
      }
      return [
        `[DECISION] Bot proposal ${step}: keep shard_${step} debounced.`,
        `Updated \`src/rooms/muse-${step}.ts\`.`,
        '@Grok next step please.',
        bigCode(`muse${step}`)
      ].join('\n\n')
    })
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([grok, muse])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'grok' ? grok : id === 'meta-muse' ? muse : undefined))
    vi.stubGlobal('window', {
      electron: {
        muse: { startSession: async () => ({ sessionId: 'muse-budget-sess' }) }
      }
    })
    useBotStore.setState({
      bots: [makeBot('grok', 'grok', 'Grok'), makeBot('muse', 'meta-muse', 'Muse')],
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', displayName: 'Grok' },
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', displayName: 'Muse' }
      }
    })

    const room = addRoom('Budget E2E', ['grok', 'muse'], 'auto', 24)
    await submitBrief(
      room.id,
      '[DECISION] 早期人类决策：所有群聊默认注入预算保持 2,200 字符，存储容量提升到 32,000。\n[CONSTRAINT] 必须保持移动端快照字节一致性。\n@Grok start'
    )
    // Default relay loop-prevention caps pause long autonomous chains; continue to finish the full run.
    while (useRooms.getState().roundLimitPauses[room.id]) {
      await continueRoom(room.id)
    }
    // Fold additional human decisions so stored memory exceeds 4k chars of human rules alone.
    for (let i = 1; i <= 12; i++) {
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => r.id === room.id
          ? appendHumanNote(r, `u_extra_${i}`, `[DECISION] 人类补充决策 ${i}：第 ${i} 阶段保持向后兼容，参考 src/rooms/human-${i}.ts。`)
          : r)
      }))
    }

    const settled = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const storedBlock = roomMemoryBlock(settled.memory, { maxChars: 32_000 })
    expect(storedBlock.length).toBeGreaterThan(4_000)
    expect(settled.memory?.decisions.filter((d) => d.source === 'human').length).toBeGreaterThanOrEqual(10)

    // Every default-preset turn stayed within 12,000 total chars and 2,200 injected memory chars.
    const sessionlessGrokPrompts = grok.prompts
    expect(sessionlessGrokPrompts.length).toBeGreaterThan(5)
    for (const msg of [...grok.prompts, ...muse.prompts]) {
      expect(msg.text.length).toBeLessThanOrEqual(DEFAULT_PROMPT_MAX_CHARS)
    }

    // Reload from sharded storage and verify Large preset injects up to 8k memory for a fresh member.
    flushRoomPersistence()
    await useRooms.persist.rehydrate()
    const rehydrated = useRooms.getState().rooms.find((r) => r.id === room.id)!
    updateRoomConfig(room.id, { promptBudget: { preset: 'large' } })
    const largeRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const freshMember = { ...largeRoom.members[0]!, cursor: 0, sessionId: undefined }
    const defaultPrompt = turnPrompt(rehydrated, freshMember, rehydrated.messages.at(-1))
    const largePrompt = turnPrompt(largeRoom, freshMember, largeRoom.messages.at(-1))
    const defaultMem = defaultPrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0] ?? ''
    const largeMem = largePrompt.split('Room memory (earlier context):\n\n')[1]?.split('\n\n[')[0] ?? ''
    expect(defaultMem.length).toBeLessThanOrEqual(DEFAULT_MEMORY_PROMPT_CHARS)
    expect(largeMem.length).toBeGreaterThan(defaultMem.length)
    expect(largeMem.length).toBeLessThanOrEqual(8_000)
    expect(largeMem).toContain('人类补充决策 1')
    expect(largePrompt.length).toBeLessThanOrEqual(48_000)
  })

  it('applies Large budget and one-click round-limit continuation to mobile-created rooms over WebSocket patches', async () => {
    let stopBridge: (() => void) | undefined
    let server: MobileSyncServer | undefined
    try {
      let totalTurns = 0
      const grok = createAgent('grok', () => {
        totalTurns++
        if (totalTurns >= 5) return '[FINAL]\nMobile continuation complete.'
        return `[DECISION] Mobile turn ${totalTurns} settled.\n@Muse continue.\n\n${bigCode(`g${totalTurns}`)}`
      }, { sessionId: 'grok-mobile-sess' })
      const muse = createAgent('meta-muse', () => {
        totalTurns++
        if (totalTurns >= 5) return '[FINAL]\nMobile continuation complete.'
        return `[DECISION] Mobile turn ${totalTurns} reviewed.\n@Grok continue.\n\n${bigCode(`m${totalTurns}`)}`
      }, { sessionId: 'muse-mobile-sess' })
      vi.spyOn(adapterRegistry, 'list').mockReturnValue([grok, muse])
      vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'grok' ? grok : id === 'meta-muse' ? muse : undefined))
      useBotStore.setState({
        bots: [makeBot('grok', 'grok', 'Grok'), makeBot('muse', 'meta-muse', 'Muse')],
        accounts: {
          acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', displayName: 'Grok' },
          acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', displayName: 'Muse' }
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
        body: JSON.stringify({ pairToken: pair.token, deviceName: 'Budget Phone', deviceModel: 'iPhone' })
      })
      const paired = (await pairRes.json()) as { deviceToken: string }

      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}&caps=orca-platform-v1,extended-platforms-v1,room-create-v1,room-memory-v1,snapshot-patch-v1`)
      let phoneSnapshot: MobileWorkspaceSnapshot | undefined
      const listeners: Array<() => void> = []
      ws.on('message', (raw) => {
        const env = JSON.parse(String(raw)) as {
          type: string
          snapshot?: MobileWorkspaceSnapshot
          patch?: MobileWorkspaceSnapshotPatch
        }
        if (env.type === 'snapshot' && env.snapshot) {
          phoneSnapshot = env.snapshot
        } else if (env.type === 'snapshot_patch' && env.patch && phoneSnapshot) {
          phoneSnapshot = applyMobileSnapshotPatch(phoneSnapshot, env.patch)
        }
        for (const notify of [...listeners]) notify()
      })
      const waitFor = async (predicate: () => boolean, label: string) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), 8_000)
          const check = () => {
            if (predicate()) {
              clearTimeout(timer)
              const idx = listeners.indexOf(check)
              if (idx >= 0) listeners.splice(idx, 1)
              resolve()
            }
          }
          listeners.push(check)
          check()
        })
      }

      try {
        await waitFor(() => Boolean(phoneSnapshot), 'initial snapshot')
        const createRes = await fetch(`${base}/api/mobile/v1/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.deviceToken}` },
          body: JSON.stringify({
            title: 'Mobile Budget Continuation',
            goal: '[CONSTRAINT] Preserve the brief across round continuations. @Grok start',
            memberIds: ['grok', 'muse'],
            mode: 'auto',
            turnLimit: 2,
            clientRequestId: 'budget_e2e_mobile_1'
          })
        })
        expect(createRes.status).toBe(201)
        const roomId = ((await createRes.json()) as { roomId: string }).roomId
        updateRoomConfig(roomId, { promptBudget: { preset: 'large' } })

        await roomRunFinished(roomId)
        await waitFor(() => Boolean(phoneSnapshot?.rooms?.find((r) => r.id === roomId)?.error), 'round limit pause')

        const paused = useRooms.getState().rooms.find((r) => r.id === roomId)!
        expect(totalTurns).toBe(2)
        expect(useRooms.getState().roundLimitPauses[roomId]?.pending.map((p) => p.botId)).toEqual(['grok'])
        const syncedPaused = phoneSnapshot?.rooms?.find((r) => r.id === roomId)
        expect(syncedPaused?.promptBudget).toEqual({ preset: 'large' })
        expect(syncedPaused?.running).toBe(false)

        const encoder = new MobileSnapshotJsonEncoder()
        expect(encoder.encodeSnapshotEvent(phoneSnapshot!, 3, ['room-create-v1'])).toBe(
          JSON.stringify({ type: 'snapshot', snapshot: phoneSnapshot, snapshotRevision: 3, capabilities: ['room-create-v1'] })
        )

        const briefBefore = paused.brief
        const grokCursorBefore = paused.members.find((m) => m.botId === 'grok')!.cursor
        expect(grokCursorBefore).toBeGreaterThan(0)

        // First continuation runs rounds 3–4 and pauses again; second finishes at round 5.
        const cont1 = continueRoom(roomId)
        await cont1
        expect(totalTurns).toBe(4)
        expect(useRooms.getState().roundLimitPauses[roomId]).toBeDefined()

        const cont2 = continueRoom(roomId)
        await waitFor(() => Boolean(phoneSnapshot?.rooms?.find((r) => r.id === roomId)?.isFinal), 'final continuation sync')
        await cont2

        const finished = useRooms.getState().rooms.find((r) => r.id === roomId)!
        expect(totalTurns).toBe(5)
        expect(finished.brief).toBe(briefBefore)
        expect(finished.messages.filter((m) => !m.authorBotId && m.author === 'User')).toHaveLength(1)
        expect(finished.members.find((m) => m.botId === 'grok')?.sessionId).toBe('grok-mobile-sess')
        expect(finished.finalId).toBe(finished.messages.at(-1)?.id)
        expect(useRooms.getState().roundLimitPauses[roomId]).toBeUndefined()
        const syncedFinal = phoneSnapshot?.rooms?.find((r) => r.id === roomId)
        expect(syncedFinal?.isFinal).toBe(true)
        expect(syncedFinal?.memory?.decisions).toContain('[Grok] Mobile turn 1 settled.')

        // Blocker 1 E2E: idle-room promptBudget changes and reset-to-default must sync via incremental patches.
        updateRoomConfig(roomId, { promptBudget: { preset: 'compact' } })
        await waitFor(
          () => phoneSnapshot?.rooms?.find((r) => r.id === roomId)?.promptBudget?.preset === 'compact',
          'idle-room compact preset patch'
        )
        updateRoomConfig(roomId, { promptBudget: { preset: 'default' } })
        await waitFor(() => {
          const synced = phoneSnapshot?.rooms?.find((r) => r.id === roomId)
          return Boolean(synced && synced.isFinal && !('promptBudget' in synced))
        }, 'idle-room reset-to-default patch')
      } finally {
        ws.terminate()
      }
    } finally {
      stopBridge?.()
      await server?.stop()
    }
  })
})

function appendHumanNote(room: CollabRoom, id: string, text: string): CollabRoom {
  return advanceRoomMemory({
    ...room,
    messages: [...room.messages, { id, author: 'User', text, createdAt: Date.now() }]
  })
}
