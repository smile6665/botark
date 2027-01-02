/**
 * Main-process ConnectRPC client for Grok Bot 0.79.3 (`aiserver.v1.*`).
 * Runs in Electron main (Node fetch via per-account `proxyFetch`) so the
 * renderer never hits api2 CORS and never leaks the host's real IP.
 *
 * Matches Grok Bot.app 0.79.3 (`main-core.cjs` `X3` / `cwe` / `T_`, internal sand client 1.1.0):
 * - UA: `Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like Gecko) Sand/1.1.0 Safari/537.36`
 * - `x-cursor-client-version: 1.1.0` (internal sand client version, not the 0.79.3 bundle version)
 * - `x-sand-box-namespace: prod` (always present unless overridden)
 * - `x-cursor-checksum`: 6-byte timestamp XOR obfuscation + `machineId`
 * - Supports `GrokBotService` (464 RPCs), `SandBoxService` (55), `AgentStoreService` (25),
 *   `DashboardService` (92), and `AiService` (8).
 */

import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { GrokServiceId } from '@shared/ipc'

export const GROK_API_BASE = 'https://api2.cursor.sh'
export const GROK_SERVICE = 'aiserver.v1.GrokBotService'

export const GROK_SERVICES: Record<GrokServiceId, string> = {
  grokbot: 'aiserver.v1.GrokBotService',
  sandbox: 'aiserver.v1.SandBoxService',
  agentstore: 'aiserver.v1.AgentStoreService',
  dashboard: 'aiserver.v1.DashboardService',
  ai: 'aiserver.v1.AiService'
}

/** Internal sand client version shipped in Grok Bot.app 0.79.3 (`main-core.cjs`). */
export const GROK_SAND_CLIENT_VERSION = '1.1.0'

/** Upper bound for a single Connect envelope payload on `WatchGrokBotTranscripts`. */
export const MAX_WATCH_FRAME_BYTES = 4 * 1024 * 1024

/** Protobuf enum values from `0.79.3` `proto.cjs`. */
export const GROK_USER_MESSAGE_INITIATOR = {
  UNSPECIFIED: 0,
  USER: 1,
  CARD_ACTION: 4
} as const

export const GROK_MESSAGE_SOURCE = {
  UNSPECIFIED: 0,
  DESKTOP: 1,
  IOS: 2,
  ANDROID: 3,
  WEB: 4
} as const

export const GROK_SEND_SOURCE = {
  UNSPECIFIED: 0,
  CHAT: 1,
  QUICK_BAR: 2
} as const

export const GROK_CARD_ANSWER_KIND: Record<string, number> = {
  UNSPECIFIED: 0,
  APPROVE: 1,
  DENY: 2,
  CHOOSE: 3,
  SUBMIT: 4,
  ALWAYS: 5,
  ESCALATE: 8
}

/** Grok Bot.app 0.78.5 `GrokBotAttachmentUploadMode` (`proto.cjs`). */
export const GROK_BOT_ATTACHMENT_UPLOAD_MODE = {
  UNSPECIFIED: 0,
  USE_BOX: 1,
  SINGLE_PUT: 2,
  MULTIPART: 3,
  REFUSED: 4
} as const

export type GrokBotAttachmentUploadMode =
  (typeof GROK_BOT_ATTACHMENT_UPLOAD_MODE)[keyof typeof GROK_BOT_ATTACHMENT_UPLOAD_MODE]

const ATTACHMENT_UPLOAD_MODE_BY_NAME: Record<string, GrokBotAttachmentUploadMode> = {
  UNSPECIFIED: 0,
  USE_BOX: 1,
  SINGLE_PUT: 2,
  MULTIPART: 3,
  REFUSED: 4,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE_UNSPECIFIED: 0,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE_USE_BOX: 1,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE_SINGLE_PUT: 2,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE_MULTIPART: 3,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE_REFUSED: 4
}

/** Parse the wire value of `GrokBotAttachmentUploadMode` (numeric or JSON enum name). */
export function parseAttachmentUploadMode(value: unknown): GrokBotAttachmentUploadMode | undefined {
  if (typeof value === 'number') {
    if (
      Number.isInteger(value) &&
      value >= GROK_BOT_ATTACHMENT_UPLOAD_MODE.UNSPECIFIED &&
      value <= GROK_BOT_ATTACHMENT_UPLOAD_MODE.REFUSED
    ) {
      return value as GrokBotAttachmentUploadMode
    }
    return undefined
  }
  if (typeof value === 'string') {
    return ATTACHMENT_UPLOAD_MODE_BY_NAME[value.trim()]
  }
  return undefined
}

/** Grok Bot.app 0.78.5 `GrokBotAttachmentUploadRefusal` (`proto.cjs`). */
export const GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL = {
  UNSPECIFIED: 0,
  TOO_LARGE: 1,
  AGENT_FULL: 2,
  EXPIRED: 3,
  INCOMPLETE: 4,
  SIZE_MISMATCH: 5,
  NOT_AN_IMAGE: 6,
  TARGET_CHANGED: 7,
  UNSUPPORTED_TYPE: 8
} as const

export type GrokBotAttachmentUploadRefusal =
  (typeof GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL)[keyof typeof GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL]

const ATTACHMENT_UPLOAD_REFUSAL_BY_NAME: Record<string, GrokBotAttachmentUploadRefusal> = {
  UNSPECIFIED: 0,
  TOO_LARGE: 1,
  AGENT_FULL: 2,
  EXPIRED: 3,
  INCOMPLETE: 4,
  SIZE_MISMATCH: 5,
  NOT_AN_IMAGE: 6,
  TARGET_CHANGED: 7,
  UNSUPPORTED_TYPE: 8,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_UNSPECIFIED: 0,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE: 1,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_AGENT_FULL: 2,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_EXPIRED: 3,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_INCOMPLETE: 4,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_SIZE_MISMATCH: 5,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_NOT_AN_IMAGE: 6,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TARGET_CHANGED: 7,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_UNSUPPORTED_TYPE: 8
}

