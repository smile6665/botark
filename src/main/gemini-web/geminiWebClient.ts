/**
 * Electron main-process client for Gemini Web (`https://gemini.google.com/`).
 *
 * Reads BardChatUi bootstrap state via browser-navigation `GET /app` and calls
 * `/_/BardChatUi/data/batchexecute` and `StreamGenerate` through the account's
 * isolated Electron session partition (`ses.fetch`), so per-account proxies and
 * Google cookies (SID / __Secure-1PSID / host-only OSID) are honored automatically
 * and never exposed to the renderer.
 *
 * Never logs cookie, token, or Authorization header values; `[gemini-web-auth]`
 * diagnostics record only redacted cookie-presence flags and status codes.
 */

import { session as electronSession } from 'electron'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  buildGoogleAuthUserCandidates,
  isGoogleSigningCookie,
  parseGoogleAuthUser
} from '../googleFirstPartyAuth'
import {
  buildGoogleFirefoxCompatUa,
  cleanChromeUserAgentForGoogle,
  isGoogleFirefoxCompatMode
} from '../googleOAuthUaGuard'
import { inferMediaMime } from '../mediaMime'
import { applyProxyToPartition } from '../muse/accountProxy'
import { partitionForAccount } from '../webContentsViewManager'
import {
  classifyGeminiWebRedirectUrl,
  getGeminiWebProxyModeForDiagnostics,
  logGeminiWebAuthDiagnostic,
  logGeminiWebHistoryDiagnostic,
  logGeminiWebStreamDiagnostic,
  summarizeGeminiWebCookies,
  type GeminiWebAuthOutcome,
  type GeminiWebAuthStage,
  type GeminiWebRedirectKind
} from './geminiWebDiagnostics'
import {
  buildBatchexecuteBody,
  buildDeleteConversationPayload,
  buildGeminiWebBatchexecuteUrl,
  buildGeminiWebModelHeaders,
  buildGeminiWebSapisidHeader,
  buildGeminiWebStreamGenerateUrl,
  buildGeminiWebUploadHeaders,
  buildGeminiWebUploadStartUrl,
  buildGetConversationPayload,
  buildListConversationsPayload,
  buildPinConversationPayload,
  buildRenameConversationPayload,
  buildStreamGenerateBody,
  buildStreamGeneratePayload,
  classifyGeminiWebUploadTokenKind,
  extractGeminiWebBootstrap,
  extractGeminiWebCapacityTail,
  hasGeminiWebCapacityInfo,
  GEMINI_WEB_APP_URL,
  GEMINI_WEB_BATCH_EXTENSION_HEADERS,
  GEMINI_WEB_COOKIE_ORIGINS,
  GEMINI_WEB_MAX_IMAGE_BYTES,
  GEMINI_WEB_ORIGIN,
  GEMINI_WEB_RPC_IDS,
  GeminiWebBatchexecuteParser,
  GeminiWebStreamAccumulator,
  geminiWebAppUrl,
  isAllowedGeminiWebMediaUrl,
  isAllowedGeminiWebUploadUrl,
  isRealGeminiWebCandidateId,
  isRealGeminiWebResponseId,
  mergeGeminiWebCookies,
  mergeGeminiWebConversationLists,
  parseGeminiWebConversation,
  parseGeminiWebConversations,
  parseGeminiWebModels,
  parseGeminiWebUploadResponse,
  validateGeminiWebAttachments,
  type GeminiWebAttachmentRef,
  type GeminiWebBootstrap,
  type GeminiWebConversationSummary,
  type GeminiWebConversationTranscript,
  type GeminiWebModelOption,
  type GeminiWebOutgoingAttachment,
  type GeminiWebSupportedImageMime,
  type GeminiWebTurnCursor,
  type GeminiWebTurnEvent,
  type GeminiWebUploadTokenKind,
  type GeminiWebUserProfile
} from './geminiWebProtocol'

export interface GeminiWebAccountPrefs {
  gemId?: string
  gemName?: string
  modelId?: string
  modelLabel?: string
}

const modelCatalogCache = new Map<string, { generation: number; models: GeminiWebModelOption[]; fetchedAt: number }>()
const accountCapacityCache = new Map<string, { generation: number; capacityTail: string | number; fetchedAt: number }>()
const accountCapacityNeedsRefresh = new Set<string>()
const modelCatalogEpochs = new Map<string, number>()
const modelCatalogInFlight = new Map<string, Promise<GeminiWebModelOption[]>>()
const MODEL_CATALOG_TTL_MS = 5 * 60_000

interface ActiveRun {
  controller: AbortController
  sessionId?: string
  cancel: () => void
}

const RPC_TIMEOUT_MS = 25_000
const UPLOAD_TIMEOUT_MS = 60_000
const STREAM_FIRST_OUTPUT_TIMEOUT_MS = 120_000
const STREAM_IDLE_TIMEOUT_MS = 45_000
const TURN_TIMEOUT_MS = 300_000
const BOOTSTRAP_TTL_MS = 5 * 60_000
// Probe at roughly 12, 24, 48 and 84 seconds, then back off for a slow, identified turn.
const FIRST_OUTPUT_PROBE_DELAYS_MS = [12_000, 12_000, 24_000, 36_000, 42_000, 45_000, 45_000]
const MAX_STALL_RECOVERY_CHECKS = 3

const accountPrefs = new Map<string, GeminiWebAccountPrefs>()
const accountSessionUuids = new Map<string, string>()
const activeRuns = new Map<string, ActiveRun>()

function getGeminiWebSessionHeaderId(accountId: string): string {
  let id = accountSessionUuids.get(accountId)
  if (!id) {
    id = randomUUID().toUpperCase()
    accountSessionUuids.set(accountId, id)
  }
  return id
}
const knownAccounts = new Set<string>()
const accountGenerations = new Map<string, number>()
const bootstrapEpochs = new Map<string, number>()
const bootstrapKeyEpochs = new Map<string, number>()
const bootstrapCache = new Map<string, { bootstrap: GeminiWebBootstrap; fetchedAt: number }>()
const sessionCursors = new Map<string, GeminiWebTurnCursor>()
// Revalidate only the exact cursor used by a failed POST. A newer history/stream cursor wins.
const cursorsToRefresh = new WeakSet<GeminiWebTurnCursor>()
const sessionCursorTimestamps = new Map<string, number>()
const cursorEpochs = new Map<string, number>()
const inFlightPrepare = new Map<string, Promise<PreparedGeminiWebSession | null>>()
const inFlightBootstrap = new Map<string, Promise<{ bootstrap: GeminiWebBootstrap; authUser: string }>>()
type SharedConversationEntry = {
  promise: Promise<GeminiWebConversationTranscript>
  controller: AbortController
  subscribers: number
}
const inFlightConversation = new Map<string, SharedConversationEntry>()
let reqIdCounter = Math.floor(100000 + Math.random() * 800000)

function getAccountGeneration(accountId: string): number {
  return accountGenerations.get(accountId) ?? 0
}

function getBootstrapEpoch(accountId: string): number {
  return bootstrapEpochs.get(accountId) ?? 0
}

function bumpBootstrapEpoch(accountId: string): number {
  const next = getBootstrapEpoch(accountId) + 1
  bootstrapEpochs.set(accountId, next)
  return next
}

function bumpBootstrapKeyEpoch(key: string): number {
  const next = (bootstrapKeyEpochs.get(key) ?? 0) + 1
  bootstrapKeyEpochs.set(key, next)
  return next
}

function bumpCursorEpoch(key: string): number {
  const next = (cursorEpochs.get(key) ?? 0) + 1
  cursorEpochs.set(key, next)
  return next
}

function setSessionCursor(
  accountId: string,
  conversationId: string,
  cursor: GeminiWebTurnCursor,
  opts: {
    expectedGeneration: number
    expectedEpoch?: number
    fromHistory?: boolean
    allowCandidateBackfill?: boolean
    transcriptResponseIds?: string[]
    incomingTimestampMs?: number
  }
): boolean {
  if (getAccountGeneration(accountId) !== opts.expectedGeneration) return false
  const normalizedTarget = normalizeGeminiWebConversationId(conversationId)
  const normalizedCursorCid = cursor.conversationId ? normalizeGeminiWebConversationId(cursor.conversationId) : ''
  if (!normalizedCursorCid || normalizedCursorCid !== normalizedTarget) {
    // Never store a cursor belonging to a different conversation under this session's key.
    return false
  }
  const safeResponseId = isRealGeminiWebResponseId(cursor.responseId) ? cursor.responseId : ''
  const safeCandidateId = isRealGeminiWebCandidateId(cursor.candidateId) ? cursor.candidateId : ''
  if (!safeResponseId) {
    // Strictly distinguish c_, r_, and rc_; never cache a cursor without a valid r_ responseId.
    return false
  }
  const normalizedCursor: GeminiWebTurnCursor = {
    conversationId: normalizedTarget,
    responseId: safeResponseId,
    candidateId: safeCandidateId
  }
  const key = cursorKey(accountId, normalizedTarget)
  const existing = sessionCursors.get(key)
  if (opts.expectedEpoch !== undefined && (cursorEpochs.get(key) ?? 0) !== opts.expectedEpoch) {
    const canBackfillSameTurnCandidate = Boolean(
      opts.allowCandidateBackfill &&
      existing &&
      existing.conversationId === normalizedTarget &&
      existing.responseId === normalizedCursor.responseId &&
      !isRealGeminiWebCandidateId(existing.candidateId) &&
      isRealGeminiWebCandidateId(normalizedCursor.candidateId)
    )
    if (!canBackfillSameTurnCandidate) return false
  }
  if (
    existing &&
    existing.conversationId === normalizedCursor.conversationId &&
    existing.responseId === normalizedCursor.responseId &&
    existing.candidateId === normalizedCursor.candidateId
  ) {
    if (opts.incomingTimestampMs && opts.incomingTimestampMs > (sessionCursorTimestamps.get(key) ?? 0)) {
      sessionCursorTimestamps.set(key, opts.incomingTimestampMs)
    }
    // Idempotent same-value write: never bump epoch or invalidate an active turn.
    return true
  }
  if (opts.fromHistory && existing && existing.responseId) {
    const existingHasCandidate = isRealGeminiWebCandidateId(existing.candidateId)
    const incomingHasCandidate = isRealGeminiWebCandidateId(normalizedCursor.candidateId)
    if (!incomingHasCandidate && existingHasCandidate) {
      // Incomplete history turns are display-only and must never preempt a confirmed complete cursor.
      return false
    }
    if (normalizedCursor.responseId === existing.responseId) {
      const canUpgradeCandidate = incomingHasCandidate && !existingHasCandidate
      if (!canUpgradeCandidate) return false
    } else {
      const order = opts.transcriptResponseIds ?? []
      const existingIdx = order.indexOf(existing.responseId)
      const incomingIdx = order.indexOf(normalizedCursor.responseId)
      const existingTs = sessionCursorTimestamps.get(key)
      if (existingIdx >= 0) {
        if (incomingIdx <= existingIdx) return false
      } else if (existingTs && opts.incomingTimestampMs) {
        if (opts.incomingTimestampMs <= existingTs) return false
      } else {
        // Cannot prove incoming history snapshot is newer than the confirmed cursor.
        return false
      }
    }
  }
  sessionCursors.set(key, normalizedCursor)
  if (opts.incomingTimestampMs && opts.incomingTimestampMs > 0) {
    sessionCursorTimestamps.set(key, opts.incomingTimestampMs)
  } else {
    sessionCursorTimestamps.delete(key)
  }
  bumpCursorEpoch(key)
  return true
}

function invalidateSessionCursorIfCurrent(
  accountId: string,
  conversationId: string,
  expectedGeneration: number,
  expectedEpoch: number
): boolean {
  if (getAccountGeneration(accountId) !== expectedGeneration) return false
  const key = cursorKey(accountId, conversationId)
  if ((cursorEpochs.get(key) ?? 0) !== expectedEpoch) return false
  sessionCursors.delete(key)
  sessionCursorTimestamps.delete(key)
  bumpCursorEpoch(key)
  return true
}

// Reserved origin cookie stores the verified Google multi-account index inside
// the account's partition so it survives restarts and follows sign-out cleanup.
export const GEMINI_WEB_AUTH_USER_HOST = 'gemini-web.botark.invalid'
const AUTH_USER_COOKIE_URL = `https://${GEMINI_WEB_AUTH_USER_HOST}/`
const AUTH_USER_COOKIE_NAME = 'botark-gemini-web-authuser'
const AUTH_USER_COOKIE_LIFETIME_SECONDS = 400 * 86400

let serverClockOffsetMs = 0

function observeServerClock(headers: Headers): void {
  const rawDate = headers.get('date')
  if (!rawDate) return
  const serverMs = Date.parse(rawDate)
  if (!Number.isFinite(serverMs)) return
  const offset = serverMs - Date.now()
  if (Math.abs(offset) <= 24 * 3600 * 1000) serverClockOffsetMs = offset
}

export function getGeminiWebServerClockOffsetMs(): number {
  return serverClockOffsetMs
}

export async function getGeminiWebAuthUser(accountId: string): Promise<string | undefined> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const cookies = await ses.cookies.get({ url: AUTH_USER_COOKIE_URL, name: AUTH_USER_COOKIE_NAME })
  return parseGoogleAuthUser(cookies.find((cookie) => cookie.name === AUTH_USER_COOKIE_NAME)?.value)
}

async function setGeminiWebAuthUser(accountId: string, authUser: string): Promise<void> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  await ses.cookies.set({
    url: AUTH_USER_COOKIE_URL,
    name: AUTH_USER_COOKIE_NAME,
    value: authUser,
    secure: true,
    httpOnly: true,
    sameSite: 'strict',
    expirationDate: Math.floor(Date.now() / 1000) + AUTH_USER_COOKIE_LIFETIME_SECONDS
  })
}

export function getGeminiWebAccountPrefs(accountId: string): GeminiWebAccountPrefs {
  return accountPrefs.get(accountId) ?? {}
}

export function setGeminiWebAccountPrefs(accountId: string, patch: Partial<GeminiWebAccountPrefs>): GeminiWebAccountPrefs {
  const next: GeminiWebAccountPrefs = {
    ...getGeminiWebAccountPrefs(accountId),
    ...patch,
    ...(patch.gemId !== undefined && !patch.gemId ? { gemId: undefined, gemName: undefined } : {}),
    ...(patch.modelId !== undefined && !patch.modelId ? { modelId: undefined, modelLabel: undefined } : {})
  }
  accountPrefs.set(accountId, next)
  return next
}

function getModelCatalogEpoch(accountId: string): number {
  return modelCatalogEpochs.get(accountId) ?? 0
}

function bumpModelCatalogEpoch(accountId: string): number {
  const next = getModelCatalogEpoch(accountId) + 1
  modelCatalogEpochs.set(accountId, next)
  return next
}

function getCachedGeminiWebCapacityTail(accountId: string): string | number | undefined {
  const cached = accountCapacityCache.get(accountId)
  if (!cached || cached.generation !== getAccountGeneration(accountId)) return undefined
  if (Date.now() - cached.fetchedAt >= MODEL_CATALOG_TTL_MS) {
    accountCapacityCache.delete(accountId)
    return undefined
  }
  return cached.capacityTail
}

async function resolveWebDefaultCapacityTail(
  accountId: string,
  signal: AbortSignal
): Promise<string | number | undefined> {
  const cached = getCachedGeminiWebCapacityTail(accountId)
  if (cached !== undefined) return cached
  const pending = modelCatalogInFlight.get(accountId)
    ?? (accountCapacityNeedsRefresh.has(accountId) ? fetchGeminiWebModels(accountId) : undefined)
  if (!pending) return undefined
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
    )
  })
  return getCachedGeminiWebCapacityTail(accountId)
}

export async function resolveDefaultGeminiWebModelId(accountId: string): Promise<string | undefined> {
  const existing = getGeminiWebAccountPrefs(accountId).modelId
  if (existing) return existing
  const generation = getAccountGeneration(accountId)
  const models = await fetchGeminiWebModels(accountId).catch(() => [])
  if (getAccountGeneration(accountId) !== generation) return undefined
  const latest = getGeminiWebAccountPrefs(accountId).modelId
  if (latest) return latest
  const first = models[0]
  if (!first) return undefined
  setGeminiWebAccountPrefs(accountId, { modelId: first.id, modelLabel: first.label })
  return first.id
}

export async function fetchGeminiWebModels(
  accountId: string,
  opts?: { forceRefresh?: boolean }
): Promise<GeminiWebModelOption[]> {
  const generation = getAccountGeneration(accountId)
  const cached = modelCatalogCache.get(accountId)
  if (!opts?.forceRefresh && cached && cached.generation === generation && Date.now() - cached.fetchedAt < MODEL_CATALOG_TTL_MS) {
    return cached.models
  }
  const inFlight = !opts?.forceRefresh ? modelCatalogInFlight.get(accountId) : undefined
  if (inFlight) return inFlight
  const requestEpoch = bumpModelCatalogEpoch(accountId)
  let taskBootstrapEpoch = getBootstrapEpoch(accountId)
  let task!: Promise<GeminiWebModelOption[]>
  task = (async (): Promise<GeminiWebModelOption[]> => {
    try {
      const raw = await callGeminiWebRpc(accountId, {
        rpcId: GEMINI_WEB_RPC_IDS.GET_USER_STATUS,
        payload: [],
        onAuthRetry: () => {
          if (
            getAccountGeneration(accountId) !== generation ||
            getModelCatalogEpoch(accountId) !== requestEpoch ||
            getBootstrapEpoch(accountId) !== taskBootstrapEpoch
          ) {
            return false
          }
          // Preserve this task's dedup entry across its own 401/403 retry while still
          // advancing bootstrapEpoch so other pre-retry bootstrap caches are cleared.
          return true
        },
        afterAuthRetry: () => {
          if (
            getAccountGeneration(accountId) === generation &&
            getModelCatalogEpoch(accountId) === requestEpoch
          ) {
            taskBootstrapEpoch = getBootstrapEpoch(accountId)
            modelCatalogInFlight.set(accountId, task)
          }
        }
      })
      const models = parseGeminiWebModels(raw)
      const hasCapacity = hasGeminiWebCapacityInfo(raw)
      const capacityTail = extractGeminiWebCapacityTail(raw)
      if (
        getAccountGeneration(accountId) === generation &&
        getModelCatalogEpoch(accountId) === requestEpoch &&
        getBootstrapEpoch(accountId) === taskBootstrapEpoch
      ) {
        if (models.length > 0 || hasCapacity) {
          const now = Date.now()
          modelCatalogCache.set(accountId, { generation, models, fetchedAt: now })
          accountCapacityCache.set(accountId, { generation, capacityTail, fetchedAt: now })
          accountCapacityNeedsRefresh.delete(accountId)
        }
      }
      return models
    } catch (error) {
      if (error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403 || error.status === 429)) {
        throw error
      }
      const stillFresh = Boolean(
        cached &&
        cached.generation === generation &&
        Date.now() - cached.fetchedAt < MODEL_CATALOG_TTL_MS
      )
      return stillFresh ? cached!.models : []
    } finally {
      if (modelCatalogInFlight.get(accountId) === task) modelCatalogInFlight.delete(accountId)
    }
  })()
  modelCatalogInFlight.set(accountId, task)
  return task
}

