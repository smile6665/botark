/**
 * Redacted diagnostics for Gemini Web login / session verification failures.
 *
 * Logs only booleans, cookie *names* from a fixed allowlist, numeric Google
 * multi-account indices (`0`, `1`, ...), HTTP status codes, fixed error/redirect
 * categories, clock skew, and proxy mode. Never logs cookie values,
 * Authorization headers, `SNlM0e` tokens, account IDs, email addresses, or URLs.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { GOOGLE_SESSION_COOKIE_NAMES, GOOGLE_SIGNING_COOKIE_NAMES } from '../googleFirstPartyAuth'
import { loadProxyConfig } from '../muse/accountProxy'

export type GeminiWebAuthStage =
  | 'open-login'
  | 'login-probe'
  | 'login-close'
  | 'import-verify'
  | 'auth-status'
  | 'bootstrap'
  | 'rpc'
  | 'stream'

export type GeminiWebAuthOutcome =
  | 'ok'
  | 'no-cookies'
  | 'unauthorized'
  | 'forbidden'
  | 'session-expired'
  | 'sign-in-redirect'
  | 'cookie-mismatch'
  | 'captcha-blocked'
  | 'rate-limited'
  | 'invalid-input'
  | 'network'
  | 'error'

export type GeminiWebRedirectKind =
  | 'google-signin'
  | 'set-osid'
  | 'account-chooser'
  | 'cookie-mismatch'
  | 'captcha'
  | 'consent'
  | 'gemini-app'
  | 'other-google'

const GEMINI_WEB_OSID_COOKIE_NAMES = ['OSID', '__Secure-OSID'] as const
const GEMINI_WEB_PSIDTS_COOKIE_NAMES = ['__Secure-1PSIDTS', '__Secure-3PSIDTS'] as const
const GEMINI_WEB_PSIDCC_COOKIE_NAMES = ['SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC'] as const
const GEMINI_WEB_ACCOUNTS_COOKIE_NAMES = ['LSID', '__Host-1PLSID', '__Host-3PLSID'] as const

export interface GeminiWebCookiePresence {
  hasSigningCookie: boolean
  signingCookies: string[]
  hasSessionCookie: boolean
  sessionCookies: string[]
  hasOsidCookie: boolean
  hasPsidtsCookie: boolean
  hasPsidccCookie: boolean
  hasAccountsCookie: boolean
}

export interface GeminiWebAuthDiagnostic {
  stage: GeminiWebAuthStage
  outcome: GeminiWebAuthOutcome
  endpoint?: 'bootstrap' | 'batchexecute' | 'StreamGenerate'
  httpStatus?: number
  errorCode?: string
  redirectKind?: GeminiWebRedirectKind
  redirectHops?: number
  authUser?: string
  attemptedAuthUsers?: string[]
  cookiePresence: GeminiWebCookiePresence
  cookiesRotatedDuringBootstrap?: boolean
  clockSkewMs?: number
  proxyMode?: string
  firefoxCompat?: boolean
}

export function summarizeGeminiWebCookies(
  cookies: ReadonlyArray<{ name: string; value: string }>
): GeminiWebCookiePresence {
  const names = new Set(cookies.filter((c) => Boolean(c.name && c.value)).map((c) => c.name))
  const signingCookies = GOOGLE_SIGNING_COOKIE_NAMES.filter((name) => names.has(name))
  const sessionCookies = GOOGLE_SESSION_COOKIE_NAMES.filter((name) => names.has(name))
  return {
    hasSigningCookie: signingCookies.length > 0,
    signingCookies: [...signingCookies],
    hasSessionCookie: sessionCookies.length > 0,
    sessionCookies: [...sessionCookies],
    hasOsidCookie: GEMINI_WEB_OSID_COOKIE_NAMES.some((name) => names.has(name)),
    hasPsidtsCookie: GEMINI_WEB_PSIDTS_COOKIE_NAMES.some((name) => names.has(name)),
    hasPsidccCookie: GEMINI_WEB_PSIDCC_COOKIE_NAMES.some((name) => names.has(name)),
    hasAccountsCookie: GEMINI_WEB_ACCOUNTS_COOKIE_NAMES.some((name) => names.has(name))
  }
}

const REDIRECT_KINDS = new Set<GeminiWebRedirectKind>([
  'google-signin',
  'set-osid',
  'account-chooser',
  'cookie-mismatch',
  'captcha',
  'consent',
  'gemini-app',
  'other-google'
])

function sanitizeReason(reason: string | undefined): string | undefined {
  return reason && /^[A-Z0-9_]{1,64}$/.test(reason) ? reason : undefined
}

function sanitizeAuthUser(value: string | undefined): string | undefined {
  return value && /^(?:0|[1-9]\d{0,2})$/.test(value) ? value : undefined
}

function sanitizeModelId(value: string | undefined): string | undefined {
  return value && /^[0-9a-f]{16}$/i.test(value) ? value.toLowerCase() : undefined
}

function sanitizeModelLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed || trimmed.length > 40 || trimmed.includes('@') || /https?:/i.test(trimmed)) return undefined
  return /^[A-Za-z0-9][A-Za-z0-9 ._+()/-]*$/.test(trimmed) ? trimmed : undefined
}

export function classifyGeminiWebRedirectUrl(rawUrl: string): GeminiWebRedirectKind | undefined {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:') return undefined
    const host = url.hostname.toLowerCase()
    const path = url.pathname
    if (host === 'gemini.google.com') {
      return path.startsWith('/accounts/SetOSID') ? 'set-osid' : 'gemini-app'
    }
    if (host === 'accounts.google.com') {
      if (/\/CookieMismatch\b/i.test(path)) return 'cookie-mismatch'
      if (/\/AccountChooser\b/i.test(path)) return 'account-chooser'
      if (/\/(?:v3\/signin|signin|ServiceLogin|AddSession|CheckCookie|InteractiveLogin)\b/i.test(path)) {
        return url.searchParams.get('osid') ? 'set-osid' : 'google-signin'
      }
      return 'other-google'
    }
    if (host === 'www.google.com' || host === 'google.com') {
      if (path.startsWith('/sorry')) return 'captcha'
      return 'other-google'
    }
    if (host === 'consent.google.com') return 'consent'
    if (host.endsWith('.google.com')) return 'other-google'
    return undefined
  } catch {
    return undefined
  }
}

export function buildGeminiWebAuthLogEntry(event: GeminiWebAuthDiagnostic): Record<string, unknown> {
  const p = event.cookiePresence
  const entry: Record<string, unknown> = {
    stage: event.stage,
    outcome: event.outcome,
    hasSigningCookie: p.hasSigningCookie,
    signingCookies: p.signingCookies,
    hasSessionCookie: p.hasSessionCookie,
    sessionCookies: p.sessionCookies,
    hasOsidCookie: p.hasOsidCookie,
    hasPsidtsCookie: p.hasPsidtsCookie,
    hasPsidccCookie: p.hasPsidccCookie,
    hasAccountsCookie: p.hasAccountsCookie
  }
  if (event.endpoint && /^(?:bootstrap|batchexecute|StreamGenerate)$/.test(event.endpoint)) {
    entry.endpoint = event.endpoint
  }
  const authUser = sanitizeAuthUser(event.authUser)
  if (authUser !== undefined) entry.authUser = authUser
  if (event.attemptedAuthUsers?.length) {
    entry.attemptedAuthUsers = event.attemptedAuthUsers
      .map(sanitizeAuthUser)
      .filter((v): v is string => v !== undefined)
  }
  if (typeof event.httpStatus === 'number' && Number.isFinite(event.httpStatus)) entry.httpStatus = event.httpStatus
  const code = sanitizeReason(event.errorCode)
  if (code) entry.errorCode = code
  if (event.redirectKind && REDIRECT_KINDS.has(event.redirectKind)) entry.redirectKind = event.redirectKind
  if (typeof event.redirectHops === 'number' && Number.isInteger(event.redirectHops) && event.redirectHops >= 0 && event.redirectHops <= 16) {
    entry.redirectHops = event.redirectHops
  }
  if (typeof event.cookiesRotatedDuringBootstrap === 'boolean') {
    entry.cookiesRotatedDuringBootstrap = event.cookiesRotatedDuringBootstrap
  }
  if (typeof event.clockSkewMs === 'number' && Number.isFinite(event.clockSkewMs)) {
    entry.clockSkewMs = Math.round(event.clockSkewMs / 1000) * 1000
  }
  if (event.proxyMode && /^(?:direct|http|https|socks5|socks5h|unreadable)$/.test(event.proxyMode)) {
    entry.proxyMode = event.proxyMode
  }
  if (typeof event.firefoxCompat === 'boolean') entry.firefoxCompat = event.firefoxCompat
  return entry
}

const lastLoggedSignatures = new Map<string, { signature: string; at: number }>()
const DEDUPE_WINDOW_MS = 10_000
const DIAGNOSTIC_LOG_FILE = 'gemini-web-auth.log'
const MAX_DIAGNOSTIC_LOG_BYTES = 64 * 1024

export function getGeminiWebDiagnosticLogPath(): string | undefined {
  try {
    if (typeof app?.getPath !== 'function') return undefined
    const dir = app.getPath('logs')
    return dir ? join(dir, DIAGNOSTIC_LOG_FILE) : undefined
  } catch {
    return undefined
  }
}

function appendDiagnosticLogFile(line: string): void {
  try {
    const filePath = getGeminiWebDiagnosticLogPath()
    if (!filePath) return
    mkdirSync(dirname(filePath), { recursive: true })
    try {
      if (statSync(filePath).size > MAX_DIAGNOSTIC_LOG_BYTES) {
        const existing = readFileSync(filePath, 'utf8')
        const lines = existing.split('\n')
        const tail = lines.slice(Math.max(0, lines.length - 100)).join('\n')
        const tmpPath = `${filePath}.${process.pid}.tmp`
        writeFileSync(tmpPath, tail, { encoding: 'utf8', mode: 0o600 })
        renameSync(tmpPath, filePath)
      }
    } catch {
      /* file does not exist yet */
    }
    appendFileSync(filePath, line + '\n', { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* file logging is best-effort and must never affect auth */
  }
}

