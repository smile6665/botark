import { createId } from '@shared/id'
import { splitGeminiWebFollowUps, withGeminiWebFollowUpsWidget } from '@shared/geminiWebMarkup'
import { validateGeminiWebAttachments } from '../../main/gemini-web/geminiWebAttachments'
import type { GeminiWebTurnEvent } from '../../main/gemini-web/geminiWebProtocol'
import { thoughtTools } from '../gemini/adapter'
import { getBotHubBridge } from '../meta-muse/electronBridge'
import { statusAfterSendFailure } from '../sendFailure'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type MuseToolCall,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'

interface TurnOutcome {
  hasReply: boolean
  sessionId?: string
}

interface PendingTurn {
  id: string
  conversationId: string
  isNewSession: boolean
  acceptedAt?: number
  acceptedSessionId?: string
  resolvedSessionId?: string
  hasReply: boolean
  onAccepted?: (sessionId?: string) => void
  onSessionResolved?: (sessionId: string) => void
  resolve: (outcome: TurnOutcome) => void
  reject: (error: AdapterError) => void
  cleanupAbort?: () => void
}

function mergeThoughtTools(id: string, thought?: string, tools?: MuseToolCall[], done = false): MuseToolCall[] | undefined {
  if (tools?.length) {
    return tools.map((tool) => (done && tool.status === 'running' ? { ...tool, status: 'completed' as const } : tool))
  }
  return thoughtTools(id, thought, done)
}

/**
 * Gemini Web (`https://gemini.google.com/`) adapter.
 *
 * Coexists alongside the `gemini` AI Studio API Key adapter. Uses Google sign-in
 * inside an isolated Electron partition and streams BardChatUi `StreamGenerate`
 * replies through the main-process `geminiWeb` bridge.
 */
export class GeminiWebAdapter implements PlatformAdapter {
  readonly id = 'gemini-web' as const
  readonly name = 'Gemini Web'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  private readonly pendingTurns = new Map<string, PendingTurn>()
  private bridgeUnsub: Unsubscribe | null = null

  constructor() {
    this.bindBridgeEvents()
  }

  private bindBridgeEvents(): void {
    const b = getBotHubBridge()
    if (!b?.geminiWeb || this.bridgeUnsub) return
    this.bridgeUnsub = b.geminiWeb.onEvent((event) => this.handleMainEvent(event))
  }

