import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse
} from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: unknown }>
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => mocks.windows },
  ipcMain: {
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      mocks.listeners.set(channel, fn)
    }
  },
  app: { getPath: () => '/tmp', getLocale: () => 'en-US' }
}))

import {
  clearDispatchRuntimeState,
  getActiveRunsRegistry,
  getRendererRoomMessages,
  listRendererRooms,
  registerDispatchRuntimeIpc,
  resetDispatchRuntimeForTests,
  runRendererRoomTask,
  sanitizeRoomMessagesSnapshot,
  sanitizeMuseAccountSnapshots,
  sanitizeRoomSnapshots,
  sanitizeRoomTaskResult,
  sanitizeRunLifecycleEvent,
  stopRendererRun
} from './dispatchRuntimeBridge'

class FakeWebContents extends EventEmitter {
  readonly mainFrame = { id: 1 }
  destroyed = false
  loadingMainFrame = true
  sent: Array<{ channel: string; requestId: string; request: DispatchRendererRuntimeRequest }> = []
  autoRespond?: (request: DispatchRendererRuntimeRequest) => DispatchRendererRuntimeResponse

  constructor(readonly id: number) {
    super()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoadingMainFrame(): boolean {
    return this.loadingMainFrame
  }

  send(channel: string, requestId: string, request: DispatchRendererRuntimeRequest): void {
    this.sent.push({ channel, requestId, request })
    if (this.autoRespond) {
      const response = this.autoRespond(request)
      queueMicrotask(() => {
        mocks.listeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: this, senderFrame: this.mainFrame },
          requestId,
          response
        )
      })
    }
  }
}

function emitRunEvent(contents: FakeWebContents, payload: unknown, frame: unknown = contents.mainFrame): void {
  mocks.listeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.({ sender: contents, senderFrame: frame }, payload)
}

describe('dispatchRuntimeBridge sanitizers', () => {
  it('accepts valid run events and rejects malformed ones', () => {
    expect(sanitizeRunLifecycleEvent({ op: 'end', runId: 'bot:1' })).toEqual({ op: 'end', runId: 'bot:1' })
    expect(sanitizeRunLifecycleEvent({ op: 'end', runId: '' })).toBeUndefined()
    expect(sanitizeRunLifecycleEvent(null)).toBeUndefined()
    expect(sanitizeRunLifecycleEvent({ op: 'upsert', run: { runId: 'bot:1', kind: 'bot', phase: 'bogus' } })).toBeUndefined()
    expect(
      sanitizeRunLifecycleEvent({
        op: 'upsert',
        run: { runId: 'room:1', kind: 'room', phase: 'streaming', botId: 'b', botName: 'B', platformId: 'grok', roomId: 'r' }
      })
    ).toMatchObject({ op: 'upsert', run: { runId: 'room:1', kind: 'room', phase: 'streaming', roomId: 'r' } })
  })

  it('sanitizes room snapshots and message windows defensively', () => {
    expect(sanitizeRoomSnapshots('nope')).toEqual([])
    const rooms = sanitizeRoomSnapshots([
      { roomId: '', members: [] },
      {
        roomId: 'room-1',
        name: 'Room',
        mode: 'weird',
        messageCount: -3,
        members: [{ botId: 'b1', name: 'B', platformId: 'grok', online: 'yes', accountId: 'acc-1', agentId: 'a1' }, { name: 'no-id' }]
      }
    ])
    expect(rooms).toEqual([
      {
        roomId: 'room-1',
        name: 'Room',
        mode: 'auto',
        messageCount: 0,
        members: [{ botId: 'b1', name: 'B', platformId: 'grok', online: false, accountId: 'acc-1', agentId: 'a1' }]
      }
    ])

    expect(sanitizeRoomMessagesSnapshot(null)).toBeNull()
    expect(sanitizeRoomMessagesSnapshot({ roomId: '' })).toBeUndefined()
    expect(
      sanitizeRoomMessagesSnapshot({
        roomId: 'room-1',
        hasMore: true,
        messages: [{ id: 'm1', author: 'A', text: 'hi', notice: true }, { id: '', text: 'dropped' }]
      })
    ).toEqual({
      roomId: 'room-1',
      hasMore: true,
      messages: [{ id: 'm1', author: 'A', role: 'user', text: 'hi', notice: true }]
    })
  })

  it('sanitizes Meta Muse account snapshots to whitelisted, valid target ids only (#376)', () => {
    expect(sanitizeMuseAccountSnapshots('nope')).toEqual([])
    const accounts = sanitizeMuseAccountSnapshots([
      { accountId: 'muse_1', label: '  Work Muse  ', importKey: 'secret@example.com', cookie: 'hatch_sess=abc' },
      { accountId: 'muse_1', label: 'duplicate' },
      { accountId: '', label: 'empty' },
      { accountId: '__proto__', label: 'pollution' },
      { accountId: 'muse:colon', label: 'separator' },
      { accountId: 'muse_2' },
      'not-an-object'
    ])
    expect(accounts).toEqual([
      { accountId: 'muse_1', label: 'Work Muse' },
      { accountId: 'muse_2', label: 'muse_2' }
    ])
    expect(JSON.stringify(accounts)).not.toContain('secret@example.com')
    expect(JSON.stringify(accounts)).not.toContain('hatch_sess')
  })
})

