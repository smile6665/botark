import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError, type ConnectionStatus, type IncomingMessage, type SendReceipt } from '@adapters/types'
import { createId } from '@shared/id'
import { isRoomEligibleDispatchTarget } from '@shared/dispatchMcp'
import { classifyOutboxSendError, type OutboxItem } from '@shared/outbox'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { cancelPlatformTurn, useBotStore, type DeliverOutcome } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { isSupersededTurnError, SEND_HARD_TIMEOUT_MS, SEND_TIMEOUT_TEXT, SendTimeoutError, withTimeout } from '@/store/delivery'
import { registerLocalRoomsProvider } from '@/lib/workspaceNavigation'
import type { Bot } from '@/types'
import {
  classifyRoomReply,
  cleanRoomReplyText,
  freshRoomSession,
  isFinal,
  isHumanRoomMessage,
  mentions,
  normalizeMentionName,
  refusesRoomFrame,
  roomBriefKey,
  roomFailureNotice,
  roomNoticeMember,
  roomRecipient,
  stripFinalPrefix,
  supportsCollabRooms,
  turnPrompt,
  type CollabRoom,
  type RoomMember,
  type RoomMessage,
  type RoomReference
} from './model'
import {
  buildBranchConclusionMessage,
  canBranchRoom,
  createBranchedRoom,
  normalizeRoomBranchOrigin,
  type SendBranchConclusionResult
} from './roomBranch'
import {
  advanceRoomMemory,
  normalizeRoomMemory,
  normalizeRoomPromptBudget,
  resolveRoomPromptBudget,
  rebuildRoomMemory,
  setRoomMemoryNotes
} from './roomMemory'
import { createShardedRoomStorage } from './roomStorage'
import {
  clampMaxRelayHops,
  clampMaxRevisitsPerMember,
  evaluateRelayHandoff,
  normalizeAllowRelayReturn,
  normalizeRoomRelayChain,
  recordRelayTurn,
  resolveRoomRelayCaps,
  type RoomRelayPauseReason
} from './roomRelayCaps'
import {
  STALL_REMINDER_NOTICE,
  clampStallEscalateAfter,
  clampStallRemindAfter,
  evaluateRoomStall,
  hasObservableProgress,
  normalizeRoomStallState,
  recordStallTurn,
  resolveRoomStallConfig,
  type RoomStallPauseReason
} from './roomStallReminder'
import { COORDINATOR_ROOM_SUFFIX } from './roomTitle'
import { requestedTool } from './toolRequests'
import { collectProjectResult, projectAccessFor, projectBriefText, projectsAvailable, useProjects } from '@/projects/projectsClient'

export interface RoomTurnProgress {
  turn: number
  limit: number
  /** Current bot→bot relay hop depth in `auto` rooms (0 = initial human-invoked turn). */
  relayHop?: number
  /** Effective `maxRelayHops` cap for this room. */
  relayHopLimit?: number
}

export interface RoomQueuedTurnRef {
  botId: string
  triggerId: string
  handoffId?: string
}

export type RoomPauseReason = 'round-limit' | RoomRelayPauseReason | RoomStallPauseReason

export interface RoomRoundLimitPause {
  limit: number
  pending: RoomQueuedTurnRef[]
  /** Which guard paused the room; omitted on legacy round-limit pauses (`'round-limit'`). */
  reason?: RoomPauseReason
  /** Member botIds that tripped a relay cap or had an immediate hand-back blocked. */
  relayMemberBotIds?: string[]
  pendingTool?: {
    botId: string
    name: string
    args: Record<string, unknown>
    postId: string
  }
}

interface QueuedRoomTurn {
  member: RoomMember
  trigger: RoomMessage
  handoff?: RoomMessage
  /** Present when continueRoom folded an outbox item in; released only once actually dispatched. */
  outboxItemId?: string
  /** Bot→bot relay depth within the current autonomous chain (0 = human-triggered). */
  relayDepth?: number
  /** True when resuming the same member after a workspace tool call. */
  toolContinuation?: boolean
}

interface SlackDestination {
  channel: string
  thread?: string
  bindingGeneration?: number
}

interface RoomState {
  externalAudiences: Record<string, string | undefined>
  slackDestinations: Record<string, SlackDestination | undefined>
  rooms: CollabRoom[]
  speakers: Record<string, string | undefined>
  liveReplies: Record<string, RoomMessage | undefined>
  turnProgress: Record<string, RoomTurnProgress | undefined>
  errors: Record<string, string | undefined>
  roundLimitPauses: Record<string, RoomRoundLimitPause | undefined>
}

function roomStorageBacking(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

const ROOMS_STORAGE_KEY = 'botark-collaboration-rooms'
let warnedRoomStorage = false
const roomPersistence = createShardedRoomStorage({
  name: ROOMS_STORAGE_KEY,
  backing: roomStorageBacking,
  onError: (error) => {
    if (warnedRoomStorage) return
    warnedRoomStorage = true
    console.warn('[rooms] could not save collaboration rooms:', error instanceof Error ? error.name : 'error')
  },
  debounceMs: 350
})

export const flushRoomPersistence = roomPersistence.flush

export function clearRoomPersistence(): void {
  roomPersistence.storage.removeItem(ROOMS_STORAGE_KEY)
}

if (typeof window !== 'undefined') {
  window.addEventListener?.('pagehide', flushRoomPersistence)
}

export const useRooms = create<RoomState>()(
  persist(
    (): RoomState => ({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    }),
    {
      name: ROOMS_STORAGE_KEY,
      storage: roomPersistence.storage,
      partialize: (s) => ({ rooms: s.rooms }),
      onRehydrateStorage: () => (state) => {
        if (state) roomPersistence.rebindRestored(state.rooms)
      },
      merge: (persisted, current) => {
        const raw = persisted && typeof persisted === 'object' ? (persisted as { rooms?: unknown }) : {}
        const safeRooms = Array.isArray(raw.rooms)
          ? raw.rooms
              .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string'))
              .map((r) => {
                const memory = r.memory !== undefined ? normalizeRoomMemory(r.memory) : undefined
                const promptBudget = r.promptBudget !== undefined ? normalizeRoomPromptBudget(r.promptBudget) : undefined
                const branchOrigin = r.branchOrigin !== undefined ? normalizeRoomBranchOrigin(r.branchOrigin) : undefined
                const relayChain = r.relayChain !== undefined ? normalizeRoomRelayChain(r.relayChain) : undefined
                const stallState = r.stallState !== undefined ? normalizeRoomStallState(r.stallState) : undefined
                return {
                  id: String(r.id),
                  title: typeof r.title === 'string' && r.title.trim() ? r.title : '协作讨论',
                  pinned: typeof r.pinned === 'boolean' ? r.pinned : undefined,
                  unread: typeof r.unread === 'number' && Number.isFinite(r.unread) && r.unread > 0 ? Math.floor(r.unread) : undefined,
                  avatar: typeof r.avatar === 'string' ? r.avatar : undefined,
                  avatarShape: typeof r.avatarShape === 'string' ? r.avatarShape : undefined,
                  avatarColor: typeof r.avatarColor === 'string' ? r.avatarColor : undefined,
                  members: Array.isArray(r.members) ? (r.members as RoomMember[]).map((m) => ({
                    ...m,
                    cursor: typeof m.cursor === 'number' && Number.isFinite(m.cursor) ? Math.max(0, Math.floor(m.cursor)) : 0,
                    ...(typeof m.briefKey === 'string' ? { briefKey: m.briefKey } : {})
                  })) : [],
                  messages: Array.isArray(r.messages) ? (r.messages as RoomMessage[]).map((m) =>
                    r.finalId && m?.id === r.finalId ? { ...m, final: true } : m
                  ) : [],
                  mode: r.mode === 'manual' ? ('manual' as const) : ('auto' as const),
                  limit: typeof r.limit === 'number' && r.limit > 0 ? r.limit : 6,
                  brief: typeof r.brief === 'string' ? r.brief : '',
                  coordinatorId: typeof r.coordinatorId === 'string' ? r.coordinatorId : undefined,
                  slackParent: typeof r.slackParent === 'string' ? r.slackParent : undefined,
                  slackChannel: typeof r.slackChannel === 'string' ? r.slackChannel : undefined,
                  slackThread: typeof r.slackThread === 'string' ? r.slackThread : undefined,
                  finalId: typeof r.finalId === 'string' ? r.finalId : undefined,
                  createdAt: typeof r.createdAt === 'number' ? r.createdAt : undefined,
                  ...(memory ? { memory } : {}),
                  ...(promptBudget ? { promptBudget } : {}),
                  ...(branchOrigin ? { branchOrigin } : {}),
                  ...(r.maxRelayHops !== undefined ? { maxRelayHops: clampMaxRelayHops(r.maxRelayHops) } : {}),
                  ...(r.maxRevisitsPerMember !== undefined
                    ? { maxRevisitsPerMember: clampMaxRevisitsPerMember(r.maxRevisitsPerMember) }
                    : {}),
                  ...(r.allowRelayReturn !== undefined
                    ? { allowRelayReturn: normalizeAllowRelayReturn(r.allowRelayReturn) }
                    : {}),
                  ...(relayChain ? { relayChain } : {}),
                  ...(r.stallRemindAfter !== undefined
                    ? { stallRemindAfter: clampStallRemindAfter(r.stallRemindAfter) }
                    : {}),
                  ...(r.stallEscalateAfter !== undefined
                    ? { stallEscalateAfter: clampStallEscalateAfter(r.stallEscalateAfter) }
                    : {}),
                  ...(stallState ? { stallState } : {})
                }
              })
          : []
        return { ...current, rooms: safeRooms }
      }
    }
  )
)

registerLocalRoomsProvider(() => useRooms.getState().rooms)

const isConnectedStatus = (status?: ConnectionStatus) =>
  status === 'online' || status === 'attention' || status === 'busy'

function turnLockKey(member: Pick<RoomMember, 'accountId' | 'agentId'>): string {
  return member.agentId ? `${member.accountId}::${member.agentId}` : member.accountId
}

function findBotForMember(member: RoomMember, bots: Bot[], occupiedIds: ReadonlySet<string>): Bot | undefined {
  return (
    bots.find((b) => b.id === member.botId) ??
    bots.find(
      (b) =>
        !occupiedIds.has(b.id) &&
        b.platformId === member.platform &&
        (b.activeAccountId === member.accountId || b.accountIds?.includes(member.accountId)) &&
        (!member.agentId || b.selectedAgentId === member.agentId)
    )
  )
}

function reconcileRoomMemberList(
  members: RoomMember[],
  bots: Bot[],
  accounts: Record<string, { handle?: string } | undefined>
): { members: RoomMember[]; changed: boolean } {
  let changed = false
  const usedNames = new Set<string>()
  const eligibleMembers = members.filter((member) => {
    if (supportsCollabRooms(member.platform)) return true
    changed = true
    return false
  })
  const occupiedIds = new Set(eligibleMembers.map((member) => member.botId))
  const next = eligibleMembers.map((member) => {
    const bot = findBotForMember(member, bots, occupiedIds)
    if (!bot) {
      usedNames.add(normalizeMentionName(member.name))
      return member
    }
    const nextBotId = bot.id || member.botId
    occupiedIds.add(nextBotId)
    const nextAccountId =
      bot.activeAccountId ||
      (bot.accountIds?.includes(member.accountId) ? member.accountId : bot.accountIds?.[0]) ||
      member.accountId
    const nextAgentId = bot.selectedAgentId
    const rawName = bot.name?.trim()
    let nextName = member.name
    if (rawName) {
      const handle = accounts[nextAccountId]?.handle?.trim()
      const escapedRaw = rawName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const matchesWithHandle =
        Boolean(handle) && member.name.toLowerCase() === `${rawName} · ${handle}`.toLowerCase()
      const matchesWithNum = new RegExp(`^${escapedRaw} \\(\\d+\\)$`, 'i').test(member.name)
      if (
        member.name.toLowerCase() === rawName.toLowerCase() ||
        matchesWithHandle ||
        matchesWithNum
      ) {
        nextName = member.name
      } else {
        nextName = rawName
      }
      if (usedNames.has(normalizeMentionName(nextName))) {
        if (handle && !usedNames.has(normalizeMentionName(`${rawName} · ${handle}`))) {
          nextName = `${rawName} · ${handle}`
        } else {
          let n = 2
          while (usedNames.has(normalizeMentionName(`${rawName} (${n})`))) n++
          nextName = `${rawName} (${n})`
        }
      }
    }
    usedNames.add(normalizeMentionName(nextName))
    const resetSession = nextAccountId !== member.accountId || nextAgentId !== member.agentId
    if (
      nextBotId !== member.botId ||
      nextAccountId !== member.accountId ||
      nextAgentId !== member.agentId ||
      nextName !== member.name
    ) {
      changed = true
      return {
        ...member,
        botId: nextBotId,
        accountId: nextAccountId,
        agentId: nextAgentId,
        name: nextName,
        ...(resetSession ? freshRoomSession(member.platform) : {})
      }
    }
    return member
  })
  return { members: changed ? next : members, changed }
}

function initialMember(bot: Bot): RoomMember {
  return {
    botId: bot.id, platform: bot.platformId, accountId: bot.activeAccountId,
    agentId: bot.selectedAgentId, name: bot.name.trim() || bot.id, ...freshRoomSession(bot.platformId)
  }
}

function revokeCoordination(room: CollabRoom): CollabRoom {
  stopRoom(room.id)
  return {
    ...room, coordinatorId: undefined, mode: 'manual',
    members: room.members.filter((m) => m.botId === room.coordinatorId)
  }
}

export function setRoomAdministrator(botId: string, enabled: boolean) {
  const existing = useRooms.getState().rooms.find((r) => r.coordinatorId === botId)
  if (existing) {
    if (!enabled) update(existing.id, revokeCoordination)
    return existing.id
  }
  const { bots, accounts } = useBotStore.getState()
  const owner = bots.find((b) => b.id === botId)
  if (!enabled || !owner || !supportsCollabRooms(owner.platformId)) return
  const members = [owner, ...bots.filter((b) => b !== owner && supportsCollabRooms(b.platformId))].map(initialMember)
  const room: CollabRoom = {
    id: createId('room'), title: owner.name + COORDINATOR_ROOM_SUFFIX, coordinatorId: owner.id,
    members: reconcileRoomMemberList(members, bots, accounts).members,
    messages: [], brief: '', mode: 'auto', limit: 8, createdAt: Date.now()
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))
  return room.id
}

