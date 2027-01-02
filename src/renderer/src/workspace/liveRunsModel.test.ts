import { describe, expect, it, vi } from 'vitest'
import type { PlatformId } from '@adapters/types'
import type { CollabRoom, RoomMember } from '@/rooms/model'
import { REPLY_BUSY_LIMIT_MS, REPLY_IDLE_LIMIT_MS } from '@/store/replyWatchdog'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { memoizeWorkspaceSelector } from './canvasModel'
import {
  collectLiveRuns,
  formatRunElapsed,
  getRunElapsedMs,
  type CollectLiveRunsInput
} from './liveRunsModel'

const NOW = 1_800_000_000_000

function bot(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    emoji: '🤖',
    description: '',
    platformId: 'meta-muse',
    groupId: 'default',
    accountIds: [`acct-${id}`],
    activeAccountId: `acct-${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function account(id: string, platformId: PlatformId = 'meta-muse', overrides: Partial<BotAccount> = {}): BotAccount {
  return { id, platformId, displayName: `Name ${id}`, handle: `@${id}`, status: 'online', ...overrides }
}

function msg(
  id: string,
  botId: string,
  role: ChatMessage['role'],
  text: string,
  createdAt: number,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return { id, botId, accountId: `acct-${botId}`, role, text, createdAt, ...extra }
}

function member(botId: string, name = botId, platform: PlatformId = 'meta-muse'): RoomMember {
  return { botId, name, accountId: `acct-${botId}`, platform, cursor: 0 }
}

function room(id: string, overrides: Partial<CollabRoom> = {}): CollabRoom {
  return {
    id,
    title: `Room ${id}`,
    members: [member('muse', 'Muse'), member('agy', 'Agy', 'antigravity')],
    mode: 'auto',
    limit: 6,
    brief: '',
    messages: [],
    ...overrides
  }
}

function baseInput(overrides: Partial<CollectLiveRunsInput> = {}): CollectLiveRunsInput {
  return {
    bots: [],
    accounts: {},
    messages: {},
    typing: {},
    activity: {},
    rooms: [],
    speakers: {},
    turnProgress: {},
    liveReplies: {},
    ...overrides
  }
}

describe('collectLiveRuns — 1:1 bot turns', () => {
  it('returns an empty list when nothing is running or failed', () => {
    expect(
      collectLiveRuns(
        baseInput({
          bots: [bot('muse')],
          accounts: { 'acct-muse': account('acct-muse') },
          messages: {
            muse: [
              msg('u1', 'muse', 'user', 'Hi', NOW - 10_000, { delivery: 'sent' }),
              msg('b1', 'muse', 'bot', 'Hello!', NOW - 9_000)
            ]
          }
        })
      )
    ).toEqual([])
  })

  it('derives exact start time from the latest user send and strips/truncates streaming previews', () => {
    const longText = `## Draft\n\n**Working** on [release notes](https://example.com) — ${'details '.repeat(30)}`
    const [run] = collectLiveRuns(
      baseInput({
        bots: [bot('muse', { activeSessionId: 'sess-9' })],
        accounts: { 'acct-muse': account('acct-muse', 'meta-muse', { label: 'Work Muse' }) },
        typing: { muse: true },
        messages: {
          muse: [
            msg('u1', 'muse', 'user', 'Write release notes', NOW - 42_000, { delivery: 'accepted' }),
            msg('b1', 'muse', 'bot', longText, NOW - 20_000)
          ]
        }
      })
    )
    expect(run).toMatchObject({
      id: 'bot:muse',
      kind: 'bot',
      botId: 'muse',
      sessionId: 'sess-9',
      platformId: 'meta-muse',
      accountId: 'acct-muse',
      accountLabel: 'Work Muse',
      startedAt: NOW - 42_000,
      timingApproximate: false,
      waitingOn: 'running',
      isRunning: true,
      canStop: true,
      canRetry: false
    })
    expect(run!.summary).toMatch(/^Draft Working on release notes/)
    expect(run!.summary!.length).toBeLessThanOrEqual(120)
    expect(run!.summary).toMatch(/…$/)
  })

  it('summarizes busy activity and prefers a running tool call over completed ones', () => {
    const [run] = collectLiveRuns(
      baseInput({
        bots: [bot('muse')],
        accounts: { 'acct-muse': account('acct-muse') },
        activity: {
          'acct-muse': { code: 'tool', text: 'Searching docs', emoji: '🔍', busy: true }
        },
        messages: {
          muse: [
            msg('u1', 'muse', 'user', 'Find quota docs', NOW - 15_000, { delivery: 'sent' }),
            msg('b1', 'muse', 'bot', '', NOW - 10_000, {
              tools: [
                { id: 't1', name: 'web_search', status: 'completed' },
                { id: 't2', name: 'read_file', status: 'running' }
              ]
            })
          ]
        }
      })
    )
    expect(run).toMatchObject({
      waitingOn: 'running',
      summary: '🔍 Searching docs',
      tool: { name: 'read_file', status: 'running' },
      startedAt: NOW - 15_000,
      timingApproximate: false
    })
  })

  it('marks background busy activity without transcript timestamps as approximate instead of inventing a start time', () => {
    const [run] = collectLiveRuns(
      baseInput({
        bots: [bot('muse')],
        accounts: { 'acct-muse': account('acct-muse') },
        activity: { 'acct-muse': { code: 'heartbeat', text: null, emoji: null, busy: true } }
      })
    )
    expect(run).toMatchObject({
      waitingOn: 'running',
      timingApproximate: true,
      isRunning: true
    })
    expect(run!.startedAt).toBeUndefined()
    expect(getRunElapsedMs(run!.startedAt, NOW)).toBeUndefined()
    expect(formatRunElapsed(run!.startedAt, NOW, 'en', run!.timingApproximate)).toBeUndefined()
  })

  it('classifies approval from pending approvals (ignoring terminal ones) and from attention status (Antigravity)', () => {
    const bots = [bot('muse'), bot('agy', { platformId: 'antigravity' })]
    const accounts = {
      'acct-muse': account('acct-muse'),
      'acct-agy': account('acct-agy', 'antigravity', { status: 'attention', statusDetail: 'Approve command' })
    }
    const messages = {
      muse: [msg('u1', 'muse', 'user', 'Deploy', NOW - 5_000, { delivery: 'accepted' })],
      agy: [msg('u2', 'agy', 'user', 'Run migration', NOW - 8_000, { delivery: 'sent' })]
    }
    const runs = collectLiveRuns(
      baseInput({
        bots,
        accounts,
        messages,
        typing: { muse: true },
        approvals: [
          { accountId: 'acct-muse', approval: { id: 'done', status: 'approved', title: 'Old' } },
          { accountId: 'acct-muse', approval: { id: 'open', status: 'pending', title: 'Allow deploy', detail: 'Deploy to prod' } }
        ]
      })
    )
    expect(runs).toHaveLength(2)
    expect(runs.find((r) => r.botId === 'muse')).toMatchObject({
      waitingOn: 'approval',
      waitingDetail: 'Deploy to prod',
      canStop: true
    })
    expect(runs.find((r) => r.botId === 'agy')).toMatchObject({
      waitingOn: 'approval',
      waitingDetail: 'Approve command',
      canStop: true
    })
  })

  it('classifies quota exhaustion from normalized quota state or 429 / rate-limit send errors', () => {
    const bots = [bot('muse'), bot('grok', { platformId: 'grok' })]
    const runs = collectLiveRuns(
      baseInput({
        bots,
        accounts: {
          'acct-muse': account('acct-muse'),
          'acct-grok': account('acct-grok', 'grok')
        },
        typing: { muse: true },
        messages: {
          muse: [msg('u1', 'muse', 'user', 'Summarize', NOW - 10_000, { delivery: 'accepted' })],
          grok: [
            msg('u2', 'grok', 'user', 'Analyze', NOW - 20_000, {
              delivery: 'failed',
              error: 'HTTP 429: rate limit reached'
            })
          ]
        },
        quotas: {
          'acct-muse': {
            accountId: 'acct-muse',
            platformId: 'meta-muse',
            label: 'Muse',
            remainingRatio: 0,
            status: 'exhausted'
          }
        }
      })
    )
    expect(runs.find((r) => r.botId === 'muse')).toMatchObject({ waitingOn: 'quota' })
    expect(runs.find((r) => r.botId === 'grok')).toMatchObject({
      waitingOn: 'quota',
      waitingDetail: 'HTTP 429: rate limit reached',
      canRetry: true,
      retryMessageId: 'u2',
      canStop: false
    })
  })

  it('classifies stalled replies via watchdog ids, watchdog stall marker, and idle/busy time limits', () => {
    const bots = [bot('idle'), bot('busy'), bot('marked'), bot('flagged')]
    const accounts = Object.fromEntries(bots.map((b) => [`acct-${b.id}`, account(`acct-${b.id}`)]))
    const runs = collectLiveRuns(
      baseInput({
        now: NOW,
        bots,
        accounts,
        typing: { idle: true, busy: true, flagged: true },
        activity: { 'acct-busy': { code: 'tool', text: 'Long job', emoji: null, busy: true } },
        lastReplyEventAt: {
          idle: NOW - REPLY_IDLE_LIMIT_MS - 1_000,
          busy: NOW - REPLY_BUSY_LIMIT_MS - 1_000
        },
        stalledBotIds: ['flagged'],
        messages: {
          idle: [msg('u1', 'idle', 'user', 'Ping', NOW - REPLY_IDLE_LIMIT_MS - 5_000, { delivery: 'accepted' })],
          busy: [msg('u2', 'busy', 'user', 'Build', NOW - REPLY_BUSY_LIMIT_MS - 5_000, { delivery: 'sent' })],
          marked: [
            msg('u3', 'marked', 'user', 'Hello?', NOW - 200_000, {
              delivery: 'no-reply',
              error: '很久没有收到回复，已停止等待；可以刷新会话或再发一次'
            })
          ],
          flagged: [msg('u4', 'flagged', 'user', 'Still there?', NOW - 190_000, { delivery: 'sent' })]
        }
      })
    )
    for (const b of bots) {
      expect(runs.find((r) => r.botId === b.id)?.waitingOn).toBe('stalled')
    }
    expect(runs.find((r) => r.botId === 'marked')).toMatchObject({ canRetry: true, canStop: false })
    expect(runs.find((r) => r.botId === 'idle')).toMatchObject({ canStop: true, canRetry: false })
  })

  it('does not flag a busy agent as stalled before the busy limit, or once reply chunks are streaming', () => {
    const [run] = collectLiveRuns(
      baseInput({
        now: NOW,
        bots: [bot('muse')],
        accounts: { 'acct-muse': account('acct-muse') },
        activity: { 'acct-muse': { code: 'tool', text: 'Working', emoji: null, busy: true } },
        messages: {
          muse: [
            msg('u1', 'muse', 'user', 'Long task', NOW - REPLY_IDLE_LIMIT_MS - 60_000, { delivery: 'sent' }),
            msg('b1', 'muse', 'bot', 'Progress so far', NOW - 10_000)
          ]
        }
      })
    )
    expect(run?.waitingOn).toBe('running')
  })

  it('classifies failed sends and disables retry when attachments were lost or a newer turn superseded the failure', () => {
    const bots = [bot('failed'), bot('lost'), bot('superseded')]
    const runs = collectLiveRuns(
      baseInput({
        bots,
        accounts: Object.fromEntries(bots.map((b) => [`acct-${b.id}`, account(`acct-${b.id}`)])),
        messages: {
          failed: [msg('f1', 'failed', 'user', 'Send report', NOW - 30_000, { delivery: 'failed', error: 'Gateway closed' })],
          lost: [
            msg('f2', 'lost', 'user', 'Send file', NOW - 20_000, {
              delivery: 'failed',
              attachments: [{ id: 'a1', name: 'spec.pdf', size: 10, mimeType: 'application/pdf' }]
            })
          ],
          superseded: [
            msg('old', 'superseded', 'user', 'Old attempt', NOW - 50_000, { delivery: 'failed' }),
            msg('new', 'superseded', 'user', 'Retry', NOW - 40_000, { delivery: 'sent' }),
            msg('reply', 'superseded', 'bot', 'Done', NOW - 39_000)
          ]
        }
      })
    )
    expect(runs.map((r) => r.botId)).toEqual(['failed', 'lost'])
    expect(runs[0]).toMatchObject({ waitingOn: 'failed', canRetry: true, retryMessageId: 'f1', isRunning: false })
    expect(runs[1]).toMatchObject({ waitingOn: 'failed', canRetry: false })
    expect(runs[1]!.retryMessageId).toBeUndefined()
  })

  it('treats a newer sending follow-up as superseding an earlier failed turn while typing (#4)', () => {
    const [run] = collectLiveRuns(
      baseInput({
        bots: [bot('muse')],
        accounts: { 'acct-muse': account('acct-muse') },
        typing: { muse: true },
        messages: {
          muse: [
            msg('m1', 'muse', 'user', 'First attempt', NOW - 60_000, { delivery: 'failed', error: 'Socket closed' }),
            msg('m2', 'muse', 'user', 'Follow-up while retrying', NOW - 5_000, { delivery: 'sending' })
          ]
        }
      })
    )
    expect(run).toMatchObject({ waitingOn: 'running', isRunning: true, canRetry: false, startedAt: NOW - 5_000 })
  })

  it('never classifies a superseded turn as failed with or without a running follow-up', () => {
    const runs = collectLiveRuns(
      baseInput({
        bots: [bot('muse')],
        accounts: { 'acct-muse': account('acct-muse') },
        messages: {
          muse: [
            msg('old', 'muse', 'user', 'First question', NOW - 60_000, { delivery: 'superseded' }),
            msg('new', 'muse', 'user', 'Follow-up', NOW - 5_000, { delivery: 'sent' }),
            msg('reply', 'muse', 'bot', 'Done', NOW - 4_000)
          ]
        }
      })
    )
    expect(runs).toEqual([])
  })

  it('classifies reconnecting / errored accounts as retrying only while the turn is still busy', () => {
    const runs = collectLiveRuns(
      baseInput({
        bots: [bot('muse')],
        accounts: {
          'acct-muse': account('acct-muse', 'meta-muse', { status: 'error', statusDetail: 'Socket closed', pending: true })
        },
        typing: { muse: true },
        messages: { muse: [msg('u1', 'muse', 'user', 'Run', NOW - 12_000, { delivery: 'sending' })] }
      })
    )
    expect(runs[0]).toMatchObject({ waitingOn: 'retrying', waitingDetail: 'Socket closed', canStop: true, canRetry: false })
  })
})

