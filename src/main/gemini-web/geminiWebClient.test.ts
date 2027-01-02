import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GEMINI_WEB_AUTH_USER_HOST,
  cancelGeminiWebRun,
  clearGeminiWebAccountState,
  deleteGeminiWebConversation,
  fetchGeminiWebBootstrap,
  fetchGeminiWebConversation,
  fetchGeminiWebConversations,
  pinGeminiWebConversation,
  fetchGeminiWebMedia,
  getGeminiWebAuthUser,
  preloadGeminiWebSession,
  probeGeminiWebSession,
  renameGeminiWebConversation,
  sendAndStreamGeminiWebMessage,
  uploadGeminiWebAttachments
} from './geminiWebClient'
import { GEMINI_WEB_ORIGIN, type GeminiWebTurnEvent } from './geminiWebProtocol'
import { desktopNotices } from '../../renderer/src/lib/desktopNotices'

const { fetchRpc, getUserAgent, getCookies, applyProxy, savedAuthUsers } = vi.hoisted(() => ({
  fetchRpc: vi.fn<(url: string, opts: RequestInit) => Promise<Response>>(),
  getUserAgent: vi.fn(() => 'Mozilla/5.0 Chrome/140.0.0.0 Electron/45.0.0 BotArk/0.21.0'),
  getCookies: vi.fn(async (_filter: { url: string }) => [
    { name: 'SAPISID', value: 'fixture-sapisid' },
    { name: '__Secure-1PSID', value: 'fixture-1psid' }
  ]),
  applyProxy: vi.fn(async (_accountId: string) => undefined),
  savedAuthUsers: new Map<string, { name: string; value: string }>()
}))

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string) => ({
      fetch: fetchRpc,
      getUserAgent,
      cookies: {
        get: async (filter: { url: string }) => {
          if (new URL(filter.url).hostname !== GEMINI_WEB_AUTH_USER_HOST) return getCookies(filter)
          const saved = savedAuthUsers.get(partition)
          return saved ? [saved] : []
        },
        set: async (details: { name: string; value: string }) => {
          savedAuthUsers.set(partition, { name: details.name, value: details.value })
        }
      }
    })
  }
}))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: applyProxy }))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))

const APP_HTML = `<!doctype html><html><body>
  <script>window.WIZ_global_data = {"SNlM0e":"at-fixture-token","FdrFJe":"-8675658056195183585","cfb2h":"boq_gemini-web-uiserver_fixture","opf0pb":"person@example.com","eptZe":"/_/BardChatUi/"};</script>
  <a class="gb_cd" href="https://accounts.google.com/ServiceLogin?passive=1209600&amp;osid=1&amp;continue=https://gemini.google.com/app">Add another account</a>
  <div>Google AI Ultra</div>
  <script>AF_initDataCallback({key: 'ds:0', data:[[["c_bootstrap1234567", "From bootstrap", [1700000000, 0]]]]});</script>
</body></html>`

function encodeChunk(rows: unknown[]): string {
  const json = JSON.stringify(rows)
  return `${json.length}\n${json}\n`
}

function wrb(rpcId: string, payload: unknown): string {
  return encodeChunk([['wrb.fr', rpcId, JSON.stringify(payload), null, null, null, 'generic']])
}

function withUrl(res: Response, url: string): Response {
  Object.defineProperty(res, 'url', { value: url })
  return res
}

function htmlResponse(html: string, url?: string): Response {
  const res = new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
  return url ? withUrl(res, url) : res
}

function rpcConvResponse(data: unknown): Response {
  return new Response(`)]}'\n\n${wrb('hNvQHb', data)}`, { status: 200 })
}

function streamResponse(chunks: string[], hooks?: { onCancel?: () => void; onRelease?: () => void; failAfterFirst?: boolean }): Response {
  const queue = [...chunks]
  let sentFirst = false
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => {
          if (hooks?.failAfterFirst && sentFirst) throw new Error('socket reset mid-stream')
          const next = queue.shift()
          if (next !== undefined) sentFirst = true
          return { done: next === undefined, value: next !== undefined ? new TextEncoder().encode(next) : undefined }
        },
        cancel: async () => { hooks?.onCancel?.() },
        releaseLock: () => { hooks?.onRelease?.() }
      })
    }
  } as unknown as Response
}

describe('Gemini Web session probing', () => {
  beforeEach(() => {
    fetchRpc.mockReset()
    getCookies.mockReset()
    getCookies.mockResolvedValue([
      { name: 'SAPISID', value: 'fixture-sapisid' },
      { name: '__Secure-1PSID', value: 'fixture-1psid' }
    ])
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
  })

  it('returns no-cookies without making network calls when signing cookies are absent', async () => {
    getCookies.mockResolvedValue([{ name: 'NID', value: 'anon' }])
    const probe = await probeGeminiWebSession('acct')
    expect(probe).toMatchObject({ signedIn: false, reason: 'no-cookies' })
    expect(fetchRpc).not.toHaveBeenCalled()
  })

  it('verifies /app bootstrap with browser navigation headers (no SAPISIDHASH) and accepts signed-in OneBar ServiceLogin links (#157)', async () => {
    fetchRpc.mockResolvedValueOnce(withUrl(htmlResponse(APP_HTML), `${GEMINI_WEB_ORIGIN}/app`))
    const probe = await probeGeminiWebSession('acct')
    expect(probe).toMatchObject({
      signedIn: true,
      profile: { email: 'person@example.com', planDisplayName: 'Google AI Ultra' }
    })
    const [url, req] = fetchRpc.mock.lastCall!
    expect(url).toBe(`${GEMINI_WEB_ORIGIN}/app`)
    const headers = new Headers(req.headers)
    expect(headers.get('Authorization')).toBeNull()
    expect(headers.get('Origin')).toBeNull()
    expect(headers.get('X-Same-Domain')).toBeNull()
    expect(headers.get('Accept')).toContain('text/html')
    expect(headers.get('Sec-Fetch-Mode')).toBe('navigate')
    expect(headers.get('Sec-Fetch-Dest')).toBe('document')
    expect(headers.get('User-Agent')).toContain('Chrome/')
    expect(headers.get('User-Agent')).not.toContain('Electron')
    expect(headers.get('User-Agent')).not.toContain('BotArk')
    expect(req.credentials).toBe('include')
    expect(req.redirect).toBe('manual')
  })

  it('falls back across multi-account authuser indices on 401/404 and persists the verified index', async () => {
    const requestedPaths: string[] = []
    fetchRpc.mockImplementation(async (url) => {
      const pathname = new URL(url).pathname
      requestedPaths.push(pathname)
      if (pathname === '/u/1/app') return new Response('Not found', { status: 404 })
      if (!pathname.startsWith('/u/2/')) return new Response('Unauthorized', { status: 401 })
      return withUrl(htmlResponse(APP_HTML), `${GEMINI_WEB_ORIGIN}/u/2/app?authuser=2`)
    })
    await expect(probeGeminiWebSession('acct', '0')).resolves.toMatchObject({ signedIn: true })
    expect(requestedPaths).toEqual(['/app', '/u/1/app', '/u/2/app'])
    await expect(getGeminiWebAuthUser('acct')).resolves.toBe('2')
  })

  it('follows the passive ServiceLogin?osid=1 -> SetOSID -> /app bootstrap chain and classifies /sorry as a security block', async () => {
    fetchRpc
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: 'https://accounts.google.com/ServiceLogin?passive=1209600&osid=1&continue=https://gemini.google.com/app' }
      }))
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: {
          location: 'https://gemini.google.com/accounts/SetOSID?osidt=fixture',
          'set-cookie': 'OSID=fixture-osid; Domain=gemini.google.com; Path=/; Secure; HttpOnly'
        }
      }))
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: 'https://gemini.google.com/app?pli=1' }
      }))
      .mockResolvedValueOnce(withUrl(htmlResponse(APP_HTML), 'https://gemini.google.com/app?pli=1'))

    await expect(probeGeminiWebSession('acct')).resolves.toMatchObject({ signedIn: true })
    expect(fetchRpc.mock.calls.map(([u]) => u)).toEqual([
      'https://gemini.google.com/app',
      'https://accounts.google.com/ServiceLogin?passive=1209600&osid=1&continue=https://gemini.google.com/app',
      'https://gemini.google.com/accounts/SetOSID?osidt=fixture',
      'https://gemini.google.com/app?pli=1'
    ])

    fetchRpc.mockReset()
    fetchRpc.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app' }
    }))
    const blocked = await probeGeminiWebSession('acct')
    expect(blocked).toMatchObject({ signedIn: false, reason: 'rate-limited' })
    if (!blocked.signedIn) expect(blocked.message).toContain('人机验证')
  })

  it('detects redirects to Google ServiceLogin sign-in as an expired / signed-out session', async () => {
    fetchRpc.mockImplementation(async () =>
      new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app' } })
    )
    await expect(probeGeminiWebSession('acct')).resolves.toMatchObject({ signedIn: false, reason: 'unauthorized' })
  })

  it('explains when document.cookie was pasted without HttpOnly SID cookies', async () => {
    getCookies.mockResolvedValue([{ name: 'SAPISID', value: 'only-sapisid' }])
    fetchRpc.mockImplementation(async () => new Response('Unauthorized', { status: 401 }))
    const probe = await probeGeminiWebSession('acct')
    expect(probe.signedIn).toBe(false)
    if (!probe.signedIn) expect(probe.message).toContain('SID')
  })

  it('classifies HTTP 429 as rate-limited without exhausting authuser candidates', async () => {
    fetchRpc.mockResolvedValueOnce(new Response('Slow down', { status: 429 }))
    await expect(probeGeminiWebSession('acct')).resolves.toMatchObject({ signedIn: false, reason: 'rate-limited' })
    expect(fetchRpc).toHaveBeenCalledOnce()
  })
})

describe('Gemini Web conversation RPCs', () => {
  beforeEach(() => {
    fetchRpc.mockReset()
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
  })

  it('lists conversations via batchexecute MaZiqc and falls back to bootstrap conversations', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response(
      `)]}'\n\n${wrb('MaZiqc', [null, null, []])}`,
      { status: 200 }
    ))
    fetchRpc.mockResolvedValueOnce(new Response(
      `)]}'\n\n${wrb('MaZiqc', [[['c_rpc12345678901', 'RPC chat', [1700000500, 0]]], 'tok'])}`,
      { status: 200 }
    ))
    const list = await fetchGeminiWebConversations('acct')
    expect(list.map((c) => c.conversationId)).toEqual(['c_rpc12345678901'])
    const rpcCalls = fetchRpc.mock.calls.filter(([, req]) => req.method === 'POST')
    const pinnedPayload = JSON.parse(JSON.parse(new URLSearchParams(String(rpcCalls[0]![1].body)).get('f.req')!)[0][0][1])
    const recentPayload = JSON.parse(JSON.parse(new URLSearchParams(String(rpcCalls[1]![1].body)).get('f.req')!)[0][0][1])
    expect(pinnedPayload).toEqual([50, null, [1, null, 1]])
    expect(recentPayload).toEqual([30, null, [0, null, 1]])
    const [, rpcReq] = fetchRpc.mock.lastCall!
    const body = new URLSearchParams(String(rpcReq.body))
    expect(body.get('at')).toBe('at-fixture-token')
    expect(JSON.parse(body.get('f.req')!)[0][0][0]).toBe('MaZiqc')

    clearGeminiWebAccountState('acct')
    fetchRpc.mockReset()
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response('Not found', { status: 404 }))
    fetchRpc.mockResolvedValueOnce(new Response('Not found', { status: 404 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    const fallback = await fetchGeminiWebConversations('acct')
    expect(fallback.map((c) => c.conversationId)).toEqual(['c_bootstrap1234567'])
  })

  it('fetches pinned MaZiqc conversations and places them ahead of the recent list', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response(
      `)]}'\n\n${wrb('MaZiqc', [null, null, [['c_pinned1234567', 'Pinned chat', true, null, null, [1700000100, 0]]]])}`,
      { status: 200 }
    ))
    fetchRpc.mockResolvedValueOnce(new Response(
      `)]}'\n\n${wrb('MaZiqc', [null, null, [
        ['c_recent1234567', 'Recent chat', null, null, null, [1700000900, 0]],
        ['c_pinned1234567', 'Pinned chat', true, null, null, [1700000100, 0]]
      ]])}`,
      { status: 200 }
    ))
    const list = await fetchGeminiWebConversations('acct')
    expect(list.map((c) => [c.conversationId, c.pinned === true, c.title])).toEqual([
      ['c_pinned1234567', true, 'Pinned chat'],
      ['c_recent1234567', false, 'Recent chat']
    ])
  })

  it('paginates conversations via opaque pageHandle and rejects stale or failing page-2 cursors without bootstrap fallback', async () => {
    const { fetchGeminiWebConversationPage } = await import('./geminiWebClient')
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(
        `)]}'\n\n${wrb('MaZiqc', [null, null, []])}`,
        { status: 200 }
      ))
      .mockResolvedValueOnce(new Response(
        `)]}'\n\n${wrb('MaZiqc', [null, 'CURSOR_PAGE_2', [['c_p1_1', 'Page 1', [1700000500, 0]]]])}`,
        { status: 200 }
      ))
      .mockResolvedValueOnce(new Response(
        `)]}'\n\n${wrb('MaZiqc', [null, 'CURSOR_PAGE_2', [['c_p2_1', 'Page 2', [1700000400, 0]]]])}`,
        { status: 200 }
      ))

    const page1 = await fetchGeminiWebConversationPage('acct', 30)
    expect(page1.source).toBe('rpc')
    expect(page1.hasMore).toBe(true)
    expect(page1.nextPageHandle).toMatch(/^gwpg_/)

    const page2 = await fetchGeminiWebConversationPage('acct', 30, page1.nextPageHandle)
    expect(page2.items.map((c) => c.conversationId)).toEqual(['c_p2_1'])
    // Repeated cursor stops pagination cleanly
    expect(page2.hasMore).toBe(false)
    expect(page2.nextPageHandle).toBeUndefined()

    const [, p2Req] = fetchRpc.mock.lastCall!
    const p2Payload = JSON.parse(JSON.parse(new URLSearchParams(String(p2Req.body)).get('f.req')!)[0][0][1])
    expect(p2Payload).toEqual([30, 'CURSOR_PAGE_2', [0, null, 1]])

    // Page 2 network failure must reject instead of overwriting with bootstrap home snapshot
    fetchRpc.mockResolvedValueOnce(new Response('Server error', { status: 500 }))
    await expect(fetchGeminiWebConversationPage('acct', 30, page1.nextPageHandle)).rejects.toThrow()

    // Account state clear invalidates stored page handles
    clearGeminiWebAccountState('acct')
    await expect(fetchGeminiWebConversationPage('acct', 30, page1.nextPageHandle)).rejects.toMatchObject({ status: 409 })
  })

  it('loads, renames, and deletes cloud conversations', async () => {
    const convHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_u1", ["Hi"], null, [1700000000, 0]], [["rc_a1", ["Hello!"], null, [1700000001, 0]]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(htmlResponse(convHtml, `${GEMINI_WEB_ORIGIN}/app/conv1234567890`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Hi'], null, [1700000000, 0]], [['rc_a1', ['Hello!'], null, [1700000001, 0]]]]]]))
    const transcript = await fetchGeminiWebConversation('acct', 'conv1234567890')
    expect(transcript.messages.map((m) => [m.role, m.text])).toEqual([['user', 'Hi'], ['assistant', 'Hello!']])
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_conv1234567890', responseId: 'r_u1', candidateId: 'rc_a1' })

    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n${wrb('MUAZcd', [null, ['c_conv1234567890', 'Renamed']])}`))
    await renameGeminiWebConversation('acct', 'c_conv1234567890', 'Renamed')

    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n${wrb('MUAZcd', [null, ['c_conv1234567890', 'Renamed', true]])}`))
    await pinGeminiWebConversation('acct', 'c_conv1234567890', true, 'Renamed')
    const pinPayload = JSON.parse(JSON.parse(new URLSearchParams(String(fetchRpc.mock.lastCall![1].body)).get('f.req')!)[0][0][1])
    expect(pinPayload).toEqual([null, [['pinned']], ['c_conv1234567890', 'Renamed', true]])

    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n${wrb('GzXR5e', [])}`))
    await deleteGeminiWebConversation('acct', 'c_conv1234567890')
    const rpcIds = fetchRpc.mock.calls
      .filter(([, req]) => req.method === 'POST')
      .map(([, req]) => JSON.parse(new URLSearchParams(String(req.body)).get('f.req')!)[0][0][0])
    expect(rpcIds).toEqual(['hNvQHb', 'MUAZcd', 'MUAZcd', 'GzXR5e'])
  })

  it('prefers full hNvQHb history over short /app/<id> snapshots (1 or 2 messages -> 6 messages)', async () => {
    const rpcFull = [null, [
      [['r_1', ['Q1'], null, [1700000000, 0]], [['rc_1', ['A1'], null, [1700000001, 0]]]],
      [['r_2', ['Q2'], null, [1700000002, 0]], [['rc_2', ['A2'], null, [1700000003, 0]]]],
      [['r_3', ['Q3'], null, [1700000004, 0]], [['rc_3', ['A3'], null, [1700000005, 0]]]]
    ]]
    const singleReplyHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["rc_3", ["A3"], null, [1700000005, 0]]]]]});</script></html>`
    const lastTurnHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_3", ["Q3"], null, [1700000004, 0]], [["rc_3", ["A3"], null, [1700000005, 0]]]]]]});</script></html>`

    // Cold open with 1-message snapshot still fetches hNvQHb and returns all 6 messages.
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(singleReplyHtml, `${GEMINI_WEB_ORIGIN}/app/short123456789`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse(rpcFull))
    const t1 = await fetchGeminiWebConversation('acct', 'c_short123456789')
    expect(t1.messages).toHaveLength(6)
    expect(t1.historySource).toBe('rpc')
    expect(t1.partialHistory).toBe(false)
    expect(t1.rpcMessageCount).toBe(6)

    // Cold open with 2-message snapshot still fetches hNvQHb and returns all 6 messages.
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(lastTurnHtml, `${GEMINI_WEB_ORIGIN}/app/short223456789`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse(rpcFull))
    const t2 = await fetchGeminiWebConversation('acct', 'c_short223456789')
    expect(t2.messages).toHaveLength(6)
    expect(t2.historySource).toBe('rpc')
    expect(t2.bootstrapMessageCount).toBe(2)
    expect(t2.rpcMessageCount).toBe(6)

    // Warm /app cache skips /app/<id> HTML GET completely and queries hNvQHb directly.
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()
    fetchRpc.mockResolvedValueOnce(rpcConvResponse(rpcFull))
    const t3 = await fetchGeminiWebConversation('acct', 'c_warm1234567890')
    expect(t3.messages).toHaveLength(6)
    expect(t3.historySource).toBe('rpc')
    expect(fetchRpc).toHaveBeenCalledTimes(1)
    expect(String(fetchRpc.mock.calls[0]![0])).toContain('rpcids=hNvQHb')

    // RPC 500 failure falls back to snapshot with partialHistory=true.
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(lastTurnHtml, `${GEMINI_WEB_ORIGIN}/app/fail1234567890`))
    fetchRpc.mockResolvedValueOnce(new Response('Server error', { status: 500 }))
    const t4 = await fetchGeminiWebConversation('acct', 'c_fail1234567890')
    expect(t4.messages).toHaveLength(2)
    expect(t4.historySource).toBe('bootstrap-fallback')
    expect(t4.partialHistory).toBe(true)
  })
})