function reconcileRooms(targetRoomId?: string) {
  const { bots, accounts } = useBotStore.getState()
  const { rooms } = useRooms.getState()
  let anyChanged = false
  const nextRooms = rooms.map((room) => {
    if (targetRoomId && room.id !== targetRoomId) return room
    let members = room.members
    if (room.coordinatorId) {
      const owner = bots.find((b) => b.id === room.coordinatorId)
      const original = members.find((m) => m.botId === room.coordinatorId)
      if (!owner || !supportsCollabRooms(owner.platformId) || owner.activeAccountId !== original?.accountId || owner.selectedAgentId !== original?.agentId) {
        anyChanged = true
        return revokeCoordination(room)
      }
      const roster = [owner, ...bots.filter((b) => b !== owner && supportsCollabRooms(b.platformId))].map((b) =>
        members.find((m) => m.botId === b.id) ?? initialMember(b)
      )
      if (roster.length !== members.length || roster.some((m, i) => m !== members[i])) {
        stopRoom(room.id)
        members = roster
      }
    }
    const res = reconcileRoomMemberList(members, bots, accounts)
    if (!res.changed && members === room.members) return room
    anyChanged = true
    if (res.members.some((m, i) => m.accountId !== members[i]!.accountId || m.agentId !== members[i]!.agentId)) {
      stopRoom(room.id)
    }
    return { ...room, members: res.members }
  })
  if (anyChanged) {
    useRooms.setState({ rooms: nextRooms })
  }
}

useBotStore.subscribe((state, prev) => {
  if (state.bots !== prev.bots) {
    reconcileRooms()
  }
})

interface RoomRunTimeouts {
  prepMs?: number
  turnMs?: number
  predecessorGraceMs?: number
}

interface RoomRun {
  controller: AbortController
  finished: Promise<void>
  finish: () => void
  slackDestination?: SlackDestination
  /** Ownership tag for externally delegated runs so aborts never stop an unrelated user turn. */
  runTag?: string
}

const pendingTurns = new Map<string, Promise<unknown>>()
const runs = new Map<string, RoomRun>()

export type RoomRunLifecyclePhase = 'queued' | 'connecting' | 'streaming' | 'waiting_tool' | 'retrying'

export interface RoomRunLifecycleEvent {
  type: 'start' | 'phase' | 'activity' | 'end'
  roomId: string
  phase?: RoomRunLifecyclePhase
  botId?: string
  /** Short non-sensitive status label (phase or tool name) — never prompt or message text. */
  summary?: string
}

/** Only plain tool identifiers may surface in `list_active_runs[].lastSummary`, never arbitrary bot prose. */
const SAFE_ROOM_TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

let roomRunObserver: ((event: RoomRunLifecycleEvent) => void) | undefined

/** Observe local room-turn lifecycle transitions (used by the Dispatch MCP Active Runs bridge). */
export function setRoomRunObserver(observer: ((event: RoomRunLifecycleEvent) => void) | undefined): void {
  roomRunObserver = observer
}

function emitRoomRun(event: RoomRunLifecycleEvent): void {
  if (!roomRunObserver) return
  try {
    roomRunObserver(event)
  } catch {
    /* observers must never break a room turn */
  }
}

/** True while a room loop is active (used by scheduled prompts to avoid interrupting a turn). */
export function isRoomRunning(id: string): boolean {
  return runs.has(id) || Boolean(useRooms.getState().speakers[id])
}
const activeAccounts = new Set<string>()

export function getRoomBusyAccountKeys(): ReadonlySet<string> {
  return activeAccounts
}

export function isRoomMemberUnavailable(member: RoomMember): boolean {
  if (activeAccounts.has(turnLockKey(member)) || isAccountBusyInStore(member.accountId)) return true
  const state = useBotStore.getState()
  const account = state.accounts[member.accountId]
  if (account?.pending) return true
  const adapterStatus = adapterRegistry.get(member.platform)?.getStatus(member.accountId)
  if (adapterStatus === 'busy' || account?.status === 'busy') return true
  const adapterOffline = !adapterStatus || adapterStatus === 'offline' || adapterStatus === 'error'
  const storeOffline = !account || account.status === 'offline' || account.status === 'error'
  return adapterOffline && storeOffline
}
const roomById = (id: string) => useRooms.getState().rooms.find((r) => r.id === id)

const forwardedSpontaneousRefs = new Set<string>()

/** Append a bot-initiated message (not a room turn reply) to every room the bot belongs to. */
export function appendSpontaneousBotMessage(botId: string, text: string, refId?: string): void {
  const body = text.trim()
  if (!body) return
  const state = useRooms.getState()
  for (const room of state.rooms) {
    const member = room.members.find((m) => m.botId === botId)
    if (!member) continue
    // Per-room dedupe on the source message id (re-delivered events must not double-post).
    if (refId) {
      const key = `${room.id}|${botId}|${refId}`
      if (forwardedSpontaneousRefs.has(key) ||
        room.messages.some((m) => m.authorBotId === botId && m.sourceMessageId === refId)) continue
      forwardedSpontaneousRefs.add(key)
      if (forwardedSpontaneousRefs.size > 4000) {
        forwardedSpontaneousRefs.delete(forwardedSpontaneousRefs.values().next().value!)
      }
    }
    // Append only — never submitBrief() (which would stop an active run and re-trigger room turns).
    const post: RoomMessage = {
      id: createId('post'), author: member.name, authorBotId: botId, text: body,
      ...(refId ? { sourceMessageId: refId } : {}), createdAt: Date.now()
    }
    update(room.id, (r) => advanceRoomMemory({ ...r, messages: [...r.messages, post] }))
  }
}

export const roomRunFinished = (id: string) => runs.get(id)?.finished

export function roomSlackDestination(room: CollabRoom): SlackDestination | undefined {
  if (room.coordinatorId) return
  const binding = useRooms.getState().slackDestinations[room.slackParent ?? room.id]
  const active = runs.get(room.id)
  if (active) return active.slackDestination
  if (binding && room.slackChannel) return { ...binding, channel: room.slackChannel, thread: room.slackThread }
  return binding
}

export function roomProjectTarget(room: CollabRoom, destination?: SlackDestination) {
  const external = Boolean(
    room.slackChannel || destination || roomSlackDestination(room) || useRooms.getState().externalAudiences[room.id]
  )
  return { kind: 'room' as const, id: room.id, ...(external ? { external: true } : {}) }
}

export function isViewingRoom(id: string): boolean {
  const state = useBotStore.getState()
  if (state.selectedBotId !== id || state.settingsOpen || state.canvasOpen || state.liveRunsOpen || state.webSessionOpen) return false
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
  return true
}

function countNewBotMessages(prev: readonly RoomMessage[], next: readonly RoomMessage[]): number {
  if (next.length <= prev.length) return 0
  return next.slice(prev.length).filter((message) =>
    !message.notice &&
    message.author !== 'Tool' &&
    !message.localOnly &&
    !isHumanRoomMessage(message) &&
    !message.author.startsWith('Slack ')
  ).length
}

function withRoomUnread(prev: CollabRoom, next: CollabRoom): CollabRoom {
  const added = countNewBotMessages(prev.messages, next.messages)
  if (added <= 0 || isViewingRoom(prev.id)) return next
  return { ...next, unread: (prev.unread ?? 0) + added }
}

function update(id: string, fn: (room: CollabRoom) => CollabRoom) {
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => (r.id === id ? withRoomUnread(r, fn(r)) : r))
  }))
}

export function markRoomRead(id: string) {
  const room = roomById(id)
  if (!room || !room.unread) return
  update(id, (r) => ({ ...r, unread: undefined }))
}

/** Clear unread only while the room is actually visible on screen. */
export function markRoomReadIfViewing(id: string) {
  if (!isViewingRoom(id)) return
  markRoomRead(id)
}

export function setRoomAvatar(id: string, avatar: string | undefined) {
  update(id, (r) => {
    const { avatar: _drop, ...rest } = r
    return avatar ? { ...rest, avatar } : rest
  })
}

export function setRoomCharacter(id: string, character: { shape?: string; color?: string }) {
  update(id, (r) => {
    const { avatar: _drop, ...rest } = r
    return {
      ...rest,
      avatarShape: character.shape ?? r.avatarShape,
      avatarColor: character.color ?? r.avatarColor
    }
  })
}

export function resetRoomAppearance(id: string) {
  update(id, (r) => {
    const { avatar: _a, avatarShape: _s, avatarColor: _c, ...rest } = r
    return rest
  })
}

function recordHandoff(roomId: string, post: RoomMessage, botId: string) {
  update(roomId, (room) => {
    const target = room.messages.find((message) => message.id === post.id)
    if (!target || target.handoffBotIds?.includes(botId)) return room
    const handoffBotIds = [...(target.handoffBotIds ?? []), botId]
    const messages = room.messages.map((message) =>
      message.id === post.id ? { ...message, handoffBotIds } : message
    )
    let memory = room.memory
    const digestIndex = memory?.digest.findIndex((item) => item.messageId === post.id) ?? -1
    if (memory && digestIndex >= 0 && !/→ \d+ handoff/.test(memory.digest[digestIndex]!.text)) {
      const item = memory.digest[digestIndex]!
      const suffix = ` → ${handoffBotIds.length} handoff${handoffBotIds.length > 1 ? 's' : ''}`
      const digest = [...memory.digest]
      digest[digestIndex] = { ...item, text: `${item.text.slice(0, Math.max(0, 150 - suffix.length))}${suffix}` }
      memory = { ...memory, digest }
    }
    return { ...room, messages, ...(memory !== room.memory ? { memory } : {}) }
  })
}

export function stopRoom(id: string) {
  const run = runs.get(id)
  runs.delete(id)
  run?.controller.abort()
  run?.finish()
  if (run) emitRoomRun({ type: 'end', roomId: id })
  void useOutboxStore.getState().pauseRoom(id, 'room-stopped').catch(() => undefined)
  useRooms.setState((s) => ({
    speakers: { ...s.speakers, [id]: undefined },
    liveReplies: { ...s.liveReplies, [id]: undefined },
    turnProgress: { ...s.turnProgress, [id]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [id]: undefined }
  }))
}

/**
 * Stop a room run only while it is still the delegated run tagged with `runTag`.
 * If the delegated run already finished and the user started a new turn, this is a no-op.
 */
export function stopRoomIfOwned(id: string, runTag: string): boolean {
  const run = runs.get(id)
  if (!run || !runTag || run.runTag !== runTag) return false
  stopRoom(id)
  return true
}

/** True while any `room-member` outbox queue for this room still holds queued (non-sending) items. */
function hasQueuedRoomOutboxItems(roomId: string): boolean {
  for (const queue of Object.values(useOutboxStore.getState().queues)) {
    if (queue.target.kind !== 'room-member' || queue.target.roomId !== roomId) continue
    if (queue.items.length > 0) return true
  }
  return false
}

function setError(id: string, error?: string) {
  useRooms.setState((s) => ({ errors: { ...s.errors, [id]: error } }))
}

function setRoundLimitPause(id: string, pause?: RoomRoundLimitPause) {
  useRooms.setState((s) => ({ roundLimitPauses: { ...s.roundLimitPauses, [id]: pause } }))
}

