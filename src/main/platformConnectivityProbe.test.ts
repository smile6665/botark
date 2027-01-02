import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const netFetch = vi.hoisted(() => vi.fn())
const loadAccountProxyUrl = vi.hoisted(() => vi.fn<(accountId: string) => Promise<string | undefined>>())
const resolveDotProxyUrl = vi.hoisted(() => vi.fn<(accountId: string) => Promise<string | undefined>>())

vi.mock('electron', () => ({
  app: { isReady: () => true, getPath: () => '/tmp/botark-connectivity-test' },
  net: { fetch: netFetch },
  safeStorage: {},
  session: {}
}))
vi.mock('./muse/accountProxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./muse/accountProxy')>()),
  loadAccountProxyUrl
}))
vi.mock('./dot/dotAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dot/dotAuth')>()),
  resolveDotProxyUrl
}))

import {
  classifyConnectivityError,
  computeRttMs,
  DEFAULT_CONNECTIVITY_TIMEOUT_MS,
  isManualRedirectCancellation,
  MAX_CONCURRENT_PLATFORM_PROBES,
  PLATFORM_CONNECTIVITY_ENDPOINTS,
  probeAccountPlatformConnectivity,
  probeAccountPlatformConnectivityDeduped,
  resolvePlatformProbeTarget,
  type ConnectivityFetch
} from './platformConnectivityProbe'
import { closeProxyDispatchers } from './proxyTransport'

afterAll(async () => {
  await closeProxyDispatchers()
})

