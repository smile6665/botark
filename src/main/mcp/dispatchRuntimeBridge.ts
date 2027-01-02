import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain, type WebContents } from 'electron'
import {
  DISPATCH_ACTIVE_RUN_PHASES,
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  DISPATCH_MUSE_ACCOUNTS_MAX_LIST,
  type DispatchActiveRunKind,
  type DispatchActiveRunPhase,
  type DispatchMuseAccountSnapshot,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse,
  type DispatchRoomMessageRole,
  type DispatchRoomMessageSnapshot,
  type DispatchRoomMessagesSnapshot,
  type DispatchRoomSnapshot,
  type DispatchRoomSnapshotMember,
  type DispatchRoomTaskResult,
  type DispatchRunLifecycleEvent
} from '@shared/dispatchMcp'
import {
  ActiveRunsRegistry,
  isValidActiveRunId,
  type ActiveRunRecord
} from './activeRuns'
import {
  DISPATCH_ROOM_ID_MAX_CHARS,
  DISPATCH_ROOM_SCAN_LIMIT,
  DISPATCH_ROOMS_MAX_LIST,
  formatDelegatedRoomReply,
  isValidDispatchRoomId
} from './dispatchRooms'
import { isValidDispatchTargetIdPart } from './dispatchStore'

export const DISPATCH_RUNTIME_REQUEST_TIMEOUT_MS = 3_000
/** Room orchestration can span several bot turns; align with `DISPATCH_MAX_WAIT_MS` plus slack. */
export const DISPATCH_ROOM_TASK_TIMEOUT_MS = 125_000
const MAX_ROOM_MEMBERS = 64
const MAX_ROOM_TASK_MESSAGES = 200

const VALID_PHASES: ReadonlySet<string> = new Set<DispatchActiveRunPhase>(DISPATCH_ACTIVE_RUN_PHASES)
const VALID_ROLES: ReadonlySet<string> = new Set<DispatchRoomMessageRole>(['user', 'assistant', 'member'])

let registrySingleton: ActiveRunsRegistry | undefined
let registered = false
const attachedContents = new Map<number, WebContents>()
const pendingRequests = new Map<
  string,
  { contents: WebContents; op: DispatchRendererRuntimeRequest['op']; finish: (response: DispatchRendererRuntimeResponse) => void }
>()

