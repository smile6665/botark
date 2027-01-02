import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string; method?: string }) => {
    if (req.op === 'listAgents') return { ok: true, data: { agents: [{ agentId: 'agent-research', name: 'Research Bot' }] } }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
    if (req.op === 'sendUserMessage') return { ok: true }
    if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: 'grok:ok' }] } }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

const qwenComplete = vi.hoisted(() => vi.fn())
vi.mock('@main/qwen/qwenStore', () => ({ listAccounts: () => ['qwen_1'] }))
vi.mock('@main/qwen/qwenClient', () => ({ isolatedQwenComplete: qwenComplete }))
vi.mock('@main/gemini/geminiStore', () => ({ listAccounts: () => [] }))
vi.mock('@main/doubao/doubaoStore', () => ({ listAccounts: () => [] }))

const museHarness = vi.hoisted(() => ({
  busySessions: new Set<string>(),
  sessionStarts: 0,
  streams: [] as Array<{ sessionId?: string; items: unknown }>,
  cancels: [] as string[],
  approvalDecides: 0,
  client: undefined as unknown
}))
vi.mock('@main/muse/accountProxy', () => ({
  applyProxyToPartition: vi.fn(async () => undefined),
  loadAccountProxyUrl: vi.fn(async () => null),
  createProxyAgent: vi.fn(async () => undefined)
}))
vi.mock('@main/muse/museIpc', () => ({
  getSharedMuseNativeClient: () => museHarness.client,
  isSharedMuseSessionBusy: (_accountId: string, sessionId: string) => museHarness.busySessions.has(sessionId)
}))

import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchRendererRuntimeRequest
} from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { flushRoomPersistence, stopRoom, useRooms } from '@/rooms/roomStore'
import { handleDispatchRuntimeRequest } from '@/services/dispatchRuntimeBridge'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-multi-target-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function buildRooms(): CollabRoom[] {
  return [
    {
      id: 'room-squad',
      title: 'Launch Squad',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'alpha', name: 'Alpha', platform: 'qwen', accountId: 'acc_alpha', cursor: 0 }],
      messages: [{ id: 'old-1', author: 'Alpha', authorBotId: 'alpha', text: 'EARLIER PRIVATE HISTORY', createdAt: 1 }]
    },
    {
      id: 'room-secret',
      title: 'Secret Room',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'beta', name: 'Beta', platform: 'qwen', accountId: 'acc_beta', cursor: 0 }],
      messages: [{ id: 'sec-1', author: 'Beta', authorBotId: 'beta', text: 'OTHER ROOM SECRET', createdAt: 1 }]
    },
    {
      id: 'room-gemini-web',
      title: 'Gemini Web Room',
      mode: 'auto',
      limit: 4,
      brief: '',
      members: [{ botId: 'gw', name: 'GeminiWeb', platform: 'gemini-web', accountId: 'acc_gw', cursor: 0 }],
      messages: []
    }
  ]
}

