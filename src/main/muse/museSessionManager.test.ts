import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { WebContentsViewManager } from '../webContentsViewManager'
import { MuseSessionManager } from './museSessionManager'
import { MuseChatChannel } from '../muse-native/chat'
import type { MuseNativeGateway, SubscriptionHandle } from '../muse-native/gateway'

const mocks = vi.hoisted(() => ({
  applyProxy: vi.fn(),
  getCookies: vi.fn(),
  removeCookie: vi.fn(),
  fetch: vi.fn(),
  partition: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: vi.fn(),
  Notification: { isSupported: () => false },
  session: { fromPartition: mocks.partition },
  shell: {}
}))
vi.mock('./accountProxy', () => ({
  applyProxyToPartition: mocks.applyProxy,
  createProxyAgent: vi.fn(),
  releaseProxyPoolAccount: vi.fn()
}))
vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:${id}`,
  webViewId: (botId: string, accountId: string) => `${botId}::${accountId}`,
  WebContentsViewManager: vi.fn()
}))
vi.mock('../googleOAuthUaGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../googleOAuthUaGuard')>()),
  installGoogleOAuthHeaderGuard: vi.fn()
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function hatch(value: string) {
  return { name: 'hatch_sess', value, domain: 'muse.ai', path: '/', secure: true }
}

describe('Muse session lifecycle', () => {
  let manager: MuseSessionManager
  let cookies: EventEmitter
  let execute: ReturnType<typeof vi.fn>
  let clearPartition: ReturnType<typeof vi.fn>
  let createView: ReturnType<typeof vi.fn>
  let destroyAccountViews: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.resetAllMocks()
    cookies = Object.assign(new EventEmitter(), { get: mocks.getCookies, remove: mocks.removeCookie })
    mocks.applyProxy.mockResolvedValue(undefined)
    mocks.getCookies.mockResolvedValue([])
    mocks.partition.mockReturnValue({ cookies, fetch: mocks.fetch, getUserAgent: () => 'Chrome/136.0' })
    execute = vi.fn().mockResolvedValue({ ready: true, hook: 'dom' })
    clearPartition = vi.fn().mockResolvedValue(undefined)
    createView = vi.fn(({ botId, accountId }) => ({ viewId: `${botId}::${accountId}` }))
    destroyAccountViews = vi.fn()
    const view = { webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getURL: () => 'https://muse.ai', setWindowOpenHandler: vi.fn(), executeJavaScript: execute
    }) }
    manager = new MuseSessionManager(
      { isDestroyed: () => true } as unknown as BrowserWindow,
      {
        getView: () => view, create: createView, destroy: vi.fn(), destroyAccountViews, clearPartition, setPinned: vi.fn()
      } as unknown as WebContentsViewManager
    )
  })

  afterEach(() => {
    manager.destroyAll()
    vi.unstubAllEnvs()
  })

  it('coalesces account initialization and refuses to recreate state after disposal', async () => {
    const pending = deferred<void>()
    mocks.applyProxy.mockReturnValueOnce(pending.promise)
    const first = manager.ensure('bot', 'account')
    const second = manager.ensure('bot', 'account')
    await vi.waitFor(() => expect(mocks.applyProxy).toHaveBeenCalledOnce())
    const results = Promise.allSettled([first, second])
    manager.destroyAccount('account')
    expect((await results).map((result) => result.status)).toEqual(['rejected', 'rejected'])
    pending.resolve()
    await Promise.resolve()
    expect(manager.getStatus('account')).toBeUndefined()
    expect(mocks.getCookies).not.toHaveBeenCalled()
  })

  it('holds new work during a proxy update and aborts any stale cookie read', async () => {
    const read = deferred<ReturnType<typeof hatch>[]>()
    mocks.getCookies.mockReturnValueOnce(read.promise)
    const ensure = manager.ensure('bot', 'account')
    await vi.waitFor(() => expect(mocks.getCookies).toHaveBeenCalledOnce())
    const outcome = expect(ensure).rejects.toThrow('proxy updated')
    const resume = manager.pauseAccountProxy('account')
    await outcome
    const replacement = manager.ensure('bot', 'account')
    read.resolve([hatch('old')])
    await Promise.resolve()
    expect(mocks.getCookies).toHaveBeenCalledOnce()
    resume()
    await expect(replacement).resolves.toMatchObject({ signedIn: false })
  })

  it('checks the replacement login after a slow 401 without clearing fresh cookies', async () => {
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'hook')
    const response = deferred<Response>()
    let cookie = hatch('old')
    mocks.getCookies.mockImplementation(async () => [cookie])
    mocks.fetch.mockReturnValueOnce(response.promise).mockResolvedValueOnce(new Response('{"ok":true}'))
    const login = manager.openLogin('bot', 'account')
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce())
    cookie = hatch('replacement')
    cookies.emit('changed', {}, cookie, 'explicit', false)
    response.resolve(new Response('', { status: 401 }))
    await expect(login).resolves.toMatchObject({ signedIn: true })
    expect(mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/auth/check'))).toHaveLength(2)
    expect(mocks.removeCookie).not.toHaveBeenCalled()
    expect(cookies.listenerCount('changed')).toBe(0)
  })

  it('waits for partition cleanup before a new session can read its cookies', async () => {
    await manager.ensure('bot', 'account')
    const clear = deferred<void>()
    clearPartition.mockReturnValueOnce(clear.promise)
    const signOut = manager.signOut('account')
    const replacement = manager.ensure('bot', 'account')
    await Promise.resolve()
    expect(mocks.getCookies).toHaveBeenCalledOnce()
    clear.resolve()
    await signOut
    await expect(replacement).resolves.toMatchObject({ signedIn: false })
    expect(mocks.getCookies).toHaveBeenCalledTimes(2)
  })

  it('deduplicates inspector subscriptions and discards a handle that opens after account disposal', async () => {
    await manager.ensure('bot', 'account')
    const opening = deferred<SubscriptionHandle>()
    const client = { gateway: { isReady: () => true, subscribe: vi.fn(() => opening.promise) } }
    const internals = manager as unknown as {
      native: { peek: (accountId: string) => unknown }
      ensureSubscription: (accountId: string, method: string, onEvent: () => Promise<unknown>) => void
    }
    vi.spyOn(internals.native, 'peek').mockReturnValue(client)
    const onEvent = vi.fn().mockResolvedValue(undefined)
    internals.ensureSubscription('account', 'tasks.subscribe', onEvent)
    internals.ensureSubscription('account', 'tasks.subscribe', onEvent)
    expect(client.gateway.subscribe).toHaveBeenCalledOnce()
    manager.destroyAccount('account')
    const cancel = vi.fn()
    opening.resolve({ cancel, ack: Promise.resolve({}), done: Promise.resolve() })
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith('disposed'))
    expect(onEvent).not.toHaveBeenCalled()
  })

  it.each(['pin', 'unpin'] as const)('sends the Muse session.%s body and leaves the follow-up read to the caller', async (op) => {
    const rpc = vi.spyOn(manager, 'rpc').mockResolvedValue({ success: true })
    await manager.mutateSession('account', { op, sessionId: 'older' })
    expect(rpc.mock.calls).toEqual([
      ['account', `session.${op}`, { method: `/api/session/${op}`, session_id: 'older' }]
    ])
  })

  it('reports a rejected pin instead of refreshing an unchanged list as a success', async () => {
    const rpc = vi.spyOn(manager, 'rpc').mockResolvedValue({
      success: false, error: { message: 'Fixture rejected session mutation' }
    })
    await expect(manager.mutateSession('account', { op: 'pin', sessionId: 'older' }))
      .rejects.toThrow('Fixture rejected session mutation')
    expect(rpc).toHaveBeenCalledOnce()
  })

  it('does not publish an older list over a refreshed pin or suppress another account', async () => {
    const pending = deferred<unknown>()
    const sessions = (pinned: boolean) => ({ sessions: [
      { session_id: 'newer', updated_at: 200 },
      { session_id: 'older', updated_at: 100, pinned }
    ] })
    vi.spyOn(manager, 'rpc').mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(sessions(true)).mockResolvedValueOnce(sessions(false))
    const updates: string[] = []
    manager.onEvent((event) => {
      if (event.type === 'sessions') updates.push(`${event.accountId}:${event.sessions[0]?.id}`)
    })
    const stale = manager.listSessions('a')
    await Promise.all([manager.listSessions('a'), manager.listSessions('b')])
    pending.resolve(sessions(false))
    await stale
    expect(updates).toEqual(['a:older', 'b:newer'])
  })

  it('keeps a newly allocated session separate from the selected direct session and rejects explicit DOM sends', async () => {
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'hook')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    await manager.ensure('direct-bot', 'account')
    type Internals = { sessions: Map<string, { botId: string; activeSessionId?: string }> }
    const session = (manager as unknown as Internals).sessions.get('account')!
    session.activeSessionId = 'direct-session'
    const rpc = vi.spyOn(manager, 'rpc').mockResolvedValue({ session_id: 'room-session' })
    await expect(manager.startSession('account')).resolves.toEqual({ sessionId: 'room-session' })
    expect(rpc).toHaveBeenCalledWith('account', 'session.start', {
      method: '/api/session/start',
      params: { origin: 'fresh', lifecycle: 'persistent' }
    })
    expect(session.activeSessionId).toBe('direct-session')
    expect(session.botId).toBe('direct-bot')
    rpc.mockRestore()
    await expect(manager.rpc('account', 'chat.stream', { session_id: 'room-session', items: [] }, 'room-turn-1', 'send'))
      .rejects.toThrow('DOM fallback cannot send to an explicit session')
    expect(execute.mock.calls.some(([script]) => String(script).includes('await window.__bothubMuse.domSendChat'))).toBe(false)
    expect(session.activeSessionId).toBe('direct-session')
  })

  it.each([
    { entry: 'direct', conversationId: 'direct-bot', thread: true },
    { entry: 'room', conversationId: 'room-turn-1', thread: true },
    { entry: 'unscoped', conversationId: undefined, thread: false },
    { entry: 'widget', conversationId: 'direct-bot', thread: true }
  ])('selects the right native subscriptions for a $entry send', async ({ entry, conversationId, thread }) => {
    vi.useFakeTimers()
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'native')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    const subscribe = vi.fn(async (
      method: string, params: Record<string, unknown>, emit: (raw: Record<string, unknown>) => void
    ): Promise<SubscriptionHandle> => {
      const done = deferred<void>()
      if (method === 'chat.stream') {
        emit({ type: 'event', event: 'message.assistant', payload: { message_id: 'bot', display_text: 'reply' } })
      }
      return {
        ack: Promise.resolve(method === 'chat.stream' ? { session_id: params['session_id'], message_id: 'user' } : { ok: true }),
        done: done.promise,
        cancel: () => done.resolve()
      }
    })
    const gateway = Object.assign(new EventEmitter(), {
      isReady: () => true, connect: async () => undefined, request: vi.fn().mockResolvedValue({}), subscribe
    })
    const chat = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
    const internals = manager as unknown as { native: { get: (account: string) => unknown } }
    vi.spyOn(internals.native, 'get').mockReturnValue({ accountId: 'account', nodeId: 'dev', gateway, chat })
    try {
      const send = entry === 'widget'
        ? manager.selectOption('account', {
          conversationId: 'direct-bot', sessionId: 'existing', hostMessageId: 'host', selectedText: 'yes', optionIndex: 0,
          widget: { kind: 'option', widgetId: 'widget', options: ['yes'], buttonStyle: 'dotted_lines', baseVersion: 1 }
        })
        : manager.rpc('account', 'chat.stream', { session_id: 'existing', items: [] }, conversationId, 'send')
      await vi.advanceTimersByTimeAsync(1500)
      await expect(send).resolves.toMatchObject({ text: 'reply' })
      expect(subscribe.mock.calls.map(([method, params]) => [method, params['session_id']])).toEqual([
        ['chat.subscribe', undefined],
        ...(thread ? [['chat.subscribe', 'existing']] : []),
        ['chat.stream', 'existing']
      ])
    } finally {
      chat.stop()
      vi.useRealTimers()
    }
  })

  it('reports a room session from a late user event without a second acceptance or a direct session switch', async () => {
    vi.useFakeTimers()
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'native')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    const subscribe = vi.fn(async (method: string): Promise<SubscriptionHandle> => {
      const done = deferred<void>()
      return {
        ack: Promise.resolve(method === 'chat.stream' ? { message_id: 'user' } : { ok: true }),
        done: done.promise,
        cancel: () => done.resolve()
      }
    })
    const gateway = Object.assign(new EventEmitter(), {
      isReady: () => true, connect: async () => undefined, request: vi.fn().mockResolvedValue({}), subscribe
    })
    const chat = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
    const internals = manager as unknown as {
      native: { get: (account: string) => unknown }
      sessions: Map<string, { activeSessionId?: string; roomSessions: Set<string> }>
    }
    vi.spyOn(internals.native, 'get').mockReturnValue({ accountId: 'account', nodeId: 'dev', gateway, chat })
    const events: Array<{ type: string }> = []
    manager.onEvent((event) => events.push(event))
    try {
      const send = manager.rpc('account', 'chat.stream', { items: [] }, 'room-turn-late', 'send')
      await vi.advanceTimersByTimeAsync(0)
      const session = internals.sessions.get('account')!
      session.activeSessionId = 'direct'
      chat.emit('event', { name: 'message.user', seq: 1, payload: { message_id: 'user', session_id: 'room' } })
      expect(events.filter((e) => e.type === 'sent')).toHaveLength(1)
      expect(events.filter((e) => e.type === 'room-session')).toEqual([{
        type: 'room-session', accountId: 'account', conversationId: 'room-turn-late', sendId: 'send', sessionId: 'room'
      }])
      expect(session.activeSessionId).toBe('direct')
      expect(session.roomSessions.has('room')).toBe(true)
      chat.emit('event', { name: 'message.assistant', seq: 2, payload: {
        message_id: 'a', session_id: 'room', parent_message_id: 'user', display_text: 'reply'
      } })
      await vi.advanceTimersByTimeAsync(1500)
      await expect(send).resolves.toMatchObject({ text: 'reply', session_id: 'room' })
    } finally {
      chat.stop()
      vi.useRealTimers()
    }
  })

  it('does not deliver room or unscoped watcher messages to the direct chat', async () => {
    await manager.ensure('direct-bot', 'account')
    const internals = manager as unknown as {
      sessions: Map<string, { activeSessionId?: string }>
      onChatWatchEvent(accountId: string, event: { name: string; payload: object }): void
    }
    internals.sessions.get('account')!.activeSessionId = 'direct'
    const listener = vi.fn()
    manager.onEvent(listener)
    for (const session_id of ['room', undefined, 'direct']) {
      internals.onChatWatchEvent('account', {
        name: 'message.assistant', payload: { session_id, message_id: 'message', display_text: 'Reply' }
      })
    }
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'stream', conversationId: 'direct-bot', sessionId: 'direct', text: 'Reply'
    }))
  })

  it('reports an interactive turn as busy only for its own session (Dispatch continuable-session guard, #376)', async () => {
    await manager.ensure('direct-bot', 'account')
    const internals = manager as unknown as {
      activeStreams: Map<string, { sessionId?: string; controller: AbortController }>
    }
    expect(manager.hasActiveTurnOnSession('account', 'sess_a')).toBe(false)
    internals.activeStreams.set('account', { sessionId: 'sess_a', controller: new AbortController() })
    expect(manager.hasActiveTurnOnSession('account', 'sess_a')).toBe(true)
    expect(manager.hasActiveTurnOnSession('account', 'sess_b')).toBe(false)
    expect(manager.hasActiveTurnOnSession('other-account', 'sess_a')).toBe(false)
    expect(manager.hasActiveTurnOnSession('account', '')).toBe(false)
    // A brand-new draft (no bound session yet) never collides with an existing conversation.
    internals.activeStreams.set('account', { sessionId: undefined, controller: new AbortController() })
    expect(manager.hasActiveTurnOnSession('account', 'sess_a')).toBe(false)
    internals.activeStreams.delete('account')
  })

  it('marks only parentless proactive watch messages as spontaneous, never native-web-UI replies', async () => {
    await manager.ensure('direct-bot', 'account')
    const internals = manager as unknown as {
      sessions: Map<string, { activeSessionId?: string }>
      onChatWatchEvent(accountId: string, event: { name: string; payload: object }): void
    }
    internals.sessions.get('account')!.activeSessionId = 'direct'
    const listener = vi.fn()
    manager.onEvent(listener)

    internals.onChatWatchEvent('account', {
      name: 'message.assistant', payload: { session_id: 'direct', message_id: 'proactive-1', display_text: 'Scheduled report' }
    })
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'stream', messageId: 'muse_native_proactive-1', spontaneous: true
    }))

    listener.mockClear()
    internals.onChatWatchEvent('account', {
      name: 'message.user', payload: { session_id: 'direct', message_id: 'web-user-1', text: 'Private question' }
    })
    internals.onChatWatchEvent('account', {
      name: 'message.assistant', payload: { session_id: 'direct', message_id: 'web-reply-1', display_text: 'Private answer' }
    })
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'stream', messageId: 'muse_native_web-reply-1'
    }))
    expect(listener.mock.lastCall?.[0]?.spontaneous).toBeUndefined()

    listener.mockClear()
    internals.onChatWatchEvent('account', {
      name: 'message.assistant',
      payload: { session_id: 'direct', message_id: 'threaded-reply', parent_message_id: 'any-user', display_text: 'Threaded answer' }
    })
    expect(listener.mock.lastCall?.[0]?.spontaneous).toBeUndefined()
  })

  it('stops only the matching room send and ignores generic Stop and stale send IDs', async () => {
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'hook')
    await manager.ensure('direct-bot', 'account')
    execute.mockImplementation(async (script: string) => {
      if (script.includes('sendRequest("chat.stream"')) return new Promise<never>(() => undefined)
      return { ready: true, hook: 'sendRequest' }
    })
    const send = manager.rpc('account', 'chat.stream', { session_id: 'room-session' }, 'room-turn-1', 'room-send')
    await vi.waitFor(() => expect(execute.mock.calls.some(([script]) => String(script).includes('sendRequest("chat.stream"'))).toBe(true))
    await manager.cancelChat('account')
    await manager.cancelChat('account', 'direct-session')
    await manager.rpc('account', 'chat.stop_turn', undefined, undefined, 'old-send')
    expect(execute.mock.calls.some(([script]) => String(script).includes('sendRequest("chat.cancel"'))).toBe(false)
    const stopped = expect(send).rejects.toMatchObject({ name: 'AbortError' })
    await manager.rpc('account', 'chat.stop_turn', undefined, undefined, 'room-send')
    await stopped
    await vi.waitFor(() => expect(execute.mock.calls.filter(([script]) =>
      String(script).includes('sendRequest("chat.cancel", {"session_id":"room-session"}')
    )).toHaveLength(1))
  })

  it.each([
    {
      label: 'explicit 401',
      makeResponse: () => new Response('{"ok":false}', { status: 401, headers: { 'Content-Type': 'application/json' } }),
      shouldClear: true
    },
    {
      label: 'signed-out JSON outcome',
      makeResponse: () => Response.json({ ok: true, outcome: 'signed_out' }),
      shouldClear: true
    },
    {
      label: '200 text/html /aymh redirect or WAF interstitial (Electron redirected=false, url="")',
      makeResponse: () => new Response('<!DOCTYPE html><html><body>Log in or create</body></html>', {
        status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }
      }),
      shouldClear: false
    },
    {
      label: '403 forbidden',
      makeResponse: () => Response.json({ error: 'forbidden' }, { status: 403 }),
      shouldClear: false
    }
  ])('handles $label during explicit openLogin (clears cookie: $shouldClear)', async ({ makeResponse, shouldClear }) => {
    const { BrowserWindow } = await import('electron')
    const fakeWin = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => 'https://muse.ai/aymh',
        setWindowOpenHandler: vi.fn(),
        loadURL: vi.fn().mockResolvedValue(undefined)
      }),
      isDestroyed: () => false,
      loadURL: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      destroy: vi.fn()
    })
    vi.mocked(BrowserWindow).mockImplementation(function () { return fakeWin as never })
    mocks.removeCookie.mockResolvedValue(undefined)
    mocks.getCookies.mockImplementation(async () => [hatch('stale')])
    mocks.fetch.mockImplementation(async () => makeResponse())

    await expect(manager.openLogin('bot', 'account')).resolves.toMatchObject({ signedIn: false })
    if (shouldClear) expect(mocks.removeCookie).toHaveBeenCalledWith('https://muse.ai/', 'hatch_sess')
    else expect(mocks.removeCookie).not.toHaveBeenCalled()
    expect(destroyAccountViews).toHaveBeenCalledWith('account')
  })

  it('never materializes a competing view or verifies/clears a transitional cookie during an active login', async () => {
    const { BrowserWindow } = await import('electron')
    const fakeWin = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => 'https://muse.ai/aymh',
        setWindowOpenHandler: vi.fn(),
        loadURL: vi.fn().mockResolvedValue(undefined)
      }),
      isDestroyed: () => false,
      loadURL: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      destroy: vi.fn()
    })
    vi.mocked(BrowserWindow).mockImplementation(function () { return fakeWin as never })
    await manager.openLogin('bot', 'account')

    mocks.getCookies.mockResolvedValue([hatch('transitional-otp-cookie')])
    mocks.fetch.mockResolvedValue(new Response('', { status: 401 }))
    const status = await manager.ensure('bot', 'account', { show: true })
    expect(status.signedIn).toBe(false)
    expect(manager.getStatus('account')).toBeUndefined()
    expect(createView).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.removeCookie).not.toHaveBeenCalled()
  })

  it('applies ranged delta.text_replace offsets in passive chat watch (#255 review)', async () => {
    await manager.ensure('direct-bot', 'account')
    const internals = manager as unknown as {
      sessions: Map<string, { activeSessionId?: string }>
      onChatWatchEvent(accountId: string, event: { name: string; payload: object }): void
    }
    internals.sessions.get('account')!.activeSessionId = 'direct'
    const listener = vi.fn()
    manager.onEvent(listener)

    internals.onChatWatchEvent('account', {
      name: 'delta.text_append', payload: { session_id: 'direct', message_id: 'web-r1', user_message_id: 'u1', text: 'Hello world' }
    })
    internals.onChatWatchEvent('account', {
      name: 'delta.text_replace', payload: { session_id: 'direct', message_id: 'web-r1', user_message_id: 'u1', start: 6, end: 11, text: 'Muse' }
    })
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'stream', messageId: 'muse_native_web-r1', text: 'Hello Muse'
    }))
  })

  it('applies display_text snapshots from passive text_append frames that omit payload.text', async () => {
    await manager.ensure('direct-bot', 'account')
    const internals = manager as unknown as {
      sessions: Map<string, { activeSessionId?: string }>
      onChatWatchEvent(accountId: string, event: { name: string; payload: object }): void
    }
    internals.sessions.get('account')!.activeSessionId = 'direct'
    const listener = vi.fn()
    manager.onEvent(listener)

    internals.onChatWatchEvent('account', {
      name: 'delta.text_append', payload: { session_id: 'direct', message_id: 'web-snap', user_message_id: 'u1', display_text: 'Hel' }
    })
    internals.onChatWatchEvent('account', {
      name: 'delta.text_append', payload: { session_id: 'direct', message_id: 'web-snap', user_message_id: 'u1', display_text: 'Hello' }
    })
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'stream', messageId: 'muse_native_web-snap', text: 'Hello', done: false
    }))
  })

  it('sends a stable UUID node_id instead of accountId on the hook fallback (#255 review)', async () => {
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'hook')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    execute.mockResolvedValue({ ready: true, hook: 'sendRequest' })
    await manager.ensure('direct-bot', 'account')
    execute.mockImplementation(async (script: string) => {
      if (script.includes('"chat.stream"')) {
        return { message_id: 'u1', session_id: 'sess_hook' }
      }
      if (script.includes('"chat.history"')) {
        return { events: [
          { event: 'message.user', message_id: 'u1', occurred_at_ms: Date.now(), payload: { display_text: 'hi' } },
          { event: 'message.assistant', message_id: 'a1', user_message_id: 'u1', occurred_at_ms: Date.now(), display_text: 'done', payload: { status: 'completed' } }
        ] }
      }
      return { ready: true, hook: 'sendRequest' }
    })

    await manager.rpc('account', 'chat.stream', { items: [{ type: 'text', text: 'hi' }] }, 'direct-bot', 'send-1')
    const rpcScript = execute.mock.calls.map(([s]) => String(s)).find((s) => s.includes('"chat.stream"')) ?? ''
    expect(rpcScript).not.toContain('"node_id":"account"')
    expect(rpcScript).toMatch(/"node_id":"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/i)
  })

  it('does not publish or return an older list over a newer title update', async () => {
    const pending = deferred<unknown>()
    const sessions = (title: string) => ({ sessions: [
      { session_id: 's1', title, updated_at: 200 }
    ] })
    vi.spyOn(manager, 'rpc').mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(sessions('Weather'))
    const updates: string[] = []
    manager.onEvent((event) => {
      if (event.type === 'sessions') updates.push(`${event.accountId}:${event.sessions[0]?.title}`)
    })
    const stale = manager.listSessions('a')
    await expect(manager.listSessions('a')).resolves.toMatchObject([{ id: 's1', title: 'Weather' }])
    pending.resolve(sessions('Untitled session'))
    await expect(stale).resolves.toMatchObject([{ id: 's1', title: 'Weather' }])
    expect(updates).toEqual(['a:Weather'])
  })

  it('tracks title retries per session, recovers from missing/failed fetches, and avoids cancelling sibling sessions', async () => {
    vi.useFakeTimers()
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'native')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    const sessionListResponses: Array<() => Promise<unknown>> = []
    const sessionListCalls = () => request.mock.calls.filter(([method]) => method === 'sessions.list')
    const request = vi.fn(async (method: string) => {
      if (method === 'sessions.list') {
        const next = sessionListResponses.shift()
        return next ? next() : { sessions: [] }
      }
      return {}
    })
    const subscribe = vi.fn(async (
      method: string, params: Record<string, unknown>, emit: (raw: Record<string, unknown>) => void
    ): Promise<SubscriptionHandle> => {
      const done = deferred<void>()
      if (method === 'chat.stream') {
        emit({ type: 'event', event: 'message.assistant', payload: { message_id: 'bot', display_text: 'ok' } })
      }
      return {
        ack: Promise.resolve(method === 'chat.stream' ? { session_id: params['session_id'], message_id: 'user' } : { ok: true }),
        done: done.promise,
        cancel: () => done.resolve()
      }
    })
    const gateway = Object.assign(new EventEmitter(), {
      isReady: () => true, connect: async () => undefined, request, subscribe
    })
    const chat = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
    type Internals = {
      sessions: Map<string, { status: { signedIn: boolean }; chatSessions?: Array<{ id: string; title: string; pinned: boolean; archived: boolean; updatedAtMs: number | null; createdAtMs: number | null; preview: string | null }> }>
      native: { get: (account: string) => unknown; peek: (account: string) => unknown }
    }
    const internals = manager as unknown as Internals
    const client = { accountId: 'account', nodeId: 'dev', gateway, chat }
    vi.spyOn(internals.native, 'get').mockReturnValue(client)
    vi.spyOn(internals.native, 'peek').mockReturnValue(client)
    await manager.ensure('direct-bot', 'account')
    internals.sessions.get('account')!.status.signedIn = true

    const emitted: Array<Array<{ id: string; title: string }>> = []
    manager.onEvent((event) => {
      if (event.type === 'sessions') emitted.push(event.sessions.map((s) => ({ id: s.id, title: s.title })))
    })

    // 1. Missing session + transient error still retry within budget and recover
    sessionListResponses.push(
      async () => ({ sessions: [] }),
      async () => { throw new Error('network blip') },
      async () => ({ sessions: [{ session_id: 's-missing', title: 'Recovered title', updated_at: 300 }] })
    )
    try {
      const sendMissing = manager.rpc('account', 'chat.stream', { session_id: 's-missing', items: [] }, 'direct-bot', 'send-m')
      await vi.advanceTimersByTimeAsync(1500)
      await sendMissing
      expect(sessionListCalls()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(sessionListCalls()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(5000)
      expect(sessionListCalls()).toHaveLength(3)
      expect(emitted.at(-1)).toEqual([{ id: 's-missing', title: 'Recovered title' }])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(3)

      // 2. Switching from session A to session B preserves A's independent retry timer
      request.mockClear()
      sessionListResponses.push(
        async () => ({ sessions: [{ session_id: 'a', title: 'Untitled session' }, { session_id: 'b', title: 'Untitled session' }] }),
        async () => ({ sessions: [{ session_id: 'a', title: 'Untitled session' }, { session_id: 'b', title: 'Untitled session' }] }),
        async () => ({ sessions: [{ session_id: 'a', title: 'Title A' }, { session_id: 'b', title: 'Untitled session' }] }),
        async () => ({ sessions: [{ session_id: 'a', title: 'Title A' }, { session_id: 'b', title: 'Title B' }] })
      )

      const sendA = manager.rpc('account', 'chat.stream', { session_id: 'a', items: [] }, 'direct-bot', 'send-a')
      await vi.advanceTimersByTimeAsync(1500)
      await sendA
      // Call 1: A finished (t=1500), A retries at t=3500
      expect(sessionListCalls()).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(500)
      // At t=2000 B starts (acceptTurn triggers Call 2 since B is already known untitled);
      // B finishes at t=3500 (Call 3, coalesced with A's due retry at t=3500)
      const sendB = manager.rpc('account', 'chat.stream', { session_id: 'b', items: [] }, 'direct-bot', 'send-b')
      await vi.advanceTimersByTimeAsync(1500)
      await sendB
      expect(sessionListCalls()).toHaveLength(3)
      expect(emitted.at(-1)).toEqual([
        { id: 'a', title: 'Title A' },
        { id: 'b', title: 'Untitled session' }
      ])

      // B's own retry fires at t=5500 (+2000ms after B finished) and completes
      await vi.advanceTimersByTimeAsync(2000)
      expect(sessionListCalls()).toHaveLength(4)
      expect(emitted.at(-1)).toEqual([
        { id: 'a', title: 'Title A' },
        { id: 'b', title: 'Title B' }
      ])
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(4)
    } finally {
      chat.stop()
      vi.useRealTimers()
    }
  })

  it('refreshes titled direct sessions once, skips room turns, cancels on destroy, and never materializes a DOM view on sign-out or disconnect', async () => {
    vi.useFakeTimers()
    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'native')
    mocks.getCookies.mockResolvedValue([hatch('signed-in')])
    let gatewayReady = true
    let sessionListPayload: unknown = { sessions: [{ session_id: 'titled', title: 'Existing chat', updated_at: 200 }] }
    const sessionListCalls = () => request.mock.calls.filter(([method]) => method === 'sessions.list')
    const request = vi.fn(async (method: string) => (method === 'sessions.list' ? sessionListPayload : {}))
    const subscribe = vi.fn(async (
      method: string, params: Record<string, unknown>, emit: (raw: Record<string, unknown>) => void
    ): Promise<SubscriptionHandle> => {
      const done = deferred<void>()
      if (method === 'chat.stream') {
        emit({ type: 'event', event: 'message.assistant', payload: { message_id: 'bot', display_text: 'ok' } })
      }
      return {
        ack: Promise.resolve(method === 'chat.stream' ? { session_id: params['session_id'], message_id: 'user' } : { ok: true }),
        done: done.promise,
        cancel: () => done.resolve()
      }
    })
    const gateway = Object.assign(new EventEmitter(), {
      isReady: () => gatewayReady, connect: async () => undefined, request, subscribe
    })
    const chat = new MuseChatChannel(gateway as unknown as MuseNativeGateway)
    const setPinned = vi.fn()
    const viewlessManager = new MuseSessionManager(
      { isDestroyed: () => true } as unknown as BrowserWindow,
      {
        getView: () => undefined, create: createView, destroy: vi.fn(), destroyAccountViews, clearPartition, setPinned
      } as unknown as WebContentsViewManager
    )
    type Internals = {
      sessions: Map<string, { status: { signedIn: boolean; hook: string }; chatSessions?: Array<{ id: string; title: string; pinned: boolean; archived: boolean; updatedAtMs: number | null; createdAtMs: number | null; preview: string | null }> }>
      native: { get: (account: string) => unknown; peek: (account: string) => unknown }
    }
    const internals = viewlessManager as unknown as Internals
    const client = { accountId: 'account', nodeId: 'dev', gateway, chat }
    vi.spyOn(internals.native, 'get').mockReturnValue(client)
    vi.spyOn(internals.native, 'peek').mockReturnValue(client)
    await viewlessManager.ensure('direct-bot', 'account')
    internals.sessions.get('account')!.status.signedIn = true
    internals.sessions.get('account')!.chatSessions = [
      { id: 'titled', title: 'Existing chat', pinned: false, archived: false, updatedAtMs: 100, createdAtMs: 100, preview: null }
    ]

    try {
      // Titled session refreshes once on completion with zero retries
      const send = viewlessManager.rpc('account', 'chat.stream', { session_id: 'titled', items: [] }, 'direct-bot', 'send-1')
      await vi.advanceTimersByTimeAsync(1500)
      await send
      expect(sessionListCalls()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(1)

      // Room turn does not trigger sessions.list
      const roomSend = viewlessManager.rpc('account', 'chat.stream', { session_id: 'room-s', items: [] }, 'room-turn-1', 'send-r')
      await vi.advanceTimersByTimeAsync(1500)
      await roomSend
      expect(sessionListCalls()).toHaveLength(1)

      // Natural sign-out skips background refresh without creating/pinning a DOM view
      internals.sessions.get('account')!.status.signedIn = false
      const signedOutSend = viewlessManager.rpc('account', 'chat.stream', { session_id: 'new-sess', items: [] }, 'direct-bot', 'send-so')
      await vi.advanceTimersByTimeAsync(1500)
      await signedOutSend
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(1)
      expect(createView).not.toHaveBeenCalled()
      expect(setPinned).not.toHaveBeenCalled()

      // Native disconnect with no existing view skips background refresh without creating/pinning a DOM view
      internals.sessions.get('account')!.status.signedIn = true
      internals.sessions.get('account')!.status.hook = 'dom'
      request.mockClear()
      const disconnectSend = viewlessManager.rpc('account', 'chat.stream', { session_id: 'new-sess', items: [] }, 'direct-bot', 'send-dc')
      await vi.advanceTimersByTimeAsync(0)
      gatewayReady = false
      await vi.advanceTimersByTimeAsync(1500)
      await disconnectSend
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(0)
      expect(createView).not.toHaveBeenCalled()
      expect(setPinned).not.toHaveBeenCalled()

      // Destroy cancels pending retry timers
      gatewayReady = true
      sessionListPayload = { sessions: [{ session_id: 'new-sess', title: 'Untitled session', updated_at: 100 }] }
      const cancelSend = viewlessManager.rpc('account', 'chat.stream', { session_id: 'new-sess', items: [] }, 'direct-bot', 'send-c')
      await vi.advanceTimersByTimeAsync(1500)
      await cancelSend
      const callsBeforeDestroy = sessionListCalls().length
      viewlessManager.destroyAccount('account')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sessionListCalls()).toHaveLength(callsBeforeDestroy)
    } finally {
      viewlessManager.destroyAll()
      chat.stop()
      vi.useRealTimers()
    }
  })
})