function mergeRoundLimitPause(id: string, next: RoomRoundLimitPause): RoomRoundLimitPause {
  const prev = useRooms.getState().roundLimitPauses[id]
  if (!prev) {
    setRoundLimitPause(id, next)
    return next
  }
  const seen = new Set<string>()
  const pending: RoomQueuedTurnRef[] = []
  for (const item of [...prev.pending, ...next.pending]) {
    const key = JSON.stringify([item.botId, item.triggerId, item.handoffId ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    pending.push(item)
  }
  const pendingTool = next.pendingTool ?? prev.pendingTool
  const reason = next.reason ?? prev.reason
  const relayMemberBotIds = [...new Set([...(prev.relayMemberBotIds ?? []), ...(next.relayMemberBotIds ?? [])])]
  const limit =
    next.reason !== undefined
      ? next.limit
      : prev.reason && prev.reason !== 'round-limit'
        ? prev.limit
        : Math.max(prev.limit, next.limit)
  const merged: RoomRoundLimitPause = {
    limit,
    pending,
    ...(reason ? { reason } : {}),
    ...(relayMemberBotIds.length ? { relayMemberBotIds } : {}),
    ...(pendingTool ? { pendingTool } : {})
  }
  setRoundLimitPause(id, merged)
  return merged
}

function pauseRoomOutboxForRoundLimit(roomId: string): void {
  const outbox = useOutboxStore.getState()
  for (const queue of Object.values(outbox.queues)) {
    if (queue.target.kind !== 'room-member' || queue.target.roomId !== roomId || queue.items.length === 0) continue
    if (queue.paused && queue.paused.reason !== 'round-limit') continue
    void outbox.pause(queue.key, 'round-limit').catch(() => undefined)
  }
}

function collectPendingMemberNames(roomId: string, pending: readonly RoomQueuedTurnRef[]): string[] {
  const room = roomById(roomId)
  const names: string[] = []
  const addName = (name?: string) => {
    if (name && !names.includes(name)) names.push(name)
  }
  for (const item of pending) {
    addName(room?.members.find((m) => m.botId === item.botId)?.name ?? item.botId)
  }
  for (const queue of Object.values(useOutboxStore.getState().queues)) {
    const target = queue.target
    if (target.kind !== 'room-member' || target.roomId !== roomId) continue
    if (!queue.items.some((item) => item.status !== 'sending')) continue
    addName(room?.members.find((m) => m.botId === target.memberBotId)?.name)
  }
  return names
}

function formatRoundLimitError(roomId: string, limit: number, pending: readonly RoomQueuedTurnRef[]): string {
  const names = collectPendingMemberNames(roomId, pending)
  const suffix = names.length ? `，待回复：${names.map((name) => '@' + name).join('、')}` : ''
  return `已达 ${limit} 轮上限${suffix}`
}

function formatRoomPauseError(roomId: string, pause: RoomRoundLimitPause): string {
  const reason = pause.reason ?? 'round-limit'
  if (reason === 'round-limit') return formatRoundLimitError(roomId, pause.limit, pause.pending)
  const room = roomById(roomId)
  const pendingNames = collectPendingMemberNames(roomId, pause.pending)
  const awaiting = pendingNames.length ? `，待回复：${pendingNames.map((name) => '@' + name).join('、')}` : ''
  if (reason === 'stall-escalated') {
    return `讨论已停滞（连续 ${pause.limit} 轮无新进展）${awaiting}`
  }
  if (reason === 'max-relay-hops') {
    return `已达接力上限（${pause.limit} 跳）${awaiting}`
  }
  if (reason === 'max-revisits') {
    const blockedNames = (pause.relayMemberBotIds ?? [])
      .map((botId) => room?.members.find((m) => m.botId === botId)?.name ?? botId)
      .map((name) => '@' + name)
      .join('、')
    return `单成员接力已达 ${pause.limit} 次上限（${blockedNames || '成员'}）${awaiting}`
  }
  const targetId = pause.relayMemberBotIds?.[0] ?? pause.pending[0]?.botId
  const targetName = targetId ? (room?.members.find((m) => m.botId === targetId)?.name ?? targetId) : ''
  const handoffId = pause.pending[0]?.handoffId
  const fromName = handoffId ? room?.messages.find((m) => m.id === handoffId)?.author : undefined
  return `已阻止立即回传接力（@${fromName || 'Bot'} → @${targetName || 'Bot'}）`
}

function clearRoomSpeaker(state: RoomState, id: string, memberName: string) {
  return state.speakers[id] === memberName ? { ...state.speakers, [id]: undefined } : state.speakers
}

export function renameRoom(id: string, title: string) {
  const trimmed = title.trim()
  if (!trimmed) return
  update(id, (r) => ({ ...r, title: trimmed }))
}

export function togglePinRoom(id: string) {
  update(id, (room) => ({ ...room, pinned: !room.pinned }))
}

export function updateRoomConfig(
  id: string,
  patch: Partial<
    Pick<
      CollabRoom,
      | 'mode'
      | 'limit'
      | 'promptBudget'
      | 'maxRelayHops'
      | 'maxRevisitsPerMember'
      | 'allowRelayReturn'
      | 'stallRemindAfter'
      | 'stallEscalateAfter'
    >
  >
) {
  update(id, (r) => {
    const nextMode = patch.mode && !r.coordinatorId ? patch.mode : r.mode
    const next: CollabRoom = {
      ...r,
      ...(patch.mode && !r.coordinatorId ? { mode: patch.mode } : {}),
      ...(patch.limit !== undefined
        ? { limit: Math.max(1, Math.min(24, Math.round(patch.limit))) }
        : {}),
      ...(patch.maxRelayHops !== undefined ? { maxRelayHops: clampMaxRelayHops(patch.maxRelayHops) } : {}),
      ...(patch.maxRevisitsPerMember !== undefined
        ? { maxRevisitsPerMember: clampMaxRevisitsPerMember(patch.maxRevisitsPerMember) }
        : {}),
      ...(patch.allowRelayReturn !== undefined
        ? { allowRelayReturn: normalizeAllowRelayReturn(patch.allowRelayReturn) }
        : {}),
      ...(patch.stallRemindAfter !== undefined
        ? { stallRemindAfter: clampStallRemindAfter(patch.stallRemindAfter) }
        : {}),
      ...(patch.stallEscalateAfter !== undefined
        ? { stallEscalateAfter: clampStallEscalateAfter(patch.stallEscalateAfter) }
        : {})
    }
    if (nextMode === 'manual' && next.relayChain !== undefined) delete next.relayChain
    if ((nextMode === 'manual' || next.stallRemindAfter === 0) && next.stallState !== undefined) {
      delete next.stallState
    }
    if (patch.promptBudget !== undefined) {
      const promptBudget = normalizeRoomPromptBudget(patch.promptBudget)
      if (promptBudget) next.promptBudget = promptBudget
      else delete next.promptBudget
    }
    return next
  })
}

export function clearRoomTranscript(id: string) {
  stopRoom(id)
  setError(id, undefined)
  update(id, (r) => ({
    ...r,
    messages: [],
    finalId: undefined,
    brief: '',
    memory: undefined,
    relayChain: undefined,
    stallState: undefined,
    members: r.members.map((m) => ({ ...m, ...freshRoomSession(m.platform) }))
  }))
}

export function updateRoomMemoryNotes(id: string, notes: string) {
  update(id, (r) => {
    const base = r.memory ?? advanceRoomMemory(r).memory
    const memory = setRoomMemoryNotes(base, notes)
    return { ...r, memory }
  })
}

export function resetRoomMemory(id: string) {
  update(id, (r) => rebuildRoomMemory(r))
}

export function deleteRoom(id: string) {
  stopRoom(id)
  const toRemove = new Set(
    useRooms
      .getState()
      .rooms.filter((r) => r.id === id || r.slackParent === id)
      .map((r) => r.id)
  )
  for (const rid of toRemove) stopRoom(rid)
  useRooms.setState((s) => ({
    rooms: s.rooms.filter((r) => !toRemove.has(r.id))
  }))
  const workspace = getBridge()?.workspace
  if (workspace) {
    // The IPC handler disposes the workspace scope alongside the deleted room.
    const dispose = { op: 'dispose' } as { op: 'dispose' } & Parameters<typeof workspace.manage>[1]
    for (const rid of toRemove) {
      void workspace.manage(rid, dispose).catch((error) => console.error('[room] workspace cleanup failed', error))
    }
  }
  const botState = useBotStore.getState()
  if (botState.selectedBotId && toRemove.has(botState.selectedBotId)) {
    const remainingRoom = useRooms.getState().rooms[0]?.id
    const firstBot = botState.bots[0]?.id ?? null
    botState.selectBot(remainingRoom ?? firstBot)
  }
}

export function addRoom(title: string, ids: string[], mode: CollabRoom['mode'], limit: number) {
  const { bots, accounts } = useBotStore.getState()
  const usedNames = new Set<string>()
  const members: RoomMember[] = [...new Set(ids)].map((id) => {
    const bot = bots.find((b) => b.id === id)
    const storeStatus = bot ? accounts[bot.activeAccountId]?.status : undefined
    const adapterStatus = bot
      ? adapterRegistry.get(bot.platformId)?.getStatus(bot.activeAccountId)
      : undefined
    if (!bot || (!isConnectedStatus(storeStatus) && !isConnectedStatus(adapterStatus))) {
      throw new Error('请选择已连接的 Bot')
    }
    if (!supportsCollabRooms(bot.platformId)) {
      throw new Error('Today Bot 暂不支持加入协作群聊')
    }
    const rawBase = bot.name?.trim() || accounts[bot.activeAccountId]?.displayName?.trim() || id
    let candidate = rawBase
    if (usedNames.has(normalizeMentionName(candidate))) {
      const handle = accounts[bot.activeAccountId]?.handle?.trim()
      if (handle && !usedNames.has(normalizeMentionName(`${rawBase} · ${handle}`))) {
        candidate = `${rawBase} · ${handle}`
      } else {
        let n = 2
        while (usedNames.has(normalizeMentionName(`${rawBase} (${n})`))) n++
        candidate = `${rawBase} (${n})`
      }
    }
    usedNames.add(normalizeMentionName(candidate))
    return {
      botId: id,
      platform: bot.platformId,
      accountId: bot.activeAccountId,
      name: candidate,
      agentId: bot.selectedAgentId,
      ...freshRoomSession(bot.platformId)
    }
  })
  if (members.length < 2 || members.length > 6) throw new Error('请选择 2–6 位成员')
  if (!Number.isInteger(limit) || limit < 1 || limit > 24) throw new Error('轮数应为 1–24')
  const room: CollabRoom = {
    id: createId('room'),
    title: title.trim() || members.map((m) => m.name).join(' · '),
    members,
    messages: [],
    mode,
    limit,
    brief: '',
    createdAt: Date.now()
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, room] }))
  return room
}

export function canBranchRoomById(roomId: string): boolean {
  const state = useRooms.getState()
  return canBranchRoom(state.rooms.find((r) => r.id === roomId), state)
}

/**
 * Creates an independent local room branched from `messageId` in `roomId` (#272).
 * Leaves the parent room untouched and never starts a turn in the new branch.
 */
export async function branchRoom(
  roomId: string,
  messageId: string,
  options: { title?: string } = {}
): Promise<CollabRoom | undefined> {
  const state = useRooms.getState()
  const parent = state.rooms.find((r) => r.id === roomId)
  if (!parent || !canBranchRoom(parent, state)) return undefined
  const title = options.title?.trim() || t('Branch of {room}', { room: parent.title })
  const branched = createBranchedRoom(parent, messageId, { title })
  if (!branched) return undefined
  // Persist even an explicit opt-out before the branch can start a turn.
  if (projectsAvailable()) {
    try {
      await useProjects.getState().mutate({ op: 'branchRoom', parentId: parent.id, roomId: branched.id })
    } catch (error) {
      setError(roomId, error instanceof Error ? error.message : String(error))
      return undefined
    }
    if (!canBranchRoomById(roomId)) return undefined
  }
  useRooms.setState((s) => ({ rooms: [...s.rooms, branched] }))
  return branched
}

/** Resolves the live parent room for a branch, or `undefined` if unbranched or deleted. */
export function getBranchParentRoom(room: CollabRoom | undefined): CollabRoom | undefined {
  const parentId = room?.branchOrigin?.parentRoomId
  if (!parentId) return undefined
  return roomById(parentId)
}

/**
 * Posts a user-confirmed assistant conclusion from a branched room back into its
 * parent room as a user-attributed message. Appends to the transcript without
 * triggering any bot turn in either room.
 */
