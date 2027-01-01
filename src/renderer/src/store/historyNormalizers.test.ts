import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { orcaHash, orcaHistoryHash } from '@shared/orcaHistory'
import { MessageBubble } from '@/components/chat/MessageBubble'
import type { ChatMessage } from '@/types'
import { geminiWebHistory, mergeHydratedMessages, orcaHistory, reconcileOrcaHistory, visibleGeminiWebMessages } from './historyNormalizers'

function referenceMatchesHydratedOrcaMessage(prev: ChatMessage, item: ChatMessage, sessionId?: string): boolean {
  if (prev.role !== item.role || prev.text !== item.text) return false
  if (prev.id.startsWith('orca_h_')) {
    if (!sessionId) return prev.id === item.id
    const hash = orcaHistoryHash(sessionId, item.role === 'user' ? 'user' : 'assistant', item.text)
    return prev.id.startsWith(`orca_h_${hash}_`)
  }
  return prev.id === item.id
}

function referenceReconcileOrcaHistory(
  hydrated: ChatMessage[],
  existing: ChatMessage[],
  accountId: string,
  sessionId?: string
): ChatMessage[] {
  if (hydrated.length === 0) return hydrated
  const prev = existing.filter((m) => m.accountId === accountId && m.id.startsWith('orca_'))
  let overlap = 0
  const maxOverlap = Math.min(hydrated.length, prev.length)
  for (let k = 1; k <= maxOverlap; k++) {
    let matches = true
    for (let i = 0; i < k; i++) {
      if (!referenceMatchesHydratedOrcaMessage(prev[prev.length - k + i]!, hydrated[i]!, sessionId)) {
        matches = false
        break
      }
    }
    if (matches) overlap = k
  }

  const nextOccurrence = new Map<string, number>()
  const occurrenceFor = (hash: string): number => {
    let next = nextOccurrence.get(hash)
    if (next === undefined) {
      next = 0
      const prefix = `orca_h_${hash}_`
      for (const m of existing) {
        if (m.accountId !== accountId || !m.id.startsWith(prefix)) continue
        const n = Number(m.id.slice(prefix.length))
        if (Number.isInteger(n) && n >= next) next = n + 1
      }
    }
    nextOccurrence.set(hash, next + 1)
    return next
  }

  let prevCreatedAt: number | undefined
  return hydrated.map((item, idx) => {
    if (idx < overlap) {
      const known = prev[prev.length - overlap + idx]!
      prevCreatedAt = known.createdAt
      return { ...item, id: known.id, createdAt: known.createdAt }
    }
    let id = item.id
    if (sessionId && item.id.startsWith('orca_h_')) {
      const hash = orcaHistoryHash(sessionId, item.role === 'user' ? 'user' : 'assistant', item.text)
      id = `orca_h_${hash}_${occurrenceFor(hash)}`
    }
    const createdAt = Math.max(item.createdAt, (prevCreatedAt ?? 0) + 1)
    prevCreatedAt = createdAt
    return { ...item, id, createdAt }
  })
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function windowRows(rows: Array<{ role: 'user' | 'assistant'; text: string }>, sessionId: string) {
  const counts = new Map<string, number>()
  return rows.map((r) => {
    const hash = orcaHistoryHash(sessionId, r.role, r.text)
    const n = counts.get(hash) ?? 0
    counts.set(hash, n + 1)
    return { id: `orca_h_${hash}_${n}`, role: r.role, text: r.text }
  })
}

describe('orcaHistoryHash', () => {
  it('matches orcaHash of the concatenated key across sessions, Unicode text, and prefix cache eviction', () => {
    const texts = ['', 'ok', 'Hello 中文 🚀\n\n**bold** `.repeat()`'.repeat(20)]
    for (let i = 0; i < 80; i++) {
      const sessionId = i % 9 === 0 ? undefined : `sess_${i}`
      for (const role of ['user', 'assistant'] as const) {
        for (const text of texts) {
          expect(orcaHistoryHash(sessionId, role, text)).toBe(orcaHash(`${sessionId ?? ''}|${role}|${text}`))
        }
      }
    }
    for (let i = 0; i < 300; i++) {
      const text = `turn_${i}`
      expect(orcaHistoryHash('lru-session', 'assistant', text)).toBe(orcaHash(`lru-session|assistant|${text}`))
    }
    expect(orcaHistoryHash('lru-session', 'assistant', 'turn_0')).toBe(orcaHash('lru-session|assistant|turn_0'))
    expect(orcaHistoryHash('lru-session', 'assistant', 'turn_299')).toBe(orcaHash('lru-session|assistant|turn_299'))
    for (let i = 0; i < 8; i++) {
      orcaHistoryHash(`pinned_${i}`, 'user', 'seed')
    }
    orcaHistoryHash('pinned_0', 'user', 'seed')
    for (let i = 8; i < 16; i++) {
      orcaHistoryHash(`pinned_${i}`, 'user', 'seed')
    }
    for (let i = 0; i < 16; i++) {
      expect(orcaHistoryHash(`pinned_${i}`, 'user', 'seed')).toBe(orcaHash(`pinned_${i}|user|seed`))
    }
  })
})

describe('reconcileOrcaHistory', () => {
  it('matches the reference suffix-overlap reconciler across sliding windows and edge cases', () => {
    const rng = makeRng(7)
    const accountId = 'acc_orca'
    const botId = 'bot_orca'
    const texts = ['ok', 'ok', 'hi', 'thanks', 'ok', 'Long **markdown** reply with `code`. '.repeat(10)]
    const transcript = Array.from({ length: 600 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: texts[Math.floor(rng() * texts.length)]!
    }))

    for (const sessionId of ['chat-home', undefined] as const) {
      let existing: ChatMessage[] = []
      for (let end = 20; end <= transcript.length; end += 17) {
        const rows = transcript.slice(Math.max(0, end - 60), end)
        const hydrated = orcaHistory(windowRows(rows, sessionId ?? 'unused'), botId, accountId)!
        const actual = reconcileOrcaHistory(hydrated, existing, accountId, sessionId)
        const expected = referenceReconcileOrcaHistory(hydrated, existing, accountId, sessionId)
        expect(actual).toEqual(expected)
        existing = mergeHydratedMessages(existing, actual)
      }
    }
  })

  it('handles all-identical messages, provisional ids, malformed suffixes, and cross-account noise identically', () => {
    const accountId = 'acc'
    const botId = 'bot'
    const sessionId = 'sess'
    const okHash = orcaHistoryHash(sessionId, 'user', 'ok')
    const existing: ChatMessage[] = [
      { id: `orca_h_${okHash}_`, botId, accountId, role: 'user', text: 'ok', createdAt: 1 },
      { id: `orca_h_${okHash}_-3`, botId, accountId, role: 'user', text: 'ok', createdAt: 2 },
      { id: `orca_h_${okHash}_abc`, botId, accountId, role: 'user', text: 'ok', createdAt: 3 },
      { id: `orca_h_${okHash}_4`, botId, accountId: 'other', role: 'user', text: 'ok', createdAt: 4 },
      { id: 'orca_local_1', botId, accountId, role: 'bot', text: 'reply', createdAt: 5 },
      ...Array.from({ length: 30 }, (_, i) => ({
        id: `orca_h_${okHash}_${i}`, botId, accountId, role: 'user' as const, text: 'ok', createdAt: 10 + i
      }))
    ]
    const hydrated: ChatMessage[] = [
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `orca_h_${okHash}_${i}`, botId, accountId, role: 'user' as const, text: 'ok', createdAt: 100 + i
      })),
      { id: 'local_prov', botId, accountId, role: 'bot', text: 'reply', createdAt: 200 },
      { id: `orca_h_${okHash}_0`, botId, accountId, role: 'user', text: 'ok', createdAt: 201 },
      { id: `orca_h_${okHash}_1`, botId, accountId, role: 'user', text: 'ok', createdAt: 202 }
    ]
    expect(reconcileOrcaHistory(hydrated, existing, accountId, sessionId)).toEqual(
      referenceReconcileOrcaHistory(hydrated, existing, accountId, sessionId)
    )
    expect(reconcileOrcaHistory([], existing, accountId, sessionId)).toEqual([])
    expect(reconcileOrcaHistory(hydrated, [], accountId, sessionId)).toEqual(
      referenceReconcileOrcaHistory(hydrated, [], accountId, sessionId)
    )
  })
})

