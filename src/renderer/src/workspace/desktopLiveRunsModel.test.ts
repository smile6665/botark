import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopLiveRunView } from '@shared/dispatchMcp'
import type { CollabRoom } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import {
  resetDesktopLiveRunsSyncForTests,
  sanitizeDesktopSnapshot
} from '@/services/desktopLiveRunsSync'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import {
  DEFAULT_DESKTOP_STUCK_THRESHOLD_MS,
  desktopRunPhaseKey,
  desktopRunPlatformLabel,
  formatDesktopRunElapsed,
  getDesktopRunElapsedMs,
  isDesktopRunStuck,
  jumpToDesktopLiveRun,
  resolveDesktopRunAccountId,
  resolveDesktopRunTarget,
  sortDesktopLiveRuns
} from './desktopLiveRunsModel'

const NOW = 1_800_000_000_000

function run(overrides: Partial<DesktopLiveRunView> = {}): DesktopLiveRunView {
  return {
    runId: 'bot:b1',
    kind: 'bot',
    botId: 'b1',
    botName: 'Research',
    platformId: 'grok',
    phase: 'streaming',
    startedAt: NOW - 10_000,
    lastActivityAt: NOW - 1_000,
    stuck: false,
    lastSummary: 'Streaming reply',
    ...overrides
  }
}

