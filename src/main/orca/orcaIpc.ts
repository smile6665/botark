import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  ORCA_CHANNELS,
  type OrcaAuthStatus,
  type OrcaConfigureRequest,
  type OrcaLocalDetection,
  type OrcaMainEvent,
  type OrcaRpcRequest,
  type OrcaRpcResponse
} from '@shared/ipc'
import { createId } from '@shared/id'
import { assertSafeOrcaArg, OrcaCliClient, OrcaCliError, resolveOrcaBinary } from './orcaClient'
import {
  clearOrcaAccount,
  getOrcaAccount,
  listOrcaAccounts,
  orcaHandle,
  saveOrcaAccount,
  type StoredOrcaAccount
} from './orcaStore'

let registered = false

export interface ActiveOrcaRun {
  accountId: string
  controller: AbortController
}

const activeRuns = new Map<string, ActiveOrcaRun>()
const accountRunIds = new Map<string, Set<string>>()

function trackRun(accountId: string, requestId: string, controller: AbortController): void {
  activeRuns.set(requestId, { accountId, controller })
  let ids = accountRunIds.get(accountId)
  if (!ids) {
    ids = new Set()
    accountRunIds.set(accountId, ids)
  }
  ids.add(requestId)
}

function untrackRun(accountId: string, requestId: string): void {
  const run = activeRuns.get(requestId)
  if (run && run.accountId === accountId) activeRuns.delete(requestId)
  const ids = accountRunIds.get(accountId)
  if (ids) {
    ids.delete(requestId)
    if (ids.size === 0) accountRunIds.delete(accountId)
  }
}

function stopAccountRuns(accountId: string, requestId?: string): number {
  if (requestId) {
    const run = activeRuns.get(requestId)
    if (!run || run.accountId !== accountId) return 0
    run.controller.abort()
    untrackRun(accountId, requestId)
    return 1
  }
  const ids = accountRunIds.get(accountId)
  if (!ids) return 0
  let stopped = 0
  for (const id of [...ids]) {
    activeRuns.get(id)?.controller.abort()
    untrackRun(accountId, id)
    stopped++
  }
  return stopped
}

function broadcast(payload: OrcaMainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(ORCA_CHANNELS.event, payload)
  }
}

function clientFor(account: StoredOrcaAccount): OrcaCliClient {
  return new OrcaCliClient({ binaryPath: account.binaryPath, environment: account.environment })
}