export function sendBranchConclusionToParent(
  branchRoomId: string,
  messageId: string
): SendBranchConclusionResult {
  const branch = roomById(branchRoomId)
  if (!branch?.branchOrigin?.parentRoomId) return { ok: false, reason: 'not-a-branch' }
  const parent = roomById(branch.branchOrigin.parentRoomId)
  if (!parent) return { ok: false, reason: 'parent-missing' }
  const built = buildBranchConclusionMessage(branch, messageId)
  if (!built.ok) return built
  update(parent.id, (r) =>
    advanceRoomMemory({ ...r, relayChain: undefined, stallState: undefined, messages: [...r.messages, built.message] })
  )
  return { ok: true, parentRoomId: parent.id, message: built.message }
}

export function removeMember(roomId: string, botId: string): { ok: boolean; error?: string } {
  const room = roomById(roomId)
  if (!room) return { ok: false, error: '未找到该群聊' }
  if (room.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  if (!room.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '该成员不在当前群聊中' }
  }
  if (room.members.length <= 1) {
    return { ok: false, error: '群聊至少需要保留一位成员' }
  }
  if (runs.has(roomId) || useRooms.getState().speakers[roomId]) {
    stopRoom(roomId)
  }
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) =>
      r.id === roomId ? { ...r, members: r.members.filter((m) => m.botId !== botId) } : r
    ),
    errors: { ...s.errors, [roomId]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [roomId]: undefined }
  }))
  return { ok: true }
}

/** Add a sidebar bot to an existing group chat (used by drag-and-drop). */
export function addMemberToRoom(roomId: string, botId: string): { ok: boolean; error?: string } {
  const room = roomById(roomId)
  if (!room) return { ok: false, error: '未找到该群聊' }
  if (room.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  if (room.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '该 Bot 已在群聊中' }
  }
  if (room.members.length >= 6) {
    return { ok: false, error: '群聊成员已达上限（6 位）' }
  }
  const { bots, accounts } = useBotStore.getState()
  const bot = bots.find((b) => b.id === botId)
  if (!bot) return { ok: false, error: '未找到该 Bot' }
  if (!supportsCollabRooms(bot.platformId)) {
    return { ok: false, error: 'Today Bot 暂不支持加入协作群聊' }
  }
  const storeStatus = accounts[bot.activeAccountId]?.status
  const adapterStatus = adapterRegistry.get(bot.platformId)?.getStatus(bot.activeAccountId)
  if (!isConnectedStatus(storeStatus) && !isConnectedStatus(adapterStatus)) {
    return { ok: false, error: '请先连接该 Bot 再加入群聊' }
  }

  const usedNames = new Set(room.members.map((m) => normalizeMentionName(m.name)))
  const rawBase = bot.name?.trim() || accounts[bot.activeAccountId]?.displayName?.trim() || botId
  let name = rawBase
  if (usedNames.has(normalizeMentionName(name))) {
    const handle = accounts[bot.activeAccountId]?.handle?.trim()
    if (handle && !usedNames.has(normalizeMentionName(`${rawBase} · ${handle}`))) {
      name = `${rawBase} · ${handle}`
    } else {
      let n = 2
      while (usedNames.has(normalizeMentionName(`${rawBase} (${n})`))) n++
      name = `${rawBase} (${n})`
    }
  }

  if (runs.has(roomId) || useRooms.getState().speakers[roomId]) {
    stopRoom(roomId)
  }
  const member: RoomMember = {
    botId,
    platform: bot.platformId,
    accountId: bot.activeAccountId,
    name,
    agentId: bot.selectedAgentId,
    ...freshRoomSession(bot.platformId)
  }
  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => (r.id === roomId ? { ...r, members: [...r.members, member] } : r)),
    errors: { ...s.errors, [roomId]: undefined },
    roundLimitPauses: { ...s.roundLimitPauses, [roomId]: undefined }
  }))
  return { ok: true }
}

export function moveMemberToRoom(
  sourceRoomId: string,
  botId: string,
  targetRoomId: string
): { ok: boolean; error?: string } {
  if (sourceRoomId === targetRoomId) {
    return { ok: false, error: '目标群聊不能与当前群聊相同' }
  }
  const source = roomById(sourceRoomId)
  if (!source) return { ok: false, error: '未找到源群聊' }
  const target = roomById(targetRoomId)
  if (!target) return { ok: false, error: '未找到目标群聊' }
  if (source.coordinatorId || target.coordinatorId) return { ok: false, error: '管理员调度自动同步 Bot 列表' }
  const member = source.members.find((m) => m.botId === botId)
  if (!member) return { ok: false, error: '该成员不在当前群聊中' }
  if (!supportsCollabRooms(member.platform)) {
    return { ok: false, error: 'Today Bot 暂不支持加入协作群聊' }
  }
  if (source.members.length <= 1) {
    return { ok: false, error: '当前群聊至少需要保留一位成员' }
  }
  if (target.members.length >= 6) {
    return { ok: false, error: '目标群聊成员已达上限（6 位）' }
  }
  if (target.members.some((m) => m.botId === botId)) {
    return { ok: false, error: '目标群聊中已包含该 Bot' }
  }
  if (target.members.some((m) => normalizeMentionName(m.name) === normalizeMentionName(member.name))) {
    return { ok: false, error: `目标群聊中已存在同名成员「${member.name}」` }
  }

  if (runs.has(sourceRoomId) || useRooms.getState().speakers[sourceRoomId]) {
    stopRoom(sourceRoomId)
  }
  if (runs.has(targetRoomId) || useRooms.getState().speakers[targetRoomId]) {
    stopRoom(targetRoomId)
  }

  const movedMember: RoomMember = {
    ...member,
    ...freshRoomSession(member.platform)
  }

  useRooms.setState((s) => ({
    rooms: s.rooms.map((r) => {
      if (r.id === sourceRoomId) {
        return { ...r, members: r.members.filter((m) => m.botId !== botId) }
      }
      if (r.id === targetRoomId) {
        return { ...r, members: [...r.members, movedMember] }
      }
      return r
    }),
    errors: {
      ...s.errors,
      [sourceRoomId]: undefined,
      [targetRoomId]: undefined
    },
    roundLimitPauses: {
      ...s.roundLimitPauses,
      [sourceRoomId]: undefined,
      [targetRoomId]: undefined
    }
  }))
  return { ok: true }
}

/**
 * Publish the workspace over HTTP so a member that refuses the external
 * `[TOOL]` protocol can still read and write it with its own web tools.
 * Returns the prompt fragment to append, or an empty string when the portal
 * could not be started (or no workspace directory is bound).
 */
async function openWorkspacePortal(scope: string): Promise<string> {
  const bridge = getBridge()?.workspacePortal
  if (!bridge) return ''
  try {
    const state = await bridge.manage({ op: 'open', scope })
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('botark:workspace-portal-updated', { detail: { scope } }))
    }
    if (!state.running || !state.entryUrl) return ''
    return (
      `\n\n本机工作区已挂载为在线文档：${state.entryUrl}\n` +
      '需要查看、搜索或修改工作区时，用你的网页抓取工具打开这个地址，按页面上的说明操作即可。'
    )
  } catch {
    return ''
  }
}

/** A delivered turn that produced no reply: the member has the message, only the answer is missing. */
export const NO_REPLY_ERROR = '已送达，但没有收到回复'
export { roomFailureNotice }

// Main's worst-case room chat prep is three Orca CLI calls (chat list 30s +
// `orchestration send --chat new` 60s + post-create chat list 30s = 120s);
// keep the renderer budget above that so it does not abandon a valid prep.
export const ROOM_PREP_TIMEOUT_MS = 180_000
export const ROOM_TURN_TIMEOUT_MS = SEND_HARD_TIMEOUT_MS
export const ROOM_PREDECESSOR_GRACE_MS = 3_000

/** A failed turn, and whether the member's platform had already taken the message. */
export class RoomTurnError extends Error {
  constructor(message: string, readonly delivered: boolean) {
    super(message)
    this.name = 'RoomTurnError'
  }
}

/** Target member is busy or temporarily disconnected before send; safe to enqueue without double-sending. */
export class RoomMemberUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RoomMemberUnavailableError'
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

function raceRoomAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function boundedRoomStep<T>(promise: Promise<T>, signal: AbortSignal, ms: number, timeoutMessage: string): Promise<T> {
  return raceRoomAbort(
    withTimeout(promise, ms).catch((error) => {
      if (error instanceof SendTimeoutError) throw new RoomTurnError(timeoutMessage, false)
      throw error
    }),
    signal
  )
}

async function waitForPreviousTurn(previous: Promise<unknown>, signal: AbortSignal, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await raceRoomAbort(
      Promise.race([
        previous.then(() => true, () => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs)
        })
      ]),
      signal
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isAccountBusyInStore(accountId: string): boolean {
  const state = useBotStore.getState()
  if (state.activity[accountId]?.busy) return true
  return state.bots.some((b) => b.activeAccountId === accountId && state.typing[b.id])
}

type RoomIncomingReply = Pick<IncomingMessage, 'text' | 'media' | 'agentId' | 'sessionId'>

