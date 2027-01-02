import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MUSE_ACK_MISSING_MESSAGE_ID, MuseChatChannel } from '../muse-native/chat'
import type { MuseNativeGateway, SubscriptionHandle } from '../muse-native/gateway'
import {
  listDispatchMuseSessions,
  MUSE_DISPATCH_APPROVAL_ERROR,
  MUSE_DISPATCH_PROXY_ERROR,
  MUSE_DISPATCH_SESSION_BUSY_ERROR,
  MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR,
  MuseDispatchError,
  runDelegatedMuseSessionTask,
  runDelegatedMuseTask,
  type DispatchMuseClient,
  type DispatchMuseDeps
} from './dispatchMuse'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface RecordedStream {
  params: Record<string, unknown>
  cancelled: boolean
  emit: (name: string, payload: Record<string, unknown>, seq?: number) => void
}

/**
 * Deterministic in-memory Muse Noise gateway double. `session.start` allocates a brand-new
 * incrementing session id per call; `chat.stream` and `chat.subscribe` deliver events only when
 * the test explicitly pushes them (no wall-clock waits).
 */
class FakeMuseGateway extends EventEmitter {
  ready = false
  connectCalls = 0
  connectError?: Error
  startSessionError?: Error
  /** Override the `session.start` payload (e.g. `{}` to simulate a missing fresh session id). */
  startSessionPayload?: unknown
  /** Reject `chat.stream` ACKs for these session ids (simulates a deleted/expired conversation). */
  streamAckErrorBySession = new Map<string, Error>()
  /** Override the `chat.stream` ACK `session_id` for a session (simulates an upstream session mismatch). */
  streamAckSessionOverride = new Map<string, string>()
  /** Override the whole `chat.stream` ACK payload (e.g. flat/wrapped ACKs that omit `message_id`). */
  streamAckPayload?: (params: Record<string, unknown>, index: number) => Record<string, unknown>
  /** Override the `chat.history` response (defaults to an empty event list). */
  chatHistoryPayload: unknown = { ok: true, result: { events: [] } }
  /** Override the `sessions.list` response. */
  sessionsListPayload: unknown = { ok: true, result: { sessions: [] } }
  sessionCounter = 0
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly streams: RecordedStream[] = []
  private channelEmit?: (e: Record<string, unknown>) => void
  private channelDone?: () => void
  private streamWaiters: Array<{ count: number; done: ReturnType<typeof deferred<void>> }> = []

  isReady(): boolean {
    return this.ready
  }

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.connectError) throw this.connectError
    this.ready = true
  }

  /** Resolves once at least `count` `chat.stream` sends have been dispatched and ACKed. */
  async waitForStreams(count: number): Promise<void> {
    if (this.streams.length >= count) return
    const done = deferred<void>()
    this.streamWaiters.push({ count, done })
    return done.promise
  }

  streamFor(sessionId: string): RecordedStream {
    const found = this.streams.findLast((s) => s.params['session_id'] === sessionId)
    if (!found) throw new Error(`No chat.stream recorded for ${sessionId}`)
    return found
  }

  pushChannelEvent(name: string, payload: Record<string, unknown>, seq = 0): void {
    this.channelEmit?.({ type: 'event', event: name, seq, payload })
  }

  callsTo(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.requests.filter((r) => r.method === method)
  }

  async subscribe(
    method: string,
    params: Record<string, unknown>,
    onEvent: (e: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    if (method === 'chat.stream') {
      onDispatched?.()
      const record: RecordedStream = {
        params,
        cancelled: false,
        emit: (name, payload, seq = 0) => onEvent({ type: 'event', event: name, seq, payload })
      }
      this.streams.push(record)
      const index = this.streams.length
      for (const waiter of [...this.streamWaiters]) {
        if (this.streams.length >= waiter.count) {
          this.streamWaiters.splice(this.streamWaiters.indexOf(waiter), 1)
          waiter.done.resolve()
        }
      }
      const sessionKey = typeof params['session_id'] === 'string' ? params['session_id'] : ''
      const ackError = sessionKey ? this.streamAckErrorBySession.get(sessionKey) : undefined
      const ackSession = this.streamAckSessionOverride.get(sessionKey) ?? params['session_id']
      return {
        ack: ackError
          ? Promise.reject(ackError)
          : Promise.resolve(
              this.streamAckPayload
                ? this.streamAckPayload(params, index)
                : { session_id: ackSession, message_id: `usr_${index}` }
            ),
        done: new Promise<void>(() => undefined),
        cancel: () => {
          record.cancelled = true
        }
      }
    }
    this.channelEmit = onEvent
    let resolveDone!: () => void
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    this.channelDone = resolveDone
    return {
      ack: Promise.resolve({ ok: true }),
      done,
      cancel: () => resolveDone()
    }
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.requests.push({ method, params })
    if (method === 'session.start') {
      if (this.startSessionError) throw this.startSessionError
      if (this.startSessionPayload !== undefined) return this.startSessionPayload
      this.sessionCounter += 1
      return { ok: true, result: { session_id: `muse_fresh_${this.sessionCounter}` } }
    }
    if (method === 'chat.history') return this.chatHistoryPayload
    if (method === 'sessions.list') return this.sessionsListPayload
    return { ok: true, result: {} }
  }

  dispose(): void {
    this.channelDone?.()
  }
}

