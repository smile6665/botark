/**
 * On-demand per-account platform connectivity probe with real RTT.
 *
 * Sends one lightweight, unauthenticated HTTPS request to the platform's
 * canonical API endpoint through the exact same egress path as real account
 * traffic (`loadAccountProxyUrl` + `proxyFetch`, or `resolveDotProxyUrl` for
 * Dot): direct/system when no proxy is configured, and the account's own proxy
 * when one is. A configured proxy that cannot be read fails closed — the probe
 * never falls back to a direct connection.
 *
 * Probes only run on an explicit user action (no background polling), never
 * attach API keys, cookies, tokens, or account credentials, and never follow
 * redirects.
 */
import { performance } from 'node:perf_hooks'
import type { PlatformId } from '../adapters/types'
import { DOUBAO_CHAT_URL } from '@shared/doubao'
import { GEMINI_BASE_URL } from '@shared/gemini'
import {
  httpStatusClass,
  redactProxyCredentials,
  type ConnectivityEgress,
  type PlatformConnectivityReason,
  type PlatformConnectivityResult
} from '@shared/platformConnectivity'
import { QWEN_CHAT_URL } from '@shared/qwen'
import { ANTIGRAVITY_API_ORIGIN } from './antigravity/antigravityProtocol'
import { CUE_CONNECT_BASE } from './cue/cueAuth'
import { resolveDotProxyUrl } from './dot/dotAuth'
import { DOT_API_BASE } from './dot/dotClient'
import { FO_MCP_URL } from './fo/foClient'
import { GEMINI_WEB_ORIGIN } from './gemini-web/geminiWebProtocol'
import { GROK_API_BASE } from './grok/connectClient'
import { HARK_ORIGIN } from './hark/harkClient'
import { loadAccountProxyUrl } from './muse/accountProxy'
import { MUSE_ORIGIN } from './muse-native/controlPlane'
import { proxyFetch } from './proxyTransport'
import { TODAY_API_BASE } from './today/todayClient'

export const DEFAULT_CONNECTIVITY_TIMEOUT_MS = 8_000
const MIN_CONNECTIVITY_TIMEOUT_MS = 500
const MAX_CONNECTIVITY_TIMEOUT_MS = 30_000

/**
 * Canonical official API endpoint per platform, reusing each adapter's existing
 * constant. Platforms backed by a local CLI or a user-configured gateway
 * (`hermes`, `ds-bot`, `orca`) have no single canonical remote host and are
 * intentionally absent — user-supplied URLs are never accepted.
 */
export const PLATFORM_CONNECTIVITY_ENDPOINTS = {
  'meta-muse': MUSE_ORIGIN,
  dot: DOT_API_BASE,
  grok: GROK_API_BASE,
  hark: HARK_ORIGIN,
  gemini: GEMINI_BASE_URL,
  qwen: QWEN_CHAT_URL,
  doubao: DOUBAO_CHAT_URL,
  'gemini-web': GEMINI_WEB_ORIGIN,
  antigravity: ANTIGRAVITY_API_ORIGIN,
  cue: CUE_CONNECT_BASE,
  today: TODAY_API_BASE,
  fo: FO_MCP_URL
} as const satisfies Partial<Record<PlatformId, string>>

export type ConnectivityProbePlatformId = keyof typeof PLATFORM_CONNECTIVITY_ENDPOINTS

export const CONNECTIVITY_PROBE_PLATFORM_IDS = Object.keys(
  PLATFORM_CONNECTIVITY_ENDPOINTS
) as ConnectivityProbePlatformId[]

export interface PlatformProbeTarget {
  url: string
  origin: string
  host: string
}

export type ConnectivityFetch = (
  proxyUrl: string | undefined,
  url: string,
  init?: RequestInit
) => Promise<Response>

export interface PlatformConnectivityProbeOptions {
  /** Per-probe timeout in milliseconds (default 8000, clamped to 500..30000). */
  timeoutMs?: number
  /** Transport override for deterministic tests; defaults to `proxyFetch`. */
  fetchImpl?: ConnectivityFetch
  /** Proxy resolver override for tests; defaults to the account's real egress resolver. */
  loadProxyUrl?: (accountId: string, platformId: PlatformId) => Promise<string | undefined>
  /** Monotonic clock for RTT measurement (defaults to `performance.now`). */
  now?: () => number
  /** Wall clock for `checkedAt` (defaults to `Date.now`). */
  nowEpoch?: () => number
  /** Optional caller cancellation signal. */
  signal?: AbortSignal
}