/** Parse the wire value of `GrokBotAttachmentUploadRefusal` (numeric or JSON enum name). */
export function parseAttachmentUploadRefusal(value: unknown): GrokBotAttachmentUploadRefusal | undefined {
  if (typeof value === 'number') {
    if (
      Number.isInteger(value) &&
      value >= GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSPECIFIED &&
      value <= GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSUPPORTED_TYPE
    ) {
      return value as GrokBotAttachmentUploadRefusal
    }
    return undefined
  }
  if (typeof value === 'string') {
    return ATTACHMENT_UPLOAD_REFUSAL_BY_NAME[value.trim()]
  }
  return undefined
}

export interface GrokMainAuthLike {
  accessToken: string
  teamId?: string
  machineId?: string
  accountSlot?: string
}

export interface GrokConnectClientOptions {
  baseUrl?: string
  auth: GrokMainAuthLike
  fetchImpl?: typeof fetch
  clientVersion?: string
  clientOs?: string
  ghostMode?: boolean
  timeZone?: string
  /** Sand box namespace header (`main-core.cjs` defaults to `"prod"`). */
  boxNamespace?: string
  /** Override checksum for this client instance. */
  checksumFn?: (machineId: string) => string
}

export class GrokConnectError extends Error {
  readonly status: number
  readonly code?: string
  readonly body: string
  readonly retryAfterMs?: number

  constructor(status: number, body: string, code?: string, retryAfterMs?: number) {
    super(`Grok ConnectRPC ${status}${code ? ` (${code})` : ''}: ${body.slice(0, 240)}`)
    this.name = 'GrokConnectError'
    this.status = status
    this.body = body
    this.code = code
    this.retryAfterMs = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? retryAfterMs
      : undefined
  }
}

function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value * 1000
  if (typeof value === 'string') {
    const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim())
    if (match) return Number(match[1]) * 1000
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const seconds = Number(rec['seconds'] ?? 0)
    const nanos = Number(rec['nanos'] ?? 0)
    if (Number.isFinite(seconds) && (seconds > 0 || nanos > 0)) return seconds * 1000 + nanos / 1e6
  }
  return undefined
}

function parseRetryAfterMs(headers: Headers, body: string): number | undefined {
  const header = headers.get('retry-after')?.trim()
  if (header) {
    if (/^\d+(?:\.\d+)?$/.test(header)) return Number(header) * 1000
    const at = Date.parse(header)
    if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  }
  try {
    const parsed = JSON.parse(body) as {
      retryDelay?: unknown
      retry_delay?: unknown
      error?: { details?: unknown[] }
      details?: unknown[]
    }
    const direct = parseDurationMs(parsed.retryDelay ?? parsed.retry_delay)
    if (direct !== undefined) return direct
    const details = [...(Array.isArray(parsed.details) ? parsed.details : []),
      ...(Array.isArray(parsed.error?.details) ? parsed.error.details : [])]
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') continue
      const rec = detail as Record<string, unknown>
      const type = String(rec['@type'] ?? rec['type'] ?? '')
      if (type && !type.endsWith('RetryInfo')) continue
      const delayMs = parseDurationMs(rec['retryDelay'] ?? rec['retry_delay'])
      if (delayMs !== undefined) return delayMs
    }
  } catch {
    /* plain error body */
  }
  return undefined
}

export function isGrokAuthError(error: unknown): boolean {
  return error instanceof GrokConnectError &&
    (error.status === 401 || error.code === 'unauthenticated')
}

function connectTrailerHttpStatus(code: string | undefined): number {
  if (code === 'unauthenticated') return 401
  if (code === 'permission_denied') return 403
  if (code === 'resource_exhausted') return 429
  return 0
}

type ChecksumFn = (machineId: string) => string

/** asar F9t — mutates the 6-byte timestamp buffer in place. */
export function obfuscateTimestampBytes(bytes: Uint8Array): Uint8Array {
  let t = 165
  for (let n = 0; n < bytes.length; n++) {
    bytes[n] = (((bytes[n]! ^ t) + (n % 256)) & 255) as number
    t = bytes[n]!
  }
  return bytes
}

/**
 * asar createCursorChecksum / T_.
 * Only call when machineId is non-empty — otherwise omit the header.
 */
export function createCursorChecksum(machineId: string, nowMs: number = Date.now()): string {
  const ts = Math.floor(nowMs / 1e6)
  const n = new Uint8Array([
    (ts >> 40) & 255,
    (ts >> 32) & 255,
    (ts >> 24) & 255,
    (ts >> 16) & 255,
    (ts >> 8) & 255,
    ts & 255
  ])
  obfuscateTimestampBytes(n)
  return Buffer.from(n).toString('base64url') + machineId
}

let globalChecksumFn: ChecksumFn = createCursorChecksum

/** Plug in an alternate checksum without rewriting callers. */
export function setGrokChecksumCalculator(fn: ChecksumFn): void {
  globalChecksumFn = fn
}

export function getGrokChecksumCalculator(): ChecksumFn {
  return globalChecksumFn
}

/** @deprecated use createCursorChecksum — kept as alias for older imports. */
export function approximateCursorChecksum(machineId: string): string {
  return globalChecksumFn(machineId)
}

/** UA from Grok Bot.app 0.79.3 `main-core.cjs` `cwe(e)` (no Chrome/Electron tokens; Sand/1.1.0 by default). */
export function sandUserAgent(
  clientOs: string,
  clientVersion: string = GROK_SAND_CLIENT_VERSION
): string {
  const osUa =
    clientOs === 'darwin'
      ? '(Macintosh; Intel Mac OS X 10_15_7)'
      : clientOs === 'win32'
        ? '(Windows NT 10.0; Win64; x64)'
        : clientOs === 'linux'
          ? '(X11; Linux x86_64)'
          : `(compatible; ${clientOs})`
  return `Mozilla/5.0 ${osUa} AppleWebKit/537.36 (KHTML, like Gecko) Sand/${clientVersion} Safari/537.36`
}

