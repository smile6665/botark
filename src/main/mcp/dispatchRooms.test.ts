import { describe, expect, it } from 'vitest'
import { toWellFormedText, utf8ByteLength } from '@shared/transcriptExport'
import type { DispatchRoomMessageSnapshot, DispatchRoomSnapshot } from '@shared/dispatchMcp'
import {
  buildRoomMessagesPage,
  clampRoomMessagesLimit,
  cleanDispatchRoomName,
  DISPATCH_ROOM_INLINE_FILE_PLACEHOLDER,
  DISPATCH_ROOM_MESSAGE_MAX_CHARS,
  DISPATCH_ROOM_MESSAGES_DEFAULT_LIMIT,
  DISPATCH_ROOM_MESSAGES_MAX_BYTES,
  DISPATCH_ROOM_MESSAGES_MAX_LIMIT,
  isExcludedRoomMessage,
  normalizeRoomMessagesBefore,
  sanitizeRoomMessageText,
  toPublicRoomView
} from './dispatchRooms'

function msg(id: string, text: string, extra: Partial<DispatchRoomMessageSnapshot> = {}): DispatchRoomMessageSnapshot {
  return { id, author: 'Research Bot', authorBotId: 'bot-a', role: 'assistant', createdAt: 1_700_000_000_000, text, ...extra }
}

describe('dispatchRooms pagination & argument bounds', () => {
  it('clamps limit to 1..100 with default 20', () => {
    expect(clampRoomMessagesLimit(undefined)).toBe(DISPATCH_ROOM_MESSAGES_DEFAULT_LIMIT)
    expect(clampRoomMessagesLimit(Number.NaN)).toBe(DISPATCH_ROOM_MESSAGES_DEFAULT_LIMIT)
    expect(clampRoomMessagesLimit('50')).toBe(DISPATCH_ROOM_MESSAGES_DEFAULT_LIMIT)
    expect(clampRoomMessagesLimit(0)).toBe(1)
    expect(clampRoomMessagesLimit(-5)).toBe(1)
    expect(clampRoomMessagesLimit(37.9)).toBe(37)
    expect(clampRoomMessagesLimit(10_000)).toBe(DISPATCH_ROOM_MESSAGES_MAX_LIMIT)
  })

  it('normalizes optional before cursors', () => {
    expect(normalizeRoomMessagesBefore(undefined)).toBeUndefined()
    expect(normalizeRoomMessagesBefore('   ')).toBeUndefined()
    expect(normalizeRoomMessagesBefore(' post-1 ')).toBe('post-1')
    expect(normalizeRoomMessagesBefore('x'.repeat(500))).toBeUndefined()
  })

  it('returns the newest `limit` visible rows with hasMore and nextBefore', () => {
    const messages = Array.from({ length: 30 }, (_, i) => msg(`m-${i + 1}`, `message ${i + 1}`))
    const page = buildRoomMessagesPage({ roomId: 'room-1', messages, hasMore: true }, { limit: 5 })
    expect(page.messages.map((m) => m.id)).toEqual(['m-26', 'm-27', 'm-28', 'm-29', 'm-30'])
    expect(page.hasMore).toBe(true)
    expect(page.nextBefore).toBe('m-26')
    expect(page.truncated).toBe(false)

    const full = buildRoomMessagesPage({ roomId: 'room-1', messages: messages.slice(0, 3), hasMore: false }, { limit: 20 })
    expect(full.messages).toHaveLength(3)
    expect(full.hasMore).toBe(false)
    expect(full.nextBefore).toBeUndefined()
  })

  it('still returns a cursor when every scanned row is excluded and older rows remain', () => {
    const toolRows = Array.from({ length: 400 }, (_, i) => msg(`tool-${i + 1}`, `[TOOL]{"name":"read","args":{"i":${i}}}`))
    const page = buildRoomMessagesPage({ roomId: 'room-1', messages: toolRows, hasMore: true }, { limit: 20 })
    expect(page.messages).toEqual([])
    expect(page.hasMore).toBe(true)
    expect(page.nextBefore).toBe('tool-1')
    expect(page.truncated).toBe(false)
  })

  it('backfills excluded rows from the scan window so pages stay full', () => {
    const messages = [
      msg('m-1', 'hello'),
      msg('m-2', '[TOOL]{"name":"read_file","args":{}}'),
      msg('m-3', 'tool output', { author: 'Tool', authorBotId: undefined }),
      msg('m-4', 'world')
    ]
    const page = buildRoomMessagesPage({ roomId: 'room-1', messages, hasMore: false }, { limit: 2 })
    expect(page.messages.map((m) => m.id)).toEqual(['m-1', 'm-4'])
    expect(page.hasMore).toBe(false)
  })

  it('enforces the 64 KiB total response cap and reports truncated', () => {
    const messages = Array.from({ length: 40 }, (_, i) => msg(`big-${i}`, 'a'.repeat(DISPATCH_ROOM_MESSAGE_MAX_CHARS)))
    const page = buildRoomMessagesPage({ roomId: 'room-1', messages, hasMore: false }, { limit: 40 })
    expect(page.messages.length).toBeGreaterThan(0)
    expect(page.messages.length).toBeLessThan(40)
    expect(utf8ByteLength(JSON.stringify(page.messages))).toBeLessThanOrEqual(DISPATCH_ROOM_MESSAGES_MAX_BYTES)
    expect(page.truncated).toBe(true)
    expect(page.hasMore).toBe(true)
    // Keeps the newest rows when the byte budget forces a cut.
    expect(page.messages.at(-1)?.id).toBe('big-39')
    expect(page.nextBefore).toBe(page.messages[0]?.id)
  })

  it('derives hasMore from older rows beyond `limit` using the exact sanitized-visibility rule', () => {
    const newest = msg('new', 'latest visible reply')
    const blankOlder = [
      msg('blank-ws', '   \t\r\n\u00a0\u3000\ufeff'),
      msg('blank-ctrl', '\u0000\u0007\u001f\u007f\u061c\u200e\u200f\u202e\u2069'),
      msg('blank-short-cap', ' '.repeat(DISPATCH_ROOM_MESSAGE_MAX_CHARS)),
      msg('blank-stripped-long', '\u0001'.repeat(DISPATCH_ROOM_MESSAGE_MAX_CHARS + 200))
    ]
    for (const older of blankOlder) {
      const page = buildRoomMessagesPage({ roomId: 'r', hasMore: false, messages: [older, newest] }, { limit: 1 })
      expect(page.messages.map((m) => m.id), older.id).toEqual(['new'])
      expect(page.hasMore, older.id).toBe(false)
      expect(page.nextBefore, older.id).toBeUndefined()
    }

    const visibleOlder = [
      msg('vis-text', 'an older answer'),
      msg('vis-surrogate', '\ud800'),
      msg('vis-data-url', 'data:image/png;base64,iVBORw0KGgo='),
      msg('vis-secret', 'api_key=sk-1234567890abcdef'),
      msg('vis-long-ws', ' '.repeat(DISPATCH_ROOM_MESSAGE_MAX_CHARS + 1)),
      msg('vis-media', '   ', { hasMedia: true })
    ]
    for (const older of visibleOlder) {
      const page = buildRoomMessagesPage({ roomId: 'r', hasMore: false, messages: [older, newest] }, { limit: 1 })
      expect(page.messages.map((m) => m.id), older.id).toEqual(['new'])
      expect(page.hasMore, older.id).toBe(true)
      expect(page.nextBefore, older.id).toBe('new')
    }

    // Excluded older rows never flip hasMore on their own.
    const excludedOlder = [msg('tool', '[TOOL]{"name":"read"}'), msg('notice', 'x', { notice: true }), msg('bad-id', 'x', { id: '' })]
    const none = buildRoomMessagesPage({ roomId: 'r', hasMore: false, messages: [...excludedOlder, newest] }, { limit: 1 })
    expect(none.hasMore).toBe(false)
  })

  it('cleanDispatchRoomName matches the public room view name projection', () => {
    for (const name of ['Launch\u202e Room', '', '   ', `${'n'.repeat(119)}😀`, 'token=super-secret-value']) {
      const room: DispatchRoomSnapshot = { roomId: 'r', name, mode: 'auto', messageCount: 0, members: [] }
      expect(cleanDispatchRoomName(name)).toBe(toPublicRoomView(room).name)
    }
  })
})

