import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus, PlatformId } from '@adapters/types'
import {
  DISPATCH_MUSE_ACCOUNTS_MAX_LIST,
  DISPATCH_ROOM_SCAN_LIMIT,
  DISPATCH_ROOMS_MAX_LIST,
  type DispatchActiveRunEventInput,
  type DispatchActiveRunKind,
  type DispatchActiveRunPhase,
  type DispatchMuseAccountSnapshot,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse,
  type DispatchRoomMessageRole,
  type DispatchRoomMessageSnapshot,
  type DispatchRoomMessagesSnapshot,
  type DispatchRoomSnapshot,
  type DispatchRunLifecycleEvent
} from '@shared/dispatchMcp'
import { getBridge } from '@/lib/bridge'
import { isHumanRoomMessage, type CollabRoom, type RoomMember, type RoomMessage } from '@/rooms/model'
import {
  isRoomRunning,
  setRoomRunObserver,
  stopRoom,
  stopRoomIfOwned,
  submitDelegatedRoomTask,
  useRooms,
  type RoomRunLifecycleEvent
} from '@/rooms/roomStore'
import { setBotDeliveryObserver, useBotStore, type BotDeliveryLifecycleEvent } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'

const MAX_ROOM_MEMBERS = 64
const ACTIVITY_HEARTBEAT_MIN_MS = 1_000

function isOnlineStatus(status: ConnectionStatus | undefined): boolean {
  return status === 'online' || status === 'attention'
}

function memberOnline(
  member: RoomMember,
  accounts: Record<string, BotAccount | undefined>,
  getAdapterStatus?: (platform: PlatformId, accountId: string) => ConnectionStatus | undefined
): boolean {
  const adapterStatus = getAdapterStatus?.(member.platform, member.accountId)
  if (adapterStatus !== undefined) return isOnlineStatus(adapterStatus)
  return isOnlineStatus(accounts[member.accountId]?.status)
}

/**
 * Project local collaboration rooms into the whitelisted snapshot sent to the main process.
 * Never copies `branchOrigin`, parent ids, member cursors, session ids, `hermesSessionKey`,
 * `briefKey`, Slack channel/thread bindings, room memory, or avatars. PeerSync multi-owner
 * rooms live in a separate store and are therefore excluded by construction.
 */
export function projectRoomSnapshots(
  rooms: readonly CollabRoom[],
  accounts: Record<string, BotAccount | undefined>,
  getAdapterStatus?: (platform: PlatformId, accountId: string) => ConnectionStatus | undefined
): DispatchRoomSnapshot[] {
  const out: DispatchRoomSnapshot[] = []
  for (const room of rooms) {
    if (!room || typeof room.id !== 'string' || !room.id) continue
    const members = room.members.slice(0, MAX_ROOM_MEMBERS).map((member) => ({
      botId: member.botId,
      name: member.name,
      platformId: member.platform,
      online: memberOnline(member, accounts, getAdapterStatus),
      accountId: member.accountId,
      ...(member.agentId ? { agentId: member.agentId } : {})
    }))
    const lastMessageAt = room.messages.at(-1)?.createdAt
    const lastActivityAt =
      typeof lastMessageAt === 'number' && Number.isFinite(lastMessageAt) && lastMessageAt > 0
        ? lastMessageAt
        : typeof room.createdAt === 'number' && Number.isFinite(room.createdAt) && room.createdAt > 0
          ? room.createdAt
          : undefined
    out.push({
      roomId: room.id,
      name: room.title || 'Room',
      mode: room.mode === 'manual' ? 'manual' : 'auto',
      members,
      messageCount: room.messages.length,
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {})
    })
    if (out.length >= DISPATCH_ROOMS_MAX_LIST) break
  }
  return out
}

/**
 * Project configured Meta Muse accounts into the whitelisted `{ accountId, label }` snapshot used
 * by the Dispatch target catalog (#376). Never copies login fingerprints (`importKey`), cookies,
 * session ids, status detail, or any chat content.
 */
export function projectMuseAccountSnapshots(
  accounts: Record<string, BotAccount | undefined>
): DispatchMuseAccountSnapshot[] {
  const seen = new Set<string>()
  const out: DispatchMuseAccountSnapshot[] = []
  for (const account of Object.values(accounts)) {
    if (!account || account.platformId !== 'meta-muse') continue
    const accountId = typeof account.id === 'string' ? account.id.trim() : ''
    if (!accountId || seen.has(accountId)) continue
    seen.add(accountId)
    const label = (account.label || account.displayName || account.handle || accountId).trim() || accountId
    out.push({ accountId, label })
    if (out.length >= DISPATCH_MUSE_ACCOUNTS_MAX_LIST) break
  }
  return out
}