/** Mirrors `sendableDeviceTimeZone` (`xV`) in `main-core.cjs`: undefined for invalid or UTC zones. */
export function sendableDeviceTimeZone(tz?: string): string | undefined {
  if (!tz || tz.length === 0) return undefined
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone
    return resolved === 'UTC' ? undefined : tz
  } catch {
    return undefined
  }
}

export function buildGrokConnectHeaders(opts: GrokConnectClientOptions): Record<string, string> {
  const checksum = opts.checksumFn ?? globalChecksumFn
  const clientOs = opts.clientOs ?? processPlatform()
  const clientVersion = opts.clientVersion ?? GROK_SAND_CLIENT_VERSION
  const reqId = randomUUID()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'connect-protocol-version': '1',
    authorization: `Bearer ${opts.auth.accessToken}`,
    'user-agent': sandUserAgent(clientOs, clientVersion),
    'x-cursor-client-type': 'sand',
    'x-cursor-client-version': clientVersion,
    'x-cursor-client-os': clientOs,
    'x-ghost-mode': opts.ghostMode === true ? 'true' : 'false',
    'x-request-id': reqId,
    'x-sand-box-namespace': opts.boxNamespace || 'prod',
    'x-cursor-client-source': 'sand-desktop'
  }
  if (opts.auth.teamId) headers['x-cursor-team-id'] = String(opts.auth.teamId)
  const machineId = opts.auth.machineId?.trim()
  if (machineId) headers['x-cursor-checksum'] = checksum(machineId)
  return headers
}

function processPlatform(): string {
  const p = process.platform
  if (p === 'darwin' || p === 'win32' || p === 'linux') return p
  return 'darwin'
}

export interface UploadedAttachmentRef {
  alias: string
  fileName: string
  sizeBytes: number
  contentType: string
}

/** Run async work over `items` with bounded concurrency, stopping early on the first failure. */
export async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  let next = 0
  let failed: unknown
  let hasFailed = false
  const worker = async () => {
    while (!hasFailed) {
      signal?.throwIfAborted()
      const index = next++
      if (index >= items.length) return
      try {
        await fn(items[index]!, index)
      } catch (error) {
        if (!hasFailed) {
          hasFailed = true
          failed = error
        }
        return
      }
    }
  }
  const workers = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workers }, () => worker()))
  if (hasFailed) throw failed
}

export const GROK_MULTIPART_PUT_CONCURRENCY = 3

/** Presigned upload PUT stages surfaced in transport diagnostics (never URLs or header values). */
export type GrokAttachmentUploadStage = 'single PUT' | 'multipart PUT' | 'agent file PUT'

/**
 * Hop-by-hop / transport-managed request headers that Chromium `net.fetch` (Electron 45.7.0)
 * rejects (`net::ERR_INVALID_ARGUMENT`), blocks (`net::ERR_BLOCKED_BY_CLIENT`), or turns into
 * a CORS preflight (`net::ERR_FAILED`), or undici rejects on the per-account proxy path.
 * `Content-Length` and `Host` are validated separately before being dropped.
 */
const TRANSPORT_MANAGED_UPLOAD_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'set-cookie',
  'referer',
  'origin'
])

function defaultPortForProtocol(protocol: string): string {
  if (protocol === 'https:') return '443'
  if (protocol === 'http:') return '80'
  return ''
}

function parsePresignedUploadUrl(rawUrl: string, stage: GrokAttachmentUploadStage): URL {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('unsupported protocol')
    }
    return parsed
  } catch {
    throw new Error(`Attachment ${stage} target URL is not a valid HTTP(S) URL`)
  }
}

function hostHeaderMatchesUrl(rawHost: string, uploadUrl: URL): boolean {
  const match = /^(\[[^\]]+\]|[^:\s]+)(?::(\d{1,5}))?$/.exec(rawHost.trim())
  if (!match) return false
  if (match[1]!.toLowerCase() !== uploadUrl.hostname.toLowerCase()) return false
  const defaultPort = defaultPortForProtocol(uploadUrl.protocol)
  const urlPort = uploadUrl.port || defaultPort
  const headerPort = match[2] ?? defaultPort
  return headerPort === urlPort
}

/**
 * Validate and normalize server-returned presigned PUT headers before handing them to
 * Electron `net.fetch` (direct) or undici (per-account proxy).
 *
 * - `Content-Length` (any casing): must be a non-negative integer equal to `body.byteLength`
 *   (for multipart, THAT PART's byte length), then dropped so the transport generates it.
 * - `Host` (any casing): must match the upload URL's host and effective port, then dropped.
 * - Hop-by-hop / Chromium-forbidden headers (`Transfer-Encoding`, `Connection`, `Keep-Alive`,
 *   `Upgrade`, `TE`, `Trailer`, `Expect`, `Set-Cookie`, `Referer`, `Origin`, `Proxy-*`,
 *   `Sec-Fetch-*`) are dropped.
 * - Every signature-relevant / end-to-end header (`x-amz-checksum-sha256`, `x-amz-*`, `x-goog-*`,
 *   `Content-Type`, etc.) is preserved verbatim with its original casing. Case-variant
 *   duplicates collapse when identical and fail closed when their values differ so Chromium
 *   never comma-merges ambiguous signed headers on the wire.
 */
export function normalizePresignedUploadHeaders(
  source: Record<string, string> | undefined,
  opts: {
    url: string
    body: Uint8Array
    stage?: GrokAttachmentUploadStage
  }
): Record<string, string> {
  const stage = opts.stage ?? 'single PUT'
  const uploadUrl = parsePresignedUploadUrl(opts.url, stage)
  const normalized: Record<string, string> = {}
  const seenEndToEnd = new Map<string, { name: string; value: string }>()
  for (const [name, rawValue] of Object.entries(source ?? {})) {
    const lower = name.toLowerCase()
    const value = String(rawValue)
    if (lower === 'content-length') {
      const declared = value.trim()
      if (
        !/^\d+$/.test(declared) ||
        !Number.isSafeInteger(Number(declared)) ||
        Number(declared) !== opts.body.byteLength
      ) {
        throw new Error(
          `Attachment ${stage} Content-Length header does not match the ${opts.body.byteLength}-byte upload body`
        )
      }
      continue
    }
    if (lower === 'host') {
      if (!hostHeaderMatchesUrl(value, uploadUrl)) {
        throw new Error(`Attachment ${stage} Host header does not match the upload URL host`)
      }
      continue
    }
    if (
      TRANSPORT_MANAGED_UPLOAD_HEADERS.has(lower) ||
      lower.startsWith('proxy-') ||
      lower.startsWith('sec-fetch-')
    ) {
      continue
    }
    const existing = seenEndToEnd.get(lower)
    if (existing) {
      if (existing.value !== value) {
        throw new Error(`Attachment ${stage} has conflicting ${lower} header values`)
      }
      continue
    }
    seenEndToEnd.set(lower, { name, value })
    normalized[name] = value
  }
  return normalized
}

