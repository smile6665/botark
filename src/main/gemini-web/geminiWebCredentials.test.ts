import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Cookie, CookiesSetDetails } from 'electron'
import { GEMINI_WEB_CHANNELS, type GeminiWebAuthStatus } from '@shared/ipc'
import { isGoogleFirefoxCompatMode } from '../googleOAuthUaGuard'
import { parseGeminiWebCredentials } from './geminiWebCredentials'
import { getGeminiWebAuthUser, probeGeminiWebSession } from './geminiWebClient'
import { registerGeminiWebIpc } from './geminiWebIpc'
import { closeGeminiWebLoginWindow, openGeminiWebLoginWindow } from './geminiWebLogin'

const { fromPartition, handle, send, openExternal, onNewWindow } = vi.hoisted(() => ({
  fromPartition: vi.fn(),
  handle: vi.fn(),
  send: vi.fn(),
  openExternal: vi.fn(async () => undefined),
  onNewWindow: vi.fn()
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class TestWebContents extends EventEmitter {
    private url = ''
    private ua = ''
    windowOpenHandler?: (event: { url: string }) => void
    loadURL = async (url: string) => { this.url = url }
    getURL = () => this.url
    getUserAgent = () => this.ua
    setUserAgent = vi.fn((ua: string) => { this.ua = ua })
    executeJavaScript = vi.fn(async (_script: string) => 'This browser or app may not be secure')
    setWindowOpenHandler = (handler: (event: { url: string }) => void) => {
      this.windowOpenHandler = handler
    }
    isDestroyed = () => false
  }
  class TestBrowserWindow extends EventEmitter {
    private destroyed = false
    webContents = new TestWebContents()
    constructor() {
      super()
      onNewWindow(this)
    }
    static getAllWindows = () => [{ isDestroyed: () => false, webContents: { send } }]
    isDestroyed = () => this.destroyed
    loadURL = (url: string) => this.webContents.loadURL(url)
    destroy = () => {
      this.destroyed = true
      this.emit('closed')
    }
  }
  return {
    session: { fromPartition },
    ipcMain: { handle },
    BrowserWindow: TestBrowserWindow,
    shell: { openExternal }
  }
})
vi.mock('../appIcon', () => ({ getAppWindowIcon: () => undefined }))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: async () => undefined }))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => 'partition-' + id }))

const APP_HTML = `<!doctype html><html><body>
  <script>window.WIZ_global_data = {"SNlM0e":"at-token","FdrFJe":"bl-1","opf0pb":"person@example.com"};</script>
  <div>Google AI Pro</div>
</body></html>`

