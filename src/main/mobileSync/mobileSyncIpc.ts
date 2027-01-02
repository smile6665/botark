import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { assertPrimaryWindowSender, isPrimaryWindowSender } from '../ipcSenderGuard'
import {
  isMobileSyncBindMode,
  MOBILE_SYNC_CHANNELS,
  type DirectHermesCredential,
  type MobileBridgeLiveEvent,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncBindMode,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import type { TranscriptExportFormat } from '@shared/transcriptExport'
import { getHermesAccount, listHermesAccountRecords } from '../hermes/hermesStore'
import { stopMobileLiveRun } from '../mcp/liveRunsIpc'
import { getPromptTemplateStoreForMobile } from '../promptTemplates/promptTemplatesIpc'
import { toMobilePromptTemplates } from './mobilePromptTemplates'
import {
  defaultMobileSyncEnabledPath,
  readMobileSyncPrefs,
  rememberMobileSyncEnabled,
  writeMobileSyncPrefs
} from './mobileSyncPrefs'
import {
  defaultMobileSyncDevicesPath,
  MOBILE_DECISION_DECIDE_UNCONFIRMED,
  MOBILE_ROOM_CREATE_UNCONFIRMED,
  MOBILE_SEND_UNCONFIRMED,
  MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED,
  MobileSyncServer,
  SEND_RETRY_TTL_MS
} from './mobileSyncServer'

let syncServer: MobileSyncServer | null = null
let registered = false
const pendingSends = new Map<string, { contents: WebContents; finish: (result: MobileSendResult) => void }>()
const pendingConclusions = new Map<string, { contents: WebContents; finish: (result: MobileRoomSendConclusionResult) => void }>()
const pendingRoomCreates = new Map<string, { contents: WebContents; finish: (result: MobileRoomCreateResult) => void }>()
const pendingDecisionDecides = new Map<
  string,
  { contents: WebContents; decisionId: string; optionId: string; finish: (result: MobileDecisionDecideResult) => void }
>()
const pendingTranscriptExports = new Map<
  string,
  { contents: WebContents; format: TranscriptExportFormat; finish: (result: MobileTranscriptExportResult) => void }
>()

const ALLOWED_DECISION_ERROR_STATUSES = new Set([400, 401, 404, 409, 410, 503])
const ALLOWED_DECISION_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_option',
  'unknown_decision',
  'already_resolved',
  'decision_expired',
  'duplicate_request',
  'unavailable',
  'failed'
])

export function validateDecisionDecideCommandResult(
  raw: unknown,
  expected: { decisionId: string; optionId: string }
): MobileDecisionDecideResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (
      rec['decisionId'] !== expected.decisionId ||
      rec['optionId'] !== expected.optionId ||
      rec['status'] !== 'resolved' ||
      (rec['alreadyResolved'] !== undefined && typeof rec['alreadyResolved'] !== 'boolean')
    ) {
      return null
    }
    return {
      ok: true,
      decisionId: expected.decisionId,
      optionId: expected.optionId,
      status: 'resolved',
      ...(rec['alreadyResolved'] === true ? { alreadyResolved: true } : {})
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_DECISION_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_DECISION_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 401 | 404 | 409 | 410 | 503,
    code: code as Extract<MobileDecisionDecideResult, { ok: false }>['code'],
    message
  }
}

const ALLOWED_EXPORT_ERROR_STATUSES = new Set([400, 404, 503])
const ALLOWED_EXPORT_ERROR_CODES = new Set(['invalid_request', 'not_found', 'unavailable'])

/** Strict validator for untrusted renderer replies to a transcript export request. */
export function validateTranscriptExportCommandResult(
  raw: unknown,
  expectedFormat: TranscriptExportFormat
): MobileTranscriptExportResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec['ok'] !== 'boolean') return null
  if (rec['ok'] === true) {
    if (
      rec['format'] !== expectedFormat ||
      typeof rec['filename'] !== 'string' ||
      typeof rec['mimeType'] !== 'string' ||
      typeof rec['content'] !== 'string' ||
      typeof rec['truncated'] !== 'boolean'
    ) {
      return null
    }
    return {
      ok: true,
      format: expectedFormat,
      filename: rec['filename'],
      mimeType: rec['mimeType'],
      content: rec['content'],
      truncated: rec['truncated']
    }
  }
  const status = rec['status']
  const code = rec['code']
  const message = rec['message']
  if (
    typeof status !== 'number' ||
    !ALLOWED_EXPORT_ERROR_STATUSES.has(status) ||
    typeof code !== 'string' ||
    !ALLOWED_EXPORT_ERROR_CODES.has(code) ||
    typeof message !== 'string'
  ) {
    return null
  }
  return {
    ok: false,
    status: status as 400 | 404 | 503,
    code: code as Extract<MobileTranscriptExportResult, { ok: false }>['code'],
    message
  }
}
const pendingSnapshots = new Map<WebContents, { id: string; promise: Promise<void>; finish: () => void }>()