describe('E2E: Dispatch MCP delegation to collaboration rooms and stateless API bots (#376)', () => {
  const clients: Client[] = []
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let originalSend: ((channel: string, ...args: unknown[]) => void) | undefined
  let adapterSpy: ReturnType<typeof vi.spyOn> | undefined

  beforeEach(() => {
    // `registerDispatchMcpIpc` is idempotent per process, so keep its handler across tests.
    electronHarness.reset({ preserveIpcHandlers: true })
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    qwenComplete.mockReset()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useRooms.setState({
      rooms: buildRooms(),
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
        { id: 'gw', name: 'GeminiWeb', platformId: 'gemini-web', accountIds: ['acc_gw'], activeAccountId: 'acc_gw' } as Bot
      ],
      accounts: {}
    })
    win = electronHarness.ensurePrimaryWindow()

    // Wire main -> renderer runtime requests to the real renderer handler backed by the real roomStore.
    originalSend = win.webContents.send.bind(win.webContents)
    win.webContents.send = (channel: string, ...args: unknown[]) => {
      originalSend?.(channel, ...args)
      if (channel !== DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL) return
      const [requestId, request] = args as [string, DispatchRendererRuntimeRequest]
      void handleDispatchRuntimeRequest(request).then((response) => {
        electronHarness.ipcListeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: win.webContents, senderFrame: win.webContents.mainFrame },
          requestId,
          response
        )
      })
    }

    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    if (originalSend) win.webContents.send = originalSend
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    adapterSpy?.mockRestore()
    adapterSpy = undefined
    setDispatchApprovalTimeoutMs(60_000)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('delegates to an allowlisted room (real room loop) and a stateless Qwen bot, refusing out-of-scope and Fo targets', async () => {
    const roomSent: OutgoingMessage[] = []
    let emit!: (msg: IncomingMessage) => void
    adapterSpy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => {
        emit = listener
        return () => undefined
      },
      sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
        roomSent.push(msg)
        emit({ ...msg, id: `r_${roomSent.length}`, text: '[FINAL] Launch checklist ready', createdAt: Date.now() })
        return { messageId: `receipt_${roomSent.length}`, acceptedAt: Date.now() }
      }
    } as unknown as PlatformAdapter)
    qwenComplete.mockImplementation(async (_accountId: string, task: string) => `qwen:${task}`)

    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'room', roomId: 'room-squad' },
        // Even if persisted into the allowlist, a Gemini Web room must stay hidden and refused (B1).
        { kind: 'room', roomId: 'room-gemini-web' }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    const client = await connectMcp(started.runtime.mcpUrl!, started.token!)
    clients.push(client)

    // list_agents surfaces all three target kinds with metadata; un-allowlisted and Gemini Web rooms stay hidden.
    const listed = parseResult(await client.callTool({ name: 'list_agents', arguments: {} }))
    const agents = listed['agents'] as Array<{ id: string; kind: string; platform: string }>
    expect(agents.map((a) => ({ id: a.id, kind: a.kind, platform: a.platform }))).toEqual([
      { id: 'acc-1:agent-research', kind: 'bot', platform: 'grok' },
      { id: 'bot:qwen:qwen_1', kind: 'bot', platform: 'qwen' },
      { id: 'room:room-squad', kind: 'room', platform: 'room' }
    ])
    expect(JSON.stringify(listed)).not.toContain('room-secret')
    expect(JSON.stringify(listed)).not.toContain('room-gemini-web')

    // Execution-layer refusal: a persisted Gemini Web room target fails with zero adapter sends.
    const gwRoomRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'room:room-gemini-web', task: 'Browse the web' }
      })
    )
    expect(gwRoomRes['status']).toBe('failed')
    expect(String(gwRoomRes['error'])).toMatch(/excluded from external dispatch delegation/)
    expect(roomSent).toHaveLength(0)
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-gemini-web')!.messages).toHaveLength(0)

    // Room delegation runs through the real room loop and returns only post-delegation replies.
    const roomRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'room:room-squad', task: 'Draft the launch checklist' }
      })
    )
    expect(roomRes['status']).toBe('completed')
    expect(roomRes['result']).toBe('Alpha: [FINAL] Launch checklist ready')
    expect(roomSent).toHaveLength(1)
    expect(roomSent[0]!.text).toContain('Draft the launch checklist')
    const roomJson = JSON.stringify(roomRes)
    expect(roomJson).not.toContain('EARLIER PRIVATE HISTORY')
    expect(roomJson).not.toContain('OTHER ROOM SECRET')
    // Other room transcripts are untouched.
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-secret')!.messages).toHaveLength(1)

    // Stateless Qwen bot delegation uses the isolated completion path.
    const qwenRes = parseResult(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'bot:qwen:qwen_1', task: 'Translate hello to French' }
      })
    )
    expect(qwenRes).toMatchObject({ status: 'completed', result: 'qwen:Translate hello to French' })
    expect(qwenComplete).toHaveBeenCalledWith('qwen_1', 'Translate hello to French', expect.any(AbortSignal))

    // Out-of-scope room and excluded Fo platform are refused.
    for (const agentId of ['room:room-secret', 'bot:fo:fo_1']) {
      const res = await client.callTool({ name: 'delegate_task', arguments: { agent_id: agentId, task: 'Nope' } })
      expect(res.isError).toBe(true)
      expect(parseResult(res)['error']).toBe('agent_not_allowed')
    }
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.filter((e) => e.decision === 'out_of_scope').map((e) => e.target).sort()).toEqual([
      'bot:fo:fo_1',
      'room:room-secret'
    ])
  })

  it('aborts an in-flight stateless bot delegation and room delegation when the token is revoked', async () => {
    const qwenStarted = deferred<void>()
    let qwenSignal: AbortSignal | undefined
    qwenComplete.mockImplementation((_accountId: string, _task: string, signal: AbortSignal) => {
      qwenSignal = signal
      qwenStarted.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    })
    const roomStarted = deferred<void>()
    let emit!: (msg: IncomingMessage) => void
    adapterSpy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (listener: typeof emit) => {
        emit = listener
        return () => undefined
      },
      sendMessage: (msg: OutgoingMessage): Promise<SendReceipt> => {
        roomStarted.resolve()
        return new Promise<SendReceipt>((_resolve, reject) => {
          msg.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
    } as unknown as PlatformAdapter)
    void emit

    await ipc({
      op: 'setAllowlist',
      targets: [
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'room', roomId: 'room-squad' }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const issuedQwen = await ipc({ op: 'issueToken', label: 'Qwen token', targets: [{ kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' }] })
    const issuedRoom = await ipc({ op: 'issueToken', label: 'Room token', targets: [{ kind: 'room', roomId: 'room-squad' }] })
    const started = await ipc({ op: 'start' })
    const qwenClient = await connectMcp(started.runtime.mcpUrl!, issuedQwen.issuedToken!.token)
    const roomClient = await connectMcp(started.runtime.mcpUrl!, issuedRoom.issuedToken!.token)
    clients.push(qwenClient, roomClient)

    const inflightQwen = qwenClient.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'bot:qwen:qwen_1', task: 'Long completion' }
    })
    await qwenStarted.promise
    await ipc({ op: 'revokeToken', tokenId: issuedQwen.issuedToken!.id })
    expect(qwenSignal?.aborted).toBe(true)
    await expect(inflightQwen).rejects.toThrow(/token_revoked|401/)

    const inflightRoom = roomClient.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'room:room-squad', task: 'Long room task' }
    })
    await roomStarted.promise
    await ipc({ op: 'revokeToken', tokenId: issuedRoom.issuedToken!.id })
    await expect(inflightRoom).rejects.toThrow(/token_revoked|401/)
    // The room run was stopped and is no longer busy.
    await vi.waitFor(() => expect(useRooms.getState().speakers['room-squad']).toBeUndefined())
  })

  it('continues an explicitly allowlisted Meta Muse conversation end-to-end: task-only append, no history leak, session_busy, and mode audit (#376)', async () => {
    const { EventEmitter } = await import('node:events')
    const { MuseChatChannel } = await import('@main/muse-native/chat')
    const CANARY = 'CANARY_E2E_PRIOR_HISTORY_9c1d'

    class E2eMuseGateway extends EventEmitter {
      private channelEmit?: (e: Record<string, unknown>) => void
      isReady(): boolean {
        return true
      }
      async connect(): Promise<void> {}
      async subscribe(
        method: string,
        params: Record<string, unknown>,
        onEvent: (e: Record<string, unknown>) => void
      ): Promise<{ ack: Promise<unknown>; done: Promise<void>; cancel: () => void }> {
        if (method === 'chat.subscribe') {
          this.channelEmit = onEvent
          return { ack: Promise.resolve({ ok: true }), done: new Promise<void>(() => undefined), cancel: () => undefined }
        }
        const sessionId = typeof params['session_id'] === 'string' ? params['session_id'] : undefined
        museHarness.streams.push({ sessionId, items: params['items'] })
        const userMessageId = `usr_${museHarness.streams.length}`
        const botMessageId = `bot_${museHarness.streams.length}`
        const ack = Promise.resolve({ session_id: sessionId, message_id: userMessageId })
        void ack.then(() => {
          setTimeout(() => {
            onEvent({
              type: 'event',
              event: 'delta.message_done',
              seq: 1,
              payload: {
                session_id: sessionId,
                message_id: botMessageId,
                user_message_id: userMessageId,
                status: 'completed',
                display_text: 'E2E continued reply: ship the beta on Friday.'
              }
            })
            this.channelEmit?.({
              type: 'event',
              event: 'agent.status',
              seq: 2,
              payload: { session_id: sessionId, activity_code: 'online' }
            })
          }, 0)
        })
        return { ack, done: new Promise<void>(() => undefined), cancel: () => undefined }
      }
      async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        if (method === 'sessions.list') {
          return {
            ok: true,
            result: {
              sessions: [
                { id: 'sess_launch', title: 'Launch plan', updated_at_ms: 1_800_000_002_000 },
                { id: 'sess_private', title: 'Private notes', updated_at_ms: 1_800_000_001_000 }
              ]
            }
          }
        }
        if (method === 'chat.history') {
          return {
            ok: true,
            result: {
              events: [
                { event: 'message.user', message_id: 'old_u1', occurred_at_ms: Date.now() - 60_000, payload: { display_text: 'old q' } },
                { event: 'message.assistant', message_id: 'old_a1', occurred_at_ms: Date.now() + 120_000, payload: { display_text: CANARY } }
              ]
            }
          }
        }
        if (method === 'session.start') {
          museHarness.sessionStarts += 1
          return { ok: true, result: { session_id: `muse_fresh_${museHarness.sessionStarts}` } }
        }
        if (method === 'chat.cancel') {
          if (typeof params['session_id'] === 'string') museHarness.cancels.push(params['session_id'])
          return { ok: true, result: {} }
        }
        if (method === 'egress.approval.decide') museHarness.approvalDecides += 1
        return { ok: true, result: {} }
      }
    }

    const gateway = new E2eMuseGateway()
    const chat = new MuseChatChannel(gateway as never)
    museHarness.client = { accountId: 'muse_1', nodeId: 'node_e2e', gateway, chat }
    museHarness.busySessions.clear()
    museHarness.sessionStarts = 0
    museHarness.streams = []
    museHarness.cancels = []
    museHarness.approvalDecides = 0
    electronHarness.getSession('persist:bothub-account-muse_1').cookies.items = [
      { name: 'hatch_sess', value: 'signed-in', domain: 'muse.ai' } as never
    ]
    useBotStore.setState({
      bots: [],
      accounts: { muse_1: { id: 'muse_1', platformId: 'meta-muse', status: 'online', label: 'Muse Work' } as never }
    })

    try {
      // Settings catalog offers both the fresh Muse target and each existing conversation individually.
      const catalog = await ipc({ op: 'listAgents' })
      const catalogIds = (catalog.agents ?? []).map((a) => a.id)
      expect(catalogIds).toContain('bot:meta-muse:muse_1')
      expect(catalogIds).toContain('session:meta-muse:muse_1:sess_launch')
      expect(catalogIds).toContain('session:meta-muse:muse_1:sess_private')

      await ipc({
        op: 'setAllowlist',
        targets: [
          { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
          { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_launch' }
        ]
      })
      await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
      const issuedContinue = await ipc({
        op: 'issueToken',
        label: 'Continue only',
        targets: [{ kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_launch' }]
      })
      const started = await ipc({ op: 'start' })
      expect(started.runtime.running).toBe(true)
      const client = await connectMcp(started.runtime.mcpUrl!, started.token!)
      const continueClient = await connectMcp(started.runtime.mcpUrl!, issuedContinue.issuedToken!.token)
      clients.push(client, continueClient)

      // list_agents marks fresh vs continue and shows only the allowlisted conversation's title.
      const listed = parseResult(await client.callTool({ name: 'list_agents', arguments: {} }))
      const agents = listed['agents'] as Array<{ id: string; kind: string; mode?: string; name: string }>
      expect(agents.find((a) => a.id === 'bot:meta-muse:muse_1')).toMatchObject({ kind: 'bot', mode: 'fresh' })
      expect(agents.find((a) => a.id === 'session:meta-muse:muse_1:sess_launch')).toMatchObject({
        kind: 'session',
        mode: 'continue',
        name: 'Launch plan'
      })
      expect(JSON.stringify(listed)).not.toContain('sess_private')

      // Continue-scoped token cannot reach the fresh target for the same account.
      const crossRes = await continueClient.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'bot:meta-muse:muse_1', task: 'Escalate' }
      })
      expect(crossRes.isError).toBe(true)
      expect(parseResult(crossRes)['error']).toBe('agent_not_allowed')

      // Busy conversation (user actively chatting in BotArk) is refused cleanly with zero sends.
      museHarness.busySessions.add('sess_launch')
      const busyRes = parseResult(
        await continueClient.callTool({
          name: 'delegate_task',
          arguments: { agent_id: 'session:meta-muse:muse_1:sess_launch', task: 'While user is typing' }
        })
      )
      expect(busyRes).toMatchObject({ status: 'failed', error_code: 'session_busy' })
      expect(museHarness.streams).toHaveLength(0)
      museHarness.busySessions.delete('sess_launch')

      // Delegation appends only the new task text to that exact session and returns only the new reply.
      const continued = parseResult(
        await continueClient.callTool({
          name: 'delegate_task',
          arguments: { agent_id: 'session:meta-muse:muse_1:sess_launch', task: 'When do we ship?' }
        })
      )
      expect(continued).toMatchObject({ status: 'completed', result: 'E2E continued reply: ship the beta on Friday.' })
      expect(JSON.stringify(continued)).not.toContain(CANARY)
      expect(museHarness.sessionStarts).toBe(0)
      expect(museHarness.streams).toEqual([
        { sessionId: 'sess_launch', items: [{ type: 'text', text: 'When do we ship?' }] }
      ])
      expect(museHarness.approvalDecides).toBe(0)

      // Audit log distinguishes continue vs fresh and records session_busy.
      const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
      const continueEntries = audit.filter((e) => e.tool === 'delegate_task' && e.targetMode === 'continue')
      expect(continueEntries.some((e) => e.outcome === 'ok')).toBe(true)
      expect(continueEntries.some((e) => e.errorCategory === 'session_busy')).toBe(true)
    } finally {
      chat.stop()
      museHarness.client = undefined
    }
  })
})
