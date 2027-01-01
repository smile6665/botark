import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AntigravityAdapter } from '@adapters/antigravity/AntigravityAdapter'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { OrcaAdapter } from '@adapters/orca/OrcaAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener } from '@adapters/types'
import type { OrcaRpcRequest, OrcaRpcResponse } from '@shared/ipc'
import {
  applyMobileSnapshotPatch,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncStateView,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { startMobileSyncBridge } from './mobileSyncBridge'

let stop: (() => void) | undefined
let onAdapterEvent: AdapterListener
let onCommand: (command: MobileRelayCommand) => void
let onStateChanged: (status: MobileSyncStateView) => void
let onSendCommand: (command: MobileSendCommand) => MobileSendResult
let onSendRoomCommand: (command: MobileRoomSendCommand) => MobileSendResult
let onSendConclusionCommand: (command: MobileRoomSendConclusionCommand) => MobileRoomSendConclusionResult
let onCreateRoomCommand: (command: MobileRoomCreateCommand) => MobileRoomCreateResult
let onDecideDecisionCommand: (command: MobileDecisionDecideCommand) => Promise<MobileDecisionDecideResult> | MobileDecisionDecideResult
const accountId = 'snapshot-account'
const approval = { id: 'approval', status: 'pending', title: 'Fixture approval' }
const otherApproval = { id: 'other', status: 'pending', title: 'Other approval' }
const snapshots = vi.fn<(snapshot: MobileWorkspaceSnapshotUpdate) => void>()
const publishEvent = vi.fn()
let adapter: HermesAdapter

const noClient: MobileSyncStateView = {
  running: true, port: 19472, hosts: [], primaryHost: null, hostName: '', fingerprint: '',
  pairUri: null, pairExpiresAtMs: null, includeDirectCredentials: false,
  bindMode: 'all', tailscaleDetected: false, recommendTailscaleBind: false, devices: []
}
const connected: MobileSyncStateView = {
  ...noClient,
  devices: [{ deviceId: 'phone', deviceName: 'Phone', pairedAtMs: 1, lastSeenAtMs: 1, connected: true }]
}

beforeEach(() => {
  vi.useFakeTimers()
  snapshots.mockClear()
  publishEvent.mockClear()
  useBotStore.setState({
    accounts: { [accountId]: { id: accountId, platformId: 'hermes', status: 'online', handle: '', displayName: 'Fixture' } },
    groups: [{ id: 'group', name: 'Fixture group' }], collapsedGroups: {}
  })
  useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
  const unsubscribe = () => undefined
  vi.stubGlobal('window', { electron: { mobileSync: {
    pushSnapshot: snapshots,
    pushEvent: publishEvent,
    getState: async () => connected,
    onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
    onSendCommand: (listener: typeof onSendCommand) => { onSendCommand = listener; return unsubscribe },
    onSendRoomCommand: (listener: typeof onSendRoomCommand) => { onSendRoomCommand = listener; return unsubscribe },
    onSendConclusionCommand: (listener: typeof onSendConclusionCommand) => { onSendConclusionCommand = listener; return unsubscribe },
    onCreateRoomCommand: (listener: typeof onCreateRoomCommand) => { onCreateRoomCommand = listener; return unsubscribe },
    onDecideDecisionCommand: (listener: typeof onDecideDecisionCommand) => { onDecideDecisionCommand = listener; return unsubscribe },
    onCommand: (listener: typeof onCommand) => { onCommand = listener; return unsubscribe }
  } } })
  adapter = new HermesAdapter()
  vi.spyOn(adapterRegistry, 'list').mockReturnValue([adapter])
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  vi.spyOn(adapter, 'subscribe').mockImplementation((listener) => { onAdapterEvent = listener; return unsubscribe })
  stop = startMobileSyncBridge()
  onStateChanged(connected)
})

afterEach(() => {
  stop?.()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('mobile snapshots', () => {
  it('skips idle changes and answers explicit snapshot requests with the latest state', async () => {
    onStateChanged({ ...noClient, running: false })
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(4000)
    onStateChanged(noClient)
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).not.toHaveBeenCalled()
    expect(publishEvent).not.toHaveBeenCalled()

    onStateChanged({ ...noClient, running: false, snapshotRequestId: 'export' })
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0]).toMatchObject({
      snapshotRequestId: 'export', publishSnapshot: false,
      groups: [{ id: 'group', collapsed: true }], approvals: { [accountId]: [approval] }
    })

    onStateChanged(connected)
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).toHaveBeenCalledTimes(2)
    expect(snapshots.mock.lastCall?.[0].snapshotRequestId).toBe('join')
    useBotStore.getState().toggleGroup('group')
    onStateChanged(noClient)
    await vi.advanceTimersByTimeAsync(4000)
    expect(snapshots).toHaveBeenCalledTimes(2)
  })

  it('acknowledges a queued send before building one coalesced snapshot', async () => {
    const command = { botId: 'bot', text: 'Hi', clientMessageId: 'mobile-id' }
    const queue = vi.spyOn(useBotStore.getState(), 'queueMobileMessage').mockImplementation(() => {
      useBotStore.getState().toggleGroup('group')
      return { ok: true, messageId: command.clientMessageId }
    })
    expect(onSendCommand(command)).toEqual({ ok: true, messageId: command.clientMessageId })
    expect(queue).toHaveBeenCalledOnce()
    expect(snapshots).not.toHaveBeenCalled()
    for (let i = 0; i < 10; i++) {
      onAdapterEvent({ type: 'status', accountId, status: i % 2 === 0 ? 'busy' : 'online' })
      useBotStore.getState().toggleGroup('group')
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(publishEvent).toHaveBeenCalledTimes(10)
    expect(snapshots).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
  })

  it('publishes collapse-only and approval-only changes, including a cleared approval list', async () => {
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].groups[0]?.collapsed).toBe(true)

    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toMatchObject([approval])

    onAdapterEvent({ type: 'approvals', accountId, pending: [] })
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toEqual([])
  })

  it('does not clear other pending approvals when the list refresh fails after a decision', async () => {
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval, otherApproval] })
    vi.spyOn(adapter, 'decideApproval').mockResolvedValue(undefined)
    vi.spyOn(adapter, 'listApprovals').mockRejectedValue(new Error('Fixture unavailable'))
    onCommand({ kind: 'decideApproval', accountId, platformId: 'hermes', approvalId: approval.id, decision: 'deny' })
    await vi.advanceTimersByTimeAsync(750)

    expect(snapshots.mock.lastCall?.[0].approvals[accountId]).toMatchObject([otherApproval])
  })

  it('publishes unified decisions with option metadata and resolves mobile decision commands idempotently', async () => {
    const museApproval = {
      id: 'appr_net',
      status: 'pending',
      title: 'Connect to github.com',
      hasExplicitTitle: true,
      host: 'github.com',
      decisionOptions: ['allow_always', 'deny'] as Array<'allow_always' | 'deny'>,
      decisionOptionDetails: [
        { kind: 'allow_always', scope: 'destination_domain', label: 'Always allow GitHub' },
        { kind: 'deny' }
      ]
    }
    stop?.()
    const museDecide = vi.fn().mockResolvedValue(undefined)
    const museList = vi.fn().mockResolvedValue([])
    let onMuseEvent: AdapterListener = () => undefined
    const museAdapter = {
      id: 'meta-muse' as const,
      name: 'Meta Muse',
      listAccounts: async () => [],
      connect: async () => 'online' as const,
      disconnect: async () => {},
      sendMessage: async () => ({ messageId: 'm', acceptedAt: 1 }),
      subscribe: (listener: AdapterListener) => { onMuseEvent = listener; return () => undefined },
      onMessage: () => () => undefined,
      getStatus: () => 'online' as const,
      listApprovals: museList,
      decideApproval: museDecide
    }
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([adapter, museAdapter])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'meta-muse' ? museAdapter : adapter))
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
      }
    }))
    stop = startMobileSyncBridge()
    onStateChanged(connected)
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    onMuseEvent({ type: 'approvals', accountId: 'acc_muse', pending: [museApproval] })
    await vi.advanceTimersByTimeAsync(750)

    const decisionEvents = publishEvent.mock.calls
      .map(([ev]) => ev as { type: string; decisions?: Array<{ id: string; options: Array<{ id: string; scope?: string }> }> })
      .filter((ev) => ev.type === 'decisions')
    const latestDecisions = decisionEvents.at(-1)?.decisions ?? []
    expect(latestDecisions.map((d) => d.id)).toEqual([
      `hermes:${accountId}:${approval.id}`,
      'muse-sentinel:acc_muse:appr_net'
    ])
    expect(latestDecisions[1]?.options[0]).toMatchObject({
      id: 'allow_always:destination_domain',
      label: 'Always allow GitHub',
      scope: 'destination_domain'
    })
    expect(snapshots.mock.lastCall?.[0].decisions?.map((d: { id: string }) => d.id)).toEqual(
      latestDecisions.map((d) => d.id)
    )
    expect(snapshots.mock.lastCall?.[0].approvals['acc_muse']?.[0]?.decisionOptionDetails).toEqual(
      museApproval.decisionOptionDetails
    )

    vi.spyOn(adapter, 'decideApproval').mockResolvedValue(undefined)
    vi.spyOn(adapter, 'listApprovals').mockResolvedValue([])

    const badOption = await onDecideDecisionCommand({
      decisionId: 'muse-sentinel:acc_muse:appr_net',
      accountId: 'acc_muse',
      optionId: 'allow_once'
    })
    expect(badOption).toMatchObject({ ok: false, status: 400, code: 'invalid_option' })
    expect(museDecide).not.toHaveBeenCalled()

    const missing = await onDecideDecisionCommand({
      decisionId: 'muse-sentinel:acc_muse:missing',
      accountId: 'acc_muse',
      optionId: 'deny'
    })
    expect(missing).toMatchObject({ ok: false, status: 404, code: 'unknown_decision' })

    const resolved = await onDecideDecisionCommand({
      decisionId: 'muse-sentinel:acc_muse:appr_net',
      accountId: 'acc_muse',
      approvalId: 'appr_net',
      platformId: 'meta-muse',
      optionId: 'allow_always:destination_domain',
      clientRequestId: 'ios_decide_1'
    })
    expect(resolved).toEqual({
      ok: true,
      decisionId: 'muse-sentinel:acc_muse:appr_net',
      optionId: 'allow_always:destination_domain',
      status: 'resolved'
    })
    expect(museDecide).toHaveBeenCalledWith('acc_muse', 'appr_net', 'allow_always', { scope: 'destination_domain' })
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots.mock.lastCall?.[0].decisions?.map((d: { id: string }) => d.id)).toEqual([
      `hermes:${accountId}:${approval.id}`
    ])
  })

  it('updates synced decisions when botId or expiresAt changes without changing title or status', async () => {
    onAdapterEvent({ type: 'approvals', accountId, pending: [approval] })
    await vi.advanceTimersByTimeAsync(750)
    const initial = snapshots.mock.lastCall?.[0].decisions?.find((d: { id: string }) => d.id === `hermes:${accountId}:${approval.id}`)
    expect(initial?.botId).toBeUndefined()
    expect(initial?.expiresAt).toBeUndefined()

    useBotStore.setState({
      bots: [
        {
          id: 'bot_bound', name: 'Bound Hermes', emoji: '', description: '', platformId: 'hermes', groupId: 'group',
          accountIds: [accountId], activeAccountId: accountId, memory: [], notes: '', createdAt: 1, unread: 0
        }
      ]
    })
    onAdapterEvent({
      type: 'approvals',
      accountId,
      pending: [{ ...approval, raw: { expires_at_ms: 1_900_000_000_000 } }]
    })
    await vi.advanceTimersByTimeAsync(750)

    const updated = snapshots.mock.lastCall?.[0].decisions?.find((d: { id: string }) => d.id === `hermes:${accountId}:${approval.id}`)
    expect(updated?.botId).toBe('bot_bound')
    expect(updated?.expiresAt).toBe(1_900_000_000_000)
  })

  it('resolves Muse workspace image paths into inline data URLs for paired mobile clients', async () => {
    stop?.()
    const previewWorkspaceFile = vi.fn().mockResolvedValue({
      path: 'workspace/assistant/dog.png',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      byteLength: 68
    })
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        muse: { previewWorkspaceFile },
        mobileSync: {
          pushSnapshot: snapshots,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    useBotStore.setState({
      accounts: {
        acc_m1: { id: 'acc_m1', platformId: 'meta-muse', status: 'online', handle: '', displayName: 'Muse 1' }
      },
      bots: [
        {
          id: 'bot_m1',
          name: 'Muse 1',
          emoji: '🤖',
          description: '',
          platformId: 'meta-muse',
          groupId: 'group',
          accountIds: ['acc_m1'],
          activeAccountId: 'acc_m1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      messages: {
        bot_m1: [
          {
            id: 'msg_1',
            botId: 'bot_m1',
            accountId: 'acc_m1',
            role: 'bot',
            text: '画好啦，一只小狗。',
            createdAt: 2,
            media: [{ kind: 'image', path: 'workspace/assistant/dog.png', name: 'dog.png' }]
          }
        ]
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(750)
    expect(previewWorkspaceFile).toHaveBeenCalledWith('acc_m1', 'workspace/assistant/dog.png')
    const latestMedia = snapshots.mock.lastCall?.[0].messages['bot_m1']?.[0]?.media?.[0]
    expect(latestMedia?.kind).toBe('image')
    expect(latestMedia?.path).toMatch(/^data:image\/png;base64,/)
  })

  it('does not call Muse previewWorkspaceFile for Hark or other non-Muse account media', async () => {
    stop?.()
    const previewWorkspaceFile = vi.fn()
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        muse: { previewWorkspaceFile },
        mobileSync: {
          pushSnapshot: snapshots,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    useBotStore.setState({
      accounts: {
        acc_hark_1: { id: 'acc_hark_1', platformId: 'hark', status: 'online', handle: '', displayName: 'Qoder-2x' }
      },
      bots: [
        {
          id: 'bot_hark_1',
          name: 'Qoder-2x',
          emoji: '🤖',
          description: '',
          platformId: 'hark',
          groupId: 'group',
          accountIds: ['acc_hark_1'],
          activeAccountId: 'acc_hark_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        }
      ],
      messages: {
        bot_hark_1: [
          {
            id: 'msg_h1',
            botId: 'bot_hark_1',
            accountId: 'acc_hark_1',
            role: 'bot',
            text: 'Hark attachment',
            createdAt: 2,
            media: [{ kind: 'image', path: 'workspace/hark/chart.png', name: 'chart.png' }]
          }
        ]
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged({ ...connected, snapshotRequestId: 'join' })
    await vi.advanceTimersByTimeAsync(750)
    expect(previewWorkspaceFile).not.toHaveBeenCalled()
  })
})

describe('Orca mobile delivery', () => {
  it('routes mobile sends to OrcaAdapter and reflects async send failures as failed in the next snapshot', async () => {
    const { mobileSync } = (window as unknown as { electron: { mobileSync: unknown } }).electron
    const rpc = vi.fn(async (req: OrcaRpcRequest): Promise<OrcaRpcResponse> => {
      if (req.op === 'sendMessage') {
        return { ok: true, data: { messageId: 'orca-reply-1', sessionId: 'sess-1', replyText: 'pong', noReply: false } }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', {
      electron: {
        mobileSync,
        orca: {
          authStatus: vi.fn().mockResolvedValue({
            accountId: 'acc_orca', signedIn: true, botName: 'scout', displayName: 'scout', handle: 'scout @ local'
          }),
          clearAuth: vi.fn(),
          rpc,
          onEvent: () => () => undefined
        }
      }
    })
    const orcaAdapter = new OrcaAdapter()
    const sendMessage = vi.spyOn(orcaAdapter, 'sendMessage')
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([orcaAdapter])
    vi.spyOn(adapterRegistry, 'has').mockImplementation((id) => id === 'orca')
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'orca' ? orcaAdapter : undefined))
    useBotStore.setState({
      queueMobileMessage: useBotStore.getInitialState().queueMobileMessage,
      accounts: {
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'scout @ local', displayName: 'scout' }
      },
      bots: [
        {
          id: 'bot_orca', name: 'scout', emoji: '', description: '', platformId: 'orca', groupId: 'group',
          accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0
        }
      ],
      messages: {},
      replyingTo: {}
    })

    expect(onSendCommand({ botId: 'bot_orca', text: 'ping', clientMessageId: 'mobile-orca-1' }))
      .toEqual({ ok: true, messageId: 'mobile-orca-1' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      userMessageId: 'mobile-orca-1',
      conversationId: 'bot_orca',
      accountId: 'acc_orca',
      text: 'ping'
    })
    await vi.advanceTimersByTimeAsync(750)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'sendMessage', botId: 'bot_orca', text: 'ping' }))
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0].messages['bot_orca']).toMatchObject([
      { id: 'mobile-orca-1', role: 'user', text: 'ping', delivery: 'sent' }
    ])

    expect(onSendCommand({
      botId: 'bot_orca',
      text: 'see attachment',
      clientMessageId: 'mobile-orca-2',
      attachments: [{ name: 'note.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,aGk=', size: 2 }]
    })).toEqual({ ok: true, messageId: 'mobile-orca-2' })
    expect(sendMessage).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(useBotStore.getState().messages['bot_orca']?.[1]).toMatchObject({
      id: 'mobile-orca-2',
      delivery: 'failed',
      error: 'Orca CLI adapter does not support attachments yet'
    })
    expect(snapshots).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledTimes(2)
    const next = snapshots.mock.lastCall?.[0]
    expect(next?.bots.map((b) => b.id)).toEqual(['bot_orca'])
    expect(next?.messages['bot_orca']).toMatchObject([
      { id: 'mobile-orca-1', role: 'user', text: 'ping', delivery: 'sent' },
      {
        id: 'mobile-orca-2',
        role: 'user',
        text: 'see attachment',
        delivery: 'failed',
        error: 'Orca CLI adapter does not support attachments yet'
      }
    ])
  })
})

describe('mobile collaboration rooms sync', () => {
  function seedRoom() {
    useBotStore.setState({
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', status: 'online', handle: '@gem', displayName: 'Gemini' },
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'Orcy @ local', displayName: 'Orcy' }
      },
      bots: [
        {
          id: 'bot_grok', name: 'Grok 研究员', emoji: '', description: '', platformId: 'grok', groupId: 'group',
          accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0
        },
        {
          id: 'bot_gem', name: 'Gemini 审阅', emoji: '', description: '', platformId: 'gemini', groupId: 'group',
          accountIds: ['acc_gem'], activeAccountId: 'acc_gem', memory: [], notes: '', createdAt: 1, unread: 0
        },
        {
          id: 'bot_orca', name: 'Orcy', emoji: '', description: '', platformId: 'orca', groupId: 'group',
          accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0
        }
      ]
    })
    useRooms.setState({
      rooms: [
        {
          id: 'room_1',
          title: '发布方案评审',
          pinned: true,
          coordinatorId: 'bot_grok',
          mode: 'auto',
          limit: 8,
          brief: '审阅发布方案',
          createdAt: 10,
          members: [
            { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok 研究员', cursor: 0 },
            { botId: 'bot_gem', accountId: 'acc_gem', platform: 'gemini', name: 'Gemini 审阅', cursor: 0 },
            { botId: 'bot_orca', accountId: 'acc_orca', platform: 'orca', name: 'Orcy', cursor: 0 }
          ],
          messages: [
            { id: 'm1', author: 'User', text: '@Grok 研究员 请检查发布清单', createdAt: 20 },
            { id: 'm2', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '[FINAL]\n清单已确认。', final: true, createdAt: 30 }
          ],
          finalId: 'm2'
        }
      ]
    })
  }

  it('publishes rooms, task progress, and every synced member platform enum (server strips per client)', async () => {
    seedRoom()
    onStateChanged({ ...connected, snapshotRequestId: 'rooms-snapshot' })
    const snap = snapshots.mock.lastCall?.[0]
    const room = snap?.rooms?.[0]
    expect(room).toMatchObject({
      id: 'room_1',
      title: '发布方案评审',
      pinned: true,
      coordinatorId: 'bot_grok',
      running: false,
      isFinal: true,
      goal: '@Grok 研究员 请检查发布清单'
    })
    // Every platform syncs; the main-process server strips Orca / extended
    // platforms for clients that did not advertise the matching capability.
    expect(snap?.accounts && Object.keys(snap.accounts)).toEqual(['acc_grok', 'acc_gem', 'acc_orca'])
    expect(snap?.bots?.map((b: { id: string }) => b.id)).toEqual(['bot_grok', 'bot_gem', 'bot_orca'])
    expect(room?.members).toEqual([
      { botId: 'bot_grok', name: 'Grok 研究员', platformId: 'grok', role: 'coordinator', state: 'done' },
      { botId: 'bot_gem', name: 'Gemini 审阅', platformId: 'gemini', role: 'member', state: 'idle' },
      { botId: 'bot_orca', name: 'Orcy', platformId: 'orca', role: 'member', state: 'idle' }
    ])
    expect(room?.taskCounts).toMatchObject({ done: 1, total: 1 })
    expect(room?.messages).toHaveLength(2)

    useRooms.setState((s) => ({
      speakers: { ...s.speakers, room_1: 'Grok 研究员' },
      turnProgress: { ...s.turnProgress, room_1: { turn: 2, limit: 8 } },
      liveReplies: { ...s.liveReplies, room_1: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '正在检查…' } }
    }))
    await vi.advanceTimersByTimeAsync(750)
    const liveRoom = snapshots.mock.lastCall?.[0].rooms?.[0]
    expect(liveRoom).toMatchObject({
      running: true,
      speaker: 'Grok 研究员',
      turn: 2,
      turnLimit: 8,
      liveReply: { text: '正在检查…' }
    })
  })

  it('queues mobile room briefs idempotently and stops running rooms', async () => {
    seedRoom()
    expect(onSendRoomCommand({ roomId: 'missing', text: 'Hi', clientMessageId: 'mobile_room_0' }))
      .toEqual({ ok: false, status: 404, message: 'Room no longer exists on the desktop' })
    expect(onSendRoomCommand({ roomId: 'room_1', text: '   ', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: false, status: 400, message: 'Message text is required' })

    expect(onSendRoomCommand({ roomId: 'room_1', text: '@Grok 研究员 再核对一遍', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: true, messageId: 'mobile_room_1' })
    expect(useRooms.getState().rooms[0]?.messages.at(-1)).toMatchObject({
      id: 'mobile_room_1',
      author: 'User',
      text: '@Grok 研究员 再核对一遍'
    })
    expect(onSendRoomCommand({ roomId: 'room_1', text: '@Grok 研究员 再核对一遍', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: true, messageId: 'mobile_room_1' })
    expect(onSendRoomCommand({ roomId: 'room_1', text: 'Different text', clientMessageId: 'mobile_room_1' }))
      .toEqual({ ok: false, status: 409, message: 'Message ID is already in use' })

    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_1: 'Grok 研究员' } }))
    onCommand({ kind: 'stopRoom', roomId: 'room_1' })
    expect(useRooms.getState().speakers.room_1).toBeUndefined()
  })

  it('creates collaboration rooms from mobile commands, submits an optional goal, and rejects ineligible or offline bots', async () => {
    useBotStore.setState({
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'busy', handle: '@muse', displayName: 'Muse' },
        acc_off: { id: 'acc_off', platformId: 'hark', status: 'offline', handle: '@hark', displayName: 'Hark' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', status: 'online', handle: '@gem', displayName: 'Gemini' },
        acc_gemweb: { id: 'acc_gemweb', platformId: 'gemini-web', status: 'online', handle: '@gemweb', displayName: 'Gemini Web' },
        acc_qwen: { id: 'acc_qwen', platformId: 'qwen', status: 'online', handle: '@qwen', displayName: 'Qwen' },
        acc_doubao: { id: 'acc_doubao', platformId: 'doubao', status: 'online', handle: '@doubao', displayName: 'Doubao' },
        acc_today: { id: 'acc_today', platformId: 'today', status: 'online', handle: '@today', displayName: 'Today' },
        acc_orca: { id: 'acc_orca', platformId: 'orca', status: 'online', handle: 'Orcy @ local', displayName: 'Orcy' }
      },
      bots: [
        { id: 'bot_grok', name: 'Grok 研究', emoji: '', description: '', platformId: 'grok', groupId: 'group', accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_muse', name: 'Muse 审阅', emoji: '', description: '', platformId: 'meta-muse', groupId: 'group', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_off', name: 'Hark 离线', emoji: '', description: '', platformId: 'hark', groupId: 'group', accountIds: ['acc_off'], activeAccountId: 'acc_off', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_gem', name: 'Gemini', emoji: '', description: '', platformId: 'gemini', groupId: 'group', accountIds: ['acc_gem'], activeAccountId: 'acc_gem', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_gemweb', name: 'Gemini Web', emoji: '', description: '', platformId: 'gemini-web', groupId: 'group', accountIds: ['acc_gemweb'], activeAccountId: 'acc_gemweb', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_qwen', name: 'Qwen', emoji: '', description: '', platformId: 'qwen', groupId: 'group', accountIds: ['acc_qwen'], activeAccountId: 'acc_qwen', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_doubao', name: 'Doubao', emoji: '', description: '', platformId: 'doubao', groupId: 'group', accountIds: ['acc_doubao'], activeAccountId: 'acc_doubao', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_today', name: 'Today', emoji: '', description: '', platformId: 'today', groupId: 'group', accountIds: ['acc_today'], activeAccountId: 'acc_today', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_orca', name: 'Orcy', emoji: '', description: '', platformId: 'orca', groupId: 'group', accountIds: ['acc_orca'], activeAccountId: 'acc_orca', memory: [], notes: '', createdAt: 1, unread: 0 }
      ]
    })
    onStateChanged({ ...connected, snapshotRequestId: 'base' })
    snapshots.mockClear()

    expect(onCreateRoomCommand({ memberIds: ['bot_grok'] }))
      .toMatchObject({ ok: false, status: 400, code: 'invalid_member_count' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_missing'] }))
      .toMatchObject({ ok: false, status: 404, code: 'unknown_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_orca'] }))
      .toMatchObject({ ok: true, room: { title: 'Grok 研究 · Orcy' } })
    expect(useRooms.getState().rooms.at(-1)?.members.some((m) => m.botId === 'bot_orca')).toBe(true)
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    snapshots.mockClear()
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_today'] }))
      .toMatchObject({ ok: false, status: 400, code: 'ineligible_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_qwen', 'bot_today'] }))
      .toMatchObject({ ok: false, status: 400, code: 'ineligible_bot' })
    expect(onCreateRoomCommand({ memberIds: ['bot_grok', 'bot_off'] }))
      .toMatchObject({ ok: false, status: 409, code: 'bot_offline' })
    expect(useRooms.getState().rooms).toHaveLength(0)

    // Extended room-capable platforms (qwen, doubao, gemini, gemini-web) are eligible.
    const extendedRoom = onCreateRoomCommand({
      title: 'Extended room',
      memberIds: ['bot_qwen', 'bot_doubao', 'bot_gem', 'bot_gemweb']
    })
    expect(extendedRoom).toMatchObject({ ok: true, room: { title: 'Extended room' } })
    expect(useRooms.getState().rooms).toHaveLength(1)
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    snapshots.mockClear()

    const created = onCreateRoomCommand({
      title: '  移动端新建评审  ',
      goal: '请审阅发布清单',
      memberIds: ['bot_grok', 'bot_muse'],
      mode: 'manual',
      turnLimit: 6,
      clientRequestId: 'ios_roomcreate_e2e'
    })
    expect(created).toMatchObject({
      ok: true,
      room: {
        title: '移动端新建评审',
        mode: 'manual',
        turnLimit: 6,
        goal: '请审阅发布清单'
      }
    })
    const roomId = created.ok ? created.roomId : ''
    const desktopRoom = useRooms.getState().rooms.find((r) => r.id === roomId)
    expect(desktopRoom).toBeDefined()
    expect(desktopRoom?.members.map((m) => m.botId)).toEqual(['bot_grok', 'bot_muse'])
    expect(desktopRoom?.limit).toBe(6)
    expect(desktopRoom?.messages[0]).toMatchObject({
      id: 'ios_roomcreate_e2e_brief',
      author: 'User',
      text: '请审阅发布清单'
    })
    expect(snapshots).toHaveBeenCalledOnce()
    expect(snapshots.mock.lastCall?.[0].rooms?.some((r) => r.id === roomId)).toBe(true)

    const duplicateRetry = onCreateRoomCommand({
      title: '移动端新建评审',
      goal: '请审阅发布清单',
      memberIds: ['bot_grok', 'bot_muse'],
      mode: 'manual',
      turnLimit: 6,
      clientRequestId: 'ios_roomcreate_e2e'
    })
    expect(duplicateRetry).toEqual({ ok: true, roomId })
    expect(useRooms.getState().rooms).toHaveLength(1)
    expect(onCreateRoomCommand({
      title: 'Changed',
      memberIds: ['bot_grok', 'bot_muse'],
      clientRequestId: 'ios_roomcreate_e2e'
    })).toMatchObject({ ok: false, status: 409, code: 'duplicate_request' })

    const unnamed = onCreateRoomCommand({ title: '   ', memberIds: ['bot_grok', 'bot_muse'] })
    expect(unnamed).toMatchObject({ ok: true, room: { title: 'Grok 研究 · Muse 审阅', mode: 'auto', turnLimit: 8 } })
    expect(useRooms.getState().rooms).toHaveLength(2)
  })

  it('scopes room-create idempotency by device ID so two paired devices can reuse a clientRequestId', () => {
    useBotStore.setState({
      accounts: {
        acc_grok: { id: 'acc_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
      },
      bots: [
        { id: 'bot_grok', name: 'Grok', emoji: '', description: '', platformId: 'grok', groupId: 'group', accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0 },
        { id: 'bot_muse', name: 'Muse', emoji: '', description: '', platformId: 'meta-muse', groupId: 'group', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0 }
      ]
    })
    onStateChanged({ ...connected, snapshotRequestId: 'base-devices' })

    const baseCommand = {
      title: '跨设备同 ID',
      goal: '请审阅',
      memberIds: ['bot_grok', 'bot_muse'],
      clientRequestId: 'shared_mobile_req_1'
    }
    const first = onCreateRoomCommand({ ...baseCommand, deviceId: 'ios_dev_1' })
    const second = onCreateRoomCommand({ ...baseCommand, deviceId: 'and_dev_2' })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.roomId).not.toBe(second.roomId)
    expect(useRooms.getState().rooms).toHaveLength(2)

    expect(onCreateRoomCommand({ ...baseCommand, deviceId: 'ios_dev_1' })).toEqual({ ok: true, roomId: first.roomId })
    expect(onCreateRoomCommand({ ...baseCommand, deviceId: 'and_dev_2' })).toEqual({ ok: true, roomId: second.roomId })
    expect(onCreateRoomCommand({
      ...baseCommand,
      deviceId: 'and_dev_2',
      title: '修改后的标题'
    })).toMatchObject({ ok: false, status: 409, code: 'duplicate_request' })

    const unscoped = onCreateRoomCommand(baseCommand)
    expect(unscoped.ok && unscoped.roomId !== first.roomId && unscoped.roomId !== second.roomId).toBe(true)
    expect(useRooms.getState().rooms).toHaveLength(3)
  })

  it('sends dirty-section IPC patches after the base snapshot and skips no-op updates', async () => {
    stop?.()
    seedRoom()
    const patches = vi.fn<(patch: MobileWorkspaceSnapshotPatch) => void>()
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          pushSnapshot: snapshots,
          pushSnapshotPatch: patches,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onSendRoomCommand: () => unsubscribe,
          onCommand: () => unsubscribe
        }
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged(connected)
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
    expect(patches).not.toHaveBeenCalled()
    let serverState = snapshots.mock.lastCall![0] as MobileWorkspaceSnapshotUpdate
    expect(serverState.syncRevision).toBe(1)

    useRooms.setState((s) => ({
      liveReplies: { ...s.liveReplies, room_1: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '流式输出' } }
    }))
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledOnce()
    expect(patches).toHaveBeenCalledOnce()
    const patch = patches.mock.lastCall![0]!
    expect(patch.baseRevision).toBe(1)
    expect(patch.revision).toBe(2)
    expect(patch.rooms?.upsert).toEqual([
      { id: 'room_1', running: true, liveReply: { id: 'draft', author: 'Grok 研究员', authorBotId: 'bot_grok', text: '流式输出' } }
    ])
    serverState = applyMobileSnapshotPatch(serverState, patch)
    expect(serverState.rooms?.[0]?.liveReply?.text).toBe('流式输出')

    // Stopping an already-idle room updates wrapper maps but produces no semantic diff.
    onCommand({ kind: 'stopRoom', roomId: 'missing' })
    await vi.advanceTimersByTimeAsync(750)
    expect(patches).toHaveBeenCalledOnce()
    expect(snapshots).toHaveBeenCalledOnce()

    // Server restart clears its in-memory snapshot, forcing a fresh full base snapshot.
    onStateChanged({ ...connected, running: false })
    onStateChanged(connected)
    useBotStore.getState().toggleGroup('group')
    await vi.advanceTimersByTimeAsync(750)
    expect(snapshots).toHaveBeenCalledTimes(2)
    expect(snapshots.mock.lastCall?.[0].syncRevision).toBe(3)
  })
})