describe('mergeHydratedMessages ordering and fallback matching', () => {
  it('sorts out-of-order hydrated timestamps even when no local messages are kept', () => {
    const accountId = 'acc'
    const botId = 'bot'
    const existing: ChatMessage[] = [
      { id: 'h1', botId, accountId, role: 'user', text: 'first', createdAt: 10, delivery: 'sent' }
    ]
    const hydrated: ChatMessage[] = [
      { id: 'h3', botId, accountId, role: 'bot', text: 'third', createdAt: 30 },
      { id: 'h1', botId, accountId, role: 'user', text: 'first', createdAt: 10, delivery: 'sent' },
      { id: 'h2', botId, accountId, role: 'bot', text: 'second', createdAt: 20 }
    ]
    expect(mergeHydratedMessages(existing, hydrated).map((m) => m.id)).toEqual(['h1', 'h2', 'h3'])
  })

  it('matches local optimistic turns by role and trimmed text without duplicating them', () => {
    const accountId = 'acc'
    const botId = 'bot'
    const before: ChatMessage[] = [
      { id: 'msg_local', botId, accountId, role: 'user', text: '  hello world  ', createdAt: 1_000, delivery: 'sent' }
    ]
    const live: ChatMessage = { id: 'live_1', botId, accountId, role: 'bot', text: 'streaming reply', createdAt: 2_000 }
    const hydrated: ChatMessage[] = [
      { id: 'remote_1', botId, accountId, role: 'user', text: 'hello world', createdAt: 1_050, delivery: 'sent' },
      { id: 'remote_2', botId, accountId, role: 'bot', text: 'remote answer', createdAt: 1_900 }
    ]
    const merged = mergeHydratedMessages([...before, live], hydrated, before)
    expect(merged.map((m) => m.id)).toEqual(['remote_1', 'remote_2', 'live_1'])
  })
})