describe('Gemini Web credential input parsing', () => {
  it('parses Cookie headers, JSON, and cURL commands scoped to Google domains', () => {
    expect(parseGeminiWebCredentials('Cookie: SAPISID=fixture==; SID=sid-val').cookies).toMatchObject([
      { name: 'SAPISID', value: 'fixture==', domain: '.google.com', httpOnly: false },
      { name: 'SID', value: 'sid-val', domain: '.google.com', httpOnly: true }
    ])
    const curl = parseGeminiWebCredentials("curl 'https://gemini.google.com/_/BardChatUi/data/batchexecute?authuser=2' -H 'Cookie: SAPISID=abc; __Secure-1PSID=sid'")
    expect(curl.authUser).toBe('2')
    expect(curl.cookies).toHaveLength(2)

    const cmd = parseGeminiWebCredentials('curl.exe --url ^"https://gemini.google.com/u/1/app^" -b ^"SAPISID=a^&b; SID=s^"')
    expect(cmd.authUser).toBe('1')
    expect(cmd.cookies[0]).toMatchObject({ name: 'SAPISID', value: 'a&b' })
  })

  it('rejects lookalike domains, unrelated cURL targets, and missing signing cookies', () => {
    expect(() => parseGeminiWebCredentials('SID=only-sid')).toThrow('SAPISID')
    expect(() => parseGeminiWebCredentials('[{"name":"SAPISID","value":"x","domain":"gemini.google.com.evil.com"}]')).toThrow('SAPISID')
    expect(() => parseGeminiWebCredentials("curl 'https://example.com/' -b 'SAPISID=x'")).toThrow('gemini.google.com')
  })

  it('scopes OSID host-only to gemini.google.com and shared session cookies to .google.com (#157)', () => {
    const raw = parseGeminiWebCredentials('SID=sid; __Secure-1PSID=psid; SAPISID=sap; OSID=gemini-osid; __Secure-OSID=gemini-sec-osid; LSID=lsid')
    expect(raw.cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', url: 'https://google.com/', domain: '.google.com' }),
      expect.objectContaining({ name: '__Secure-1PSID', url: 'https://google.com/', domain: '.google.com' }),
      expect.objectContaining({ name: 'OSID', url: 'https://gemini.google.com/', domain: undefined }),
      expect.objectContaining({ name: '__Secure-OSID', url: 'https://gemini.google.com/', domain: undefined }),
      expect.objectContaining({ name: 'LSID', url: 'https://accounts.google.com/', domain: '.accounts.google.com' })
    ]))

    const flattenedJson = parseGeminiWebCredentials(JSON.stringify([
      { name: 'SAPISID', value: 'sap', domain: 'google.com' },
      { name: '__Secure-1PSID', value: 'psid', domain: 'google.com', sameSite: 'None' },
      { name: 'OSID', value: 'gemini-osid', domain: '.google.com' }
    ]))
    expect(flattenedJson.cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', url: 'https://google.com/', domain: '.google.com' }),
      expect.objectContaining({ name: '__Secure-1PSID', url: 'https://google.com/', domain: '.google.com', sameSite: 'no_restriction' }),
      expect.objectContaining({ name: 'OSID', url: 'https://gemini.google.com/', domain: undefined })
    ]))
  })

  it('decodes ANSI-C hex escapes, attached short flags, and quoted cookie values in pasted cURL / headers', () => {
    const curl = parseGeminiWebCredentials(
      "curl 'https://gemini.google.com/app' -H$'cookie: SAPISID=abc\\x3d\\x3d; __Secure-1PSID=\"quoted-psid\"; OSID=gem-osid'"
    )
    expect(curl.cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', value: 'abc==' }),
      expect.objectContaining({ name: '__Secure-1PSID', value: 'quoted-psid' }),
      expect.objectContaining({ name: 'OSID', value: 'gem-osid', domain: undefined, url: 'https://gemini.google.com/' })
    ]))
    expect(parseGeminiWebCredentials('Cookie: SAPISID="quoted=="; SID="sid-val"').cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', value: 'quoted==' }),
      expect.objectContaining({ name: 'SID', value: 'sid-val' })
    ]))
  })

  it('imports DevTools Cookies-table TSV copies and Netscape cookies.txt exports', () => {
    const tsv = [
      'Name\tValue\tDomain\tPath\tExpires / Max-Age\tSize\tHttpOnly\tSecure\tSameSite',
      'SAPISID\tsap-val\t.google.com\t/\t2033-05-18T03:33:20.000Z\t20\t\t✓\tNone',
      '__Secure-1PSID\tpsid-val\t.google.com\t/\t2033-05-18T03:33:20.000Z\t20\t✓\t✓\tNone',
      'OSID\tgem-osid\tgemini.google.com\t/\tSession\t10\t✓\t✓\t'
    ].join('\r\n')
    expect(parseGeminiWebCredentials(tsv, 1000).cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', value: 'sap-val', domain: '.google.com' }),
      expect.objectContaining({ name: '__Secure-1PSID', value: 'psid-val', domain: '.google.com' }),
      expect.objectContaining({ name: 'OSID', value: 'gem-osid', domain: undefined, expirationDate: undefined })
    ]))

    const netscape = [
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.google.com\tTRUE\t/\tTRUE\t2000000000\t__Secure-1PSID\tpsid-val',
      '.google.com\tTRUE\t/\tTRUE\t2000000000\tSAPISID\tsap-val',
      '#HttpOnly_gemini.google.com\tFALSE\t/\tTRUE\t2000000000\tOSID\tgem-osid'
    ].join('\n')
    expect(parseGeminiWebCredentials(netscape, 1000).cookies).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'SAPISID', value: 'sap-val', domain: '.google.com', expirationDate: 2000000000 }),
      expect.objectContaining({ name: '__Secure-1PSID', value: 'psid-val', domain: '.google.com' }),
      expect.objectContaining({ name: 'OSID', value: 'gem-osid', domain: undefined, url: 'https://gemini.google.com/' })
    ]))
  })
})

