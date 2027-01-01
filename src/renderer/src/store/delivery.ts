import { isSupersededTurnError as isSupersededTransportError } from "@adapters/sendFailure"
import type { PlatformId } from "@adapters/types"
import { FO_SEND_HARD_TIMEOUT_MS } from "@shared/fo"
import type { BotAccount, ChatMessage } from "@/types"

/**
 * Upper bound for one adapter `sendMessage` call. Adapters wait for the reply
 * inside that call (Muse up to ~10 min, Dot 5 min, Grok/Hark 90 s), so this
 * only catches a call that never settles at all.
 */
export const SEND_HARD_TIMEOUT_MS = 12 * 60_000

/**
 * Hard send timeout per platform. Fo's adapter waits up to `ask_fo` (75 s)
 * plus a 15 min polling deadline, so the store must outlast it and let the
 * adapter's own terminal status (reply / no-reply / stopped) win.
 */
export function sendHardTimeoutMs(platformId?: PlatformId): number {
  return platformId === 'fo' ? FO_SEND_HARD_TIMEOUT_MS : SEND_HARD_TIMEOUT_MS
}

export const SEND_TIMEOUT_TEXT = "发送超时，可能已经送达；重试前先确认对方是否收到"
export const SEND_STILL_PENDING_TEXT = "发送超时，可能已经送达；正在等待原发送完成"
export const INTERRUPTED_SEND_TEXT = "应用关闭时还没确认送达，可能已经发出；重试前先确认"
export const INTERRUPTED_REPLY_TEXT = "已送达，但应用关闭时回复还没收完"
export const ACCEPTED_THEN_FAILED_TEXT = "已送达，但等待回复时出错；重发前先确认对方是否已回复"
export const SUPERSEDED_REPLY_TEXT = "已送达，后续新消息已接替等待"
export const SUPERSEDED_SEND_TEXT = "已被后续新消息替代"

const ELECTRON_IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+':\s*(?:[A-Za-z0-9_]*Error:\s*)*/i
const SUPERSEDED_ERROR_RE = /\bmuse turn superseded\b/i
const LEGACY_SUPERSEDED_TEXTS = new Set([
  SUPERSEDED_SEND_TEXT,
  SUPERSEDED_REPLY_TEXT,
  `${ACCEPTED_THEN_FAILED_TEXT}（${SUPERSEDED_SEND_TEXT}）`,
  "Replaced by a newer message.",
  "Delivered. A newer message is now being tracked.",
  "Delivered, but waiting for the reply failed. Check for a reply before sending again. (Replaced by a newer message.)"
])

/** True when a turn ended only because a newer user message replaced its wait state. */
export function isSupersededTurnError(error: unknown): boolean {
  if (isSupersededTransportError(error)) return true
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  if (!raw) return false
  const stripped = raw.replace(ELECTRON_IPC_ERROR_PREFIX, "").replace(/\s+/g, " ").trim()
  return LEGACY_SUPERSEDED_TEXTS.has(stripped)
}

/** Strip Electron IPC remote-method wrappers and normalize verbose whitespace for inline UI errors. */
export function formatDeliveryError(error: unknown, fallback = ""): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  const stripped = raw.replace(ELECTRON_IPC_ERROR_PREFIX, "").replace(/\s+/g, " ").trim()
  if (!stripped) return fallback
  if (SUPERSEDED_ERROR_RE.test(stripped)) return SUPERSEDED_SEND_TEXT
  return stripped
}

/**
 * Delivery state after `sendMessage` failed. Once the platform accepted the
 * message it is never "failed" (Retry would double-send), only "no-reply".
 * A turn replaced by a newer message is neutral ("superseded"), not an error.
 */
export function deliveryAfterError(
  accepted: boolean,
  kind: "no-reply" | "timeout" | "other",
  detail: string
): { delivery: "failed" | "no-reply" | "superseded"; error: string | undefined } {
  if (isSupersededTurnError(detail)) return { delivery: "superseded", error: undefined }
  if (kind === "no-reply") return { delivery: "no-reply", error: formatDeliveryError(detail, detail) }
  const cleanDetail = formatDeliveryError(detail, detail)
  if (accepted) return { delivery: "no-reply", error: kind === "timeout" ? ACCEPTED_THEN_FAILED_TEXT : `${ACCEPTED_THEN_FAILED_TEXT}（${cleanDetail}）` }
  return { delivery: "failed", error: cleanDetail }
}

