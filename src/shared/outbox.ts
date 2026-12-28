import { sanitizeNotificationIdentifier, sanitizeNotificationText } from './notifications'

export const OUTBOX_CHANNEL = 'botark:outbox'
export const OUTBOX_CHANGED_CHANNEL = 'botark:outbox:changed'

export const OUTBOX_TEXT_MAX = 32_000
export const OUTBOX_ID_MAX = 128
export const OUTBOX_TARGET_ID_MAX = 256
export const OUTBOX_ERROR_MAX = 500
export const OUTBOX_QUOTE_MAX = 2_000
export const OUTBOX_MAX_ITEMS = 100
export const OUTBOX_MAX_PER_TARGET = 50
export const OUTBOX_MAX_ATTACHMENTS = 8
export const OUTBOX_ATTACHMENT_NAME_MAX = 256
export const OUTBOX_ATTACHMENT_MIME_MAX = 128
export const OUTBOX_MAX_ATTACHMENT_BASE64_CHARS = 6 * 1024 * 1024
export const OUTBOX_MAX_ATTACHMENT_APPROX_MB =
  Math.floor(((OUTBOX_MAX_ATTACHMENT_BASE64_CHARS * 3) / 4 / (1024 * 1024)) * 10) / 10
export const OUTBOX_MAX_ROUND_BUDGET = 24

export type OutboxAttachmentLimitViolation = 'count' | 'size'

/** Pre-flight check matching `validateOutboxAttachments` bounds so the Composer can warn before clearing a draft. */
export function checkOutboxAttachmentLimits(
  attachments: readonly { size: number; dataBase64?: string }[]
): OutboxAttachmentLimitViolation | null {
  if (attachments.length > OUTBOX_MAX_ATTACHMENTS) return 'count'
  let totalBase64 = 0
  for (const entry of attachments) {
    totalBase64 +=
      typeof entry.dataBase64 === 'string' ? entry.dataBase64.length : Math.ceil(Math.max(0, entry.size) / 3) * 4
    if (totalBase64 > OUTBOX_MAX_ATTACHMENT_BASE64_CHARS) return 'size'
  }
  return null
}

export type OutboxItemStatus = 'queued' | 'sending' | 'paused' | 'error'

export type OutboxPauseReason =
  | 'manual'
  | 'stopped'
  | 'auth'
  | 'adapter-error'
  | 'delivery-unconfirmed'
  | 'interrupted'
  | 'room-stopped'
  | 'round-limit'

export type OutboxTarget =
  | {
      kind: 'bot'
      botId: string
      accountId: string
      /** Undefined means a fresh draft (no allocated provider session yet); treated as a distinct conversation. */
      sessionId?: string
      agentId?: string
      hermesSessionKey?: string
    }
  | {
      kind: 'room-member'
      roomId: string
      memberBotId: string
      accountId?: string
    }

export interface OutboxAttachment {
  id: string
  name: string
  size: number
  mimeType: string
  dataBase64?: string
}

export interface OutboxItem {
  /** Client-generated idempotency key; also seeds the outbound user message id. */
  id: string
  target: OutboxTarget
  text: string
  attachments?: OutboxAttachment[]
  replyToId?: string
  replyQuote?: string
  /** Room message that triggered this queued member turn. */
  roomTriggerId?: string
  /** Room handoff post to record when this member turn is delivered. */
  roomHandoffId?: string
  /** Remaining room round budget reserved when this turn was deferred. */
  roomRoundBudget?: number
  /** Persisted bot draft generation at enqueue time; isolates unallocated drafts across reloads. */
  draftEpoch?: number
  status: OutboxItemStatus
  createdAt: string
  updatedAt: string
  lastError?: string
  deliveryUnconfirmed?: boolean
  /** True once the adapter accepted the send; prevents reload double-sends. */
  acknowledged?: boolean
}

export interface OutboxPauseState {
  reason: OutboxPauseReason
  detail?: string
  at: string
}

export interface OutboxQueue {
  key: string
  target: OutboxTarget
  items: OutboxItem[]
  paused?: OutboxPauseState
}

