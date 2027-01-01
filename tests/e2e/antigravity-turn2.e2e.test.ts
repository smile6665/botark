import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import { AntigravityAdapter } from '@adapters/antigravity/AntigravityAdapter'
import type { IncomingMessage, PlatformAdapter } from '@adapters/types'
import { registerAntigravityIpc } from '@main/antigravity/antigravityIpc'
import {
  ANTIGRAVITY_API_ORIGIN,
  CASCADE_RUN_STATUS,
  CORTEX_STEP_STATUS,
  CORTEX_STEP_TYPE,
  MESSAGE_DELIVERY_STRATEGY
} from '@main/antigravity/antigravityProtocol'
import { partitionForAccount } from '@main/webContentsViewManager'
import { addRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'

interface RecordedRpc {
  method: string
  body: unknown[]
}

function validateSendUserCascadeMessage(body: unknown[]): string | null {
  const cascadeId = body[0]
  const messageText = body[1]
  const items = body[3]
  const deliveryStrategy = body[4]
  const continueExecution = body[5]
  const configOverrides = body[6]
  const clientMessageId = body[12]
  if (typeof cascadeId !== 'string' || !cascadeId) return 'cascade_id is required'
  const hasText = typeof messageText === 'string' && messageText.trim().length > 0
  const hasItems = Array.isArray(items) && items.length > 0
  if (continueExecution === true) {
    return hasText || hasItems ? 'continue_execution cannot accompany message_text or items' : null
  }
  if (!hasText && !hasItems) return 'message_text or items is required'
  if (
    deliveryStrategy !== MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION &&
    deliveryStrategy !== MESSAGE_DELIVERY_STRATEGY.WHEN_IDLE
  ) {
    return 'delivery_strategy must be NEXT_INVOCATION or WHEN_IDLE'
  }
  if (
    hasText &&
    hasItems &&
    items.length === 1 &&
    Array.isArray(items[0]) &&
    items[0].length === 1 &&
    items[0][0] === messageText
  ) {
    return 'plain message_text must not be duplicated into items'
  }
  if (
    configOverrides != null &&
    (!Array.isArray(configOverrides) || typeof configOverrides[0] !== 'number' || configOverrides[0] <= 0)
  ) {
    return 'config_overrides.model must be a positive enum'
  }
  if (clientMessageId != null && typeof clientMessageId !== 'string') return 'client_message_id must be a string'
  return null
}

function installMockAntigravityServer(accountId: string, replyFor: (text: string, turn: number) => string) {
  const ses = electronHarness.getSession(partitionForAccount(accountId))
  ses.cookies.items = [
    { name: 'SAPISID', value: 'fixture-sapisid', domain: '.google.com', path: '/' },
    { name: 'SID', value: 'fixture-sid', domain: '.google.com', path: '/' }
  ]
  const rpcs: RecordedRpc[] = []
  const trajectories = new Map<string, unknown[]>()

  ses.fetchResponder = async (url, init) => {
    if (!url.startsWith(`${ANTIGRAVITY_API_ORIGIN}/`)) throw new Error(`Unexpected URL ${url}`)
    const method = url.split('/').pop()!
    const body = JSON.parse(String(init?.body ?? '[]')) as unknown[]
    if (method === 'GetUserProfile') return Response.json(['agy@example.com', ['pro', 'Google AI Pro']])
    if (method === 'StartCascade') {
      const cascadeId = 'cascade-room-1'
      const text = String(body[1] ?? '')
      const clientMessageId = String(body[13] ?? '')
      const steps: unknown[] = []
      trajectories.set(cascadeId, steps)
      const userInput: unknown[] = [null, text]
      userInput[18] = clientMessageId
      const userStep: unknown[] = [CORTEX_STEP_TYPE.USER_INPUT, null, null, CORTEX_STEP_STATUS.DONE]
      userStep[18] = userInput
      const replyStep: unknown[] = [CORTEX_STEP_TYPE.PLANNER_RESPONSE, null, null, CORTEX_STEP_STATUS.DONE]
      replyStep[19] = [replyFor(text, 1)]
      steps.push(userStep, replyStep)
      rpcs.push({ method, body })
      return Response.json([cascadeId])
    }
    if (method === 'SendUserCascadeMessage') {
      rpcs.push({ method, body })
      const violation = validateSendUserCascadeMessage(body)
      if (violation) {
        return Response.json([3, 'Request contains an invalid argument.'], { status: 400 })
      }
      const cascadeId = String(body[0])
      const steps = trajectories.get(cascadeId)
      if (!steps) return Response.json([5, 'Conversation not found'], { status: 404 })
      const text = String(body[1] ?? '')
      const clientMessageId = String(body[12] ?? '')
      const userInput: unknown[] = [null, text]
      userInput[18] = clientMessageId
      const userStep: unknown[] = [CORTEX_STEP_TYPE.USER_INPUT, null, null, CORTEX_STEP_STATUS.DONE]
      userStep[18] = userInput
      const replyStep: unknown[] = [CORTEX_STEP_TYPE.PLANNER_RESPONSE, null, null, CORTEX_STEP_STATUS.DONE]
      replyStep[19] = [replyFor(text, steps.length / 2 + 1)]
      steps.push(userStep, replyStep)
      return Response.json([cascadeId])
    }
    if (method === 'StreamAgentStateUpdates') {
      const cascadeId = String(body[0])
      const steps = trajectories.get(cascadeId) ?? []
      const update: unknown[] = [cascadeId, 'traj-1', CASCADE_RUN_STATUS.IDLE]
      update[6] = [[steps.map((_, index) => index), steps, steps.length]]
      update[17] = true
      const wire = new TextEncoder().encode(JSON.stringify([[[update]], [0, 'OK']]))
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(wire)
          controller.close()
        }
      }), { status: 200 })
    }
    throw new Error(`Unexpected Antigravity RPC ${method}`)
  }
  return rpcs
}

