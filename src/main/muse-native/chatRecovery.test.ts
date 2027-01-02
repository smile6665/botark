import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MUSE_ACK_MISSING_MESSAGE_ID, MUSE_STREAM_STOPPED, MUSE_STREAM_SUPERSEDED, MuseChatChannel, streamChat, selectOptionWidget,
  type ChatStreamUpdate, type StreamChatInput
} from './chat'
import { historyAssistants, historyAssistantsAfterTurn, isMuseApprovalActivity, parseHistoryTranscript, parseMediaParts, parseRichWidgets } from './chatExtractors'
import { MuseGatewayError, type MuseNativeGateway, type SubscriptionHandle } from './gateway'

type Feed = 'account' | 'thread' | 'send'
type WireData = Record<string, unknown>

class FakeSubscription implements SubscriptionHandle {
  private readonly ended = deferred<void>()
  readonly done = this.ended.promise
  readonly cancel = vi.fn(() => this.end())

  constructor(
    readonly params: WireData,
    readonly ack: Promise<WireData>,
    private readonly emit: (event: WireData) => void
  ) {
    void this.ack.catch(() => undefined)
    void this.done.catch(() => undefined)
  }

  end(error?: Error): void {
    if (error) this.ended.reject(error)
    else this.ended.resolve()
  }

  // Deliberately allow delivery after cancel to exercise stale callbacks.
  push(event: string, payload: WireData, seq = 0): void {
    this.emit({ type: 'event', event, seq, payload })
  }
}

class FakeGateway extends EventEmitter {
  ready = true
  readonly feeds: Record<Feed, FakeSubscription[]> = { account: [], thread: [], send: [] }
  readonly plans: Record<Feed, { opening?: Promise<void>; ack?: Promise<WireData> }[]> = {
    account: [], thread: [], send: []
  }
  get subscribeCount(): number { return this.feeds.account.length }
  historyCalls = 0
  historyPayload: unknown = { events: [] }
  blockReopen = false
  readonly requests: Array<{ method: string; params: unknown }> = []

  isReady(): boolean {
    return this.ready
  }

  async connect(): Promise<void> {
    this.ready = true
  }

  async subscribe(
    method: string,
    params: Record<string, unknown>,
    onEvent: (e: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    const feed = method === 'chat.stream' ? 'send' : params['session_id'] ? 'thread' : 'account'
    if (feed === 'account' && this.blockReopen && this.subscribeCount > 0) throw new Error('offline')
    const plan = this.plans[feed].shift()
    const ack = plan?.ack ?? Promise.resolve(feed === 'send'
      ? { session_id: 'sess_1', message_id: 'usr_1' } : { ok: true })
    const handle = new FakeSubscription({ ...params }, ack, onEvent)
    this.feeds[feed].push(handle)
    if (plan?.opening) await plan.opening
    onDispatched?.()
    return handle
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    if (method === 'chat.history') {
      this.historyCalls += 1
      return this.historyPayload
    }
    return {}
  }

  endChatSubscribe(): void {
    this.feeds.account.at(-1)?.end()
  }

  pushChatEvent(name: string, payload: Record<string, unknown>, seq = 0): void {
    this.feeds.account.at(-1)?.push(name, payload, seq)
  }
}

describe('isMuseApprovalActivity (#376 security review)', () => {
  it.each([
    ['working', 'Drafting approval email…'],
    ['writing', '整理审批材料'],
    ['responding', 'Waiting for approval wording in the doc'],
    ['online', 'approval'],
    ['idle', '审批'],
    ['out_of_credits', 'Approval required to upgrade']
  ])('ignores approval-sounding text for known non-approval code %s', (code, text) => {
    expect(isMuseApprovalActivity(code, text)).toBe(false)
  })

  it.each([
    [undefined, 'Needs your approval'],
    [null, '批准请求'],
    ['', '等待审批'],
    ['mystery_future_state', 'Waiting for approval'],
    ['pending', 'Needs approval']
  ])('falls back to approval text when code is absent or unrecognized (%s)', (code, text) => {
    expect(isMuseApprovalActivity(code, text)).toBe(true)
  })

  it.each([
    'needs_approval',
    'NEEDS_APPROVAL',
    'pending_user_confirmation',
    'waiting_for_permission',
    'awaiting_confirmation',
    'awaiting_approval',
    'waiting_for_approval',
    'approval_pending'
  ])('treats approval code %s as an approval regardless of text', (code) => {
    expect(isMuseApprovalActivity(code, null)).toBe(true)
    expect(isMuseApprovalActivity(code, 'Working on it')).toBe(true)
  })

  it('returns false when neither code nor text signals an approval', () => {
    expect(isMuseApprovalActivity('working', 'Writing the summary')).toBe(false)
    expect(isMuseApprovalActivity('', '')).toBe(false)
    expect(isMuseApprovalActivity(undefined, undefined)).toBe(false)
  })
})

describe('Muse browser cards', () => {
  it('merges top-level tool blocks with nested UI widgets even without preview identifiers', () => {
    const widgets = parseRichWidgets({
      content: [
        { type: 'text', text: 'Google opened.' },
        { type: 'tool_use', id: 'call-1', name: 'mcp__web_browser__open_url', input: { url: 'https://google.com' } },
        { type: 'ui_widget', widget: { kind: 'browser_task', data: { status: 'Completed', title: 'Google' } } },
        { type: 'ui_widget', data: { computer_use: { title: 'Cloud desktop', status: 'running' } } },
        { type: 'tool_use', id: 'call-2', name: 'web_search', input: { url: 'https://example.com' } }
      ]
    })
    expect(widgets).toHaveLength(2)
    expect(widgets[0]).toMatchObject({
      kind: 'session_card', cardType: 'browser', url: 'https://google.com', status: 'Completed', title: 'Google',
      taskId: undefined, previewSha256: undefined
    })
    expect(widgets[1]).toMatchObject({ kind: 'session_card', cardType: 'computer', title: 'Cloud desktop' })
  })

  it('keeps screenshot references separate from the page URL and preserves distinct tasks', () => {
    const widgets = parseRichWidgets({ content: [
      { type: 'ui_widget', widget_id: 'browser-widget', widget: { kind: 'browser_task', data: {
        page_url: 'https://google.com', preview: { url: '/api/computer/previews/task-1/frame-1' }
      } } },
      { kind: 'browser_task', task_id: 'task-2', screenshot: { image_url: 'https://muse.ai/previews/other.png' } }
    ] })
    expect(widgets).toMatchObject([
      { widgetId: 'browser-widget', taskId: 'task-1', previewSha256: 'frame-1', url: 'https://google.com' },
      { taskId: 'task-2', previewSrc: 'https://muse.ai/previews/other.png', url: undefined }
    ])
  })

  it('retains an embedded widget screenshot when it has no screenshot reference', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII='
    const [row] = parseHistoryTranscript({ messages: [{ id: 'reply', role: 'assistant', content: [
      { type: 'ui_widget', widget: { kind: 'browser_task', data: { screenshot: { image_base64: png } } } }
    ] }] })
    expect(row?.richWidgets).toMatchObject([{ cardType: 'browser', previewSrc: `data:image/png;base64,${png}` }])
  })

  it('streams and enriches one card across a tool call, result, and presentation', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const update = vi.fn()
    const turn = streamChat(gateway, channel, {
      text: 'Open Google', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, update, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('tool_use', { session_id: 'sess_1', id: 'call-1', name: 'browser_navigate' })
      fake.pushChatEvent('delta.message_start', { message_id: 'bot_1' })
      expect(update.mock.lastCall?.[0].richWidgets).toMatchObject([{ cardType: 'browser', status: '正在工作' }])

      fake.pushChatEvent('tool_result', {
        tool_use_id: 'call-1',
        content: [{ type: 'text', text: JSON.stringify({
          task: { id: 'web-1', current_url: 'https://google.com' },
          screenshot: { image_hash: 'frame-old' }
        }) }]
      })
      expect(update.mock.lastCall?.[0].richWidgets).toMatchObject([{ taskId: 'web-1', previewSha256: 'frame-old' }])

      fake.pushChatEvent('browser.completed', {
        session_id: 'another-session', message_id: 'bot_1', task_id: 'other-task', preview_sha256: 'wrong-frame'
      })
      fake.pushChatEvent('ui_widget', {
        message_id: 'bot_1', widget: { kind: 'browser_task', data: { taskId: 'web-1', title: 'Google' } }
      })
      fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', status: 'completed', content: [
        { type: 'text', text: 'Google opened.' },
        { type: 'ui_widget', data: { browser: { task_id: 'web-1', preview_sha256: 'frame-final' } } }
      ] })
      const result = await turn
      expect(result.text).toBe('Google opened.')
      expect(result.richWidgetsByMessageId['bot_1']).toMatchObject([{
        kind: 'session_card', cardType: 'browser', title: 'Google', taskId: 'web-1',
        previewSha256: 'frame-final', url: 'https://google.com', status: 'Completed'
      }])
    } finally {
      channel.stop()
    }
  })

  it('keeps browser metadata attached to the referenced reply when hydrating and reconciling history', () => {
    const raw = { result: { events: [
      { event: 'message.user', message_id: 'user-1', content: 'Open Google' },
      { event: 'tool_call.started', message_id: 'reply-1', payload: { tool: { id: 'call-1', name: 'open_url' } } },
      { event: 'message.assistant', message_id: 'reply-1', content: [{ type: 'text', text: 'Google is open.' }] },
      { event: 'message.assistant', message_id: 'reply-2', content: 'Anything else?' },
      { event: 'tool_call.completed', tool_id: 'call-1', result: { task: { id: 'task-1' }, preview_sha256: 'frame-1' } },
      { event: 'message.user', message_id: 'user-2', content: 'What time is it?' },
      { event: 'message.assistant', message_id: 'reply-3', content: 'It is 9 AM.' }
    ] } }
    const expected = [{ kind: 'session_card', cardType: 'browser', taskId: 'task-1', previewSha256: 'frame-1', status: 'Completed' }]
    const history = parseHistoryTranscript(raw)
    expect(history.filter((row) => row.richWidgets?.length)).toMatchObject([{
      id: 'muse_native_reply-1', text: 'Google is open.', richWidgets: expected
    }])
    const recovered = historyAssistantsAfterTurn(raw, { ackUserMessageId: 'user-1', turnStartedAtMs: Date.now() })
    expect(recovered.filter((row) => row.richWidgets?.length)).toMatchObject([{
      id: 'reply-1', text: 'Google is open.', richWidgets: expected
    }])
  })

  it('keeps the newest frame when reconciliation returns older widget metadata', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const turn = streamChat(gateway, channel, {
      text: 'Open Google', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.historyPayload = { events: [
        { event: 'message.assistant', message_id: 'bot_1', seq: 2, content: 'Google is open.',
          widgets: [{ kind: 'browser_task', task_id: 'task-1', preview_sha256: 'older' }] }
      ] }
      fake.pushChatEvent('browser.completed', {
        session_id: 'sess_1', message_id: 'bot_1', task_id: 'task-1', preview_sha256: 'newest'
      }, 3)
      fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Google is open.' }, 4)
      const result = await turn
      expect(result.richWidgetsByMessageId['bot_1']).toMatchObject([{ taskId: 'task-1', previewSha256: 'newest' }])
    } finally {
      channel.stop()
    }
  })
})