function messageRole(message: RoomMessage): DispatchRoomMessageRole {
  if (message.authorBotId) return 'assistant'
  if (isHumanRoomMessage(message)) return message.author === 'User' ? 'user' : 'member'
  return 'member'
}

/**
 * Project a raw window of up to `DISPATCH_ROOM_SCAN_LIMIT` room messages ending strictly
 * before `before` (or the transcript tail). Returns `null` when the room does not exist.
 * Media payloads, references, and internal provenance fields are dropped here; the main
 * process independently re-applies every exclusion, redaction, and size cap.
 */
export function projectRoomMessagesPage(
  rooms: readonly CollabRoom[],
  roomId: string,
  opts: { before?: string; scanLimit?: number } = {}
): DispatchRoomMessagesSnapshot | null {
  const room = rooms.find((candidate) => candidate.id === roomId)
  if (!room) return null
  let end = room.messages.length
  if (opts.before) {
    const cursorIndex = room.messages.findIndex((message) => message.id === opts.before)
    if (cursorIndex < 0) return { roomId, messages: [], hasMore: false }
    end = cursorIndex
  }
  const scanLimit = Math.max(1, opts.scanLimit ?? DISPATCH_ROOM_SCAN_LIMIT)
  const start = Math.max(0, end - scanLimit)
  const messages: DispatchRoomMessageSnapshot[] = room.messages.slice(start, end).map((message) => ({
    id: message.id,
    author: message.author,
    ...(message.authorBotId ? { authorBotId: message.authorBotId } : {}),
    role: messageRole(message),
    ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) && message.createdAt > 0
      ? { createdAt: message.createdAt }
      : {}),
    text: message.text ?? '',
    ...(message.notice === true ? { notice: true } : {}),
    ...(message.localOnly === true ? { localOnly: true } : {}),
    ...(message.media && message.media.length > 0 ? { hasMedia: true } : {})
  }))
  return { roomId, messages, hasMore: start > 0 }
}

/* -------------------------------------------------------------------------- */
/* Live-run tracker                                                           */
/* -------------------------------------------------------------------------- */

interface TrackedRun {
  runId: string
  kind: DispatchActiveRunKind
  botId: string
  roomId?: string
  phase: DispatchActiveRunPhase
  summary?: string
  startedAt: number
  deliveries: number
  pushedSig?: string
  lastPushAt: number
}

export interface DispatchRunTrackerDeps {
  push: (event: DispatchRunLifecycleEvent) => void
  getBots: () => readonly Bot[]
  getAccounts: () => Record<string, BotAccount | undefined>
  getRooms: () => readonly CollabRoom[]
  getSpeakers: () => Record<string, string | undefined>
  isBotGenerating: (bot: Bot) => boolean
  now?: () => number
}

export interface DispatchRunTracker {
  onRoomEvent(event: RoomRunLifecycleEvent): void
  onBotDeliveryEvent(event: BotDeliveryLifecycleEvent): void
  reconcile(): void
  /** Push `end` for every tracked run (used when the bridge stops). */
  flushEnd(): void
  readonly size: number
}

