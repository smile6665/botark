import { PLATFORMS } from '@adapters/platforms'
import type { DisplayLocale } from '@shared/displayLocale'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { formatRunElapsed } from './liveRunsModel'

/** Fallback when a snapshot has not arrived yet; matches `ACTIVE_RUN_STUCK_THRESHOLD_MS` in main. */
export const DEFAULT_DESKTOP_STUCK_THRESHOLD_MS = 120_000

export type DesktopLiveRunPhaseKey =
  | 'liveRunsOverview.phase.queued'
  | 'liveRunsOverview.phase.connecting'
  | 'liveRunsOverview.phase.streaming'
  | 'liveRunsOverview.phase.waiting_tool'
  | 'liveRunsOverview.phase.waiting_approval'
  | 'liveRunsOverview.phase.retrying'

const PHASE_KEYS: Record<DesktopLiveRunView['phase'], DesktopLiveRunPhaseKey> = {
  queued: 'liveRunsOverview.phase.queued',
  connecting: 'liveRunsOverview.phase.connecting',
  streaming: 'liveRunsOverview.phase.streaming',
  waiting_tool: 'liveRunsOverview.phase.waiting_tool',
  waiting_approval: 'liveRunsOverview.phase.waiting_approval',
  retrying: 'liveRunsOverview.phase.retrying'
}

export function desktopRunPhaseKey(phase: DesktopLiveRunView['phase']): DesktopLiveRunPhaseKey {
  return PHASE_KEYS[phase] ?? 'liveRunsOverview.phase.queued'
}

export function desktopRunPlatformLabel(platformId: string): string {
  return PLATFORMS.find((platform) => platform.id === platformId)?.name ?? platformId
}

export function getDesktopRunElapsedMs(run: Pick<DesktopLiveRunView, 'startedAt'>, now: number): number {
  if (!Number.isFinite(run.startedAt) || run.startedAt <= 0) return 0
  return Math.max(0, now - run.startedAt)
}

/**
 * Recompute `stuck` against the renderer's ticking clock so a silent run crosses the
 * threshold live without waiting for another registry mutation. Honors the main-process
 * `stuck` flag from the snapshot as well.
 */
export function isDesktopRunStuck(
  run: Pick<DesktopLiveRunView, 'stuck' | 'lastActivityAt'>,
  now: number,
  stuckThresholdMs = DEFAULT_DESKTOP_STUCK_THRESHOLD_MS
): boolean {
  if (run.stuck) return true
  if (!Number.isFinite(run.lastActivityAt) || run.lastActivityAt <= 0) return false
  const threshold = Number.isFinite(stuckThresholdMs) && stuckThresholdMs > 0
    ? stuckThresholdMs
    : DEFAULT_DESKTOP_STUCK_THRESHOLD_MS
  return now - run.lastActivityAt > threshold
}

export function formatDesktopRunElapsed(
  run: Pick<DesktopLiveRunView, 'startedAt'>,
  now: number,
  locale: DisplayLocale
): string {
  const startedAt = Number.isFinite(run.startedAt) && run.startedAt > 0 ? run.startedAt : now
  return formatRunElapsed(startedAt, now, locale) ?? '0s'
}

function runPriority(run: DesktopLiveRunView, now: number, stuckThresholdMs: number): number {
  if (isDesktopRunStuck(run, now, stuckThresholdMs)) return 0
  if (run.phase === 'waiting_approval') return 1
  if (run.phase === 'retrying') return 2
  return 3
}

/** Deterministic ordering: stuck runs first, then approval/retry waits, then longest-running. */
export function compareDesktopLiveRuns(
  a: DesktopLiveRunView,
  b: DesktopLiveRunView,
  now: number,
  stuckThresholdMs = DEFAULT_DESKTOP_STUCK_THRESHOLD_MS
): number {
  const priority = runPriority(a, now, stuckThresholdMs) - runPriority(b, now, stuckThresholdMs)
  if (priority !== 0) return priority
  if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt
  return a.runId.localeCompare(b.runId)
}

export function sortDesktopLiveRuns(
  runs: readonly DesktopLiveRunView[],
  now: number,
  stuckThresholdMs = DEFAULT_DESKTOP_STUCK_THRESHOLD_MS
): DesktopLiveRunView[] {
  return [...runs].sort((a, b) => compareDesktopLiveRuns(a, b, now, stuckThresholdMs))
}

export interface DesktopRunTargetLookup {
  bots: readonly Bot[]
  rooms: readonly CollabRoom[]
}

export type DesktopRunTarget =
  | { kind: 'bot'; targetId: string; exists: boolean; bot?: Bot; room?: undefined }
  | { kind: 'room'; targetId: string; exists: boolean; room?: CollabRoom; bot?: undefined }

/** Resolve the conversation/room a run belongs to, flagging targets that were deleted mid-run. */
export function resolveDesktopRunTarget(run: DesktopLiveRunView, lookup: DesktopRunTargetLookup): DesktopRunTarget {
  if (run.kind === 'room') {
    const roomId = run.roomId ?? ''
    const room = roomId ? lookup.rooms.find((candidate) => candidate.id === roomId) : undefined
    return { kind: 'room', targetId: roomId, exists: Boolean(room), ...(room ? { room } : {}) }
  }
  const bot = lookup.bots.find((candidate) => candidate.id === run.botId)
  return { kind: 'bot', targetId: run.botId, exists: Boolean(bot), ...(bot ? { bot } : {}) }
}

/**
 * Resolve the renderer-local account powering a desktop Live Run so the overview can show
 * quota headroom next to running work without exposing account ids over the main IPC projection.
 */
export function resolveDesktopRunAccountId(
  run: DesktopLiveRunView,
  lookup: DesktopRunTargetLookup
): string | undefined {
  const target = resolveDesktopRunTarget(run, lookup)
  if (target.kind === 'bot') return target.bot?.activeAccountId || undefined
  const room = target.room
  if (!room) return undefined
  const member =
    (run.botId ? room.members.find((candidate) => candidate.botId === run.botId) : undefined) ??
    room.members.find((candidate) => candidate.platform === run.platformId)
  return member?.accountId || undefined
}

/**
 * Navigate to the run's 1:1 bot chat or collaboration room. Returns `false` (without
 * navigating) when the bot or room was deleted so the panel can show a localized notice.
 */
export function jumpToDesktopLiveRun(run: DesktopLiveRunView, lookup?: DesktopRunTargetLookup): boolean {
  const store = useBotStore.getState()
  const resolvedLookup = lookup ?? { bots: store.bots, rooms: useRooms.getState().rooms }
  const target = resolveDesktopRunTarget(run, resolvedLookup)
  if (!target.exists || !target.targetId) return false
  const targetId = target.targetId
  // Mirror `jumpToLiveRun`: show the native conversation before `selectBot` reads `webSessionByBot`.
  useBotStore.setState((s) => ({
    ...(s.selectedBotId === targetId && s.webSessionOpen
      ? { webSessionOpen: false, webSessionTargetUrl: null }
      : {}),
    webSessionByBot: { ...(s.webSessionByBot ?? {}), [targetId]: false },
    liveRunsOpen: false
  }))
  store.selectBot(targetId)
  return true
}