function collectRoomReply(incoming: Iterable<RoomIncomingReply>, member: RoomMember, sessionId?: string) {
  const messages = [...incoming]
  // Clean each bubble separately (linear scan, code-aware) so the cleaned tail
  // bubble computed in buildReply always matches the tail of this joined text.
  const bubbles = messages.filter((m) => m.text.trim()).map((m) => cleanRoomReplyText(m.text))
  const text = bubbles.filter((b) => b !== '').join('\n\n')
  const media = [...new Map(messages.flatMap((m) => (m.media ?? []).map((part) => [part.path, part] as const))).values()]
  const sourceMessage = messages.find((m) => m.media?.length ||
    (member.platform === 'grok' && /grok(?:att|store|doc):\/\//i.test(m.text)))
  const mediaSource = sourceMessage ? {
    accountId: member.accountId,
    platform: member.platform,
    agentId: sourceMessage?.agentId ?? member.agentId,
    sessionId: sourceMessage?.sessionId ?? sessionId
  } : undefined
  return { text, media, mediaSource }
}

async function memberReply(
  room: CollabRoom,
  member: RoomMember,
  trigger: RoomMessage,
  postId: string,
  signal: AbortSignal,
  timeouts: { prepMs: number; turnMs: number } = { prepMs: ROOM_PREP_TIMEOUT_MS, turnMs: ROOM_TURN_TIMEOUT_MS },
  hooks?: { onAccepted?: () => void }
) {
  signal.throwIfAborted()
  const adapter = adapterRegistry.get(member.platform)
  const bot = useBotStore
    .getState()
    .bots.find((b) => b.id === member.botId && b.accountIds.includes(member.accountId))
  const lockKey = turnLockKey(member)
  if (!bot || !adapter) {
    throw new Error(`@${member.name} 正忙或已断开连接`)
  }
  if (activeAccounts.has(lockKey)) {
    throw new RoomMemberUnavailableError(`@${member.name} 正忙或已断开连接`)
  }
  let status = adapter.getStatus(member.accountId)
  if (status !== 'online' && status !== 'attention') {
    const staleBusy = status === 'busy' && !activeAccounts.has(lockKey) && !isAccountBusyInStore(member.accountId)
    if ((status !== 'busy' || staleBusy) && typeof adapter.connect === 'function') {
      try {
        const next = await boundedRoomStep(
          (async () => adapter.connect(member.accountId))(),
          signal,
          timeouts.prepMs,
          `@${member.name} 连接超时`
        )
        signal.throwIfAborted()
        status = next
        if (next === 'online' || next === 'attention') {
          useBotStore.getState().setAccountStatus?.(member.accountId, next)
        }
      } catch (err) {
        if (signal.aborted || err instanceof RoomTurnError) throw err
      }
    }
  }
  if ((status !== 'online' && status !== 'attention') || activeAccounts.has(lockKey)) {
    throw new RoomMemberUnavailableError(`@${member.name} 正忙或已断开连接`)
  }
  activeAccounts.add(lockKey)
  const conversationId = 'room-turn-' + createId('turn')
  let accepted = false
  let dispatched = false
  let sessionId = member.sessionId
  const replies = new Map<string, RoomIncomingReply>()
  const unsubscribe = adapter.onMessage((m) => {
    if (m.conversationId === conversationId && m.accountId === member.accountId && (m.text.trim() || m.media?.length)) {
      replies.set(m.id, m)
      if (m.sessionId && !sessionId) sessionId = m.sessionId
    }
  })
  const live = new Map<string, RoomIncomingReply>()
  const publishLiveReply = () => {
    const draft = collectRoomReply(live.values(), member, sessionId)
    emitRoomRun({ type: 'activity', roomId: room.id, botId: member.botId })
    useRooms.setState((s) => ({ liveReplies: { ...s.liveReplies, [room.id]: live.size
      ? { id: postId, author: member.name, authorBotId: member.botId, ...draft }
      : undefined } }))
  }
  const unsubscribeLive = member.platform === 'grok' ? getBridge()?.grok?.onEvent?.((event) => {
    if (signal.aborted || event.type !== 'stream' || event.conversationId !== conversationId ||
        event.accountId !== member.accountId || (member.agentId && event.agentId !== member.agentId)) return
    const text = stripFinalPrefix(event.text)
    if (text.trim() || event.media?.length) {
      live.set(event.messageId, { text, media: event.media, agentId: event.agentId, sessionId: event.sessionId })
    } else if (!live.delete(event.messageId)) {
      return
    }
    publishLiveReply()
  }) : member.platform === 'meta-muse' ? getBridge()?.muse?.onEvent?.((event) => {
    if (signal.aborted || (event.type !== 'stream' && event.type !== 'room-session') || event.conversationId !== conversationId ||
        event.accountId !== member.accountId) return
    if (event.type === 'room-session') {
      if (accepted) rememberAcceptedSession(event.sessionId)
      return
    }
    const eventSessionId = (event as { sessionId?: string }).sessionId
    if (eventSessionId && !sessionId) {
      if (accepted) rememberAcceptedSession(eventSessionId)
      else sessionId = eventSessionId
    }
    const text = stripFinalPrefix(event.text)
    if (text.trim() || event.media?.length) {
      live.set(event.messageId, { text, media: event.media, sessionId: eventSessionId })
    } else if (!live.delete(event.messageId)) {
      return
    }
    publishLiveReply()
  }) : undefined
  let requestedSessionId: string | undefined
  const buildReply = (resolvedSessionId?: string) => {
    const incoming = [...replies.values()]
    const rotatedIncoming = requestedSessionId
      ? incoming.findLast((m) => m.sessionId && m.sessionId !== requestedSessionId)?.sessionId
      : undefined
    const finalSessionId = rotatedIncoming || resolvedSessionId || sessionId
    const reply = collectRoomReply(incoming, member, finalSessionId)
    if (!reply.text && !reply.media.length) return undefined
    // Interpret a final marker from its own bubble while retaining earlier replies.
    // finalBubble is the *cleaned* tail bubble: collectRoomReply cleans each
    // bubble with the same function, so its length always matches the tail of
    // reply.text (the raw tail can be longer once tags/blank lines are stripped,
    // which previously chopped earlier bubbles and leaked raw protocol tags).
    // The tail is the last non-empty *cleaned* bubble: a trailing
    // protocol-only bubble (e.g. a lone <event-ref ... />) is raw-nonblank
    // but cleans to '', and testing that raw tail with isFinal would miss a
    // [FINAL] marker on the real last bubble, leaving the round open.
    let cleanedTail: string | undefined
    for (let idx = incoming.length - 1; idx >= 0; idx--) {
      const cleaned = cleanRoomReplyText(incoming[idx]!.text)
      if (cleaned) { cleanedTail = cleaned; break }
    }
    const finalBubble = (member.platform === 'grok' || member.platform === 'meta-muse') &&
      cleanedTail && isFinal(cleanedTail) && !isFinal(reply.text) ? cleanedTail : undefined
    const sessionRotated = Boolean(requestedSessionId && finalSessionId && finalSessionId !== requestedSessionId)
    return { ...reply, finalBubble, sessionId: finalSessionId, hermesSessionKey, sessionRotated, projectBriefed }
  }
  let projectBriefed = false
  const hermesSessionKey = member.platform === 'hermes'
    ? member.hermesSessionKey || `${room.id}-${member.botId}` : undefined
  // Store the session Hermes or Muse accepted the turn into right away, so a turn that ends
  // without a completed reply (timeout, stop, stream failure, reload) still maps later
  // results from that session back to this member. A stopped/superseded turn, or a member
  // whose stored session or account changed since this turn began, is left untouched.
  let persistedSessionId = member.sessionId
  const rememberAcceptedSession = (next?: string) => {
    if (!next || signal.aborted || next === persistedSessionId || runs.get(room.id)?.controller.signal !== signal) return
    // A different session than requested starts empty: re-seed full context next turn.
    const rotated = Boolean(requestedSessionId && next !== requestedSessionId)
    sessionId = next
    const previousPersisted = persistedSessionId
    persistedSessionId = next
    update(room.id, (r) => ({
      ...r,
      members: r.members.map((m) =>
        m.botId === member.botId && m.accountId === member.accountId && m.sessionId === previousPersisted
          ? { ...m, sessionId: next, ...(rotated ? { cursor: 0, briefKey: undefined } : {}) }
          : m
      )
    }))
  }
  const cancel = () => {
    // Gemini's adapter aborts this exact room request via the supplied signal.
    if (member.platform === 'gemini') return
    void cancelPlatformTurn({
      ...bot,
      activeAccountId: member.accountId,
      activeSessionId: sessionId,
      selectedAgentId: member.agentId
    }).catch(() => {})
  }
  try {
    // Attach before preparation so Stop during connect/session/Orca-chat prep also
    // cancels the in-flight platform step (e.g. main's tracked `ensureRoomChat`).
    signal.addEventListener('abort', cancel, { once: true })
    if (!sessionId && member.platform === 'hark') {
      const res = await boundedRoomStep(
        (async () => getBridge()?.hark.rpc({
          accountId: member.accountId,
          op: 'createConversation',
          title: room.title
        }))(),
        signal,
        timeouts.prepMs,
        `@${member.name} 创建会话超时`
      )
      signal.throwIfAborted()
      if (!res?.ok) throw new Error(res?.message ?? 'Hark unavailable')
      sessionId = (res.data as { conversationId: string }).conversationId
    } else if (!sessionId && member.platform === 'meta-muse') {
      try {
        const started = await boundedRoomStep(
          (async () => getBridge()?.muse.startSession(member.accountId))(),
          signal,
          timeouts.prepMs,
          'Muse session start timed out'
        )
        sessionId = started?.sessionId ?? undefined
      } catch (err) {
        if (signal.aborted) throw err
        // Never brick the entire collaboration room if `session.start` fails or is unsupported
        // on a specific Muse VM: fall back to `chat.stream` allocating/returning `receipt.sessionId`.
        console.warn('[room] muse.startSession failed; falling back to chat.stream session allocation', err)
        sessionId = undefined
      }
    } else if (member.platform === 'orca') {
      // Orca room turns go through the member's dedicated chat, never the
      // owner's Home chat: validate/repair the persisted chat id (main-side
      // rejects Home chats) or create a fresh dedicated chat on first turn.
      const res = await boundedRoomStep(
        (async () => getBridge()?.orca?.rpc({
          accountId: member.accountId,
          op: 'ensureRoomChat',
          ...(sessionId ? { chatId: sessionId } : {}),
          scope: room.id
        }))(),
        signal,
        timeouts.prepMs,
        `@${member.name} Orca 会话准备超时`
      )
      signal.throwIfAborted()
      if (!res?.ok) throw new Error(res?.message ?? 'Orca unavailable')
      const ensured = (res.data as { chatId?: unknown }).chatId
      if (typeof ensured !== 'string' || !ensured) throw new Error('Orca unavailable')
      sessionId = ensured
    }
    signal.throwIfAborted()
    const sessionReplaced = Boolean(sessionId && sessionId !== member.sessionId)
    if (sessionReplaced) {
      const previousPersisted = persistedSessionId
      persistedSessionId = sessionId
      update(room.id, (r) => ({
        ...r,
        members: r.members.map((m) =>
          m.botId === member.botId && m.accountId === member.accountId && m.sessionId === previousPersisted
            ? { ...m, sessionId, cursor: 0, briefKey: undefined }
            : m
        )
      }))
    }
    const keepMemberContext = Boolean(member.sessionId && !sessionReplaced) || Boolean(hermesSessionKey)
    const contextMember = keepMemberContext
      ? member
      : { ...member, sessionId, cursor: 0, briefKey: undefined }
    let prompt = turnPrompt(room, contextMember, trigger)
    if (refusesRoomFrame(member.platform)) {
      const portal = await boundedRoomStep(
        openWorkspacePortal(room.id),
        signal,
        timeouts.prepMs,
        `@${member.name} 工作区准备超时`
      ).catch((err) => {
        if (signal.aborted) throw err
        return ''
      })
      if (portal) prompt += portal
    } else {
      const hub = getBridge()?.workspace
      const workspace = hub
        ? await boundedRoomStep(
            (async () => hub.manage(room.id, { op: 'status', botId: member.botId }))(),
            signal,
            timeouts.prepMs,
            `@${member.name} 工作区准备超时`
          ).catch((err) => {
            if (signal.aborted) throw err
            return undefined
          })
        : undefined
      if (workspace?.tools.length) {
        prompt +=
          '\n\nTo request one workspace tool, reply with [TOOL] followed by JSON {"name":"…","args":{…}}. A person approves each call. ' +
          'Use paths relative to the workspace directory and use "." for the workspace root. Available tools: ' +
          JSON.stringify(workspace.tools.map((t) => ({ name: t.name, description: t.description, schema: t.inputSchema })))
      }
    }
    signal.throwIfAborted()
    if (projectsAvailable()) {
      const projectBrief = await raceRoomAbort(
        projectBriefText(
          roomProjectTarget(room),
          projectAccessFor(member.platform, 'room'),
          { botId: member.botId, maxChars: Math.floor(resolveRoomPromptBudget(room.promptBudget).maxChars / 4) }
        ),
        signal
      )
      if (projectBrief) {
        prompt += '\n\n' + projectBrief
        projectBriefed = true
      }
      signal.throwIfAborted()
    }
    dispatched = true
    requestedSessionId = sessionId
    const receipt = await withTimeout(new Promise<SendReceipt>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error('Aborted'))
        return
      }
      const onAbort = () => {
        reject(signal.reason ?? new Error('Aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      adapter
        .sendMessage({
          conversationId,
          sessionId,
          accountId: member.accountId,
          agentId: member.agentId,
          hermesSessionKey,
          text: prompt,
          onAccepted: (acceptedSessionId?: string) => {
            accepted = true
            if (member.platform === 'hermes' || member.platform === 'meta-muse') rememberAcceptedSession(acceptedSessionId)
            hooks?.onAccepted?.()
          },
          signal
        })
        .then(
          (res) => {
            if (!accepted) {
              accepted = true
              hooks?.onAccepted?.()
            }
            signal.removeEventListener('abort', onAbort)
            resolve(res)
          },
          (err) => {
            signal.removeEventListener('abort', onAbort)
            reject(err)
          }
        )
    }), timeouts.turnMs)
    signal.throwIfAborted()
    const resolvedSessionId = receipt.sessionId || sessionId
    const reply = buildReply(resolvedSessionId)
    if (!reply) throw new RoomTurnError(NO_REPLY_ERROR, true)
    return reply
  } catch (error) {
    if (signal.aborted || error instanceof RoomTurnError || isSupersededTurnError(error)) throw error
    if (dispatched) {
      const completed = buildReply(sessionId)
      if (completed) {
        if (error instanceof SendTimeoutError) cancel()
        return completed
      }
    }
    if (error instanceof SendTimeoutError) {
      if (dispatched) cancel()
      throw new RoomTurnError(SEND_TIMEOUT_TEXT, accepted || dispatched)
    }
    // An adapter's 'no-reply' means the platform took the message even when onAccepted never fired.
    const delivered = accepted || (error instanceof AdapterError && error.code === 'no-reply')
    throw new RoomTurnError(error instanceof Error ? error.message : String(error), delivered)
  } finally {
    unsubscribe()
    unsubscribeLive?.()
    activeAccounts.delete(lockKey)
    signal.removeEventListener('abort', cancel)
  }
}

export function retryRoomBrief(id: string, botId?: string): Promise<void> {
  const room = roomById(id)
  if (!room) return Promise.resolve()
  const brief = room.brief.trim() || room.messages.findLast(isHumanRoomMessage)?.text.trim() || ''
  if (!brief) return Promise.resolve()
  const latestNotice = room.messages.findLast((m) => m.notice)
  const roomError = useRooms.getState().errors[id]
  const failedMember =
    (botId ? room.members.find((m) => m.botId === botId) : undefined) ??
    (latestNotice ? roomNoticeMember(latestNotice.text, room.members) : undefined) ??
    (roomError ? roomNoticeMember(roomError, room.members) : undefined)
  const target = room.coordinatorId
    ? room.members.find((m) => m.botId === room.coordinatorId)
    : failedMember
  if (target) {
    const state = useBotStore.getState()
    const account = state.accounts[target.accountId]
    if (account && (account.status === 'offline' || account.status === 'error') && !account.pending) {
      void state.connectAccount(account.id)
    }
  }
  if (!room.coordinatorId && failedMember) {
    return submitBrief(id, `@${failedMember.name} ${brief}`)
  }
  return submitBrief(id, brief)
}

function createRoomRun(id: string, destination?: SlackDestination, runTag?: string): RoomRun {
  const controller = new AbortController()
  let finish!: () => void
  const finished = new Promise<void>((resolve) => { finish = resolve })
  const run: RoomRun = { controller, finished, finish, slackDestination: destination, ...(runTag ? { runTag } : {}) }
  runs.set(id, run)
  emitRoomRun({ type: 'start', roomId: id, phase: 'queued' })
  return run
}

function snapshotQueue(queue: readonly QueuedRoomTurn[]): RoomQueuedTurnRef[] {
  return queue.map(({ member, trigger, handoff }) => ({
    botId: member.botId,
    triggerId: trigger.id,
    ...(handoff ? { handoffId: handoff.id } : {})
  }))
}

async function executeWorkspaceTool(
  id: string,
  room: CollabRoom,
  member: RoomMember,
  toolName: string | undefined,
  toolArgs: Record<string, unknown>,
  signal: AbortSignal,
  destination?: SlackDestination,
  parseError?: unknown
): Promise<{ result: RoomMessage; toolFailed: boolean }> {
  let resultText: string
  let toolFailed = false
  emitRoomRun({
    type: 'phase',
    roomId: id,
    phase: 'waiting_tool',
    botId: member.botId,
    summary: toolName && SAFE_ROOM_TOOL_NAME_RE.test(toolName) ? `Tool: ${toolName}` : 'Running tool'
  })
  try {
    signal.throwIfAborted()
    if (parseError !== undefined) throw parseError
    if (!toolName) throw new Error('无效的工具请求')
    const bridge = getBridge()?.workspace
    if (!bridge) throw new Error('工作区不可用')
    const recipient = roomRecipient(room, destination ? `Slack ${destination.channel}` : undefined)
    resultText = await bridge.run(id, toolName, toolArgs, recipient, {
      botId: member.botId,
      accountId: member.accountId,
      ...(roomProjectTarget(room, destination).external ? { external: true } : {})
    })
  } catch (error) {
    signal.throwIfAborted()
    const toolError = `工具请求失败：${error instanceof Error ? error.message : String(error)}`
    resultText = destination && toolName ? '工具请求失败。请使用已有信息继续。' : toolError
    toolFailed = true
    setError(id, `@${member.name}：${toolError}`)
  }
  signal.throwIfAborted()
  const result: RoomMessage = {
    id: createId('post'), author: 'Tool', text: resultText, createdAt: Date.now(),
    ...(toolFailed ? { localOnly: true } : {}),
    ...(!toolFailed && toolName ? { references: [{ label: 'Requested tool', text: toolName }] } : {})
  }
  update(id, (r) => advanceRoomMemory({
    ...r,
    messages: [...r.messages, result]
  }))
  return { result, toolFailed }
}

function enqueueToolResult(
  executed: { result: RoomMessage; toolFailed: boolean },
  member: RoomMember,
  coordinator: RoomMember | undefined,
  queue: QueuedRoomTurn[],
  toolRecovery: Set<string>,
  hasBudget: boolean,
  depth = 0
): void {
  const { result, toolFailed } = executed
  const isCoordinator = member.botId === coordinator?.botId
  const isQueued = (botId: string) => queue.some((item) => item.member.botId === botId)
  if (!toolFailed) {
    queue.unshift({ member, trigger: result, relayDepth: depth, toolContinuation: true })
  } else if (coordinator && !isCoordinator) {
    if (!isQueued(coordinator.botId)) queue.push({ member: coordinator, trigger: result, relayDepth: 0 })
  } else if (!queue.length && hasBudget && !toolRecovery.has(member.botId)) {
    toolRecovery.add(member.botId)
    queue.push({ member, trigger: result, relayDepth: depth, toolContinuation: true })
  }
}

function enqueueDeferredRoomTurn(roomId: string, member: RoomMember, turn: QueuedRoomTurn, roundBudget: number): void {
  const text = (turn.handoff?.text ?? turn.trigger.text).trim() || `@${member.name}`
  void useOutboxStore
    .getState()
    .enqueue({
      id: createId('out'),
      target: { kind: 'room-member', roomId, memberBotId: member.botId, accountId: member.accountId },
      text,
      roomTriggerId: turn.trigger.id,
      ...(turn.handoff ? { roomHandoffId: turn.handoff.id } : {}),
      roomRoundBudget: roundBudget
    })
    .catch(() => undefined)
}

async function runRoomLoop(
  id: string,
  run: RoomRun,
  queue: QueuedRoomTurn[],
  options: {
    limitOverride?: number
    /** Honest total room limit to report in the pause banner when limitOverride is a reserved slice. */
    roundLimitLabel?: number
    pendingTool?: RoomRoundLimitPause['pendingTool']
    timeouts?: RoomRunTimeouts
    trackedBotId?: string
    onTurnAccepted?: () => void
    onTurnSettled?: (outcome: DeliverOutcome) => void
  } = {}
): Promise<void> {
  const { signal } = run.controller
  const destination = run.slackDestination
  const timeouts = options.timeouts
  const effectiveLimit = (room: CollabRoom) => options.limitOverride ?? room.limit
  const failed = new Set<string>()
  const toolRecovery = new Set<string>()
  const deferredRelayReturns: RoomQueuedTurnRef[] = []
  let reachedFinal = false
  const isQueued = (botId: string) => queue.some(({ member }) => member.botId === botId)
  try {
    if (options.pendingTool) {
      const current = roomById(id)
      const pendingMember = current?.members.find((m) => m.botId === options.pendingTool!.botId)
      if (current && pendingMember) {
        const coordinator = current.coordinatorId ? current.members.find((m) => m.botId === current.coordinatorId) : undefined
        const executed = await executeWorkspaceTool(
          id, current, pendingMember, options.pendingTool.name, options.pendingTool.args, signal, destination
        )
        enqueueToolResult(executed, pendingMember, coordinator, queue, toolRecovery, effectiveLimit(current) > 0)
      }
    }
    for (let turn = 0; queue.length; turn++) {
      signal.throwIfAborted()
      const current = roomById(id)
      if (!current) break
      const coordinator = current.coordinatorId ? current.members.find((m) => m.botId === current.coordinatorId) : undefined
      const limit = effectiveLimit(current)
      if (turn >= limit) {
        const displayLimit = options.roundLimitLabel ?? limit
        const mergedPause = mergeRoundLimitPause(id, { limit: displayLimit, pending: snapshotQueue(queue) })
        pauseRoomOutboxForRoundLimit(id)
        setError(id, formatRoundLimitError(id, displayLimit, mergedPause.pending))
        break
      }
      const next = queue.shift()!
      const member = current.members.find((m) => m.botId === next.member.botId)
      if (!member) continue
      const isCoordinator = member.botId === coordinator?.botId
      if (next.handoff) recordHandoff(id, next.handoff, member.botId)
      const pendingKey = JSON.stringify([id, turnLockKey(member)])
      const relayCaps = current.mode === 'auto' ? resolveRoomRelayCaps(current) : undefined
      const relayHop = relayCaps ? Math.max(current.relayChain?.hops ?? 0, next.relayDepth ?? 0) : undefined
      emitRoomRun({ type: 'phase', roomId: id, phase: 'connecting', botId: member.botId })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: member.name },
        turnProgress: {
          ...s.turnProgress,
          [id]: {
            turn: turn + 1,
            limit,
            ...(relayCaps ? { relayHop, relayHopLimit: relayCaps.maxRelayHops } : {})
          }
        }
      }))
      const postId = createId('post')
      let pending: ReturnType<typeof memberReply> | undefined
      let reply: Awaited<ReturnType<typeof memberReply>>
      let claimedOutboxId: string | undefined
      let outboxItemSettled = false
      try {
        const previous = pendingTurns.get(pendingKey)
        if (previous) {
          const settled = await waitForPreviousTurn(
            previous,
            signal,
            timeouts?.predecessorGraceMs ?? ROOM_PREDECESSOR_GRACE_MS
          )
          if (!settled) {
            throw new RoomTurnError(`@${member.name} 上一轮仍未结束，请停止后重试`, false)
          }
        }
        signal.throwIfAborted()
        const active = roomById(id)
        if (!active) break
        const currentMember = active.members.find((m) => m.botId === member.botId)
        if (!currentMember) continue
        if (next.outboxItemId) {
          const claimed = await useOutboxStore.getState().claim(next.outboxItemId).catch(() => null)
          signal.throwIfAborted()
          if (!claimed) continue
          claimedOutboxId = next.outboxItemId
        }
        const onTurnAccepted = () => {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            const idToRelease = claimedOutboxId
            void useOutboxStore.getState().ack(idToRelease).catch(() => undefined)
            void useOutboxStore.getState().release(idToRelease, 'delivered').catch(() => undefined)
          }
          if (options.trackedBotId === member.botId) options.onTurnAccepted?.()
        }
        emitRoomRun({ type: 'phase', roomId: id, phase: 'streaming', botId: currentMember.botId })
        pending = memberReply(
          active,
          currentMember,
          next.trigger,
          postId,
          signal,
          {
            prepMs: timeouts?.prepMs ?? ROOM_PREP_TIMEOUT_MS,
            turnMs: timeouts?.turnMs ?? ROOM_TURN_TIMEOUT_MS
          },
          claimedOutboxId || (options.trackedBotId === member.botId && options.onTurnAccepted)
            ? { onAccepted: onTurnAccepted }
            : undefined
        )
        pendingTurns.set(pendingKey, pending)
        reply = await pending
      } catch (error) {
        if (signal.aborted) {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            await useOutboxStore.getState().release(claimedOutboxId, 'stopped', { reason: 'room-stopped' }).catch(() => undefined)
          }
          signal.throwIfAborted()
        }
        if (error instanceof RoomMemberUnavailableError) {
          if (claimedOutboxId && !outboxItemSettled) {
            outboxItemSettled = true
            await useOutboxStore.getState().release(claimedOutboxId, 'requeue').catch(() => undefined)
          } else if (!next.outboxItemId) {
            enqueueDeferredRoomTurn(id, member, next, Math.max(0, limit - turn))
          }
          if (options.trackedBotId === member.botId) {
            options.onTurnSettled?.({
              ok: false,
              accepted: false,
              error: error.message,
              failureKind: 'busy-offline'
            })
          }
          emitRoomRun({ type: 'phase', roomId: id, phase: 'retrying', botId: member.botId })
          useRooms.setState((s) => ({
            speakers: clearRoomSpeaker(s, id, member.name),
            liveReplies: { ...s.liveReplies, [id]: undefined }
          }))
          continue
        }
        if (isSupersededTurnError(error)) {
          if (options.trackedBotId === member.botId) {
            options.onTurnSettled?.({ ok: false, accepted: true, failureKind: 'superseded' })
          }
          useRooms.setState((s) => ({
            speakers: clearRoomSpeaker(s, id, member.name),
            liveReplies: { ...s.liveReplies, [id]: undefined }
          }))
          break
        }
        failed.add(member.botId)
        const detail = error instanceof Error ? error.message : String(error)
        const delivered = error instanceof RoomTurnError && error.delivered
        const failureKind = classifyOutboxSendError(error)
        if (options.trackedBotId === member.botId) {
          options.onTurnSettled?.({ ok: false, accepted: delivered, error: detail, failureKind })
        }
        if (failureKind !== 'busy-offline') {
          void useOutboxStore
            .getState()
            .pauseRoom(id, failureKind === 'auth' ? 'auth' : 'adapter-error', detail)
            .catch(() => undefined)
        }
        const skipped = isCoordinator && queue.length
          ? `，待回复：${queue.map(({ member: queued }) => '@' + queued.name).join('、')}`
          : ''
        setError(id, `@${member.name}：${delivered && detail !== NO_REPLY_ERROR ? `已送达，但没有回复（${detail}）` : detail}${skipped}`)
        const notice: RoomMessage = {
          id: createId('post'), author: 'BotArk', notice: true,
          text: roomFailureNotice(member.name, delivered), createdAt: Date.now()
        }
        useRooms.setState((s) => ({
          rooms: s.rooms.map((r) => r.id === id ? { ...r, messages: [...r.messages, notice] } : r),
          speakers: clearRoomSpeaker(s, id, member.name),
          liveReplies: { ...s.liveReplies, [id]: undefined }
        }))
        if (isCoordinator) break
        if (coordinator && !isQueued(coordinator.botId)) queue.push({ member: coordinator, trigger: notice, relayDepth: 0 })
        continue
      } finally {
        if (pending && pendingTurns.get(pendingKey) === pending) pendingTurns.delete(pendingKey)
        if (claimedOutboxId && !outboxItemSettled) {
          outboxItemSettled = true
          await useOutboxStore.getState().release(claimedOutboxId, 'requeue').catch(() => undefined)
        }
      }
      if (options.trackedBotId === member.botId) {
        options.onTurnSettled?.({ ok: true, accepted: true })
      }
      signal.throwIfAborted()
      const latest = roomById(id)
      if (!latest) break
      const latestLimit = effectiveLimit(latest)
      // Use the roster from the prompt to resolve names, then deliver by current bot ID.
      // Only slice by finalBubble when it is verifiably the tail of reply.text.
      const finalBubble = reply.finalBubble && reply.text.endsWith(reply.finalBubble)
        ? reply.finalBubble : undefined
      const classified = classifyRoomReply(finalBubble ?? reply.text, member.botId, current.members, latest, reply.media.length > 0)
      const currentMembers = new Map(latest.members.map((m) => [m.botId, m]))
      const targets = classified.kind === 'post' ? classified.botIds : []
      const done = classified.kind === 'final'
      const toolRequest = classified.kind === 'tool'
      const postText = finalBubble
        ? [done ? '[FINAL]' : '', reply.text.slice(0, -finalBubble.length).trimEnd(),
            done ? stripFinalPrefix(classified.text) : classified.text].filter(Boolean).join('\n\n')
        : classified.text
      const post: RoomMessage = {
        id: postId,
        author: member.name,
        authorBotId: member.botId,
        ...(done ? { final: true } : {}),
        ...(toolRequest || (reply.media.length && !stripFinalPrefix(postText).trim()) ? { localOnly: true } : {}),
        ...(reply.media.length ? { media: reply.media } : {}),
        ...(reply.mediaSource ? { mediaSource: reply.mediaSource } : {}),
        text: postText,
        createdAt: Date.now()
      }
      const appendPost = Boolean(post.text || post.media?.length || targets.length)
      const hasSession = Boolean(reply.sessionId || reply.hermesSessionKey)
      // A rotated/recreated upstream session starts empty: reset cursor so the next turn
      // re-seeds full framing, brief, and room memory instead of delta-only context.
      const cursor = reply.sessionRotated ? 0 : hasSession ? latest.messages.length + Number(appendPost) : 0
      const briefKey = hasSession && !reply.sessionRotated ? roomBriefKey(latest) : undefined
      const storedMember = currentMembers.get(member.botId)
      const members = storedMember && (storedMember.cursor !== cursor || storedMember.sessionId !== reply.sessionId ||
        storedMember.hermesSessionKey !== reply.hermesSessionKey || storedMember.briefKey !== briefKey)
        ? latest.members.map((m) => m === storedMember ? {
          ...m, cursor, briefKey, sessionId: reply.sessionId, hermesSessionKey: reply.hermesSessionKey
        } : m)
        : latest.members
      const isCoordinatorReport = Boolean(
        latest.coordinatorId &&
        member.botId === latest.coordinatorId &&
        next.handoff?.authorBotId &&
        next.handoff.authorBotId !== latest.coordinatorId
      )
      const relayChain = latest.mode === 'auto'
        ? recordRelayTurn(latest.relayChain, {
            botId: member.botId,
            depth: next.relayDepth ?? 0,
            isCoordinatorReport,
            isToolContinuation: Boolean(next.toolContinuation)
          })
        : undefined
      // Same-member [TOOL] continuations are one unit of work with the tool request that
      // already reset the counter, so they never count as additional stall turns.
      const stallConfig = latest.mode === 'auto' ? resolveRoomStallConfig(latest) : undefined
      const stallTracked = Boolean(stallConfig?.enabled) && !next.toolContinuation
      const nextStallState = stallTracked
        ? recordStallTurn(latest.stallState, hasObservableProgress(post, {
            isFinalDeliverable: done,
            isToolAction: toolRequest,
            members: latest.members,
            priorMessages: latest.messages
          }))
        : undefined
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => {
          if (r.id !== id) return r
          const updated: CollabRoom = {
            ...r,
            finalId: done ? post.id : undefined,
            messages: appendPost ? [...r.messages, post] : r.messages,
            members,
            ...(relayChain ? { relayChain } : {})
          }
          if (stallTracked) {
            if (nextStallState) updated.stallState = nextStallState
            else delete updated.stallState
          }
          return withRoomUnread(r, advanceRoomMemory(updated))
        }),
        speakers: clearRoomSpeaker(s, id, member.name),
        liveReplies: { ...s.liveReplies, [id]: undefined }
      }))
      // A finished turn that used the project leaves a short result for other attached sessions.
      if (!toolRequest && reply.projectBriefed && !roomProjectTarget(latest, destination).external) {
        collectProjectResult({
          target: { kind: 'room', id },
          botId: member.botId,
          botName: member.name,
          sourceName: latest.title,
          text: postText
        })
      }
      if (done) {
        reachedFinal = true
        break
      }
      if (toolRequest) {
        let parsedTool: { name: string; args: Record<string, unknown> } | undefined
        let parseError: unknown
        try {
          signal.throwIfAborted()
          parsedTool = requestedTool(post.text)
          if (!parsedTool) throw new Error('无效的工具请求')
        } catch (error) {
          signal.throwIfAborted()
          parsedTool = undefined
          parseError = error
        }
        if (!parsedTool) {
          const executed = await executeWorkspaceTool(
            id, latest, member, undefined, {}, signal, destination, parseError ?? new Error('无效的工具请求')
          )
          enqueueToolResult(executed, member, coordinator, queue, toolRecovery, turn + 1 < latestLimit, next.relayDepth ?? 0)
          continue
        }
        if (turn + 1 >= latestLimit) {
          const displayLimit = options.roundLimitLabel ?? latestLimit
          mergeRoundLimitPause(id, {
            limit: displayLimit,
            pending: snapshotQueue(queue),
            pendingTool: { botId: member.botId, name: parsedTool.name, args: parsedTool.args, postId: post.id }
          })
          pauseRoomOutboxForRoundLimit(id)
          setError(id, `已达 ${displayLimit} 轮上限，工具 ${parsedTool.name} 尚未执行。`)
          break
        }
        const executed = await executeWorkspaceTool(
          id, latest, member, parsedTool.name, parsedTool.args, signal, destination
        )
        enqueueToolResult(executed, member, coordinator, queue, toolRecovery, turn + 1 < latestLimit, next.relayDepth ?? 0)
        continue
      }
      const candidateTargets = targets.filter((botId) => currentMembers.has(botId) && botId !== member.botId && !failed.has(botId))
      if (candidateTargets.length > 0) {
        const updatedRoom = roomById(id) ?? latest
        const evaluation = evaluateRelayHandoff({
          room: updatedRoom,
          speakerBotId: member.botId,
          speakerDepth: next.relayDepth ?? 0,
          ...(next.handoff?.authorBotId ? { invokedByBotId: next.handoff.authorBotId } : {}),
          targetBotIds: candidateTargets
        })
        if (evaluation.pauseReason) {
          const targetRefs: RoomQueuedTurnRef[] = candidateTargets.map((botId) => ({
            botId, triggerId: post.id, handoffId: post.id
          }))
          const mergedPause = mergeRoundLimitPause(id, {
            limit: evaluation.pauseLimit!,
            reason: evaluation.pauseReason,
            relayMemberBotIds: evaluation.blockedBotIds,
            pending: [...targetRefs, ...snapshotQueue(queue)]
          })
          pauseRoomOutboxForRoundLimit(id)
          setError(id, formatRoomPauseError(id, mergedPause))
          break
        }
        if (evaluation.blockedBotIds.length > 0) {
          const targetRefs: RoomQueuedTurnRef[] = evaluation.blockedBotIds.map((botId) => ({
            botId, triggerId: post.id, handoffId: post.id
          }))
          if (evaluation.allowedBotIds.length === 0 && queue.length === 0) {
            const mergedPause = mergeRoundLimitPause(id, {
              limit: 1,
              reason: 'relay-return',
              relayMemberBotIds: evaluation.blockedBotIds,
              pending: targetRefs
            })
            pauseRoomOutboxForRoundLimit(id)
            setError(id, formatRoomPauseError(id, mergedPause))
            break
          }
          // Other members are still queued (or forwarding): record the blocked hand-back
          // so it surfaces once the queue drains instead of disappearing silently.
          deferredRelayReturns.push(...targetRefs)
        }
        for (const botId of evaluation.allowedBotIds) {
          const target = currentMembers.get(botId)
          if (!target) continue
          const queued = queue.find(({ member: queuedMember }) => queuedMember.botId === botId)
          if (queued) {
            queued.trigger = post
            queued.handoff = post
            queued.relayDepth = evaluation.nextDepth
          } else {
            queue.push({ member: target, trigger: post, handoff: post, relayDepth: evaluation.nextDepth })
          }
        }
      }
      if (stallConfig?.enabled && stallTracked && nextStallState) {
        const stallAction = evaluateRoomStall(nextStallState, stallConfig, queue.length > 0)
        if (stallAction === 'remind') {
          const reminder: RoomMessage = {
            id: createId('post'),
            author: 'BotArk',
            stallReminder: true,
            localOnly: true,
            text: STALL_REMINDER_NOTICE,
            createdAt: Date.now()
          }
          update(id, (r) => advanceRoomMemory({
            ...r,
            stallState: { turns: nextStallState.turns, reminded: true, remindedAtTurn: nextStallState.turns },
            messages: [...r.messages, reminder]
          }))
        } else if (stallAction === 'escalate') {
          const mergedPause = mergeRoundLimitPause(id, {
            limit: nextStallState.turns,
            reason: 'stall-escalated',
            pending: snapshotQueue(queue)
          })
          pauseRoomOutboxForRoundLimit(id)
          setError(id, formatRoomPauseError(id, mergedPause))
          break
        }
      }
    }
    if (
      deferredRelayReturns.length > 0 &&
      queue.length === 0 &&
      !reachedFinal &&
      !signal.aborted &&
      !useRooms.getState().roundLimitPauses[id] &&
      !useRooms.getState().errors[id]
    ) {
      const mergedPause = mergeRoundLimitPause(id, {
        limit: 1,
        reason: 'relay-return',
        relayMemberBotIds: [...new Set(deferredRelayReturns.map((r) => r.botId))],
        pending: deferredRelayReturns
      })
      pauseRoomOutboxForRoundLimit(id)
      setError(id, formatRoomPauseError(id, mergedPause))
    }
  } catch (e) {
    if (!signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: undefined },
        liveReplies: { ...s.liveReplies, [id]: undefined },
        turnProgress: { ...s.turnProgress, [id]: undefined }
      }))
    }
    run.finish()
  }
}