beforeEach(() => {
  netFetch.mockReset()
  loadAccountProxyUrl.mockReset()
  resolveDotProxyUrl.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

function fakeResponse(
  status: number,
  opts: { url?: string; type?: Response['type'] } = {}
): Response & { cancelSpy: ReturnType<typeof vi.fn> } {
  const cancelSpy = vi.fn(async () => undefined)
  const res = {
    status,
    type: opts.type ?? 'basic',
    url: opts.url ?? '',
    body: { cancel: cancelSpy },
    cancelSpy
  }
  return res as unknown as Response & { cancelSpy: ReturnType<typeof vi.fn> }
}

function clock(...ticks: number[]): () => number {
  let i = 0
  return () => ticks[Math.min(i++, ticks.length - 1)]!
}

describe('canonical platform probe endpoints', () => {
  it('reuses each adapter’s official https endpoint with no embedded credentials', () => {
    const expectedHosts: Record<string, string> = {
      'meta-muse': 'muse.ai',
      dot: 'chatgpt.com',
      grok: 'api2.cursor.sh',
      hark: 'app.hark.com',
      gemini: 'generativelanguage.googleapis.com',
      qwen: 'dashscope.aliyuncs.com',
      doubao: 'ark.cn-beijing.volces.com',
      'gemini-web': 'gemini.google.com',
      antigravity: 'aicode.clients6.google.com',
      cue: 'api.manus.im',
      today: 'api.today.ai',
      fo: 'mcp.api.wajo.ai'
    }
    expect(Object.keys(PLATFORM_CONNECTIVITY_ENDPOINTS).sort()).toEqual(Object.keys(expectedHosts).sort())
    for (const [platformId, host] of Object.entries(expectedHosts)) {
      const target = resolvePlatformProbeTarget(platformId)
      expect(target, platformId).not.toBeNull()
      expect(target!.host).toBe(host)
      expect(target!.origin).toBe(`https://${host}`)
      const parsed = new URL(target!.url)
      expect(parsed.protocol).toBe('https:')
      expect(parsed.username).toBe('')
      expect(parsed.password).toBe('')
    }
  })

  it('excludes local and user-configured gateway platforms and arbitrary URLs', () => {
    for (const id of ['hermes', 'ds-bot', 'orca', 'https://attacker.example/steal', '__proto__', '']) {
      expect(resolvePlatformProbeTarget(id), id).toBeNull()
    }
  })
})

describe('egress routing and fail-closed proxy enforcement', () => {
  it('routes through the account proxy and never falls back to direct net.fetch when the proxy refuses', async () => {
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:9')
    const result = await probeAccountPlatformConnectivity('acc-proxy', 'grok')
    expect(loadAccountProxyUrl).toHaveBeenCalledWith('acc-proxy')
    expect(result.ok).toBe(false)
    expect(result.egress).toBe('proxy')
    expect(result.targetHost).toBe('api2.cursor.sh')
    expect(result.reason).toBe('proxy_refused')
    expect(netFetch).not.toHaveBeenCalled()
  })

  it('fails closed without any network call when the saved proxy cannot be decrypted', async () => {
    const unreadable = Object.assign(new Error('代理配置无法读取（系统钥匙串/加密不可用），已阻止直连'), {
      name: 'ProxyConfigUnreadableError'
    })
    loadAccountProxyUrl.mockRejectedValue(unreadable)
    const fetchImpl = vi.fn<ConnectivityFetch>()

    const result = await probeAccountPlatformConnectivity('acc-locked', 'hark', { fetchImpl })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('proxy_config')
    expect(result.egress).toBe('proxy')
    expect(result.targetHost).toBe('app.hark.com')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(netFetch).not.toHaveBeenCalled()
  })

  it('fails closed on an unusable proxy URL instead of probing direct', async () => {
    loadAccountProxyUrl.mockResolvedValue('not a proxy url')
    const result = await probeAccountPlatformConnectivity('acc-bad', 'grok')
    expect(loadAccountProxyUrl).toHaveBeenCalledWith('acc-bad')
    expect(result.ok).toBe(false)
    expect(result.egress).toBe('proxy')
    expect(result.reason).toBe('proxy_config')
    expect(netFetch).not.toHaveBeenCalled()
  })

  it('resolves Dot accounts through resolveDotProxyUrl so the probe matches Dot’s real egress', async () => {
    resolveDotProxyUrl.mockResolvedValue('socks5://alice:s3cr3t@127.0.0.1:1080')
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(404))
    const result = await probeAccountPlatformConnectivity('acc-dot', 'dot', { fetchImpl, now: clock(0, 20) })
    expect(resolveDotProxyUrl).toHaveBeenCalledWith('acc-dot')
    expect(loadAccountProxyUrl).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe('socks5://alice:s3cr3t@127.0.0.1:1080')
    expect(fetchImpl.mock.calls[0]![1]).toBe('https://chatgpt.com/backend-api')
    expect(result.egress).toBe('proxy')
  })

  it('probes direct with an undefined proxy URL when the account has no proxy', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(200))
    const result = await probeAccountPlatformConnectivity('acc-direct', 'meta-muse', { fetchImpl, now: clock(10, 45) })
    expect(fetchImpl.mock.calls[0]![0]).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.egress).toBe('direct')
    expect(result.rttMs).toBe(35)
  })

  it('does not touch the proxy store or network for unsupported platforms', async () => {
    const fetchImpl = vi.fn<ConnectivityFetch>()
    for (const platformId of ['hermes', 'ds-bot', 'orca', 'https://evil.example']) {
      const result = await probeAccountPlatformConnectivity('acc-1', platformId, { fetchImpl })
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('unsupported_platform')
      expect(result.platformId).toBe(platformId)
    }
    expect(loadAccountProxyUrl).not.toHaveBeenCalled()
    expect(resolveDotProxyUrl).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(netFetch).not.toHaveBeenCalled()
  })
})

