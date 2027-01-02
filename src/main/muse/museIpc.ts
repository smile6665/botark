import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { assertAttachedWindowSender } from '../ipcSenderGuard'
import {
  MUSE_CHANNELS,
  type MuseEnsureRequest,
  type MuseRpcRequest,
  type MuseWorkspaceDownloadRequest,
  type MuseWorkspaceFileRequestOptions,
  type WebViewBounds
} from '@shared/ipc'
import { WebContentsViewManager } from '../webContentsViewManager'
import type { MuseNativeClient } from '../muse-native'
import { MuseSessionManager } from './museSessionManager'
import {
  applyProxyToPartition,
  assignProxyPoolToAccounts,
  clearProxyPool,
  closeAccountPartitionConnections,
  getManagedMihomoMeta,
  getProxyView,
  importProxyPool,
  listProxyPool,
  removeProxyPoolItem,
  saveProxyConfig,
  testAccountProxy,
  testProxyPoolItems,
  type MuseProxyConfig,
  type MuseProxyMode
} from './accountProxy'
import {
  assertManagedOwnPortReady,
  getMihomoStatus,
  inspectManualProxyAgainstMihomo,
  listMihomoNodes,
  probeMihomoBindings,
  refreshMihomoSubscription,
  releaseMihomoBindingUnlocked,
  runWithMihomoLock,
  saveMihomoConfig,
  selectMihomoNodeForAccount,
  setMihomoAccountHooks
} from './mihomoManager'
import type { MihomoConfigInput, MuseProxyView } from '@shared/ipc'
import { probeAccountPlatformConnectivityDeduped } from '../platformConnectivityProbe'
import { rebindGrokAccountWatch } from '../grok/grokWatchManager'
import { rebindDotAccountNetwork } from '../dot/dotClient'
import { cancelHarkWatch } from '../hark/harkClient'
import { handleDispatchAccountPurged } from '../mcp/dispatchIpc'

const managers = new Map<number, MuseSessionManager>()
const windows = new Map<number, BrowserWindow>()

export function disposeAllMuseManagers(): void {
  for (const mgr of managers.values()) {
    mgr.destroyAll()
  }
  managers.clear()
  windows.clear()
}

/**
 * Repo-standard main-frame guard (shared helper in `ipcSenderGuard.ts`):
 * only the attached primary desktop window's main frame may invoke.
 */
function assertMainFrameSender(event: IpcMainInvokeEvent | undefined): void {
  assertAttachedWindowSender(event, windows)
}

function rebindNonMuseAccountStreams(accountId: string): void {
  rebindGrokAccountWatch(accountId)
  rebindDotAccountNetwork(accountId)
  cancelHarkWatch(accountId)
}

function pauseMuseAccountProxy(accountId: string): () => void {
  const resume = [...managers.values()].map((manager) => manager.pauseAccountProxy(accountId))
  return () => { for (const finish of resume) finish() }
}

export function attachMuseSessionManager(window: BrowserWindow, views: WebContentsViewManager): MuseSessionManager {
  const manager = new MuseSessionManager(window, views)
  // Capture id before close: accessing window.webContents after 'closed' throws
  // TypeError: Object has been destroyed (seen on app quit).
  const senderId = window.webContents.id
  managers.set(senderId, manager)
  windows.set(senderId, window)
  window.on('closed', () => {
    managers.delete(senderId)
    windows.delete(senderId)
    manager.destroyAll()
  })

  // Forward muse events to the renderer that owns this window.
  manager.onEvent((event) => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(MUSE_CHANNELS.event, event)
    }
  })
  return manager
}

/**
 * Shared native Muse client for main-process-only delegation (Dispatch MCP, #376).
 * Returns `undefined` when no desktop window owns a Muse session manager (fail closed).
 */
export function getSharedMuseNativeClient(accountId: string): MuseNativeClient | undefined {
  for (const manager of managers.values()) return manager.nativeClient(accountId)
  return undefined
}

/** True while the desktop Muse session manager has an interactive turn in flight on `sessionId`. */
export function isSharedMuseSessionBusy(accountId: string, sessionId: string): boolean {
  for (const manager of managers.values()) {
    if (manager.hasActiveTurnOnSession(accountId, sessionId)) return true
  }
  return false
}

function managerFor(event: IpcMainInvokeEvent): MuseSessionManager {
  assertMainFrameSender(event)
  const manager = managers.get(event.sender.id)
  if (!manager) throw new Error('Muse sessions are not available for this sender')
  return manager
}

