import { shallow } from 'zustand/shallow'
import type { IncomingMessage } from '@adapters/types'
import { splitGeminiWebFollowUps, withGeminiWebFollowUpsWidget } from '@shared/geminiWebMarkup'
import type { MuseHistoryMessageView } from '@shared/ipc'
import { canonicalMediaPath, isSameMediaPart, preferredMediaPath } from '@shared/mediaIdentity'
import { orcaHistoryHash } from '@shared/orcaHistory'
import { PROJECT_BRIEF_OPEN, stripProjectBrief } from '@shared/projects'
import { asArray, asObj, str, trimStr } from '@shared/parse'
import type { Bot, ChatMediaPart, ChatMessage, ChatRichWidget } from '@/types'
import { SEND_STILL_PENDING_TEXT } from './delivery'

type HarkHistoryRow = Pick<ChatMessage, 'id' | 'media' | 'richWidgets'> & {
  role: string
  content?: string | null
  thought?: string | null
  narration?: string | null
  createdAt?: string | number | null
  toolCalls?: Array<{ dispatchId: string; name: string; status: string; url?: string }>
}

export function harkHistory(data: unknown, botId: string, accountId: string): ChatMessage[] {
  const messages = asObj(data)?.messages as readonly HarkHistoryRow[] | null | undefined
  return (messages ?? [])
    .filter((m) =>
      (m.content && m.content.trim()) || m.toolCalls?.length || m.narration || m.thought ||
      (m.media && m.media.length > 0) || (m.richWidgets && m.richWidgets.length > 0)
    )
    .map((m) => {
      const isUser = /^user$/i.test(m.role)
      const createdAt = typeof m.createdAt === 'number'
        ? m.createdAt
        : typeof m.createdAt === 'string' ? Date.parse(m.createdAt) || Date.now() : Date.now()
      const tools: ChatMessage['tools'] = m.toolCalls && m.toolCalls.length > 0
        ? m.toolCalls.map((tc) => ({
            id: tc.dispatchId,
            name: tc.name,
            status: tc.status === 'running' ? 'running' : tc.status === 'failed' ? 'errored' : 'completed',
            summary: tc.url || m.narration || undefined
          }))
        : m.narration || m.thought
          ? [{
              id: `hark_thought_${m.id}`,
              name: m.narration ? 'Agent Activity' : 'Thinking',
              status: 'completed',
              summary: (m.narration || m.thought || '').slice(0, 140)
            }]
          : undefined
      return {
        id: isUser ? `hark_u_${m.id}` : `hark_${m.id}`,
        botId,
        accountId,
        role: isUser ? 'user' : 'bot',
        text: m.content?.trim() || '',
        createdAt,
        delivery: isUser ? 'sent' : undefined,
        richWidgets: m.richWidgets,
        tools,
        ...(m.media && m.media.length > 0 ? { media: m.media } : {})
      }
    })
}

export function museHistory(rows: readonly MuseHistoryMessageView[], botId: string, accountId: string): ChatMessage[] {
  return rows.map((row) => ({
    id: row.id,
    botId,
    accountId,
    role: row.role,
    text: row.text,
    createdAt: row.createdAt,
    delivery: row.role === 'user' ? 'sent' : undefined,
    widgets: row.widgets,
    richWidgets: row.richWidgets,
    tools: row.tools,
    media: row.media
  }))
}

type AssistantHistoryRow = Pick<ChatMessage, 'id' | 'text' | 'createdAt' | 'tools' | 'media' | 'richWidgets'> & {
  role: 'user' | 'assistant'
}

function assistantHistory(
  rows: readonly AssistantHistoryRow[],
  botId: string,
  accountId: string,
  includeMedia: boolean,
  includeWidgets = false
): ChatMessage[] {
  return rows.map((row) => ({
    id: row.id,
    botId,
    accountId,
    role: row.role === 'user' ? 'user' : 'bot',
    text: row.text,
    createdAt: row.createdAt,
    delivery: row.role === 'user' ? 'sent' : undefined,
    ...(row.tools?.length ? { tools: row.tools } : {}),
    ...(includeMedia && row.media?.length ? { media: row.media } : {}),
    ...(includeWidgets && row.richWidgets?.length ? { richWidgets: row.richWidgets } : {})
  }))
}

export function hermesHistory(data: unknown, botId: string, accountId: string): ChatMessage[] | undefined {
  if (Array.isArray(data)) return assistantHistory(data as AssistantHistoryRow[], botId, accountId, true)
}

export function dsBotHistory(
  data: unknown,
  botId: string,
  accountId: string,
  agentId?: string
): ChatMessage[] | undefined {
  if (!Array.isArray(data)) return undefined
  const out: ChatMessage[] = []
  for (const item of data) {
    const row = asObj(item)
    if (!row) continue
    const id = typeof row.id === 'string' && row.id ? row.id : ''
    const role = row.role === 'user' ? 'user' : 'bot'
    const senderName = typeof row.senderName === 'string' && row.senderName.trim() ? row.senderName.trim() : ''
    const rawText = typeof row.text === 'string' ? row.text : ''
    const text =
      role === 'bot' && senderName && agentId?.startsWith('room:')
        ? `**${senderName}**：${rawText}`
        : rawText
    if (!id || (!text.trim() && !Array.isArray(row.media) && !Array.isArray(row.tools))) continue
    out.push({
      id,
      botId,
      accountId,
      ...(agentId ? { agentId } : {}),
      role,
      text,
      createdAt: typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : Date.now(),
      delivery: role === 'user' ? 'sent' : undefined,
      ...(Array.isArray(row.tools) && row.tools.length > 0 ? { tools: row.tools as ChatMessage['tools'] } : {}),
      ...(Array.isArray(row.media) && row.media.length > 0 ? { media: row.media as ChatMessage['media'] } : {})
    })
  }
  return out
}

