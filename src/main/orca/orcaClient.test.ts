import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  ORCA_HISTORY_LIMIT,
  ORCA_READ_LIMIT,
  OrcaCliClient,
  OrcaCliError,
  assertSafeOrcaArg,
  defaultOrcaBinary,
  extractOrcaTurnReply,
  formatOrcaCommand,
  isExecutableFile,
  resolveOrcaBinary,
  parseOrcaBotList,
  parseOrcaChatList,
  parseOrcaCreatedChatId,
  parseOrcaHistory,
  parseOrcaReadReply,
  parseOrcaSendReceipt,
  parseOrcaStatus,
  parseOrcaTranscriptEntries,
  parseOrcaWait,
  type OrcaRunner
} from './orcaClient'

describe('parseOrcaBotList (assumed CLI schema)', () => {
  it('parses a bare array of bot objects', () => {
    expect(
      parseOrcaBotList([
        { name: 'scout', id: 'bot-1', model: 'anthropic/claude', description: 'Reviews PRs' },
        { name: 'ops' }
      ])
    ).toEqual([
      { name: 'scout', id: 'bot-1', model: 'anthropic/claude', description: 'Reviews PRs' },
      { name: 'ops', id: undefined, model: undefined, description: undefined }
    ])
  })

  it('parses wrapped { bots: [...] } and string entries', () => {
    expect(parseOrcaBotList({ bots: ['scout', { id: 'ops' }] })).toEqual([
      { name: 'scout' },
      { name: 'ops', id: 'ops', model: undefined, description: undefined }
    ])
  })

  it('parses a { result: [...] } envelope and ignores junk', () => {
    expect(parseOrcaBotList({ ok: true, result: [{ name: 'scout' }, 42, null, {}] })).toEqual([
      { name: 'scout', id: undefined, model: undefined, description: undefined }
    ])
    expect(parseOrcaBotList(undefined)).toEqual([])
    expect(parseOrcaBotList('nope')).toEqual([])
  })
})

describe('parseOrcaChatList (assumed CLI schema)', () => {
  it('parses chats with session ids and strips the orca_session_id: prefix', () => {
    expect(
      parseOrcaChatList({
        chats: [
          {
            id: 'chat-1',
            orcaSessionId: 'orca_session_id:abc-123',
            title: 'PR review',
            updatedAt: '2026-12-13T10:00:00Z'
          }
        ]
      })
    ).toEqual([
      { id: 'chat-1', sessionId: 'abc-123', title: 'PR review', updatedAt: '2026-12-13T10:00:00Z' }
    ])
  })

  it('accepts snake_case fields and bare arrays', () => {
    expect(parseOrcaChatList([{ chat_id: 'c2', session_id: 's2', updated_at: 123 }])).toEqual([
      { id: 'c2', sessionId: 's2', title: undefined, updatedAt: 123 }
    ])
  })
})

describe('parseOrcaCreatedChatId', () => {
  it('extracts created chat/session ids from orchestration send result variants', () => {
    expect(parseOrcaCreatedChatId({ ok: true, result: { newChatId: 'chat-new' } })).toBe('chat-new')
    expect(parseOrcaCreatedChatId({ result: { message: { chatId: 'chat-1' } } })).toBe('chat-1')
    expect(
      parseOrcaCreatedChatId({ result: { receipt: { orcaSessionId: 'orca_session_id:sess-9' } } })
    ).toBe('sess-9')
    expect(parseOrcaCreatedChatId({ result: { messageId: 'msg-1' } })).toBeUndefined()
    expect(parseOrcaCreatedChatId({ result: { message: { from: { sessionId: 'caller-session' } } } })).toBeUndefined()
  })
})