function parseEnsure(value: unknown): MuseEnsureRequest {
  if (typeof value !== 'object' || value === null) throw new TypeError('Invalid muse ensure request')
  const v = value as Record<string, unknown>
  if (typeof v['botId'] !== 'string' || typeof v['accountId'] !== 'string') throw new TypeError('Invalid muse ensure request')
  return {
    botId: v['botId'],
    accountId: v['accountId'],
    show: v['show'] === true,
    bounds: v['bounds'] as WebViewBounds | undefined
  }
}

function parseFileRequestOptions(value: unknown): MuseWorkspaceFileRequestOptions | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid file request options')
  const v = value as Record<string, unknown>
  for (const key of ['artifactId', 'name', 'sessionId', 'mimeType', 'path'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'string') throw new TypeError(`Invalid file request ${key}`)
  }
  return value as MuseWorkspaceFileRequestOptions
}

function parseDownloadRequest(value: unknown): MuseWorkspaceDownloadRequest {
  const opts = parseFileRequestOptions(value) as MuseWorkspaceDownloadRequest | undefined
  if (!opts) throw new TypeError('Invalid workspace download request')
  if (!opts.path?.trim() && !opts.artifactId?.trim() && !opts.name?.trim()) {
    throw new TypeError('Workspace download requires a path, artifactId, or name')
  }
  return opts
}

let registered = false

