import { BrowserWindow, ipcMain, session as electronSession } from 'electron'
import { assertPrimaryWindowSender } from '../ipcSenderGuard'
import {
  GEMINI_WEB_CHANNELS,
  type GeminiWebAuthStatus,
  type GeminiWebImportCredentialsRequest,
  type GeminiWebOpenLoginRequest,
  type GeminiWebRpcRequest,
  type GeminiWebRpcResponse,
  type GeminiWebSendRequest,
  type GeminiWebSendResponse
} from '@shared/ipc'
import { partitionForAccount } from '../webContentsViewManager'
import {
  cancelAllGeminiWebRuns,
  cancelGeminiWebRun,
  clearGeminiWebAccountState,
  deleteGeminiWebConversation,
  fetchGeminiWebConversation,
  fetchGeminiWebConversationPage,
  fetchGeminiWebConversations,
  fetchGeminiWebMedia,
  fetchGeminiWebModels,
  fetchGeminiWebProfile,
  GeminiWebRpcError,
  getGeminiWebAccountPrefs,
  listGeminiWebAccounts,
  listGeminiWebCookieNames,
  preloadGeminiWebSession,
  pinGeminiWebConversation,
  probeGeminiWebSession,
  renameGeminiWebConversation,
  resolveDefaultGeminiWebModelId,
  sendAndStreamGeminiWebMessage,
  setGeminiWebAccountPrefs
} from './geminiWebClient'
import { GeminiWebCredentialError, importGeminiWebCredentials, withGeminiWebCredentials } from './geminiWebCredentials'
import {
  closeGeminiWebLoginWindow,
  completeGeminiWebCredentialImport,
  onGeminiWebLoginEvent,
  openGeminiWebLoginWindow
} from './geminiWebLogin'
import type { GeminiWebOutgoingAttachment, GeminiWebTurnEvent } from './geminiWebProtocol'

let registered = false

function normalizeSendAttachments(raw: unknown): GeminiWebOutgoingAttachment[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 10_000) return null
  const out: GeminiWebOutgoingAttachment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null
    const rec = item as Record<string, unknown>
    if (
      typeof rec.name !== 'string' ||
      typeof rec.mimeType !== 'string' ||
      typeof rec.size !== 'number' ||
      !Number.isFinite(rec.size) ||
      rec.size < 0 ||
      (rec.dataBase64 !== undefined && typeof rec.dataBase64 !== 'string')
    ) {
      return null
    }
    out.push({
      name: rec.name,
      mimeType: rec.mimeType,
      size: rec.size,
      ...(rec.dataBase64 !== undefined ? { dataBase64: rec.dataBase64 } : {})
    })
  }
  return out
}

function broadcast(event: GeminiWebTurnEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(GEMINI_WEB_CHANNELS.event, event)
    }
  }
}

async function getAuthStatus(accountId: string): Promise<GeminiWebAuthStatus> {
  const probe = await probeGeminiWebSession(accountId)
  const cookieNames = await listGeminiWebCookieNames(accountId)
  const prefs = getGeminiWebAccountPrefs(accountId)
  if (probe.signedIn) {
    return {
      accountId,
      signedIn: true,
      handle: probe.profile.email,
      displayName: probe.profile.displayName || probe.profile.email?.split('@')[0] || 'Gemini Web',
      planDisplayName: probe.profile.planDisplayName,
      gemId: prefs.gemId,
      gemName: prefs.gemName,
      sessionCookieNames: cookieNames
    }
  }
  return {
    accountId,
    signedIn: false,
    sessionCookieNames: cookieNames,
    error: probe.reason === 'no-cookies' ? undefined : probe.message
  }
}

async function clearAccountPartition(accountId: string): Promise<void> {
  if (accountId === '*') {
    cancelAllGeminiWebRuns('*')
    for (const id of listGeminiWebAccounts()) await clearAccountPartition(id)
    return
  }
  closeGeminiWebLoginWindow(accountId)
  clearGeminiWebAccountState(accountId)
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers'] })
}

