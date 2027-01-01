import { createId } from '@shared/id'
import type { OrcaBotInfo, OrcaMainEvent, OrcaRpcRequest, OrcaRpcResponse } from '@shared/ipc'
import { getBotHubBridge } from '../meta-muse/electronBridge'
import { statusAfterSendFailure } from '../sendFailure'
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

async function invokeOrcaRpc(request: OrcaRpcRequest): Promise<unknown> {
  const bridge = getBotHubBridge()?.orca
  if (!bridge?.rpc) {
    throw new AdapterError('not-connected', 'Orca IPC unavailable (Electron main required)')
  }
  const res = (await bridge.rpc(request)) as OrcaRpcResponse
  if (!res.ok) {
    if (res.code === 'aborted') throw new DOMException(res.message, 'AbortError')
    if (res.code === 'no-reply') throw new AdapterError('no-reply', res.message)
    throw new AdapterError(
      res.status === 401 || res.status === 404
        ? 'not-connected'
        : res.status === 400 || res.code === 'invalid-input'
          ? 'unsupported'
          : 'network',
      res.message || `Orca RPC failed (${res.status})`
    )
  }
  return res.data
}

/**
 * Native Orca (orca.dev) platform adapter.
 *
 * One BotArk bot is bound to one Orca bot on one Orca host. The Electron
 * main process shells out to the documented `orca` CLI (`bot list`,
 * `bot chats`, `agent send`, `agent wait`, `agent read`); see
 * `src/main/orca/orcaClient.ts`. Approvals / "needs you" items are not
 * exposed by the documented CLI surface yet and are out of scope for this
 * slice — they stay in the Orca app.
 */
export class OrcaAdapter implements PlatformAdapter {
  readonly id = 'orca' as const
  readonly name = 'Orca'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly cachedBots = new Map<string, OrcaBotInfo[]>()
  private readonly sessionsByAccount = new Map<string, Map<string, string>>()
  private readonly accountHandles = new Map<string, string>()
  private readonly activeSends = new Map<string, { accountId: string; conversationId: string }>()
  private readonly pendingAcceptances = new Map<string, () => void>()
  private readonly listeners = new Set<AdapterListener>()
  private bridgeUnsub: Unsubscribe | null = null

  constructor() {
    this.bindBridgeEvents()
  }

  private bindBridgeEvents(): void {
    const bridge = getBotHubBridge()?.orca
    if (!bridge || this.bridgeUnsub) return
    this.bridgeUnsub = bridge.onEvent((event) => this.handleMainEvent(event))
  }

  private handleMainEvent(event: OrcaMainEvent): void {
    if (event.type === 'accepted') {
      this.pendingAcceptances.get(event.requestId)?.()
      return
    }
    if (event.type === 'login') {
      if (event.signedIn) {
        this.upsert(event.accountId, { displayName: event.displayName, handle: event.handle })
        this.emit({
          type: 'login',
          accountId: event.accountId,
          signedIn: true,
          handle: event.handle,
          displayName: event.displayName
        })
        this.setStatus(event.accountId, 'online')
      } else {
        this.clearAccountCaches(event.accountId)
        this.emit({ type: 'login', accountId: event.accountId, signedIn: false })
        this.setStatus(event.accountId, 'offline')
      }
      return
    }
    if (event.type === 'activity') {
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
      return
    }
    if (event.type === 'stream') {
      const active = event.requestId ? this.activeSends.get(event.requestId) : undefined
      const conversationId = event.conversationId || active?.conversationId
      if (!conversationId) return
      if (event.sessionId) this.rememberSession(event.accountId, conversationId, event.sessionId)
      this.emit({
        type: 'typing',
        conversationId,
        accountId: event.accountId,
        sessionId: event.sessionId,
        isTyping: !event.done
      })
      if (event.done && event.text) {
        this.setStatus(event.accountId, 'online')
        this.emit({
          type: 'message',
          message: {
            id: event.messageId,
            conversationId,
            accountId: event.accountId,
            sessionId: event.sessionId,
            text: event.text,
            createdAt: Date.now()
          }
        })
      }
    }
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[orca] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }

  private clearAccountCaches(accountId: string): void {
    this.sessionsByAccount.delete(accountId)
    this.cachedBots.delete(accountId)
  }