/**
 * Orca Home-chat history from main's `getHistory` op:
 * `{ sessionId, messages: [{ id, role: 'user' | 'assistant', text, createdAt? }] }`.
 * Verified CLI entries carry no timestamps, so missing ones are synthesized
 * to preserve transcript order (latest ≈ now, 1s apart, anchored around any
 * real timestamps present). The store preserves previously hydrated
 * timestamps by id, so these only seed first sightings.
 */
export function orcaHistory(
  data: unknown,
  botId: string,
  accountId: string
): ChatMessage[] | undefined {
  const rows = Array.isArray(data) ? data : asObj(data)?.messages
  if (!Array.isArray(rows)) return undefined
  const parsed: Array<{ id: string; role: 'user' | 'bot'; text: string; createdAt?: number }> = []
  for (const item of rows) {
    const row = asObj(item)
    if (!row) continue
    const id = typeof row.id === 'string' && row.id ? row.id : ''
    const text = typeof row.text === 'string' ? row.text : ''
    if (!id || !text.trim()) continue
    if (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'bot') continue
    parsed.push({
      id,
      role: row.role === 'user' ? 'user' : 'bot',
      text,
      createdAt:
        typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) && row.createdAt > 0
          ? row.createdAt
          : undefined
    })
  }
  const now = Date.now()
  const firstKnown = parsed.findIndex((m) => m.createdAt !== undefined)
  let prev = firstKnown >= 0 ? parsed[firstKnown]!.createdAt! : 0
  return parsed.map((m, idx) => {
    let createdAt = m.createdAt
    if (createdAt === undefined) {
      if (firstKnown === -1) {
        createdAt = now - (parsed.length - 1 - idx) * 1000
      } else if (idx < firstKnown) {
        createdAt = prev - (firstKnown - idx) * 1000
      } else {
        // After the first known timestamp: step forward from the previous
        // row (real or synthesized), never past now for the trailing edge.
        prev = Math.min(prev + 1000, now)
        createdAt = prev
      }
    } else if (idx >= firstKnown) {
      prev = createdAt
    }
    return {
      id: m.id,
      botId,
      accountId,
      role: m.role,
      text: m.text,
      createdAt,
      delivery: m.role === 'user' ? ('sent' as const) : undefined
    }
  })
}

function matchesHydratedOrcaMessage(
  prev: ChatMessage,
  item: ChatMessage,
  sessionId: string | undefined,
  hashes: Array<string | undefined> | undefined,
  hydIdx: number
): boolean {
  if (prev.role !== item.role || prev.text !== item.text) return false
  if (prev.id.startsWith('orca_h_')) {
    if (!sessionId) return prev.id === item.id
    let hash = hashes![hydIdx]
    if (hash === undefined) {
      hash = orcaHistoryHash(sessionId, item.role === 'user' ? 'user' : 'assistant', item.text)
      hashes![hydIdx] = hash
    }
    return prev.id.startsWith(`orca_h_${hash}_`)
  }
  return prev.id === item.id
}

/**
 * Reconcile provisional window-local Orca history ids against previously
 * hydrated messages.
 *
 * `orca agent read --limit 100` returns the newest entries only, so main's
 * occurrence counter starts at 0 for each `(role, text)` inside that window.
 * When an older identical message (e.g. "ok") slides off the front, the newer
 * one would otherwise be renumbered `_1 -> _0` and collide with the older
 * stored message. Because the transcript is append-only, the previously seen
 * part of `hydrated` is always a suffix of `prev`; aligning that suffix keeps
 * existing ids/timestamps intact and assigns monotonically increasing
 * occurrence numbers only to genuinely new tail entries.
 */
export function reconcileOrcaHistory(
  hydrated: ChatMessage[],
  existing: ChatMessage[],
  accountId: string,
  sessionId?: string
): ChatMessage[] {
  if (hydrated.length === 0) return hydrated
  const prev = existing.filter((m) => m.accountId === accountId && m.id.startsWith('orca_'))
  const hashes = sessionId ? new Array<string | undefined>(hydrated.length) : undefined

  let overlap = 0
  const maxOverlap = Math.min(hydrated.length, prev.length)
  if (maxOverlap > 0) {
    const first = hydrated[0]!
    // Ascending j tests the largest suffix overlap first, so the common
    // append-only window aligns and finishes in a single linear pass instead
    // of re-scanning prefixes for every k = 1..maxOverlap.
    for (let j = prev.length - maxOverlap; j < prev.length; j++) {
      const candidate = prev[j]!
      if (candidate.role !== first.role || candidate.text !== first.text) continue
      if (!matchesHydratedOrcaMessage(candidate, first, sessionId, hashes, 0)) continue
      const k = prev.length - j
      let matched = true
      for (let i = 1; i < k; i++) {
        if (!matchesHydratedOrcaMessage(prev[j + i]!, hydrated[i]!, sessionId, hashes, i)) {
          matched = false
          break
        }
      }
      if (matched) {
        overlap = k
        break
      }
    }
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
      let hash = hashes![idx]
      if (hash === undefined) {
        hash = orcaHistoryHash(sessionId, item.role === 'user' ? 'user' : 'assistant', item.text)
        hashes![idx] = hash
      }
      id = `orca_h_${hash}_${occurrenceFor(hash)}`
    }
    const createdAt = Math.max(item.createdAt, (prevCreatedAt ?? 0) + 1)
    prevCreatedAt = createdAt
    return { ...item, id, createdAt }
  })
}