export const ATTACHMENTS_LOST_TEXT = "附件在重启后已不在内存中，请重新添加后再发送"

/** Attachments whose bytes were not persisted cannot be re-sent after a restart. */
export function hasLostAttachments(message: Pick<ChatMessage, "attachments">): boolean {
  return Boolean(message.attachments?.some((a) => !a.dataBase64))
}

/** One delivery per message at a time: a double-clicked Retry must not send twice. */
export function createInFlightSet(): { enter(id: string): boolean; leave(id: string): void } {
  const ids = new Set<string>()
  return {
    enter(id) {
      if (ids.has(id)) return false
      ids.add(id)
      return true
    },
    leave(id) {
      ids.delete(id)
    }
  }
}

/** Hold the send slot until the transport settles, including after a UI timeout. */
export function createDeliveryAttempts() {
  const attempts = new Map<string, symbol>()
  return {
    begin(key: string) {
      if (attempts.has(key)) return
      const id = Symbol()
      attempts.set(key, id)
      return id
    },
    isCurrent: (key: string, id: symbol) => attempts.get(key) === id,
    finish(key: string, id: symbol) {
      if (attempts.get(key) === id) attempts.delete(key)
    }
  }
}

export class SendTimeoutError extends Error {
  constructor() {
    super(SEND_TIMEOUT_TEXT)
    this.name = "SendTimeoutError"
  }
}

/**
 * Race `promise` against a timer. If the timer wins, reject with
 * SendTimeoutError; a late result still reaches `onLate` so the caller can
 * correct the state it already showed.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onLate?: (outcome: { ok: true; value: T } | { ok: false; error: unknown }) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      reject(new SendTimeoutError())
    }, ms)
    promise.then(
      (value) => {
        if (timedOut) return onLate?.({ ok: true, value })
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (timedOut) return onLate?.({ ok: false, error })
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Clean state loaded from disk: nothing can still be in flight after a
 * restart, so a persisted `sending` message or `pending` account would
 * otherwise stay stuck forever (connectAccount bails while `pending`).
 */
export function sanitizePersisted<
  S extends { messages?: Record<string, ChatMessage[]>; accounts?: Record<string, BotAccount> }
>(state: S): S {
  let messages = state.messages
  if (messages) {
    let changed = false
    const next: Record<string, ChatMessage[]> = {}
    for (const [botId, list] of Object.entries(messages)) {
      if (!Array.isArray(list)) continue
      const fixed = list.map((m) => {
        if ((m.delivery === "failed" || m.delivery === "no-reply") && m.error && isSupersededTurnError(m.error)) {
          changed = true
          return { ...m, delivery: "superseded" as const, error: undefined }
        }
        if (m.delivery === "accepted") {
          changed = true
          return { ...m, delivery: "no-reply" as const, error: INTERRUPTED_REPLY_TEXT }
        }
        if (m.delivery === "no-reply" && m.error === SEND_STILL_PENDING_TEXT) {
          changed = true
          return { ...m, error: INTERRUPTED_SEND_TEXT }
        }
        if (m.delivery !== "sending") return m
        changed = true
        return { ...m, delivery: "failed" as const, error: INTERRUPTED_SEND_TEXT }
      })
      next[botId] = fixed
    }
    if (changed || Object.keys(next).length !== Object.keys(messages).length) messages = next
  }
  let accounts = state.accounts
  if (accounts) {
    let changed = false
    const next: Record<string, BotAccount> = {}
    for (const [id, acc] of Object.entries(accounts)) {
      if (acc && (acc.pending || acc.status === "busy")) {
        changed = true
        next[id] = { ...acc, pending: false, status: acc.status === "busy" ? "offline" : acc.status }
      } else if (acc) {
        next[id] = acc
      }
    }
    if (changed) accounts = next
  }
  if (messages === state.messages && accounts === state.accounts) return state
  return { ...state, messages, accounts }
}

/** Most recent messages kept on disk per bot; older ones reload from the platform. */
export const PERSISTED_MESSAGES_PER_BOT = 400

/**
 * What goes to localStorage: no attachment bytes (a single 5 MB image used
 * to blow the ~5 MB quota, making every later save throw) and only the
 * newest messages per bot.
 */