export function listGeminiWebAccounts(): string[] {
  return [...knownAccounts]
}

export function clearGeminiWebAccountState(accountId: string): void {
  accountGenerations.set(accountId, getAccountGeneration(accountId) + 1)
  bumpBootstrapEpoch(accountId)
  bumpModelCatalogEpoch(accountId)
  cancelGeminiWebRun(accountId)
  accountPrefs.delete(accountId)
  accountSessionUuids.delete(accountId)
  modelCatalogCache.delete(accountId)
  accountCapacityCache.delete(accountId)
  accountCapacityNeedsRefresh.delete(accountId)
  modelCatalogInFlight.delete(accountId)
  knownAccounts.delete(accountId)
  for (const key of [...bootstrapCache.keys()]) {
    if (key.startsWith(`${accountId}:`)) bootstrapCache.delete(key)
  }
  for (const key of [...bootstrapKeyEpochs.keys()]) {
    if (key.startsWith(`${accountId}:`)) bootstrapKeyEpochs.delete(key)
  }
  for (const key of [...sessionCursors.keys()]) {
    if (key.startsWith(`${accountId}:`)) sessionCursors.delete(key)
  }
  for (const key of [...sessionCursorTimestamps.keys()]) {
    if (key.startsWith(`${accountId}:`)) sessionCursorTimestamps.delete(key)
  }
  for (const key of [...cursorEpochs.keys()]) {
    if (key.startsWith(`${accountId}:`)) cursorEpochs.delete(key)
  }
  for (const key of [...inFlightPrepare.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightPrepare.delete(key)
  }
  for (const key of [...inFlightBootstrap.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightBootstrap.delete(key)
  }
  for (const [handle, entry] of [...listPageHandles.entries()]) {
    if (entry.accountId === accountId) listPageHandles.delete(handle)
  }
  for (const key of [...inFlightConversation.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightConversation.delete(key)
  }
}

export function cancelGeminiWebRun(accountId: string): void {
  const run = activeRuns.get(accountId)
  if (!run) return
  activeRuns.delete(accountId)
  run.controller.abort()
  run.cancel()
}

export function cancelAllGeminiWebRuns(target: string): void {
  if (target === '*') {
    for (const id of [...activeRuns.keys()]) cancelGeminiWebRun(id)
  } else {
    cancelGeminiWebRun(target)
  }
}

function invalidateGeminiWebBootstrapInternal(accountId: string, preserveCatalogInFlight: boolean): void {
  bumpBootstrapEpoch(accountId)
  if (!preserveCatalogInFlight) bumpModelCatalogEpoch(accountId)
  if (accountCapacityCache.has(accountId)) accountCapacityNeedsRefresh.add(accountId)
  modelCatalogCache.delete(accountId)
  accountCapacityCache.delete(accountId)
  if (!preserveCatalogInFlight) modelCatalogInFlight.delete(accountId)
  for (const key of [...bootstrapCache.keys()]) {
    if (key.startsWith(`${accountId}:`)) bootstrapCache.delete(key)
  }
  for (const key of [...inFlightPrepare.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightPrepare.delete(key)
  }
  for (const key of [...inFlightBootstrap.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightBootstrap.delete(key)
  }
  for (const key of [...inFlightConversation.keys()]) {
    if (key.startsWith(`${accountId}:`)) inFlightConversation.delete(key)
  }
  for (const [handle, entry] of [...listPageHandles.entries()]) {
    if (entry.accountId === accountId) listPageHandles.delete(handle)
  }
}

export function invalidateGeminiWebBootstrap(accountId: string): void {
  invalidateGeminiWebBootstrapInternal(accountId, false)
}

export class GeminiWebRpcError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly redirectKind?: GeminiWebRedirectKind,
    readonly deliveryUnconfirmed?: boolean
  ) {
    super(message)
    this.name = 'GeminiWebRpcError'
  }
}

const MAX_BOOTSTRAP_REDIRECTS = 5

async function getPartitionCookies(accountId: string): Promise<Array<{ name: string; value: string }>> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const cookieGroups = await Promise.all(GEMINI_WEB_COOKIE_ORIGINS.map((origin) =>
    ses.cookies.get({ url: origin === GEMINI_WEB_ORIGIN ? GEMINI_WEB_APP_URL : origin }).catch(() => [])
  ))
  return mergeGeminiWebCookies(cookieGroups)
}

export async function listGeminiWebCookieNames(accountId: string): Promise<string[]> {
  const cookies = await getPartitionCookies(accountId)
  return cookies.map((c) => c.name)
}

interface PreparedGeminiWebSession {
  ses: Electron.Session
  userAgent: string
  authUser: string
  cookies: Array<{ name: string; value: string }>
}

async function prepareGeminiWebSession(accountId: string, authUser?: string): Promise<PreparedGeminiWebSession | null> {
  const gen = getAccountGeneration(accountId)
  const bootEpoch = getBootstrapEpoch(accountId)
  const requestedAuth = parseGoogleAuthUser(authUser) ?? 'default'
  const key = `${accountId}:${gen}:${bootEpoch}:${requestedAuth}`
  const existing = inFlightPrepare.get(key)
  if (existing) return existing

  const promise = (async (): Promise<PreparedGeminiWebSession | null> => {
    await applyProxyToPartition(accountId)
    const ses = electronSession.fromPartition(partitionForAccount(accountId))
    const userAgent = isGoogleFirefoxCompatMode(ses)
      ? buildGoogleFirefoxCompatUa()
      : cleanChromeUserAgentForGoogle(ses.getUserAgent())
    const cookies = await getPartitionCookies(accountId)
    if (!cookies.some((c) => c.value && isGoogleSigningCookie(c.name))) return null
    const selectedAuthUser = parseGoogleAuthUser(authUser) ?? await getGeminiWebAuthUser(accountId) ?? '0'
    return { ses, userAgent, authUser: selectedAuthUser, cookies }
  })().finally(() => {
    if (inFlightPrepare.get(key) === promise) inFlightPrepare.delete(key)
  })
  inFlightPrepare.set(key, promise)
  return promise
}

/**
 * `GET /app` is a browser document navigation authenticated by Google session cookies
 * (SID / __Secure-1PSID / host-only OSID). Sending XHR headers such as
 * `Authorization: SAPISIDHASH` or `X-Same-Domain` here makes Google validate the
 * signature instead of the session and return HTTP 401 on clock skew or cookie drift.
 */
export function buildGeminiWebNavigationHeaders(userAgent: string): Record<string, string> {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    Referer: `${GEMINI_WEB_ORIGIN}/`,
    'User-Agent': userAgent
  }
}

/** Same-origin `batchexecute` / `StreamGenerate` POSTs authenticate with cookies + `at` (`SNlM0e`). */
export function buildGeminiWebRpcHeaders(userAgent: string): Record<string, string> {
  return {
    Accept: '*/*',
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    'X-Same-Domain': '1',
    ...GEMINI_WEB_BATCH_EXTENSION_HEADERS,
    Origin: GEMINI_WEB_ORIGIN,
    Referer: `${GEMINI_WEB_ORIGIN}/`,
    'User-Agent': userAgent
  }
}

async function withDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function cacheKey(accountId: string, authUser: string, pathKey = 'app'): string {
  return `${accountId}:${authUser}:${pathKey}`
}

function responseHasSetCookie(headers: Headers): boolean {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie().length > 0
  return Boolean(headers.get('set-cookie'))
}

async function fetchBootstrapOnce(
  prepared: PreparedGeminiWebSession,
  startUrl: string,
  requestedAuthUser: string,
  signal: AbortSignal
): Promise<{ res: Response; html: string; finalUrl: string; redirectHops: number; redirectKind?: GeminiWebRedirectKind; cookiesRotated: boolean }> {
  let currentUrl = startUrl
  let previousUrl = `${GEMINI_WEB_ORIGIN}/`
  let cookiesRotated = false
  let redirectKind: GeminiWebRedirectKind | undefined
  for (let hop = 0; hop <= MAX_BOOTSTRAP_REDIRECTS; hop++) {
    const headers = buildGeminiWebNavigationHeaders(prepared.userAgent)
    if (hop > 0) {
      const nextOrigin = new URL(currentUrl).origin
      headers['Sec-Fetch-Site'] = nextOrigin === GEMINI_WEB_ORIGIN ? 'same-origin' : 'same-site'
      headers.Referer = previousUrl
    }
    const res = await prepared.ses.fetch(currentUrl, {
      method: 'GET',
      credentials: 'include',
      redirect: 'manual',
      headers,
      signal
    })
    observeServerClock(res.headers)
    if (responseHasSetCookie(res.headers)) cookiesRotated = true

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      void res.body?.cancel().catch(() => undefined)
      if (!location || hop === MAX_BOOTSTRAP_REDIRECTS) {
        throw new GeminiWebRpcError(401, 'Gemini Web redirected too many times during session verification', 'SIGN_IN_REDIRECT', redirectKind)
      }
      let nextUrl: string
      try {
        nextUrl = new URL(location, currentUrl).href
      } catch {
        throw new GeminiWebRpcError(502, 'Invalid Gemini Web bootstrap redirect')
      }
      const kind = classifyGeminiWebRedirectUrl(nextUrl)
      if (!kind) {
        throw new GeminiWebRpcError(502, 'Gemini Web redirected to a non-Google host')
      }
      redirectKind = kind
      if (kind === 'captcha') {
        throw new GeminiWebRpcError(429, 'Gemini Web triggered a Google security check (/sorry)', 'CAPTCHA_BLOCKED', kind)
      }
      if (kind === 'cookie-mismatch') {
        throw new GeminiWebRpcError(401, 'Google rejected the cookies for this domain (CookieMismatch)', 'COOKIE_MISMATCH', kind)
      }
      if (kind === 'account-chooser' || kind === 'google-signin') {
        throw new GeminiWebRpcError(401, 'Gemini Web session expired or not signed in', 'SIGN_IN_REDIRECT', kind)
      }
      // A non-existent secondary /u/N/ slot redirects back to /app (or /u/0/...); try the next index.
      if (requestedAuthUser !== '0' && kind === 'gemini-app') {
        const path = new URL(nextUrl).pathname
        if (!path.startsWith(`/u/${requestedAuthUser}/`) && path !== `/u/${requestedAuthUser}`) {
          throw new GeminiWebRpcError(401, `Google account index ${requestedAuthUser} is not active`, 'AUTH_USER_NOT_FOUND', kind)
        }
      }
      previousUrl = currentUrl
      currentUrl = nextUrl
      continue
    }

    const html = await res.text()
    signal.throwIfAborted()
    return { res, html, finalUrl: res.url || currentUrl, redirectHops: hop, redirectKind, cookiesRotated }
  }
  throw new GeminiWebRpcError(502, 'Gemini Web bootstrap failed')
}

export async function fetchGeminiWebBootstrap(
  accountId: string,
  opts?: {
    conversationId?: string
    authUser?: string
    gemId?: string
    forceRefresh?: boolean
    prepared?: PreparedGeminiWebSession
    signal?: AbortSignal
  }
): Promise<{ bootstrap: GeminiWebBootstrap; authUser: string; cacheHit?: boolean }> {
  opts?.signal?.throwIfAborted()
  const startGen = getAccountGeneration(accountId)
  const startBootEpoch = getBootstrapEpoch(accountId)
  const prepared = opts?.prepared ?? await withDeadline(
    prepareGeminiWebSession(accountId, opts?.authUser),
    opts?.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]) : AbortSignal.timeout(RPC_TIMEOUT_MS)
  )
  if (!prepared) {
    throw new GeminiWebRpcError(401, 'Not signed in to Gemini Web (missing SAPISID cookies)', 'CREDENTIALS_MISSING')
  }
  const pathKey = opts?.gemId ? `gem:${opts.gemId}` : opts?.conversationId ? `conv:${opts.conversationId}` : 'app'
  const key = cacheKey(accountId, prepared.authUser, pathKey)
  if (opts?.forceRefresh && !opts?.conversationId) {
    // Force-refreshing /app or a Gem isolates any older in-flight request for that exact key
    // without disturbing parallel conversation history refreshes.
    bumpBootstrapKeyEpoch(key)
    inFlightBootstrap.delete(key)
  }
  const startKeyEpoch = bootstrapKeyEpochs.get(key) ?? 0
  const cached = bootstrapCache.get(key)
  if (!opts?.forceRefresh && !opts?.conversationId && cached && Date.now() - cached.fetchedAt < BOOTSTRAP_TTL_MS && cached.bootstrap.atToken) {
    return { bootstrap: cached.bootstrap, authUser: prepared.authUser, cacheHit: true }
  }

  const canShare = !opts?.forceRefresh && !opts?.conversationId
  if (canShare) {
    const existing = inFlightBootstrap.get(key)
    if (existing) {
      const result = opts?.signal ? await withDeadline(existing, opts.signal) : await existing
      return { ...result, cacheHit: true }
    }
  }

  const runFetch = async (signal: AbortSignal): Promise<{ bootstrap: GeminiWebBootstrap; authUser: string }> => {
    const startUrl = geminiWebAppUrl(opts?.conversationId, prepared.authUser, opts?.gemId)
    let lastRedirectKind: GeminiWebRedirectKind | undefined
    let lastRedirectHops = 0
    let sawCookieRotation = false
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { res, html, finalUrl, redirectHops, redirectKind, cookiesRotated } = await fetchBootstrapOnce(
          prepared,
          startUrl,
          prepared.authUser,
          signal
        )
        lastRedirectKind = redirectKind
        lastRedirectHops = redirectHops
        sawCookieRotation ||= cookiesRotated
        if (!res.ok) {
          if (res.status === 429) throw new GeminiWebRpcError(429, 'Gemini Web rate limit reached (HTTP 429). Try again shortly.', 'RATE_LIMITED')
          if (res.status === 401 || res.status === 403) {
            throw new GeminiWebRpcError(res.status, `Gemini Web session rejected (HTTP ${res.status})`, 'UNAUTHORIZED')
          }
          throw new GeminiWebRpcError(res.status, `Gemini Web bootstrap HTTP ${res.status}`, res.status === 404 ? 'NOT_FOUND' : undefined)
        }
        const bootstrap = extractGeminiWebBootstrap(html, finalUrl)
        if (!bootstrap.signedIn) {
          if (/\/sorry\/|unusual traffic|异常流量/i.test(html)) {
            throw new GeminiWebRpcError(429, 'Gemini Web triggered a Google security check', 'CAPTCHA_BLOCKED', 'captcha')
          }
          // SetOSID / cookie rotation during bootstrap can land on a transient shell before the
          // newly issued host cookies are sent; retry once with the updated partition jar.
          if (attempt === 0 && sawCookieRotation) continue
          throw new GeminiWebRpcError(
            401,
            'Gemini Web session expired or not signed in',
            redirectKind === 'google-signin' || redirectKind === 'account-chooser' ? 'SIGN_IN_REDIRECT' : 'SESSION_EXPIRED',
            redirectKind
          )
        }
        bootstrap.authUser = prepared.authUser
        if (
          !opts?.conversationId &&
          getAccountGeneration(accountId) === startGen &&
          getBootstrapEpoch(accountId) === startBootEpoch &&
          (bootstrapKeyEpochs.get(key) ?? 0) === startKeyEpoch
        ) {
          bootstrapCache.set(key, { bootstrap, fetchedAt: Date.now() })
        }
        return { bootstrap, authUser: prepared.authUser }
      }
      throw new GeminiWebRpcError(401, 'Gemini Web session expired or not signed in', 'SESSION_EXPIRED', lastRedirectKind)
    } catch (error) {
      if (signal.aborted && !canShare) throw error
      if (error instanceof GeminiWebRpcError) {
        if (error.code === 'CAPTCHA_BLOCKED' || error.code === 'COOKIE_MISMATCH' || error.code === 'AUTH_USER_NOT_FOUND') {
          lastRedirectKind = error.redirectKind ?? lastRedirectKind
        }
        void logBootstrapFailureDiagnostic(accountId, error, prepared.authUser, lastRedirectKind, lastRedirectHops, sawCookieRotation)
        throw error
      }
      const msg = error instanceof Error && error.name === 'TimeoutError'
        ? 'Gemini Web bootstrap timed out'
        : error instanceof Error ? error.message : String(error)
      const wrapped = new GeminiWebRpcError(504, msg, 'NETWORK')
      void logBootstrapFailureDiagnostic(accountId, wrapped, prepared.authUser, lastRedirectKind, lastRedirectHops, sawCookieRotation)
      throw wrapped
    }
  }

  if (canShare) {
    const sharedDeadline = AbortSignal.timeout(RPC_TIMEOUT_MS)
    const promise = runFetch(sharedDeadline).finally(() => {
      if (inFlightBootstrap.get(key) === promise) inFlightBootstrap.delete(key)
    })
    inFlightBootstrap.set(key, promise)
    const result = opts?.signal ? await withDeadline(promise, opts.signal) : await promise
    return { ...result, cacheHit: false }
  }

  const deadline = AbortSignal.timeout(RPC_TIMEOUT_MS)
  const signal = opts?.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
  const result = await runFetch(signal)
  return { ...result, cacheHit: false }
}