export interface OutboxStateView {
  queues: OutboxQueue[]
}

export interface OutboxDocument {
  version: 1
  queues: OutboxQueue[]
}

export interface OutboxEnqueueDraft {
  id: string
  target: OutboxTarget
  text: string
  attachments?: OutboxAttachment[]
  replyToId?: string
  replyQuote?: string
  roomTriggerId?: string
  roomHandoffId?: string
  roomRoundBudget?: number
  draftEpoch?: number
  paused?: boolean
}

export type OutboxReleaseOutcome = 'delivered' | 'requeue' | 'failed' | 'stopped'

export type OutboxRequest =
  | { op: 'list' }
  | { op: 'rendererReady' }
  | { op: 'enqueue'; draft: OutboxEnqueueDraft }
  | { op: 'update'; id: string; text: string; attachments?: OutboxAttachment[] }
  | { op: 'delete'; id: string }
  | { op: 'move'; id: string; direction: 'up' | 'down' }
  | { op: 'sendNow'; id: string }
  | { op: 'rebindSession'; key: string; ids: string[]; sessionId: string }
  | { op: 'claim'; id: string }
  | { op: 'ack'; id: string }
  | { op: 'release'; id: string; outcome: OutboxReleaseOutcome; error?: string; reason?: OutboxPauseReason }
  | { op: 'pause'; key: string; reason: OutboxPauseReason; detail?: string }
  | { op: 'resume'; key: string }
  | { op: 'pauseRoom'; roomId: string; reason: OutboxPauseReason; detail?: string }
  | { op: 'clearRoom'; roomId: string }

export interface OutboxBridge {
  request(request: OutboxRequest): Promise<OutboxStateView>
  onChanged(listener: (state: OutboxStateView) => void): () => void
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

const ID_RE = /^[A-Za-z0-9_-]+$/
const PAUSE_REASONS: readonly OutboxPauseReason[] = [
  'manual',
  'stopped',
  'auth',
  'adapter-error',
  'delivery-unconfirmed',
  'interrupted',
  'room-stopped',
  'round-limit'
]

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw))
}

function cleanIdentifier(value: unknown, max = OUTBOX_TARGET_ID_MAX): string | null {
  if (typeof value !== 'string') return null
  const clean = sanitizeNotificationIdentifier(value, max)
  return clean || null
}

export function isValidOutboxId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= OUTBOX_ID_MAX && ID_RE.test(value)
}

export function isOutboxPauseReason(value: unknown): value is OutboxPauseReason {
  return typeof value === 'string' && (PAUSE_REASONS as readonly string[]).includes(value)
}

export function outboxQueueKey(target: OutboxTarget): string {
  return target.kind === 'bot'
    ? `bot:${target.botId}:${target.accountId}`
    : `room:${target.roomId}:${target.memberBotId}`
}