describe('status / send / wait / read parsers (assumed CLI schema)', () => {
  it('parses status version/host variants', () => {
    expect(parseOrcaStatus({ version: '1.2.3', hostname: 'mac-mini' })).toEqual({
      version: '1.2.3',
      host: 'mac-mini'
    })
    expect(parseOrcaStatus(null)).toEqual({})
  })

  it('parses send receipts', () => {
    expect(parseOrcaSendReceipt({ accepted: true, requestId: 'req-1' })).toEqual({
      requestId: 'req-1',
      accepted: true
    })
    expect(parseOrcaSendReceipt({ status: 'accepted', request_id: 'req-2' })).toEqual({
      requestId: 'req-2',
      accepted: true
    })
    // Verified v1.4.305 shape: requestId nested under receipt/mutation.
    expect(
      parseOrcaSendReceipt({
        id: 'envelope-id',
        ok: true,
        result: {
          status: 'accepted',
          receipt: { kind: 'chat', orcaSessionId: 's1', requestId: 'req-3', delivery: 'admitted_submitted' },
          mutation: { requestId: 'req-3', replayed: false }
        },
        _meta: { runtimeId: 'r1' }
      })
    ).toEqual({ requestId: 'req-3', accepted: true })
    expect(parseOrcaSendReceipt({})).toEqual({ requestId: undefined, accepted: false })
  })

  it('parses documented wait outcomes and exit codes', () => {
    expect(parseOrcaWait({ outcome: 'done', detail: 'success' }, 0).outcome).toBe('done')
    expect(parseOrcaWait({ outcome: 'timed_out' }, 2).outcome).toBe('timed_out')
    expect(parseOrcaWait({ status: 'refused' }, 1).outcome).toBe('refused')
    expect(parseOrcaWait(undefined, 0).outcome).toBe('done')
    expect(parseOrcaWait(undefined, 2).outcome).toBe('timed_out')
    expect(parseOrcaWait({ outcome: 'done', reply: 'hello' }, 0).replyText).toBe('hello')
  })

  it('extracts the latest assistant reply from agent read', () => {
    expect(
      parseOrcaReadReply({
        messages: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'first' },
          { role: 'user', text: 'again' },
          { role: 'assistant', content: 'latest reply' }
        ]
      })
    ).toBe('latest reply')
    expect(parseOrcaReadReply({ reply: 'direct' })).toBe('direct')
    expect(parseOrcaReadReply({ messages: [{ role: 'user', text: 'hi' }] })).toBeUndefined()
  })

  it('parses verified agent read entries into history, skipping tools and NO_REPLY', () => {
    // Verified v1.4.305 shape (sanitized): entries mix tool + message kinds,
    // messages carry only role/text — no ids or timestamps.
    const fixture = {
      id: 'envelope-id',
      ok: true,
      result: {
        orcaSessionId: 'chat-home',
        kind: 'chat',
        agent: 'claude',
        source: 'chat',
        entries: [
          { kind: 'tool', name: 'Bash', state: 'completed' },
          { kind: 'message', role: 'user', text: 'hello' },
          { kind: 'message', role: 'assistant', text: 'Hello. Nothing needs you right now.' },
          { kind: 'message', role: 'assistant', text: 'NO_REPLY' },
          { kind: 'message', role: 'user', text: 'hello' },
          { kind: 'message', role: 'system', text: 'ignored' },
          { kind: 'message', role: 'assistant', text: '  ' }
        ]
      },
      _meta: { runtimeId: 'runtime-1' }
    }
    const history = parseOrcaHistory(fixture, 'chat-home')
    expect(history.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'Hello. Nothing needs you right now.' },
      { role: 'user', text: 'hello' }
    ])
    // Stable, unique ids across re-reads; identical texts get occurrences.
    expect(new Set(history.map((m) => m.id)).size).toBe(3)
    expect(parseOrcaHistory(fixture, 'chat-home').map((m) => m.id)).toEqual(history.map((m) => m.id))
    expect(history.every((m) => m.createdAt === undefined)).toBe(true)
    expect(parseOrcaHistory(undefined)).toEqual([])
  })

  it('keeps CLI ids/timestamps when entries carry them', () => {
    expect(
      parseOrcaHistory({
        entries: [
          { kind: 'message', id: 'm1', role: 'user', text: 'hi', createdAt: 1797169334976 },
          { kind: 'message', role: 'assistant', text: 'yo', timestamp: 1797169335 }
        ]
      })
    ).toMatchObject([
      { id: 'orca_m1', role: 'user', text: 'hi', createdAt: 1797169334976 },
      { role: 'assistant', text: 'yo', createdAt: 1797169335000 }
    ])
  })
})

function fakeRunner(
  handler: (args: string[]) => { stdout?: string; stderr?: string; exitCode?: number }
): { runner: OrcaRunner; calls: Array<{ binary: string; args: string[] }> } {
  const calls: Array<{ binary: string; args: string[] }> = []
  const runner: OrcaRunner = async (binary, args) => {
    calls.push({ binary, args })
    const res = handler(args)
    return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', exitCode: res.exitCode ?? 0 }
  }
  return { runner, calls }
}