describe('Gemini Web refresh and live reply identity', () => {
  const msg = (id: string, text: string, createdAt: number, role: 'bot' | 'user' = 'bot'): ChatMessage =>
    ({ id, text, createdAt, role, botId: 'b', accountId: 'a', ...(role === 'user' ? { delivery: 'sent' as const } : {}) })
  const q1 = msg('msg_1', 'one', 1000, 'user')
  const a1 = msg('geminiweb_rc_1', 'first', 3000)
  const q2 = msg('msg_2', 'two', 35000, 'user')
  const a2 = msg('geminiweb_rc_2', 'second', 39000)
  const history = [msg('r_1', 'one', 65000, 'user'), msg('rc_1', 'first', 65000),
    msg('r_2', 'two', 65000, 'user'), msg('rc_2', 'second', 65000)]
  const refresh = (local: ChatMessage[], rows = history, before = local) =>
    mergeHydratedMessages(local, rows, before, { geminiWeb: true })

  it('keeps a just-sent second answer at the end on repeated polls with synthetic times', () => {
    let state = [...history.slice(0, 2), q2, a2]
    for (const offset of [0, 30000, 60000]) {
      state = refresh(state, history.map(m => ({ ...m, createdAt: m.createdAt + offset })))
      expect(state.map(m => m.id)).toEqual(['r_1', a1.id, 'r_2', a2.id])
    }
  })

  it('repairs both spellings in a pre-existing duplicate cache in one pass', () => {
    const result = refresh([a1, a2, ...history], history.map(m => ({ ...m, createdAt: 96000 })))
    expect(result.map(m => m.id)).toEqual(['r_1', a1.id, 'r_2', a2.id])
  })

  it('preserves question/answer order when only the answers have timestamps', () => {
    const rows = [history[0]!, { ...history[1]!, createdAt: 3000 }, history[2]!, { ...history[3]!, createdAt: 39000 }]
    expect(refresh([], rows).map(m => m.text)).toEqual(['one', 'first', 'two', 'second'])
  })

  it('retains a newer live turn behind a stale poll, even with identical text', () => {
    const prior = [history[0]!, a1]
    const result = refresh([...prior, { ...q2, text: 'one' }, { ...a2, text: 'first' }], history.slice(0, 2), prior)
    expect(result.map(m => m.id)).toEqual(['r_1', a1.id, q2.id, a2.id])
  })

  it('matches long-delayed user echoes by the adjacent candidate and keeps distinct repeated prompts', () => {
    const rows = history.map(m => ({ ...m, text: m.role === 'user' ? 'one' : 'first', createdAt: 300000 }))
    expect(refresh([q1, a1, { ...q2, text: 'one' }, { ...a2, text: 'first' }], rows).map(m => m.id))
      .toEqual(['r_1', a1.id, 'r_2', a2.id])
  })

  it('preserves a live update during a request and leaves other platforms untouched', () => {
    const longer = { ...a2, text: 'second in progress' }
    const result = refresh([q1, a1, q2, longer], history, [q1, a1, q2])
    expect(result.map(m => m.text)).toEqual(['one', 'first', 'two', longer.text])
    expect(mergeHydratedMessages([], history).map(m => m.id)).toEqual(['r_1', 'rc_1', 'r_2', 'rc_2'])
  })

  it('keeps different candidate IDs separate even for identical live and historical answers', () => {
    const result = refresh([q2, { ...a2, text: 'first' }], history.slice(0, 2), [])
    expect(result.map(m => m.id)).toEqual(['r_1', a1.id, q2.id, a2.id])
  })

  it('keeps a local answer while the matching remote question is still pending', () => {
    const result = refresh([q1, a1, q2, { ...a2, createdAt: 64500 }], history.slice(0, 3))
    expect(result.map(m => m.id)).toEqual(['r_1', a1.id, 'r_2', a2.id])
  })

  it('collapses only an adjacent, answered Gemini Web echo in the view without changing pending state', () => {
    const pending: ChatMessage = { ...q2, sessionId: 'c_a', delivery: 'no-reply', deliveryUnconfirmed: true }
    const echo = { ...history[2]!, sessionId: 'c_a' }
    const answer = { ...a2, sessionId: 'c_a' }
    const original = [pending, echo, answer]
    expect(visibleGeminiWebMessages(original)).toEqual([echo, answer])
    expect(original).toHaveLength(3)
    expect(pending.deliveryUnconfirmed).toBe(true)
    for (const list of [
      [pending, echo], [echo, answer, pending], [pending, pending, echo, answer],
      [pending, { ...echo, accountId: 'other' }, answer],
      [pending, echo, { ...answer, sessionId: 'c_b' }],
      [pending, { ...echo, text: 'different' }, answer],
      [{ ...pending, replyQuote: 'quote' }, echo, answer],
      [pending, echo, { ...answer, text: '' }]
    ]) expect(visibleGeminiWebMessages(list)).toEqual(list)
  })

  it('preserves unconfirmed no-reply prompts, avoids text/time swallow, keeps them at tail, and isolates sessions', () => {
    const unconfirmed: ChatMessage = {
      ...msg('msg_u2', 'same prompt', 35000, 'user'),
      delivery: 'no-reply',
      error: '送达未确认，请先检查历史记录后再决定是否重发',
      sessionId: 'c_sess_a'
    }
    const q1Same = { ...history[0]!, text: 'same prompt', createdAt: 34000, sessionId: 'c_sess_a' }
    const a1Same = { ...history[1]!, createdAt: 34500, sessionId: 'c_sess_a' }
    const q3 = { ...history[2]!, id: 'r_3', text: 'three', createdAt: 40000, sessionId: 'c_sess_a' }
    const a3 = { ...history[3]!, id: 'rc_3', text: 'third', createdAt: 41000, sessionId: 'c_sess_a' }

    // Middle unconfirmed prompt must NOT be swallowed or cleared by an older same-text prompt within 120s.
    const keptMid = mergeHydratedMessages(
      [q1Same, a1Same, unconfirmed, { ...q3, id: 'msg_3' }, { ...a3, id: 'geminiweb_rc_3' }],
      [q1Same, a1Same, q3, a3],
      undefined,
      { geminiWeb: true, geminiWebSessionId: 'c_sess_a' }
    )
    const foundMid = keptMid.find((m) => m.id === 'msg_u2')
    expect(foundMid).toMatchObject({ delivery: 'no-reply', error: unconfirmed.error })
    expect(keptMid.map((m) => m.id)).toEqual(['r_1', 'geminiweb_rc_1', 'msg_u2', 'r_3', 'geminiweb_rc_3'])

    // Unanchored unconfirmed prompt must stay at the tail behind older remote history, not jump to the front.
    const keptTail = mergeHydratedMessages(
      [unconfirmed],
      [q1Same, a1Same],
      [],
      { geminiWeb: true, geminiWebSessionId: 'c_sess_a' }
    )
    expect(keptTail.map((m) => m.id)).toEqual(['r_1', 'geminiweb_rc_1', 'msg_u2'])

    // Unconfirmed prompt from session A must NOT leak into session B.
    const isolated = mergeHydratedMessages(
      [unconfirmed],
      [{ ...q1Same, sessionId: 'c_sess_b' }, { ...a1Same, sessionId: 'c_sess_b' }],
      [],
      { geminiWeb: true, geminiWebSessionId: 'c_sess_b' }
    )
    expect(isolated.some((m) => m.id === 'msg_u2')).toBe(false)
  })

  it('deduplicates queued outbox_* user prompts against server echoes across both Gemini Web and fallback matching', () => {
    const queuedPrompt = msg('outbox_out_2', '测试一下', 35000, 'user')
    const lateRows = [
      history[0]!,
      history[1]!,
      { ...history[2]!, text: '测试一下', createdAt: 300000 },
      history[3]!
    ]
    // Gemini Web answer-anchored match (even with synthetic timestamp >120s later)
    expect(refresh([q1, a1, queuedPrompt, a2], lateRows).map((m) => m.id))
      .toEqual(['r_1', a1.id, 'r_2', a2.id])

    // Self-heal an already-duplicated [outbox_*, r_*, geminiweb_rc_*] view on next refresh
    expect(refresh([q1, a1, queuedPrompt, lateRows[2]!, a2], lateRows).map((m) => m.id))
      .toEqual(['r_1', a1.id, 'r_2', a2.id])

    // Unconfirmed outbox_* prompt must still be preserved at tail without swallowing
    const unconfirmedOutbox: ChatMessage = { ...queuedPrompt, delivery: 'no-reply', deliveryUnconfirmed: true }
    const sameTextRow = { ...history[2]!, text: '测试一下', createdAt: 36000 }
    expect(refresh([unconfirmedOutbox, sameTextRow, a2], [sameTextRow, history[3]!]).map((m) => m.id))
      .toEqual(['r_2', a2.id, 'outbox_out_2'])

    // Non-Gemini platforms (timestamp fallback matching)
    const fallbackRemote = msg('remote_q1', '测试一下', 36000, 'user')
    expect(mergeHydratedMessages([queuedPrompt], [fallbackRemote]).map((m) => m.id))
      .toEqual(['remote_q1'])
  })
})