describe('mobile P0 parity: mini-app & PeerSync decisions, newSession, send-conclusion', () => {
  const peerApproval = {
    approvalId: 'appr_peer_1',
    nonce: 'nonce_1',
    roomId: 'peer_room_1',
    rosterEpoch: 2,
    certId: 'cert_1',
    displayName: 'Helper',
    body: 'Proposed outbound reply',
    expiresAt: Date.now() + 60_000
  }
  const peerState = (approvals: Array<typeof peerApproval>) => ({
    peerId: 'peer_self',
    running: true,
    disabledReason: null,
    port: 19480,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [{
      peerId: 'peer_bob', label: 'Studio Mac', status: 'paired' as const, sas: null,
      remoteAccepted: true, connected: true, endpoints: [], caps: []
    }],
    transcripts: {},
    rooms: [{
      roomId: 'peer_room_1', title: 'Ops', epoch: 2, joinedEpoch: 1, role: 'admin' as const,
      muted: false, archived: false, left: false, adminRevoked: false, conflict: null,
      members: [
        { peerId: 'peer_self', role: 'admin' as const, joinedEpoch: 1, label: 'Me', linked: true },
        { peerId: 'peer_bob', role: 'member' as const, joinedEpoch: 2, label: 'Studio Mac', linked: true }
      ],
      bots: []
    }],
    roomTranscripts: {},
    localBots: [],
    pendingBots: [],
    botApprovals: approvals,
    relay: { enabled: false, url: null, status: 'off' as const, error: null }
  })

  it('syncs mini-app and PeerSync approvals with sourceName/callerLabel/miniApp and resolves decide round-trips', async () => {
    stop?.()
    const longCode = 'x'.repeat(5_000)
    let miniAppPending = true
    let peerApprovals = [peerApproval]
    let onDecisionsChanged: () => void = () => undefined
    let onPeerStateChanged: (state: ReturnType<typeof peerState>) => void = () => undefined
    const dispatchRequest = vi.fn(async (req: { op: string; decisionId?: string; optionId?: string }) => {
      const base = {
        config: {
          allowedTargets: [], confirmEachTask: true,
          categoryPolicies: { read: 'allow', send: 'ask', manage: 'deny', tools: 'ask', file: 'deny', credentials: 'deny', payment: 'deny' },
          hasToken: true, tokens: []
        },
        runtime: { running: true }
      }
      if (req.op === 'listPendingDecisions') return { ...base, decisions: [] }
      if (req.op === 'listPendingMiniAppDecisions') {
        return {
          ...base,
          miniAppDecisions: miniAppPending
            ? [{
                id: 'miniapp:req_1', appId: 'word-count', name: 'Word Counter', description: 'Counts words',
                tokenId: 'tok_1', tokenLabel: 'Claude Desktop', clientAddress: '127.0.0.1', digest: 'deadbeef',
                inputSchema: {}, outputSchema: {}, code: longCode, permissions: ['compute'], isUpdate: false,
                createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000, status: 'pending'
              }]
            : []
        }
      }
      if (req.op === 'decideMiniAppApproval') {
        miniAppPending = false
        return { ...base, miniAppDecisionResult: { ok: true, optionId: req.optionId } }
      }
      throw new Error(`Unexpected op: ${req.op}`)
    })
    const approveBot = vi.fn(async () => {
      peerApprovals = []
      return { id: 'sent_1' }
    })
    const denyBot = vi.fn(async () => {
      peerApprovals = []
      return peerState([])
    })
    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          pushSnapshot: snapshots,
          pushEvent: publishEvent,
          getState: async () => connected,
          onStateChanged: (listener: typeof onStateChanged) => { onStateChanged = listener; return unsubscribe },
          onSendCommand: () => unsubscribe,
          onSendRoomCommand: () => unsubscribe,
          onCreateRoomCommand: () => unsubscribe,
          onDecideDecisionCommand: (listener: typeof onDecideDecisionCommand) => { onDecideDecisionCommand = listener; return unsubscribe },
          onCommand: () => unsubscribe
        },
        dispatchMcp: {
          request: dispatchRequest,
          onDecisionsChanged: (listener: () => void) => { onDecisionsChanged = listener; return unsubscribe }
        },
        peerSync: {
          getState: async () => peerState(peerApprovals),
          approveBot,
          denyBot,
          onStateChanged: (listener: typeof onPeerStateChanged) => { onPeerStateChanged = listener; return unsubscribe }
        }
      }
    })
    stop = startMobileSyncBridge()
    onStateChanged(connected)
    await vi.advanceTimersByTimeAsync(0)

    const decisionEvents = () => publishEvent.mock.calls
      .map(([ev]) => ev as { type: string; decisions?: Array<Record<string, any>> })
      .filter((ev) => ev.type === 'decisions')
    await vi.waitFor(() => {
      const ids = decisionEvents().at(-1)?.decisions?.map((d) => d.id) ?? []
      expect(ids).toEqual(expect.arrayContaining(['miniapp:req_1', 'peer-sync:appr_peer_1']))
    })
    const synced = decisionEvents().at(-1)!.decisions!
    const mini = synced.find((d) => d.id === 'miniapp:req_1')!
    expect(mini).toMatchObject({
      source: 'internal',
      sourceName: 'Mini App',
      callerLabel: 'Claude Desktop',
      miniApp: {
        appId: 'word-count',
        name: 'Word Counter',
        description: 'Counts words',
        digest: 'deadbeef',
        isUpdate: false,
        permissions: ['compute']
      }
    })
    expect(mini.miniApp.codePreview).toHaveLength(4_096)
    const peer = synced.find((d) => d.id === 'peer-sync:appr_peer_1')!
    expect(peer).toMatchObject({
      source: 'internal',
      sourceName: 'Peer Sync',
      callerLabel: 'Studio Mac',
      roomId: 'peer_room_1',
      detail: 'Proposed outbound reply'
    })
    expect(peer.options.map((o: { id: string }) => o.id)).toEqual(['approve', 'deny'])

    // Mini-app approve round-trip over the mobile decide command.
    const miniResult = await onDecideDecisionCommand({
      decisionId: 'miniapp:req_1',
      accountId: '',
      optionId: 'approve',
      clientRequestId: 'ios_mini_1'
    })
    expect(miniResult).toEqual({ ok: true, decisionId: 'miniapp:req_1', optionId: 'approve', status: 'resolved' })
    expect(dispatchRequest).toHaveBeenCalledWith({ op: 'decideMiniAppApproval', decisionId: 'miniapp:req_1', optionId: 'approve' })

    // PeerSync approve round-trip.
    const peerApprove = await onDecideDecisionCommand({
      decisionId: 'peer-sync:appr_peer_1',
      accountId: '',
      optionId: 'approve'
    })
    expect(peerApprove).toEqual({ ok: true, decisionId: 'peer-sync:appr_peer_1', optionId: 'approve', status: 'resolved' })
    expect(approveBot).toHaveBeenCalledWith('appr_peer_1', 'nonce_1', 'peer_room_1', 2, 'cert_1', 'Proposed outbound reply')

    // A new PeerSync approval pushed via onStateChanged refreshes decisions, then deny round-trips.
    peerApprovals = [{ ...peerApproval, approvalId: 'appr_peer_2', nonce: 'nonce_2' }]
    onPeerStateChanged(peerState(peerApprovals))
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => {
      const ids = decisionEvents().at(-1)?.decisions?.map((d) => d.id) ?? []
      expect(ids).toContain('peer-sync:appr_peer_2')
    })
    const peerDeny = await onDecideDecisionCommand({
      decisionId: 'peer-sync:appr_peer_2',
      accountId: '',
      optionId: 'deny'
    })
    expect(peerDeny).toEqual({ ok: true, decisionId: 'peer-sync:appr_peer_2', optionId: 'deny', status: 'resolved' })
    expect(denyBot).toHaveBeenCalledWith('appr_peer_2')

    // drain any pending external-decision notifications
    onDecisionsChanged()
    await vi.advanceTimersByTimeAsync(0)
  })

  it('starts new sessions for qwen, doubao, gemini, and gemini-web and ignores today/orca safely', () => {
    const startNewQwenSession = vi.fn(async () => undefined)
    const startNewDoubaoSession = vi.fn(async () => undefined)
    const startNewGeminiSession = vi.fn(async () => undefined)
    const startNewGeminiWebSession = vi.fn()
    const startNewMuseSession = vi.fn(async () => undefined)
    const startNewHermesSession = vi.fn(async () => true)
    useBotStore.setState({
      startNewQwenSession,
      startNewDoubaoSession,
      startNewGeminiSession,
      startNewGeminiWebSession,
      startNewMuseSession,
      startNewHermesSession,
      bots: (['qwen', 'doubao', 'gemini', 'gemini-web', 'today', 'orca'] as const).map((platformId) => ({
        id: `bot_${platformId}`, name: platformId, emoji: '', description: '', platformId, groupId: 'group',
        accountIds: [`acc_${platformId}`], activeAccountId: `acc_${platformId}`, memory: [], notes: '', createdAt: 1, unread: 0
      }))
    })

    for (const platformId of ['qwen', 'doubao', 'gemini', 'gemini-web', 'today', 'orca', 'missing'] as const) {
      expect(() => onCommand({ kind: 'newSession', botId: `bot_${platformId}` })).not.toThrow()
    }
    expect(startNewQwenSession).toHaveBeenCalledWith('bot_qwen')
    expect(startNewDoubaoSession).toHaveBeenCalledWith('bot_doubao')
    expect(startNewGeminiSession).toHaveBeenCalledWith('bot_gemini')
    expect(startNewGeminiWebSession).toHaveBeenCalledWith('bot_gemini-web')
    expect(startNewMuseSession).not.toHaveBeenCalled()
    expect(startNewHermesSession).not.toHaveBeenCalled()
  })

  it('forwards live events for extended platforms to the server (which filters per client)', () => {
    stop?.()
    let onQwenEvent: AdapterListener = () => undefined
    const qwenAdapter = {
      id: 'qwen' as const,
      name: 'Qwen',
      listAccounts: async () => [],
      connect: async () => 'online' as const,
      disconnect: async () => {},
      sendMessage: async () => ({ messageId: 'q', acceptedAt: 1 }),
      subscribe: (listener: AdapterListener) => { onQwenEvent = listener; return () => undefined },
      onMessage: () => () => undefined,
      getStatus: () => 'online' as const
    }
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([adapter, qwenAdapter])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => (id === 'qwen' ? qwenAdapter : adapter))
    useBotStore.setState({
      accounts: {
        [accountId]: { id: accountId, platformId: 'hermes', status: 'online', handle: '', displayName: 'Fixture' },
        acc_qwen: { id: 'acc_qwen', platformId: 'qwen', status: 'online', handle: '@q', displayName: 'Qwen' }
      },
      bots: [{
        id: 'bot_qwen', name: 'Qwen', emoji: '', description: '', platformId: 'qwen', groupId: 'group',
        accountIds: ['acc_qwen'], activeAccountId: 'acc_qwen', memory: [], notes: '', createdAt: 1, unread: 0
      }]
    })
    stop = startMobileSyncBridge()
    onStateChanged(connected)
    publishEvent.mockClear()

    onQwenEvent({ type: 'typing', accountId: 'acc_qwen', conversationId: 'bot_qwen', isTyping: true })
    onQwenEvent({ type: 'status', accountId: 'acc_qwen', status: 'busy' })
    expect(publishEvent).toHaveBeenCalledWith({ type: 'typing', botId: 'bot_qwen', isTyping: true })
    expect(publishEvent).toHaveBeenCalledWith({ type: 'status', accountId: 'acc_qwen', status: 'busy', detail: undefined })
  })

  it('sends branch conclusions to the parent room and maps every failure to a stable error code', () => {
    const now = Date.now()
    useRooms.setState({
      rooms: [
        {
          id: 'room_parent', title: 'Parent', mode: 'auto', limit: 8, brief: '', createdAt: 1,
          members: [
            { botId: 'bot_a', accountId: accountId, platform: 'hermes', name: 'A', cursor: 0 },
            { botId: 'bot_b', accountId: accountId, platform: 'hermes', name: 'B', cursor: 0 }
          ],
          messages: [{ id: 'pm1', author: 'User', text: 'Plan', createdAt: 1 }]
        },
        {
          id: 'room_plain', title: 'Plain', mode: 'auto', limit: 8, brief: '', createdAt: 1,
          members: [],
          messages: [{ id: 'um1', author: 'User', text: 'Hi', createdAt: 1 }]
        },
        {
          id: 'room_orphan', title: 'Orphan branch', mode: 'auto', limit: 8, brief: '', createdAt: 1,
          members: [],
          messages: [{ id: 'om1', author: 'A', authorBotId: 'bot_a', text: 'Orphan conclusion', createdAt: 2 }],
          branchOrigin: { parentRoomId: 'deleted_parent', parentMessageId: 'x', branchedAtMessageCount: 1, branchedAt: now }
        },
        {
          id: 'room_branch', title: 'Branch', mode: 'auto', limit: 8, brief: '', createdAt: 1,
          members: [],
          messages: [
            { id: 'bm_user', author: 'User', text: 'Question', createdAt: 1 },
            { id: 'bm_bot', author: 'A', authorBotId: 'bot_a', text: '[FINAL]\nConclusion body', final: true, createdAt: 2 }
          ],
          branchOrigin: { parentRoomId: 'room_parent', parentMessageId: 'pm1', branchedAtMessageCount: 1, branchedAt: now, parentRoomTitle: 'Parent' }
        }
      ],
      speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}
    })

    expect(onSendConclusionCommand({ roomId: 'missing', messageId: 'bm_bot' }))
      .toMatchObject({ ok: false, status: 404, code: 'room_not_found' })
    expect(onSendConclusionCommand({ roomId: 'room_plain', messageId: 'um1' }))
      .toMatchObject({ ok: false, status: 400, code: 'not_a_branch' })
    expect(onSendConclusionCommand({ roomId: 'room_orphan', messageId: 'om1' }))
      .toMatchObject({ ok: false, status: 409, code: 'parent_missing' })
    expect(onSendConclusionCommand({ roomId: 'room_branch', messageId: 'nope' }))
      .toMatchObject({ ok: false, status: 400, code: 'invalid_message' })
    expect(onSendConclusionCommand({ roomId: 'room_branch', messageId: 'bm_user' }))
      .toMatchObject({ ok: false, status: 400, code: 'invalid_message' })

    expect(onSendConclusionCommand({ roomId: 'room_branch', messageId: 'bm_bot' })).toEqual({ ok: true })
    const parent = useRooms.getState().rooms.find((r) => r.id === 'room_parent')!
    expect(parent.messages.at(-1)).toMatchObject({
      author: 'User',
      text: '[Branch: Branch · A]\n\nConclusion body',
      branchSource: { roomId: 'room_branch', roomTitle: 'Branch', messageId: 'bm_bot', author: 'A' }
    })
  })
})