/**
 * Resumes a room paused at its round cap, relay cap, or stall escalation for
 * another `extraRounds` turns (defaulting to `room.limit`) without appending a
 * new human brief or resetting member sessions, cursors, or room memory.
 * Resuming from a pause starts a fresh relay chain and stall window and
 * preserves queued outbox items.
 */
export async function continueRoom(id: string, extraRounds?: number): Promise<void> {
  if (runs.has(id)) return
  const pause = useRooms.getState().roundLimitPauses[id]
  const outbox = useOutboxStore.getState()
  // Only unpaused or round-limit-paused queues join a continuation; manual/room-stopped/auth queues stay held.
  const deferredQueues = Object.values(outbox.queues).filter(
    (q) =>
      q.target.kind === 'room-member' &&
      q.target.roomId === id &&
      q.items.length > 0 &&
      (!q.paused || q.paused.reason === 'round-limit')
  )
  if (!pause && deferredQueues.length === 0) return
  reconcileRooms(id)
  const room = roomById(id)
  if (!room) return
  stopRoom(id)
  setError(id)
  setRoundLimitPause(id, undefined)
  if (pause && (room.relayChain || room.stallState)) {
    update(id, (r) => ({ ...r, relayChain: undefined, stallState: undefined }))
  }
  const run = createRoomRun(id, roomSlackDestination(room))
  const byId = new Map(room.messages.map((m) => [m.id, m]))
  const fallbackTrigger = room.messages.at(-1)
  const queue: QueuedRoomTurn[] = []
  const turnRefKey = (botId: string, triggerId: string, handoffId?: string) =>
    JSON.stringify([botId, triggerId, handoffId ?? null])
  const outboxByRef = new Map<string, string>()
  for (const deferred of deferredQueues) {
    for (const item of deferred.items) {
      if (item.status === 'sending' || item.target.kind !== 'room-member' || !item.roomTriggerId) continue
      const ref = turnRefKey(item.target.memberBotId, item.roomTriggerId, item.roomHandoffId)
      if (!outboxByRef.has(ref)) outboxByRef.set(ref, item.id)
    }
  }
  const pairedOutboxIds = new Set<string>()
  for (const item of pause?.pending ?? []) {
    const member = room.members.find((m) => m.botId === item.botId)
    const trigger = byId.get(item.triggerId) ?? fallbackTrigger
    if (!member || !trigger) continue
    const handoff = item.handoffId ? byId.get(item.handoffId) : undefined
    const pairedId = outboxByRef.get(turnRefKey(item.botId, trigger.id, item.handoffId))
    if (pairedId) pairedOutboxIds.add(pairedId)
    const relayDepth = handoff?.authorBotId && member.botId !== room.coordinatorId ? 1 : 0
    queue.push({
      member,
      trigger,
      ...(handoff ? { handoff } : {}),
      ...(pairedId ? { outboxItemId: pairedId } : {}),
      relayDepth
    })
  }
  for (const deferred of deferredQueues) {
    const deferredTarget = deferred.target
    if (deferredTarget.kind !== 'room-member') continue
    const member = room.members.find((m) => m.botId === deferredTarget.memberBotId)
    if (!member) continue
    if (deferred.paused?.reason === 'round-limit') {
      await outbox.resume(deferred.key).catch(() => undefined)
    }
    for (const item of deferred.items) {
      if (item.status === 'sending' || pairedOutboxIds.has(item.id)) continue
      const baseTrigger = (item.roomTriggerId ? byId.get(item.roomTriggerId) : undefined) ?? fallbackTrigger
      const trigger = baseTrigger && item.text.trim() && item.text.trim() !== baseTrigger.text
        ? { ...baseTrigger, text: item.text.trim() }
        : baseTrigger ?? { id: item.id, author: 'User', text: item.text, createdAt: Date.now() }
      const handoff = item.roomHandoffId ? byId.get(item.roomHandoffId) : undefined
      const relayDepth = handoff?.authorBotId && member.botId !== room.coordinatorId ? 1 : 0
      // Keep the item in the outbox until runRoomLoop actually claims & dispatches it.
      queue.push({ member, trigger, ...(handoff ? { handoff } : {}), outboxItemId: item.id, relayDepth })
    }
  }
  const limitOverride = typeof extraRounds === 'number' && Number.isFinite(extraRounds)
    ? Math.max(1, Math.min(24, Math.round(extraRounds)))
    : undefined
  await runRoomLoop(id, run, queue, { limitOverride, pendingTool: pause?.pendingTool })
}

