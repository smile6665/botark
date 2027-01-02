import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DispatchRunLifecycleEvent } from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import {
  createDispatchRunTracker,
  handleDispatchRuntimeRequest,
  projectMuseAccountSnapshots,
  projectRoomMessagesPage,
  projectRoomSnapshots
} from './dispatchRuntimeBridge'

function makeRoom(overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id: 'room-1',
    title: 'Launch Room',
    members: [
      {
        botId: 'bot-a',
        accountId: 'acc-1',
        platform: 'grok',
        name: 'Research Bot',
        agentId: 'agent-a',
        sessionId: 'sess-secret',
        hermesSessionKey: 'hermes-secret',
        cursor: 17,
        briefKey: 'brief-secret'
      }
    ],
    messages: [
      { id: 'm-1', author: 'User', text: 'Kick off', createdAt: 100 },
      { id: 'm-2', author: 'Research Bot', authorBotId: 'bot-a', text: 'On it', createdAt: 200 },
      { id: 'm-3', author: 'Research Bot', authorBotId: 'bot-a', text: '[TOOL]{"name":"x"}', localOnly: true, createdAt: 300 }
    ],
    mode: 'auto',
    limit: 6,
    brief: 'Kick off',
    createdAt: 50,
    slackChannel: 'C0SECRET',
    slackThread: '1700.1',
    branchOrigin: { parentRoomId: 'parent-secret', parentMessageId: 'pm-1', branchedAtMessageCount: 1, branchedAt: 10 },
    ...overrides
  }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-a',
    name: 'Research Bot',
    emoji: '',
    description: '',
    platformId: 'grok',
    groupId: 'g1',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    selectedAgentId: 'agent-a',
    activeSessionId: 'sess-secret',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

const ACCOUNTS: Record<string, BotAccount> = {
  'acc-1': { id: 'acc-1', platformId: 'grok', displayName: 'Grok', handle: 'grok', status: 'online' },
  'acc-2': { id: 'acc-2', platformId: 'grok', displayName: 'Grok 2', handle: 'grok2', status: 'offline' }
}

describe('projectRoomSnapshots', () => {
  it('copies only whitelisted room/member fields and derives online status', () => {
    const rooms = [
      makeRoom(),
      makeRoom({
        id: 'room-2',
        members: [{ botId: 'bot-b', accountId: 'acc-2', platform: 'grok', name: 'Offline Bot', cursor: 0 }]
      })
    ]
    const snapshots = projectRoomSnapshots(rooms, ACCOUNTS, (platform, accountId) =>
      platform === 'grok' && accountId === 'acc-2' ? 'attention' : undefined
    )
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0]).toEqual({
      roomId: 'room-1',
      name: 'Launch Room',
      mode: 'auto',
      members: [
        { botId: 'bot-a', name: 'Research Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'agent-a' }
      ],
      messageCount: 3,
      lastActivityAt: 300
    })
    // Adapter status 'attention' counts as online; store fallback is used when no adapter status exists.
    expect(snapshots[1]!.members[0]!.online).toBe(true)
    expect(projectRoomSnapshots([rooms[1]!], ACCOUNTS)[0]!.members[0]!.online).toBe(false)

    const serialized = JSON.stringify(snapshots)
    for (const forbidden of ['parent-secret', 'C0SECRET', '1700.1', 'sess-secret', 'hermes-secret', 'brief-secret', 'cursor', 'branchOrigin']) {
      expect(serialized).not.toContain(forbidden)
    }
  })
})