describe('Antigravity multi-turn follow-ups (#167)', () => {
  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    registerAntigravityIpc(() => electronHarness.ensurePrimaryWindow() as unknown as Electron.BrowserWindow)
    electronHarness.ensurePrimaryWindow()
    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    useRooms.setState({ rooms: [], speakers: {}, turnProgress: {}, errors: {}, externalAudiences: {} })
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, groups: [{ id: 'g1', name: 'Workspace' }] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('completes 1-1 turn 2+ via SendUserCascadeMessage without gRPC 3', async () => {
    const accountId = 'acc_agy_1to1'
    const rpcs = installMockAntigravityServer(accountId, (text, turn) => `Turn ${turn} reply to: ${text}`)
    const agy = new AntigravityAdapter()
    await expect(agy.connect(accountId)).resolves.toBe('online')
    const received: IncomingMessage[] = []
    agy.onMessage((msg) => received.push(msg))

    const first = await agy.sendMessage({ accountId, conversationId: 'chat-1', text: 'Hello' })
    expect(first.sessionId).toBe('cascade-room-1')
    const second = await agy.sendMessage({
      accountId,
      conversationId: 'chat-1',
      sessionId: first.sessionId,
      text: 'Second message'
    })
    const third = await agy.sendMessage({
      accountId,
      conversationId: 'chat-1',
      sessionId: second.sessionId,
      text: 'Third message'
    })
    expect(third.sessionId).toBe('cascade-room-1')
    expect(received.map((m) => m.text)).toEqual([
      'Turn 1 reply to: Hello',
      'Turn 2 reply to: Second message',
      'Turn 3 reply to: Third message'
    ])
    expect(rpcs.map((r) => r.method)).toEqual(['StartCascade', 'SendUserCascadeMessage', 'SendUserCascadeMessage'])
    for (const rpc of rpcs.slice(1)) {
      expect(validateSendUserCascadeMessage(rpc.body)).toBeNull()
    }
  })

  it('completes Antigravity second turn in a collaboration room after a peer handoff', async () => {
    const accountId = 'acc_agy_room'
    const rpcs = installMockAntigravityServer(accountId, (_text, turn) =>
      turn === 1 ? 'Initial draft ready. @Peer please review.' : '[FINAL]\nAntigravity finalized after peer review'
    )
    const agy = new AntigravityAdapter()
    await agy.connect(accountId)

    let emitPeer!: (msg: IncomingMessage) => void
    const peer: PlatformAdapter = {
      id: 'dot',
      name: 'Peer',
      listAccounts: async () => [],
      connect: async () => 'online',
      disconnect: async () => {},
      getStatus: () => 'online',
      subscribe: () => () => {},
      onMessage: (listener) => {
        emitPeer = listener
        return () => {}
      },
      sendMessage: async (msg) => {
        emitPeer({
          id: 'peer-reply-1',
          conversationId: msg.conversationId,
          accountId: 'acc_peer',
          text: '@Agy looks good, please wrap up',
          createdAt: Date.now()
        })
        return { messageId: 'peer-1', acceptedAt: Date.now() }
      }
    }
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'antigravity' ? agy : peer))

    useBotStore.setState({
      bots: [
        { id: 'bot_agy', name: 'Agy', platformId: 'antigravity', accountIds: [accountId], activeAccountId: accountId } as Bot,
        { id: 'bot_peer', name: 'Peer', platformId: 'dot', accountIds: ['acc_peer'], activeAccountId: 'acc_peer' } as Bot
      ],
      accounts: {
        [accountId]: { id: accountId, platformId: 'antigravity', displayName: 'Agy', handle: 'agy@example.com', status: 'online' },
        acc_peer: { id: 'acc_peer', platformId: 'dot', displayName: 'Peer', handle: 'peer@dot.com', status: 'online' }
      }
    })

    const room = addRoom('Antigravity Turn 2 Room', ['bot_agy', 'bot_peer'], 'auto', 6)
    await submitBrief(room.id, '@Agy start a draft and review with @Peer')

    const updated = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(useRooms.getState().errors[room.id]).toBeUndefined()
    expect(updated.finalId).toBeDefined()
    expect(updated.messages.map((m) => m.author)).toEqual(['User', 'Agy', 'Peer', 'Agy'])
    expect(updated.messages.at(-1)?.text).toContain('Antigravity finalized after peer review')
    expect(updated.members.find((m) => m.botId === 'bot_agy')?.sessionId).toBe('cascade-room-1')
    expect(rpcs.map((r) => r.method)).toEqual(['StartCascade', 'SendUserCascadeMessage'])
    expect(rpcs[1]?.body[0]).toBe('cascade-room-1')
    expect(rpcs[1]?.body[4]).toBe(MESSAGE_DELIVERY_STRATEGY.NEXT_INVOCATION)
  })
})