describe('collectLiveRuns — collaboration room turns', () => {
  it('derives active room turns with speaker, account, turn progress, and exact vs approximate timing', () => {
    const target = room('research', {
      title: 'Research Sync',
      messages: [
        { id: 'h1', author: 'User', text: 'Compare vector databases', createdAt: NOW - 90_000 },
        { id: 'p1', author: 'Muse', authorBotId: 'muse', text: 'Starting with pgvector', createdAt: NOW - 30_000 }
      ]
    })
    const [run] = collectLiveRuns(
      baseInput({
        accounts: { 'acct-agy': account('acct-agy', 'antigravity', { displayName: 'AGY Cloud' }) },
        rooms: [target, room('idle')],
        speakers: { research: 'Agy' },
        turnProgress: { research: { turn: 2, limit: 6 } },
        liveReplies: {
          research: { id: 'live', author: 'Agy', authorBotId: 'agy', text: '[FINAL]\n**Qdrant** wins on latency' }
        }
      })
    )
    expect(run).toMatchObject({
      id: 'room:research',
      kind: 'room',
      roomId: 'research',
      botId: 'agy',
      speakerBotId: 'agy',
      speakerName: 'Agy',
      platformId: 'antigravity',
      accountId: 'acct-agy',
      accountLabel: 'AGY Cloud',
      title: 'Research Sync',
      startedAt: NOW - 30_000,
      timingApproximate: true,
      summary: 'Qdrant wins on latency',
      progress: { current: 2, total: 6 },
      waitingOn: 'running',
      canStop: true,
      canRetry: false
    })
  })

  it('uses exact human brief timestamp on the first room turn', () => {
    const [run] = collectLiveRuns(
      baseInput({
        rooms: [
          room('r1', {
            messages: [{ id: 'h1', author: 'User', text: 'Kick off', createdAt: NOW - 10_000 }]
          })
        ],
        speakers: { r1: 'Muse' },
        turnProgress: { r1: { turn: 1, limit: 4 } }
      })
    )
    expect(run).toMatchObject({ startedAt: NOW - 10_000, timingApproximate: false })
  })

  it('suppresses a stale room error once a later turn delivers [FINAL] or a new human brief follows (#2)', () => {
    const recovered = room('recovered', {
      finalId: 'final-2',
      messages: [
        { id: 'h1', author: 'User', text: 'Draft launch plan', createdAt: NOW - 120_000 },
        { id: 'notice-1', author: 'BotArk', notice: true, text: 'Muse 本轮未送达。', createdAt: NOW - 90_000 },
        { id: 'final-2', author: 'Agy', authorBotId: 'agy', text: '[FINAL]\nLaunch plan ready', final: true, createdAt: NOW - 30_000 }
      ]
    })
    const nextRound = room('next-round', {
      messages: [
        { id: 'h1', author: 'User', text: 'First brief', createdAt: NOW - 120_000 },
        { id: 'notice-1', author: 'BotArk', notice: true, text: 'Muse 本轮未送达。', createdAt: NOW - 90_000 },
        { id: 'h2', author: 'User', text: 'Second brief', createdAt: NOW - 60_000 },
        { id: 'p2', author: 'Agy', authorBotId: 'agy', text: 'Done', createdAt: NOW - 50_000 }
      ]
    })
    expect(
      collectLiveRuns(
        baseInput({
          rooms: [recovered, nextRound],
          roomErrors: {
            recovered: '@Muse：HTTP 429 rate limit reached',
            'next-round': '@Muse：连接超时'
          }
        })
      )
    ).toEqual([])
  })

  it('ignores non-turn Slack sync errors and prefers the brief over stale notices while a room is running (#2, #7)', () => {
    const slackOnly = room('slack-room', {
      messages: [
        { id: 'h1', author: 'User', text: 'Ship it', createdAt: NOW - 60_000 },
        { id: 'p1', author: 'Muse', authorBotId: 'muse', text: 'On it', createdAt: NOW - 50_000 }
      ]
    })
    expect(
      collectLiveRuns(
        baseInput({
          rooms: [slackOnly],
          roomErrors: { 'slack-room': 'Slack 同步失败：channel_not_found' }
        })
      )
    ).toEqual([])

    const running = room('running-room', {
      messages: [
        { id: 'h1', author: 'User', text: 'Compare database options', createdAt: NOW - 60_000 },
        { id: 'notice-1', author: 'BotArk', notice: true, text: 'Muse 本轮未送达。', createdAt: NOW - 50_000 },
        { id: 'p1', author: 'Muse', authorBotId: 'muse', text: 'Handing off to Agy', createdAt: NOW - 40_000 }
      ]
    })
    const [run] = collectLiveRuns(
      baseInput({
        rooms: [running],
        speakers: { 'running-room': 'Agy' },
        turnProgress: { 'running-room': { turn: 2, limit: 4 } },
        roomErrors: { 'running-room': '@Muse：连接超时' }
      })
    )
    expect(run).toMatchObject({ waitingOn: 'running', summary: 'Compare database options' })
  })

  it('classifies room failures, quota errors, and approvals and enables retryRoomBrief when a brief exists', () => {
    const rooms = [
      room('err', {
        messages: [{ id: 'h1', author: 'User', text: 'Draft plan', createdAt: NOW - 60_000 }]
      }),
      room('quota', {
        messages: [{ id: 'h2', author: 'User', text: 'Summarize', createdAt: NOW - 50_000 }]
      }),
      room('appr', {
        members: [member('muse', 'Muse')],
        messages: [{ id: 'h3', author: 'User', text: 'Publish', createdAt: NOW - 40_000 }]
      })
    ]
    const runs = collectLiveRuns(
      baseInput({
        rooms,
        accounts: {
          'acct-muse': account('acct-muse', 'meta-muse', { status: 'attention', statusDetail: 'Confirm publish' })
        },
        speakers: { appr: 'Muse' },
        roomErrors: {
          err: '@Muse：连接超时',
          quota: '@Agy：HTTP 429 rate limit exceeded'
        }
      })
    )
    expect(runs.find((r) => r.roomId === 'err')).toMatchObject({
      waitingOn: 'failed',
      canRetry: true,
      canStop: false,
      isRunning: false
    })
    expect(runs.find((r) => r.roomId === 'quota')).toMatchObject({ waitingOn: 'quota', canRetry: true })
    expect(runs.find((r) => r.roomId === 'appr')).toMatchObject({
      waitingOn: 'approval',
      waitingDetail: 'Confirm publish',
      canStop: true
    })
  })
})