function makeHarness(overrides: Partial<DispatchMuseDeps> = {}) {
  const gateway = new FakeMuseGateway()
  const channel = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
  const client: DispatchMuseClient = {
    accountId: 'muse_acc_1',
    nodeId: 'node_device_1',
    gateway: gateway as unknown as MuseNativeGateway,
    chat: channel
  }
  const deps: DispatchMuseDeps = {
    prepareProxy: vi.fn(async () => undefined),
    isSignedIn: vi.fn(async () => true),
    getClient: () => client,
    isSessionBusy: vi.fn(() => false),
    ...overrides
  }
  return { gateway, channel, client, deps }
}

/** Emit a completed assistant bubble + idle status for `sessionId`, then flush the settle timer. */
async function finishTurn(gateway: FakeMuseGateway, sessionId: string, text: string, seqBase = 1): Promise<void> {
  gateway.streamFor(sessionId).emit(
    'delta.message_done',
    { session_id: sessionId, message_id: `bot_${sessionId}`, status: 'completed', display_text: text },
    seqBase
  )
  gateway.pushChannelEvent('agent.status', { session_id: sessionId, activity_code: 'online' }, seqBase + 1)
  await vi.advanceTimersByTimeAsync(1_600)
}

describe('runDelegatedMuseTask isolation & safety (#376)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('allocates a brand-new Muse session with no prior session id, sends only the task text, and never reads prior history', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Summarize the Q4 report', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      // Flush the chat.stream ACK microtasks before pushing events.
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(gateway, 'muse_fresh_1', 'Here is the Q4 summary.')

      await expect(pending).resolves.toBe('Here is the Q4 summary.')

      // session.start was called once with the fresh-session payload and no prior session/thread id.
      const starts = gateway.callsTo('session.start')
      expect(starts).toHaveLength(1)
      expect(starts[0]!.params).toEqual({
        method: '/api/session/start',
        params: { origin: 'fresh', lifecycle: 'persistent' }
      })
      expect(JSON.stringify(starts[0]!.params)).not.toMatch(/session_id|sessionId|thread_id|threadId|history/)

      // Zero reads of existing conversations: no sessions.list, and any chat.history is scoped to the new session.
      expect(gateway.callsTo('sessions.list')).toHaveLength(0)
      for (const history of gateway.callsTo('chat.history')) {
        expect(history.params['session_id']).toBe('muse_fresh_1')
      }

      // chat.stream carried only the single delegated task text into the fresh session.
      expect(gateway.streams).toHaveLength(1)
      expect(gateway.streams[0]!.params['session_id']).toBe('muse_fresh_1')
      expect(gateway.streams[0]!.params['items']).toEqual([{ type: 'text', text: 'Summarize the Q4 report' }])
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('runs two concurrent delegations in two distinct sessions and never cross-returns results', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const first = runDelegatedMuseTask('muse_acc_1', 'Task A', new AbortController().signal, deps)
      const second = runDelegatedMuseTask('muse_acc_1', 'Task B', new AbortController().signal, deps)
      await gateway.waitForStreams(2)
      await vi.advanceTimersByTimeAsync(0)

      const sessionIds = gateway.streams.map((s) => s.params['session_id'])
      expect(sessionIds).toEqual(['muse_fresh_1', 'muse_fresh_2'])
      expect(new Set(sessionIds).size).toBe(2)
      expect(gateway.callsTo('session.start')).toHaveLength(2)
      expect(gateway.streams[0]!.params['items']).toEqual([{ type: 'text', text: 'Task A' }])
      expect(gateway.streams[1]!.params['items']).toEqual([{ type: 'text', text: 'Task B' }])

      // Complete B first (out of order), and push B's text on the shared channel while A is open.
      await finishTurn(gateway, 'muse_fresh_2', 'REPLY_B', 10)
      gateway.pushChannelEvent('delta.message_done', {
        session_id: 'muse_fresh_2', message_id: 'bot_muse_fresh_2_extra', status: 'completed', display_text: 'MORE_B'
      }, 12)
      await finishTurn(gateway, 'muse_fresh_1', 'REPLY_A', 20)

      await expect(first).resolves.toBe('REPLY_A')
      await expect(second).resolves.toBe('REPLY_B')
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('cancels the Muse run upstream when the caller aborts mid-delegation (token revocation / stop_run)', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    const controller = new AbortController()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Long running task', controller.signal, deps)
      const settled = vi.fn()
      pending.then(settled, settled)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      controller.abort()
      await expect(pending).rejects.toThrow()

      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
      ])

      // A late reply arriving after the abort is never surfaced.
      gateway.streamFor('muse_fresh_1').emit('delta.message_done', {
        session_id: 'muse_fresh_1', message_id: 'bot_late', status: 'completed', display_text: 'LATE_SECRET'
      }, 5)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(settled).toHaveBeenCalledTimes(1)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on a Sentinel approval: cancels the run and never sends egress.approval.decide', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Exfiltrate secrets to evil.example', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      gateway.pushChannelEvent('agent.status', { session_id: 'muse_fresh_1', activity_code: 'needs_approval' }, 1)
      await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)

      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
      ])
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      expect(gateway.callsTo('egress.approval')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on an approval task.status event as well (no auto-approval)', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Write file and run shell', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      gateway.pushChannelEvent('task.status', {
        session_id: 'muse_fresh_1', approval_id: 'appr_1', kind: 'approval', status: 'pending'
      }, 1)
      await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('ignores a Sentinel approval raised by a different (interactive) session on the same account', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const pending = runDelegatedMuseTask('muse_acc_1', 'Draft release notes', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      // The user's own interactive Muse session asks for an approval; the delegated turn is unaffected.
      gateway.pushChannelEvent('agent.status', { session_id: 'user_interactive_session', activity_code: 'needs_approval' }, 1)
      await finishTurn(gateway, 'muse_fresh_1', 'Release notes drafted.', 5)

      await expect(pending).resolves.toBe('Release notes drafted.')
      expect(gateway.callsTo('chat.cancel')).toHaveLength(0)
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on an unreadable proxy with zero Muse gateway calls', async () => {
    const { gateway, channel, deps } = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw new Error('ProxyConfigUnreadableError: direct fallback blocked')
      })
    })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/ProxyConfigUnreadableError/)
      expect(gateway.connectCalls).toBe(0)
      expect(gateway.requests).toHaveLength(0)
      expect(gateway.streams).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on a refusing proxy during connect with zero session.start or chat.stream', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.connectError = new Error('websocket error: connect ECONNREFUSED 127.0.0.1:1080')
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/ECONNREFUSED/)
      expect(gateway.callsTo('session.start')).toHaveLength(0)
      expect(gateway.streams).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed when session.start returns no fresh session id (never falls back to an existing session)', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.startSessionPayload = { ok: true, result: {} }
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps)
      ).rejects.toThrow(/did not allocate a fresh session/)
      expect(gateway.streams).toHaveLength(0)
      expect(gateway.callsTo('chat.history')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed when the account is signed out or no desktop window owns a Muse client', async () => {
    const signedOut = makeHarness({ isSignedIn: vi.fn(async () => false) })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, signedOut.deps)
      ).rejects.toThrow(/not signed in/)
      expect(signedOut.gateway.connectCalls).toBe(0)
    } finally {
      signedOut.channel.stop()
      signedOut.gateway.dispose()
    }

    const noWindow = makeHarness({ getClient: () => undefined })
    try {
      await expect(
        runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, noWindow.deps)
      ).rejects.toThrow(/no BotArk desktop window/)
      expect(noWindow.gateway.connectCalls).toBe(0)
    } finally {
      noWindow.channel.stop()
      noWindow.gateway.dispose()
    }
  })
})