  private handleMainEvent(event: GeminiWebTurnEvent): void {
    if (event.type === 'login') {
      if (event.signedIn) {
        this.emit({
          type: 'login',
          accountId: event.accountId,
          signedIn: true,
          handle: event.handle,
          displayName: event.displayName
        })
        this.upsertAccount(event.accountId, {
          displayName: event.displayName,
          handle: event.handle
        })
        this.setStatus(event.accountId, 'online')
        return
      }
      const err = new AdapterError('not-connected', 'Signed out of Gemini Web')
      this.rejectPendingTurn(event.accountId, err)
      this.emit({
        type: 'login',
        accountId: event.accountId,
        signedIn: false,
        windowClosed: event.windowClosed
      })
      this.setStatus(event.accountId, 'offline')
      return
    }

    const turn = this.pendingTurns.get(event.accountId)
    if (event.type === 'activity') {
      if (event.messageId && (!turn || event.messageId !== turn.id)) return
      if (turn && event.sessionId) {
        this.resolveTurnSession(turn, event.sessionId)
      }
      // Keep the waiting-confirmation cue visible while a new session has not yet bound its c_* ID.
      if (
        turn &&
        turn.isNewSession &&
        !turn.resolvedSessionId &&
        event.busy &&
        event.activityCode === 'thinking' &&
        !event.activityText
      ) {
        if (this.getStatus(event.accountId) !== 'busy') {
          this.setStatus(event.accountId, 'busy')
        }
        return
      }
      this.emit({
        type: 'activity',
        accountId: event.accountId,
        activity: {
          code: event.activityCode,
          text: event.activityText ?? null,
          emoji: null,
          agentId: null,
          subagents: 0,
          busy: event.busy
        }
      })
      if (event.busy && this.getStatus(event.accountId) !== 'busy') {
        this.setStatus(event.accountId, 'busy')
      }
      return
    }

    if (!turn || event.messageId !== turn.id) return

    if (event.type === 'accepted') {
      this.acceptTurn(turn, event.sessionId)
      return
    }

    if (event.error) {
      this.resolveTurnSession(turn, event.sessionId)
      const replyId = event.replyId || `geminiweb_reply_${turn.id}`
      const parsedMarkup = splitGeminiWebFollowUps(event.text, 'final')
      const richWidgets = withGeminiWebFollowUpsWidget(
        `${replyId}_followups`,
        event.richWidgets,
        parsedMarkup.followUps
      )
      const tools = mergeThoughtTools(replyId, event.thought, event.tools, true)
      const hasContent = Boolean(parsedMarkup.text || tools?.length || event.media?.length || richWidgets?.length)
      if (hasContent) {
        turn.hasReply = true
        this.acceptTurn(turn, event.sessionId)
        this.emit({
          type: 'message_delta',
          sessionId: event.sessionId || turn.acceptedSessionId || turn.resolvedSessionId,
          messageId: replyId,
          conversationId: turn.conversationId,
          accountId: event.accountId,
          text: parsedMarkup.text,
          tools,
          media: event.media,
          richWidgets
        })
      }
      const wasAccepted = turn.acceptedAt !== undefined
      const failure = this.sendError(event.error.status, event.error.message, wasAccepted, event.error.code)
      this.clearTurn(event.accountId, turn)
      this.emit({ type: 'typing', conversationId: turn.conversationId, accountId: event.accountId, isTyping: false })
      this.emitIdle(event.accountId)
      turn.reject(failure)
      this.setStatus(event.accountId, statusAfterSendFailure(failure), failure.message)
      return
    }
    this.acceptTurn(turn, event.sessionId)

    const replyId = event.replyId || `geminiweb_reply_${turn.id}`
    const parsedMarkup = splitGeminiWebFollowUps(event.text, event.done ? 'final' : 'streaming')
    const richWidgets = withGeminiWebFollowUpsWidget(
      `${replyId}_followups`,
      event.richWidgets,
      parsedMarkup.followUps
    )
    const tools = mergeThoughtTools(replyId, event.thought, event.tools, event.done)
    const hasContent = Boolean(parsedMarkup.text || tools?.length || event.media?.length || richWidgets?.length)
    if (hasContent) turn.hasReply = true

    this.emit({
      type: 'typing',
      sessionId: event.sessionId,
      conversationId: turn.conversationId,
      accountId: event.accountId,
      isTyping: !event.done
    })

    if (!event.done && hasContent) {
      this.emit({
        type: 'message_delta',
        sessionId: event.sessionId,
        messageId: replyId,
        conversationId: turn.conversationId,
        accountId: event.accountId,
        text: parsedMarkup.text,
        tools,
        media: event.media,
        richWidgets
      })
    }

    if (event.done) {
      this.clearTurn(event.accountId, turn)
      this.emitIdle(event.accountId)
      if (hasContent) {
        this.emit({
          type: 'message',
          message: {
            id: replyId,
            sessionId: event.sessionId,
            conversationId: turn.conversationId,
            accountId: event.accountId,
            text: parsedMarkup.text,
            createdAt: Date.now(),
            tools,
            media: event.media,
            richWidgets
          }
        })
      }
      this.setStatus(event.accountId, 'online')
      turn.resolve({ hasReply: turn.hasReply, sessionId: event.sessionId || turn.acceptedSessionId })
    }
  }

  private upsertAccount(accountId: string, patch?: { displayName?: string; handle?: string; avatarUrl?: string }): void {
    const existing = this.accounts.get(accountId)
    this.accounts.set(accountId, {
      id: accountId,
      platformId: 'gemini-web',
      displayName: patch?.displayName ?? existing?.displayName ?? 'Gemini Web',
      handle: patch?.handle ?? existing?.handle ?? accountId,
      avatarUrl: patch?.avatarUrl ?? existing?.avatarUrl
    })
  }

