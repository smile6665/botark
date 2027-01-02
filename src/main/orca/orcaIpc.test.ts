import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ORCA_CHANNELS, type OrcaMainEvent, type OrcaRpcRequest, type OrcaRpcResponse } from '@shared/ipc'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrcaCliError } from './orcaClient'
import { cancelAllOrcaRuns, registerOrcaIpc } from './orcaIpc'
import { clearOrcaAccount, getOrcaAccount, saveOrcaAccount } from './orcaStore'

type Handler = (event: unknown, arg: unknown) => Promise<unknown>
type ExecCallback = (error: (Error & { code?: number }) | null, stdout: string, stderr: string) => void
type WaitCall = {
  requestId: string
  signal?: AbortSignal
  finish: (stdout: string, exitCode?: number) => void
}

const mock = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, Handler>(),
  sent: [] as OrcaMainEvent[],
  waits: new Map<string, WaitCall>(),
  completedReplies: new Map<string, string>(),
  execArgs: [] as string[][],
  chats: [] as Array<Record<string, unknown>>,
  chatSeq: 0,
  deferOrchestration: false,
  deferred: [] as Array<{
    args: string[]
    opts: { signal?: AbortSignal }
    cb: ExecCallback
  }>,
  mainFrame: { id: 'main-frame' },
  webContents: {
    mainFrame: { id: 'main-frame' },
    isDestroyed: () => false,
    send: vi.fn()
  }
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: mock.webContents }]
  },
  ipcMain: { handle: (channel: string, handler: Handler) => mock.handlers.set(channel, handler) },
  app: { getPath: () => mock.userData }
}))

vi.mock('node:child_process', () => ({
  execFile: (
    _binary: string,
    args: string[],
    opts: { signal?: AbortSignal },
    cb: ExecCallback
  ) => {
    const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    mock.execArgs.push(args)
    if (opts.signal?.aborted) {
      queueMicrotask(() => cb(abortError(), '', ''))
      return
    }
    if (args[0] === 'orchestration' && args[1] === 'send' && mock.deferOrchestration) {
      const entry = { args, opts, cb }
      mock.deferred.push(entry)
      opts.signal?.addEventListener('abort', () => {
        const idx = mock.deferred.indexOf(entry)
        if (idx >= 0) mock.deferred.splice(idx, 1)
        cb(abortError(), '', '')
      }, { once: true })
      return
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      const requestId = args[2]!
      mock.waits.set(requestId, {
        requestId,
        signal: opts.signal,
        finish: (stdout, exitCode = 0) => {
          mock.waits.delete(requestId)
          const err = exitCode === 0 ? null : Object.assign(new Error(`exit ${exitCode}`), { code: exitCode })
          cb(err, stdout, '')
        }
      })
      opts.signal?.addEventListener('abort', () => {
        if (!mock.waits.delete(requestId)) return
        cb(abortError(), '', '')
      }, { once: true })
      return
    }
    let stdout = JSON.stringify({ ok: true, result: {} })
    if (args[0] === 'agent' && args[1] === 'send') {
      stdout = JSON.stringify({ ok: true, result: { receipt: { requestId: `wait-${args[3]}` } } })
    } else if (args[0] === 'orchestration' && args[1] === 'send') {
      const newChatId = `chat-new-${++mock.chatSeq}`
      mock.chats.push({
        id: newChatId,
        title: 'BotArk collaboration room',
        home: false,
        closed: false,
        lastActivityAt: 300 + mock.chatSeq
      })
      stdout = JSON.stringify({ ok: true, result: { newChatId, messageId: 'msg-new' } })
    } else if (args[0] === 'bot' && args[1] === 'chats') {
      stdout = JSON.stringify({
        ok: true,
        result: { bot: 'scout', chats: mock.chats },
        _meta: {}
      })
    } else if (args[0] === 'agent' && args[1] === 'read') {
      const entries = [...mock.completedReplies.entries()].flatMap(([text, reply]) => [
        { kind: 'message', role: 'user', text },
        { kind: 'message', role: 'assistant', text: reply }
      ])
      stdout = JSON.stringify({ ok: true, result: { entries } })
    }
    queueMicrotask(() => cb(null, stdout, ''))
  }
}))

const mainWindow = { webContents: mock.webContents } as never
const validEvent = () => ({ sender: mock.webContents, senderFrame: mock.webContents.mainFrame })
const call = <T = unknown>(channel: string, arg?: unknown, event: unknown = validEvent()): Promise<T> =>
  mock.handlers.get(channel)!(event, arg) as Promise<T>
const rpc = (req: OrcaRpcRequest) => call<OrcaRpcResponse>(ORCA_CHANNELS.rpc, req)