async function logBootstrapFailureDiagnostic(
  accountId: string,
  error: GeminiWebRpcError,
  authUser: string,
  redirectKind: GeminiWebRedirectKind | undefined,
  redirectHops: number,
  cookiesRotated: boolean
): Promise<void> {
  try {
    const ses = electronSession.fromPartition(partitionForAccount(accountId))
    const [cookies, proxyMode] = await Promise.all([
      getPartitionCookies(accountId),
      getGeminiWebProxyModeForDiagnostics(accountId)
    ])
    const outcome: GeminiWebAuthOutcome = error.status === 429
      ? error.code === 'CAPTCHA_BLOCKED' ? 'captcha-blocked' : 'rate-limited'
      : error.code === 'COOKIE_MISMATCH' ? 'cookie-mismatch'
        : error.code === 'SIGN_IN_REDIRECT' ? 'sign-in-redirect'
          : error.code === 'SESSION_EXPIRED' ? 'session-expired'
            : error.status === 401 ? 'unauthorized'
              : error.status === 403 ? 'forbidden'
                : error.code === 'NETWORK' ? 'network' : 'error'
    logGeminiWebAuthDiagnostic({
      stage: 'bootstrap',
      outcome,
      endpoint: 'bootstrap',
      httpStatus: error.status,
      errorCode: error.code,
      redirectKind,
      redirectHops,
      authUser,
      cookiePresence: summarizeGeminiWebCookies(cookies),
      cookiesRotatedDuringBootstrap: cookiesRotated,
      clockSkewMs: serverClockOffsetMs,
      proxyMode,
      firefoxCompat: isGoogleFirefoxCompatMode(ses)
    })
  } catch {
    /* diagnostics must never break auth */
  }
}

async function callGeminiWebRpcPayloads(
  accountId: string,
  opts: {
    rpcId: string
    payload: unknown
    sourcePath?: string
    gemId?: string
    prepared?: PreparedGeminiWebSession
    bootstrapResult?: { bootstrap: GeminiWebBootstrap; authUser: string }
    signal?: AbortSignal
    retryOnAuth?: boolean
    onAuthRetry?: () => boolean
    afterAuthRetry?: () => void
  }
): Promise<unknown[]> {
  opts.signal?.throwIfAborted()
  const prepared = opts.prepared ?? await withDeadline(
    prepareGeminiWebSession(accountId),
    opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]) : AbortSignal.timeout(RPC_TIMEOUT_MS)
  )
  if (!prepared) throw new GeminiWebRpcError(401, 'Not signed in to Gemini Web', 'CREDENTIALS_MISSING')
  const { bootstrap, authUser } = opts.bootstrapResult ?? await fetchGeminiWebBootstrap(accountId, {
    gemId: opts.gemId,
    prepared,
    signal: opts.signal
  })

  const url = buildGeminiWebBatchexecuteUrl({
    rpcId: opts.rpcId,
    bootstrap,
    authUser,
    sourcePath: opts.sourcePath,
    requestId: (reqIdCounter += 1000)
  })
  const deadline = AbortSignal.timeout(RPC_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
  let res: Response
  try {
    res = await prepared.ses.fetch(url, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: buildGeminiWebRpcHeaders(prepared.userAgent),
      body: buildBatchexecuteBody([{ rpcId: opts.rpcId, payload: opts.payload }], bootstrap.atToken),
      signal
    })
  } catch (error) {
    if (opts.signal?.aborted) throw error
    const msg = error instanceof Error && error.name === 'TimeoutError'
      ? `Gemini Web ${opts.rpcId} timed out`
      : error instanceof Error ? error.message : String(error)
    throw new GeminiWebRpcError(504, msg, 'NETWORK')
  }
  observeServerClock(res.headers)
  const text = await res.text()
  signal.throwIfAborted()
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && opts.retryOnAuth !== false) {
      const preserveCatalogInFlight = opts.onAuthRetry?.() === true
      invalidateGeminiWebBootstrapInternal(accountId, preserveCatalogInFlight)
      if (preserveCatalogInFlight) opts.afterAuthRetry?.()
      return callGeminiWebRpcPayloads(accountId, { ...opts, bootstrapResult: undefined, retryOnAuth: false })
    }
    if (res.status === 429) throw new GeminiWebRpcError(429, 'Gemini Web rate limit reached (HTTP 429)', 'RATE_LIMITED')
    throw new GeminiWebRpcError(res.status, `Gemini Web RPC HTTP ${res.status}`)
  }

  const parser = new GeminiWebBatchexecuteParser()
  const events = [...parser.push(text), ...parser.finish()]
  const matched: unknown[] = []
  for (const event of events) {
    if (event.kind === 'error') {
      if ((event.code === 16 || event.code === 401 || event.code === 403) && opts.retryOnAuth !== false) {
        const preserveCatalogInFlight = opts.onAuthRetry?.() === true
        invalidateGeminiWebBootstrapInternal(accountId, preserveCatalogInFlight)
        if (preserveCatalogInFlight) opts.afterAuthRetry?.()
        return callGeminiWebRpcPayloads(accountId, { ...opts, bootstrapResult: undefined, retryOnAuth: false })
      }
      if (event.code < 0) {
        throw new GeminiWebRpcError(502, event.message, 'RPC_ERROR_SLOT')
      }
      const status = event.code === 16 || event.code === 401 ? 401 : event.code === 403 || event.code === 7 ? 403 : 502
      throw new GeminiWebRpcError(status, event.message)
    }
    if (event.kind === 'rpc' && event.rpcId === opts.rpcId) {
      matched.push(event.payload)
    }
  }
  return matched
}

async function callGeminiWebRpc(
  accountId: string,
  opts: {
    rpcId: string
    payload: unknown
    sourcePath?: string
    gemId?: string
    prepared?: PreparedGeminiWebSession
    bootstrapResult?: { bootstrap: GeminiWebBootstrap; authUser: string }
    signal?: AbortSignal
    retryOnAuth?: boolean
    onAuthRetry?: () => boolean
    afterAuthRetry?: () => void
  }
): Promise<unknown> {
  const matched = await callGeminiWebRpcPayloads(accountId, opts)
  return matched.length > 0 ? matched[0] : null
}

export type GeminiWebSessionProbe =
  | { signedIn: true; profile: GeminiWebUserProfile; bootstrap: GeminiWebBootstrap }
  | { signedIn: false; reason: 'no-cookies' | 'unauthorized' | 'network' | 'rate-limited'; message: string }

export async function probeGeminiWebSession(
  accountId: string,
  preferredAuthUser?: string,
  stage: GeminiWebAuthStage = 'auth-status'
): Promise<GeminiWebSessionProbe> {
  let cookies: Array<{ name: string; value: string }>
  try {
    cookies = await getPartitionCookies(accountId)
  } catch {
    logGeminiWebAuthDiagnostic({
      stage,
      outcome: 'network',
      cookiePresence: summarizeGeminiWebCookies([])
    })
    return { signedIn: false, reason: 'network', message: '无法读取 Gemini 网页版的 Google 会话。请重试。' }
  }
  const cookiePresence = summarizeGeminiWebCookies(cookies)
  const { hasSigningCookie: hasSigning, hasSessionCookie: hasSession } = cookiePresence
  const logProbeDiagnostic = async (
    outcome: GeminiWebAuthOutcome,
    extra: Partial<Parameters<typeof logGeminiWebAuthDiagnostic>[0]> = {}
  ) => {
    try {
      const ses = electronSession.fromPartition(partitionForAccount(accountId))
      const proxyMode = await getGeminiWebProxyModeForDiagnostics(accountId)
      logGeminiWebAuthDiagnostic({
        stage,
        outcome,
        endpoint: 'bootstrap',
        cookiePresence,
        clockSkewMs: serverClockOffsetMs,
        proxyMode,
        firefoxCompat: isGoogleFirefoxCompatMode(ses),
        ...extra
      })
    } catch {
      /* diagnostics must never break auth */
    }
  }

  if (!hasSigning) {
    await logProbeDiagnostic('no-cookies')
    return { signedIn: false, reason: 'no-cookies', message: '未找到 Google 登录 Cookie（SAPISID）。' }
  }
  let savedAuthUser: string | undefined
  try {
    savedAuthUser = await getGeminiWebAuthUser(accountId)
  } catch {
    savedAuthUser = undefined
  }

  const attemptedAuthUsers: string[] = []
  let lastError: GeminiWebRpcError | undefined
  for (const authUser of buildGoogleAuthUserCandidates(preferredAuthUser, savedAuthUser)) {
    attemptedAuthUsers.push(authUser)
    try {
      const { bootstrap } = await fetchGeminiWebBootstrap(accountId, { authUser, forceRefresh: true })
      if (authUser !== savedAuthUser) {
        try {
          await setGeminiWebAuthUser(accountId, authUser)
        } catch {
          await logProbeDiagnostic('network', { errorCode: 'AUTH_USER_SAVE_FAILED', authUser, attemptedAuthUsers })
          return { signedIn: false, reason: 'network', message: '无法保存 Gemini 网页版的 Google 账号索引。请重试。' }
        }
      }
      knownAccounts.add(accountId)
      await logProbeDiagnostic('ok', { httpStatus: 200, authUser, attemptedAuthUsers })
      return { signedIn: true, profile: bootstrap.profile, bootstrap }
    } catch (error) {
      // 404 on /u/N/app means that secondary Google account slot does not exist; keep probing.
      if (error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403 || error.status === 404)) {
        lastError = error
        invalidateGeminiWebBootstrap(accountId)
        continue
      }
      if (error instanceof GeminiWebRpcError && error.status === 429) {
        const captcha = error.code === 'CAPTCHA_BLOCKED'
        await logProbeDiagnostic(captcha ? 'captcha-blocked' : 'rate-limited', {
          httpStatus: 429,
          errorCode: error.code,
          authUser,
          attemptedAuthUsers
        })
        return {
          signedIn: false,
          reason: 'rate-limited',
          message: captcha
            ? 'Google 触发了人机验证或安全拦截（/sorry）。请检查账号代理 IP 是否被限流，或稍后再试。'
            : 'Gemini 网页版请求过于频繁（HTTP 429），请稍后再试。'
        }
      }
      await logProbeDiagnostic('network', {
        httpStatus: error instanceof GeminiWebRpcError ? error.status : undefined,
        errorCode: error instanceof GeminiWebRpcError ? error.code : 'FETCH_FAILED',
        authUser,
        attemptedAuthUsers
      })
      return { signedIn: false, reason: 'network', message: '无法连接 Gemini 网页版验证 Google 会话。请检查网络或账号代理后重试。' }
    }
  }

  const status = lastError?.status === 403 ? 403 : 401
  let message = `Gemini 网页版拒绝验证 Google 会话（HTTP ${status}）。`
  if (lastError?.code === 'COOKIE_MISMATCH') {
    message += ' Google 提示 Cookie 域名不匹配（CookieMismatch）：请在已登录的 gemini.google.com/app 页面打开开发者工具 Network 面板，复制发往 gemini.google.com 请求的完整 Cookie 标头或「Copy as cURL」。'
  } else if (status === 401 && hasSigning && !hasSession) {
    message += ' 当前缺少 SID / __Secure-1PSID 会话 Cookie：如果使用粘贴导入，请在浏览器开发者工具 Network 面板复制请求的 Cookie 标头或「Copy as cURL」（不要只复制 document.cookie）。'
  } else if (status === 401 && !cookiePresence.hasOsidCookie && !cookiePresence.hasAccountsCookie) {
    message += ' 当前缺少 gemini.google.com 的 OSID 会话 Cookie：请确认从 gemini.google.com/app 的请求复制完整 Cookie（不要只复制 google.com 域）。若从 Chrome 复制后很快失效，可在无痕窗口登录并复制后立即关闭该无痕窗口。'
  }
  await logProbeDiagnostic(
    lastError?.code === 'COOKIE_MISMATCH' ? 'cookie-mismatch'
      : lastError?.code === 'SIGN_IN_REDIRECT' ? 'sign-in-redirect'
        : status === 403 ? 'forbidden' : 'unauthorized',
    {
      httpStatus: status,
      errorCode: lastError?.code,
      redirectKind: lastError?.redirectKind,
      attemptedAuthUsers
    }
  )
  return { signedIn: false, reason: 'unauthorized', message }
}

export async function fetchGeminiWebProfile(accountId: string): Promise<GeminiWebUserProfile | null> {
  const { bootstrap } = await fetchGeminiWebBootstrap(accountId)
  return bootstrap.profile
}

export interface GeminiWebConversationPage {
  items: GeminiWebConversationSummary[]
  nextPageHandle?: string
  source: 'rpc' | 'bootstrap'
  hasMore: boolean
}

const listPageHandles = new Map<string, { accountId: string; generation: number; pageToken: string; createdAt: number }>()
const MAX_LIST_PAGE_HANDLES = 200

function storeListPageHandle(accountId: string, generation: number, pageToken: string): string {
  const handle = `gwpg_${randomUUID()}`
  listPageHandles.set(handle, { accountId, generation, pageToken, createdAt: Date.now() })
  while (listPageHandles.size > MAX_LIST_PAGE_HANDLES) {
    const oldest = listPageHandles.keys().next().value
    if (!oldest) break
    listPageHandles.delete(oldest)
  }
  return handle
}

function isGeminiWebAuthFailure(error: unknown): boolean {
  return error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403 || error.status === 429)
}

async function fetchGeminiWebConversationListRpc(
  accountId: string,
  pageSize: number,
  pageToken: string | undefined,
  pinned: boolean
): Promise<ReturnType<typeof parseGeminiWebConversations>> {
  const raw = await callGeminiWebRpc(accountId, {
    rpcId: GEMINI_WEB_RPC_IDS.LIST_CONVERSATIONS,
    payload: buildListConversationsPayload(pageSize, pageToken, pinned)
  })
  const parsed = parseGeminiWebConversations(raw)
  if (!pinned) return parsed
  return {
    conversations: parsed.conversations.map((item) => ({ ...item, pinned: true })),
    nextPageToken: parsed.nextPageToken
  }
}

async function fetchGeminiWebPinnedConversations(
  accountId: string,
  pageSize: number
): Promise<GeminiWebConversationSummary[]> {
  try {
    // Gemini Web keeps pinned chats on a separate MaZiqc category (`[1, null, 1]`).
    const parsed = await fetchGeminiWebConversationListRpc(accountId, Math.max(pageSize, 50), undefined, true)
    return parsed.conversations
  } catch (error) {
    if (isGeminiWebAuthFailure(error)) throw error
    return []
  }
}

export async function fetchGeminiWebConversationPage(
  accountId: string,
  pageSize = 30,
  pageHandle?: string
): Promise<GeminiWebConversationPage> {
  const generation = getAccountGeneration(accountId)
  let pageToken: string | undefined
  if (pageHandle) {
    const saved = listPageHandles.get(pageHandle)
    if (!saved || saved.accountId !== accountId || saved.generation !== generation) {
      throw new GeminiWebRpcError(409, 'Conversation page cursor expired; please refresh the list', 'STALE_PAGE_CURSOR')
    }
    pageToken = saved.pageToken
  }

  const pinnedItems = pageToken ? [] : await fetchGeminiWebPinnedConversations(accountId, pageSize)

  try {
    const parsed = await fetchGeminiWebConversationListRpc(accountId, pageSize, pageToken, false)
    if (parsed.conversations.length > 0 || pageToken || pinnedItems.length > 0) {
      const nextToken = parsed.nextPageToken && parsed.nextPageToken !== pageToken && parsed.conversations.length > 0
        ? parsed.nextPageToken
        : undefined
      const nextPageHandle = nextToken ? storeListPageHandle(accountId, generation, nextToken) : undefined
      return {
        items: mergeGeminiWebConversationLists(pinnedItems, parsed.conversations),
        nextPageHandle,
        source: 'rpc',
        hasMore: Boolean(nextPageHandle)
      }
    }
  } catch (error) {
    if (pageToken) throw error
    if (isGeminiWebAuthFailure(error)) throw error
    // Fall back to the conversation list embedded in /app bootstrap only for the first page.
  }

  const { bootstrap } = await fetchGeminiWebBootstrap(accountId, { forceRefresh: true })
  return {
    items: mergeGeminiWebConversationLists(pinnedItems, bootstrap.conversations),
    source: pinnedItems.length > 0 ? 'rpc' : 'bootstrap',
    hasMore: false
  }
}

export async function fetchGeminiWebConversations(
  accountId: string,
  pageSize = 30
): Promise<GeminiWebConversationSummary[]> {
  return (await fetchGeminiWebConversationPage(accountId, pageSize)).items
}

function cursorKey(accountId: string, conversationId: string): string {
  return `${accountId}:${conversationId}`
}

export function normalizeGeminiWebConversationId(conversationId: string): string {
  const trimmed = conversationId.trim()
  return trimmed.startsWith('c_') ? trimmed : `c_${trimmed}`
}

function getCachedAppBootstrap(
  accountId: string,
  authUser: string
): { bootstrap: GeminiWebBootstrap; authUser: string } | undefined {
  const key = cacheKey(accountId, authUser, 'app')
  const cached = bootstrapCache.get(key)
  if (!cached || Date.now() - cached.fetchedAt >= BOOTSTRAP_TTL_MS || !cached.bootstrap.atToken) {
    return undefined
  }
  return { bootstrap: cached.bootstrap, authUser }
}