function bot(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: `Bot ${id}`,
    emoji: '',
    description: '',
    platformId: 'meta-muse',
    groupId: 'default',
    accountIds: [`acc-${id}`],
    activeAccountId: `acc-${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function room(id: string, title = 'Launch Room'): CollabRoom {
  return {
    id,
    title,
    members: [{ botId: 'b1', accountId: 'acc-b1', platform: 'meta-muse', name: 'Bot b1', cursor: 0 }],
    messages: [],
    mode: 'auto',
    limit: 6,
    brief: '',
    createdAt: 1
  }
}

beforeEach(() => {
  resetDesktopLiveRunsSyncForTests()
  useBotStore.setState({
    bots: [bot('b1')],
    accounts: { 'acc-b1': { id: 'acc-b1', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'online' } },
    selectedBotId: null,
    canvasOpen: false,
    liveRunsOpen: true,
    settingsOpen: false,
    webSessionOpen: false,
    webSessionByBot: {}
  })
  useRooms.setState({ rooms: [room('r1')], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
})

afterEach(() => {
  flushWorkspacePersistence()
  useRooms.setState({ rooms: [] })
  useBotStore.setState({ liveRunsOpen: false, selectedBotId: null, bots: [] })
  vi.restoreAllMocks()
})

describe('desktopLiveRunsModel — deterministic clock helpers', () => {
  it('computes elapsed from startedAt with an injected clock and clamps invalid/negative values', () => {
    expect(getDesktopRunElapsedMs(run({ startedAt: NOW - 42_000 }), NOW)).toBe(42_000)
    expect(getDesktopRunElapsedMs(run({ startedAt: NOW + 5_000 }), NOW)).toBe(0)
    expect(getDesktopRunElapsedMs(run({ startedAt: 0 }), NOW)).toBe(0)
    expect(getDesktopRunElapsedMs(run({ startedAt: Number.NaN }), NOW)).toBe(0)
    expect(formatDesktopRunElapsed(run({ startedAt: NOW - 42_000 }), NOW, 'en')).toBe('42s')
    expect(formatDesktopRunElapsed(run({ startedAt: NOW - 125_000 }), NOW, 'zh')).toBe('2 分钟')
    expect(formatDesktopRunElapsed(run({ startedAt: NOW - 3_600_000 }), NOW, 'ko')).toBe('1시간')
    expect(formatDesktopRunElapsed(run({ startedAt: 0 }), NOW, 'en')).toBe('0s')
  })

  it('flags stuck runs from the snapshot flag or when idle exceeds the threshold', () => {
    const threshold = DEFAULT_DESKTOP_STUCK_THRESHOLD_MS
    expect(isDesktopRunStuck(run({ stuck: true, lastActivityAt: NOW }), NOW, threshold)).toBe(true)
    expect(isDesktopRunStuck(run({ lastActivityAt: NOW - threshold }), NOW, threshold)).toBe(false)
    expect(isDesktopRunStuck(run({ lastActivityAt: NOW - threshold - 1 }), NOW, threshold)).toBe(true)
    expect(isDesktopRunStuck(run({ lastActivityAt: NOW - 31_000 }), NOW, 30_000)).toBe(true)
    expect(isDesktopRunStuck(run({ lastActivityAt: NOW - 31_000 }), NOW, 0)).toBe(false)
    expect(isDesktopRunStuck(run({ lastActivityAt: 0 }), NOW, threshold)).toBe(false)
  })

  it('sorts stuck first, then approval/retry waits, then longest-running with runId tie-break', () => {
    const runs = [
      run({ runId: 'bot:new', startedAt: NOW - 5_000, phase: 'streaming' }),
      run({ runId: 'bot:old', startedAt: NOW - 60_000, phase: 'streaming' }),
      run({ runId: 'bot:retry', startedAt: NOW - 70_000, phase: 'retrying' }),
      run({ runId: 'bot:approval', startedAt: NOW - 20_000, phase: 'waiting_approval' }),
      run({ runId: 'bot:stuck', startedAt: NOW - 10_000, lastActivityAt: NOW - 200_000 }),
      run({ runId: 'bot:aaa', startedAt: NOW - 60_000, phase: 'streaming' })
    ]
    expect(sortDesktopLiveRuns(runs, NOW).map((r) => r.runId)).toEqual([
      'bot:stuck',
      'bot:approval',
      'bot:retry',
      'bot:aaa',
      'bot:old',
      'bot:new'
    ])
    // Input array is never mutated.
    expect(runs[0]!.runId).toBe('bot:new')
  })

  it('maps every phase to an i18n key and resolves platform labels', () => {
    expect(desktopRunPhaseKey('waiting_tool')).toBe('liveRunsOverview.phase.waiting_tool')
    expect(desktopRunPhaseKey('queued')).toBe('liveRunsOverview.phase.queued')
    expect(desktopRunPlatformLabel('grok')).not.toBe('')
    expect(desktopRunPlatformLabel('totally-unknown')).toBe('totally-unknown')
  })
})

describe('desktopLiveRunsModel — target resolution and jump', () => {
  it('resolves existing and deleted bot/room targets', () => {
    const lookup = { bots: [bot('b1')], rooms: [room('r1')] }
    expect(resolveDesktopRunTarget(run({ kind: 'bot', botId: 'b1' }), lookup)).toMatchObject({ kind: 'bot', exists: true, targetId: 'b1' })
    expect(resolveDesktopRunTarget(run({ kind: 'bot', botId: 'gone' }), lookup)).toMatchObject({ kind: 'bot', exists: false })
    expect(resolveDesktopRunTarget(run({ kind: 'room', roomId: 'r1' }), lookup)).toMatchObject({ kind: 'room', exists: true, targetId: 'r1' })
    expect(resolveDesktopRunTarget(run({ kind: 'room', roomId: 'gone' }), lookup)).toMatchObject({ kind: 'room', exists: false })
    expect(resolveDesktopRunTarget(run({ kind: 'room', roomId: undefined }), lookup)).toMatchObject({ kind: 'room', exists: false })
  })

  it('resolves the renderer account powering a bot or room run for quota headroom', () => {
    const lookup = { bots: [bot('b1')], rooms: [room('r1')] }
    expect(resolveDesktopRunAccountId(run({ kind: 'bot', botId: 'b1' }), lookup)).toBe('acc-b1')
    expect(resolveDesktopRunAccountId(run({ runId: 'room:r1', kind: 'room', roomId: 'r1', botId: 'b1' }), lookup)).toBe(
      'acc-b1'
    )
    expect(resolveDesktopRunAccountId(run({ kind: 'bot', botId: 'gone' }), lookup)).toBeUndefined()
    expect(resolveDesktopRunAccountId(run({ runId: 'room:gone', kind: 'room', roomId: 'gone' }), lookup)).toBeUndefined()
  })

  it('matches room fallback accounts by platform and omits cross-platform quota attribution', () => {
    const mixedRoom: CollabRoom = {
      ...room('r2'),
      members: [
        { botId: 'muse-bot', accountId: 'acc-muse', platform: 'meta-muse', name: 'Muse', cursor: 0 },
        { botId: 'grok-bot', accountId: 'acc-grok', platform: 'grok', name: 'Grok', cursor: 0 }
      ]
    }
    const lookup = { bots: [bot('b1')], rooms: [mixedRoom] }
    expect(
      resolveDesktopRunAccountId(
        run({ runId: 'room:r2', kind: 'room', roomId: 'r2', botId: '', platformId: 'grok' }),
        lookup
      )
    ).toBe('acc-grok')
    expect(
      resolveDesktopRunAccountId(
        run({ runId: 'room:r2', kind: 'room', roomId: 'r2', botId: '', platformId: 'hermes' }),
        lookup
      )
    ).toBeUndefined()
    expect(
      resolveDesktopRunAccountId(
        run({ runId: 'room:r2', kind: 'room', roomId: 'r2', botId: 'muse-bot', platformId: 'meta-muse' }),
        lookup
      )
    ).toBe('acc-muse')

    // A room whose only member is on a different platform must not lend its account to the run.
    const museOnly = { bots: [bot('b1')], rooms: [room('r3')] }
    expect(
      resolveDesktopRunAccountId(
        run({ runId: 'room:r3', kind: 'room', roomId: 'r3', botId: '', platformId: 'grok' }),
        museOnly
      )
    ).toBeUndefined()
  })

  it('jumps to a bot chat or collaboration room and closes the Live Runs panel', () => {
    vi.spyOn(useBotStore.getState(), 'refreshBotHistory').mockResolvedValue(undefined)
    expect(jumpToDesktopLiveRun(run({ kind: 'bot', botId: 'b1' }))).toBe(true)
    expect(useBotStore.getState().selectedBotId).toBe('b1')
    expect(useBotStore.getState().liveRunsOpen).toBe(false)

    useBotStore.setState({ liveRunsOpen: true, selectedBotId: 'b1' })
    expect(jumpToDesktopLiveRun(run({ runId: 'room:r1', kind: 'room', roomId: 'r1' }))).toBe(true)
    expect(useBotStore.getState().selectedBotId).toBe('r1')
    expect(useBotStore.getState().liveRunsOpen).toBe(false)
  })

  it('returns false without navigating when the target bot or room was deleted', () => {
    useBotStore.setState({ selectedBotId: 'b1', liveRunsOpen: true })
    expect(jumpToDesktopLiveRun(run({ kind: 'bot', botId: 'deleted' }))).toBe(false)
    expect(jumpToDesktopLiveRun(run({ runId: 'room:deleted', kind: 'room', roomId: 'deleted' }))).toBe(false)
    expect(useBotStore.getState().selectedBotId).toBe('b1')
    expect(useBotStore.getState().liveRunsOpen).toBe(true)
  })
})

describe('sanitizeDesktopSnapshot', () => {
  it('drops malformed rows and applies safe defaults', () => {
    expect(sanitizeDesktopSnapshot(null)).toEqual({ runs: [], stuckThresholdMs: DEFAULT_DESKTOP_STUCK_THRESHOLD_MS, now: 0 })
    const clean = sanitizeDesktopSnapshot({
      stuckThresholdMs: -5,
      now: Number.NaN,
      runs: [
        null,
        { runId: '', kind: 'bot', phase: 'streaming' },
        { runId: 'bot:bad-phase', kind: 'bot', phase: 'nope' },
        { runId: 'bot:bad-kind', kind: 'peer', phase: 'streaming' },
        { runId: 'room:r1', kind: 'room', phase: 'waiting_approval', roomId: 'r1', stuck: 'yes' }
      ]
    })
    expect(clean.stuckThresholdMs).toBe(DEFAULT_DESKTOP_STUCK_THRESHOLD_MS)
    expect(clean.now).toBe(0)
    expect(clean.runs).toEqual([
      {
        runId: 'room:r1',
        kind: 'room',
        botId: '',
        botName: 'room:r1',
        platformId: 'unknown',
        roomId: 'r1',
        phase: 'waiting_approval',
        startedAt: 0,
        lastActivityAt: 0,
        stuck: false,
        lastSummary: ''
      }
    ])
  })
})