function broadcastState(state: MobileSyncStateView): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(MOBILE_SYNC_CHANNELS.stateChanged, state)
    } catch {
      /* The renderer can disappear during a sync state change. */
    }
  }
}

function dispatchCommandToRenderer(command: MobileRelayCommand): void {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  if (!win) return
  win.webContents.send(MOBILE_SYNC_CHANNELS.command, command)
}

function dispatchSendToRenderer(
  channel: string,
  command: MobileSendCommand | MobileRoomSendCommand
): Promise<MobileSendResult> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  const unavailable = { ok: false, status: 503, message: 'Desktop renderer is unavailable' } as const
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    // HTTP can time out while the renderer is still handling this request. Keep its
    // acknowledgment listener so the next request with the same ID can reconcile it.
    const onDestroyed = () => finish(MOBILE_SEND_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileSendResult) => {
      clearTimeout(timer)
      pendingSends.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingSends.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(channel, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchSendConclusionToRenderer(
  command: MobileRoomSendConclusionCommand
): Promise<MobileRoomSendConclusionResult> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  const unavailable: MobileRoomSendConclusionResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(unavailable)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileRoomSendConclusionResult) => {
      clearTimeout(timer)
      pendingConclusions.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingConclusions.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.sendConclusionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchCreateRoomToRenderer(command: MobileRoomCreateCommand): Promise<MobileRoomCreateResult> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  const unavailable = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  } as const
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_ROOM_CREATE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileRoomCreateResult) => {
      clearTimeout(timer)
      pendingRoomCreates.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingRoomCreates.set(id, { contents, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.createRoomCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchDecideDecisionToRenderer(command: MobileDecisionDecideCommand): Promise<MobileDecisionDecideResult> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  const unavailable: MobileDecisionDecideResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_DECISION_DECIDE_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileDecisionDecideResult) => {
      clearTimeout(timer)
      pendingDecisionDecides.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingDecisionDecides.set(id, {
      contents,
      decisionId: command.decisionId,
      optionId: command.optionId,
      finish
    })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.decideDecisionCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function dispatchExportTranscriptToRenderer(
  command: MobileTranscriptExportCommand
): Promise<MobileTranscriptExportResult> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())
  const unavailable: MobileTranscriptExportResult = {
    ok: false,
    status: 503,
    code: 'unavailable',
    message: 'Desktop renderer is unavailable'
  }
  if (!win) return Promise.resolve(unavailable)
  const contents = win.webContents
  const id = randomUUID()
  return new Promise((resolve) => {
    const onDestroyed = () => finish(MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED)
    const timer = setTimeout(onDestroyed, SEND_RETRY_TTL_MS).unref()
    const finish = (result: MobileTranscriptExportResult) => {
      clearTimeout(timer)
      pendingTranscriptExports.delete(id)
      contents.removeListener('destroyed', onDestroyed)
      resolve(result)
    }
    pendingTranscriptExports.set(id, { contents, format: command.format, finish })
    contents.once('destroyed', onDestroyed)
    try {
      contents.send(MOBILE_SYNC_CHANNELS.exportTranscriptCommand, id, command)
    } catch {
      finish(unavailable)
    }
  })
}

function listPromptTemplatesForMobile() {
  const store = getPromptTemplateStoreForMobile()
  return store ? toMobilePromptTemplates(store.templates) : []
}

function requestRendererSnapshot(preferred?: WebContents): Promise<void> {
  const contents = preferred ?? BrowserWindow.getAllWindows()
    .find((win) => !win.isDestroyed() && !win.webContents.isDestroyed())?.webContents
  if (!contents || contents.isDestroyed()) return Promise.resolve()
  const pending = pendingSnapshots.get(contents)
  if (pending) return pending.promise

  const id = randomUUID()
  let complete!: () => void
  const promise = new Promise<void>((resolve) => { complete = resolve })
  const finish = () => {
    clearTimeout(timer)
    pendingSnapshots.delete(contents)
    contents.removeListener('destroyed', finish)
    complete()
  }
  const timer = setTimeout(finish, 3_000)
  pendingSnapshots.set(contents, { id, promise, finish })
  contents.once('destroyed', finish)
  try {
    contents.send(MOBILE_SYNC_CHANNELS.stateChanged, { ...ensureServer().getState(), snapshotRequestId: id })
  } catch {
    finish()
  }
  return promise
}

async function stopServer(): Promise<MobileSyncStateView> {
  for (const pending of pendingSnapshots.values()) pending.finish()
  return ensureServer().stop()
}

function collectDirectHermesCredentials(): DirectHermesCredential[] {
  const out: DirectHermesCredential[] = []
  try {
    for (const rec of listHermesAccountRecords()) {
      const full = getHermesAccount(rec.accountId)
      if (!full?.baseUrl) continue
      out.push({
        accountId: full.accountId,
        baseUrl: full.baseUrl,
        apiKey: full.apiKey,
        model: full.model,
        displayName: full.displayName
      })
    }
  } catch {
    /* keychain locked or empty */
  }
  return out
}

function mobileSyncPrefsPath(): string {
  return defaultMobileSyncEnabledPath(app.getPath('userData'))
}

function rememberEnabled(enabled: boolean, currentBindMode: MobileSyncBindMode): void {
  try {
    rememberMobileSyncEnabled(mobileSyncPrefsPath(), enabled, currentBindMode)
  } catch {
    /* best effort */
  }
}

function rememberBindMode(bindMode: MobileSyncBindMode): void {
  try {
    writeMobileSyncPrefs(mobileSyncPrefsPath(), { enabled: rememberedEnabled(), bindMode })
  } catch {
    /* best effort */
  }
}

function rememberedEnabled(): boolean {
  return readMobileSyncPrefs(mobileSyncPrefsPath(), () => 'all').enabled
}

function ensureServer(): MobileSyncServer {
  if (!syncServer) {
    const prefs = readMobileSyncPrefs(mobileSyncPrefsPath())
    syncServer = new MobileSyncServer({
      storePath: defaultMobileSyncDevicesPath(app.getPath('userData')),
      appVersion: app.getVersion(),
      bindMode: prefs.bindMode,
      recommendTailscaleBind: prefs.recommendTailscaleBind,
      getDirectCredentials: collectDirectHermesCredentials,
      onCommand: dispatchCommandToRenderer,
      onSendMessage: (command) => dispatchSendToRenderer(MOBILE_SYNC_CHANNELS.sendCommand, command),
      onSendRoomMessage: (command) => dispatchSendToRenderer(MOBILE_SYNC_CHANNELS.sendRoomCommand, command),
      onSendConclusion: dispatchSendConclusionToRenderer,
      onCreateRoom: dispatchCreateRoomToRenderer,
      onDecideDecision: dispatchDecideDecisionToRenderer,
      onStopLiveRun: (runId) => stopMobileLiveRun(runId),
      listPromptTemplates: listPromptTemplatesForMobile,
      onExportTranscript: dispatchExportTranscriptToRenderer,
      refreshSnapshot: requestRendererSnapshot,
      onStateChange: broadcastState
    })
  }
  return syncServer
}

/** Restart the mobile sync server the user left running before the app quit. */
export async function autoStartMobileSyncServer(): Promise<void> {
  if (!rememberedEnabled()) return
  try {
    await ensureServer().start()
  } catch (error) {
    console.error('[mobile-sync] auto start failed', error)
  }
}

export async function stopMobileSyncServer(): Promise<void> {
  if (syncServer) {
    await stopServer().catch(() => undefined)
  }
}

export function registerMobileSyncIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  ipcMain.on(MOBILE_SYNC_CHANNELS.sendCommandResult, (event, requestId: string, result: MobileSendResult) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    const pending = pendingSends.get(requestId)
    if (pending?.contents === event.sender) pending.finish(result)
  })

  ipcMain.on(
    MOBILE_SYNC_CHANNELS.sendConclusionCommandResult,
    (event, requestId: string, result: MobileRoomSendConclusionResult) => {
      if (!isPrimaryWindowSender(event, getWindow)) return
      const pending = pendingConclusions.get(requestId)
      if (pending?.contents === event.sender) pending.finish(result)
    }
  )

  ipcMain.on(MOBILE_SYNC_CHANNELS.createRoomCommandResult, (event, requestId: string, result: MobileRoomCreateResult) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    const pending = pendingRoomCreates.get(requestId)
    if (pending?.contents === event.sender) pending.finish(result)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.decideDecisionCommandResult, (event, requestId: string, result: unknown) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    if (typeof requestId !== 'string') return
    const pending = pendingDecisionDecides.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateDecisionDecideCommandResult(result, {
      decisionId: pending.decisionId,
      optionId: pending.optionId
    })
    pending.finish(validated ?? MOBILE_DECISION_DECIDE_UNCONFIRMED)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.exportTranscriptCommandResult, (event, requestId: string, result: unknown) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    if (typeof requestId !== 'string') return
    const pending = pendingTranscriptExports.get(requestId)
    if (pending?.contents !== event.sender) return
    const validated = validateTranscriptExportCommandResult(result, pending.format)
    pending.finish(validated ?? MOBILE_TRANSCRIPT_EXPORT_UNCONFIRMED)
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.getState, (event) => {
    assertPrimaryWindowSender(event, getWindow)
    return ensureServer().getState()
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.start, async (event) => {
    assertPrimaryWindowSender(event, getWindow)
    const next = await ensureServer().start()
    rememberEnabled(true, next.bindMode)
    return next
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.stop, async (event) => {
    assertPrimaryWindowSender(event, getWindow)
    rememberEnabled(false, ensureServer().getBindMode())
    return stopServer()
  })
  ipcMain.handle(MOBILE_SYNC_CHANNELS.rotatePairing, (event) => {
    assertPrimaryWindowSender(event, getWindow)
    return ensureServer().rotatePairing()
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.setBindMode, (event, mode: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (!isMobileSyncBindMode(mode)) throw new TypeError('bindMode must be "tailscale-localhost" or "all"')
    const next = ensureServer().setBindMode(mode)
    // Explicit choice: persist bindMode (preserving auto-start) and clear the one-time upgrade hint.
    rememberBindMode(next.bindMode)
    return next
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.setIncludeDirectCredentials, (event, enabled: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    return ensureServer().setIncludeDirectCredentials(Boolean(enabled))
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.revokeDevice, (event, deviceId: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof deviceId !== 'string') throw new TypeError('deviceId must be a string')
    return ensureServer().revokeDevice(deviceId)
  })

  ipcMain.handle(MOBILE_SYNC_CHANNELS.exportOfflineBundle, async (event) => {
    const win = assertPrimaryWindowSender(event, getWindow)
    const srv = ensureServer()
    await requestRendererSnapshot(event.sender)
    const { bundleJson, transferKey, fingerprint } = srv.createOfflineEncryptedBundle()
    const defaultName = `BotArk-Sync-${fingerprint}.botark-sync`
    const result = await dialog.showSaveDialog(win, {
      title: nativeDisplayCopy("导出加密同步包（可通过隔空投送发送到 iPhone）", "Export encrypted sync package (can AirDrop to iPhone)"),
      defaultPath: defaultName,
      filters: [{ name: 'BotArk Sync Bundle', extensions: ['botark-sync', 'json'] }]
    })
    if (result.canceled || !result.filePath) {
      return { canceled: true as const }
    }
    writeFileSync(result.filePath, bundleJson, { encoding: 'utf8', mode: 0o600 })
    return {
      canceled: false as const,
      filePath: result.filePath,
      transferKey,
      fingerprint
    }
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushSnapshot, (event, snapshot: unknown) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    if (!snapshot || typeof snapshot !== 'object') return
    const { snapshotRequestId, publishSnapshot, syncEpoch, syncRevision, ...workspace } = snapshot as MobileWorkspaceSnapshotUpdate
    const sync = {
      epoch: typeof syncEpoch === 'string' ? syncEpoch : undefined,
      revision: typeof syncRevision === 'number' ? syncRevision : undefined
    }
    if (snapshotRequestId) {
      const pending = pendingSnapshots.get(event.sender)
      if (pending && pending.id !== snapshotRequestId) return
      ensureServer().updateSnapshot(workspace, pending ? Boolean(publishSnapshot) : true, sync)
      pending?.finish()
    } else {
      ensureServer().updateSnapshot(workspace, true, sync)
    }
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushSnapshotPatch, (event, patch: unknown) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    if (!patch || typeof patch !== 'object') return
    ensureServer().applySnapshotPatch(patch as MobileWorkspaceSnapshotPatch)
  })

  ipcMain.on(MOBILE_SYNC_CHANNELS.pushEvent, (event, payload: unknown) => {
    if (!isPrimaryWindowSender(event, getWindow)) return
    if (!syncServer || !payload || typeof payload !== 'object') return
    syncServer.broadcastLiveEvent(payload as MobileBridgeLiveEvent)
  })
}
