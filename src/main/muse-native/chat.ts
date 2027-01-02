/**
 * Muse chat over the native gateway.
 *
 * Wire behaviour (verified against the live gateway):
 * - `chat.stream` only returns the ack `{message_id, session_id, channel, …}` and ends.
 * - All chat traffic arrives on a long-lived `chat.subscribe` stream as
 *   `{type:"event", event:"<name>", seq, ts_ms, payload:{…}}`.
 * - `delta.message_start` → `delta.text_append` (payload.text) → `delta.message_done`
 *   (payload.status="completed", payload.transcript.messages[].content[].text).
 * - Text deltas are only sent when the client advertises `delta_stream`.
 * - Long turns emit multiple assistant message_ids; settle when agent activity
 *   leaves the busy set, or after a bounded post-reply inactivity grace once
 *   every bubble has completed and no subagents, approvals, or tools remain
 *   active (never 4s after first done), or on hard timeout.
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  applyMuseTextReplace,
  assistantMessageId,
  assistantTextFromPayload,
  chatAckIds,
  chatAckSessionId,
  chatEvent,
  chatEventDeviceId,
  chatParentMessageId,
  chatPlaceholderText,
  chatUserMessageId,
  historyAssistantsAfterTurn,
  isMuseApprovalActivity,
  isMuseIdleActivity,
  isMuseToolEvent,
  mergeMediaPartsDedup,
  mergeMonotonic,
  mergeRichWidgets,
  museEventSessionId,
  parseAgentStatus,
  parseMediaParts,
  parseOptionWidgets,
  parseRichWidgets,
  parseTaskStatus,
  parseToolCall,
  remoteToolId,
  type HistoryRow,
  type MuseChatEvent,
  type MuseMediaPart,
  type MuseOptionWidget,
  type MuseRichWidget,
  type MuseTaskStatusKind,
  type MuseToolCall,
  type RemoteCardType
} from './chatExtractors'
import { isSameMediaPart } from '@shared/mediaIdentity'
import { isMuseSessionLifecycleError, MuseGatewayError, type MuseNativeGateway, type SubscriptionHandle } from './gateway'
import { abortable } from './lifecycle'

export {
  historyAssistants,
  historyAssistantsAfterTurn,
  isMuseApprovalActivity,
  isMuseBusyActivity,
  isMuseIdleActivity,
  mergeMonotonic,
  museEventSessionId,
  MUSE_BUSY_ACTIVITY,
  parseAgentStatus,
  parseHistoryTranscript,
  parseMediaParts,
  parseMuseTimestampMs,
  parseOptionWidgets,
  parseRichWidgets,
  parseTaskStatus,
  parseToolCall,
  transcriptText
} from './chatExtractors'
export type {
  MuseAgentActivity,
  MuseChatEvent,
  MuseHistoryMessage,
  MuseMediaPart,
  MuseOptionWidget,
  MuseRichWidget,
  MuseTaskStatusKind,
  MuseTaskStatusUpdate,
  MuseToolCall
} from './chatExtractors'

/** Abort reason for a turn replaced by a newer send: stop locally, keep it running server-side. */
export const MUSE_STREAM_SUPERSEDED = 'superseded'
export const MUSE_STREAM_STOPPED = 'stopped'
/**
 * Thrown when a strict (`strictTurnHistory`) turn's `chat.stream` ACK omits `message_id`: without
 * the ACKed user message id, history recovery cannot safely attribute rows to this turn, so the
 * run is cancelled upstream and failed closed instead of risking a prior-history backfill (#376).
 */
export const MUSE_ACK_MISSING_MESSAGE_ID =
  'Meta Muse did not return a message id for this delegated turn; the run was cancelled.'

/**
 * Upper bound on post-reply inactivity while `activity_code` stays busy after
 * all observed bubbles emitted `delta.message_done` and no subagents, approvals,
 * or running tools remain active. New bubbles and tool/media deltas refresh the
 * window so multi-bubble and image-artifact turns still finish.
 */
export const MUSE_POST_REPLY_GRACE_MS = 30_000

/**
 * After real reply text begins, if visible text stays unchanged while any
 * bubble remains unfinished and unblocked, probe `chat.history` instead of
 * waiting until the 10-minute hard timeout.
 */
export const MUSE_STALL_RECOVERY_MS = 12_000

export function isMuseStop(signal: AbortSignal): boolean {
  return signal.reason === MUSE_STREAM_STOPPED ||
    (signal.reason instanceof DOMException && signal.reason.name === 'AbortError')
}

export function createMuseTurnDeadline(opts: { signal?: AbortSignal; timeoutMs?: number }): {
  signal: AbortSignal
  dispose(): void
} {
  const controller = new AbortController()
  const onAbort = () => controller.abort(opts.signal?.reason)
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  if (opts.signal?.aborted) onAbort()
  const timer = setTimeout(() => controller.abort(new MuseGatewayError('Muse turn timed out', 'timeout')), opts.timeoutMs ?? 600_000)
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }
  }
}

/** Client capabilities the web client advertises (`delta_stream` enables text deltas). */
export const MUSE_CHAT_CAPABILITIES = [
  'hotel_results',
  'chat_cancel',
  'delta_stream',
  'custom_reactions',
  'custom_reactions_facebook_thumbs_up_v1'
]

const REMOTE_EVENT = /^(?:delta\.)?(?:browser|computer|ui_widget)(?:[.:_]|$)/i

/**
 * One `chat.subscribe` per connection; re-subscribes after every reconnect.
 * Emits `event` (MuseChatEvent).
 */
export class MuseChatChannel extends EventEmitter {
  private handle: SubscriptionHandle | null = null
  private pending: SubscriptionHandle | null = null
  private opening: Promise<void> | null = null
  private retryTimer?: ReturnType<typeof setTimeout>
  private readonly lifetime = new AbortController()

  private readonly onPhase = (phase: string): void => {
    if (phase === 'ready') void this.ensure().catch(() => undefined)
  }

  constructor(private readonly gw: MuseNativeGateway) {
    super()
    this.setMaxListeners(50)
    gw.on('phase', this.onPhase)
  }

  async ensure(): Promise<void> {
    const { signal } = this.lifetime
    signal.throwIfAborted()
    if (this.handle) return
    if (this.opening) return this.opening
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    const opening = abortable(signal, async () => {
      const h = await this.gw.subscribe('chat.subscribe', { capabilities: MUSE_CHAT_CAPABILITIES }, (raw) => {
        const event = chatEvent(raw)
        if (!signal.aborted && event) this.emit('event', event)
      }, signal)
      if (signal.aborted) {
        h.cancel('disposed')
        signal.throwIfAborted()
      }
      this.pending = h
      try {
        await h.ack
        signal.throwIfAborted()
        this.handle = h
        void h.done.then(() => this.onEnded(h), () => this.onEnded(h))
        this.emit('resumed')
      } catch (err) {
        h.cancel('subscription setup failed')
        throw err
      } finally {
        if (this.pending === h) this.pending = null
      }
    }).finally(() => {
      if (this.opening === opening) this.opening = null
    })
    this.opening = opening
    void opening.catch(() => this.scheduleRetry(1500))
    return opening
  }