describe('collectLiveRuns — sorting & elapsed formatting', () => {
  it('sorts by waiting urgency, then oldest startedAt first, with unknown timestamps last', () => {
    const bots = [
      bot('running-new'),
      bot('running-old'),
      bot('approval'),
      bot('quota'),
      bot('stalled'),
      bot('retrying'),
      bot('failed'),
      bot('running-unknown')
    ]
    const accounts = Object.fromEntries(
      bots.map((b) => [
        `acct-${b.id}`,
        account(`acct-${b.id}`, 'meta-muse', b.id === 'retrying' ? { status: 'error' } : {})
      ])
    )
    const typing = Object.fromEntries(
      bots.filter((b) => !['failed', 'stalled', 'running-unknown'].includes(b.id)).map((b) => [b.id, true])
    )
    const runs = collectLiveRuns(
      baseInput({
        bots,
        accounts,
        typing,
        activity: { 'acct-running-unknown': { code: 'bg', text: null, emoji: null, busy: true } },
        approvals: [{ accountId: 'acct-approval', approval: { id: 'a', status: 'pending', title: 'Approve' } }],
        quotas: {
          'acct-quota': { accountId: 'acct-quota', platformId: 'meta-muse', label: 'Q', remainingRatio: 0, status: 'exhausted' }
        },
        messages: {
          'running-new': [msg('m1', 'running-new', 'user', 'New', NOW - 5_000)],
          'running-old': [msg('m2', 'running-old', 'user', 'Old', NOW - 60_000)],
          approval: [msg('m3', 'approval', 'user', 'Approve', NOW - 1_000)],
          quota: [msg('m4', 'quota', 'user', 'Quota', NOW - 1_000)],
          retrying: [msg('m5', 'retrying', 'user', 'Retry', NOW - 1_000)],
          failed: [msg('m6', 'failed', 'user', 'Fail', NOW - 1_000, { delivery: 'failed' })],
          stalled: [
            msg('m7', 'stalled', 'user', 'Stall', NOW - 200_000, {
              delivery: 'no-reply',
              error: '很久没有收到回复，已停止等待；可以刷新会话或再发一次'
            })
          ]
        }
      })
    )
    expect(runs.map((r) => r.botId)).toEqual([
      'approval',
      'quota',
      'failed',
      'stalled',
      'retrying',
      'running-old',
      'running-new',
      'running-unknown'
    ])
  })

  it('formats elapsed durations across locales and prefixes inferred times with ~', () => {
    expect(formatRunElapsed(NOW - 12_000, NOW, 'en')).toBe('12s')
    expect(formatRunElapsed(NOW - 3 * 60_000, NOW, 'zh', true)).toBe('~3 分钟')
    expect(formatRunElapsed(NOW - 65 * 60_000, NOW, 'en')).toBe('1h 5m')
    expect(formatRunElapsed(NOW - 45_000, NOW, 'ja')).toBe('45秒')
    expect(formatRunElapsed(NOW - 120_000, NOW, 'es')).toBe('2 min')
    expect(formatRunElapsed(NOW - 3_600_000, NOW, 'ko')).toBe('1시간')
  })
})

