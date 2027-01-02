import { DISPLAY_LOCALE_CHANNEL } from '@shared/displayLocale'
import {
  DISPLAY_CAPTION_SIDE_CHANNEL,
  DISPLAY_STYLE_CHANNEL,
  DISPLAY_THEME_CHANNEL,
  isCaptionSide,
  isDisplayStyle,
  isDisplayTheme,
  mainWindowTitleBarOptions,
  titleBarOverlayAppearance,
  windowBackgroundColor,
  type CaptionSide,
  type DisplayStyle,
  type DisplayTheme
} from '@shared/displayTheme'
import { readJsonFile, writeJsonAtomic } from './jsonFile'
import { getNativeDisplayLocale, setNativeDisplayLocale } from './nativeDisplayCopy'
import { isPrimaryWindowSender } from './ipcSenderGuard'
import { registerSlackIpc, stopSlack } from './slack/slackIpc'
import { registerWorkspaceIpc, stopWorkspaces } from './mcp/hub'
import { registerWorkspacePortalIpc, stopWorkspacePortals } from './mcp/workspacePortal'
import { registerProjectsIpc } from './projects/projectIpc'
import { disposeCredentialBroker, registerCredentialVaultIpc } from './credentials/credentialIpc'
import { maybeStartDispatchConnectorFromEnv, registerDispatchMcpIpc, setDispatchConnectorStateListener, stopDispatchConnector } from './mcp/dispatchIpc'
import { join } from 'node:path'
import { app, autoUpdater, BrowserWindow, ipcMain, Menu, nativeTheme, shell } from 'electron'
import { SETTINGS_MENU_CHANNEL } from '@shared/settingsMenu'
import { createSettingsRequestQueue, settingsMenuTemplate } from './settingsMenu'
import { attachWebViewManager, registerWebViewIpc } from './webViewIpc'
import { attachMuseSessionManager, disposeAllMuseManagers, registerMuseIpc } from './muse/museIpc'
import { registerUpdaterIpc, startAutoUpdater } from './updater'
import { registerGrokIpc } from './grok/grokIpc'
import { stopGrokAccountWatch } from './grok/grokWatchManager'
import { registerHarkIpc } from './hark/harkIpc'
import { cancelHarkWatch } from './hark/harkClient'
import { registerDotIpc } from './dot/dotIpc'
import { closeCelsiusWatcher } from './dot/dotClient'
import { registerHermesIpc } from './hermes/hermesIpc'
import { cancelAllHermesRuns } from './hermes/hermesClient'
import { registerAntigravityIpc } from './antigravity/antigravityIpc'
import { cancelAllAntigravityRuns } from './antigravity/antigravityClient'
import { registerCueIpc } from './cue/cueIpc'
import { findCueCallbackArg, handleCueDesktopCallbackUrl } from './cue/cueDesktopHandoff'
import { stopCueAccountWatch } from './cue/cueWatchManager'
import { registerGeminiIpc, disposeGeminiIpc } from './gemini/geminiIpc'
import { registerQwenIpc, disposeQwenIpc } from './qwen/qwenIpc'
import { registerDoubaoIpc, disposeDoubaoIpc } from './doubao/doubaoIpc'
import { registerGeminiWebIpc } from './gemini-web/geminiWebIpc'
import { cancelAllGeminiWebRuns } from './gemini-web/geminiWebClient'
import { registerDsBotIpc } from './dsbot/dsBotIpc'
import { registerOrcaIpc, cancelAllOrcaRuns } from './orca/orcaIpc'
import { cancelAllDsBotRuns } from './dsbot/dsBotClient'
import { autoStartMobileSyncServer, registerMobileSyncIpc, stopMobileSyncServer } from './mobileSync/mobileSyncIpc'
import { defaultMobileSyncEnabledPath, readMobileSyncPrefs } from './mobileSync/mobileSyncPrefs'
import { registerPeerSyncIpc, stopPeerSync } from './peersync/ipc'
import {
  createPeerInviteDeepLinkRouter,
  isPeerInviteSchemeUrl,
  registerPeerInviteDeepLinkIpc,
  registerPeerInviteProtocol
} from './peersync/deepLink'
import { PEER_SYNC_CHANNELS } from '@shared/peerSync'
import { registerTodayIpc } from './today/todayIpc'
import { registerFoIpc } from './fo/foIpc'
import { registerTranscriptExportIpc } from './transcriptExportIpc'
import { clearNotificationBadge, registerNotificationsIpc } from './notifications/notificationsIpc'
import { notifyOutboxRendererUnavailable, registerOutboxIpc } from './outbox/outboxIpc'
import { registerPromptTemplatesIpc } from './promptTemplates/promptTemplatesIpc'
import { TRAY_OPEN_DECISION_INBOX_CHANNEL } from '@shared/tray'
import { decideCloseAction } from './tray/trayLogic'
import { createDesktopTray, registerTrayIpc } from './tray/trayIpc'
import type { DesktopTrayManager } from './tray/trayManager'
import { registerSidebarVisibilityIpc } from './sidebarVisibility/sidebarVisibilityIpc'
import {
  notifySchedulesRendererUnavailable,
  registerSchedulesIpc,
  startSchedules,
  stopSchedules
} from './schedules/schedulesIpc'
import { todayCancelLogin } from './today/todayClient'
import { applyAllStoredProxies } from './muse/accountProxy'
import { startMihomoIfEnabled, stopMihomo } from './muse/mihomoManager'
import { closeAllLocalProxyBridges } from './localProxyBridge'
import { hardenVaultFilePermissions, registerVaultIpc } from './securityVault'
import { getAppWindowIcon } from './appIcon'
import { resolveUserDataDir } from './portableDataDir'
import { startTrafficReport } from './muse-native/traffic'