export function antigravityHistory(data: unknown, botId: string, accountId: string): ChatMessage[] | undefined {
  const rows = asObj(data)?.messages
  if (Array.isArray(rows)) return assistantHistory(rows as AssistantHistoryRow[], botId, accountId, false)
}

export function geminiWebHistory(data: unknown, botId: string, accountId: string, sessionId?: string): ChatMessage[] | undefined {
  const objData = asObj(data)
  const rows = objData?.messages
  if (!Array.isArray(rows)) return undefined
  const resolvedSessionId = sessionId || (typeof objData?.conversationId === 'string' ? objData.conversationId : undefined)
  const valid = rows
    .filter((row): row is AssistantHistoryRow => {
      const obj = asObj(row)
      return Boolean(obj && typeof obj.id === 'string' && (obj.role === 'user' || obj.role === 'assistant'))
    })
    .map((row) => {
      if (row.role !== 'assistant' || typeof row.text !== 'string') return row
      const parsed = splitGeminiWebFollowUps(row.text, 'final')
      if (parsed.followUps.length === 0) return row
      return {
        ...row,
        text: parsed.text,
        richWidgets: withGeminiWebFollowUpsWidget(`${row.id}_followups`, row.richWidgets, parsed.followUps) as ChatRichWidget[] | undefined
      }
    })
  const normalized = assistantHistory(valid, botId, accountId, true, true)
  return resolvedSessionId ? normalized.map((m) => ({ ...m, sessionId: resolvedSessionId })) : normalized
}

export function grokHistory(data: unknown, botId: string, accountId: string, agentId: string): ChatMessage[] | undefined {
  // Prefer main's pre-decoded, chronological rows with presigned media URLs.
  const rows = asObj(data)?.hydrated
  if (!Array.isArray(rows)) return
  return (rows as Record<string, unknown>[]).map((row, idx) => ({
    id: str(row.id ?? `grok_h_${idx}`),
    botId,
    accountId,
    agentId,
    role: row.role === 'user' ? 'user' : 'bot',
    text: str(row.text),
    createdAt: Number(row.createdAt ?? Date.now()) || Date.now(),
    delivery: row.role === 'user' ? 'sent' : undefined,
    ...(Array.isArray(row.widgets) ? { widgets: row.widgets as ChatMessage['widgets'] } : {}),
    ...(Array.isArray(row.richWidgets) ? { richWidgets: row.richWidgets as ChatMessage['richWidgets'] } : {}),
    ...(Array.isArray(row.media) ? { media: row.media as ChatMessage['media'] } : {}),
    ...(Array.isArray(row.tools) ? { tools: row.tools as ChatMessage['tools'] } : {})
  }))
}

function normalizeDotMsgId(rawId: string, role: ChatMessage['role']): string {
  const clean = rawId.replace(/^(dot_u_|dot_)+/, '')
  return role === 'user' ? `dot_u_${clean}` : `dot_${clean}`
}

type DotHistoryRow = Pick<ChatMessage, 'id' | 'role' | 'text' | 'media'> & { createdAtMs: number }

export function dotHistory(data: unknown, botId: string, accountId: string): ChatMessage[] {
  return (asArray(data) as DotHistoryRow[])
    .filter((row) => (row.text && row.text.trim()) || (row.media && row.media.length > 0))
    .map((row) => ({
      id: normalizeDotMsgId(row.id, row.role),
      botId,
      accountId,
      role: row.role,
      text: (row.text || '').trim(),
      createdAt: row.createdAtMs || Date.now(),
      delivery: row.role === 'user' ? 'sent' : undefined,
      ...(row.media && row.media.length > 0 ? { media: dedupeMediaParts(row.media) } : {})
    }))
}

export function cueHistory(data: unknown, botId: string, accountId: string, agentId?: string): ChatMessage[] {
  const messages: ChatMessage[] = []
  for (const item of asArray(data)) {
    const row = asObj(item)
    if (!row) continue
    const id = typeof row.id === 'string' ? row.id : ''
    const text = trimStr(row.text)
    const role = row.role
    const createdAt = typeof row.createdAtMs === 'number' ? row.createdAtMs : Date.now()
    const rawTools = Array.isArray(row.tools) ? (row.tools as ChatMessage['tools']) : undefined
    const rawMedia = Array.isArray(row.media) ? (row.media as ChatMessage['media']) : undefined
    const tools = rawTools && rawTools.length > 0 ? rawTools : undefined
    const media = rawMedia && rawMedia.length > 0 ? rawMedia : undefined
    if (!id || (!text && !media) || (role !== 'user' && role !== 'bot')) continue
    messages.push({
      id,
      botId,
      accountId,
      ...(agentId ? { agentId } : {}),
      role,
      text,
      createdAt,
      ...(role === 'user' ? { delivery: 'sent' as const } : {}),
      ...(tools ? { tools } : {}),
      ...(media ? { media } : {})
    })
  }
  return messages
}