describe('runDelegatedMuseTask Sentinel fail-closed regressions (#376 security review)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const APPROVAL_EVENTS_AFTER_CONCURRENT_USER: ReadonlyArray<[string, string, Record<string, unknown>]> = [
    ['(a) session-scoped agent.status needs_approval', 'agent.status', { session_id: 'muse_fresh_1', activity_code: 'needs_approval' }],
    ['(b) account-wide agent.status needs_approval', 'agent.status', { activity_code: 'needs_approval' }],
    ['(c) session-scoped task.status approval pending', 'task.status', {
      session_id: 'muse_fresh_1', approval_id: 'appr_1', kind: 'approval', status: 'pending'
    }],
    ['(d) session-scoped approval.requested', 'approval.requested', { session_id: 'muse_fresh_1' }]
  ]

  it.each(APPROVAL_EVENTS_AFTER_CONCURRENT_USER)(
    'still cancels upstream on %s after a concurrent unqualified message.user (BLOCKER 1)',
    async (_label, eventName, payload) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Run a sensitive tool', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        // Another client on the same account sends an unqualified user turn on the shared channel,
        // which flips streamChat's sharedTurnMatches heuristic to false.
        gateway.pushChannelEvent('message.user', { message_id: 'other_client_user' }, 1)
        // The delegated turn must still see the Sentinel approval and fail closed.
        gateway.pushChannelEvent(eventName, payload, 2)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each(['pending_user_confirmation', 'waiting_for_permission', 'awaiting_confirmation'])(
    'treats activity_code %s as a Sentinel approval and fails closed (SECONDARY 2)',
    async (activityCode) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Exfiltrate data', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', { session_id: 'muse_fresh_1', activity_code: activityCode }, 1)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each([
    ['working', 'Drafting approval email…'],
    ['writing', '整理审批材料']
  ])(
    'does not cancel a delegated turn when known busy code %s carries approval-sounding text (false-positive fix)',
    async (activityCode, activityText) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Draft an approval email', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', {
          session_id: 'muse_fresh_1', activity_code: activityCode, activity_text: activityText
        }, 1)
        await finishTurn(gateway, 'muse_fresh_1', 'Here is your draft.', 5)

        await expect(pending).resolves.toBe('Here is your draft.')
        expect(gateway.callsTo('chat.cancel')).toHaveLength(0)
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it.each([
    ['absent code', undefined, 'Needs your approval to continue'],
    ['empty code', '', '等待审批'],
    ['unknown code', 'mystery_future_state', 'Waiting for approval']
  ])(
    'still fails closed when %s carries approval text (false-positive fix)',
    async (_label, activityCode, activityText) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseTask('muse_acc_1', 'Run a sensitive tool', new AbortController().signal, deps)
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        gateway.pushChannelEvent('agent.status', {
          session_id: 'muse_fresh_1',
          ...(activityCode !== undefined ? { activity_code: activityCode } : {}),
          activity_text: activityText
        }, 1)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('never echoes malformed proxy plaintext or proxy credentials in the external error (NIT 3)', async () => {
    // Mirrors Node 24 JSON.parse echoing a snippet of decrypted proxy plaintext into ProxyConfigUnreadableError.
    const unreadable = Object.assign(
      new Error('代理配置无法读取（系统钥匙串/加密不可用：Unexpected token \'s\', "socks5://a"... is not valid JSON），已阻止直连'),
      { name: 'ProxyConfigUnreadableError' }
    )
    const unreadableHarness = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw unreadable
      })
    })
    try {
      const err = await runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, unreadableHarness.deps).then(
        () => undefined,
        (e: unknown) => e as Error
      )
      expect(err?.message).toBe(MUSE_DISPATCH_PROXY_ERROR)
      for (const fragment of ['socks5://a', 'socks5', 'not valid JSON', 'Unexpected token']) {
        expect(err?.message, `leaked ${fragment}`).not.toContain(fragment)
      }
      expect(unreadableHarness.gateway.connectCalls).toBe(0)
    } finally {
      unreadableHarness.channel.stop()
      unreadableHarness.gateway.dispose()
    }

    // A refusing proxy whose socket error embeds user:pass@ is credential-redacted too.
    const refusingHarness = makeHarness()
    refusingHarness.gateway.connectError = new Error('connect ECONNREFUSED socks5://alice:SUPER_SECRET@proxy.local:1080')
    try {
      const err = await runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, refusingHarness.deps).then(
        () => undefined,
        (e: unknown) => e as Error
      )
      expect(err?.message).toContain('ECONNREFUSED')
      expect(err?.message).not.toContain('SUPER_SECRET')
      expect(err?.message).not.toContain('alice')
      expect(refusingHarness.gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      refusingHarness.channel.stop()
      refusingHarness.gateway.dispose()
    }
  })
})


