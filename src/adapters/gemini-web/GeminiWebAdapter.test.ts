import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GeminiWebMainEvent, GeminiWebSendRequest } from '@shared/ipc'
import { GeminiWebStreamAccumulator } from '../../main/gemini-web/geminiWebProtocol'
import type { AdapterEvent } from '../types'
import { GeminiWebAdapter } from './GeminiWebAdapter'

const listeners = new Set<(event: GeminiWebMainEvent) => void>()
const bridge = {
  openLogin: vi.fn(),
  cancelLogin: vi.fn(async () => undefined),
  importCredentials: vi.fn(),
  clearAuth: vi.fn(async () => ({ signedIn: false as const })),
  authStatus: vi.fn(),
  listAccounts: vi.fn(async () => ['a']),
  sendMessage: vi.fn(),
  cancelRun: vi.fn(async () => undefined),
  rpc: vi.fn(),
  onEvent: (fn: (event: GeminiWebMainEvent) => void) => {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  }
}

function emitMain(event: GeminiWebMainEvent) {
  for (const fn of listeners) fn(event)
}

describe('GeminiWebAdapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listeners.clear()
    bridge.authStatus.mockResolvedValue({ accountId: 'a', signedIn: true, handle: 'user@example.com', displayName: 'user', sessionCookieNames: ['SAPISID'] })
    vi.stubGlobal('window', { electron: { geminiWeb: bridge } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    listeners.clear()
  })

  it('connects, lists accounts, and handles interactive login lifecycle', async () => {
    const adapter = new GeminiWebAdapter()
    expect(adapter.id).toBe('gemini-web')
    expect(await adapter.connect('a')).toBe('online')
    expect(await adapter.listAccounts()).toEqual([
      { id: 'a', platformId: 'gemini-web', displayName: 'user', handle: 'user@example.com', avatarUrl: undefined }
    ])

    bridge.openLogin.mockResolvedValueOnce({ accountId: 'b', signedIn: true, handle: 'b@example.com', displayName: 'b', sessionCookieNames: [] })
    expect(await adapter.openLogin('b')).toBe('online')
    expect(adapter.getStatus('b')).toBe('online')

    emitMain({ type: 'login', accountId: 'b', signedIn: false, windowClosed: true })
    expect(adapter.getStatus('b')).toBe('offline')

    await adapter.disconnect('a')
    expect(bridge.cancelRun).toHaveBeenCalledWith('a')
    expect(adapter.getStatus('a')).toBe('offline')
  })

  it('delivers progressive deltas, thought/tool badges, media, and the final reply with one acceptance', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'activity', accountId: req.accountId, messageId: req.clientMessageId!, activityCode: 'thinking', activityText: 'Thinking…', busy: true })
        emitMain({ type: 'accepted', accountId: req.accountId, conversationId: req.conversationId, sessionId: 'c_123', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_123', messageId: req.clientMessageId!, replyId: 'geminiweb_rc_1',
          text: 'Here is ', thought: 'Planning code', done: false
        })
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_123', messageId: req.clientMessageId!, replyId: 'geminiweb_rc_1',
          text: 'Here is `code`', done: true,
          tools: [{ id: 'geminiweb_thought_rc_1', name: 'Thinking', status: 'running', summary: 'Planning code' }],
          media: [{ kind: 'image', path: 'https://lh3.googleusercontent.com/img', name: 'img.png', mimeType: 'image/png' }]
        })
      })
      return { ok: true as const, sessionId: 'c_123', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    const receipt = await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Write code', onAccepted })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(receipt).toMatchObject({ messageId: expect.stringMatching(/^geminiweb_msg_/), sessionId: 'c_123' })
    expect(receipt.noReply).toBeUndefined()

    const deltas = events.filter((e) => e.type === 'message_delta')
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({
      messageId: 'geminiweb_rc_1', text: 'Here is ',
      tools: [{ id: 'geminiweb_rc_1_thought', name: 'Thinking', status: 'running', summary: 'Planning code' }]
    })
    const finals = events.filter((e) => e.type === 'message')
    expect(finals).toHaveLength(1)
    expect(finals[0]).toMatchObject({
      type: 'message',
      message: {
        id: 'geminiweb_rc_1', sessionId: 'c_123', text: 'Here is `code`',
        tools: [{ id: 'geminiweb_thought_rc_1', name: 'Thinking', status: 'completed', summary: 'Planning code' }],
        media: [{ kind: 'image', path: 'https://lh3.googleusercontent.com/img', name: 'img.png', mimeType: 'image/png' }]
      }
    })
    expect(events.at(-1)).toMatchObject({ type: 'status', accountId: 'a', status: 'online' })
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('never starts a pre-aborted send and classifies post-acceptance cancellation as AbortError + no-reply', async () => {
    const adapter = new GeminiWebAdapter()
    const pre = new AbortController()
    pre.abort()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', signal: pre.signal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(bridge.sendMessage).not.toHaveBeenCalled()

    const controller = new AbortController()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_abort', messageId: req.clientMessageId! })
      })
      return new Promise(() => undefined)
    })
    const onAccepted = vi.fn()
    const run = adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', signal: controller.signal, onAccepted })
    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledOnce())
    controller.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
    expect(bridge.cancelRun).toHaveBeenCalledWith('a')
    expect(adapter.getStatus('a')).toBe('online')
  })

  it.each([
    [401, 'not-connected', 'error'],
    [403, 'not-connected', 'error'],
    [429, 'network', 'online'],
    [504, 'timeout', 'online']
  ] as const)('maps pre-acceptance HTTP %i to %s and account status %s', async (status, code, accountStatus) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockResolvedValueOnce({ ok: false, status, message: `HTTP ${status}` })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe(accountStatus)
  })

  it('classifies mid-stream failures after acceptance as no-reply so rooms do not double-send', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 502, message: 'stream reset' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_1', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('forwards supported image attachments (including image-only sends) with a single acceptance', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementation(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          replyId: 'geminiweb_rc_att', text: 'Two images received', done: true
        })
      })
      return { ok: true as const, sessionId: 'c_att', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    const receipt = await adapter.sendMessage({
      accountId: 'a',
      conversationId: 'bot-1',
      text: '',
      attachments: [
        { id: 'att1', name: 'a.png', size: 4, mimeType: 'image/png', dataBase64: 'iVBORw==' },
        { id: 'att2', name: 'b.webp', size: 4, mimeType: 'image/webp', dataBase64: 'UklGRg==' }
      ],
      onAccepted
    })
    expect(receipt).toMatchObject({ sessionId: 'c_att' })
    expect(receipt.noReply).toBeUndefined()
    expect(onAccepted).toHaveBeenCalledOnce()
    expect(bridge.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'a',
      text: '',
      attachments: [
        { name: 'a.png', size: 4, mimeType: 'image/png', dataBase64: 'iVBORw==' },
        { name: 'b.webp', size: 4, mimeType: 'image/webp', dataBase64: 'UklGRg==' }
      ]
    }))
  })

  it('rejects unsupported types, oversized images, excess counts, and missing bytes locally before IPC', async () => {
    const adapter = new GeminiWebAdapter()
    const cases = [
      [{ id: 'pdf', name: 'doc.pdf', size: 8, mimeType: 'application/pdf', dataBase64: 'JVBERi0=' }],
      [{ id: 'txt', name: 'notes.txt', size: 4, mimeType: 'text/plain', dataBase64: 'aGVsbG8=' }],
      [{ id: 'svg', name: 'icon.svg', size: 4, mimeType: 'image/svg+xml', dataBase64: 'PHN2Zz4=' }],
      [{ id: 'big', name: 'huge.png', size: 21 * 1024 * 1024, mimeType: 'image/png', dataBase64: 'AA==' }],
      [{ id: 'empty', name: 'empty.png', size: 0, mimeType: 'image/png', dataBase64: '' }],
      [{ id: 'lost', name: 'lost.png', size: 12, mimeType: 'image/png' }],
      Array.from({ length: 11 }, (_, i) => ({ id: `a${i}`, name: `${i}.png`, size: 4, mimeType: 'image/png', dataBase64: 'AA==' }))
    ]
    for (const attachments of cases) {
      const onAccepted = vi.fn()
      await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'See file', attachments, onAccepted }))
        .rejects.toMatchObject({ code: 'unsupported' })
      expect(onAccepted).not.toHaveBeenCalled()
    }
    expect(bridge.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    [415, 'UNSUPPORTED_TYPE', 'unsupported', 'online'],
    [413, 'TOO_LARGE', 'unsupported', 'online'],
    [400, 'TOO_MANY_ATTACHMENTS', 'unsupported', 'online'],
    [401, 'UPLOAD_UNAUTHORIZED', 'not-connected', 'error'],
    [403, 'UPLOAD_UNAUTHORIZED', 'not-connected', 'error'],
    [429, 'RATE_LIMITED', 'network', 'online'],
    [504, 'NETWORK', 'timeout', 'online']
  ] as const)('maps main-process upload failure %i/%s to %s without firing onAccepted', async (status, rpcCode, code, accountStatus) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockResolvedValueOnce({ ok: false, status, code: rpcCode, message: `Upload failed (${status})` })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({
      accountId: 'a',
      conversationId: 'bot-1',
      text: 'See image',
      attachments: [{ id: 'att1', name: 'a.png', size: 4, mimeType: 'image/png', dataBase64: 'AA==' }],
      onAccepted
    })).rejects.toMatchObject({ code, message: `Upload failed (${status})` })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe(accountStatus)
  })

  it('treats abort during attachment upload as pre-acceptance AbortError and cancels the main-process upload', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(() => new Promise(() => undefined))
    const controller = new AbortController()
    const onAccepted = vi.fn()
    const run = adapter.sendMessage({
      accountId: 'a',
      conversationId: 'bot-1',
      text: 'Uploading',
      attachments: [{ id: 'att1', name: 'a.png', size: 4, mimeType: 'image/png', dataBase64: 'AA==' }],
      signal: controller.signal,
      onAccepted
    })
    await vi.waitFor(() => expect(bridge.sendMessage).toHaveBeenCalledOnce())
    controller.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError', code: 'network' })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(bridge.cancelRun).toHaveBeenCalledWith('a')
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('isolates concurrent turns across multiple Google accounts', async () => {
    const adapter = new GeminiWebAdapter()
    const received: string[] = []
    adapter.onMessage((m) => received.push(`${m.accountId}:${m.text}`))

    bridge.sendMessage.mockImplementation(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          replyId: `reply_${req.accountId}`, text: `reply-for-${req.accountId}`, done: true
        })
      })
      return { ok: true as const, sessionId: `c_${req.accountId}`, messageId: req.clientMessageId! }
    })

    await Promise.all([
      adapter.sendMessage({ accountId: 'a', conversationId: 'bot-a', text: 'one' }),
      adapter.sendMessage({ accountId: 'b', conversationId: 'bot-b', text: 'two' })
    ])
    expect(received).toEqual(expect.arrayContaining(['a:reply-for-a', 'b:reply-for-b']))
    expect(received).toHaveLength(2)
  })

  it.each([401, 403])('does not fire onAccepted on pre-acceptance stream HTTP %i and flips account to error', async (status) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          text: '', done: true,
          error: { status, message: `Gemini Web RPC hNvQHb returned no payload (HTTP ${status})` }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code: 'not-connected' })
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe('error')
  })

  it('treats Stop-before-acceptance (499) as pre-acceptance AbortError without firing onAccepted or no-reply', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 499, message: 'Gemini Web turn cancelled' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ name: 'AbortError', code: 'network' })
    expect(onAccepted).not.toHaveBeenCalled()
  })

  it('still classifies 499 after acceptance as no-reply with a single onAccepted', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream', accountId: req.accountId, sessionId: 'c_1', messageId: req.clientMessageId!,
          text: '', done: true, error: { status: 499, message: 'Gemini Web turn cancelled' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_1', messageId: req.clientMessageId! }
    })
    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalledOnce()
  })

  it.each([
    [504, 'CONNECT_TIMEOUT', 'timeout', '连接超时'],
    [504, 'STREAM_IDLE_TIMEOUT', 'timeout', '等待回复超时'],
    [504, 'TURN_TIMEOUT', 'timeout', '等待回复超时'],
    [502, 'TRANSPORT_ABORTED', 'network', '被中断'],
    [401, 'SIGN_IN_REDIRECT', 'not-connected', 'expired']
  ] as const)('maps error code %s (%i) to adapter code %s', async (status, errorCode, expectedCode, textPart) => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockResolvedValueOnce({
      ok: false,
      status,
      code: errorCode,
      message: errorCode === 'SIGN_IN_REDIRECT' ? 'Session expired' : `raw ${errorCode}`
    })
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi' }))
      .rejects.toMatchObject({ code: expectedCode, message: expect.stringContaining(textPart) })
  })

  it('preserves received content via message_delta and exits busy on STREAM_INTERRUPTED error', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream',
          accountId: req.accountId,
          conversationId: req.conversationId,
          sessionId: 'c_int_1',
          messageId: req.clientMessageId!,
          replyId: 'geminiweb_reply_int',
          text: 'Preserved answer',
          done: true,
          error: { status: 502, code: 'STREAM_INTERRUPTED', message: 'raw interrupted' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_int_1', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi', onAccepted }))
      .rejects.toMatchObject({ code: 'no-reply', message: '回复中断，已保留收到的内容' })
    expect(onAccepted).toHaveBeenCalledWith('c_int_1')
    expect(events.some((e) => e.type === 'message_delta' && e.messageId === 'geminiweb_reply_int' && e.text === 'Preserved answer')).toBe(true)
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('invokes onSessionResolved once when sessionId arrives late after accepted with empty sessionId', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, conversationId: req.conversationId, sessionId: '', messageId: req.clientMessageId! })
        emitMain({
          type: 'stream',
          accountId: req.accountId,
          conversationId: req.conversationId,
          sessionId: 'c_late_999',
          messageId: req.clientMessageId!,
          replyId: 'geminiweb_reply_late',
          text: 'Late session reply',
          done: true,
          error: { status: 502, code: 'STREAM_INTERRUPTED', message: 'interrupted' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    const onSessionResolved = vi.fn()
    await expect(adapter.sendMessage({
      accountId: 'a',
      conversationId: 'bot-1',
      text: 'Hi',
      onAccepted,
      onSessionResolved
    })).rejects.toMatchObject({ code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onAccepted).toHaveBeenCalledWith(undefined)
    expect(onSessionResolved).toHaveBeenCalledTimes(1)
    expect(onSessionResolved).toHaveBeenCalledWith('c_late_999')
  })

  it('strips trailing FollowUp tags in streaming, final, and interrupted snapshots into structured widgets', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    const rawFinal = '好的，我可以帮你。<FollowUp label="下一步？" query="列出具体范围"/>'
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_fu_1', messageId: req.clientMessageId!, replyId: 'r_fu',
          text: '好的，我可以帮你。<Follo', done: false
        } as GeminiWebMainEvent)
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_fu_1', messageId: req.clientMessageId!, replyId: 'r_fu',
          text: rawFinal, done: true
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_fu_1', messageId: req.clientMessageId! }
    })

    await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi' })
    const delta = events.find((e) => e.type === 'message_delta' && e.messageId === 'r_fu')
    expect(delta).toMatchObject({ text: '好的，我可以帮你。' })
    const finalMsg = events.find((e) => e.type === 'message' && e.message.id === 'r_fu')
    expect(finalMsg).toMatchObject({
      message: {
        text: '好的，我可以帮你。',
        richWidgets: [{
          kind: 'gemini_web_follow_ups',
          items: [{ label: '下一步？', query: '列出具体范围' }]
        }]
      }
    })
  })

  it('keeps protocol FollowUp and ElicitationsGroup snapshots as draft-insert widgets', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    const acc = new GeminiWebStreamAccumulator()
    const partial = acc.push([[[['c_fu_path', 'r_fu_path', 'rc_fu_path']], ['好的，我可以帮你。\n<FollowUp label="下一步？']]])
    const complete = acc.push([[[['c_fu_path', 'r_fu_path', 'rc_fu_path']], ['好的，我可以帮你。\n<FollowUp label="下一步？" query="列出具体范围"/>']]])
    const elicit = new GeminiWebStreamAccumulator()
    const elicitSnap = elicit.push([[[['c_el_path', 'r_el_path', 'rc_el_path']], [
      '选一个方向。\n<ElicitationsGroup message="下一步"><Elicitation label="范围" query="列出具体范围"/></ElicitationsGroup>'
    ]]])

    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: partial?.conversationId, messageId: req.clientMessageId!, replyId: 'r_fu_path',
          text: partial?.text ?? '', done: false, richWidgets: partial?.richWidgets
        } as GeminiWebMainEvent)
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: complete?.conversationId, messageId: req.clientMessageId!, replyId: 'r_fu_path',
          text: complete?.text ?? '', done: true, richWidgets: complete?.richWidgets
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: 'c_fu_path', messageId: req.clientMessageId! }
    })

    await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Hi' })
    const finalMsg = events.find((e) => e.type === 'message' && e.message.id === 'r_fu_path')
    expect(partial?.text).toBe('好的，我可以帮你。')
    expect(complete?.richWidgets).toEqual([{
      kind: 'gemini_web_follow_ups',
      widgetId: 'geminiweb_followup_rc_fu_path',
      items: [{ label: '下一步？', query: '列出具体范围' }]
    }])
    expect(finalMsg).toMatchObject({
      message: {
        text: '好的，我可以帮你。',
        richWidgets: [{
          kind: 'gemini_web_follow_ups',
          items: [{ label: '下一步？', query: '列出具体范围' }]
        }]
      }
    })
    expect(JSON.stringify(finalMsg)).not.toContain('generic_list')
    expect(JSON.stringify(finalMsg)).not.toContain('sendText')
    expect(elicitSnap?.text).toBe('选一个方向。')
    expect(elicitSnap?.richWidgets).toEqual([{
      kind: 'gemini_web_follow_ups',
      widgetId: 'geminiweb_followup_rc_el_path',
      items: [{ label: '范围', query: '列出具体范围' }]
    }])
  })

  it('emits waiting-confirmation activity for new sessions and clears it once sessionId binds', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'accepted', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: '', messageId: req.clientMessageId!
        } as GeminiWebMainEvent)
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_bound_1', messageId: req.clientMessageId!, replyId: 'r_b1',
          text: 'Hello', done: true
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })

    await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'New chat' })
    const activities = events.filter((e) => e.type === 'activity').map((e) => ({ code: e.activity.code, text: e.activity.text }))
    expect(activities[0]).toEqual({ code: 'waiting-confirmation', text: '等待云端确认…' })
    expect(activities[1]).toEqual({ code: 'waiting-confirmation', text: '等待云端确认会话…' })
    expect(activities[2]).toEqual({ code: 'generating', text: null })
    expect(activities.at(-1)).toEqual({ code: 'idle', text: null })
  })

  it('keeps waiting-confirmation text when main emits empty thinking activity before sessionId binds', async () => {
    const adapter = new GeminiWebAdapter()
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'activity', accountId: req.accountId, messageId: req.clientMessageId!,
          activityCode: 'thinking', activityText: null, busy: true
        } as GeminiWebMainEvent)
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_bound_2', messageId: req.clientMessageId!, replyId: 'r_b2',
          text: 'Hi', done: true
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })

    await adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'New chat 2' })
    const activities = events.filter((e) => e.type === 'activity').map((e) => ({ code: e.activity.code, text: e.activity.text }))
    expect(activities[0]).toEqual({ code: 'waiting-confirmation', text: '等待云端确认…' })
    expect(activities[1]).toEqual({ code: 'generating', text: null })
    expect(activities.at(-1)).toEqual({ code: 'idle', text: null })
  })

  it('binds sessionId from activity without calling onAccepted and maps DELIVERY_UNCONFIRMED to no-reply', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({
          type: 'activity', accountId: req.accountId, messageId: req.clientMessageId!,
          sessionId: 'c_bound_unconf', activityCode: 'waiting-confirmation',
          activityText: '等待 Gemini 确认…', busy: true
        } as GeminiWebMainEvent)
        emitMain({
          type: 'stream', accountId: req.accountId, conversationId: req.conversationId,
          sessionId: 'c_bound_unconf', messageId: req.clientMessageId!,
          text: '', done: true,
          error: { status: 504, code: 'DELIVERY_UNCONFIRMED', message: 'ambiguous timeout' }
        } as GeminiWebMainEvent)
      })
      return { ok: true as const, sessionId: '', messageId: req.clientMessageId! }
    })

    const onAccepted = vi.fn()
    const onSessionResolved = vi.fn()
    await expect(adapter.sendMessage({
      accountId: 'a', conversationId: 'bot-1', text: 'New ambiguous chat', onAccepted, onSessionResolved
    })).rejects.toMatchObject({ code: 'no-reply', message: '送达未确认，请先检查历史记录后再决定是否重发' })
    expect(onSessionResolved).toHaveBeenCalledOnce()
    expect(onSessionResolved).toHaveBeenCalledWith('c_bound_unconf')
    expect(onAccepted).not.toHaveBeenCalled()
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('rejects a second same-account send without cancelling the active turn or dropping its status', async () => {
    const adapter = new GeminiWebAdapter()
    const onAccepted1 = vi.fn()
    bridge.sendMessage.mockImplementationOnce(async (req: GeminiWebSendRequest) => {
      queueMicrotask(() => {
        emitMain({ type: 'accepted', accountId: req.accountId, sessionId: 'c_busy_1', messageId: req.clientMessageId! })
      })
      return { ok: true as const, sessionId: 'c_busy_1', messageId: req.clientMessageId! }
    })

    const first = adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'First', onAccepted: onAccepted1 })
    await vi.waitFor(() => expect(onAccepted1).toHaveBeenCalledOnce())
    const firstReq = bridge.sendMessage.mock.calls[0]![0] as GeminiWebSendRequest

    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Second' }))
      .rejects.toMatchObject({ code: 'network', message: expect.stringContaining('上一轮仍未结束') })
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.getStatus('a')).toBe('busy')

    emitMain({
      type: 'stream', accountId: 'a', conversationId: 'bot-1', sessionId: 'c_busy_1',
      messageId: firstReq.clientMessageId!, replyId: 'r_busy_1', text: 'First done', done: true
    } as GeminiWebMainEvent)
    await expect(first).resolves.toMatchObject({ sessionId: 'c_busy_1' })
    expect(adapter.getStatus('a')).toBe('online')
  })

  it('maps main-process ACCOUNT_BUSY and POST DELIVERY_UNCONFIRMED responses safely without firing onAccepted', async () => {
    const adapter = new GeminiWebAdapter()
    bridge.sendMessage.mockResolvedValueOnce({
      ok: false, status: 409, code: 'ACCOUNT_BUSY', message: 'Gemini 网页版上一轮仍未结束，请等待完成或先停止后再发送。'
    })
    const onAccepted1 = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Queued', onAccepted: onAccepted1 }))
      .rejects.toMatchObject({ code: 'network', message: expect.stringContaining('上一轮仍未结束') })
    expect(onAccepted1).not.toHaveBeenCalled()

    bridge.sendMessage.mockResolvedValueOnce({
      ok: false, status: 504, code: 'DELIVERY_UNCONFIRMED', message: 'post header timeout'
    })
    const onAccepted2 = vi.fn()
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Post timeout', onAccepted: onAccepted2 }))
      .rejects.toMatchObject({ code: 'no-reply', message: '送达未确认，请先检查历史记录后再决定是否重发' })
    expect(onAccepted2).not.toHaveBeenCalled()
  })

  it.each(['TRANSPORT_ABORTED', 'NETWORK'] as const)(
    'maps POST-after %s with deliveryUnconfirmed=true to no-reply without firing onAccepted',
    async (code) => {
      const adapter = new GeminiWebAdapter()
      bridge.sendMessage.mockResolvedValueOnce({
        ok: false, status: 502, code, deliveryUnconfirmed: true, message: `raw ${code}`
      })
      const onAccepted = vi.fn()
      await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'bot-1', text: 'Post fail', onAccepted }))
        .rejects.toMatchObject({ code: 'no-reply', message: '送达未确认，请先检查历史记录后再决定是否重发' })
      expect(onAccepted).not.toHaveBeenCalled()
      expect(adapter.getStatus('a')).toBe('online')
    }
  )

  it('distinguishes session init timeout, stream request timeout, and explicit cancellation while keeping the account online (#341)', async () => {
    const adapter = new GeminiWebAdapter()

    bridge.sendMessage.mockResolvedValueOnce({
      ok: false,
      status: 504,
      code: 'SESSION_INIT_TIMEOUT',
      message: 'Gemini Web session initialization timed out'
    })
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'room-turn-1', text: '@Gemini 你叫什么' }))
      .rejects.toMatchObject({ code: 'timeout', message: 'Gemini Web session initialization timed out' })
    expect(adapter.getStatus('a')).toBe('online')

    bridge.sendMessage.mockResolvedValueOnce({
      ok: false,
      status: 504,
      code: 'TIMEOUT',
      message: 'Gemini Web StreamGenerate request timed out'
    })
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'room-turn-2', text: '@Gemini 你叫什么' }))
      .rejects.toMatchObject({ code: 'timeout', message: 'Gemini Web StreamGenerate request timed out' })
    expect(adapter.getStatus('a')).toBe('online')

    bridge.sendMessage.mockResolvedValueOnce({
      ok: false,
      status: 499,
      code: 'ABORTED',
      message: 'Gemini Web turn cancelled'
    })
    await expect(adapter.sendMessage({ accountId: 'a', conversationId: 'room-turn-3', text: '@Gemini 你叫什么' }))
      .rejects.toMatchObject({ name: 'AbortError', message: 'Gemini Web turn cancelled' })
    expect(adapter.getStatus('a')).toBe('online')
  })
})