export function isConnectivityProbePlatform(value: unknown): value is ConnectivityProbePlatformId {
  return typeof value === 'string' && Object.hasOwn(PLATFORM_CONNECTIVITY_ENDPOINTS, value)
}

/** Resolve and validate the canonical probe target for a platform (https only, never credentialed). */
export function resolvePlatformProbeTarget(platformId: string): PlatformProbeTarget | null {
  if (!isConnectivityProbePlatform(platformId)) return null
  const raw = PLATFORM_CONNECTIVITY_ENDPOINTS[platformId]
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
  return { url: parsed.toString(), origin: parsed.origin, host: parsed.host }
}

async function defaultLoadProxyUrl(accountId: string, platformId: PlatformId): Promise<string | undefined> {
  if (platformId === 'dot') return resolveDotProxyUrl(accountId)
  return loadAccountProxyUrl(accountId)
}

function extractErrorCode(err: unknown): string {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth += 1) {
    const code = (cur as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
    cur = (cur as { cause?: unknown }).cause
  }
  return ''
}

function collectErrorText(err: unknown): string {
  const parts: string[] = []
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur instanceof Error) {
      if (cur.message) parts.push(cur.message)
      cur = cur.cause
    } else if (typeof cur === 'object') {
      const msg = (cur as { message?: unknown }).message
      if (typeof msg === 'string' && msg) parts.push(msg)
      cur = (cur as { cause?: unknown }).cause
    } else {
      parts.push(String(cur))
      break
    }
  }
  return parts.join(' | ')
}

const GENERIC_WRAPPER_MESSAGES = new Set(['fetch failed', 'this operation was aborted', 'the operation was aborted'])

/** Prefer the deepest meaningful cause message over generic wrappers like undici's `fetch failed`. */
function preferredErrorDetail(err: unknown): string {
  const parts = collectErrorText(err)
    .split(' | ')
    .map((part) => part.trim())
    .filter(Boolean)
  const meaningful = parts.filter((part) => !GENERIC_WRAPPER_MESSAGES.has(part.toLowerCase()))
  const chosen = meaningful.at(-1) ?? parts[0] ?? ''
  return chosen ? redactProxyCredentials(chosen) : ''
}

function errorName(err: unknown): string {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth += 1) {
    const name = (cur as { name?: unknown }).name
    if (typeof name === 'string' && name && name !== 'Error' && name !== 'TypeError') return name
    cur = (cur as { cause?: unknown }).cause
  }
  return ''
}

export interface ClassifiedConnectivityError {
  reason: PlatformConnectivityReason
  detail?: string
}

/**
 * Map a transport failure to a closed, localizable reason and a redacted detail
 * string. Proxy credentials (`user:pass@host`) are always stripped.
 */
export function classifyConnectivityError(
  err: unknown,
  opts: { viaProxy: boolean; timedOut?: boolean; callerAborted?: boolean } = { viaProxy: false }
): ClassifiedConnectivityError {
  const code = extractErrorCode(err)
  const name = errorName(err)
  const text = collectErrorText(err)
  const redacted = preferredErrorDetail(err)
  const detail = redacted ? { detail: redacted } : {}

  if (opts.callerAborted) return { reason: 'aborted' }
  if (
    opts.timedOut ||
    name === 'TimeoutError' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ETIMEDOUT'
  ) {
    return { reason: 'timeout' }
  }
  if (
    name === 'ProxyConfigUnreadableError' ||
    /代理配置无法读取|代理地址无效|Invalid proxy host|Proxy host and port/i.test(text)
  ) {
    return { reason: 'proxy_config', ...detail }
  }
  if (
    /\b407\b|Proxy Authentication Required|proxy auth/i.test(text) ||
    (/socks/i.test(text) && /auth|not allowed|rejected/i.test(text))
  ) {
    return { reason: 'proxy_auth', ...detail }
  }
  if (
    /^ERR_TLS/i.test(code) ||
    /^ERR_SSL/i.test(code) ||
    /CERT_|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|SSL routines|handshake/i.test(`${code} ${text}`)
  ) {
    return { reason: 'tls', ...detail }
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /\bENOTFOUND\b|\bEAI_AGAIN\b/.test(text)) {
    return { reason: 'dns', ...detail }
  }
  if (code === 'ECONNREFUSED' || /\bECONNREFUSED\b/.test(text)) {
    return { reason: opts.viaProxy ? 'proxy_refused' : 'network', ...detail }
  }
  if (
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET' ||
    /\bECONNRESET\b|\bEHOSTUNREACH\b|\bENETUNREACH\b|socket hang up|socks/i.test(text)
  ) {
    return { reason: opts.viaProxy ? 'proxy_unreachable' : 'network', ...detail }
  }
  return { reason: 'network', ...detail }
}