export async function fetchGeminiWebConversation(
  accountId: string,
  conversationId: string,
  opts?: { prepared?: PreparedGeminiWebSession; signal?: AbortSignal; readOnly?: boolean }
): Promise<GeminiWebConversationTranscript> {
  opts?.signal?.throwIfAborted()
  const normalizedId = normalizeGeminiWebConversationId(conversationId)
  const key = cursorKey(accountId, normalizedId)
  const readOnly = Boolean(opts?.readOnly)
  const attachSharedCaller = (entry: SharedConversationEntry, callerSignal?: AbortSignal): Promise<GeminiWebConversationTranscript> => {
    entry.subscribers += 1
    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      entry.subscribers = Math.max(0, entry.subscribers - 1)
      if (entry.subscribers === 0 && inFlightConversation.get(key) === entry) {
        entry.controller.abort()
      }
    }
    const onAbort = () => detach()
    callerSignal?.addEventListener('abort', onAbort, { once: true })
    const awaited = callerSignal ? withDeadline(entry.promise, callerSignal) : entry.promise
    return awaited.finally(() => {
      callerSignal?.removeEventListener('abort', onAbort)
      detach()
    })
  }
  if (!readOnly) {
    const existing = inFlightConversation.get(key)
    if (existing) return attachSharedCaller(existing, opts?.signal)
  }
  const startGen = getAccountGeneration(accountId)
  const startEpoch = cursorEpochs.get(key) ?? 0
  const startedAtMs = Date.now()
  const run = async (innerSignal?: AbortSignal): Promise<GeminiWebConversationTranscript> => {
    const prepared = opts?.prepared ?? await prepareGeminiWebSession(accountId)
    if (!prepared) {
      throw new GeminiWebRpcError(401, 'Not signed in to Gemini Web (missing SAPISID cookies)', 'CREDENTIALS_MISSING')
    }
    const sourcePath = `${'/app'}/${normalizedId.replace(/^c_/, '')}`
    const cachedBoot = getCachedAppBootstrap(accountId, prepared.authUser)
    let bootstrapMessageCount = 0
    let rpcMessageCount = 0
    let transcript: GeminiWebConversationTranscript
    let historySource: 'rpc' | 'bootstrap' | 'bootstrap-fallback' = 'rpc'
    let partialHistory = false
    let rpcError: unknown

    const parseRpcPayloads = (payloads: unknown[]): GeminiWebConversationTranscript | undefined => {
      if (payloads.length === 0) return undefined
      const input = payloads.length === 1 ? payloads[0] : payloads.map((data) => ({ data }))
      return parseGeminiWebConversation(input, normalizedId)
    }

    if (readOnly || cachedBoot) {
      // Prefer hNvQHb directly when /app bootstrap is already warm (or during read-only stall recovery).
      let rpcTranscript: GeminiWebConversationTranscript | undefined
      try {
        const payloads = await callGeminiWebRpcPayloads(accountId, {
          rpcId: GEMINI_WEB_RPC_IDS.GET_CONVERSATION,
          payload: buildGetConversationPayload(normalizedId),
          sourcePath,
          prepared,
          bootstrapResult: cachedBoot,
          signal: innerSignal
        })
        rpcTranscript = parseRpcPayloads(payloads)
        rpcMessageCount = rpcTranscript?.messages.length ?? 0
      } catch (error) {
        if (error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403)) throw error
        if (innerSignal?.aborted) throw error
        rpcError = error
      }

      if (rpcTranscript && rpcTranscript.messages.length > 0) {
        transcript = rpcTranscript
        historySource = 'rpc'
      } else {
        const { bootstrap } = await fetchGeminiWebBootstrap(accountId, {
          conversationId: normalizedId,
          forceRefresh: true,
          prepared,
          signal: innerSignal
        })
        const bootTranscript = parseGeminiWebConversation(bootstrap.initData, normalizedId)
        bootstrapMessageCount = bootTranscript.messages.length
        if (rpcError && bootTranscript.messages.length === 0) {
          logGeminiWebHistoryDiagnostic({
            historySource: 'rpc',
            bootstrapMessageCount,
            rpcMessageCount,
            finalMessageCount: 0,
            partialHistory: false,
            elapsedMs: Date.now() - startedAtMs,
            ...(rpcError instanceof GeminiWebRpcError
              ? { httpStatus: rpcError.status, errorCode: rpcError.code || 'RPC_ERROR' }
              : { errorCode: 'HISTORY_ERROR' })
          })
          throw rpcError
        }
        transcript = bootTranscript
        if (rpcError || bootTranscript.messages.length > 0) {
          historySource = 'bootstrap-fallback'
          partialHistory = bootTranscript.messages.length > 0
        } else {
          historySource = 'bootstrap'
        }
      }
    } else {
      // Cold open: fetch /app/<id> once for both auth bootstrap and fallback snapshot,
      // then always fetch authoritative hNvQHb full history reusing that bootstrap.
      const bootRes = await fetchGeminiWebBootstrap(accountId, {
        conversationId: normalizedId,
        forceRefresh: true,
        prepared,
        signal: innerSignal
      })
      const bootTranscript = parseGeminiWebConversation(bootRes.bootstrap.initData, normalizedId)
      bootstrapMessageCount = bootTranscript.messages.length
      let rpcTranscript: GeminiWebConversationTranscript | undefined
      try {
        const payloads = await callGeminiWebRpcPayloads(accountId, {
          rpcId: GEMINI_WEB_RPC_IDS.GET_CONVERSATION,
          payload: buildGetConversationPayload(normalizedId),
          sourcePath,
          prepared,
          bootstrapResult: bootRes,
          signal: innerSignal
        })
        rpcTranscript = parseRpcPayloads(payloads)
        rpcMessageCount = rpcTranscript?.messages.length ?? 0
      } catch (error) {
        if (error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403)) throw error
        if (innerSignal?.aborted) throw error
        rpcError = error
      }

      if (rpcTranscript && rpcTranscript.messages.length > 0) {
        transcript = {
          ...rpcTranscript,
          lastTurn: rpcTranscript.lastTurn ?? bootTranscript.lastTurn
        }
        historySource = 'rpc'
      } else {
        if (rpcError && bootTranscript.messages.length === 0) {
          logGeminiWebHistoryDiagnostic({
            historySource: 'rpc',
            bootstrapMessageCount,
            rpcMessageCount,
            finalMessageCount: 0,
            partialHistory: false,
            elapsedMs: Date.now() - startedAtMs,
            ...(rpcError instanceof GeminiWebRpcError
              ? { httpStatus: rpcError.status, errorCode: rpcError.code || 'RPC_ERROR' }
              : { errorCode: 'HISTORY_ERROR' })
          })
          throw rpcError
        }
        transcript = bootTranscript
        if (rpcError || bootTranscript.messages.length > 0) {
          historySource = 'bootstrap-fallback'
          partialHistory = bootTranscript.messages.length > 0
        } else {
          historySource = 'bootstrap'
        }
      }
    }

    const enriched: GeminiWebConversationTranscript = {
      ...transcript,
      historySource,
      partialHistory,
      bootstrapMessageCount,
      rpcMessageCount
    }
    logGeminiWebHistoryDiagnostic({
      historySource,
      bootstrapMessageCount,
      rpcMessageCount,
      finalMessageCount: enriched.messages.length,
      partialHistory,
      elapsedMs: Date.now() - startedAtMs,
      ...(rpcError instanceof GeminiWebRpcError ? { httpStatus: rpcError.status, errorCode: rpcError.code } : {})
    })
    // Only authoritative non-partial RPC history may update the confirmed send cursor,
    // never downgrade a newer confirmed turn, and incomplete turns stay display-only during
    // active streaming or when a confirmed cursor already exists.
    if (
      !readOnly &&
      !enriched.partialHistory &&
      enriched.lastTurn &&
      isRealGeminiWebResponseId(enriched.lastTurn.responseId) &&
      enriched.historySource === 'rpc'
    ) {
      const safeCandId = isRealGeminiWebCandidateId(enriched.lastTurn.candidateId) ? enriched.lastTurn.candidateId : ''
      const activeRun = activeRuns.get(accountId)
      const isActiveForSession = Boolean(
        activeRun?.sessionId &&
        normalizeGeminiWebConversationId(activeRun.sessionId) === normalizedId
      )
      const hasExistingCursor = sessionCursors.has(cursorKey(accountId, normalizedId))
      const shouldWriteCursor = Boolean(safeCandId) || (!isActiveForSession && !hasExistingCursor)
      if (shouldWriteCursor) {
        const transcriptResponseIds = enriched.messages
          .filter((m) => m.role === 'user' && isRealGeminiWebResponseId(m.id))
          .map((m) => m.id)
        setSessionCursor(
          accountId,
          normalizedId,
          {
            conversationId: enriched.lastTurn.conversationId,
            responseId: enriched.lastTurn.responseId,
            candidateId: safeCandId
          },
          {
            expectedGeneration: startGen,
            expectedEpoch: startEpoch,
            fromHistory: true,
            transcriptResponseIds,
            incomingTimestampMs: enriched.lastTurnTimestampMs
          }
        )
      }
    }
    return enriched
  }
  if (readOnly) {
    const promise = run(opts?.signal)
    return opts?.signal ? withDeadline(promise, opts.signal) : promise
  }
  const controller = new AbortController()
  const entry: SharedConversationEntry = {
    promise: undefined as unknown as Promise<GeminiWebConversationTranscript>,
    controller,
    subscribers: 0
  }
  entry.promise = run(controller.signal).finally(() => {
    if (inFlightConversation.get(key) === entry) inFlightConversation.delete(key)
  })
  inFlightConversation.set(key, entry)
  return attachSharedCaller(entry, opts?.signal)
}

export async function preloadGeminiWebSession(
  accountId: string,
  opts?: { conversationId?: string; gemId?: string }
): Promise<{ ready: boolean; bootstrapWarmed: boolean; cursorWarmed: boolean }> {
  const startGen = getAccountGeneration(accountId)
  const startBootEpoch = getBootstrapEpoch(accountId)
  const prepared = await prepareGeminiWebSession(accountId).catch(() => null)
  if (!prepared || getAccountGeneration(accountId) !== startGen || getBootstrapEpoch(accountId) !== startBootEpoch) {
    return { ready: false, bootstrapWarmed: false, cursorWarmed: false }
  }
  const prefs = getGeminiWebAccountPrefs(accountId)
  const gemId = opts?.gemId ?? prefs.gemId
  const normalizedId = opts?.conversationId?.trim()
    ? normalizeGeminiWebConversationId(opts.conversationId)
    : ''
  const needCursor = Boolean(normalizedId && !sessionCursors.has(cursorKey(accountId, normalizedId)))
  const [bootOk, cursorOk] = await Promise.all([
    fetchGeminiWebBootstrap(accountId, { gemId, prepared }).then(() => true, () => false),
    needCursor
      ? fetchGeminiWebConversation(accountId, normalizedId, { prepared }).then(() => true, () => false)
      : Promise.resolve(false)
  ])
  if (getAccountGeneration(accountId) !== startGen || getBootstrapEpoch(accountId) !== startBootEpoch) {
    return { ready: false, bootstrapWarmed: false, cursorWarmed: false }
  }
  return { ready: true, bootstrapWarmed: bootOk, cursorWarmed: cursorOk }
}

export async function renameGeminiWebConversation(
  accountId: string,
  conversationId: string,
  title: string
): Promise<void> {
  const normalizedId = normalizeGeminiWebConversationId(conversationId)
  await callGeminiWebRpc(accountId, {
    rpcId: GEMINI_WEB_RPC_IDS.RENAME_CONVERSATION,
    payload: buildRenameConversationPayload(normalizedId, title)
  })
}

export async function pinGeminiWebConversation(
  accountId: string,
  conversationId: string,
  pinned: boolean,
  title?: string
): Promise<void> {
  const normalizedId = normalizeGeminiWebConversationId(conversationId)
  await callGeminiWebRpc(accountId, {
    rpcId: GEMINI_WEB_RPC_IDS.RENAME_CONVERSATION,
    payload: buildPinConversationPayload(normalizedId, pinned, title)
  })
}

export async function deleteGeminiWebConversation(
  accountId: string,
  conversationId: string
): Promise<void> {
  const normalizedId = normalizeGeminiWebConversationId(conversationId)
  await callGeminiWebRpc(accountId, {
    rpcId: GEMINI_WEB_RPC_IDS.DELETE_CONVERSATION,
    payload: buildDeleteConversationPayload(normalizedId)
  })
  const delKey = cursorKey(accountId, normalizedId)
  sessionCursors.delete(delKey)
  sessionCursorTimestamps.delete(delKey)
  bumpCursorEpoch(delKey)
}

export const GEMINI_WEB_MAX_MEDIA_BYTES = 20 * 1024 * 1024
const MAX_MEDIA_REDIRECTS = 3

/**
 * Downloads an image/file from Google's media hosts through the account's
 * isolated partition so renderer CSP (`img-src 'self' data: blob:`) can render
 * it from a data/blob URL without exposing cookies.
 */
export async function fetchGeminiWebMedia(
  accountId: string,
  rawUrl: string,
  name?: string,
  maxBytes = GEMINI_WEB_MAX_MEDIA_BYTES
): Promise<{ dataBase64: string; mimeType: string; filename: string }> {
  if (!isAllowedGeminiWebMediaUrl(rawUrl)) {
    throw new GeminiWebRpcError(400, 'Unsupported Gemini Web media URL')
  }
  await applyProxyToPartition(accountId)
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const headers = {
    Accept: 'image/*, application/pdf, */*;q=0.8',
    Referer: `${GEMINI_WEB_ORIGIN}/`,
    'User-Agent': cleanChromeUserAgentForGoogle(ses.getUserAgent())
  }

  let currentUrl = rawUrl.trim()
  let res: Response | undefined
  const deadline = AbortSignal.timeout(RPC_TIMEOUT_MS)
  try {
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      res = await ses.fetch(currentUrl, {
        method: 'GET',
        credentials: 'include',
        redirect: 'manual',
        headers,
        signal: deadline
      })
      observeServerClock(res.headers)
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        void res.body?.cancel().catch(() => undefined)
        if (!location || hop === MAX_MEDIA_REDIRECTS) {
          throw new GeminiWebRpcError(502, 'Too many Gemini Web media redirects')
        }
        let nextUrl: string
        try {
          nextUrl = new URL(location, currentUrl).href
        } catch {
          throw new GeminiWebRpcError(400, 'Invalid Gemini Web media redirect')
        }
        if (!isAllowedGeminiWebMediaUrl(nextUrl)) {
          throw new GeminiWebRpcError(400, 'Gemini Web media redirected to a disallowed host')
        }
        currentUrl = nextUrl
        continue
      }
      break
    }
  } catch (error) {
    if (error instanceof GeminiWebRpcError) throw error
    const msg = error instanceof Error && error.name === 'TimeoutError'
      ? 'Gemini Web media download timed out'
      : error instanceof Error ? error.message : String(error)
    throw new GeminiWebRpcError(504, msg, 'NETWORK')
  }

  if (!res) throw new GeminiWebRpcError(502, 'Gemini Web media download failed')
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined)
    throw new GeminiWebRpcError(res.status, `Gemini Web media HTTP ${res.status}`)
  }
  const declaredLength = Number(res.headers.get('content-length') || 0)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    void res.body?.cancel().catch(() => undefined)
    throw new GeminiWebRpcError(413, 'Gemini Web media exceeds size limit')
  }
  if (!res.body) throw new GeminiWebRpcError(502, 'Gemini Web media returned an empty body')

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await withDeadline(reader.read(), deadline)
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        throw new GeminiWebRpcError(413, 'Gemini Web media exceeds size limit')
      }
      chunks.push(value)
    }
  } finally {
    try {
      void reader.cancel().catch(() => undefined)
    } finally {
      reader.releaseLock()
    }
  }

  const bytes = Buffer.concat(chunks, total)
  const lastSegment = new URL(currentUrl).pathname.split('/').pop() || ''
  let decodedSegment = lastSegment
  try {
    decodedSegment = decodeURIComponent(lastSegment)
  } catch {
    /* keep raw segment when percent-encoding is malformed */
  }
  const rawSegment = decodedSegment.replace(/[\\/]/g, '').slice(0, 120)
  const filename = (name?.trim().replace(/[\\/]/g, '').slice(0, 120)) || rawSegment || 'gemini-media'
  const headerMime = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const safeHeaderMime = headerMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(headerMime) ? headerMime : undefined
  const mimeType = inferMediaMime({ headerMime: safeHeaderMime, nameOrPath: filename, bytes })
  return { dataBase64: bytes.toString('base64'), mimeType, filename }
}

function throwIfGeminiWebUploadAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new GeminiWebRpcError(499, 'Gemini Web turn cancelled', 'ABORTED')
}

function geminiWebUploadAuthorization(cookies: ReadonlyArray<{ name: string; value: string }>): string {
  const nowSec = Math.floor((Date.now() + serverClockOffsetMs) / 1000)
  const header = buildGeminiWebSapisidHeader(cookies, nowSec)
  if (!header) throw new GeminiWebRpcError(401, '需要重新登录 Gemini 网页版', 'CREDENTIALS_MISSING')
  return header
}

function mapGeminiWebUploadHttpError(status: number): GeminiWebRpcError {
  const limitMb = GEMINI_WEB_MAX_IMAGE_BYTES / (1024 * 1024)
  if (status === 401 || status === 403) {
    return new GeminiWebRpcError(status, `Gemini 网页版拒绝了图片上传（HTTP ${status}），请重新登录`, 'UPLOAD_UNAUTHORIZED')
  }
  if (status === 413) {
    return new GeminiWebRpcError(413, `图片超过 Gemini 网页版 ${limitMb} MB 上传上限`, 'TOO_LARGE')
  }
  if (status === 415) {
    return new GeminiWebRpcError(415, 'Gemini 网页版目前仅支持发送图片附件（PNG、JPEG、WebP、GIF）', 'UNSUPPORTED_TYPE')
  }
  if (status === 429) {
    return new GeminiWebRpcError(429, 'Gemini 网页版图片上传过于频繁（HTTP 429），请稍后再试', 'RATE_LIMITED')
  }
  return new GeminiWebRpcError(status || 502, `Gemini 网页版图片上传失败（HTTP ${status}）`, 'UPLOAD_FAILED')
}