export function createDispatchRunTracker(deps: DispatchRunTrackerDeps): DispatchRunTracker {
  const runs = new Map<string, TrackedRun>()
  const clock = deps.now ?? Date.now

  const resolveBotRun = (run: TrackedRun): DispatchActiveRunEventInput | undefined => {
    const bot = deps.getBots().find((candidate) => candidate.id === run.botId)
    if (!bot) return undefined
    const account = deps.getAccounts()[bot.activeAccountId]
    let phase = run.phase
    let summary = run.summary
    if (account?.status === 'attention') {
      phase = 'waiting_approval'
      summary = 'Waiting for approval'
    } else if (run.deliveries === 0) {
      if (account?.status === 'error' || account?.pending === true) {
        phase = 'retrying'
        summary = 'Reconnecting'
      } else {
        phase = 'streaming'
        summary = 'Streaming reply'
      }
    }
    return {
      runId: run.runId,
      kind: 'bot',
      botId: bot.id,
      botName: bot.name || bot.id,
      platformId: bot.platformId,
      accountId: bot.activeAccountId,
      ...(bot.selectedAgentId ? { agentId: bot.selectedAgentId } : {}),
      ...(bot.activeSessionId ? { sessionId: bot.activeSessionId } : {}),
      phase,
      startedAt: run.startedAt,
      ...(summary ? { lastSummary: summary } : {})
    }
  }

  const resolveRoomRun = (run: TrackedRun): DispatchActiveRunEventInput | undefined => {
    if (!run.roomId) return undefined
    const room = deps.getRooms().find((candidate) => candidate.id === run.roomId)
    if (!room) return undefined
    const speakerName = deps.getSpeakers()[room.id]
    const member =
      (run.botId ? room.members.find((candidate) => candidate.botId === run.botId) : undefined) ??
      (speakerName ? room.members.find((candidate) => candidate.name === speakerName) : undefined) ??
      room.members[0]
    const account = member ? deps.getAccounts()[member.accountId] : undefined
    let phase = run.phase
    let summary = run.summary
    if (account?.status === 'attention') {
      phase = 'waiting_approval'
      summary = 'Waiting for approval'
    }
    return {
      runId: run.runId,
      kind: 'room',
      botId: member?.botId ?? '',
      botName: member?.name || room.title || 'Room',
      platformId: member?.platform ?? 'unknown',
      ...(member?.accountId ? { accountId: member.accountId } : {}),
      ...(member?.agentId ? { agentId: member.agentId } : {}),
      roomId: room.id,
      ...(member?.sessionId ? { sessionId: member.sessionId } : {}),
      phase,
      startedAt: run.startedAt,
      ...(summary ? { lastSummary: summary } : {})
    }
  }

  const pushUpsert = (run: TrackedRun, force: boolean): void => {
    const payload = run.kind === 'room' ? resolveRoomRun(run) : resolveBotRun(run)
    if (!payload) {
      runs.delete(run.runId)
      if (run.pushedSig !== undefined) deps.push({ op: 'end', runId: run.runId })
      return
    }
    const sig = JSON.stringify([
      payload.kind,
      payload.botId,
      payload.botName,
      payload.platformId,
      payload.accountId ?? '',
      payload.agentId ?? '',
      payload.roomId ?? '',
      payload.phase,
      payload.lastSummary ?? ''
    ])
    const now = clock()
    if (!force && sig === run.pushedSig && now - run.lastPushAt < ACTIVITY_HEARTBEAT_MIN_MS) return
    run.pushedSig = sig
    run.lastPushAt = now
    deps.push({ op: 'upsert', run: payload })
  }

  const endRun = (runId: string): void => {
    const existing = runs.get(runId)
    if (!existing) return
    runs.delete(runId)
    if (existing.pushedSig !== undefined) deps.push({ op: 'end', runId })
  }

  return {
    get size() {
      return runs.size
    },
    onRoomEvent(event: RoomRunLifecycleEvent): void {
      const runId = `room:${event.roomId}`
      if (event.type === 'end') {
        endRun(runId)
        return
      }
      const now = clock()
      let run = runs.get(runId)
      if (!run) {
        run = {
          runId,
          kind: 'room',
          botId: event.botId ?? '',
          roomId: event.roomId,
          phase: event.phase ?? 'queued',
          ...(event.summary ? { summary: event.summary } : {}),
          startedAt: now,
          deliveries: 0,
          lastPushAt: 0
        }
        runs.set(runId, run)
      } else {
        if (event.phase) {
          run.phase = event.phase
          run.summary = event.summary
        }
        if (event.botId) run.botId = event.botId
      }
      pushUpsert(run, event.type !== 'activity')
    },
    onBotDeliveryEvent(event: BotDeliveryLifecycleEvent): void {
      const runId = `bot:${event.botId}`
      const now = clock()
      if (event.type === 'start') {
        const existing = runs.get(runId)
        if (existing) {
          existing.deliveries += 1
          existing.phase = event.phase ?? 'connecting'
          existing.summary = undefined
          pushUpsert(existing, true)
        } else {
          const created: TrackedRun = {
            runId,
            kind: 'bot',
            botId: event.botId,
            phase: event.phase ?? 'connecting',
            startedAt: now,
            deliveries: 1,
            lastPushAt: 0
          }
          runs.set(runId, created)
          pushUpsert(created, true)
        }
        return
      }
      const run = runs.get(runId)
      if (!run) return
      if (event.type === 'phase' && event.phase) {
        run.phase = event.phase
        run.summary = undefined
        pushUpsert(run, true)
        return
      }
      if (event.type === 'end') {
        run.deliveries = Math.max(0, run.deliveries - 1)
        if (run.deliveries === 0) {
          const bot = deps.getBots().find((candidate) => candidate.id === run.botId)
          if (!bot || !deps.isBotGenerating(bot)) {
            endRun(runId)
            return
          }
        }
        pushUpsert(run, true)
      }
    },
    reconcile(): void {
      const now = clock()
      // Pick up turns that started before the bridge mounted (mobile, schedules, outbox, reload).
      for (const bot of deps.getBots()) {
        if (!deps.isBotGenerating(bot)) continue
        const runId = `bot:${bot.id}`
        if (!runs.has(runId)) {
          runs.set(runId, {
            runId,
            kind: 'bot',
            botId: bot.id,
            phase: 'streaming',
            startedAt: now,
            deliveries: 0,
            lastPushAt: 0
          })
        }
      }
      for (const room of deps.getRooms()) {
        if (!deps.getSpeakers()[room.id] && !isRoomRunning(room.id)) continue
        const runId = `room:${room.id}`
        if (!runs.has(runId)) {
          runs.set(runId, {
            runId,
            kind: 'room',
            botId: '',
            roomId: room.id,
            phase: 'streaming',
            startedAt: now,
            deliveries: 0,
            lastPushAt: 0
          })
        }
      }
      const botsById = new Map(deps.getBots().map((bot) => [bot.id, bot]))
      for (const run of [...runs.values()]) {
        if (run.kind === 'bot') {
          const bot = botsById.get(run.botId)
          if (run.deliveries === 0 && (!bot || !deps.isBotGenerating(bot))) {
            endRun(run.runId)
            continue
          }
        } else if (run.roomId && !deps.getSpeakers()[run.roomId] && !isRoomRunning(run.roomId)) {
          endRun(run.runId)
          continue
        }
        pushUpsert(run, false)
      }
    },
    flushEnd(): void {
      for (const runId of [...runs.keys()]) endRun(runId)
    }
  }
}