function isCrossOriginResponse(responseUrl: string, expectedOrigin: string): boolean {
  if (!responseUrl) return false
  try {
    return new URL(responseUrl).origin !== expectedOrigin
  } catch {
    return true
  }
}

const MANUAL_REDIRECT_CANCELLED_RE = /^Redirect was cancelled\.?$/i

/**
 * Electron's `net.fetch` (the direct egress path) rejects `redirect: 'manual'`
 * 3xx responses with `Error("Redirect was cancelled")` instead of resolving an
 * `opaqueredirect` response (same behavior `src/main/dsbot/dsBotClient.ts`
 * works around). Matched exactly so unrelated errors are never misclassified.
 */
export function isManualRedirectCancellation(err: unknown): boolean {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    const message =
      cur instanceof Error
        ? cur.message
        : typeof cur === 'object'
          ? (cur as { message?: unknown }).message
          : undefined
    if (typeof message === 'string' && MANUAL_REDIRECT_CANCELLED_RE.test(message.trim())) return true
    cur = cur instanceof Error ? cur.cause : typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined
  }
  return false
}

/** Guard non-finite or backwards clock reads so `rttMs` is never `NaN` or negative. */
export function computeRttMs(startedAt: number, endedAt: number): number | undefined {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return undefined
  const delta = endedAt - startedAt
  if (!Number.isFinite(delta)) return undefined
  return Math.max(1, Math.round(delta))
}

function withRtt(rttMs: number | undefined): { rttMs?: number } {
  return rttMs !== undefined ? { rttMs } : {}
}

/**
 * Probe whether `accountId`'s egress reaches `platformId`'s canonical API
 * endpoint, and measure the round-trip time. Never throws for network/proxy
 * failures — every outcome is returned as a structured result.
 */