beforeAll(() => {
  mock.userData = mkdtempSync(join(tmpdir(), 'botark-orca-ipc-'))
  registerOrcaIpc(() => mainWindow)
})

beforeEach(() => {
  cancelAllOrcaRuns('*')
  clearOrcaAccount('*')
  mock.sent.length = 0
  mock.waits.clear()
  mock.completedReplies.clear()
  mock.execArgs.length = 0
  mock.chatSeq = 0
  mock.deferOrchestration = false
  mock.deferred.length = 0
  mock.chats = [
    { id: 'chat-home', title: 'Home', home: true, closed: false, lastActivityAt: 100 },
    { id: 'chat-closed', title: 'Closed', home: false, closed: true, lastActivityAt: 150 },
    { id: 'chat-room', title: 'BotArk collaboration room', home: false, closed: false, lastActivityAt: 200 }
  ]
  vi.spyOn(mock.webContents, 'send').mockImplementation((_channel: string, payload: OrcaMainEvent) => {
    mock.sent.push(payload)
  })
})

afterAll(() => {
  cancelAllOrcaRuns('*')
  rmSync(mock.userData, { recursive: true, force: true })
})

describe('Orca IPC hardening', () => {
  it('requires the desktop main frame for every Orca IPC channel', async () => {
    const badEvents = [
      { sender: {}, senderFrame: mock.webContents.mainFrame },
      { sender: mock.webContents, senderFrame: { id: 'subframe' } }
    ]
    for (const event of badEvents) {
      await expect(call(ORCA_CHANNELS.detectLocal, {}, event)).rejects.toThrow('Desktop window required')
      await expect(call(ORCA_CHANNELS.configure, { accountId: 'a', botName: 'b' }, event)).rejects.toThrow('Desktop window required')
      await expect(call(ORCA_CHANNELS.authStatus, 'a', event)).rejects.toThrow('Desktop window required')
      await expect(call(ORCA_CHANNELS.listAccounts, undefined, event)).rejects.toThrow('Desktop window required')
      await expect(call(ORCA_CHANNELS.clearAuth, 'a', event)).rejects.toThrow('Desktop window required')
      await expect(call(ORCA_CHANNELS.rpc, { accountId: 'a', op: 'status' }, event)).rejects.toThrow('Desktop window required')
    }
  })

  it('rejects ---prefixed bot names/environments and invalid binary paths before saving', async () => {
    await expect(
      call(ORCA_CHANNELS.configure, { accountId: 'bad1', botName: '--help' })
    ).rejects.toThrow(OrcaCliError)
    await expect(
      call(ORCA_CHANNELS.configure, { accountId: 'bad2', botName: 'scout', environment: '--json' })
    ).rejects.toThrow(OrcaCliError)
    await expect(
      call(ORCA_CHANNELS.configure, { accountId: 'bad3', botName: 'scout', binaryPath: mock.userData })
    ).rejects.toThrow(OrcaCliError)
    expect(getOrcaAccount('bad1')).toBeUndefined()
    expect(getOrcaAccount('bad2')).toBeUndefined()
    expect(getOrcaAccount('bad3')).toBeUndefined()
  })

  it('cancels only the targeted requestId and holds idle broadcast until the last account run finishes', async () => {
    saveOrcaAccount({ accountId: 'acc1', botName: 'scout', updatedAtMs: Date.now() })
    const p1 = rpc({ accountId: 'acc1', op: 'sendMessage', botId: 'bot-1', requestId: 'req-1', sessionId: 's1', text: 'first' })
    const p2 = rpc({ accountId: 'acc1', op: 'sendMessage', botId: 'bot-1', requestId: 'req-2', sessionId: 's1', text: 'second' })
    await vi.waitFor(() => {
      expect(mock.waits.has('wait-first')).toBe(true)
      expect(mock.waits.has('wait-second')).toBe(true)
    })

    const stopRes = await rpc({ accountId: 'acc1', op: 'stopRun', requestId: 'req-1' })
    expect(stopRes).toEqual({ ok: true, data: { stopped: true } })
    expect(mock.waits.get('wait-second')?.signal?.aborted).toBe(false)

    const r1 = await p1
    expect(r1).toMatchObject({ ok: false, code: 'aborted' })
    expect(mock.sent.filter((e) => e.type === 'activity' && !e.busy)).toEqual([])

    mock.completedReplies.set('second', 'Second reply')
    mock.waits.get('wait-second')!.finish(JSON.stringify({ ok: true, result: { status: 'done', reason: 'success' } }), 0)
    const r2 = await p2
    expect(r2).toMatchObject({ ok: true, data: { replyText: 'Second reply', noReply: false } })
    const idleEvents = mock.sent.filter((e) => e.type === 'activity' && !e.busy)
    expect(idleEvents).toHaveLength(1)
    expect(idleEvents[0]).toMatchObject({ accountId: 'acc1', requestId: 'req-2', activityCode: 'orca-idle' })
  })

  it('routes room sends to the dedicated chat and never resolves the Home session', async () => {
    saveOrcaAccount({ accountId: 'acc-room', botName: 'scout', updatedAtMs: Date.now() })
    // No sessionId passed and roomChat=true with a chatId: main validates
    // the chat is open + non-Home, then sends to the dedicated chat target
    // without resolving Home.
    const pending = rpc({
      accountId: 'acc-room',
      op: 'sendMessage',
      botId: 'room-turn-turn1',
      requestId: 'req-room-1',
      roomChat: true,
      chatId: 'chat-room',
      text: 'room prompt'
    })
    await vi.waitFor(() => expect(mock.waits.has('wait-room prompt')).toBe(true))
    mock.completedReplies.set('room prompt', 'Room reply')
    mock.waits.get('wait-room prompt')!.finish(JSON.stringify({ ok: true, result: { status: 'done', reason: 'success' } }), 0)
    const res = await pending
    expect(res).toMatchObject({ ok: true, data: { replyText: 'Room reply', noReply: false } })
    expect(mock.sent.some((e) => e.type === 'stream' && e.conversationId === 'room-turn-turn1')).toBe(true)
    expect(mock.execArgs[0]?.slice(0, 4)).toEqual(['bot', 'chats', '--bot', 'scout'])
    expect(mock.execArgs.some((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === 'orca_session_id:chat-room')).toBe(true)
  })

  it('rejects room sends to Home, closed, or unknown chats before reading or sending', async () => {
    saveOrcaAccount({ accountId: 'acc-room-bad', botName: 'scout', updatedAtMs: Date.now() })
    for (const chatId of ['chat-home', 'chat-closed', 'chat-missing']) {
      const res = await rpc({
        accountId: 'acc-room-bad',
        op: 'sendMessage',
        botId: 'room-turn-bad',
        requestId: `req-bad-${chatId}`,
        roomChat: true,
        chatId,
        text: 'room prompt'
      })
      expect(res).toMatchObject({ ok: false, status: 404, code: 'no-chat' })
    }
    expect(mock.execArgs.every((a) => a[0] === 'bot' && a[1] === 'chats')).toBe(true)
  })

  it('rejects room sends without a chat id and resolves them through ensureRoomChat', async () => {
    saveOrcaAccount({ accountId: 'acc-room2', botName: 'scout', updatedAtMs: Date.now() })
    const missing = await rpc({
      accountId: 'acc-room2',
      op: 'sendMessage',
      botId: 'room-turn-x',
      requestId: 'req-room-missing',
      roomChat: true,
      text: 'no chat id'
    })
    expect(missing).toMatchObject({ ok: false, status: 400, code: 'invalid-input' })

    const ensure = await rpc({ accountId: 'acc-room2', op: 'ensureRoomChat' })
    expect(ensure).toMatchObject({ ok: true })
    if (!ensure.ok) throw new Error('ensureRoomChat failed')
    const chatId = (ensure.data as { chatId?: string }).chatId
    expect(typeof chatId).toBe('string')
    expect(chatId).not.toBe('')

    // A Home chat id is not accepted as a room binding: main re-ensures a
    // dedicated chat instead of validating Home.
    const reEnsured = await rpc({ accountId: 'acc-room2', op: 'ensureRoomChat', chatId })
    expect(reEnsured).toMatchObject({ ok: true })
    if (!reEnsured.ok) throw new Error('re-ensure failed')
    expect(chatId).not.toBe('chat-home')
    expect(chatId).not.toBe('chat-closed')
    expect((reEnsured.data as { chatId?: string }).chatId).toBe(chatId)
  })

  it('tracks ensureRoomChat so stopRun cancels an in-flight chat creation', async () => {
    saveOrcaAccount({ accountId: 'acc-cancel', botName: 'scout', updatedAtMs: Date.now() })
    mock.deferOrchestration = true
    const pending = rpc({ accountId: 'acc-cancel', op: 'ensureRoomChat', scope: 'room-1' })
    await vi.waitFor(() => expect(mock.deferred).toHaveLength(1))
    const stopped = await rpc({ accountId: 'acc-cancel', op: 'stopRun' })
    expect(stopped).toEqual({ ok: true, data: { stopped: true } })
    const res = await pending
    expect(res).toMatchObject({ ok: false, code: 'aborted' })
    expect(mock.deferred).toHaveLength(0)
  })
})