function mergeMediaPart(cur: ChatMediaPart, part: ChatMediaPart): ChatMediaPart {
  const kind = cur.kind === 'image' || part.kind === 'image' ? 'image' : cur.kind
  const path = preferredMediaPath(cur.path, part.path || cur.path)
  const name = cur.name || part.name
  const mimeType = cur.mimeType || part.mimeType
  const imageId = cur.imageId || part.imageId
  if (
    kind === cur.kind &&
    path === cur.path &&
    name === cur.name &&
    mimeType === cur.mimeType &&
    imageId === cur.imageId
  ) {
    return cur
  }
  return { ...cur, kind, path, name, mimeType, imageId }
}

function mediaIndexLookup(byId: Map<string, number>, byPath: Map<string, number>, part: ChatMediaPart) {
  const pathKey = part.path ? canonicalMediaPath(part.path) : ''
  const idx = (part.imageId ? byId.get(part.imageId) : undefined) ?? (pathKey ? byPath.get(pathKey) : undefined)
  return { pathKey, idx }
}

function dedupeMediaParts(parts: ChatMediaPart[]): ChatMediaPart[] {
  const byId = new Map<string, number>()
  const byPath = new Map<string, number>()
  let out: ChatMediaPart[] | undefined
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    const { pathKey, idx } = mediaIndexLookup(byId, byPath, part)
    if (idx === undefined) {
      const nextIdx = out ? out.length : i
      if (part.imageId) byId.set(part.imageId, nextIdx)
      if (pathKey) byPath.set(pathKey, nextIdx)
      out?.push(part)
      continue
    }
    if (!out) out = parts.slice(0, i)
    const merged = mergeMediaPart(out[idx]!, part)
    out[idx] = merged
    if (merged.imageId) byId.set(merged.imageId, idx)
    if (pathKey) byPath.set(pathKey, idx)
  }
  return out ?? parts
}

/** Merge by stable media identity, refreshing rotated signed URLs in place while keeping card order. */
function prevMediaMerge(
  prev: ChatMediaPart[] | undefined,
  incoming: ChatMediaPart[] | undefined
): ChatMediaPart[] | undefined {
  if (!incoming?.length) return prev
  if (!prev?.length) return dedupeMediaParts(incoming)
  const base = dedupeMediaParts(prev)
  const out = [...base]
  const byId = new Map<string, number>()
  const byPath = new Map<string, number>()
  for (let i = 0; i < out.length; i += 1) {
    const part = out[i]!
    if (part.imageId) byId.set(part.imageId, i)
    if (part.path) byPath.set(canonicalMediaPath(part.path), i)
  }
  let changed = base !== prev
  for (const part of incoming) {
    const { pathKey, idx } = mediaIndexLookup(byId, byPath, part)
    if (idx === undefined) {
      if (part.imageId) byId.set(part.imageId, out.length)
      if (pathKey) byPath.set(pathKey, out.length)
      out.push(part)
      changed = true
    } else {
      const cur = out[idx]!
      const merged = mergeMediaPart(cur, part)
      if (merged.imageId) byId.set(merged.imageId, idx)
      if (pathKey) byPath.set(pathKey, idx)
      if (merged !== cur) {
        out[idx] = merged
        changed = true
      }
    }
  }
  return changed ? out : prev
}

function isOmittedPlaceholderText(text: string): boolean {
  return text.startsWith('[消息内容较大') || text.startsWith('[Message body omitted')
}

function hasFollowUpsWidget(widgets: unknown[] | undefined): boolean {
  return Boolean(widgets?.some((w) => typeof w === 'object' && w !== null && (w as { kind?: string }).kind === 'gemini_web_follow_ups'))
}

export function mergeIncomingReply(
  prev: ChatMessage | undefined,
  incoming: IncomingMessage,
  bot: Pick<Bot, 'id' | 'selectedAgentId'>,
  authoritative: boolean
): ChatMessage {
  const incomingText = incoming.text && !isOmittedPlaceholderText(incoming.text) ? incoming.text : ''
  const cleanedFollowUpUpdate = Boolean(
    hasFollowUpsWidget(incoming.richWidgets) &&
    prev?.text &&
    /<(?:FollowUp|ElicitationsGroup|Elicitation)\b/.test(prev.text)
  )
  const stalePrefix = !cleanedFollowUpUpdate && Boolean(
    prev?.text && incomingText && !isOmittedPlaceholderText(prev.text) &&
    prev.text.length > incomingText.length && prev.text.startsWith(incomingText)
  )
  const text = authoritative || cleanedFollowUpUpdate
    ? incoming.text
    : incomingText && !stalePrefix
      ? incoming.text
      : prev?.text ?? ''
  const message: ChatMessage = {
    id: incoming.id,
    botId: bot.id,
    accountId: incoming.accountId,
    ...(bot.selectedAgentId ? { agentId: bot.selectedAgentId } : {}),
    role: 'bot',
    text,
    createdAt: prev?.createdAt ?? incoming.createdAt,
    widgets: incoming.widgets?.length ? incoming.widgets : prev?.widgets,
    tools: incoming.tools?.length ? incoming.tools : prev?.tools,
    media: prevMediaMerge(prev?.media, incoming.media),
    richWidgets: incoming.richWidgets?.length ? incoming.richWidgets : prev?.richWidgets
  }
  return message
}