/** In-flight direct `deliver()` calls per bot, maintained by the delivery observer while the bridge runs. */
const activeDeliveryCounts = new Map<string, number>()

function noteDeliveryStart(botId: string): void {
  activeDeliveryCounts.set(botId, (activeDeliveryCounts.get(botId) ?? 0) + 1)
}

function noteDeliveryEnd(botId: string): void {
  const next = (activeDeliveryCounts.get(botId) ?? 0) - 1
  if (next > 0) activeDeliveryCounts.set(botId, next)
  else activeDeliveryCounts.delete(botId)
}

/** True while a bot is delivering a message, streaming a reply, or blocked on approval. */
export function isBotRunActive(botId: string): boolean {
  if ((activeDeliveryCounts.get(botId) ?? 0) > 0) return true
  const state = useBotStore.getState()
  const bot = state.bots.find((candidate) => candidate.id === botId)
  if (!bot) return false
  const account = state.accounts[bot.activeAccountId]
  return (
    state.typing[bot.id] === true ||
    state.activity[bot.activeAccountId]?.busy === true ||
    account?.status === 'attention'
  )
}

/** Handle a main-process runtime request against the live renderer stores. */
export async function handleDispatchRuntimeRequest(
  request: DispatchRendererRuntimeRequest
): Promise<DispatchRendererRuntimeResponse> {
  if (request.op === 'list_rooms') {
    const { accounts } = useBotStore.getState()
    const rooms = projectRoomSnapshots(useRooms.getState().rooms, accounts, (platform, accountId) =>
      adapterRegistry.get(platform)?.getStatus(accountId)
    )
    return { op: 'list_rooms', ok: true, rooms }
  }
  if (request.op === 'list_muse_accounts') {
    return { op: 'list_muse_accounts', ok: true, accounts: projectMuseAccountSnapshots(useBotStore.getState().accounts) }
  }
  if (request.op === 'get_room_messages') {
    const page = projectRoomMessagesPage(useRooms.getState().rooms, request.roomId, {
      ...(request.before ? { before: request.before } : {}),
      scanLimit: DISPATCH_ROOM_SCAN_LIMIT
    })
    return { op: 'get_room_messages', ok: true, page }
  }
  if (request.op === 'stop_run') {
    if (request.kind === 'room') {
      const roomId = request.roomId?.trim()
      if (!roomId) return { op: 'stop_run', ok: true, stopped: false }
      // Delegated room tasks abort only their own tagged run so a later user turn is never stopped.
      if (request.runId.startsWith('dispatch-room:')) {
        return { op: 'stop_run', ok: true, stopped: stopRoomIfOwned(roomId, request.runId) }
      }
      if (!isRoomRunning(roomId)) return { op: 'stop_run', ok: true, stopped: false }
      stopRoom(roomId)
      return { op: 'stop_run', ok: true, stopped: true }
    }
    const botId = request.botId?.trim()
    const state = useBotStore.getState()
    const bot = botId ? state.bots.find((candidate) => candidate.id === botId) : undefined
    // Mirror the room branch: an already-idle bot is a clean no-op so we never call
    // `cancelGeneration` (which would also pause the bot's outbox queue).
    if (!bot || !isBotRunActive(bot.id)) return { op: 'stop_run', ok: true, stopped: false }
    await state.cancelGeneration(bot.id)
    return { op: 'stop_run', ok: true, stopped: true }
  }
  if (request.op === 'run_room_task') {
    const outcome = await submitDelegatedRoomTask(request.roomId, request.task, { runTag: request.runTag })
    if (!outcome.ok) {
      return { op: 'run_room_task', ok: false, error: outcome.error, message: outcome.message }
    }
    return {
      op: 'run_room_task',
      ok: true,
      result: {
        roomId: outcome.roomId,
        roomName: outcome.roomName,
        messages: outcome.replies.map((message) => ({
          id: message.id,
          author: message.author,
          ...(message.authorBotId ? { authorBotId: message.authorBotId } : {}),
          role: messageRole(message),
          ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) && message.createdAt > 0
            ? { createdAt: message.createdAt }
            : {}),
          text: message.text ?? '',
          ...(message.notice === true ? { notice: true } : {}),
          ...(message.localOnly === true ? { localOnly: true } : {}),
          ...(message.media && message.media.length > 0 ? { hasMedia: true } : {})
        })),
        ...(outcome.paused ? { paused: true } : {})
      }
    }
  }
  return { op: 'list_rooms', ok: false, error: 'invalid_request', message: 'Unsupported dispatch runtime request' }
}