try {
  app.commandLine?.appendSwitch?.('disable-blink-features', 'AutomationControlled')
} catch {
  /* ignore in test environments */
}

const isMac = process.platform === 'darwin'
let mainWindow: BrowserWindow | null = null
let quitting = false
let readyForDeepLinks = false
let startHiddenInTray = false
let trayManager: DesktopTrayManager | null = null
const pendingCueCallbacks: string[] = []
const settingsRequests = createSettingsRequestQueue(() => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send(SETTINGS_MENU_CHANNEL.open)
})
const decisionInboxRequests = createSettingsRequestQueue(() => {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return
  mainWindow.webContents.send(TRAY_OPEN_DECISION_INBOX_CHANNEL)
})
const peerInviteLinks = createPeerInviteDeepLinkRouter({
  canActivate: () => readyForDeepLinks && !quitting,
  onActivate: () => {
    revealMainWindow()
  },
  send: (invite) => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return false
    try {
      mainWindow.webContents.send(PEER_SYNC_CHANNELS.inviteLink, invite)
      return true
    } catch {
      return false
    }
  },
  // Never log the URL itself: a peer invite carries the pairing secret.
  onIgnored: (reason) => {
    console.info(`[peersync] ignored ${reason} botark:// link`)
  }
})

/** Restore the Dock icon (if hidden), recreate the window if needed, and bring it to the front. */
function revealMainWindow(): BrowserWindow {
  startHiddenInTray = false
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow()
    peerInviteLinks.markWindowReady()
  }
  const win = mainWindow
  const show = (): void => {
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    trayManager?.onWindowShown()
  }
  if (trayManager?.isDockHidden()) {
    void trayManager.ensureDockVisible().finally(show)
  } else {
    show()
  }
  return win
}

function hideMainWindowToTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isFullScreen()) {
    mainWindow.once('leave-full-screen', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return
      mainWindow.hide()
      trayManager?.onWindowHiddenToTray()
    })
    mainWindow.setFullScreen(false)
    return
  }
  mainWindow.hide()
  trayManager?.onWindowHiddenToTray()
}

function readRememberedMobileSyncEnabled(): boolean {
  try {
    return readMobileSyncPrefs(defaultMobileSyncEnabledPath(app.getPath('userData'))).enabled
  } catch {
    return false
  }
}

function updateSettingsMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(settingsMenuTemplate(app.getName(), () => {
    if (quitting) return
    revealMainWindow()
    settingsRequests.request()
  }, getNativeDisplayLocale())))
}

