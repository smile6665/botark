import type { ActionId, StateId } from '@meowsora/bloub-react'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import type { DecisionItem } from '@/workspace/decisionsModel'

export type DesktopLiveRunPhase = DesktopLiveRunView['phase']

export interface AvatarActivity {
  /** Continuous Bloub behavior (`STATES` id). */
  readonly state: StateId
  /** Optional one-shot Bloub gesture (`ACTIONS` id) played when entering this activity. */
  readonly entryGesture?: ActionId
}

/**
 * Map a desktop Live Run phase (`DesktopLiveRunView.phase`) to a Bloub behavior.
 * `waiting_tool` and `waiting_approval` add a subtle one-shot gesture (`peek` /
 * `glance`) on phase entry because Bloub models those as gestures, not loops.
 */
export function liveRunAvatarActivity(phase: DesktopLiveRunPhase): AvatarActivity {
  switch (phase) {
    case 'queued':
      return { state: 'listen' }
    case 'connecting':
      return { state: 'think' }
    case 'streaming':
      return { state: 'speak' }
    case 'waiting_tool':
      return { state: 'work', entryGesture: 'peek' }
    case 'waiting_approval':
      return { state: 'listen', entryGesture: 'glance' }
    case 'retrying':
      return { state: 'think' }
    default:
      return { state: 'idle' }
  }
}

/** One-shot gesture played when a Live Run crosses into `stuck`. */
export const STUCK_GESTURE: ActionId = 'startle'

export interface StuckGestureTracker {
  /** Returns `'startle'` only on a `false -> true` stuck transition for `runId`. */
  update(runId: string, stuck: boolean): ActionId | undefined
  /** Drop runs that are no longer listed so the map stays bounded. */
  retain(activeRunIds: ReadonlySet<string>): void
  reset(): void
}

/**
 * Tracks per-run stuck edges so a stuck run startles once per stuck episode —
 * never on every 1s overview tick — and re-arms only after the run recovers.
 */
export function createStuckGestureTracker(): StuckGestureTracker {
  const stuckByRun = new Map<string, boolean>()
  return {
    update(runId, stuck) {
      const wasStuck = stuckByRun.get(runId) ?? false
      stuckByRun.set(runId, stuck)
      return stuck && !wasStuck ? STUCK_GESTURE : undefined
    },
    retain(activeRunIds) {
      for (const runId of stuckByRun.keys()) {
        if (!activeRunIds.has(runId)) stuckByRun.delete(runId)
      }
    },
    reset() {
      stuckByRun.clear()
    }
  }
}

export interface RoomMemberAvatarInput {
  /** This member currently holds the room turn (`speakers[roomId] === member.name`). */
  readonly isSpeaker: boolean
  /** The current speaker has streamed visible reply text (vs. still preparing/thinking). */
  readonly hasLiveReply: boolean
  /** Mentioned or queued next for a handoff (derived task `waiting` or relay-pause pending). */
  readonly isQueuedNext: boolean
  /** Room is paused at its round limit or autonomous relay cap (#339) with no active speaker. */
  readonly roomPaused: boolean
}

/** Map a collaboration room member's live turn state to a Bloub behavior. */
export function roomMemberAvatarState(input: RoomMemberAvatarInput): StateId {
  if (input.isSpeaker) return input.hasLiveReply ? 'speak' : 'think'
  if (input.roomPaused) return 'sleep'
  if (input.isQueuedNext) return 'listen'
  return 'idle'
}

export type DecisionAvatarStatus = 'pending' | 'submitting' | 'resolved' | 'expired'

const DENY_KINDS = new Set(['deny', 'deny_always', 'reject', 'cancel'])

/** True when `optionId` approves/allows the request (nod); false when it denies/cancels (shake). */
export function isApprovalDecisionOption(
  item: Pick<DecisionItem, 'options' | 'optionRoutes'>,
  optionId: string | undefined
): boolean {
  if (!optionId) return true
  const kind = item.optionRoutes?.[optionId]?.decision ?? optionId
  if (DENY_KINDS.has(kind)) return false
  const option = item.options.find((candidate) => candidate.id === optionId)
  if (option?.style === 'danger') return false
  return true
}

/**
 * Map a Decision Inbox card's status to a Bloub behavior + one-shot gesture:
 * pending glances/listens, approving nods, denying shakes, expired sleeps.
 */
export function decisionAvatarActivity(
  status: DecisionAvatarStatus,
  item: Pick<DecisionItem, 'options' | 'optionRoutes'>,
  settledOptionId?: string
): AvatarActivity {
  switch (status) {
    case 'pending':
      return { state: 'listen', entryGesture: 'glance' }
    case 'submitting':
      return { state: 'think' }
    case 'resolved':
      return {
        state: 'idle',
        entryGesture: isApprovalDecisionOption(item, settledOptionId) ? 'nod' : 'shake'
      }
    case 'expired':
      return { state: 'sleep' }
  }
}

/** Scoped i18n key describing a Bloub state for non-decorative `aria-label`s. */
export type AvatarStateCopyKey =
  | 'avatar.state.idle'
  | 'avatar.state.listen'
  | 'avatar.state.think'
  | 'avatar.state.work'
  | 'avatar.state.speak'
  | 'avatar.state.sleep'

export function avatarStateCopyKey(state: StateId): AvatarStateCopyKey {
  switch (state) {
    case 'listen':
      return 'avatar.state.listen'
    case 'think':
      return 'avatar.state.think'
    case 'work':
      return 'avatar.state.work'
    case 'speak':
      return 'avatar.state.speak'
    case 'sleep':
      return 'avatar.state.sleep'
    case 'idle':
    default:
      return 'avatar.state.idle'
  }
}