export function toPersistedMessages(
  messages: Record<string, ChatMessage[]>,
  maxPerBot = PERSISTED_MESSAGES_PER_BOT
): Record<string, ChatMessage[]> {
  const out: Record<string, ChatMessage[]> = {}
  for (const [botId, list] of Object.entries(messages)) {
    const recent = list.length > maxPerBot ? list.slice(-maxPerBot) : list
    out[botId] = recent.map((m) =>
      m.attachments?.some((a) => a.dataBase64)
        ? { ...m, attachments: m.attachments.map(({ dataBase64: _bytes, ...rest }) => rest) }
        : m
    )
  }
  return out
}

const QUOTA_FALLBACK_BYTES = 4 * 1024 * 1024
const OMITTED_BODY = '[Message body omitted from local history]'

const WORKSPACE_COMPACTION_LIMITS = [
  { count: Infinity, text: 64 * 1024, html: Infinity, bytes: QUOTA_FALLBACK_BYTES },
  { count: 120, text: 8 * 1024, html: Infinity, bytes: QUOTA_FALLBACK_BYTES / 2 },
  { count: 30, text: 2048, html: 8192, bytes: QUOTA_FALLBACK_BYTES / 4 },
  { count: 30, text: 256, html: 0, bytes: 128 * 1024 },
  { count: 1, text: 0, html: 0, bytes: 32 * 1024 },
  { count: 0, text: 0, html: 0, bytes: QUOTA_FALLBACK_BYTES }
]

type CompactionLimit = (typeof WORKSPACE_COMPACTION_LIMITS)[number]

export function stripAttachmentBytes(message: ChatMessage): ChatMessage {
  return message.attachments?.some((a) => a.dataBase64)
    ? { ...message, attachments: message.attachments.map(({ dataBase64: _bytes, ...rest }) => rest) }
    : message
}

function compactWorkspaceMessage(m: ChatMessage, limit: CompactionLimit): ChatMessage {
  const rawText = typeof m.text === 'string' ? m.text : ''
  return {
    ...m,
    text: rawText.length > limit.text ? `${OMITTED_BODY}\n${rawText.slice(0, limit.text)}` : rawText,
    media: m.media?.filter((part) => !/^data:/i.test(part.path)),
    richWidgets: m.richWidgets?.filter((w) => w.kind !== 'html' || w.html.length <= limit.html)
  }
}

function assembleWorkspaceEnvelope<S extends Record<string, unknown>>(
  value: { state: S; version?: number },
  encodeSlice: (key: string, slice: unknown) => string | undefined
): string {
  const state = value.state
  const stateParts: string[] = []
  for (const key of Object.keys(state)) {
    const slice = state[key]
    if (slice === undefined) continue
    const encoded = encodeSlice(key, slice)
    if (encoded !== undefined) stateParts.push(`${JSON.stringify(key)}:${encoded}`)
  }
  const stateJson = `{${stateParts.join(',')}}`
  const rootParts: string[] = []
  let hasState = false
  for (const key of Object.keys(value) as Array<keyof typeof value>) {
    const v = value[key]
    if (v === undefined) continue
    if (key === 'state') {
      hasState = true
      rootParts.push(`${JSON.stringify(key)}:${stateJson}`)
    } else {
      rootParts.push(`${JSON.stringify(key)}:${JSON.stringify(v)}`)
    }
  }
  if (!hasState) rootParts.push(`"state":${stateJson}`)
  return `{${rootParts.join(',')}}`
}

/**
 * Incremental serializer for workspace persistence. During streaming only one
 * message in one bot changes, so caching JSON per immutable message, per bot
 * list, and per state slice avoids re-serializing every bot's history on each
 * debounced save. Produces the exact JSON of `JSON.stringify({ ...value,
 * state: { ...value.state, messages: toPersistedMessages(value.state.messages) } })`.
 */