export function sameChatMessage(previous: ChatMessage, message: ChatMessage): boolean {
  return shallow(previous, message)
}

type ReplyDelta = Pick<ChatMessage, 'text' | 'widgets' | 'tools' | 'media' | 'richWidgets'>

/** Live bubbles accept appends, rewrites, and placeholder replacement; finalized ones stay frozen. */
export function acceptStreamingDeltaText(prev: string, next: string, finalized: boolean): boolean {
  if (!next || next === prev) return false
  if (isOmittedPlaceholderText(prev) && !isOmittedPlaceholderText(next)) return true
  if (finalized) return false
  if (next.startsWith(prev)) return true
  // A shorter snapshot that is only a prefix is reconnect noise, not a rewrite.
  if (prev.startsWith(next)) return false
  return true
}

export function mergeReplyDelta(prev: ChatMessage, delta: ReplyDelta, finalized: boolean): ChatMessage {
  // Reconnect can send shorter snapshots. An omitted-body placeholder may be replaced by real text.
  const cleanedFollowUpUpdate = Boolean(
    hasFollowUpsWidget(delta.richWidgets) &&
    prev.text &&
    /<(?:FollowUp|ElicitationsGroup|Elicitation)\b/.test(prev.text)
  )
  const text = cleanedFollowUpUpdate || acceptStreamingDeltaText(prev.text, delta.text, finalized)
    ? delta.text
    : prev.text
  const widgets = delta.widgets?.length ? delta.widgets : prev.widgets
  const tools = delta.tools?.length ? delta.tools : prev.tools
  const media = prevMediaMerge(prev.media, delta.media)
  const richWidgets = delta.richWidgets?.length ? delta.richWidgets : prev.richWidgets
  if (
    text === prev.text && widgets === prev.widgets && tools === prev.tools &&
    media === prev.media && richWidgets === prev.richWidgets
  ) {
    return prev
  }
  return { ...prev, text, widgets, tools, media, richWidgets }
}

/** Display a late answered echo once. Never discard the pending record or infer delivery from text. */
export function visibleGeminiWebMessages(messages: ChatMessage[]): ChatMessage[] {
  if (!messages.some(m => m.deliveryUnconfirmed)) return messages
  const occurrences = new Map<string, number>()
  for (const m of messages) {
    if (m.role === 'user') occurrences.set(m.text, (occurrences.get(m.text) ?? 0) + 1)
  }
  return messages.filter((m, i) => {
    if (!m.deliveryUnconfirmed || m.role !== 'user' || m.delivery !== 'no-reply' ||
        !m.sessionId || !m.text.trim() || occurrences.get(m.text) !== 2 ||
        m.attachments?.length || m.media?.length || m.replyQuote || m.scheduleId) return true
    const echo = messages[i + 1]
    const answer = messages[i + 2]
    return !(echo?.role === 'user' && echo.delivery === 'sent' && echo.id.startsWith('r_') &&
      echo.text === m.text && !echo.media?.length && !echo.attachments?.length &&
      answer?.role === 'bot' && answer.id.startsWith('geminiweb_rc_') && (answer.text.trim() || answer.media?.length) &&
      echo.accountId === m.accountId && answer.accountId === m.accountId &&
      echo.sessionId === m.sessionId && answer.sessionId === m.sessionId &&
      echo.botId === m.botId && answer.botId === m.botId)
  })
}

// Live Gemini replies use geminiweb_rc_*. Keep raw RPC cursors unchanged outside the UI.
function geminiReplyIdentity(m: ChatMessage): ChatMessage {
  return m.role === 'bot' && /^rc_(?!pending$)\S+$/.test(m.id) ? { ...m, id: `geminiweb_${m.id}` } : m
}

export interface HydratedMergeOptions {
  geminiWeb?: boolean
  geminiWebSessionId?: string
  /** Keep one copy of turn media when history attributes it to a different bubble than the live stream (#173). */
  turnMediaDedup?: boolean
}

function dedupeHydratedTurnMedia(
  messages: ChatMessage[],
  hydratedMediaById: ReadonlyMap<string, ChatMediaPart[]>
): ChatMessage[] {
  if (!hydratedMediaById.size) return messages
  let patches: Map<number, ChatMediaPart[] | undefined> | undefined
  let turnStart = 0
  let turnOwners: Array<{ id: string; part: ChatMediaPart }> = []

  const flushTurn = (end: number): void => {
    if (turnOwners.length) {
      for (let i = turnStart; i < end; i += 1) {
        const m = messages[i]!
        if (m.role !== 'bot' || !m.media?.length) continue
        const remaining = m.media.filter((part) =>
          !turnOwners.some((owner) => owner.id !== m.id && isSameMediaPart(owner.part, part))
        )
        if (remaining.length === m.media.length) continue
        ;(patches ??= new Map()).set(i, remaining.length ? remaining : undefined)
      }
    }
    turnOwners = []
    turnStart = end + 1
  }

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!
    if (m.role === 'user') {
      flushTurn(i)
      continue
    }
    const remoteMedia = hydratedMediaById.get(m.id)
    if (remoteMedia) {
      for (const part of remoteMedia) {
        if (!turnOwners.some((owner) => isSameMediaPart(owner.part, part))) {
          turnOwners.push({ id: m.id, part })
        }
      }
    }
  }
  flushTurn(messages.length)

  if (!patches) return messages
  return messages.map((m, i) => (patches!.has(i) ? { ...m, media: patches!.get(i) } : m))
}