describe('verified Orca v1.4.305 envelope', () => {
  it('parses bot list under { id, ok, result: { bots }, _meta }', () => {
    expect(
      parseOrcaBotList({
        id: 'req-1',
        ok: true,
        result: {
          bots: [
            { id: 'bot-1', name: 'Orcy', agent: 'claude', paused: false, specialty: 'General assistant', chats: { count: 3, home: true } },
            { id: 'bot-2', name: 'Richy', agent: 'grok', specialty: 'Research' }
          ]
        },
        _meta: { runtimeId: 'rt-1' }
      })
    ).toEqual([
      { name: 'Orcy', id: 'bot-1', model: 'claude', description: 'General assistant' },
      { name: 'Richy', id: 'bot-2', model: 'grok', description: 'Research' }
    ])
  })

  // Verified 2026-12-13: `orca bot chats --bot Orcy --environment mini`.
  // The most recent chat was an automation thread; the owner's Home chat
  // (home: true) was older. Sending to most-recent put the user's message
  // into the automation thread and surfaced a literal NO_REPLY.
  const verifiedChats = {
    id: 'req-2',
    ok: true,
    result: {
      bot: 'Orcy',
      chats: [
        {
          id: 'chat-automation',
          title: 'Tidy workspaces: only running in progress run 1690',
          lastActivityAt: 1797169789286,
          lastAsked: 'hello',
          lastSaid: 'NO_REPLY',
          home: false,
          self: false,
          closed: false
        },
        {
          id: 'chat-home',
          title: 'Home',
          lastActivityAt: 1797169334976,
          lastAsked: 'Check the rollout',
          lastSaid: 'Still on the previous version.',
          home: true,
          homeOf: 'owner',
          self: false,
          closed: false
        },
        {
          id: 'chat-closed-home',
          title: 'Home (old)',
          lastActivityAt: 1797169900000,
          home: true,
          self: false,
          closed: true
        }
      ]
    },
    _meta: { runtimeId: 'rt-1' }
  }

  it('parses bot chats under { id, ok, result: { bot, chats }, _meta }', () => {
    expect(parseOrcaChatList(verifiedChats)).toEqual([
      {
        id: 'chat-automation',
        sessionId: undefined,
        title: 'Tidy workspaces: only running in progress run 1690',
        updatedAt: 1797169789286,
        home: false,
        closed: false
      },
      {
        id: 'chat-home',
        sessionId: undefined,
        title: 'Home',
        updatedAt: 1797169334976,
        home: true,
        closed: false
      },
      {
        id: 'chat-closed-home',
        sessionId: undefined,
        title: 'Home (old)',
        updatedAt: 1797169900000,
        home: true,
        closed: true
      }
    ])
  })

  it('resolveBotSession prefers the open Home chat over newer automation threads', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: JSON.stringify(verifiedChats) }))
    const client = new OrcaCliClient({ environment: 'mini' }, runner)
    await expect(client.resolveBotSession('Orcy')).resolves.toBe('chat-home')
    expect(calls[0]?.args).toEqual(['bot', 'chats', '--bot', 'Orcy', '--environment', 'mini', '--json'])
  })

  it('getHistory resolves Home then reads its transcript', async () => {
    const { runner, calls } = fakeRunner((args) => {
      if (args[1] === 'chats') return { stdout: JSON.stringify(verifiedChats) }
      if (args[1] === 'read') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              orcaSessionId: 'chat-home',
              entries: [
                { kind: 'tool', name: 'Bash', state: 'completed' },
                { kind: 'message', role: 'user', text: 'status?' },
                { kind: 'message', role: 'assistant', text: 'All green.' }
              ]
            }
          })
        }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const client = new OrcaCliClient({ environment: 'mini' }, runner)
    const history = await client.getHistory('Orcy')
    expect(history.sessionId).toBe('chat-home')
    expect(history.messages.map((m) => m.text)).toEqual(['status?', 'All green.'])
    expect(calls[1]?.args).toEqual([
      'agent', 'read', 'orca_session_id:chat-home', '--limit', '100', '--environment', 'mini', '--json'
    ])
  })
})