describe('geminiWebHistory FollowUp widgets (#342)', () => {
  it('preserves draft-insert follow-up widgets and still parses leftover FollowUp tags', () => {
    const fromProtocol = geminiWebHistory(
      {
        messages: [
          {
            id: 'rc_fu_1',
            role: 'assistant',
            text: 'OK',
            createdAt: 1_700_000_000_000,
            richWidgets: [
              {
                kind: 'gemini_web_follow_ups',
                widgetId: 'geminiweb_followup_rc_fu_1',
                items: [{ label: '需要继续吗？', query: '请继续。' }]
              }
            ]
          }
        ]
      },
      'bot_gw',
      'acc_gw'
    )
    const fromRawTags = geminiWebHistory(
      {
        messages: [
          {
            id: 'rc_fu_2',
            role: 'assistant',
            text: 'OK\n<FollowUp label="需要继续吗？" query="请继续。"/>',
            createdAt: 1_700_000_000_000
          }
        ]
      },
      'bot_gw',
      'acc_gw'
    )
    expect(fromProtocol).toHaveLength(1)
    expect(fromProtocol![0]!.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'geminiweb_followup_rc_fu_1',
        items: [{ label: '需要继续吗？', query: '请继续。' }]
      }
    ])
    expect(fromRawTags![0]!.text).toBe('OK')
    expect(fromRawTags![0]!.richWidgets).toEqual([
      {
        kind: 'gemini_web_follow_ups',
        widgetId: 'rc_fu_2_followups',
        items: [{ label: '需要继续吗？', query: '请继续。' }]
      }
    ])

    const html = renderToStaticMarkup(
      createElement(MessageBubble, {
        message: fromProtocol![0]!,
        isFirstInRun: true,
        isLastInRun: true,
        onRetry: vi.fn()
      })
    )
    expect(html).toContain('OK')
    expect(html).toContain('需要继续吗？')
    expect(html).not.toContain('Send')
    expect(html).not.toContain('&lt;FollowUp')
    expect(html).not.toContain('<FollowUp')
  })
})