describe('dispatchRooms exclusion rules', () => {
  it('excludes [TOOL], Tool-result, request_secret, vault, notice, and local-only rows', () => {
    expect(isExcludedRoomMessage(msg('1', '[TOOL]{"name":"web_search","args":{}}'))).toBe(true)
    expect(isExcludedRoomMessage(msg('2', '  [tool] {"name":"x"}'))).toBe(true)
    expect(isExcludedRoomMessage(msg('3', 'file contents', { author: 'Tool', authorBotId: undefined }))).toBe(true)
    expect(isExcludedRoomMessage(msg('4', '[TOOL]{"name":"request_secret","args":{"label":"API key"}}'))).toBe(true)
    expect(isExcludedRoomMessage(msg('5', 'please run request_secret for the token'))).toBe(true)
    expect(isExcludedRoomMessage(msg('6', 'calling vault_autofill now'))).toBe(true)
    expect(isExcludedRoomMessage(msg('6b', 'calling vault_store_credential now'))).toBe(true)
    expect(isExcludedRoomMessage(msg('7', 'Bot did not reply', { notice: true, author: 'BotArk', authorBotId: undefined }))).toBe(true)
    expect(isExcludedRoomMessage(msg('8', 'internal only', { localOnly: true }))).toBe(true)
  })

  it('keeps normal human, bot, and media-only messages', () => {
    expect(isExcludedRoomMessage(msg('1', 'Here is the summary.'))).toBe(false)
    expect(isExcludedRoomMessage(msg('2', 'Please research this', { author: 'User', authorBotId: undefined, role: 'user' }))).toBe(false)
    expect(isExcludedRoomMessage(msg('3', '', { localOnly: true, hasMedia: true }))).toBe(false)
  })

  it('renders media-only messages as an inline-file placeholder and drops empty rows', () => {
    const page = buildRoomMessagesPage(
      {
        roomId: 'room-1',
        hasMore: false,
        messages: [msg('1', '   '), msg('2', '', { localOnly: true, hasMedia: true })]
      },
      { limit: 20 }
    )
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0]).toMatchObject({ id: '2', text: DISPATCH_ROOM_INLINE_FILE_PLACEHOLDER })
  })
})