export function registerMuseIpc(): void {
  if (registered) return
  registered = true

  setMihomoAccountHooks({
    pauseAccount: pauseMuseAccountProxy,
    closeAccountConnections: closeAccountPartitionConnections,
    rebindAccountStreams: rebindNonMuseAccountStreams,
    reapplyAccountProxy: (accId) => applyProxyToPartition(accId)
  })

  ipcMain.handle(MUSE_CHANNELS.ensure, async (event, request: unknown) => {
    const req = parseEnsure(request)
    return managerFor(event).ensure(req.botId, req.accountId, { show: req.show, bounds: req.bounds })
  })

  ipcMain.handle(MUSE_CHANNELS.rpc, async (event, request: unknown) => {
    if (typeof request !== 'object' || request === null) throw new TypeError('Invalid muse rpc request')
    const v = request as MuseRpcRequest & { sendId?: unknown }
    if (typeof v.accountId !== 'string' || typeof v.method !== 'string' ||
        (v.conversationId !== undefined && typeof v.conversationId !== 'string')) throw new TypeError('Invalid muse rpc request')
    const sendId = typeof v.sendId === 'string' && v.sendId.length > 0 && v.sendId.length <= 128 ? v.sendId : undefined
    return managerFor(event).rpc(v.accountId, v.method, v.params, v.conversationId, sendId)
  })

  ipcMain.handle(MUSE_CHANNELS.status, (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).getStatus(accountId) ?? null
  })

  ipcMain.handle(MUSE_CHANNELS.signOut, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    await managerFor(event).signOut(accountId)
    // Strip every Dispatch target for this account (fresh bot + continuable conversations) so
    // re-signing into the same slot never silently re-arms previously allowlisted targets (#376).
    await handleDispatchAccountPurged(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.openLogin, async (event, request: unknown) => {
    const req = parseEnsure(request)
    return managerFor(event).openLogin(req.botId, req.accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.autoLogin, async (event, request: unknown) => {
    const req = parseEnsure(request)
    const r = request as Record<string, unknown>
    if (typeof r['email'] !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(r['email'])) throw new TypeError('Invalid email')
    if (typeof r['inboxUrl'] !== 'string' || !/^https:\/\//.test(r['inboxUrl'])) throw new TypeError('Invalid inbox URL')
    return managerFor(event).autoLogin({ ...req, email: r['email'], inboxUrl: r['inboxUrl'] })
  })

  ipcMain.handle(MUSE_CHANNELS.showLogin, (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).showLogin(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.cancelLogin, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    await managerFor(event).cancelLogin(accountId)
    // `cancelLogin` wipes the account partition just like `signOut`; drop its Dispatch targets too.
    await handleDispatchAccountPurged(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.getQuota, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).getQuota(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.getBackgroundOnline, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).getBackgroundOnline(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.setBackgroundOnline, async (event, accountId: unknown, enabled: unknown) => {
    if (typeof accountId !== 'string' || typeof enabled !== 'boolean') throw new TypeError('Invalid arguments')
    return managerFor(event).setBackgroundOnline(accountId, enabled)
  })

  ipcMain.handle(MUSE_CHANNELS.refreshQuota, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).refreshQuota(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.listSchedules, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).listSchedules(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.listScheduleRuns, async (event, accountId: unknown, jobId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    if (jobId !== undefined && typeof jobId !== 'string') throw new TypeError('Invalid jobId')
    return managerFor(event).listScheduleRuns(accountId, typeof jobId === 'string' ? jobId : undefined)
  })

  ipcMain.handle(MUSE_CHANNELS.runSchedule, async (event, accountId: unknown, jobId: unknown) => {
    if (typeof accountId !== 'string' || typeof jobId !== 'string') throw new TypeError('Invalid schedule run request')
    return managerFor(event).runSchedule(accountId, jobId)
  })

  ipcMain.handle(MUSE_CHANNELS.deleteSchedule, async (event, accountId: unknown, jobId: unknown) => {
    if (typeof accountId !== 'string' || typeof jobId !== 'string') throw new TypeError('Invalid schedule delete request')
    return managerFor(event).deleteSchedule(accountId, jobId)
  })

  ipcMain.handle(MUSE_CHANNELS.getInvite, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).getInvite(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.refreshInvite, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).refreshInvite(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.redeemInvite, async (event, accountId: unknown, code: unknown) => {
    if (typeof accountId !== 'string' || typeof code !== 'string') throw new TypeError('Invalid invite redeem request')
    return managerFor(event).redeemInvite(accountId, code)
  })

  ipcMain.handle(MUSE_CHANNELS.listSessions, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).listSessions(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.mutateSession, async (event, accountId: unknown, mutation: unknown) => {
    if (typeof accountId !== 'string' || typeof mutation !== 'object' || mutation === null) {
      throw new TypeError('Invalid session mutation')
    }
    return managerFor(event).mutateSession(accountId, mutation as never)
  })

  ipcMain.handle(MUSE_CHANNELS.startSession, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).startSession(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.loadSessionHistory, async (event, accountId: unknown, sessionId: unknown) => {
    if (typeof accountId !== 'string' || typeof sessionId !== 'string') {
      throw new TypeError('Invalid loadSessionHistory request')
    }
    return managerFor(event).loadSessionHistory(accountId, sessionId)
  })

  ipcMain.handle(MUSE_CHANNELS.cancelChat, async (event, accountId: unknown, sessionId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).cancelChat(accountId, typeof sessionId === 'string' ? sessionId : undefined)
  })

  ipcMain.handle(MUSE_CHANNELS.listFiles, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).listFiles(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.listConnectors, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).listConnectors(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.connectConnector, async (event, accountId: unknown, connectorId: unknown) => {
    if (typeof accountId !== 'string' || typeof connectorId !== 'string') {
      throw new TypeError('Invalid connector connect request')
    }
    return managerFor(event).connectConnector(accountId, connectorId)
  })

  ipcMain.handle(MUSE_CHANNELS.disconnectConnector, async (event, accountId: unknown, connectorId: unknown) => {
    if (typeof accountId !== 'string' || typeof connectorId !== 'string') {
      throw new TypeError('Invalid connector disconnect request')
    }
    return managerFor(event).disconnectConnector(accountId, connectorId)
  })


  ipcMain.handle(MUSE_CHANNELS.previewWorkspaceFile, async (event, accountId: unknown, path: unknown, options?: unknown) => {
    if (typeof accountId !== 'string' || typeof path !== 'string') throw new TypeError('Invalid preview request')
    return managerFor(event).previewWorkspaceFile(accountId, path, parseFileRequestOptions(options))
  })

  ipcMain.handle(MUSE_CHANNELS.downloadWorkspaceFile, async (event, accountId: unknown, request: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).downloadWorkspaceFile(accountId, parseDownloadRequest(request))
  })

  ipcMain.handle(MUSE_CHANNELS.uploadWorkspaceFile, async (event, accountId: unknown, args: unknown) => {
    if (typeof accountId !== 'string' || typeof args !== 'object' || args === null) {
      throw new TypeError('Invalid upload request')
    }
    const a = args as Record<string, unknown>
    if (typeof a['filename'] !== 'string' || typeof a['mimeType'] !== 'string' || typeof a['dataBase64'] !== 'string') {
      throw new TypeError('Invalid upload request fields')
    }
    return managerFor(event).uploadWorkspaceFile(accountId, {
      filename: a['filename'],
      mimeType: a['mimeType'],
      dataBase64: a['dataBase64']
    })
  })

  ipcMain.handle(MUSE_CHANNELS.syncIdentity, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return managerFor(event).syncIdentity(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.getProxy, async (event, accountId: unknown) => {
    assertMainFrameSender(event)
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    return getProxyView(accountId)
  })

  ipcMain.handle(MUSE_CHANNELS.setProxy, async (event, accountId: unknown, config: unknown) => {
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    if (!config || typeof config !== 'object') throw new TypeError('Invalid proxy config')
    const c = config as MuseProxyConfig
    managerFor(event)
    // Hold outer Mihomo lock around the entire ownership check + proxy store write + binding release
    // so lock order is strictly `withMihomoLock` -> `withProxyStoreLock` and partial writes roll back atomically.
    return runWithMihomoLock(async () => {
      const ownership = inspectManualProxyAgainstMihomo(accountId, c)
      if (ownership === 'conflict') {
        throw new Error('该端口属于 Mihomo 托管端口，请直接通过「机场节点」下拉选择，避免多账号共用同一端口')
      }
      if (ownership === 'own') {
        assertManagedOwnPortReady(accountId, c)
      }
      const managedMeta = ownership === 'own' ? getManagedMihomoMeta(accountId) : undefined
      const resume = pauseMuseAccountProxy(accountId)
      try {
        const view = await saveProxyConfig(accountId, c, {
          skipManagedGuard: ownership !== 'own',
          managedMihomo: managedMeta,
          beforePartitionApply:
            ownership === 'external' ? async (id) => releaseMihomoBindingUnlocked(id) : undefined
        })
        rebindNonMuseAccountStreams(accountId)
        return view
      } finally {
        resume()
      }
    })
  })

  ipcMain.handle(MUSE_CHANNELS.testProxy, async (event, accountId: unknown, config?: unknown) => {
    assertMainFrameSender(event)
    if (typeof accountId !== 'string') throw new TypeError('Invalid accountId')
    if (config !== undefined && (!config || typeof config !== 'object')) {
      throw new TypeError('Invalid proxy config')
    }
    return testAccountProxy(accountId, config as MuseProxyConfig | undefined)
  })

  ipcMain.handle(MUSE_CHANNELS.testPlatformConnectivity, async (event, accountId: unknown, platformId: unknown) => {
    assertMainFrameSender(event)
    if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 256) {
      throw new TypeError('Invalid accountId')
    }
    if (typeof platformId !== 'string' || !platformId.trim() || platformId.length > 64) {
      throw new TypeError('Invalid platformId')
    }
    return probeAccountPlatformConnectivityDeduped(accountId, platformId)
  })

  ipcMain.handle(MUSE_CHANNELS.listProxyPool, async (event) => {
    assertMainFrameSender(event)
    return listProxyPool()
  })

  ipcMain.handle(MUSE_CHANNELS.testProxyPool, async (event, ids?: unknown) => {
    assertMainFrameSender(event)
    if (ids !== undefined && !Array.isArray(ids)) throw new TypeError('Invalid pool item ids')
    const filtered = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : undefined
    return testProxyPoolItems(filtered)
  })

  ipcMain.handle(MUSE_CHANNELS.importProxyPool, async (event, rawText: unknown, defaultMode: unknown) => {
    assertMainFrameSender(event)
    if (typeof rawText !== 'string') throw new TypeError('Invalid proxy pool text')
    const mode: Exclude<MuseProxyMode, 'direct'> =
      defaultMode === 'http' || defaultMode === 'https' || defaultMode === 'socks5h' ? defaultMode : 'socks5'
    return importProxyPool(rawText, mode)
  })

  ipcMain.handle(MUSE_CHANNELS.removeProxyPoolItem, async (event, id: unknown) => {
    assertMainFrameSender(event)
    if (typeof id !== 'string') throw new TypeError('Invalid pool item id')
    return removeProxyPoolItem(id)
  })

  ipcMain.handle(MUSE_CHANNELS.clearProxyPool, async (event) => {
    assertMainFrameSender(event)
    return clearProxyPool()
  })

  ipcMain.handle(MUSE_CHANNELS.assignProxyPool, async (event, accountIds: unknown, keepIds?: unknown) => {
    if (!Array.isArray(accountIds)) throw new TypeError('Invalid accountIds array')
    const ids = accountIds.filter((id): id is string => typeof id === 'string')
    // Accounts that hold a slot but must not be handed a new one (Hark).
    const kept = new Set(Array.isArray(keepIds) ? keepIds.filter((id): id is string => typeof id === 'string') : [])
    managerFor(event)
    // Acquire outer Mihomo lock BEFORE proxy store lock to eliminate AB-BA deadlock.
    return runWithMihomoLock(() =>
      assignProxyPoolToAccounts(
        ids,
        async (accId) => {
          rebindNonMuseAccountStreams(accId)
        },
        // Logins still in flight are not in the renderer list yet; keep their proxy.
        (accId) => kept.has(accId) || [...managers.values()].some((m) => m.isLoginInFlight(accId)),
        pauseMuseAccountProxy,
        async (accId, cfg) => {
          const ownership = inspectManualProxyAgainstMihomo(accId, cfg)
          if (ownership === 'external') {
            return releaseMihomoBindingUnlocked(accId)
          }
          return undefined
        },
        (accId, cfg) => {
          const ownership = inspectManualProxyAgainstMihomo(accId, cfg)
          if (ownership === 'conflict') {
            throw new Error('代理池条目与 Mihomo 托管端口冲突，已跳过分配以避免多账号共端口')
          }
        }
      )
    )
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoStatus, async (event) => {
    managerFor(event)
    return getMihomoStatus()
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoSaveConfig, async (event, input: unknown) => {
    managerFor(event)
    if (!input || typeof input !== 'object') throw new TypeError('Invalid mihomo config')
    return saveMihomoConfig(input as MihomoConfigInput)
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoListNodes, async (event) => {
    managerFor(event)
    return listMihomoNodes()
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoRefreshSub, async (event) => {
    managerFor(event)
    return refreshMihomoSubscription()
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoProbeBindings, async (event, accountIds?: unknown) => {
    managerFor(event)
    if (accountIds !== undefined && !Array.isArray(accountIds)) throw new TypeError('Invalid accountIds')
    const filtered = Array.isArray(accountIds)
      ? accountIds.filter((id): id is string => typeof id === 'string')
      : undefined
    return probeMihomoBindings(filtered)
  })

  ipcMain.handle(MUSE_CHANNELS.mihomoSelectNode, async (event, accountId: unknown, nodeName: unknown) => {
    if (typeof accountId !== 'string' || typeof nodeName !== 'string') {
      throw new TypeError('Invalid accountId or nodeName')
    }
    managerFor(event)
    // Pause and isolate the account BEFORE changing the controller or persisted proxy.
    const resume = pauseMuseAccountProxy(accountId)
    try {
      let savedView: MuseProxyView = { mode: 'direct', hasPassword: false }
      const { status } = await selectMihomoNodeForAccount(accountId, nodeName, async (id, cfg, managedMeta) => {
        savedView = await saveProxyConfig(id, cfg, { skipManagedGuard: true, managedMihomo: managedMeta })
        await closeAccountPartitionConnections(id)
        rebindNonMuseAccountStreams(id)
      })
      return { status, proxy: savedView }
    } finally {
      resume()
    }
  })

  ipcMain.handle(MUSE_CHANNELS.selectOption, async (event, request: unknown) => {
    if (typeof request !== 'object' || request === null) throw new TypeError('Invalid selectOption request')
    const v = request as Record<string, unknown>
    if (typeof v['accountId'] !== 'string' || typeof v['conversationId'] !== 'string') {
      throw new TypeError('Invalid selectOption request')
    }
    if (typeof v['hostMessageId'] !== 'string' || typeof v['selectedText'] !== 'string') {
      throw new TypeError('Invalid selectOption request')
    }
    if (typeof v['optionIndex'] !== 'number' || typeof v['widget'] !== 'object' || v['widget'] === null) {
      throw new TypeError('Invalid selectOption request')
    }
    return managerFor(event).selectOption(v['accountId'] as string, {
      conversationId: v['conversationId'] as string,
      hostMessageId: v['hostMessageId'] as string,
      selectedText: v['selectedText'] as string,
      optionIndex: v['optionIndex'] as number,
      widget: v['widget'] as never,
      sessionId: typeof v['sessionId'] === 'string' ? (v['sessionId'] as string) : undefined
    })
  })

  ipcMain.handle(MUSE_CHANNELS.openExternal, async (event, url: unknown) => {
    assertMainFrameSender(event)
    if (typeof url !== 'string' || !/^https:\/\/(muse\.ai|www\.muse\.ai)(\/|$)/i.test(url)) {
      throw new TypeError('Only https://muse.ai URLs can be opened')
    }
    await shell.openExternal(url)
    return { ok: true as const }
  })

  ipcMain.handle(MUSE_CHANNELS.openHttps, async (event, url: unknown) => {
    assertMainFrameSender(event)
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      throw new TypeError('Only https URLs can be opened')
    }
    await shell.openExternal(url)
    return { ok: true as const }
  })
}
