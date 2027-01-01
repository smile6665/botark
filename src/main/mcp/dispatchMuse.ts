/**
 * Opt-in Meta Muse delegation runner for Dispatch MCP (#376).
 *
 * Two modes share the exact same fail-closed proxy, sign-in, Sentinel-approval, and abort handling:
 *
 * **Fresh mode (default — `bot:meta-muse:<accountId>`)**:
 * - Every delegated task allocates a **brand-new** Muse session via `session.start`
 *   (`{ origin: 'fresh', lifecycle: 'persistent' }`) with **no** prior session id, and sends
 *   only the single delegated task text into that session.
 * - It never lists sessions, never reads the user's active Muse session id, never reads BotArk
 *   chat messages, and never reads `chat.history` for any pre-existing session (`streamChat`'s
 *   own reply-recovery read is scoped strictly to the freshly created session id).
 *
 * **Continue mode (explicit per-conversation opt-in — `session:meta-muse:<accountId>:<sessionId>`)**:
 * - Available only for a conversation the user individually allowlisted in Settings. There is no
 *   wildcard and existing `bot` targets never gain continue access.
 * - Sends **only** the new task text (`chat.stream` with that exact `session_id`, zero
 *   `session.start` calls). The external agent benefits from Muse's server-side continuity; BotArk
 *   never dumps conversation history to the caller and returns only the reply produced after this
 *   delegation (`strictTurnHistory` forbids timestamp-based backfill of earlier bubbles).
 * - Never falls back to a fresh draft when Muse rejects the session (`allowSessionFallback: false`);
 *   a deleted/expired upstream conversation fails cleanly with `session_not_found`.
 * - Single-flight per `(accountId, sessionId)`: refuses with `session_busy` when another delegation
 *   to that session is in flight or the user has an interactive BotArk turn open on that session.
 *
 * **Shared invariants (both modes)**:
 * - Runs entirely in the main process against the shared native Noise gateway: never touches
 *   `MuseSessionManager.activeStreams` (single-flight per account, would supersede the user's open
 *   turn), never mutates `session.activeSessionId`, and emits no renderer stream events.
 * - Muse Sentinel approvals fail closed: an externally delegated turn that hits `needs_approval`
 *   is immediately cancelled upstream (`chat.cancel`) and fails with `MUSE_DISPATCH_APPROVAL_ERROR`
 *   instead of waiting on or granting a dangerous operation. Zero `egress.approval.decide` calls.
 * - Per-account proxy resolution is fail-closed before any Muse network I/O.
 * - Aborting `signal` (token revocation/rotation, `stop_run`, timeout, connector stop) cancels
 *   the Muse run upstream via `chat.cancel` for that exact session id.
 */
import {
  DISPATCH_MUSE_SESSIONS_MAX_LIST,
  type DispatchMuseSessionSnapshot
} from '@shared/dispatchMcp'
import {
  createMuseTurnDeadline,
  MUSE_STREAM_STOPPED,
  streamChat,
  unwrapMuseResult,
  type MuseChatChannel,
  type MuseNativeGateway
} from '../muse-native'
import { isMuseSessionLifecycleError } from '../muse-native/gateway'
import { abortable } from '../muse-native/lifecycle'
import { extractStartedSessionId, sessionsFromListResult } from '../muse-native/sessions'
import { redactProxyCredentials } from '@shared/platformConnectivity'
import { isValidDispatchSessionId } from './dispatchStore'

/** Returned to the external caller when Muse asks for a Sentinel approval mid-delegation. */
export const MUSE_DISPATCH_APPROVAL_ERROR =
  'Meta Muse requested a Sentinel approval for this task. Externally delegated Muse tasks never auto-approve; review the request in BotArk and run it interactively if needed.'

/**
 * Generic, detail-free proxy failure returned to external callers. Stored proxy plaintext (which
 * Node 24 `JSON.parse` errors can echo) and proxy credentials are never included, and the raw
 * detail is not logged.
 */