/** Client-generated optimistic user message IDs before cloud history echoes their server ID. */
function isLocalOptimisticUserId(id: string): boolean {
  return id.startsWith('msg_') || id.startsWith('opt_') || id.startsWith('outbox_')
}

function museUploadLabel(message: ChatMessage): string | undefined {
  if (message.role !== 'user' || message.text.trim() || !message.attachments?.length ||
      !message.attachments.every(file => file.mimeType.startsWith('image/') && file.name)) return
  return message.attachments.map(file => `[${file.name}]`).join(' ')
}

function museImageLabel(message: ChatMessage): string | undefined {
  if (message.role !== 'user' || !message.id.startsWith('muse_user_') || message.text.trim() ||
      !message.media?.length || !message.media.every(part => part.kind === 'image')) return
  return message.media.map(part => {
    const basename = canonicalMediaPath(part.path).split(/[?#]/)[0]?.split('/').pop()
    return `[${part.name && /\.\w+$/.test(part.name) ? part.name : basename}]`
  }).join(' ')
}

/** Merge history while preserving turns that arrived or changed after the request began. */
export function mergeHydratedMessages(
  existing: ChatMessage[],
  hydrated: ChatMessage[],
  beforeRequest?: ChatMessage[],
  options?: HydratedMergeOptions
): ChatMessage[] {
  if (hydrated.length === 0) return existing
  // A provider may echo the per-turn project brief back as part of the user's text.
  hydrated = hydrated.map((m) => (m.role === 'user' && m.text.includes(PROJECT_BRIEF_OPEN) ? { ...m, text: stripProjectBrief(m.text) } : m))
  const { accountId, agentId } = hydrated[0]!
  // Message identity distinguishes updated turns from the request's original snapshot.
  const baseline = beforeRequest && new Set(beforeRequest)
  const liveIds = new Set<string>()
  const normalizedExisting: ChatMessage[] = []
  const existingById = new Map<string, ChatMessage>()
  for (const m of existing) {
    if (m.accountId !== accountId || (agentId && m.agentId && m.agentId !== agentId)) continue
    if (options?.geminiWeb && options.geminiWebSessionId && m.sessionId && m.sessionId !== options.geminiWebSessionId) continue
    const normalized = options?.geminiWeb ? geminiReplyIdentity(m)
      : m.id.startsWith('dot_dot_') ? { ...m, id: m.id.replace(/^dot_dot_/, 'dot_') } : m
    if (baseline && !baseline.has(m)) liveIds.add(normalized.id)
    normalizedExisting.push(normalized)
    existingById.set(normalized.id, normalized)
  }
  const hydratedById = new Map<string, ChatMessage>()
  for (const row of hydrated) {
    const m = options?.geminiWeb ? geminiReplyIdentity(row) : row
    hydratedById.set(m.id, m)
  }
  const fallbackRows = new Map<string, Map<string, ChatMessage[]>>()
  const findFallbackRows = (message: ChatMessage): ChatMessage[] | undefined =>
    fallbackRows.get(message.role)?.get(message.text.trim())
  let earliestHydratedTs = Infinity
  let latestHydratedTs = -Infinity
  const fallbackBotRows: ChatMessage[] = []
  for (const message of hydratedById.values()) {
    earliestHydratedTs = Math.min(earliestHydratedTs, message.createdAt)
    latestHydratedTs = Math.max(latestHydratedTs, message.createdAt)
    if (existingById.has(message.id)) continue
    const trimmed = message.text.trim() || museImageLabel(message)
    if (!trimmed) continue
    if (message.role === 'bot') fallbackBotRows.push(message)
    let byText = fallbackRows.get(message.role)
    if (!byText) {
      byText = new Map()
      fallbackRows.set(message.role, byText)
    }
    const matches = byText.get(trimmed)
    if (matches) matches.push(message)
    else byText.set(trimmed, [message])
  }
  const keptLocal: ChatMessage[] = []
  let keptLocalOrdered = true
  let prevKeptTs = -Infinity
  const localByHistoryId = new Map<string, ChatMessage>()
  const historyIdByLocal = new Map<ChatMessage, string>()
  const precedingRemoteUser = new Map<string, ChatMessage | undefined>()
  const remoteTurnsWithBot = new Set<string>()
  let currentRemoteUser: ChatMessage | undefined
  for (const remote of hydratedById.values()) {
    if (remote.role === 'user') currentRemoteUser = remote
    else {
      precedingRemoteUser.set(remote.id, currentRemoteUser)
      if (remote.role === 'bot' && currentRemoteUser) remoteTurnsWithBot.add(currentRemoteUser.id)
    }
  }
  const precedingLocalUser = new Map<ChatMessage, ChatMessage | undefined>()
  let currentLocalUser: ChatMessage | undefined
  for (const localMsg of normalizedExisting) {
    if (localMsg.role === 'user') currentLocalUser = localMsg
    else precedingLocalUser.set(localMsg, currentLocalUser)
  }
  // A synthetic history timestamp may be minutes after the send. Pair a local prompt
  // with its server echo by the confirmed answer, even for repeated prompts.
  if (options?.geminiWeb) {
    for (const [answer, prompt] of precedingLocalUser) {
      if (!prompt || !answer.id.startsWith('geminiweb_rc_') || !isLocalOptimisticUserId(prompt.id) ||
          prompt.deliveryUnconfirmed || prompt.delivery === 'failed' || hydratedById.has(prompt.id) || historyIdByLocal.has(prompt)) continue
      const remote = precedingRemoteUser.get(answer.id)
      if (!remote || existingById.has(remote.id) || localByHistoryId.has(remote.id) ||
          remote.text.trim() !== prompt.text.trim()) continue
      localByHistoryId.set(remote.id, prompt)
      historyIdByLocal.set(prompt, remote.id)
    }
    // Self-heal already-persisted [localPrompt(sent), remoteEcho(answered)] duplicates
    // left behind before outbox_* IDs were recognized during history merges.
    for (let i = 0; i < normalizedExisting.length - 1; i++) {
      const prompt = normalizedExisting[i]!
      const next = normalizedExisting[i + 1]!
      if (prompt.role !== 'user' || !isLocalOptimisticUserId(prompt.id) ||
          prompt.deliveryUnconfirmed || prompt.delivery !== 'sent' || prompt.replyQuote ||
          hydratedById.has(prompt.id) || historyIdByLocal.has(prompt)) continue
      if (next.role !== 'user' || !hydratedById.has(next.id) ||
          !remoteTurnsWithBot.has(next.id) || localByHistoryId.has(next.id) ||
          !prompt.text.trim() || next.text.trim() !== prompt.text.trim()) continue
      localByHistoryId.set(next.id, prompt)
      historyIdByLocal.set(prompt, next.id)
    }
  }
  for (const localMsg of normalizedExisting) {
    if (hydratedById.has(localMsg.id) || historyIdByLocal.has(localMsg)) continue
    const live = liveIds.has(localMsg.id)
    const label = museUploadLabel(localMsg)
    if (label && localMsg.delivery !== 'failed' && isLocalOptimisticUserId(localMsg.id)) {
      const candidates = fallbackRows.get('user')?.get(label)?.filter(remote =>
        remote.id.startsWith('muse_user_') && !localByHistoryId.has(remote.id) &&
        Math.abs(remote.createdAt - localMsg.createdAt) < 120_000).sort((a, b) =>
          Math.abs(a.createdAt - localMsg.createdAt) - Math.abs(b.createdAt - localMsg.createdAt))
      if (candidates?.length) {
        localByHistoryId.set(candidates[0]!.id, localMsg)
        historyIdByLocal.set(localMsg, candidates[0]!.id)
        continue
      }
    }
    const geminiCandidate = options?.geminiWeb && localMsg.role === 'bot' && localMsg.id.startsWith('geminiweb_rc_')
    const geminiUnconfirmed = Boolean(options?.geminiWeb && localMsg.role === 'user' && localMsg.delivery === 'no-reply')
    if (!geminiCandidate && !geminiUnconfirmed &&
      localMsg.text && localMsg.delivery !== 'failed' &&
      (live || (localMsg.role === 'user' && isLocalOptimisticUserId(localMsg.id)))
    ) {
      const candidates = findFallbackRows(localMsg)
      const match = candidates?.find((remote) => remote.text.trim() && !localByHistoryId.has(remote.id) &&
        Math.abs(remote.createdAt - localMsg.createdAt) < 120_000)
      if (match) {
        localByHistoryId.set(match.id, localMsg)
        historyIdByLocal.set(localMsg, match.id)
        continue
      }
    }
    // A truncated fallback bubble ("11", client-generated muse_stream_/mm_in_ ID) whose fuller
    // completion ("11点51…") landed under a server message ID in the SAME user turn must merge
    // into that reply, never across an intervening user prompt (#255).
    const localText = localMsg.role === 'bot' && localMsg.delivery !== 'failed' ? localMsg.text.trim() : ''
    const localTurnUser = precedingLocalUser.get(localMsg)
    const isFallbackBot = localMsg.id.startsWith('muse_stream_') || localMsg.id.startsWith('mm_in_')
    if (localText && localTurnUser && isFallbackBot) {
      const prefixMatches = fallbackBotRows.filter((remote) => {
        if (localByHistoryId.has(remote.id)) return false
        const remoteTurnUser = precedingRemoteUser.get(remote.id)
        if (!remoteTurnUser || (remoteTurnUser.id !== localTurnUser.id &&
            localByHistoryId.get(remoteTurnUser.id) !== localTurnUser)) return false
        if (Math.abs(remote.createdAt - localMsg.createdAt) >= 120_000) return false
        const remoteText = remote.text.trim()
        return remoteText.length > localText.length && remoteText.startsWith(localText)
      })
      if (prefixMatches.length === 1) {
        localByHistoryId.set(prefixMatches[0]!.id, localMsg)
        historyIdByLocal.set(localMsg, prefixMatches[0]!.id)
        continue
      }
    }
    const matchedTurnUserId = localTurnUser
      ? (hydratedById.has(localTurnUser.id) ? localTurnUser.id : historyIdByLocal.get(localTurnUser))
      : undefined
    const missingFallbackTurnReply = Boolean(
      ((isFallbackBot && localText) || geminiCandidate) && matchedTurnUserId && !remoteTurnsWithBot.has(matchedTurnUserId)
    )
    if (
      live ||
      geminiUnconfirmed ||
      missingFallbackTurnReply ||
      localMsg.delivery === 'sending' ||
      localMsg.delivery === 'accepted' ||
      localMsg.delivery === 'failed' ||
      localMsg.delivery === 'superseded' ||
      (localMsg.id.startsWith('orca_') && localMsg.createdAt < earliestHydratedTs) ||
      localMsg.createdAt < earliestHydratedTs - 1000 ||
      localMsg.createdAt > latestHydratedTs + 1000
    ) {
      if (localMsg.createdAt < prevKeptTs) keptLocalOrdered = false
      prevKeptTs = localMsg.createdAt
      keptLocal.push(localMsg)
    }
  }

  const hydratedMediaById = options?.turnMediaDedup ? new Map<string, ChatMediaPart[]>() : undefined
  let hydratedOrdered = true
  let prevMergedTs = -Infinity
  const mergedHydrated = Array.from(hydratedById.values(), (remote) => {
    const local = existingById.get(remote.id) ?? localByHistoryId.get(remote.id)
    if (!local) {
      if (remote.createdAt < prevMergedTs) hydratedOrdered = false
      prevMergedTs = remote.createdAt
      if (remote.media?.length) hydratedMediaById?.set(remote.id, remote.media)
      return remote
    }
    const live = liveIds.has(local.id)
    const delivering = local.delivery === 'sending' || local.delivery === 'accepted' ||
      local.error === SEND_STILL_PENDING_TEXT
    const id = delivering || live ? local.id : remote.id
    const createdAt = live ? local.createdAt : remote.createdAt
    if (createdAt < prevMergedTs) hydratedOrdered = false
    prevMergedTs = createdAt
    if (remote.media?.length) hydratedMediaById?.set(id, remote.media)
    const localText = local.text && !isOmittedPlaceholderText(local.text) ? local.text : ''
    const remoteText = remote.text && !isOmittedPlaceholderText(remote.text) ? remote.text : ''
    const preferRemoteText = Boolean(
      remoteText && (!live || !localText || (remoteText.length > localText.length && remoteText.startsWith(localText)))
    )
    return {
      ...local,
      ...remote,
      id,
      text: remote.id.startsWith('muse_user_') && remote.text === museUploadLabel(local)
        ? '' : preferRemoteText ? remote.text : live && localText ? local.text : remote.text,
      createdAt,
      widgets: live ? local.widgets ?? remote.widgets : remote.widgets ?? local.widgets,
      richWidgets: live ? local.richWidgets ?? remote.richWidgets : remote.richWidgets ?? local.richWidgets,
      tools: live ? local.tools ?? remote.tools : remote.tools ?? local.tools,
      media: prevMediaMerge(local.media, remote.media),
      ...(delivering ? { delivery: local.delivery, error: local.error } : { error: undefined })
    }
  })

  let combined: ChatMessage[]
  if (options?.geminiWeb) {
    // RPC rows already have turn order. Date.now() substitutes for missing timestamps,
    // so sorting individual messages by time can move a live reply above its prompt.
    const kept = new Set(keptLocal)
    const after = new Map<string, ChatMessage[]>()
    let anchor = ''
    for (const local of normalizedExisting) {
      const match = historyIdByLocal.get(local) ?? local.id
      if (hydratedById.has(match)) {
        anchor = match
      } else if (kept.has(local)) {
        const group = after.get(anchor) ?? []
        group.push(local)
        after.set(anchor, group)
      }
    }
    const unanchored = after.get('') ?? []
    const isTail = (m: ChatMessage) =>
      liveIds.has(m.id) ||
      m.delivery === 'sending' ||
      m.delivery === 'accepted' ||
      m.delivery === 'no-reply'
    combined = unanchored.filter(m => !isTail(m))
    for (const [index, id] of Array.from(hydratedById.keys()).entries()) {
      combined.push(mergedHydrated[index]!, ...(after.get(id) ?? []))
    }
    combined.push(...unanchored.filter(isTail))
  } else if (keptLocal.length === 0) {
    if (!hydratedOrdered) mergedHydrated.sort((a, b) => a.createdAt - b.createdAt)
    combined = mergedHydrated
  } else if (
    keptLocalOrdered &&
    hydratedOrdered &&
    (mergedHydrated.length === 0 || keptLocal[keptLocal.length - 1]!.createdAt <= mergedHydrated[0]!.createdAt)
  ) {
    combined = [...keptLocal, ...mergedHydrated]
  } else {
    combined = [...keptLocal, ...mergedHydrated]
    combined.sort((a, b) => a.createdAt - b.createdAt)
  }
  const seen = new Set<string>()
  const deduped = combined.filter((m) => {
    if (seen.has(m.id)) return false
    seen.add(m.id)
    return true
  })
  return hydratedMediaById ? dedupeHydratedTurnMedia(deduped, hydratedMediaById) : deduped
}
