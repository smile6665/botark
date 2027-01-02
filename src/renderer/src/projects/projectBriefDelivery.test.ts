import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, PlatformId, SendReceipt } from '@adapters/types'
import { resolveProjectFor, type ProjectsRequest } from '@shared/projects'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from '@/store/botStore'
import type { CollabRoom, RoomMember } from '@/rooms/model'
import { branchRoom, flushRoomPersistence, roomProjectTarget, stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'

const BRIEF = '<botark-project>\nProject: Launch site\nFiles:\n- docs/\n</botark-project>'

function stubProjects(attached: (request: Extract<ProjectsRequest, { op: 'brief' }>) => boolean) {
  const request = vi.fn(async (req: ProjectsRequest) => {
    if (req.op !== 'brief') throw new Error('unexpected ' + req.op)
    return attached(req) ? { projectId: 'proj_1', name: 'Launch site', viaDefault: false, text: BRIEF } : null
  })
  vi.stubGlobal('window', { electron: { projects: { request } } })
  return request
}

function makeBot(id: string, platformId: PlatformId, extra: Partial<Bot> = {}): Bot {
  return {
    id, name: id, emoji: '', description: '', platformId, groupId: 'g1', accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`, memory: [], notes: '', createdAt: 1, unread: 0, ...extra
  }
}

function account(id: string, platformId: PlatformId): BotAccount {
  return { id, platformId, displayName: id, handle: id, status: 'online' }
}

describe('project brief in 1:1 chats', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, typing: {}, activity: {}, replyingTo: {} })
  })

  async function send(bot: Bot, attached: boolean) {
    const request = stubProjects(() => attached)
    useBotStore.setState({
      bots: [bot], accounts: { [bot.activeAccountId]: account(bot.activeAccountId, bot.platformId) },
      messages: {}, typing: {}, activity: {}, replyingTo: {}
    })
    const adapter = new HermesAdapter()
    const sent: string[] = []
    vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ text, userMessageId }) => {
      sent.push(text)
      return { messageId: userMessageId ?? 'remote', acceptedAt: Date.now() }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    await useBotStore.getState().sendMessage(bot.id, 'hello there')
    return { request, sent }
  }

  it('adds the brief to the outbound text of an attached chat, not to the visible bubble', async () => {
    const bot = makeBot('bot_hermes', 'hermes')
    const { request, sent } = await send(bot, true)
    expect(request).toHaveBeenCalledWith({
      op: 'brief', target: { kind: 'chat', botId: 'bot_hermes' }, access: 'tools', scope: 'bot_hermes:acc_bot_hermes'
    })
    expect(sent).toEqual([`${BRIEF}\n\nhello there`])
    expect(useBotStore.getState().messages[bot.id]?.[0]?.text).toBe('hello there')
  })

  it('asks for a manual-access brief on platforms without tools, and sends plain text when nothing is attached', async () => {
    const { request } = await send(makeBot('bot_dot', 'dot'), true)
    expect(request.mock.calls[0]![0]).toMatchObject({ access: 'manual' })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    const { sent } = await send(makeBot('bot_plain', 'dot'), false)
    expect(sent).toEqual(['hello there'])
  })

  it('does not add a brief to platform group chats', async () => {
    const { request, sent } = await send(makeBot('bot_group', 'grok', { isGroup: true }), true)
    expect(request).not.toHaveBeenCalled()
    expect(sent).toEqual(['hello there'])
  })
})

describe('project brief in rooms', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { electron: {} })
  })
  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ slackDestinations: {} })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const defaults = {
    defaultProjectId: 'proj_1', attachments: {},
    projects: [{ id: 'proj_1', name: 'Launch site', instructions: '', sources: [], createdAt: 1, updatedAt: 1 }]
  }

  async function runRoom(platform: PlatformId, extra: Partial<CollabRoom> = {}, bound = false) {
    const request = stubProjects((req) => req.target.kind === 'room' && req.target.id === 'room_p' && !!resolveProjectFor(defaults, req.target))
    const run = vi.fn(async () => 'Approval denied')
    Object.assign(window.electron!, { workspace: { run } })
    const member: RoomMember = { botId: 'bot_m', name: 'Mira', accountId: 'acc_m', platform, cursor: 0, sessionId: 'sess' }
    const room: CollabRoom = { id: 'room_p', title: 'Launch', brief: '', members: [member], mode: 'manual', limit: 4, messages: [], ...extra }
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, slackDestinations: bound ? { room_p: { channel: 'C1' } } : {} })
    useBotStore.setState({
      bots: [makeBot('bot_m', platform, { name: 'Mira', accountIds: ['acc_m'], activeAccountId: 'acc_m' })],
      accounts: { acc_m: account('acc_m', platform) }, typing: {}, activity: {}
    })
    const listeners = new Set<(msg: IncomingMessage) => void>()
    const prompts: string[] = []
    const adapter = {
      id: platform,
      name: platform,
      getStatus: () => 'online',
      connect: async () => 'online',
      onMessage: (cb: (msg: IncomingMessage) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
      sendMessage: async (message: OutgoingMessage): Promise<SendReceipt> => {
        prompts.push(message.text)
        message.onAccepted?.()
        for (const listener of [...listeners]) {
          listener({ id: 'r1', conversationId: message.conversationId, accountId: message.accountId, text: bound && prompts.length === 1
            ? '[TOOL] {"name":"project_list","args":{}}'
            : '[FINAL]\nDone.', createdAt: Date.now() })
        }
        return { messageId: 'receipt', acceptedAt: Date.now(), sessionId: 'sess' }
      }
    } as unknown as PlatformAdapter
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    await submitBrief('room_p', '@Mira plan the launch')
    return { request, prompts, run, room }
  }

  it('excludes the default from prompts and the inspector and flags reads for approval on a Slack binding', async () => {
    const { request, prompts, run, room } = await runRoom('dot', {}, true)
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      op: 'brief', target: { kind: 'room', id: room.id, external: true }
    }))
    expect(prompts.join(' ')).not.toContain('<botark-project>')
    expect(run).toHaveBeenCalledWith(room.id, 'project_list', {}, expect.anything(), expect.objectContaining({ external: true }))
    expect(resolveProjectFor(defaults, roomProjectTarget(room))).toBeUndefined()
  })

  it('requests a quarter of the compact room budget', async () => {
    const { request } = await runRoom('dot', { promptBudget: { preset: 'compact' } })
    expect(request.mock.calls[0]![0]).toMatchObject({ op: 'brief', maxChars: 1500 })
  })

  it('does not publish a branch if copying the parent project setting fails', async () => {
    await runRoom('dot')
    const parent = useRooms.getState().rooms[0]!
    const request = vi.fn().mockRejectedValue(new Error('Registry unavailable'))
    vi.stubGlobal('window', { electron: { projects: { request } } })
    expect(await branchRoom(parent.id, parent.messages[0]!.id)).toBeUndefined()
    expect(request).toHaveBeenCalledWith({ op: 'branchRoom', parentId: parent.id, roomId: expect.any(String) })
    expect(useRooms.getState().rooms).toHaveLength(1)
  })

  it('adds the brief to every turn of an attached room', async () => {
    const { request, prompts } = await runRoom('dot')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain(BRIEF)
    expect(prompts[0]).toContain('plan the launch')
    expect(request).toHaveBeenCalledWith({ op: 'brief', target: { kind: 'room', id: 'room_p' }, access: 'tools', botId: 'bot_m', maxChars: 3000 })
  })

  it('tells platforms that refuse tools to ask for files, and marks Slack-mirrored rooms as external', async () => {
    const hark = await runRoom('hark')
    expect(hark.request.mock.calls[0]![0]).toMatchObject({ access: 'manual' })
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    vi.restoreAllMocks()
    const slack = await runRoom('dot', { slackChannel: 'C1', slackThread: 't1' })
    expect(slack.request.mock.calls[0]![0]).toMatchObject({ target: { kind: 'room', id: 'room_p', external: true } })
  })
})