export const MUSE_DISPATCH_PROXY_ERROR =
  'Meta Muse account proxy configuration could not be read or refused the connection; direct fallback is blocked.'

/** Returned when the target conversation already has an in-flight BotArk or delegated turn. */
export const MUSE_DISPATCH_SESSION_BUSY_ERROR =
  'This Meta Muse conversation already has a turn in progress in BotArk or another delegated task. Retry after it finishes.'

/** Returned when the allowlisted Meta Muse conversation no longer exists upstream (or its id is invalid). */
export const MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR =
  'This Meta Muse conversation was not found (it may have been deleted). Remove it from the dispatch allowlist in BotArk Settings.'

export type MuseDispatchErrorCode = 'session_busy' | 'session_not_found'

/** Typed delegation failure so the MCP server can record a precise audit `errorCategory` and task `code`. */
export class MuseDispatchError extends Error {
  constructor(
    readonly code: MuseDispatchErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'MuseDispatchError'
  }
}

/** Single-flight guard: at most one external delegation per `(accountId, sessionId)` at a time. */
const activeContinuedSessions = new Set<string>()

function continuedSessionKey(accountId: string, sessionId: string): string {
  return `${accountId}\u0000${sessionId}`
}

const MUSE_ACK_SESSION_MISMATCH = 'Muse acknowledged a different chat session'
const MUSE_SESSIONS_LIST_TIMEOUT_MS = 10_000

function toExternalProxyError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason ?? error
  if (error instanceof Error && error.name === 'ProxyConfigUnreadableError') {
    return new Error(MUSE_DISPATCH_PROXY_ERROR)
  }
  const raw = error instanceof Error ? error.message : String(error)
  const redacted = redactProxyCredentials(raw)
  return new Error(redacted || MUSE_DISPATCH_PROXY_ERROR)
}

function isMissingSessionError(error: unknown): boolean {
  if (isMuseSessionLifecycleError(error)) return true
  return error instanceof Error && error.message === MUSE_ACK_SESSION_MISMATCH
}

export interface DispatchMuseClient {
  accountId: string
  nodeId: string
  gateway: MuseNativeGateway
  chat: MuseChatChannel
}

export interface DispatchMuseStreamInput {
  sessionId: string
  task: string
  onApprovalPending: () => void
  /** Runs immediately before `chat.stream` is dispatched (used to re-check session busyness). */
  beforeSend?: (signal: AbortSignal) => Promise<void>
}

export interface DispatchMuseDeps {
  /** Fail-closed per-account proxy setup; must throw before any Muse network I/O when unreadable. */
  prepareProxy?: (accountId: string) => Promise<void>
  /** True when the account partition holds a non-empty `hatch_sess` cookie. */
  isSignedIn?: (accountId: string) => Promise<boolean>
  /** Resolve the shared native Muse client for `accountId` (`undefined` = unavailable). */
  getClient?: (accountId: string) => DispatchMuseClient | undefined | Promise<DispatchMuseClient | undefined>
  /** Allocate a brand-new Muse session with no prior session id (fresh mode only). */
  startSession?: (client: DispatchMuseClient, signal: AbortSignal) => Promise<string | null>
  /**
   * Continue mode: true when the user has an interactive BotArk turn in flight on `sessionId`.
   * Must not count external delegations (those are guarded by `activeContinuedSessions`).
   */
  isSessionBusy?: (accountId: string, sessionId: string) => boolean | Promise<boolean>
  /** Stream the single task text into `sessionId` and return the assistant reply text. */
  streamTask?: (
    client: DispatchMuseClient,
    input: DispatchMuseStreamInput,
    signal: AbortSignal
  ) => Promise<string>
  /** Hard turn deadline override (ms); defaults to the native Muse turn deadline. */
  turnTimeoutMs?: number
}

