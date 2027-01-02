import { getBotHubBridge } from '../meta-muse/electronBridge'
import {
  FO_ERROR_BRIDGE_UNAVAILABLE,
  FO_ERROR_TASK_FAILED,
  FO_MAX_CONSECUTIVE_POLL_FAILURES,
  FO_MIN_POLL_INTERVAL_MS,
  FO_POLL_BACKOFF_BASE_MS,
  FO_POLL_BACKOFF_MAX_MS,
  FO_POLL_WAIT_SECONDS,
  FO_REPLY_DEADLINE_MS,
  type FoAskResult
} from '@shared/fo'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'
import type { FoBridge } from '@shared/bridge'

/** Stop waiting in the renderer; the IPC and Fo task may still finish remotely. */
function waitLocally<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
    if (signal.aborted) onAbort()
  })
}

/** Abort-aware delay; rejects immediately with the abort reason when stopped. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isAuthFailure(status: number): boolean {
  return status === 401 || status === 403
}

function isRetryablePollFailure(status: number): boolean {
  return status === 429 || status >= 500 || status === 0
}

/** Exponential backoff (2s, 4s, 8s, 16s, 30s) with up to 25% jitter, capped at 30s. */
export function foPollBackoffMs(consecutiveFailures: number, random: () => number = Math.random): number {
  const exponential = FO_POLL_BACKOFF_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1)
  const base = Math.min(FO_POLL_BACKOFF_MAX_MS, exponential)
  const jitter = Math.floor(base * 0.25 * random())
  return Math.min(FO_POLL_BACKOFF_MAX_MS, base + jitter)
}

/**
 * Fo by Wajo adapter.
 *
 * Sending calls `ask_fo` through Main (the API key never reaches the
 * renderer). `ask_fo` waits server-side; while the turn is `working` we poll
 * `get_fo_reply` — re-asking would start a second task — and report each poll
 * as live activity so the reply watchdog never treats an active turn as idle.
 * The Fo conversation id is the BotArk session id and is handed to the store
 * as soon as `ask_fo` accepts the turn, so Stop or a restart keeps the thread.
 */
export class FoAdapter implements PlatformAdapter {
  readonly id = 'fo' as const
  readonly name = 'Fo'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  private readonly conversationByAccount = new Map<string, string>()
  /** Bumped by `clearConversation` so a turn started earlier cannot re-cache its thread. */
  private readonly conversationEpochByAccount = new Map<string, number>()

  private bridge(): FoBridge {
    const bridge = getBotHubBridge()?.fo
    if (!bridge) throw new AdapterError('not-connected', FO_ERROR_BRIDGE_UNAVAILABLE)
    return bridge
  }

  /** Last Fo conversation remembered for an account (hydrated from Main on connect/list). */
  getConversationId(accountId: string): string | undefined {
    return this.conversationByAccount.get(accountId)
  }

  /** Forget the in-memory conversation so the next send starts a fresh Fo thread. */
  clearConversation(accountId: string): void {
    this.conversationByAccount.delete(accountId)
    this.conversationEpochByAccount.set(accountId, (this.conversationEpochByAccount.get(accountId) ?? 0) + 1)
  }

  private rememberAuth(accountId: string, item: { displayName?: string; handle?: string; conversationId?: string }): void {
    this.accounts.set(accountId, {
      id: accountId,
      platformId: 'fo',
      displayName: item.displayName ?? 'Fo',
      handle: item.handle ?? 'Fo · Wajo'
    })
    if (item.conversationId) this.conversationByAccount.set(accountId, item.conversationId)
    else this.conversationByAccount.delete(accountId)
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    try {
      const list = await this.bridge().listAccounts()
      const live = new Set<string>()
      for (const item of list) {
        if (!item.signedIn) continue
        live.add(item.accountId)
        this.rememberAuth(item.accountId, item)
      }
      for (const id of new Set([...this.accounts.keys(), ...this.conversationEpochByAccount.keys()])) {
        if (!live.has(id)) {
          this.accounts.delete(id)
          this.statuses.delete(id)
          this.conversationByAccount.delete(id)
          this.conversationEpochByAccount.delete(id)
        }
      }
      return [...this.accounts.values()]
    } catch {
      return []
    }
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    const status = await this.bridge().authStatus(accountId)
    if (status.signedIn) this.rememberAuth(accountId, status)
    else {
      this.accounts.delete(accountId)
      this.conversationByAccount.delete(accountId)
    }
    const next: ConnectionStatus = status.signedIn ? 'online' : 'offline'
    this.setStatus(accountId, next, status.detail)
    return next
  }

