import type { CollabRoom } from './model'

export const DEFAULT_MAX_RELAY_HOPS = 6
export const MIN_MAX_RELAY_HOPS = 1
export const MAX_MAX_RELAY_HOPS = 15

export const DEFAULT_MAX_REVISITS_PER_MEMBER = 3
export const MIN_MAX_REVISITS_PER_MEMBER = 1
export const MAX_MAX_REVISITS_PER_MEMBER = 10

export const DEFAULT_ALLOW_RELAY_RETURN = true

export interface RoomRelayCaps {
  maxRelayHops: number
  maxRevisitsPerMember: number
  allowRelayReturn: boolean
}

/**
 * Per-room autonomous relay chain counters.
 *
 * Reset whenever a human brief steers the room or the user clicks Continue on a
 * pause. Never injected into provider prompts or mirrored to mobile snapshots.
 */
export interface RoomRelayChainState {
  /** Highest bot→bot relay hop depth reached in the current chain (0 = only human-invoked turns so far). */
  hops: number
  /** Completed autonomous turns per member `botId` within the current chain. */
  memberTurns: Record<string, number>
}

export type RoomRelayPauseReason = 'max-relay-hops' | 'max-revisits' | 'relay-return'

export type RoomRelayCapRoom = Pick<
  CollabRoom,
  'mode' | 'coordinatorId' | 'maxRelayHops' | 'maxRevisitsPerMember' | 'allowRelayReturn' | 'relayChain'
>

function clampBoundedInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.round(raw)))
}

/** Clamp persisted/user `maxRelayHops` into [1, 15], falling back to 6 for non-finite or non-numeric input. */
export function clampMaxRelayHops(raw: unknown): number {
  return clampBoundedInt(raw, MIN_MAX_RELAY_HOPS, MAX_MAX_RELAY_HOPS, DEFAULT_MAX_RELAY_HOPS)
}

/** Clamp persisted/user `maxRevisitsPerMember` into [1, 10], falling back to 3 for non-finite or non-numeric input. */
export function clampMaxRevisitsPerMember(raw: unknown): number {
  return clampBoundedInt(raw, MIN_MAX_REVISITS_PER_MEMBER, MAX_MAX_REVISITS_PER_MEMBER, DEFAULT_MAX_REVISITS_PER_MEMBER)
}

/** Normalize persisted/user `allowRelayReturn`; non-boolean values preserve the default (`true`). */
export function normalizeAllowRelayReturn(raw: unknown): boolean {
  return typeof raw === 'boolean' ? raw : DEFAULT_ALLOW_RELAY_RETURN
}

/** Resolve effective per-room relay caps, applying safe defaults for omitted fields and clamping out-of-range values. */
export function resolveRoomRelayCaps(
  room: Pick<CollabRoom, 'maxRelayHops' | 'maxRevisitsPerMember' | 'allowRelayReturn'>
): RoomRelayCaps {
  return {
    maxRelayHops: clampMaxRelayHops(room.maxRelayHops),
    maxRevisitsPerMember: clampMaxRevisitsPerMember(room.maxRevisitsPerMember),
    allowRelayReturn: normalizeAllowRelayReturn(room.allowRelayReturn)
  }
}

/** Normalize a persisted `relayChain` object; zeroed or malformed counters normalize to `undefined`. */
export function normalizeRoomRelayChain(raw: unknown): RoomRelayChainState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const rawHops = record['hops']
  const hops =
    typeof rawHops === 'number' && Number.isFinite(rawHops) && rawHops > 0
      ? Math.min(MAX_MAX_RELAY_HOPS, Math.floor(rawHops))
      : 0
  const memberTurns: Record<string, number> = {}
  const rawTurns = record['memberTurns']
  if (rawTurns && typeof rawTurns === 'object' && !Array.isArray(rawTurns)) {
    for (const [botId, count] of Object.entries(rawTurns as Record<string, unknown>)) {
      if (!botId || typeof count !== 'number' || !Number.isFinite(count) || count <= 0) continue
      memberTurns[botId] = Math.min(MAX_MAX_REVISITS_PER_MEMBER, Math.floor(count))
    }
  }
  if (hops === 0 && Object.keys(memberTurns).length === 0) return undefined
  return { hops, memberTurns }
}

/**
 * Advance relay chain counters after a member completes a turn in an `auto` room.
 *
 * - Human-triggered turns (`depth: 0`) count toward that member's per-chain turn
 *   total without adding a bot→bot relay hop.
 * - Bot→bot relay turns (`depth >= 1`) raise `hops` to the chain's maximum depth
 *   and increment the speaker's per-chain turn total.
 * - Mandatory teammate→coordinator reports and same-member `[TOOL]` continuations
 *   do not count as new relay invocations (they stay bounded by `room.limit`).
 */