async function uploadOneGeminiWebImage(
  accountId: string,
  prepared: PreparedGeminiWebSession,
  item: { name: string; mimeType: GeminiWebSupportedImageMime },
  bytes: Uint8Array,
  signal: AbortSignal
): Promise<string> {
  const postUpload = async (url: string, command: 'start' | 'upload, finalize', body?: Uint8Array): Promise<Response> => {
    throwIfGeminiWebUploadAborted(signal)
    const cookies = command === 'start' && prepared.cookies.length > 0
      ? prepared.cookies
      : await getPartitionCookies(accountId)
    const authorization = geminiWebUploadAuthorization(cookies)
    const deadline = AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
    try {
      return await prepared.ses.fetch(url, {
        method: 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: buildGeminiWebUploadHeaders({
          userAgent: prepared.userAgent,
          authorization,
          command,
          mimeType: item.mimeType,
          contentLength: bytes.byteLength
        }),
        ...(body ? { body } : {}),
        signal: AbortSignal.any([signal, deadline])
      })
    } catch (error) {
      throwIfGeminiWebUploadAborted(signal)
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new GeminiWebRpcError(504, 'Gemini 网页版图片上传超时，请检查网络或账号代理后重试', 'NETWORK')
      }
      const msg = error instanceof Error ? error.message : String(error)
      throw new GeminiWebRpcError(504, `Gemini 网页版图片上传失败：${msg}`, 'NETWORK')
    }
  }

  const startRes = await postUpload(buildGeminiWebUploadStartUrl(prepared.authUser), 'start')
  observeServerClock(startRes.headers)
  if (!startRes.ok) {
    void startRes.body?.cancel().catch(() => undefined)
    if (startRes.status === 401 || startRes.status === 403) invalidateGeminiWebBootstrap(accountId)
    throw mapGeminiWebUploadHttpError(startRes.status)
  }
  const uploadStatus = startRes.headers.get('x-goog-upload-status')
  const uploadUrl = startRes.headers.get('x-goog-upload-url')
  void startRes.body?.cancel().catch(() => undefined)
  throwIfGeminiWebUploadAborted(signal)
  if ((uploadStatus && uploadStatus.trim().toLowerCase() !== 'active') || !uploadUrl) {
    throw new GeminiWebRpcError(502, 'Gemini 网页版图片上传未返回有效的文件引用', 'UPLOAD_PROTOCOL')
  }
  if (!isAllowedGeminiWebUploadUrl(uploadUrl)) {
    throw new GeminiWebRpcError(502, 'Gemini 网页版图片上传返回了不在允许列表中的上传地址', 'UPLOAD_HOST_BLOCKED')
  }

  const finalRes = await postUpload(uploadUrl, 'upload, finalize', bytes)
  observeServerClock(finalRes.headers)
  if (!finalRes.ok) {
    void finalRes.body?.cancel().catch(() => undefined)
    if (finalRes.status === 401 || finalRes.status === 403) invalidateGeminiWebBootstrap(accountId)
    throw mapGeminiWebUploadHttpError(finalRes.status)
  }
  let rawBody: string
  try {
    rawBody = await withDeadline(finalRes.text(), AbortSignal.any([signal, AbortSignal.timeout(RPC_TIMEOUT_MS)]))
  } catch (error) {
    throwIfGeminiWebUploadAborted(signal)
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new GeminiWebRpcError(504, 'Gemini 网页版图片上传超时，请检查网络或账号代理后重试', 'NETWORK')
    }
    const msg = error instanceof Error ? error.message : String(error)
    throw new GeminiWebRpcError(504, `Gemini 网页版图片上传失败：${msg}`, 'NETWORK')
  }
  throwIfGeminiWebUploadAborted(signal)
  const fileId = parseGeminiWebUploadResponse(rawBody, finalRes.headers.get('x-goog-upload-status'))
  if (!fileId) {
    throw new GeminiWebRpcError(502, 'Gemini 网页版图片上传未返回有效的文件引用', 'UPLOAD_PROTOCOL')
  }
  return fileId
}

/**
 * Uploads image attachments via Google's resumable `content-push.googleapis.com/upload/`
 * (`push-id: feeds/mcudyrk2a4khkz`, `x-tenant-id: bard-storage`) inside the account's partition
 * (`ses.fetch` + `SAPISIDHASH` signed for `https://gemini.google.com`).
 * Validates every attachment (including magic bytes) before sending any bytes.
 */
export async function uploadGeminiWebAttachments(
  accountId: string,
  attachments: ReadonlyArray<GeminiWebOutgoingAttachment>,
  opts?: { authUser?: string; signal?: AbortSignal }
): Promise<GeminiWebAttachmentRef[]> {
  const preflight = validateGeminiWebAttachments(attachments)
  if (!preflight.ok) {
    throw new GeminiWebRpcError(preflight.failure.status, preflight.failure.message, preflight.failure.code)
  }
  if (preflight.items.length === 0) return []
  const signal = opts?.signal ?? new AbortController().signal
  throwIfGeminiWebUploadAborted(signal)
  const prepared = await prepareGeminiWebSession(accountId, opts?.authUser)
  if (!prepared) throw new GeminiWebRpcError(401, '需要重新登录 Gemini 网页版', 'CREDENTIALS_MISSING')
  return uploadGeminiWebAttachmentsWithSession(accountId, prepared, preflight.items, signal)
}

async function uploadGeminiWebAttachmentsWithSession(
  accountId: string,
  prepared: PreparedGeminiWebSession,
  items: ReadonlyArray<{ name: string; mimeType: GeminiWebSupportedImageMime; size: number; dataBase64: string }>,
  signal: AbortSignal,
  onUploadStart?: () => void
): Promise<GeminiWebAttachmentRef[]> {
  const decoded: Array<{ item: { name: string; mimeType: GeminiWebSupportedImageMime }; bytes: Uint8Array }> = []
  for (const item of items) {
    throwIfGeminiWebUploadAborted(signal)
    const bytes = new Uint8Array(Buffer.from(item.dataBase64, 'base64'))
    const verified = validateGeminiWebAttachments([item], [bytes])
    if (!verified.ok) {
      throw new GeminiWebRpcError(verified.failure.status, verified.failure.message, verified.failure.code)
    }
    decoded.push({ item: verified.items[0]!, bytes })
  }
  if (decoded.length === 0) return []
  onUploadStart?.()
  const refs: GeminiWebAttachmentRef[] = []
  for (const { item, bytes } of decoded) {
    const fileId = await uploadOneGeminiWebImage(accountId, prepared, item, bytes, signal)
    refs.push({ fileId, name: item.name, mimeType: item.mimeType })
  }
  return refs
}

export interface SendGeminiWebMessageParams {
  accountId: string
  conversationId: string
  sessionId?: string
  text: string
  attachments?: ReadonlyArray<GeminiWebOutgoingAttachment>
  clientMessageId?: string
  gemId?: string
  modelId?: string
  onEvent: (event: GeminiWebTurnEvent) => void
}

/**
 * Starts a `StreamGenerate` turn and streams chunks via `onEvent`.
 * Resolves once the HTTP stream has been accepted (or rejects pre-acceptance on
 * HTTP errors); turn completion arrives as `{ type: 'stream', done: true }`.
 */
export async function sendAndStreamGeminiWebMessage(
  params: SendGeminiWebMessageParams
): Promise<{ sessionId: string; messageId: string }> {
  const { accountId, conversationId, text } = params
  const attachments = params.attachments ?? []
  if (!text.trim() && attachments.length === 0) throw new GeminiWebRpcError(400, 'Gemini 网页版消息内容不能为空')
  const preflight = validateGeminiWebAttachments(attachments)
  if (!preflight.ok) {
    throw new GeminiWebRpcError(preflight.failure.status, preflight.failure.message, preflight.failure.code)
  }
  const messageId = params.clientMessageId || randomUUID()
  if (activeRuns.has(accountId)) {
    throw new GeminiWebRpcError(409, 'Gemini 网页版上一轮仍未结束，请等待完成或先停止后再发送。', 'ACCOUNT_BUSY')
  }

  const controller = new AbortController()
  const sessionId = params.sessionId?.trim() ? normalizeGeminiWebConversationId(params.sessionId) : ''

  let runFinished = false
  let postedCursor: GeminiWebTurnCursor | undefined
  const emitTerminal = (event: Extract<GeminiWebTurnEvent, { type: 'stream' }>): boolean => {
    if (runFinished) return false
    runFinished = true
    if (postedCursor && event.error && event.error.status >= 500) cursorsToRefresh.add(postedCursor)
    if (activeRuns.get(accountId) === run) activeRuns.delete(accountId)
    params.onEvent(event)
    return true
  }

  const run: ActiveRun = {
    controller,
    sessionId: sessionId || undefined,
    cancel: () => {
      emitTerminal({
        type: 'stream', accountId, conversationId, sessionId: run.sessionId, messageId,
        text: '', done: true, error: { status: 499, code: 'ABORTED', message: 'Gemini Web turn cancelled' }
      })
    }
  }
  activeRuns.set(accountId, run)
  const ownsRun = () => activeRuns.get(accountId) === run && !controller.signal.aborted && !runFinished
  const onEvent: SendGeminiWebMessageParams['onEvent'] = (event) => {
    if (ownsRun()) params.onEvent(event)
  }

  const prefs = getGeminiWebAccountPrefs(accountId)
  const gemId = params.gemId ?? prefs.gemId
  // Freeze the chosen model before the first await so mid-flight UI switches cannot alter this turn.
  const frozenModelId = params.modelId ?? prefs.modelId

  const runGeneration = getAccountGeneration(accountId)
  const startedAtMs = Date.now()
  const timings: GeminiWebStreamTimings = {}

  try {
    const prepareStart = Date.now()
    const prepared = await withDeadline(
      prepareGeminiWebSession(accountId),
      AbortSignal.any([controller.signal, AbortSignal.timeout(RPC_TIMEOUT_MS)])
    )
    timings.prepareMs = Date.now() - prepareStart
    if (!prepared) throw new GeminiWebRpcError(401, 'Not signed in to Gemini Web', 'CREDENTIALS_MISSING')
    controller.signal.throwIfAborted()

    let cursor: GeminiWebTurnCursor | undefined = sessionId ? sessionCursors.get(cursorKey(accountId, sessionId)) : undefined
    if (cursor && !isRealGeminiWebResponseId(cursor.responseId)) {
      cursor = undefined
    }
    const revalidate = Boolean(cursor && cursorsToRefresh.has(cursor))
    timings.cursorCacheHit = Boolean(sessionId && cursor && !revalidate)

    let bootstrapEpochAtFetch = getBootstrapEpoch(accountId)
    let bootstrapResult: { bootstrap: GeminiWebBootstrap; authUser: string; cacheHit?: boolean }
    if (sessionId && (!cursor || revalidate)) {
      const cursorStart = Date.now()
      const bootStart = Date.now()
      const cursorPromise = fetchGeminiWebConversation(accountId, sessionId, {
        prepared,
        signal: controller.signal
      }).then((history) => {
        timings.cursorMs = Date.now() - cursorStart
        return history
      })
      const bootPromise = fetchGeminiWebBootstrap(accountId, {
        gemId,
        forceRefresh: revalidate,
        prepared,
        signal: controller.signal
      }).then((res) => {
        timings.bootstrapMs = Date.now() - bootStart
        return res
      })
      const [history, boot] = await Promise.all([cursorPromise, bootPromise])
      if (cursor && history.historySource === 'rpc' && !history.partialHistory) cursorsToRefresh.delete(cursor)
      const cachedAfterFetch = sessionCursors.get(cursorKey(accountId, sessionId))
      const rawCandidateCursor = cachedAfterFetch ?? (history.partialHistory ? undefined : history.lastTurn)
      const normalizedTarget = normalizeGeminiWebConversationId(sessionId)
      cursor = rawCandidateCursor &&
        normalizeGeminiWebConversationId(rawCandidateCursor.conversationId) === normalizedTarget &&
        isRealGeminiWebResponseId(rawCandidateCursor.responseId)
        ? {
            conversationId: normalizedTarget,
            responseId: rawCandidateCursor.responseId,
            candidateId: isRealGeminiWebCandidateId(rawCandidateCursor.candidateId) ? rawCandidateCursor.candidateId : ''
          }
        : undefined
      bootstrapResult = boot
    } else {
      timings.cursorMs = 0
      const bootStart = Date.now()
      bootstrapResult = await fetchGeminiWebBootstrap(accountId, {
        gemId,
        prepared,
        signal: controller.signal
      })
      timings.bootstrapMs = Date.now() - bootStart
    }
    controller.signal.throwIfAborted()
    const baseCursorEpoch = sessionId ? (cursorEpochs.get(cursorKey(accountId, sessionId)) ?? 0) : undefined
    timings.bootstrapCacheHit = Boolean(bootstrapResult.cacheHit)

    const uploadStart = Date.now()
    const uploadedAttachments = preflight.items.length > 0
      ? await uploadGeminiWebAttachmentsWithSession(accountId, prepared, preflight.items, controller.signal, () => {
        onEvent({
          type: 'activity',
          accountId,
          messageId,
          activityCode: 'uploading',
          activityText: null,
          busy: true
        })
      })
      : []
    timings.uploadMs = preflight.items.length > 0 ? Date.now() - uploadStart : 0
    if (uploadedAttachments.length > 0) {
      timings.attachmentCount = uploadedAttachments.length
      timings.uploadTokenKind = classifyGeminiWebUploadTokenKind(uploadedAttachments[0]!.fileId)
    }

    const clientTurnId = randomUUID().toUpperCase()
    const requestedModelId = frozenModelId
    let selectedModel: GeminiWebModelOption | undefined
    if (requestedModelId) {
      const models = await fetchGeminiWebModels(accountId)
      selectedModel = models.find((m) => m.id === requestedModelId)
      if (!selectedModel) {
        throw new GeminiWebRpcError(
          400,
          '所选 Gemini 模型当前不可用，请重新选择。',
          'MODEL_UNAVAILABLE'
        )
      }
      timings.requestedModelId = selectedModel.id
      timings.requestedModel = selectedModel.label
      if (selectedModel.capacityTail !== undefined) timings.modelCapacity = String(selectedModel.capacityTail)
      if (typeof selectedModel.modelNumber === 'number') timings.modelNumber = selectedModel.modelNumber
    }
    const effectiveCapacityTail = selectedModel?.capacityTail
      ?? await resolveWebDefaultCapacityTail(accountId, controller.signal)
    if (effectiveCapacityTail !== undefined && timings.modelCapacity === undefined) {
      timings.modelCapacity = String(effectiveCapacityTail)
    }
    if (getBootstrapEpoch(accountId) !== bootstrapEpochAtFetch) {
      // History or model RPC refreshed auth/bootstrap mid-flight; re-read before POST so
      // URL (f.sid, bl, authUser) and body (at, language) match while reusing uploadedAttachments.
      controller.signal.throwIfAborted()
      bootstrapResult = await fetchGeminiWebBootstrap(accountId, {
        gemId,
        prepared,
        signal: controller.signal
      })
      bootstrapEpochAtFetch = getBootstrapEpoch(accountId)
      timings.bootstrapCacheHit = Boolean(bootstrapResult.cacheHit)
    }
    controller.signal.throwIfAborted()
    const { bootstrap, authUser } = bootstrapResult
    const modelHeaders = buildGeminiWebModelHeaders(selectedModel, {
      sessionId: getGeminiWebSessionHeaderId(accountId)
    })
    const url = buildGeminiWebStreamGenerateUrl({
      bootstrap,
      authUser,
      requestId: (reqIdCounter += 1000)
    })
    const safeResponseId = cursor && isRealGeminiWebResponseId(cursor.responseId) ? cursor.responseId : ''
    const safeCandidateId = safeResponseId && cursor && isRealGeminiWebCandidateId(cursor.candidateId) ? cursor.candidateId : ''
    const safeCursor = cursor && sessionId &&
      safeResponseId &&
      normalizeGeminiWebConversationId(cursor.conversationId) === normalizeGeminiWebConversationId(sessionId)
      ? {
          conversationId: normalizeGeminiWebConversationId(cursor.conversationId),
          responseId: safeResponseId,
          candidateId: safeCandidateId
        }
      : undefined
    const payload = buildStreamGeneratePayload({
      text,
      attachments: uploadedAttachments,
      conversationId: sessionId || undefined,
      responseId: safeCursor?.responseId || undefined,
      candidateId: safeCursor?.candidateId || undefined,
      gemId,
      language: bootstrap.language,
      clientTurnId,
      modelId: selectedModel?.id,
      modelNumber: selectedModel?.modelNumber,
      capacityTail: effectiveCapacityTail
    })

    onEvent({
      type: 'activity',
      accountId,
      messageId,
      activityCode: 'thinking',
      activityText: null,
      busy: true
    })

    const connectController = new AbortController()
    const connectTimer = setTimeout(() => {
      connectController.abort(new DOMException('Gemini Web StreamGenerate timed out', 'TimeoutError'))
    }, RPC_TIMEOUT_MS)
    let response: Response
    try {
      postedCursor = cursor && sessionId ? sessionCursors.get(cursorKey(accountId, sessionId)) : undefined
      if (postedCursor?.responseId !== cursor?.responseId || postedCursor?.candidateId !== cursor?.candidateId) {
        postedCursor = undefined
      }
      response = await prepared.ses.fetch(url, {
        method: 'POST',
        credentials: 'include',
        redirect: 'manual',
        headers: {
          ...buildGeminiWebRpcHeaders(prepared.userAgent),
          ...modelHeaders,
          'x-goog-ext-525005358-jspb': JSON.stringify([clientTurnId, 1]),
          Accept: 'text/plain, */*'
        },
        body: buildStreamGenerateBody(payload, bootstrap.atToken),
        signal: AbortSignal.any([controller.signal, connectController.signal])
      })
    } catch (error) {
      const connectTimedOut = connectController.signal.aborted || (error instanceof Error && error.name === 'TimeoutError')
      const userCancelled = controller.signal.aborted
      const isAbort = error instanceof Error && error.name === 'AbortError'
      const errObj = userCancelled
        ? new GeminiWebRpcError(499, 'Gemini Web turn cancelled', 'ABORTED')
        : connectTimedOut
          ? new GeminiWebRpcError(504, '送达未确认，请先检查历史记录后再决定是否重发', 'DELIVERY_UNCONFIRMED', undefined, true)
          : isAbort
            ? new GeminiWebRpcError(502, 'Gemini Web StreamGenerate connection was aborted', 'TRANSPORT_ABORTED', undefined, true)
            : new GeminiWebRpcError(502, error instanceof Error ? error.message : String(error), 'NETWORK', undefined, true)
      logGeminiWebStreamDiagnostic({
        phase: 'connect',
        outcome: userCancelled ? 'error' : 'network',
        errorCode: errObj.code,
        elapsedMs: Date.now() - startedAtMs,
        headersReceived: false,
        firstFrameReceived: false,
        accepted: false,
        connectTimedOut,
        userCancelled,
        ...timings
      })
      throw errObj
    } finally {
      clearTimeout(connectTimer)
    }
    timings.headersMs = Date.now() - startedAtMs
    observeServerClock(response.headers)
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      void response.body?.cancel().catch(() => undefined)
      let nextUrl = ''
      try {
        nextUrl = location ? new URL(location, url).href : ''
      } catch {
        nextUrl = ''
      }
      const kind = nextUrl ? classifyGeminiWebRedirectUrl(nextUrl) : undefined
      const redirectErr = !location || !nextUrl
        ? new GeminiWebRpcError(502, `Gemini Web StreamGenerate redirected (HTTP ${response.status}, Location unavailable)`, 'REDIRECT_UNAVAILABLE')
        : kind === 'captcha'
          ? new GeminiWebRpcError(429, 'Google 要求安全验证，请在官方页面手动完成验证。', 'CAPTCHA_BLOCKED', kind)
          : kind === 'cookie-mismatch'
            ? new GeminiWebRpcError(401, 'Google rejected the cookies for this domain (CookieMismatch)', 'COOKIE_MISMATCH', kind)
            : kind === 'account-chooser' || kind === 'google-signin'
              ? (invalidateGeminiWebBootstrap(accountId), new GeminiWebRpcError(401, 'Gemini Web session expired or not signed in', 'SIGN_IN_REDIRECT', kind))
              : kind === 'consent'
                ? new GeminiWebRpcError(403, 'Google 要求在官方页面完成同意授权。', 'CONSENT_REQUIRED', kind)
                : new GeminiWebRpcError(502, `Gemini Web StreamGenerate redirected unexpectedly (HTTP ${response.status})`, 'UNEXPECTED_REDIRECT', kind)
      logGeminiWebStreamDiagnostic({
        phase: 'headers',
        outcome: kind === 'captcha' ? 'captcha-blocked' : kind === 'cookie-mismatch' ? 'cookie-mismatch' : kind === 'account-chooser' || kind === 'google-signin' ? 'sign-in-redirect' : 'error',
        httpStatus: response.status,
        errorCode: redirectErr.code,
        redirectKind: kind,
        elapsedMs: timings.headersMs,
        headersReceived: true,
        firstFrameReceived: false,
        accepted: false,
        connectTimedOut: false,
        userCancelled: false,
        ...timings
      })
      throw redirectErr
    }
    if (!response.ok) {
      const errContentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      const errContentLenRaw = response.headers.get('content-length')
      const errContentLen = errContentLenRaw && /^\d+$/.test(errContentLenRaw.trim())
        ? Number(errContentLenRaw.trim())
        : undefined
      void response.body?.cancel().catch(() => undefined)
      if (response.status === 401 || response.status === 403) invalidateGeminiWebBootstrap(accountId)
      const attachmentSuffix = uploadedAttachments.length > 0
        ? ` (with ${uploadedAttachments.length} attachment${uploadedAttachments.length === 1 ? '' : 's'})`
        : ''
      const httpErr = response.status === 429
        ? new GeminiWebRpcError(429, 'Gemini Web rate limit reached (HTTP 429)', 'RATE_LIMITED')
        : new GeminiWebRpcError(response.status, `Gemini Web StreamGenerate HTTP ${response.status}${attachmentSuffix}`)
      logGeminiWebStreamDiagnostic({
        phase: 'headers',
        outcome: response.status === 429 ? 'rate-limited' : response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'error',
        httpStatus: response.status,
        errorCode: httpErr.code,
        ...(errContentType ? { httpErrorContentType: errContentType } : {}),
        ...(errContentLen !== undefined ? { httpErrorContentLength: errContentLen } : {}),
        elapsedMs: timings.headersMs,
        headersReceived: true,
        firstFrameReceived: false,
        accepted: false,
        connectTimedOut: false,
        userCancelled: false,
        ...timings
      })
      throw httpErr
    }
    if (!response.body) {
      logGeminiWebStreamDiagnostic({
        phase: 'headers',
        outcome: 'error',
        httpStatus: response.status,
        errorCode: 'EMPTY_BODY',
        elapsedMs: timings.headersMs,
        headersReceived: true,
        firstFrameReceived: false,
        accepted: false,
        connectTimedOut: false,
        userCancelled: false,
        ...timings
      })
      throw new GeminiWebRpcError(502, 'Gemini Web stream has no response body', 'EMPTY_BODY')
    }

    const streamState: GeminiWebStreamState = {
      firstFrameReceived: false,
      accepted: false,
      stallChecks: 0,
      isNewChat: !sessionId
    }
    void consumeGeminiWebStream({
      accountId,
      conversationId,
      initialSessionId: sessionId,
      messageId,
      promptText: text,
      preSendCursor: cursor,
      baseCursorEpoch,
      prepared,
      runGeneration,
      body: response.body,
      run,
      signal: controller.signal,
      startedAtMs,
      timings,
      streamState,
      requestedModel: selectedModel?.label,
      onEvent,
      emitTerminal
    }).catch((error: unknown) => {
      if (runFinished) return
      const errCode = error instanceof GeminiWebRpcError
        ? error.code
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'STREAM_IDLE_TIMEOUT'
          : error instanceof Error && error.name === 'AbortError'
            ? 'TRANSPORT_ABORTED'
            : 'NETWORK'
      const status = error instanceof GeminiWebRpcError ? error.status
        : error instanceof Error && error.name === 'TimeoutError' ? 504 : 502
      const message = errCode === 'TURN_TIMEOUT'
        ? 'Gemini Web turn timed out while streaming its response'
        : status === 504
          ? 'Gemini Web timed out while streaming its response'
          : errCode === 'TRANSPORT_ABORTED'
            ? 'Gemini Web stream connection was aborted'
            : error instanceof Error ? error.message : String(error)
      logGeminiWebStreamDiagnostic({
        phase: !streamState.firstFrameReceived ? 'first-frame' : streamState.accepted ? 'stream' : 'first-text',
        outcome: status === 429 ? 'rate-limited' : status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'network',
        httpStatus: status,
        errorCode: errCode,
        elapsedMs: Date.now() - startedAtMs,
        headersReceived: true,
        firstFrameReceived: streamState.firstFrameReceived,
        accepted: streamState.accepted,
        connectTimedOut: false,
        userCancelled: controller.signal.aborted,
        stallChecks: streamState.stallChecks,
        frameLengthUnit: streamState.frameLengthUnit,
        declaredLen: streamState.declaredLen,
        availableUnits: streamState.availableUnits,
        availableBytes: streamState.availableBytes,
        trailingLF: streamState.trailingLF,
        envelopeKind: streamState.envelopeKind,
        streamErrorKind: streamState.streamErrorKind,
        isNewChat: streamState.isNewChat,
        hadSessionOnAccept: streamState.hadSessionOnAccept,
        sessionLateBound: streamState.sessionLateBound,
        eofReason: streamState.eofReason,
        recoveryOutcome: streamState.recoveryOutcome,
        bufferTailLen: streamState.bufferTailLen,
        ...timings
      })
      const unconfirmed = !streamState.accepted && (
        errCode === 'STREAM_IDLE_TIMEOUT' || errCode === 'TURN_TIMEOUT' ||
        errCode === 'NETWORK' || errCode === 'TRANSPORT_ABORTED'
      )
      const terminalCode = unconfirmed ? 'DELIVERY_UNCONFIRMED' : errCode
      const terminalMessage = unconfirmed
        ? '送达未确认，请先检查历史记录后再决定是否重发'
        : message
      emitTerminal({
        type: 'stream', accountId, conversationId, sessionId: run.sessionId, messageId,
        text: '', done: true, error: { status, message: terminalMessage, ...(terminalCode ? { code: terminalCode } : {}) }
      })
    }).finally(() => {
      if (activeRuns.get(accountId) === run) activeRuns.delete(accountId)
    })

    return { sessionId, messageId }
  } catch (error) {
    if (postedCursor && error instanceof GeminiWebRpcError && error.status >= 500) cursorsToRefresh.add(postedCursor)
    onEvent({ type: 'activity', accountId, messageId, activityCode: 'idle', activityText: null, busy: false })
    if (activeRuns.get(accountId) === run) activeRuns.delete(accountId)
    throw error
  }
}