/**
 * Connect the desktop renderer's bot/room lifecycle and room store to the main-process
 * Dispatch MCP Active Runs Registry and room-inspection tools (#219 Phase 3).
 */
export function startDispatchRuntimeBridge(): () => void {
  const bridge = getBridge()?.dispatchRuntime
  if (!bridge) return () => undefined

  const isBotGenerating = (bot: Bot): boolean => {
    const state = useBotStore.getState()
    const account = state.accounts[bot.activeAccountId]
    return (
      state.typing[bot.id] === true ||
      state.activity[bot.activeAccountId]?.busy === true ||
      account?.status === 'attention'
    )
  }

  const tracker = createDispatchRunTracker({
    push: (event) => bridge.pushRunEvent(event),
    getBots: () => useBotStore.getState().bots,
    getAccounts: () => useBotStore.getState().accounts,
    getRooms: () => useRooms.getState().rooms,
    getSpeakers: () => useRooms.getState().speakers,
    isBotGenerating
  })

  setRoomRunObserver((event) => tracker.onRoomEvent(event))
  setBotDeliveryObserver((event) => {
    if (event.type === 'start') noteDeliveryStart(event.botId)
    else if (event.type === 'end') noteDeliveryEnd(event.botId)
    tracker.onBotDeliveryEvent(event)
  })
  const unsubscribeBots = useBotStore.subscribe((state, prev) => {
    if (
      state.bots !== prev.bots ||
      state.accounts !== prev.accounts ||
      state.typing !== prev.typing ||
      state.activity !== prev.activity
    ) {
      tracker.reconcile()
    }
  })
  const unsubscribeRooms = useRooms.subscribe((state, prev) => {
    if (state.rooms !== prev.rooms || state.speakers !== prev.speakers) tracker.reconcile()
  })
  const unsubscribeRequests = bridge.onRequest(handleDispatchRuntimeRequest)
  tracker.reconcile()

  return () => {
    unsubscribeRequests()
    unsubscribeRooms()
    unsubscribeBots()
    setRoomRunObserver(undefined)
    setBotDeliveryObserver(undefined)
    activeDeliveryCounts.clear()
    tracker.flushEnd()
  }
}