describe('request hygiene and redirect safety', () => {
  it('sends an unauthenticated GET with no credentials, cookies, or authorization headers', async () => {
    loadAccountProxyUrl.mockResolvedValue('http://alice:s3cr3t@127.0.0.1:8080')
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(200))
    await probeAccountPlatformConnectivity('acc-1', 'gemini', { fetchImpl, now: clock(0, 12) })

    const [proxyUrl, url, init] = fetchImpl.mock.calls[0]!
    expect(proxyUrl).toBe('http://alice:s3cr3t@127.0.0.1:8080')
    expect(url).toBe('https://generativelanguage.googleapis.com/')
    expect(init?.method).toBe('GET')
    expect(init?.redirect).toBe('manual')
    expect(init?.credentials).toBe('omit')
    const headers = new Headers(init?.headers)
    const headerNames = [...headers.keys()].sort()
    expect(headerNames).toEqual(['accept', 'cache-control'])
    for (const forbidden of ['authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'proxy-authorization']) {
      expect(headers.has(forbidden), forbidden).toBe(false)
    }
    expect(JSON.stringify(init)).not.toContain('s3cr3t')
    expect(init?.body).toBeUndefined()
  })

  it('refuses a cross-origin redirect target even if a transport followed one', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const crossOrigin = vi.fn<ConnectivityFetch>(async () =>
      fakeResponse(200, { url: 'https://login.evil.example/callback' })
    )
    const blocked = await probeAccountPlatformConnectivity('acc-1', 'gemini-web', {
      fetchImpl: crossOrigin,
      now: clock(0, 50)
    })
    expect(crossOrigin.mock.calls[0]![2]?.redirect).toBe('manual')
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toBe('redirect_blocked')
    expect(blocked.rttMs).toBe(50)

    const sameOrigin = vi.fn<ConnectivityFetch>(async () =>
      fakeResponse(200, { url: 'https://gemini.google.com/app' })
    )
    const allowed = await probeAccountPlatformConnectivity('acc-1', 'gemini-web', {
      fetchImpl: sameOrigin,
      now: clock(0, 33)
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.rttMs).toBe(33)
  })

  it('reports a direct-egress manual-redirect rejection as a reachable 3xx with RTT (Electron net.fetch behavior)', async () => {
    // Verified against Electron 45.7.0: `net.fetch(url, { redirect: 'manual' })`
    // rejects with Error("Redirect was cancelled") for 3xx instead of resolving
    // an opaqueredirect response. The redirect is never followed.
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => {
      throw new Error('Redirect was cancelled')
    })
    const result = await probeAccountPlatformConnectivity('acc-direct', 'meta-muse', {
      fetchImpl,
      now: clock(1_000, 1_048)
    })
    expect(fetchImpl.mock.calls[0]![2]?.redirect).toBe('manual')
    expect(result).toMatchObject({
      ok: true,
      platformId: 'meta-muse',
      targetHost: 'muse.ai',
      egress: 'direct',
      rttMs: 48,
      statusClass: '3xx'
    })
    expect(result.statusCode).toBeUndefined()
    expect(result.reason).toBeUndefined()
    expect(result.detail).toBeUndefined()
  })

  it('reports a proxy-egress 302 resolution as a reachable 3xx with RTT (undici behavior)', async () => {
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:8080')
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(302))
    const result = await probeAccountPlatformConnectivity('acc-proxy', 'meta-muse', {
      fetchImpl,
      now: clock(500, 573)
    })
    expect(fetchImpl.mock.calls[0]![2]?.redirect).toBe('manual')
    expect(result).toMatchObject({
      ok: true,
      egress: 'proxy',
      rttMs: 73,
      statusCode: 302,
      statusClass: '3xx'
    })
  })

  it('also accepts spec opaqueredirect responses from non-Electron fetch implementations', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(0, { type: 'opaqueredirect' }))
    const result = await probeAccountPlatformConnectivity('acc-1', 'gemini-web', { fetchImpl, now: clock(0, 61) })
    expect(result.ok).toBe(true)
    expect(result.statusClass).toBe('3xx')
    expect(result.statusCode).toBeUndefined()
    expect(result.rttMs).toBe(61)
  })

  it('never reports a redirect cancellation as reachable when the probe timed out or was aborted', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const hangingRedirect = vi.fn<ConnectivityFetch>(
      (_proxy, _url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Redirect was cancelled')))
        })
    )
    const pending = probeAccountPlatformConnectivity('acc-1', 'meta-muse', { fetchImpl: hangingRedirect })
    await vi.advanceTimersByTimeAsync(DEFAULT_CONNECTIVITY_TIMEOUT_MS)
    const timedOut = await pending
    expect(timedOut.ok).toBe(false)
    expect(timedOut.reason).toBe('timeout')

    const controller = new AbortController()
    const pendingAbort = probeAccountPlatformConnectivity('acc-1', 'meta-muse', {
      fetchImpl: hangingRedirect,
      signal: controller.signal
    })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    const aborted = await pendingAbort
    expect(aborted.ok).toBe(false)
    expect(aborted.reason).toBe('aborted')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not report a proxy-egress "Redirect was cancelled" error as a reachable 3xx', async () => {
    // Only Electron's direct `net.fetch` produces this rejection for a real 3xx;
    // on the proxy path (undici) the same message is a genuine failure.
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:8080')
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => {
      throw new Error('Redirect was cancelled')
    })
    const result = await probeAccountPlatformConnectivity('acc-proxy', 'meta-muse', {
      fetchImpl,
      now: clock(0, 30)
    })
    expect(result.ok).toBe(false)
    expect(result.egress).toBe('proxy')
    expect(result.reason).toBe('network')
    expect(result.statusClass).toBeUndefined()
    expect(result.rttMs).toBeUndefined()
  })

  it('does not misclassify unrelated errors that merely mention redirects', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => {
      throw new Error('Too many redirects while fetching https://muse.ai/')
    })
    const result = await probeAccountPlatformConnectivity('acc-1', 'meta-muse', { fetchImpl })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('network')
  })

  it('cancels the response body on success and on HTTP error so sockets are released', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const okRes = fakeResponse(204)
    await probeAccountPlatformConnectivity('acc-1', 'hark', { fetchImpl: async () => okRes, now: clock(0, 5) })
    expect(okRes.cancelSpy).toHaveBeenCalledTimes(1)

    const errRes = fakeResponse(503)
    await probeAccountPlatformConnectivity('acc-1', 'hark', { fetchImpl: async () => errRes, now: clock(0, 5) })
    expect(errRes.cancelSpy).toHaveBeenCalledTimes(1)
  })
})