describe('Gemini Web StreamGenerate turns', () => {
  beforeEach(() => {
    fetchRpc.mockReset()
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
  })
  afterEach(() => {
    cancelGeminiWebRun('acct')
  })

  it('streams accepted -> deltas -> final reply, then threads follow-ups onto the cached cursor', async () => {
    const cancelReader = vi.fn()
    const releaseReader = vi.fn()
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_new1234567890', 'r_1', 'rc_1']], ['Hello']]]),
      wrb('hNvQHb', [[[['c_new1234567890', 'r_1', 'rc_1']], ['Hello **world**']]])
    ], { onCancel: cancelReader, onRelease: releaseReader }))

    const events: GeminiWebTurnEvent[] = []
    const ack = await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-1',
      text: 'Hi',
      onEvent: (e) => events.push(e)
    })
    expect(ack).toEqual({ sessionId: '', messageId: 'msg-1' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streams = events.filter((e) => e.type === 'stream')
    expect(events.some((e) => e.type === 'accepted' && e.sessionId === 'c_new1234567890')).toBe(true)
    expect(streams[0]).toMatchObject({ done: false, text: 'Hello', sessionId: 'c_new1234567890', replyId: 'geminiweb_rc_1' })
    expect(streams.at(-1)).toMatchObject({ done: true, text: 'Hello **world**', sessionId: 'c_new1234567890' })
    expect(cancelReader).toHaveBeenCalledOnce()
    expect(releaseReader).toHaveBeenCalledOnce()

    // Follow-up turn reuses bootstrap and sends the previous (c_, r_, rc_) cursor.
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_new1234567890', 'r_2', 'rc_2']], ['Follow-up answer']]])
    ]))
    const followEvents: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: 'c_new1234567890',
      clientMessageId: 'msg-2',
      text: 'Next',
      onEvent: (e) => followEvents.push(e)
    })
    await vi.waitFor(() => expect(followEvents.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const [followUrl, followReq] = fetchRpc.mock.lastCall!
    expect(followUrl).toContain('/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate')
    const freq = JSON.parse(new URLSearchParams(String(followReq.body)).get('f.req')!)
    expect(freq[0]).toBeNull()
    const inner = JSON.parse(freq[1])
    expect(inner[0][0]).toBe('Next')
    expect(inner[2].slice(0, 3)).toEqual(['c_new1234567890', 'r_1', 'rc_1'])
  })

  it('emits FollowUp draft widgets as soon as the tag closes, even when visible text stays the same', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_fu12345678901', 'r_fu', 'rc_fu']], ['OK']]]),
      wrb('hNvQHb', [[[['c_fu12345678901', 'r_fu', 'rc_fu']], ['OK\n<FollowUp label="继续" query="请继续"/>']]])
    ]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-fu',
      text: 'Hi',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const liveWidget = events.find((e) =>
      e.type === 'stream' && !e.done && e.richWidgets?.some((widget) => widget.kind === 'gemini_web_follow_ups')
    )
    expect(liveWidget).toMatchObject({
      done: false,
      text: 'OK',
      richWidgets: [{
        kind: 'gemini_web_follow_ups',
        items: [{ label: '继续', query: '请继续' }]
      }]
    })
  })

  it('rejects pre-acceptance HTTP errors without emitting accepted', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response('Rate limited', { status: 429 }))
    const events: GeminiWebTurnEvent[] = []
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-err',
      text: 'Hi',
      onEvent: (e) => events.push(e)
    })).rejects.toMatchObject({ status: 429 })
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
  })

  it('recovers the assistant reply from conversation history when the stream drops after acceptance', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_rec1234567890', 'r_u1', 'rc_recovered']], ['Recov']]])
    ], { failAfterFirst: true }))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Recover me'], null, [1700000000, 0]], [['rc_recovered', ['Recovered reply'], null, [1700000001, 0]]]]]]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-rec',
      text: 'Recover me',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const last = events.filter((e) => e.type === 'stream').at(-1)
    expect(last).toMatchObject({ done: true, text: 'Recovered reply', sessionId: 'c_rec1234567890' })
    expect(last && 'error' in last ? last.error : undefined).toMatchObject({
      status: 502,
      code: 'STREAM_INTERRUPTED'
    })
  })

  it('reuses the streamed rc_ replyId when history recovery finishes an interrupted rc_ chunk', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_rcrec12345678', 'r_u1', 'rc_streamed']], ['Full rec']]])
    ], { failAfterFirst: true }))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Recover rc'], null, [1700000000, 0]], [['rc_streamed', ['Full recovered reply'], null, [1700000001, 0]]]]]]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-rc-rec',
      text: 'Recover rc',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streams = events.filter((e) => e.type === 'stream')
    expect(streams).toHaveLength(2)
    expect(streams.map((e) => e.replyId)).toEqual(['geminiweb_rc_streamed', 'geminiweb_rc_streamed'])
    expect(streams.at(-1)).toMatchObject({ done: true, text: 'Full recovered reply' })
  })

  it('reuses the fallback replyId when history recovery finishes an interrupted anonymous chunk', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_anonrec123456', 'r_u1', null], ['First ']]]])
    ], { failAfterFirst: true }))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Recover anon'], null, [1700000000, 0]], [['rc_recovered', ['First full recovered reply'], null, [1700000001, 0]]]]]]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-anon-rec',
      text: 'Recover anon',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streams = events.filter((e) => e.type === 'stream')
    expect(streams).toHaveLength(2)
    expect(streams.map((e) => e.replyId)).toEqual(['geminiweb_reply_msg-anon-rec', 'geminiweb_reply_msg-anon-rec'])
    expect(streams.at(-1)).toMatchObject({ done: true, text: 'First full recovered reply' })
  })

  it('streams the full reply under one replyId and threads the real rc_ cursor when candidate IDs arrive late', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_late123456789', 'r_late', null], ['First ']]]]),
      wrb('hNvQHb', [[[['c_late123456789', 'r_late', 'rc_late'], ['First second third']]]])
    ]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-late',
      text: 'Hi',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streams = events.filter((e) => e.type === 'stream')
    expect(streams.at(-1)).toMatchObject({ done: true, text: 'First second third' })
    expect(new Set(streams.map((e) => e.replyId)).size).toBe(1)

    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_late123456789', 'r_next', 'rc_next'], ['Follow-up']]]])
    ]))
    const followEvents: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: 'c_late123456789',
      clientMessageId: 'msg-late-2',
      text: 'Next',
      onEvent: (e) => followEvents.push(e)
    })
    await vi.waitFor(() => expect(followEvents.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const [, followReq] = fetchRpc.mock.lastCall!
    const freq = JSON.parse(new URLSearchParams(String(followReq.body)).get('f.req')!)
    expect(JSON.parse(freq[1])[2].slice(0, 3)).toEqual(['c_late123456789', 'r_late', 'rc_late'])
  })

  it('uses manual redirects on StreamGenerate and surfaces /sorry/ as CAPTCHA_BLOCKED without retrying', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: 'https://www.google.com/sorry/index?continue=https://gemini.google.com/' }
    }))

    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-captcha',
      text: 'Hello',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 429, code: 'CAPTCHA_BLOCKED' })

    const [, streamReq] = fetchRpc.mock.calls[1]!
    expect(streamReq.redirect).toBe('manual')
    expect(fetchRpc).toHaveBeenCalledTimes(2)
  })

  it('classifies pre-header StreamGenerate AbortError as TRANSPORT_ABORTED (502)', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))

    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-abort',
      text: 'Hello',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 502, code: 'TRANSPORT_ABORTED' })
  })

  it('clears the connect timeout once StreamGenerate headers arrive so slow first frames succeed', async () => {
    vi.useFakeTimers()
    try {
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        clientMessageId: 'msg-slow-first',
        text: 'Hello',
        onEvent: (e) => events.push(e)
      })
      await vi.advanceTimersByTimeAsync(30_000)
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_slow123456789', 'r_s', 'rc_s'], ['Delayed reply']]]])))
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      const last = events.filter((e) => e.type === 'stream').at(-1)
      expect(last).toMatchObject({ done: true, text: 'Delayed reply' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses one prepared session (1 proxy check, 1 cookie scan) on cached follow-up turns', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_reuse12345678', 'r_1', 'rc_1']], ['First']]])
    ]))
    const firstEvents: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-reuse-1',
      text: 'One',
      onEvent: (e) => firstEvents.push(e)
    })
    await vi.waitFor(() => expect(firstEvents.some((e) => e.type === 'stream' && e.done)).toBe(true))

    applyProxy.mockClear()
    getCookies.mockClear()
    fetchRpc.mockClear()
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_reuse12345678', 'r_2', 'rc_2']], ['Second']]])
    ]))
    const secondEvents: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: 'c_reuse12345678',
      clientMessageId: 'msg-reuse-2',
      text: 'Two',
      onEvent: (e) => secondEvents.push(e)
    })
    await vi.waitFor(() => expect(secondEvents.some((e) => e.type === 'stream' && e.done)).toBe(true))

    expect(applyProxy).toHaveBeenCalledTimes(1)
    // One batch of origin cookie lookups (not repeated for bootstrap + send).
    expect(getCookies.mock.calls.length).toBeLessThanOrEqual(4)
    expect(fetchRpc).toHaveBeenCalledTimes(1)
  })

  it('fetches missing cursor and bootstrap concurrently when opening an uncached old conversation', async () => {
    const convHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_old", ["Earlier"], null, [1700000000, 0]], [["rc_old", ["Earlier reply"], null, [1700000001, 0]]]]]]});</script></html>`
    let resolveConv!: (res: Response) => void
    let resolveBoot!: (res: Response) => void
    const requestedUrls: string[] = []
    fetchRpc.mockImplementation((url) => {
      requestedUrls.push(url)
      if (url.includes('/app/par1234567890')) {
        return new Promise((r) => { resolveConv = r })
      }
      if (url.endsWith('/app')) {
        return new Promise((r) => { resolveBoot = r })
      }
      return Promise.resolve(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_par1234567890', 'r_new', 'rc_new']], ['Parallel ok']]])
      ]))
    })

    const events: GeminiWebTurnEvent[] = []
    const sendPromise = sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: 'c_par1234567890',
      clientMessageId: 'msg-par',
      text: 'Hi',
      onEvent: (e) => events.push(e)
    })

    await vi.waitFor(() => {
      expect(requestedUrls.some((u) => u.includes('/app/par1234567890'))).toBe(true)
      expect(requestedUrls.some((u) => u.endsWith('/app'))).toBe(true)
    })
    resolveBoot(htmlResponse(APP_HTML))
    resolveConv(htmlResponse(convHtml, `${GEMINI_WEB_ORIGIN}/app/par1234567890`))
    await sendPromise
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true), { timeout: 6000 })
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'Parallel ok' })
  })

  it('preloads bootstrap and missing cursor and deduplicates overlapping conversation fetches', async () => {
    const convHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_pre", ["Pre"], null, [1700000000, 0]], [["rc_pre", ["Pre reply"], null, [1700000001, 0]]]]]]});</script></html>`
    let resolveConv!: (res: Response) => void
    fetchRpc.mockImplementation((url) => {
      if (url.includes('/app/pre1234567890')) {
        return new Promise((r) => { resolveConv = r })
      }
      return Promise.resolve(htmlResponse(APP_HTML))
    })

    const preloadPromise = preloadGeminiWebSession('acct', { conversationId: 'c_pre1234567890' })
    await vi.waitFor(() => expect(resolveConv).toBeDefined())
    const concurrentConv = fetchGeminiWebConversation('acct', 'c_pre1234567890')
    resolveConv(htmlResponse(convHtml, `${GEMINI_WEB_ORIGIN}/app/pre1234567890`))

    const [warmed, transcript] = await Promise.all([preloadPromise, concurrentConv])
    expect(warmed).toEqual({ ready: true, bootstrapWarmed: true, cursorWarmed: true })
    expect(transcript.lastTurn).toEqual({ conversationId: 'c_pre1234567890', responseId: 'r_pre', candidateId: 'rc_pre' })
    expect(fetchRpc.mock.calls.filter(([u]) => u.includes('/app/pre1234567890'))).toHaveLength(1)
  })

  it('incrementally catches up a stalled partial Chinese reply after 12s without prematurely closing the live stream', async () => {
    vi.useFakeTimers()
    try {
      const preConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_prev", ["继续"], null, [1700000000, 0]], [["rc_prev", ["旧回复"], null, [1700000001, 0]]]]]]});</script></html>`

      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/stall12345678`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_prev', ['继续'], null, [1700000000, 0]], [['rc_prev', ['旧回复'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_stall12345678')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [
        [['r_prev', ['继续'], null, [1700000000, 0]], [['rc_prev', ['旧回复'], null, [1700000001, 0]]]],
        [['r_curr', ['继续'], null, [1700000010, 0]], [['rc_curr', ['你好，正在补齐'], null, [1700000012, 0]]]]
      ]]))

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_stall12345678',
        clientMessageId: 'msg-stall',
        text: '继续',
        onEvent: (e) => events.push(e)
      })

      const frameJson = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify([[[['c_stall12345678', 'r_curr', 'rc_curr']], ['你好，']]]), null]])
      const utf8Len = new TextEncoder().encode(frameJson).byteLength
      controllerRef.enqueue(new TextEncoder().encode(`)]}'\n\n${utf8Len}\n${frameJson}`))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === '你好，')).toBe(true))

      await vi.advanceTimersByTimeAsync(12_100)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === '你好，正在补齐')).toBe(true))
      // Must NOT terminate or cancel the live stream on a longer history snapshot.
      expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)

      // Final real chunk arrives on the still-open live stream.
      const finalJson = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify([[[['c_stall12345678', 'r_curr', 'rc_curr']], ['你好，正在补齐并结束。']]]), null]])
      controllerRef.enqueue(new TextEncoder().encode(`\n${new TextEncoder().encode(finalJson).byteLength}\n${finalJson}\n`))
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      const last = events.filter((e) => e.type === 'stream').at(-1)
      expect(last).toMatchObject({
        done: true,
        text: '你好，正在补齐并结束。',
        replyId: 'geminiweb_rc_curr',
        sessionId: 'c_stall12345678'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not match an older identical prompt before the pre-send cursor when there is no rc_ yet', async () => {
    vi.useFakeTimers()
    try {
      const preConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_hi_old", ["Hi"], null, [1700000000, 0]], [["rc_hi_old", ["old answer"], null, [1700000001, 0]]]],
          [["r_other", ["Other"], null, [1700000005, 0]], [["rc_other", ["other answer"], null, [1700000006, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/olddup1234567`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [
        [['r_old', ['Hi'], null, [1700000000, 0]], [['rc_old', ['old answer'], null, [1700000001, 0]]]],
        [['r_other', ['Other'], null, [1700000005, 0]], [['rc_other', ['other answer'], null, [1700000006, 0]]]]
      ]]))
      await fetchGeminiWebConversation('acct', 'c_olddup1234567')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/olddup1234567`))

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_olddup1234567',
        clientMessageId: 'msg-olddup',
        text: 'Hi',
        onEvent: (e) => events.push(e)
      })
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_olddup1234567', null, null]], ['']]])))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'activity' && e.activityCode === 'waiting-confirmation')).toBe(true))
      expect(events.some((e) => e.type === 'accepted')).toBe(false)

      await vi.advanceTimersByTimeAsync(12_100)
      await Promise.resolve()
      expect(events.some((e) => e.type === 'stream' && e.text === 'old answer')).toBe(false)
      expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)

      controllerRef.enqueue(new TextEncoder().encode(wrb('hNvQHb', [[[['c_olddup1234567', 'r_hi_new', 'rc_hi_new']], ['new answer']]])))
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'new answer' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps triggering stall checks even when empty heartbeat frames arrive every 10s', async () => {
    vi.useFakeTimers()
    try {
      const preConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_hb0", ["start"], null, [1700000000, 0]], [["rc_hb0", ["ok"], null, [1700000001, 0]]]]]]});</script></html>`
      const updatedConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_hb0", ["start"], null, [1700000000, 0]], [["rc_hb0", ["ok"], null, [1700000001, 0]]]],
          [["r_hb1", ["ping"], null, [1700000010, 0]], [["rc_hb1", ["心跳中补齐的正文"], null, [1700000012, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/hb1234567890`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_hb0', ['earlier'], null, [1700000000, 0]], [['rc_hb0', ['earlier reply'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_hb1234567890')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockImplementation((url) => {
        if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
        if (url.includes('/StreamGenerate')) return Promise.resolve(new Response(body, { status: 200 }))
        if (String(url).includes('rpcids=hNvQHb')) {
          return Promise.resolve(rpcConvResponse([null, [
            [['r_hb0', ['earlier'], null, [1700000000, 0]], [['rc_hb0', ['earlier reply'], null, [1700000001, 0]]]],
            [['r_hb1', ['ping'], null, [1700000010, 0]], [['rc_hb1', ['心跳中补齐的正文'], null, [1700000012, 0]]]]
          ]]))
        }
        return Promise.resolve(htmlResponse(updatedConvHtml, `${GEMINI_WEB_ORIGIN}/app/hb1234567890`))
      })

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_hb1234567890',
        clientMessageId: 'msg-hb',
        text: 'ping',
        onEvent: (e) => events.push(e)
      })
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_hb1234567890', 'r_hb1', 'rc_hb1']], ['心跳']]])))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === '心跳')).toBe(true))

      // Send empty housekeeping frames every 10s; stall check must still fire at 12s.
      await vi.advanceTimersByTimeAsync(10_000)
      controllerRef.enqueue(new TextEncoder().encode(encodeChunk([])))
      await vi.advanceTimersByTimeAsync(2_100)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === '心跳中补齐的正文' && !e.done)).toBe(true))
      expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('rpcids=hNvQHb')).length).toBeGreaterThanOrEqual(1)

      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: '心跳中补齐的正文' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents a late read-only stall history fetch from rolling back a newer completed cursor', async () => {
    vi.useFakeTimers()
    try {
      const staleConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_1", ["one"], null, [1700000000, 0]], [["rc_1", ["ans1"], null, [1700000001, 0]]]]]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(staleConvHtml, `${GEMINI_WEB_ORIGIN}/app/race123456789`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_1', ['one'], null, [1700000000, 0]], [['rc_1', ['ans1'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_race123456789')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      let resolveStale!: (res: Response) => void
      fetchRpc.mockImplementation((url) => {
        if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
        if (url.includes('/StreamGenerate')) return Promise.resolve(new Response(body, { status: 200 }))
        return new Promise((r) => { resolveStale = r })
      })

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_race123456789',
        clientMessageId: 'msg-race',
        text: 'two',
        onEvent: (e) => events.push(e)
      })
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_race123456789', 'r_2', 'rc_2']], ['part']]])))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === 'part')).toBe(true))

      // Trigger stall poll at 12s (stays pending).
      await vi.advanceTimersByTimeAsync(12_000)
      await vi.waitFor(() => expect(resolveStale).toBeDefined())

      // Stream finishes at 12001ms with r_2/rc_2.
      controllerRef.enqueue(new TextEncoder().encode(wrb('hNvQHb', [[[['c_race123456789', 'r_2', 'rc_2']], ['part complete']]])))
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

      // Late stale history (r_1/rc_1) arrives afterwards.
      resolveStale(htmlResponse(staleConvHtml, `${GEMINI_WEB_ORIGIN}/app/race123456789`))
      await Promise.resolve()
      await Promise.resolve()

      // Next POST must still send r_2/rc_2, not r_1/rc_1.
      fetchRpc.mockReset()
      fetchRpc.mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_race123456789', 'r_3', 'rc_3']], ['third']]])
      ]))
      const followEvents: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_race123456789',
        clientMessageId: 'msg-race-3',
        text: 'three',
        onEvent: (e) => followEvents.push(e)
      })
      await vi.waitFor(() => expect(followEvents.some((e) => e.type === 'stream' && e.done)).toBe(true))
      const [, req] = fetchRpc.mock.lastCall!
      const freq = JSON.parse(new URLSearchParams(String(req.body)).get('f.req')!)
      expect(JSON.parse(freq[1])[2].slice(0, 3)).toEqual(['c_race123456789', 'r_2', 'rc_2'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents an in-flight preload from polluting cache after clearGeminiWebAccountState', async () => {
    const oldAppHtml = APP_HTML.replace('at-fixture-token', 'old-account-token')
    const newAppHtml = APP_HTML.replace('at-fixture-token', 'new-account-token')
    let resolveOldBoot!: (res: Response) => void
    let resolveOldConv!: (res: Response) => void
    const oldConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"old-tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_old_acct", ["old"], null, [1700000000, 0]], [["rc_old_acct", ["old reply"], null, [1700000001, 0]]]]]]});</script></html>`

    fetchRpc.mockImplementation((url) => {
      if (url.includes('/app/gen1234567890')) return new Promise((r) => { resolveOldConv = r })
      if (url.includes('rpcids=hNvQHb')) return Promise.resolve(rpcConvResponse([null, []]))
      return new Promise((r) => { resolveOldBoot = r })
    })

    const oldPreload = preloadGeminiWebSession('acct', { conversationId: 'c_gen1234567890' })
    await vi.waitFor(() => {
      expect(resolveOldBoot).toBeDefined()
      expect(resolveOldConv).toBeDefined()
    })

    // User clears/switches account on the same slot.
    clearGeminiWebAccountState('acct')

    // Old requests complete after reset.
    resolveOldBoot(htmlResponse(oldAppHtml))
    resolveOldConv(htmlResponse(oldConvHtml, `${GEMINI_WEB_ORIGIN}/app/gen1234567890`))
    await expect(oldPreload).resolves.toEqual({ ready: false, bootstrapWarmed: false, cursorWarmed: false })

    // New login must fetch fresh bootstrap and must NOT inherit old-account-token or r_old_acct.
    fetchRpc.mockReset()
    fetchRpc.mockImplementation((url) => {
      if (url.endsWith('/app')) return Promise.resolve(htmlResponse(newAppHtml))
      return Promise.resolve(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_newacct123456', 'r_new_acct', 'rc_new_acct']], ['fresh']]])
      ]))
    })
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-new-acct',
      text: 'hello',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const streamCall = fetchRpc.mock.calls.find(([u]) => u.includes('/StreamGenerate'))
    expect(streamCall).toBeDefined()
    expect(new URLSearchParams(String(streamCall![1].body)).get('at')).toBe('new-account-token')
  })

  it('skips repeated prompt from pre-send turn during recovery until the new turn appears', async () => {
    vi.useFakeTimers()
    try {
      const preConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_prev", ["ok"], null, [1700000000, 0]], [["rc_prev", ["stale reply"], null, [1700000001, 0]]]]]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/dup1234567890`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_prev', ['ok'], null, [1700000000, 0]], [['rc_prev', ['stale reply'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_dup1234567890')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      // First stall check still only sees the pre-send turn -> must NOT emit stale reply.
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/dup1234567890`))

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_dup1234567890',
        clientMessageId: 'msg-dup',
        text: 'ok',
        onEvent: (e) => events.push(e)
      })
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_dup1234567890', 'r_new', 'rc_new']], ['partial']]])))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === 'partial')).toBe(true))

      await vi.advanceTimersByTimeAsync(12_100)
      await Promise.resolve()
      expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
      expect(events.some((e) => e.type === 'stream' && e.text === 'stale reply')).toBe(false)

      // Finish normally.
      controllerRef.enqueue(new TextEncoder().encode(wrb('hNvQHb', [[[['c_dup1234567890', 'r_new', 'rc_new']], ['partial done']]])))
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'partial done' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('PR #146 review regressions (client & IPC)', () => {
  beforeEach(() => {
    fetchRpc.mockReset()
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
  })
  afterEach(() => {
    cancelGeminiWebRun('acct')
  })

  it('emits a terminal 502 error instead of hanging on a housekeeping-only new-chat stream', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + encodeChunk([['di', 1], ['af.httprm', 1, 'ok']])
    ]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', clientMessageId: 'msg-empty', text: 'Hi', onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      error: { status: 502, message: expect.stringContaining('no StreamGenerate payload') }
    })
  })

  it('emits a terminal 502 error on an empty existing-chat stream when history recovery finds no reply', async () => {
    const emptyConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_u1", ["Earlier"], null, [1700000000, 0]], [["rc_a1", ["Earlier reply"], null, [1700000001, 0]]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(htmlResponse(emptyConvHtml, `${GEMINI_WEB_ORIGIN}/app/empty123456789`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Earlier'], null, [1700000000, 0]], [['rc_a1', ['Earlier reply'], null, [1700000001, 0]]]]]]))
    await fetchGeminiWebConversation('acct', 'c_empty123456789')
    fetchRpc.mockClear()

    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [])
    ]))
    for (let i = 0; i < 3; i++) {
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Earlier'], null, [1700000000, 0]], [['rc_a1', ['Earlier reply'], null, [1700000001, 0]]]]]]))
    }
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_empty123456789',
      clientMessageId: 'msg-empty-existing', text: 'New question', onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true), { timeout: 6000 })
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true, error: { status: 502, message: expect.stringContaining('no StreamGenerate payload') }
    })
    // Exactly 3 recovery fetches (no duplicate loop in catch).
    expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('rpcids=hNvQHb'))).toHaveLength(3)
  })

  it('surfaces first-frame null-payload 401 before acceptance with HTTP status and neutral activity text', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + encodeChunk([['wrb.fr', 'hNvQHb', null, null, null, 401]])
    ]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', clientMessageId: 'msg-401', text: 'Hi', onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.find((e) => e.type === 'activity' && e.busy)).toMatchObject({ activityText: null })
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true, error: { status: 401, message: expect.stringContaining('HTTP 401') }
    })
  })

  it('normalizes bare conversation IDs in rename and delete and clears the normalized cursor', async () => {
    const convHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_u1", ["Hi"], null, [1700000000, 0]], [["rc_a1", ["Hello!"], null, [1700000001, 0]]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(htmlResponse(convHtml))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Hi'], null, [1700000000, 0]], [['rc_a1', ['Hello!'], null, [1700000001, 0]]]]]]))
    await fetchGeminiWebConversation('acct', 'bare1234567890')

    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n${wrb('MUAZcd', [null, ['c_bare1234567890', 'Renamed']])}`))
    await renameGeminiWebConversation('acct', 'bare1234567890', 'Renamed')
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n${wrb('GzXR5e', [])}`))
    await deleteGeminiWebConversation('acct', 'bare1234567890')

    const payloads = fetchRpc.mock.calls
      .filter(([, req]) => req.method === 'POST')
      .map(([, req]) => {
        const outer = JSON.parse(new URLSearchParams(String(req.body)).get('f.req')!)
        return [outer[0][0][0], JSON.parse(outer[0][0][1])]
      })
    expect(payloads).toEqual([
      ['hNvQHb', ['c_bare1234567890', 50, null, 1, [1], [4], null, 1]],
      ['MUAZcd', [null, [['title']], ['c_bare1234567890', 'Renamed']]],
      ['GzXR5e', ['c_bare1234567890']]
    ])

    // Cursor was cleared: next send must re-read hNvQHb before posting.
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_u1', ['Hi'], null, [1700000000, 0]], [['rc_a1', ['Hello!'], null, [1700000001, 0]]]]]]))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_bare1234567890', 'r_2', 'rc_2']], ['Next']]])
    ]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'bare1234567890', text: 'Again', onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('rpcids=hNvQHb')).length).toBeGreaterThanOrEqual(2)
  })

  it('fetches allowlisted Google media through the partition and follows same-allowlist redirects', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    fetchRpc
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: 'https://storage.googleapis.com/gemini-bucket/out.bin' }
      }))
      .mockResolvedValueOnce(new Response(pngBytes, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' }
      }))

    const media = await fetchGeminiWebMedia('acct', 'https://lh3.googleusercontent.com/img-1')
    expect(fetchRpc).toHaveBeenCalledTimes(2)
    expect(fetchRpc.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include', redirect: 'manual' })
    expect(fetchRpc.mock.calls[1]?.[0]).toBe('https://storage.googleapis.com/gemini-bucket/out.bin')
    expect(media).toEqual({
      dataBase64: Buffer.from(pngBytes).toString('base64'),
      mimeType: 'image/png',
      filename: 'out.bin'
    })
  })

  it('rejects disallowed media hosts, credential-bearing URLs, and cross-host redirects without fetching them', async () => {
    const { fetchGeminiWebMedia: fetchMedia } = await import('./geminiWebClient')
    await expect(fetchMedia('acct', 'https://evil.com/a.png')).rejects.toMatchObject({ status: 400 })
    await expect(fetchMedia('acct', 'http://lh3.googleusercontent.com/a.png')).rejects.toMatchObject({ status: 400 })
    await expect(fetchMedia('acct', 'https://googleusercontent.com.evil.com/a.png')).rejects.toMatchObject({ status: 400 })
    expect(fetchRpc).not.toHaveBeenCalled()

    fetchRpc.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { location: 'https://evil.com/steal' }
    }))
    await expect(fetchMedia('acct', 'https://lh3.googleusercontent.com/redirect-out')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('disallowed host')
    })
    expect(fetchRpc).toHaveBeenCalledTimes(1)
  })

  it('caps media downloads by Content-Length and by streamed bytes', async () => {
    const { fetchGeminiWebMedia: fetchMedia } = await import('./geminiWebClient')
    const cancelBody = vi.fn(async () => undefined)
    fetchRpc.mockResolvedValueOnce({
      ok: true, status: 200,
      headers: new Headers({ 'content-length': '999' }),
      body: { cancel: cancelBody }
    } as unknown as Response)
    await expect(fetchMedia('acct', 'https://lh3.googleusercontent.com/huge', undefined, 100)).rejects.toMatchObject({ status: 413 })
    expect(cancelBody).toHaveBeenCalled()

    const chunks = [new Uint8Array(60), new Uint8Array(60)]
    fetchRpc.mockResolvedValueOnce(streamResponseRaw(chunks))
    await expect(fetchMedia('acct', 'https://lh3.googleusercontent.com/chunked', undefined, 100)).rejects.toMatchObject({ status: 413 })
  })
})

function streamResponseRaw(chunks: Uint8Array[]): Response {
  const queue = [...chunks]
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => {
          const next = queue.shift()
          return { done: !next, value: next }
        },
        cancel: async () => undefined,
        releaseLock: () => undefined
      })
    }
  } as unknown as Response
}

describe('Gemini Web attachment uploads', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30])
  const pngBase64 = Buffer.from(pngBytes).toString('base64')

  beforeEach(() => {
    fetchRpc.mockReset()
    getCookies.mockReset()
    getCookies.mockResolvedValue([
      { name: 'SAPISID', value: 'fixture-sapisid' },
      { name: '__Secure-1PSID', value: 'fixture-1psid' }
    ])
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
  })

  afterEach(() => {
    cancelGeminiWebRun('acct')
  })

  it('runs Scotty start -> upload, finalize inside the account partition with SAPISIDHASH and strict upload URL allowlisting', async () => {
    const sessionUrl = 'https://content-push.googleapis.com/upload/?authuser=2&upload_id=session-fixture&upload_protocol=resumable'
    fetchRpc
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': sessionUrl }
      }))
      .mockResolvedValueOnce(new Response('/contrib/gemini/uploaded-png-token\n', {
        status: 200,
        headers: { 'x-goog-upload-status': 'final' }
      }))

    const refs = await uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ], { authUser: '2' })

    expect(refs).toEqual([{ fileId: '/contrib/gemini/uploaded-png-token', name: 'shot.png', mimeType: 'image/png' }])
    expect(fetchRpc).toHaveBeenCalledTimes(2)
    const [startUrl, startReq] = fetchRpc.mock.calls[0]!
    expect(startUrl).toBe('https://content-push.googleapis.com/upload/?authuser=2')
    expect(startReq.credentials).toBe('include')
    expect(startReq.redirect).toBe('error')
    expect(startReq.body).toBeUndefined()
    const startHeaders = new Headers(startReq.headers)
    expect(startHeaders.get('authorization')).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40}/)
    expect(startHeaders.get('push-id')).toBe('feeds/mcudyrk2a4khkz')
    expect(startHeaders.get('x-tenant-id')).toBe('bard-storage')
    expect(startHeaders.get('x-goog-upload-command')).toBe('start')
    expect(startHeaders.get('x-goog-upload-header-content-length')).toBe(String(pngBytes.byteLength))
    expect(startHeaders.get('x-goog-upload-header-content-type')).toBe('image/png')

    const [finalUrl, finalReq] = fetchRpc.mock.calls[1]!
    expect(finalUrl).toBe(sessionUrl)
    const finalHeaders = new Headers(finalReq.headers)
    expect(finalHeaders.get('push-id')).toBe('feeds/mcudyrk2a4khkz')
    expect(finalHeaders.get('x-goog-upload-command')).toBe('upload, finalize')
    expect(finalHeaders.get('x-goog-upload-offset')).toBe('0')
    expect(new Uint8Array(finalReq.body as Uint8Array)).toEqual(pngBytes)
  })

  it('refuses to send image bytes when x-goog-upload-url points outside the allowlist', async () => {
    fetchRpc.mockResolvedValueOnce(new Response(null, {
      status: 200,
      headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': 'https://evil.example/collect' }
    }))
    await expect(uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ])).rejects.toMatchObject({ status: 502, code: 'UPLOAD_HOST_BLOCKED' })
    expect(fetchRpc).toHaveBeenCalledOnce()
    expect(fetchRpc.mock.calls[0]?.[1]?.body).toBeUndefined()
  })

  it('validates every attachment (including magic bytes) before making any upload request', async () => {
    const disguisedPdf = Buffer.from('%PDF-1.7\nnot-an-image').toString('base64')
    await expect(uploadGeminiWebAttachments('acct', [
      { name: 'ok.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 },
      { name: 'fake.png', mimeType: 'image/png', size: 22, dataBase64: disguisedPdf }
    ])).rejects.toMatchObject({ status: 415, code: 'UNSUPPORTED_TYPE' })
    expect(fetchRpc).not.toHaveBeenCalled()
  })

  it.each([
    [401, 'UPLOAD_UNAUTHORIZED'],
    [403, 'UPLOAD_UNAUTHORIZED'],
    [413, 'TOO_LARGE'],
    [415, 'UNSUPPORTED_TYPE'],
    [429, 'RATE_LIMITED'],
    [500, 'UPLOAD_FAILED']
  ] as const)('maps upload HTTP %i to code %s', async (httpStatus, code) => {
    fetchRpc.mockResolvedValueOnce(new Response('error', { status: httpStatus }))
    await expect(uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ])).rejects.toMatchObject({ status: httpStatus, code })
  })

  it('maps upload transport failures to 504 NETWORK and aborts cleanly via AbortSignal', async () => {
    fetchRpc.mockRejectedValueOnce(new Error('socket hang up'))
    await expect(uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ])).rejects.toMatchObject({ status: 504, code: 'NETWORK' })

    const controller = new AbortController()
    controller.abort()
    await expect(uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ], { signal: controller.signal })).rejects.toMatchObject({ status: 499, code: 'ABORTED' })
  })

  it('throws the standalone localized timeout message on start and finalize timeouts so desktopNotice translates it', async () => {
    const standaloneTimeout = 'Gemini 网页版图片上传超时，请检查网络或账号代理后重试'
    const timeoutError = () => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
    fetchRpc.mockRejectedValueOnce(timeoutError())
    const startErr = await uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ]).catch((e: unknown) => e)
    expect(startErr).toMatchObject({ status: 504, code: 'NETWORK', message: standaloneTimeout })
    expect(desktopNotices[(startErr as Error).message]).toBe(
      'Gemini Web image upload timed out. Check your network or account proxy and try again.'
    )

    fetchRpc
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: {
          'x-goog-upload-status': 'active',
          'x-goog-upload-url': 'https://content-push.googleapis.com/upload/?upload_id=slow&upload_protocol=resumable'
        }
      }))
      .mockRejectedValueOnce(timeoutError())
    const finalizeErr = await uploadGeminiWebAttachments('acct', [
      { name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }
    ]).catch((e: unknown) => e)
    expect(finalizeErr).toMatchObject({ status: 504, code: 'NETWORK', message: standaloneTimeout })
    expect(desktopNotices[(finalizeErr as Error).message]).toBe(
      'Gemini Web image upload timed out. Check your network or account proxy and try again.'
    )
  })

  it('uploads attachments before StreamGenerate, emits uploading activity, and encodes file refs in inner[0][3]', async () => {
    const sessionUrl = 'https://content-push.googleapis.com/upload/?upload_id=turn-upload&upload_protocol=resumable'
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': sessionUrl }
      }))
      .mockResolvedValueOnce(new Response('https://lh3.googleusercontent.com/uploaded-shot=png', {
        status: 200,
        headers: { 'x-goog-upload-status': 'final' }
      }))
      .mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_att1234567890', 'r_att', 'rc_att']], ['I see a test image.']]])
      ]))

    const events: GeminiWebTurnEvent[] = []
    let acceptedBeforeStreamFetch = false
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-att',
      text: 'What is in this image?',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: (event) => {
        if (event.type === 'accepted' && fetchRpc.mock.calls.length < 4) acceptedBeforeStreamFetch = true
        events.push(event)
      }
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    expect(acceptedBeforeStreamFetch).toBe(false)
    expect(events.some((e) => e.type === 'activity' && e.activityCode === 'uploading' && e.busy)).toBe(true)
    expect(events.filter((e) => e.type === 'accepted')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'I see a test image.' })

    const [streamUrl, streamReq] = fetchRpc.mock.calls[3]!
    expect(streamUrl).toContain('/StreamGenerate')
    const inner = JSON.parse(JSON.parse(new URLSearchParams(String(streamReq.body)).get('f.req')!)[1])
    expect(inner[0][0]).toBe('What is in this image?')
    expect(inner[0][3]).toEqual([
      [['https://lh3.googleusercontent.com/uploaded-shot=png', 1, null, 'image/png'], 'shot.png', null, null, null, null, null, null, [0]]
    ])
  })

  it('allows sending an image without prompt text', async () => {
    const sessionUrl = 'https://content-push.googleapis.com/upload/?upload_id=img-only&upload_protocol=resumable'
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': sessionUrl }
      }))
      .mockResolvedValueOnce(new Response('/contrib/gemini/img-only', {
        status: 200,
        headers: { 'x-goog-upload-status': 'final' }
      }))
      .mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_imgonly123456', 'r_1', 'rc_1']], ['A red square.']]])
      ]))

    const events: GeminiWebTurnEvent[] = []
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-img-only',
      text: '',
      attachments: [{ name: 'square.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: (e) => events.push(e)
    })).resolves.toMatchObject({ messageId: 'msg-img-only' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const [, streamReq] = fetchRpc.mock.calls[3]!
    const inner = JSON.parse(JSON.parse(new URLSearchParams(String(streamReq.body)).get('f.req')!)[1])
    expect(inner[0][0]).toBe('')
    expect(inner[0][3]).toEqual([
      [['/contrib/gemini/img-only', 1, null, 'image/png'], 'square.png', null, null, null, null, null, null, [0]]
    ])
  })

  it('aborts an in-flight upload on cancelGeminiWebRun without calling StreamGenerate or emitting accepted', async () => {
    let uploadSignal: RequestInit['signal']
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockImplementationOnce((_url, opts) => new Promise<Response>((_resolve, reject) => {
        uploadSignal = opts.signal
        opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      }))

    const events: GeminiWebTurnEvent[] = []
    const run = sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-upload-abort',
      text: 'Cancel this upload',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(uploadSignal).toBeDefined())
    cancelGeminiWebRun('acct')
    await expect(run).rejects.toMatchObject({ status: 499 })
    expect(uploadSignal?.aborted).toBe(true)
    expect(fetchRpc).toHaveBeenCalledTimes(2)
    expect(fetchRpc.mock.calls.some(([u]) => u.includes('/StreamGenerate'))).toBe(false)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.some((e) => e.type === 'stream' && e.done && e.error?.status === 499)).toBe(true)
  })

  it('recovers an image-only turn reply from history when StreamGenerate drops without frames', async () => {
    const initialConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_prev", ["Earlier"], null, [1700000000, 0]], [["rc_prev", ["Earlier reply"], null, [1700000001, 0]]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(htmlResponse(initialConvHtml, `${GEMINI_WEB_ORIGIN}/app/imgrec12345678`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_prev', ['Earlier'], null, [1700000000, 0]], [['rc_prev', ['Earlier reply'], null, [1700000001, 0]]]]]]))
    await fetchGeminiWebConversation('acct', 'c_imgrec12345678')
    fetchRpc.mockClear()

    const updatedConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [
        [["r_prev", ["Earlier"], null, [1700000000, 0]], [["rc_prev", ["Earlier reply"], null, [1700000001, 0]]]],
        [["r_img_only", ["", [["https://lh3.googleusercontent.com/uploaded-shot=png", 640, 480]]], null, [1700000010, 0]], [["rc_img_ans", ["A red square."], null, [1700000012, 0]]]]
      ]]});</script></html>`
    const sessionUrl = 'https://content-push.googleapis.com/upload/?upload_id=img-rec&upload_protocol=resumable'
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': sessionUrl }
      }))
      .mockResolvedValueOnce(new Response('/contrib/gemini/img-rec', {
        status: 200,
        headers: { 'x-goog-upload-status': 'final' }
      }))
      .mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + encodeChunk([['di', 1], ['af.httprm', 1, 'ok']])
      ]))
    for (let i = 0; i < 3; i++) {
      fetchRpc.mockResolvedValueOnce(htmlResponse(updatedConvHtml, `${GEMINI_WEB_ORIGIN}/app/imgrec12345678`))
    }

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: 'c_imgrec12345678',
      clientMessageId: 'msg-img-rec',
      text: '',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const last = events.filter((e) => e.type === 'stream').at(-1)
    expect(last).toMatchObject({ done: true, text: 'A red square.', sessionId: 'c_imgrec12345678' })
    expect(last && 'error' in last ? last.error : undefined).toMatchObject({
      status: 502,
      code: 'STREAM_INTERRUPTED'
    })
  })

  it('emits exactly one STREAM_INTERRUPTED terminal event when wrb.fr [] gets history Answer at 12s then EOF at 12.5s', async () => {
    vi.useFakeTimers()
    try {
      const preConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]]]]});</script></html>`
      const updatedConvHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]],
          [["r_1", ["Q1"], null, [1700000010, 0]], [["rc_1", ["Answer"], null, [1700000012, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preConvHtml, `${GEMINI_WEB_ORIGIN}/app/eof1234567890`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_0', ['Q0'], null, [1700000000, 0]], [['rc_0', ['A0'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_eof1234567890')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockImplementation((url) => {
        if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
        if (url.includes('/StreamGenerate')) return Promise.resolve(new Response(body, { status: 200 }))
        if (String(url).includes('rpcids=hNvQHb')) {
          return Promise.resolve(rpcConvResponse([null, [
            [['r_0', ['Q0'], null, [1700000000, 0]], [['rc_0', ['A0'], null, [1700000001, 0]]]],
            [['r_1', ['Q1'], null, [1700000010, 0]], [['rc_1', ['Answer'], null, [1700000012, 0]]]]
          ]]))
        }
        return Promise.resolve(htmlResponse(updatedConvHtml, `${GEMINI_WEB_ORIGIN}/app/eof1234567890`))
      })

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        sessionId: 'c_eof1234567890',
        clientMessageId: 'msg-eof-hang',
        text: 'Q1',
        onEvent: (e) => events.push(e)
      })
      // Inner empty wrb.fr [] payload -> accumulator.snapshot() is null.
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [])))
      await vi.advanceTimersByTimeAsync(12_100)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === 'Answer' && !e.done)).toBe(true))

      await vi.advanceTimersByTimeAsync(400)
      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

      const terminals = events.filter((e) => e.type === 'stream' && e.done)
      expect(terminals).toHaveLength(1)
      expect(terminals[0]).toMatchObject({
        done: true,
        text: 'Answer',
        error: { status: 502, code: 'STREAM_INTERRUPTED' }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('never emits geminiweb_rc_pending across consecutive turns that start with [[sid, r_N]] metadata frames', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [['c_meta123456789', 'r_1']]),
      wrb('hNvQHb', [[[['c_meta123456789', 'r_1', 'rc_1']], ['First reply']]])
    ]))
    const events1: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', clientMessageId: 'm1', text: 'Q1', onEvent: (e) => events1.push(e)
    })
    await vi.waitFor(() => expect(events1.some((e) => e.type === 'stream' && e.done)).toBe(true))

    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [['c_meta123456789', 'r_2']]),
      wrb('hNvQHb', [[[['c_meta123456789', 'r_2', 'rc_2']], ['Second reply']]])
    ]))
    const events2: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_meta123456789', clientMessageId: 'm2', text: 'Q2', onEvent: (e) => events2.push(e)
    })
    await vi.waitFor(() => expect(events2.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const ids1 = new Set(events1.filter((e) => e.type === 'stream').map((e) => e.replyId))
    const ids2 = new Set(events2.filter((e) => e.type === 'stream').map((e) => e.replyId))
    expect([...ids1]).toEqual(['geminiweb_rc_1'])
    expect([...ids2]).toEqual(['geminiweb_rc_2'])
    expect([...ids1, ...ids2]).not.toContain('geminiweb_rc_pending')
  })

  it('commits the matched turn cursor (r_2/rc_2) from history recovery so the follow-up POST threads onto it', async () => {
    const turn1Html = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_1", ["Q1"], null, [1700000000, 0]], [["rc_1", ["A1"], null, [1700000001, 0]]]]]]});</script></html>`

    fetchRpc.mockResolvedValueOnce(htmlResponse(turn1Html, `${GEMINI_WEB_ORIGIN}/app/currec12345678`))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_1', ['Q1'], null, [1700000000, 0]], [['rc_1', ['A1'], null, [1700000001, 0]]]]]]))
    await fetchGeminiWebConversation('acct', 'c_currec12345678')
    fetchRpc.mockClear()

    // Turn 2: stream drops with only inner wrb.fr [] -> recovered via history -> commits r_2/rc_2.
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([")]}'\n\n" + wrb('hNvQHb', [])]))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [
      [['r_1', ['Q1'], null, [1700000000, 0]], [['rc_1', ['A1'], null, [1700000001, 0]]]],
      [['r_2', ['Q2'], null, [1700000010, 0]], [['rc_2', ['Recovered A2'], null, [1700000012, 0]]]]
    ]]))
    const events2: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_currec12345678',
      clientMessageId: 'msg-cur-2', text: 'Q2', onEvent: (e) => events2.push(e)
    })
    await vi.waitFor(() => expect(events2.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(events2.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true, text: 'Recovered A2', error: { code: 'STREAM_INTERRUPTED' }
    })

    // Turn 3: must send ['c_currec12345678', 'r_2', 'rc_2'], NOT r_1/rc_1.
    fetchRpc.mockReset()
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_currec12345678', 'r_3', 'rc_3']], ['A3']]])
    ]))
    const events3: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_currec12345678',
      clientMessageId: 'msg-cur-3', text: 'Q3', onEvent: (e) => events3.push(e)
    })
    await vi.waitFor(() => expect(events3.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const [, req3] = fetchRpc.mock.lastCall!
    const freq3 = JSON.parse(new URLSearchParams(String(req3.body)).get('f.req')!)
    expect(JSON.parse(freq3[1])[2].slice(0, 3)).toEqual(['c_currec12345678', 'r_2', 'rc_2'])
  })

  it('starts the 12s first-text read-only check after headers on an existing session even before accepted', async () => {
    vi.useFakeTimers()
    try {
      const preHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]]]]});</script></html>`
      const updatedHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]],
          [["r_1", ["Q1"], null, [1700000010, 0]], [["rc_1", ["First text from history"], null, [1700000012, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preHtml, `${GEMINI_WEB_ORIGIN}/app/hdr1234567890`))
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_0', ['Q0'], null, [1700000000, 0]], [['rc_0', ['A0'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_hdr1234567890')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockImplementation((url) => {
        if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
        if (url.includes('/StreamGenerate')) return Promise.resolve(new Response(body, { status: 200 }))
        if (String(url).includes('rpcids=hNvQHb')) {
          return Promise.resolve(rpcConvResponse([null, [
            [['r_0', ['Q0'], null, [1700000000, 0]], [['rc_0', ['A0'], null, [1700000001, 0]]]],
            [['r_1', ['Q1'], null, [1700000010, 0]], [['rc_1', ['First text from history'], null, [1700000012, 0]]]]
          ]]))
        }
        return Promise.resolve(htmlResponse(updatedHtml, `${GEMINI_WEB_ORIGIN}/app/hdr1234567890`))
      })

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_hdr1234567890',
        clientMessageId: 'msg-hdr', text: 'Q1', onEvent: (e) => events.push(e)
      })
      // Complete silence after HTTP 200 headers.
      await vi.advanceTimersByTimeAsync(12_100)
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === 'First text from history' && !e.done)).toBe(true))
      expect(fetchRpc.mock.calls.filter(([u]) => u.includes('/StreamGenerate'))).toHaveLength(1)

      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      expect(events.filter((e) => e.type === 'stream' && e.done)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips ambiguous history recovery when multiple new user turns appear without known r_/rc_, and ignores conflicting longer history text', async () => {
    vi.useFakeTimers()
    try {
      const preHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]]]]});</script></html>`
      const multiTurnHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]],
          [["r_other_win", ["Other"], null, [1700000005, 0]], [["rc_other_win", ["Wrong"], null, [1700000006, 0]]]],
          [["r_mine", ["Q1"], null, [1700000010, 0]], [["rc_mine", ["Maybe"], null, [1700000012, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockResolvedValueOnce(htmlResponse(preHtml, `${GEMINI_WEB_ORIGIN}/app/amb1234567890`))
      // The pre-send RPC must agree with preHtml. r_mine only appears after the POST.
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, [[['r_0', ['Q0'], null, [1700000000, 0]], [['rc_0', ['A0'], null, [1700000001, 0]]]]]]))
      await fetchGeminiWebConversation('acct', 'c_amb1234567890')
      fetchRpc.mockClear()

      let controllerRef!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controllerRef = controller }
      })
      fetchRpc.mockImplementation((url) => {
        if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
        if (url.includes('/StreamGenerate')) return Promise.resolve(new Response(body, { status: 200 }))
        return Promise.resolve(htmlResponse(multiTurnHtml, `${GEMINI_WEB_ORIGIN}/app/amb1234567890`))
      })

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_amb1234567890',
        clientMessageId: 'msg-amb', text: 'Q1', onEvent: (e) => events.push(e)
      })
      await vi.advanceTimersByTimeAsync(12_100)
      await Promise.resolve()
      expect(events.some((e) => e.type === 'stream' && (e.text === 'Wrong' || e.text === 'Maybe'))).toBe(false)

      // Live stream delivers real content with real r_mine/rc_mine, then conflicting history arrives -> ignored.
      const conflictHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
        <script>AF_initDataCallback({key: 'ds:1', data:[null, [
          [["r_0", ["Q0"], null, [1700000000, 0]], [["rc_0", ["A0"], null, [1700000001, 0]]]],
          [["r_mine", ["Q1"], null, [1700000010, 0]], [["rc_mine", ["CONFLICTING LONGER TEXT"], null, [1700000012, 0]]]]
        ]]});</script></html>`
      fetchRpc.mockImplementation((url) => {
        if (url.includes('/app/amb1234567890')) return Promise.resolve(htmlResponse(conflictHtml, `${GEMINI_WEB_ORIGIN}/app/amb1234567890`))
        return Promise.resolve(htmlResponse(APP_HTML))
      })
      controllerRef.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_amb1234567890', 'r_mine', 'rc_mine']], ['Authoritative']]])))
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.text === 'Authoritative')).toBe(true))
      await vi.advanceTimersByTimeAsync(12_100)
      await Promise.resolve()
      expect(events.some((e) => e.type === 'stream' && e.text === 'CONFLICTING LONGER TEXT')).toBe(false)

      controllerRef.close()
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
      expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'Authoritative' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces concurrent prepare calls across history, preload, and send into 1 proxy check and 1 cookie batch', async () => {
    const convHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_c0", ["Q0"], null, [1700000000, 0]], [["rc_c0", ["A0"], null, [1700000001, 0]]]]]]});</script></html>`
    let releaseProxy!: () => void
    applyProxy.mockReset()
    applyProxy.mockImplementationOnce(() => new Promise<undefined>((r) => { releaseProxy = () => r(undefined) }))
    getCookies.mockClear()
    fetchRpc.mockImplementation((url) => {
      if (url.includes('/app/coal123456789')) return Promise.resolve(htmlResponse(convHtml, `${GEMINI_WEB_ORIGIN}/app/coal123456789`))
      if (url.endsWith('/app')) return Promise.resolve(htmlResponse(APP_HTML))
      return Promise.resolve(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_coal123456789', 'r_c1', 'rc_c1']], ['Coalesced']]])
      ]))
    })

    const events: GeminiWebTurnEvent[] = []
    const pConv = fetchGeminiWebConversation('acct', 'c_coal123456789')
    const pPreload = preloadGeminiWebSession('acct')
    const pSend = sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_coal123456789',
      clientMessageId: 'msg-coal', text: 'Q1', onEvent: (e) => events.push(e)
    })

    await vi.waitFor(() => expect(releaseProxy).toBeDefined())
    releaseProxy()
    await Promise.all([pConv, pPreload, pSend])
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    expect(applyProxy).toHaveBeenCalledTimes(1)
    expect(getCookies.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('prevents a stale preload from overwriting bootstrap cache after forceRefresh', async () => {
    const staleHtml = APP_HTML.replace('at-fixture-token', 'stale-token')
    const freshHtml = APP_HTML.replace('at-fixture-token', 'fresh-token')
    let resolveStale!: (res: Response) => void
    let callCount = 0
    fetchRpc.mockImplementation((url) => {
      if (url.endsWith('/app')) {
        callCount += 1
        if (callCount === 1) return new Promise((r) => { resolveStale = r })
        return Promise.resolve(htmlResponse(freshHtml))
      }
      return Promise.resolve(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_ver1234567890', 'r_v1', 'rc_v1']], ['ok']]])
      ]))
    })

    const stalePreload = preloadGeminiWebSession('acct')
    await vi.waitFor(() => expect(resolveStale).toBeDefined())

    // Force-refresh writes fresh-token and bumps the key epoch.
    const refreshed = await fetchGeminiWebBootstrap('acct', { forceRefresh: true })
    expect(refreshed.bootstrap.atToken).toBe('fresh-token')

    // Stale preload resolves late -> must NOT overwrite fresh-token in cache.
    resolveStale(htmlResponse(staleHtml))
    await stalePreload

    const after = await fetchGeminiWebBootstrap('acct')
    expect(after.bootstrap.atToken).toBe('fresh-token')
    expect(after.cacheHit).toBe(true)
  })

  it('ignores empty wrb.fr [] for acceptance and logs redacted streamErrorKind on trailing parser error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      fetchRpc
        .mockResolvedValueOnce(htmlResponse(APP_HTML))
        .mockResolvedValueOnce(streamResponse([
          ")]}'\n\n" + wrb('hNvQHb', []),
          wrb('hNvQHb', [[[['c_diag123456789', 'r_d1', 'rc_d1']], ['Hello']]]),
          '42\n[["wrb.fr","hNvQHb","truncated'
        ]))
        .mockResolvedValueOnce(htmlResponse('<html></html>'))

      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        clientMessageId: 'msg-diag-empty',
        text: 'Diag test',
        onEvent: (e) => events.push(e)
      })
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

      const acceptedEvent = events.find((e) => e.type === 'accepted')
      expect(acceptedEvent).toMatchObject({ sessionId: 'c_diag123456789' })
      expect(events.filter((e) => e.type === 'accepted')).toHaveLength(1)

      const streamWarn = warnSpy.mock.calls.find((c) => c[0] === '[gemini-web-stream]')
      expect(streamWarn).toBeDefined()
      const entry = JSON.parse(String(streamWarn![1]))
      expect(entry.streamErrorKind).toBe('PARSER_TRUNCATED')
      expect(entry.isNewChat).toBe(true)
      expect(entry.hadSessionOnAccept).toBe(true)
      expect(entry.eofReason).toBe('ERROR')
      expect(entry.bufferTailLen).toBeGreaterThan(0)
      expect(entry.recoveryOutcome).toBe('MISS')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('fetches otAQ7b models, sends validated model headers, emits reportedModel, and rejects unavailable modelIds', async () => {
    const { fetchGeminiWebModels } = await import('./geminiWebClient')
    const modelPayload = Array.from({ length: 16 }, () => null as unknown)
    modelPayload[15] = [['56fdd199312815e2', 'Flash', 'Fast everyday replies']]
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('otAQ7b', modelPayload)}`, { status: 200 }))
      .mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_mod1234567890', 'r_m1', 'rc_m1']], ['Quick'], ['56fdd199312815e2', null, null, '3.6 Flash']]])
      ]))

    const models = await fetchGeminiWebModels('acct')
    expect(models).toEqual([{ id: '56fdd199312815e2', label: 'Flash', description: 'Fast everyday replies', capacityTail: 1, modelNumber: 1 }])

    // Unavailable modelId must reject instead of silently downgrading
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-bad-model',
      text: 'Hi',
      modelId: 'deadbeefdeadbeef',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 400, code: 'MODEL_UNAVAILABLE' })

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-good-model',
      text: 'Hi',
      modelId: '56fdd199312815e2',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streamCall = fetchRpc.mock.calls.find(([url]) => String(url).includes('/StreamGenerate'))!
    const headers = new Headers(streamCall[1].headers)
    const modelHeaderArr = JSON.parse(headers.get('x-goog-ext-525001261-jspb')!)
    expect(modelHeaderArr[4]).toBe('56fdd199312815e2')
    expect(modelHeaderArr[11]).toBe(1)
    expect(modelHeaderArr[14]).toBe(1)
    expect(modelHeaderArr[15]).toBe(1)
    expect(modelHeaderArr[16]).toMatch(/^[0-9A-F-]{36}$/)
    expect(headers.get('x-goog-ext-73010990-jspb')).toBe('[0,0,0]')
    const inner = JSON.parse(JSON.parse(new URLSearchParams(String(streamCall[1].body)).get('f.req')!)[1])
    expect(inner).toHaveLength(99)
    expect(inner[79]).toBe(1)
    expect(inner[80]).toBe(1)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      requestedModel: 'Flash',
      reportedModel: '3.6 Flash'
    })
  })

  it('freezes the chosen model before awaiting /app so mid-flight pref changes cannot hijack the turn', async () => {
    const { fetchGeminiWebModels, setGeminiWebAccountPrefs } = await import('./geminiWebClient')
    const modelPayload = Array.from({ length: 16 }, () => null as unknown)
    modelPayload[15] = [
      ['56fdd199312815e2', 'Flash', 'Fast'],
      ['e6fa609c3fa255c0', 'Pro', 'Reasoning']
    ]
    let releaseApp!: (r: Response) => void
    fetchRpc.mockImplementation((url) => {
      if (String(url).endsWith('/app')) return new Promise<Response>((r) => { releaseApp = r })
      if (String(url).includes('batchexecute')) {
        return Promise.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', modelPayload)}`, { status: 200 }))
      }
      return Promise.resolve(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_frz1234567890', 'r_f1', 'rc_f1']], ['Done']]])
      ]))
    })

    setGeminiWebAccountPrefs('acct', { modelId: 'e6fa609c3fa255c0', modelLabel: 'Pro' })
    const events: GeminiWebTurnEvent[] = []
    const sendPromise = sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-freeze-model',
      text: 'Test freeze',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(releaseApp).toBeDefined())
    // User switches to Flash WHILE /app is still in flight
    setGeminiWebAccountPrefs('acct', { modelId: '56fdd199312815e2', modelLabel: 'Flash' })
    releaseApp(htmlResponse(APP_HTML))
    await sendPromise
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streamCall = fetchRpc.mock.calls.find(([url]) => String(url).includes('/StreamGenerate'))!
    expect(new Headers(streamCall[1].headers).get('x-goog-ext-525001261-jspb')).toContain('"e6fa609c3fa255c0"')
    expect(await fetchGeminiWebModels('acct')).toHaveLength(2)
  })

  it('reuses cached otAQ7b capacityTail on web-default turns so paid accounts still set inner[49]=40', async () => {
    const { fetchGeminiWebModels } = await import('./geminiWebClient')
    const modelPayload = Array.from({ length: 18 }, () => null as unknown)
    modelPayload[15] = [['e6fa609c3fa255c0', 'Neon', 'Deep analysis', null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3]]
    modelPayload[16] = [8]
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('otAQ7b', modelPayload)}`, { status: 200 }))
      .mockResolvedValueOnce(streamResponse([
        ")]}'\n\n" + wrb('hNvQHb', [[[['c_defpaid123456', 'r_dp', 'rc_dp']], ['Fast default reply.']]])
      ]))

    expect(await fetchGeminiWebModels('acct')).toHaveLength(1)
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-web-default-paid',
      text: 'Hi default',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))

    const streamCall = fetchRpc.mock.calls.find(([url]) => String(url).includes('/StreamGenerate'))!
    const inner = JSON.parse(JSON.parse(new URLSearchParams(String(streamCall[1].body)).get('f.req')!)[1])
    expect(inner[49]).toBe(40)
    expect(inner[79]).toBe(1)
    expect(new Headers(streamCall[1].headers).get('x-goog-ext-525001261-jspb')).toContain('[1,null,null,null,null,')
  })

  it('invalidates cached models and page handles on invalidateGeminiWebBootstrap', async () => {
    const { fetchGeminiWebModels, fetchGeminiWebConversationPage, invalidateGeminiWebBootstrap } = await import('./geminiWebClient')
    const modelPayload = Array.from({ length: 16 }, () => null as unknown)
    modelPayload[15] = [['56fdd199312815e2', 'Flash', 'Fast']]
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('otAQ7b', modelPayload)}`, { status: 200 }))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('MaZiqc', [null, null, []])}`, { status: 200 }))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('MaZiqc', [null, 'CUR_2', [['c_1', 'One', [1700000500, 0]]]])}`, { status: 200 }))
    expect(await fetchGeminiWebModels('acct')).toHaveLength(1)
    const page1 = await fetchGeminiWebConversationPage('acct', 30)
    expect(page1.nextPageHandle).toBeDefined()

    invalidateGeminiWebBootstrap('acct')
    // Old page handle must now be rejected after credential invalidation
    await expect(fetchGeminiWebConversationPage('acct', 30, page1.nextPageHandle)).rejects.toMatchObject({ status: 409 })
    // Model catalog failure after invalidation must NOT serve stale pre-invalidation catalog
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(new Response('Error', { status: 500 }))
    expect(await fetchGeminiWebModels('acct')).toEqual([])
  })

  it('isolates foreign conversation turns, rejects mismatched RPC IDs, and prevents stale history from downgrading cursors', async () => {
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()

    // Seed confirmed turn r_3/rc_3 via a live new-chat stream for c_iso_a.
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_iso_a', 'r_3', 'rc_3']], ['Live A3']]])
    ]))
    const events1: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1',
      clientMessageId: 'msg-iso-1', text: 'Q3', onEvent: (e) => events1.push(e)
    })
    await vi.waitFor(() => expect(events1.some((e) => e.type === 'stream' && e.done)).toBe(true))

    // Mixed RPC response containing foreign c_iso_b before own c_iso_a + older [r_2, r_1] turns.
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([
      [['c_iso_b', 'r_9', 'rc_9'], [1700000099, 0], [['Foreign']], [[['rc_9', ['Bad']]]]],
      [['c_iso_a', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_iso_a', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]))
    const mixed = await fetchGeminiWebConversation('acct', 'c_iso_a')
    expect(mixed.messages.map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2'])

    // RPC failure falling back to older page snapshot must not downgrade r_3/rc_3 either.
    const oldPageHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["r_1", ["Q1"], null, [1700000000, 0]], [["rc_1", ["A1"], null, [1700000001, 0]]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(new Response('Error', { status: 500 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(oldPageHtml, `${GEMINI_WEB_ORIGIN}/app/iso_a`))
    const fallback = await fetchGeminiWebConversation('acct', 'c_iso_a')
    expect(fallback.partialHistory).toBe(true)

    // Next follow-up POST must STILL target c_iso_a with r_3/rc_3!
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_iso_a', 'r_4', 'rc_4']], ['Live A4']]])
    ]))
    const events2: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_iso_a',
      clientMessageId: 'msg-iso-2', text: 'Q4', onEvent: (e) => events2.push(e)
    })
    await vi.waitFor(() => expect(events2.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const [, req2] = fetchRpc.mock.lastCall!
    const inner2 = JSON.parse(JSON.parse(new URLSearchParams(String(req2.body)).get('f.req')!)[1])
    expect(inner2[2].slice(0, 3)).toEqual(['c_iso_a', 'r_3', 'rc_3'])

    // Wrong rpcId response (MaZiqc instead of hNvQHb) must NOT be accepted for conversation history.
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('MaZiqc', [[['c_iso_b', 'Wrong', [1700000000, 0]]]])}`, { status: 200 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(`<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script></html>`))
    const ignored = await fetchGeminiWebConversation('acct', 'c_iso_a')
    expect(ignored.messages).toEqual([])
  })

  it('refreshes bootstrap token on 401/e-16 retry, marks empty-RPC snapshot partial, throws on empty failure, and merges multi-frame hNvQHb', async () => {
    const staleHtml = APP_HTML.replace('at-fixture-token', 'stale-tok')
    const freshHtml = APP_HTML.replace('at-fixture-token', 'fresh-tok')
    const rpcFull = [null, [
      [['r_1', ['Q1'], null, [1700000000, 0]], [['rc_1', ['A1'], null, [1700000001, 0]]]],
      [['r_2', ['Q2'], null, [1700000002, 0]], [['rc_2', ['A2'], null, [1700000003, 0]]]]
    ]]

    // HTTP 401 on cached token must clear bootstrapResult and retry with fresh-tok.
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(staleHtml))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()
    fetchRpc.mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(freshHtml))
    fetchRpc.mockResolvedValueOnce(rpcConvResponse(rpcFull))
    const retried = await fetchGeminiWebConversation('acct', 'c_auth_retry_1')
    expect(retried.messages).toHaveLength(4)
    const rpcCalls = fetchRpc.mock.calls.filter(([u]) => String(u).includes('rpcids=hNvQHb'))
    expect(new URLSearchParams(String(rpcCalls[0]![1].body)).get('at')).toBe('stale-tok')
    expect(new URLSearchParams(String(rpcCalls[1]![1].body)).get('at')).toBe('fresh-tok')

    // Empty RPC + 1-message snapshot must set partialHistory=true.
    const oneMsgHtml = `<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"fresh-tok"};</script>
      <script>AF_initDataCallback({key: 'ds:1', data:[null, [[["rc_1", ["Only one"], null, [1700000001, 0]]]]]});</script></html>`
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, []]))
    fetchRpc.mockResolvedValueOnce(htmlResponse(oneMsgHtml))
    const partial = await fetchGeminiWebConversation('acct', 'c_empty_rpc_1')
    expect(partial.messages).toHaveLength(1)
    expect(partial.partialHistory).toBe(true)

    // RPC 500 + empty snapshot must reject instead of returning 0-message success.
    fetchRpc.mockResolvedValueOnce(new Response('Error', { status: 500 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(`<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"fresh-tok"};</script></html>`))
    await expect(fetchGeminiWebConversation('acct', 'c_empty_fail_1')).rejects.toThrow()

    // Multi-frame hNvQHb merges turns from both frames cleanly.
    const f1 = wrb('hNvQHb', [[[['c_mf_1', 'r_2', 'rc_2'], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]]]])
    const f2 = wrb('hNvQHb', [[[['c_mf_1', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]]])
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n\n${f1}${f2}`, { status: 200 }))
    const mf = await fetchGeminiWebConversation('acct', 'c_mf_1')
    expect(mf.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Q1'], ['assistant', 'A1'],
      ['user', 'Q2'], ['assistant', 'A2']
    ])

    // Unrecognized wrb.fr array error slot [8] triggers fallback instead of being skipped as control frame.
    const slotJson = JSON.stringify([['wrb.fr', 'hNvQHb', null, null, null, [8]]])
    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n\n${slotJson.length}\n${slotJson}\n`, { status: 200 }))
    fetchRpc.mockResolvedValueOnce(htmlResponse(oneMsgHtml))
    const slotFallback = await fetchGeminiWebConversation('acct', 'c_slot_err_1')
    expect(slotFallback.historySource).toBe('bootstrap-fallback')
    expect(slotFallback.partialHistory).toBe(true)
  })

  it('does not abort a second shared fetchGeminiWebConversation caller when the first cancels', async () => {
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()

    let resolveRpc!: (res: Response) => void
    fetchRpc.mockImplementationOnce(() => new Promise((r) => { resolveRpc = r }))
    const c1 = new AbortController()
    const p1 = fetchGeminiWebConversation('acct', 'c_shared_abort', { signal: c1.signal })
    const p2 = fetchGeminiWebConversation('acct', 'c_shared_abort')
    await vi.waitFor(() => expect(resolveRpc).toBeDefined())

    c1.abort()
    await expect(p1).rejects.toThrow()
    resolveRpc(rpcConvResponse([null, [
      [['r_1', ['Q1'], null, [1700000000, 0]], [['rc_1', ['A1'], null, [1700000001, 0]]]],
      [['r_2', ['Q2'], null, [1700000002, 0]], [['rc_2', ['A2'], null, [1700000003, 0]]]],
      [['r_3', ['Q3'], null, [1700000004, 0]], [['rc_3', ['A3'], null, [1700000005, 0]]]]
    ]]))
    const res2 = await p2
    expect(res2.messages).toHaveLength(6)
  })

  it('keeps all turns when r_ is missing and never sends c_ or orphan rc_ in follow-up POST', async () => {
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()

    fetchRpc.mockResolvedValueOnce(rpcConvResponse([
      [['c_no_rid', ''], [1700000006, 0], [['Q3']], [[['rc_3', ['A3']]]]],
      [['c_no_rid', ''], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_no_rid', ''], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]))
    const history = await fetchGeminiWebConversation('acct', 'c_no_rid')
    expect(history.messages).toHaveLength(6)
    expect(history.partialHistory).toBe(false)
    expect(history.lastTurn).toEqual({ conversationId: 'c_no_rid', responseId: '', candidateId: 'rc_3' })

    // Next send re-reads history (still missing r_) and must send ['c_no_rid', '', ''], never ['c_no_rid', 'c_no_rid', 'rc_3'].
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([
      [['c_no_rid', ''], [1700000006, 0], [['Q3']], [[['rc_3', ['A3']]]]],
      [['c_no_rid', ''], [1700000004, 0], [['Q2']], [[['rc_2', ['A2']]]]],
      [['c_no_rid', ''], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_no_rid', 'r_4', 'rc_4']], ['A4']]])
    ]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_no_rid',
      clientMessageId: 'msg-no-rid', text: 'Q4', onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const streamCall = fetchRpc.mock.calls.find(([url]) => String(url).includes('/StreamGenerate'))!
    const inner = JSON.parse(JSON.parse(new URLSearchParams(String(streamCall[1].body)).get('f.req')!)[1])
    expect(inner[2].slice(0, 3)).toEqual(['c_no_rid', '', ''])
  })

  it('preserves confirmed rc_ when incomplete history refreshes during streaming, without resurrecting deleted sessions', async () => {
    clearGeminiWebAccountState('acct')
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockClear()

    // Turn 1 confirms r_1/rc_1 for c_race_cand.
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_race_cand', 'r_1', 'rc_1']], ['A1']]])
    ]))
    const e1: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1',
      clientMessageId: 'msg-rc-1', text: 'Q1', onEvent: (e) => e1.push(e)
    })
    await vi.waitFor(() => expect(e1.some((e) => e.type === 'stream' && e.done)).toBe(true))

    // Turn 2 emits r_2/rc_2 and pauses before EOF.
    const encoder = new TextEncoder()
    let streamCtrl!: ReadableStreamDefaultController<Uint8Array>
    const liveBody = new ReadableStream<Uint8Array>({
      start(c) {
        streamCtrl = c
        c.enqueue(encoder.encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_race_cand', 'r_2', 'rc_2']], ['A2']]])))
      }
    })
    fetchRpc.mockResolvedValueOnce(new Response(liveBody, { status: 200 }))
    const e2: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_race_cand',
      clientMessageId: 'msg-rc-2', text: 'Q2', onEvent: (e) => e2.push(e)
    })
    await vi.waitFor(() => expect(e2.some((e) => e.type === 'stream' && e.text === 'A2')).toBe(true))

    // Incomplete history refresh arrives before EOF: Turn 2 user prompt without candidate + Turn 1 complete Q&A.
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([
      [['c_race_cand', 'r_2'], [1700000004, 0], [['Q2']], [[]]],
      [['c_race_cand', 'r_1', 'rc_1'], [1700000002, 0], [['Q1']], [[['rc_1', ['A1']]]]]
    ]))
    const midHistory = await fetchGeminiWebConversation('acct', 'c_race_cand')
    expect(midHistory.messages.map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2'])

    // Now Turn 2 finishes EOF.
    streamCtrl.close()
    await vi.waitFor(() => expect(e2.some((e) => e.type === 'stream' && e.done)).toBe(true))

    // Turn 3 follow-up POST must carry ['c_race_cand', 'r_2', 'rc_2'], NOT ['c_race_cand', 'r_2', ''].
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_race_cand', 'r_3', 'rc_3']], ['A3']]])
    ]))
    const e3: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_race_cand',
      clientMessageId: 'msg-rc-3', text: 'Q3', onEvent: (e) => e3.push(e)
    })
    await vi.waitFor(() => expect(e3.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const streamCalls = fetchRpc.mock.calls.filter(([url]) => String(url).includes('/StreamGenerate'))
    const inner3 = JSON.parse(JSON.parse(new URLSearchParams(String(streamCalls[2]![1].body)).get('f.req')!)[1])
    expect(inner3[2].slice(0, 3)).toEqual(['c_race_cand', 'r_2', 'rc_2'])

    // Deleting the session while Turn 4 is in flight prevents EOF from resurrecting the cursor.
    let delStreamCtrl!: ReadableStreamDefaultController<Uint8Array>
    const delLiveBody = new ReadableStream<Uint8Array>({
      start(c) {
        delStreamCtrl = c
        c.enqueue(encoder.encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_race_cand', 'r_4', 'rc_4']], ['A4']]])))
      }
    })
    fetchRpc.mockResolvedValueOnce(new Response(delLiveBody, { status: 200 }))
    const e4: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_race_cand',
      clientMessageId: 'msg-rc-4', text: 'Q4', onEvent: (e) => e4.push(e)
    })
    await vi.waitFor(() => expect(e4.some((e) => e.type === 'stream' && e.text === 'A4')).toBe(true))

    fetchRpc.mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('GzXR5e', [true])}`, { status: 200 }))
    await deleteGeminiWebConversation('acct', 'c_race_cand')
    delStreamCtrl.close()
    await vi.waitFor(() => expect(e4.some((e) => e.type === 'stream' && e.done)).toBe(true))

    // Verify cursor was NOT resurrected: next send triggers a fresh history fetch (returns empty).
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([null, []]))
    fetchRpc.mockResolvedValueOnce(htmlResponse(`<!doctype html><html><script>WIZ_global_data = {"SNlM0e":"tok"};</script></html>`))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_race_cand', 'r_5', 'rc_5']], ['A5']]])
    ]))
    const e5: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_race_cand',
      clientMessageId: 'msg-rc-5', text: 'Q5', onEvent: (e) => e5.push(e)
    })
    await vi.waitFor(() => expect(e5.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const finalStreamCalls = fetchRpc.mock.calls.filter(([url]) => String(url).includes('/StreamGenerate'))
    const inner5 = JSON.parse(JSON.parse(new URLSearchParams(String(finalStreamCalls[4]![1].body)).get('f.req')!)[1])
    expect(inner5[2].slice(0, 3)).toEqual(['c_race_cand', '', ''])
  })

  it('recovers at 12s despite repeated metadata, empty frames and a stale answer', async () => {
    vi.useFakeTimers()
    try {
      const sid = 'c_deliv_a'
      const turn = (n: number) => [[sid, 'r_' + n], [1700000000 + n, 0], [['Q' + n]], [[['rc_' + n, ['A' + n]]]]]
      let stream!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
      const push = (data: unknown) => stream.enqueue(new TextEncoder().encode(wrb('hNvQHb', data)))
      const events: GeminiWebTurnEvent[] = []
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      await fetchGeminiWebBootstrap('acct')
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([[turn(0)]]))
      await fetchGeminiWebConversation('acct', sid)
      fetchRpc.mockClear()
      fetchRpc.mockResolvedValueOnce(new Response(body)).mockImplementation(async () => rpcConvResponse([[turn(1), turn(0)]]))
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct', conversationId: 'bot-1', sessionId: sid, text: 'Q1', onEvent: e => events.push(e)
      })
      push([[[sid, 'r_0', 'rc_0'], ['A0']]])
      push([[sid, 'r_1']])
      push([[[sid, 'r_1', 'rc_1'], ['   ']]])
      await vi.advanceTimersByTimeAsync(10_000)
      push([])
      push([[sid, 'r_1']])
      await vi.advanceTimersByTimeAsync(1999)
      expect(events.some(e => e.type === 'accepted' || e.type === 'stream')).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(events.some(e => e.type === 'stream' && e.text === 'A1')).toBe(true)
      expect(events.filter(e => e.type === 'accepted')).toHaveLength(1)
      stream.close()
      await vi.advanceTimersByTimeAsync(1)
      expect(events.filter(e => e.type === 'stream' && e.done)).toHaveLength(1)
      expect(fetchRpc.mock.calls.filter(([url]) => url.includes('/StreamGenerate'))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never marks accepted on empty/old-id/new-r-only/foreign frames and ends ambiguous timeouts as DELIVERY_UNCONFIRMED', async () => {
    const cases: Array<{ name: string; frame: string; expectActivity?: string; expectAccepted: boolean; expectSession: string }> = [
      {
        name: 'empty array',
        frame: ")]}'\n\n" + wrb('hNvQHb', []),
        expectAccepted: false,
        expectSession: 'c_deliv_a'
      },
      {
        name: 'existing session id only',
        frame: ")]}'\n\n" + wrb('hNvQHb', [[[['c_deliv_a', null, null]], ['']]]),
        expectActivity: 'waiting-confirmation',
        expectAccepted: false,
        expectSession: 'c_deliv_a'
      },
      {
        name: 'old response id only',
        frame: ")]}'\n\n" + wrb('hNvQHb', [[[['c_deliv_a', 'r_0', null]], ['']]]),
        expectActivity: 'waiting-confirmation',
        expectAccepted: false,
        expectSession: 'c_deliv_a'
      },
      {
        name: 'new response id without content',
        frame: ")]}'\n\n" + wrb('hNvQHb', [[[['c_deliv_a', 'r_1', null]], ['']]]),
        expectActivity: 'generating',
        expectAccepted: false,
        expectSession: 'c_deliv_a'
      },
      {
        name: 'foreign conversation frame',
        frame: ")]}'\n\n" + wrb('hNvQHb', [[[['c_deliv_b', 'r_7', 'rc_7']], ['Foreign']]]),
        expectAccepted: false,
        expectSession: 'c_deliv_a'
      },
      {
        name: 'new candidate with content',
        frame: ")]}'\n\n" + wrb('hNvQHb', [[[['c_deliv_a', 'r_1', 'rc_1']], ['Real reply']]]),
        expectAccepted: true,
        expectSession: 'c_deliv_a'
      }
    ]

    for (const tc of cases) {
      clearGeminiWebAccountState('acct')
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      await fetchGeminiWebBootstrap('acct')
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([
        [['c_deliv_a', 'r_0', 'rc_0'], [1700000002, 0], [['Prev Q']], [[['rc_0', ['Prev A']]]]]
      ]))
      await fetchGeminiWebConversation('acct', 'c_deliv_a')
      fetchRpc.mockClear()

      fetchRpc.mockResolvedValueOnce(streamResponse([tc.frame]))
      if (!tc.expectAccepted) {
        for (let i = 0; i < 3; i++) {
          fetchRpc.mockResolvedValueOnce(rpcConvResponse([
            [['c_deliv_a', 'r_0', 'rc_0'], [1700000002, 0], [['Prev Q']], [[['rc_0', ['Prev A']]]]]
          ]))
        }
      }
      const events: GeminiWebTurnEvent[] = []
      await sendAndStreamGeminiWebMessage({
        accountId: 'acct', conversationId: 'bot-1', sessionId: 'c_deliv_a',
        clientMessageId: `msg-${tc.name.replace(/\s+/g, '-')}`, text: 'Check delivery',
        onEvent: (e) => events.push(e)
      })
      await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true), { timeout: 6000 })
      expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('/StreamGenerate'))).toHaveLength(1)
      expect(events.some((e) => e.type === 'accepted'), tc.name).toBe(tc.expectAccepted)
      if (tc.expectActivity) {
        expect(events.some((e) => e.type === 'activity' && e.activityCode === tc.expectActivity), tc.name).toBe(true)
      }
      const last = events.filter((e) => e.type === 'stream').at(-1)!
      expect(last.sessionId, tc.name).toBe(tc.expectSession)
      if (tc.expectAccepted) {
        expect(last.text, tc.name).toBe('Real reply')
        expect(last.error, tc.name).toBeUndefined()
      } else {
        expect(last.error?.code, tc.name).toBe('DELIVERY_UNCONFIRMED')
      }
    }
  }, 30_000)
})