async function defaultPrepareProxy(accountId: string): Promise<void> {
  const { applyProxyToPartition, loadAccountProxyUrl } = await import('../muse/accountProxy')
  // Applies the account's proxy to its Chromium partition (used by the HTTPS control plane) and
  // locks the partition to a blackhole proxy + throws `ProxyConfigUnreadableError` if unreadable.
  await applyProxyToPartition(accountId)
  // Same fail-closed check for the Node `ws` Noise socket before any connect attempt.
  await loadAccountProxyUrl(accountId)
}

async function defaultIsSignedIn(accountId: string): Promise<boolean> {
  const [{ session: electronSession }, { partitionForAccount }, { hasNonEmptyHatchSession }] = await Promise.all([
    import('electron'),
    import('../webContentsViewManager'),
    import('../muse/museLoginHelpers')
  ])
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  return hasNonEmptyHatchSession(await ses.cookies.get({ name: 'hatch_sess' }))
}

async function defaultGetClient(accountId: string): Promise<DispatchMuseClient | undefined> {
  return (await import('../muse/museIpc')).getSharedMuseNativeClient(accountId)
}

/**
 * True when the user is actively chatting in `sessionId` from BotArk: either the main-process
 * `MuseSessionManager` holds an interactive turn for it, or the renderer's Active Runs bridge
 * reports an in-flight Meta Muse bot run on that exact `(accountId, sessionId)`.
 */
async function defaultIsSessionBusy(accountId: string, sessionId: string): Promise<boolean> {
  const [{ isSharedMuseSessionBusy }, { getActiveRunsRegistry }] = await Promise.all([
    import('../muse/museIpc'),
    import('./dispatchRuntimeBridge')
  ])
  if (isSharedMuseSessionBusy(accountId, sessionId)) return true
  return getActiveRunsRegistry()
    .listRecords()
    .some(
      (run) =>
        run.source === 'renderer' &&
        run.kind === 'bot' &&
        run.platformId === 'meta-muse' &&
        run.accountId === accountId &&
        run.sessionId === sessionId
    )
}

/**
 * Create a fresh Muse session. Deliberately sends only the origin/lifecycle payload — never a
 * prior `session_id`, `thread_id`, or any history parameter.
 */
async function defaultStartSession(client: DispatchMuseClient, signal: AbortSignal): Promise<string | null> {
  const raw = await abortable(signal, () =>
    client.gateway.request(
      'session.start',
      { method: '/api/session/start', params: { origin: 'fresh', lifecycle: 'persistent' } },
      undefined,
      signal
    )
  )
  return extractStartedSessionId(unwrapMuseResult(raw))
}

async function defaultStreamTask(
  client: DispatchMuseClient,
  input: DispatchMuseStreamInput,
  signal: AbortSignal,
  turnTimeoutMs?: number
): Promise<string> {
  // Bridge the caller's abort (revocation / stop_run / timeout) into a Muse stop reason so
  // `streamChat` cancels the run upstream (`chat.cancel`) instead of leaving it running.
  const turn = new AbortController()
  const onAbort = (): void => turn.abort(MUSE_STREAM_STOPPED)
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const deadline = createMuseTurnDeadline({
    signal: turn.signal,
    ...(turnTimeoutMs !== undefined ? { timeoutMs: turnTimeoutMs } : {})
  })
  try {
    const result = await streamChat(
      client.gateway,
      client.chat,
      {
        text: input.task,
        nodeId: client.nodeId,
        sessionId: input.sessionId,
        // Each delegation owns its session (fresh: dedicated new id; continue: exclusive lock
        // plus interactive-turn check), so cancelling can never hit another turn.
        canCancel: () => true,
        // Never silently switch to a newly allocated draft session on a lifecycle rejection.
        allowSessionFallback: false,
        // Never backfill earlier bubbles from a pre-existing conversation into the reply.
        strictTurnHistory: true,
        ...(input.beforeSend ? { beforeSend: input.beforeSend } : {}),
        onApprovalPending: () => {
          input.onApprovalPending()
          turn.abort(MUSE_STREAM_STOPPED)
        }
      },
      // Deliberately discard updates: delegated replies are returned only over MCP, never
      // injected into the user's visible BotArk transcript.
      () => undefined,
      { deadline: deadline.signal }
    )
    return result.text
  } finally {
    signal.removeEventListener('abort', onAbort)
    deadline.dispose()
  }
}