describe('dispatchRuntimeBridge IPC', () => {
  let contents: FakeWebContents

  beforeEach(() => {
    resetDispatchRuntimeForTests()
    registerDispatchRuntimeIpc()
    contents = new FakeWebContents(42)
    mocks.windows = [{ isDestroyed: () => contents.destroyed, webContents: contents }]
  })

  afterEach(() => {
    clearDispatchRuntimeState()
    mocks.windows = []
  })

  it('ingests renderer run events, protects main-owned runs, and scopes end to the owner', () => {
    const registry = getActiveRunsRegistry()
    registry.upsert(
      { runId: 'dispatch:t1', kind: 'bot', botId: 'a', botName: 'A', platformId: 'grok', phase: 'connecting' },
      { source: 'main' }
    )

    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'bot:b1', kind: 'bot', botId: 'b1', botName: 'Bot 1', platformId: 'grok', accountId: 'acc-1', agentId: 'ag-1', phase: 'streaming' }
    })
    // Renderer cannot hijack a main-process-owned run id.
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'dispatch:t1', kind: 'bot', botId: 'x', botName: 'Hijack', platformId: 'grok', phase: 'streaming' }
    })
    // Non-main-frame senders are ignored.
    emitRunEvent(contents, { op: 'upsert', run: { runId: 'bot:iframe', kind: 'bot', botId: 'i', botName: 'I', platformId: 'grok', phase: 'queued' } }, { id: 999 })

    expect(registry.get('bot:b1')?.phase).toBe('streaming')
    expect(registry.get('bot:iframe')).toBeUndefined()
    expect(registry.getRecord('dispatch:t1')?.source).toBe('main')
    expect(registry.get('dispatch:t1')?.botName).toBe('A')

    const other = new FakeWebContents(99)
    emitRunEvent(other, { op: 'end', runId: 'bot:b1' })
    expect(registry.get('bot:b1')).toBeDefined()

    emitRunEvent(contents, { op: 'end', runId: 'bot:b1' })
    expect(registry.get('bot:b1')).toBeUndefined()
    expect(registry.size).toBe(1)
  })

  it('rejects undefined-frame, non-primary-window, and destroyed-primary senders', () => {
    const registry = getActiveRunsRegistry()
    const payload = {
      op: 'upsert',
      run: { runId: 'bot:forged', kind: 'bot', botId: 'f', botName: 'Forged', platformId: 'grok', phase: 'streaming' }
    }

    // Missing senderFrame must not be treated as main frame.
    mocks.listeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.({ sender: contents, senderFrame: undefined }, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // A second, non-primary window must not be able to report runs.
    const secondary = new FakeWebContents(77)
    mocks.windows.push({ isDestroyed: () => secondary.destroyed, webContents: secondary })
    emitRunEvent(secondary, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // A destroyed primary window rejects senders too.
    const original = contents
    original.destroyed = true
    emitRunEvent(original, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // The live primary window main frame is accepted.
    original.destroyed = false
    emitRunEvent(original, payload)
    expect(registry.get('bot:forged')?.botName).toBe('Forged')
  })

  it('ignores subframe loads (e.g. blob: PDF iframes) and purges only on main-frame loads', () => {
    const registry = getActiveRunsRegistry()
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:pdf', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'pdf', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)

    contents.loadingMainFrame = false
    contents.emit('did-start-loading')
    expect(registry.size).toBe(1)

    contents.loadingMainFrame = true
    contents.emit('did-start-loading')
    expect(registry.size).toBe(0)
  })

  it('purges renderer-owned runs when the WebContents reloads or is destroyed', () => {
    const registry = getActiveRunsRegistry()
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:r1', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'r1', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)

    contents.emit('did-start-loading')
    expect(registry.size).toBe(0)

    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:r2', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'r2', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)
    contents.destroyed = true
    contents.emit('destroyed')
    expect(registry.size).toBe(0)
  })

  it('round-trips list_rooms, get_room_messages, and stop_run to the renderer', async () => {
    contents.autoRespond = (request) => {
      if (request.op === 'list_rooms') {
        return {
          op: 'list_rooms',
          ok: true,
          rooms: [
            {
              roomId: 'room-1',
              name: 'Room 1',
              mode: 'auto',
              messageCount: 2,
              members: [{ botId: 'b1', name: 'Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'ag-1' }]
            }
          ]
        }
      }
      if (request.op === 'get_room_messages') {
        return request.roomId === 'room-1'
          ? { op: 'get_room_messages', ok: true, page: { roomId: 'room-1', hasMore: false, messages: [{ id: 'm1', author: 'User', role: 'user', text: 'hi' }] } }
          : { op: 'get_room_messages', ok: true, page: null }
      }
      return { op: 'stop_run', ok: true, stopped: true }
    }

    const rooms = await listRendererRooms()
    expect(rooms.map((r) => r.roomId)).toEqual(['room-1'])

    const page = await getRendererRoomMessages('room-1', { limit: 20 })
    expect(page?.messages).toHaveLength(1)
    expect(await getRendererRoomMessages('gone', { limit: 20 })).toBeNull()

    const stopped = await stopRendererRun({ runId: 'room:room-1', kind: 'room', roomId: 'room-1', botId: 'b1' })
    expect(stopped).toEqual({ ok: true, stopped: true })
    expect(contents.sent.map((s) => s.channel)).toEqual([
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL
    ])
    expect(contents.sent[3]!.request).toEqual({ op: 'stop_run', runId: 'room:room-1', kind: 'room', roomId: 'room-1', botId: 'b1' })
  })

  it('fails closed when no desktop renderer is available', async () => {
    mocks.windows = []
    expect(await listRendererRooms()).toEqual([])
    expect(await getRendererRoomMessages('room-1', { limit: 20 })).toBeUndefined()
    expect(await stopRendererRun({ runId: 'bot:1', kind: 'bot', botId: '1' })).toMatchObject({ ok: false, stopped: false })
  })

  it('runs a delegated room task and returns only sanitized post-delegation replies (#376)', async () => {
    contents.autoRespond = (request) => {
      if (request.op !== 'run_room_task') throw new Error('unexpected op')
      return {
        op: 'run_room_task',
        ok: true,
        result: {
          roomId: request.roomId,
          roomName: 'Squad',
          messages: [
            { id: 'r1', author: 'Alpha', authorBotId: 'b1', role: 'assistant', text: 'Final answer' },
            { id: 'r2', author: 'Tool', role: 'member', text: 'raw tool output' },
            { id: 'r3', author: 'Alpha', authorBotId: 'b1', role: 'assistant', text: '[TOOL] {"name":"read_file"}' }
          ]
        }
      }
    }
    const reply = await runRendererRoomTask('room-1', 'Do the task', new AbortController().signal)
    expect(reply).toBe('Alpha: Final answer')
    const sent = contents.sent.at(-1)!.request
    expect(sent).toMatchObject({ op: 'run_room_task', roomId: 'room-1', task: 'Do the task' })
    expect(sent.op === 'run_room_task' && sent.runTag.startsWith('dispatch-room:')).toBe(true)
  })

  it('propagates abort to an owned stop_run so revoking a token stops the in-flight room task (#376)', async () => {
    const controller = new AbortController()
    const origSend = contents.send.bind(contents)
    const stopRequests: DispatchRendererRuntimeRequest[] = []
    contents.autoRespond = (request) =>
      request.op === 'stop_run' ? { op: 'stop_run', ok: true, stopped: true } : { op: request.op, ok: false, error: 'x', message: 'x' }
    vi.spyOn(contents, 'send').mockImplementation((channel, requestId, request) => {
      if (request.op === 'stop_run') {
        stopRequests.push(request)
        origSend(channel, requestId, request)
        return
      }
      // Leave run_room_task pending until the 125s timeout; abort must settle the call immediately.
      contents.sent.push({ channel, requestId, request })
    })

    const run = runRendererRoomTask('room-1', 'Long task', controller.signal)
    const runTag = contents.sent.at(-1)!.request
    controller.abort()
    await expect(run).rejects.toThrow(/aborted/i)
    expect(stopRequests).toHaveLength(1)
    expect(stopRequests[0]).toEqual({
      op: 'stop_run',
      runId: runTag.op === 'run_room_task' ? runTag.runTag : '',
      kind: 'room',
      roomId: 'room-1'
    })
    expect(stopRequests[0]!.op === 'stop_run' && stopRequests[0]!.runId.startsWith('dispatch-room:')).toBe(true)
    clearDispatchRuntimeState()
  })

  it('surfaces renderer room_busy errors and paused-without-reply outcomes clearly (#376)', async () => {
    contents.autoRespond = () => ({ op: 'run_room_task', ok: false, error: 'room_busy', message: 'Room is busy.' })
    await expect(runRendererRoomTask('room-1', 'Hi', new AbortController().signal)).rejects.toThrow('Room is busy.')

    contents.autoRespond = () => ({
      op: 'run_room_task',
      ok: true,
      result: { roomId: 'room-1', roomName: 'Squad', messages: [], paused: true }
    })
    await expect(runRendererRoomTask('room-1', 'Hi', new AbortController().signal)).rejects.toThrow(/paused/)
    expect(sanitizeRoomTaskResult({ roomId: 'room-1', messages: 'bad' })).toMatchObject({ roomId: 'room-1', messages: [] })
    expect(sanitizeRoomTaskResult({ roomId: '', messages: [] })).toBeUndefined()
  })
})