export interface GeminiWebStreamDiagnostic {
  phase: 'connect' | 'headers' | 'first-frame' | 'first-text' | 'stream' | 'history-recovery'
  outcome: GeminiWebAuthOutcome
  httpStatus?: number
  errorCode?: string
  redirectKind?: GeminiWebRedirectKind
  elapsedMs: number
  headersReceived: boolean
  firstFrameReceived: boolean
  accepted: boolean
  connectTimedOut: boolean
  userCancelled: boolean
  prepareMs?: number
  cursorMs?: number
  bootstrapMs?: number
  uploadMs?: number
  attachmentCount?: number
  uploadTokenKind?: 'contrib-path' | 'media-url' | 'relative-path' | 'other'
  httpErrorContentType?: string
  httpErrorContentLength?: number
  headersMs?: number
  firstByteMs?: number
  lastByteMs?: number
  bytesReceived?: number
  chunkCount?: number
  historyCheck?: string
  historyErrorStatus?: number
  historyErrorCode?: string
  rpcErrorCode?: number
  requestedModelId?: string
  requestedModel?: string
  reportedModel?: string
  modelCapacity?: string
  modelNumber?: number
  frameCount?: number
  hasNewResponseId?: boolean
  firstDecodedFrameMs?: number
  firstRpcMs?: number
  firstFrameMs?: number
  firstTextMs?: number
  streamEmitMs?: number
  totalMs?: number
  bootstrapCacheHit?: boolean
  cursorCacheHit?: boolean
  stallChecks?: number
  frameLengthUnit?: 'utf16-chars' | 'utf8-bytes' | 'utf16-lf-inclusive' | 'line-fallback'
  declaredLen?: number
  availableUnits?: number
  availableBytes?: number
  trailingLF?: boolean
  envelopeKind?: string
  streamErrorKind?: string
  isNewChat?: boolean
  hadSessionOnAccept?: boolean
  sessionLateBound?: boolean
  eofReason?: string
  recoveryOutcome?: string
  bufferTailLen?: number
}