/** Deliver the head queued follow-up for a room member through the standard room loop & round/relay budgets. */
export async function deliverQueuedRoomMemberTurn(
  item: OutboxItem,
  hooks?: { onAccepted?: () => void }
): Promise<DeliverOutcome> {
  const target = item.target
  if (target.kind !== 'room-member') {
    return { ok: false, accepted: false, error: 'Invalid room outbox target', failureKind: 'adapter-error' }
  }
  const roomId = target.roomId
  if (runs.has(roomId)) return { ok: false, accepted: false, failureKind: 'busy-offline' }
  const room = roomById(roomId)
  if (!room) return { ok: false, accepted: false, error: 'Room no longer exists', failureKind: 'adapter-error' }
  const member = room.members.find((m) => m.botId === target.memberBotId)
  if (!member) return { ok: false, accepted: false, error: 'Room member no longer exists', failureKind: 'adapter-error' }
  if (isRoomMemberUnavailable(member)) {
    return { ok: false, accepted: false, error: `@${member.name} 正忙或已断开连接`, failureKind: 'busy-offline' }
  }
  const existingPause = useRooms.getState().roundLimitPauses[roomId]
  if (existingPause && (item.roomRoundBudget === undefined || item.roomRoundBudget > 0)) {
    pauseRoomOutboxForRoundLimit(roomId)
    setError(roomId, formatRoomPauseError(roomId, existingPause))
    return { ok: false, accepted: false, error: 'Room round limit reached', failureKind: 'adapter-error' }
  }
  const byId = new Map(room.messages.map((m) => [m.id, m]))
  const baseTrigger = (item.roomTriggerId ? byId.get(item.roomTriggerId) : undefined) ?? room.messages.at(-1)
  const trigger = baseTrigger && item.text.trim() && item.text.trim() !== baseTrigger.text
    ? { ...baseTrigger, text: item.text.trim() }
    : baseTrigger ?? { id: item.id, author: 'User', text: item.text, createdAt: Date.now() }
  const handoff = item.roomHandoffId ? byId.get(item.roomHandoffId) : undefined
  const budget = item.roomRoundBudget ?? room.limit
  if (existingPause || budget <= 0) {
    const merged = mergeRoundLimitPause(roomId, {
      limit: existingPause?.reason ? existingPause.limit : room.limit,
      ...(existingPause?.reason ? { reason: existingPause.reason } : {}),
      pending: [{ botId: member.botId, triggerId: trigger.id, ...(handoff ? { handoffId: handoff.id } : {}) }]
    })
    pauseRoomOutboxForRoundLimit(roomId)
    setError(roomId, formatRoomPauseError(roomId, merged))
    return { ok: false, accepted: false, error: 'Room round limit reached', failureKind: 'adapter-error' }
  }
  const invokedByBotId = handoff?.authorBotId
  const relayDepth = invokedByBotId && member.botId !== room.coordinatorId ? (room.relayChain?.hops ?? 0) + 1 : 0
  if (invokedByBotId && room.mode === 'auto' && (!room.coordinatorId || member.botId !== room.coordinatorId)) {
    const evaluation = evaluateRelayHandoff({
      room,
      speakerBotId: invokedByBotId,
      speakerDepth: room.relayChain?.hops ?? 0,
      targetBotIds: [member.botId]
    })
    if (evaluation.pauseReason) {
      const merged = mergeRoundLimitPause(roomId, {
        limit: evaluation.pauseLimit!,
        reason: evaluation.pauseReason,
        relayMemberBotIds: evaluation.blockedBotIds,
        pending: [{ botId: member.botId, triggerId: trigger.id, handoffId: handoff.id }]
      })
      pauseRoomOutboxForRoundLimit(roomId)
      setError(roomId, formatRoomPauseError(roomId, merged))
      return { ok: false, accepted: false, error: 'Room round limit reached', failureKind: 'adapter-error' }
    }
  }
  const run = createRoomRun(roomId, roomSlackDestination(room))
  let settled: DeliverOutcome | undefined
  await runRoomLoop(roomId, run, [{ member, trigger, ...(handoff ? { handoff } : {}), relayDepth }], {
    limitOverride: budget,
    roundLimitLabel: room.limit,
    trackedBotId: member.botId,
    ...(hooks?.onAccepted ? { onTurnAccepted: hooks.onAccepted } : {}),
    onTurnSettled: (outcome) => {
      settled = outcome
    }
  })
  if (useRooms.getState().roundLimitPauses[roomId]) {
    pauseRoomOutboxForRoundLimit(roomId)
  }
  if (settled) return settled
  return { ok: false, accepted: false, failureKind: 'stopped' }
}