const SENSITIVE_UPLOAD_QUERY_PARAM_NAMES =
  'x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-session-token|x-goog-signature|x-goog-credential|awsaccesskeyid|signature|sig|token|access_token|api_key|apikey|x-api-key|key'

const SENSITIVE_UPLOAD_QUERY_NAME_RE = new RegExp(`^(?:${SENSITIVE_UPLOAD_QUERY_PARAM_NAMES})$`, 'i')
const SENSITIVE_UPLOAD_QUERY_RE = new RegExp(`\\b(${SENSITIVE_UPLOAD_QUERY_PARAM_NAMES})=[^&\\s"']*`, 'gi')
const SENSITIVE_UPLOAD_HEADER_NAME_RE =
  /(?:auth|cookie|token|secret|signature|credential|checksum|api[-_]?key|^key$)/i

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Redact `value` from `text`. Values of 4+ chars are always stripped verbatim; shorter
 * non-empty values are only stripped when `sensitive` is true and only as standalone tokens
 * so short non-sensitive values (`Content-Length: 4`, `partNumber=1`) never mangle prose.
 */
function redactUploadValue(text: string, value: string, sensitive: boolean): string {
  if (!value) return text
  if (value.length >= 4) return text.split(value).join('[redacted]')
  if (!sensitive) return text
  return text.replace(
    new RegExp(`(?<![A-Za-z0-9_+/-])${escapeRegExp(value)}(?![A-Za-z0-9_+/=-])`, 'g'),
    '[redacted]'
  )
}

function redactUploadSecrets(
  text: string,
  url: string,
  headers: Record<string, string> | undefined
): string {
  let safe = text
  if (url) {
    safe = safe.split(url).join('[redacted-url]')
    try {
      const parsed = new URL(url)
      if (parsed.search) safe = safe.split(parsed.search).join('[redacted-query]')
      const withoutQuery = `${parsed.origin}${parsed.pathname}`
      if (withoutQuery !== parsed.origin) safe = safe.split(withoutQuery).join('[redacted-url]')
      for (const [name, value] of parsed.searchParams) {
        safe = redactUploadValue(safe, value, SENSITIVE_UPLOAD_QUERY_NAME_RE.test(name))
      }
    } catch {
      /* validated before request dispatch */
    }
  }
  safe = safe.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
  safe = safe.replace(SENSITIVE_UPLOAD_QUERY_RE, '$1=[redacted]')
  safe = safe.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
  for (const [name, rawValue] of Object.entries(headers ?? {})) {
    safe = redactUploadValue(safe, String(rawValue).trim(), SENSITIVE_UPLOAD_HEADER_NAME_RE.test(name))
  }
  return safe
}

/**
 * Add the upload stage (`single PUT` / `multipart PUT` / `agent file PUT`) to transport-level
 * upload failures while preserving `GrokConnectError` and abort/timeout classification, and
 * redacting presigned URLs, query signatures, tokens, cookies, and header values.
 */
export function sanitizeUploadTransportError(
  stage: GrokAttachmentUploadStage,
  error: unknown,
  context: { url: string; headers?: Record<string, string> }
): unknown {
  if (error instanceof GrokConnectError) return error
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return error
  }
  const parts: string[] = []
  if (error instanceof Error) {
    if (error.message) parts.push(error.message)
    const cause = (error as { cause?: unknown }).cause
    if (cause instanceof Error) {
      const code = (cause as { code?: unknown }).code
      const detail = cause.message || (typeof code === 'string' ? code : '')
      if (detail && detail !== error.message) parts.push(detail)
    }
  } else if (error != null) {
    parts.push(String(error))
  }
  const reason = redactUploadSecrets(
    parts.join(': ') || 'request failed',
    context.url,
    context.headers
  )
  return new Error(`Attachment ${stage} transport error: ${reason.slice(0, 240)}`)
}

export class GrokConnectClient {
  private readonly baseUrl: string
  private readonly opts: GrokConnectClientOptions
  private readonly fetchImpl: typeof fetch

  get accessToken(): string { return this.opts.auth.accessToken }
  get machineId(): string | undefined { return this.opts.auth.machineId }

  constructor(opts: GrokConnectClientOptions) {
    this.opts = opts
    this.baseUrl = (opts.baseUrl ?? GROK_API_BASE).replace(/\/$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  async unary<TReq extends object, TRes = unknown>(
    method: string,
    body: TReq,
    service: GrokServiceId = 'grokbot',
    signal?: AbortSignal,
    extraHeaders?: Record<string, string>
  ): Promise<TRes> {
    const svcName = GROK_SERVICES[service] ?? GROK_SERVICE
    const url = `${this.baseUrl}/${svcName}/${method}`
    const maxAttempts = 3
    let lastErr: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const backoffMs = Math.round(
          350 * Math.pow(1.8, attempt - 1) * (0.85 + Math.random() * 0.3)
        )
        const delayMs = lastErr instanceof GrokConnectError && lastErr.retryAfterMs
          ? Math.min(15_000, Math.max(backoffMs, lastErr.retryAfterMs))
          : backoffMs
        await delay(delayMs, undefined, { signal })
      }
      signal?.throwIfAborted()
      try {
        const deadline = AbortSignal.timeout(25_000)
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { ...buildGrokConnectHeaders(this.opts), ...extraHeaders },
          body: JSON.stringify(body ?? {}),
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline
        })
        const text = await res.text()
        if (!res.ok) {
          let code: string | undefined
          try {
            const parsed = JSON.parse(text) as { code?: string; error?: { code?: string } }
            code = parsed.code ?? parsed.error?.code
          } catch {
            /* plain body */
          }
          const err = new GrokConnectError(res.status, text, code, parseRetryAfterMs(res.headers, text))
          if (
            (res.status === 429 ||
              res.status === 502 ||
              res.status === 503 ||
              res.status === 504) &&
            attempt + 1 < maxAttempts
          ) {
            lastErr = err
            continue
          }
          throw err
        }
        if (!text) return {} as TRes
        try {
          return JSON.parse(text) as TRes
        } catch {
          throw new GrokConnectError(res.status, `non-JSON response: ${text.slice(0, 200)}`)
        }
      } catch (err) {
        lastErr = err
        if (signal?.aborted || err instanceof GrokConnectError) throw err
        if (attempt + 1 >= maxAttempts) throw err
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Grok ConnectRPC request failed')
  }

