import { describe, expect, it, vi } from 'vitest'
import type { DispatchAgentTarget, DispatchRoomSnapshot } from '@shared/dispatchMcp'
import { formatDelegatedRoomReply } from './dispatchRooms'
import { listAllowedDispatchTargets, runDelegatedDispatchTask, type DispatchTargetDeps } from './dispatchTargets'

const GROK_ROOM: DispatchRoomSnapshot = {
  roomId: 'room_research',
  name: 'Research Squad',
  mode: 'auto',
  members: [
    { botId: 'b1', name: 'Alpha', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'agent-a' },
    { botId: 'b2', name: 'QwenBot', platformId: 'qwen', online: true, accountId: 'qwen_1' }
  ],
  messageCount: 12
}

const FO_ROOM: DispatchRoomSnapshot = {
  roomId: 'room_calls',
  name: 'Errands',
  mode: 'auto',
  members: [
    { botId: 'b3', name: 'Caller', platformId: 'fo', online: true, accountId: 'fo_1' },
    { botId: 'b4', name: 'Helper', platformId: 'qwen', online: true, accountId: 'qwen_1' }
  ],
  messageCount: 3
}

const GEMINI_WEB_ROOM: DispatchRoomSnapshot = {
  roomId: 'room_gemini_web',
  name: 'Web Research',
  mode: 'auto',
  members: [
    { botId: 'b5', name: 'GeminiWeb', platformId: 'gemini-web', online: true, accountId: 'gw_1' },
    { botId: 'b6', name: 'Helper', platformId: 'qwen', online: true, accountId: 'qwen_1' }
  ],
  messageCount: 4
}

const EMPTY_ROOM: DispatchRoomSnapshot = {
  roomId: 'room_empty',
  name: 'Empty',
  mode: 'auto',
  members: [],
  messageCount: 0
}

function makeDeps(overrides: Partial<DispatchTargetDeps> = {}): DispatchTargetDeps {
  return {
    listGrokAgents: async () => [
      {
        accountId: 'acc-1',
        agentId: 'agent-a',
        id: 'acc-1:agent-a',
        name: 'Research Bot',
        description: 'Finds sources',
        accountLabel: 'alice@example.com'
      }
    ],
    listStatelessAccounts: async (platform) =>
      platform === 'qwen' ? ['qwen_1'] : platform === 'gemini' ? ['gem_1'] : [],
    completeStateless: vi.fn(async (platform, accountId, task) => `${platform}:${accountId}:${task}`),
    listMuseAccounts: vi.fn(async () => [
      { accountId: 'muse_1', label: 'Muse Work' },
      { accountId: 'muse_2', label: 'Muse Personal' }
    ]),
    listMuseSessions: vi.fn(async (accountId) =>
      accountId === 'muse_1'
        ? [
            { sessionId: 'sess_launch', title: 'Launch plan\u202e token=supersecretvalue123', updatedAtMs: 1_800_000_002_000 },
            { sessionId: 'sess_budget', title: 'Budget review', updatedAtMs: 1_800_000_001_000 }
          ]
        : []
    ),
    runMuseTask: vi.fn(async (accountId, task) => `muse:${accountId}:${task}`),
    runMuseSessionTask: vi.fn(async (accountId, sessionId, task) => `muse:${accountId}:${sessionId}:${task}`),
    listRooms: async () => [GROK_ROOM, FO_ROOM, GEMINI_WEB_ROOM, EMPTY_ROOM],
    runRoomTask: vi.fn(async (roomId, task) => `${roomId} replied to ${task}`),
    ...overrides
  }
}

