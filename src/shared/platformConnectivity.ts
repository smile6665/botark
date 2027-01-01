/**
 * Shared contract for on-demand per-account platform connectivity probes.
 *
 * Pure TypeScript (no Electron, Node, or DOM imports) so main, preload, and
 * renderer share one closed set of failure reasons and one redaction helper.
 */
/** Closed set of structured failure reasons; the renderer localizes each one. */
export const PLATFORM_CONNECTIVITY_REASONS = [
  'timeout',
  'aborted',
  'dns',
  'tls',
  'proxy_auth',
  'proxy_refused',
  'proxy_unreachable',
  'proxy_config',
  'http_error',
  'redirect_blocked',
  'unsupported_platform',
  'network'
] as const

export type PlatformConnectivityReason = (typeof PLATFORM_CONNECTIVITY_REASONS)[number]

export type HttpStatusClass = '2xx' | '3xx' | '4xx' | '5xx'

export type ConnectivityEgress = 'proxy' | 'direct'

export interface PlatformConnectivityResult {
  ok: boolean
  /** Echoes the requested platform id so callers can correlate concurrent probes. */
  platformId: string
  /** Canonical API host that was probed (host only — never a URL, path, or credential). */
  targetHost?: string
  /** Egress path used: the account's configured proxy, or direct/system. */
  egress: ConnectivityEgress
  /** Measured round-trip time in milliseconds when an HTTP response arrived. */
  rttMs?: number
  /** HTTP status returned by the platform endpoint (or 407 from a proxy). */
  statusCode?: number
  /** Coarse HTTP status class (`2xx`..`5xx`) when `statusCode` is present. */
  statusClass?: HttpStatusClass
  /** Structured failure reason when `ok === false`. */
  reason?: PlatformConnectivityReason
  /** Redacted diagnostic detail (proxy credentials stripped); safe for UI and logs. */
  detail?: string
  /** Epoch milliseconds when the probe finished. */
  checkedAt: number
}

const REASON_SET: ReadonlySet<string> = new Set(PLATFORM_CONNECTIVITY_REASONS)

export function isPlatformConnectivityReason(value: unknown): value is PlatformConnectivityReason {
  return typeof value === 'string' && REASON_SET.has(value)
}

export function httpStatusClass(status: number): HttpStatusClass | undefined {
  if (!Number.isInteger(status) || status < 200 || status > 599) return undefined
  return `${Math.floor(status / 100)}xx` as HttpStatusClass
}

const MAX_DETAIL_LENGTH = 240

/** `scheme://user:pass@host` → `scheme://***@host` (stops at `/` so path `@` is untouched). */
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi
/** Bare `user:pass@host` outside a URL scheme (e.g. inside socket/proxy error text). */
const BARE_USERINFO_RE = /(^|[\s("'=[])([^\s/:@'"]+):([^\s/@'"]+)@(?=[^\s/:'"]+)/g

/**
 * Strip proxy credentials (`user:pass@` / `user@`) from any diagnostic text before
 * it reaches the renderer or logs, and bound its length.
 */
export function redactProxyCredentials(text: string): string {
  const redacted = text
    .replace(URL_USERINFO_RE, '$1***@')
    .replace(BARE_USERINFO_RE, '$1***@')
    .trim()
  return redacted.length > MAX_DETAIL_LENGTH ? `${redacted.slice(0, MAX_DETAIL_LENGTH - 1)}…` : redacted
}