describe('dispatchRooms sanitization & redaction', () => {
  it('replaces base64 data URLs, lone surrogates, control chars, and bidi marks', () => {
    const raw = 'see data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== here\u0000\u0007\u202e\u2066\ud800 end'
    const cleaned = sanitizeRoomMessageText(raw)
    expect(cleaned).toBe('see [inline file] here\ufffd end')
  })

  it('preserves newlines while redacting secret-shaped values', () => {
    const raw = [
      'Line 1',
      'Authorization: Bearer abcdef1234567890',
      'api_key=sk-proj-ABCDEFGH12345678',
      'token: "super-secret-value"',
      'card 4111 1111 1111 1111'
    ].join('\n')
    const cleaned = sanitizeRoomMessageText(raw)
    expect(cleaned.split('\n')[0]).toBe('Line 1')
    expect(cleaned).not.toContain('abcdef1234567890')
    expect(cleaned).not.toContain('sk-proj-ABCDEFGH12345678')
    expect(cleaned).not.toContain('super-secret-value')
    expect(cleaned).not.toContain('4111 1111 1111 1111')
    expect(cleaned).toContain('[REDACTED]')
  })

  it('caps per-message text at 4,000 characters', () => {
    const cleaned = sanitizeRoomMessageText('z'.repeat(10_000))
    expect(cleaned.length).toBe(DISPATCH_ROOM_MESSAGE_MAX_CHARS + 1)
    expect(cleaned.endsWith('…')).toBe(true)
  })

  it('never splits a surrogate pair when truncating message text, room names, or member names', () => {
    const boundaryBody = `${'a'.repeat(DISPATCH_ROOM_MESSAGE_MAX_CHARS - 1)}😀`
    const cleaned = sanitizeRoomMessageText(boundaryBody)
    expect(toWellFormedText(cleaned)).toBe(cleaned)
    expect(cleaned.endsWith('\uFFFD…')).toBe(true)

    const boundaryName = `${'n'.repeat(119)}😀`
    const view = toPublicRoomView({
      roomId: 'room-1',
      name: boundaryName,
      mode: 'auto',
      messageCount: 1,
      members: [{ botId: 'b1', name: boundaryName, platformId: 'grok', online: true, accountId: 'acc-1' }]
    })
    expect(toWellFormedText(view.name)).toBe(view.name)
    expect(view.name.endsWith('\uFFFD…')).toBe(true)
    expect(toWellFormedText(view.members[0]!.name)).toBe(view.members[0]!.name)
    expect(view.members[0]!.name.endsWith('\uFFFD…')).toBe(true)
  })

  it('returns only whitelisted public fields for messages', () => {
    const page = buildRoomMessagesPage(
      { roomId: 'room-1', hasMore: false, messages: [msg('m-1', 'hello', { author: 'User', authorBotId: undefined, role: 'user' })] },
      { limit: 20 }
    )
    expect(Object.keys(page.messages[0]!).sort()).toEqual(['author', 'createdAt', 'id', 'role', 'text'])
  })
})

describe('toPublicRoomView', () => {
  it('structurally drops accountId, agentId, and any extra internal fields', () => {
    const snapshot = {
      roomId: 'room-1',
      name: 'Launch\u202e Room',
      mode: 'auto',
      messageCount: 12,
      lastActivityAt: 1_700_000_000_000,
      branchOrigin: { parentRoomId: 'secret-parent', parentMessageId: 'p-1', branchedAtMessageCount: 3, branchedAt: 1 },
      slackChannel: 'C0SECRET',
      members: [
        {
          botId: 'bot-a',
          name: 'Research Bot',
          platformId: 'grok',
          online: true,
          accountId: 'acc-1',
          agentId: 'agent-a',
          sessionId: 'sess-1',
          cursor: 42
        }
      ]
    } as unknown as DispatchRoomSnapshot

    const view = toPublicRoomView(snapshot, 'room:room-1')
    expect(Object.keys(view).sort()).toEqual([
      'activeRunId',
      'lastActivityAt',
      'memberCount',
      'members',
      'messageCount',
      'mode',
      'name',
      'roomId'
    ])
    expect(Object.keys(view.members[0]!).sort()).toEqual(['botId', 'name', 'online', 'platformId'])
    expect(view.name).toBe('Launch Room')
    expect(view.activeRunId).toBe('room:room-1')
    const serialized = JSON.stringify(view)
    for (const forbidden of ['acc-1', 'agent-a', 'sess-1', 'secret-parent', 'C0SECRET', 'cursor', 'branchOrigin']) {
      expect(serialized).not.toContain(forbidden)
    }
  })
})