describe('dispatchTargets catalog (#376)', () => {
  it('lists allowlisted Grok bots, stateless API bots, and eligible rooms with kind/platform metadata', async () => {
    const targets: DispatchAgentTarget[] = [
      { accountId: 'acc-1', agentId: 'agent-a' },
      { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
      { kind: 'room', roomId: 'room_research' }
    ]
    const listed = await listAllowedDispatchTargets(targets, makeDeps())
    expect(listed.map((o) => ({ id: o.id, kind: o.kind, platformId: o.platformId }))).toEqual([
      { id: 'acc-1:agent-a', kind: 'bot', platformId: 'grok' },
      { id: 'bot:qwen:qwen_1', kind: 'bot', platformId: 'qwen' },
      { id: 'room:room_research', kind: 'room', platformId: 'room' }
    ])
    expect(listed[2]).toMatchObject({ name: 'Research Squad', memberCount: 2, roomMode: 'auto' })
  })

  it('never lists rooms containing an excluded Fo or Gemini Web member or empty rooms, even when allowlisted', async () => {
    const listed = await listAllowedDispatchTargets(
      [
        { kind: 'room', roomId: 'room_calls' },
        { kind: 'room', roomId: 'room_gemini_web' },
        { kind: 'room', roomId: 'room_empty' }
      ],
      makeDeps()
    )
    expect(listed).toEqual([])
  })

  it('omits Gemini Web rooms from the full Settings catalog as well (B1)', async () => {
    const { listAllDispatchTargetOptions } = await import('./dispatchTargets')
    const catalog = await listAllDispatchTargetOptions(makeDeps())
    const ids = catalog.map((o) => o.id)
    expect(ids).toContain('room:room_research')
    expect(ids).not.toContain('room:room_calls')
    expect(ids).not.toContain('room:room_gemini_web')
    expect(ids).not.toContain('room:room_empty')
  })

  it('never lists un-allowlisted targets', async () => {
    const listed = await listAllowedDispatchTargets([{ kind: 'bot', platformId: 'gemini', accountId: 'gem_1' }], makeDeps())
    expect(listed.map((o) => o.id)).toEqual(['bot:gemini:gem_1'])
  })

  it('sanitizes room names like toPublicRoomView, deduplicates repeated allowlist entries, and skips unknown accounts', async () => {
    const { toPublicRoomView } = await import('./dispatchRooms')
    const messyRoom: DispatchRoomSnapshot = { ...GROK_ROOM, name: 'Launch\u202e Room api_key=sk-1234567890abcdef' }
    const deps = makeDeps({
      listGrokAgents: async () => [
        { accountId: 'acc-1', agentId: 'agent-a', id: 'acc-1:agent-a', name: 'A', description: '', accountLabel: 'a' },
        { accountId: 'acc-9', agentId: 'agent-z', id: 'acc-9:agent-z', name: 'Z', description: '', accountLabel: 'z' }
      ],
      listRooms: async () => [messyRoom]
    })
    const listed = await listAllowedDispatchTargets(
      [
        { accountId: 'acc-1', agentId: 'agent-a' },
        { accountId: 'acc-1', agentId: 'agent-a' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_missing' },
        { kind: 'room', roomId: 'room_research' },
        { kind: 'room', roomId: 'room_research' }
      ],
      deps
    )
    expect(listed.map((o) => o.id)).toEqual(['acc-1:agent-a', 'bot:qwen:qwen_1', 'room:room_research'])
    const view = toPublicRoomView(messyRoom)
    expect(listed[2]).toMatchObject({
      name: view.name,
      description: `Collaboration room (${view.mode}) · ${view.memberCount} bots`,
      accountLabel: `${view.memberCount} members`,
      memberCount: view.memberCount,
      roomMode: view.mode
    })
    expect(listed[2]!.name).not.toContain('\u202e')
    expect(listed[2]!.name).not.toContain('sk-1234567890abcdef')
  })

  it('lists allowlisted Meta Muse accounts with platform metadata and skips Muse discovery when none are allowlisted (#376)', async () => {
    const listed = await listAllowedDispatchTargets(
      [
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_2' },
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_removed' }
      ],
      makeDeps()
    )
    expect(listed).toEqual([
      expect.objectContaining({
        id: 'bot:meta-muse:muse_2',
        kind: 'bot',
        platformId: 'meta-muse',
        name: 'Meta Muse',
        accountLabel: 'Muse Personal',
        target: { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_2' }
      })
    ])

    const listMuseAccounts = vi.fn(async () => [{ accountId: 'muse_1', label: 'Muse Work' }])
    const grokOnly = await listAllowedDispatchTargets([{ accountId: 'acc-1', agentId: 'agent-a' }], makeDeps({ listMuseAccounts }))
    expect(grokOnly.map((o) => o.id)).toEqual(['acc-1:agent-a'])
    expect(listMuseAccounts).not.toHaveBeenCalled()
  })

  it('includes Meta Muse accounts in the full Settings catalog (#376)', async () => {
    const { listAllDispatchTargetOptions } = await import('./dispatchTargets')
    const catalog = await listAllDispatchTargetOptions(makeDeps())
    expect(catalog.filter((o) => o.platformId === 'meta-muse').map((o) => o.id)).toEqual([
      'bot:meta-muse:muse_1',
      'bot:meta-muse:muse_2',
      'session:meta-muse:muse_1:sess_launch',
      'session:meta-muse:muse_1:sess_budget'
    ])
    expect(catalog.find((o) => o.id === 'bot:meta-muse:muse_1')?.mode).toBe('fresh')
  })

  it('lists continuable Muse conversations in the Settings catalog with sanitized titles, updated time, and per-account failure isolation (#376)', async () => {
    const { listAllDispatchTargetOptions } = await import('./dispatchTargets')
    const catalog = await listAllDispatchTargetOptions(
      makeDeps({
        listMuseSessions: async (accountId) => {
          if (accountId === 'muse_2') throw new Error('proxy unreadable')
          return [{ sessionId: 'sess_launch', title: 'Launch\u202e plan api_key=sk-1234567890abcdef', updatedAtMs: 1_800_000_002_000 }]
        }
      })
    )
    const sessionOptions = catalog.filter((o) => o.kind === 'session')
    expect(sessionOptions).toHaveLength(1)
    expect(sessionOptions[0]).toMatchObject({
      id: 'session:meta-muse:muse_1:sess_launch',
      kind: 'session',
      platformId: 'meta-muse',
      mode: 'continue',
      accountLabel: 'Muse Work',
      sessionUpdatedAtMs: 1_800_000_002_000,
      target: { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_launch' }
    })
    expect(sessionOptions[0]!.name).not.toContain('\u202e')
    expect(sessionOptions[0]!.name).not.toContain('sk-1234567890abcdef')
    // A failing account never removes its own fresh target or breaks the rest of the catalog.
    expect(catalog.some((o) => o.id === 'bot:meta-muse:muse_2')).toBe(true)
    expect(catalog.some((o) => o.id === 'room:room_research')).toBe(true)
  })

  it('resolves allowlisted continuable conversations by title, omits deleted ones, and skips sessions.list when none are allowlisted (#376)', async () => {
    const listed = await listAllowedDispatchTargets(
      [
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_budget' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_deleted' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_removed', sessionId: 'sess_x' }
      ],
      makeDeps()
    )
    expect(listed.map((o) => ({ id: o.id, kind: o.kind, mode: o.mode, name: o.name }))).toEqual([
      { id: 'bot:meta-muse:muse_1', kind: 'bot', mode: 'fresh', name: 'Meta Muse' },
      { id: 'session:meta-muse:muse_1:sess_budget', kind: 'session', mode: 'continue', name: 'Budget review' }
    ])

    // When sessions.list is temporarily unavailable, the allowlisted target stays visible with a fallback title.
    const degraded = await listAllowedDispatchTargets(
      [{ kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_budget' }],
      makeDeps({
        listMuseSessions: async () => {
          throw new Error('gateway offline')
        }
      })
    )
    expect(degraded.map((o) => ({ id: o.id, mode: o.mode, name: o.name }))).toEqual([
      { id: 'session:meta-muse:muse_1:sess_budget', mode: 'continue', name: 'Meta Muse conversation' }
    ])

    // Perf invariant (#383): fresh-only Muse allowlists never pay for sessions.list.
    const listMuseSessions = vi.fn(async () => [])
    const freshOnly = await listAllowedDispatchTargets(
      [{ kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' }],
      makeDeps({ listMuseSessions })
    )
    expect(freshOnly.map((o) => o.id)).toEqual(['bot:meta-muse:muse_1'])
    expect(listMuseSessions).not.toHaveBeenCalled()
  })
})

describe('runDelegatedDispatchTask routing (#376)', () => {
  it('routes stateless API bots to the isolated completion after verifying the account exists', async () => {
    const completeStateless = vi.fn(async (platform: string, accountId: string, task: string) => `${platform}/${accountId}/${task}`)
    const result = await runDelegatedDispatchTask(
      { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
      'Summarize X',
      new AbortController().signal,
      makeDeps({ completeStateless })
    )
    expect(result).toBe('qwen/qwen_1/Summarize X')
    expect(completeStateless).toHaveBeenCalledWith('qwen', 'qwen_1', 'Summarize X', expect.any(AbortSignal))
  })

  it('fails closed when the stateless bot account was removed', async () => {
    const completeStateless = vi.fn()
    await expect(
      runDelegatedDispatchTask(
        { kind: 'bot', platformId: 'gemini', accountId: 'deleted_account' },
        'Hi',
        new AbortController().signal,
        makeDeps({ completeStateless })
      )
    ).rejects.toThrow(/No .* account matches/)
    expect(completeStateless).not.toHaveBeenCalled()
  })

  it('routes Meta Muse targets to the isolated fresh-session runner after verifying the account exists (#376)', async () => {
    const runMuseTask = vi.fn(async (accountId: string, task: string) => `muse reply (${accountId}): ${task}`)
    const result = await runDelegatedDispatchTask(
      { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
      'Draft release notes',
      new AbortController().signal,
      makeDeps({ runMuseTask })
    )
    expect(result).toBe('muse reply (muse_1): Draft release notes')
    expect(runMuseTask).toHaveBeenCalledWith('muse_1', 'Draft release notes', expect.any(AbortSignal))
  })

  it('fails closed when the Meta Muse account was removed, with zero Muse calls (#376)', async () => {
    const runMuseTask = vi.fn()
    await expect(
      runDelegatedDispatchTask(
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_deleted' },
        'Hi',
        new AbortController().signal,
        makeDeps({ runMuseTask })
      )
    ).rejects.toThrow(/No Meta Muse account matches/)
    expect(runMuseTask).not.toHaveBeenCalled()
  })

  it('routes continuable Meta Muse conversation targets to the continued-session runner and fails closed on a removed account (#376)', async () => {
    const runMuseSessionTask = vi.fn(async (accountId: string, sessionId: string, task: string) => `continued (${accountId}/${sessionId}): ${task}`)
    const runMuseTask = vi.fn()
    const target: DispatchAgentTarget = { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_launch' }
    const result = await runDelegatedDispatchTask(
      target,
      'What is the next milestone?',
      new AbortController().signal,
      makeDeps({ runMuseSessionTask, runMuseTask })
    )
    expect(result).toBe('continued (muse_1/sess_launch): What is the next milestone?')
    expect(runMuseSessionTask).toHaveBeenCalledWith('muse_1', 'sess_launch', 'What is the next milestone?', expect.any(AbortSignal))
    expect(runMuseTask).not.toHaveBeenCalled()

    const removedRunner = vi.fn()
    await expect(
      runDelegatedDispatchTask(
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_deleted', sessionId: 'sess_launch' },
        'Hi',
        new AbortController().signal,
        makeDeps({ runMuseSessionTask: removedRunner })
      )
    ).rejects.toThrow(/No Meta Muse account matches/)
    expect(removedRunner).not.toHaveBeenCalled()
  })

  it('routes room targets to the renderer room task runner', async () => {
    const runRoomTask = vi.fn(async () => 'Alpha: done')
    const result = await runDelegatedDispatchTask(
      { kind: 'room', roomId: 'room_research' },
      'Draft plan',
      new AbortController().signal,
      makeDeps({ runRoomTask })
    )
    expect(result).toBe('Alpha: done')
    expect(runRoomTask).toHaveBeenCalledWith('room_research', 'Draft plan', expect.any(AbortSignal))
  })

  it('refuses excluded platforms (e.g. Fo) fail-closed before any send', async () => {
    const completeStateless = vi.fn()
    const runRoomTask = vi.fn()
    const forged = { kind: 'bot', platformId: 'fo', accountId: 'fo_1' } as unknown as DispatchAgentTarget
    await expect(
      runDelegatedDispatchTask(forged, 'Call someone', new AbortController().signal, makeDeps({ completeStateless, runRoomTask }))
    ).rejects.toThrow(/not supported/)
    expect(completeStateless).not.toHaveBeenCalled()
    expect(runRoomTask).not.toHaveBeenCalled()
  })
})

describe('formatDelegatedRoomReply (#376)', () => {
  it('keeps only non-excluded bot replies, redacts secrets, and attributes each speaker', () => {
    const reply = formatDelegatedRoomReply({
      roomId: 'room_research',
      roomName: 'Research Squad',
      messages: [
        { id: 'm1', author: 'Alpha', authorBotId: 'b1', role: 'assistant', text: 'Here is the plan.' },
        { id: 'm2', author: 'Alpha', authorBotId: 'b1', role: 'assistant', text: '[TOOL] {"name":"read_file","args":{}}' },
        { id: 'm3', author: 'Tool', role: 'member', text: 'file contents' },
        { id: 'm4', author: 'BotArk', role: 'member', text: 'internal notice', notice: true },
        { id: 'm5', author: 'Alpha', authorBotId: 'b1', role: 'assistant', text: 'request_secret for api_key' },
        { id: 'm6', author: 'QwenBot', authorBotId: 'b2', role: 'assistant', text: 'token=supersecretvalue123' },
        { id: 'm7', author: 'QwenBot', authorBotId: 'b2', role: 'assistant', text: 'hidden', localOnly: true },
        { id: 'm8', author: 'QwenBot', authorBotId: 'b2', role: 'assistant', text: '' }
      ]
    })
    expect(reply).toBe('Alpha: Here is the plan.\n\nQwenBot: token=[REDACTED]')
    expect(reply).not.toContain('read_file')
    expect(reply).not.toContain('file contents')
    expect(reply).not.toContain('internal notice')
    expect(reply).not.toContain('supersecretvalue123')
  })
})