  private resolveTurnSession(turn: PendingTurn, sessionId?: string): void {
    if (!sessionId) return
    if (!turn.acceptedSessionId) turn.acceptedSessionId = sessionId
    if (!turn.resolvedSessionId) {
      turn.resolvedSessionId = sessionId
      turn.onSessionResolved?.(sessionId)
    }
  }

  private emitWaitingConfirmation(accountId: string, text: string): void {
    this.emit({
      type: 'activity',
      accountId,
      activity: { code: 'waiting-confirmation', text, emoji: null, agentId: null, subagents: 0, busy: true }
    })
  }

  private acceptTurn(turn: PendingTurn, sessionId?: string): void {
    const hadSession = Boolean(turn.resolvedSessionId)
    this.resolveTurnSession(turn, sessionId)
    if (turn.acceptedAt !== undefined) {
      if (!hadSession && turn.resolvedSessionId) {
        const accountId = this.findTurnAccountId(turn)
        if (accountId) {
          this.emit({
            type: 'activity',
            accountId,
            activity: { code: 'generating', text: null, emoji: null, agentId: null, subagents: 0, busy: true }
          })
        }
      }
      return
    }
    turn.acceptedAt = Date.now()
    if (!turn.acceptedSessionId) {
      const accountId = this.findTurnAccountId(turn)
      if (accountId) this.emitWaitingConfirmation(accountId, '等待云端确认会话…')
    } else if (!hadSession) {
      const accountId = this.findTurnAccountId(turn)
      if (accountId) {
        this.emit({
          type: 'activity',
          accountId,
          activity: { code: 'generating', text: null, emoji: null, agentId: null, subagents: 0, busy: true }
        })
      }
    }
    turn.onAccepted?.(turn.acceptedSessionId)
  }

  private findTurnAccountId(turn: PendingTurn): string | undefined {
    for (const [accountId, active] of this.pendingTurns) {
      if (active === turn) return accountId
    }
    return undefined
  }

  private sendError(status: number, message: string, accepted: boolean, code?: string, deliveryUnconfirmed?: boolean): AdapterError {
    if (accepted || code === 'DELIVERY_UNCONFIRMED' || deliveryUnconfirmed) {
      const msg = code === 'STREAM_INTERRUPTED'
        ? '回复中断，已保留收到的内容'
        : (code === 'DELIVERY_UNCONFIRMED' || (!accepted && deliveryUnconfirmed))
          ? '送达未确认，请先检查历史记录后再决定是否重发'
          : message
      const err = new AdapterError('no-reply', msg)
      if (status === 499) err.name = 'AbortError'
      return err
    }
    if (code === 'ACCOUNT_BUSY') {
      return new AdapterError('network', message || 'Gemini 网页版上一轮仍未结束，请等待完成或先停止后再发送。')
    }
    const unsupportedCode = code === 'UNSUPPORTED_TYPE' ||
      code === 'TOO_LARGE' ||
      code === 'TOO_MANY_ATTACHMENTS' ||
      code === 'EMPTY_ATTACHMENT' ||
      code === 'MISSING_DATA'
    const resolved = status === 401 || status === 403 || code === 'SIGN_IN_REDIRECT' || code === 'COOKIE_MISMATCH' || code === 'CONSENT_REQUIRED'
      ? 'not-connected'
      : status === 504 || code === 'CONNECT_TIMEOUT' || code === 'STREAM_IDLE_TIMEOUT' || code === 'TURN_TIMEOUT'
        ? 'timeout'
        : unsupportedCode
          ? 'unsupported'
          : 'network'
    const resolvedMessage = code === 'CONNECT_TIMEOUT'
      ? 'Gemini 网页版连接超时，请检查网络或代理节点。'
      : code === 'STREAM_IDLE_TIMEOUT' || code === 'TURN_TIMEOUT'
        ? 'Gemini 网页版等待回复超时，请重试。'
        : code === 'TRANSPORT_ABORTED'
          ? 'Gemini 网页版请求在收到回复前被中断，请检查网络或代理节点。'
          : code === 'STREAM_INTERRUPTED'
            ? '回复中断，已保留收到的内容'
            : message
    const err = new AdapterError(resolved, resolvedMessage)
    if (status === 499) err.name = 'AbortError'
    return err
  }