async function statusFor(accountId: string, verifyLive = true): Promise<OrcaAuthStatus> {
  const account = getOrcaAccount(accountId)
  if (!account) return { accountId, signedIn: false }
  const base: OrcaAuthStatus = {
    accountId,
    signedIn: true,
    binaryPath: account.binaryPath,
    environment: account.environment,
    botName: account.botName,
    handle: orcaHandle(account),
    displayName: account.displayName || account.botName
  }
  if (!verifyLive) return base
  try {
    const client = clientFor(account)
    const [status, bots] = await Promise.all([client.status(), client.listBots()])
    const known = bots.some((bot) => bot.name === account.botName)
    return {
      ...base,
      signedIn: known,
      version: status.version,
      error: known
        ? undefined
        : `当前主机上未找到 Orca Bot「${account.botName}」（已发现：${bots.map((b) => b.name).join(', ') || '无'}）`
    }
  } catch (error) {
    return {
      ...base,
      signedIn: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function rpcError(error: unknown): OrcaRpcResponse {
  if (error instanceof OrcaCliError) {
    return {
      ok: false,
      status:
        error.code === 'cli-missing' || error.code === 'no-chat'
          ? 404
          : error.code === 'invalid-input'
            ? 400
            : 502,
      code: error.code,
      message: error.message
    }
  }
  return {
    ok: false,
    status: 500,
    message: error instanceof Error ? error.message : String(error)
  }
}

async function runOrcaRpc(req: OrcaRpcRequest): Promise<OrcaRpcResponse> {
  if (typeof req.accountId !== 'string' || !req.accountId.trim()) {
    return { ok: false, status: 400, message: 'accountId required' }
  }
  const account = getOrcaAccount(req.accountId)
  if (!account) {
    return { ok: false, status: 401, code: 'not-configured', message: 'Orca 账号尚未配置' }
  }
  const client = clientFor(account)
  try {
    switch (req.op) {
      case 'status':
        return { ok: true, data: await client.status() }
      case 'listBots':
        return { ok: true, data: await client.listBots() }
      case 'listChats':
        return { ok: true, data: await client.listChats(req.botName?.trim() || account.botName) }
      case 'getHistory':
        return { ok: true, data: await client.getHistory(account.botName) }
      case 'ensureRoomChat': {
        const chatId = typeof req.chatId === 'string' ? req.chatId : undefined
        const scope = typeof req.scope === 'string' ? req.scope.trim() || undefined : undefined
        const requestId = typeof req.requestId === 'string' && req.requestId ? req.requestId : createId('orcareq')
        const controller = new AbortController()
        trackRun(req.accountId, requestId, controller)
        try {
          return {
            ok: true,
            data: { chatId: await client.ensureRoomChat(account.botName, chatId, controller.signal, scope) }
          }
        } finally {
          untrackRun(req.accountId, requestId)
        }
      }
      case 'stopRun': {
        const stopped = stopAccountRuns(req.accountId, typeof req.requestId === 'string' ? req.requestId : undefined)
        return { ok: true, data: { stopped: stopped > 0 } }
      }
      case 'sendMessage': {
        if (typeof req.text !== 'string' || !req.text.trim()) {
          return { ok: false, status: 400, code: 'invalid-input', message: 'Orca 消息内容不能为空' }
        }
        const isRoomChat = req.roomChat === true
        const roomChatId = isRoomChat && typeof req.chatId === 'string' ? req.chatId.trim() : undefined
        if (isRoomChat && !roomChatId) {
          return { ok: false, status: 400, code: 'invalid-input', message: 'Orca 协作会话 ID 不能为空' }
        }
        const requestId = typeof req.requestId === 'string' && req.requestId ? req.requestId : createId('orcareq')
        const controller = new AbortController()
        trackRun(req.accountId, requestId, controller)
        broadcast({
          type: 'activity',
          accountId: req.accountId,
          requestId,
          activityCode: 'orca-waiting',
          activityText: `正在等待 ${account.botName} 回复`,
          busy: true
        })
        try {
          // Room sends target the member's dedicated chat and never resolve
          // Home; main validates the chat (open + non-Home) before sending.
          const result = isRoomChat
            ? await client.sendToChat({
                botName: account.botName,
                chatId: roomChatId!,
                text: req.text,
                waitTimeoutSeconds: req.waitTimeoutSeconds,
                signal: controller.signal,
                onAccepted: () => broadcast({ type: 'accepted', accountId: req.accountId, requestId })
              })
            : await client.sendAndWait({
                botName: account.botName,
                sessionId: typeof req.sessionId === 'string' ? req.sessionId : undefined,
                text: req.text,
                waitTimeoutSeconds: req.waitTimeoutSeconds,
                signal: controller.signal,
                onAccepted: () => broadcast({ type: 'accepted', accountId: req.accountId, requestId })
              })
          if (result.replyText) {
            broadcast({
              type: 'stream',
              accountId: req.accountId,
              requestId,
              conversationId: typeof req.botId === 'string' ? req.botId : undefined,
              sessionId: result.sessionId,
              messageId: createId('orcam'),
              text: result.replyText,
              done: true
            })
          }
          return {
            ok: true,
            data: {
              messageId: result.requestId || createId('orcam'),
              sessionId: result.sessionId,
              replyText: result.replyText,
              noReply: result.noReply,
              waitOutcome: result.waitOutcome
            }
          }
        } finally {
          untrackRun(req.accountId, requestId)
          if (!accountRunIds.has(req.accountId)) {
            broadcast({
              type: 'activity',
              accountId: req.accountId,
              requestId,
              activityCode: 'orca-idle',
              busy: false
            })
          }
        }
      }
      default:
        return { ok: false, status: 400, message: 'Unknown Orca RPC op' }
    }
  } catch (error) {
    return rpcError(error)
  }
}

export function cancelAllOrcaRuns(accountId: string): void {
  if (accountId === '*') {
    for (const run of activeRuns.values()) run.controller.abort()
    activeRuns.clear()
    accountRunIds.clear()
    return
  }
  stopAccountRuns(accountId)
}

export function registerOrcaIpc(
  getWindow: () => BrowserWindow | null = () => BrowserWindow.getAllWindows()[0] ?? null
): void {
  if (registered) return
  registered = true

  const assertDesktopSender = (event: IpcMainInvokeEvent): void => {
    const contents = getWindow()?.webContents
    if (!contents || contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
      throw new Error('Desktop window required')
    }
  }

  ipcMain.handle(
    ORCA_CHANNELS.detectLocal,
    async (event, request?: unknown): Promise<OrcaLocalDetection> => {
      assertDesktopSender(event)
      const req = (typeof request === 'object' && request !== null ? request : {}) as {
        binaryPath?: unknown
        environment?: unknown
      }
      const binaryPath = typeof req.binaryPath === 'string' ? req.binaryPath.trim() || undefined : undefined
      const environment =
        typeof req.environment === 'string' ? req.environment.trim() || undefined : undefined
      let resolvedBinary = binaryPath ?? resolveOrcaBinary({})
      try {
        const client = new OrcaCliClient({ binaryPath, environment })
        resolvedBinary = client.binary
        if (environment) assertSafeOrcaArg(environment.replace(/^--environment[=\s]+/, '').trim(), 'Orca 配对主机')
        const [status, bots] = await Promise.all([client.status(), client.listBots()])
        return {
          reachable: true,
          binaryPath: resolvedBinary,
          environment,
          version: status.version,
          bots
        }
      } catch (error) {
        return {
          reachable: false,
          binaryPath: resolvedBinary,
          environment,
          bots: [],
          error: error instanceof Error ? error.message : String(error)
        }
      }
    }
  )

  ipcMain.handle(ORCA_CHANNELS.configure, async (event, request: unknown): Promise<OrcaAuthStatus> => {
    assertDesktopSender(event)
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid orca configure request')
    }
    const req = request as OrcaConfigureRequest
    const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
    const botName = typeof req.botName === 'string' ? req.botName.trim() : ''
    if (!accountId) throw new TypeError('accountId required')
    if (!botName) throw new TypeError('botName required')
    const binaryPath = typeof req.binaryPath === 'string' ? req.binaryPath.trim() || undefined : undefined
    const environment = typeof req.environment === 'string' ? req.environment.trim() || undefined : undefined
    assertSafeOrcaArg(botName, 'Orca Bot 名称')
    if (environment) assertSafeOrcaArg(environment.replace(/^--environment[=\s]+/, '').trim(), 'Orca 配对主机')
    resolveOrcaBinary({ binaryPath })
    saveOrcaAccount({
      accountId,
      binaryPath,
      environment,
      botName,
      displayName: typeof req.displayName === 'string' ? req.displayName.trim() || undefined : undefined,
      updatedAtMs: Date.now()
    })
    const status = await statusFor(accountId)
    broadcast({
      type: 'login',
      accountId,
      signedIn: status.signedIn,
      ...(status.signedIn
        ? { handle: status.handle, displayName: status.displayName }
        : {})
    } as OrcaMainEvent)
    return status
  })

  ipcMain.handle(ORCA_CHANNELS.authStatus, async (event, accountId: unknown): Promise<OrcaAuthStatus> => {
    assertDesktopSender(event)
    return statusFor(typeof accountId === 'string' ? accountId : '')
  })

  ipcMain.handle(ORCA_CHANNELS.listAccounts, async (event): Promise<OrcaAuthStatus[]> => {
    assertDesktopSender(event)
    return Promise.all(listOrcaAccounts().map((account) => statusFor(account.accountId, false)))
  })

  ipcMain.handle(ORCA_CHANNELS.clearAuth, async (event, accountId: unknown): Promise<OrcaAuthStatus> => {
    assertDesktopSender(event)
    const id = typeof accountId === 'string' ? accountId : ''
    cancelAllOrcaRuns(id)
    clearOrcaAccount(id)
    if (id !== '*') broadcast({ type: 'login', accountId: id, signedIn: false })
    return { accountId: id, signedIn: false }
  })

  ipcMain.handle(ORCA_CHANNELS.rpc, async (event, request: unknown): Promise<OrcaRpcResponse> => {
    assertDesktopSender(event)
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 400, message: 'Invalid orca rpc request' }
    }
    return runOrcaRpc(request as OrcaRpcRequest)
  })
}