interface GeminiWebStreamTimings {
  prepareMs?: number
  cursorMs?: number
  bootstrapMs?: number
  uploadMs?: number
  attachmentCount?: number
  uploadTokenKind?: GeminiWebUploadTokenKind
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
}

interface GeminiWebStreamState {
  firstFrameReceived: boolean
  accepted: boolean
  stallChecks: number
  frameLengthUnit?: import('./geminiWebProtocol').BatchexecuteLengthUnit
  declaredLen?: number
  availableUnits?: number
  availableBytes?: number
  trailingLF?: boolean
  envelopeKind?: string
  isNewChat?: boolean
  hadSessionOnAccept?: boolean
  sessionLateBound?: boolean
  eofReason?: string
  recoveryOutcome?: string
  streamErrorKind?: string
  bufferTailLen?: number
}

function classifyGeminiWebStreamError(error: unknown): string {
  if (error instanceof GeminiWebRpcError) {
    if (error.code === 'STREAM_IDLE_TIMEOUT' || error.code === 'TURN_TIMEOUT' || error.code === 'ABORTED' || error.code === 'TRANSPORT_ABORTED') {
      return error.code
    }
    return 'RPC_ERROR'
  }
  const name = error instanceof Error ? error.name : ''
  const msg = error instanceof Error ? error.message : String(error)
  if (name === 'TimeoutError') return 'STREAM_IDLE_TIMEOUT'
  if (name === 'AbortError') return 'TRANSPORT_ABORTED'
  if (msg.includes('Truncated Gemini Web batchexecute response')) return 'PARSER_TRUNCATED'
  if (msg.includes('Invalid Gemini Web batchexecute frame header')) return 'PARSER_HEADER'
  if (msg.includes('exceeds its size limit')) return 'PARSER_SIZE_LIMIT'
  if (msg.includes('Invalid inner JSON')) return 'PARSER_INNER_JSON'
  if (msg.includes('Invalid JSON in Gemini Web batchexecute frame')) return 'PARSER_JSON'
  return 'NETWORK_ERROR'
}

type StreamTurnEvent = Extract<GeminiWebTurnEvent, { type: 'stream' }>

type GeminiWebRecoveryMatch = { event: StreamTurnEvent; cursor?: GeminiWebTurnCursor; authoritative: boolean }

interface DisplaySnapshot {
  sessionId: string
  replyId: string
  text: string
  thought?: string
  tools?: StreamTurnEvent['tools']
  media?: StreamTurnEvent['media']
  richWidgets?: StreamTurnEvent['richWidgets']
  source: 'stream' | 'history'
}

function hasDisplayContent(snap: {
  text?: string
  thought?: string
  tools?: unknown[]
  media?: unknown[]
  richWidgets?: unknown[]
} | null | undefined): boolean {
  return Boolean(
    snap && (
      snap.text?.trim() ||
      snap.thought?.trim() ||
      (snap.tools && snap.tools.length > 0) ||
      (snap.media && snap.media.length > 0) ||
      (snap.richWidgets && snap.richWidgets.length > 0)
    )
  )
}

function mergeMediaDedup(
  existing: StreamTurnEvent['media'],
  incoming: StreamTurnEvent['media']
): StreamTurnEvent['media'] {
  if (!existing?.length) return incoming?.length ? incoming : undefined
  if (!incoming?.length) return existing
  const seen = new Set(existing.map((m) => m.path || m.name))
  const out = [...existing]
  for (const item of incoming) {
    const key = item.path || item.name
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    out.push(item)
  }
  return out
}