describe('collectLiveRuns — memoization & 15-bot / 5-room / 200-delta perf sanity', () => {
  it('preserves sibling bot and room row references and stays fast across 200 streaming deltas', () => {
    const bots = Array.from({ length: 15 }, (_, i) => bot(`bot-${i}`))
    const accounts = Object.fromEntries(bots.map((b) => [b.activeAccountId, account(b.activeAccountId)]))
    const messages: Record<string, ChatMessage[]> = {}
    const typing: Record<string, boolean> = {}
    for (const b of bots) {
      const history: ChatMessage[] = []
      for (let i = 0; i < 200; i++) {
        history.push(
          msg(
            `${b.id}-m${i}`,
            b.id,
            i % 2 === 0 ? 'user' : 'bot',
            `Message ${i} with **markdown** and details`,
            NOW - (200 - i) * 60_000,
            i % 2 === 0 ? { delivery: 'sent' } : {}
          )
        )
      }
      messages[b.id] = history
      typing[b.id] = true
    }
    const rooms = Array.from({ length: 5 }, (_, i) =>
      room(`room-${i}`, {
        messages: [{ id: `h-${i}`, author: 'User', text: `Brief ${i}`, createdAt: NOW - 30_000 }]
      })
    )
    const speakers = Object.fromEntries(rooms.map((r) => [r.id, 'Muse']))
    const turnProgress = Object.fromEntries(rooms.map((r) => [r.id, { turn: 1, limit: 4 }]))

    const computeSpy = vi.fn(collectLiveRuns)
    const selectLiveRuns = memoizeWorkspaceSelector(computeSpy)
    const target = bots[0]!
    let state = baseInput({ bots, accounts, messages, typing, rooms, speakers, turnProgress })

    const first = selectLiveRuns(state)
    expect(first).toHaveLength(20)
    expect(computeSpy).toHaveBeenCalledTimes(1)

    let latest = first
    for (let step = 1; step <= 200; step++) {
      const targetList = messages[target.id]!
      const nextTargetList = [
        ...targetList,
        msg('live-stream', target.id, 'bot', `Streaming chunk ${'#'.repeat(step)}`, NOW - 5_000)
      ]
      messages[target.id] = nextTargetList
      state = { ...state, messages: { ...messages } }
      const next = selectLiveRuns(state)
      // Unchanged sibling bots and all rooms must retain exact object identity (no full rescan).
      for (const sibling of bots.slice(1)) {
        expect(next.find((r) => r.id === `bot:${sibling.id}`)).toBe(first.find((r) => r.id === `bot:${sibling.id}`))
      }
      for (const r of rooms) {
        expect(next.find((item) => item.id === `room:${r.id}`)).toBe(first.find((item) => item.id === `room:${r.id}`))
      }
      latest = next
    }
    expect(latest.find((r) => r.id === `bot:${target.id}`)?.summary).toContain('Streaming chunk')
    // Re-selecting with shallow-equal inputs is a memo hit: no recomputation at all.
    expect(selectLiveRuns({ ...state })).toBe(latest)
    expect(computeSpy).toHaveBeenCalledTimes(201)
  })
})