  async disconnect(accountId: string): Promise<void> {
    // Non-destructive: the stored key and remembered conversation stay in Main.
    this.setStatus(accountId, 'offline')
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    const bridge = this.bridge()
    const startedEpoch = this.conversationEpochByAccount.get(message.accountId) ?? 0
    const cacheConversation = (id: string | undefined) => {
      if (!id) return
      if ((this.conversationEpochByAccount.get(message.accountId) ?? 0) !== startedEpoch) return
      this.conversationByAccount.set(message.accountId, id)
    }
    const askStartedAt = Date.now()
    const asked = await waitLocally(bridge.ask({
      accountId: message.accountId,
      text: message.text,
      conversationId: message.sessionId,
      newConversation: !message.sessionId
    }), message.signal)
    message.signal?.throwIfAborted()
    if (!asked.ok) {
      if (isAuthFailure(asked.status)) this.setStatus(message.accountId, 'offline', asked.message)
      throw new AdapterError(isAuthFailure(asked.status) ? 'not-connected' : 'network', asked.message)
    }
    const acceptedAt = Date.now()
    const conversationId = asked.conversationId ?? message.sessionId
    cacheConversation(conversationId)
    // Hand the Fo conversation id to the store immediately so Stop / restart keeps the thread.
    message.onAccepted?.(conversationId)
    this.setStatus(message.accountId, 'busy')
    this.emitWorking(message, conversationId, asked.status === 'working' ? asked.reply : undefined)

    let keyRejected = false
    try {
      let turn = asked
      const deadline = Date.now() + FO_REPLY_DEADLINE_MS
      let consecutiveFailures = 0
      let lastRequestAt = askStartedAt
      const timedOut = (sessionId: string | undefined): SendReceipt => ({
        messageId: `fo-${acceptedAt}`,
        acceptedAt,
        sessionId,
        noReply: true
      })
      while (turn.status === 'working') {
        const activeConversationId = turn.conversationId ?? conversationId
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) return timedOut(activeConversationId)
        // Space every poll — including the first one after an instantly-`working`
        // ask_fo — by at least FO_MIN_POLL_INTERVAL_MS so we never tight-loop.
        const waitMs = FO_MIN_POLL_INTERVAL_MS - (Date.now() - lastRequestAt)
        if (waitMs > 0) {
          await sleepAbortable(Math.min(waitMs, remainingMs), message.signal)
          if (deadline - Date.now() <= 0) return timedOut(activeConversationId)
        }
        message.signal?.throwIfAborted()
        lastRequestAt = Date.now()
        let next: FoAskResult
        try {
          next = await waitLocally(bridge.reply({
            accountId: message.accountId,
            conversationId: activeConversationId,
            waitSeconds: FO_POLL_WAIT_SECONDS
          }), message.signal)
        } catch (error) {
          message.signal?.throwIfAborted()
          next = { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
        }
        message.signal?.throwIfAborted()
        if (!next.ok) {
          if (isAuthFailure(next.status)) {
            keyRejected = true
            throw new AdapterError('not-connected', next.message)
          }
          if (!isRetryablePollFailure(next.status)) throw new AdapterError('no-reply', next.message)
          consecutiveFailures += 1
          const leftMs = deadline - Date.now()
          if (consecutiveFailures >= FO_MAX_CONSECUTIVE_POLL_FAILURES || leftMs <= 0) {
            throw new AdapterError('no-reply', next.message)
          }
          await sleepAbortable(Math.min(foPollBackoffMs(consecutiveFailures), leftMs), message.signal)
          continue
        }
        consecutiveFailures = 0
        turn = next
        cacheConversation(turn.conversationId)
        if (turn.status === 'working') {
          this.emitWorking(message, turn.conversationId ?? conversationId, turn.reply)
        }
      }
      message.signal?.throwIfAborted()
      if (turn.status === 'failed') {
        throw new AdapterError('no-reply', turn.reply ?? FO_ERROR_TASK_FAILED)
      }
      const text = (turn.reply ?? '').trim()
      if (text) {
        const incoming: IncomingMessage = {
          id: `fo_${turn.conversationId ?? conversationId ?? acceptedAt}_${acceptedAt}`,
          conversationId: message.conversationId,
          sessionId: turn.conversationId ?? conversationId,
          accountId: message.accountId,
          text,
          createdAt: Date.now()
        }
        this.emit({ type: 'message', message: incoming })
      }
      return {
        messageId: `fo-${acceptedAt}`,
        acceptedAt,
        sessionId: turn.conversationId ?? conversationId,
        noReply: !text
      }
    } finally {
      this.emit({
        type: 'activity',
        sessionId: conversationId,
        accountId: message.accountId,
        activity: { code: 'idle', text: null, emoji: null, agentId: null, subagents: 0, busy: false }
      })
      this.emit({
        type: 'typing',
        conversationId: message.conversationId,
        sessionId: conversationId,
        accountId: message.accountId,
        isTyping: false
      })
      this.setStatus(message.accountId, keyRejected ? 'offline' : 'online')
    }
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  private emitWorking(message: OutgoingMessage, sessionId: string | undefined, progress?: string): void {
    this.emit({
      type: 'typing',
      conversationId: message.conversationId,
      sessionId,
      accountId: message.accountId,
      isTyping: true
    })
    this.emit({
      type: 'activity',
      sessionId,
      accountId: message.accountId,
      activity: {
        code: 'fo-working',
        text: progress?.trim() || null,
        emoji: null,
        agentId: null,
        subagents: 0,
        busy: true
      }
    })
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[fo] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }
}

export function createFoAdapter(): FoAdapter {
  return new FoAdapter()
}