describe('streamChat subscription recovery', () => {
  it('clears gapTimer when chat.subscribe reopens while silent (e.g. waiting for Sentinel approval)', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)
    const updates: Array<{ text: string; done: boolean }> = []

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'upload file', nodeId: 'dev_1', sessionId: 'sess_1' },
      (u) => updates.push({ text: u.text, done: u.done }),
      { recoverMs: 80, settleMs: 30, timeoutMs: 3000 }
    )

    // Let chat.stream ack settle.
    await new Promise((r) => setTimeout(r, 20))
    // Server resets chat.subscribe while WS stays open; MuseChatChannel auto-reopens it.
    gw.endChatSubscribe()

    // Wait LONGER than recoverMs (80ms) with ZERO chat events (simulating waiting for user approval).
    await new Promise((r) => setTimeout(r, 160))
    expect(gw.subscribeCount).toBeGreaterThanOrEqual(2)

    // Now user approves and assistant finishes.
    gw.pushChatEvent('delta.message_done', {
      session_id: 'sess_1',
      message_id: 'asst_1',
      status: 'completed',
      display_text: 'Screenshot uploaded to issue #41.'
    })

    const res = await turnPromise
    expect(res.text).toBe('Screenshot uploaded to issue #41.')
    expect(updates.some((u) => u.done && u.text.includes('Screenshot uploaded'))).toBe(true)
    channel.stop()
  })

  it('backfills missed reply from chat.history even when order was empty before disconnect', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)
    const now = Date.now()
    gw.historyPayload = {
      events: [
        {
          event_name: 'message.assistant',
          message_id: 'asst_missed',
          occurred_at_ms: now + 500,
          display_text: 'Recovered from history after reconnect.',
          payload: { status: 'completed' }
        }
      ]
    }

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'run task', nodeId: 'dev_1', sessionId: 'sess_1' },
      () => undefined,
      { recoverMs: 250, settleMs: 30, timeoutMs: 3000 }
    )

    await new Promise((r) => setTimeout(r, 20))
    // Drop subscription before any assistant bubble started (order is empty []).
    gw.ready = false
    gw.endChatSubscribe()

    await new Promise((r) => setTimeout(r, 40))
    gw.ready = true
    gw.emit('phase', 'ready')

    const res = await turnPromise
    expect(gw.historyCalls).toBeGreaterThanOrEqual(1)
    expect(res.text).toBe('Recovered from history after reconnect.')
    channel.stop()
  })

  it('still fails with recovery error when gateway stays disconnected past recoverMs', async () => {
    const gw = new FakeGateway()
    const channel = new MuseChatChannel(gw as unknown as MuseNativeGateway)

    const turnPromise = streamChat(
      gw as unknown as MuseNativeGateway,
      channel,
      { text: 'hello', nodeId: 'dev_1', sessionId: 'sess_1' },
      () => undefined,
      { recoverMs: 60, settleMs: 30, timeoutMs: 3000 }
    )

    await new Promise((r) => setTimeout(r, 20))
    gw.ready = false
    gw.blockReopen = true
    gw.endChatSubscribe()

    await expect(turnPromise).rejects.toThrow('Muse gateway did not recover mid-reply')
    channel.stop()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('direct Muse thread synchronization', () => {
  let fake: FakeGateway
  let channel: MuseChatChannel
  let controller: AbortController
  let turn: ReturnType<typeof streamChat>
  let updates: ChatStreamUpdate[]
  const own = { message_id: 'bot', user_message_id: 'usr_1' }
  const row = (text: string, extra: WireData = {}) => ({
    event: 'message.assistant', ...own, display_text: text, ...extra
  })
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
  const start = (input: Partial<StreamChatInput> = {}, timeoutMs = 180_000) => {
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', threadSync: true, ...input
    }, (update) => updates.push(update), {
      signal: controller.signal, settleMs: 20, postReplyGraceMs: 5000, timeoutMs
    })
    void turn.catch(() => undefined)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    fake = new FakeGateway()
    channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    controller = new AbortController()
    updates = []
  })

  afterEach(async () => {
    controller.abort(MUSE_STREAM_SUPERSEDED)
    await turn?.catch(() => undefined)
    try {
      for (const name of ['event', 'ended', 'resumed']) expect(channel.listenerCount(name)).toBe(0)
      for (const handle of fake.feeds.account) expect(handle.cancel).not.toHaveBeenCalled()
      channel.stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prepares before sending, captures early boundaries and replays both feeds in arrival order', async () => {
    const ready = deferred<WireData>()
    const accepted = deferred<WireData>()
    fake.plans.thread.push({ ack: ready.promise })
    fake.plans.send.push({ ack: accepted.promise })
    start({ capabilities: ['delta_stream'] })
    await tick()
    const thread = fake.feeds.thread[0]
    expect(thread.params).toEqual({ session_id: 'sess_1', capabilities: ['delta_stream'] })
    expect(fake.feeds.account[0].params).not.toHaveProperty('session_id')
    expect(fake.feeds.send).toHaveLength(0)
    thread.push('message.user', { message_id: 'usr_1' })
    thread.push('delta.text_append', { message_id: 'bot', text: 'A' }, 1)
    ready.resolve({ ok: true })
    await tick()
    expect(fake.feeds.send).toHaveLength(1)
    fake.pushChatEvent('message.user', { message_id: 'someone-else' })
    fake.pushChatEvent('delta.text_append', { ...own, text: 'B' }, 2)
    thread.push('delta.text_append', { message_id: 'bot', text: 'C' }, 3)
    fake.pushChatEvent('message.assistant', { message_id: 'stranger', text: 'wrong' })
    expect(updates).toEqual([])
    accepted.resolve({ message_id: 'usr_1', session_id: 'sess_1' })
    await tick()
    expect(updates.map((u) => u.text)).toEqual(['A', 'AB', 'ABC'])
    thread.push('delta.message_done', { message_id: 'bot' }, 4)
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'ABC' })
    expect(thread.cancel).toHaveBeenCalledOnce()
    expect(fake.feeds.send[0].cancel).toHaveBeenCalledOnce()
  })

  it('reserves all 512 primary slots and tracks thread boundaries even after overflow', async () => {
    const accepted = deferred<WireData>()
    fake.plans.send.push({ ack: accepted.promise })
    start()
    await tick()
    const thread = fake.feeds.thread[0]
    thread.push('message.user', { message_id: 'usr_1' })
    for (let i = 1; i <= 511; i++) {
      thread.push('delta.text_append', { ...own, text: 'x' }, i)
      fake.pushChatEvent('delta.text_append', { ...own, text: 'x' }, i)
    }
    thread.push('message.user', { message_id: 'other' })
    fake.pushChatEvent('delta.message_done', own, 512)
    accepted.resolve({ message_id: 'usr_1' })
    await tick()
    thread.push('message.assistant', { message_id: 'next', text: 'wrong' })
    expect(updates).toHaveLength(512)
    expect(updates.at(-1)).toMatchObject({ text: 'x'.repeat(511), done: true })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ assistantMessageIds: ['bot'] })
  })

  it('deduplicates interleaved edits at every update without dropping repeated real chunks', async () => {
    start()
    await tick()
    const { account: [account], thread: [thread] } = fake.feeds
    const expected: string[] = []
    const edit = (feed: FakeSubscription, seq: number, text: string, next?: string, range?: [number, number]) => {
      const name = range ? 'delta.text_replace' : 'delta.text_append'
      feed.push(name, { ...own, text, start: range?.[0], end: range?.[1] }, seq)
      if (next !== undefined) expected.push(next)
      expect(updates.map((update) => update.text)).toEqual(expected)
    }
    edit(thread, 1, 'ha', 'ha')
    edit(account, 1, 'ha')
    edit(account, 2, 'ha', 'haha')
    edit(thread, 2, 'ha')
    edit(thread, 3, '!', 'ha!ha', [2, 2])
    edit(account, 3, '!', undefined, [2, 2])
    edit(thread, 0, '?')
    edit(account, 0, '?', 'ha!ha?')
    edit(account, 0, '?', 'ha!ha??')
    edit(thread, 0, '?')
    edit(account, 0, 'X', 'Xha!ha??', [0, 0])
    edit(thread, 0, 'X', undefined, [0, 0])
    edit(thread, 4, '.', 'Xha!ha??.')
    edit(account, 4, '.')
    thread.push('delta.message_done', own, 5)
    account.push('delta.message_done', own, 5)
    expect(updates.map((u) => u.text)).toEqual([...expected, 'Xha!ha??.'])
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'Xha!ha??.' })
  })

  it('requires a matching parent, known assistant or current thread user, independently of the account boundary', async () => {
    start()
    await tick()
    const thread = fake.feeds.thread[0]
    thread.push('message.assistant', { message_id: 'unowned', text: 'wrong' })
    thread.push('message.assistant', { ...own, session_id: 'foreign', text: 'wrong' })
    thread.push('message.user', { message_id: 'usr_1' })
    thread.push('message.assistant', { ...own, user_message_id: 'other', text: 'wrong' })
    thread.push('task.status', { user_message_id: 'other', task_id: 'bad', status: 'running' })
    thread.push('delta.text_append', { message_id: 'bot', text: 'one' }, 1)
    thread.push('message.user', { message_id: 'other' })
    thread.push('message.assistant', { message_id: 'unknown', text: 'wrong' })
    thread.push('message.assistant', { ...own, user_message_id: 'other', text: 'wrong' })
    thread.push('delta.message_done', { message_id: 'bot' }, 2)
    fake.pushChatEvent('message.assistant', { message_id: 'account', text: 'two' })
    thread.push('message.assistant', { message_id: 'third', parent_message_id: 'usr_1', text: 'three' })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'one\n\ntwo\n\nthree', assistantMessageIds: ['bot', 'account', 'third'] })
  })

  it('never opens a feed for a session assigned by send ACK or subsequent reconnect', async () => {
    start({ sessionId: undefined })
    await tick(2500)
    expect(fake.feeds.send[0].params).not.toHaveProperty('session_id')
    expect(fake.historyCalls).toBe(0)
    channel.emit('resumed')
    await tick()
    expect(fake.feeds.thread).toHaveLength(0)
  })

  it('does not opt in when the user event supplies a missing session after ACK', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ message_id: 'usr_1' }) })
    const onSessionId = vi.fn()
    start({ sessionId: undefined, onSessionId })
    await tick()
    fake.pushChatEvent('message.user', { message_id: 'usr_1', session_id: 'assigned' })
    await tick(2300)
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith('assigned')
    expect(fake.feeds.thread).toHaveLength(0)
    expect(fake.historyCalls).toBe(0)
  })

  it('does not trust a session-only ACK for thread delivery or extra reads', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_1' }) })
    start()
    await tick()
    const thread = fake.feeds.thread[0]
    thread.push('message.user', { message_id: 'usr_1' })
    thread.push('message.assistant', { ...own, text: 'wrong' })
    await tick(10_000)
    expect(thread.cancel).toHaveBeenCalledOnce()
    expect(updates).toEqual([])
    expect(fake.historyCalls).toBe(0)
    fake.historyPayload = { events: [row('wrong', { message_id: 'stranger', occurred_at_ms: Date.now() })] }
    fake.feeds.send[0].push('message.assistant', { message_id: 'local', text: 'right' })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'right' })
  })

  it.each(['opening', 'ack'] as const)('invalidates a pending %s at 750 ms and still recovers from history', async (stage) => {
    const opening = deferred<void>()
    const ack = deferred<WireData>()
    fake.plans.thread.push(stage === 'opening' ? { opening: opening.promise } : { ack: ack.promise })
    start()
    await tick(749)
    const thread = fake.feeds.thread[0]
    expect(fake.feeds.send).toHaveLength(0)
    expect(thread.cancel).not.toHaveBeenCalled()
    await tick(1)
    expect(fake.feeds.send).toHaveLength(1)
    expect(thread.cancel).toHaveBeenCalledTimes(stage === 'opening' ? 0 : 1)
    opening.resolve()
    ack.resolve({ ok: true })
    await tick()
    expect(thread.cancel).toHaveBeenCalledOnce()
    thread.push('message.assistant', { ...own, text: 'stale' })
    expect(updates).toEqual([])
    fake.historyPayload = { events: [row('recovered')] }
    await tick(2220)
    await expect(turn).resolves.toMatchObject({ text: 'recovered' })
    expect(thread.cancel).toHaveBeenCalledOnce()
  })

  it.each(['opening', 'ack'] as const)('sends immediately when thread %s rejects', async (stage) => {
    const failure = deferred<never>()
    fake.plans.thread.push({ [stage]: failure.promise })
    start()
    await tick()
    failure.reject(new Error('unsupported subscription'))
    await tick()
    expect(fake.feeds.thread[0].cancel).toHaveBeenCalledTimes(stage === 'ack' ? 1 : 0)
    expect(fake.feeds.send).toHaveLength(1)
    fake.pushChatEvent('message.assistant', { ...own, text: 'ok' })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'ok' })
  })

  it('retries after an empty feed and a failed read, then reconciles the final text once', async () => {
    const first = deferred<unknown>()
    fake.historyPayload = first.promise
    start()
    await tick()
    fake.pushChatEvent('sessions.updated', { session_id: 'sess_1' })
    fake.feeds.thread[0].push('delta.placeholder', { ...own, text: 'Waiting for the answer' }, 1)
    await tick(2199)
    expect(fake.historyCalls).toBe(0)
    await tick(1)
    expect(fake.requests).toEqual([{ method: 'chat.history', params: { session_id: 'sess_1', limit: 50 } }])
    first.reject(new Error('temporary history failure'))
    fake.historyPayload = { events: [row('first', { seq: 2 })] }
    await tick(1999)
    expect(fake.historyCalls).toBe(1)
    await tick(1)
    expect(updates.at(-1)).toMatchObject({ text: 'first', done: true })
    fake.historyPayload = { events: [row('final', { seq: 3 })] }
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'final' })
    expect(fake.historyCalls).toBe(3)
  })

  it('caps silent-turn checks at twelve without stopping the original live stream', async () => {
    start()
    await tick(120_000)
    expect(fake.historyCalls).toBe(12)
    expect(fake.feeds.send).toHaveLength(1)
    fake.feeds.thread[0].push('message.assistant', { ...own, text: 'late' })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'late' })
    expect(fake.historyCalls).toBe(13)
  })

  it('stops checking on live text, including when a history request overlaps its first chunk', async () => {
    const history = deferred<unknown>()
    fake.historyPayload = history.promise
    start()
    await tick(2200)
    const thread = fake.feeds.thread[0]
    thread.push('delta.text_append', { ...own, text: ' world' }, 3)
    history.resolve({ events: [row('Hello', { status: 'streaming', seq: 2 })] })
    await tick()
    thread.push('delta.text_append', { ...own, text: '!' }, 4)
    thread.push('delta.text_replace', { ...own, start: 6, end: 11, text: 'Muse' }, 5)
    fake.pushChatEvent('delta.text_replace', { ...own, start: 6, end: 11, text: 'Muse' }, 5)
    await tick(11_999)
    expect(fake.historyCalls).toBe(1)
    await tick(1)
    expect(fake.historyCalls).toBe(2)
    expect(updates.map((u) => u.text)).toEqual([' world', 'Hello world', 'Hello world!', 'Hello Muse!'])
    fake.historyPayload = { events: [] }
    thread.push('delta.message_done', own, 6)
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'Hello Muse!' })
    expect(fake.historyCalls).toBe(3)
  })

  it('recovers a lone streaming snapshot after idle grace without polling over it', async () => {
    fake.historyPayload = { events: [row('Hi', { status: 'streaming', seq: 2 })] }
    start()
    await tick()
    fake.pushChatEvent('delta.placeholder', { ...own, text: 'Generating...' }, 1)
    await tick(2200)
    expect(updates.at(-1)).toMatchObject({ text: 'Hi', done: false })
    await tick(4999)
    expect(fake.historyCalls).toBe(1)
    expect(fake.feeds.thread[0].cancel).not.toHaveBeenCalled()
    fake.historyPayload = { events: [row('Hi there', { seq: 3 })] }
    await tick(21)
    await expect(turn).resolves.toMatchObject({ text: 'Hi there' })
    expect(fake.historyCalls).toBe(3) // initial, idle rescue, final
  })

  it('excludes foreign envelopes, timestamp-only guesses and next-turn replies through final reconciliation', async () => {
    const now = Date.now()
    const unrelated = [
      { event: 'message.user', session_id: 'other', message_id: 'usr_1' },
      { event: 'message.assistant', message_id: 'recent', display_text: 'wrong', occurred_at_ms: now + 1 },
      row('wrong', { session_id: 'other', payload: { session_id: 'sess_1' } }),
      row('wrong', { session_id: 'sess_1', payload: { session_id: 'other' } }),
      row('wrong', { user_message_id: 'other' })
    ]
    fake.historyPayload = { result: { session_id: 'foreign', events: [row('wrong')] } }
    start()
    await tick(2200)
    expect(updates).toEqual([])
    fake.historyPayload = { events: unrelated }
    await tick(2000)
    expect(updates).toEqual([])
    fake.historyPayload = { events: [
      { event: 'message.user', payload: { message_id: 'usr_1', session_id: 'sess_1' } },
      row('right', { user_message_id: undefined }),
      row('wrong', { message_id: 'foreign', session_id: 'other' }),
      row('wrong', { message_id: 'mismatch', user_message_id: 'other' }),
      { type: 'message.user', id: 'usr_2' },
      { role: 'assistant', id: 'next', content: 'wrong' }
    ] }
    await tick(2600)
    expect(updates.map((u) => u.text)).toEqual(['right'])
    fake.historyPayload = { events: [
      ...unrelated, { role: 'assistant', id: 'bot', content: 'known' }
    ] }
    await tick(20)
    await expect(turn).resolves.toMatchObject({ assistantMessageIds: ['bot'], text: 'known' })
    expect(updates.map((u) => u.text)).toEqual(['right', 'known'])
  })

  it('keeps tools, approvals and subagents blocking settlement across multiple thread bubbles', async () => {
    start()
    await tick()
    const thread = fake.feeds.thread[0]
    thread.push('message.user', { message_id: 'usr_1' })
    thread.push('delta.tool_start', { ...own, tool_id: 'a', name: 'lookup' }, 1)
    thread.push('task.status', { task_id: 'b', kind: 'approval', status: 'pending' }, 2)
    thread.push('task.status', { task_id: 'c', kind: 'subagent', status: 'running' }, 3)
    await tick(2300)
    expect(fake.historyCalls).toBe(0)
    thread.push('message.assistant', { ...own, text: 'one' }, 4)
    thread.push('delta.tool_done', { ...own, tool_id: 'a', name: 'lookup' }, 5)
    await tick(6000)
    thread.push('task.status', { task_id: 'b', kind: 'approval', status: 'completed' }, 6)
    await tick(6000)
    expect(fake.historyCalls).toBe(0)
    expect(thread.cancel).not.toHaveBeenCalled()
    thread.push('task.status', { task_id: 'c', kind: 'subagent', status: 'completed' }, 7)
    thread.push('message.assistant', { message_id: 'second', text: 'two' }, 8)
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'one\n\ntwo' })
  })

  it('disposes before retrying a stale session and never reopens for the new ACK', async () => {
    const first = deferred<WireData>()
    const retry = deferred<WireData>()
    fake.plans.send.push({ ack: first.promise }, { ack: retry.promise })
    start()
    await tick()
    const thread = fake.feeds.thread[0]
    thread.push('message.assistant', { ...own, text: 'stale' })
    first.reject(new MuseGatewayError('chat.stream: invalid session origin or lifecycle', 'http', 400))
    await tick()
    expect(thread.cancel).toHaveBeenCalledOnce()
    expect(fake.feeds.send).toHaveLength(2)
    expect(fake.feeds.send[1].params).not.toHaveProperty('session_id')
    retry.resolve({ session_id: 'fresh', message_id: 'usr_1' })
    await tick(2300)
    expect(fake.historyCalls).toBe(0)
    channel.emit('resumed')
    thread.push('message.assistant', { ...own, text: 'stale' })
    await tick()
    expect(fake.feeds.thread).toHaveLength(1)
    expect(updates).toEqual([])
    fake.pushChatEvent('message.assistant', { ...own, session_id: 'fresh', text: 'new' })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ sessionId: 'fresh', text: 'new' })
  })

  it('aborts a pending prepare without sending or cancelling upstream', async () => {
    const opening = deferred<void>()
    fake.plans.thread.push({ opening: opening.promise })
    start()
    await tick()
    controller.abort(MUSE_STREAM_STOPPED)
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
    opening.resolve()
    await tick()
    expect(fake.feeds.thread[0].cancel).toHaveBeenCalledOnce()
    expect(fake.feeds.send).toHaveLength(0)
    expect(fake.requests).toEqual([])
  })

  it.each(['stop', 'lost ownership', 'supersede', 'deadline'])('releases a pending history read on %s', async (reason) => {
    const pending = deferred<unknown>()
    fake.historyPayload = pending.promise
    start({ canCancel: () => reason !== 'lost ownership' }, 3000)
    await tick(2200)
    expect(fake.historyCalls).toBe(1)
    if (reason === 'deadline') await tick(800)
    else controller.abort(reason === 'supersede' ? MUSE_STREAM_SUPERSEDED : MUSE_STREAM_STOPPED)
    await expect(turn).rejects.toThrow(reason === 'deadline' ? /timed out/ : reason === 'supersede' ? /superseded/ : /stopped/)
    expect(fake.requests.filter((r) => r.method === 'chat.cancel')).toEqual(
      reason === 'stop' ? [{ method: 'chat.cancel', params: { session_id: 'sess_1' } }] : []
    )
    expect(fake.feeds.thread[0].cancel).toHaveBeenCalledOnce()
    expect(fake.feeds.send[0].cancel).toHaveBeenCalledOnce()
    pending.resolve({ events: [row('stale')] })
    fake.feeds.thread[0].push('message.assistant', { ...own, text: 'stale' })
    await tick(10_000)
    expect(updates).toEqual([])
    expect(fake.historyCalls).toBe(1)
  })

  it('reopens once on account recovery, ignores stale callbacks and yields polling to backfill', async () => {
    const pending = deferred<unknown>()
    const opening = deferred<void>()
    fake.historyPayload = pending.promise
    start()
    await tick()
    const old = fake.feeds.thread[0]
    old.end(new Error('thread ended'))
    await tick()
    expect(fake.feeds.thread).toHaveLength(1)
    fake.plans.thread.push({ opening: opening.promise })
    fake.endChatSubscribe()
    await tick(1)
    channel.emit('resumed')
    channel.emit('resumed')
    await tick()
    expect(fake.feeds.account).toHaveLength(2)
    expect(fake.feeds.thread).toHaveLength(2)
    opening.resolve()
    await tick()
    channel.emit('resumed')
    old.push('message.assistant', { ...own, text: 'stale' })
    // Reconnect uses node:timers/promises, independent of the reply timer.
    await vi.waitFor(() => expect(fake.historyCalls).toBe(1), { timeout: 2000 })
    await tick(4500)
    expect(fake.historyCalls).toBe(1)
    expect(fake.feeds.thread).toHaveLength(2)
    expect(fake.feeds.send).toHaveLength(1)
    expect(updates).toEqual([])
    pending.resolve({ events: [row('backfilled')] })
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'backfilled' })
    expect(fake.feeds.thread[1].cancel).toHaveBeenCalledOnce()
    expect(fake.historyCalls).toBe(2)
  })

  it('handles a rejected thread done promise before ack without unhandled rejection and still backchecks', async () => {
    const err = new Error('thread closed before ack')
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    let threadAttempts = 0
    vi.spyOn(fake, 'subscribe').mockImplementation(async (method, params, onEvent, signal, onDispatched) => {
      if (method === 'chat.subscribe' && params['session_id']) {
        threadAttempts += 1
        return {
          ack: Promise.reject(err),
          done: Promise.reject(err),
          cancel
        }
      }
      return subscribe(method, params, onEvent, signal, onDispatched)
    })
    fake.historyPayload = { events: [row('recovered after thread error')] }
    start()
    await tick()
    expect(threadAttempts).toBe(1)
    expect(fake.feeds.send).toHaveLength(1)
    await tick(2200)
    await tick(20)
    await expect(turn).resolves.toMatchObject({ text: 'recovered after thread error' })
    expect(fake.historyCalls).toBeGreaterThanOrEqual(1)
  })
})

