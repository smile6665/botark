import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MuseMainEvent } from '@shared/ipc'

const WINDOWS_ELECTRON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) BotArk/0.21.0 Chrome/142.0.0.0 Electron/45.4.1 Safari/537.36'

interface FakeCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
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
    applyProxy: vi.fn<(accountId: string) => Promise<void>>(async () => undefined),
    releaseProxy: vi.fn<(accountId: string) => Promise<void>>(async () => undefined)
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

  class FakeSession {
    readonly cookies = new FakeCookieStore()
    userAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) BotArk/0.21.0 Chrome/142.0.0.0 Electron/45.4.1 Safari/537.36'
    readonly setUserAgent = vi.fn((ua: string) => { this.userAgent = ua })
    readonly clearStorageData = vi.fn(async () => { this.cookies.items = [] })
    readonly clearCache = vi.fn(async () => undefined)
    readonly setProxy = vi.fn(async () => undefined)
    readonly closeAllConnections = vi.fn(async () => undefined)
    readonly registeredPreloads: Array<{ id?: string; filePath: string }> = []
    beforeSendHeadersFilter: { urls: string[] } | undefined
    beforeSendHeaders: ((details: { url: string; requestHeaders: Record<string, string> }, cb: (r: { requestHeaders: Record<string, string> }) => void) => void) | undefined
    viewerByCookie: Record<string, string> = {}
    revokedCookies = new Set<string>()
    readonly fetchCalls: Array<{ url: string; init?: RequestInit }> = []

    constructor(readonly partition: string) {}

    getUserAgent(): string {
      return this.userAgent
    }

    getStoragePath(): string {
      return `${state.userDataDir}/Partitions/${this.partition.replace(/^persist:/, '')}`
    }

    registerPreloadScript(script: { id?: string; filePath: string }): string {
      this.registeredPreloads.push(script)
      return script.id ?? 'preload'
    }

    getPreloadScripts(): Array<{ id?: string; filePath: string }> {
      return [...this.registeredPreloads]
    }

    readonly webRequest = {
      onBeforeSendHeaders: (
        filter: { urls: string[] },
        cb: (details: { url: string; requestHeaders: Record<string, string> }, done: (r: { requestHeaders: Record<string, string> }) => void) => void
      ) => {
        this.beforeSendHeadersFilter = filter
        this.beforeSendHeaders = cb
      }
    }

    readonly fetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      this.fetchCalls.push({ url, init })
      const current = this.cookies.items.find((c) => c.name === 'hatch_sess')
      if (url.endsWith('/api/auth/check')) {
        if (!current || this.revokedCookies.has(current.value)) {
          return new Response(JSON.stringify({ ok: false }), { status: 401 })
        }
        return Response.json({
          ok: true,
          outcome: 'validated',
          viewer_id: this.viewerByCookie[current.value] ?? `viewer-${current.value}`
        })
      }
      if (url.endsWith('/api/hatch/vm/wake')) {
        return Response.json({ status: 'wake_requested' })
      }
      return Response.json({ error: 'offline test endpoint' }, { status: 400 })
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
    userAgent: string
    readonly loadURL = vi.fn(async (url: string) => { this.url = url })
    readonly setWindowOpenHandler = vi.fn()
    readonly setBackgroundThrottling = vi.fn()
    readonly setUserAgent = vi.fn((ua: string) => { this.userAgent = ua })
    readonly executeJavaScript = vi.fn(async () => ({ ready: false, hook: 'none' }))
    readonly debugger = {
      isAttached: () => true,
      attach: vi.fn(),
      sendCommand: vi.fn(async () => undefined)
    }

    constructor(readonly session: FakeSession) {
      super()
      this.userAgent = session.getUserAgent()
    }

    getURL(): string {
      return this.url
    }

    getUserAgent(): string {
      return this.userAgent
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    reload(): void {
      /* noop */
    }

    reloadIgnoringCache(): void {
      /* noop */
    }

    close(): void {
      this.destroyed = true
      this.emit('destroyed')
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    static instances: FakeBrowserWindow[] = []
    readonly webContents: FakeWebContents
    destroyed = false
    readonly contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly isFocused = vi.fn(() => true)

    constructor(readonly options: { webPreferences?: { partition?: string } } = {}) {
      super()
      const partition = options.webPreferences?.partition ?? ''
      this.webContents = new FakeWebContents(getSession(partition))
      FakeBrowserWindow.instances.push(this)
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    loadURL(url: string): Promise<void> {
      return this.webContents.loadURL(url)
    }

    close(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.webContents.destroyed = true
      this.emit('closed')
    }

    destroy(): void {
      this.close()
    }
  }

  class FakeWebContentsView extends EventEmitter {
    readonly webContents: FakeWebContents
    readonly setBackgroundColor = vi.fn()
    readonly setBounds = vi.fn()

    constructor(options: { webPreferences?: { partition?: string } } = {}) {
      super()
      this.webContents = new FakeWebContents(getSession(options.webPreferences?.partition ?? ''))
    }
  }

  return {
    state,
    FakeSession,
    FakeBrowserWindow,
    FakeWebContentsView,
    fakeSessions,
    getSession
  }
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
  applyProxyToPartition: (accountId: string) => h.state.applyProxy(accountId),
  createProxyAgent: vi.fn(async () => undefined),
  releaseProxyPoolAccount: (accountId: string) => h.state.releaseProxy(accountId)
}))