describe('projectRoomMessagesPage', () => {
  it('returns null for unknown rooms and pages backwards with `before`', () => {
    const rooms = [makeRoom()]
    expect(projectRoomMessagesPage(rooms, 'missing')).toBeNull()

    const tail = projectRoomMessagesPage(rooms, 'room-1')
    expect(tail).toMatchObject({ roomId: 'room-1', hasMore: false })
    expect(tail!.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3'])
    expect(tail!.messages[2]).toMatchObject({ localOnly: true, role: 'assistant' })

    const older = projectRoomMessagesPage(rooms, 'room-1', { before: 'm-3' })
    expect(older!.messages.map((m) => m.id)).toEqual(['m-1', 'm-2'])
    expect(older!.hasMore).toBe(false)

    expect(projectRoomMessagesPage(rooms, 'room-1', { before: 'nope' })).toEqual({
      roomId: 'room-1',
      messages: [],
      hasMore: false
    })

    const bounded = projectRoomMessagesPage(rooms, 'room-1', { scanLimit: 1 })
    expect(bounded!.messages.map((m) => m.id)).toEqual(['m-3'])
    expect(bounded!.hasMore).toBe(true)
  })

  it('flags media rows without copying media payloads or references', () => {
    const room = makeRoom({
      messages: [
        {
          id: 'm-media',
          author: 'Research Bot',
          authorBotId: 'bot-a',
          text: '',
          localOnly: true,
          media: [{ kind: 'image', path: 'data:image/png;base64,AAAABBBB', name: 'secret.png' }],
          references: [{ label: 'Requested tool', text: 'secret_tool' }],
          createdAt: 400
        }
      ]
    })
    const page = projectRoomMessagesPage([room], 'room-1')
    expect(page!.messages[0]).toMatchObject({ id: 'm-media', hasMedia: true, localOnly: true, text: '' })
    expect(JSON.stringify(page)).not.toContain('AAAABBBB')
    expect(JSON.stringify(page)).not.toContain('secret_tool')
  })
})

describe('createDispatchRunTracker', () => {
  it('tracks room turn lifecycle and emits a single end event', () => {
    const events: DispatchRunLifecycleEvent[] = []
    let now = 10_000
    const tracker = createDispatchRunTracker({
      push: (event) => events.push(event),
      getBots: () => [makeBot()],
      getAccounts: () => ACCOUNTS,
      getRooms: () => [makeRoom()],
      getSpeakers: () => ({ 'room-1': 'Research Bot' }),
      isBotGenerating: () => false,
      now: () => now
    })

    tracker.onRoomEvent({ type: 'start', roomId: 'room-1', phase: 'queued' })
    tracker.onRoomEvent({ type: 'phase', roomId: 'room-1', phase: 'streaming', botId: 'bot-a' })
    // Activity heartbeats inside the throttle window are suppressed.
    now += 100
    tracker.onRoomEvent({ type: 'activity', roomId: 'room-1', botId: 'bot-a' })
    now += 1_000
    tracker.onRoomEvent({ type: 'activity', roomId: 'room-1', botId: 'bot-a' })
    tracker.onRoomEvent({ type: 'end', roomId: 'room-1' })
    tracker.onRoomEvent({ type: 'end', roomId: 'room-1' })

    const upserts = events.filter((e) => e.op === 'upsert')
    expect(upserts).toHaveLength(3)
    expect(upserts[0]).toMatchObject({ op: 'upsert', run: { runId: 'room:room-1', kind: 'room', phase: 'queued', roomId: 'room-1' } })
    expect(upserts[1]).toMatchObject({
      op: 'upsert',
      run: { runId: 'room:room-1', phase: 'streaming', botId: 'bot-a', botName: 'Research Bot', accountId: 'acc-1', agentId: 'agent-a' }
    })
    expect(events.filter((e) => e.op === 'end')).toEqual([{ op: 'end', runId: 'room:room-1' }])
    expect(tracker.size).toBe(0)
  })

  it('reports waiting_tool summaries without message content', () => {
    const events: DispatchRunLifecycleEvent[] = []
    const tracker = createDispatchRunTracker({
      push: (event) => events.push(event),
      getBots: () => [makeBot()],
      getAccounts: () => ACCOUNTS,
      getRooms: () => [makeRoom()],
      getSpeakers: () => ({}),
      isBotGenerating: () => false,
      now: () => 1
    })
    tracker.onRoomEvent({ type: 'phase', roomId: 'room-1', phase: 'waiting_tool', botId: 'bot-a', summary: 'Tool: web_search' })
    expect(events[0]).toMatchObject({ op: 'upsert', run: { phase: 'waiting_tool', lastSummary: 'Tool: web_search' } })
  })

  it('keeps a direct bot run alive while the reply streams and ends it once idle', () => {
    const events: DispatchRunLifecycleEvent[] = []
    let generating = true
    const bot = makeBot()
    const tracker = createDispatchRunTracker({
      push: (event) => events.push(event),
      getBots: () => [bot],
      getAccounts: () => ACCOUNTS,
      getRooms: () => [],
      getSpeakers: () => ({}),
      isBotGenerating: () => generating,
      now: () => 5_000
    })

    tracker.onBotDeliveryEvent({ type: 'start', botId: 'bot-a', phase: 'connecting' })
    tracker.onBotDeliveryEvent({ type: 'phase', botId: 'bot-a', phase: 'streaming' })
    // Delivery settled (platform accepted), but the reply is still streaming -> run stays alive.
    tracker.onBotDeliveryEvent({ type: 'end', botId: 'bot-a' })
    expect(tracker.size).toBe(1)
    expect(events.filter((e) => e.op === 'end')).toHaveLength(0)

    generating = false
    tracker.reconcile()
    expect(tracker.size).toBe(0)
    expect(events.at(-1)).toEqual({ op: 'end', runId: 'bot:bot-a' })

    const phases = events.filter((e) => e.op === 'upsert').map((e) => (e.op === 'upsert' ? e.run.phase : ''))
    expect(phases).toEqual(['connecting', 'streaming', 'streaming'])
  })

  it('surfaces waiting_approval when the backing account needs attention', () => {
    const events: DispatchRunLifecycleEvent[] = []
    const tracker = createDispatchRunTracker({
      push: (event) => events.push(event),
      getBots: () => [makeBot()],
      getAccounts: () => ({ 'acc-1': { ...ACCOUNTS['acc-1']!, status: 'attention' } }),
      getRooms: () => [],
      getSpeakers: () => ({}),
      isBotGenerating: () => true,
      now: () => 1
    })
    tracker.reconcile()
    expect(events[0]).toMatchObject({
      op: 'upsert',
      run: { runId: 'bot:bot-a', phase: 'waiting_approval', lastSummary: 'Waiting for approval' }
    })
    tracker.flushEnd()
    expect(events.at(-1)).toEqual({ op: 'end', runId: 'bot:bot-a' })
    expect(tracker.size).toBe(0)
  })
})

describe('projectMuseAccountSnapshots (#376)', () => {
  const snapshotAccounts = useBotStore.getState().accounts

  afterEach(() => {
    useBotStore.setState({ accounts: snapshotAccounts })
  })

  it('projects only Meta Muse accounts with id + label and strips login fingerprints and secrets', async () => {
    const accounts: Record<string, BotAccount> = {
      'acc-1': ACCOUNTS['acc-1']!,
      'muse-1': {
        id: 'muse-1',
        platformId: 'meta-muse',
        displayName: 'Work Muse',
        handle: 'work@muse',
        label: 'My Muse',
        status: 'online',
        importKey: 'otp-secret@example.com',
        statusDetail: 'token=supersecret'
      },
      'muse-2': {
        id: 'muse-2',
        platformId: 'meta-muse',
        displayName: '',
        handle: 'personal@muse',
        status: 'offline'
      },
      'muse-blank': { id: '   ', platformId: 'meta-muse', displayName: 'Blank', handle: '', status: 'offline' }
    }
    expect(projectMuseAccountSnapshots(accounts)).toEqual([
      { accountId: 'muse-1', label: 'My Muse' },
      { accountId: 'muse-2', label: 'personal@muse' }
    ])

    useBotStore.setState({ accounts })
    const response = await handleDispatchRuntimeRequest({ op: 'list_muse_accounts' })
    expect(response).toEqual({
      op: 'list_muse_accounts',
      ok: true,
      accounts: [
        { accountId: 'muse-1', label: 'My Muse' },
        { accountId: 'muse-2', label: 'personal@muse' }
      ]
    })
    const serialized = JSON.stringify(response)
    for (const forbidden of ['otp-secret@example.com', 'supersecret', 'importKey', 'statusDetail', 'acc-1']) {
      expect(serialized).not.toContain(forbidden)
    }
  })
})

describe('handleDispatchRuntimeRequest stop_run liveness', () => {
  const snapshot = {
    bots: useBotStore.getState().bots,
    accounts: useBotStore.getState().accounts,
    typing: useBotStore.getState().typing,
    activity: useBotStore.getState().activity,
    cancelGeneration: useBotStore.getState().cancelGeneration,
    rooms: useRooms.getState().rooms,
    speakers: useRooms.getState().speakers
  }

  afterEach(() => {
    useBotStore.setState(snapshot)
    useRooms.setState({ rooms: snapshot.rooms, speakers: snapshot.speakers })
  })

  it('is a clean no-op for an already-idle bot and cancels only a running bot', async () => {
    const cancelGeneration = vi.fn(async () => undefined)
    useBotStore.setState({
      bots: [makeBot()],
      accounts: ACCOUNTS,
      typing: {},
      activity: {},
      cancelGeneration
    })

    const idle = await handleDispatchRuntimeRequest({ op: 'stop_run', runId: 'bot:bot-a', kind: 'bot', botId: 'bot-a' })
    expect(idle).toEqual({ op: 'stop_run', ok: true, stopped: false })
    expect(cancelGeneration).not.toHaveBeenCalled()

    useBotStore.setState({ typing: { 'bot-a': true } })
    const active = await handleDispatchRuntimeRequest({ op: 'stop_run', runId: 'bot:bot-a', kind: 'bot', botId: 'bot-a' })
    expect(active).toEqual({ op: 'stop_run', ok: true, stopped: true })
    expect(cancelGeneration).toHaveBeenCalledExactlyOnceWith('bot-a')
  })

  it('is a clean no-op for a room that is not running', async () => {
    useRooms.setState({ rooms: [makeRoom()], speakers: {} })
    const idle = await handleDispatchRuntimeRequest({ op: 'stop_run', runId: 'room:room-1', kind: 'room', roomId: 'room-1' })
    expect(idle).toEqual({ op: 'stop_run', ok: true, stopped: false })
  })
})