async function consumeGeminiWebStream(opts: {
  accountId: string
  conversationId: string
  initialSessionId: string
  messageId: string
  promptText: string
  preSendCursor?: GeminiWebTurnCursor
  baseCursorEpoch?: number
  prepared?: PreparedGeminiWebSession
  runGeneration?: number
  body: ReadableStream<Uint8Array>
  run: ActiveRun
  signal: AbortSignal
  startedAtMs?: number
  timings?: GeminiWebStreamTimings
  streamState?: GeminiWebStreamState
  requestedModel?: string
  onEvent: (event: GeminiWebTurnEvent) => void
  emitTerminal?: (event: StreamTurnEvent) => boolean
}): Promise<void> {
  const { accountId, conversationId, messageId, body, run, signal, onEvent } = opts
  const runGeneration = opts.runGeneration ?? getAccountGeneration(accountId)
  const streamState: GeminiWebStreamState = opts.streamState ?? { firstFrameReceived: false, accepted: false, stallChecks: 0 }
  const startedAtMs = opts.startedAtMs ?? Date.now()
  const timings = opts.timings ?? {}
  const accumulator = new GeminiWebStreamAccumulator(opts.initialSessionId || undefined, opts.preSendCursor)
  const parser = new GeminiWebBatchexecuteParser()
  const transport = new AbortController()
  const streamSignal = AbortSignal.any([signal, transport.signal])
  const overallController = new AbortController()
  const overallTimer = setTimeout(() => {
    overallController.abort(new DOMException('Gemini Web turn timed out', 'TimeoutError'))
  }, TURN_TIMEOUT_MS)
  const overallSignal = AbortSignal.any([streamSignal, overallController.signal])

  let accepted = false
  let waitingConfirmationEmitted = false
  let turnProcessingEmitted = false
  let lastDisplay: DisplaySnapshot | null = null
  const getLastDisplay = (): DisplaySnapshot | null => lastDisplay
  let lastResponseId = ''
  let lastCandidateId = ''
  let lastReportedModel: string | undefined
  let recoveredCursor: GeminiWebTurnCursor | undefined
  let historyTextAt: number | undefined
  let cursorSessionId = opts.initialSessionId
  let cursorEpoch = opts.baseCursorEpoch
  let cursorCommitted = false
  let lastMetaSig = ''
  let replyId = ''
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let recoveryAttempted = false
  let streamFinished = false
  let firstOutputReceived = false
  let firstOutputTimer: ReturnType<typeof setTimeout> | undefined
  const firstOutputController = new AbortController()
  let activatePostOutputIdle: (() => void) | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let stallCheckPromise: Promise<GeminiWebRecoveryMatch | null> | undefined
  let localTerminated = false

  const clearFirstOutputTimer = () => {
    if (firstOutputTimer !== undefined) {
      clearTimeout(firstOutputTimer)
      firstOutputTimer = undefined
    }
  }

  const markFirstOutput = () => {
    if (firstOutputReceived) return
    firstOutputReceived = true
    clearFirstOutputTimer()
    activatePostOutputIdle?.()
  }

  // A new turn ID or a matching user row can precede a slow answer. Allow one
  // extra window only when history did not consistently fail without confirming the prompt.
  let sawNewTurn = false
  let sawPromptInHistory = false
  let historyErrorCount = 0
  let uncommittedNewChat = false
  const expireFirstOutput = () => {
    firstOutputTimer = undefined
    if (!firstOutputReceived && !streamFinished && !localTerminated) {
      firstOutputController.abort(
        new DOMException('Gemini Web timed out waiting for first response content', 'TimeoutError')
      )
    }
  }
  firstOutputTimer = setTimeout(() => {
    if (sawNewTurn && !(historyErrorCount > 0 && !sawPromptInHistory)) {
      firstOutputTimer = setTimeout(expireFirstOutput, STREAM_FIRST_OUTPUT_TIMEOUT_MS)
    } else {
      expireFirstOutput()
    }
  }, STREAM_FIRST_OUTPUT_TIMEOUT_MS)

  const recordHistoryCheck = (result: string) => {
    if (result === 'PROMPT_ONLY') {
      sawNewTurn = true
      sawPromptInHistory = true
      historyErrorCount = 0
      uncommittedNewChat = false
      timings.historyCheck = result
      return
    }
    if (result === 'UNCOMMITTED_NEW_CHAT') {
      uncommittedNewChat = true
    } else if (result === 'HISTORY_ERROR') {
      historyErrorCount += 1
    } else if (result === 'NO_NEW_TURN' || result === 'TURN_MISMATCH' || result === 'MATCHED') {
      historyErrorCount = 0
      uncommittedNewChat = false
    }
    if (timings.historyCheck !== 'PROMPT_ONLY' && timings.historyCheck !== 'MATCHED') {
      timings.historyCheck = result
    }
  }

  const recordHistoryError = (error: unknown) => {
    if (error instanceof GeminiWebRpcError) {
      timings.historyErrorStatus = error.status
      timings.historyErrorCode = error.code || 'RPC_ERROR'
      return
    }
    if (error instanceof Error && error.name === 'TimeoutError') {
      timings.historyErrorStatus = 504
      timings.historyErrorCode = 'TIMEOUT'
      return
    }
    timings.historyErrorCode = 'HISTORY_ERROR'
  }

  const isMatchedCursorCompatible = (matchedCursor?: GeminiWebTurnCursor): boolean => {
    if (!matchedCursor) return true
    if (isRealGeminiWebResponseId(lastResponseId) && isRealGeminiWebResponseId(matchedCursor.responseId) && matchedCursor.responseId !== lastResponseId) {
      return false
    }
    if (isRealGeminiWebCandidateId(lastCandidateId) && isRealGeminiWebCandidateId(matchedCursor.candidateId) && matchedCursor.candidateId !== lastCandidateId) {
      return false
    }
    return true
  }

  const hasReliablePreSendBoundary = Boolean(
    opts.preSendCursor?.responseId || opts.preSendCursor?.candidateId
  )
  const canPollHistory = (): boolean => Boolean(
    run.sessionId && (
      accepted ||
      !opts.initialSessionId ||
      hasReliablePreSendBoundary
    )
  )

  const commitTurnCursorOnce = (
    targetSessionId: string | undefined,
    responseId?: string,
    candidateId?: string,
    confirmedNewTurn = false
  ): void => {
    if (cursorCommitted || !targetSessionId || signal.aborted || getAccountGeneration(accountId) !== runGeneration) return
    cursorCommitted = true
    const expectedEpoch = cursorSessionId === targetSessionId ? cursorEpoch : undefined
    if (isRealGeminiWebResponseId(responseId) && isRealGeminiWebCandidateId(candidateId)) {
      setSessionCursor(
        accountId,
        targetSessionId,
        { conversationId: targetSessionId, responseId, candidateId },
        { expectedGeneration: runGeneration, expectedEpoch, allowCandidateBackfill: true }
      )
      return
    }
    if (confirmedNewTurn && expectedEpoch !== undefined) {
      invalidateSessionCursorIfCurrent(accountId, targetSessionId, runGeneration, expectedEpoch)
    }
  }

  const finishOnce = (
    event: StreamTurnEvent,
    diag?: { phase: 'stream' | 'history-recovery' | 'first-frame'; outcome: GeminiWebAuthOutcome; httpStatus: number; errorCode?: string; userCancelled?: boolean }
  ): boolean => {
    if (localTerminated) return false
    localTerminated = true
    streamFinished = true
    clearFirstOutputTimer()
    clearStallCheck()
    clearTimeout(overallTimer)
    const sent = opts.emitTerminal ? opts.emitTerminal(event) : (onEvent(event), true)
    if (sent && diag) {
      timings.totalMs = Date.now() - startedAtMs
      logGeminiWebStreamDiagnostic({
        phase: diag.phase,
        outcome: diag.outcome,
        httpStatus: diag.httpStatus,
        errorCode: diag.errorCode,
        elapsedMs: timings.totalMs,
        headersReceived: true,
        firstFrameReceived: streamState.firstFrameReceived,
        accepted: streamState.accepted,
        connectTimedOut: false,
        userCancelled: Boolean(diag.userCancelled),
        stallChecks: streamState.stallChecks,
        frameLengthUnit: streamState.frameLengthUnit,
        declaredLen: streamState.declaredLen,
        availableUnits: streamState.availableUnits,
        availableBytes: streamState.availableBytes,
        trailingLF: streamState.trailingLF,
        envelopeKind: streamState.envelopeKind,
        streamErrorKind: streamState.streamErrorKind,
        isNewChat: streamState.isNewChat,
        hadSessionOnAccept: streamState.hadSessionOnAccept,
        sessionLateBound: streamState.sessionLateBound,
        eofReason: streamState.eofReason,
        recoveryOutcome: streamState.recoveryOutcome,
        bufferTailLen: streamState.bufferTailLen,
        ...timings
      })
    }
    return sent
  }

  const ensureReplyId = (candidateId?: string): string => {
    if (!replyId) {
      replyId = isRealGeminiWebCandidateId(candidateId)
        ? `geminiweb_${candidateId}`
        : `geminiweb_reply_${messageId}`
    }
    return replyId
  }

  const clearStallCheck = () => {
    if (stallTimer !== undefined) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
  }

  const scheduleStallCheck = () => {
    clearStallCheck()
    const baseDelay = FIRST_OUTPUT_PROBE_DELAYS_MS[streamState.stallChecks]
    const delay = baseDelay === undefined
      ? undefined
      : (uncommittedNewChat && !accepted && !firstOutputReceived ? Math.max(baseDelay, 36_000) : baseDelay)
    if (
      streamFinished ||
      localTerminated ||
      overallSignal.aborted ||
      !canPollHistory() ||
      recoveryAttempted ||
      stallCheckPromise ||
      delay === undefined ||
      (firstOutputReceived && streamState.stallChecks >= MAX_STALL_RECOVERY_CHECKS - 1)
    ) {
      return
    }
    stallTimer = setTimeout(() => {
      stallTimer = undefined
      if (
        streamFinished ||
        localTerminated ||
        overallSignal.aborted ||
        !canPollHistory() ||
        recoveryAttempted ||
        stallCheckPromise ||
        getAccountGeneration(accountId) !== runGeneration
      ) {
        return
      }
      streamState.stallChecks += 1
      const activePromise = recoverGeminiWebReplyFromHistory(
        accountId,
        conversationId,
        messageId,
        run.sessionId,
        opts.promptText,
        replyId,
        overallSignal,
        {
          preSendResponseId: opts.preSendCursor?.responseId,
          preSendCandidateId: opts.preSendCursor?.candidateId,
          expectedResponseId: lastResponseId || undefined,
          expectedCandidateId: lastCandidateId || undefined,
          isExistingSession: Boolean(opts.initialSessionId),
          prepared: opts.prepared,
          onCheck: recordHistoryCheck,
          onError: recordHistoryError,
          maxAttempts: 1
        }
      ).then((match): GeminiWebRecoveryMatch | null => {
        if (localTerminated || overallSignal.aborted || getAccountGeneration(accountId) !== runGeneration) return null
        if (!match) return null
        if (!isMatchedCursorCompatible(match.cursor)) return null
        // When stream already ended cleanly, return the valid match so EOF consumes it directly.
        if (streamFinished) return match
        const { event: recovered, cursor: matchedCursor } = match
        if (matchedCursor) {
          recoveredCursor = matchedCursor
          if (isRealGeminiWebResponseId(matchedCursor.responseId)) lastResponseId = matchedCursor.responseId
          if (isRealGeminiWebCandidateId(matchedCursor.candidateId)) lastCandidateId = matchedCursor.candidateId
        }
        const currentText = lastDisplay?.text ?? ''
        const isStrictExtension = recovered.text.length > currentText.length && recovered.text.startsWith(currentText)
        const mergedMedia = mergeMediaDedup(lastDisplay?.media, recovered.media)
        const hasNewMedia = (mergedMedia?.length ?? 0) > (lastDisplay?.media?.length ?? 0)
        if (!isStrictExtension && !hasNewMedia) return match

        markFirstOutput()
        markAccepted(run.sessionId || '')
        const activeReplyId = ensureReplyId(matchedCursor?.candidateId)
        const nextText = isStrictExtension ? recovered.text : currentText
        const nextDisplay: DisplaySnapshot = {
          sessionId: recovered.sessionId || run.sessionId || opts.initialSessionId,
          replyId: activeReplyId,
          text: nextText,
          thought: lastDisplay?.thought ?? recovered.thought,
          tools: lastDisplay?.tools?.length ? lastDisplay.tools : recovered.tools,
          media: mergedMedia,
          richWidgets: lastDisplay?.richWidgets?.length ? lastDisplay.richWidgets : recovered.richWidgets,
          source: lastDisplay?.source === 'stream' && !isStrictExtension ? 'stream' : 'history'
        }
        lastDisplay = nextDisplay
        const now = Date.now()
        historyTextAt = match.authoritative && matchedCursor && !hasDisplayContent(accumulator.snapshot(false))
          ? now : undefined
        if (nextText && timings.firstTextMs === undefined) timings.firstTextMs = now - startedAtMs
        if (timings.streamEmitMs === undefined) timings.streamEmitMs = now - startedAtMs
        // Monotonic incremental catch-up only: keep the live stream open until a real terminal state.
        onEvent({
          type: 'stream',
          accountId,
          conversationId,
          sessionId: nextDisplay.sessionId,
          messageId,
          replyId: activeReplyId,
          text: nextDisplay.text,
          done: false,
          thought: nextDisplay.thought,
          tools: nextDisplay.tools,
          media: nextDisplay.media,
          richWidgets: nextDisplay.richWidgets
        })
        return match
      }).catch(() => null).finally(() => {
        if (stallCheckPromise === activePromise) stallCheckPromise = undefined
        scheduleStallCheck()
      })
      stallCheckPromise = activePromise
    }, delay)
  }

  type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>
  const withIdle = async (op: Promise<StreamReadResult>): Promise<StreamReadResult> => {
    const idleController = new AbortController()
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const startIdleTimer = () => {
      if (idleTimer !== undefined) return
      idleTimer = setTimeout(() => {
        idleController.abort(new DOMException('Gemini Web stream idle timed out', 'TimeoutError'))
      }, STREAM_IDLE_TIMEOUT_MS)
    }
    if (firstOutputReceived) {
      startIdleTimer()
    } else {
      activatePostOutputIdle = startIdleTimer
    }
    const waitSignal = firstOutputReceived
      ? AbortSignal.any([overallSignal, idleController.signal])
      : AbortSignal.any([overallSignal, firstOutputController.signal, idleController.signal])
    try {
      return await withDeadline(op, waitSignal)
    } catch (error) {
      if (overallController.signal.aborted && !signal.aborted) {
        throw new GeminiWebRpcError(504, 'Gemini Web turn timed out while streaming its response', 'TURN_TIMEOUT')
      }
      if ((idleController.signal.aborted || firstOutputController.signal.aborted) && !signal.aborted) {
        throw new GeminiWebRpcError(504, 'Gemini Web timed out while streaming its response', 'STREAM_IDLE_TIMEOUT')
      }
      throw error
    } finally {
      if (activatePostOutputIdle === startIdleTimer) activatePostOutputIdle = undefined
      if (idleTimer !== undefined) clearTimeout(idleTimer)
    }
  }

  const isForeignSessionId = (sid: string | undefined): boolean => Boolean(
    sid && cursorSessionId &&
    normalizeGeminiWebConversationId(sid) !== normalizeGeminiWebConversationId(cursorSessionId)
  )

  const markSessionBound = (sid: string): boolean => {
    if (!sid || isForeignSessionId(sid)) return false
    if (!cursorSessionId) {
      cursorSessionId = sid
      cursorEpoch = cursorEpochs.get(cursorKey(accountId, sid)) ?? 0
    }
    if (accepted && streamState.hadSessionOnAccept === false && !run.sessionId) {
      streamState.sessionLateBound = true
    }
    run.sessionId = sid
    if (getAccountGeneration(accountId) === runGeneration) {
      knownAccounts.add(accountId)
    }
    return true
  }

  const markAccepted = (sid: string) => {
    if (sid) markSessionBound(sid)
    if (accepted) return
    accepted = true
    streamState.accepted = true
    streamState.hadSessionOnAccept = Boolean(run.sessionId)
    onEvent({
      type: 'accepted',
      accountId,
      conversationId,
      sessionId: run.sessionId,
      messageId
    })
    scheduleStallCheck()
  }

  const publish = (done: boolean) => {
    const snap = accumulator.snapshot(done)
    if (snap) {
      if (snap.reportedModel) {
        lastReportedModel = snap.reportedModel
        timings.reportedModel = snap.reportedModel
      }
      if (snap.conversationId) markSessionBound(snap.conversationId)
      if (isRealGeminiWebResponseId(snap.responseId) && snap.responseId !== opts.preSendCursor?.responseId) {
        lastResponseId = snap.responseId
      }
      if (isRealGeminiWebCandidateId(snap.candidateId) && snap.candidateId !== opts.preSendCursor?.candidateId) {
        lastCandidateId = snap.candidateId
      }
    }

    const streamHasContent = hasDisplayContent(snap)
    if (!done && !streamHasContent) return

    if (done) {
      if (!lastDisplay && !streamHasContent) return
      const activeReplyId = ensureReplyId(snap?.candidateId)
      const currentText = lastDisplay?.text ?? ''
      // Authoritative live stream wins when it diverges from history, while keeping a strict same-turn history extension.
      const effectiveText = streamHasContent && snap
        ? (currentText.length > snap.text.length && currentText.startsWith(snap.text) ? currentText : (snap.text || currentText))
        : currentText
      const mergedMedia = mergeMediaDedup(lastDisplay?.media, snap?.media)
      const finalTools = snap?.tools.length ? snap.tools : lastDisplay?.tools
      const finalThought = snap?.thought ?? lastDisplay?.thought
      const finalWidgets = snap?.richWidgets.length ? snap.richWidgets : lastDisplay?.richWidgets
      const finalSessionId = snap?.conversationId || lastDisplay?.sessionId || run.sessionId || opts.initialSessionId
      const isStreamBacked = lastDisplay?.source === 'stream' || streamHasContent
      const finalDisplay: DisplaySnapshot = {
        sessionId: finalSessionId,
        replyId: activeReplyId,
        text: effectiveText,
        thought: finalThought,
        tools: finalTools?.length ? finalTools : undefined,
        media: mergedMedia,
        richWidgets: finalWidgets?.length ? finalWidgets : undefined,
        source: isStreamBacked ? 'stream' : 'history'
      }
      lastDisplay = finalDisplay

      const effectiveResponseId = isRealGeminiWebResponseId(lastResponseId)
        ? lastResponseId
        : (isRealGeminiWebResponseId(recoveredCursor?.responseId) ? recoveredCursor!.responseId : undefined)
      const effectiveCandidateId = isRealGeminiWebCandidateId(lastCandidateId)
        ? lastCandidateId
        : (
            recoveredCursor &&
            (!effectiveResponseId || !isRealGeminiWebResponseId(recoveredCursor.responseId) || recoveredCursor.responseId === effectiveResponseId) &&
            isRealGeminiWebCandidateId(recoveredCursor.candidateId)
              ? recoveredCursor.candidateId
              : undefined
          )
      commitTurnCursorOnce(
        finalSessionId,
        effectiveResponseId,
        effectiveCandidateId,
        Boolean(isStreamBacked || recoveredCursor || lastDisplay?.source === 'history')
      )

      if (!isStreamBacked) {
        finishOnce({
          type: 'stream',
          accountId,
          conversationId,
          sessionId: finalDisplay.sessionId,
          messageId,
          replyId: activeReplyId,
          text: finalDisplay.text,
          done: true,
          thought: finalDisplay.thought,
          tools: finalDisplay.tools,
          media: finalDisplay.media,
          richWidgets: finalDisplay.richWidgets,
          ...(lastReportedModel ? { reportedModel: lastReportedModel } : {}),
          ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {}),
          error: { status: 502, code: 'STREAM_INTERRUPTED', message: '回复中断，已保留收到的内容' }
        }, {
          phase: 'history-recovery',
          outcome: 'network',
          httpStatus: 502,
          errorCode: 'STREAM_INTERRUPTED'
        })
        return
      }

      finishOnce({
        type: 'stream',
        accountId,
        conversationId,
        sessionId: finalDisplay.sessionId,
        messageId,
        replyId: activeReplyId,
        text: finalDisplay.text,
        done: true,
        thought: finalDisplay.thought,
        tools: finalDisplay.tools,
        media: finalDisplay.media,
        richWidgets: finalDisplay.richWidgets,
        ...(lastReportedModel ? { reportedModel: lastReportedModel } : {}),
        ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {})
      }, {
        phase: 'stream',
        outcome: 'ok',
        httpStatus: 200
      })
      return
    }

    const activeReplyId = ensureReplyId(snap!.candidateId)
    const currentText = lastDisplay?.text ?? ''
    const effectiveText = snap!.text.length >= currentText.length ? snap!.text : currentText
    const mergedMedia = mergeMediaDedup(lastDisplay?.media, snap!.media)
    const metaSig = JSON.stringify([snap!.thought, snap!.tools, mergedMedia, snap!.richWidgets])
    if (effectiveText === currentText && metaSig === lastMetaSig) return
    const textChanged = effectiveText.length > currentText.length
    const metaChanged = metaSig !== lastMetaSig
    const now = Date.now()
    if (effectiveText && timings.firstTextMs === undefined) timings.firstTextMs = now - startedAtMs
    if (timings.streamEmitMs === undefined) timings.streamEmitMs = now - startedAtMs
    lastMetaSig = metaSig
    const nextDisplay: DisplaySnapshot = {
      sessionId: snap!.conversationId || run.sessionId || opts.initialSessionId,
      replyId: activeReplyId,
      text: effectiveText,
      thought: snap!.thought ?? lastDisplay?.thought,
      tools: snap!.tools.length > 0 ? snap!.tools : lastDisplay?.tools,
      media: mergedMedia,
      richWidgets: snap!.richWidgets.length > 0 ? snap!.richWidgets : lastDisplay?.richWidgets,
      source: 'stream'
    }
    lastDisplay = nextDisplay
    if (textChanged || metaChanged) {
      scheduleStallCheck()
    }
    onEvent({
      type: 'stream',
      accountId,
      conversationId,
      sessionId: nextDisplay.sessionId,
      messageId,
      replyId: activeReplyId,
      text: nextDisplay.text,
      done: false,
      thought: nextDisplay.thought,
      tools: nextDisplay.tools,
      media: nextDisplay.media,
      richWidgets: nextDisplay.richWidgets,
      ...(lastReportedModel ? { reportedModel: lastReportedModel } : {}),
      ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {})
    })
  }

  const toStreamRpcError = (event: Extract<import('./geminiWebProtocol').BatchexecuteEvent, { kind: 'error' }>): GeminiWebRpcError => {
    timings.rpcErrorCode = event.code
    const status = event.code === 16 || event.code === 401 ? 401
      : event.code === 7 || event.code === 403 ? 403
        : event.code === 8 || event.code === 429 ? 429 : 502
    if (status === 401 || status === 403) invalidateGeminiWebBootstrap(accountId)
    return new GeminiWebRpcError(status, event.message)
  }

  const syncParserDiagnostics = (includePendingBytes = false) => {
    const diag = parser.getDiagnostics(includePendingBytes)
    streamState.bufferTailLen = diag.pendingTailLen
    if (diag.lengthUnit) streamState.frameLengthUnit = diag.lengthUnit
    if (diag.declaredLen !== undefined) streamState.declaredLen = diag.declaredLen
    if (diag.availableUnits !== undefined) streamState.availableUnits = diag.availableUnits
    if (diag.availableBytes !== undefined) streamState.availableBytes = diag.availableBytes
    if (diag.trailingLF !== undefined) streamState.trailingLF = diag.trailingLF
    if (diag.envelopeKind) streamState.envelopeKind = diag.envelopeKind
  }

  const handleChunk = (chunk: string) => {
    const parsedEvents = parser.push(chunk)
    if (parser.hasFrames && timings.firstDecodedFrameMs === undefined) {
      timings.firstDecodedFrameMs = Date.now() - startedAtMs
      if (parser.detectedLengthUnit) streamState.frameLengthUnit = parser.detectedLengthUnit
    }
    for (const event of parsedEvents) {
      overallSignal.throwIfAborted()
      if (!firstOutputReceived && firstOutputController.signal.aborted) {
        throw new GeminiWebRpcError(504, 'Gemini Web timed out while streaming its response', 'STREAM_IDLE_TIMEOUT')
      }
      if (event.kind === 'error') {
        throw toStreamRpcError(event)
      }
      timings.frameCount = (timings.frameCount ?? 0) + 1
      if (timings.firstRpcMs === undefined) {
        timings.firstRpcMs = Date.now() - startedAtMs
      }
      if (!streamState.firstFrameReceived) {
        streamState.firstFrameReceived = true
        timings.firstFrameMs = Date.now() - startedAtMs
      }
      accumulator.push(event.payload)
      if (accumulator.lastFrameRejectedForeign) continue
      const currentSnap = accumulator.snapshot(false)
      if (currentSnap?.conversationId && isForeignSessionId(currentSnap.conversationId)) continue
      if (currentSnap?.conversationId) markSessionBound(currentSnap.conversationId)
      const hasNewResponseId = Boolean(
        isRealGeminiWebResponseId(currentSnap?.responseId) &&
        currentSnap!.responseId !== opts.preSendCursor?.responseId
      )
      const hasContent = hasDisplayContent(currentSnap)
      if (hasContent) {
        markFirstOutput()
        markAccepted(run.sessionId || currentSnap?.conversationId || '')
      } else if (hasNewResponseId) {
        sawNewTurn = true
        timings.hasNewResponseId = true
        if (!accepted && !turnProcessingEmitted) {
          turnProcessingEmitted = true
          onEvent({
            type: 'activity',
            accountId,
            messageId,
            sessionId: run.sessionId,
            activityCode: 'generating',
            activityText: opts.requestedModel ? `${opts.requestedModel} 正在处理…` : 'Gemini 正在处理…',
            busy: true
          })
        }
        if (stallTimer === undefined) scheduleStallCheck()
      } else if (currentSnap?.conversationId) {
        if (!accepted && !waitingConfirmationEmitted) {
          waitingConfirmationEmitted = true
          onEvent({
            type: 'activity',
            accountId,
            messageId,
            sessionId: run.sessionId,
            activityCode: 'waiting-confirmation',
            activityText: '等待 Gemini 确认…',
            busy: true
          })
        }
        if (stallTimer === undefined) scheduleStallCheck()
      }
      publish(false)
    }
  }

  try {
    // Existing sessions with a reliable pre-send boundary start first-text stall tracking right after headers.
    scheduleStallCheck()
    reader = body.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await withIdle(reader.read())
      overallSignal.throwIfAborted()
      if (done) {
        const tail = decoder.decode()
        if (tail) handleChunk(tail)
        const finishEvents = parser.finish()
        if (parser.hasFrames && timings.firstDecodedFrameMs === undefined) {
          timings.firstDecodedFrameMs = Date.now() - startedAtMs
        }
        syncParserDiagnostics(true)
        for (const event of finishEvents) {
          if (event.kind === 'error') throw toStreamRpcError(event)
          if (timings.firstRpcMs === undefined) {
            timings.firstRpcMs = Date.now() - startedAtMs
          }
          if (!streamState.firstFrameReceived) {
            streamState.firstFrameReceived = true
            timings.firstFrameMs = Date.now() - startedAtMs
          }
          accumulator.push(event.payload)
        }
        break
      }
      if (value && value.byteLength > 0) {
        timings.lastByteMs = Date.now() - startedAtMs
        timings.firstByteMs ??= timings.lastByteMs
        timings.chunkCount = (timings.chunkCount ?? 0) + 1
        timings.bytesReceived = (timings.bytesReceived ?? 0) + value.byteLength
      }
      if (value) handleChunk(decoder.decode(value, { stream: true }))
    }
    streamFinished = true
    streamState.eofReason = 'CLEAN_EOF'
    syncParserDiagnostics(true)
    clearFirstOutputTimer()
    clearStallCheck()
    const finalSnap = accumulator.snapshot(true)
    const streamHasFinal = hasDisplayContent(finalSnap)
    const hasAnyContent = Boolean(streamHasFinal || hasDisplayContent(lastDisplay))
    if (!hasAnyContent) {
      let inFlightMatch: GeminiWebRecoveryMatch | null = null
      if (stallCheckPromise) {
        inFlightMatch = await Promise.race([
          stallCheckPromise,
          sleep(1500).then(() => null).catch(() => null)
        ])
      }
      recoveryAttempted = true
      const remainingChecks = canPollHistory() ? Math.max(1, MAX_STALL_RECOVERY_CHECKS - streamState.stallChecks) : 0
      const match = (inFlightMatch && isMatchedCursorCompatible(inFlightMatch.cursor))
        ? inFlightMatch
        : remainingChecks > 0
          ? await recoverGeminiWebReplyFromHistory(
            accountId,
            conversationId,
            messageId,
            run.sessionId,
            opts.promptText,
            replyId,
            overallSignal,
            {
              preSendResponseId: opts.preSendCursor?.responseId,
              preSendCandidateId: opts.preSendCursor?.candidateId,
              expectedResponseId: lastResponseId || undefined,
              expectedCandidateId: lastCandidateId || undefined,
              isExistingSession: Boolean(opts.initialSessionId),
              prepared: opts.prepared,
              onCheck: recordHistoryCheck,
              onError: recordHistoryError,
              maxAttempts: remainingChecks
            }
          )
          : null
      if (match && isMatchedCursorCompatible(match.cursor)) {
        streamState.recoveryOutcome = 'MATCHED'
        const { event: recovered, cursor: matchedCursor } = match
        if (matchedCursor) {
          recoveredCursor = matchedCursor
          commitTurnCursorOnce(run.sessionId, matchedCursor.responseId, matchedCursor.candidateId, true)
        } else {
          commitTurnCursorOnce(run.sessionId, lastResponseId || undefined, lastCandidateId || undefined, true)
        }
        markAccepted(run.sessionId || '')
        const activeReplyId = ensureReplyId()
        finishOnce({
          ...recovered,
          replyId: activeReplyId,
          done: true,
          error: { status: 502, code: 'STREAM_INTERRUPTED', message: '回复中断，已保留收到的内容' }
        }, {
          phase: 'history-recovery',
          outcome: 'network',
          httpStatus: 502,
          errorCode: 'STREAM_INTERRUPTED'
        })
        return
      }
      // Confirmed new turn without rc_: invalidate stale pre-send cursor so next turn re-reads history.
      if (isRealGeminiWebResponseId(lastResponseId) && lastResponseId !== opts.preSendCursor?.responseId) {
        commitTurnCursorOnce(run.sessionId, lastResponseId, lastCandidateId || undefined, true)
      }
      streamState.recoveryOutcome = remainingChecks > 0 ? 'MISS' : 'SKIPPED'
      const emptyError = new GeminiWebRpcError(502, 'Gemini Web returned no StreamGenerate payload', 'DELIVERY_UNCONFIRMED')
      finishOnce({
        type: 'stream', accountId, conversationId, sessionId: run.sessionId, messageId,
        text: '', done: true, error: { status: emptyError.status, code: emptyError.code, message: emptyError.message }
      }, {
        phase: 'first-frame',
        outcome: 'network',
        httpStatus: emptyError.status,
        errorCode: emptyError.code
      })
      return
    }
    markAccepted(run.sessionId || '')
    publish(true)
  } catch (error) {
    streamFinished = true
    streamState.streamErrorKind = classifyGeminiWebStreamError(error)
    streamState.eofReason = streamState.eofReason || (signal.aborted ? 'USER_CANCELLED' : 'ERROR')
    syncParserDiagnostics(true)
    clearFirstOutputTimer()
    clearStallCheck()
    if (signal.aborted) {
      const saved = getLastDisplay()
      finishOnce({
        type: 'stream', accountId, conversationId, sessionId: run.sessionId, messageId,
        text: saved?.text ?? '', replyId: saved?.replyId,
        done: true, error: { status: 499, code: 'ABORTED', message: 'Gemini Web turn cancelled' }
      }, {
        phase: streamState.firstFrameReceived ? 'stream' : 'first-frame',
        outcome: 'error',
        httpStatus: 499,
        errorCode: 'ABORTED',
        userCancelled: true
      })
      return
    }
    if (error instanceof GeminiWebRpcError && (error.status === 401 || error.status === 403 || error.status === 429)) {
      throw error
    }
    if (run.sessionId && canPollHistory() && !recoveryAttempted) {
      const remainingChecks = Math.max(1, MAX_STALL_RECOVERY_CHECKS - streamState.stallChecks)
      const match = await recoverGeminiWebReplyFromHistory(
        accountId,
        conversationId,
        messageId,
        run.sessionId,
        opts.promptText,
        replyId,
        overallSignal,
        {
          preSendResponseId: opts.preSendCursor?.responseId,
          preSendCandidateId: opts.preSendCursor?.candidateId,
          expectedResponseId: lastResponseId || undefined,
          expectedCandidateId: lastCandidateId || undefined,
          isExistingSession: Boolean(opts.initialSessionId),
          prepared: opts.prepared,
          onCheck: recordHistoryCheck,
          onError: recordHistoryError,
          maxAttempts: remainingChecks
        }
      ).catch(() => null)
      if (match && !signal.aborted && getAccountGeneration(accountId) === runGeneration && isMatchedCursorCompatible(match.cursor)) {
        streamState.recoveryOutcome = 'MATCHED'
        const { event: recovered, cursor: matchedCursor } = match
        const saved = getLastDisplay()
        // A single history snapshot may be partial. Only settle a history-only
        // text reply after two independent RPC reads agree across the idle window.
        const stableHistoryReply = streamState.streamErrorKind === 'STREAM_IDLE_TIMEOUT' &&
          historyTextAt !== undefined && Date.now() - historyTextAt >= STREAM_IDLE_TIMEOUT_MS &&
          match.authoritative && matchedCursor && recoveredCursor &&
          matchedCursor.responseId === recoveredCursor.responseId && matchedCursor.candidateId === recoveredCursor.candidateId &&
          !hasDisplayContent(accumulator.snapshot(false)) && saved?.source === 'history' &&
          recovered.text.trim() && recovered.text === saved.text &&
          !saved.media?.length && !recovered.media?.length && !saved.tools?.length && !recovered.tools?.length
        if (matchedCursor) {
          recoveredCursor = matchedCursor
          commitTurnCursorOnce(run.sessionId, matchedCursor.responseId, matchedCursor.candidateId, true)
        } else {
          commitTurnCursorOnce(run.sessionId, lastResponseId || undefined, lastCandidateId || undefined, true)
        }
        markAccepted(run.sessionId || '')
        const activeReplyId = ensureReplyId(matchedCursor?.candidateId)
        if (stableHistoryReply) {
          streamState.recoveryOutcome = 'STABLE_MATCH'
          finishOnce({ ...recovered, replyId: activeReplyId, done: true }, {
            phase: 'history-recovery', outcome: 'ok', httpStatus: 200
          })
          return
        }
        const currentText = saved?.text ?? ''
        const useRecoveredText = recovered.text.length >= currentText.length && recovered.text.startsWith(currentText)
        finishOnce({
          ...recovered,
          replyId: activeReplyId,
          text: useRecoveredText ? recovered.text : currentText,
          media: mergeMediaDedup(saved?.media, recovered.media),
          thought: saved?.thought ?? recovered.thought,
          tools: saved?.tools?.length ? saved.tools : recovered.tools,
          done: true,
          error: { status: 502, code: 'STREAM_INTERRUPTED', message: '回复中断，已保留收到的内容' }
        }, {
          phase: 'history-recovery',
          outcome: 'network',
          httpStatus: 502,
          errorCode: 'STREAM_INTERRUPTED'
        })
        return
      }
      streamState.recoveryOutcome = 'MISS'
    }
    const saved = getLastDisplay()
    if (saved && hasDisplayContent(saved)) {
      const effectiveResponseId = isRealGeminiWebResponseId(lastResponseId) ? lastResponseId : recoveredCursor?.responseId
      const effectiveCandidateId = isRealGeminiWebCandidateId(lastCandidateId) ? lastCandidateId : recoveredCursor?.candidateId
      commitTurnCursorOnce(saved.sessionId || run.sessionId, effectiveResponseId, effectiveCandidateId, true)
      finishOnce({
        type: 'stream',
        accountId,
        conversationId,
        sessionId: saved.sessionId,
        messageId,
        replyId: saved.replyId,
        text: saved.text,
        thought: saved.thought,
        tools: saved.tools,
        media: saved.media,
        richWidgets: saved.richWidgets,
        done: true,
        error: { status: 502, code: 'STREAM_INTERRUPTED', message: '回复中断，已保留收到的内容' }
      }, {
        phase: 'stream',
        outcome: 'network',
        httpStatus: 502,
        errorCode: 'STREAM_INTERRUPTED'
      })
      return
    }
    if (isRealGeminiWebResponseId(lastResponseId) && lastResponseId !== opts.preSendCursor?.responseId) {
      commitTurnCursorOnce(run.sessionId, lastResponseId, lastCandidateId || undefined, true)
    }
    throw error
  } finally {
    streamFinished = true
    clearFirstOutputTimer()
    clearStallCheck()
    clearTimeout(overallTimer)
    transport.abort()
    if (reader) {
      try {
        void reader.cancel().catch(() => undefined)
      } finally {
        reader.releaseLock()
      }
    } else if (!body.locked) {
      void body.cancel().catch(() => undefined)
    }
  }
}