export function registerGeminiWebIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  onGeminiWebLoginEvent((ev) => {
    if (ev.signedIn) {
      broadcast({
        type: 'login',
        accountId: ev.accountId,
        signedIn: true,
        handle: ev.handle,
        displayName: ev.displayName,
        planDisplayName: ev.planDisplayName
      })
    } else {
      broadcast({
        type: 'login',
        accountId: ev.accountId,
        signedIn: false,
        windowClosed: ev.windowClosed
      })
    }
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.openLogin, async (event, request: unknown): Promise<GeminiWebAuthStatus> => {
    const parent = assertPrimaryWindowSender(event, getWindow)
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid gemini-web openLogin request')
    }
    const { accountId } = request as GeminiWebOpenLoginRequest
    if (typeof accountId !== 'string' || !accountId) {
      throw new TypeError('Invalid accountId')
    }
    await openGeminiWebLoginWindow(accountId, parent)
    return withGeminiWebCredentials(accountId, () => getAuthStatus(accountId))
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.importCredentials, async (event, request: unknown): Promise<GeminiWebAuthStatus> => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid gemini-web importCredentials request')
    }
    const { accountId, rawInput } = request as GeminiWebImportCredentialsRequest
    if (typeof accountId !== 'string' || !accountId.trim() || typeof rawInput !== 'string') {
      throw new TypeError('Invalid gemini-web importCredentials fields')
    }
    return withGeminiWebCredentials(accountId, async () => {
      try {
        const profile = await importGeminiWebCredentials(accountId, rawInput)
        const status = await completeGeminiWebCredentialImport(accountId, profile)
        const prefs = getGeminiWebAccountPrefs(accountId)
        return { ...status, gemId: prefs.gemId, gemName: prefs.gemName }
      } catch (error) {
        return {
          accountId,
          signedIn: false,
          sessionCookieNames: await listGeminiWebCookieNames(accountId),
          error: error instanceof GeminiWebCredentialError ? error.message : '无法导入 Gemini 网页版凭据。请重试。'
        }
      }
    })
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.cancelLogin, async (event, accountId: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof accountId !== 'string' || !accountId) return
    await withGeminiWebCredentials(accountId, () => clearAccountPartition(accountId))
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.clearAuth, async (event, accountId: unknown): Promise<{ signedIn: false }> => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof accountId === 'string' && accountId) {
      await withGeminiWebCredentials(accountId, async () => {
        await clearAccountPartition(accountId)
        broadcast({ type: 'login', accountId, signedIn: false })
      })
    }
    return { signedIn: false }
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.authStatus, async (event, accountId: unknown): Promise<GeminiWebAuthStatus> => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof accountId !== 'string' || !accountId) {
      throw new TypeError('Invalid accountId')
    }
    return withGeminiWebCredentials(accountId, () => getAuthStatus(accountId))
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.listAccounts, async (event) => {
    assertPrimaryWindowSender(event, getWindow)
    return listGeminiWebAccounts()
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.cancelRun, (event, accountId: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof accountId === 'string' && accountId) {
      cancelGeminiWebRun(accountId)
    }
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.sendMessage, async (event, request: unknown): Promise<GeminiWebSendResponse> => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 400, message: 'Invalid gemini-web sendMessage request' }
    }
    const req = request as GeminiWebSendRequest
    const attachments = normalizeSendAttachments(req.attachments)
    if (!attachments) {
      return { ok: false, status: 400, message: 'Invalid gemini-web attachments' }
    }
    if (!req.accountId || !req.conversationId || typeof req.text !== 'string' || (!req.text.trim() && attachments.length === 0)) {
      return { ok: false, status: 400, message: 'Invalid gemini-web sendMessage fields' }
    }
    try {
      const modelId = req.modelId || await resolveDefaultGeminiWebModelId(req.accountId)
      const res = await sendAndStreamGeminiWebMessage({
        accountId: req.accountId,
        conversationId: req.conversationId,
        sessionId: req.sessionId,
        text: req.text,
        attachments,
        clientMessageId: req.clientMessageId,
        gemId: req.gemId,
        modelId,
        onEvent: broadcast
      })
      return { ok: true, sessionId: res.sessionId, messageId: res.messageId }
    } catch (error) {
      const status = error instanceof GeminiWebRpcError ? error.status : 500
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof GeminiWebRpcError ? error.code : undefined
      const deliveryUnconfirmed = error instanceof GeminiWebRpcError && error.deliveryUnconfirmed === true
      return {
        ok: false,
        status,
        message,
        ...(code ? { code } : {}),
        ...(deliveryUnconfirmed ? { deliveryUnconfirmed: true } : {})
      }
    }
  })

  ipcMain.handle(GEMINI_WEB_CHANNELS.rpc, async (event, request: unknown): Promise<GeminiWebRpcResponse> => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof request !== 'object' || request === null) {
      return { ok: false, status: 400, message: 'Invalid gemini-web rpc request' }
    }
    const req = request as GeminiWebRpcRequest
    if (!req.accountId || !req.action) {
      return { ok: false, status: 400, message: 'Missing accountId or action' }
    }
    try {
      switch (req.action) {
        case 'profile': {
          const profile = await fetchGeminiWebProfile(req.accountId)
          const prefs = getGeminiWebAccountPrefs(req.accountId)
          return { ok: true, status: 200, data: { profile, ...prefs } }
        }
        case 'listModels':
          return {
            ok: true,
            status: 200,
            data: await fetchGeminiWebModels(req.accountId, { forceRefresh: Boolean(req.forceRefresh) })
          }
        case 'listConversations':
          return {
            ok: true,
            status: 200,
            data: await fetchGeminiWebConversations(req.accountId, req.pageSize ?? 30)
          }
        case 'listConversationPage':
          return {
            ok: true,
            status: 200,
            data: await fetchGeminiWebConversationPage(req.accountId, req.pageSize ?? 30, req.pageHandle)
          }
        case 'getConversation':
          if (!req.conversationId) return { ok: false, status: 400, message: 'Missing conversationId' }
          return {
            ok: true,
            status: 200,
            data: await fetchGeminiWebConversation(req.accountId, req.conversationId)
          }
        case 'renameConversation':
          if (!req.conversationId || typeof req.title !== 'string' || !req.title.trim()) {
            return { ok: false, status: 400, message: 'Missing conversationId or title' }
          }
          await renameGeminiWebConversation(req.accountId, req.conversationId, req.title)
          return { ok: true, status: 200, data: { ok: true } }
        case 'pinConversation':
          if (!req.conversationId || typeof req.pinned !== 'boolean') {
            return { ok: false, status: 400, message: 'Missing conversationId or pinned flag' }
          }
          await pinGeminiWebConversation(req.accountId, req.conversationId, req.pinned, req.title)
          return { ok: true, status: 200, data: { ok: true } }
        case 'deleteConversation':
          if (!req.conversationId) return { ok: false, status: 400, message: 'Missing conversationId' }
          await deleteGeminiWebConversation(req.accountId, req.conversationId)
          return { ok: true, status: 200, data: { ok: true } }
        case 'fetchMedia':
          if (typeof req.url !== 'string' || !req.url.trim()) {
            return { ok: false, status: 400, message: 'Missing media url' }
          }
          return {
            ok: true,
            status: 200,
            data: await fetchGeminiWebMedia(req.accountId, req.url, req.name)
          }
        case 'setPrefs': {
          const next = setGeminiWebAccountPrefs(req.accountId, {
            ...(req.gemId !== undefined ? { gemId: req.gemId || undefined } : {}),
            ...(req.gemName !== undefined ? { gemName: req.gemName || undefined } : {}),
            ...(req.modelId !== undefined ? { modelId: req.modelId || undefined } : {}),
            ...(req.modelLabel !== undefined ? { modelLabel: req.modelLabel || undefined } : {})
          })
          return { ok: true, status: 200, data: next }
        }
        case 'preload': {
          const warmed = await preloadGeminiWebSession(req.accountId, {
            conversationId: req.conversationId,
            gemId: req.gemId
          })
          return { ok: true, status: 200, data: warmed }
        }
        default:
          return { ok: false, status: 400, message: 'Unknown gemini-web RPC action' }
      }
    } catch (error) {
      const status = error instanceof GeminiWebRpcError ? error.status : 500
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, status, message }
    }
  })
}