  listAgents(req: { role?: string; includeTeamAgents?: boolean } = {}) {
    return this.unary<Record<string, unknown>>('ListGrokBotAgents', {
      ...(req.role ? { role: req.role } : {}),
      include_team_agents: req.includeTeamAgents ?? true,
      added_team_agents_only: false
    })
  }

  listAgentStatuses(req: { agentIds?: string[] } = {}) {
    return this.unary('ListGrokBotAgentStatuses', {
      agent_ids: req.agentIds ?? []
    })
  }

  /**
   * Proto-accurate `SendGrokBotUserMessage` (0.79.3):
   * - `initiator`: 1 (`GROK_BOT_USER_MESSAGE_INITIATOR_USER`)
   * - `source`: 1 (`GROK_BOT_MESSAGE_SOURCE_DESKTOP`)
   * - `send_source`: 1 (`GROK_BOT_SEND_SOURCE_CHAT`)
   * - `renders_mcp_elicitation_forms`: true
   * BotArk does not render the shopping/travel cards advertised by Sand.
   */
  sendUserMessage(req: {
    agentId: string
    messageId: string
    text: string
    sessionId?: string
    machineId?: string
    sentAtMs?: number
    replyToId?: string
    replyQuote?: string
    attachmentPaths?: string[]
    attachmentNames?: string[]
  }, signal?: AbortSignal) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('SendGrokBotUserMessage', {
      agent_id: req.agentId,
      message_id: req.messageId,
      text: req.text,
      sent_at_ms: req.sentAtMs ?? Date.now(),
      is_fork: false,
      ...(req.replyToId ? { reply_to_id: req.replyToId } : {}),
      ...(req.replyQuote ? { reply_quote: req.replyQuote } : {}),
      attachment_paths: req.attachmentPaths ?? [],
      attachment_names: req.attachmentNames ?? [],
      session_id: req.sessionId ?? '',
      machine_id: req.machineId ?? this.opts.auth.machineId ?? '',
      initiator: GROK_USER_MESSAGE_INITIATOR.USER,
      source: GROK_MESSAGE_SOURCE.DESKTOP,
      send_source: GROK_SEND_SOURCE.CHAT,
      renders_mcp_elicitation_forms: true
    }, 'grokbot', signal, this.sendMessageTimezoneHeader())
  }

  /** `x-cursor-timezone` is only sent on SendGrokBotUserMessage, and only for a valid non-UTC zone (`main-app.cjs`). */
  private sendMessageTimezoneHeader(): Record<string, string> | undefined {
    const tz = sendableDeviceTimeZone(this.opts.timeZone)
    return tz ? { 'x-cursor-timezone': tz } : undefined
  }

  getSendStatus(req: { agentId: string; messageId: string; sessionId?: string }, signal?: AbortSignal) {
    return this.unary('GetGrokBotSendStatus', {
      agent_id: req.agentId,
      message_id: req.messageId,
      session_id: req.sessionId ?? ''
    }, 'grokbot', signal)
  }

  listTranscriptEntries(req: {
    agentId: string
    sessionId?: string
    limit?: number
    beforeSeq?: string
  }, signal?: AbortSignal) {
    return this.unary('ListGrokBotTranscriptEntries', {
      agent_id: req.agentId,
      session_id: req.sessionId ?? '',
      limit: req.limit ?? 50,
      ...(req.beforeSeq ? { before_seq: req.beforeSeq } : {})
    }, 'grokbot', signal)
  }

  // ---------------- Attachments & Store Files ----------------

  async uploadAttachment(req: {
    agentId: string
    sessionId?: string
    fileName: string
    mimeType?: string
    bytes: Buffer
  }, signal?: AbortSignal): Promise<UploadedAttachmentRef> {
    const sha256Hex = createHash('sha256').update(req.bytes).digest('hex')
    const begin = await this.unary<Record<string, unknown>, Record<string, unknown>>(
      'BeginGrokBotAttachmentUpload',
      {
        agent_id: req.agentId,
        ...(req.sessionId ? { session_id: req.sessionId } : {}),
        file_name: req.fileName,
        size_bytes: String(req.bytes.byteLength),
        supports_store_attachment_refs: true,
        supports_multipart: true,
        sha256_hex: sha256Hex
      }, 'grokbot', signal
    )

    const mode = parseAttachmentUploadMode(begin['mode'])
    const refusalRaw = begin['refusal']
    // Fail safe: any present refusal other than UNSPECIFIED means refused. A
    // value we cannot parse (a future 0.78.5+ refusal code) is also refused,
    // never silently treated as accepted.
    const refusalIsUnspecified =
      refusalRaw == null ||
      refusalRaw === 0 ||
      refusalRaw === '0' ||
      refusalRaw === '' ||
      refusalRaw === 'UNSPECIFIED' ||
      refusalRaw === 'GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_UNSPECIFIED'
    const isRefused =
      mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.REFUSED || !refusalIsUnspecified
    if (isRefused) {
      throw new Error(
        `Grok attachment upload refused: ${String(begin['refusal'] ?? begin['mode'] ?? '')}`
      )
    }

    // Fallback when server directs upload to agent file store (`USE_BOX`)
    if (mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX) {
      const boxFile = await this.uploadAgentFile({
        agentId: req.agentId,
        fileName: req.fileName,
        contentType: req.mimeType || 'application/octet-stream',
        bytes: req.bytes
      }, signal)
      return {
        alias: boxFile.path || boxFile.name,
        fileName: req.fileName,
        sizeBytes: req.bytes.byteLength,
        contentType: req.mimeType || 'application/octet-stream'
      }
    }

    const uploadToken = String(begin['uploadToken'] ?? begin['upload_token'] ?? '')
    if (!uploadToken) {
      throw new Error('BeginGrokBotAttachmentUpload returned no upload_token')
    }

    // Best-effort server-side cleanup when the upload is cancelled, times out, or fails.
    let didAbort = false
    const abortUpload = (): void => {
      if (didAbort) return
      didAbort = true
      void this.abortAttachmentUpload(uploadToken).catch(() => undefined)
    }
    signal?.addEventListener('abort', abortUpload, { once: true })

    try {
      const putTarget = (begin['put'] ?? null) as
        | { url?: string; headers?: Record<string, string> }
        | null
      const isMultipart = mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART

      if (isMultipart) {
        const partSize = Math.max(
          1024 * 1024,
          Number(begin['partSizeBytes'] ?? begin['part_size_bytes'] ?? 5 * 1024 * 1024)
        )
        const partChecksums: Array<{ part_number: number; checksum_sha256: string }> = []
        for (let offset = 0, partNum = 1; offset < req.bytes.byteLength; offset += partSize, partNum++) {
          const slice = req.bytes.subarray(offset, Math.min(offset + partSize, req.bytes.byteLength))
          const sumB64 = createHash('sha256').update(slice).digest('base64')
          partChecksums.push({ part_number: partNum, checksum_sha256: sumB64 })
        }
        const presigned = await this.unary<Record<string, unknown>, Record<string, unknown>>(
          'PresignGrokBotAttachmentUploadParts',
          {
            upload_token: uploadToken,
            parts: partChecksums
          }, 'grokbot', signal
        )
        const parts = Array.isArray(presigned['parts'])
          ? (presigned['parts'] as Array<Record<string, unknown>>)
          : []
        await mapWithConcurrency(parts, GROK_MULTIPART_PUT_CONCURRENCY, async (p) => {
          const partNumber = Number(p['partNumber'] ?? p['part_number'] ?? 1)
          const offset = Number(
            p['offsetBytes'] ?? p['offset_bytes'] ?? (partNumber - 1) * partSize
          )
          const size = Number(
            p['sizeBytes'] ??
              p['size_bytes'] ??
              Math.min(partSize, req.bytes.byteLength - offset)
          )
          const target = (p['target'] ?? {}) as { url?: string; headers?: Record<string, string> }
          if (!target.url) throw new Error(`Missing presigned URL for part ${partNumber}`)
          const partBytes = req.bytes.subarray(offset, offset + size)
          await this.putPresignedUpload(
            'multipart PUT',
            { url: target.url, headers: target.headers },
            partBytes,
            signal
          )
        }, signal)
      } else {
        let target = putTarget
        if (!target?.url) {
          const sumB64 = createHash('sha256').update(req.bytes).digest('base64')
          const presigned = await this.unary<Record<string, unknown>, Record<string, unknown>>(
            'PresignGrokBotAttachmentUploadParts',
            {
              upload_token: uploadToken,
              parts: [{ part_number: 1, checksum_sha256: sumB64 }]
            }, 'grokbot', signal
          )
          target = (presigned['put'] ??
            (Array.isArray(presigned['parts'])
              ? (presigned['parts'][0] as Record<string, unknown> | undefined)?.['target']
              : undefined)) as { url?: string; headers?: Record<string, string> } | null
        }
        if (!target?.url) throw new Error('Missing presigned PUT URL for attachment upload')
        const rawHeaders: Record<string, string> = { ...(target.headers ?? {}) }
        if (
          req.mimeType &&
          !Object.keys(rawHeaders).some((k) => k.toLowerCase() === 'content-type')
        ) {
          rawHeaders['content-type'] = req.mimeType
        }
        await this.putPresignedUpload(
          'single PUT',
          { url: target.url, headers: rawHeaders },
          req.bytes,
          signal
        )
      }

      const done = await this.unary<Record<string, unknown>, Record<string, unknown>>(
        'CompleteGrokBotAttachmentUpload',
        { upload_token: uploadToken }, 'grokbot', signal
      )
      const doneRefusal = done['refusal']
      if (
        doneRefusal != null &&
        doneRefusal !== 0 &&
        doneRefusal !== 'GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_UNSPECIFIED'
      ) {
        throw new Error(`CompleteGrokBotAttachmentUpload refused: ${String(doneRefusal)}`)
      }
      const alias = String(done['alias'] ?? '')
      if (!alias) throw new Error('CompleteGrokBotAttachmentUpload returned empty alias')
      return {
        alias,
        fileName: String(done['fileName'] ?? done['file_name'] ?? req.fileName),
        sizeBytes: Number(done['sizeBytes'] ?? done['size_bytes'] ?? req.bytes.byteLength),
        contentType: String(
          done['contentType'] ?? done['content_type'] ?? req.mimeType ?? 'application/octet-stream'
        )
      }
    } catch (err) {
      abortUpload()
      throw err
    } finally {
      signal?.removeEventListener('abort', abortUpload)
    }
  }

  abortAttachmentUpload(uploadToken: string, signal?: AbortSignal) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>(
      'AbortGrokBotAttachmentUpload',
      { upload_token: uploadToken },
      'grokbot',
      signal
    )
  }

  /**
   * Shared presigned PUT path for single, multipart, and agent-file (`USE_BOX`) uploads.
   * Normalizes transport-managed headers (so Chromium `net.fetch` does not reject the PUT
   * with `net::ERR_INVALID_ARGUMENT`) and labels transport errors with their upload stage.
   */
  private async putPresignedUpload(
    stage: GrokAttachmentUploadStage,
    target: { url: string; headers?: Record<string, string> },
    body: Buffer,
    signal?: AbortSignal
  ): Promise<void> {
    const headers = normalizePresignedUploadHeaders(target.headers, {
      url: target.url,
      body,
      stage
    })
    let putRes: Response
    try {
      putRes = await this.fetchImpl(target.url, {
        method: 'PUT',
        headers,
        body,
        signal
      })
    } catch (error) {
      throw sanitizeUploadTransportError(stage, error, {
        url: target.url,
        headers: target.headers
      })
    }
    try {
      if (!putRes.ok) {
        throw new Error(`Attachment ${stage} failed (${putRes.status})`)
      }
    } finally {
      await putRes.body?.cancel().catch(() => undefined)
    }
  }

  async uploadAgentFile(req: {
    agentId: string
    fileName: string
    contentType?: string
    bytes: Buffer
  }, signal?: AbortSignal): Promise<{ name: string; path: string }> {
    const sha256Hex = createHash('sha256').update(req.bytes).digest('hex')
    const contentType = req.contentType || 'application/octet-stream'
    const begin = await this.unary<Record<string, unknown>, Record<string, unknown>>(
      'BeginGrokBotAgentFileUpload',
      {
        agent_id: req.agentId,
        file_name: req.fileName,
        size_bytes: String(req.bytes.byteLength),
        sha256_hex: sha256Hex,
        content_type: contentType
      }, 'grokbot', signal
    )
    const uploadToken = String(begin['uploadToken'] ?? begin['upload_token'] ?? '')
    const putUrl = String(begin['url'] ?? '')
    if (!uploadToken || !putUrl) {
      throw new Error('BeginGrokBotAgentFileUpload missing uploadToken or url')
    }
    const rawHeaders: Record<string, string> = {
      ...((begin['headers'] as Record<string, string> | undefined) ?? {})
    }
    if (!Object.keys(rawHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      rawHeaders['content-type'] = contentType
    }
    await this.putPresignedUpload(
      'agent file PUT',
      { url: putUrl, headers: rawHeaders },
      req.bytes,
      signal
    )
    const finished = await this.unary<Record<string, unknown>, Record<string, unknown>>(
      'FinishGrokBotAgentFileUpload',
      {
        agent_id: req.agentId,
        upload_token: uploadToken
      }, 'grokbot', signal
    )
    const fileObj = (finished['file'] ?? {}) as Record<string, unknown>
    const finalName = String(
      fileObj['name'] ?? begin['finalName'] ?? begin['final_name'] ?? req.fileName
    )
    return {
      name: finalName,
      path: String(fileObj['path'] ?? finalName)
    }
  }

  resolveAttachmentReads(req: { agentId: string; sessionId?: string; paths: string[] }, signal?: AbortSignal) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>(
      'ResolveGrokBotAttachmentReads',
      {
        agent_id: req.agentId,
        ...(req.sessionId ? { session_id: req.sessionId } : {}),
        paths: req.paths
      }, 'grokbot', signal
    )
  }

  // ---------------- Interactive Widgets, Cards, Approvals & Forms ----------------

  respondWidget(req: { agentId: string; entryId: string; value: string; sessionId?: string }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('RespondGrokBotWidget', {
      agent_id: req.agentId,
      entry_id: req.entryId,
      value: req.value,
      session_id: req.sessionId ?? ''
    })
  }

  dismissWidget(req: { agentId: string; entryId: string; sessionId?: string }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('DismissGrokBotWidget', {
      agent_id: req.agentId,
      entry_id: req.entryId,
      session_id: req.sessionId ?? ''
    })
  }

  getMessagingCard(cardId: string) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>(
      'GetGrokBotMessagingCard',
      { card_id: cardId }
    )
  }

  answerMessagingCard(req: {
    cardId: string
    version: number
    answer: string | number
    optionId?: string
    values?: Record<string, string>
  }) {
    const answerNum =
      typeof req.answer === 'number'
        ? req.answer
        : (GROK_CARD_ANSWER_KIND[req.answer] ?? GROK_CARD_ANSWER_KIND.APPROVE)
    return this.unary<Record<string, unknown>, Record<string, unknown>>(
      'AnswerGrokBotMessagingCard',
      {
        card_id: req.cardId,
        version: req.version,
        answer: answerNum,
        option_id: req.optionId ?? '',
        values: req.values ?? {}
      }
    )
  }

  submitUserForm(req: {
    agentId: string
    entryId: string
    values: Record<string, string>
    sessionId?: string
    saveToVault?: boolean
  }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('SubmitGrokBotUserForm', {
      agent_id: req.agentId,
      entry_id: req.entryId,
      values: req.values,
      session_id: req.sessionId ?? '',
      platform: 1, // DESKTOP
      save_to_vault: req.saveToVault === true,
      vault_target: req.saveToVault ? 1 : 0
    })
  }

  submitSecret(req: { agentId: string; entryId: string; value: string; sessionId?: string }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('SubmitGrokBotSecret', {
      agent_id: req.agentId,
      entry_id: req.entryId,
      value: req.value,
      session_id: req.sessionId ?? ''
    })
  }

  reactToMessage(req: { agentId: string; entryId: string; emoji: string; sessionId?: string }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>('ReactToGrokBotMessage', {
      agent_id: req.agentId,
      entry_id: req.entryId,
      emoji: req.emoji,
      session_id: req.sessionId ?? ''
    })
  }

  searchTranscripts(req: {
    query: string
    target?: 'MESSAGES' | 'FILES'
    agentId?: string
    limit?: number
    continuation?: string
  }) {
    return this.unary<Record<string, unknown>, Record<string, unknown>>(
      'SearchGrokBotTranscripts',
      {
        target: req.target === 'FILES' ? 2 : 1,
        query: req.query,
        limit: req.limit ?? 25,
        ...(req.agentId ? { agent_id: req.agentId } : {}),
        ...(req.continuation ? { continuation: req.continuation } : {})
      }
    )
  }

  resolveAutoReview(req: {
    agentId: string
    requestId: string
    resolution: number
    sessionId?: string
    approvalPlatform?: string
    approvedCommand?: string
  }) {
    return this.unary('ResolveGrokBotAutoReviewApproval', {
      agent_id: req.agentId,
      request_id: req.requestId,
      resolution: req.resolution,
      approval_platform: req.approvalPlatform || 'desktop',
      ...(req.approvedCommand ? { approved_command: req.approvedCommand } : {}),
      ...(req.sessionId ? { session_id: req.sessionId } : {})
    })
  }

  resolveLocalTool(req: {
    agentId: string
    entryId?: string
    requestId: string
    resolution: number
    sessionId?: string
  }) {
    return this.unary('ResolveGrokBotLocalToolPermission', {
      agent_id: req.agentId,
      entry_id: req.entryId ?? req.requestId,
      request_id: req.requestId,
      resolution: req.resolution,
      ...(req.sessionId ? { session_id: req.sessionId } : {})
    })
  }

  resolveConnectorGrant(req: {
    agentId: string
    entryId?: string
    requestId: string
    resolution: number
    sessionId?: string
  }) {
    return this.unary('ResolveGrokBotConnectorGrant', {
      agent_id: req.agentId,
      request_id: req.requestId,
      resolution: req.resolution,
      ...(req.sessionId ? { session_id: req.sessionId } : {}),
      ...(req.entryId ? { entry_id: req.entryId } : {})
    })
  }

  resolveVirtualCard(req: {
    agentId: string
    entryId?: string
    requestId: string
    resolution: number
    paymentMethodId?: string
  }) {
    return this.unary('ResolveGrokBotVirtualCardApproval', {
      agent_id: req.agentId,
      entry_id: req.entryId ?? req.requestId,
      request_id: req.requestId,
      resolution: req.resolution,
      ...(req.paymentMethodId ? { payment_method_id: req.paymentMethodId } : {}),
      pay_another_way: false
    })
  }

  // ---------------- Server-Streaming Watch ----------------

  /**
   * Server-streaming `WatchGrokBotTranscripts` (Connect JSON envelopes).
   * Yields decoded JSON objects from the stream until aborted or ended.
   */
  async *watchTranscripts(
    req: {
      cursors: Array<{
        agent_id: string
        generation?: number
        after_updated_seq?: string | number
        session_id?: string
      }>
      includeUnlistedAgents?: boolean
      inlineBodyMaxBytes?: number
    },
    signal?: AbortSignal
  ): AsyncGenerator<Record<string, unknown>, void, void> {
    signal?.throwIfAborted()
    const url = `${this.baseUrl}/${GROK_SERVICE}/WatchGrokBotTranscripts`
    const headers = {
      ...buildGrokConnectHeaders(this.opts),
      'content-type': 'application/connect+json',
      accept: 'application/connect+json'
    }
    const body = {
      cursors: req.cursors,
      include_unlisted_agents: req.includeUnlistedAgents ?? true,
      inline_body_max_bytes: req.inlineBodyMaxBytes ?? 262_144
    }
    const payload = new TextEncoder().encode(JSON.stringify(body))
    const envelope = new Uint8Array(5 + payload.length)
    new DataView(envelope.buffer).setUint32(1, payload.length)
    envelope.set(payload, 5)
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: envelope,
      signal
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let code: string | undefined
      try {
        const parsed = JSON.parse(text) as { code?: string }
        code = parsed.code
      } catch {
        /* ignore */
      }
      throw new GrokConnectError(res.status, text, code, parseRetryAfterMs(res.headers, text))
    }
    if (!res.body) return
    const reader = res.body.getReader()
    const cancel = () => { void reader.cancel().catch(() => undefined) }
    signal?.addEventListener('abort', cancel, { once: true })
    const decoder = new TextDecoder()
    const header = Buffer.alloc(5)
    let chunks: Buffer[] = []
    let bufferedBytes = 0
    try {
      while (true) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        signal?.throwIfAborted()
        if (done) break
        if (value.byteLength > 0) {
          chunks.push(Buffer.from(value))
          bufferedBytes += value.byteLength
        }
        while (bufferedBytes >= 5) {
          signal?.throwIfAborted()
          if (chunks[0]!.length >= 5) {
            chunks[0]!.copy(header, 0, 0, 5)
          } else {
            let copied = 0
            for (const chunk of chunks) {
              const count = Math.min(chunk.length, 5 - copied)
              chunk.copy(header, copied, 0, count)
              copied += count
              if (copied === 5) break
            }
          }
          const flags = header[0]!
          const len = header.readUInt32BE(1)
          if (len > MAX_WATCH_FRAME_BYTES) {
            throw new GrokConnectError(
              0,
              `Watch frame length ${len} exceeds the ${MAX_WATCH_FRAME_BYTES}-byte limit`,
              'frame_too_large'
            )
          }
          const frameLength = 5 + len
          if (bufferedBytes < frameLength) break
          if (chunks.length > 1) {
            chunks = [Buffer.concat(chunks, bufferedBytes)]
          }
          const frame = chunks[0]!
          const payload = frame.subarray(5, frameLength)
          bufferedBytes -= frameLength
          chunks = bufferedBytes > 0 ? [frame.subarray(frameLength)] : []
          if (flags & 0x02) {
            if (payload.length) {
              const rawTrailer = payload.toString('utf8')
              try {
                const trailer = JSON.parse(rawTrailer) as {
                  error?: { code?: string; message?: string }
                }
                if (trailer.error) {
                  throw new GrokConnectError(
                    connectTrailerHttpStatus(trailer.error.code),
                    trailer.error.message ?? 'watch ended with error',
                    trailer.error.code,
                    parseRetryAfterMs(new Headers(), rawTrailer)
                  )
                }
              } catch (error) {
                if (error instanceof GrokConnectError) throw error
              }
            }
            return
          }
          if (!payload.length) continue
          try {
            yield JSON.parse(decoder.decode(payload)) as Record<string, unknown>
          } catch {
            /* skip malformed frame */
          }
        }
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
  }
}