/** Process-wide Active Runs Registry shared by the Dispatch MCP server and the renderer bridge. */
export function getActiveRunsRegistry(): ActiveRunsRegistry {
  if (!registrySingleton) registrySingleton = new ActiveRunsRegistry()
  return registrySingleton
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function str(raw: unknown, maxChars: number): string {
  return typeof raw === 'string' ? raw.trim().slice(0, maxChars) : ''
}

function optionalStr(raw: unknown, maxChars: number): string | undefined {
  const value = str(raw, maxChars)
  return value || undefined
}

/** Validate an untrusted renderer -> main run lifecycle event. */
export function sanitizeRunLifecycleEvent(raw: unknown): DispatchRunLifecycleEvent | undefined {
  if (!isRecord(raw)) return undefined
  if (raw['op'] === 'end') {
    const runId = raw['runId']
    return isValidActiveRunId(runId) ? { op: 'end', runId: runId.trim() } : undefined
  }
  if (raw['op'] !== 'upsert' || !isRecord(raw['run'])) return undefined
  const run = raw['run']
  const runId = run['runId']
  const kind = run['kind']
  const phase = run['phase']
  if (!isValidActiveRunId(runId)) return undefined
  if (kind !== 'bot' && kind !== 'room') return undefined
  if (typeof phase !== 'string' || !VALID_PHASES.has(phase)) return undefined
  const accountId = optionalStr(run['accountId'], 256)
  const agentId = optionalStr(run['agentId'], 256)
  const roomId = optionalStr(run['roomId'], DISPATCH_ROOM_ID_MAX_CHARS)
  const sessionId = optionalStr(run['sessionId'], 256)
  const lastSummary = optionalStr(run['lastSummary'], 400)
  const startedAt =
    typeof run['startedAt'] === 'number' && Number.isFinite(run['startedAt']) && run['startedAt'] > 0
      ? run['startedAt']
      : undefined
  return {
    op: 'upsert',
    run: {
      runId: runId.trim(),
      kind: kind as DispatchActiveRunKind,
      botId: str(run['botId'], 256),
      botName: str(run['botName'], 160),
      platformId: str(run['platformId'], 64),
      ...(accountId ? { accountId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(roomId ? { roomId } : {}),
      ...(sessionId ? { sessionId } : {}),
      phase: phase as DispatchActiveRunPhase,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(lastSummary ? { lastSummary } : {})
    }
  }
}

/** Validate an untrusted renderer -> main room list snapshot (main re-applies public whitelisting later). */
export function sanitizeRoomSnapshots(raw: unknown): DispatchRoomSnapshot[] {
  if (!Array.isArray(raw)) return []
  const out: DispatchRoomSnapshot[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const roomId = item['roomId']
    if (!isValidDispatchRoomId(roomId)) continue
    const rawMembers = Array.isArray(item['members']) ? item['members'] : []
    const members: DispatchRoomSnapshotMember[] = []
    for (const rawMember of rawMembers.slice(0, MAX_ROOM_MEMBERS)) {
      if (!isRecord(rawMember)) continue
      const botId = str(rawMember['botId'], 256)
      if (!botId) continue
      const agentId = optionalStr(rawMember['agentId'], 256)
      members.push({
        botId,
        name: str(rawMember['name'], 160) || botId,
        platformId: str(rawMember['platformId'], 64) || 'unknown',
        online: rawMember['online'] === true,
        accountId: str(rawMember['accountId'], 256),
        ...(agentId ? { agentId } : {})
      })
    }
    const lastActivityAt =
      typeof item['lastActivityAt'] === 'number' && Number.isFinite(item['lastActivityAt']) && item['lastActivityAt'] > 0
        ? item['lastActivityAt']
        : undefined
    out.push({
      roomId: roomId.trim(),
      name: str(item['name'], 200) || 'Room',
      mode: item['mode'] === 'manual' ? 'manual' : 'auto',
      members,
      messageCount:
        typeof item['messageCount'] === 'number' && Number.isFinite(item['messageCount']) && item['messageCount'] >= 0
          ? Math.floor(item['messageCount'])
          : 0,
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
    })
    if (out.length >= DISPATCH_ROOMS_MAX_LIST) break
  }
  return out
}

/** Validate an untrusted renderer -> main Meta Muse account list (account ids re-checked against target id rules). */
export function sanitizeMuseAccountSnapshots(raw: unknown): DispatchMuseAccountSnapshot[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DispatchMuseAccountSnapshot[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const accountId = item['accountId']
    if (!isValidDispatchTargetIdPart(accountId)) continue
    const id = accountId.trim()
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ accountId: id, label: str(item['label'], 160) || id })
    if (out.length >= DISPATCH_MUSE_ACCOUNTS_MAX_LIST) break
  }
  return out
}

/** Validate an untrusted renderer -> main room message window. `null` = room not found; `undefined` = malformed. */
export function sanitizeRoomMessagesSnapshot(raw: unknown): DispatchRoomMessagesSnapshot | null | undefined {
  if (raw === null) return null
  if (!isRecord(raw) || !isValidDispatchRoomId(raw['roomId'])) return undefined
  const rawMessages = Array.isArray(raw['messages']) ? raw['messages'] : []
  const messages: DispatchRoomMessageSnapshot[] = []
  for (const item of rawMessages.slice(-DISPATCH_ROOM_SCAN_LIMIT)) {
    if (!isRecord(item) || !isValidDispatchRoomId(item['id'])) continue
    const authorBotId = optionalStr(item['authorBotId'], 256)
    const role = typeof item['role'] === 'string' && VALID_ROLES.has(item['role'])
      ? (item['role'] as DispatchRoomMessageRole)
      : authorBotId
        ? 'assistant'
        : 'user'
    const createdAt =
      typeof item['createdAt'] === 'number' && Number.isFinite(item['createdAt']) && item['createdAt'] > 0
        ? item['createdAt']
        : undefined
    messages.push({
      id: (item['id'] as string).trim(),
      author: str(item['author'], 200),
      ...(authorBotId ? { authorBotId } : {}),
      role,
      ...(createdAt !== undefined ? { createdAt } : {}),
      text: typeof item['text'] === 'string' ? item['text'].slice(0, 64 * 1024) : '',
      ...(item['notice'] === true ? { notice: true } : {}),
      ...(item['localOnly'] === true ? { localOnly: true } : {}),
      ...(item['hasMedia'] === true ? { hasMedia: true } : {})
    })
  }
  return { roomId: (raw['roomId'] as string).trim(), messages, hasMore: raw['hasMore'] === true }
}

/** Validate an untrusted renderer -> main delegated room-task result. */
export function sanitizeRoomTaskResult(raw: unknown): DispatchRoomTaskResult | undefined {
  if (!isRecord(raw) || !isValidDispatchRoomId(raw['roomId'])) return undefined
  const page = sanitizeRoomMessagesSnapshot({
    roomId: raw['roomId'],
    messages: Array.isArray(raw['messages']) ? raw['messages'].slice(-MAX_ROOM_TASK_MESSAGES) : [],
    hasMore: false
  })
  if (!page) return undefined
  return {
    roomId: page.roomId,
    roomName: str(raw['roomName'], 200) || 'Room',
    messages: page.messages,
    ...(raw['paused'] === true ? { paused: true } : {})
  }
}

let ownerProvider: (() => BrowserWindow | null) | undefined

/** Primary desktop window `WebContents` (the only renderer trusted to report runs or answer runtime queries). */
function findRendererContents(): WebContents | undefined {
  if (ownerProvider) {
    const win = ownerProvider()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return undefined
    return win.webContents
  }
  const windows = typeof BrowserWindow.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []
  return windows.find((win) => !win.isDestroyed() && !win.webContents.isDestroyed())?.webContents
}

/**
 * Require the primary desktop window's own main frame (mirrors `dispatchIpc.ts` / `outboxIpc.ts`):
 * rejects other windows/webviews, subframes, and events with a missing `senderFrame`.
 */
function isMainFrameSender(event: { sender: WebContents; senderFrame?: unknown }): boolean {
  const primary = findRendererContents()
  const contents = event.sender
  if (!primary || !contents || contents !== primary || contents.isDestroyed?.()) return false
  return Boolean(event.senderFrame) && event.senderFrame === contents.mainFrame
}

function attachCleanup(contents: WebContents): void {
  if (attachedContents.get(contents.id) === contents) return
  attachedContents.set(contents.id, contents)
  const onGone = (): void => {
    if (attachedContents.get(contents.id) === contents) attachedContents.delete(contents.id)
    registrySingleton?.clearOwner(contents.id)
    for (const pending of [...pendingRequests.values()]) {
      if (pending.contents === contents) {
        pending.finish({ op: pending.op, ok: false, error: 'unavailable', message: 'Desktop renderer is unavailable' })
      }
    }
  }
  contents.once?.('destroyed', onGone)
  contents.on?.('did-start-loading', () => {
    // Subframe loads (e.g. blob: PDF iframes with `plugins: true`) must not purge live runs.
    if (contents.isLoadingMainFrame?.() === false) return
    // A main-frame reload drops every renderer-side run; purge so nothing leaks as phantom active runs.
    registrySingleton?.clearOwner(contents.id)
  })
}

function unavailable(op: DispatchRendererRuntimeRequest['op']): DispatchRendererRuntimeResponse {
  return { op, ok: false, error: 'unavailable', message: 'Desktop renderer is unavailable' }
}

/** Send a bounded request/response command to the desktop renderer. */
export function requestRendererRuntime(
  request: DispatchRendererRuntimeRequest,
  opts: { timeoutMs?: number } = {}
): Promise<DispatchRendererRuntimeResponse> {
  const contents = findRendererContents()
  if (!contents) return Promise.resolve(unavailable(request.op))
  attachCleanup(contents)
  const requestId = randomUUID()
  const timeoutMs = Math.max(1, opts.timeoutMs ?? DISPATCH_RUNTIME_REQUEST_TIMEOUT_MS)
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(unavailable(request.op)), timeoutMs)
    timer.unref?.()
    const finish = (response: DispatchRendererRuntimeResponse): void => {
      clearTimeout(timer)
      pendingRequests.delete(requestId)
      resolve(response)
    }
    pendingRequests.set(requestId, { contents, op: request.op, finish })
    try {
      contents.send(DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL, requestId, request)
    } catch {
      finish(unavailable(request.op))
    }
  })
}