const VALID_UPLOAD_TOKEN_KINDS = new Set(['contrib-path', 'media-url', 'relative-path', 'other'])

function sanitizeContentType(value: string | undefined): string | undefined {
  const bare = value?.split(';')[0]?.trim().toLowerCase()
  return bare && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(bare) && bare.length <= 64 ? bare : undefined
}

const VALID_FRAME_LENGTH_UNITS = new Set(['utf16-chars', 'utf8-bytes', 'utf16-lf-inclusive', 'line-fallback'])
const VALID_ENVELOPE_KINDS = new Set([
  'wrb.fr', 'wrb.fr-empty', 'wrb.fr-error', 'wrb.fr-control',
  'e-trailer', 'e-error', 'di', 'af.httprm', 'mixed', 'empty', 'other'
])

export function logGeminiWebStreamDiagnostic(event: GeminiWebStreamDiagnostic): void {
  const entry: Record<string, unknown> = {
    stage: 'stream',
    endpoint: 'StreamGenerate',
    phase: event.phase,
    outcome: event.outcome,
    elapsedMs: Math.max(0, Math.round(event.elapsedMs)),
    headersReceived: Boolean(event.headersReceived),
    firstFrameReceived: Boolean(event.firstFrameReceived),
    accepted: Boolean(event.accepted),
    connectTimedOut: Boolean(event.connectTimedOut),
    userCancelled: Boolean(event.userCancelled)
  }
  if (typeof event.httpStatus === 'number' && Number.isFinite(event.httpStatus)) entry.httpStatus = event.httpStatus
  const code = sanitizeReason(event.errorCode)
  if (code) entry.errorCode = code
  if (event.redirectKind && REDIRECT_KINDS.has(event.redirectKind)) entry.redirectKind = event.redirectKind
  const timingFields = [
    'prepareMs', 'cursorMs', 'bootstrapMs', 'uploadMs', 'attachmentCount', 'httpErrorContentLength',
    'headersMs', 'firstByteMs', 'lastByteMs', 'bytesReceived', 'chunkCount', 'firstDecodedFrameMs', 'firstRpcMs',
    'firstFrameMs', 'firstTextMs', 'streamEmitMs', 'totalMs'
  ] as const
  for (const field of timingFields) {
    const val = event[field]
    if (typeof val === 'number' && Number.isFinite(val)) entry[field] = Math.max(0, Math.round(val))
  }
  if (event.uploadTokenKind && VALID_UPLOAD_TOKEN_KINDS.has(event.uploadTokenKind)) {
    entry.uploadTokenKind = event.uploadTokenKind
  }
  const httpErrorContentType = sanitizeContentType(event.httpErrorContentType)
  if (httpErrorContentType) entry.httpErrorContentType = httpErrorContentType
  if (typeof event.bootstrapCacheHit === 'boolean') entry.bootstrapCacheHit = event.bootstrapCacheHit
  if (typeof event.cursorCacheHit === 'boolean') entry.cursorCacheHit = event.cursorCacheHit
  const historyCheck = sanitizeReason(event.historyCheck)
  if (historyCheck) entry.historyCheck = historyCheck
  if (typeof event.historyErrorStatus === 'number' && Number.isFinite(event.historyErrorStatus)) {
    entry.historyErrorStatus = Math.round(event.historyErrorStatus)
  }
  const historyErrorCode = sanitizeReason(event.historyErrorCode)
  if (historyErrorCode) entry.historyErrorCode = historyErrorCode
  if (typeof event.rpcErrorCode === 'number' && Number.isInteger(event.rpcErrorCode) && event.rpcErrorCode >= -1 && event.rpcErrorCode <= 999) {
    entry.rpcErrorCode = event.rpcErrorCode
  }
  const requestedModelId = sanitizeModelId(event.requestedModelId)
  if (requestedModelId) entry.requestedModelId = requestedModelId
  const requestedModel = sanitizeModelLabel(event.requestedModel)
  if (requestedModel) entry.requestedModel = requestedModel
  const reportedModel = sanitizeModelLabel(event.reportedModel)
  if (reportedModel) entry.reportedModel = reportedModel
  if (event.modelCapacity && /^(?:null,)?\d{1,3}$/.test(event.modelCapacity)) entry.modelCapacity = event.modelCapacity
  if (typeof event.modelNumber === 'number' && Number.isInteger(event.modelNumber) && event.modelNumber >= 0 && event.modelNumber <= 99) {
    entry.modelNumber = event.modelNumber
  }
  if (typeof event.frameCount === 'number' && Number.isFinite(event.frameCount) && event.frameCount >= 0) {
    entry.frameCount = Math.round(event.frameCount)
  }
  if (typeof event.hasNewResponseId === 'boolean') entry.hasNewResponseId = event.hasNewResponseId
  if (typeof event.stallChecks === 'number' && Number.isFinite(event.stallChecks) && event.stallChecks > 0) {
    entry.stallChecks = Math.round(event.stallChecks)
  }
  if (event.frameLengthUnit && VALID_FRAME_LENGTH_UNITS.has(event.frameLengthUnit)) {
    entry.frameLengthUnit = event.frameLengthUnit
  }
  if (typeof event.declaredLen === 'number' && Number.isFinite(event.declaredLen) && event.declaredLen >= 0) {
    entry.declaredLen = Math.round(event.declaredLen)
  }
  if (typeof event.availableUnits === 'number' && Number.isFinite(event.availableUnits) && event.availableUnits >= 0) {
    entry.availableUnits = Math.round(event.availableUnits)
  }
  if (typeof event.availableBytes === 'number' && Number.isFinite(event.availableBytes) && event.availableBytes >= 0) {
    entry.availableBytes = Math.round(event.availableBytes)
  }
  if (typeof event.trailingLF === 'boolean') entry.trailingLF = event.trailingLF
  if (event.envelopeKind && VALID_ENVELOPE_KINDS.has(event.envelopeKind)) {
    entry.envelopeKind = event.envelopeKind
  }
  const streamErrorKind = sanitizeReason(event.streamErrorKind)
  if (streamErrorKind) entry.streamErrorKind = streamErrorKind
  if (typeof event.isNewChat === 'boolean') entry.isNewChat = event.isNewChat
  if (typeof event.hadSessionOnAccept === 'boolean') entry.hadSessionOnAccept = event.hadSessionOnAccept
  if (typeof event.sessionLateBound === 'boolean') entry.sessionLateBound = event.sessionLateBound
  const eofReason = sanitizeReason(event.eofReason)
  if (eofReason) entry.eofReason = eofReason
  const recoveryOutcome = sanitizeReason(event.recoveryOutcome)
  if (recoveryOutcome) entry.recoveryOutcome = recoveryOutcome
  if (typeof event.bufferTailLen === 'number' && Number.isFinite(event.bufferTailLen) && event.bufferTailLen >= 0) {
    entry.bufferTailLen = Math.round(event.bufferTailLen)
  }
  const signature = JSON.stringify(entry)
  const now = Date.now()
  if (event.outcome === 'ok') {
    console.info('[gemini-web-stream]', signature)
  } else {
    console.warn('[gemini-web-stream]', signature)
  }
  appendDiagnosticLogFile(`${new Date(now).toISOString()} [gemini-web-stream] ${signature}`)
}