let activeDisplayStyle: DisplayStyle = 'default'
let activeCaptionSide: CaptionSide = 'end'

function displayThemePath(): string {
  return join(app.getPath('userData'), 'display-theme.json')
}

function restorePersistedDisplayTheme(): void {
  try {
    const saved = readJsonFile<{ theme?: DisplayTheme; style?: DisplayStyle }>(
      displayThemePath(),
      {},
      (raw) =>
        typeof raw === 'object' &&
        raw !== null &&
        (!('theme' in raw) || isDisplayTheme((raw as { theme?: unknown }).theme)) &&
        (!('style' in raw) || isDisplayStyle((raw as { style?: unknown }).style))
    )
    if (saved.theme) nativeTheme.themeSource = saved.theme
    if (saved.style) activeDisplayStyle = saved.style
  } catch {
    /* ignore unreadable preference file and fall back to default theme */
  }
}

function persistDisplayTheme(theme: DisplayTheme, style: DisplayStyle = activeDisplayStyle): void {
  try {
    writeJsonAtomic(displayThemePath(), { theme, style })
  } catch {
    /* best effort */
  }
}

function syncMainWindowBackground(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const dark = nativeTheme.shouldUseDarkColors
  mainWindow.setBackgroundColor(windowBackgroundColor(dark, activeDisplayStyle))
  if (!isMac) {
    try {
      mainWindow.setTitleBarOverlay(titleBarOverlayAppearance(dark, activeDisplayStyle, activeCaptionSide))
    } catch {
      /* Overlay is unavailable until the window is created with titleBarOverlay. */
    }
  }
}

function registerDisplayIpc(): void {
  ipcMain.on(DISPLAY_LOCALE_CHANNEL, (event, locale: unknown) => {
    if (!isPrimaryWindowSender(event, () => mainWindow)) return
    if (setNativeDisplayLocale(locale)) {
      if (isMac) updateSettingsMenu()
      trayManager?.refreshMenu()
    }
  })
  ipcMain.on(DISPLAY_THEME_CHANNEL, (event, theme: unknown) => {
    const contents = mainWindow?.webContents
    if (!contents || !event.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) return
    if (!isDisplayTheme(theme)) return
    if (nativeTheme.themeSource !== theme) {
      nativeTheme.themeSource = theme
      persistDisplayTheme(theme, activeDisplayStyle)
    }
    syncMainWindowBackground()
  })
  ipcMain.on(DISPLAY_STYLE_CHANNEL, (event, style: unknown) => {
    const contents = mainWindow?.webContents
    if (!contents || !event.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) return
    if (!isDisplayStyle(style)) return
    if (activeDisplayStyle !== style) {
      activeDisplayStyle = style
      persistDisplayTheme(nativeTheme.themeSource, style)
    }
    syncMainWindowBackground()
  })
  ipcMain.on(DISPLAY_CAPTION_SIDE_CHANNEL, (event, side: unknown) => {
    const contents = mainWindow?.webContents
    if (!contents || !event.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) return
    if (!isCaptionSide(side) || activeCaptionSide === side) return
    activeCaptionSide = side
    syncMainWindowBackground()
  })
  nativeTheme.on('updated', syncMainWindowBackground)
  if (isMac) {
    ipcMain.on(SETTINGS_MENU_CHANNEL.ready, (event) => {
      if (isPrimaryWindowSender(event, () => mainWindow)) {
        settingsRequests.rendererReady()
      }
    })
    updateSettingsMenu()
  }
}

if (isMac) {
  autoUpdater.on('before-quit-for-update', () => {
    quitting = true
  })
}

function dispatchCueCallback(rawUrl: string): void {
  if (!readyForDeepLinks) {
    pendingCueCallbacks.push(rawUrl)
    return
  }
  void handleCueDesktopCallbackUrl(rawUrl).catch((err) =>
    console.error('[cue] desktop callback failed', err instanceof Error ? err.message : err)
  )
  if (!quitting) revealMainWindow()
}

