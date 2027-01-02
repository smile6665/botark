import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MuseMainEvent } from '@shared/ipc'

interface FakeCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
}

interface AccountBackend {
  actionId: string
  tierName: string
  percentUsed: number
  lazyChunkUrl?: string
  observedActionId?: string
  inviteDelayMs?: number
  rejectAuth?: boolean
  posts: Array<{ actionId: string; headers: Record<string, string> }>
  gets: Array<{ url: string; headers: Record<string, string> }>
}

const h = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  class EventEmitter {
    private readonly map = new Map<string, Set<Listener>>()
    on(event: string, fn: Listener): this {
      let set = this.map.get(event)
      if (!set) this.map.set(event, (set = new Set()))
      set.add(fn)
      return this
    }
    once(event: string, fn: Listener): this {
      const wrap: Listener = (...args) => {
        this.off(event, wrap)
        fn(...args)
      }
      return this.on(event, wrap)
    }
    off(event: string, fn: Listener): this {
      this.map.get(event)?.delete(fn)
      return this
    }
    emit(event: string, ...args: unknown[]): boolean {
      const set = this.map.get(event)
      if (!set?.size) return false
      for (const fn of [...set]) fn(...args)
      return true
    }
  }

  const state = {
    userDataDir: '',
    backends: new Map<string, AccountBackend>()
  }

  class FakeCookieStore extends EventEmitter {
    items: FakeCookie[] = []
    async get(filter?: { name?: string }): Promise<FakeCookie[]> {
      return this.items.filter((c) => !filter?.name || c.name === filter.name).map((c) => ({ ...c }))
    }
    async set(cookie: FakeCookie): Promise<void> {
      const idx = this.items.findIndex(
        (c) => c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path
      )
      if (idx >= 0) this.items[idx] = { ...cookie }
      else this.items.push({ ...cookie })
      this.emit('changed', {}, cookie, 'explicit', false)
    }
    async remove(url: string, name: string): Promise<void> {
      const host = new URL(url).hostname
      const path = new URL(url).pathname || '/'
      const idx = this.items.findIndex(
        (c) => c.name === name && c.domain.replace(/^\./, '') === host && c.path === path
      )
      if (idx < 0) return
      const [removed] = this.items.splice(idx, 1)
      this.emit('changed', {}, removed, 'explicit', true)
    }
  }

  function abortableFetch<T>(signal: AbortSignal | null | undefined, work: () => Promise<T> | T): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'))
      signal?.addEventListener('abort', onAbort, { once: true })
      Promise.resolve()
        .then(work)
        .then(resolve, reject)
        .finally(() => signal?.removeEventListener('abort', onAbort))
    })
  }

  class FakeSession {
    readonly cookies = new FakeCookieStore()
    userAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) BotArk/0.22.0 Chrome/144.0.0.0 Electron/45.7.0 Safari/537.36'
    readonly setUserAgent = vi.fn((ua: string) => { this.userAgent = ua })
    readonly clearStorageData = vi.fn(async () => { this.cookies.items = [] })
    readonly clearCache = vi.fn(async () => undefined)
    readonly setProxy = vi.fn(async () => undefined)
    readonly closeAllConnections = vi.fn(async () => undefined)
    beforeSendHeadersFilter: { urls: string[] } | undefined
    beforeSendHeaders:
      | ((details: { url: string; requestHeaders: Record<string, string> }, cb: (r: { requestHeaders: Record<string, string> }) => void) => void)
      | undefined
    completedFilter: { urls: string[] } | undefined
    completedListener: ((details: { url: string; statusCode: number }) => void) | undefined

    constructor(readonly partition: string) {}

    getUserAgent(): string {
      return this.userAgent
    }

    readonly webRequest = {
      onBeforeSendHeaders: (
        filter: { urls: string[] },
        cb: (details: { url: string; requestHeaders: Record<string, string> }, done: (r: { requestHeaders: Record<string, string> }) => void) => void
      ) => {
        this.beforeSendHeadersFilter = filter
        this.beforeSendHeaders = cb
      },
      onCompleted: (filter: { urls: string[] }, cb: (details: { url: string; statusCode: number }) => void) => {
        this.completedFilter = filter
        this.completedListener = cb
      }
    }

    readonly fetch = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal
      return abortableFetch(signal, async () => {
        let headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((value, key) => { headers[key.toLowerCase()] = value })
        if (this.beforeSendHeaders) {
          const rewritten = await new Promise<Record<string, string>>((resolve) => {
            this.beforeSendHeaders!({ url, requestHeaders: { ...headers } }, (r) => resolve(r.requestHeaders))
          })
          headers = {}
          for (const [k, v] of Object.entries(rewritten)) headers[k.toLowerCase()] = v
        }

        const method = (init?.method ?? 'GET').toUpperCase()
        const cookie = this.cookies.items.find((c) => c.name === 'hatch_sess')
        const backend = cookie ? state.backends.get(cookie.value) : undefined

        // Mirror the live muse.ai edge requirement we verified: missing/mismatched Sec-Fetch headers get 403 Forbidden.
        if (headers['sec-fetch-site'] !== 'same-origin' || headers['sec-fetch-dest'] !== 'empty') {
          return Response.json({ error: 'Forbidden' }, { status: 403 })
        }
        if (method === 'POST' && (headers['sec-fetch-mode'] !== 'cors' || headers['origin'] !== 'https://muse.ai')) {
          return Response.json({ error: 'Forbidden' }, { status: 403 })
        }
        if (/Electron|BotArk/i.test(headers['user-agent'] ?? '')) {
          return Response.json({ error: 'Forbidden' }, { status: 403 })
        }

        if (url === 'https://muse.ai/api/auth/check') {
          if (!backend || backend.rejectAuth) return Response.json({ type: 'hatchAdmissionInvalidated', status: 401 }, { status: 401 })
          return Response.json({ ok: true, viewer_id: `viewer-${cookie!.value}` })
        }
        if (url.endsWith('/api/hatch/vm/wake') || url.endsWith('/api/hatch/lease-vm') || url.endsWith('/api/hatch/token')) {
          if (!backend || backend.rejectAuth) return Response.json({ error: 'Authentication required' }, { status: 401 })
          return Response.json({ error: 'offline test endpoint' }, { status: 400 })
        }

        if (method === 'POST') {
          if (!backend || backend.rejectAuth) return Response.json({ error: 'Authentication required' }, { status: 401 })
          const actionId = headers['next-action'] ?? ''
          backend.posts.push({ actionId, headers })
          const accepted = actionId === backend.actionId || actionId === backend.observedActionId
          if (!accepted || url !== 'https://muse.ai/') {
            return new Response('', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } })
          }
          const body = `0:{"a":"$@1","q":"","i":false}\n1:{"success":true,"subscription":{"tier":{"tierId":"tier_${backend.tierName.replace(/\s+/g, '_')}","name":"${backend.tierName}","tierCode":"HATCH","isPaid":true,"rank":1},"usage":{"state":"METERED","percentUsed":${backend.percentUsed},"resetsAt":1794231590,"quotaStatus":"SUFFICIENT"}}}`
          return new Response(body, { headers: { 'content-type': 'text/x-component' } })
        }

        backend?.gets.push({ url, headers })
        if (url === 'https://muse.ai/api/hatch/invite') {
          if (!backend || backend.rejectAuth) return Response.json({ error: 'Authentication required' }, { status: 401 })
          if (backend.inviteDelayMs) {
            await new Promise((r) => setTimeout(r, backend.inviteDelayMs))
            signal?.throwIfAborted()
          }
          return Response.json({ invite_state: 'ELIGIBLE', uses_remaining: 5 })
        }
        if (url === 'https://muse.ai/' || url === 'https://muse.ai/chat') {
          if (!backend || backend.rejectAuth) {
            return new Response('<!DOCTYPE html><html><body><div aria-label="Muse landing page"></div></body></html>', {
              headers: { 'content-type': 'text/html; charset=utf-8', 'x-matched-path': '/oidc/logged-out' }
            })
          }
          if (backend.lazyChunkUrl) {
            return new Response('<!DOCTYPE html><html data-dpl-id="dpl_Lazy"><body>app shell</body></html>', {
              headers: { 'content-type': 'text/html; charset=utf-8' }
            })
          }
          return new Response(
            `<!DOCTYPE html><html data-dpl-id="dpl_Live"><script src="/_next/static/immutable/chunks/settings-usage.js"></script></html>`,
            { headers: { 'content-type': 'text/html; charset=utf-8' } }
          )
        }
        if (url.startsWith('https://muse.ai/_next/static/immutable/chunks/settings-usage.js')) {
          if (!backend || backend.rejectAuth) return new Response('', { status: 404 })
          return new Response(
            `(0,s.createServerReference)("${backend.actionId}",s.callServer,void 0,s.findSourceMapURL,"fetchSubscriptionAction")`
          )
        }
        if (backend?.lazyChunkUrl && url === backend.lazyChunkUrl && backend.observedActionId) {
          return new Response(
            `(0,s.createServerReference)("${backend.observedActionId}",s.callServer,void 0,s.findSourceMapURL,"fetchSubscriptionAction")`
          )
        }
        return new Response('', { status: 404 })
      })
    })
  }

  const fakeSessions = new Map<string, FakeSession>()
  const getSession = (partition: string): FakeSession => {
    let ses = fakeSessions.get(partition)
    if (!ses) {
      ses = new FakeSession(partition)
      fakeSessions.set(partition, ses)
    }
    return ses
  }

  class FakeWebContents extends EventEmitter {
    destroyed = false
    url = ''
    readonly loadURL = vi.fn(async (url: string) => { this.url = url })
    readonly setWindowOpenHandler = vi.fn()
    readonly setBackgroundThrottling = vi.fn()
    readonly setUserAgent = vi.fn()
    readonly executeJavaScript = vi.fn(async () => ({ ready: false, hook: 'none' }))
    readonly debugger = { isAttached: () => true, attach: vi.fn(), sendCommand: vi.fn(async () => undefined) }
    getURL(): string { return this.url }
    getUserAgent(): string { return '' }
    isDestroyed(): boolean { return this.destroyed }
    reload(): void {}
    reloadIgnoringCache(): void {}
    close(): void { this.destroyed = true; this.emit('destroyed') }
  }

  class FakeBrowserWindow extends EventEmitter {
    static instances: FakeBrowserWindow[] = []
    readonly webContents = new FakeWebContents()
    destroyed = false
    readonly contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly isFocused = vi.fn(() => true)
    constructor(readonly options: { webPreferences?: { partition?: string } } = {}) {
      super()
      FakeBrowserWindow.instances.push(this)
    }
    isDestroyed(): boolean { return this.destroyed }
    loadURL(url: string): Promise<void> { return this.webContents.loadURL(url) }
    close(): void { if (!this.destroyed) { this.destroyed = true; this.emit('closed') } }
    destroy(): void { this.close() }
  }

  class FakeWebContentsView extends EventEmitter {
    readonly webContents = new FakeWebContents()
    readonly setBackgroundColor = vi.fn()
    readonly setBounds = vi.fn()
  }

  return { state, FakeBrowserWindow, FakeWebContentsView, fakeSessions, getSession }
})