describe('Muse turn ownership and deadline', () => {
  it.each(['connect', 'chat.subscribe', 'send ACK', 'send stream end'] as const)('applies the same deadline while waiting for %s', async (stage) => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const pending = new Promise<never>(() => undefined)
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    if (stage === 'connect') vi.spyOn(fake, 'connect').mockReturnValue(pending)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      if (stage === 'chat.subscribe' && args[0] === 'chat.subscribe') return pending
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      return { ack: stage === 'send ACK' ? pending : handle.ack, done: pending, cancel }
    })
    const abort = new AbortController()
    const remove = vi.spyOn(abort.signal, 'removeEventListener')
    try {
      await expect(streamChat(gateway, channel, { text: 'hello', nodeId: 'dev' }, vi.fn(), {
        timeoutMs: 30, signal: abort.signal
      })).rejects.toMatchObject({ code: 'timeout' })
      expect(channel.listenerCount('event')).toBe(0)
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
      expect(fake.requests).not.toContainEqual(expect.objectContaining({ method: 'chat.cancel' }))
      if (stage === 'send ACK' || stage === 'send stream end') expect(cancel).toHaveBeenCalledOnce()
    } finally {
      channel.stop()
    }
  })

  it('stops upstream once for an explicit Stop while the send ACK is still pending', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const ctrl = new AbortController()
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise, cancel }
    })
    const onAck = vi.fn()
    const turn = streamChat(gateway, channel, { text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck }, vi.fn(), { signal: ctrl.signal })
    await dispatched.promise
    ctrl.abort()
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
    ack.resolve({ message_id: 'late', session_id: 'sess_1' })
    expect(fake.requests.filter((request) => request.method === 'chat.cancel')).toEqual([
      { method: 'chat.cancel', params: { session_id: 'sess_1' } }
    ])
    expect(onAck).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    channel.stop()
  })

  it('uses the send ACK to match early user and assistant events', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise }
    })
    const update = vi.fn()
    const onAck = vi.fn()
    const turn = streamChat(gateway, channel, { text: 'hello', nodeId: 'dev', onAck }, update, { settleMs: 5, timeoutMs: 1000 })
    await dispatched.promise
    fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'other_user' })
    fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'other_reply', text: 'Wrong' })
    fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'own_user' })
    fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'own_reply', display_text: 'Right' })
    expect(onAck).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    ack.resolve({
      session_id: 123,
      message_id: { id: 'other_user' },
      result: { session_id: 'sess_1', message_id: 'own_user' }
    })
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_1', text: 'Right', assistantMessageIds: ['own_reply'] })
    expect(onAck).toHaveBeenCalledExactlyOnceWith('sess_1')
    channel.stop()
  })

  it.each([true, false])('validates ownership again before using a late Stop ACK (owner: %s)', async (ownsTurn) => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ack = deferred<Record<string, unknown>>()
    const dispatched = deferred<void>()
    const ctrl = new AbortController()
    const subscribe = fake.subscribe.bind(fake)
    const cancel = vi.fn()
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      dispatched.resolve()
      return { ...handle, ack: ack.promise, cancel }
    })
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', canCancel: () => ownsTurn
    }, vi.fn(), { signal: ctrl.signal })
    await dispatched.promise
    ctrl.abort()
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
    expect(fake.requests).toEqual([])
    ack.resolve({ message_id: 'ack', session_id: 'assigned-session' })
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    expect(fake.requests).toEqual(ownsTurn ? [{ method: 'chat.cancel', params: { session_id: 'assigned-session' } }] : [])
    channel.stop()
  })

  it('keeps overlapping reconnect snapshots from duplicating deltas and applies shorter completed text', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const updates: string[] = []
    const row = (text: string, status: string, seq: number) => ({
      events: [{ event: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(), seq, display_text: text, payload: { status } }]
    })
    fake.historyPayload = row('Hello world', 'streaming', 3)
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push(u.text), { settleMs: 5, timeoutMs: 2000 })
    await accepted.promise
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: 'Hello ' }, 2)
    fake.endChatSubscribe()
    await vi.waitFor(() => expect(fake.subscribeCount).toBe(2))
    // Deltas may reach the new socket before the history request returns.
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: ' there' }, 4)
    await vi.waitFor(() => expect(updates.at(-1)).toBe('Hello world there'))
    fake.pushChatEvent('delta.text_append', { message_id: 'bot_1', text: 'world' }, 3)
    expect(updates.at(-1)).toBe('Hello world there')
    expect(updates).not.toContain('Hello worldworld')
    fake.historyPayload = row('Hello', 'completed', 6)
    fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Hello world there', status: 'completed' }, 5)
    await expect(turn).resolves.toMatchObject({ text: 'Hello' })
    expect(updates.at(-1)).toBe('Hello')
    channel.stop()
  })

  it('drops a history response that resolves after the turn was superseded', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const ctrl = new AbortController()
    const accepted = deferred<void>()
    const history = deferred<unknown>()
    const historyStarted = deferred<void>()
    const request = vi.spyOn(fake, 'request').mockImplementation(async () => {
      historyStarted.resolve()
      return history.promise
    })
    const update = vi.fn()
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, update, { signal: ctrl.signal, settleMs: 5 })
    await accepted.promise
    fake.pushChatEvent('delta.message_done', { message_id: 'bot_1', display_text: 'Original' })
    await historyStarted.promise
    ctrl.abort(MUSE_STREAM_SUPERSEDED)
    await expect(turn).rejects.toThrow('superseded')
    history.resolve({ events: [{ event: 'message.assistant', message_id: 'bot_1', display_text: 'Stale answer' }] })
    await Promise.resolve()
    expect(update).toHaveBeenCalledOnce()
    expect(request.mock.calls.every(([method]) => method !== 'chat.cancel')).toBe(true)
    channel.stop()
  })

  it('renders a generated image only once across tool completion and presentation carrier bubbles (#169)', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    const turn = streamChat(gateway, channel, {
      text: '生成1张公园的照片', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Magic，生成好了。' }, 2)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Magic，生成好了。' }, 3)
      fake.pushChatEvent('delta.tool_start', { session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image' }, 4)
      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/park.png', image_id: 'park_1' }
      }, 5)
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_2', text: '公园的照片' }, 6)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_2', display_text: '公园的照片',
        attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=live&se=9', image_id: 'park_1' }]
      }, 7)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '公园的照片',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/park.png', image_id: 'park_1' }]
      }, 8)
      fake.historyPayload = {
        events: [
          { event_name: 'message.user', message_id: 'usr_1', occurred_at_ms: Date.now(), payload: { display_text: '生成1张公园的照片' } },
          {
            event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now() + 10,
            payload: { display_text: 'Magic，生成好了。', attachments: [{ type: 'image', path: 'workspace/generated/park.png', image_id: 'park_1' }] }
          },
          {
            event_name: 'message.assistant', message_id: 'bot_2', occurred_at_ms: Date.now() + 20,
            payload: { display_text: '公园的照片', attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/park.png?sig=hist&se=10', image_id: 'park_1' }] }
          }
        ]
      }
      await turn
      const allImages = [...finalById.values()].flatMap((row) => row.media ?? [])
      expect(allImages.map((m) => m.path)).toEqual(['workspace/generated/park.png'])
    } finally {
      channel.stop()
    }
  })

  it('emits one image when the live stream presents on bot_2 first while history attaches tool/artifact media to bot_1 (#173)', async () => {
    const fake = new FakeGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    const now = Date.now()
    const historyPayload = {
      events: [
        { event_name: 'message.user', message_id: 'usr_1', occurred_at_ms: now, payload: { display_text: '生成一只小狗在草坪上的图片' } },
        {
          event_name: 'tool_call.completed', message_id: 'bot_1', occurred_at_ms: now + 400,
          payload: { name: 'generate_image', result: { output_path: '/home/muse/workspace/generated/puppy.png', image_id: 'puppy_1' } }
        },
        {
          event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: now + 500,
          payload: { display_text: '生成好了，Magic。', attachments: [{ type: 'image', path: 'workspace/generated/puppy.png', image_id: 'puppy_1' }] }
        },
        {
          event_name: 'message.assistant', message_id: 'bot_2', occurred_at_ms: now + 800,
          payload: {
            display_text: '小狗在草坪上',
            presentations: [{
              kind: 'artifact', artifact_id: 'art_puppy_hist',
              data: { title: '小狗在草坪上', mime_type: 'image/png', file_ref: { path: 'workspace/generated/puppy.png' } }
            }],
            attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=hist&se=10' }]
          }
        }
      ]
    }
    const turn = streamChat(gateway, channel, {
      text: '生成一只小狗在草坪上的图片', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 5, timeoutMs: 2000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '生成好了，Magic。' }, 2)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '生成好了，Magic。' }, 3)
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_2', text: '小狗在草坪上' }, 4)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_2', display_text: '小狗在草坪上',
        attachments: [{ type: 'image', path: 'https://muse.ai/fs/raw/workspace/generated/puppy.png?sig=live&se=9', image_id: 'puppy_1' }]
      }, 5)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '小狗在草坪上',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/puppy.png', image_id: 'puppy_1' }]
      }, 6)
      fake.historyPayload = historyPayload
      await turn

      expect([...finalById.entries()].map(([id, row]) => [id, row.media?.map((m) => m.path) ?? []])).toEqual([
        ['bot_1', []],
        ['bot_2', ['workspace/generated/puppy.png']]
      ])
      const bot2History = (historyPayload.events[3] as { payload: Record<string, unknown> }).payload
      expect(parseMediaParts(bot2History).map((p) => p.path)).toEqual(['workspace/generated/puppy.png'])
      const hydrated = parseHistoryTranscript(historyPayload).filter((m) => m.role === 'bot')
      expect(hydrated.map((m) => [m.id, m.media?.map((p) => p.path) ?? []])).toEqual([
        ['muse_native_bot_1', ['workspace/generated/puppy.png']],
        ['muse_native_bot_2', []]
      ])
    } finally {
      channel.stop()
    }
  })

  it('clears the opening promise before retrying and drops retries after disposal', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const subscribe = vi.spyOn(fake, 'subscribe').mockRejectedValueOnce(new Error('temporary failure'))
    const resumed = vi.fn()
    channel.on('resumed', resumed)
    try {
      const first = channel.ensure()
      await Promise.all([
        expect(first).rejects.toThrow('temporary failure'),
        expect(channel.ensure()).rejects.toThrow('temporary failure')
      ])
      expect(subscribe).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1500)
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(resumed).toHaveBeenCalledOnce()
      fake.endChatSubscribe()
      channel.stop()
      await vi.advanceTimersByTimeAsync(3000)
      expect(subscribe).toHaveBeenCalledTimes(2)
      expect(fake.listenerCount('phase')).toBe(0)
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })
})