describe('Antigravity adapter correlation', () => {
  it('ignores same-conversation events from another send and resumes after approval', async () => {
    type TurnEvent = import('../../../main/antigravity/antigravityProtocol').AntigravityTurnEvent
    let emit!: (event: TurnEvent) => void
    let messageId!: string
    const onAccepted = vi.fn()
    vi.stubGlobal('window', { electron: { antigravity: {
      onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
      sendMessage: async (request: { clientMessageId: string }) => {
        messageId = request.clientMessageId
        return { ok: true, cascadeId: 'cascade', messageId }
      },
      cancelRun: async () => undefined
    } } })
    const adapter = new AntigravityAdapter()
    const receive = vi.fn()
    adapter.onMessage(receive)
    const send = adapter.sendMessage({ accountId: 'account', conversationId: 'bot', text: 'Test', onAccepted })
    const activity = { type: 'activity' as const, accountId: 'account', activityCode: 'needs_approval', busy: false }
    const stream = { type: 'stream' as const, accountId: 'account', conversationId: 'bot', sessionId: 'cascade' }
    emit({ ...activity, messageId: 'other' })
    emit({ ...stream, messageId: 'other', text: 'Wrong reply', done: true })
    expect(adapter.getStatus('account')).toBe('busy')
    expect(receive).not.toHaveBeenCalled()

    emit({ ...activity, messageId })
    emit({ ...stream, messageId, text: 'Pending confirmation', done: false, waitingForApproval: true })
    expect((await send).sessionId).toBe('cascade')
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(adapter.getStatus('account')).toBe('attention')
    emit({ ...activity, messageId, activityCode: 'thinking', busy: true })
    emit({ ...stream, messageId, text: 'Resumed answer', done: true })
    expect(adapter.getStatus('account')).toBe('online')
    expect(receive.mock.calls.map(([event]) => event.text)).toEqual(['Pending confirmation', 'Resumed answer'])
  })
})