describe('OrcaCliClient', () => {
  it('defaults the binary name per platform', () => {
    expect(defaultOrcaBinary('darwin')).toBe('orca')
    expect(defaultOrcaBinary('win32')).toBe('orca')
    expect(defaultOrcaBinary('linux')).toBe('orca-ide')
  })

  it('probes well-known locations when no binary path is set (GUI PATH)', () => {
    const only = (path: string) => (candidate: string) => candidate === path
    expect(resolveOrcaBinary({}, only('/usr/local/bin/orca'), 'darwin', '/Users/r')).toBe(
      '/usr/local/bin/orca'
    )
    expect(
      resolveOrcaBinary({}, only('/Users/r/.local/bin/orca'), 'darwin', '/Users/r')
    ).toBe('/Users/r/.local/bin/orca')
    expect(resolveOrcaBinary({}, () => false, 'darwin', '/Users/r')).toBe('orca')
    expect(resolveOrcaBinary({ binaryPath: ' /opt/orca ' }, () => true, 'darwin', '/Users/r')).toBe(
      '/opt/orca'
    )
  })

  it('runs bot list with --json and --environment, without a shell', async () => {
    const { runner, calls } = fakeRunner(() => ({ stdout: JSON.stringify([{ name: 'scout' }]) }))
    const client = new OrcaCliClient({ binaryPath: 'orca', environment: 'mac-mini' }, runner)
    await expect(client.listBots()).resolves.toEqual([
      { name: 'scout', id: undefined, model: undefined, description: undefined }
    ])
    expect(calls).toEqual([
      { binary: 'orca', args: ['bot', 'list', '--environment', 'mac-mini', '--json'] }
    ])
  })

  it('surfaces CLI-missing, non-zero exit, and invalid JSON distinctly', async () => {
    const missing = new OrcaCliClient({}, async () => {
      throw new OrcaCliError('cli-missing', 'Orca CLI not found')
    })
    await expect(missing.status()).rejects.toMatchObject({ code: 'cli-missing' })

    const { runner: failRunner } = fakeRunner(() => ({
      stdout: JSON.stringify({ error: 'runtime not running' }),
      exitCode: 1
    }))
    await expect(new OrcaCliClient({}, failRunner).status()).rejects.toMatchObject({
      code: 'cli-failed',
      exitCode: 1
    })

    const { runner: junkRunner } = fakeRunner(() => ({ stdout: 'not json at all' }))
    await expect(new OrcaCliClient({}, junkRunner).listBots()).rejects.toMatchObject({
      code: 'invalid-json'
    })
  })

  it('sendAndWait: resolves chat, sends, accepts, waits, reads reply', async () => {
    let readCount = 0
    const { runner, calls } = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          stdout: JSON.stringify({
            chats: [
              { id: 'old', sessionId: 'sess-old', updatedAt: '2026-12-01T00:00:00Z' },
              { id: 'new', sessionId: 'sess-new', updatedAt: '2026-12-13T00:00:00Z' }
            ]
          })
        }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { stdout: JSON.stringify({ accepted: true, requestId: 'req-9' }) }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success' }) }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        readCount += 1
        const text = readCount === 1 ? 'Earlier reply.' : 'Done — PR reviewed.'
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text }] }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const onAccepted = vi.fn()
    const client = new OrcaCliClient({}, runner)
    const result = await client.sendAndWait({
      botName: 'scout',
      text: 'Review PR #1; rm -rf /',
      onAccepted
    })
    expect(onAccepted).toHaveBeenCalledWith('req-9')
    expect(result).toMatchObject({
      requestId: 'req-9',
      sessionId: 'sess-new',
      replyText: 'Done — PR reviewed.',
      noReply: false,
      waitOutcome: 'done'
    })
    // Message text travels as one argv entry — no shell interpolation.
    const sendCall = calls.find((c) => c.args[1] === 'send')
    expect(sendCall?.args).toEqual([
      'agent',
      'send',
      'orca_session_id:sess-new',
      'Review PR #1; rm -rf /',
      '--json'
    ])
  })

  it('sendAndWait: timed_out wait is a no-reply, not a failure to send', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'timed_out' }), exitCode: 2 }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'scout',
      sessionId: 'sess-1',
      text: 'hi',
      waitTimeoutSeconds: 5
    })
    expect(result).toMatchObject({ noReply: true, waitOutcome: 'timed_out', sessionId: 'sess-1' })
  })

  it('sendAndWait: refused turn raises no-reply after acceptance', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') return { stdout: JSON.stringify({ outcome: 'refused' }), exitCode: 1 }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const onAccepted = vi.fn()
    await expect(
      new OrcaCliClient({}, runner).sendAndWait({
        botName: 'scout',
        sessionId: 'sess-1',
        text: 'hi',
        onAccepted
      })
    ).rejects.toMatchObject({ code: 'no-reply' })
    expect(onAccepted).toHaveBeenCalled()
  })

  it('sendAndWait: literal NO_REPLY from wait is a no-reply, not a message', async () => {
    const { runner, calls } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success', reply: 'NO_REPLY' }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'Orcy',
      sessionId: 'chat-home',
      text: 'hello'
    })
    expect(result).toMatchObject({ noReply: true, waitOutcome: 'done', sessionId: 'chat-home' })
    expect(result.replyText).toBeUndefined()
    // Only the pre-send baseline read; no read-back after NO_REPLY.
    expect(calls.filter((c) => c.args[1] === 'read')).toHaveLength(1)
  })

  it('sendAndWait: literal NO_REPLY read from the transcript is a no-reply', async () => {
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'send') return { stdout: JSON.stringify({ accepted: true, requestId: 'r1' }) }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ outcome: 'done', detail: 'success' }) }
      }
      if (args[1] === 'read') {
        return { stdout: JSON.stringify({ messages: [{ role: 'assistant', text: ' NO_REPLY ' }] }) }
      }
      throw new Error(`unexpected args ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'Orcy',
      sessionId: 'chat-home',
      text: 'hello'
    })
    expect(result.noReply).toBe(true)
    expect(result.replyText).toBeUndefined()
  })

  it('resolveBotSession falls back to most recent open chat without a Home chat', async () => {
    const { runner } = fakeRunner(() => ({
      stdout: JSON.stringify({
        chats: [
          { id: 'closed-newest', lastActivityAt: 300, closed: true },
          { id: 'open-older', sessionId: 'sess-older', lastActivityAt: 100, closed: false },
          { id: 'open-newer', lastActivityAt: 200, closed: false }
        ]
      })
    }))
    // Session-id preference applies within the fallback group.
    await expect(new OrcaCliClient({}, runner).resolveBotSession('scout')).resolves.toBe('sess-older')
  })

  it('resolveBotSession fails clearly when the bot has no chats', async () => {
    const { runner } = fakeRunner(() => ({ stdout: JSON.stringify({ chats: [] }) }))
    await expect(new OrcaCliClient({}, runner).resolveBotSession('scout')).rejects.toMatchObject({
      code: 'no-chat'
    })
  })
})


describe('Orca CLI hardening & verified v1.4.309 schemas', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'botark-orca-test-'))
  afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

  it('caps history and read limits at the CLI maximum of 100', () => {
    expect(ORCA_READ_LIMIT).toBe(100)
    expect(ORCA_HISTORY_LIMIT).toBe(100)
  })

  it('rejects ---prefixed bot names, environments, session ids, and message texts before spawning', async () => {
    expect(() => assertSafeOrcaArg('--help', 'Orca Bot 名称')).toThrowError(OrcaCliError)
    expect(() => assertSafeOrcaArg('  ', 'Orca Bot 名称')).toThrowError(OrcaCliError)

    const { runner, calls } = fakeRunner(() => ({ stdout: '{}' }))
    await expect(new OrcaCliClient({}, runner).listChats('--help')).rejects.toMatchObject({
      code: 'invalid-input'
    })
    await expect(
      new OrcaCliClient({ environment: '--json' }, runner).listBots()
    ).rejects.toMatchObject({ code: 'invalid-input' })
    await expect(
      new OrcaCliClient({ environment: '--environment --now' }, runner).listBots()
    ).rejects.toMatchObject({ code: 'invalid-input' })
    for (const text of ['--now', '--help', '--environment']) {
      await expect(
        new OrcaCliClient({}, runner).sendAndWait({ botName: 'scout', sessionId: 's1', text })
      ).rejects.toMatchObject({ code: 'invalid-input' })
    }
    await expect(
      new OrcaCliClient({}, runner).sendAndWait({ botName: 'scout', sessionId: '--help', text: 'hi' })
    ).rejects.toMatchObject({ code: 'invalid-input' })
    expect(calls).toEqual([])
  })

  it('validates explicit binaryPath as an executable file and expands ~/', async () => {
    const execPath = join(tempDir, 'orca-bin')
    writeFileSync(execPath, '#!/bin/sh\nexit 0\n')
    chmodSync(execPath, 0o755)
    const plainPath = join(tempDir, 'not-exec')
    writeFileSync(plainPath, 'plain')

    expect(isExecutableFile(execPath)).toBe(true)
    expect(isExecutableFile(tempDir)).toBe(false)
    if (process.platform !== 'win32') expect(isExecutableFile(plainPath)).toBe(false)
    expect(isExecutableFile(join(tempDir, 'missing'))).toBe(false)

    expect(() => resolveOrcaBinary({ binaryPath: tempDir })).toThrowError(
      expect.objectContaining({ code: 'cli-missing' })
    )
    expect(() => resolveOrcaBinary({ binaryPath: join(tempDir, 'missing') })).toThrowError(
      expect.objectContaining({ code: 'cli-missing' })
    )
    expect(() => resolveOrcaBinary({ binaryPath: '--help' })).toThrowError(
      expect.objectContaining({ code: 'invalid-input' })
    )
    expect(resolveOrcaBinary({ binaryPath: '~/bin/orca' }, () => true, 'darwin', '/Users/test')).toBe(
      '/Users/test/bin/orca'
    )

    const { runner, calls } = fakeRunner(() => ({ stdout: '{"ok":true,"result":{}}' }))
    await new OrcaCliClient({ binaryPath: execPath }, runner).status()
    expect(calls[0]?.binary).toBe(execPath)
  })

  it('redacts outbound message text from error strings and extracts nested error.message', async () => {
    const secret = 'SUPER_SECRET_PROMPT --token=abc123'
    expect(formatOrcaCommand('/bin/orca', ['agent', 'send', 'orca_session_id:s1', secret, '--json'])).toBe(
      '/bin/orca agent send orca_session_id:s1 <message redacted> --json'
    )
    expect(formatOrcaCommand('/bin/orca', ['agent', 'send', '--id', 's1', '--text', secret, '--json'])).toBe(
      '/bin/orca agent send --id s1 --text <message redacted> --json'
    )

    const { runner: failRunner } = fakeRunner((args) => {
      if (args[1] === 'read') return { stdout: '{"ok":true,"result":{"entries":[]}}' }
      return {
        stdout: JSON.stringify({
          id: 'local',
          ok: false,
          error: { code: 'agent_unknown', message: 'No agent on this Orca' }
        }),
        exitCode: 1
      }
    })
    const failure = await new OrcaCliClient({}, failRunner)
      .sendAndWait({ botName: 'scout', sessionId: 's1', text: secret })
      .catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(OrcaCliError)
    expect((failure as Error).message).toContain('No agent on this Orca')
    expect((failure as Error).message).not.toContain(secret)
    expect((failure as Error).message).toContain('<message redacted>')

    const { runner: junkRunner } = fakeRunner((args) =>
      args[1] === 'read' ? { stdout: '{"ok":true,"result":{"entries":[]}}' } : { stdout: 'plain help text' }
    )
    const junk = await new OrcaCliClient({}, junkRunner)
      .sendAndWait({ botName: 'scout', sessionId: 's1', text: secret })
      .catch((err: unknown) => err)
    expect(junk).toMatchObject({ code: 'invalid-json' })
    expect((junk as Error).message).not.toContain(secret)
  })

  it('parses the verified v1.4.309 agent wait envelope and shared/success reasons', () => {
    // Captured from `orca agent wait 00000000-0000-0000-0000-000000000000 --timeout 1 --json` (exit 1).
    const unprovenFixture = {
      id: '1e4e16e7-63af-4361-9307-a8ea79c5387d',
      ok: true,
      result: {
        requestId: '00000000-0000-0000-0000-000000000000',
        status: 'unproven',
        reason: 'receipt_unavailable'
      },
      _meta: { runtimeId: '04bf7235-7b13-4d3d-92b5-e4e63756b229' }
    }
    expect(parseOrcaWait(unprovenFixture, 1)).toEqual({
      outcome: 'unproven',
      answered: false,
      detail: 'receipt_unavailable',
      replyText: undefined
    })
    expect(parseOrcaWait({ ok: true, result: { status: 'done', reason: 'shared' } }, 0)).toMatchObject({
      outcome: 'done',
      answered: false,
      detail: 'shared'
    })
    expect(parseOrcaWait({ ok: true, result: { status: 'done', reason: 'success' } }, 0)).toMatchObject({
      outcome: 'done',
      answered: true,
      detail: 'success'
    })
    expect(parseOrcaWait({ ok: true, result: { status: 'timed_out' } }, 2)).toMatchObject({
      outcome: 'timed_out',
      answered: false
    })
  })

  it('accepts an identical consecutive assistant reply by transcript position, not string inequality', async () => {
    let readCount = 0
    const { runner } = fakeRunner((args) => {
      if (args[1] === 'read') {
        readCount += 1
        const entries =
          readCount === 1
            ? [
                { kind: 'message', role: 'user', text: 'hi' },
                { kind: 'message', role: 'assistant', text: 'OK.' }
              ]
            : [
                { kind: 'message', role: 'user', text: 'hi' },
                { kind: 'message', role: 'assistant', text: 'OK.' },
                { kind: 'message', role: 'user', text: 'hi' },
                { kind: 'message', role: 'assistant', text: 'OK.' }
              ]
        return { stdout: JSON.stringify({ ok: true, result: { entries } }) }
      }
      if (args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'r-same' } } }) }
      }
      if (args[1] === 'wait') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'done', reason: 'success' } }) }
      }
      throw new Error(`unexpected ${args.join(' ')}`)
    })
    const result = await new OrcaCliClient({}, runner).sendAndWait({
      botName: 'scout',
      sessionId: 's1',
      text: 'hi'
    })
    expect(result).toMatchObject({ replyText: 'OK.', noReply: false, waitOutcome: 'done' })
  })

  it('does not read back transcript replies for unproven or shared wait outcomes', async () => {
    for (const [status, reason, exitCode] of [
      ['unproven', 'receipt_unavailable', 1],
      ['done', 'shared', 0]
    ] as const) {
      const { runner, calls } = fakeRunner((args) => {
        if (args[1] === 'read') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { entries: [{ kind: 'message', role: 'assistant', text: 'Earlier' }] }
            })
          }
        }
        if (args[1] === 'send') {
          return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'r-unproven' } } }) }
        }
        if (args[1] === 'wait') {
          return { stdout: JSON.stringify({ ok: true, result: { status, reason } }), exitCode }
        }
        throw new Error(`unexpected ${args.join(' ')}`)
      })
      const result = await new OrcaCliClient({}, runner).sendAndWait({
        botName: 'scout',
        sessionId: 's1',
        text: 'hi'
      })
      expect(result.noReply).toBe(true)
      expect(result.replyText).toBeUndefined()
      expect(calls.filter((c) => c.args[1] === 'read')).toHaveLength(1)
    }
  })

  it('never returns an earlier assistant reply when the sent user message has no answer yet', () => {
    const baseline = parseOrcaTranscriptEntries({
      entries: [
        { kind: 'message', role: 'user', text: 'first' },
        { kind: 'message', role: 'assistant', text: 'old reply' }
      ]
    })
    const after = {
      entries: [
        { kind: 'message', role: 'user', text: 'first' },
        { kind: 'message', role: 'assistant', text: 'old reply' },
        { kind: 'message', role: 'user', text: 'second' }
      ]
    }
    expect(extractOrcaTurnReply(baseline, after, 'second')).toBeUndefined()
    expect(extractOrcaTurnReply(undefined, after, 'second')).toBeUndefined()
  })

  describe('collaboration-room dedicated chats', () => {
    const chatsPayload = (chats: unknown[]): { stdout: string } => ({
      stdout: JSON.stringify({ ok: true, result: { bot: 'Orcy', chats }, _meta: {} })
    })

    it('ensureRoomChat validates an existing open non-Home chat without creating one', async () => {
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-1', title: 'BotArk collaboration room', home: false, closed: false, lastActivityAt: 200 }
          ])
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('Orcy', 'room-1')).resolves.toBe('room-1')
      // Only the chat listing ran; no orchestration send (no new chat created).
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args.slice(0, 3)).toEqual(['bot', 'chats', '--bot'])
    })

    it('ensureRoomChat matches and returns a distinct sessionId consistently', async () => {
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            {
              id: 'chat-1',
              orcaSessionId: 'orca_session_id:sess-1',
              home: false,
              closed: false,
              lastActivityAt: 200
            }
          ])
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      await expect(client.ensureRoomChat('Orcy', 'sess-1')).resolves.toBe('sess-1')
      await expect(client.ensureRoomChat('Orcy', 'chat-1')).resolves.toBe('sess-1')
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(0)
    })

    it('ensureRoomChat fails closed when the home field is omitted', async () => {
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', closed: false, lastActivityAt: 300 }
      ])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', closed: false, lastActivityAt: 300 },
            { id: 'room-new', title: 'BotArk collaboration room', home: false, closed: false, lastActivityAt: 400 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { newChatId: 'room-new', messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      // A chat without explicit home: false is rejected as a binding, even though
      // it is open and has no home flag.
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('OrcyOmittedHome', 'home-1')).resolves.toBe('room-new')
      expect(calls.some((c) => c.args[0] === 'orchestration')).toBe(true)
    })

    it('ensureRoomChat rejects a newly created chat whose home field is omitted', async () => {
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      ])
      const { runner } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-missing-home', closed: false, lastActivityAt: 400 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('OrcyPickOmitted')).rejects.toMatchObject({
        code: 'no-chat'
      })
    })

    it('ensureRoomChat throws instead of binding a pre-existing chat when the new chat is not visible', async () => {
      const chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
        { id: 'automation', title: 'Tidy workspaces', home: false, closed: false, lastActivityAt: 900 }
      ])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('OrcyNoNewChat')).rejects.toMatchObject({
        code: 'no-chat'
      })
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
    })

    it('ensureRoomChat uses the exact chat id from send output when concurrent chats appear', async () => {
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      ])
      const { runner } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-a', home: false, closed: false, lastActivityAt: 100 },
            { id: 'room-b', home: false, closed: false, lastActivityAt: 900 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { newChatId: 'room-a', messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('OrcyExact')).resolves.toBe('room-a')
    })

    it('ensureRoomChat throws rather than guessing when multiple new chats appear without an id', async () => {
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      ])
      const { runner } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-a', home: false, closed: false, lastActivityAt: 100 },
            { id: 'room-b', home: false, closed: false, lastActivityAt: 900 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('OrcyAmbiguous')).rejects.toMatchObject({
        code: 'no-chat'
      })
    })

    it('ensureRoomChat reuses the just-created chat on retry after post-create list failure', async () => {
      let listCalls = 0
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      ])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          listCalls += 1
          if (listCalls === 2) {
            return { stdout: JSON.stringify({ ok: false, error: { message: 'temporary list failure' } }), exitCode: 1 }
          }
          return chatsResponse
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-retry', home: false, closed: false, lastActivityAt: 400 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      await expect(
        client.ensureRoomChat('OrcyRetry', undefined, undefined, 'room-A')
      ).rejects.toMatchObject({ code: 'cli-failed' })
      await expect(
        client.ensureRoomChat('OrcyRetry', undefined, undefined, 'room-A')
      ).resolves.toBe('room-retry')
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
    })

    it.each([true, false])(
      'ensureRoomChat reuses a created chat that was not yet visible instead of duplicating it (send id: %s)',
      async (withSendId) => {
        const home = { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
        const visible: Array<Record<string, unknown>> = [home]
        let created = 0
        const { runner, calls } = fakeRunner((args) => {
          if (args[0] === 'bot' && args[1] === 'chats') return chatsPayload(visible)
          if (args[0] === 'orchestration' && args[1] === 'send') {
            created += 1
            const id = created === 1 ? 'room-lagged' : 'room-duplicate'
            // The chat is created server-side but only becomes visible to `bot chats`
            // after the first post-create listing (eventual consistency).
            if (created > 1) visible.push({ id, home: false, closed: false, lastActivityAt: 500 })
            return {
              stdout: JSON.stringify({
                ok: true,
                result: withSendId ? { newChatId: id, messageId: `msg-${created}` } : { messageId: `msg-${created}` }
              })
            }
          }
          throw new Error(`unexpected args ${args.join(' ')}`)
        })
        const client = new OrcaCliClient({}, runner)
        const botName = withSendId ? 'OrcyLagId' : 'OrcyLagDiff'
        await expect(client.ensureRoomChat(botName, undefined, undefined, 'room-A')).rejects.toMatchObject({
          code: 'no-chat'
        })
        // The first chat now shows up in `bot chats`.
        visible.push({ id: 'room-lagged', home: false, closed: false, lastActivityAt: 400 })
        await expect(client.ensureRoomChat(botName, undefined, undefined, 'room-A')).resolves.toBe('room-lagged')
        expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
      }
    )

    it('ensureRoomChat re-validates a just-created chat whose non-Home metadata settles on retry', async () => {
      const home = { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      let chatsResponse = chatsPayload([home])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          // Visible immediately, but `home` has not been populated yet.
          chatsResponse = chatsPayload([home, { id: 'room-settling', closed: false, lastActivityAt: 400 }])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      await expect(client.ensureRoomChat('OrcySettling', undefined, undefined, 'room-A')).rejects.toMatchObject({
        code: 'no-chat'
      })
      chatsResponse = chatsPayload([home, { id: 'room-settling', home: false, closed: false, lastActivityAt: 400 }])
      await expect(client.ensureRoomChat('OrcySettling', undefined, undefined, 'room-A')).resolves.toBe('room-settling')
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
    })

    it('ensureRoomChat stops waiting for a pending chat that never appears and creates a fresh one', async () => {
      const home = { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      let chatsResponse = chatsPayload([home])
      let created = 0
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          created += 1
          if (created > 1) {
            chatsResponse = chatsPayload([home, { id: 'room-fresh', home: false, closed: false, lastActivityAt: 500 }])
          }
          return { stdout: JSON.stringify({ ok: true, result: { newChatId: 'room-ghost', messageId: `m-${created}` } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      // Initial attempt + bounded retries all fail while `room-ghost` never appears,
      // without spawning extra chats during the wait.
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(client.ensureRoomChat('OrcyGhost', undefined, undefined, 'room-A')).rejects.toMatchObject({
          code: 'no-chat'
        })
      }
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
      // After the bound is exhausted, a fresh chat is created instead of wedging forever.
      await expect(client.ensureRoomChat('OrcyGhost', undefined, undefined, 'room-A')).resolves.toBe('room-fresh')
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(2)
    })

    it('ensureRoomChat never validates or returns the Home chat — it creates a dedicated one', async () => {
      let chatsResponse = chatsPayload([
        { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 }
      ])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          // Simulate the new dedicated chat appearing after creation.
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-new', title: 'BotArk collaboration room', home: false, closed: false, lastActivityAt: 400 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-1' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      // A Home chat id is rejected as a binding: a new dedicated chat is created instead.
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('Orcy', 'home-1')).resolves.toBe('room-new')
      const send = calls.find((c) => c.args[0] === 'orchestration')
      expect(send?.args.slice(0, 10)).toEqual([
        'orchestration', 'send',
        '--to', 'bot:Orcy',
        '--chat', 'new',
        '--type', 'handoff',
        '--subject', 'BotArk collaboration room'
      ])
      expect(send?.args).toContain('--body')
    })

    it('ensureRoomChat replaces a closed or vanished room chat with a fresh dedicated one', async () => {
      let chatsResponse = chatsPayload([
        { id: 'room-old', home: false, closed: true, lastActivityAt: 200 },
        { id: 'home-1', home: true, closed: false, lastActivityAt: 100 }
      ])
      const { runner } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'room-old', home: false, closed: true, lastActivityAt: 200 },
            { id: 'home-1', home: true, closed: false, lastActivityAt: 100 },
            { id: 'room-fresh', home: false, closed: false, lastActivityAt: 500 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-2' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('Orcy', 'room-old')).resolves.toBe('room-fresh')
    })

    it('ensureRoomChat creates a dedicated chat on first turn and skips Home when picking it', async () => {
      let chatsResponse = chatsPayload([{ id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 900 }])
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') return chatsResponse
        if (args[0] === 'orchestration' && args[1] === 'send') {
          chatsResponse = chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 900 },
            { id: 'room-first', home: false, closed: false, lastActivityAt: 1000 }
          ])
          return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg-3' } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      await expect(new OrcaCliClient({}, runner).ensureRoomChat('Orcy')).resolves.toBe('room-first')
      expect(calls.filter((c) => c.args[0] === 'orchestration')).toHaveLength(1)
    })

    it('sendToChat validates the room chat and targets its session directly', async () => {
      let baselineDone = false
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return chatsPayload([
            { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
            { id: 'room-1', title: 'BotArk collaboration room', home: false, closed: false, lastActivityAt: 200 }
          ])
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          return { stdout: JSON.stringify({ ok: true, result: { receipt: { requestId: 'req-room' } } }) }
        }
        if (args[0] === 'agent' && args[1] === 'wait') {
          return { stdout: JSON.stringify({ ok: true, result: { status: 'done', reason: 'success' } }) }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          // First read is the pre-send baseline snapshot; the reply only
          // exists in the post-turn transcript.
          const entries = baselineDone
            ? [
                { kind: 'message', role: 'user', text: 'room brief' },
                { kind: 'message', role: 'assistant', text: 'Room answer.' }
              ]
            : [{ kind: 'message', role: 'user', text: 'room brief' }]
          baselineDone = true
          return { stdout: JSON.stringify({ ok: true, result: { entries } }) }
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      const onAccepted = vi.fn()
      const result = await client.sendToChat({ botName: 'Orcy', chatId: 'room-1', text: 'room brief', onAccepted })
      expect(onAccepted).toHaveBeenCalledWith('req-room')
      expect(result).toMatchObject({ sessionId: 'room-1', replyText: 'Room answer.', noReply: false })
      // Chat validation runs before any transcript read or send.
      expect(calls[0]?.args.slice(0, 3)).toEqual(['bot', 'chats', '--bot'])
      const agentCalls = calls.filter((c) => c.args[0] === 'agent')
      expect(agentCalls.length).toBeGreaterThan(0)
      const send = agentCalls.find((c) => c.args[1] === 'send')!
      expect(send.args.slice(0, 4)).toEqual(['agent', 'send', 'orca_session_id:room-1', 'room brief'])
    })

    it('sendToChat rejects Home, closed, missing, and home-omitted chats before reading or sending', async () => {
      const { runner, calls } = fakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'chats') {
          return chatsPayload([
            { id: 'chat-home', home: true, closed: false },
            { id: 'chat-closed', home: false, closed: true },
            { id: 'chat-home-omitted', closed: false }
          ])
        }
        throw new Error(`unexpected args ${args.join(' ')}`)
      })
      const client = new OrcaCliClient({}, runner)
      for (const chatId of ['chat-home', 'chat-closed', 'chat-missing', 'chat-home-omitted']) {
        await expect(
          client.sendToChat({ botName: 'Orcy', chatId, text: 'hi' })
        ).rejects.toMatchObject({ code: 'no-chat' })
      }
      expect(calls.every((c) => c.args[0] === 'bot' && c.args[1] === 'chats')).toBe(true)
    })

    it('sendToChat rejects ---prefixed chat ids without spawning the CLI', async () => {
      const { runner, calls } = fakeRunner(() => ({ stdout: '{}' }))
      await expect(
        new OrcaCliClient({}, runner).sendToChat({ botName: 'Orcy', chatId: '--help', text: 'hi' })
      ).rejects.toMatchObject({ code: 'invalid-input' })
      expect(calls).toEqual([])
    })

    it('sendToChat guards empty, ---prefixed, and NUL message text before spawning the CLI', async () => {
      const { runner, calls } = fakeRunner(() => ({ stdout: '{}' }))
      const client = new OrcaCliClient({}, runner)
      for (const text of ['', '   ', '--version', 'hello\0world']) {
        await expect(
          client.sendToChat({ botName: 'Orcy', chatId: 'room-1', text })
        ).rejects.toMatchObject({ code: 'invalid-input' })
      }
      expect(calls).toEqual([])
    })
  })
})