// macOS delivers `cuedev://oauth/desktop-callback?...` and `botark://peer-invite?...` via
// `open-url` instead of `second-instance`. This can fire before `app.whenReady()`.
app.on('open-url', (event, url) => {
  if (typeof url !== 'string') return
  if (url.toLowerCase().startsWith('cuedev://')) {
    event.preventDefault()
    dispatchCueCallback(url)
    return
  }
  if (isPeerInviteSchemeUrl(url)) {
    event.preventDefault()
    peerInviteLinks.handleUrl(url)
  }
})

const userDataResolution = resolveUserDataDir({
  argv: process.argv,
  env: process.env,
  platform: process.platform,
  execPath: process.execPath,
  exePath: app.getPath('exe'),
  appDataPath: app.getPath('appData'),
  defaultUserDataPath: app.getPath('userData')
})
if (userDataResolution.warning) {
  console.warn(userDataResolution.warning)
}
app.setPath('userData', userDataResolution.dir)

// Two instances share userData and race on every JSON store and on
// Chromium's profile; hand the second launch over to the first.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Windows delivers `cuedev://oauth/desktop-callback?...` (Cue browser login) as an argv entry.
    const cueCallback = findCueCallbackArg(argv)
    if (cueCallback) {
      dispatchCueCallback(cueCallback)
    }
    if (quitting) return
    // A second launch always surfaces the existing window, even when hidden in the tray.
    const win = revealMainWindow()
    // Windows/Linux deliver `botark://peer-invite?...` as an argv entry.
    peerInviteLinks.handleArgv(argv)
    if (Array.isArray(argv) && argv.includes('--open-grok-login')) {
      void win.webContents
        .executeJavaScript("window.dispatchEvent(new CustomEvent('bothub:open-grok-login'))")
        .catch(() => undefined)
    }
  })
}

// A stray rejection or transient socket error in a timer/proxy/IPC handler
// should be logged cleanly instead of crashing the whole desktop workspace.
process.on('unhandledRejection', (reason) => {
  const text = reason instanceof Error ? `${reason.name}: ${reason.message}` : typeof reason
  console.error('[bothub] unhandled rejection:', text.slice(0, 300))
})
process.on('uncaughtException', (error) => {
  console.error('[bothub] uncaught exception:', `${error.name}: ${error.message}`.slice(0, 300))
})