  private upsert(accountId: string, patch?: Partial<PlatformAccount>): void {
    const prev = this.accounts.get(accountId)
    const nextHandle = patch?.handle?.trim() || undefined
    if (nextHandle) {
      const prevHandle = this.accountHandles.get(accountId)
      if (prevHandle && nextHandle.toLowerCase() !== prevHandle.toLowerCase()) {
        this.clearAccountCaches(accountId)
      }
      this.accountHandles.set(accountId, nextHandle)
    }
    this.accounts.set(accountId, {
      id: accountId,
      platformId: 'orca',
      displayName: patch?.displayName ?? prev?.displayName ?? 'Orca',
      handle: nextHandle ?? prev?.handle ?? accountId,
      avatarUrl: patch?.avatarUrl ?? prev?.avatarUrl
    })
    if (!this.statuses.has(accountId)) this.statuses.set(accountId, 'offline')
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return [...this.accounts.values()]
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    this.upsert(accountId)
    const bridge = getBotHubBridge()?.orca
    if (!bridge) {
      this.setStatus(accountId, 'offline', 'Electron required')
      return 'offline'
    }
    try {
      const status = await bridge.authStatus(accountId)
      if (!status.signedIn) {
        const next: ConnectionStatus = status.botName ? 'error' : 'offline'
        this.setStatus(accountId, next, status.error || 'Orca bot not connected')
        return next
      }
      this.upsert(accountId, {
        displayName: status.displayName || status.botName || 'Orca',
        handle: status.handle || undefined
      })
      await this.refreshBots(accountId).catch(() => [])
      this.setStatus(accountId, 'online')
      return 'online'
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.setStatus(accountId, 'error', detail)
      return 'error'
    }
  }

  async disconnect(accountId: string): Promise<void> {
    await invokeOrcaRpc({ accountId, op: 'stopRun' }).catch(() => undefined)
    this.setStatus(accountId, 'offline')
  }

  private rememberSession(accountId: string, conversationId: string, sessionId: string): void {
    if (conversationId.startsWith('room-turn-')) return
    let map = this.sessionsByAccount.get(accountId)
    if (!map) {
      map = new Map()
      this.sessionsByAccount.set(accountId, map)
    }
    map.set(conversationId, sessionId)
  }

  async signOut(accountId: string): Promise<void> {
    const bridge = getBotHubBridge()?.orca
    await bridge?.clearAuth(accountId).catch(() => undefined)
    this.clearAccountCaches(accountId)
    this.accountHandles.delete(accountId)
    this.accounts.delete(accountId)
    this.setStatus(accountId, 'offline')
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }

  listCachedBots(accountId: string): OrcaBotInfo[] {
    return this.cachedBots.get(accountId) ?? []
  }

  async refreshBots(accountId: string): Promise<OrcaBotInfo[]> {
    const raw = (await invokeOrcaRpc({ accountId, op: 'listBots' })) as OrcaBotInfo[]
    const bots = Array.isArray(raw) ? raw : []
    this.cachedBots.set(accountId, bots)
    return bots
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    this.bindBridgeEvents()
    const { accountId, conversationId, text, onAccepted, signal } = message
    if (message.attachments?.length) {
      throw new AdapterError('unsupported', 'Orca CLI adapter does not support attachments yet')
    }
    if (signal?.aborted) throw new DOMException('Orca request aborted', 'AbortError')

    const requestId = createId('orcareq')
    this.activeSends.set(requestId, { accountId, conversationId })
    let accepted = false
    const markAccepted = (): void => {
      if (accepted) return
      accepted = true
      onAccepted?.()
    }
    this.pendingAcceptances.set(requestId, markAccepted)
    const onAbort = (): void => {
      void invokeOrcaRpc({ accountId, op: 'stopRun', requestId }).catch(() => undefined)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    this.setStatus(accountId, 'busy')
    this.emit({ type: 'typing', conversationId, accountId, isTyping: true })
    try {
      // Collaboration-room turns target the member's dedicated Orca chat
      // (passed as `sessionId`) instead of the owner's Home chat: main
      // validates the chat and never resolves Home on the room path.
      const isRoomTurn = conversationId.startsWith('room-turn-')
      const res = (await invokeOrcaRpc({
        accountId,
        op: 'sendMessage',
        botId: conversationId,
        requestId,
        sessionId: message.sessionId || this.sessionsByAccount.get(accountId)?.get(conversationId),
        text,
        ...(isRoomTurn ? { roomChat: true, chatId: message.sessionId } : {})
      })) as { messageId?: string; sessionId?: string; replyText?: string; noReply?: boolean }
      markAccepted()
      if (res?.sessionId) this.rememberSession(accountId, conversationId, res.sessionId)
      this.setStatus(accountId, 'online')
      this.emit({ type: 'typing', conversationId, accountId, isTyping: false })
      return {
        messageId: res?.messageId || createId('orcam'),
        acceptedAt: Date.now(),
        sessionId: res?.sessionId,
        ...(res?.noReply ? { noReply: true } : {})
      }
    } catch (error) {
      // Once `agent send` accepted the message, a wait/read failure must
      // surface as no-reply so callers never re-send it.
      const surfaced =
        accepted && !(error instanceof AdapterError && error.code === 'no-reply')
          ? new AdapterError(
              'no-reply',
              error instanceof Error ? error.message : 'Orca accepted the message but no reply arrived'
            )
          : error
      this.setStatus(
        accountId,
        statusAfterSendFailure(surfaced),
        surfaced instanceof Error ? surfaced.message : undefined
      )
      this.emit({ type: 'typing', conversationId, accountId, isTyping: false })
      throw surfaced
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeSends.delete(requestId)
      this.pendingAcceptances.delete(requestId)
    }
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
}

export function createOrcaAdapter(): PlatformAdapter {
  return new OrcaAdapter()
}