export async function listRendererRooms(): Promise<DispatchRoomSnapshot[]> {
  const response = await requestRendererRuntime({ op: 'list_rooms' })
  if (!response.ok || response.op !== 'list_rooms') return []
  return sanitizeRoomSnapshots(response.rooms)
}

/** List configured Meta Muse accounts from the desktop renderer store (ids + labels only). */
export async function listRendererMuseAccounts(): Promise<DispatchMuseAccountSnapshot[]> {
  const response = await requestRendererRuntime({ op: 'list_muse_accounts' })
  if (!response.ok || response.op !== 'list_muse_accounts') return []
  return sanitizeMuseAccountSnapshots(response.accounts)
}

/**
 * Fetch a raw room-message window from the renderer.
 * Returns `undefined` when the renderer is unavailable and `null` when the room does not exist.
 */
export async function getRendererRoomMessages(
  roomId: string,
  opts: { limit: number; before?: string }
): Promise<DispatchRoomMessagesSnapshot | null | undefined> {
  const response = await requestRendererRuntime({
    op: 'get_room_messages',
    roomId,
    limit: opts.limit,
    ...(opts.before ? { before: opts.before } : {})
  })
  if (!response.ok || response.op !== 'get_room_messages') return undefined
  return sanitizeRoomMessagesSnapshot(response.page)
}