function makeSession(initial: Cookie[]) {
  let jar = [...initial]
  return {
    cookies: {
      get: vi.fn(async ({ url }: { url?: string }) => {
        if (!url) return [...jar]
        const { hostname, pathname } = new URL(url)
        return jar.filter((cookie) => {
          const domain = cookie.domain?.replace(/^\./, '')
          return (hostname === domain || (!cookie.hostOnly && hostname.endsWith('.' + domain))) &&
            pathname.startsWith(cookie.path || '/')
        })
      }),
      set: vi.fn(async (details: CookiesSetDetails) => {
        const domain = details.domain ?? new URL(details.url).hostname
        const path = details.path ?? '/'
        jar = jar.filter((cookie) => cookie.name !== details.name || cookie.domain !== domain || cookie.path !== path)
        if (details.expirationDate === undefined || details.expirationDate > Date.now() / 1000) {
          jar.push({
            name: details.name ?? '',
            value: details.value ?? '',
            domain,
            hostOnly: details.domain === undefined,
            path,
            secure: details.secure ?? false,
            httpOnly: details.httpOnly ?? false,
            sameSite: details.sameSite ?? 'lax',
            expirationDate: details.expirationDate
          })
        }
      }),
      on: vi.fn(),
      off: vi.fn(),
      remove: vi.fn(async (_url: string, name: string) => {
        jar = jar.filter((cookie) => cookie.name !== name)
      }),
      flushStore: vi.fn(async () => undefined)
    },
    fetch: vi.fn<(url: string, options: RequestInit) => Promise<Response>>(),
    getUserAgent: () => 'Chrome/147.0.0.0',
    clearStorageData: vi.fn(async () => { jar = [] })
  }
}

const oldCookie: Cookie = {
  name: 'SAPISID',
  value: 'previous-session',
  domain: '.google.com',
  hostOnly: false,
  path: '/',
  secure: true,
  httpOnly: false,
  sameSite: 'no_restriction',
  expirationDate: 2_000_000_000
}