describe('streamChat post-reply settle (#237)', () => {
  it.each(['responding', 'working', 'waiting_for_subagents'] as const)(
    'settles after the post-reply grace when activity_code stays %s after delta.message_done, despite status heartbeats',
    async (activityCode) => {
      vi.useFakeTimers()
      const fake = new FakeGateway()
      const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
      const accepted = deferred<void>()
      const updates: Array<{ messageId: string; text: string; done: boolean }> = []
      const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
        text: 'room question', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
      }, (u) => updates.push({ messageId: u.messageId, text: u.text, done: u.done }), {
        settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000
      })
      try {
        await accepted.promise
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 1)
        fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
        fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Room reply done.' }, 3)
        fake.pushChatEvent('delta.message_done', {
          session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Room reply done.'
        }, 4)
        expect(updates.at(-1)).toEqual({ messageId: 'bot_1', text: 'Room reply done.', done: true })

        // Repeated busy status heartbeats must not postpone the post-reply grace forever.
        await vi.advanceTimersByTimeAsync(40)
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 5)
        await vi.advanceTimersByTimeAsync(40)
        fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: activityCode }, 6)
        await vi.advanceTimersByTimeAsync(60)

        await expect(turn).resolves.toMatchObject({ text: 'Room reply done.', assistantMessageIds: ['bot_1'] })
      } finally {
        channel.stop()
        vi.useRealTimers()
      }
    }
  )

  it('keeps waiting across tool deltas and a second streaming bubble within the busy grace window (#169/#173)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成一张图片并总结', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Magic，生成好了。' }, 3)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Magic，生成好了。'
      }, 4)

      // Tool work resumes 60ms into the 100ms grace window and refreshes inactivity.
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image'
      }, 5)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/park.png', image_id: 'park_1' }
      }, 6)

      // Second bubble streams for longer than the grace window; must not settle mid-bubble.
      await vi.advanceTimersByTimeAsync(50)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 7)
      await vi.advanceTimersByTimeAsync(120)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '公园的照片已附上。' }, 8)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '公园的照片已附上。',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/park.png', image_id: 'park_1' }]
      }, 9)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('Magic，生成好了。\n\n公园的照片已附上。')
      expect([...finalById.values()].flatMap((row) => row.media ?? []).map((m) => m.path)).toEqual([
        'workspace/generated/park.png'
      ])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('resolves once finished settles even when chat.stream stays open, and cancels the send subscription', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const cancel = vi.fn()
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (...args) => {
      const handle = await subscribe(...args)
      if (args[0] !== 'chat.stream') return handle
      return { ack: handle.ack, done: new Promise<void>(() => undefined), cancel }
    })
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 10, timeoutMs: 1_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Done.'
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)
      await expect(turn).resolves.toMatchObject({ text: 'Done.' })
      expect(cancel).toHaveBeenCalledOnce()
    } finally {
      channel.stop()
    }
  })

  it('blocks post-reply grace while waiting_for_subagents has active subagents (count > 0), then captures the final report', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '调研并汇总', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '我先让两个子代理并行查资料。'
      }, 3)
      await vi.advanceTimersByTimeAsync(30)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents', count: 2 }, 4)

      // Subagents run for much longer than the 100ms grace window.
      await vi.advanceTimersByTimeAsync(350)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'completed', kind: 'subagent' }, 5)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents', count: 1 }, 6)
      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_2', status: 'completed', kind: 'subagent' }, 7)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding', count: 0 }, 8)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 9)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '[FINAL]\n汇总报告如下。' }, 10)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '[FINAL]\n汇总报告如下。'
      }, 11)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding', count: 0 }, 12)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('我先让两个子代理并行查资料。\n\n[FINAL]\n汇总报告如下。')
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while task.status tracks unfinished subagents even when heartbeats omit count, then settles once tasks finish while still busy', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '子代理检索', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '正在等待检索结果。'
      }, 2)
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'running', agent_id: 'subagent_1' }, 3)

      await vi.advanceTimersByTimeAsync(300)
      expect(settled).toBe(false)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_subagents' }, 4)
      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      // Subagent finishes, no new bubble arrives, and gateway forgets to clear waiting_for_subagents.
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'sub_1', status: 'completed', agent_id: 'subagent_1' }, 5)
      await vi.advanceTimersByTimeAsync(60)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '正在等待检索结果。', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while needs_approval is pending until approval resolves and the post-approval reply completes', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '读取受限文档并总结', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'responding' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '需要你批准访问受限文档。'
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'needs_approval' }, 3)

      // Human takes far longer than the 100ms grace window to approve.
      await vi.advanceTimersByTimeAsync(400)
      expect(settled).toBe(false)

      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 4)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 5)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '已获批，文档总结如下。'
      }, 6)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('需要你批准访问受限文档。\n\n已获批，文档总结如下。')
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('fires onApprovalPending only for approvals scoped to this turn’s session (#376)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const onApprovalPending = vi.fn()
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'Draft notes', nodeId: 'dev', sessionId: 'sess_1',
      onAck: () => accepted.resolve(),
      onApprovalPending
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 })
    try {
      await accepted.promise
      // Another session on the same account asking for approval must not trip this turn's guard.
      fake.pushChatEvent('agent.status', { session_id: 'other_session', activity_code: 'needs_approval' }, 1)
      expect(onApprovalPending).not.toHaveBeenCalled()

      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'needs_approval' }, 2)
      expect(onApprovalPending).toHaveBeenCalledTimes(1)

      // Interactive callers still finish normally once the approval clears.
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 3)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Done.'
      }, 4)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 5)
      await vi.advanceTimersByTimeAsync(40)
      expect((await turn).text).toBe('Done.')
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it.each([
    ['session-scoped agent.status needs_approval', 'agent.status', { session_id: 'sess_1', activity_code: 'needs_approval' }],
    ['account-wide agent.status needs_approval', 'agent.status', { activity_code: 'needs_approval' }],
    ['session-scoped task.status approval pending', 'task.status', { session_id: 'sess_1', approval_id: 'a1', kind: 'approval', status: 'pending' }],
    ['session-scoped approval.requested', 'approval.requested', { session_id: 'sess_1', approval_id: 'a1' }],
    ['pending_user_confirmation', 'agent.status', { session_id: 'sess_1', activity_code: 'pending_user_confirmation' }],
    ['waiting_for_permission', 'agent.status', { session_id: 'sess_1', activity_code: 'waiting_for_permission' }],
    ['awaiting_confirmation', 'agent.status', { session_id: 'sess_1', activity_code: 'awaiting_confirmation' }]
  ])('still reports onApprovalPending for %s after a concurrent unqualified message.user (#376 security review)', async (_label, eventName, payload) => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const onApprovalPending = vi.fn()
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'Sensitive task', nodeId: 'dev', sessionId: 'sess_1',
      onAck: () => accepted.resolve(),
      onApprovalPending
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 })
    try {
      await accepted.promise
      // Concurrent unqualified user turn on the shared channel flips sharedTurnMatches = false.
      fake.pushChatEvent('message.user', { message_id: 'other_client_user' }, 1)
      fake.pushChatEvent(eventName, payload as Record<string, unknown>, 2)
      expect(onApprovalPending).toHaveBeenCalledTimes(1)
      // Let the interactive-style turn finish cleanly so no timer leaks: our own ACKed user event
      // restores sharedTurnMatches, then the approval clears and the reply completes.
      fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'usr_1' }, 3)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 4)
      fake.pushChatEvent('task.status', { session_id: 'sess_1', approval_id: 'a1', kind: 'approval', status: 'denied' }, 5)
      fake.pushChatEvent('approval.resolved', { session_id: 'sess_1', approval_id: 'a1' }, 6)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'ok' }, 7)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 8)
      await vi.advanceTimersByTimeAsync(150)
      await turn
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('keeps interactive streamChat (no onApprovalPending) working normally after a concurrent unqualified message.user (#376 security review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'Interactive chat', nodeId: 'dev', sessionId: 'sess_1',
      onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('message.user', { message_id: 'other_client_user' }, 1)
      // Another session's approval never affects this interactive turn.
      fake.pushChatEvent('agent.status', { session_id: 'other_session', activity_code: 'needs_approval' }, 2)
      // Our own ACKed user event arrives on the shared channel and re-anchors turn ownership.
      fake.pushChatEvent('message.user', { session_id: 'sess_1', message_id: 'usr_1' }, 3)
      fake.pushChatEvent('delta.message_done', { session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Interactive reply.' }, 4)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 5)
      await vi.advanceTimersByTimeAsync(40)
      expect((await turn).text).toBe('Interactive reply.')
      expect(fake.requests.filter((r) => r.method === 'chat.cancel')).toHaveLength(0)
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace on task.status approval requests until approval resolution', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '发布到工作区', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '准备发布，请确认。'
      }, 2)
      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'appr_1', status: 'pending_user_confirmation' }, 3)

      await vi.advanceTimersByTimeAsync(300)
      expect(settled).toBe(false)

      fake.pushChatEvent('task.status', { session_id: 'sess_1', task_id: 'appr_1', status: 'approved' }, 4)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '已发布完成。'
      }, 5)

      await vi.advanceTimersByTimeAsync(120)
      await expect(turn).resolves.toMatchObject({
        assistantMessageIds: ['bot_1', 'bot_2'],
        text: '准备发布，请确认。\n\n已发布完成。'
      })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('blocks post-reply grace while any tracked tool is running longer than the grace window, then settles after delta.tool_done with media intact', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const finalById = new Map<string, { text: string; media?: Array<{ path: string }> }>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成图表并汇报', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => {
      if (u.done) finalById.set(u.messageId, { text: u.text, media: u.media })
    }, { settleMs: 20, postReplyGraceMs: 100, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'working' }, 1)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '正在生成图表…'
      }, 3)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call', name: 'generate_image'
      }, 4)

      // Slow image generation exceeds the 100ms grace window with zero deltas.
      await vi.advanceTimersByTimeAsync(350)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'img_call',
        result: { output_path: '/home/muse/workspace/generated/chart.png', image_id: 'chart_1' }
      }, 5)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 6)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '图表已生成。',
        attachments: [{ type: 'image', path: '/fs/raw/workspace/generated/chart.png', image_id: 'chart_1' }]
      }, 7)

      await vi.advanceTimersByTimeAsync(120)
      const res = await turn
      expect(res.assistantMessageIds).toEqual(['bot_1', 'bot_2'])
      expect(res.text).toBe('正在生成图表…\n\n图表已生成。')
      expect([...finalById.values()].flatMap((row) => row.media ?? []).map((m) => m.path)).toEqual([
        'workspace/generated/chart.png'
      ])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('does not fast-settle a running tool when no agent.status has arrived yet, and settles once delta.tool_done completes', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'run slow tool', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: 'Starting tool.'
      }, 1)
      fake.pushChatEvent('delta.tool_start', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'call_1', name: 'slow_lookup'
      }, 2)

      await vi.advanceTimersByTimeAsync(200)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.tool_done', {
        session_id: 'sess_1', message_id: 'bot_1', tool_id: 'call_1', result: { ok: true }
      }, 3)
      await vi.advanceTimersByTimeAsync(40)
      await expect(turn).resolves.toMatchObject({ text: 'Starting tool.' })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })
})