/** Fail-closed proxy + sign-in + shared client connect shared by every Muse Dispatch entry point. */
async function connectMuseClient(
  accountId: string,
  signal: AbortSignal,
  deps: DispatchMuseDeps
): Promise<DispatchMuseClient> {
  const prepareProxy = deps.prepareProxy ?? defaultPrepareProxy
  const isSignedIn = deps.isSignedIn ?? defaultIsSignedIn
  const getClient = deps.getClient ?? defaultGetClient

  // Fail closed on an unreadable or refusing proxy before touching the Muse gateway.
  try {
    await abortable(signal, () => prepareProxy(accountId))
  } catch (error) {
    throw toExternalProxyError(error, signal)
  }
  if (!(await abortable(signal, () => isSignedIn(accountId)))) {
    throw new Error('Meta Muse account is not signed in. Sign in to Muse in BotArk before delegating tasks.')
  }
  signal.throwIfAborted()

  const client = await getClient(accountId)
  if (!client) {
    throw new Error('Meta Muse is unavailable because no BotArk desktop window is running.')
  }
  try {
    await abortable(signal, () => client.gateway.connect())
  } catch (error) {
    throw toExternalProxyError(error, signal)
  }
  return client
}

async function streamDelegatedTurn(
  client: DispatchMuseClient,
  sessionId: string,
  task: string,
  signal: AbortSignal,
  deps: DispatchMuseDeps,
  opts: { beforeSend?: (signal: AbortSignal) => Promise<void>; mapMissingSession: boolean }
): Promise<string> {
  const streamTask =
    deps.streamTask ??
    ((c: DispatchMuseClient, input: DispatchMuseStreamInput, turnSignal: AbortSignal) =>
      defaultStreamTask(c, input, turnSignal, deps.turnTimeoutMs))
  let approvalRequested = false
  let reply: string
  try {
    reply = await streamTask(
      client,
      {
        sessionId,
        task,
        ...(opts.beforeSend ? { beforeSend: opts.beforeSend } : {}),
        onApprovalPending: () => {
          approvalRequested = true
        }
      },
      signal
    )
  } catch (error) {
    if (approvalRequested) throw new Error(MUSE_DISPATCH_APPROVAL_ERROR)
    if (signal.aborted) throw signal.reason ?? new Error('Delegated Meta Muse task aborted.')
    if (opts.mapMissingSession && isMissingSessionError(error)) {
      throw new MuseDispatchError('session_not_found', MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR)
    }
    throw error
  }
  if (approvalRequested) throw new Error(MUSE_DISPATCH_APPROVAL_ERROR)
  signal.throwIfAborted()
  if (!reply.trim()) throw new Error('The Meta Muse bot did not return a text reply.')
  return reply
}

/**
 * Run one externally delegated task against a Meta Muse account inside a brand-new Muse session.
 * Throws on proxy failure, sign-out, missing fresh session, Sentinel approval, abort, or empty reply.
 */
export async function runDelegatedMuseTask(
  accountId: string,
  task: string,
  signal: AbortSignal,
  deps: DispatchMuseDeps = {}
): Promise<string> {
  signal.throwIfAborted()
  const startSession = deps.startSession ?? defaultStartSession
  const client = await connectMuseClient(accountId, signal, deps)

  const sessionId = await startSession(client, signal)
  signal.throwIfAborted()
  // Fail closed: never fall back to an implicit or previously active Muse session.
  if (!sessionId || !sessionId.trim()) {
    throw new Error('Meta Muse did not allocate a fresh session for the delegated task.')
  }

  return streamDelegatedTurn(client, sessionId.trim(), task, signal, deps, { mapMissingSession: false })
}