describe('Gemini Web credential import IPC & login window', () => {
  let handler: (event: unknown, request: unknown) => Promise<GeminiWebAuthStatus>
  let rpcHandler: (event: unknown, req: unknown) => Promise<{ ok: boolean; status: number; data?: unknown; message?: string }>
  const mainFrame = { id: 'main' }
  const webContents = { id: 1, mainFrame, isDestroyed: () => false }
  const primaryWindow = { isDestroyed: () => false, webContents }
  const mainFrameEvent = { sender: webContents, senderFrame: mainFrame }
  const invoke = (rawInput: unknown, accountId = 'import') => handler(mainFrameEvent, { accountId, rawInput })

  beforeAll(() => {
    registerGeminiWebIpc(() => primaryWindow as never)
    handler = handle.mock.calls.find(([channel]) => channel === GEMINI_WEB_CHANNELS.importCredentials)?.[1]
    rpcHandler = handle.mock.calls.find(([channel]) => channel === GEMINI_WEB_CHANNELS.rpc)?.[1]
  })

  beforeEach(() => {
    send.mockClear()
    openExternal.mockClear()
    onNewWindow.mockClear()
    fromPartition.mockReset()
  })

  it('verifies imported cookies in the account partition and broadcasts login', async () => {
    const ses = makeSession([oldCookie])
    fromPartition.mockReturnValue(ses)
    ses.fetch.mockImplementation(async () => new Response(APP_HTML, { status: 200 }))

    await expect(invoke("curl 'https://gemini.google.com/app?authuser=1' -b 'SAPISID=new-session; SID=new-sid'")).resolves.toMatchObject({
      accountId: 'import',
      signedIn: true,
      handle: 'person@example.com',
      displayName: 'person',
      planDisplayName: 'Google AI Pro'
    })
    expect(ses.cookies.flushStore).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(GEMINI_WEB_CHANNELS.event, {
      type: 'login', accountId: 'import', signedIn: true, handle: 'person@example.com',
      displayName: 'person', planDisplayName: 'Google AI Pro'
    })
  })

  it('rolls back previous cookies and the verified authuser index when verification fails', async () => {
    const ses = makeSession([oldCookie])
    fromPartition.mockReturnValue(ses)
    ses.fetch.mockResolvedValueOnce(new Response(APP_HTML, { status: 200 }))
    await expect(probeGeminiWebSession('import', '3')).resolves.toMatchObject({ signedIn: true })
    ses.fetch.mockImplementation(async () => new Response('Unauthorized', { status: 401 }))

    const status = await invoke('SAPISID=wrong-session; SID=wrong-sid')
    expect(status).toMatchObject({ signedIn: false, error: expect.stringContaining('HTTP 401') })
    const remaining = await ses.cookies.get({})
    expect(remaining.filter((c) => !c.domain?.endsWith('.botark.invalid'))).toEqual([oldCookie])
    await expect(getGeminiWebAuthUser('import')).resolves.toBe('3')
    expect(send).not.toHaveBeenCalled()
  })

  it('offers external-browser handoff and Firefox compat retry when Google blocks embedded sign-in', async () => {
    const ses = makeSession([])
    fromPartition.mockReturnValue(ses)
    await openGeminiWebLoginWindow('import')
    const win = onNewWindow.mock.lastCall?.[0]
    const wc = win.webContents
    try {
      await wc.loadURL('https://accounts.google.com/v3/signin/rejected')
      wc.emit('did-finish-load')
      await vi.waitFor(() => expect(wc.executeJavaScript).toHaveBeenCalledWith(
        expect.stringContaining('botark-external://open'),
        true
      ))
      expect(openExternal).toHaveBeenCalledWith('https://gemini.google.com/app')
      wc.windowOpenHandler({ url: 'botark-action://retry-firefox-ua' })
      expect(wc.setUserAgent).toHaveBeenLastCalledWith(expect.stringContaining('Firefox/'))
      expect(isGoogleFirefoxCompatMode(ses as never)).toBe(true)
    } finally {
      closeGeminiWebLoginWindow('import')
    }
  })

  it('serves fetchMedia over IPC for allowlisted Google hosts and rejects missing or disallowed URLs', async () => {
    const rpc = rpcHandler
    const ses = makeSession([oldCookie])
    fromPartition.mockReturnValue(ses)
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    ses.fetch.mockResolvedValueOnce(new Response(png, { status: 200, headers: { 'content-type': 'image/png' } }))

    await expect(rpc(mainFrameEvent, { accountId: 'import', action: 'fetchMedia', url: 'https://lh3.googleusercontent.com/pic.png' }))
      .resolves.toMatchObject({
        ok: true,
        status: 200,
        data: { dataBase64: Buffer.from(png).toString('base64'), mimeType: 'image/png', filename: 'pic.png' }
      })
    await expect(rpc(mainFrameEvent, { accountId: 'import', action: 'fetchMedia' }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    await expect(rpc(mainFrameEvent, { accountId: 'import', action: 'fetchMedia', url: 'https://evil.com/pic.png' }))
      .resolves.toMatchObject({ ok: false, status: 400 })
    expect(ses.fetch).toHaveBeenCalledOnce()
  })

  it('exposes geminiWeb.importCredentials in the E2E electronMock bridge', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(new URL('../../../tests/e2e/harness/electronMock.ts', import.meta.url), 'utf8')
    const geminiWebBlock = source.slice(source.indexOf('geminiWeb: {'))
    expect(geminiWebBlock).toContain("importCredentials: (req: unknown) => this.invokeIpc('bothub:gemini-web:import-credentials', req)")
  })
})