describe('RTT measurement, timeout, and abort', () => {
  it('computes RTT from the injected monotonic clock and clamps sub-millisecond reads to 1 ms', async () => {
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(200))

    const a = await probeAccountPlatformConnectivity('acc-1', 'grok', {
      fetchImpl,
      now: clock(1_000, 1_142.4),
      nowEpoch: () => 1_700_000_000_000
    })
    expect(a.rttMs).toBe(142)
    expect(a.checkedAt).toBe(1_700_000_000_000)

    const b = await probeAccountPlatformConnectivity('acc-1', 'grok', { fetchImpl, now: clock(5, 5.2) })
    expect(b.rttMs).toBe(1)
  })

  it('guards non-finite clock reads so rttMs is never NaN or infinite', async () => {
    expect(computeRttMs(Number.NaN, 10)).toBeUndefined()
    expect(computeRttMs(0, Number.NaN)).toBeUndefined()
    expect(computeRttMs(0, Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(computeRttMs(Number.NEGATIVE_INFINITY, 0)).toBeUndefined()
    expect(computeRttMs(100, 40)).toBe(1)
    expect(computeRttMs(100, 142.6)).toBe(43)

    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(200))
    const nanResult = await probeAccountPlatformConnectivity('acc-1', 'grok', {
      fetchImpl,
      now: () => Number.NaN
    })
    expect(nanResult.ok).toBe(true)
    expect(nanResult.rttMs).toBeUndefined()
    expect(Number.isNaN(nanResult.rttMs as number)).toBe(false)

    const infRedirect = await probeAccountPlatformConnectivity('acc-1', 'meta-muse', {
      fetchImpl: async () => {
        throw new Error('Redirect was cancelled')
      },
      now: clock(0, Number.POSITIVE_INFINITY)
    })
    expect(infRedirect.ok).toBe(true)
    expect(infRedirect.statusClass).toBe('3xx')
    expect(infRedirect.rttMs).toBeUndefined()

    expect(isManualRedirectCancellation(new Error('Redirect was cancelled'))).toBe(true)
    expect(isManualRedirectCancellation(new TypeError('fetch failed', { cause: new Error('Redirect was cancelled') }))).toBe(true)
    expect(isManualRedirectCancellation(new Error('Too many redirects'))).toBe(false)
  })

  it('aborts at the strict timeout and leaves no timers behind', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:8080')
    let seenSignal: AbortSignal | undefined
    const fetchImpl = vi.fn<ConnectivityFetch>(
      (_proxy, _url, init) =>
        new Promise<Response>((_resolve, reject) => {
          seenSignal = init?.signal ?? undefined
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
          })
        })
    )

    const pending = probeAccountPlatformConnectivity('acc-slow', 'cue', { fetchImpl })
    await vi.advanceTimersByTimeAsync(0)
    expect(seenSignal?.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(DEFAULT_CONNECTIVITY_TIMEOUT_MS)
    const result = await pending
    expect(seenSignal?.aborted).toBe(true)
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('timeout')
    expect(result.egress).toBe('proxy')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the timeout timer when the probe completes before the deadline', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const fetchImpl = vi.fn<ConnectivityFetch>(async () => fakeResponse(200))
    const result = await probeAccountPlatformConnectivity('acc-fast', 'today', { fetchImpl, now: clock(0, 18) })
    expect(result.ok).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors a caller AbortSignal mid-flight and when already aborted', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue(undefined)
    const controller = new AbortController()
    const fetchImpl = vi.fn<ConnectivityFetch>(
      (_proxy, _url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        })
    )
    const pending = probeAccountPlatformConnectivity('acc-cancel', 'fo', { fetchImpl, signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    const cancelled = await pending
    expect(cancelled.ok).toBe(false)
    expect(cancelled.reason).toBe('aborted')
    expect(vi.getTimerCount()).toBe(0)

    const preAborted = new AbortController()
    preAborted.abort()
    const neverCalled = vi.fn<ConnectivityFetch>()
    const pre = await probeAccountPlatformConnectivity('acc-cancel', 'fo', {
      fetchImpl: neverCalled,
      signal: preAborted.signal
    })
    expect(pre.reason).toBe('aborted')
    expect(neverCalled).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps concurrent probes for multiple accounts isolated', async () => {
    const proxies: Record<string, string | undefined> = {
      'acc-a': 'http://127.0.0.1:8001',
      'acc-b': undefined,
      'acc-c': 'socks5://127.0.0.1:8003'
    }
    loadAccountProxyUrl.mockImplementation(async (id) => proxies[id])

    let tickA = 0
    const fetchImpl = vi.fn<ConnectivityFetch>(async (proxy, url) => {
      if (proxy === 'socks5://127.0.0.1:8003') {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8003'), { code: 'ECONNREFUSED' })
      }
      if (proxy === 'http://127.0.0.1:8001') tickA += 1
      expect(url.startsWith('https://')).toBe(true)
      return fakeResponse(proxy ? 200 : 404)
    })

    const [a, b, c] = await Promise.all([
      probeAccountPlatformConnectivity('acc-a', 'grok', { fetchImpl, now: clock(0, 120) }),
      probeAccountPlatformConnectivity('acc-b', 'hark', { fetchImpl, now: clock(0, 40) }),
      probeAccountPlatformConnectivity('acc-c', 'cue', { fetchImpl, now: clock(0, 999) })
    ])

    expect(a).toMatchObject({ ok: true, platformId: 'grok', egress: 'proxy', rttMs: 120, targetHost: 'api2.cursor.sh' })
    expect(b).toMatchObject({ ok: true, platformId: 'hark', egress: 'direct', rttMs: 40, targetHost: 'app.hark.com' })
    expect(c).toMatchObject({ ok: false, platformId: 'cue', egress: 'proxy', reason: 'proxy_refused', targetHost: 'api.manus.im' })
    expect(c.rttMs).toBeUndefined()
    expect(tickA).toBe(1)
    expect(netFetch).not.toHaveBeenCalled()
  })
})