export async function probeAccountPlatformConnectivity(
  accountId: string,
  platformId: string,
  opts: PlatformConnectivityProbeOptions = {}
): Promise<PlatformConnectivityResult> {
  const now = opts.now ?? (() => performance.now())
  const nowEpoch = opts.nowEpoch ?? (() => Date.now())
  const timeoutMs = Math.max(
    MIN_CONNECTIVITY_TIMEOUT_MS,
    Math.min(MAX_CONNECTIVITY_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_CONNECTIVITY_TIMEOUT_MS)
  )

  const target = resolvePlatformProbeTarget(platformId)
  if (!target) {
    return {
      ok: false,
      platformId,
      egress: 'direct',
      reason: 'unsupported_platform',
      checkedAt: nowEpoch()
    }
  }
  const resolvedPlatform = platformId as ConnectivityProbePlatformId

  let proxyUrl: string | undefined
  try {
    proxyUrl = await (opts.loadProxyUrl ?? defaultLoadProxyUrl)(accountId, resolvedPlatform)
  } catch (err) {
    // Fail closed: a configured proxy that cannot be resolved never probes direct.
    const classified = classifyConnectivityError(err, { viaProxy: true })
    return {
      ok: false,
      platformId: resolvedPlatform,
      targetHost: target.host,
      egress: 'proxy',
      reason: classified.reason === 'network' ? 'proxy_config' : classified.reason,
      ...(classified.detail ? { detail: classified.detail } : {}),
      checkedAt: nowEpoch()
    }
  }

  const egress: ConnectivityEgress = proxyUrl ? 'proxy' : 'direct'
  const fetcher: ConnectivityFetch =
    opts.fetchImpl ?? ((proxy, url, init) => proxyFetch(proxy, url, init))

  const controller = new AbortController()
  let timedOut = false
  let callerAborted = false
  const onCallerAbort = () => {
    callerAborted = true
    controller.abort()
  }
  if (opts.signal) {
    if (opts.signal.aborted) onCallerAbort()
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  ;(timer as unknown as { unref?: () => void }).unref?.()

  let response: Response | undefined
  try {
    if (callerAborted) {
      return {
        ok: false,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        reason: 'aborted',
        checkedAt: nowEpoch()
      }
    }
    const startedAt = now()
    try {
      response = await fetcher(proxyUrl, target.url, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          Accept: '*/*',
          'Cache-Control': 'no-cache'
        },
        signal: controller.signal
      })
    } catch (err) {
      // Direct egress (`electron.net.fetch`) rejects a non-followed 3xx with
      // "Redirect was cancelled"; the platform edge still answered, so report a
      // reachable 3xx with the measured RTT. The redirect was never followed.
      // Gated on direct egress: undici (proxy egress) resolves 3xx normally, so
      // a proxied error carrying this message is a genuine failure, not a 3xx.
      if (egress === 'direct' && !timedOut && !callerAborted && isManualRedirectCancellation(err)) {
        return {
          ok: true,
          platformId: resolvedPlatform,
          targetHost: target.host,
          egress,
          ...withRtt(computeRttMs(startedAt, now())),
          statusClass: '3xx',
          checkedAt: nowEpoch()
        }
      }
      const classified = classifyConnectivityError(err, {
        viaProxy: egress === 'proxy',
        timedOut,
        callerAborted
      })
      return {
        ok: false,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        reason: classified.reason,
        ...(classified.detail ? { detail: classified.detail } : {}),
        checkedAt: nowEpoch()
      }
    }
    const rttMs = computeRttMs(startedAt, now())

    if (isCrossOriginResponse(response.url, target.origin)) {
      return {
        ok: false,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        ...withRtt(rttMs),
        reason: 'redirect_blocked',
        checkedAt: nowEpoch()
      }
    }

    // Spec-compliant non-Electron fetch implementations report a non-followed
    // redirect as an opaque response with status 0; the round trip succeeded.
    if (response.type === 'opaqueredirect') {
      return {
        ok: true,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        ...withRtt(rttMs),
        statusClass: '3xx',
        checkedAt: nowEpoch()
      }
    }

    const status = response.status
    const statusClass = httpStatusClass(status)
    if (status === 407) {
      return {
        ok: false,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        ...withRtt(rttMs),
        statusCode: status,
        reason: 'proxy_auth',
        checkedAt: nowEpoch()
      }
    }
    if (!statusClass) {
      return {
        ok: false,
        platformId: resolvedPlatform,
        targetHost: target.host,
        egress,
        ...withRtt(rttMs),
        statusCode: status,
        reason: 'network',
        checkedAt: nowEpoch()
      }
    }
    // 2xx/3xx/4xx (including 401/403/404/405) all prove this egress reached the
    // platform's own API edge; 5xx indicates a server or proxy gateway failure.
    const ok = status < 500
    return {
      ok,
      platformId: resolvedPlatform,
      targetHost: target.host,
      egress,
      ...withRtt(rttMs),
      statusCode: status,
      statusClass,
      ...(ok ? {} : { reason: 'http_error' as const }),
      checkedAt: nowEpoch()
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
    await response?.body?.cancel().catch(() => undefined)
  }
}

/** Matches `testProxyPoolItems`' bounded concurrency so probes cannot exhaust sockets. */
export const MAX_CONCURRENT_PLATFORM_PROBES = 5

let activeProbes = 0
const probeSlotWaiters: Array<() => void> = []
const inFlightProbes = new Map<string, Promise<PlatformConnectivityResult>>()

async function acquireProbeSlot(): Promise<() => void> {
  if (activeProbes >= MAX_CONCURRENT_PLATFORM_PROBES) {
    await new Promise<void>((resolve) => probeSlotWaiters.push(resolve))
  }
  activeProbes += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeProbes -= 1
    probeSlotWaiters.shift()?.()
  }
}

/**
 * IPC entry point: coalesces concurrent probes for the same `(accountId,
 * platformId)` into one transport call and bounds total concurrent probes
 * across accounts to `MAX_CONCURRENT_PLATFORM_PROBES`.
 */
export function probeAccountPlatformConnectivityDeduped(
  accountId: string,
  platformId: string,
  opts: PlatformConnectivityProbeOptions = {}
): Promise<PlatformConnectivityResult> {
  const key = `${accountId}\u0000${platformId}`
  const existing = inFlightProbes.get(key)
  if (existing) return existing
  const pending = (async () => {
    const release = await acquireProbeSlot()
    try {
      return await probeAccountPlatformConnectivity(accountId, platformId, opts)
    } finally {
      release()
    }
  })().finally(() => {
    inFlightProbes.delete(key)
  })
  inFlightProbes.set(key, pending)
  return pending
}