describe('Gemini Web first-output timeout, concurrency, and POST ambiguity regressions', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 10, 20, 30])
  const pngBase64 = Buffer.from(pngBytes).toString('base64')

  beforeEach(() => {
    fetchRpc.mockReset()
    getCookies.mockReset()
    getCookies.mockResolvedValue([
      { name: 'SAPISID', value: 'fixture-sapisid' },
      { name: '__Secure-1PSID', value: 'fixture-1psid' }
    ])
    savedAuthUsers.clear()
    clearGeminiWebAccountState('acct')
    clearGeminiWebAccountState('acct-b')
  })

  afterEach(() => {
    cancelGeminiWebRun('acct')
    cancelGeminiWebRun('acct-b')
    vi.useRealTimers()
  })

  it.each([
    { label: 'new chat text', existing: false, imageOnly: false },
    { label: 'existing chat text', existing: true, imageOnly: false },
    { label: 'new chat image-only', existing: false, imageOnly: true },
    { label: 'existing chat image-only', existing: true, imageOnly: true }
  ])('waits past 45s up to 120s for first effective content ($label)', async ({ existing, imageOnly }) => {
    vi.useFakeTimers()
    const sid = 'c_slow_first_1'
    if (existing) {
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
      await fetchGeminiWebBootstrap('acct')
      fetchRpc.mockResolvedValueOnce(rpcConvResponse([
        [[sid, 'r_0'], [1700000000, 0], [['Prev Q']], [[['rc_0', ['Prev A']]]]]
      ]))
      await fetchGeminiWebConversation('acct', sid)
      fetchRpc.mockClear()
    } else {
      fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    }
    if (imageOnly) {
      fetchRpc
        .mockResolvedValueOnce(new Response(null, {
          status: 200,
          headers: {
            'x-goog-upload-status': 'active',
            'x-goog-upload-url': 'https://content-push.googleapis.com/upload/?upload_id=slow-img&upload_protocol=resumable'
          }
        }))
        .mockResolvedValueOnce(new Response('/contrib/gemini/slow-img', {
          status: 200,
          headers: { 'x-goog-upload-status': 'final' }
        }))
    }
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    const push = (chunk: string) => stream.enqueue(new TextEncoder().encode(chunk))
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockImplementation(async () => rpcConvResponse([
        [[sid, 'r_0'], [1700000000, 0], [['Prev Q']], [[['rc_0', ['Prev A']]]]]
      ]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      ...(existing ? { sessionId: sid } : {}),
      clientMessageId: `msg-slow-${existing}-${imageOnly}`,
      text: imageOnly ? '' : 'Slow question',
      ...(imageOnly ? { attachments: [{ name: 'img.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }] } : {}),
      onEvent: (e) => events.push(e)
    })

    // First metadata frame arrives immediately; real answer arrives at 45001ms (past old 45s idle cap).
    push(")]}'\n\n" + wrb('hNvQHb', [[[[sid, 'r_1', null]], ['']]]))
    await vi.advanceTimersByTimeAsync(45_001)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)

    // Real text arrives at 119999ms (just inside 120s first-output budget).
    await vi.advanceTimersByTimeAsync(119_999 - 45_001)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)

    push(wrb('hNvQHb', [[[[sid, 'r_1', 'rc_1']], ['Delayed real answer']]]))
    stream.close()
    await vi.advanceTimersByTimeAsync(1)
    expect(events.filter((e) => e.type === 'accepted')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      text: 'Delayed real answer'
    })
  })

  it('bounds infinite heartbeats before first output to 120s and ends as DELIVERY_UNCONFIRMED', async () => {
    vi.useFakeTimers()
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    const push = (chunk: string) => stream.enqueue(new TextEncoder().encode(chunk))
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-hb-forever',
      text: 'Never answers',
      onEvent: (e) => events.push(e)
    })

    push(")]}'\n\n" + wrb('hNvQHb', []))
    for (let t = 0; t < 11; t++) {
      await vi.advanceTimersByTimeAsync(10_000)
      push(wrb('hNvQHb', []))
      expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
    }
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.advanceTimersByTimeAsync(1)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      error: { status: 504, code: 'DELIVERY_UNCONFIRMED' }
    })
  })

  it('exits permanent post-headers silence at 120s as DELIVERY_UNCONFIRMED', async () => {
    vi.useFakeTimers()
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    const body = new ReadableStream<Uint8Array>({ start() {} })
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-silent',
      text: 'Silence',
      onEvent: (e) => events.push(e)
    })

    await vi.advanceTimersByTimeAsync(119_999)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      error: { status: 504, code: 'DELIVERY_UNCONFIRMED' }
    })
  })

  it('accepts media-only response after 45s and enforces 45s post-output idle limit', async () => {
    vi.useFakeTimers()
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    const push = (chunk: string) => stream.enqueue(new TextEncoder().encode(chunk))
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockImplementation(async () => rpcConvResponse([null, []]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-media-only',
      text: 'Generate an image',
      onEvent: (e) => events.push(e)
    })

    await vi.advanceTimersByTimeAsync(50_000)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)

    // Media-only candidate (empty text, valid image attachment).
    const mediaTuple = [[null, null, null, ['https://lh3.googleusercontent.com/gen.png', null, null, null, null, null, 'gen.png']]]
    push(")]}'\n\n" + wrb('hNvQHb', [[[['c_media_only_1', 'r_m1', 'rc_m1']], ['', null, null, null, mediaTuple]]]))
    await vi.advanceTimersByTimeAsync(1)
    expect(events.filter((e) => e.type === 'accepted')).toHaveLength(1)

    // Post-output silence for 45000ms (from t=50000ms; clock is at t=50001ms after flush above) triggers idle exit.
    await vi.advanceTimersByTimeAsync(44_998)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      error: { status: 502, code: 'STREAM_INTERRUPTED' }
    })
  })

  it.each([false, true])('settles a history-only answer after 45s idle only if it stayed stable (growing: %s)', async growing => {
    vi.useFakeTimers()
    const sid = 'c_stall_switch_1'
    const turn = (n: number, q: string, a: string) => [[sid, 'r_' + n], [1700000000 + n, 0], [[q]], [[['rc_' + n, [a]]]]]
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([[turn(0, 'Prev Q', 'Prev A')]]))
    await fetchGeminiWebConversation('acct', sid)
    fetchRpc.mockClear()

    const body = new ReadableStream<Uint8Array>({ start() {} })
    let reads = 0
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockImplementation(async () => rpcConvResponse([[
        turn(1, 'Q1', ++reads >= 3 && growing ? 'Recovered A1 and more' : 'Recovered A1'),
        turn(0, 'Prev Q', 'Prev A')
      ]]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: sid,
      clientMessageId: 'msg-stall-switch',
      text: 'Q1',
      onEvent: (e) => events.push(e)
    })

    // 12s stall check recovers A1 while stream remains silent.
    await vi.advanceTimersByTimeAsync(12_000)
    expect(events.some((e) => e.type === 'stream' && e.text === 'Recovered A1')).toBe(true)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)

    // Post-output 45s idle timer started on the in-flight read -> exits at +45000ms (t=57000ms), not 300s.
    await vi.advanceTimersByTimeAsync(44_999)
    expect(events.some((e) => e.type === 'stream' && e.done)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const terminal = events.filter(e => e.type === 'stream' && e.done)
    expect(terminal).toHaveLength(1)
    if (growing) {
      expect(terminal[0]).toMatchObject({ text: 'Recovered A1 and more', error: { status: 502, code: 'STREAM_INTERRUPTED' } })
    } else {
      expect(terminal[0]).toMatchObject({ text: 'Recovered A1' })
      expect(terminal[0]).not.toHaveProperty('error')
    }
  })

  it('rejects a second same-account turn with ACCOUNT_BUSY without cancelling the first, allows cross-account concurrency, and allows send after Stop', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    let streamA!: ReadableStreamDefaultController<Uint8Array>
    const bodyA = new ReadableStream<Uint8Array>({ start(c) { streamA = c } })
    fetchRpc.mockResolvedValueOnce(new Response(bodyA, { status: 200 }))

    const eventsA: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-a',
      clientMessageId: 'msg-a1',
      text: 'First A',
      onEvent: (e) => eventsA.push(e)
    })

    // Same account while active -> 409 ACCOUNT_BUSY, first turn stays alive.
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-a',
      clientMessageId: 'msg-a2',
      text: 'Second A',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_BUSY' })
    expect(eventsA.some((e) => e.type === 'stream' && e.done)).toBe(false)

    // Different account runs concurrently without interference.
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_b1', 'r_b1', 'rc_b1']], ['Reply B']]])
    ]))
    const eventsB: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct-b',
      conversationId: 'bot-b',
      clientMessageId: 'msg-b1',
      text: 'First B',
      onEvent: (e) => eventsB.push(e)
    })
    await vi.waitFor(() => expect(eventsB.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(eventsB.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ text: 'Reply B' })

    // First turn A still finishes normally.
    streamA.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[['c_a1', 'r_a1', 'rc_a1']], ['Reply A']]])))
    streamA.close()
    await vi.waitFor(() => expect(eventsA.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(eventsA.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ text: 'Reply A' })

    // After Stop, a new turn on account A starts cleanly.
    const bodyA2 = new ReadableStream<Uint8Array>({ start() {} })
    fetchRpc.mockResolvedValueOnce(new Response(bodyA2, { status: 200 }))
    const eventsA2: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-a',
      clientMessageId: 'msg-a3',
      text: 'After finish',
      onEvent: (e) => eventsA2.push(e)
    })
    cancelGeminiWebRun('acct')
    expect(eventsA2.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, error: { status: 499, code: 'ABORTED' } })

    fetchRpc.mockResolvedValueOnce(streamResponse([
      ")]}'\n\n" + wrb('hNvQHb', [[[['c_a4', 'r_a4', 'rc_a4']], ['Reply A4']]])
    ]))
    const eventsA4: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-a',
      clientMessageId: 'msg-a4',
      text: 'After stop',
      onEvent: (e) => eventsA4.push(e)
    })
    await vi.waitFor(() => expect(eventsA4.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(eventsA4.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ text: 'Reply A4' })
  })

  it('distinguishes POST-before upload timeout from POST-after StreamGenerate header timeout (DELIVERY_UNCONFIRMED)', async () => {
    vi.useFakeTimers()
    // Case 1: upload start times out BEFORE StreamGenerate POST -> retryable upload error (not DELIVERY_UNCONFIRMED).
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('upload timeout'), { name: 'TimeoutError' })))
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-upload-timeout',
      text: 'With image',
      attachments: [{ name: 'img.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 504, code: 'NETWORK' })

    // Case 2: StreamGenerate POST initiated, headers time out at 25s -> DELIVERY_UNCONFIRMED.
    fetchRpc.mockImplementationOnce((_url, opts) => new Promise<Response>((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(opts.signal?.reason ?? new DOMException('timeout', 'TimeoutError')), { once: true })
    }))
    const sendPromise = sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-post-timeout',
      text: 'Hello',
      onEvent: () => undefined
    })
    const assertion = expect(sendPromise).rejects.toMatchObject({ status: 504, code: 'DELIVERY_UNCONFIRMED' })
    await vi.advanceTimersByTimeAsync(25_001)
    await assertion
  })

  it('does not match another user turn or previous turn reply during ambiguous history recovery', async () => {
    vi.useFakeTimers()
    const sid = 'c_hist_strict_1'
    const turn = (n: number, q: string, a: string) => [[sid, 'r_' + n], [1700000000 + n, 0], [[q]], [[['rc_' + n, [a]]]]]
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([[turn(0, 'Prev Q', 'Prev A')]]))
    await fetchGeminiWebConversation('acct', sid)
    fetchRpc.mockClear()

    // Stream emits no r_ id and times out; history now has TWO new user turns (someone else's + ours).
    const body = new ReadableStream<Uint8Array>({ start() {} })
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockImplementation(async () => rpcConvResponse([[
        turn(2, 'My Q', 'My A'),
        turn(1, 'Other Q', 'Other A'),
        turn(0, 'Prev Q', 'Prev A')
      ]]))

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: sid,
      clientMessageId: 'msg-ambig-hist',
      text: 'My Q',
      onEvent: (e) => events.push(e)
    })

    await vi.advanceTimersByTimeAsync(120_000)
    await vi.advanceTimersByTimeAsync(1)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({
      done: true,
      error: { status: 504, code: 'DELIVERY_UNCONFIRMED' }
    })
  })

  it.each([
    { label: 'text', image: false },
    { label: 'image', image: true }
  ])('uses refreshed bootstrap (at, f.sid, bl) on StreamGenerate after concurrent history 401 refresh ($label)', async ({ image }) => {
    const sid = 'c_boot_refresh_1'
    const oldHtml = `<!doctype html><html><script>window.WIZ_global_data = {"SNlM0e":"old-at-token","FdrFJe":"old-fsid","cfb2h":"old-bl","TuX5cc":"zh-CN","eptZe":"/_/BardChatUi/"};</script></html>`
    const newHtml = `<!doctype html><html><script>window.WIZ_global_data = {"SNlM0e":"new-at-token","FdrFJe":"new-fsid","cfb2h":"new-bl","TuX5cc":"zh-CN","eptZe":"/_/BardChatUi/"};</script></html>`
    const turn0 = [[sid, 'r_0'], [1700000000, 0], [['Prev Q']], [[['rc_0', ['Prev A']]]]]

    let historyRpcCalls = 0
    let appBootCalls = 0
    fetchRpc.mockImplementation(async (url, opts) => {
      const target = String(url)
      if (target.includes('/upload/')) {
        const headers = new Headers(opts.headers)
        if (headers.get('x-goog-upload-command') === 'start') {
          return new Response(null, {
            status: 200,
            headers: {
              'x-goog-upload-status': 'active',
              'x-goog-upload-url': 'https://content-push.googleapis.com/upload/?upload_id=refresh-once&upload_protocol=resumable'
            }
          })
        }
        return new Response('/contrib/gemini/refresh-once', {
          status: 200,
          headers: { 'x-goog-upload-status': 'final' }
        })
      }
      if (target.includes('/app/')) {
        return htmlResponse(oldHtml, `${GEMINI_WEB_ORIGIN}/app/${sid.replace(/^c_/, '')}`)
      }
      if (target.includes('/app')) {
        appBootCalls += 1
        return htmlResponse(appBootCalls === 1 ? oldHtml : newHtml, `${GEMINI_WEB_ORIGIN}/app`)
      }
      if (target.includes('rpcids=hNvQHb')) {
        historyRpcCalls += 1
        if (historyRpcCalls === 1) {
          return new Response('unauthorized', { status: 401 })
        }
        return rpcConvResponse([[turn0]])
      }
      if (target.includes('/StreamGenerate')) {
        return streamResponse([
          ")]}'\n\n" + wrb('hNvQHb', [[[[sid, 'r_1', 'rc_1']], ['Refreshed reply']]])
        ])
      }
      return new Response('unexpected', { status: 500 })
    })

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: sid,
      clientMessageId: `msg-refresh-${image ? 'img' : 'txt'}`,
      text: image ? 'Describe image' : 'Follow up after 401',
      ...(image ? { attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }] } : {}),
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    expect(events.filter((e) => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'Refreshed reply' })

    const streamCalls = fetchRpc.mock.calls.filter(([u]) => String(u).includes('/StreamGenerate'))
    expect(streamCalls).toHaveLength(1)
    const [streamUrl, streamReq] = streamCalls[0]!
    const parsedUrl = new URL(streamUrl)
    expect(parsedUrl.searchParams.get('f.sid')).toBe('new-fsid')
    expect(parsedUrl.searchParams.get('bl')).toBe('new-bl')
    const form = new URLSearchParams(String(streamReq.body))
    expect(form.get('at')).toBe('new-at-token')

    const uploadCalls = fetchRpc.mock.calls.filter(([u]) => String(u).includes('/upload/'))
    expect(uploadCalls).toHaveLength(image ? 2 : 0)
    if (image) {
      const inner = JSON.parse(JSON.parse(form.get('f.req')!)[1])
      expect(inner[0][3]).toEqual([
        [['/contrib/gemini/refresh-once', 1, null, 'image/png'], 'shot.png', null, null, null, null, null, null, [0]]
      ])
    }
  })

  it('recovers a late slow reply appearing in history after 12s/24s misses without matching the previous reply', async () => {
    vi.useFakeTimers()
    const sid = 'c_late_hist_1'
    const turn = (n: number, q: string, a: string) => [[sid, 'r_' + n], [1700000000 + n, 0], [[q]], [[['rc_' + n, [a]]]]]
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([[turn(0, 'Old Q', 'Old A')]]))
    await fetchGeminiWebConversation('acct', sid)
    fetchRpc.mockClear()

    let histCalls = 0
    const body = new ReadableStream<Uint8Array>({ start() {} })
    fetchRpc.mockResolvedValueOnce(new Response(body, { status: 200 }))
      .mockImplementation(async () => {
        histCalls += 1
        // 12s and 24s stall checks still only have the old turn; reply lands in history afterwards.
        if (histCalls <= 2) return rpcConvResponse([[turn(0, 'Old Q', 'Old A')]])
        return rpcConvResponse([[turn(1, 'Slow Q', 'Late A'), turn(0, 'Old Q', 'Old A')]])
      })

    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      sessionId: sid,
      clientMessageId: 'msg-late-hist',
      text: 'Slow Q',
      onEvent: (e) => events.push(e)
    })

    await vi.advanceTimersByTimeAsync(12_000)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(events.some((e) => e.type === 'accepted')).toBe(false)
    expect(events.some((e) => e.type === 'stream' && e.text === 'Old A')).toBe(false)

    await vi.advanceTimersByTimeAsync(24_000)
    expect(events.filter(e => e.type === 'stream').at(-1)).toMatchObject({ done: false, text: 'Late A' })
    expect(fetchRpc.mock.calls.filter(([url]) => url.includes('/StreamGenerate'))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(events.filter((e) => e.type === 'accepted')).toHaveLength(1)
    const terminal = events.filter(e => e.type === 'stream' && e.done)
    expect(terminal).toMatchObject([{ replyId: 'geminiweb_rc_1', text: 'Late A' }])
    expect(terminal[0]).not.toHaveProperty('error')
  })

  it.each(['turn id', 'history prompt'])('waits for a slow identified turn past 120s with one POST (%s)', async evidence => {
    vi.useFakeTimers()
    const sid = 'c_slow_turn'
    const previous = [[sid, 'r_old'], [1700000000, 0], [['previous']], [[['rc_old', ['answer']]]]]
    const pending = [[sid, 'r_new'], [1700000010, 0], [['long question']], [[]]]
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([[previous]]))
    await fetchGeminiWebConversation('acct', sid)
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    fetchRpc.mockResolvedValueOnce(new Response(body))
      .mockImplementation(async () => rpcConvResponse([evidence === 'history prompt' ? [pending, previous] : [previous]]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: sid, text: 'long question', onEvent: e => events.push(e)
    })
    const meta = evidence === 'turn id' ? [[[[sid, 'r_new', null]], ['']]] : []
    stream.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', meta)))
    await vi.advanceTimersByTimeAsync(150_000)
    expect(events.some(e => e.type === 'accepted' || e.type === 'stream')).toBe(false)
    stream.enqueue(new TextEncoder().encode(wrb('hNvQHb', [[[[sid, 'r_new', 'rc_new']], ['actual answer']]])))
    stream.close()
    await vi.advanceTimersByTimeAsync(1)
    expect(events.filter(e => e.type === 'accepted')).toHaveLength(1)
    const result = events.filter(e => e.type === 'stream' && e.done)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ text: 'actual answer' })
    expect(result[0]).not.toHaveProperty('error')
    expect(fetchRpc.mock.calls.filter(([url]) => url.includes('/StreamGenerate'))).toHaveLength(1)
  })

  it('keeps an uncommitted new-chat turn alive past 120s when hNvQHb returns RPC_ERROR_SLOT and completes cleanly', async () => {
    vi.useFakeTimers()
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const sid = 'c_neon_uncommitted'
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    let histCalls = 0
    fetchRpc.mockImplementation(async (url) => {
      const target = String(url)
      if (target.includes('/StreamGenerate')) return new Response(body)
      if (target.includes('rpcids=hNvQHb')) {
        histCalls += 1
        const errFrame = JSON.stringify([['wrb.fr', 'hNvQHb', null, null, null, [3]]])
        return new Response(`)]}'\n\n${errFrame.length}\n${errFrame}\n`, { status: 200 })
      }
      return htmlResponse(APP_HTML)
    })
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', text: 'slow neon', onEvent: e => events.push(e)
    })
    stream.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[[sid, 'r_new', null]], ['']] ])))
    await vi.advanceTimersByTimeAsync(150_000)
    expect(events.some(e => e.type === 'accepted' || e.type === 'stream')).toBe(false)
    // After the first RPC_ERROR_SLOT at 12s, rapid 12s/24s probes back off to >=36s.
    expect(histCalls).toBeLessThanOrEqual(4)
    stream.enqueue(new TextEncoder().encode(wrb('hNvQHb', [[[[sid, 'r_new', 'rc_new']], ['neon reply']]])))
    stream.close()
    await vi.advanceTimersByTimeAsync(1)
    expect(events.filter(e => e.type === 'stream' && e.done)).toMatchObject([{ text: 'neon reply' }])
    expect(events.filter(e => e.type === 'stream' && e.done)[0]).not.toHaveProperty('error')
    const infoText = info.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
    expect(infoText).toContain('"historyCheck":"UNCOMMITTED_NEW_CHAT"')
    expect(infoText).toContain('"historyErrorCode":"RPC_ERROR_SLOT"')
    info.mockRestore()
  })

  it('stops an empty r_* stream at 120s when history probes keep failing and logs history error diagnostics', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const sid = 'c_hist_err_turn'
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    fetchRpc.mockImplementation(async (url) => {
      const target = String(url)
      if (target.includes('/StreamGenerate')) return new Response(body)
      if (target.includes('rpcids=hNvQHb')) return new Response('boom', { status: 500 })
      return htmlResponse(APP_HTML)
    })
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', text: 'question', onEvent: e => events.push(e)
    })
    stream.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [[[[sid, 'r_new', null]], ['']]])))
    await vi.advanceTimersByTimeAsync(120_001)
    expect(events.some(e => e.type === 'accepted')).toBe(false)
    expect(events.filter(e => e.type === 'stream' && e.done)).toMatchObject([{ error: { status: 504, code: 'DELIVERY_UNCONFIRMED' } }])
    const warnText = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
    expect(warnText).toContain('[gemini-web-history]')
    expect(warnText).toContain('"httpStatus":500')
    expect(warnText).toContain('[gemini-web-stream]')
    expect(warnText).toContain('"historyCheck":"HISTORY_ERROR"')
    expect(warnText).toContain('"historyErrorStatus":500')
    expect(warnText).toContain('"hasNewResponseId":true')
    expect(warnText).toContain('"frameCount":1')
    warn.mockRestore()
  })

  it('stops an identified but empty stream at 240s even when metadata is repeated', async () => {
    vi.useFakeTimers()
    const sid = 'c_empty_turn'
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { stream = c } })
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML)).mockResolvedValueOnce(new Response(body))
      .mockImplementation(async () => rpcConvResponse([[[[sid, 'r_new'], [1700000010, 0], [['question']], [[]]]]]))
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', text: 'question', onEvent: e => events.push(e)
    })
    const meta = wrb('hNvQHb', [[[[sid, 'r_new', null]], ['']]])
    stream.enqueue(new TextEncoder().encode(")]}'\n\n" + meta))
    await vi.advanceTimersByTimeAsync(230_000)
    stream.enqueue(new TextEncoder().encode(meta))
    await vi.advanceTimersByTimeAsync(10_001)
    expect(events.some(e => e.type === 'accepted')).toBe(false)
    expect(events.filter(e => e.type === 'stream' && e.done)).toMatchObject([{ error: { code: 'DELIVERY_UNCONFIRMED' } }])
    expect(fetchRpc.mock.calls.filter(([url]) => url.includes('/StreamGenerate'))).toHaveLength(1)
  })

  it('checks history and refreshes the bootstrap before the next send after an ambiguous timeout', async () => {
    vi.useFakeTimers()
    const sid = 'c_follow_timeout'
    const turn = (n: number) => [[sid, 'r_' + n], [1700000000 + n, 0], [['Q' + n]], [[['rc_' + n, ['A' + n]]]]]
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    await fetchGeminiWebBootstrap('acct')
    fetchRpc.mockResolvedValueOnce(rpcConvResponse([[turn(0)]]))
    await fetchGeminiWebConversation('acct', sid)
    const body = new ReadableStream<Uint8Array>({ start(c) {
      c.enqueue(new TextEncoder().encode(")]}'\n\n" + wrb('hNvQHb', [])))
    } })
    fetchRpc.mockClear()
    fetchRpc.mockResolvedValueOnce(new Response(body)).mockImplementation(async () => rpcConvResponse([[turn(0)]]))
    const events: GeminiWebTurnEvent[] = []
    const send = (text: string) => sendAndStreamGeminiWebMessage({
      accountId: 'acct', conversationId: 'bot-1', sessionId: sid, text, onEvent: e => events.push(e)
    })
    await send('Q1')
    await vi.advanceTimersByTimeAsync(120_001)
    expect(events.filter(e => e.type === 'stream' && e.done)).toMatchObject([{ error: { code: 'DELIVERY_UNCONFIRMED' } }])
    expect(fetchRpc.mock.calls.filter(([url]) => url.includes('rpcids=hNvQHb'))).toHaveLength(5)
    fetchRpc.mockImplementation(async url => {
      if (url.includes('rpcids=hNvQHb')) return rpcConvResponse([[turn(1), turn(0)]])
      if (url.includes('/StreamGenerate')) return streamResponse([")]}'\n\n" + wrb('hNvQHb', [[[[sid, 'r_2', 'rc_2']], ['A2']]])])
      return htmlResponse(APP_HTML.replace('at-fixture-token', 'new-bootstrap'))
    })
    await send('Q2')
    await vi.advanceTimersByTimeAsync(1)
    const sends = fetchRpc.mock.calls.filter(([url]) => url.includes('/StreamGenerate'))
    expect(sends).toHaveLength(2)
    const form = new URLSearchParams(String(sends[1]![1].body))
    expect(form.get('at')).toBe('new-bootstrap')
    const payload = JSON.parse(JSON.parse(form.get('f.req')!)[1])
    expect(payload[0][0]).toBe('Q2')
    expect(payload[2].slice(0, 3)).toEqual([sid, 'r_1', 'rc_1'])
    expect(events.filter(e => e.type === 'stream').at(-1)).toMatchObject({ done: true, text: 'A2' })
  })

  it('preserves TRANSPORT_ABORTED/NETWORK codes while marking POST-after pre-header failures deliveryUnconfirmed', async () => {
    fetchRpc.mockResolvedValueOnce(htmlResponse(APP_HTML))
    fetchRpc.mockRejectedValueOnce(Object.assign(new Error('socket dropped'), { name: 'AbortError' }))
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-post-abort',
      text: 'Hi',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 502, code: 'TRANSPORT_ABORTED', deliveryUnconfirmed: true })

    fetchRpc.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-post-net',
      text: 'Hi',
      onEvent: () => undefined
    })).rejects.toMatchObject({ status: 502, code: 'NETWORK', deliveryUnconfirmed: true })

    // Explicit HTTP 500 stays retryable (not deliveryUnconfirmed).
    fetchRpc.mockResolvedValueOnce(new Response('server error', { status: 500 }))
    let httpErr: unknown
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-post-500',
      text: 'Hi',
      onEvent: () => undefined
    }).catch((err) => { httpErr = err })
    expect(httpErr).toMatchObject({ status: 500 })
    expect((httpErr as { deliveryUnconfirmed?: boolean }).deliveryUnconfirmed).toBeUndefined()

    // User Stop (abort) stays ABORTED (not deliveryUnconfirmed).
    fetchRpc.mockImplementationOnce((_url, opts) => new Promise<Response>((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })
    }))
    const stopPromise = sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-post-stop',
      text: 'Hi',
      onEvent: () => undefined
    })
    await vi.waitFor(() => expect(fetchRpc).toHaveBeenCalledTimes(5))
    cancelGeminiWebRun('acct')
    let stopErr: unknown
    await stopPromise.catch((err) => { stopErr = err })
    expect(stopErr).toMatchObject({ status: 499, code: 'ABORTED' })
    expect((stopErr as { deliveryUnconfirmed?: boolean }).deliveryUnconfirmed).toBeUndefined()

    // Pre-POST upload failure stays retryable (not deliveryUnconfirmed).
    fetchRpc.mockRejectedValueOnce(Object.assign(new Error('upload reset'), { name: 'TimeoutError' }))
    let uploadErr: unknown
    await sendAndStreamGeminiWebMessage({
      accountId: 'acct',
      conversationId: 'bot-1',
      clientMessageId: 'msg-upload-fail',
      text: 'Img',
      attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
      onEvent: () => undefined
    }).catch((err) => { uploadErr = err })
    expect(uploadErr).toMatchObject({ status: 504, code: 'NETWORK' })
    expect((uploadErr as { deliveryUnconfirmed?: boolean }).deliveryUnconfirmed).toBeUndefined()
  })

  it('logs redacted attachment diagnostics and content-type when StreamGenerate rejects an image turn with HTTP 400', async () => {
    const sessionUrl = 'https://content-push.googleapis.com/upload/?upload_id=bad-400&upload_protocol=resumable'
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { 'x-goog-upload-status': 'active', 'x-goog-upload-url': sessionUrl }
      }))
      .mockResolvedValueOnce(new Response('/contrib_service/ttl_1d/tok-400', {
        status: 200,
        headers: { 'x-goog-upload-status': 'final' }
      }))
      .mockResolvedValueOnce(new Response('bad', {
        status: 400,
        headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '3' }
      }))

    try {
      await expect(sendAndStreamGeminiWebMessage({
        accountId: 'acct',
        conversationId: 'bot-1',
        clientMessageId: 'msg-img-400',
        text: 'Describe',
        attachments: [{ name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: pngBase64 }],
        onEvent: () => undefined
      })).rejects.toMatchObject({ status: 400, message: 'Gemini Web StreamGenerate HTTP 400 (with 1 attachment)' })

      const streamLog = warnSpy.mock.calls.find((call) => call[0] === '[gemini-web-stream]')
      expect(streamLog).toBeDefined()
      const entry = JSON.parse(String(streamLog![1]))
      expect(entry).toMatchObject({
        httpStatus: 400,
        attachmentCount: 1,
        uploadTokenKind: 'contrib-path',
        httpErrorContentType: 'text/html',
        httpErrorContentLength: 3
      })
      expect(String(streamLog![1])).not.toContain('tok-400')
    } finally {
      warnSpy.mockRestore()
    }
  })

  function buildOtPayload(id: string, label: string, tierFlag: number | null): unknown[] {
    const payload = Array.from({ length: 18 }, () => null as unknown)
    payload[15] = [[id, label, 'desc', null, null, null, null, null, null, null, null, null, null, null, null, null, null, 3]]
    if (tierFlag !== null) payload[16] = [tierFlag]
    return payload
  }

  function makeDeferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => { resolve = res })
    return { promise, resolve }
  }

  async function sendWebDefaultAndGetInner(accountId: string, clientMessageId: string): Promise<unknown[]> {
    const events: GeminiWebTurnEvent[] = []
    await sendAndStreamGeminiWebMessage({
      accountId,
      conversationId: 'bot-1',
      clientMessageId,
      text: 'Hi default',
      onEvent: (e) => events.push(e)
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'stream' && e.done)).toBe(true))
    const streamCalls = fetchRpc.mock.calls.filter(([url]) => String(url).includes('/StreamGenerate'))
    const lastStream = streamCalls[streamCalls.length - 1]!
    return JSON.parse(JSON.parse(new URLSearchParams(String(lastStream[1].body)).get('f.req')!)[1])
  }

  it('drops stale in-flight otAQ7b responses after invalidateGeminiWebBootstrap', async () => {
    const { fetchGeminiWebModels, invalidateGeminiWebBootstrap } = await import('./geminiWebClient')
    const staleOt = makeDeferred<Response>()
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return staleOt.promise
      return streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_inv123456789', 'r_inv', 'rc_inv']], ['ok']]])])
    })

    const pending = fetchGeminiWebModels('acct')
    await vi.waitFor(() => expect(fetchRpc.mock.calls.some(([u]) => String(u).includes('otAQ7b'))).toBe(true))
    invalidateGeminiWebBootstrap('acct')
    staleOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'StalePaid', 8))}`, { status: 200 }))
    await pending

    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('2222222222222222', 'FreshFree', null))}`, { status: 200 })
      return streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_inv123456789', 'r_inv2', 'rc_inv2']], ['ok']]])])
    })
    const refreshed = await fetchGeminiWebModels('acct')
    expect(refreshed.map((m) => m.id)).toEqual(['2222222222222222'])
    const inner = await sendWebDefaultAndGetInner('acct', 'msg-inv-stale')
    expect(inner[49]).toBeNull()
  })

  it('prevents an older otAQ7b request from overwriting a newer forceRefresh result', async () => {
    const { fetchGeminiWebModels } = await import('./geminiWebClient')
    const olderOt = makeDeferred<Response>()
    const newerOt = makeDeferred<Response>()
    let otCall = 0
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return ++otCall === 1 ? olderOt.promise : newerOt.promise
      return streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_race12345678', 'r_rc', 'rc_rc']], ['ok']]])])
    })

    const older = fetchGeminiWebModels('acct')
    await vi.waitFor(() => expect(otCall).toBe(1))
    const newer = fetchGeminiWebModels('acct', { forceRefresh: true })
    await vi.waitFor(() => expect(otCall).toBe(2))

    newerOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('2222222222222222', 'FreshFree', null))}`, { status: 200 }))
    await newer
    olderOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'StalePaid', 8))}`, { status: 200 }))
    await older

    expect((await fetchGeminiWebModels('acct')).map((m) => m.id)).toEqual(['2222222222222222'])
    const inner = await sendWebDefaultAndGetInner('acct', 'msg-race')
    expect(inner[49]).toBeNull()
  })

  it('keeps otAQ7b deduplicated across its own 401 retry', async () => {
    const { fetchGeminiWebModels } = await import('./geminiWebClient')
    const retryOt = makeDeferred<Response>()
    let otCount = 0
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) {
        otCount += 1
        if (otCount === 1) return new Response('unauthorized', { status: 401 })
        return retryOt.promise
      }
      return new Response('', { status: 200 })
    })

    const p1 = fetchGeminiWebModels('acct')
    await vi.waitFor(() => expect(otCount).toBe(2))
    const p2 = fetchGeminiWebModels('acct')
    retryOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Paid', 8))}`, { status: 200 }))
    const [m1, m2] = await Promise.all([p1, p2])
    expect(otCount).toBe(2)
    expect(m1.map((m) => m.id)).toEqual(['1111111111111111'])
    expect(m2.map((m) => m.id)).toEqual(['1111111111111111'])
  })

  it('expires accountCapacityCache after MODEL_CATALOG_TTL_MS', async () => {
    vi.useFakeTimers()
    try {
      const { fetchGeminiWebModels } = await import('./geminiWebClient')
      fetchRpc
        .mockResolvedValueOnce(htmlResponse(APP_HTML))
        .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Paid', 8))}`, { status: 200 }))
        .mockResolvedValueOnce(htmlResponse(APP_HTML))
        .mockResolvedValueOnce(streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_ttl123456789', 'r_ttl', 'rc_ttl']], ['ok']]])]))

      expect(await fetchGeminiWebModels('acct')).toHaveLength(1)
      vi.advanceTimersByTime(5 * 60_000 + 1)
      const inner = await sendWebDefaultAndGetInner('acct', 'msg-ttl')
      expect(inner[49]).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('awaits in-flight otAQ7b prefetch on web-default turns and re-warms after invalidation', async () => {
    const { fetchGeminiWebModels, invalidateGeminiWebBootstrap } = await import('./geminiWebClient')
    const otDeferred = makeDeferred<Response>()
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return otDeferred.promise
      return streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_wait12345678', 'r_w', 'rc_w']], ['ok']]])])
    })

    const prefetch = fetchGeminiWebModels('acct')
    await vi.waitFor(() => expect(fetchRpc.mock.calls.some(([u]) => String(u).includes('otAQ7b'))).toBe(true))
    const sendPromise = sendWebDefaultAndGetInner('acct', 'msg-wait')
    await Promise.resolve()
    otDeferred.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Paid', 8))}`, { status: 200 }))
    const [innerWhileInFlight] = await Promise.all([sendPromise, prefetch])
    expect(innerWhileInFlight[49]).toBe(40)

    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Paid', 8))}`, { status: 200 })
      return streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_wait12345678', 'r_w2', 'rc_w2']], ['ok']]])])
    })
    invalidateGeminiWebBootstrap('acct')
    const innerAfterInv = await sendWebDefaultAndGetInner('acct', 'msg-after-inv')
    expect(innerAfterInv[49]).toBe(40)
  })

  it('does not overwrite cached paid capacityTail on empty otAQ7b responses', async () => {
    const { fetchGeminiWebModels } = await import('./geminiWebClient')
    fetchRpc
      .mockResolvedValueOnce(htmlResponse(APP_HTML))
      .mockResolvedValueOnce(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Paid', 8))}`, { status: 200 }))
      .mockResolvedValueOnce(new Response(")]}'\n\n", { status: 200 }))
      .mockResolvedValueOnce(streamResponse([")]}\'\n\n" + wrb('hNvQHb', [[[['c_emp123456789', 'r_e', 'rc_e']], ['ok']]])]))

    expect(await fetchGeminiWebModels('acct')).toHaveLength(1)
    expect(await fetchGeminiWebModels('acct', { forceRefresh: true })).toEqual([])
    const inner = await sendWebDefaultAndGetInner('acct', 'msg-empty-ot')
    expect(inner[49]).toBe(40)
  })

  it('resolveDefaultGeminiWebModelId persists the first model, respects mid-flight picks, and guards cleared accounts', async () => {
    const { resolveDefaultGeminiWebModelId, getGeminiWebAccountPrefs, setGeminiWebAccountPrefs, clearGeminiWebAccountState } = await import('./geminiWebClient')
    const firstOt = makeDeferred<Response>()
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return firstOt.promise
      return new Response('', { status: 200 })
    })

    const p1 = resolveDefaultGeminiWebModelId('acct')
    await vi.waitFor(() => expect(fetchRpc.mock.calls.some(([u]) => String(u).includes('otAQ7b'))).toBe(true))
    firstOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Auto', 8))}`, { status: 200 }))
    expect(await p1).toBe('1111111111111111')
    expect(getGeminiWebAccountPrefs('acct').modelId).toBe('1111111111111111')

    // Mid-flight manual choice wins over auto-selection.
    clearGeminiWebAccountState('acct')
    const secondOt = makeDeferred<Response>()
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return secondOt.promise
      return new Response('', { status: 200 })
    })
    const p2 = resolveDefaultGeminiWebModelId('acct')
    await vi.waitFor(() => expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('otAQ7b'))).toHaveLength(2))
    setGeminiWebAccountPrefs('acct', { modelId: '2222222222222222', modelLabel: 'Neon' })
    secondOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Auto', 8))}`, { status: 200 }))
    expect(await p2).toBe('2222222222222222')
    expect(getGeminiWebAccountPrefs('acct').modelId).toBe('2222222222222222')

    // Account cleared mid-flight must not persist stale model prefs.
    clearGeminiWebAccountState('acct')
    const thirdOt = makeDeferred<Response>()
    fetchRpc.mockImplementation(async (url) => {
      const s = String(url)
      if (s.includes('/app')) return htmlResponse(APP_HTML)
      if (s.includes('otAQ7b')) return thirdOt.promise
      return new Response('', { status: 200 })
    })
    const p3 = resolveDefaultGeminiWebModelId('acct')
    await vi.waitFor(() => expect(fetchRpc.mock.calls.filter(([u]) => String(u).includes('otAQ7b'))).toHaveLength(3))
    clearGeminiWebAccountState('acct')
    thirdOt.resolve(new Response(`)]}'\n\n${wrb('otAQ7b', buildOtPayload('1111111111111111', 'Auto', 8))}`, { status: 200 }))
    expect(await p3).toBeUndefined()
    expect(getGeminiWebAccountPrefs('acct').modelId).toBeUndefined()
  })
})