function createMainWindow(): BrowserWindow {
  const windowIcon = getAppWindowIcon()
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 620,
    show: false,
    title: 'BotArk',
    backgroundColor: windowBackgroundColor(nativeTheme.shouldUseDarkColors, activeDisplayStyle),
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...mainWindowTitleBarOptions(process.platform, nativeTheme.shouldUseDarkColors, activeDisplayStyle),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Built-in PDF viewer for previewed PDFs (blob: iframes in NativeDocumentDialog).
      plugins: true
    }
  })

  settingsRequests.rendererUnavailable()
  decisionInboxRequests.rendererUnavailable()
  peerInviteLinks.markWindowUnavailable()
  win.webContents.on('did-start-loading', () => {
    if (win.webContents.isLoadingMainFrame()) {
      settingsRequests.rendererUnavailable()
      decisionInboxRequests.rendererUnavailable()
      peerInviteLinks.markRendererUnavailable()
      notifySchedulesRendererUnavailable()
      notifyOutboxRendererUnavailable()
    }
  })

  // Embedded platform web sessions (hidden until the renderer attaches one).
  const views = attachWebViewManager(win)
  attachMuseSessionManager(win, views)

  const showMainWindow = (): void => {
    if (win.isDestroyed() || startHiddenInTray) return
    if (!win.isVisible()) win.show()
  }
  win.once('ready-to-show', showMainWindow)
  win.webContents.once('did-finish-load', showMainWindow)
  setTimeout(showMainWindow, 1500)

  win.on('show', () => {
    trayManager?.onWindowShown()
  })

  // Closing hides instead of destroying when:
  // - minimize-to-tray is on and the tray is alive (all platforms), or
  // - macOS default (red button hides to Dock; a re-created window used to start
  //   a second Muse session manager while the old one kept its timers running).
  // Explicit quit (`quitting`) and a failed tray never trap the window.
  win.on('close', (event) => {
    const action = trayManager
      ? trayManager.decideClose(quitting)
      : decideCloseAction({
          platform: process.platform,
          isQuitting: quitting,
          minimizeToTrayOnClose: false,
          trayAlive: false
        })
    if (action === 'allow-close') return
    event.preventDefault()
    if (action === 'hide-to-tray') {
      hideMainWindowToTray()
      return
    }
    // Hiding a fullscreen window leaves an empty black Space behind.
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide())
      win.setFullScreen(false)
    } else {
      win.hide()
    }
  })
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
      peerInviteLinks.markWindowUnavailable()
    }
  })

  // Never open new Electron windows from the renderer; hand http(s) links to the OS.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // The app is a single page: block navigations (e.g. a file dropped onto the
  // window) that would replace the UI. Reloads are not affected.
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  // Self-heal if Chromium's renderer process crashes or runs out of memory.
  win.webContents.on('render-process-gone', (_event, details) => {
    settingsRequests.rendererUnavailable()
    peerInviteLinks.markRendererUnavailable()
    console.error('[bothub] renderer gone:', details.reason, 'exitCode=', details.exitCode)
    if (!quitting && !win.isDestroyed() && details.reason !== 'clean-exit') {
      setTimeout(() => {
        if (!quitting && !win.isDestroyed()) win.webContents.reload()
      }, 600)
    }
  })
  win.on('unresponsive', () => {
    console.warn('[bothub] main window became unresponsive')
  })

  const wantGrokLogin = process.argv.includes('--open-grok-login')
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    const targetUrl = wantGrokLogin
      ? `${devUrl}${devUrl.includes('?') ? '&' : '?'}openGrokLogin=1`
      : devUrl
    void win.loadURL(targetUrl)
  } else {
    void win.loadFile(
      join(__dirname, '../renderer/index.html'),
      wantGrokLogin ? { query: { openGrokLogin: '1' } } : undefined
    )
  }

  return win
}

let shutdownStarted = false
let shutdownFinished = false

app.on('before-quit', (event) => {
  quitting = true
  clearNotificationBadge()
  trayManager?.destroy()
  if (shutdownFinished) return
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  stopSchedules()
  disposeCredentialBroker()
  stopGrokAccountWatch('*')
  closeCelsiusWatcher('*')
  cancelHarkWatch('*')
  cancelAllHermesRuns('*')
  cancelAllAntigravityRuns('*')
  disposeGeminiIpc()
  disposeQwenIpc()
  disposeDoubaoIpc()
  cancelAllGeminiWebRuns('*')
  cancelAllDsBotRuns('*')
  cancelAllOrcaRuns('*')
  stopCueAccountWatch('*')
  todayCancelLogin()
  disposeAllMuseManagers()
  const cleanup = Promise.allSettled([
    stopSlack(),
    stopWorkspaces(),
    stopWorkspacePortals(),
    stopDispatchConnector({ awaitPending: true }),
    stopMobileSyncServer(),
    stopPeerSync(),
    closeAllLocalProxyBridges(),
    stopMihomo()
  ])
  const deadline = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2500)
    timer.unref?.()
  })
  void Promise.race([cleanup, deadline]).finally(() => {
    shutdownFinished = true
    app.quit()
  })
})

app.on('will-quit', () => {
  quitting = true
  trayManager?.destroy()
})