vi.mock('electron', () => ({
  app: { getPath: () => h.state.userDataDir },
  BrowserWindow: h.FakeBrowserWindow,
  WebContentsView: h.FakeWebContentsView,
  Notification: { isSupported: () => false },
  session: { fromPartition: (partition: string) => h.getSession(partition) },
  shell: { openExternal: vi.fn() }
}))

vi.mock('./accountProxy', () => ({
  applyProxyToPartition: vi.fn(async () => undefined),
  createProxyAgent: vi.fn(async () => undefined),
  releaseProxyPoolAccount: vi.fn(async () => undefined)
}))

import { partitionForAccount, WebContentsViewManager } from '../webContentsViewManager'
import { MuseSessionManager } from './museSessionManager'

function hatch(value: string): FakeCookie {
  return { name: 'hatch_sess', value, domain: 'muse.ai', path: '/', secure: true }
}

function backend(overrides: Partial<AccountBackend> = {}): AccountBackend {
  return {
    actionId: '1'.repeat(42),
    tierName: 'Muse Free',
    percentUsed: 12,
    posts: [],
    gets: [],
    ...overrides
  }
}

function neverResolvingFetch(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) return
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true })
  })
}

describe('MuseSessionManager quota refresh across isolated partitions', () => {
  let tempDir: string
  let mainWindow: InstanceType<typeof h.FakeBrowserWindow>
  let views: WebContentsViewManager
  let manager: MuseSessionManager

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botark-muse-quota-'))
    h.state.userDataDir = tempDir
    h.state.backends.clear()
    h.fakeSessions.clear()
    h.FakeBrowserWindow.instances = []
    mainWindow = new h.FakeBrowserWindow({ webPreferences: { partition: 'persist:main' } })
    views = new WebContentsViewManager(mainWindow as never)
    manager = new MuseSessionManager(mainWindow as never, views)
  })

  afterEach(() => {
    manager.destroyAll()
    views.destroyAll()
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('fetches rotated Server Action quotas per account with clean browser headers and isolated snapshots/events', async () => {
    const accA = 'acc_quota_a'
    const accB = 'acc_quota_b'
    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    const backendA = backend({ actionId: 'a'.repeat(42), tierName: 'Muse Free', percentUsed: 18 })
    const backendB = backend({ actionId: 'b'.repeat(42), tierName: 'Muse Pro', percentUsed: 64 })
    h.state.backends.set('cookie-secret-a', backendA)
    h.state.backends.set('cookie-secret-b', backendB)
    await sesA.cookies.set(hatch('cookie-secret-a'))
    await sesB.cookies.set(hatch('cookie-secret-b'))

    const events: MuseMainEvent[] = []
    manager.onEvent((event) => events.push(event))

    const [snapA, snapB] = await Promise.all([manager.refreshQuota(accA), manager.refreshQuota(accB)])
    expect(snapA.success).toBe(true)
    expect(snapA.subscription?.tier.name).toBe('Muse Free')
    expect(snapA.subscription?.usage.percentUsed).toBe(18)
    expect(snapB.success).toBe(true)
    expect(snapB.subscription?.tier.name).toBe('Muse Pro')
    expect(snapB.subscription?.usage.percentUsed).toBe(64)

    expect(manager.getQuota(accA)?.subscription?.tier.name).toBe('Muse Free')
    expect(manager.getQuota(accB)?.subscription?.tier.name).toBe('Muse Pro')

    const quotaEvents = events.filter((e): e is Extract<MuseMainEvent, { type: 'quota' }> => e.type === 'quota')
    expect(quotaEvents.find((e) => e.accountId === accA)?.snapshot.subscription?.tier.name).toBe('Muse Free')
    expect(quotaEvents.find((e) => e.accountId === accB)?.snapshot.subscription?.tier.name).toBe('Muse Pro')

    expect(backendA.posts.at(-1)?.actionId).toBe('a'.repeat(42))
    expect(backendB.posts.at(-1)?.actionId).toBe('b'.repeat(42))
    expect(backendA.posts.at(-1)?.headers['sec-fetch-site']).toBe('same-origin')
    expect(backendA.posts.at(-1)?.headers['sec-fetch-mode']).toBe('cors')
    expect(backendA.posts.at(-1)?.headers['origin']).toBe('https://muse.ai')
    expect(backendA.gets.every((g) => !('sec-fetch-mode' in g.headers) || g.headers['sec-fetch-mode'] !== 'cors')).toBe(true)
    expect(JSON.stringify(quotaEvents)).not.toContain('cookie-secret')
  })

  it('surfaces structured signed_out and action_not_found errors without affecting another account or leaking cookies', async () => {
    const accOut = 'acc_quota_out'
    const accOk = 'acc_quota_ok'
    const sesOut = h.getSession(partitionForAccount(accOut))
    const sesOk = h.getSession(partitionForAccount(accOk))
    h.state.backends.set('revoked-secret', backend({ rejectAuth: true }))
    h.state.backends.set('healthy-secret', backend({ tierName: 'Muse Plus', percentUsed: 7 }))
    await sesOut.cookies.set(hatch('revoked-secret'))
    await sesOk.cookies.set(hatch('healthy-secret'))

    const rejected = await manager.refreshQuota(accOut)
    expect(rejected.success).toBe(false)
    expect(rejected.errorCode).toBe('signed_out')
    expect(rejected.errorStatus).toBe(401)
    expect(rejected.error).not.toContain('revoked-secret')

    const ok = await manager.refreshQuota(accOk)
    expect(ok.success).toBe(true)
    expect(ok.subscription?.tier.name).toBe('Muse Plus')

    const sesNoChunks = h.getSession(partitionForAccount('acc_quota_no_chunks'))
    h.state.backends.set('no-chunks-secret', backend({ lazyChunkUrl: 'https://muse.ai/_next/static/immutable/chunks/unloaded.js' }))
    await sesNoChunks.cookies.set(hatch('no-chunks-secret'))
    const missing = await manager.refreshQuota('acc_quota_no_chunks')
    expect(missing.success).toBe(false)
    expect(missing.errorCode).toBe('action_not_found')
    expect(manager.getQuota(accOk)?.subscription?.tier.name).toBe('Muse Plus')
  })

  it('uses only the account partition own observed lazy chunks to discover Settings subscription actions', async () => {
    const accLazy = 'acc_lazy_a'
    const accOther = 'acc_lazy_b'
    const sesLazy = h.getSession(partitionForAccount(accLazy))
    const sesOther = h.getSession(partitionForAccount(accOther))
    const lazyUrl = 'https://muse.ai/_next/static/immutable/chunks/lazy-settings-modal.js'
    const lazyId = 'c'.repeat(42)
    h.state.backends.set('lazy-secret', backend({ lazyChunkUrl: lazyUrl, observedActionId: lazyId, percentUsed: 33 }))
    h.state.backends.set('other-secret', backend({ lazyChunkUrl: 'https://muse.ai/_next/static/immutable/chunks/other-unloaded.js' }))
    await sesLazy.cookies.set(hatch('lazy-secret'))
    await sesOther.cookies.set(hatch('other-secret'))

    await manager.ensure('bot_a', accLazy)
    await manager.ensure('bot_b', accOther)
    expect(sesLazy.completedListener).toBeTypeOf('function')
    sesLazy.completedListener!({ url: lazyUrl, statusCode: 200 })

    const snap = await manager.refreshQuota(accLazy)
    expect(snap.success).toBe(true)
    expect(snap.subscription?.usage.percentUsed).toBe(33)

    const other = await manager.refreshQuota(accOther)
    expect(other.success).toBe(false)
    expect(other.errorCode).toBe('action_not_found')
    expect(h.state.backends.get('other-secret')!.gets.some((g) => g.url === lazyUrl)).toBe(false)
  })

  it('returns subscription data even when the invite endpoint fails', async () => {
    const acc = 'acc_invite_fail'
    const ses = h.getSession(partitionForAccount(acc))
    h.state.backends.set('invite-secret', backend({ percentUsed: 55 }))
    await ses.cookies.set(hatch('invite-secret'))
    const originalFetch = ses.fetch.getMockImplementation()!
    ses.fetch.mockImplementation(((url: string, init?: RequestInit) => {
      if (url === 'https://muse.ai/api/hatch/invite') return Promise.resolve(new Response('boom', { status: 500 }))
      return originalFetch(url, init)
    }) as typeof ses.fetch)

    const snap = await manager.refreshQuota(acc)
    expect(snap.success).toBe(true)
    expect(snap.subscription?.usage.percentUsed).toBe(55)
    expect(snap.inviteUsesRemaining).toBeNull()
  })

  it('publishes subscription quota without waiting on a slow invite endpoint', async () => {
    vi.useFakeTimers()
    try {
      const acc = 'acc_invite_slow'
      const ses = h.getSession(partitionForAccount(acc))
      h.state.backends.set('slow-invite-secret', backend({ percentUsed: 41, inviteDelayMs: 4_000 }))
      await ses.cookies.set(hatch('slow-invite-secret'))

      const pending = manager.refreshQuota(acc)
      for (let i = 0; i < 30; i++) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(850)
      const snap = await pending
      expect(snap.success).toBe(true)
      expect(snap.subscription?.usage.percentUsed).toBe(41)
      expect(snap.inviteUsesRemaining).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a hung quota request instead of wedging future refreshes', async () => {
    vi.useFakeTimers()
    try {
      const acc = 'acc_hung_quota'
      const ses = h.getSession(partitionForAccount(acc))
      const b = backend({ percentUsed: 91 })
      h.state.backends.set('hung-secret', b)
      await ses.cookies.set(hatch('hung-secret'))

      const originalFetch = ses.fetch.getMockImplementation()!
      let hang = true
      ses.fetch.mockImplementation(((url: string, init?: RequestInit) => {
        if (hang && init?.method === 'POST') return neverResolvingFetch(init.signal)
        return originalFetch(url, init)
      }) as typeof ses.fetch)

      const pending = manager.refreshQuota(acc)
      for (let i = 0; i < 20; i++) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(15_100)
      const timedOut = await pending
      expect(timedOut.success).toBe(false)
      expect(timedOut.errorCode).toBe('timeout')

      hang = false
      const recovered = await manager.refreshQuota(acc)
      expect(recovered.success).toBe(true)
      expect(recovered.subscription?.usage.percentUsed).toBe(91)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries cleanly when a proxy update replaces the account generation mid-refresh', async () => {
    const acc = 'acc_rebind_quota'
    const ses = h.getSession(partitionForAccount(acc))
    h.state.backends.set('rebind-secret', backend({ percentUsed: 27 }))
    await ses.cookies.set(hatch('rebind-secret'))
    manager.setBackgroundOnline(acc, true)
    await manager.ensure('bot_rebind', acc)
    await vi.waitFor(() => expect(manager.getQuota(acc)?.success).toBe(true))

    const originalFetch = ses.fetch.getMockImplementation()!
    let blockFirstPost = true
    ses.fetch.mockImplementation(((url: string, init?: RequestInit) => {
      if (blockFirstPost && init?.method === 'POST' && new Headers(init.headers).get('Next-Action') === '1'.repeat(42)) {
        blockFirstPost = false
        return neverResolvingFetch(init.signal)
      }
      return originalFetch(url, init)
    }) as typeof ses.fetch)

    const refresh = manager.refreshQuota(acc)
    await vi.waitFor(() => expect(blockFirstPost).toBe(false))
    const resume = manager.pauseAccountProxy(acc)
    resume()

    const snap = await refresh
    expect(snap.success).toBe(true)
    expect(snap.subscription?.usage.percentUsed).toBe(27)
  })

  it('times out a stalled response body after headers instead of wedging session.quotaRead forever', async () => {
    vi.useFakeTimers()
    try {
      const acc = 'acc_stalled_body'
      const ses = h.getSession(partitionForAccount(acc))
      h.state.backends.set('stalled-secret', backend({ percentUsed: 63 }))
      await ses.cookies.set(hatch('stalled-secret'))

      const originalFetch = ses.fetch.getMockImplementation()!
      let stall = true
      ses.fetch.mockImplementation(((url: string, init?: RequestInit) => {
        if (stall && init?.method === 'POST') {
          return Promise.resolve(
            new Response(new ReadableStream<Uint8Array>({ start() {} }), {
              status: 200,
              headers: { 'content-type': 'text/x-component' }
            })
          )
        }
        return originalFetch(url, init)
      }) as typeof ses.fetch)

      const pending = manager.refreshQuota(acc)
      for (let i = 0; i < 20; i++) await Promise.resolve()
      await vi.advanceTimersByTimeAsync(30_000)
      const timedOut = await pending
      expect(timedOut.success).toBe(false)
      expect(timedOut.errorCode).toBe('timeout')

      stall = false
      const recovered = await manager.refreshQuota(acc)
      expect(recovered.success).toBe(true)
      expect(recovered.subscription?.usage.percentUsed).toBe(63)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears quotaReadChunkHead alongside quotaRead when a proxy update pauses the account', async () => {
    const acc = 'acc_pause_chunk_head'
    const ses = h.getSession(partitionForAccount(acc))
    const lazyUrl = 'https://muse.ai/_next/static/immutable/chunks/pause-settings.js'
    h.state.backends.set('pause-secret', backend({ lazyChunkUrl: lazyUrl, observedActionId: 'd'.repeat(42) }))
    await ses.cookies.set(hatch('pause-secret'))
    await manager.ensure('bot_pause', acc)
    ses.completedListener!({ url: lazyUrl, statusCode: 200 })

    const originalFetch = ses.fetch.getMockImplementation()!
    let blockPost = true
    ses.fetch.mockImplementation(((url: string, init?: RequestInit) => {
      if (blockPost && init?.method === 'POST' && new Headers(init.headers).get('Next-Action') === 'd'.repeat(42)) {
        blockPost = false
        return neverResolvingFetch(init.signal)
      }
      return originalFetch(url, init)
    }) as typeof ses.fetch)

    const pending = manager.refreshQuota(acc)
    await vi.waitFor(() => expect(blockPost).toBe(false))
    const internal = manager as unknown as {
      sessions: Map<string, { quotaRead?: Promise<unknown>; quotaReadChunkHead?: string }>
    }
    expect(internal.sessions.get(acc)?.quotaReadChunkHead).toBe(lazyUrl)

    let resume: (() => void) | undefined
    try {
      resume = manager.pauseAccountProxy(acc)
      expect(internal.sessions.get(acc)?.quotaRead).toBeUndefined()
      expect(internal.sessions.get(acc)?.quotaReadChunkHead).toBeUndefined()
      resume()
      resume = undefined

      const snap = await pending
      expect(snap.success).toBe(true)
    } finally {
      resume?.()
      await pending.catch(() => undefined)
    }
  })
})