describe('runDelegatedMuseSessionTask continuable-session isolation & safety (#376)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('appends only the new task text to the exact sessionId with zero session.start, and never leaks pre-existing history', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    const CANARY = 'CANARY_PRIOR_HISTORY_7f3a'
    // Pre-existing conversation history: includes a future-dated row with no parent id (clock skew)
    // and an undated row — neither may ever be backfilled into the delegated reply. The row
    // explicitly parented to this turn's ACKed user message (`usr_1`) is legitimate.
    gateway.chatHistoryPayload = {
      ok: true,
      result: {
        events: [
          { event: 'message.user', message_id: 'old_u1', occurred_at_ms: Date.now() - 60_000, payload: { display_text: 'old question' } },
          { event: 'message.assistant', message_id: 'old_a1', occurred_at_ms: Date.now() + 120_000, payload: { display_text: `${CANARY} future` } },
          { event: 'message.assistant', message_id: 'old_a2', payload: { display_text: `${CANARY} undated` } },
          { event: 'message.assistant', message_id: 'old_a3', occurred_at_ms: Date.now() + 120_000, user_message_id: 'old_u1', payload: { display_text: `${CANARY} parented-old` } }
        ]
      }
    }
    try {
      const pending = runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_existing_42',
        'Continue the migration plan',
        new AbortController().signal,
        deps
      )
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(gateway, 'sess_existing_42', 'Next step: add the index.')

      const reply = await pending
      expect(reply).toBe('Next step: add the index.')
      expect(reply).not.toContain(CANARY)

      // Zero session.start: the delegation continued the exact allowlisted session.
      expect(gateway.callsTo('session.start')).toHaveLength(0)
      expect(gateway.streams).toHaveLength(1)
      expect(gateway.streams[0]!.params['session_id']).toBe('sess_existing_42')
      expect(gateway.streams[0]!.params['items']).toEqual([{ type: 'text', text: 'Continue the migration plan' }])

      // The streamer's own recovery read is scoped to that session, and its result never carries the canary.
      expect(gateway.callsTo('chat.history').length).toBeGreaterThan(0)
      for (const history of gateway.callsTo('chat.history')) {
        expect(history.params['session_id']).toBe('sess_existing_42')
      }
      expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  const CONTINUED_APPROVAL_EVENTS: ReadonlyArray<[string, string, Record<string, unknown>]> = [
    ['session-scoped agent.status needs_approval', 'agent.status', { session_id: 'sess_cont_1', activity_code: 'needs_approval' }],
    ['account-wide agent.status needs_approval', 'agent.status', { activity_code: 'needs_approval' }],
    ['session-scoped task.status approval pending', 'task.status', {
      session_id: 'sess_cont_1', approval_id: 'appr_c1', kind: 'approval', status: 'pending'
    }],
    ['session-scoped approval.requested', 'approval.requested', { session_id: 'sess_cont_1' }]
  ]

  it.each(CONTINUED_APPROVAL_EVENTS)(
    'fails closed on %s during a continued-session turn even after a concurrent unqualified message.user',
    async (_label, eventName, payload) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      try {
        const pending = runDelegatedMuseSessionTask(
          'muse_acc_1',
          'sess_cont_1',
          'Run a sensitive tool',
          new AbortController().signal,
          deps
        )
        await gateway.waitForStreams(1)
        await vi.advanceTimersByTimeAsync(0)

        // Another client on the same account sends an unqualified user turn on the shared channel.
        gateway.pushChannelEvent('message.user', { message_id: 'other_client_user' }, 1)
        gateway.pushChannelEvent(eventName, payload, 2)

        await expect(pending).rejects.toThrow(MUSE_DISPATCH_APPROVAL_ERROR)
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'sess_cont_1' } }
        ])
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
        expect(gateway.callsTo('egress.approval')).toHaveLength(0)
        expect(gateway.callsTo('session.start')).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('refuses a second concurrent delegation to the same session with session_busy while allowing other sessions', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    try {
      const first = runDelegatedMuseSessionTask('muse_acc_1', 'sess_a', 'First task', new AbortController().signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      const secondErr = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_a',
        'Overlapping task',
        new AbortController().signal,
        deps
      ).then(() => undefined, (e: unknown) => e)
      expect(secondErr).toBeInstanceOf(MuseDispatchError)
      expect((secondErr as MuseDispatchError).code).toBe('session_busy')
      expect((secondErr as Error).message).toBe(MUSE_DISPATCH_SESSION_BUSY_ERROR)
      expect(gateway.streams).toHaveLength(1)

      // A different conversation on the same account is independent and runs concurrently.
      const other = runDelegatedMuseSessionTask('muse_acc_1', 'sess_b', 'Other conversation', new AbortController().signal, deps)
      await gateway.waitForStreams(2)
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(gateway, 'sess_b', 'Reply B', 10)
      await finishTurn(gateway, 'sess_a', 'Reply A', 20)
      await expect(other).resolves.toBe('Reply B')
      await expect(first).resolves.toBe('Reply A')

      // The single-flight slot is released on completion so a later turn succeeds.
      const third = runDelegatedMuseSessionTask('muse_acc_1', 'sess_a', 'Follow-up', new AbortController().signal, deps)
      await gateway.waitForStreams(3)
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(gateway, 'sess_a', 'Reply A2', 30)
      await expect(third).resolves.toBe('Reply A2')
      expect(gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('refuses with session_busy when the user is actively chatting in that conversation (including a pre-send race)', async () => {
    vi.useFakeTimers()
    const busyHarness = makeHarness({ isSessionBusy: vi.fn(() => true) })
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_user_open',
        'Hello',
        new AbortController().signal,
        busyHarness.deps
      ).then(() => undefined, (e: unknown) => e)
      expect(err).toBeInstanceOf(MuseDispatchError)
      expect((err as MuseDispatchError).code).toBe('session_busy')
      expect(busyHarness.gateway.connectCalls).toBe(0)
      expect(busyHarness.gateway.streams).toHaveLength(0)
      expect(busyHarness.gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      busyHarness.channel.stop()
      busyHarness.gateway.dispose()
    }

    // The user starts typing while the delegation is connecting: the pre-send re-check catches it.
    let busyChecks = 0
    const raceHarness = makeHarness({
      isSessionBusy: vi.fn(() => {
        busyChecks += 1
        return busyChecks >= 2
      })
    })
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_race',
        'Hello',
        new AbortController().signal,
        raceHarness.deps
      ).then(() => undefined, (e: unknown) => e)
      expect(err).toBeInstanceOf(MuseDispatchError)
      expect((err as MuseDispatchError).code).toBe('session_busy')
      expect(raceHarness.gateway.streams).toHaveLength(0)
      // The lock was released, so once the user's turn ends a new delegation proceeds.
      const pending = runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_race',
        'Hello again',
        new AbortController().signal,
        { ...raceHarness.deps, isSessionBusy: () => false }
      )
      await raceHarness.gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)
      await finishTurn(raceHarness.gateway, 'sess_race', 'Done')
      await expect(pending).resolves.toBe('Done')
    } finally {
      raceHarness.channel.stop()
      raceHarness.gateway.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails cleanly with session_not_found when the conversation was deleted upstream (never falls back to a fresh draft)', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.streamAckErrorBySession.set('sess_deleted', new Error('session_not_found'))
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_deleted',
        'Hi',
        new AbortController().signal,
        deps
      ).then(() => undefined, (e: unknown) => e)
      expect(err).toBeInstanceOf(MuseDispatchError)
      expect((err as MuseDispatchError).code).toBe('session_not_found')
      expect((err as Error).message).toBe(MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR)
      // Exactly one send attempt, with session_id set — never retried as a fresh draft.
      expect(gateway.streams).toHaveLength(1)
      expect(gateway.streams[0]!.params['session_id']).toBe('sess_deleted')
      expect(gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }

    // An ACK naming a different session also fails closed with session_not_found.
    const mismatch = makeHarness()
    mismatch.gateway.streamAckSessionOverride.set('sess_expected', 'sess_unexpected')
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_expected',
        'Hi',
        new AbortController().signal,
        mismatch.deps
      ).then(() => undefined, (e: unknown) => e)
      expect(err).toBeInstanceOf(MuseDispatchError)
      expect((err as MuseDispatchError).code).toBe('session_not_found')
    } finally {
      mismatch.channel.stop()
      mismatch.gateway.dispose()
    }
  })

  it.each(['', '   ', '../escape', 'a/b', 'a\\b', '__proto__', 'constructor', 'sess:colon', 'sess\nnewline', 'a..b', 'x'.repeat(300)])(
    'rejects invalid sessionId %j before any proxy or gateway call',
    async (badSessionId) => {
      const prepareProxy = vi.fn(async () => undefined)
      const { gateway, channel, deps } = makeHarness({ prepareProxy })
      try {
        const err = await runDelegatedMuseSessionTask(
          'muse_acc_1',
          badSessionId,
          'Hi',
          new AbortController().signal,
          deps
        ).then(() => undefined, (e: unknown) => e)
        expect(err).toBeInstanceOf(MuseDispatchError)
        expect((err as MuseDispatchError).code).toBe('session_not_found')
        expect(prepareProxy).not.toHaveBeenCalled()
        expect(gateway.connectCalls).toBe(0)
        expect(gateway.requests).toHaveLength(0)
        expect(gateway.streams).toHaveLength(0)
      } finally {
        channel.stop()
        gateway.dispose()
      }
    }
  )

  it('fails closed on an unreadable proxy with zero Muse calls and redacts proxy errors', async () => {
    const unreadable = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw Object.assign(new Error('Unexpected token \'s\', "socks5://a"... is not valid JSON'), {
          name: 'ProxyConfigUnreadableError'
        })
      })
    })
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_ok',
        'Hi',
        new AbortController().signal,
        unreadable.deps
      ).then(() => undefined, (e: unknown) => e)
      expect((err as Error).message).toBe(MUSE_DISPATCH_PROXY_ERROR)
      expect(unreadable.gateway.connectCalls).toBe(0)
      expect(unreadable.gateway.streams).toHaveLength(0)
    } finally {
      unreadable.channel.stop()
      unreadable.gateway.dispose()
    }

    const refusing = makeHarness()
    refusing.gateway.connectError = new Error('connect ECONNREFUSED socks5://alice:SECRET@proxy.local:1080')
    try {
      const err = await runDelegatedMuseSessionTask(
        'muse_acc_1',
        'sess_ok',
        'Hi',
        new AbortController().signal,
        refusing.deps
      ).then(() => undefined, (e: unknown) => e)
      expect((err as Error).message).toContain('ECONNREFUSED')
      expect((err as Error).message).not.toContain('SECRET')
      expect(refusing.gateway.streams).toHaveLength(0)
      expect(refusing.gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      refusing.channel.stop()
      refusing.gateway.dispose()
    }
  })

  it.each([
    ['flat ACK { session_id }', (params: Record<string, unknown>) => ({ session_id: params['session_id'] })],
    [
      'wrapped ACK { ok: true, result: { session_id } }',
      (params: Record<string, unknown>) => ({ ok: true, result: { session_id: params['session_id'] } })
    ]
  ])(
    'BLOCKER 1: fails closed and cancels upstream when a continued-session %s omits message_id (zero history canary)',
    async (_label, makeAck) => {
      vi.useFakeTimers()
      const { gateway, channel, deps } = makeHarness()
      const CANARY = 'CANARY_ACK_NO_MSGID_4b2e'
      gateway.streamAckPayload = makeAck
      gateway.chatHistoryPayload = {
        ok: true,
        result: {
          events: [
            { event: 'message.user', message_id: 'old_u1', occurred_at_ms: Date.now() - 2_000, payload: { display_text: 'old q' } },
            { event: 'message.assistant', message_id: 'old_a1', occurred_at_ms: Date.now() - 1_000, payload: { display_text: `${CANARY} recent` } },
            { event: 'message.assistant', message_id: 'old_a2', occurred_at_ms: Date.now() + 120_000, payload: { display_text: `${CANARY} future` } }
          ]
        }
      }
      try {
        const err = await runDelegatedMuseSessionTask(
          'muse_acc_1',
          'sess_cont_1',
          'Continue the plan',
          new AbortController().signal,
          deps
        ).then((value) => ({ ok: true as const, value }), (e: unknown) => ({ ok: false as const, error: e as Error }))

        expect(err.ok).toBe(false)
        if (!err.ok) expect(err.error.message).toBe(MUSE_ACK_MISSING_MESSAGE_ID)
        expect(JSON.stringify(err)).not.toContain(CANARY)
        // The orphaned upstream run is cancelled for that exact session, and chat.history is never read.
        expect(gateway.callsTo('chat.cancel')).toEqual([
          { method: 'chat.cancel', params: { session_id: 'sess_cont_1' } }
        ])
        expect(gateway.callsTo('chat.history')).toHaveLength(0)
        expect(gateway.callsTo('session.start')).toHaveLength(0)
        expect(gateway.callsTo('egress.approval.decide')).toHaveLength(0)
        // The single-flight slot is released after the failure.
        const retry = runDelegatedMuseSessionTask(
          'muse_acc_1',
          'sess_cont_1',
          'Retry',
          new AbortController().signal,
          deps
        )
        const retryErr = await retry.then(() => undefined, (e: unknown) => e as Error)
        expect(retryErr?.message).toBe(MUSE_ACK_MISSING_MESSAGE_ID)
      } finally {
        channel.stop()
        gateway.dispose()
      }
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('BLOCKER 1: fresh-mode delegation also fails closed and cancels upstream when the ACK omits message_id', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    gateway.streamAckPayload = (params) => ({ session_id: params['session_id'] })
    try {
      const err = await runDelegatedMuseTask('muse_acc_1', 'Hi', new AbortController().signal, deps).then(
        () => undefined,
        (e: unknown) => e as Error
      )
      expect(err?.message).toBe(MUSE_ACK_MISSING_MESSAGE_ID)
      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'muse_fresh_1' } }
      ])
      expect(gateway.callsTo('chat.history')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the continued session upstream when the caller aborts mid-turn (token revocation / stop_run)', async () => {
    vi.useFakeTimers()
    const { gateway, channel, deps } = makeHarness()
    const controller = new AbortController()
    try {
      const pending = runDelegatedMuseSessionTask('muse_acc_1', 'sess_abort', 'Long task', controller.signal, deps)
      await gateway.waitForStreams(1)
      await vi.advanceTimersByTimeAsync(0)

      controller.abort()
      await expect(pending).rejects.toThrow()
      expect(gateway.callsTo('chat.cancel')).toEqual([
        { method: 'chat.cancel', params: { session_id: 'sess_abort' } }
      ])
      expect(gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('listDispatchMuseSessions (#376 continuation picker)', () => {
  it('returns valid conversations from sessions.list and drops malformed ids', async () => {
    const { gateway, channel, deps } = makeHarness()
    gateway.sessionsListPayload = {
      ok: true,
      result: {
        sessions: [
          { id: 'sess_2', title: 'Launch plan', updated_at_ms: 1_800_000_002_000 },
          { id: 'sess_1', title: 'Budget review', updated_at_ms: 1_800_000_001_000 },
          { id: '../bad', title: 'Traversal' },
          { id: '__proto__', title: 'Proto' },
          { id: '', title: 'Empty' }
        ]
      }
    }
    try {
      const sessions = await listDispatchMuseSessions('muse_acc_1', deps)
      expect(sessions).toEqual([
        { sessionId: 'sess_2', title: 'Launch plan', updatedAtMs: 1_800_000_002_000 },
        { sessionId: 'sess_1', title: 'Budget review', updatedAtMs: 1_800_000_001_000 }
      ])
      expect(gateway.callsTo('sessions.list')).toHaveLength(1)
      expect(gateway.callsTo('session.start')).toHaveLength(0)
    } finally {
      channel.stop()
      gateway.dispose()
    }
  })

  it('fails closed on an unreadable proxy or signed-out account with zero sessions.list calls', async () => {
    const unreadable = makeHarness({
      prepareProxy: vi.fn(async () => {
        throw Object.assign(new Error('unreadable'), { name: 'ProxyConfigUnreadableError' })
      })
    })
    try {
      await expect(listDispatchMuseSessions('muse_acc_1', unreadable.deps)).rejects.toThrow(MUSE_DISPATCH_PROXY_ERROR)
      expect(unreadable.gateway.connectCalls).toBe(0)
      expect(unreadable.gateway.callsTo('sessions.list')).toHaveLength(0)
    } finally {
      unreadable.channel.stop()
      unreadable.gateway.dispose()
    }

    const signedOut = makeHarness({ isSignedIn: vi.fn(async () => false) })
    try {
      await expect(listDispatchMuseSessions('muse_acc_1', signedOut.deps)).rejects.toThrow(/not signed in/)
      expect(signedOut.gateway.connectCalls).toBe(0)
      expect(signedOut.gateway.callsTo('sessions.list')).toHaveLength(0)
    } finally {
      signedOut.channel.stop()
      signedOut.gateway.dispose()
    }
  })
})