describe('error classification and credential redaction', () => {
  it('maps HTTP status classes: 2xx/3xx/4xx are reachable, 5xx and 407 are precise failures', async () => {
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:8080')
    const statusCase = async (status: number) =>
      probeAccountPlatformConnectivity('acc-1', 'doubao', {
        fetchImpl: async () => fakeResponse(status),
        now: clock(0, 77)
      })

    expect(await statusCase(200)).toMatchObject({ ok: true, statusCode: 200, statusClass: '2xx', rttMs: 77 })
    expect(await statusCase(302)).toMatchObject({ ok: true, statusCode: 302, statusClass: '3xx', rttMs: 77 })
    expect(await statusCase(401)).toMatchObject({ ok: true, statusCode: 401, statusClass: '4xx', rttMs: 77 })
    expect(await statusCase(404)).toMatchObject({ ok: true, statusCode: 404, statusClass: '4xx', rttMs: 77 })
    expect(await statusCase(503)).toMatchObject({
      ok: false,
      reason: 'http_error',
      statusCode: 503,
      statusClass: '5xx',
      rttMs: 77
    })
    expect(await statusCase(407)).toMatchObject({ ok: false, reason: 'proxy_auth', statusCode: 407, rttMs: 77 })
  })

  it('classifies timeout, DNS, TLS, proxy auth, refused, unreachable, and fallback errors', () => {
    const err = (message: string, code?: string, name?: string) =>
      Object.assign(new Error(message), { ...(code ? { code } : {}), ...(name ? { name } : {}) })

    expect(classifyConnectivityError(err('connect ETIMEDOUT', 'ETIMEDOUT'), { viaProxy: true }).reason).toBe('timeout')
    expect(classifyConnectivityError(err('Connect Timeout Error', 'UND_ERR_CONNECT_TIMEOUT'), { viaProxy: false }).reason).toBe('timeout')
    expect(classifyConnectivityError(err('aborted', undefined, 'TimeoutError'), { viaProxy: false }).reason).toBe('timeout')
    expect(classifyConnectivityError(err('getaddrinfo ENOTFOUND proxy.local', 'ENOTFOUND'), { viaProxy: true }).reason).toBe('dns')
    expect(classifyConnectivityError(err('getaddrinfo EAI_AGAIN api2.cursor.sh', 'EAI_AGAIN'), { viaProxy: false }).reason).toBe('dns')
    expect(classifyConnectivityError(err('Hostname/IP does not match certificate', 'ERR_TLS_CERT_ALTNAME_INVALID'), { viaProxy: false }).reason).toBe('tls')
    expect(classifyConnectivityError(err('self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT'), { viaProxy: true }).reason).toBe('tls')
    expect(classifyConnectivityError(err('407 Proxy Authentication Required'), { viaProxy: true }).reason).toBe('proxy_auth')
    expect(classifyConnectivityError(err('Socks5 proxy rejected connection - auth not allowed'), { viaProxy: true }).reason).toBe('proxy_auth')
    expect(classifyConnectivityError(err('connect ECONNREFUSED 127.0.0.1:8080', 'ECONNREFUSED'), { viaProxy: true }).reason).toBe('proxy_refused')
    expect(classifyConnectivityError(err('connect ECONNREFUSED 93.184.216.34:443', 'ECONNREFUSED'), { viaProxy: false }).reason).toBe('network')
    expect(classifyConnectivityError(err('read ECONNRESET', 'ECONNRESET'), { viaProxy: true }).reason).toBe('proxy_unreachable')
    expect(classifyConnectivityError(err('other side closed', 'UND_ERR_SOCKET'), { viaProxy: true }).reason).toBe('proxy_unreachable')
    expect(classifyConnectivityError(err('something odd happened'), { viaProxy: false }).reason).toBe('network')

    const wrapped = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND proxy.local'), { code: 'ENOTFOUND' })
    })
    expect(classifyConnectivityError(wrapped, { viaProxy: true }).reason).toBe('dns')
  })

  it('never leaks proxy credentials into result details', async () => {
    loadAccountProxyUrl.mockResolvedValue('http://alice:s3cr3t@proxy.local:8080')
    const leaky = new TypeError('fetch failed', {
      cause: Object.assign(new Error('proxy http://alice:s3cr3t@proxy.local:8080 tunnel failed (ECONNRESET)'), {
        code: 'ECONNRESET'
      })
    })
    const result = await probeAccountPlatformConnectivity('acc-leak', 'grok', {
      fetchImpl: async () => {
        throw leaky
      }
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('proxy_unreachable')
    expect(result.detail).toBeDefined()
    expect(result.detail).not.toContain('s3cr3t')
    expect(result.detail).not.toContain('alice')
    expect(result.detail).toContain('***@proxy.local:8080')

    const bare = classifyConnectivityError(new Error('dial alice:hunter2@proxy.local:1080 refused'), { viaProxy: true })
    expect(bare.detail).not.toContain('hunter2')
    expect(bare.detail).not.toContain('alice')
  })
})