  private clearTurn(accountId: string, turn: PendingTurn): void {
    if (this.pendingTurns.get(accountId) === turn) this.pendingTurns.delete(accountId)
    turn.cleanupAbort?.()
  }

  private rejectPendingTurn(accountId: string, error: AdapterError): void {
    const turn = this.pendingTurns.get(accountId)
    if (!turn) return
    const failure = turn.acceptedAt !== undefined && error.code !== 'no-reply'
      ? new AdapterError('no-reply', error.message)
      : error
    this.clearTurn(accountId, turn)
    this.emit({ type: 'typing', conversationId: turn.conversationId, accountId, isTyping: false })
    turn.reject(failure)
  }

  private emitIdle(accountId: string): void {
    this.emit({
      type: 'activity',
      accountId,
      activity: { code: 'idle', text: null, emoji: null, agentId: null, subagents: 0, busy: false }
    })
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[gemini-web] listener error', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return [...this.accounts.values()]
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    const bridge = getBotHubBridge()?.geminiWeb
    if (!bridge) {
      this.setStatus(accountId, 'offline', 'Electron main required')
      return 'offline'
    }
    try {
      const status = await bridge.authStatus(accountId)
      if (status.signedIn) {
        this.upsertAccount(accountId, { displayName: status.displayName, handle: status.handle })
        this.setStatus(accountId, this.pendingTurns.has(accountId) ? 'busy' : 'online')
        return this.getStatus(accountId)
      }
      this.setStatus(accountId, 'offline', status.error || '需要重新登录 Gemini 网页版')
      return 'offline'
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.setStatus(accountId, 'error', msg)
      return 'error'
    }
  }

  async disconnect(accountId: string): Promise<void> {
    this.rejectPendingTurn(accountId, new AdapterError('not-connected', 'Disconnected'))
    const bridge = getBotHubBridge()?.geminiWeb
    await bridge?.cancelRun(accountId).catch(() => undefined)
    this.setStatus(accountId, 'offline')
  }

  async openLogin(accountId: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    const bridge = getBotHubBridge()?.geminiWeb
    if (!bridge) {
      throw new AdapterError('not-connected', 'Gemini Web IPC unavailable')
    }
    const status = await bridge.openLogin({ accountId })
    if (status.signedIn) {
      this.upsertAccount(accountId, { displayName: status.displayName, handle: status.handle })
      this.setStatus(accountId, 'online')
      return 'online'
    }
    this.setStatus(accountId, 'offline', '在弹出的窗口里完成 Gemini 网页版 Google 登录')
    return 'offline'
  }