import { partitionForAccount, WebContentsViewManager, webViewId } from '../webContentsViewManager'
import { nodeIdFor } from '../muse-native'
import { MuseSessionManager } from './museSessionManager'

function hatch(value: string): FakeCookie {
  return { name: 'hatch_sess', value, domain: 'muse.ai', path: '/', secure: true }
}

describe('Muse multi-account isolation', () => {
  let tempDir: string
  let mainWindow: InstanceType<typeof h.FakeBrowserWindow>
  let views: WebContentsViewManager
  let manager: MuseSessionManager

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botark-muse-multi-'))
    h.state.userDataDir = tempDir
    h.state.applyProxy = vi.fn(async () => undefined)
    h.state.releaseProxy = vi.fn(async () => undefined)
    h.fakeSessions.clear()
    h.FakeBrowserWindow.instances = []
    mainWindow = new h.FakeBrowserWindow({ webPreferences: { partition: 'persist:main' } })
    views = new WebContentsViewManager(mainWindow as never)
    manager = new MuseSessionManager(mainWindow as never, views)
  })

  afterEach(() => {
    manager.destroyAll()
    views.destroyAll()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('assigns distinct partitions, device ids, and native client slots to two Muse accounts', async () => {
    const accA = 'acc_alpha'
    const accB = 'acc_beta'
    expect(partitionForAccount(accA)).toBe('persist:bothub-account-acc_alpha')
    expect(partitionForAccount(accB)).toBe('persist:bothub-account-acc_beta')
    expect(partitionForAccount(accA)).not.toBe(partitionForAccount(accB))
    expect(partitionForAccount('user@example.com')).toMatch(/^persist:bothub-account-v2\.[0-9a-f]{64}$/)

    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    expect(sesA).not.toBe(sesB)

    await sesA.cookies.set(hatch('token-a'))
    await sesB.cookies.set(hatch('token-b'))

    // Connect-on-demand: keep both online so the gateways come up without a user action.
    manager.setBackgroundOnline(accA, true)
    manager.setBackgroundOnline(accB, true)
    const stA = await manager.ensure('bot_a', accA)
    const stB = await manager.ensure('bot_b', accB)
    expect(stA.signedIn).toBe(true)
    expect(stB.signedIn).toBe(true)

    const internals = manager as unknown as {
      native: { peek: (id: string) => { accountId: string; nodeId: string; gateway: object } | undefined }
    }
    const clientA = internals.native.peek(accA)!
    const clientB = internals.native.peek(accB)!
    expect(clientA).not.toBe(clientB)
    expect(clientA.gateway).not.toBe(clientB.gateway)
    expect(clientA.nodeId).not.toBe(clientB.nodeId)

    const persisted = JSON.parse(readFileSync(join(tempDir, 'muse-native-devices.json'), 'utf8')) as Record<string, string>
    expect(persisted[accA]).toBe(clientA.nodeId)
    expect(persisted[accB]).toBe(clientB.nodeId)
  })

  it('logging in account B never mutates account A partition, cookies, views, or native client', async () => {
    const accA = 'acc_first'
    const accB = 'acc_second'
    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    await sesA.cookies.set(hatch('alpha-session'))
    await manager.ensure('bot_a', accA)

    vi.stubEnv('BOTHUB_MUSE_TRANSPORT', 'hook')
    await manager.ensure('bot_a', accA)
    const viewA = views.getView(webViewId('bot_a', accA))
    expect(viewA).toBeDefined()

    const internals = manager as unknown as {
      native: { peek: (id: string) => unknown }
    }
    const nativeBefore = internals.native.peek(accA)
    const cookiesABefore = await sesA.cookies.get({ name: 'hatch_sess' })

    const loginPromise = manager.openLogin('bot_b', accB)
    await vi.waitFor(() => {
      expect(h.FakeBrowserWindow.instances.some(
        (w) => w !== mainWindow && w.options.webPreferences?.partition === partitionForAccount(accB)
      )).toBe(true)
    })
    const loginWinB = h.FakeBrowserWindow.instances.find(
      (w) => w !== mainWindow && w.options.webPreferences?.partition === partitionForAccount(accB)
    )!
    expect(loginWinB.options.webPreferences?.partition).not.toBe(partitionForAccount(accA))

    await sesB.cookies.set(hatch('beta-session'))
    await vi.waitFor(() => expect(manager.getStatus(accB)?.signedIn).toBe(true))
    await loginPromise

    expect(await sesA.cookies.get({ name: 'hatch_sess' })).toEqual(cookiesABefore)
    expect(views.getView(webViewId('bot_a', accA))).toBe(viewA)
    expect(internals.native.peek(accA)).toBe(nativeBefore)
    expect(manager.getStatus(accA)?.signedIn).toBe(true)
    expect(await sesB.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('beta-session')])
    expect(sesA.clearStorageData).not.toHaveBeenCalled()
    expect(sesA.clearCache).not.toHaveBeenCalled()
  })

  it('closes any existing WebSessionPane view on account B before its login window opens, without touching account A', async () => {
    const accA = 'acc_pane_a'
    const accB = 'acc_pane_b'
    const sesA = h.getSession(partitionForAccount(accA))
    await sesA.cookies.set(hatch('pane-a'))

    await manager.ensure('muse', accA)
    await manager.ensure('muse', accB)
    views.create({ botId: 'bot_pane_a', accountId: accA, url: 'https://muse.ai' })
    views.attach(webViewId('bot_pane_a', accA), { x: 0, y: 0, width: 800, height: 600 })
    views.create({ botId: 'bot_pane_b', accountId: accB, url: 'https://muse.ai' })
    expect(views.getView(webViewId('bot_pane_b', accB))).toBeDefined()

    await manager.openLogin('bot_pane_b', accB)
    expect(views.getView(webViewId('bot_pane_b', accB))).toBeUndefined()
    expect(views.getView(webViewId('bot_pane_a', accA))).toBeDefined()
    expect(await sesA.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('pane-a')])
  })

  it('cancelLogin, signOut, and rejected-cookie cleanup on account B leave account A intact', async () => {
    const accA = 'acc_keep'
    const accB = 'acc_clear'
    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    await sesA.cookies.set(hatch('keep-session'))
    await sesB.cookies.set(hatch('revoked-session'))
    sesB.revokedCookies.add('revoked-session')

    await manager.ensure('bot_a', accA)
    const login = manager.openLogin('bot_b', accB)
    await vi.waitFor(() => expect(sesB.fetch).toHaveBeenCalled())
    await vi.waitFor(() => expect(sesB.cookies.items).toHaveLength(0))
    await login

    expect(await sesA.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('keep-session')])

    await manager.cancelLogin(accB)
    expect(sesB.clearStorageData).toHaveBeenCalledOnce()
    expect(sesA.clearStorageData).not.toHaveBeenCalled()
    expect(await sesA.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('keep-session')])

    await sesB.cookies.set(hatch('temp-session'))
    await manager.signOut(accB)
    expect(await sesB.cookies.get({ name: 'hatch_sess' })).toEqual([])
    expect(await sesA.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('keep-session')])
    expect(manager.getStatus(accA)?.signedIn).toBe(true)
  })

  it('marks only account A signed-out and clears its cookie after consecutive confirmed 401s without touching account B', async () => {
    const accA = 'acc_revoked'
    const accB = 'acc_healthy'
    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    await sesA.cookies.set(hatch('revoked-a'))
    await sesB.cookies.set(hatch('healthy-b'))

    const events: MuseMainEvent[] = []
    manager.onEvent((e) => events.push(e))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    sesA.revokedCookies.add('revoked-a')
    sesA.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      sesA.fetchCalls.push({ url, init })
      if (url.endsWith('/api/auth/check')) {
        return Response.json({ ok: false }, { status: 401, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/api/hatch/')) return Response.json({ error: 'unauthorized' }, { status: 401 })
      return Response.json({ ok: true })
    })

    const stA = await manager.ensure('bot_a', accA)
    expect(stA.signedIn).toBe(false)
    expect(stA.ready).toBe(false)
    expect(stA.phase).toBe('signed-out')
    expect(sesA.fetchCalls.filter((c) => c.url.endsWith('/api/auth/check'))).toHaveLength(2)
    await vi.waitFor(() => expect(sesA.cookies.items).toHaveLength(0))

    const internals = manager as unknown as { native: { peek: (id: string) => unknown } }
    expect(internals.native.peek(accA)).toBeUndefined()

    const stB = await manager.ensure('bot_b', accB)
    expect(stB.signedIn).toBe(true)
    expect(await sesB.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('healthy-b')])
    expect(events.every((e) => e.type !== 'login' || e.accountId !== accB || e.signedIn)).toBe(true)
    warn.mockRestore()
  })

  it('keeps hatch_sess and stays online through transient 200 HTML challenges and single 401s on startup ensure', async () => {
    const acc = 'acc_startup_challenge'
    const ses = h.getSession(partitionForAccount(acc))
    await ses.cookies.set(hatch('healthy-cookie'))

    const events: MuseMainEvent[] = []
    manager.onEvent((e) => events.push(e))

    let authChecks = 0
    ses.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      ses.fetchCalls.push({ url, init })
      if (url.endsWith('/api/auth/check')) {
        authChecks++
        if (authChecks === 1) {
          return new Response('<!DOCTYPE html><html><body>Just a moment...</body></html>', {
            status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }
          })
        }
        if (authChecks === 2) return Response.json({ ok: false }, { status: 401 })
        return Response.json({ ok: true, outcome: 'validated', viewer_id: 'viewer-healthy' })
      }
      if (url.endsWith('/api/hatch/vm/wake')) return Response.json({ status: 'wake_requested' })
      return Response.json({ error: 'offline' }, { status: 400 })
    })

    const first = await manager.ensure('bot_startup', acc)
    expect(first.signedIn).toBe(true)
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('healthy-cookie')])
    expect(events.some((e) => e.type === 'login' && !e.signedIn)).toBe(false)

    const internals = manager as unknown as { sessions: Map<string, { authChecked?: boolean }> }
    internals.sessions.get(acc)!.authChecked = false
    const second = await manager.refreshSession(acc)
    expect(second?.signedIn).toBe(true)
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('healthy-cookie')])
    expect(events.some((e) => e.type === 'login' && !e.signedIn)).toBe(false)
  })

  it('confirms control-plane 403/401 before signing out, preserving active streams on transient failures', async () => {
    const acc = 'acc_transient_cp'
    const ses = h.getSession(partitionForAccount(acc))
    await ses.cookies.set(hatch('stream-cookie'))
    await manager.ensure('bot_stream', acc)

    const internals = manager as unknown as {
      native: { get: (id: string) => { gateway: { phase: string; lastErrorCode: string; lastErrorStatus?: number; emit: (ev: string, ...args: unknown[]) => void } } }
      sessions: Map<string, { confirmingAuth?: Promise<void> }>
      activeStreams: Map<string, { controller: AbortController }>
    }
    const gateway = internals.native.get(acc).gateway
    const turnController = new AbortController()
    internals.activeStreams.set(acc, { controller: turnController })
    const events: MuseMainEvent[] = []
    manager.onEvent((e) => events.push(e))

    let checks = 0
    ses.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      ses.fetchCalls.push({ url, init })
      if (url.endsWith('/api/auth/check')) {
        checks++
        if (checks === 1) return Response.json({ error: 'forbidden' }, { status: 403 })
        return Response.json({ ok: true, outcome: 'validated', viewer_id: 'viewer-stream' })
      }
      return Response.json({ error: 'forbidden' }, { status: 403 })
    })

    gateway.lastErrorCode = 'signed_out'
    gateway.lastErrorStatus = 403
    gateway.emit('phase', 'error', '/api/hatch/lease-vm: not signed in (403)')
    await internals.sessions.get(acc)?.confirmingAuth

    expect(manager.getStatus(acc)?.signedIn).toBe(true)
    expect(turnController.signal.aborted).toBe(false)
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('stream-cookie')])
    expect(events.some((e) => e.type === 'login' && !e.signedIn)).toBe(false)
  })

  it('does not flap login events on persistent 403 and preserves the localized signed-out detail', async () => {
    const acc = 'acc_persistent_403'
    const ses = h.getSession(partitionForAccount(acc))
    await ses.cookies.set(hatch('keep-403-cookie'))

    const events: MuseMainEvent[] = []
    manager.onEvent((e) => events.push(e))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    ses.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      ses.fetchCalls.push({ url, init })
      return Response.json({ error: 'forbidden' }, { status: 403 })
    })

    await manager.ensure('bot_403', acc)
    await manager.refreshSession(acc)
    await manager.refreshSession(acc)

    const loginEvents = events.filter((e) => e.type === 'login')
    expect(loginEvents).toHaveLength(0)
    expect(manager.getStatus(acc)?.signedIn).toBe(false)
    expect(manager.getStatus(acc)?.phase).toBe('signed-out')
    expect(manager.getStatus(acc)?.phaseDetail).not.toBe('Sign in to muse.ai in the web session')
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('keep-403-cookie')])

    const internals = manager as unknown as { sessions: Map<string, { status: { signedIn: boolean } }> }
    internals.sessions.get(acc)!.status.signedIn = true
    await manager.refreshSession(acc)
    await manager.refreshSession(acc)
    const afterOnline = events.filter((e) => e.type === 'login')
    expect(afterOnline).toEqual([{ type: 'login', accountId: acc, signedIn: false }])
    warn.mockRestore()
  })

  it('keeps a login signed-out when the gateway rejects right after finalizeSignedIn instead of forcing busy', async () => {
    const acc = 'acc_finalize_401'
    const ses = h.getSession(partitionForAccount(acc))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let authChecks = 0

    ses.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      ses.fetchCalls.push({ url, init })
      if (url.endsWith('/api/auth/check')) {
        authChecks++
        if (authChecks === 1) return Response.json({ ok: true, outcome: 'validated', viewer_id: 'viewer-new' })
        return Response.json({ ok: false }, { status: 401 })
      }
      if (url.includes('/api/hatch/')) return Response.json({ error: 'unauthorized' }, { status: 401 })
      return Response.json({ error: 'offline' }, { status: 400 })
    })

    const login = manager.openLogin('bot_finalize', acc)
    await vi.waitFor(() => {
      expect(h.FakeBrowserWindow.instances.some(
        (w) => w !== mainWindow && w.options.webPreferences?.partition === partitionForAccount(acc)
      )).toBe(true)
    })
    await ses.cookies.set(hatch('new-login-cookie'))
    await vi.waitFor(() => expect(manager.getStatus(acc)?.phase).toBe('signed-out'))
    await login

    const status = manager.getStatus(acc)!
    expect(status.signedIn).toBe(false)
    expect(status.ready).toBe(false)
    expect(status.phase).toBe('signed-out')
    warn.mockRestore()
  })

  it('blocks ensure with show=true during an open login window even when a transitional hatch_sess exists', async () => {
    const acc = 'acc_transitional_login'
    const ses = h.getSession(partitionForAccount(acc))
    const login = manager.openLogin('bot_transitional', acc)
    await vi.waitFor(() => {
      expect(h.FakeBrowserWindow.instances.some(
        (w) => w !== mainWindow && w.options.webPreferences?.partition === partitionForAccount(acc)
      )).toBe(true)
    })

    await ses.cookies.set(hatch('transitional-cookie'))
    ses.fetch.mockClear()
    const status = await manager.ensure('bot_transitional', acc, { show: true })
    expect(status.signedIn).toBe(false)
    expect(views.list().filter((v) => v.accountId === acc)).toHaveLength(0)
    expect(ses.fetch).not.toHaveBeenCalled()
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('transitional-cookie')])
    await login
  })

  it('applies clean Chrome UA when WebSessionPane creates a Muse view before prepareSession runs', async () => {
    const acc = 'acc_pane_first'
    const ses = h.getSession(partitionForAccount(acc))
    views.create({ botId: 'bot_pane_first', accountId: acc, url: 'https://muse.ai', label: 'Meta Muse · Pane' })
    expect(ses.getUserAgent()).not.toMatch(/Electron|BotArk/)
    expect(ses.getUserAgent()).toContain('Windows NT 10.0; Win64; x64')
    expect(ses.beforeSendHeadersFilter?.urls).toContain('*://*.muse.ai/*')
  })

  it('flags duplicate Muse viewer ids across two BotArk accounts without logging tokens', async () => {
    const accA = 'acc_dup_a'
    const accB = 'acc_dup_b'
    const sesA = h.getSession(partitionForAccount(accA))
    const sesB = h.getSession(partitionForAccount(accB))
    sesA.viewerByCookie['secret-cookie-a'] = 'viewer-same'
    sesB.viewerByCookie['secret-cookie-b'] = 'viewer-same'
    await sesA.cookies.set(hatch('secret-cookie-a'))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await manager.ensure('bot_a', accA)
    expect(manager.getStatus(accA)?.duplicateAccountId).toBeUndefined()

    const login = manager.openLogin('bot_b', accB)
    await vi.waitFor(() => {
      expect(h.FakeBrowserWindow.instances.some(
        (w) => w !== mainWindow && w.options.webPreferences?.partition === partitionForAccount(accB)
      )).toBe(true)
    })
    await sesB.cookies.set(hatch('secret-cookie-b'))
    await vi.waitFor(() => expect(manager.getStatus(accB)?.duplicateAccountId).toBe(accA))
    await login

    expect(manager.getStatus(accA)?.duplicateAccountId).toBeUndefined()
    expect(manager.getStatus(accB)?.duplicateAccountId).toBe(accA)
    expect(warn.mock.calls.flat().join(' ')).toContain('same Muse viewer')
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-cookie')
  })

  it('preserves existing single-account cookies, partition names, and device ids without forced re-login', async () => {
    const legacyAcc = 'acc_existing_user'
    const existingDeviceId = '11111111-2222-4333-8444-555555555555'
    writeFileSync(join(tempDir, 'muse-native-devices.json'), JSON.stringify({ [legacyAcc]: existingDeviceId }))
    const ses = h.getSession(partitionForAccount(legacyAcc))
    await ses.cookies.set(hatch('existing-valid-session'))
    ses.setUserAgent.mockClear()

    const status = await manager.openLogin('bot_existing', legacyAcc)
    expect(status.signedIn).toBe(true)
    expect(await ses.cookies.get({ name: 'hatch_sess' })).toEqual([hatch('existing-valid-session')])
    expect(h.FakeBrowserWindow.instances.filter((w) => w !== mainWindow)).toHaveLength(0)
    expect(nodeIdFor(legacyAcc)).toBe(existingDeviceId)

    const newDeviceId = nodeIdFor('acc_new_after_upgrade')
    const saved = JSON.parse(readFileSync(join(tempDir, 'muse-native-devices.json'), 'utf8')) as Record<string, string>
    expect(saved[legacyAcc]).toBe(existingDeviceId)
    expect(saved['acc_new_after_upgrade']).toBe(newDeviceId)
  })

  it('applies one clean platform-accurate Chrome UA and Client Hints across login, auth check, and native clients', async () => {
    const acc = 'acc_ua_windows'
    const ses = h.getSession(partitionForAccount(acc))
    await ses.cookies.set(hatch('ua-cookie'))
    manager.setBackgroundOnline(acc, true)
    await manager.ensure('bot_ua', acc)

    expect(ses.setUserAgent).toHaveBeenCalledOnce()
    const cleanUa = ses.getUserAgent()
    expect(cleanUa).toContain('Windows NT 10.0; Win64; x64')
    expect(cleanUa).toContain('Chrome/142.0.0.0')
    expect(cleanUa).not.toMatch(/Electron|BotArk|Macintosh/i)

    const internals = manager as unknown as {
      native: { peek: (id: string) => { gateway: { opts: { userAgent?: string } } } | undefined }
    }
    expect(internals.native.peek(acc)?.gateway.opts.userAgent).toBe(cleanUa)
    const controlPlaneCall = ses.fetchCalls.find((c) => c.url.includes('/api/hatch/'))
    expect(controlPlaneCall?.init?.credentials).toBe('include')
    expect((controlPlaneCall?.init?.headers as Record<string, string>)['User-Agent']).toBe(cleanUa)

    const headerResult = { current: {} as Record<string, string> }
    ses.beforeSendHeaders?.(
      {
        url: 'https://muse.ai/api/auth/check',
        requestHeaders: { 'User-Agent': WINDOWS_ELECTRON_UA, 'sec-ch-ua': '"Electron";v="45"' }
      },
      (res) => { headerResult.current = res.requestHeaders }
    )
    expect(headerResult.current['User-Agent']).toBe(cleanUa)
    expect(headerResult.current['sec-ch-ua']).not.toContain('Electron')
    expect(headerResult.current['sec-ch-ua']).toContain('Google Chrome')
    expect(headerResult.current['Sec-CH-UA-Platform']).toBe('"Windows"')
    expect(ses.beforeSendHeadersFilter?.urls).toContain('*://*.muse.ai/*')
    expect(ses.beforeSendHeadersFilter?.urls).toContain('*://*.google.com/*')
  })

  it('keeps per-account device ids stable across transient Windows file locks and write failures', async () => {
    const acc = 'acc_locked_store'
    const jsonFile = await import('../jsonFile')
    const readSpy = vi.spyOn(jsonFile, 'readJsonFile').mockImplementationOnce(() => {
      throw new Error('EPERM: locked by Windows AV')
    })
    const lockedId = nodeIdFor(acc)
    readSpy.mockRestore()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const writeSpy = vi.spyOn(jsonFile, 'writeJsonAtomic').mockImplementationOnce(() => {
      throw new Error('EBUSY: rename locked')
    })
    const nextId = nodeIdFor('acc_write_locked')
    expect(nodeIdFor('acc_write_locked')).toBe(nextId)
    expect(nodeIdFor(acc)).toBe(lockedId)
    writeSpy.mockRestore()

    const saved = JSON.parse(readFileSync(join(tempDir, 'muse-native-devices.json'), 'utf8')) as Record<string, string>
    expect(saved[acc]).toBe(lockedId)
    expect(saved['acc_write_locked']).toBe(nextId)
    warn.mockRestore()
  })
})
