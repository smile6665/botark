import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildGeminiWebAuthLogEntry,
  classifyGeminiWebRedirectUrl,
  getGeminiWebDiagnosticLogPath,
  logGeminiWebAuthDiagnostic,
  logGeminiWebHistoryDiagnostic,
  summarizeGeminiWebCookies
} from './geminiWebDiagnostics'

const { fetchRpc, getCookies, logsDir } = vi.hoisted(() => ({
  fetchRpc: vi.fn<(_url: string, _opts: RequestInit) => Promise<Response>>(),
  getCookies: vi.fn(async (_filter: { url: string }) => [
    { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
    { name: '__Secure-1PSID', value: 'SECRET_1PSID_VALUE' },
    { name: 'OSID', value: 'SECRET_OSID_VALUE' }
  ]),
  logsDir: { path: '' }
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'logs' ? logsDir.path : '') },
  session: {
    fromPartition: () => ({
      fetch: fetchRpc,
      getUserAgent: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/156.0.0.0 Safari/537.36',
      cookies: {
        get: async (filter: { url: string }) => (filter.url.includes('.invalid') ? [] : getCookies(filter)),
        set: async () => undefined
      }
    })
  }
}))
vi.mock('../muse/accountProxy', () => ({
  applyProxyToPartition: async () => undefined,
  loadProxyConfig: async () => ({ mode: 'socks5' })
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))

describe('geminiWebDiagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T06:00:00Z'))
    logsDir.path = mkdtempSync(join(tmpdir(), 'botark-gw-logs-'))
    fetchRpc.mockReset()
    getCookies.mockClear()
  })

  afterEach(() => {
    if (logsDir.path) rmSync(logsDir.path, { recursive: true, force: true })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('classifies Google redirect targets into fixed redacted categories without retaining URLs', () => {
    expect(classifyGeminiWebRedirectUrl('https://gemini.google.com/app')).toBe('gemini-app')
    expect(classifyGeminiWebRedirectUrl('https://gemini.google.com/accounts/SetOSID?osidt=SECRET_TOKEN')).toBe('set-osid')
    expect(classifyGeminiWebRedirectUrl('https://accounts.google.com/ServiceLogin?passive=1209600&osid=1')).toBe('set-osid')
    expect(classifyGeminiWebRedirectUrl('https://accounts.google.com/ServiceLogin?continue=SECRET')).toBe('google-signin')
    expect(classifyGeminiWebRedirectUrl('https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn')).toBe('google-signin')
    expect(classifyGeminiWebRedirectUrl('https://accounts.google.com/AccountChooser?continue=SECRET')).toBe('account-chooser')
    expect(classifyGeminiWebRedirectUrl('https://accounts.google.com/CookieMismatch?continue=SECRET')).toBe('cookie-mismatch')
    expect(classifyGeminiWebRedirectUrl('https://www.google.com/sorry/index?q=SECRET')).toBe('captcha')
    expect(classifyGeminiWebRedirectUrl('https://evil.example/app')).toBeUndefined()
  })

  it('writes a bounded, redacted diagnostic log file under Electron logs path', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const logPath = getGeminiWebDiagnosticLogPath()!
    expect(logPath).toBe(join(logsDir.path, 'gemini-web-auth.log'))
    writeFileSync(logPath, 'old-entry\n'.repeat(8000), 'utf8')

    logGeminiWebAuthDiagnostic({
      stage: 'import-verify',
      outcome: 'unauthorized',
      endpoint: 'bootstrap',
      httpStatus: 401,
      errorCode: 'SESSION_EXPIRED',
      redirectKind: 'google-signin',
      cookiePresence: summarizeGeminiWebCookies([
        { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
        { name: 'OSID', value: 'SECRET_OSID_VALUE' }
      ])
    })

    const content = readFileSync(logPath, 'utf8')
    expect(content.length).toBeLessThan(70_000)
    expect(content).toContain('[gemini-web-auth] {"stage":"import-verify","outcome":"unauthorized"')
    expect(content).not.toContain('SECRET_')
  })

  it('builds a redacted structured log entry and strips non-allowlisted strings', () => {
    const entry = buildGeminiWebAuthLogEntry({
      stage: 'login-probe',
      outcome: 'cookie-mismatch',
      endpoint: 'bootstrap',
      httpStatus: 401,
      errorCode: 'alice@example.com',
      redirectKind: 'cookie-mismatch',
      redirectHops: 2,
      authUser: '1',
      attemptedAuthUsers: ['0', '1', 'invalid'],
      cookiePresence: summarizeGeminiWebCookies([
        { name: 'SAPISID', value: 'SECRET_SAPISID_VALUE' },
        { name: '__Secure-1PSID', value: 'SECRET_1PSID_VALUE' },
        { name: 'OSID', value: 'SECRET_OSID_VALUE' },
        { name: '__Secure-1PSIDTS', value: 'SECRET_PSIDTS_VALUE' }
      ]),
      cookiesRotatedDuringBootstrap: true,
      clockSkewMs: 4_500,
      proxyMode: 'socks5',
      firefoxCompat: false
    })
    expect(entry).toEqual({
      stage: 'login-probe',
      outcome: 'cookie-mismatch',
      hasSigningCookie: true,
      signingCookies: ['SAPISID'],
      hasSessionCookie: true,
      sessionCookies: ['__Secure-1PSID'],
      hasOsidCookie: true,
      hasPsidtsCookie: true,
      hasPsidccCookie: false,
      hasAccountsCookie: false,
      endpoint: 'bootstrap',
      authUser: '1',
      attemptedAuthUsers: ['0', '1'],
      httpStatus: 401,
      redirectKind: 'cookie-mismatch',
      redirectHops: 2,
      cookiesRotatedDuringBootstrap: true,
      clockSkewMs: 5000,
      proxyMode: 'socks5',
      firefoxCompat: false
    })
    expect(JSON.stringify(entry)).not.toContain('SECRET_')
    expect(JSON.stringify(entry)).not.toContain('alice@example.com')
  })

  it('logs redacted diagnostics on probe failures without leaking cookies, tokens, account IDs, or emails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { probeGeminiWebSession } = await import('./geminiWebClient')
    fetchRpc.mockImplementation(async () => new Response(
      '<html><body><script>WIZ_global_data = {"FdrFJe":"SECRET_SID","cfb2h":"boq_gemini-web-uiserver_x"};</script><a href="https://accounts.google.com/ServiceLogin?continue=alice@example.com">Sign in</a></body></html>',
      { status: 200 }
    ))

    const probe = await probeGeminiWebSession('user-private-account-id', undefined, 'login-probe')
    expect(probe.signedIn).toBe(false)
    expect(warn).toHaveBeenCalled()
    const output = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(output).toContain('[gemini-web-auth]')
    expect(output).toContain('"stage":"bootstrap"')
    expect(output).toContain('"outcome":"session-expired"')
    expect(output).toContain('"hasSigningCookie":true')
    expect(output).toContain('"hasSessionCookie":true')
    expect(output).toContain('"hasOsidCookie":true')
    expect(output).not.toContain('SECRET_')
    expect(output).not.toContain('user-private-account-id')
    expect(output).not.toContain('alice@example.com')
    expect(output).not.toContain('SAPISIDHASH ')
  })

  it('logs redacted stream stage timings without leaking prompt or secret data', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { logGeminiWebStreamDiagnostic } = await import('./geminiWebDiagnostics')
    logGeminiWebStreamDiagnostic({
      phase: 'stream',
      outcome: 'ok',
      httpStatus: 200,
      elapsedMs: 1234.4,
      headersReceived: true,
      firstFrameReceived: true,
      accepted: true,
      connectTimedOut: false,
      userCancelled: false,
      prepareMs: 12,
      cursorMs: 0,
      bootstrapMs: 0,
      uploadMs: 0,
      headersMs: 320,
      firstFrameMs: 410,
      firstTextMs: 425,
      streamEmitMs: 426,
      totalMs: 1234,
      bootstrapCacheHit: true,
      cursorCacheHit: true,
      stallChecks: 1,
      frameLengthUnit: 'utf8-bytes',
      firstByteMs: 120,
      lastByteMs: 1230,
      chunkCount: 4,
      bytesReceived: 700,
      historyCheck: 'NO_NEW_TURN',
      historyErrorStatus: 500,
      historyErrorCode: 'HTTP_500',
      rpcErrorCode: 99999,
      requestedModelId: '56fdd199312815e2',
      requestedModel: 'Neon 1.0',
      reportedModel: '3.6 Flash',
      frameCount: 5,
      hasNewResponseId: true,
      firstDecodedFrameMs: 180,
      firstRpcMs: 185,
      declaredLen: 180,
      availableUnits: 179,
      availableBytes: 179,
      trailingLF: true,
      envelopeKind: 'wrb.fr'
    })
    const output = info.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(output).toContain('[gemini-web-stream]')
    expect(output).toContain('"phase":"stream"')
    expect(output).toContain('"outcome":"ok"')
    expect(output).toContain('"prepareMs":12')
    expect(output).toContain('"headersMs":320')
    expect(output).toContain('"firstByteMs":120')
    expect(output).toContain('"lastByteMs":1230')
    expect(output).toContain('"chunkCount":4')
    expect(output).toContain('"bytesReceived":700')
    expect(output).toContain('"historyCheck":"NO_NEW_TURN"')
    expect(output).toContain('"historyErrorStatus":500')
    expect(output).toContain('"historyErrorCode":"HTTP_500"')
    expect(output).not.toContain('rpcErrorCode')
    expect(output).toContain('"requestedModelId":"56fdd199312815e2"')
    expect(output).toContain('"requestedModel":"Neon 1.0"')
    expect(output).toContain('"reportedModel":"3.6 Flash"')
    expect(output).toContain('"frameCount":5')
    expect(output).toContain('"hasNewResponseId":true')
    expect(output).toContain('"firstDecodedFrameMs":180')
    expect(output).toContain('"firstRpcMs":185')
    expect(output).toContain('"firstFrameMs":410')
    expect(output).toContain('"firstTextMs":425')
    expect(output).toContain('"streamEmitMs":426')
    expect(output).toContain('"totalMs":1234')
    expect(output).toContain('"bootstrapCacheHit":true')
    expect(output).toContain('"cursorCacheHit":true')
    expect(output).toContain('"frameLengthUnit":"utf8-bytes"')
    expect(output).toContain('"declaredLen":180')
    expect(output).toContain('"availableUnits":179')
    expect(output).toContain('"availableBytes":179')
    expect(output).toContain('"trailingLF":true')
    expect(output).toContain('"envelopeKind":"wrb.fr"')
    expect(output).toContain('"stallChecks":1')

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    logGeminiWebHistoryDiagnostic({
      historySource: 'bootstrap-fallback',
      bootstrapMessageCount: 1,
      rpcMessageCount: 0,
      finalMessageCount: 1,
      partialHistory: true,
      elapsedMs: 42,
      httpStatus: 500,
      errorCode: 'NETWORK'
    })
    const histOut = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
    expect(histOut).toContain('[gemini-web-history]')
    expect(histOut).toContain('"historySource":"bootstrap-fallback"')
    expect(histOut).toContain('"bootstrapMessageCount":1')
    expect(histOut).toContain('"rpcMessageCount":0')
    expect(histOut).toContain('"finalMessageCount":1')
    expect(histOut).toContain('"partialHistory":true')
  })
})
