import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesAdapter } from '@adapters/hermes/HermesAdapter'
import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, PlatformId, SendReceipt } from '@adapters/types'
import type { ProjectsRequest } from '@shared/projects'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from '@/store/botStore'
import type { CollabRoom, RoomMember } from '@/rooms/model'
import { flushRoomPersistence, stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'

const BRIEF = '<botark-project>\nProject: Launch site\n</botark-project>'

function stubProjects(attached: boolean) {
  const request = vi.fn(async (req: ProjectsRequest) => {
    if (req.op === 'brief') return attached ? { projectId: 'proj_1', name: 'Launch site', viaDefault: false, text: BRIEF } : null
    if (req.op === 'collect') return true
    if (req.op === 'list') return { projects: [], attachments: {} }
    throw new Error('unexpected ' + req.op)
  })
  vi.stubGlobal('window', { electron: { projects: { request } } })
  return request
}

const collected = (request: ReturnType<typeof stubProjects>) =>
  request.mock.calls.map(([req]) => req).filter((req): req is Extract<ProjectsRequest, { op: 'collect' }> => req.op === 'collect')

function makeBot(id: string, platformId: PlatformId, extra: Partial<Bot> = {}): Bot {
  return {
    id, name: id, emoji: '', description: '', platformId, groupId: 'g1', accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`, memory: [], notes: '', createdAt: 1, unread: 0, ...extra
  }
}

function account(id: string, platformId: PlatformId): BotAccount {
  return { id, platformId, displayName: id, handle: id, status: 'online' }
}

describe('collecting 1:1 results into the project', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, typing: {}, activity: {}, replyingTo: {} })
  })

  async function send(bot: Bot, attached: boolean) {
    const request = stubProjects(attached)
    useBotStore.setState({
      bots: [bot], accounts: { [bot.activeAccountId]: account(bot.activeAccountId, bot.platformId) },
      messages: {}, typing: {}, activity: {}, replyingTo: {}
    })
    const adapter = new HermesAdapter()
    vi.spyOn(adapter, 'sendMessage').mockImplementation(async ({ userMessageId, accountId }) => {
      useBotStore.getState().receiveMessage({
        id: 'reply_1', conversationId: bot.id, accountId, text: 'The landing page is drafted.', createdAt: Date.now()
      })
      return { messageId: userMessageId ?? 'remote', acceptedAt: Date.now() }
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    await useBotStore.getState().sendMessage(bot.id, 'draft the landing page')
    await vi.waitFor(() => undefined)
    return request
  }

  it('hands the finished reply of an attached chat to its project', async () => {
    const request = await send(makeBot('bot_hermes', 'hermes', { name: 'Hermes' }), true)
    expect(collected(request)).toEqual([{
      op: 'collect', target: { kind: 'chat', botId: 'bot_hermes' }, botId: 'bot_hermes', botName: 'Hermes', sourceName: 'Hermes',
      text: 'The landing page is drafted.'
    }])
  })

  it('collects nothing when no project applies', async () => {
    const request = await send(makeBot('bot_plain', 'hermes'), false)
    expect(collected(request)).toEqual([])
  })
})

describe('collecting room results into the project', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { electron: {} })
  })
  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function runRoom(attached: boolean, extra: Partial<CollabRoom> = {}) {
    const request = stubProjects(attached)
    const member: RoomMember = { botId: 'bot_m', name: 'Mira', accountId: 'acc_m', platform: 'dot', cursor: 0, sessionId: 'sess' }
    const room: CollabRoom = { id: 'room_p', title: 'Launch', brief: '', members: [member], mode: 'manual', limit: 4, messages: [], ...extra }
    useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, slackDestinations: {} })
    useBotStore.setState({
      bots: [makeBot('bot_m', 'dot', { name: 'Mira', accountIds: ['acc_m'], activeAccountId: 'acc_m' })],
      accounts: { acc_m: account('acc_m', 'dot') }, typing: {}, activity: {}
    })
    const listeners = new Set<(msg: IncomingMessage) => void>()
    const adapter = {
      id: 'dot',
      name: 'dot',
      getStatus: () => 'online',
      connect: async () => 'online',
      onMessage: (cb: (msg: IncomingMessage) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
      sendMessage: async (message: OutgoingMessage): Promise<SendReceipt> => {
        message.onAccepted?.()
        for (const listener of [...listeners]) {
          listener({ id: 'r1', conversationId: message.conversationId, accountId: message.accountId, text: '[FINAL]\nPlan is ready.', createdAt: Date.now() })
        }
        return { messageId: 'receipt', acceptedAt: Date.now(), sessionId: 'sess' }
      }
    } as unknown as PlatformAdapter
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    await submitBrief('room_p', '@Mira plan the launch')
    return request
  }

  it('hands the finished turn of an attached room to its project, with the room and bot names', async () => {
    const request = await runRoom(true)
    expect(collected(request)).toHaveLength(1)
    expect(collected(request)[0]).toMatchObject({
      op: 'collect', target: { kind: 'room', id: 'room_p' }, botId: 'bot_m', botName: 'Mira', sourceName: 'Launch'
    })
    expect(collected(request)[0]!.text).toContain('Plan is ready.')
  })

  it('never collects from Slack-mirrored rooms or rooms without a project', async () => {
    const slack = await runRoom(true, { slackChannel: 'C1', slackThread: 't1' })
    expect(slack.mock.calls.some(([req]) => req.op === 'brief')).toBe(true)
    expect(collected(slack)).toEqual([])
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    vi.restoreAllMocks()
    expect(collected(await runRoom(false))).toEqual([])
  })
})