export function createWorkspaceSerializer(maxPerBot = PERSISTED_MESSAGES_PER_BOT) {
  const messageJson = new WeakMap<ChatMessage, string>()
  const compactedMessageJson = new WeakMap<ChatMessage, string[]>()
  const listJson = new WeakMap<ChatMessage[], string>()
  const sliceJson = new WeakMap<object, string>()

  const serializeMessage = (message: ChatMessage): string => {
    let json = messageJson.get(message)
    if (json === undefined) {
      json = JSON.stringify(stripAttachmentBytes(message))
      messageJson.set(message, json)
    }
    return json
  }

  const serializeCompactedMessage = (message: ChatMessage, limit: CompactionLimit, tier: number): string => {
    let tiers = compactedMessageJson.get(message)
    const cached = tiers?.[tier]
    if (cached !== undefined) return cached
    const json = JSON.stringify(compactWorkspaceMessage(stripAttachmentBytes(message), limit))
    if (!tiers) compactedMessageJson.set(message, (tiers = []))
    tiers[tier] = json
    return json
  }

  const serializeSlice = (slice: unknown): string => {
    if (slice !== null && typeof slice === 'object') {
      const hit = sliceJson.get(slice)
      if (hit !== undefined) return hit
    }
    const json = JSON.stringify(slice)
    if (slice !== null && typeof slice === 'object' && json !== undefined) sliceJson.set(slice, json)
    return json
  }

  const serializeMessages = (messages: Record<string, ChatMessage[]>): string => {
    const parts: string[] = []
    for (const botId of Object.keys(messages)) {
      const list = messages[botId]
      if (list === undefined) continue
      let arr = listJson.get(list)
      if (arr === undefined) {
        const recent = list.length > maxPerBot ? list.slice(-maxPerBot) : list
        arr = `[${recent.map(serializeMessage).join(',')}]`
        listJson.set(list, arr)
      }
      parts.push(`${JSON.stringify(botId)}:${arr}`)
    }
    return `{${parts.join(',')}}`
  }

  const serialize = <S extends Record<string, unknown>>(value: { state: S; version?: number }): string =>
    assembleWorkspaceEnvelope(value, (key, slice) =>
      key === 'messages' ? serializeMessages(slice as Record<string, ChatMessage[]>) : serializeSlice(slice)
    )

  const compact = <S extends Record<string, unknown>>(
    value: { state: S; version?: number },
    rawJson: string,
    write: (snapshot: string) => void
  ): boolean | undefined => {
    const histories = value.state['messages']
    if (!histories || typeof histories !== 'object' || Array.isArray(histories)) return undefined
    const entries = Object.entries(histories as Record<string, ChatMessage[]>)
    for (let tier = 0; tier < WORKSPACE_COMPACTION_LIMITS.length; tier++) {
      const limit = WORKSPACE_COMPACTION_LIMITS[tier]!
      let messagesJson = '{}'
      if (limit.count > 0) {
        const parts: string[] = []
        for (const [botId, list] of entries) {
          if (!Array.isArray(list)) continue
          const capped = list.length > maxPerBot ? list.slice(-maxPerBot) : list
          const recent = capped.length > limit.count ? capped.slice(-limit.count) : capped
          parts.push(`${JSON.stringify(botId)}:[${recent.map((m) => serializeCompactedMessage(m, limit, tier)).join(',')}]`)
        }
        messagesJson = `{${parts.join(',')}}`
      }
      const candidate = assembleWorkspaceEnvelope(value, (key, slice) =>
        key === 'messages' ? messagesJson : serializeSlice(slice)
      )
      if ((limit.count > 0 && candidate.length * 2 > limit.bytes) || candidate === rawJson) continue
      try {
        write(candidate)
        return true
      } catch {
        /* try the next smaller snapshot */
      }
    }
    return false
  }

  const serializeBotMessages = (list: ChatMessage[]): string => {
    let arr = listJson.get(list)
    if (arr === undefined) {
      const recent = list.length > maxPerBot ? list.slice(-maxPerBot) : list
      arr = `[${recent.map(serializeMessage).join(',')}]`
      listJson.set(list, arr)
    }
    return arr
  }

  const serializeCompactedBotMessages = (list: ChatMessage[], tier: number): { json: string; count: number; bytes: number } => {
    const limit = WORKSPACE_COMPACTION_LIMITS[tier]!
    if (limit.count <= 0) return { json: '[]', count: 0, bytes: limit.bytes }
    const capped = list.length > maxPerBot ? list.slice(-maxPerBot) : list
    const recent = capped.length > limit.count ? capped.slice(-limit.count) : capped
    return {
      json: `[${recent.map((m) => serializeCompactedMessage(m, limit, tier)).join(',')}]`,
      count: recent.length,
      bytes: limit.bytes
    }
  }

  const serializeEnvelope = <S extends Record<string, unknown>>(
    value: { state: S; version?: number; messageShards?: Record<string, number> }
  ): string => assembleWorkspaceEnvelope(value, (_key, slice) => serializeSlice(slice))

  return {
    serialize,
    compact,
    serializeBotMessages,
    serializeCompactedBotMessages,
    serializeEnvelope,
    compactionTiers: WORKSPACE_COMPACTION_LIMITS.length
  }
}