describe('Muse short-reply truncation and session lifecycle (#255)', () => {
  it('does not settle an unfinished streaming bubble on transient idle status or token pauses', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const updates: Array<{ id: string; text: string; done: boolean }> = []
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push({ id: u.messageId, text: u.text, done: u.done }), {
      settleMs: 20, postReplyGraceMs: 200, timeoutMs: 5_000
    }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11' }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)

      await vi.advanceTimersByTimeAsync(80)
      expect(settled).toBe(false)
      expect(updates.some((u) => u.done)).toBe(false)

      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '点51，爸爸 🥰' }, 4)
      await vi.advanceTimersByTimeAsync(80)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 5)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 6)
      await vi.advanceTimersByTimeAsync(30)

      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
      expect(updates.filter((u) => u.done).map((u) => u.text)).toEqual(['11点51，爸爸 🥰'])
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('salvages a placeholder/presentation bubble on explicit idle via history reconcile and grace (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '生成一张图', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.placeholder', { session_id: 'sess_1', message_id: 'bot_1', text: '公园的照片' }, 1)
      fake.pushChatEvent('delta.presentation', {
        session_id: 'sess_1', message_id: 'bot_1', display_text: '公园的照片',
        attachments: [{ type: 'image', path: 'workspace/generated/park.png', image_id: 'park_1' }]
      }, 2)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 3)

      await vi.advanceTimersByTimeAsync(30)
      expect(settled).toBe(false)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)

      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '公园的照片', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('salvages a streamed bubble whose delta.message_done has an unrecognized status after idle grace (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 60, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11点51，爸爸 🥰' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'incomplete', display_text: '11点51，爸爸 🥰'
      }, 3)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 4)

      await vi.advanceTimersByTimeAsync(30)
      expect(settled).toBe(false)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)

      await vi.advanceTimersByTimeAsync(60)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('does not settle a second streaming bubble when an earlier bubble is already done', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    let settled = false
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, vi.fn(), { settleMs: 20, postReplyGraceMs: 50, timeoutMs: 5_000 }).then((res) => {
      settled = true
      return res
    })
    turn.catch(() => undefined)
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '我看一下' }, 2)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '我看一下'
      }, 3)
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_2' }, 4)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '11' }, 5)
      fake.pushChatEvent('delta.presentation', { session_id: 'sess_1', message_id: 'bot_1', display_text: '我看一下' }, 6)

      await vi.advanceTimersByTimeAsync(120)
      expect(settled).toBe(false)

      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_2', text: '点51，爸爸 🥰' }, 7)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_2', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 8)
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 9)
      await vi.advanceTimersByTimeAsync(30)

      await expect(turn).resolves.toMatchObject({
        text: '我看一下\n\n11点51，爸爸 🥰', assistantMessageIds: ['bot_1', 'bot_2']
      })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('marks streaming history snapshots incomplete and never lets them overwrite a completed live reply', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const updates: Array<{ text: string; done: boolean }> = []
    const streamingSnapshot = {
      events: [{
        event_name: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(),
        display_text: '11', payload: { metadata: { streaming: true } }
      }]
    }
    expect(historyAssistants(streamingSnapshot)).toMatchObject([{ id: 'bot_1', text: '11', completed: false }])

    fake.historyPayload = streamingSnapshot
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push({ text: u.text, done: u.done }), { settleMs: 5, timeoutMs: 2_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '11' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: '点51，爸爸 🥰' }, 3)
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 4)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰', assistantMessageIds: ['bot_1'] })
      expect(updates.at(-1)).toEqual({ text: '11点51，爸爸 🥰', done: true })
    } finally {
      channel.stop()
    }
  })

  it('retries chat.stream without session_id when a cached session is rejected for origin/lifecycle before ack', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = vi.fn()
    const streamParams: Array<Record<string, unknown>> = []
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (method, params, onEvent, signal, onDispatched) => {
      if (method !== 'chat.stream') return subscribe(method, params, onEvent, signal, onDispatched)
      streamParams.push({ ...params })
      onDispatched?.()
      if (params['session_id'] === 'stale_sess') {
        const err = new MuseGatewayError(
          'chat.stream: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}',
          'http',
          400
        )
        const ack = Promise.reject(err)
        const done = Promise.reject(err)
        ack.catch(() => undefined)
        done.catch(() => undefined)
        return { ack, done, cancel: () => undefined }
      }
      return {
        ack: Promise.resolve({ session_id: 'fresh_sess', message_id: 'usr_2' }),
        done: Promise.resolve(),
        cancel: () => undefined
      }
    })

    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: '几点了', nodeId: 'dev', sessionId: 'stale_sess', onAck: accepted
    }, vi.fn(), { settleMs: 5, timeoutMs: 2_000 })
    try {
      await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith('fresh_sess'))
      fake.pushChatEvent('delta.message_done', {
        session_id: 'fresh_sess', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 1)
      await expect(turn).resolves.toMatchObject({ sessionId: 'fresh_sess', text: '11点51，爸爸 🥰' })
      expect(streamParams).toHaveLength(2)
      expect(streamParams[0]).toMatchObject({ session_id: 'stale_sess' })
      expect(streamParams[1]).not.toHaveProperty('session_id')
    } finally {
      channel.stop()
    }
  })

  it('replays ranged and full delta.text_replace over older history snapshots without duplicating text (#255 review)', async () => {
    vi.useFakeTimers()
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const accepted = deferred<void>()
    const updates: string[] = []
    fake.historyPayload = {
      events: [{
        event: 'message.assistant', message_id: 'bot_1', occurred_at_ms: Date.now(), seq: 3,
        display_text: 'Hello world', payload: { status: 'streaming' }
      }]
    }
    const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (u) => updates.push(u.text), { settleMs: 10, timeoutMs: 5_000 })
    try {
      await accepted.promise
      fake.pushChatEvent('delta.message_start', { session_id: 'sess_1', message_id: 'bot_1' }, 1)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'Hello ' }, 2)
      fake.pushChatEvent('delta.text_append', { session_id: 'sess_1', message_id: 'bot_1', text: 'world' }, 3)
      fake.endChatSubscribe()
      await vi.waitFor(() => expect(fake.subscribeCount).toBe(2))

      fake.pushChatEvent('delta.text_replace', {
        session_id: 'sess_1', message_id: 'bot_1', start: 6, end: 11, text: 'Muse'
      }, 4)
      expect(updates.at(-1)).toBe('Hello Muse')
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 5)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.historyCalls).toBeGreaterThanOrEqual(1)
      expect(updates.at(-1)).toBe('Hello Muse')

      fake.pushChatEvent('delta.text_replace', {
        session_id: 'sess_1', message_id: 'bot_1', text: '11点51，爸爸 🥰'
      }, 6)
      expect(updates.at(-1)).toBe('11点51，爸爸 🥰')
      fake.pushChatEvent('agent.status', { session_id: 'sess_1', activity_code: 'online' }, 7)
      await vi.advanceTimersByTimeAsync(0)
      expect(updates.at(-1)).toBe('11点51，爸爸 🥰')
      fake.pushChatEvent('delta.message_done', {
        session_id: 'sess_1', message_id: 'bot_1', status: 'completed', display_text: '11点51，爸爸 🥰'
      }, 8)
      await expect(turn).resolves.toMatchObject({ text: '11点51，爸爸 🥰' })
    } finally {
      channel.stop()
      vi.useRealTimers()
    }
  })

  it('never retries as a fresh draft when allowSessionFallback is false (#376 continuable sessions)', async () => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const streamParams: Array<Record<string, unknown>> = []
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (method, params, onEvent, signal, onDispatched) => {
      if (method !== 'chat.stream') return subscribe(method, params, onEvent, signal, onDispatched)
      streamParams.push({ ...params })
      onDispatched?.()
      const err = new MuseGatewayError(
        'chat.stream: HTTP 404 {"ok":false,"error":{"code":"session_not_found","message":"invalid session origin or lifecycle"}}',
        'http',
        404
      )
      const ack = Promise.reject(err)
      const done = Promise.reject(err)
      ack.catch(() => undefined)
      done.catch(() => undefined)
      return { ack, done, cancel: () => undefined }
    })
    try {
      const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
        text: 'continue', nodeId: 'dev', sessionId: 'deleted_sess', allowSessionFallback: false
      }, vi.fn(), { settleMs: 5, timeoutMs: 2_000 })
      await expect(turn).rejects.toThrow(/invalid session origin or lifecycle/)
      expect(streamParams).toHaveLength(1)
      expect(streamParams[0]).toMatchObject({ session_id: 'deleted_sess' })
    } finally {
      channel.stop()
    }
  })

  it('historyAssistantsAfterTurn strictPostTurn drops earlier bubbles when the ACKed user message is not in history (#376)', () => {
    const raw = {
      events: [
        { event: 'message.user', message_id: 'old_u1', occurred_at_ms: 1_800_000_000_000, payload: { display_text: 'old q' } },
        { event: 'message.assistant', message_id: 'old_future', occurred_at_ms: 1_900_000_000_000, payload: { display_text: 'CANARY future' } },
        { event: 'message.assistant', message_id: 'old_undated', payload: { display_text: 'CANARY undated' } },
        { event: 'message.assistant', message_id: 'live_seen', payload: { display_text: 'live bubble' } },
        { event: 'message.assistant', message_id: 'parented', user_message_id: 'usr_now', payload: { display_text: 'parented reply' } }
      ]
    }
    const strict = historyAssistantsAfterTurn(raw, {
      ackUserMessageId: 'usr_now',
      knownAssistantIds: new Set(['live_seen']),
      turnStartedAtMs: 1_800_000_100_000,
      strictPostTurn: true
    })
    expect(strict.map((r) => r.id).sort()).toEqual(['live_seen', 'parented'])

    // Default (interactive) behavior is unchanged: the future-dated row still passes the timestamp cutoff.
    const legacy = historyAssistantsAfterTurn(raw, {
      ackUserMessageId: 'usr_now',
      knownAssistantIds: new Set(['live_seen']),
      turnStartedAtMs: 1_800_000_100_000
    })
    expect(legacy.map((r) => r.id)).toContain('old_future')
  })

  it('historyAssistantsAfterTurn strictPostTurn NEVER falls back to timestamps when ackUserMessageId is absent (BLOCKER 1)', () => {
    const raw = {
      events: [
        { event: 'message.user', message_id: 'old_u1', occurred_at_ms: 1_800_000_098_000, payload: { display_text: 'old q' } },
        { event: 'message.assistant', message_id: 'recent_prior', occurred_at_ms: 1_800_000_099_000, payload: { display_text: 'CANARY 1s before' } },
        { event: 'message.assistant', message_id: 'future_prior', occurred_at_ms: 1_900_000_000_000, payload: { display_text: 'CANARY future' } },
        { event: 'message.assistant', message_id: 'live_seen', payload: { display_text: 'live bubble' } }
      ]
    }
    for (const ackUserMessageId of [undefined, '', '   ']) {
      const strict = historyAssistantsAfterTurn(raw, {
        ...(ackUserMessageId !== undefined ? { ackUserMessageId } : {}),
        knownAssistantIds: new Set(['live_seen']),
        turnStartedAtMs: 1_800_000_100_000,
        strictPostTurn: true
      })
      expect(strict.map((r) => r.id)).toEqual(['live_seen'])
    }
    // Default (interactive) mode without ackUserMessageId keeps its 15s timestamp-cutoff fallback.
    const legacy = historyAssistantsAfterTurn(raw, {
      knownAssistantIds: new Set(['live_seen']),
      turnStartedAtMs: 1_800_000_100_000
    })
    expect(legacy.map((r) => r.id)).toEqual(expect.arrayContaining(['recent_prior', 'future_prior', 'live_seen']))
  })

  it.each([
    ['flat ACK', { session_id: 'sess_1' }],
    ['wrapped ACK', { ok: true, result: { session_id: 'sess_1' } }]
  ])('streamChat strictTurnHistory cancels upstream and fails closed on a %s without message_id (BLOCKER 1)', async (_label, ackPayload) => {
    const fake = new FakeGateway()
    const channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    const subscribe = fake.subscribe.bind(fake)
    vi.spyOn(fake, 'subscribe').mockImplementation(async (method, params, onEvent, signal, onDispatched) => {
      if (method !== 'chat.stream') return subscribe(method, params, onEvent, signal, onDispatched)
      onDispatched?.()
      return { ack: Promise.resolve(ackPayload), done: Promise.resolve(), cancel: () => undefined }
    })
    try {
      const turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
        text: 'continue', nodeId: 'dev', sessionId: 'sess_1', strictTurnHistory: true
      }, vi.fn(), { settleMs: 5, timeoutMs: 2_000 })
      await expect(turn).rejects.toThrow(MUSE_ACK_MISSING_MESSAGE_ID)
      expect(fake.requests).toEqual([{ method: 'chat.cancel', params: { session_id: 'sess_1' } }])
      expect(fake.historyCalls).toBe(0)
    } finally {
      channel.stop()
    }
  })
})