/**
 * Run one externally delegated task by appending **only** `task` to one explicitly allowlisted,
 * already-existing Meta Muse conversation (`sessionId`). Never calls `session.start`, never falls
 * back to a fresh session, and returns only the reply produced after this delegation.
 *
 * Throws `MuseDispatchError('session_busy')` when another delegation or an interactive BotArk turn
 * is already in flight on that conversation, and `MuseDispatchError('session_not_found')` when the
 * conversation id is invalid or Muse reports the conversation no longer exists.
 */
export async function runDelegatedMuseSessionTask(
  accountId: string,
  sessionId: string,
  task: string,
  signal: AbortSignal,
  deps: DispatchMuseDeps = {}
): Promise<string> {
  signal.throwIfAborted()
  const targetSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!isValidDispatchSessionId(targetSessionId)) {
    throw new MuseDispatchError('session_not_found', MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR)
  }

  // Claim the single-flight slot synchronously (before any await) so two concurrent delegations
  // to the same conversation can never both proceed.
  const lockKey = continuedSessionKey(accountId, targetSessionId)
  if (activeContinuedSessions.has(lockKey)) {
    throw new MuseDispatchError('session_busy', MUSE_DISPATCH_SESSION_BUSY_ERROR)
  }
  activeContinuedSessions.add(lockKey)
  try {
    const isSessionBusy = deps.isSessionBusy ?? defaultIsSessionBusy
    const assertIdle = async (): Promise<void> => {
      if (await abortable(signal, async () => isSessionBusy(accountId, targetSessionId))) {
        throw new MuseDispatchError('session_busy', MUSE_DISPATCH_SESSION_BUSY_ERROR)
      }
    }
    await assertIdle()
    const client = await connectMuseClient(accountId, signal, deps)
    // Re-check immediately before dispatching `chat.stream` to close the connect-time window.
    return await streamDelegatedTurn(client, targetSessionId, task, signal, deps, {
      beforeSend: assertIdle,
      mapMissingSession: true
    })
  } finally {
    activeContinuedSessions.delete(lockKey)
  }
}

/**
 * List the signed-in account's existing Meta Muse conversations (`sessions.list`) for the Settings
 * continuation picker and `list_agents` title resolution. Uses the same fail-closed proxy and
 * sign-in gates as delegation; throws on proxy/sign-in/unavailability so callers can distinguish
 * "unavailable" from "no conversations".
 */
export async function listDispatchMuseSessions(
  accountId: string,
  deps: DispatchMuseDeps = {},
  signal: AbortSignal = new AbortController().signal
): Promise<DispatchMuseSessionSnapshot[]> {
  signal.throwIfAborted()
  const client = await connectMuseClient(accountId, signal, deps)
  const raw = await abortable(signal, () =>
    client.gateway.request('sessions.list', {}, MUSE_SESSIONS_LIST_TIMEOUT_MS, signal)
  )
  const sessions = sessionsFromListResult(unwrapMuseResult(raw))
  const seen = new Set<string>()
  const out: DispatchMuseSessionSnapshot[] = []
  for (const session of sessions) {
    const id = typeof session.id === 'string' ? session.id.trim() : ''
    if (!isValidDispatchSessionId(id) || seen.has(id)) continue
    seen.add(id)
    const updatedAtMs =
      typeof session.updatedAtMs === 'number' && Number.isFinite(session.updatedAtMs) && session.updatedAtMs > 0
        ? session.updatedAtMs
        : undefined
    out.push({
      sessionId: id,
      title: session.title,
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {})
    })
    if (out.length >= DISPATCH_MUSE_SESSIONS_MAX_LIST) break
  }
  return out
}
