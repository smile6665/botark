import { createId } from '@shared/id'
import {
  freshRoomSession,
  isHumanRoomMessage,
  stripFinalPrefix,
  type CollabRoom,
  type RoomBranchOrigin,
  type RoomMessage
} from './model'
import { rebuildRoomMemory } from './roomMemory'
import {
  clampMaxRelayHops,
  clampMaxRevisitsPerMember,
  normalizeAllowRelayReturn
} from './roomRelayCaps'
import { clampStallEscalateAfter, clampStallRemindAfter } from './roomStallReminder'
import { isToolRequest } from './toolRequests'

export interface RoomBranchContext {
  slackDestinations?: Readonly<Record<string, unknown>>
  externalAudiences?: Readonly<Record<string, unknown>>
}

/**
 * v1 scope (#272): local collaboration rooms only. PeerSync multi-owner rooms
 * live outside `useRooms`, and coordinator or Slack-linked/forked rooms are
 * excluded so a branch never inherits external mirroring or admin-managed rosters.
 */
export function canBranchRoom(room: CollabRoom | undefined, context?: RoomBranchContext): boolean {
  if (!room || typeof room.id !== 'string' || !room.id) return false
  if (room.coordinatorId) return false
  if (room.slackParent || room.slackChannel || room.slackThread) return false
  if (context?.slackDestinations?.[room.id] || context?.externalAudiences?.[room.id]) return false
  return true
}

export function normalizeRoomBranchOrigin(raw: unknown): RoomBranchOrigin | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const parentRoomId = typeof record.parentRoomId === 'string' ? record.parentRoomId.trim() : ''
  const parentMessageId = typeof record.parentMessageId === 'string' ? record.parentMessageId.trim() : ''
  if (!parentRoomId || !parentMessageId) return undefined
  const branchedAtMessageCount =
    typeof record.branchedAtMessageCount === 'number' && Number.isFinite(record.branchedAtMessageCount)
      ? Math.max(0, Math.floor(record.branchedAtMessageCount))
      : 0
  const branchedAt =
    typeof record.branchedAt === 'number' && Number.isFinite(record.branchedAt) && record.branchedAt > 0
      ? record.branchedAt
      : 0
  const parentRoomTitle =
    typeof record.parentRoomTitle === 'string' && record.parentRoomTitle.trim()
      ? record.parentRoomTitle
      : undefined
  return {
    parentRoomId,
    parentMessageId,
    branchedAtMessageCount,
    branchedAt,
    ...(parentRoomTitle ? { parentRoomTitle } : {})
  }
}

export interface CreateBranchedRoomOptions {
  id?: string
  title?: string
  now?: number
}

/**
 * Builds an independent local room seeded with `parent.messages[0..branchIndex]`.
 *
 * - Never copies `parent.memory` (which may summarize messages past the branch
 *   point or carry a stale `coveredCount`); rebuilds strictly from the slice.
 * - Resets every member's provider session, cursor, briefKey, and Hermes key
 *   via `freshRoomSession()` so no bot resumes a parent session.
 * - Starts in `manual` mode with `finalId: undefined`, an empty `brief`, and a
 *   fresh room ID so no workspace, outbox, schedules, or runtime pauses carry over.
 * - Inherits the parent's relay loop-prevention settings (`maxRelayHops`,
 *   `maxRevisitsPerMember`, `allowRelayReturn`, matching `limit` and `promptBudget`)
 *   and stall-reminder thresholds (`stallRemindAfter`, `stallEscalateAfter`)
 *   while always starting with zeroed `relayChain` and `stallState` counters.
 */