export interface GeminiWebHistoryDiagnostic {
  historySource: 'rpc' | 'bootstrap' | 'bootstrap-fallback'
  bootstrapMessageCount: number
  rpcMessageCount: number
  finalMessageCount: number
  partialHistory: boolean
  elapsedMs: number
  httpStatus?: number
  errorCode?: string
}

export function logGeminiWebHistoryDiagnostic(event: GeminiWebHistoryDiagnostic): void {
  const entry: Record<string, unknown> = {
    stage: 'history',
    historySource: event.historySource,
    bootstrapMessageCount: Math.max(0, Math.round(event.bootstrapMessageCount)),
    rpcMessageCount: Math.max(0, Math.round(event.rpcMessageCount)),
    finalMessageCount: Math.max(0, Math.round(event.finalMessageCount)),
    partialHistory: Boolean(event.partialHistory),
    elapsedMs: Math.max(0, Math.round(event.elapsedMs))
  }
  if (typeof event.httpStatus === 'number' && Number.isFinite(event.httpStatus)) entry.httpStatus = event.httpStatus
  const code = sanitizeReason(event.errorCode)
  if (code) entry.errorCode = code
  const signature = JSON.stringify(entry)
  const now = Date.now()
  if (event.partialHistory || event.errorCode || (typeof event.httpStatus === 'number' && event.httpStatus >= 400)) {
    console.warn('[gemini-web-history]', signature)
  } else {
    console.info('[gemini-web-history]', signature)
  }
  appendDiagnosticLogFile(`${new Date(now).toISOString()} [gemini-web-history] ${signature}`)
}

export function logGeminiWebAuthDiagnostic(event: GeminiWebAuthDiagnostic): void {
  const entry = buildGeminiWebAuthLogEntry(event)
  const signature = JSON.stringify(entry)
  const now = Date.now()
  const dedupeKey = `${event.stage}:${event.outcome}`
  const previous = lastLoggedSignatures.get(dedupeKey)
  if (previous && previous.signature === signature && now - previous.at < DEDUPE_WINDOW_MS) return
  lastLoggedSignatures.set(dedupeKey, { signature, at: now })
  if (event.outcome === 'ok') {
    console.info('[gemini-web-auth]', signature)
  } else {
    console.warn('[gemini-web-auth]', signature)
  }
  appendDiagnosticLogFile(`${new Date(now).toISOString()} [gemini-web-auth] ${signature}`)
}

export async function getGeminiWebProxyModeForDiagnostics(accountId: string): Promise<string | undefined> {
  if (typeof loadProxyConfig !== 'function') return undefined
  try {
    return (await loadProxyConfig(accountId)).mode
  } catch {
    return 'unreadable'
  }
}
