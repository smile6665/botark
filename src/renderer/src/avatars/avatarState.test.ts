import { describe, expect, it } from 'vitest'
import { ACTIONS, STATES } from '@meowsora/bloub-core'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import {
  STUCK_GESTURE,
  avatarStateCopyKey,
  createStuckGestureTracker,
  decisionAvatarActivity,
  isApprovalDecisionOption,
  liveRunAvatarActivity,
  roomMemberAvatarState
} from './avatarState'

const STATE_IDS = new Set<string>(STATES.map((state) => state.id))
const ACTION_IDS = new Set<string>(ACTIONS.map((action) => action.id))

const ALL_PHASES: ReadonlyArray<DesktopLiveRunView['phase']> = [
  'queued',
  'connecting',
  'streaming',
  'waiting_tool',
  'waiting_approval',
  'retrying'
]

describe('liveRunAvatarActivity', () => {
  it('maps every Live Runs phase to a valid Bloub state and gesture', () => {
    expect(liveRunAvatarActivity('queued')).toEqual({ state: 'listen' })
    expect(liveRunAvatarActivity('connecting')).toEqual({ state: 'think' })
    expect(liveRunAvatarActivity('streaming')).toEqual({ state: 'speak' })
    expect(liveRunAvatarActivity('waiting_tool')).toEqual({ state: 'work', entryGesture: 'peek' })
    expect(liveRunAvatarActivity('waiting_approval')).toEqual({ state: 'listen', entryGesture: 'glance' })
    expect(liveRunAvatarActivity('retrying')).toEqual({ state: 'think' })

    for (const phase of ALL_PHASES) {
      const activity = liveRunAvatarActivity(phase)
      expect(STATE_IDS.has(activity.state), `invalid state for ${phase}`).toBe(true)
      if (activity.entryGesture) {
        expect(ACTION_IDS.has(activity.entryGesture), `invalid gesture for ${phase}`).toBe(true)
      }
    }
  })
})

describe('createStuckGestureTracker', () => {
  it('fires startle once per false -> true stuck transition, never on repeated stuck ticks', () => {
    const tracker = createStuckGestureTracker()
    expect(ACTION_IDS.has(STUCK_GESTURE)).toBe(true)

    // Simulate 1s overview ticks while healthy, then stuck for many ticks.
    expect(tracker.update('run-1', false)).toBeUndefined()
    expect(tracker.update('run-1', false)).toBeUndefined()
    expect(tracker.update('run-1', true)).toBe('startle')
    for (let tick = 0; tick < 20; tick++) {
      expect(tracker.update('run-1', true)).toBeUndefined()
    }
  })

  it('re-arms only after the run recovers from stuck', () => {
    const tracker = createStuckGestureTracker()
    expect(tracker.update('run-1', true)).toBe('startle')
    expect(tracker.update('run-1', true)).toBeUndefined()
    expect(tracker.update('run-1', false)).toBeUndefined()
    expect(tracker.update('run-1', true)).toBe('startle')
  })

  it('tracks each run independently and prunes finished runs', () => {
    const tracker = createStuckGestureTracker()
    expect(tracker.update('run-a', true)).toBe('startle')
    expect(tracker.update('run-b', false)).toBeUndefined()
    expect(tracker.update('run-b', true)).toBe('startle')
    expect(tracker.update('run-a', true)).toBeUndefined()

    tracker.retain(new Set(['run-b']))
    // run-a was pruned, so seeing it stuck again is treated as a fresh edge.
    expect(tracker.update('run-a', true)).toBe('startle')

    tracker.reset()
    expect(tracker.update('run-b', true)).toBe('startle')
  })
})

describe('roomMemberAvatarState', () => {
  it('maps speaking, thinking, queued-next, idle, and paused room members', () => {
    expect(
      roomMemberAvatarState({ isSpeaker: true, hasLiveReply: true, isQueuedNext: false, roomPaused: false })
    ).toBe('speak')
    expect(
      roomMemberAvatarState({ isSpeaker: true, hasLiveReply: false, isQueuedNext: false, roomPaused: false })
    ).toBe('think')
    expect(
      roomMemberAvatarState({ isSpeaker: false, hasLiveReply: false, isQueuedNext: true, roomPaused: false })
    ).toBe('listen')
    expect(
      roomMemberAvatarState({ isSpeaker: false, hasLiveReply: false, isQueuedNext: false, roomPaused: false })
    ).toBe('idle')
    expect(
      roomMemberAvatarState({ isSpeaker: false, hasLiveReply: false, isQueuedNext: true, roomPaused: true })
    ).toBe('sleep')
    // An active speaker always wins over a stale pause record.
    expect(
      roomMemberAvatarState({ isSpeaker: true, hasLiveReply: true, isQueuedNext: false, roomPaused: true })
    ).toBe('speak')
  })
})

describe('decisionAvatarActivity', () => {
  const item = {
    options: [
      { id: 'allow_once', label: 'Allow once', style: 'primary' as const },
      { id: 'deny', label: 'Deny', style: 'danger' as const },
      { id: 'reject', label: 'Reject', style: 'default' as const }
    ],
    optionRoutes: {
      allow_once: { decision: 'allow_once' },
      deny: { decision: 'deny' },
      reject: { decision: 'reject' }
    }
  }

  it('glances/listens while pending, thinks while submitting, and sleeps when expired', () => {
    expect(decisionAvatarActivity('pending', item)).toEqual({ state: 'listen', entryGesture: 'glance' })
    expect(decisionAvatarActivity('submitting', item)).toEqual({ state: 'think' })
    expect(decisionAvatarActivity('expired', item)).toEqual({ state: 'sleep' })
  })

  it('nods on approval and shakes on denial', () => {
    expect(decisionAvatarActivity('resolved', item, 'allow_once')).toEqual({ state: 'idle', entryGesture: 'nod' })
    expect(decisionAvatarActivity('resolved', item, 'deny')).toEqual({ state: 'idle', entryGesture: 'shake' })
    expect(decisionAvatarActivity('resolved', item, 'reject')).toEqual({ state: 'idle', entryGesture: 'shake' })
    expect(isApprovalDecisionOption(item, 'allow_once')).toBe(true)
    expect(isApprovalDecisionOption(item, 'deny')).toBe(false)
    expect(isApprovalDecisionOption(item, 'reject')).toBe(false)
    expect(isApprovalDecisionOption(item, undefined)).toBe(true)
  })
})

describe('avatarStateCopyKey', () => {
  it('returns a scoped i18n key for every Bloub state', () => {
    for (const state of STATES) {
      expect(avatarStateCopyKey(state.id)).toBe(`avatar.state.${state.id}`)
    }
  })
})