app.whenReady().then(async () => {
  if (!gotLock) return
  hardenVaultFilePermissions()
  // Start managed Mihomo listeners (when enabled) before applying stored account proxies.
  await startMihomoIfEnabled().catch((err) => console.warn('[mihomo] startup failed', err))
  // Finish restoring the Chromium partitions before starting account clients.
  await applyAllStoredProxies()
  registerWebViewIpc()
  registerMuseIpc()
  startTrafficReport((line) => console.info(`[muse] ${line}`))
  registerUpdaterIpc(() => mainWindow)
  registerGrokIpc(() => mainWindow)
  registerHarkIpc(() => mainWindow)
  registerDotIpc(() => mainWindow)
  registerHermesIpc(() => mainWindow)
  registerAntigravityIpc(() => mainWindow)
  registerCueIpc(() => mainWindow)
  registerGeminiIpc(() => mainWindow)
  registerQwenIpc(() => mainWindow)
  registerDoubaoIpc(() => mainWindow)
  registerGeminiWebIpc(() => mainWindow)
  registerDsBotIpc(() => mainWindow)
  registerOrcaIpc(() => mainWindow)
  registerTodayIpc(() => mainWindow)
  registerTranscriptExportIpc(() => mainWindow)
  registerFoIpc(() => mainWindow)
  registerMobileSyncIpc(() => mainWindow)
  registerPeerSyncIpc(() => mainWindow)
  registerPeerInviteDeepLinkIpc({
    getWindow: () => mainWindow,
    onRendererReady: () => peerInviteLinks.markRendererReady()
  })
  void registerPeerInviteProtocol()
  void autoStartMobileSyncServer()
  registerVaultIpc(() => mainWindow)
  registerWorkspaceIpc(() => mainWindow)
  registerWorkspacePortalIpc(() => mainWindow)
  registerProjectsIpc(() => mainWindow)
  registerDispatchMcpIpc(() => mainWindow)
  registerCredentialVaultIpc(() => mainWindow)
  setDispatchConnectorStateListener((running) => {
    trayManager?.updateStatus({ services: { dispatchMcp: running } })
  })
  void maybeStartDispatchConnectorFromEnv()
  registerSlackIpc(() => mainWindow)
  registerDisplayIpc()
  if (process.platform === 'win32') {
    try {
      app.setAppUserModelId('com.qybaihe.botark')
    } catch {
      /* older Windows / dev builds continue without an explicit AppUserModelID */
    }
  }
  registerNotificationsIpc(() => mainWindow)
  registerSchedulesIpc(() => mainWindow)
  registerOutboxIpc(() => mainWindow)
  registerPromptTemplatesIpc(() => mainWindow)
  const tray = createDesktopTray({
    argv: process.argv,
    getWindow: () => mainWindow,
    isWindowVisible: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    isWindowFocused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    showWindow: () => {
      revealMainWindow()
    },
    hideWindow: () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
    },
    emitOpenDecisionInbox: () => decisionInboxRequests.request(),
    requestQuit: () => {
      quitting = true
      app.quit()
    }
  })
  trayManager = tray.manager
  trayManager.init()
  registerTrayIpc({
    getWindow: () => mainWindow,
    manager: tray.manager,
    prefs: tray.prefs,
    onDecisionInboxRendererReady: () => decisionInboxRequests.rendererReady()
  })
  trayManager.updateStatus({ services: { mobileSync: readRememberedMobileSyncEnabled() } })
  registerSidebarVisibilityIpc(() => mainWindow)
  startSchedules()
  trayManager.updateStatus({ services: { scheduler: true } })
  startHiddenInTray = trayManager.shouldStartHidden()
  restorePersistedDisplayTheme()
  mainWindow = createMainWindow()
  if (startHiddenInTray) trayManager.onWindowHiddenToTray()
  readyForDeepLinks = true
  const initialCueCallback = findCueCallbackArg(process.argv)
  if (initialCueCallback) pendingCueCallbacks.push(initialCueCallback)
  while (pendingCueCallbacks.length > 0) {
    const nextUrl = pendingCueCallbacks.shift()
    if (nextUrl) dispatchCueCallback(nextUrl)
  }
  // A `botark://peer-invite` link may already be queued from macOS `open-url`, or arrive on argv
  // (Windows/Linux cold start, or `electron . 'botark://…'` in dev). Either way, surface the window.
  const hadPendingPeerInvite = peerInviteLinks.hasPending()
  peerInviteLinks.markWindowReady()
  const openedPeerInviteFromArgv = peerInviteLinks.handleArgv(process.argv)
  if (hadPendingPeerInvite && !openedPeerInviteFromArgv) revealMainWindow()
  startAutoUpdater()

  app.on('activate', () => {
    if (quitting) return
    revealMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})