export function createBranchedRoom(
  parent: CollabRoom,
  messageId: string,
  options: CreateBranchedRoomOptions = {}
): CollabRoom | undefined {
  const branchIndex = parent.messages.findIndex((m) => m.id === messageId)
  if (branchIndex < 0) return undefined
  const copiedMessages = parent.messages.slice(0, branchIndex + 1)
  const now = options.now ?? Date.now()
  const branchOrigin: RoomBranchOrigin = {
    parentRoomId: parent.id,
    parentMessageId: messageId,
    branchedAtMessageCount: copiedMessages.length,
    branchedAt: now,
    ...(parent.title.trim() ? { parentRoomTitle: parent.title } : {})
  }
  const seeded: CollabRoom = {
    id: options.id ?? createId('room'),
    title: options.title?.trim() || `${parent.title} · Branch`,
    ...(parent.avatar ? { avatar: parent.avatar } : {}),
    ...(parent.avatarShape ? { avatarShape: parent.avatarShape } : {}),
    ...(parent.avatarColor ? { avatarColor: parent.avatarColor } : {}),
    members: parent.members.map((member) => ({ ...member, ...freshRoomSession(member.platform) })),
    messages: copiedMessages,
    mode: 'manual',
    limit: parent.limit,
    brief: '',
    createdAt: now,
    ...(parent.promptBudget ? { promptBudget: parent.promptBudget } : {}),
    ...(parent.maxRelayHops !== undefined ? { maxRelayHops: clampMaxRelayHops(parent.maxRelayHops) } : {}),
    ...(parent.maxRevisitsPerMember !== undefined
      ? { maxRevisitsPerMember: clampMaxRevisitsPerMember(parent.maxRevisitsPerMember) }
      : {}),
    ...(parent.allowRelayReturn !== undefined
      ? { allowRelayReturn: normalizeAllowRelayReturn(parent.allowRelayReturn) }
      : {}),
    ...(parent.stallRemindAfter !== undefined
      ? { stallRemindAfter: clampStallRemindAfter(parent.stallRemindAfter) }
      : {}),
    ...(parent.stallEscalateAfter !== undefined
      ? { stallEscalateAfter: clampStallEscalateAfter(parent.stallEscalateAfter) }
      : {}),
    branchOrigin
  }
  return rebuildRoomMemory(seeded, { now })
}

export interface BranchConclusionCandidate {
  message: RoomMessage
  body: string
}

function conclusionBody(room: CollabRoom, message: RoomMessage): string {
  const raw = message.final || message.id === room.finalId ? stripFinalPrefix(message.text) : message.text
  return raw.trim()
}

function isAssistantConclusionMessage(message: RoomMessage): boolean {
  if (message.notice || message.stallReminder) return false
  if (!message.authorBotId && message.author === 'Tool') return false
  if (isHumanRoomMessage(message)) return false
  if (isToolRequest(message.text)) return false
  return true
}

/** Assistant replies in a branched room that can be sent back to the parent as a conclusion. */
export function listBranchConclusionCandidates(room: CollabRoom): BranchConclusionCandidate[] {
  const out: BranchConclusionCandidate[] = []
  for (const message of room.messages) {
    if (!isAssistantConclusionMessage(message)) continue
    const body = conclusionBody(room, message)
    if (!body) continue
    out.push({ message, body })
  }
  return out
}

/** Picks the final deliverable when present, otherwise the latest assistant reply. */
export function defaultBranchConclusionId(room: CollabRoom): string | undefined {
  const candidates = listBranchConclusionCandidates(room)
  if (!candidates.length) return undefined
  if (room.finalId && candidates.some((c) => c.message.id === room.finalId)) return room.finalId
  return candidates.at(-1)?.message.id
}

export type BuildBranchConclusionFailure =
  | 'not-a-branch'
  | 'message-missing'
  | 'not-assistant-message'
  | 'empty-message'

export type SendBranchConclusionResult =
  | { ok: true; parentRoomId: string; message: RoomMessage }
  | { ok: false; reason: BuildBranchConclusionFailure | 'parent-missing' }

/**
 * Formats a user-attributed conclusion message for the parent room, noting the
 * branch room and assistant author in both structured provenance (`branchSource`)
 * and a plain-text header visible to bots, exports, and mobile clients.
 */
export function buildBranchConclusionMessage(
  branch: CollabRoom,
  messageId: string,
  options: { id?: string; now?: number } = {}
): { ok: true; message: RoomMessage } | { ok: false; reason: BuildBranchConclusionFailure } {
  if (!branch.branchOrigin?.parentRoomId) return { ok: false, reason: 'not-a-branch' }
  const message = branch.messages.find((m) => m.id === messageId)
  if (!message) return { ok: false, reason: 'message-missing' }
  if (!isAssistantConclusionMessage(message)) return { ok: false, reason: 'not-assistant-message' }
  const body = conclusionBody(branch, message)
  if (!body) return { ok: false, reason: 'empty-message' }
  const header = `[Branch: ${branch.title} · ${message.author}]`
  return {
    ok: true,
    message: {
      id: options.id ?? createId('post'),
      author: 'User',
      text: `${header}\n\n${body}`,
      branchSource: {
        roomId: branch.id,
        roomTitle: branch.title,
        messageId: message.id,
        author: message.author
      },
      createdAt: options.now ?? Date.now()
    }
  }
}