  async cancelLogin(accountId: string): Promise<void> {
    this.rejectPendingTurn(accountId, new AdapterError('not-connected', 'Login cancelled'))
    const bridge = getBotHubBridge()?.geminiWeb
    await bridge?.cancelLogin(accountId).catch(() => undefined)
    this.accounts.delete(accountId)
    this.statuses.delete(accountId)
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    this.bindBridgeEvents()
    const bridge = getBotHubBridge()?.geminiWeb
    if (!bridge) {
      throw new AdapterError('not-connected', 'Gemini Web IPC unavailable')
    }
    if (message.signal?.aborted) {
      const aborted = new AdapterError('network', 'Aborted')
      aborted.name = 'AbortError'
      throw aborted
    }
    if (message.attachments?.length) {
      const validation = validateGeminiWebAttachments(message.attachments)
      if (!validation.ok) {
        throw new AdapterError('unsupported', validation.failure.message)
      }
    }

    const { accountId, signal } = message
    if (this.pendingTurns.has(accountId)) {
      throw new AdapterError('network', 'Gemini 网页版上一轮仍未结束，请等待完成或先停止后再发送。')
    }

    const id = createId('geminiweb_msg')
    let resolveTurn!: PendingTurn['resolve']
    let rejectTurn!: PendingTurn['reject']
    const completion = new Promise<TurnOutcome>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    let rejectInterrupted!: PendingTurn['reject']
    const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject })
    void completion.catch(() => undefined)
    void interrupted.catch(() => undefined)

    const turn: PendingTurn = {
      id,
      conversationId: message.conversationId,
      isNewSession: !message.sessionId,
      hasReply: false,
      onAccepted: message.onAccepted,
      onSessionResolved: message.onSessionResolved,
      resolve: resolveTurn,
      reject: (error) => {
        rejectTurn(error)
        rejectInterrupted(error)
      }
    }
    this.pendingTurns.set(accountId, turn)

    const onAbort = () => {
      if (this.pendingTurns.get(accountId) !== turn) return
      const accepted = turn.acceptedAt !== undefined
      const aborted = new AdapterError(accepted ? 'no-reply' : 'network', accepted ? 'Gemini 网页版回复已取消' : 'Aborted')
      aborted.name = 'AbortError'
      this.rejectPendingTurn(accountId, aborted)
      void bridge.cancelRun(accountId).catch(() => undefined)
      this.emitIdle(accountId)
      this.setStatus(accountId, 'online')
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
      turn.cleanupAbort = () => signal.removeEventListener('abort', onAbort)
    }

    try {
      this.setStatus(accountId, 'busy')
      this.emit({ type: 'typing', accountId, conversationId: message.conversationId, sessionId: message.sessionId, isTyping: true })
      if (!message.sessionId) {
        this.emitWaitingConfirmation(accountId, '等待云端确认…')
      }
      if (signal?.aborted) throw new AdapterError('network', 'Aborted')
      const response = await Promise.race([
        bridge.sendMessage({
          accountId,
          conversationId: message.conversationId,
          sessionId: message.sessionId,
          text: message.text,
          ...(message.attachments?.length
            ? {
                attachments: message.attachments.map((attachment) => ({
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  size: attachment.size,
                  ...(attachment.dataBase64 !== undefined ? { dataBase64: attachment.dataBase64 } : {})
                }))
              }
            : {}),
          clientMessageId: id
        }),
        interrupted
      ])
      if (!response.ok) throw this.sendError(response.status, response.message, turn.acceptedAt !== undefined, response.code, response.deliveryUnconfirmed)
      if (response.messageId !== id) throw new AdapterError('network', 'Gemini Web acknowledged a different message')
      if (signal?.aborted) {
        const aborted = new AdapterError(turn.acceptedAt !== undefined ? 'no-reply' : 'network', 'Aborted')
        aborted.name = 'AbortError'
        throw aborted
      }

      const outcome = await completion
      return {
        messageId: id,
        acceptedAt: turn.acceptedAt ?? Date.now(),
        sessionId: turn.acceptedSessionId || outcome.sessionId || response.sessionId,
        ...(outcome.hasReply ? {} : { noReply: true })
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const failure = error instanceof AdapterError ? error : new AdapterError('network', detail)
      if (signal?.aborted && failure.name !== 'AbortError') {
        const aborted = new AdapterError(turn.acceptedAt !== undefined ? 'no-reply' : 'network', failure.message)
        aborted.name = 'AbortError'
        throw aborted
      }
      if (this.pendingTurns.get(accountId) === turn) {
        this.rejectPendingTurn(accountId, failure)
        this.emitIdle(accountId)
        this.setStatus(accountId, statusAfterSendFailure(failure), failure.message)
      }
      throw failure
    }
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.bindBridgeEvents()
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }
}

export function createGeminiWebAdapter(): GeminiWebAdapter {
  return new GeminiWebAdapter()
}