describe('in-flight dedup and concurrency cap', () => {
  it('coalesces concurrent probes for the same account and platform into a single transport call', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue('http://127.0.0.1:8080')
    let release!: (res: Response) => void
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    const fetchImpl = vi.fn<ConnectivityFetch>(() => gate)

    const calls = Array.from({ length: 40 }, () =>
      probeAccountPlatformConnectivityDeduped('acc-hot', 'grok', { fetchImpl, now: clock(0, 55) })
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    release(fakeResponse(200))
    const results = await Promise.all(calls)
    expect(results).toHaveLength(40)
    for (const result of results) {
      expect(result).toMatchObject({ ok: true, rttMs: 55, egress: 'proxy', targetHost: 'api2.cursor.sh' })
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)

    // After settlement the in-flight entry clears so a later click runs a fresh probe.
    const later = probeAccountPlatformConnectivityDeduped('acc-hot', 'grok', { fetchImpl, now: clock(0, 12) })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    release(fakeResponse(200))
    expect((await later).rttMs).toBe(12)
  })

  it('bounds concurrent probes across distinct accounts to MAX_CONCURRENT_PLATFORM_PROBES', async () => {
    vi.useFakeTimers()
    loadAccountProxyUrl.mockResolvedValue(undefined)
    let active = 0
    let maxActive = 0
    const releases: Array<() => void> = []
    const fetchImpl = vi.fn<ConnectivityFetch>(
      () =>
        new Promise<Response>((resolve) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          releases.push(() => {
            active -= 1
            resolve(fakeResponse(200))
          })
        })
    )

    const total = MAX_CONCURRENT_PLATFORM_PROBES + 3
    const pending = Array.from({ length: total }, (_, i) =>
      probeAccountPlatformConnectivityDeduped(`acc-${i}`, 'hark', { fetchImpl, now: clock(0, 10) })
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_CONCURRENT_PLATFORM_PROBES)
    expect(maxActive).toBe(MAX_CONCURRENT_PLATFORM_PROBES)

    for (let guard = 0; guard < total * 4 && releases.length > 0; guard += 1) {
      releases.shift()!()
      await vi.advanceTimersByTimeAsync(0)
    }
    const results = await Promise.all(pending)
    expect(results).toHaveLength(total)
    expect(results.every((r) => r.ok)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(total)
    expect(maxActive).toBeLessThanOrEqual(MAX_CONCURRENT_PLATFORM_PROBES)
    expect(vi.getTimerCount()).toBe(0)
  })
})