export function recordRelayTurn(
  chain: RoomRelayChainState | undefined,
  params: {
    botId: string
    depth: number
    isCoordinatorReport?: boolean
    isToolContinuation?: boolean
  }
): RoomRelayChainState | undefined {
  if (params.isCoordinatorReport || params.isToolContinuation) return chain
  const depth = Math.max(0, Math.floor(params.depth))
  const hops = Math.max(chain?.hops ?? 0, depth)
  const prevTurns = chain?.memberTurns ?? {}
  return {
    hops,
    memberTurns: {
      ...prevTurns,
      [params.botId]: (prevTurns[params.botId] ?? 0) + 1
    }
  }
}

export interface RelayHandoffEvaluation {
  /** Targets allowed to run after applying relay caps and `allowRelayReturn`. */
  allowedBotIds: string[]
  /** Non-empty when `maxRelayHops` or `maxRevisitsPerMember` pauses the room immediately. */
  pauseReason?: Extract<RoomRelayPauseReason, 'max-relay-hops' | 'max-revisits'>
  /** Effective cap value that triggered `pauseReason`. */
  pauseLimit?: number
  /** Members blocked by `pauseReason` or filtered out by `allowRelayReturn: false`. */
  blockedBotIds: string[]
  /** Relay hop depth assigned to `allowedBotIds` (or the coordinator's depth `0` on reports). */
  nextDepth: number
}

/**
 * Evaluate a bot's outgoing handoff targets against the room's relay caps.
 *
 * - `manual` rooms and mandatory teammate→coordinator reports are never capped.
 * - `maxRelayHops` pauses when the chain has already reached the hop cap or this
 *   handoff would exceed it.
 * - `maxRevisitsPerMember` pauses when any target has already taken that many
 *   turns in the current chain.
 * - `allowRelayReturn: false` filters out an immediate hand-back to `invokedByBotId`
 *   while still allowing other targets (e.g. A→B→C).
 */
export function evaluateRelayHandoff(params: {
  room: RoomRelayCapRoom
  speakerBotId: string
  speakerDepth: number
  invokedByBotId?: string
  targetBotIds: readonly string[]
}): RelayHandoffEvaluation {
  const { room, speakerBotId, invokedByBotId } = params
  const speakerDepth = Math.max(0, Math.floor(params.speakerDepth))
  const targets: string[] = []
  const seen = new Set<string>()
  for (const botId of params.targetBotIds) {
    if (!botId || botId === speakerBotId || seen.has(botId)) continue
    seen.add(botId)
    targets.push(botId)
  }

  if (targets.length === 0) {
    return { allowedBotIds: [], blockedBotIds: [], nextDepth: speakerDepth }
  }
  if (room.mode !== 'auto') {
    return { allowedBotIds: targets, blockedBotIds: [], nextDepth: speakerDepth }
  }
  // Teammates in a coordinator room always report back to the coordinator; that
  // protocol-mandated return is not a discretionary @-mention relay.
  if (room.coordinatorId && speakerBotId !== room.coordinatorId) {
    return { allowedBotIds: targets, blockedBotIds: [], nextDepth: 0 }
  }

  const caps = resolveRoomRelayCaps(room)
  const currentHops = room.relayChain?.hops ?? 0
  const nextDepth = speakerDepth + 1

  if (currentHops >= caps.maxRelayHops || nextDepth > caps.maxRelayHops) {
    return {
      allowedBotIds: [],
      pauseReason: 'max-relay-hops',
      pauseLimit: caps.maxRelayHops,
      blockedBotIds: targets,
      nextDepth
    }
  }

  const memberTurns = room.relayChain?.memberTurns ?? {}
  const revisited = targets.filter((botId) => (memberTurns[botId] ?? 0) >= caps.maxRevisitsPerMember)
  if (revisited.length > 0) {
    return {
      allowedBotIds: [],
      pauseReason: 'max-revisits',
      pauseLimit: caps.maxRevisitsPerMember,
      blockedBotIds: revisited,
      nextDepth
    }
  }

  if (!caps.allowRelayReturn && invokedByBotId && seen.has(invokedByBotId)) {
    return {
      allowedBotIds: targets.filter((botId) => botId !== invokedByBotId),
      blockedBotIds: [invokedByBotId],
      nextDepth
    }
  }

  return { allowedBotIds: targets, blockedBotIds: [], nextDepth }
}