function tryCompactWorkspace(rawJson: string, write: (value: string) => void): boolean {
  try {
    const parsed = JSON.parse(rawJson) as {
      state?: { messages?: Record<string, ChatMessage[]> }
      version?: number
    }
    if (!parsed?.state?.messages || typeof parsed.state.messages !== 'object') return false
    const histories = Object.entries(parsed.state.messages)
    for (const limit of WORKSPACE_COMPACTION_LIMITS) {
      const messages: Record<string, ChatMessage[]> = {}
      if (limit.count > 0) {
        for (const [botId, list] of histories) {
          if (!Array.isArray(list)) continue
          messages[botId] = list.slice(-limit.count).map((m) => compactWorkspaceMessage(m, limit))
        }
      }
      const value = JSON.stringify({ ...parsed, state: { ...parsed.state, messages } })
      // Budget the entire serialized snapshot across bots, including JSON escaping.
      if ((limit.count > 0 && value.length * 2 > limit.bytes) || value === rawJson) continue
      try {
        write(value)
        return true
      } catch {
        /* try the next smaller snapshot */
      }
    }
  } catch {
    /* The value is not a workspace snapshot. */
  }
  return false
}

/**
 * localStorage that never throws out of Zustand's writes. A deferred value
 * lets the debounced path coalesce serialization as well as storage writes.
 */
export function createSafeStorage(
  backing: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined,
  onError: (error: unknown) => void = () => undefined,
  {
    debounceMs = 0,
    compact
  }: {
    debounceMs?: number
    /** State-aware compaction fast path; return undefined to fall back to parsing rawJson. */
    compact?: (rawJson: string, write: (snapshot: string) => void) => boolean | undefined
  } = {}
) {
  type Value = string | (() => string)
  const pending = new Map<string, Value>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const write = (name: string, value: Value) => {
    try {
      const store = backing()
      if (!store) return
      const serialized = typeof value === 'string' ? value : value()
      try {
        store.setItem(name, serialized)
      } catch (error) {
        const quota = error instanceof Error && (error.name === 'QuotaExceededError' || error.message.includes('QuotaExceededError'))
        if (!quota) throw error
        const save = (snapshot: string) => store.setItem(name, snapshot)
        const handled = compact ? compact(serialized, save) : undefined
        if (handled === undefined && !tryCompactWorkspace(serialized, save)) throw error
        if (handled === false) throw error
      }
    } catch (error) {
      onError(error)
    }
  }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    for (const [name, value] of pending) {
      pending.delete(name)
      write(name, value)
    }
  }
  return {
    flush,
    getItem: (name: string) => {
      try {
        const queued = pending.get(name)
        if (queued !== undefined) {
          pending.delete(name)
          write(name, queued)
        }
        return backing()?.getItem(name) ?? null
      } catch (error) {
        onError(error)
        return null
      }
    },
    setItem: (name: string, value: Value) => {
      if (debounceMs <= 0) return write(name, value)
      pending.set(name, value)
      clearTimeout(timer)
      timer = setTimeout(flush, debounceMs)
    },
    removeItem: (name: string) => {
      pending.delete(name)
      if (pending.size === 0) clearTimeout(timer)
      try {
        backing()?.removeItem(name)
      } catch (error) {
        onError(error)
      }
    }
  }
}

/**
 * A bot reply arrived: the newest user message still flagged `no-reply`
 * did get an answer after all.
 */
export function clearNoReplyFlag(list: ChatMessage[], accountId?: string): ChatMessage[] {
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]!
    if (m.role !== "user" || (accountId !== undefined && m.accountId !== accountId)) continue
    if (m.deliveryUnconfirmed || (m.delivery !== "no-reply" && m.delivery !== "accepted")) return list
    const next = list.slice()
    next[i] = { ...m, delivery: "sent", error: undefined }
    return next
  }
  return list
}
