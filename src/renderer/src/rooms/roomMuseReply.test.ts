import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError, type AdapterEvent, type IncomingMessage, type OutgoingMessage, type PlatformAdapter, type SendReceipt } from '@adapters/types'
import type { MuseMainEvent } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import * as roomModel from './model'
import type { CollabRoom, RoomMember } from './model'
import { flushRoomPersistence, stopRoom, submitBrief, useRooms } from './roomStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function setupMuseRoom(opts: {
  mode?: CollabRoom['mode']
  museSend: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt | void>
  harkSend?: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt | void>
  startSession?: () => Promise<{ sessionId: string | null }>
}) {
  const roster: RoomMember[] = [
    { botId: 'bot_muse', name: 'Muse', platform: 'meta-muse', accountId: 'acc_muse', cursor: 0 },
    { botId: 'bot_hark', name: 'Hark', platform: 'hark', accountId: 'acc_hark', cursor: 0, sessionId: 'conv_hark' }
  ]
  const room: CollabRoom = {
    id: 'room-muse-237',
    title: 'Muse Room',
    brief: '',
    members: roster,
    mode: opts.mode ?? 'manual',
    limit: 6,
    messages: []
  }
  useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, slackDestinations: {}, externalAudiences: {} })

  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = roster.map((member) => {
    accounts[member.accountId] = {
      id: member.accountId,
      platformId: member.platform,
      displayName: member.name,
      handle: member.name.toLowerCase(),
      status: 'online'
    }
    return {
      id: member.botId,
      name: member.name,
      emoji: '',
      description: '',
      platformId: member.platform,
      groupId: 'g1',
      accountIds: [member.accountId],
      activeAccountId: member.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
  })
  useBotStore.setState({ bots, accounts, typing: {}, activity: {} })

  const listenersByPlatform = { 'meta-muse': new Set<(event: AdapterEvent) => void>(), hark: new Set<(event: AdapterEvent) => void>() }
  const makeAdapter = (platform: 'meta-muse' | 'hark'): PlatformAdapter => {
    const listeners = listenersByPlatform[platform]
    const send = platform === 'meta-muse' ? opts.museSend : opts.harkSend
    return {
      id: platform,
      name: platform,
      listAccounts: async () => [],
      connect: async () => 'online',
      disconnect: async () => undefined,
      getStatus: () => 'online',
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      onMessage: (cb) => {
        const listener = (event: AdapterEvent) => {
          if (event.type === 'message') cb(event.message)
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      sendMessage: async (msg) => {
        const emit = (event: AdapterEvent) => {
          for (const listener of [...listeners]) listener(event)
        }
        const receipt = send
          ? await send(msg, emit)
          : (() => {
              msg.onAccepted?.()
              emit({
                type: 'message',
                message: { id: 'hark_reply', conversationId: msg.conversationId, accountId: msg.accountId, text: '[FINAL]\nHark done', createdAt: Date.now() }
              })
              return undefined
            })()
        return receipt ?? { messageId: 'receipt', acceptedAt: Date.now(), sessionId: msg.sessionId }
      }
    }
  }
  const museAdapter = makeAdapter('meta-muse')
  const harkAdapter = makeAdapter('hark')
  vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => id === 'meta-muse' ? museAdapter : id === 'hark' ? harkAdapter : undefined)

  let museStreamListener: ((event: MuseMainEvent & { sessionId?: string; sendId?: string }) => void) | undefined
  const unsubscribeMuseEvents = vi.fn()
  const cancelChat = vi.fn().mockResolvedValue({ ok: true })
  const startSession = vi.fn(opts.startSession ?? (async () => ({ sessionId: 'sess_muse' })))
  vi.stubGlobal('window', {
    electron: {
      muse: {
        startSession,
        cancelChat,
        onEvent: (listener: typeof museStreamListener) => {
          museStreamListener = listener
          return unsubscribeMuseEvents
        }
      },
      hark: { rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv_hark' } }) }
    }
  })

  const emitMuseStream = (event: MuseMainEvent & { sessionId?: string; sendId?: string }) => museStreamListener?.(event)
  return { room, emitMuseStream, cancelChat, startSession, unsubscribeMuseEvents }
}

describe('Collaboration room Muse completion and live preview (#237)', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { electron: {} })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps a late Muse session when ACK had no session and the stream fails mid-reply', async () => {
    const { room, emitMuseStream } = setupMuseRoom({
      startSession: async () => ({ sessionId: null }),
      museSend: async (msg) => {
        msg.onAccepted?.()
        emitMuseStream({
          type: 'stream', accountId: msg.accountId, conversationId: msg.conversationId,
          sessionId: 'sess_late', messageId: 'a', text: 'Partial', done: false
        })
        throw new Error('stream failed')
      }
    })
    await submitBrief(room.id, '@Muse review this')
    expect(useRooms.getState().rooms[0]!.members[0]!.sessionId).toBe('sess_late')
    expect(useRooms.getState().rooms[0]!.messages.some((m) => m.text === 'Partial')).toBe(false)
  })

  it('persists a late session before any bubble, only for the accepted room turn and account', async () => {
    let beforeMatch: string | undefined
    const { room, emitMuseStream } = setupMuseRoom({
      museSend: async (msg) => {
        const event = {
          type: 'room-session' as const, accountId: msg.accountId, conversationId: msg.conversationId, sessionId: 'rotated'
        }
        emitMuseStream(event)
        msg.onAccepted?.()
        emitMuseStream({ ...event, accountId: 'other' })
        emitMuseStream({ ...event, conversationId: 'room-turn-other' })
        beforeMatch = useRooms.getState().rooms[0]!.members[0]!.sessionId
        emitMuseStream(event)
        throw new Error('stream failed before reply')
      }
    })
    await submitBrief(room.id, '@Muse review this')
    expect(beforeMatch).toBe('sess_muse')
    expect(useRooms.getState().rooms[0]!.members[0]).toMatchObject({ sessionId: 'rotated', cursor: 0 })
  })

  it('shows Muse live preview in liveReplies while sendMessage is still pending, then publishes once', async () => {
    const pending = deferred<SendReceipt>()
    let request: OutgoingMessage | undefined
    const media = [{ kind: 'image' as const, path: 'workspace/generated/review.png', name: 'review.png' }]
    const { room, emitMuseStream, unsubscribeMuseEvents } = setupMuseRoom({
      museSend: async (msg, emit) => {
        request = msg
        msg.onAccepted?.()
        await pending.promise
        emit({
          type: 'message',
          message: {
            id: 'muse_native_bot_1', conversationId: msg.conversationId, accountId: msg.accountId,
            sessionId: 'sess_muse', text: 'Review complete.', media, createdAt: Date.now()
          }
        })
        return { messageId: 'out_1', acceptedAt: Date.now(), sessionId: 'sess_muse' }
      }
    })

    const run = submitBrief(room.id, '@Muse review this')
    await vi.waitFor(() => expect(request).toBeDefined())
    const send = request!

    emitMuseStream({
      type: 'stream', accountId: send.accountId, conversationId: 'room-turn-other',
      sessionId: 'sess_muse', messageId: 'muse_native_bot_1', text: 'Wrong turn', done: false
    })
    expect(useRooms.getState().liveReplies[room.id]).toBeUndefined()

    emitMuseStream({
      type: 'stream', accountId: send.accountId, conversationId: send.conversationId,
      sessionId: 'sess_muse', messageId: 'muse_native_bot_1', text: 'Reviewing the diff…', done: false
    })
    expect(useRooms.getState().liveReplies[room.id]).toMatchObject({
      author: 'Muse', authorBotId: 'bot_muse', text: 'Reviewing the diff…'
    })

    emitMuseStream({
      type: 'stream', accountId: send.accountId, conversationId: send.conversationId,
      sessionId: 'sess_muse', messageId: 'muse_native_bot_1', text: 'Review complete.', media, done: true
    })
    expect(useRooms.getState().liveReplies[room.id]).toMatchObject({ text: 'Review complete.', media })
    expect(useRooms.getState().rooms[0]?.messages.filter((m) => m.authorBotId)).toEqual([])

    pending.resolve({ messageId: 'out_1', acceptedAt: Date.now(), sessionId: 'sess_muse' })
    await run

    expect(unsubscribeMuseEvents).toHaveBeenCalledOnce()
    const finalRoom = useRooms.getState().rooms[0]!
    expect(useRooms.getState().liveReplies[room.id]).toBeUndefined()
    expect(useRooms.getState().speakers[room.id]).toBeUndefined()
    expect(finalRoom.messages.filter((m) => m.authorBotId === 'bot_muse')).toEqual([
      expect.objectContaining({ text: 'Review complete.', media })
    ])
  })

  it('clears the member speaking indicator as soon as that member’s reply is published in a multi-bot run', async () => {
    const speakersWhenPublished: Array<string | undefined> = []
    const { room } = setupMuseRoom({
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_r1', conversationId: msg.conversationId, accountId: msg.accountId, text: '@Hark please review', createdAt: 1 }
        })
      }
    })
    const unsubscribe = useRooms.subscribe((state, prev) => {
      const before = prev.rooms[0]?.messages.length ?? 0
      const after = state.rooms[0]?.messages ?? []
      if (after.length > before && after.slice(before).some((m) => m.authorBotId === 'bot_muse')) {
        speakersWhenPublished.push(state.speakers[room.id])
      }
    })
    try {
      await submitBrief(room.id, '@Muse @Hark discuss')
    } finally {
      unsubscribe()
    }
    expect(speakersWhenPublished).toEqual([undefined])
    const finalRoom = useRooms.getState().rooms[0]!
    expect(finalRoom.messages.filter((m) => m.authorBotId).map((m) => m.author)).toEqual(['Muse', 'Hark'])
    expect(deriveRoomTasks(finalRoom).counts).toMatchObject({ open: 0, working: 0 })
  })

  it('preserves buffered completed Muse reply, media, and session when sendMessage times out without double-posting', async () => {
    const hung = deferred<SendReceipt>()
    const media = [{ kind: 'image' as const, path: 'workspace/generated/park.png', name: 'park.png' }]
    const { room, emitMuseStream, cancelChat } = setupMuseRoom({
      startSession: async () => ({ sessionId: null }),
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emitMuseStream({
          type: 'stream', accountId: msg.accountId, conversationId: msg.conversationId,
          sessionId: 'sess_allocated', messageId: 'muse_native_bot_1', text: 'Image ready.', media, done: true
        })
        emit({
          type: 'message',
          message: {
            id: 'muse_native_bot_1', conversationId: msg.conversationId, accountId: msg.accountId,
            sessionId: 'sess_allocated', text: 'Image ready.', media, createdAt: Date.now()
          }
        })
        return hung.promise
      }
    })

    await submitBrief(room.id, '@Muse generate image', { timeouts: { turnMs: 40 } })
    const state = useRooms.getState()
    const finalRoom = state.rooms[0]!
    const posts = finalRoom.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      text: 'Image ready.',
      media,
      mediaSource: { accountId: 'acc_muse', platform: 'meta-muse', sessionId: 'sess_allocated' }
    })
    expect(finalRoom.members.find((m) => m.botId === 'bot_muse')?.sessionId).toBe('sess_allocated')
    expect(finalRoom.messages.some((m) => m.notice)).toBe(false)
    expect(state.errors[room.id]).toBeUndefined()
    expect(state.speakers[room.id]).toBeUndefined()
    expect(state.liveReplies[room.id]).toBeUndefined()
    expect(cancelChat).toHaveBeenCalledWith('acc_muse', 'sess_allocated')

    hung.reject(new Error('late gateway timeout'))
    await hung.promise.catch(() => undefined)
    await Promise.resolve()
    expect(useRooms.getState().rooms[0]?.messages.filter((m) => m.authorBotId === 'bot_muse')).toHaveLength(1)
    expect(useRooms.getState().rooms[0]?.messages.some((m) => m.notice)).toBe(false)
  })

  it('flushes all completed Muse bubbles once when sendMessage rejects after delivery', async () => {
    const media: IncomingMessage['media'] = [{ kind: 'file', path: 'workspace/report.md', name: 'report.md' }]
    const { room } = setupMuseRoom({
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_native_bot_1', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: 'First part', createdAt: 1 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_native_bot_2', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: 'Second part', media, createdAt: 2 }
        })
        throw new AdapterError('timeout', 'Muse turn timed out')
      }
    })

    await submitBrief(room.id, '@Muse write report')
    const finalRoom = useRooms.getState().rooms[0]!
    const posts = finalRoom.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ text: 'First part\n\nSecond part', media })
    expect(finalRoom.messages.some((m) => m.notice)).toBe(false)
    expect(useRooms.getState().errors[room.id]).toBeUndefined()
    expect(useRooms.getState().speakers[room.id]).toBeUndefined()
  })

  it('honors [FINAL] on the tail bubble of a multi-bubble Muse reply even when an earlier bubble mentions a peer', async () => {
    const harkSend = vi.fn()
    const { room } = setupMuseRoom({
      mode: 'auto',
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_native_bot_1', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '@Hark 我先核对一下数据。', createdAt: 1 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_native_bot_2', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '[FINAL]\n最终调研报告已完成。', createdAt: 2 }
        })
      },
      harkSend: async (msg, emit) => {
        harkSend(msg)
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'hark_unexpected', conversationId: msg.conversationId, accountId: msg.accountId, text: 'Unexpected handoff', createdAt: 3 }
        })
      }
    })

    await submitBrief(room.id, '请调研并定稿')
    const finalRoom = useRooms.getState().rooms[0]!
    const posts = finalRoom.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      text: '[FINAL]\n\n@Hark 我先核对一下数据。\n\n最终调研报告已完成。',
      final: true
    })
    expect(finalRoom.finalId).toBe(posts[0]!.id)
    expect(harkSend).not.toHaveBeenCalled()
    expect(finalRoom.messages.filter((m) => m.authorBotId === 'bot_hark')).toEqual([])
  })

  it('slices the [FINAL] bubble by its cleaned length so earlier bubbles survive intact', async () => {
    const { room } = setupMuseRoom({
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_bubble_1', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: 'Checking the file now', createdAt: 1 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_bubble_2', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '[FINAL]\nAll done.   \n', createdAt: 2 }
        })
      }
    })

    await submitBrief(room.id, '@Muse check the file')
    const posts = useRooms.getState().rooms[0]!.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    // The raw tail bubble is longer than its cleaned form (trailing spaces);
    // slicing by the raw length used to chop "now" down to "n".
    expect(posts[0]).toMatchObject({
      text: '[FINAL]\n\nChecking the file now\n\nAll done.',
      final: true
    })
  })

  it('keeps earlier bubbles and never leaks raw protocol tags from a salvaged [FINAL] bubble', async () => {
    const { room } = setupMuseRoom({
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_bubble_1', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: 'Short preface', createdAt: 1 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_bubble_2', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '[FINAL]\nAnswer<event-ref task_id="t1" event_id="e1" />', createdAt: 2 }
        })
      }
    })

    await submitBrief(room.id, '@Muse answer')
    const posts = useRooms.getState().rooms[0]!.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      text: '[FINAL]\n\nShort preface\n\nAnswer',
      final: true
    })
    expect(posts[0]!.text).not.toContain('<event-ref')
  })

  it('honors [FINAL] when a protocol-only bubble trails the final bubble', async () => {
    const { room } = setupMuseRoom({
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: { id: 'muse_bubble_1', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: 'Checking the file now', createdAt: 1 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_bubble_2', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '[FINAL]\nAll done.', createdAt: 2 }
        })
        emit({
          type: 'message',
          message: { id: 'muse_bubble_3', conversationId: msg.conversationId, accountId: msg.accountId, sessionId: 'sess_muse', text: '<event-ref task_id="t1" event_id="e1" />', createdAt: 3 }
        })
      }
    })

    await submitBrief(room.id, '@Muse check the file')
    const posts = useRooms.getState().rooms[0]!.messages.filter((m) => m.authorBotId === 'bot_muse')
    expect(posts).toHaveLength(1)
    // The trailing bubble is raw-nonblank but cleans to '', so the raw tail
    // must not hide the [FINAL] marker on the real last bubble.
    expect(posts[0]).toMatchObject({
      text: '[FINAL]\n\nChecking the file now\n\nAll done.',
      final: true
    })
    expect(posts[0]!.text).not.toContain('<event-ref')
  })

  it('cleans 300 live-preview stream deltas of a growing 35 KB markdown reply byte-for-byte via the fast path', async () => {
    const parts: string[] = []
    for (let i = 0; i < 80; i++) {
      parts.push(
        `## Section ${i}: Architecture & Protocol Review`,
        '',
        `This paragraph reviews **adapter ${i}** with \`inlineCode(${i})\`, a [reference](https://example.com/doc/${i}), and ~~deprecated~~ notes.`,
        '',
        `- [x] Verify envelope framing for session ${i}`,
        `- [ ] Check reconnect backoff and timeout handling`,
        '',
        '```ts',
        `export function checkSession${i}(id: string): boolean {`,
        `  return id.length > 0 && id.startsWith('sess_${i}')`,
        `}`,
        '```',
        ''
      )
    }
    const full = parts.join('\n').trim()
    const pending = deferred<SendReceipt>()
    let request: OutgoingMessage | undefined
    const { room, emitMuseStream } = setupMuseRoom({
      museSend: async (msg) => {
        request = msg
        msg.onAccepted?.()
        return pending.promise
      }
    })
    const cleanSpy = vi.spyOn(roomModel, 'cleanRoomReplyText')

    const run = submitBrief(room.id, '@Muse review this')
    await vi.waitFor(() => expect(request).toBeDefined())
    const send = request!

    for (let i = 1; i <= 20; i++) {
      emitMuseStream({
        type: 'stream', accountId: send.accountId, conversationId: send.conversationId,
        sessionId: 'sess_muse', messageId: 'muse_native_live', text: full.slice(0, i * 200), done: false
      })
    }

    const frames = 300
    const expected: string[] = []
    const outputs: Array<string | undefined> = []
    for (let i = 1; i <= frames; i++) {
      const text = full.slice(0, Math.ceil((full.length * i) / frames))
      expect(roomModel.canFastPathCleanRoomReplyText(text)).toBe(true)
      expected.push(text.trim())
      emitMuseStream({
        type: 'stream', accountId: send.accountId, conversationId: send.conversationId,
        sessionId: 'sess_muse', messageId: 'muse_native_live', text, done: false
      })
      outputs.push(useRooms.getState().liveReplies[room.id]?.text)
    }

    expect(outputs).toEqual(expected)
    expect(useRooms.getState().liveReplies[room.id]?.text).toBe(full)
    expect(cleanSpy).toHaveBeenCalledTimes(20 + frames)
    // Production-mode timing budgets live in scripts/bench/room-reply-clean.bench.test.ts
    // (run by scripts/bench/compare.mjs); wall-clock or ratio budgets flake under
    // parallel Vitest workers on shared CI runners, so unit tests stay deterministic.

    stopRoom(room.id)
    pending.resolve({ messageId: 'out_1', acceptedAt: Date.now(), sessionId: 'sess_muse' })
    await run
  })
})