  private onEnded(h: SubscriptionHandle): void {
    if (this.handle !== h) return
    this.handle = null
    this.emit('ended')
    this.scheduleRetry(0)
  }

  private scheduleRetry(ms: number): void {
    if (this.lifetime.signal.aborted || this.handle || this.retryTimer || !this.gw.isReady()) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      if (this.gw.isReady()) void this.ensure().catch(() => undefined)
    }, ms)
  }

  stop(): void {
    this.lifetime.abort(new MuseGatewayError('chat channel disposed', 'closed'))
    this.gw.off('phase', this.onPhase)
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    const handle = this.handle
    this.handle = null
    handle?.cancel('disposed')
    this.pending?.cancel('disposed')
    this.pending = null
    this.removeAllListeners()
  }
}

export interface ChatStreamUpdate {
  /** Muse assistant message id (stable for one bubble). */
  messageId: string
  /** Full text so far. */
  text: string
  done: boolean
  /** Option chips (Kai/Juno) when present on the message. */
  widgets?: MuseOptionWidget[]
  richWidgets?: MuseRichWidget[]
  tools?: MuseToolCall[]
  media?: MuseMediaPart[]
}

export interface ChatStreamResult {
  ack: Record<string, unknown>
  sessionId?: string
  assistantMessageIds: string[]
  text: string
  eventCounts: Record<string, number>
  widgetsByMessageId: Record<string, MuseOptionWidget[]>
  richWidgetsByMessageId: Record<string, MuseRichWidget[]>
}

export interface MuseChatItem {
  type: 'text' | 'image' | 'file' | 'file_ref'
  text?: string
  mime_type?: string
  data_base64?: string
  filename?: string
  path?: string
}

export interface StreamChatInput {
  text: string
  nodeId: string
  sessionId?: string
  /** Supplement the account feed for a known conversation (direct or room). */
  threadSync?: boolean
  /** Allow creating the thread subscription after ACK or session rotation. */
  allowLateThreadSync?: boolean
  capabilities?: string[]
  /** Extra chat.stream items (images/files) after the text item. */
  items?: MuseChatItem[]
  /** Origin metadata for option-widget taps. */
  messageOrigin?: Record<string, unknown>
  /** Called once the server acknowledged this user message. */
  onAck?: (sessionId?: string) => void
  onSessionId?: (sessionId: string) => void
  /** Check that a delayed Stop still owns the session. */
  canCancel?: () => boolean
  beforeSend?: (signal: AbortSignal) => Promise<unknown>
  /**
   * Invoked when this turn observes a pending Sentinel approval (`needs_approval` activity or an
   * approval task status) scoped to this session (or account-wide without a session id).
   * Callers that must never wait on a human approval (e.g. external Dispatch delegation) use it
   * to fail closed; interactive callers omit it and keep waiting for the Decision Inbox.
   */
  onApprovalPending?: () => void
  /**
   * When `false`, a session-lifecycle rejection on `chat.stream` is rethrown instead of retrying
   * once as a fresh draft without `session_id`. Defaults to `true` (interactive behavior).
   */
  allowSessionFallback?: boolean
  /** Forwarded to `historyAssistantsAfterTurn` as `strictPostTurn` (continuable-session isolation). */
  strictTurnHistory?: boolean
}

/** Build chat.stream `items` from text + optional attachment items. */
export function buildChatStreamItems(text: string, extra?: MuseChatItem[]): MuseChatItem[] {
  const items: MuseChatItem[] = []
  const trimmed = text.trim()
  if (trimmed) items.push({ type: 'text', text: trimmed })
  if (extra?.length) {
    for (const it of extra) {
      if (!it || !it.type) continue
      items.push(it)
    }
  }
  if (!items.length) items.push({ type: 'text', text: text || '' })
  return items
}

/** One optional session feed. Each opening owns its handle and user boundary. */
function createThreadSubscription(
  gw: MuseNativeGateway,
  sessionId: string,
  capabilities: string[],
  working: AbortSignal,
  receive: (event: MuseChatEvent, precedingUserId: string) => void
) {
  type Attempt = { controller: AbortController; handle?: SubscriptionHandle }
  let current: Attempt | undefined
  let disposed = false

  const cancel = (handle: SubscriptionHandle): void => {
    try { handle.cancel('turn subscription ended') } catch { /* Optional feed. */ }
  }
  const close = (attempt: Attempt): void => {
    if (attempt !== current) return
    current = undefined
    attempt.controller.abort()
    if (attempt.handle) cancel(attempt.handle)
  }

  const prepare = async (): Promise<void> => {
    if (disposed || current || working.aborted || !gw.isReady()) return
    const attempt: Attempt = { controller: new AbortController() }
    current = attempt
    const signal = AbortSignal.any([working, attempt.controller.signal])
    let precedingUserId = ''
    const open = async (): Promise<void> => {
      const handle = await gw.subscribe('chat.subscribe', { session_id: sessionId, capabilities }, (raw) => {
        if (current !== attempt || signal.aborted) return
        const event = chatEvent(raw)
        if (!event) return
        const envelope = museEventSessionId(raw)
        const origin = museEventSessionId(event.payload)
        if ((envelope && envelope !== sessionId) || (origin && origin !== sessionId)) return
        if (event.name === 'message.user') {
          precedingUserId = chatUserMessageId(event.payload)
          return
        }
        // These edits aren't idempotent. Only the account feed may apply
        // unsequenced ones, even when consecutive chunks happen to be equal.
        if (!(event.seq > 0) && (event.name === 'delta.text_append' || event.name === 'delta.text_replace')) return
        receive(event, precedingUserId)
      }, signal)
      // subscribe() may still return after timeout, abort, or a newer opening.
      if (current !== attempt || signal.aborted) {
        cancel(handle)
        return
      }
      attempt.handle = handle
      const ended = (): void => {
        if (current === attempt) current = undefined
      }
      void handle.done.then(ended, ended)
      await handle.ack
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        abortable(signal, open),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            close(attempt)
            resolve()
          }, 750)
        })
      ])
    } catch {
      close(attempt)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    prepare,
    dispose(): void {
      disposed = true
      if (current) close(current)
    }
  }
}

/**
 * Send one user turn and stream the assistant reply(ies) until the agent leaves
 * the busy activity set (debounced), post-reply inactivity exceeds `postReplyGraceMs`
 * after all known bubbles complete while still busy, or the hard timeout fires.
 *
 * Does **not** end ~4s after the first `message_done` — long jobs emit a second
 * (or Nth) bubble with a new `message_id` after tools finish.
 */
