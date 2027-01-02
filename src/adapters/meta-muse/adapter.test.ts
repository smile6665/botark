import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdapterEvent, MuseOptionWidget } from '../types'
import { MuseAdapter } from './adapter'

describe('MuseAdapter approvals', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  let rpcMock: ReturnType<typeof vi.fn>
  let openHttpsMock: ReturnType<typeof vi.fn>
  let selectOptionMock: ReturnType<typeof vi.fn>
  let mainEventListener: ((e: unknown) => void) | undefined

  beforeEach(() => {
    rpcMock = vi.fn()
    openHttpsMock = vi.fn().mockResolvedValue(undefined)
    selectOptionMock = vi.fn()
    mainEventListener = undefined
    ;(globalThis as { window?: unknown }).window = {
      electron: {
        muse: {
          onEvent: (cb: (e: unknown) => void) => {
            mainEventListener = cb
            return () => {
              mainEventListener = undefined
            }
          },
          ensure: vi.fn().mockResolvedValue({
            accountId: 'acc_1',
            signedIn: true,
            ready: true,
            pendingApprovals: 0
          }),
          rpc: rpcMock,
          openHttps: openHttpsMock,
          selectOption: selectOptionMock
        }
      }
    }
  })

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  it('fetches pending_approvals even when legacy pending is [] and status was error', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    // Force status into 'error' via a failed send or status mutation check via selectOptionWidget error.
    rpcMock.mockResolvedValueOnce({
      pending: [],
      pending_approvals: [
        {
          approval_id: 'appr_browser_upload',
          status: 'pending',
          approval_type: 'outgoing_media',
          message_revision: 2,
          decision_options: [
            { kind: 'allow_once', label: { kind: 'allow_once' }, label_text: '允许一次' },
            {
              kind: 'allow_always',
              label: { kind: 'allow_always_scoped', scope: 'destination_domain' },
              label_text: '始终允许上传到此站点'
            },
            { kind: 'deny', label: { kind: 'deny' }, label_text: '拒绝' }
          ],
          display: {
            display_name: 'Browser',
            action_description: 'Your assistant wants to upload a file to github.com',
            permission_question: { text: '允许Muse使用 Browser 上传这个文件?' }
          },
          payload: {
            type: 'outgoing_media',
            outgoing_media_payload: {
              destination_domain: 'github.com',
              filename: 'error.png'
            }
          }
        }
      ]
    })

    // Simulate status='error' to confirm listApprovals does NOT short-circuit to [].
    ;(adapter as unknown as { statuses: Map<string, string> }).statuses.set('acc_1', 'error')

    const pending = await adapter.listApprovals('acc_1')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe('appr_browser_upload')
    expect(pending[0]!.title).toBe('允许Muse使用 Browser 上传这个文件?')
    expect(pending[0]!.hasExplicitTitle).toBe(true)
    expect(pending[0]!.host).toBe('github.com')
    expect(adapter.getStatus('acc_1')).toBe('attention')

    // Decide allow_always with server-provided destination_domain scope.
    rpcMock.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ pending_approvals: [] })
    await adapter.decideApproval('acc_1', 'appr_browser_upload', 'allow_always', {
      scope: 'destination_domain'
    })

    expect(rpcMock).toHaveBeenNthCalledWith(2, {
      accountId: 'acc_1',
      method: 'egress.approval.decide',
      params: {
        approval_id: 'appr_browser_upload',
        decision: 'allow_always',
        always_scope: 'destination_domain',
        allow_always_scope: 'destination_domain',
        reason: null,
        expires_at_ms: null,
        notification_channel: 'ui',
        expected_message_revision: 2
      }
    })
    expect(adapter.getStatus('acc_1')).toBe('online')
  })

  it('fetches egress.approval detail when deciding an uncached card and supports opensUrl', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')

    rpcMock
      .mockResolvedValueOnce({
        approval_id: 'appr_checkout',
        status: 'pending',
        decision_options: [
          { kind: 'open_checkout', label_text: 'Open checkout', opens_url: 'https://checkout.stripe.com/c/123' }
        ]
      })
      .mockResolvedValueOnce({ pending_approvals: [] })

    await adapter.decideApproval('acc_1', 'appr_checkout', 'open_checkout')
    expect(openHttpsMock).toHaveBeenCalledWith('https://checkout.stripe.com/c/123')
    // Non-Sentinel URL-only option opens the URL and refreshes without sending an invalid decide RPC.
    expect(rpcMock).toHaveBeenCalledTimes(2)
    expect(rpcMock).toHaveBeenNthCalledWith(1, {
      accountId: 'acc_1',
      method: 'egress.approval',
      params: { approval_id: 'appr_checkout' }
    })
    expect(rpcMock).toHaveBeenNthCalledWith(2, {
      accountId: 'acc_1',
      method: 'egress.approvals',
      params: {}
    })
    expect(mainEventListener).toBeTypeOf('function')
  })

  it('coalesces concurrent decideApproval calls per accountId:approvalId so only one Sentinel decide RPC is sent', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    rpcMock.mockResolvedValueOnce({
      pending_approvals: [
        { approval_id: 'appr_concurrent', status: 'pending', decision_options: ['allow_once', 'deny'] }
      ]
    })
    await adapter.listApprovals('acc_1')
    rpcMock.mockClear()

    const decideResolvers: Array<(value: unknown) => void> = []
    rpcMock.mockImplementation((req: { method: string }) => {
      if (req.method === 'egress.approval.decide') {
        return new Promise((resolve) => { decideResolvers.push(resolve) })
      }
      return Promise.resolve({ pending_approvals: [] })
    })
    const first = adapter.decideApproval('acc_1', 'appr_concurrent', 'allow_once')
    const duplicate = adapter.decideApproval('acc_1', 'appr_concurrent', 'allow_once')
    decideResolvers.forEach((resolve) => resolve({ ok: true }))
    await Promise.all([first, duplicate])

    const decideCalls = rpcMock.mock.calls.filter(([req]) => req.method === 'egress.approval.decide')
    expect(decideCalls).toHaveLength(1)
  })

  it('ignores superseded approval reads and never resurrects terminal approvals for that account', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    await adapter.ensureSession('acc_2')
    let resolveRead!: (value: unknown) => void
    rpcMock.mockReturnValueOnce(new Promise((resolve) => { resolveRead = resolve }))
    const read = adapter.listApprovals('acc_1')
    const stale = { approval_id: 'same-id', title: 'Approval' }
    mainEventListener?.({ type: 'approvals', accountId: 'acc_1', approvalVersion: 5, pending: [], terminalApprovalIds: ['same-id'] })
    mainEventListener?.({ type: 'approvals', accountId: 'acc_2', approvalVersion: 1, pending: [stale] })
    resolveRead({ approvalVersion: 4, pending: [stale] })
    await expect(read).resolves.toEqual([])
    rpcMock.mockResolvedValueOnce({ approvalVersion: 6, pending: [stale] })
    await expect(adapter.listApprovals('acc_1')).resolves.toEqual([])
    expect(adapter.getStatus('acc_1')).toBe('online')
    expect(adapter.getStatus('acc_2')).toBe('attention')
  })

  it('coalesces approval reads per account and keeps versions independent', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    await adapter.ensureSession('acc_2')
    rpcMock.mockResolvedValueOnce({ approvalVersion: 8, pending: [{ id: 'one' }] })
    rpcMock.mockResolvedValueOnce({ approvalVersion: 2, pending: [{ id: 'two' }] })
    const [one, same, two] = await Promise.all([
      adapter.listApprovals('acc_1'), adapter.listApprovals('acc_1'), adapter.listApprovals('acc_2')
    ])
    expect(rpcMock).toHaveBeenCalledTimes(2)
    expect(one).toMatchObject([{ id: 'one' }])
    expect(same).toEqual(one)
    expect(two).toMatchObject([{ id: 'two' }])
  })

  it('forwards incremental Muse stream snapshots as message_delta before the final reply', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    let resolveSend!: (value: unknown) => void
    rpcMock.mockImplementation((req: { method: string }) => req.method === 'chat.stream'
      ? new Promise((resolve) => { resolveSend = resolve })
      : Promise.resolve({}))
    const send = adapter.sendMessage({ accountId: 'acc_1', conversationId: 'bot', text: 'hello' })
    await vi.waitFor(() => expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({ method: 'chat.stream' })))
    const sendId = rpcMock.mock.calls.find(([req]) => req.method === 'chat.stream')?.[0]?.sendId as string
    mainEventListener?.({
      type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId,
      messageId: 'muse_native_1', text: 'Hel', done: false
    })
    mainEventListener?.({
      type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId,
      messageId: 'muse_native_1', text: 'Hello', done: false
    })
    expect(events.filter((event) => event.type === 'message_delta').map((event) => event.type === 'message_delta' ? event.text : '')).toEqual(['Hel', 'Hello'])
    mainEventListener?.({
      type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId,
      messageId: 'muse_native_1', text: 'Hello', done: true
    })
    resolveSend({ text: 'Hello', assistant_message_id: 'muse_native_1' })
    await expect(send).resolves.toMatchObject({ messageId: sendId })
    expect(events.some((event) => event.type === 'message' && event.message.text === 'Hello')).toBe(true)
  })

  it('forwards every growing snapshot of a long Muse reply before the final message', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))
    let resolveSend!: (value: unknown) => void
    rpcMock.mockImplementation((req: { method: string }) => req.method === 'chat.stream'
      ? new Promise((resolve) => { resolveSend = resolve })
      : Promise.resolve({}))
    const send = adapter.sendMessage({ accountId: 'acc_1', conversationId: 'bot', text: 'hello' })
    await vi.waitFor(() => expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({ method: 'chat.stream' })))
    const sendId = rpcMock.mock.calls.find(([req]) => req.method === 'chat.stream')?.[0]?.sendId as string
    const full = '你好，这是一段很长的 Muse 回复。' + '后续内容会继续追加。'.repeat(12)
    for (let length = 1; length <= full.length; length += 1) {
      mainEventListener?.({
        type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId,
        messageId: 'muse_native_long', text: full.slice(0, length), done: false
      })
    }
    const deltas = events.filter((event) => event.type === 'message_delta').map((event) => event.type === 'message_delta' ? event.text : '')
    expect(deltas[0]).toBe(full[0])
    expect(deltas.at(-1)).toBe(full)
    expect(deltas).toHaveLength(full.length)
    mainEventListener?.({
      type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId,
      messageId: 'muse_native_long', text: full, done: true
    })
    resolveSend({ text: full, assistant_message_id: 'muse_native_long' })
    await expect(send).resolves.toMatchObject({ messageId: sendId })
    expect(events.some((event) => event.type === 'message' && event.message.text === full)).toBe(true)
  })

  it('correlates acceptance and fallback delivery by send ID within the same conversation', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const received = vi.fn()
    adapter.onMessage(received)
    const sends: Array<{ sendId: string; resolve: (raw: unknown) => void }> = []
    rpcMock.mockImplementation((req: { method: string; sendId: string }) => {
      if (req.method !== 'chat.stream') return Promise.resolve({})
      return new Promise((resolve) => sends.push({ sendId: req.sendId, resolve }))
    })
    const firstAccepted = vi.fn()
    const secondAccepted = vi.fn()
    const common = { accountId: 'acc_1', conversationId: 'bot', sessionId: 'session', text: 'hello' }
    const first = adapter.sendMessage({ ...common, onAccepted: firstAccepted })
    await vi.waitFor(() => expect(sends).toHaveLength(1))
    const second = adapter.sendMessage({ ...common, onAccepted: secondAccepted })
    await vi.waitFor(() => expect(sends).toHaveLength(2))
    const [one, two] = sends as [typeof sends[number], typeof sends[number]]
    mainEventListener?.({ type: 'sent', accountId: 'acc_1', conversationId: 'bot' })
    mainEventListener?.({ type: 'sent', accountId: 'wrong', conversationId: 'bot', sendId: two.sendId })
    expect(firstAccepted).not.toHaveBeenCalled()
    expect(secondAccepted).not.toHaveBeenCalled()
    mainEventListener?.({ type: 'sent', accountId: 'acc_1', conversationId: 'bot', sendId: one.sendId })
    expect(firstAccepted).toHaveBeenCalledOnce()
    expect(secondAccepted).not.toHaveBeenCalled()
    mainEventListener?.({ type: 'stream', accountId: 'acc_1', conversationId: 'bot', sendId: one.sendId,
      messageId: 'stream-one', done: true, text: 'First answer' })
    mainEventListener?.({ type: 'sent', accountId: 'acc_1', conversationId: 'bot', sendId: two.sendId })
    expect(secondAccepted).toHaveBeenCalledOnce()
    two.resolve({ text: 'Second answer' })
    one.resolve({ text: 'First answer' })
    await expect(first).resolves.toMatchObject({ messageId: one.sendId })
    await expect(second).resolves.toMatchObject({ messageId: two.sendId })
    expect(received.mock.calls.map(([message]) => message.text)).toEqual(['First answer', 'Second answer'])
  })

  it('sends Stop for the room turn that owns the abort signal', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const abort = new AbortController()
    let resolveSend!: (value: unknown) => void
    rpcMock.mockImplementation((req: { method: string }) => req.method === 'chat.stream'
      ? new Promise((resolve) => { resolveSend = resolve })
      : Promise.resolve({ ok: true }))
    const send = adapter.sendMessage({ accountId: 'acc_1', conversationId: 'room-turn-1', text: 'hello', signal: abort.signal })
    await vi.waitFor(() => expect(rpcMock).toHaveBeenCalledOnce())
    const sendId = rpcMock.mock.calls[0]?.[0]?.sendId
    abort.abort()
    expect(rpcMock).toHaveBeenNthCalledWith(2, { accountId: 'acc_1', method: 'chat.stop_turn', sendId })
    resolveSend({ text: 'late' })
    await expect(send).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('backs off approval polling exponentially when the gateway is unreachable and recovers on success', async () => {
    vi.useFakeTimers()
    try {
      const adapter = new MuseAdapter()
      await adapter.ensureSession('acc_1')
      let approvalCalls = 0
      const pollTimes: number[] = []
      let resolveSend!: (value: unknown) => void
      rpcMock.mockImplementation((req: { method: string }) => {
        if (req.method === 'chat.stream') return new Promise((resolve) => { resolveSend = resolve })
        if (req.method === 'egress.approvals') {
          pollTimes.push(Date.now())
          if (++approvalCalls <= 2) return Promise.reject(new Error('gateway unreachable'))
          return Promise.resolve({ pending: [] })
        }
        return Promise.resolve({ ok: true })
      })
      const send = adapter.sendMessage({ accountId: 'acc_1', conversationId: 'bot', text: 'hello' })
      await vi.advanceTimersByTimeAsync(3_100)
      expect(pollTimes).toHaveLength(1)
      // First failure waits 3s (t=6s), second failure backs off to 6s (t=12s).
      await vi.advanceTimersByTimeAsync(3_100)
      expect(pollTimes).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(pollTimes).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(3_100)
      expect(pollTimes).toHaveLength(3)
      // Success resets backoff to 3s (fires at ~15s).
      await vi.advanceTimersByTimeAsync(3_100)
      expect(pollTimes).toHaveLength(4)

      mainEventListener?.({ type: 'stream', accountId: 'acc_1', conversationId: 'bot', messageId: 'm1', done: true, text: 'done' })
      resolveSend({ text: 'done' })
      await expect(send).resolves.toMatchObject({ messageId: expect.any(String) })
    } finally {
      vi.useRealTimers()
    }
  })

  it('maps server-revoked sessions to offline and surfaces duplicate Muse viewer warnings per account', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    await adapter.ensureSession('acc_2')
    const events: unknown[] = []
    adapter.subscribe((e) => events.push(e))

    mainEventListener?.({
      type: 'status',
      status: {
        accountId: 'acc_1', signedIn: false, ready: false, hook: 'none', url: 'https://muse.ai',
        pendingApprovals: 0, phase: 'signed-out', phaseDetail: 'Muse session expired or was signed out — sign in again'
      }
    })
    expect(adapter.getStatus('acc_1')).toBe('offline')
    expect(adapter.getStatus('acc_2')).toBe('online')

    mainEventListener?.({
      type: 'status',
      status: {
        accountId: 'acc_2', signedIn: true, ready: true, hook: 'none', url: 'https://muse.ai',
        pendingApprovals: 0, phase: 'ready', duplicateAccountId: 'acc_1'
      }
    })
    const lastStatus = events.filter((e) => (e as { type: string }).type === 'status').at(-1) as {
      accountId: string
      status: string
      detail?: string
    }
    expect(lastStatus.accountId).toBe('acc_2')
    expect(lastStatus.detail).toContain('同一个 Muse 账号')
  })

  it('shows an idle signed-in account as online with its localized idle detail instead of the gateway-waiting copy', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const events: AdapterEvent[] = []
    adapter.subscribe((e) => events.push(e))

    mainEventListener?.({
      type: 'status',
      status: {
        accountId: 'acc_1', signedIn: true, ready: false, hook: 'none', url: 'https://muse.ai',
        pendingApprovals: 0, phase: 'idle', phaseDetail: '空闲：用到时再连接'
      }
    })

    expect(adapter.getStatus('acc_1')).toBe('online')
    const lastStatus = events.filter((e) => e.type === 'status').at(-1) as { status: string; detail?: string }
    expect(lastStatus.status).toBe('online')
    expect(lastStatus.detail).toBe('空闲：用到时再连接')
  })

  const widget: MuseOptionWidget = {
    kind: 'option', widgetId: 'w1', baseVersion: 1, options: ['Option A', 'Option B'], buttonStyle: 'dotted_lines'
  }
  const optionArgs = { accountId: 'acc_1', conversationId: 'bot', hostMessageId: 'm1', widget, selectedText: 'Option A', optionIndex: 0 }

  it('does not flip account to error or clear typing for a follow-up send when an option turn is superseded', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))

    let rejectOption!: (err: unknown) => void
    let resolveSend!: (value: unknown) => void
    selectOptionMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOption = reject }))
    rpcMock.mockImplementation((req: { method: string }) => req.method === 'chat.stream'
      ? new Promise((resolve) => { resolveSend = resolve })
      : Promise.resolve({ pending: [] }))

    const picking = adapter.selectOptionWidget(optionArgs)
    expect(adapter.getStatus('acc_1')).toBe('busy')
    const sending = adapter.sendMessage({ accountId: 'acc_1', conversationId: 'bot', text: 'follow-up' })
    await vi.waitFor(() => expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({ method: 'chat.stream' })))

    rejectOption(new Error("Error invoking remote method 'bothub:muse:select-option': Error: Muse turn superseded"))
    await expect(picking).rejects.toThrow('Muse turn superseded')

    expect(adapter.getStatus('acc_1')).toBe('busy')
    expect(events.some((e) => e.type === 'status' && e.status === 'error')).toBe(false)
    expect(events.some((e) => e.type === 'typing' && !e.isTyping)).toBe(false)

    mainEventListener?.({ type: 'stream', accountId: 'acc_1', conversationId: 'bot', messageId: 'r1', done: true, text: 'answer' })
    resolveSend({ text: 'answer' })
    await expect(sending).resolves.toMatchObject({ messageId: expect.any(String) })
    expect(adapter.getStatus('acc_1')).toBe('online')
  })

  it('does not flip account to error or clear typing when a newer option click supersedes an earlier option turn', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    const events: AdapterEvent[] = []
    adapter.subscribe((event) => events.push(event))

    let rejectFirst!: (err: unknown) => void
    let resolveSecond!: (value: unknown) => void
    selectOptionMock
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFirst = reject }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve }))

    const first = adapter.selectOptionWidget(optionArgs)
    const second = adapter.selectOptionWidget({ ...optionArgs, hostMessageId: 'm2', selectedText: 'Option B', optionIndex: 1 })
    rejectFirst(new Error('Muse turn superseded'))
    await expect(first).rejects.toThrow('Muse turn superseded')

    expect(adapter.getStatus('acc_1')).toBe('busy')
    expect(events.some((e) => e.type === 'status' && e.status === 'error')).toBe(false)
    expect(events.some((e) => e.type === 'typing' && !e.isTyping)).toBe(false)

    resolveSecond({ text: 'done' })
    await expect(second).resolves.toBeUndefined()
    expect(events.filter(e => e.type === 'typing').at(-1)).toMatchObject({ isTyping: false })
    expect(adapter.getStatus('acc_1')).toBe('online')
  })

  it('settles superseded or transient option failures to online instead of error when no newer turn owns the account', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    selectOptionMock
      .mockRejectedValueOnce(new Error('Muse turn superseded'))
      .mockRejectedValueOnce(new Error('HTTP 502 Bad Gateway'))

    await expect(adapter.selectOptionWidget(optionArgs)).rejects.toThrow('Muse turn superseded')
    expect(adapter.getStatus('acc_1')).toBe('online')

    await expect(adapter.selectOptionWidget(optionArgs)).rejects.toThrow('HTTP 502 Bad Gateway')
    expect(adapter.getStatus('acc_1')).toBe('online')
  })

  it('passes the ACK-allocated sessionId to onAccepted immediately (#255 review)', async () => {
    const adapter = new MuseAdapter()
    await adapter.ensureSession('acc_1')
    let rejectSend!: (err: unknown) => void
    rpcMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSend = reject }))
    const onAccepted = vi.fn()

    const sending = adapter.sendMessage({
      conversationId: 'bot', accountId: 'acc_1', text: '几点了', onAccepted
    })
    await vi.waitFor(() => expect(rpcMock).toHaveBeenCalledOnce())
    const { sendId } = rpcMock.mock.calls[0]![0] as { sendId: string }
    mainEventListener?.({ type: 'sent', accountId: 'acc_1', conversationId: 'bot', sendId, sessionId: 'fresh_sess' })
    expect(onAccepted).toHaveBeenCalledExactlyOnceWith('fresh_sess')

    rejectSend(new Error('socket dropped'))
    await expect(sending).rejects.toThrow('socket dropped')
  })
})