/** Ask the renderer to abort an in-flight room turn (`stopRoom`) or direct bot send (`cancelGeneration`). */
export async function stopRendererRun(
  run: Pick<ActiveRunRecord, 'runId' | 'kind' | 'roomId' | 'botId'>
): Promise<{ ok: boolean; stopped: boolean; message?: string }> {
  const response = await requestRendererRuntime({
    op: 'stop_run',
    runId: run.runId,
    kind: run.kind,
    ...(run.roomId ? { roomId: run.roomId } : {}),
    ...(run.botId ? { botId: run.botId } : {})
  })
  if (!response.ok || response.op !== 'stop_run') {
    return { ok: false, stopped: false, message: !response.ok ? response.message : 'Desktop renderer is unavailable' }
  }
  return { ok: true, stopped: response.stopped }
}

/**
 * Delegate one task into a local collaboration room via the renderer's room orchestration path (#376).
 * Aborting `signal` (token revocation, `stop_run`, timeout, connector stop) immediately asks the
 * renderer to stop the room run **only if** it is still owned by this delegation's `runTag`, so an
 * unrelated user turn in the same room is never interrupted.
 */
export async function runRendererRoomTask(roomId: string, task: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const runTag = `dispatch-room:${randomUUID()}`
  let rejectAborted!: (reason: unknown) => void
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject
  })
  // Keep the rejection handler attached so an abort after the race settles is never unhandled.
  aborted.catch(() => undefined)
  const onAbort = (): void => {
    void requestRendererRuntime({ op: 'stop_run', runId: runTag, kind: 'room', roomId }).catch(() => undefined)
    rejectAborted(signal.reason ?? new Error('Delegated room task aborted.'))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let response: DispatchRendererRuntimeResponse
  try {
    response = await Promise.race([
      requestRendererRuntime({ op: 'run_room_task', roomId, task, runTag }, { timeoutMs: DISPATCH_ROOM_TASK_TIMEOUT_MS }),
      aborted
    ])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  signal.throwIfAborted()
  if (!response.ok || response.op !== 'run_room_task') {
    const message = !response.ok && response.message ? response.message : 'Desktop renderer is unavailable.'
    throw new Error(message)
  }
  const result = sanitizeRoomTaskResult(response.result)
  if (!result) throw new Error('The desktop renderer returned a malformed room task result.')
  const reply = formatDelegatedRoomReply(result)
  if (reply.trim()) return reply
  if (result.paused) {
    throw new Error(
      'The room paused on its round, relay, or stall guard before producing a reply. Continue the room in BotArk.'
    )
  }
  throw new Error('The room did not produce a text reply.')
}

/** Register main-side IPC listeners for renderer run events and runtime responses (idempotent). */
export function registerDispatchRuntimeIpc(owner?: () => BrowserWindow | null): void {
  if (owner) ownerProvider = owner
  if (registered || typeof ipcMain.on !== 'function') return
  registered = true

  ipcMain.on(DISPATCH_MCP_RUN_EVENT_CHANNEL, (event, payload: unknown) => {
    if (!isMainFrameSender(event)) return
    const parsed = sanitizeRunLifecycleEvent(payload)
    if (!parsed) return
    attachCleanup(event.sender)
    const registry = getActiveRunsRegistry()
    if (parsed.op === 'end') {
      const existing = registry.getRecord(parsed.runId)
      // A renderer may only end runs it reported itself.
      if (existing && existing.ownerWebContentsId === event.sender.id) registry.end(parsed.runId)
      return
    }
    const existing = registry.getRecord(parsed.run.runId)
    // Never let a renderer overwrite a main-process-owned run (e.g. a delegated Dispatch task).
    if (existing && existing.source === 'main') return
    registry.upsert(parsed.run, { source: 'renderer', ownerWebContentsId: event.sender.id })
  })

  ipcMain.on(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL, (event, requestId: unknown, response: unknown) => {
    if (typeof requestId !== 'string') return
    if (!isMainFrameSender(event)) return
    const pending = pendingRequests.get(requestId)
    if (!pending || pending.contents !== event.sender) return
    if (!isRecord(response) || response['op'] !== pending.op || typeof response['ok'] !== 'boolean') {
      pending.finish(unavailable(pending.op))
      return
    }
    pending.finish(response as DispatchRendererRuntimeResponse)
  })
}

/** Clear renderer-owned runs, fail pending requests, and drop the registry (connector stop / shutdown). */
export function clearDispatchRuntimeState(): void {
  for (const pending of [...pendingRequests.values()]) pending.finish(unavailable(pending.op))
  pendingRequests.clear()
  registrySingleton?.clear()
}

/**
 * Test hook: drop the registry and pending requests. IPC listeners stay registered for the
 * process lifetime (they resolve the registry lazily via `getActiveRunsRegistry()`).
 */
export function resetDispatchRuntimeForTests(): void {
  clearDispatchRuntimeState()
  attachedContents.clear()
  registrySingleton = undefined
}