export async function streamChat(
  gw: MuseNativeGateway,
  channel: MuseChatChannel,
  input: StreamChatInput,
  onUpdate: (u: ChatStreamUpdate) => void,
  opts: { timeoutMs?: number; settleMs?: number; postReplyGraceMs?: number; recoverMs?: number; signal?: AbortSignal; deadline?: AbortSignal } = {}
): Promise<ChatStreamResult> {
  const ownDeadline = opts.deadline ? undefined : createMuseTurnDeadline(opts)
  const signal = opts.deadline ?? ownDeadline!.signal
  const cleanup = new AbortController()
  const working = AbortSignal.any([signal, cleanup.signal])

  const settleMs = opts.settleMs ?? 1500
  const postReplyGraceMs = opts.postReplyGraceMs ?? MUSE_POST_REPLY_GRACE_MS
  const counts: Record<string, number> = {}
  const texts = new Map<string, string>()
  const liveTexts = new Map<string, {
    text: string
    deltas: Array<{ seq: number; text: string; replace?: boolean; start?: number; end?: number }>
  }>()
  const historyTexts = new Map<string, { text: string; seq: number }>()
  const seenSequences = new Set<string>()
  const earlyEvents: Array<{ event: MuseChatEvent; scoped: boolean; threadUserId?: string }> = []
  let earlyThreadCount = 0
  const widgets = new Map<string, MuseOptionWidget[]>()
  const richWidgets = new Map<string, MuseRichWidget[]>()
  const remoteTools = new Map<string, RemoteCardType>()
  const toolMessages = new Map<string, string>()
  const tools = new Map<string, MuseToolCall[]>()
  const media = new Map<string, MuseMediaPart[]>()
  const pendingMedia: MuseMediaPart[] = []
  let pendingRichWidgets: MuseRichWidget[] = []
  let pendingWidgetSeq = 0
  const order: string[] = []
  const doneIds = new Set<string>()
  const finalTextIds = new Set<string>()
  const finalSequences = new Map<string, number>()
  const richWidgetSequences = new Map<string, number>()
  const initialSessionId = input.sessionId ?? ''
  const capabilities = input.capabilities ?? MUSE_CHAT_CAPABILITIES
  let sessionId = initialSessionId
  let ackUserMessageId = ''
  const turnStartedAtMs = Date.now()
  let started = false
  let sending = false
  let dispatched = false
  let sharedTurnMatches = true
  let lastActivity = ''
  let lastActivityText = ''
  let lastSubagents = 0
  const activeTasks = new Map<string, MuseTaskStatusKind>()
  let settle!: () => void
  let fail!: (e: Error) => void
  const finished = new Promise<void>((a, b) => {
    settle = a
    fail = b
  })
  void finished.catch(() => undefined)
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  let replyTimer: ReturnType<typeof setTimeout> | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let waitingForBody = true
  const lastBodyTexts = new Map<string, string>()

  const clearStallCheck = (): void => {
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = undefined
    }
  }

  const stopReplyChecks = (): void => {
    waitingForBody = false
    if (replyTimer) {
      clearTimeout(replyTimer)
      replyTimer = undefined
    }
  }

  const hasRealBody = (id: string): boolean =>
    finalTextIds.has(id) || Boolean(liveTexts.get(id)?.text.trim()) || Boolean(historyTexts.get(id)?.text.trim())

  const clearSettle = (): void => {
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  const clearGrace = (): void => {
    if (graceTimer) {
      clearTimeout(graceTimer)
      graceTimer = null
    }
  }

  const hasRunningTools = (): boolean => {
    for (const list of tools.values()) {
      if (list.some((t) => t.status === 'running')) return true
    }
    return false
  }

  const hasPendingApproval = (): boolean =>
    isMuseApprovalActivity(lastActivity, lastActivityText) || [...activeTasks.values()].includes('approval')

  /**
   * Stateless, event-local Sentinel approval check. Kept independent of `lastActivity` /
   * `activeTasks` so it can run before the turn-ownership heuristics without mutating any
   * settle/grace state for interactive turns.
   */
  const isApprovalSignalEvent = (eventName: string, payload: Record<string, unknown>): boolean => {
    if (eventName === 'agent.status') {
      const act = parseAgentStatus(payload)
      return isMuseApprovalActivity(act.code, act.text)
    }
    if (eventName === 'task.status' || /^(?:subagent|approval)[.:_]/i.test(eventName)) {
      const update = parseTaskStatus(eventName, payload)
      return Boolean(update && update.kind === 'approval' && update.active)
    }
    return false
  }

  const notifyApprovalPending = (alreadyNotified = false): void => {
    if (!alreadyNotified && started && hasPendingApproval()) input.onApprovalPending?.()
  }

  const hasPostReplyBlockers = (): boolean =>
    lastSubagents > 0 || hasPendingApproval() || activeTasks.size > 0 || hasRunningTools()

  const allBubblesDone = (): boolean =>
    started && doneIds.size > 0 && order.every((id) => doneIds.has(id))

  const hasUnfinishedNonEmptyBubble = (): boolean =>
    order.some((id) => !doneIds.has(id) && Boolean(
      texts.get(id) || widgets.get(id)?.length || richWidgets.get(id)?.length ||
      tools.get(id)?.length || media.get(id)?.length
    ))

  const canSettleAfterGrace = (): boolean =>
    allBubblesDone() && !hasPostReplyBlockers()

  const armPostReplyGrace = (): void => {
    clearGrace()
    if (!canSettleAfterGrace()) return
    graceTimer = setTimeout(() => {
      graceTimer = null
      if (canSettleAfterGrace()) settle()
    }, postReplyGraceMs)
  }

  const canSalvageUnfinishedIdle = (): boolean =>
    started && !hasPostReplyBlockers() && isMuseIdleActivity(lastActivity) && hasUnfinishedNonEmptyBubble()

  /**
   * Muse sometimes goes online after placeholder/presentation media or an
   * unrecognized `delta.message_done` status without a terminal bubble event.
   * Reconcile from chat.history immediately and again after the bounded grace
   * window instead of stalling until the 10-minute hard timeout (#255).
   */
  const armUnfinishedIdleGrace = (): void => {
    clearGrace()
    if (!canSalvageUnfinishedIdle()) return
    void recoverHistory().catch(() => undefined)
    graceTimer = setTimeout(() => {
      graceTimer = null
      if (!canSalvageUnfinishedIdle()) return
      void recoverHistory().catch(() => undefined).finally(() => {
        if (canSalvageUnfinishedIdle()) settle()
      })
    }, postReplyGraceMs)
  }

  /**
   * Re-evaluate settle eligibility after bubble, tool, task, or activity changes.
   * Active subagents, pending approvals, and running tools block both timers;
   * busy activity caps inactivity once every known bubble is done and unblocked.
   * An explicit idle/online `agent.status` (with no subagents or pending approvals)
   * still fast-settles once bubbles are done (or only empty stubs remain), never
   * mid-text while a partially streamed bubble is still generating (#255).
   */
  const armSettleIfIdle = (explicitIdle = false): void => {
    clearSettle()
    clearGrace()
    if (!started) return
    if (order.length === 0 && doneIds.size === 0) return
    if (hasPostReplyBlockers()) return
    if (!allBubblesDone() && (!explicitIdle || hasUnfinishedNonEmptyBubble())) return
    if (lastActivity && !isMuseIdleActivity(lastActivity)) {
      armPostReplyGrace()
      return
    }
    settleTimer = setTimeout(() => {
      settleTimer = null
      if (!hasPostReplyBlockers() && (allBubblesDone() || !hasUnfinishedNonEmptyBubble())) settle()
    }, settleMs)
  }

  const mergeMediaList = (id: string, parts: MuseMediaPart[]): boolean => {
    if (!parts.length) return false
    const prev = media.get(id) ?? []
    const accepted: MuseMediaPart[] = []
    for (const part of parts) {
      if (prev.some((existing) => isSameMediaPart(existing, part))) {
        accepted.push(part)
        continue
      }
      let ownedElsewhere = false
      for (const [otherId, otherParts] of media) {
        if (otherId !== id && otherParts.some((existing) => isSameMediaPart(existing, part))) {
          ownedElsewhere = true
          break
        }
      }
      if (!ownedElsewhere) accepted.push(part)
    }
    if (!accepted.length) return false
    const merged = mergeMediaPartsDedup(prev, accepted) ?? []
    const changed = merged.length !== prev.length || merged.some((m, idx) => {
      const b = prev[idx]
      return !b || b.path !== m.path || b.kind !== m.kind || b.name !== m.name ||
        b.imageId !== m.imageId || b.mimeType !== m.mimeType
    })
    if (changed) media.set(id, merged)
    return changed
  }

  const ensureBubble = (id: string): void => {
    if (!id) return
    if (!texts.has(id)) {
      texts.set(id, '')
      order.push(id)
    }
    if (pendingMedia.length > 0) {
      const drained = pendingMedia.splice(0, pendingMedia.length)
      mergeMediaList(id, drained)
    }
    if (pendingRichWidgets.length) {
      richWidgets.set(id, mergeRichWidgets(richWidgets.get(id), pendingRichWidgets))
      if (pendingWidgetSeq) richWidgetSequences.set(id, Math.max(pendingWidgetSeq, richWidgetSequences.get(id) ?? 0))
      pendingRichWidgets = []
      pendingWidgetSeq = 0
    }
  }

  const pushUpdate = (id: string, done: boolean): void => {
    if (working.aborted) return
    // Placeholders also populate texts. Only a real delta, snapshot or final
    // transcript should stop the missing-reply checks.
    if (threadSync) {
      if (waitingForBody && hasRealBody(id)) {
        stopReplyChecks()
      }
      if (!waitingForBody) {
        if (allBubblesDone()) {
          clearStallCheck()
        } else {
          // A later bubble may stall at its start or placeholder. Arm once
          // for that bubble, but don't let placeholder churn defer recovery.
          const currentText = hasRealBody(id) ? texts.get(id) ?? '' : ''
          if (lastBodyTexts.get(id) !== currentText) {
            lastBodyTexts.set(id, currentText)
            stallChecks = 0
            clearStallCheck()
            scheduleStallCheck()
          }
        }
      }
    }
    onUpdate({
      messageId: id,
      text: texts.get(id) ?? '',
      done,
      widgets: widgets.get(id),
      richWidgets: richWidgets.get(id),
      tools: tools.get(id),
      media: media.get(id)
    })
  }

  const mine = (p: Record<string, unknown>): boolean => {
    const session = museEventSessionId(p)
    if (session && sessionId && session !== sessionId) return false
    const device = chatEventDeviceId(p)
    return Boolean(sessionId) || !device || device === input.nodeId
  }

  const ownsUserMessage = (p: Record<string, unknown>): boolean => Boolean(ackUserMessageId) &&
    chatUserMessageId(p) === ackUserMessageId

  const appendLiveText = (id: string, chunk: string, seq: number): void => {
    const live = liveTexts.get(id) ?? { text: '', deltas: [] }
    const previous = live.text
    live.text += chunk
    live.deltas.push({ seq, text: chunk })
    liveTexts.set(id, live)
    const history = historyTexts.get(id)
    // A sequenced snapshot covers all deltas through that sequence. When no
    // sequence is available, keep both candidates until the completed text arrives.
    if (history?.seq && seq > history.seq) {
      history.text += chunk
      history.seq = seq
    } else if (threadSync && history?.seq && !seq && history.text === previous) {
      // A sequenced replace also seeds historyTexts. Once both copies agree,
      // an unsequenced account edit must advance the displayed copy as well.
      history.text = live.text
    }
    texts.set(id, history?.seq ? history.text : mergeMonotonic(live.text, history?.text ?? ''))
  }

  const applyMedia = (id: string, p: Record<string, unknown>): boolean => {
    const parsed = parseMediaParts(p)
    if (!parsed.length) return false
    const target = id || order[order.length - 1] || ''
    if (!target) {
      for (const part of parsed) {
        if (!pendingMedia.some((existing) => isSameMediaPart(existing, part))) {
          pendingMedia.push(part)
        }
      }
      return false
    }
    return mergeMediaList(target, parsed)
  }

  const upsertTool = (id: string, tool: MuseToolCall): void => {
    const prev = tools.get(id) ?? []
    let idx = prev.findIndex((t) => t.id === tool.id || t.name === tool.name)
    if (idx < 0 && tool.status !== 'running') {
      idx = prev.findLastIndex((t) => t.status === 'running')
    }
    if (idx >= 0) {
      const next = [...prev]
      const previous = prev[idx]!
      next[idx] = {
        ...previous,
        ...tool,
        id: previous.id,
        name: tool.name === 'tool_call' ? previous.name : tool.name,
        toolType: tool.toolType ?? previous.toolType,
        summary: tool.summary ?? previous.summary
      }
      tools.set(id, next)
    } else {
      tools.set(id, [...prev, tool])
    }
  }

  const applyWidgets = (id: string, p: Record<string, unknown>, eventName?: string, seq = 0): boolean => {
    const parsed = parseOptionWidgets(p)
    const rich = parseRichWidgets(p, eventName, remoteTools)
    if (!parsed.length && !rich.length) return false
    const target = id || order[order.length - 1]
    if (!target) {
      pendingRichWidgets = mergeRichWidgets(pendingRichWidgets, rich)
      if (rich.length) pendingWidgetSeq = Math.max(seq, pendingWidgetSeq)
      return false
    }
    ensureBubble(target)
    if (parsed.length) widgets.set(target, parsed)
    if (rich.length) {
      const existing = richWidgets.get(target)
      const latestSeq = richWidgetSequences.get(target) ?? 0
      richWidgets.set(target, existing && seq > 0 && seq < latestSeq ? mergeRichWidgets(rich, existing) : mergeRichWidgets(existing, rich))
      if (seq > latestSeq) richWidgetSequences.set(target, seq)
    }
    return true
  }

  const completeBubble = (id: string, p: Record<string, unknown>, seq: number): void => {
    if (!id) return
    ensureBubble(id)
    if (doneIds.has(id)) {
      const changedWidgets = applyWidgets(id, p, undefined, seq)
      const addedMedia = applyMedia(id, p)
      const nextText = finalTextIds.has(id) ? '' : assistantTextFromPayload(p)
      if (nextText) {
        texts.set(id, nextText)
        finalTextIds.add(id)
        if (seq > 0) finalSequences.set(id, Math.max(seq, finalSequences.get(id) ?? 0))
      }
      if (addedMedia || nextText || changedWidgets) pushUpdate(id, true)
      return
    }
    const status = p['status']
    if (typeof status === 'string' && status && status !== 'completed' && status !== 'complete' && status !== 'done' && status !== 'finished') {
      if (status === 'failed' || status === 'error' || status === 'cancelled' || status === 'interrupted') {
        doneIds.add(id)
        applyWidgets(id, p, undefined, seq)
        applyMedia(id, p)
        pushUpdate(id, true)
        armSettleIfIdle()
      }
      return
    }
    const final = assistantTextFromPayload(p)
    if (final) {
      texts.set(id, final)
      finalTextIds.add(id)
      if (seq > 0) finalSequences.set(id, Math.max(seq, finalSequences.get(id) ?? 0))
    }
    doneIds.add(id)
    applyWidgets(id, p, undefined, seq)
    applyMedia(id, p)
    pushUpdate(id, true)
    armSettleIfIdle()
  }

  const onThreadEvent = (event: MuseChatEvent, threadUserId: string): void => {
    if (working.aborted || !sending || !mine(event.payload)) return
    if (!started) {
      // Preserve interleaving without consuming the original 512 slots. Drop
      // excess copies, but keep tracking user boundaries on the subscription.
      if (earlyThreadCount < 128) {
        earlyEvents.push({ event, scoped: true, threadUserId })
        earlyThreadCount++
      }
      return
    }
    if (!ackUserMessageId) return
    const parent = chatParentMessageId(event.payload)
    if (parent && parent !== ackUserMessageId) return
    if (!parent && threadUserId !== ackUserMessageId && !texts.has(assistantMessageId(event.payload))) return
    onEvent(event, true)
  }
  let threadSync = input.threadSync && initialSessionId
    ? createThreadSubscription(gw, initialSessionId, capabilities, working, onThreadEvent)
    : undefined
  const ensureLateThreadSync = (): void => {
    if (!input.threadSync || !input.allowLateThreadSync) return
    if (threadSync || working.aborted || !started || !sessionId || !ackUserMessageId) return
    threadSync = createThreadSubscription(gw, sessionId, capabilities, working, onThreadEvent)
    void threadSync.prepare()
  }

  const onEvent = (e: MuseChatEvent, scoped = false): void => {
    if (working.aborted || !sending) return
    const p = e.payload
    const toolEvent = isMuseToolEvent(e.name)
    const remoteEvent = REMOTE_EVENT.test(e.name)
    const turnStatusEvent = e.name === 'task.status' || /^(?:subagent|approval)[.:_]/i.test(e.name)
    const accountStatusEvent = e.name === 'agent.status' || turnStatusEvent
    const watched =
      e.name.startsWith('delta.') ||
      e.name === 'message.user' ||
      accountStatusEvent ||
      e.name === 'message.assistant' ||
      toolEvent || remoteEvent ||
      /presentation|attachment|media|artifact/i.test(e.name)
    if (!watched || !mine(p)) return
    if (!started) {
      if (earlyEvents.length - earlyThreadCount < 512) earlyEvents.push({ event: e, scoped })
      return
    }
    const id = assistantMessageId(p)
    const parentId = chatParentMessageId(p)
    if (e.name === 'message.user') {
      if (!scoped) {
        // An unqualified user event may belong to another session on this account.
        if (ownsUserMessage(p)) sharedTurnMatches = true
        else if (!museEventSessionId(p) || museEventSessionId(p) === sessionId) {
          sharedTurnMatches = false
          pendingMedia.length = 0
          pendingRichWidgets = []
          pendingWidgetSeq = 0
        }
      }
      if (ownsUserMessage(p) && !sessionId) {
        sessionId = museEventSessionId(p)
        if (sessionId) {
          input.onSessionId?.(sessionId)
          ensureLateThreadSync()
          scheduleReplyCheck()
        }
      }
      return
    }
    // Sentinel approval detection must run BEFORE the parentId / sharedTurnMatches heuristics:
    // one concurrent unqualified message.user on the shared chat.subscribe channel sets
    // sharedTurnMatches = false, which would otherwise silence every later approval signal —
    // including ones explicitly carrying this turn's own session_id (#376 security review).
    // Fail-closed callers (external Dispatch delegation) depend on this to cancel the run.
    // Interactive callers pass no `onApprovalPending`, so their turn-ownership filtering below
    // (including same-session interleaving) stays byte-for-byte unchanged.
    let approvalNotifiedForEvent = false
    if (accountStatusEvent && isApprovalSignalEvent(e.name, p)) {
      const eventSession = museEventSessionId(p)
      // Never drop an approval signal that names this turn's own session, or an account-wide one.
      if (scoped || !eventSession || eventSession === sessionId) {
        approvalNotifiedForEvent = true
        input.onApprovalPending?.()
      }
    }
    if (turnStatusEvent && !scoped && ackUserMessageId && parentId && parentId !== ackUserMessageId) return
    if (!accountStatusEvent && !scoped && parentId && parentId !== ackUserMessageId && !texts.has(id)) return
    if (!scoped && !accountStatusEvent && !sessionId && (!parentId || parentId !== ackUserMessageId)) return
    if (!scoped && !sharedTurnMatches && !texts.has(id) && (!parentId || accountStatusEvent)) return
    if (remoteEvent && !scoped && !museEventSessionId(p) && !parentId && (!id || !texts.has(id))) return
    if (!sessionId && !accountStatusEvent && (scoped || parentId === ackUserMessageId)) {
      sessionId = museEventSessionId(p)
      if (sessionId) {
        input.onSessionId?.(sessionId)
        ensureLateThreadSync()
        scheduleReplyCheck()
      }
    }
    if (e.seq > 0) {
      const key = `${e.seq}:${e.name}:${id}`
      if (seenSequences.has(key)) return
      seenSequences.add(key)
    }
    counts[e.name] = (counts[e.name] ?? 0) + 1
    const updateWidgets = (target: string): boolean => applyWidgets(target, p, e.name, e.seq)
    if (turnStatusEvent) {
      const update = parseTaskStatus(e.name, p)
      if (update) {
        if (update.active) activeTasks.set(update.id, update.kind)
        else activeTasks.delete(update.id)
        armSettleIfIdle()
      }
      notifyApprovalPending(approvalNotifiedForEvent)
      return
    }
    if (toolEvent) {
      const toolId = remoteToolId(p, e.name)
      const target = id || (toolId ? toolMessages.get(toolId) : undefined) || order.at(-1) || ''
      if (toolId && target) toolMessages.set(toolId, target)
      updateWidgets(target)
      applyMedia(target, p)
      if (target) {
        ensureBubble(target)
        const tool = parseToolCall(e.name, p, target)
        if (tool) upsertTool(target, tool)
        pushUpdate(target, doneIds.has(target))
      }
      if (target && !doneIds.has(target)) {
        clearSettle()
        clearGrace()
      } else {
        armSettleIfIdle()
      }
      return
    }
    switch (e.name) {
      case 'delta.message_start':
        // A slower feed may replay the start after the other feed finished.
        if (!id || doneIds.has(id)) break
        ensureBubble(id)
        updateWidgets(id)
        clearSettle()
        clearGrace()
        pushUpdate(id, false)
        break
      case 'delta.text_append': {
        if (!id || doneIds.has(id)) break
        ensureBubble(id)
        const chunk = p['text']
        if (typeof chunk === 'string' && chunk) {
          appendLiveText(id, chunk, e.seq)
        } else {
          // Some gateway frames only carry the snapshot in display_text.
          const snapshot = assistantTextFromPayload(p)
          if (snapshot) {
            const merged = mergeMonotonic(texts.get(id) ?? '', snapshot)
            texts.set(id, merged)
            const live = liveTexts.get(id) ?? { text: '', deltas: [] }
            if (merged.length >= live.text.length) live.text = merged
            liveTexts.set(id, live)
          }
        }
        clearSettle()
        clearGrace()
        pushUpdate(id, false)
        break
      }
      case 'delta.text_replace': {
        if (!started || !id || doneIds.has(id)) break
        ensureBubble(id)
        if (typeof p['text'] === 'string') {
          const live = liveTexts.get(id) ?? { text: '', deltas: [] }
          // A thread snapshot may supply a prefix that never arrived live.
          // Apply ranges to the displayed copy, skipping edits it already covers.
          const snapshot = threadSync ? historyTexts.get(id) : undefined
          if (snapshot?.seq && e.seq > 0 && e.seq <= snapshot.seq) break
          const start = typeof p['start'] === 'number' ? p['start'] : undefined
          const end = typeof p['end'] === 'number' ? p['end'] : undefined
          live.text = applyMuseTextReplace(snapshot ? texts.get(id) ?? live.text : live.text, p)
          live.deltas.push({ seq: e.seq, text: p['text'], replace: true, start, end })
          liveTexts.set(id, live)
          if (e.seq > 0 || snapshot) historyTexts.set(id, { text: live.text, seq: e.seq || snapshot?.seq || 0 })
          texts.set(id, live.text)
        }
        clearSettle()
        clearGrace()
        pushUpdate(id, false)
        break
      }
      case 'delta.placeholder': {
        if (!id || doneIds.has(id)) break
        ensureBubble(id)
        updateWidgets(id)
        if (!texts.get(id)) {
          const placeholder = chatPlaceholderText(p)
          if (placeholder) texts.set(id, placeholder)
        }
        clearSettle()
        clearGrace()
        pushUpdate(id, false)
        break
      }
      case 'delta.presentation': {
        if (!started) break
        const targetId = id || order[order.length - 1] || ''
        updateWidgets(targetId)
        if (targetId) {
          ensureBubble(targetId)
          applyMedia(targetId, p)
          if (!texts.get(targetId)) {
            const t = assistantTextFromPayload(p)
            if (t) texts.set(targetId, t)
          }
          if (doneIds.has(targetId)) armSettleIfIdle()
          else {
            clearSettle()
            clearGrace()
          }
          pushUpdate(targetId, doneIds.has(targetId))
        } else {
          applyMedia('', p)
        }
        break
      }
      case 'delta.message_done':
      case 'message.assistant': {
        if (!started) break
        if (!id) break
        completeBubble(id, p, e.seq)
        break
      }
      case 'agent.status': {
        const act = parseAgentStatus(p)
        lastActivity = act.code
        lastActivityText = act.text ?? ''
        lastSubagents = act.subagents
        if (p['count'] !== undefined && p['count'] !== null && act.subagents === 0) {
          for (const [taskId, kind] of activeTasks) {
            if (kind === 'subagent') activeTasks.delete(taskId)
          }
        }
        if (act.busy || act.subagents > 0 || hasPendingApproval()) {
          clearSettle()
          // Busy heartbeats must not extend an armed grace timer, but clearing a
          // blocker (approval resolved / subagents done) while still busy arms it.
          if (hasPostReplyBlockers() || !allBubblesDone()) clearGrace()
          else if (!graceTimer) armPostReplyGrace()
        } else if (started && (doneIds.size > 0 || order.length > 0)) {
          if (!allBubblesDone() && hasUnfinishedNonEmptyBubble()) {
            clearSettle()
            if (!graceTimer) armUnfinishedIdleGrace()
          } else {
            armSettleIfIdle(true)
          }
        }
        notifyApprovalPending(approvalNotifiedForEvent)
        break
      }
      default: {
        // Catch-all for presentation / attachment / media / artifact events
        if (!started) break
        const targetId = id || order[order.length - 1] || ''
        const changedWidgets = updateWidgets(targetId)
        const added = applyMedia(targetId, p)
        if ((changedWidgets || added) && targetId) {
          if (doneIds.has(targetId)) armSettleIfIdle()
          else {
            clearSettle()
            clearGrace()
          }
          pushUpdate(targetId, doneIds.has(targetId))
        }
        break
      }
    }
  }

  // The gateway can drop mid-reply. The server keeps generating; after the
  // reconnect + re-subscribe, deltas resume and message_done carries the full
  // transcript, so wait for recovery instead of failing straight away.
  // Deltas emitted while the socket was down are not replayed, so once the
  // gateway is back, backfill the in-flight reply from chat.history.
  let gapTimer: ReturnType<typeof setTimeout> | null = null
  let backfilling = false
  const applyHistoryRows = (rows: HistoryRow[]): void => {
    for (const row of rows) {
      if (working.aborted) return
      if (!row.id) continue
      ensureBubble(row.id)
      const previous = texts.get(row.id) ?? ''
      const prior = historyTexts.get(row.id)
      const live = liveTexts.get(row.id)
      let seq = row.seq ?? 0
      let snapshot = row.text
      if (!row.completed && seq && snapshot && live) {
        for (const delta of live.deltas) {
          if (delta.seq <= seq) continue
          snapshot = delta.replace ? applyMuseTextReplace(snapshot, delta) : snapshot + delta.text
          seq = delta.seq
        }
      }
      if (snapshot && (!prior || !prior.seq || seq >= prior.seq)) {
        historyTexts.set(row.id, { text: mergeMonotonic(prior?.text ?? '', snapshot), seq })
      }
      const history = historyTexts.get(row.id)?.text ?? ''
      const liveFinalSeq = finalSequences.get(row.id)
      const supersededByLive = liveFinalSeq !== undefined && (!row.seq || row.seq <= liveFinalSeq)
      const authoritative = !supersededByLive && Boolean(row.completed && row.text && (!prior?.seq || !row.seq || row.seq >= prior.seq))
      // A placeholder can be longer than the first real streaming snapshot.
      const baseline = live?.text ?? (threadSync && snapshot ? '' : previous)
      const merged = authoritative ? row.text
        : finalTextIds.has(row.id) || doneIds.has(row.id) ? previous : mergeMonotonic(baseline, history)
      if (authoritative) {
        finalTextIds.add(row.id)
        if (row.seq) finalSequences.set(row.id, Math.max(row.seq, finalSequences.get(row.id) ?? 0))
      }
      let changed = false
      if (merged !== texts.get(row.id)) {
        texts.set(row.id, merged)
        changed = true
      }
      if (row.widgets?.length) {
        widgets.set(row.id, row.widgets)
        changed = true
      }
      if (row.richWidgets?.length) {
        const liveWidgets = richWidgets.get(row.id)
        const older = liveWidgets && row.seq && row.seq < (richWidgetSequences.get(row.id) ?? 0)
        richWidgets.set(row.id, older ? mergeRichWidgets(row.richWidgets, liveWidgets) : mergeRichWidgets(liveWidgets, row.richWidgets))
        changed = true
      }
      if (row.media?.length && mergeMediaList(row.id, row.media)) {
        changed = true
      }
      if (row.completed && !doneIds.has(row.id)) {
        doneIds.add(row.id)
        pushUpdate(row.id, true)
        armSettleIfIdle()
      } else if (changed) {
        pushUpdate(row.id, doneIds.has(row.id))
      }
    }
  }

  const clearGap = (): void => {
    if (gapTimer) {
      clearTimeout(gapTimer)
      gapTimer = null
    }
  }

  let historyRead: Promise<void> | undefined
  const recoverHistory = (): Promise<void> => {
    if (historyRead) return historyRead
    const read = recoverHistoryOnce().finally(() => {
      if (historyRead === read) historyRead = undefined
    })
    historyRead = read
    return read
  }

  const recoverHistoryOnce = async (): Promise<void> => {
    if (working.aborted || !started || !sessionId || !gw.isReady()) return
    const hist = await abortable(working, () => gw.request('chat.history', { session_id: sessionId, limit: 50 }, 5_000, working))
    if (working.aborted) return
    const missingBody = threadSync && waitingForBody
    applyHistoryRows(historyAssistantsAfterTurn(hist, {
      ackUserMessageId,
      knownAssistantIds: new Set(order),
      turnStartedAtMs,
      strictSessionId: (threadSync || (input.threadSync && !ackUserMessageId)) ? sessionId : undefined,
      ...(input.strictTurnHistory ? { strictPostTurn: true } : {})
    }))
    // A streaming snapshot may be the only reply we ever see. Give it the
    // usual idle grace. Its initial read coalesces with this very request.
    if (missingBody && !waitingForBody && !working.aborted && !graceTimer && canSalvageUnfinishedIdle()) {
      armUnfinishedIdleGrace()
    }
  }

  // Reconnect backfill owns polling while it runs. All paths share historyRead,
  // including an idle rescue or final reconciliation during a pending check.
  let replyChecks = 0
  let stallChecks = 0
  const scheduleReplyCheck = (): void => {
    if (replyTimer || !threadSync || !ackUserMessageId || !waitingForBody || working.aborted || replyChecks >= 12) return
    const wait = [2200, 2000, 2600, 3500, 5000, 8000][replyChecks] ?? 12000
    replyTimer = setTimeout(async () => {
      replyTimer = undefined
      if (working.aborted || !waitingForBody) return
      if (!backfilling && !hasPostReplyBlockers() && gw.isReady()) {
        replyChecks++
        await recoverHistory().catch(() => undefined)
      }
      scheduleReplyCheck()
    }, wait)
  }

  const scheduleStallCheck = (): void => {
    if (stallTimer || !threadSync || !ackUserMessageId || waitingForBody || allBubblesDone() || working.aborted || stallChecks >= 12) return
    const wait = [MUSE_STALL_RECOVERY_MS, MUSE_STALL_RECOVERY_MS, 15_000, 20_000, 30_000][Math.max(0, stallChecks - 1)] ?? 30_000
    stallTimer = setTimeout(async () => {
      stallTimer = undefined
      if (working.aborted || waitingForBody || allBubblesDone()) return
      if (!backfilling && !hasPostReplyBlockers() && gw.isReady()) {
        stallChecks++
        await recoverHistory().catch(() => undefined)
      }
      scheduleStallCheck()
    }, wait)
  }

  const backfill = async (): Promise<void> => {
    if (backfilling || !started) return
    backfilling = true
    try {
      await delay(400, undefined, { signal: working })
      while (!working.aborted && gw.isReady()) {
        await recoverHistory().catch(() => undefined)
        if (working.aborted) return
        if (order.length && order.every((id) => doneIds.has(id)) && isMuseIdleActivity(lastActivity) && !hasPostReplyBlockers()) {
          settle()
          return
        }
        if (!order.some((id) => !doneIds.has(id)) && isMuseIdleActivity(lastActivity)) return
        await delay(2000, undefined, { signal: working })
      }
    } catch {
      /* The turn ended during the retry delay. */
    } finally {
      backfilling = false
    }
  }

  const onResumed = (): void => {
    clearGap()
    void threadSync?.prepare()
    void backfill()
  }
  const onEnded = (): void => {
    if (!gapTimer) {
      gapTimer = setTimeout(() => fail(new Error('Muse gateway did not recover mid-reply')), opts.recoverMs ?? 60_000)
    }
  }
  let sendHandle: SubscriptionHandle | undefined
  const releasedHandles = new WeakSet<SubscriptionHandle>()
  const cancelUpstream = (id: string): void => {
    if (!dispatched || !id || input.canCancel?.() === false) return
    void gw.request('chat.cancel', { session_id: id }, 5_000).catch(() => undefined)
  }
  const onAbort = (): void => {
    stopReplyChecks()
    clearStallCheck()
    threadSync?.dispose()
    if (isMuseStop(signal)) cancelUpstream(sessionId)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let ack: Record<string, unknown> = {}
  try {
    await abortable(signal, () => gw.connect())
    await abortable(signal, () => channel.ensure())
    const beforeSend = input.beforeSend
    if (beforeSend) await abortable(signal, () => beforeSend(signal))
    channel.on('event', onEvent)
    channel.on('ended', onEnded)
    channel.on('resumed', onResumed)
    const params: Record<string, unknown> = {
      items: buildChatStreamItems(input.text, input.items),
      node_id: input.nodeId,
      capabilities
    }
    if (initialSessionId) params['session_id'] = initialSessionId
    if (input.messageOrigin) params['message_origin'] = input.messageOrigin
    sending = true
    let sendAttempt = 0
    const openSend = async (sendParams: Record<string, unknown>): Promise<{ handle: SubscriptionHandle; value: Record<string, unknown> }> => {
      const attempt = ++sendAttempt
      const handle = await abortable(signal, async () => {
        const h = await gw.subscribe('chat.stream', sendParams, (raw) => {
          // A rejected stream must not bind its session to the fresh retry.
          if (attempt !== sendAttempt) return
          const event = chatEvent(raw)
          if (event) onEvent(event, true)
        }, signal, () => { dispatched = true })
        sendHandle = h
        if (signal.aborted) releaseSendHandle(h)
        return h
      })
      try {
        const value = await abortable(signal, () => handle.ack)
        return { handle, value }
      } catch (error) {
        releaseSendHandle(handle)
        if (sendHandle === handle) sendHandle = undefined
        throw error
      }
    }
    if (threadSync) await threadSync.prepare()
    let sent: { handle: SubscriptionHandle; value: Record<string, unknown> }
    try {
      sent = await openSend(params)
    } catch (error) {
      if (
        !initialSessionId ||
        input.allowSessionFallback === false ||
        !isMuseSessionLifecycleError(error) ||
        signal.aborted
      ) {
        throw error
      }
      // Rejected before ACK, so the user turn was not accepted: safe to retry
      // once as a fresh draft and adopt the newly allocated session_id (#255).
      threadSync?.dispose()
      threadSync = undefined
      earlyEvents.length = 0
      earlyThreadCount = 0
      seenSequences.clear()
      dispatched = false
      sessionId = ''
      delete params['session_id']
      sent = await openSend(params)
    }
    const h = sent.handle
    ack = sent.value
    const { sessionId: ackSession, userMessageId } = chatAckIds(ack)
    ackUserMessageId = userMessageId
    if (ack['ok'] === false || (!ackUserMessageId && !ackSession)) throw new Error('Muse did not acknowledge this send')
    if (sessionId && ackSession && ackSession !== sessionId) throw new Error('Muse acknowledged a different chat session')
    sessionId ||= ackSession
    if (input.strictTurnHistory && !ackUserMessageId) {
      // Fail closed (#376 security review): without the ACKed user message id, `recoverHistory`
      // cannot prove which rows belong to this turn. Cancel the run upstream and abort before
      // `started` is set so no events or `chat.history` rows are ever collected.
      cancelUpstream(sessionId)
      throw new Error(MUSE_ACK_MISSING_MESSAGE_ID)
    }
    started = true
    if (!ackUserMessageId) threadSync?.dispose()
    else ensureLateThreadSync()
    input.onAck?.(sessionId || undefined)
    sharedTurnMatches = !earlyEvents.some(({ event, scoped }) => !scoped && event.name === 'message.user' && mine(event.payload))
    for (const { event, scoped, threadUserId } of earlyEvents) {
      if (threadUserId !== undefined) onThreadEvent(event, threadUserId)
      else onEvent(event, scoped)
    }
    earlyEvents.length = 0
    scheduleReplyCheck()
    await abortable(signal, () => finished)
    stopReplyChecks()
    clearStallCheck()
    threadSync?.dispose()
    releaseSendHandle(h)
    await abortable(signal, recoverHistory).catch(() => signal.throwIfAborted())
    for (const id of order) if (!doneIds.has(id)) pushUpdate(id, true)
  } catch (error) {
    if (signal.reason === MUSE_STREAM_SUPERSEDED) throw new Error('Muse turn superseded')
    if (isMuseStop(signal)) throw new DOMException('Muse turn stopped', 'AbortError')
    throw error
  } finally {
    cleanup.abort()
    stopReplyChecks()
    clearStallCheck()
    threadSync?.dispose()
    earlyEvents.length = 0
    signal.removeEventListener('abort', onAbort)
    ownDeadline?.dispose()
    clearSettle()
    clearGrace()
    clearGap()
    channel.off('event', onEvent)
    channel.off('ended', onEnded)
    channel.off('resumed', onResumed)
    if (sendHandle) releaseSendHandle(sendHandle)
  }

  function releaseSendHandle(handle: SubscriptionHandle): void {
    if (releasedHandles.has(handle)) return
    releasedHandles.add(handle)
    if (isMuseStop(signal) && !sessionId) {
      // A new session has no safe cancel target until this send's ACK arrives.
      const lateAck = AbortSignal.timeout(30_000)
      void abortable(lateAck, () => handle.ack).then((value) => {
        cancelUpstream(chatAckSessionId(value))
      }, () => undefined).finally(() => handle.cancel()).catch(() => undefined)
    } else {
      handle.cancel()
    }
  }

  const widgetsByMessageId: Record<string, MuseOptionWidget[]> = {}
  for (const [id, list] of widgets) widgetsByMessageId[id] = list
  const richWidgetsByMessageId: Record<string, MuseRichWidget[]> = {}
  for (const [id, list] of richWidgets) richWidgetsByMessageId[id] = list
  return {
    ack,
    sessionId: sessionId || undefined,
    assistantMessageIds: order,
    text: order.map((id) => texts.get(id) ?? '').filter(Boolean).join('\n\n'),
    eventCounts: counts,
    widgetsByMessageId,
    richWidgetsByMessageId
  }
}

/**
 * Persist option selection then send the chosen label as a user turn.
 */
export async function selectOptionWidget(
  gw: MuseNativeGateway,
  channel: MuseChatChannel,
  input: {
    nodeId: string
    sessionId?: string
    hostMessageId: string
    widget: MuseOptionWidget
    selectedText: string
    optionIndex: number
    onAck?: StreamChatInput['onAck']
    onSessionId?: StreamChatInput['onSessionId']
    canCancel?: StreamChatInput['canCancel']
  },
  onUpdate: (u: ChatStreamUpdate) => void,
  opts?: { timeoutMs?: number; settleMs?: number; postReplyGraceMs?: number; signal?: AbortSignal; deadline?: AbortSignal }
): Promise<ChatStreamResult> {
  const mutationId = randomUUID()
  return streamChat(
    gw,
    channel,
    {
      text: input.selectedText,
      nodeId: input.nodeId,
      sessionId: input.sessionId,
      // Option replies can arrive exclusively on the session feed, just like typed turns.
      threadSync: true,
      allowLateThreadSync: true,
      onAck: input.onAck,
      onSessionId: input.onSessionId,
      canCancel: input.canCancel,
      beforeSend: (signal) => gw.request('widgets.state.set', {
        widget_id: input.widget.widgetId,
        base_version: input.widget.baseVersion,
        mutation_id: mutationId,
        state: { selectedText: input.selectedText }
      }, undefined, signal).catch(() => undefined),
      messageOrigin: {
        kind: 'options_widget',
        widget_id: input.widget.widgetId,
        message_id: input.hostMessageId,
        option_index: input.optionIndex,
        interaction_id: randomUUID()
      }
    },
    onUpdate,
    opts
  )
}