export async function submitBrief(
  id: string,
  input: string,
  { author = 'User', messageId = createId('post'), references = [], slackDestination, timeouts, scheduleId, onAccepted, runTag }: {
    author?: string
    messageId?: string
    references?: RoomReference[]
    slackDestination?: SlackDestination
    timeouts?: RoomRunTimeouts
    scheduleId?: string
    onAccepted?: () => void
    /** Ownership tag recorded on the run so external aborts only stop their own delegation. */
    runTag?: string
  } = {}
) {
  reconcileRooms(id)
  const room = roomById(id)
  const text = input.trim() || (references.length ? '请查看随附资料。' : '')
  if (!room || !text) return
  stopRoom(id)
  void useOutboxStore.getState().clearRoom(id).catch(() => undefined)
  setError(id)
  const destination = slackDestination ?? roomSlackDestination(room)
  const run = createRoomRun(id, destination, runTag)
  const signal = run.controller.signal
  const message: RoomMessage = {
    id: messageId, author, text, createdAt: Date.now(),
    ...(references.length ? { references } : {}),
    ...(scheduleId ? { scheduleId } : {})
  }
  try {
    update(id, (r) =>
      advanceRoomMemory({
        ...r,
        brief: text,
        finalId: undefined,
        relayChain: undefined,
        stallState: undefined,
        messages: [...r.messages, message]
      })
    )
    const coordinator = room.members.find((m) => m.botId === room.coordinatorId)
    const initial = coordinator ? [coordinator] : mentions(text, room.members)
    if (!initial.length && room.mode === 'auto') {
      const { accounts } = useBotStore.getState()
      const first = room.members.find((member) => {
        const status = adapterRegistry.get(member.platform)?.getStatus(member.accountId)
        return status === 'online' || status === 'attention'
      }) ?? room.members.find((member) => isConnectedStatus(accounts[member.accountId]?.status))
        ?? room.members[0]
      if (first) initial.push(first)
    }
    const queue: QueuedRoomTurn[] = initial.map((member) => ({ member, trigger: message, relayDepth: 0 }))
    if (room.members.length === 0) {
      setError(id, '群聊没有可对话的成员')
      return
    }
    if (!queue.length && room.mode === 'manual') {
      setError(
        id,
        `当前为「手动 @」模式，请用 @成员名 指定回复的成员（如 @${room.members[0]?.name ?? '成员'}）`
      )
      return
    }
    onAccepted?.()
    await runRoomLoop(id, run, queue, { timeouts })
  } catch (e) {
    if (!signal.aborted) setError(id, e instanceof Error ? e.message : String(e))
  } finally {
    if (runs.get(id) === run) {
      runs.delete(id)
      emitRoomRun({ type: 'end', roomId: id })
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, [id]: undefined },
        liveReplies: { ...s.liveReplies, [id]: undefined },
        turnProgress: { ...s.turnProgress, [id]: undefined }
      }))
    }
    run.finish()
  }
}

export type DelegatedRoomTaskErrorCode =
  | 'room_not_found'
  | 'invalid_task'
  | 'room_busy'
  | 'room_paused'
  | 'room_empty'
  | 'excluded_platform'
  | 'room_manual_mode'

export type DelegatedRoomTaskOutcome =
  | { ok: true; roomId: string; roomName: string; replies: RoomMessage[]; paused: boolean }
  | { ok: false; error: DelegatedRoomTaskErrorCode; message: string }

/**
 * Post a single externally delegated task into an idle local collaboration room (#376).
 *
 * Reuses `submitBrief` so the room's own mode, coordinator, round limits (#258), relay caps
 * (#339), stall reminder (#367), and per-directory auto-approval rules (#347) all apply.
 * Unlike an interactive brief, this never interrupts an active turn, never clears queued user
 * messages, refuses paused rooms, and refuses rooms containing an excluded platform (`fo`, `gemini-web`).
 * Returns only the raw messages appended after the delegated post (main re-sanitizes them).
 */
export async function submitDelegatedRoomTask(
  id: string,
  input: string,
  opts: { runTag: string }
): Promise<DelegatedRoomTaskOutcome> {
  // Check the stored room before reconciliation so a stale excluded-platform member (`fo`, `gemini-web`)
  // fails closed instead of being silently stripped before the run.
  const stored = roomById(id)
  if (!stored) return { ok: false, error: 'room_not_found', message: 'This collaboration room no longer exists.' }
  if (stored.members.length > 0 && !isRoomEligibleDispatchTarget(stored)) {
    return {
      ok: false,
      error: 'excluded_platform',
      message: 'This collaboration room includes a bot on a platform excluded from external dispatch delegation.'
    }
  }
  reconcileRooms(id)
  const room = roomById(id)
  if (!room) return { ok: false, error: 'room_not_found', message: 'This collaboration room no longer exists.' }
  const text = input.trim()
  if (!text) return { ok: false, error: 'invalid_task', message: 'Delegated room task text must be non-empty.' }
  if (isRoomRunning(id)) {
    return {
      ok: false,
      error: 'room_busy',
      message: 'This collaboration room is currently running a turn. Try again after it finishes.'
    }
  }
  if (useRooms.getState().roundLimitPauses[id]) {
    return {
      ok: false,
      error: 'room_paused',
      message: 'This collaboration room is paused on its round, relay, or stall guard. Continue it in BotArk first.'
    }
  }
  if (hasQueuedRoomOutboxItems(id)) {
    return {
      ok: false,
      error: 'room_busy',
      message: 'This collaboration room has queued messages waiting to send. Try again after its queue drains.'
    }
  }
  if (room.members.length === 0) {
    return { ok: false, error: 'room_empty', message: 'This collaboration room has no bot members.' }
  }
  if (!isRoomEligibleDispatchTarget(room)) {
    return {
      ok: false,
      error: 'excluded_platform',
      message: 'This collaboration room includes a bot on a platform excluded from external dispatch delegation.'
    }
  }
  const coordinator = room.members.find((member) => member.botId === room.coordinatorId)
  if (room.mode === 'manual' && !coordinator && mentions(text, room.members).length === 0) {
    return {
      ok: false,
      error: 'room_manual_mode',
      message: 'This room is in manual @mention mode. Mention a room member (for example @Name) in the task text.'
    }
  }

  const messageId = createId('post')
  await submitBrief(id, text, { author: 'User', messageId, runTag: opts.runTag })

  const latest = roomById(id)
  if (!latest) return { ok: false, error: 'room_not_found', message: 'This collaboration room was deleted during the task.' }
  const postIndex = latest.messages.findIndex((message) => message.id === messageId)
  const replies = postIndex >= 0 ? latest.messages.slice(postIndex + 1) : []
  return {
    ok: true,
    roomId: latest.id,
    roomName: latest.title || 'Room',
    replies,
    paused: Boolean(useRooms.getState().roundLimitPauses[id])
  }
}