/**
 * Fallback when the streaming transport closes early, stalls, or omits frames: read the
 * conversation's own bootstrap history (read-only) and match strictly after the pre-send cursor.
 */
async function recoverGeminiWebReplyFromHistory(
  accountId: string,
  conversationId: string,
  messageId: string,
  sessionId: string | undefined,
  promptText: string,
  fallbackReplyId: string,
  signal: AbortSignal,
  opts?: {
    preSendResponseId?: string
    preSendCandidateId?: string
    expectedResponseId?: string
    expectedCandidateId?: string
    isExistingSession?: boolean
    prepared?: PreparedGeminiWebSession
    maxAttempts?: number
    onCheck?: (result: string) => void
    onError?: (error: unknown) => void
  }
): Promise<GeminiWebRecoveryMatch | null> {
  if (!sessionId) return null
  const maxAttempts = opts?.maxAttempts ?? 3
  const normalizedPrompt = promptText.trim()
  const hasBoundary = Boolean(opts?.preSendResponseId || opts?.preSendCandidateId)
  const matchesPrompt = (m: { role: string; text: string; media?: unknown[] }) =>
    m.role === 'user' &&
    (normalizedPrompt ? m.text.trim() === normalizedPrompt : !m.text.trim() && Boolean(m.media?.length))

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted()
    if (attempt > 0) await sleep(1200 * attempt, undefined, { signal })
    const transcript = await fetchGeminiWebConversation(accountId, sessionId, {
      prepared: opts?.prepared,
      signal,
      readOnly: true
    }).catch((error) => {
      const uncommitted = !opts?.isExistingSession && error instanceof GeminiWebRpcError && error.code === 'RPC_ERROR_SLOT'
      opts?.onError?.(error)
      opts?.onCheck?.(uncommitted ? 'UNCOMMITTED_NEW_CHAT' : 'HISTORY_ERROR')
      throw error
    })
    signal.throwIfAborted()

    opts?.onCheck?.('BOUNDARY_MISSING')
    let startIdx = 0
    if (opts?.preSendResponseId) {
      const prevUserIdx = transcript.messages.findIndex((m) => m.role === 'user' && m.id === opts.preSendResponseId)
      if (prevUserIdx < 0) continue
      startIdx = prevUserIdx + 1
      // Skip any assistant replies belonging to the pre-send turn itself.
      while (startIdx < transcript.messages.length && transcript.messages[startIdx]!.role === 'assistant') {
        startIdx += 1
      }
    } else if (opts?.preSendCandidateId) {
      const prevAstIdx = transcript.messages.findIndex((m) => m.role === 'assistant' && m.id === opts.preSendCandidateId)
      if (prevAstIdx < 0) continue
      startIdx = prevAstIdx + 1
    }

    const tail = transcript.messages.slice(startIdx)
    opts?.onCheck?.(tail.length ? 'TURN_MISMATCH' : 'NO_NEW_TURN')
    let promptIdx = -1
    if (opts?.expectedResponseId) {
      promptIdx = tail.findIndex((m) => m.role === 'user' && m.id === opts.expectedResponseId)
    } else if (opts?.expectedCandidateId) {
      // Find the user turn whose bounded assistant slice contains the expected real rc_.
      const candIdx = tail.findIndex((m) => m.role === 'assistant' && m.id === opts.expectedCandidateId)
      if (candIdx >= 0) {
        for (let i = candIdx - 1; i >= 0; i--) {
          if (tail[i]!.role === 'user') {
            promptIdx = i
            break
          }
        }
      }
    } else {
      // Without r_/rc_, require a reliable boundary (or new chat) AND a unique new user turn.
      if (opts?.isExistingSession && !hasBoundary) continue
      const userIndices: number[] = []
      for (let i = 0; i < tail.length; i++) {
        if (tail[i]!.role === 'user') userIndices.push(i)
      }
      if (userIndices.length !== 1) continue
      const onlyIdx = userIndices[0]!
      if (!matchesPrompt(tail[onlyIdx]!)) continue
      promptIdx = onlyIdx
    }
    if (promptIdx < 0) continue

    const matchedUser = tail[promptIdx]!
    const afterPrompt = tail.slice(promptIdx + 1)
    const nextUserOffset = afterPrompt.findIndex((m) => m.role === 'user')
    const turnMessages = nextUserOffset >= 0 ? afterPrompt.slice(0, nextUserOffset) : afterPrompt
    const candidates = turnMessages.filter((m) =>
      m.role === 'assistant' &&
      (m.text.trim() || m.media?.length) &&
      (!opts?.preSendCandidateId || m.id !== opts.preSendCandidateId)
    )
    const reply = opts?.expectedCandidateId
      ? candidates.find((m) => m.id === opts.expectedCandidateId)
      : candidates[0]
    if (!reply) {
      if (transcript.historySource === 'rpc' && !transcript.partialHistory && matchesPrompt(matchedUser) && !candidates.length) {
        opts?.onCheck?.('PROMPT_ONLY')
      }
      continue
    }
    opts?.onCheck?.('MATCHED')
    const realCursor: GeminiWebTurnCursor | undefined =
      isRealGeminiWebResponseId(matchedUser.id) && isRealGeminiWebCandidateId(reply.id)
        ? { conversationId: sessionId, responseId: matchedUser.id, candidateId: reply.id }
        : undefined
    return {
      event: {
        type: 'stream',
        accountId,
        conversationId,
        sessionId,
        messageId,
        replyId: fallbackReplyId || (isRealGeminiWebCandidateId(reply.id) ? `geminiweb_${reply.id}` : `geminiweb_reply_${messageId}`),
        text: reply.text,
        done: true,
        thought: reply.thought,
        tools: reply.tools,
        media: reply.media,
        richWidgets: reply.richWidgets
      },
      cursor: realCursor,
      authoritative: transcript.historySource === 'rpc' && !transcript.partialHistory && matchesPrompt(matchedUser)
    }
  }
  return null
}