describe('Muse room late thread sync and mid-reply stall recovery', () => {
  let fake: FakeGateway
  let channel: MuseChatChannel
  let controller: AbortController
  let turn: ReturnType<typeof streamChat>
  let updates: ChatStreamUpdate[]

  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    vi.useFakeTimers()
    fake = new FakeGateway()
    channel = new MuseChatChannel(fake as unknown as MuseNativeGateway)
    controller = new AbortController()
    updates = []
  })

  afterEach(async () => {
    controller.abort(MUSE_STREAM_SUPERSEDED)
    await turn?.catch(() => undefined)
    try {
      for (const name of ['event', 'ended', 'resumed']) expect(channel.listenerCount(name)).toBe(0)
      for (const handle of fake.feeds.account) expect(handle.cancel).not.toHaveBeenCalled()
      channel.stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('recovers a missing reply for an existing room session via chat.history', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_room_1', message_id: 'usr_room_1' }) })
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_room_1',
        message_id: 'bot_room_1',
        parent_message_id: 'usr_room_1',
        display_text: 'Recovered room reply',
        status: 'completed'
      }]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi room', nodeId: 'dev', sessionId: 'sess_room_1', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    expect(fake.feeds.thread.map((f) => f.params['session_id'])).toEqual(['sess_room_1'])
    await tick(2200)
    expect(fake.historyCalls).toBeGreaterThanOrEqual(1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_room_1', text: 'Recovered room reply' })
  })

  it('opens a late thread subscription and backfills after ACK when allowLateThreadSync is enabled', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_room_late', message_id: 'usr_room' }) })
    fake.historyPayload = {
      events: [
        {
          type: 'message.assistant',
          session_id: 'sess_foreign',
          message_id: 'bot_foreign',
          parent_message_id: 'usr_room',
          display_text: 'FOREIGN LEAK',
          status: 'completed'
        },
        {
          type: 'message.assistant',
          session_id: 'sess_room_late',
          message_id: 'bot_late',
          parent_message_id: 'usr_room',
          display_text: 'Late room reply',
          status: 'completed'
        }
      ]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi room', nodeId: 'dev', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    expect(fake.feeds.thread.map((f) => f.params['session_id'])).toEqual(['sess_room_late'])
    await tick(2200)
    expect(fake.historyCalls).toBeGreaterThanOrEqual(1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_room_late', text: 'Late room reply' })
    expect(updates.every((u) => !u.text.includes('FOREIGN LEAK'))).toBe(true)
  })

  it('opens a late thread subscription when session_id arrives only in a later matching event', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ message_id: 'usr_later' }) })
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_from_event',
        message_id: 'bot_later',
        parent_message_id: 'usr_later',
        display_text: 'Recovered after event session id',
        status: 'completed'
      }]
    }
    const onSessionId = vi.fn()
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', threadSync: true, allowLateThreadSync: true, onSessionId
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    expect(fake.feeds.thread).toHaveLength(0)

    fake.pushChatEvent('delta.message_start', {
      session_id: 'sess_from_event', message_id: 'bot_later', parent_message_id: 'usr_later'
    }, 1)
    await tick(0)
    expect(onSessionId).toHaveBeenCalledWith('sess_from_event')
    expect(fake.feeds.thread.map((f) => f.params['session_id'])).toEqual(['sess_from_event'])

    await tick(2200)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({
      sessionId: 'sess_from_event',
      text: 'Recovered after event session id'
    })
  })

  it('re-subscribes and backfills against the fresh session after lifecycle retry', async () => {
    const lifecycleErr = new MuseGatewayError(
      'chat.stream: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}',
      'http',
      400
    )
    const errAck = Promise.reject(lifecycleErr)
    errAck.catch(() => undefined)
    fake.plans.send.push(
      { ack: errAck },
      { ack: Promise.resolve({ session_id: 'sess_fresh_room', message_id: 'usr_fresh' }) }
    )
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_fresh_room',
        message_id: 'bot_fresh',
        parent_message_id: 'usr_fresh',
        display_text: 'Fresh rotated reply',
        status: 'completed'
      }]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_stale_room', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    expect(fake.feeds.thread.map((f) => f.params['session_id'])).toEqual(['sess_stale_room', 'sess_fresh_room'])
    expect(fake.feeds.thread[0]!.cancel).toHaveBeenCalled()
    await tick(2200)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_fresh_room', text: 'Fresh rotated reply' })
  })

  it('ignores late events from a rejected send while waiting for a fresh room session', async () => {
    const first = deferred<WireData>()
    fake.plans.send.push({ ack: first.promise }, { ack: Promise.resolve({ message_id: 'usr_new' }) })
    const onSessionId = vi.fn()
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'old', threadSync: true, allowLateThreadSync: true, onSessionId
    }, (u) => updates.push(u), { signal: controller.signal })
    await tick()
    first.reject(new MuseGatewayError('chat.stream: invalid session origin or lifecycle', 'http', 400))
    await tick()
    fake.feeds.send[0]!.push('message.assistant', {
      session_id: 'old', message_id: 'stale', display_text: 'Stale'
    })
    fake.pushChatEvent('message.user', { session_id: 'fresh', message_id: 'usr_new' })
    expect(onSessionId).toHaveBeenCalledExactlyOnceWith('fresh')
    expect(updates).toEqual([])
    expect(fake.feeds.send).toHaveLength(2)
  })

  it.each(['thread', 'history'])('receives option replies available only via %s', async (source) => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_opt', message_id: 'usr_opt' }) })
    const reply = {
      session_id: 'sess_opt', message_id: 'bot_opt', parent_message_id: 'usr_opt',
      status: 'completed', display_text: 'Apple'
    }
    turn = selectOptionWidget(fake as unknown as MuseNativeGateway, channel, {
      nodeId: 'dev', sessionId: 'sess_opt', hostMessageId: 'host',
      widget: { kind: 'option', widgetId: 'fruit', baseVersion: 1, options: ['apple', 'banana'], buttonStyle: 'dotted_lines' },
      selectedText: 'apple', optionIndex: 0
    }, (u) => updates.push(u), { signal: controller.signal })
    await tick(0)
    if (source === 'thread') {
      expect(fake.feeds.thread).toHaveLength(1)
      fake.feeds.thread[0]!.push('message.assistant', reply, 1)
    } else {
      fake.historyPayload = { events: [{ type: 'message.assistant', ...reply }] }
      await tick(2200)
      expect(fake.historyCalls).toBe(1)
    }
    await tick(1500)
    expect(updates.some(u => u.done && u.text === 'Apple')).toBe(true)
    await expect(turn).resolves.toMatchObject({ text: 'Apple' })
  })

  it('completes when reply arrives only through the independent thread subscription', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_thread_only', message_id: 'usr_t1' }) })
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_thread_only', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    const thread = fake.feeds.thread[0]!
    thread.push('message.assistant', {
      session_id: 'sess_thread_only',
      message_id: 'bot_t1',
      parent_message_id: 'usr_t1',
      status: 'completed',
      display_text: 'Only on thread feed'
    }, 1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ sessionId: 'sess_thread_only', text: 'Only on thread feed' })
  })

  it('recovers a stalled half-sentence reply after 12 seconds of unchanged text', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_stall', message_id: 'usr_s1' }) })
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_stall',
        message_id: 'bot_s1',
        parent_message_id: 'usr_s1',
        display_text: '先说半句，后面已经完整补齐了。',
        status: 'completed'
      }]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_stall', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    fake.pushChatEvent('delta.text_append', {
      session_id: 'sess_stall', message_id: 'bot_s1', parent_message_id: 'usr_s1', text: '先说半句'
    }, 1)
    await tick(11_999)
    expect(fake.historyCalls).toBe(0)
    await tick(1)
    expect(fake.historyCalls).toBe(1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({
      sessionId: 'sess_stall',
      text: '先说半句，后面已经完整补齐了。'
    })
    expect(updates.filter((u) => u.done)).toHaveLength(1)
  })

  it('recovers a second bubble when the first completed and only the next placeholder arrived', async () => {
    const own = { session_id: 'sess_1', parent_message_id: 'usr_1' }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_1', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal })
    await tick()
    fake.pushChatEvent('message.assistant', { ...own, message_id: 'a', display_text: 'First' }, 1)
    fake.pushChatEvent('delta.placeholder', { ...own, message_id: 'b', text: 'Working…' }, 2)
    fake.historyPayload = {
      events: [{ type: 'message.assistant', ...own, message_id: 'b', display_text: 'Second', status: 'completed' }]
    }
    await tick(12_000)
    expect(fake.historyCalls).toBe(1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ text: 'First\n\nSecond' })
    expect(fake.feeds.send).toHaveLength(1)
  })

  it.each(['delta.message_start', 'delta.placeholder'])('ignores a delayed %s from the other feed after completion', async (name) => {
    const own = { session_id: 'sess_1', parent_message_id: 'usr_1', message_id: 'a' }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_1', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal })
    await tick()
    fake.feeds.thread[0]!.push('message.assistant', { ...own, display_text: 'Final' }, 3)
    await tick(1000)
    fake.pushChatEvent(name, { ...own, text: 'Working…' }, 1)
    await tick(500)
    expect(updates.map((u) => [u.text, u.done])).toEqual([['Final', true]])
    expect(fake.feeds.thread[0]!.cancel).toHaveBeenCalledOnce()
    await expect(turn).resolves.toMatchObject({ text: 'Final' })
  })

  it('does not poll history during normal streaming', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_stream', message_id: 'usr_st' }) })
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_stream', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_stream', message_id: 'bot_st', text: 'A' }, 1)
    await tick(6_000)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_stream', message_id: 'bot_st', text: 'B' }, 2)
    await tick(6_000)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_stream', message_id: 'bot_st', text: 'C' }, 3)
    await tick(6_000)
    expect(fake.historyCalls).toBe(0)
    fake.pushChatEvent('delta.message_done', {
      session_id: 'sess_stream', message_id: 'bot_st', status: 'completed', display_text: 'ABC'
    }, 4)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ text: 'ABC' })
  })

  it('emits every growing snapshot of a long streamed reply before completion', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_long', message_id: 'usr_long' }) })
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_long', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    const full = '你好，这是一段很长的 Muse 回复。' + '后续内容会继续追加。'.repeat(20)
    for (let index = 0; index < full.length; index += 1) {
      fake.pushChatEvent('delta.text_append', {
        session_id: 'sess_long', message_id: 'bot_long', parent_message_id: 'usr_long', text: full[index]!
      }, index + 1)
      await tick(0)
    }
    const liveTexts = updates.filter((update) => !update.done).map((update) => update.text)
    expect(liveTexts[0]).toBe(full[0])
    expect(liveTexts.at(-1)).toBe(full)
    expect(liveTexts).toHaveLength(full.length)
    expect(liveTexts.every((text, index) => text === full.slice(0, index + 1))).toBe(true)
    fake.pushChatEvent('delta.message_done', {
      session_id: 'sess_long', message_id: 'bot_long', status: 'completed', display_text: full
    }, full.length + 1)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ text: full })
  })

  it('streams display_text snapshots when a text_append frame omits payload.text', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_snap', message_id: 'usr_snap' }) })
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_snap', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_snap', message_id: 'bot_snap', display_text: 'Hel' }, 1)
    await tick(0)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_snap', message_id: 'bot_snap', display_text: 'Hello' }, 2)
    await tick(0)
    expect(updates.map((u) => u.text)).toEqual(expect.arrayContaining(['Hel', 'Hello']))
    fake.pushChatEvent('delta.message_done', {
      session_id: 'sess_snap', message_id: 'bot_snap', status: 'completed', display_text: 'Hello'
    }, 3)
    await tick(1500)
    await expect(turn).resolves.toMatchObject({ text: 'Hello' })
  })

  it('keeps waiting without polling history while a tool or approval blocks the turn', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_block', message_id: 'usr_b' }) })
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_block',
        message_id: 'bot_b',
        parent_message_id: 'usr_b',
        display_text: 'Should not finish early',
        status: 'completed'
      }]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', sessionId: 'sess_block', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 60_000 })
    await tick(0)
    fake.pushChatEvent('delta.text_append', { session_id: 'sess_block', message_id: 'bot_b', text: '正在等审批' }, 1)
    fake.pushChatEvent('agent.status', { session_id: 'sess_block', activity_code: 'needs_approval' }, 2)
    await tick(25_000)
    expect(fake.historyCalls).toBe(0)
    controller.abort(MUSE_STREAM_STOPPED)
    await expect(turn).rejects.toThrow('Muse turn stopped')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not guess ownership by timestamp or open late thread sync when ackUserMessageId is missing', async () => {
    fake.plans.send.push({ ack: Promise.resolve({ session_id: 'sess_no_uid' }) })
    fake.historyPayload = {
      events: [{
        type: 'message.assistant',
        session_id: 'sess_no_uid',
        message_id: 'bot_unowned',
        occurred_at_ms: Date.now(),
        display_text: 'SHOULD NOT MATCH BY TIME',
        status: 'completed'
      }]
    }
    turn = streamChat(fake as unknown as MuseNativeGateway, channel, {
      text: 'hi', nodeId: 'dev', threadSync: true, allowLateThreadSync: true
    }, (u) => updates.push(u), { signal: controller.signal, settleMs: 1500, timeoutMs: 5_000 })
    await tick(0)
    expect(fake.feeds.thread).toHaveLength(0)
    await tick(2500)
    expect(fake.historyCalls).toBe(0)
    controller.abort(MUSE_STREAM_STOPPED)
    await expect(turn).rejects.toThrow('Muse turn stopped')
    expect(updates).toHaveLength(0)
  })
})