export function outboxMessageId(itemId: string): string {
  return `outbox_${itemId.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, OUTBOX_ID_MAX)
}

const OUTBOX_AUTH_FAILURE_RE =
  /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+)(?:401|403)\b|\b(?:unauthori[sz]ed|unauthenticated|forbidden|not signed in|sign in (?:first|again)|log ?in again|session (?:has )?expired|token (?:has )?expired|invalid[_ ]token|refresh token (?:is )?(?:invalid|expired))\b/i
const OUTBOX_BUSY_OFFLINE_RE =
  /正忙|已断开连接|上一轮仍未结束|\bbusy\b|\boffline\b|\bdisconnected\b|\bnot connected\b|\breconnecting\b/i
const IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*(?:[A-Za-z0-9_]*Error:\s*)*/i

export type OutboxSendFailureKind = 'busy-offline' | 'auth' | 'adapter-error'

/** Classify a pre-acceptance send failure so only busy/offline rejections auto-queue; auth & adapter errors pause. */
export function classifyOutboxSendError(error: unknown): OutboxSendFailureKind {
  const raw = (error instanceof Error ? error.message : typeof error === 'string' ? error : String(error ?? ''))
    .replace(IPC_PREFIX_RE, '')
    .trim()
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const code = typeof record['code'] === 'string' ? record['code'] : ''
  const httpStatus =
    typeof record['status'] === 'number'
      ? record['status']
      : typeof record['statusCode'] === 'number'
        ? record['statusCode']
        : undefined
  if (
    code === 'unknown-account' ||
    httpStatus === 401 ||
    httpStatus === 403 ||
    OUTBOX_AUTH_FAILURE_RE.test(raw)
  ) {
    return 'auth'
  }
  if (code === 'not-connected' || OUTBOX_BUSY_OFFLINE_RE.test(raw)) {
    return 'busy-offline'
  }
  return 'adapter-error'
}

function cleanIso(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function cleanText(value: string, maxChars: number): string {
  return sanitizeNotificationText(value, maxChars)
}

export function validateOutboxTarget(raw: unknown): ValidationResult<OutboxTarget> {
  if (!isRecord(raw)) return { ok: false, error: 'Outbox target must be an object' }
  if (raw['kind'] === 'bot') {
    const botId = cleanIdentifier(raw['botId'])
    const accountId = cleanIdentifier(raw['accountId'])
    if (!botId || !accountId) return { ok: false, error: 'Bot target requires botId and accountId' }
    const sessionId = raw['sessionId'] === undefined ? undefined : cleanIdentifier(raw['sessionId'])
    const agentId = raw['agentId'] === undefined ? undefined : cleanIdentifier(raw['agentId'])
    const hermesSessionKey = raw['hermesSessionKey'] === undefined ? undefined : cleanIdentifier(raw['hermesSessionKey'])
    if (raw['sessionId'] !== undefined && !sessionId) return { ok: false, error: 'Invalid sessionId' }
    if (raw['agentId'] !== undefined && !agentId) return { ok: false, error: 'Invalid agentId' }
    if (raw['hermesSessionKey'] !== undefined && !hermesSessionKey) return { ok: false, error: 'Invalid hermesSessionKey' }
    return {
      ok: true,
      value: {
        kind: 'bot',
        botId,
        accountId,
        ...(sessionId ? { sessionId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(hermesSessionKey ? { hermesSessionKey } : {})
      }
    }
  }
  if (raw['kind'] === 'room-member') {
    const roomId = cleanIdentifier(raw['roomId'])
    const memberBotId = cleanIdentifier(raw['memberBotId'])
    if (!roomId || !memberBotId) return { ok: false, error: 'Room target requires roomId and memberBotId' }
    const accountId = raw['accountId'] === undefined ? undefined : cleanIdentifier(raw['accountId'])
    return { ok: true, value: { kind: 'room-member', roomId, memberBotId, ...(accountId ? { accountId } : {}) } }
  }
  return { ok: false, error: 'Unknown outbox target kind' }
}

export function validateOutboxAttachments(raw: unknown): ValidationResult<OutboxAttachment[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(raw)) return { ok: false, error: 'Attachments must be an array' }
  if (raw.length === 0) return { ok: true, value: undefined }
  if (raw.length > OUTBOX_MAX_ATTACHMENTS) {
    return { ok: false, error: `Up to ${OUTBOX_MAX_ATTACHMENTS} attachments allowed` }
  }
  let totalBase64 = 0
  const out: OutboxAttachment[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isRecord(entry)) return { ok: false, error: 'Invalid attachment entry' }
    const id = cleanIdentifier(entry['id'], OUTBOX_ID_MAX)
    const name = typeof entry['name'] === 'string' ? cleanText(entry['name'].trim(), OUTBOX_ATTACHMENT_NAME_MAX) : ''
    const mimeType =
      typeof entry['mimeType'] === 'string' ? cleanIdentifier(entry['mimeType'], OUTBOX_ATTACHMENT_MIME_MAX) : null
    const size = typeof entry['size'] === 'number' && Number.isFinite(entry['size']) ? Math.max(0, Math.floor(entry['size'])) : 0
    if (!id || !name || !mimeType || seen.has(id)) return { ok: false, error: 'Invalid attachment metadata' }
    seen.add(id)
    const dataBase64 = typeof entry['dataBase64'] === 'string' ? entry['dataBase64'] : undefined
    if (dataBase64 !== undefined && !/^[A-Za-z0-9+/=]*$/.test(dataBase64)) {
      return { ok: false, error: 'Invalid attachment encoding' }
    }
    totalBase64 += dataBase64?.length ?? 0
    if (totalBase64 > OUTBOX_MAX_ATTACHMENT_BASE64_CHARS) {
      return { ok: false, error: 'Attachments are too large to queue' }
    }
    out.push({ id, name, size, mimeType, ...(dataBase64 ? { dataBase64 } : {}) })
  }
  return { ok: true, value: out }
}

function validateBodyText(raw: unknown, attachments: OutboxAttachment[] | undefined): ValidationResult<string> {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text && !attachments?.length) return { ok: false, error: 'Message text or attachment is required' }
  if (Array.from(text).length > OUTBOX_TEXT_MAX || text.includes('\u0000')) {
    return { ok: false, error: `Message must be at most ${OUTBOX_TEXT_MAX} characters` }
  }
  return { ok: true, value: text }
}

export function validateOutboxEnqueueDraft(raw: unknown): ValidationResult<OutboxEnqueueDraft> {
  if (!isRecord(raw)) return { ok: false, error: 'Outbox draft must be an object' }
  if (!isValidOutboxId(raw['id'])) return { ok: false, error: 'Invalid outbox item id' }
  const target = validateOutboxTarget(raw['target'])
  if (!target.ok) return target
  const attachments = validateOutboxAttachments(raw['attachments'])
  if (!attachments.ok) return attachments
  const text = validateBodyText(raw['text'], attachments.value)
  if (!text.ok) return text
  const replyToId = raw['replyToId'] === undefined ? undefined : cleanIdentifier(raw['replyToId'])
  const replyQuote =
    typeof raw['replyQuote'] === 'string'
      ? Array.from(raw['replyQuote'].replace(/\u0000/g, '')).slice(0, OUTBOX_QUOTE_MAX).join('').trim() || undefined
      : undefined
  const roomTriggerId = raw['roomTriggerId'] === undefined ? undefined : cleanIdentifier(raw['roomTriggerId'])
  const roomHandoffId = raw['roomHandoffId'] === undefined ? undefined : cleanIdentifier(raw['roomHandoffId'])
  const rawBudget = raw['roomRoundBudget']
  const roomRoundBudget =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget)
      ? Math.max(0, Math.min(OUTBOX_MAX_ROUND_BUDGET, Math.floor(rawBudget)))
      : undefined
  if (raw['paused'] !== undefined && typeof raw['paused'] !== 'boolean') {
    return { ok: false, error: 'paused must be a boolean' }
  }
  const rawDraftEpoch = raw['draftEpoch']
  if (
    rawDraftEpoch !== undefined &&
    (typeof rawDraftEpoch !== 'number' || !Number.isSafeInteger(rawDraftEpoch) || rawDraftEpoch < 0)
  ) {
    return { ok: false, error: 'draftEpoch must be a non-negative integer' }
  }
  return {
    ok: true,
    value: {
      id: raw['id'],
      target: target.value,
      text: text.value,
      ...(attachments.value ? { attachments: attachments.value } : {}),
      ...(replyToId ? { replyToId } : {}),
      ...(replyQuote ? { replyQuote } : {}),
      ...(roomTriggerId ? { roomTriggerId } : {}),
      ...(roomHandoffId ? { roomHandoffId } : {}),
      ...(roomRoundBudget !== undefined ? { roomRoundBudget } : {}),
      ...(rawDraftEpoch !== undefined ? { draftEpoch: rawDraftEpoch as number } : {}),
      ...(raw['paused'] !== undefined ? { paused: raw['paused'] as boolean } : {})
    }
  }
}

function normalizeItem(raw: unknown, nowIso: string): OutboxItem | null {
  if (!isRecord(raw)) return null
  const draft = validateOutboxEnqueueDraft(raw)
  if (!draft.ok) return null
  const status: OutboxItemStatus =
    raw['status'] === 'sending' || raw['status'] === 'paused' || raw['status'] === 'error' ? raw['status'] : 'queued'
  const lastError = typeof raw['lastError'] === 'string' ? cleanText(raw['lastError'], OUTBOX_ERROR_MAX) || undefined : undefined
  const { paused: _paused, ...fields } = draft.value
  return {
    ...fields,
    status,
    createdAt: cleanIso(raw['createdAt']) ?? nowIso,
    updatedAt: cleanIso(raw['updatedAt']) ?? nowIso,
    ...(lastError ? { lastError } : {}),
    ...(raw['deliveryUnconfirmed'] === true ? { deliveryUnconfirmed: true } : {}),
    ...(raw['acknowledged'] === true ? { acknowledged: true } : {})
  }
}

function normalizePause(raw: unknown, nowIso: string): OutboxPauseState | undefined {
  if (!isRecord(raw) || !isOutboxPauseReason(raw['reason'])) return undefined
  const detail = typeof raw['detail'] === 'string' ? cleanText(raw['detail'], OUTBOX_ERROR_MAX) || undefined : undefined
  return {
    reason: raw['reason'],
    ...(detail ? { detail } : {}),
    at: cleanIso(raw['at']) ?? nowIso
  }
}

/**
 * Validate persisted/imported outbox JSON. Items persisted mid-`sending` at
 * process start have unknown delivery unless already ACKed: unacknowledged
 * items recover to `paused` (never blind auto-send) and ACKed items are
 * already in the provider transcript so they leave the unsent outbox.
 */
export function normalizeOutboxDocument(
  raw: unknown,
  options: { nowMs?: number; recoverInflight?: boolean } = {}
): OutboxDocument {
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString()
  const recoverInflight = options.recoverInflight ?? true
  if (!isRecord(raw) || !Array.isArray(raw['queues'])) return { version: 1, queues: [] }
  const seenIds = new Set<string>()
  let total = 0
  const queues: OutboxQueue[] = []
  for (const entry of raw['queues']) {
    if (!isRecord(entry)) continue
    const target = validateOutboxTarget(entry['target'])
    if (!target.ok) continue
    const rawItems = Array.isArray(entry['items']) ? entry['items'] : []
    const items: OutboxItem[] = []
    let interrupted = false
    for (const candidate of rawItems) {
      if (total >= OUTBOX_MAX_ITEMS || items.length >= OUTBOX_MAX_PER_TARGET) break
      const item = normalizeItem(candidate, nowIso)
      if (!item || seenIds.has(item.id)) continue
      seenIds.add(item.id)
      if (recoverInflight && item.status === 'sending') {
        if (item.acknowledged) continue
        interrupted = true
        item.status = 'paused'
        item.lastError = item.lastError ?? 'Sending was interrupted before delivery was confirmed'
        item.updatedAt = nowIso
      }
      total += 1
      items.push(item)
    }
    const rawPause = normalizePause(entry['paused'], nowIso)
    const paused =
      interrupted && !recoverInflight
        ? undefined
        : interrupted
          ? { reason: 'interrupted' as const, at: nowIso }
          : rawPause
    if (items.length === 0) continue
    queues.push({
      key: outboxQueueKey(target.value),
      target: target.value,
      items,
      ...(paused ? { paused } : {})
    })
  }
  return { version: 1, queues }
}

export function sanitizeOutboxStateView(raw: unknown): OutboxStateView | null {
  if (!isRecord(raw) || !Array.isArray(raw['queues'])) return null
  const doc = normalizeOutboxDocument({ version: 1, queues: raw['queues'] }, { recoverInflight: false })
  return { queues: doc.queues }
}

export function parseOutboxRequest(raw: unknown): OutboxRequest {
  if (!isRecord(raw)) throw new TypeError('Invalid outbox request')
  switch (raw['op']) {
    case 'list':
    case 'rendererReady':
      return { op: raw['op'] }
    case 'enqueue': {
      const draft = validateOutboxEnqueueDraft(raw['draft'])
      if (!draft.ok) throw new TypeError(draft.error)
      return { op: 'enqueue', draft: draft.value }
    }
    case 'update': {
      if (!isValidOutboxId(raw['id'])) throw new TypeError('Invalid outbox item id')
      const attachments = validateOutboxAttachments(raw['attachments'])
      if (!attachments.ok) throw new TypeError(attachments.error)
      const text = validateBodyText(raw['text'], attachments.value)
      if (!text.ok) throw new TypeError(text.error)
      return { op: 'update', id: raw['id'], text: text.value, ...(attachments.value ? { attachments: attachments.value } : {}) }
    }
    case 'delete':
    case 'sendNow':
    case 'claim':
    case 'ack': {
      if (!isValidOutboxId(raw['id'])) throw new TypeError('Invalid outbox item id')
      return { op: raw['op'], id: raw['id'] }
    }
    case 'move': {
      if (!isValidOutboxId(raw['id']) || (raw['direction'] !== 'up' && raw['direction'] !== 'down')) {
        throw new TypeError('Invalid move request')
      }
      return { op: 'move', id: raw['id'], direction: raw['direction'] }
    }
    case 'rebindSession': {
      const key = cleanIdentifier(raw['key'], OUTBOX_TARGET_ID_MAX * 2 + 16)
      const sessionId = cleanIdentifier(raw['sessionId'])
      const ids = Array.isArray(raw['ids']) ? raw['ids'].filter(isValidOutboxId).slice(0, OUTBOX_MAX_PER_TARGET) : []
      if (!key || !sessionId || ids.length === 0) throw new TypeError('Invalid rebindSession request')
      return { op: 'rebindSession', key, ids, sessionId }
    }
    case 'release': {
      const outcome = raw['outcome']
      if (
        !isValidOutboxId(raw['id']) ||
        (outcome !== 'delivered' && outcome !== 'requeue' && outcome !== 'failed' && outcome !== 'stopped')
      ) {
        throw new TypeError('Invalid release request')
      }
      const error = typeof raw['error'] === 'string' ? cleanText(raw['error'], OUTBOX_ERROR_MAX) || undefined : undefined
      if (raw['reason'] !== undefined && !isOutboxPauseReason(raw['reason'])) {
        throw new TypeError('Invalid release pause reason')
      }
      const reason = raw['reason'] as OutboxPauseReason | undefined
      return { op: 'release', id: raw['id'], outcome, ...(error ? { error } : {}), ...(reason ? { reason } : {}) }
    }
    case 'pause':
    case 'resume': {
      const key = cleanIdentifier(raw['key'], OUTBOX_TARGET_ID_MAX * 2 + 16)
      if (!key) throw new TypeError('Invalid queue key')
      if (raw['op'] === 'resume') return { op: 'resume', key }
      if (!isOutboxPauseReason(raw['reason'])) throw new TypeError('Invalid pause reason')
      const detail = typeof raw['detail'] === 'string' ? cleanText(raw['detail'], OUTBOX_ERROR_MAX) || undefined : undefined
      return { op: 'pause', key, reason: raw['reason'], ...(detail ? { detail } : {}) }
    }
    case 'pauseRoom': {
      const roomId = cleanIdentifier(raw['roomId'])
      if (!roomId || !isOutboxPauseReason(raw['reason'])) throw new TypeError('Invalid pauseRoom request')
      const detail = typeof raw['detail'] === 'string' ? cleanText(raw['detail'], OUTBOX_ERROR_MAX) || undefined : undefined
      return { op: 'pauseRoom', roomId, reason: raw['reason'], ...(detail ? { detail } : {}) }
    }
    case 'clearRoom': {
      const roomId = cleanIdentifier(raw['roomId'])
      if (!roomId) throw new TypeError('Invalid roomId')
      return { op: 'clearRoom', roomId }
    }
    default:
      throw new TypeError('Unknown outbox operation')
  }
}
