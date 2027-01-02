import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'
import { UPDATE_CHANNELS, type UpdateStatusEvent } from '@shared/ipc'
import {
  UPDATE_CHECK_PREFERENCES_FILE,
  UPDATE_PREFERENCES_FILE,
  UpdatePromptGate,
  normalizeSemver,
  sanitizeReleaseNotes,
  type UpdatePromptPhase
} from '@shared/updatePrompt'
import { checkFailedMessage, interpretLatestRelease, canPlatformAutoInstall, isNewerVersion } from './updateCheck'
import { inspectMacCodeSignature } from './securityVault'
import { UpdateCheckPreferencesStore } from './updateCheckPreferencesStore'
import { UpdatePromptStore } from './updatePromptStore'
import {
  closeUpdateWindow,
  configureUpdateWindow,
  showUpdateWindow,
  updateUpdateWindowInfo,
  type UpdatePromptDraft
} from './updateWindow'

const STARTUP_DELAY_MS = 8_000
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const GITHUB_OWNER = 'qybaihe'
const GITHUB_REPO = 'botark'
const RELEASES_LATEST = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
const GITHUB_API_LATEST = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`

let started = false
let configured: Promise<void> | undefined
let lastInfo: UpdateInfo | null = null
let latestVersionTag: string | null = null
let downloaded = false
let installing = false
let nativeCheckInFlight = false
let downloadInFlight = false
let installWhenDownloaded = false
let mainWindowProvider: () => BrowserWindow | null = () => null
let promptGate: UpdatePromptGate | null = null
let promptRawNotes: unknown
let promptNotesVersion: string | null = null
let promptManualInstall = false
let promptPhase: UpdatePromptPhase = 'available'
let promptWasSkipped = false
let lastSentPercent = -1
let startupTimer: ReturnType<typeof setTimeout> | undefined
let periodicTimer: ReturnType<typeof setInterval> | undefined
let autoCheckStore: UpdateCheckPreferencesStore | null = null
let autoCheckEnabled = true
let autoInstallSupported = false
let backgroundAbort: AbortController | undefined

interface UpdateCheck {
  manual: boolean
  cancelled?: boolean
  abortController?: AbortController
  done: Promise<void>
}

let activeCheck: UpdateCheck | undefined
const SIGNING_ERROR = /ShipIt|code signature|代码不含资源|did not pass validation/i

// Local patched builds must never auto-download installers or overwrite themselves on quit.
const AUTO_UPDATE_DISABLED = true

/**
 * ShipIt (Squirrel.Mac) requires a valid Developer ID Application signature on macOS.
 * Unsigned/ad-hoc builds fall back to opening the GitHub Release download page;
 * Developer ID signed + notarized builds support native Squirrel auto-install.
 * On Linux, only AppImage builds (which define `APPIMAGE`) support in-place updates;
 * `.deb` and other non-AppImage installs fall back to the release page.
 */
async function canAutoInstall(): Promise<boolean> {
  if (AUTO_UPDATE_DISABLED) return false
  if (!app.isPackaged) return false
  const macCodeSigned = process.platform === 'darwin'
    ? (await inspectMacCodeSignature()).codeSigned
    : false
  return canPlatformAutoInstall(process.platform, process.env, macCodeSigned)
}

function hasAppUpdateConfig(): boolean {
  try {
    return existsSync(join(process.resourcesPath, 'app-update.yml'))
  } catch {
    return false
  }
}

function releaseUrl(version?: string): string {
  const clean = version?.replace(/^v/i, '')
  return clean
    ? `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${clean}`
    : RELEASES_LATEST
}

function broadcast(event: UpdateStatusEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(UPDATE_CHANNELS.event, event)
  }
}

function openReleasePage(version?: string): void {
  void shell.openExternal(releaseUrl(version ?? latestVersionTag ?? lastInfo?.version))
}

function getPromptGate(): UpdatePromptGate {
  if (!promptGate) {
    const store = new UpdatePromptStore(join(app.getPath('userData'), UPDATE_PREFERENCES_FILE))
    promptGate = new UpdatePromptGate({
      load: () => store.load(),
      save: (prefs) => store.save(prefs)
    })
  }
  return promptGate
}

function getAutoCheckStore(): UpdateCheckPreferencesStore {
  if (!autoCheckStore) {
    autoCheckStore = new UpdateCheckPreferencesStore(join(app.getPath('userData'), UPDATE_CHECK_PREFERENCES_FILE))
    autoCheckEnabled = autoCheckStore.getAutoCheckForUpdates()
  }
  return autoCheckStore
}

function clearAutoCheckTimers(): void {
  if (startupTimer !== undefined) {
    clearTimeout(startupTimer)
    startupTimer = undefined
  }
  if (periodicTimer !== undefined) {
    clearInterval(periodicTimer)
    periodicTimer = undefined
  }
}

function scheduleAutoChecks(): void {
  clearAutoCheckTimers()
  if (AUTO_UPDATE_DISABLED || !started || !autoCheckEnabled) return
  // Delay first background check so the window can load; start the 4h interval once it fires
  // so at most one background timer is ever active.
  startupTimer = setTimeout(() => {
    startupTimer = undefined
    if (!autoCheckEnabled) return
    void check(false)
    if (autoCheckEnabled && periodicTimer === undefined) {
      periodicTimer = setInterval(() => {
        void check(false)
      }, CHECK_INTERVAL_MS)
      periodicTimer.unref?.()
    }
  }, STARTUP_DELAY_MS)
  startupTimer.unref?.()
}

function setAutoCheckEnabled(enabled: boolean): boolean {
  if (AUTO_UPDATE_DISABLED) {
    clearAutoCheckTimers()
    return false
  }
  getAutoCheckStore().setAutoCheckForUpdates(enabled)
  const changed = autoCheckEnabled !== enabled
  autoCheckEnabled = enabled
  if (!enabled) {
    clearAutoCheckTimers()
    // An explicit manual check (including a promoted background attempt) is user-initiated:
    // opting out of automatic checks must not abort its fetch or disable its download.
    if (!activeCheck?.manual) {
      backgroundAbort?.abort()
      backgroundAbort = undefined
      if (activeCheck) activeCheck.cancelled = true
      if (autoInstallSupported) autoUpdater.autoDownload = false
    }
    return autoCheckEnabled
  }
  if (autoInstallSupported) autoUpdater.autoDownload = true
  if (started && (changed || (startupTimer === undefined && periodicTimer === undefined))) {
    scheduleAutoChecks()
  }
  return autoCheckEnabled
}

function buildPromptDraft(version: string): UpdatePromptDraft {
  const normalized = normalizeSemver(version) ?? version.trim()
  const notes =
    promptNotesVersion === normalized ? sanitizeReleaseNotes(promptRawNotes) : { text: '', truncated: false }
  return {
    currentVersion: app.getVersion(),
    version,
    releaseNotes: notes.text,
    releaseNotesTruncated: notes.truncated,
    manualInstall: promptManualInstall,
    phase: promptPhase,
    ...(promptPhase === 'downloading' && lastSentPercent >= 0 ? { percent: lastSentPercent } : {}),
    wasSkipped: promptWasSkipped
  }
}

/**
 * Remember raw release notes (keyed by version) / install mode and open the dedicated popup when
 * the session gate allows it (once per version per session for background checks; always for manual).
 * Untrusted notes are sanitized lazily in `buildPromptDraft`, so suppressed checks never scan them.
 */
function maybeShowUpdatePopup(
  version: string,
  opts: { manual: boolean; releaseNotes?: unknown; manualInstall: boolean; phase?: UpdatePromptPhase }
): void {
  if (!opts.manual && !autoCheckEnabled) return
  const gate = getPromptGate()
  const decision = gate.evaluate(version, { manual: opts.manual })
  promptRawNotes = opts.releaseNotes
  promptNotesVersion = normalizeSemver(version) ?? version.trim()
  promptManualInstall = opts.manualInstall
  if (!decision.show) return
  promptWasSkipped = decision.wasSkipped
  promptPhase =
    opts.phase ?? (downloaded ? 'downloaded' : opts.manualInstall ? 'available' : downloadInFlight ? 'downloading' : 'available')
  showUpdateWindow(buildPromptDraft(version))
  gate.markPrompted(version)
}

async function handleUpdateNow(): Promise<void> {
  const version = latestVersionTag ?? lastInfo?.version
  if (version) getPromptGate().clearSkip(version)
  const auto = await canAutoInstall()
  if (auto && downloaded) {
    promptPhase = 'installing'
    updateUpdateWindowInfo({ phase: 'installing' })
    await installOrOpenRelease()
    return
  }
  if (!auto || promptManualInstall) {
    promptManualInstall = true
    await installOrOpenRelease()
    promptPhase = 'opened-release'
    updateUpdateWindowInfo({ phase: 'opened-release', manualInstall: true, percent: undefined })
    return
  }
  // Auto-install is supported: install as soon as the (possibly already running) download finishes.
  installWhenDownloaded = true
  promptPhase = 'downloading'
  updateUpdateWindowInfo({ phase: 'downloading' })
  if (downloadInFlight) return
  downloadInFlight = true
  try {
    await autoUpdater.downloadUpdate()
  } catch (error) {
    downloadInFlight = false
    installWhenDownloaded = false
    promptPhase = 'error'
    updateUpdateWindowInfo({ phase: 'error', errorMessage: checkFailedMessage(error), percent: undefined })
  }
}

function assertPrimarySender(event: IpcMainInvokeEvent): void {
  const win = mainWindowProvider()
  const contents = win?.webContents
  if (
    !win ||
    win.isDestroyed() ||
    !contents ||
    contents.isDestroyed() ||
    event.sender !== contents ||
    !event.senderFrame ||
    event.senderFrame !== contents.mainFrame
  ) {
    throw new Error('Desktop window required')
  }
}

async function checkViaGitHubApi(attempt: UpdateCheck): Promise<void> {
  if (!attempt.manual && (!autoCheckEnabled || attempt.cancelled)) return
  const currentVersion = app.getVersion()
  const controller = attempt.manual ? undefined : new AbortController()
  if (controller) {
    attempt.abortController = controller
    backgroundAbort = controller
  }
  const timeout = AbortSignal.timeout(12_000)
  const signal = controller ? AbortSignal.any([timeout, controller.signal]) : timeout
  try {
    const res = await fetch(GITHUB_API_LATEST, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `BotArk/${currentVersion}`
      },
      signal
    })
    const data: unknown = res.ok ? await res.json().catch(() => null) : null
    if (!attempt.manual && (!autoCheckEnabled || attempt.cancelled)) return
    const outcome = interpretLatestRelease(res, data, currentVersion, isNewerVersion)
    if (outcome.type === 'available') {
      if (
        downloaded &&
        lastInfo?.version?.replace(/^v/i, '') === outcome.version.replace(/^v/i, '') &&
        (await canAutoInstall())
      ) {
        latestVersionTag = outcome.version
        const notes = outcome.releaseNotes ?? (typeof lastInfo.releaseNotes === 'string' ? lastInfo.releaseNotes : undefined)
        if (attempt.manual) {
          maybeShowUpdatePopup(outcome.version, {
            manual: true,
            releaseNotes: notes,
            manualInstall: false,
            phase: 'downloaded'
          })
        }
        broadcast({
          type: 'downloaded',
          version: outcome.version,
          releaseNotes: notes
        })
        return
      }
      latestVersionTag = outcome.version
      downloaded = false
      downloadInFlight = false
      maybeShowUpdatePopup(outcome.version, {
        manual: attempt.manual,
        releaseNotes: outcome.releaseNotes,
        manualInstall: true,
        phase: 'available'
      })
      broadcast({ type: 'available', version: outcome.version, releaseNotes: outcome.releaseNotes, manualInstall: true })
    } else if (attempt.manual) {
      broadcast(outcome.type === 'error' ? { type: 'error', message: outcome.message } : { type: 'not-available', version: currentVersion })
    }
  } catch (error) {
    if (attempt.manual) broadcast({ type: 'error', message: checkFailedMessage(error) })
  } finally {
    if (controller && backgroundAbort === controller) backgroundAbort = undefined
  }
}

async function configure(): Promise<void> {
  const auto = !AUTO_UPDATE_DISABLED && (await canAutoInstall()) && hasAppUpdateConfig()
  autoInstallSupported = auto
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowPrerelease = false
  autoUpdater.logger = null

  autoUpdater.on('update-available', (info) => {
    nativeCheckInFlight = false
    const manual = activeCheck?.manual ?? false
    if (!manual && (!autoCheckEnabled || activeCheck?.cancelled)) return
    const willDownload = auto && Boolean(autoUpdater.autoDownload)
    lastInfo = info
    latestVersionTag = info.version
    downloaded = false
    downloadInFlight = willDownload
    lastSentPercent = -1
    maybeShowUpdatePopup(info.version, {
      manual,
      releaseNotes: info.releaseNotes,
      manualInstall: !auto,
      phase: willDownload ? 'downloading' : 'available'
    })
    broadcast({
      type: 'available',
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      manualInstall: !auto
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    downloadInFlight = true
    const rounded = Math.round(progress.percent)
    if (rounded !== lastSentPercent) {
      lastSentPercent = rounded
      promptPhase = 'downloading'
      updateUpdateWindowInfo({ phase: 'downloading', percent: rounded })
    }
    broadcast({
      type: 'downloading',
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    lastInfo = info
    latestVersionTag = info.version
    downloaded = true
    downloadInFlight = false
    lastSentPercent = 100
    promptPhase = 'downloaded'
    updateUpdateWindowInfo({ phase: 'downloaded', version: info.version, percent: undefined })
    broadcast({
      type: 'downloaded',
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined
    })
    if (installWhenDownloaded) {
      installWhenDownloaded = false
      promptPhase = 'installing'
      updateUpdateWindowInfo({ phase: 'installing' })
      void installOrOpenRelease()
    }
  })

  autoUpdater.on('error', (error) => {
    // Manifest-check errors reject checkForUpdates() and fall back to GitHub in
    // runCheck; they must not discard an already-downloaded update or toast on
    // background checks before the fallback has run.
    if (nativeCheckInFlight) return
    const raw = error?.message || String(error)
    downloadInFlight = false
    installWhenDownloaded = false
    if (SIGNING_ERROR.test(raw) || downloaded || installing) {
      // Signature failures (macOS) and failed in-place installs (e.g. a read-only
      // AppImage path, after which electron-updater latches quitAndInstallCalled)
      // must fall back to a manual download instead of leaving a dead Restart button.
      downloaded = false
      installing = false
      promptManualInstall = true
      promptPhase = 'available'
      updateUpdateWindowInfo({ phase: 'available', manualInstall: true, percent: undefined })
      broadcast({
        type: 'available',
        version: latestVersionTag ?? lastInfo?.version ?? app.getVersion(),
        manualInstall: true
      })
      return
    }
    promptPhase = 'error'
    const message = checkFailedMessage(error)
    updateUpdateWindowInfo({ phase: 'error', errorMessage: message, percent: undefined })
    broadcast({ type: 'error', message })
  })
}

async function runCheck(attempt: UpdateCheck): Promise<void> {
  await configured
  if (!attempt.manual && (AUTO_UPDATE_DISABLED || !autoCheckEnabled || attempt.cancelled)) return
  if ((await canAutoInstall()) && hasAppUpdateConfig()) {
    if (!attempt.manual && (!autoCheckEnabled || attempt.cancelled)) return
    if (autoInstallSupported) autoUpdater.autoDownload = attempt.manual || autoCheckEnabled
    nativeCheckInFlight = true
    try {
      const result = await autoUpdater.checkForUpdates()
      if (!attempt.manual && (!autoCheckEnabled || attempt.cancelled)) {
        void result?.downloadPromise?.catch(() => undefined)
        return
      }
      if (result) {
        if (!result.isUpdateAvailable && attempt.manual) {
          broadcast({ type: 'not-available', version: result.updateInfo.version || app.getVersion() })
        }
        // electron-updater dispatches 'error' before rejecting downloadPromise.
        void result.downloadPromise?.catch(() => undefined)
        return
      }
    } catch {
      // A missing or unreadable native update manifest falls back to GitHub.
    } finally {
      nativeCheckInFlight = false
    }
  }
  await checkViaGitHubApi(attempt)
}

function check(manual = false): Promise<void> {
  if (!manual && AUTO_UPDATE_DISABLED) return Promise.resolve()
  if (activeCheck && !activeCheck.cancelled) {
    if (manual && !activeCheck.manual) {
      activeCheck.manual = true
      if (backgroundAbort && backgroundAbort === activeCheck.abortController) {
        backgroundAbort = undefined
      }
      if (autoInstallSupported) autoUpdater.autoDownload = true
      broadcast({ type: 'checking' })
    }
    return activeCheck.done
  }
  const attempt: UpdateCheck = {
    manual,
    done: Promise.resolve()
      .then(() => runCheck(attempt))
      .finally(() => {
        if (activeCheck === attempt) activeCheck = undefined
      })
  }
  activeCheck = attempt
  if (manual) broadcast({ type: 'checking' })
  return attempt.done
}

async function installOrOpenRelease(): Promise<void> {
  if ((await canAutoInstall()) && downloaded) {
    installing = true
    try {
      autoUpdater.quitAndInstall(false, true)
    } catch {
      installing = false
      downloaded = false
      promptManualInstall = true
      promptPhase = 'available'
      updateUpdateWindowInfo({ phase: 'available', manualInstall: true, percent: undefined })
      broadcast({
        type: 'available',
        version: latestVersionTag ?? lastInfo?.version ?? app.getVersion(),
        manualInstall: true
      })
    }
    return
  }
  openReleasePage(latestVersionTag ?? lastInfo?.version)
}

export function registerUpdaterIpc(getWindow: () => BrowserWindow | null): void {
  mainWindowProvider = getWindow
  configureUpdateWindow({
    getMainWindow: () => mainWindowProvider(),
    callbacks: {
      onUpdateNow: handleUpdateNow,
      onRemindLater: (version) => getPromptGate().remindLater(version),
      onSkipVersion: (version) => getPromptGate().skipVersion(version)
    }
  })
  ipcMain.handle(UPDATE_CHANNELS.check, async (event) => {
    assertPrimarySender(event)
    await check(true)
    return { ok: true as const }
  })
  ipcMain.handle(UPDATE_CHANNELS.install, async (event) => {
    assertPrimarySender(event)
    await installOrOpenRelease()
    return { ok: true as const }
  })
  ipcMain.handle(UPDATE_CHANNELS.version, (event) => {
    assertPrimarySender(event)
    return app.getVersion()
  })
  ipcMain.handle(UPDATE_CHANNELS.openPrompt, (event) => {
    assertPrimarySender(event)
    const version = latestVersionTag ?? lastInfo?.version
    if (version) {
      const phase: UpdatePromptPhase = downloaded
        ? 'downloaded'
        : promptManualInstall
          ? 'available'
          : downloadInFlight
            ? 'downloading'
            : 'available'
      maybeShowUpdatePopup(version, { manual: true, manualInstall: promptManualInstall, phase })
    }
    return { ok: true as const }
  })
  ipcMain.handle(UPDATE_CHANNELS.getAutoCheck, (event) => {
    assertPrimarySender(event)
    return { autoCheckForUpdates: AUTO_UPDATE_DISABLED ? false : getAutoCheckStore().getAutoCheckForUpdates() }
  })
  ipcMain.handle(UPDATE_CHANNELS.setAutoCheck, (event, enabled: unknown) => {
    assertPrimarySender(event)
    if (typeof enabled !== 'boolean') throw new Error('autoCheckForUpdates must be a boolean')
    return { autoCheckForUpdates: setAutoCheckEnabled(enabled) }
  })
}

export function resetUpdaterForTests(): void {
  closeUpdateWindow()
  clearAutoCheckTimers()
  backgroundAbort?.abort()
  backgroundAbort = undefined
  autoCheckStore = null
  autoCheckEnabled = true
  autoInstallSupported = false
  started = false
  configured = undefined
  lastInfo = null
  latestVersionTag = null
  downloaded = false
  installing = false
  nativeCheckInFlight = false
  downloadInFlight = false
  installWhenDownloaded = false
  mainWindowProvider = () => null
  promptGate = null
  promptRawNotes = undefined
  promptNotesVersion = null
  promptManualInstall = false
  promptPhase = 'available'
  promptWasSkipped = false
  lastSentPercent = -1
  activeCheck = undefined
  for (const channel of [
    UPDATE_CHANNELS.check,
    UPDATE_CHANNELS.install,
    UPDATE_CHANNELS.version,
    UPDATE_CHANNELS.openPrompt,
    UPDATE_CHANNELS.getAutoCheck,
    UPDATE_CHANNELS.setAutoCheck
  ]) {
    try {
      ipcMain.removeHandler(channel)
    } catch {
      /* not registered */
    }
  }
}

export function startAutoUpdater(): void {
  if (started) return
  autoCheckEnabled = getAutoCheckStore().getAutoCheckForUpdates()
  started = true
  configured = configure()
  if (AUTO_UPDATE_DISABLED) return
  scheduleAutoChecks()
}
