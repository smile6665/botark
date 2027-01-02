import {
  CREDENTIAL_VAULT_CHANNEL,
  CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL,
  CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL,
  type CredentialOpenWebSessionEvent
} from '@shared/credentialVault'
import { DISPLAY_LOCALE_CHANNEL, isDisplayLocale } from '@shared/displayLocale'
import { DISPLAY_CAPTION_SIDE_CHANNEL, DISPLAY_STYLE_CHANNEL, DISPLAY_THEME_CHANNEL, isCaptionSide, isDisplayStyle, isDisplayTheme } from '@shared/displayTheme'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL,
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  DISPATCH_RUNS_CHANGED_CHANNEL,
  DISPATCH_RUNS_LIST_CHANNEL,
  DISPATCH_RUNS_STOP_CHANNEL,
  type DesktopLiveRunsSnapshot,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse
} from '@shared/dispatchMcp'
import {
  NOTIFICATIONS_CHANNEL,
  NOTIFICATIONS_CLICK_CHANNEL,
  NOTIFICATIONS_STATE_CHANGED_CHANNEL,
  type DesktopNotificationClick,
  type NotificationState,
  type NotificationsRequest
} from '@shared/notifications'
import {
  OUTBOX_CHANNEL,
  OUTBOX_CHANGED_CHANNEL,
  type OutboxRequest,
  type OutboxStateView
} from '@shared/outbox'
import {
  PROMPT_TEMPLATES_CHANNEL,
  PROMPT_TEMPLATES_CHANGED_CHANNEL,
  type PromptTemplatesRequest,
  type PromptTemplatesStateView
} from '@shared/promptTemplates'
import {
  SCHEDULES_CHANNEL,
  SCHEDULES_CHANGED_CHANNEL,
  SCHEDULES_DISPATCH_CHANNEL,
  type ScheduleDispatchRequest,
  type SchedulesRequest,
  type SchedulesStateView
} from '@shared/schedules'
import {
  SIDEBAR_VISIBILITY_CHANGED_CHANNEL,
  SIDEBAR_VISIBILITY_CHANNEL,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import type { GeminiEvent } from '@shared/gemini'
import type { QwenEvent } from '@shared/qwen'
import type { DoubaoEvent } from '@shared/doubao'
import { SETTINGS_MENU_CHANNEL } from '@shared/settingsMenu'
import { TRANSCRIPT_EXPORT_CHANNEL } from '@shared/transcriptExport'
import {
  TRAY_CHANNEL,
  TRAY_DECISION_INBOX_READY_CHANNEL,
  TRAY_OPEN_DECISION_INBOX_CHANNEL,
  TRAY_STATE_CHANGED_CHANNEL,
  TRAY_STATUS_CHANNEL,
  type TrayStateView,
  type TrayStatusReport
} from '@shared/tray'
import { SLACK_CHANNEL, SLACK_INBOUND, type SlackInbound } from '@shared/slack'
import {
  WORKSPACE_CHANNEL,
  WORKSPACE_RULE_PROMPT_CHANNEL,
  WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL,
  type WorkspaceRulePromptPayload
} from '@shared/workspace'
import { WORKSPACE_PORTAL_CHANNEL } from '@shared/workspacePortal'
import { PROJECTS_CHANNEL } from '@shared/projects'
import { contextBridge, ipcRenderer } from 'electron'
import type { BotHubBridge } from '@shared/bridge'
import {
  ANTIGRAVITY_CHANNELS,
  CUE_CHANNELS,
  DOT_CHANNELS,
  DS_BOT_CHANNELS,
  GEMINI_CHANNELS,
  QWEN_CHANNELS,
  DOUBAO_CHANNELS,
  GEMINI_WEB_CHANNELS,
  GROK_CHANNELS,
  HARK_CHANNELS,
  HERMES_CHANNELS,
  ORCA_CHANNELS,
  TODAY_CHANNELS,
  FO_CHANNELS,
  MUSE_CHANNELS,
  UPDATE_CHANNELS,
  VAULT_CHANNELS,
  WEB_VIEW_CHANNELS,
  type AntigravityMainEvent,
  type CueMainEvent,
  type DotMainEvent,
  type DsBotMainEvent,
  type GeminiWebMainEvent,
  type GrokMainEvent,
  type HarkMainEvent,
  type HermesMainEvent,
  type OrcaMainEvent,
  type MuseMainEvent,
  type UpdateStatusEvent
} from '@shared/ipc'
import { PEER_SYNC_CHANNELS, type PeerInbound, type PeerInviteLinkEvent, type PeerSyncStateView } from '@shared/peerSync'
import {
  MOBILE_SYNC_CHANNELS,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileRoomSendConclusionCommand,
  type MobileRoomSendConclusionResult,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncStateView
} from '@shared/mobileSync'

const bridge: BotHubBridge = {
  platform: process.platform,
  setDisplayLocale: (locale) => {
    if (isDisplayLocale(locale)) ipcRenderer.send(DISPLAY_LOCALE_CHANNEL, locale)
  },
  setDisplayTheme: (theme) => {
    if (isDisplayTheme(theme)) ipcRenderer.send(DISPLAY_THEME_CHANNEL, theme)
  },
  setDisplayStyle: (style) => {
    if (isDisplayStyle(style)) ipcRenderer.send(DISPLAY_STYLE_CHANNEL, style)
  },
  setDisplayCaptionSide: (side) => {
    if (isCaptionSide(side)) ipcRenderer.send(DISPLAY_CAPTION_SIDE_CHANNEL, side)
  },
  onOpenSettings: (listener) => {
    const handler = () => listener()
    ipcRenderer.on(SETTINGS_MENU_CHANNEL.open, handler)
    ipcRenderer.send(SETTINGS_MENU_CHANNEL.ready)
    return () => ipcRenderer.removeListener(SETTINGS_MENU_CHANNEL.open, handler)
  },
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? ''
  },
  webViews: {
    create: (request) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.create, request),
    attach: (viewId, bounds) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.attach, viewId, bounds),
    resize: (viewId, bounds) => ipcRenderer.send(WEB_VIEW_CHANNELS.resize, viewId, bounds),
    detach: (viewId) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.detach, viewId),
    destroy: (viewId) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.destroy, viewId),
    clearPartition: (accountId) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.clearPartition, accountId),
    navigate: (viewId, url) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.navigate, viewId, url),
    openInPartition: (request) => ipcRenderer.invoke(WEB_VIEW_CHANNELS.openInPartition, request)
  },
  muse: {
    ensure: (request) => ipcRenderer.invoke(MUSE_CHANNELS.ensure, request),
    rpc: (request) => ipcRenderer.invoke(MUSE_CHANNELS.rpc, request),
    status: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.status, accountId),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: MuseMainEvent) => listener(payload)
      ipcRenderer.on(MUSE_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(MUSE_CHANNELS.event, handler)
    },
    signOut: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.signOut, accountId),
    openLogin: (request) => ipcRenderer.invoke(MUSE_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.cancelLogin, accountId),
    autoLogin: (request) => ipcRenderer.invoke(MUSE_CHANNELS.autoLogin, request),
    showLogin: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.showLogin, accountId),
    getQuota: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.getQuota, accountId),
    refreshQuota: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.refreshQuota, accountId),
    getBackgroundOnline: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.getBackgroundOnline, accountId),
    setBackgroundOnline: (accountId, enabled) => ipcRenderer.invoke(MUSE_CHANNELS.setBackgroundOnline, accountId, enabled),
    getInvite: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.getInvite, accountId),
    refreshInvite: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.refreshInvite, accountId),
    redeemInvite: (accountId, code) => ipcRenderer.invoke(MUSE_CHANNELS.redeemInvite, accountId, code),
    listSchedules: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.listSchedules, accountId),
    listScheduleRuns: (accountId, jobId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.listScheduleRuns, accountId, jobId),
    runSchedule: (accountId, jobId) => ipcRenderer.invoke(MUSE_CHANNELS.runSchedule, accountId, jobId),
    deleteSchedule: (accountId, jobId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.deleteSchedule, accountId, jobId),
    listSessions: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.listSessions, accountId),
    mutateSession: (accountId, mutation) =>
      ipcRenderer.invoke(MUSE_CHANNELS.mutateSession, accountId, mutation),
    startSession: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.startSession, accountId),
    loadSessionHistory: (accountId, sessionId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.loadSessionHistory, accountId, sessionId),
    cancelChat: (accountId, sessionId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.cancelChat, accountId, sessionId),
    listFiles: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.listFiles, accountId),
    listConnectors: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.listConnectors, accountId),
    connectConnector: (accountId, connectorId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.connectConnector, accountId, connectorId),
    disconnectConnector: (accountId, connectorId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.disconnectConnector, accountId, connectorId),
    openExternal: (url) => ipcRenderer.invoke(MUSE_CHANNELS.openExternal, url),
    openHttps: (url) => ipcRenderer.invoke(MUSE_CHANNELS.openHttps, url),
    selectOption: (request) => ipcRenderer.invoke(MUSE_CHANNELS.selectOption, request),
    previewWorkspaceFile: (accountId, path, options) =>
      ipcRenderer.invoke(MUSE_CHANNELS.previewWorkspaceFile, accountId, path, options),
    downloadWorkspaceFile: (accountId, request) =>
      ipcRenderer.invoke(MUSE_CHANNELS.downloadWorkspaceFile, accountId, request),
    uploadWorkspaceFile: (accountId, args) =>
      ipcRenderer.invoke(MUSE_CHANNELS.uploadWorkspaceFile, accountId, args),
    syncIdentity: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.syncIdentity, accountId),
    getProxy: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.getProxy, accountId),
    setProxy: (accountId, config) => ipcRenderer.invoke(MUSE_CHANNELS.setProxy, accountId, config),
    testProxy: (accountId, config) => ipcRenderer.invoke(MUSE_CHANNELS.testProxy, accountId, config),
    testPlatformConnectivity: (accountId, platformId) =>
      ipcRenderer.invoke(MUSE_CHANNELS.testPlatformConnectivity, accountId, platformId),
    listProxyPool: () => ipcRenderer.invoke(MUSE_CHANNELS.listProxyPool),
    importProxyPool: (rawText, defaultMode) =>
      ipcRenderer.invoke(MUSE_CHANNELS.importProxyPool, rawText, defaultMode),
    removeProxyPoolItem: (id) => ipcRenderer.invoke(MUSE_CHANNELS.removeProxyPoolItem, id),
    clearProxyPool: () => ipcRenderer.invoke(MUSE_CHANNELS.clearProxyPool),
    assignProxyPool: (accountIds, keepIds) => ipcRenderer.invoke(MUSE_CHANNELS.assignProxyPool, accountIds, keepIds),
    testProxyPool: (ids) => ipcRenderer.invoke(MUSE_CHANNELS.testProxyPool, ids),
    mihomoStatus: () => ipcRenderer.invoke(MUSE_CHANNELS.mihomoStatus),
    mihomoSaveConfig: (input) => ipcRenderer.invoke(MUSE_CHANNELS.mihomoSaveConfig, input),
    mihomoListNodes: () => ipcRenderer.invoke(MUSE_CHANNELS.mihomoListNodes),
    mihomoSelectNode: (accountId, nodeName) =>
      ipcRenderer.invoke(MUSE_CHANNELS.mihomoSelectNode, accountId, nodeName),
    mihomoRefreshSub: () => ipcRenderer.invoke(MUSE_CHANNELS.mihomoRefreshSub),
    mihomoProbeBindings: (accountIds) =>
      ipcRenderer.invoke(MUSE_CHANNELS.mihomoProbeBindings, accountIds)
  },
  updates: {
    check: () => ipcRenderer.invoke(UPDATE_CHANNELS.check),
    install: () => ipcRenderer.invoke(UPDATE_CHANNELS.install),
    version: () => ipcRenderer.invoke(UPDATE_CHANNELS.version),
    openPrompt: () => ipcRenderer.invoke(UPDATE_CHANNELS.openPrompt),
    getAutoCheck: () => ipcRenderer.invoke(UPDATE_CHANNELS.getAutoCheck),
    setAutoCheck: (enabled) => ipcRenderer.invoke(UPDATE_CHANNELS.setAutoCheck, enabled),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: UpdateStatusEvent) => listener(payload)
      ipcRenderer.on(UPDATE_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(UPDATE_CHANNELS.event, handler)
    }
  },
  grok: {
    openLogin: (request) => ipcRenderer.invoke(GROK_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(GROK_CHANNELS.cancelLogin, accountId),
    setAccessToken: (request) => ipcRenderer.invoke(GROK_CHANNELS.setAccessToken, request),
    clearAuth: (accountId) => ipcRenderer.invoke(GROK_CHANNELS.clearAuth, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(GROK_CHANNELS.authStatus, accountId),
    getSession: (accountId) => ipcRenderer.invoke(GROK_CHANNELS.getSession, accountId),
    rpc: (request) => ipcRenderer.invoke(GROK_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: GrokMainEvent) => listener(payload)
      ipcRenderer.on(GROK_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(GROK_CHANNELS.event, handler)
    }
  },
  hark: {
    openLogin: (request) => ipcRenderer.invoke(HARK_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(HARK_CHANNELS.cancelLogin, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(HARK_CHANNELS.authStatus, accountId),
    importCredentials: (request) => ipcRenderer.invoke(HARK_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(HARK_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(HARK_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: HarkMainEvent) => listener(payload)
      ipcRenderer.on(HARK_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(HARK_CHANNELS.event, handler)
    }
  },
  dot: {
    openLogin: (request) => ipcRenderer.invoke(DOT_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(DOT_CHANNELS.cancelLogin, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(DOT_CHANNELS.authStatus, accountId),
    importCredentials: (request) => ipcRenderer.invoke(DOT_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(DOT_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(DOT_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: DotMainEvent) => listener(payload)
      ipcRenderer.on(DOT_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(DOT_CHANNELS.event, handler)
    }
  },
  today: {
    authStatus: (accountId) => ipcRenderer.invoke(TODAY_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(TODAY_CHANNELS.listAccounts),
    importCredentials: (request) => ipcRenderer.invoke(TODAY_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(TODAY_CHANNELS.clearAuth, accountId),
    sendMessage: (request) => ipcRenderer.invoke(TODAY_CHANNELS.sendMessage, request),
    messages: (request) => ipcRenderer.invoke(TODAY_CHANNELS.messages, request),
    rpc: (request) => ipcRenderer.invoke(TODAY_CHANNELS.rpc, request),
    openLogin: (accountId) => ipcRenderer.invoke(TODAY_CHANNELS.openLogin, accountId),
    cancelLogin: (accountId) => ipcRenderer.invoke(TODAY_CHANNELS.cancelLogin, accountId)
  },
  fo: {
    authStatus: (accountId) => ipcRenderer.invoke(FO_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(FO_CHANNELS.listAccounts),
    configure: (request) => ipcRenderer.invoke(FO_CHANNELS.configure, request),
    clearAuth: (accountId) => ipcRenderer.invoke(FO_CHANNELS.clearAuth, accountId),
    forgetConversation: (accountId) => ipcRenderer.invoke(FO_CHANNELS.forgetConversation, accountId),
    ask: (request) => ipcRenderer.invoke(FO_CHANNELS.ask, request),
    reply: (request) => ipcRenderer.invoke(FO_CHANNELS.reply, request)
  },
  hermes: {
    configure: (request) => ipcRenderer.invoke(HERMES_CHANNELS.configure, request),
    detectLocal: (baseUrl) => ipcRenderer.invoke(HERMES_CHANNELS.detectLocal, baseUrl),
    authStatus: (accountId) => ipcRenderer.invoke(HERMES_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(HERMES_CHANNELS.listAccounts),
    clearAuth: (accountId) => ipcRenderer.invoke(HERMES_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(HERMES_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: HermesMainEvent) => listener(payload)
      ipcRenderer.on(HERMES_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(HERMES_CHANNELS.event, handler)
    }
  },
  antigravity: {
    openLogin: (request) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.cancelLogin, accountId),
    importCredentials: (request) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.clearAuth, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.authStatus, accountId),
    sendMessage: (request) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.sendMessage, request),
    cancelRun: (accountId) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.cancelRun, accountId),
    rpc: (request) => ipcRenderer.invoke(ANTIGRAVITY_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: AntigravityMainEvent) => listener(payload)
      ipcRenderer.on(ANTIGRAVITY_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(ANTIGRAVITY_CHANNELS.event, handler)
    }
  },
  geminiWeb: {
    openLogin: (request) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.cancelLogin, accountId),
    importCredentials: (request) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.clearAuth, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.listAccounts),
    sendMessage: (request) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.sendMessage, request),
    cancelRun: (accountId) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.cancelRun, accountId),
    rpc: (request) => ipcRenderer.invoke(GEMINI_WEB_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: GeminiWebMainEvent) => listener(payload)
      ipcRenderer.on(GEMINI_WEB_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(GEMINI_WEB_CHANNELS.event, handler)
    }
  },
  cue: {
    openLogin: (request) => ipcRenderer.invoke(CUE_CHANNELS.openLogin, request),
    cancelLogin: (accountId) => ipcRenderer.invoke(CUE_CHANNELS.cancelLogin, accountId),
    importCredentials: (request) => ipcRenderer.invoke(CUE_CHANNELS.importCredentials, request),
    clearAuth: (accountId) => ipcRenderer.invoke(CUE_CHANNELS.clearAuth, accountId),
    authStatus: (accountId) => ipcRenderer.invoke(CUE_CHANNELS.authStatus, accountId),
    getSession: (accountId) => ipcRenderer.invoke(CUE_CHANNELS.getSession, accountId),
    rpc: (request) => ipcRenderer.invoke(CUE_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: CueMainEvent) => listener(payload)
      ipcRenderer.on(CUE_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(CUE_CHANNELS.event, handler)
    }
  },
  gemini: {
    config: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.config, ...args),
    configure: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.configure, ...args),
    verifyAndListModels: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.verifyAndListModels, ...args),
    listAccounts: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.listAccounts, ...args),
    clearAuth: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.clearAuth, ...args),
    createSession: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.createSession, ...args),
    listSessions: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.listSessions, ...args),
    clearHistory: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.clearHistory, ...args),
    getHistory: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.getHistory, ...args),
    renameSession: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.renameSession, ...args),
    deleteSession: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.deleteSession, ...args),
    streamChat: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.streamChat, ...args),
    cancelChat: (...args) => ipcRenderer.invoke(GEMINI_CHANNELS.cancelChat, ...args),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: GeminiEvent) => listener(payload)
      ipcRenderer.on(GEMINI_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(GEMINI_CHANNELS.event, handler)
    }
  },
  qwen: {
    config: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.config, ...args),
    configure: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.configure, ...args),
    verifyAndListModels: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.verifyAndListModels, ...args),
    listAccounts: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.listAccounts, ...args),
    clearAuth: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.clearAuth, ...args),
    createSession: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.createSession, ...args),
    listSessions: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.listSessions, ...args),
    clearHistory: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.clearHistory, ...args),
    getHistory: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.getHistory, ...args),
    renameSession: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.renameSession, ...args),
    deleteSession: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.deleteSession, ...args),
    streamChat: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.streamChat, ...args),
    cancelChat: (...args) => ipcRenderer.invoke(QWEN_CHANNELS.cancelChat, ...args),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: QwenEvent) => listener(payload)
      ipcRenderer.on(QWEN_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(QWEN_CHANNELS.event, handler)
    }
  },
  doubao: {
    config: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.config, ...args),
    configure: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.configure, ...args),
    verifyAndListModels: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.verifyAndListModels, ...args),
    listAccounts: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.listAccounts, ...args),
    clearAuth: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.clearAuth, ...args),
    createSession: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.createSession, ...args),
    listSessions: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.listSessions, ...args),
    clearHistory: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.clearHistory, ...args),
    getHistory: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.getHistory, ...args),
    renameSession: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.renameSession, ...args),
    deleteSession: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.deleteSession, ...args),
    streamChat: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.streamChat, ...args),
    cancelChat: (...args) => ipcRenderer.invoke(DOUBAO_CHANNELS.cancelChat, ...args),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: DoubaoEvent) => listener(payload)
      ipcRenderer.on(DOUBAO_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(DOUBAO_CHANNELS.event, handler)
    }
  },
  dsBot: {
    configure: (request) => ipcRenderer.invoke(DS_BOT_CHANNELS.configure, request),
    detectLocal: () => ipcRenderer.invoke(DS_BOT_CHANNELS.detectLocal),
    authStatus: (accountId) => ipcRenderer.invoke(DS_BOT_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(DS_BOT_CHANNELS.listAccounts),
    clearAuth: (accountId) => ipcRenderer.invoke(DS_BOT_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(DS_BOT_CHANNELS.rpc, request),
    secretWrite: (request) => ipcRenderer.invoke(DS_BOT_CHANNELS.secretWrite, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: DsBotMainEvent) => listener(payload)
      ipcRenderer.on(DS_BOT_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(DS_BOT_CHANNELS.event, handler)
    }
  },
  orca: {
    configure: (request) => ipcRenderer.invoke(ORCA_CHANNELS.configure, request),
    detectLocal: (request) => ipcRenderer.invoke(ORCA_CHANNELS.detectLocal, request),
    authStatus: (accountId) => ipcRenderer.invoke(ORCA_CHANNELS.authStatus, accountId),
    listAccounts: () => ipcRenderer.invoke(ORCA_CHANNELS.listAccounts),
    clearAuth: (accountId) => ipcRenderer.invoke(ORCA_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(ORCA_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: OrcaMainEvent) => listener(payload)
      ipcRenderer.on(ORCA_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(ORCA_CHANNELS.event, handler)
    }
  },
  slack: {
    request: (req) => ipcRenderer.invoke(SLACK_CHANNEL, req),
    onMessage: (callback) => {
      const handler = (_event: unknown, msg: SlackInbound) => callback(msg)
      ipcRenderer.on(SLACK_INBOUND, handler)
      return () => { ipcRenderer.off(SLACK_INBOUND, handler) }
    }
  },
  workspace: {
    manage: (scope, request) => ipcRenderer.invoke(WORKSPACE_CHANNEL, scope, request),
    run: (scope, tool, args, recipient, caller) => ipcRenderer.invoke(WORKSPACE_CHANNEL, scope, { op: 'run', tool, args, recipient, ...(caller ? { caller } : {}) }),
    respondRulePrompt: (response) => ipcRenderer.invoke(WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL, response),
    onRulePrompt: (listener) => {
      const handler = (_event: unknown, payload: WorkspaceRulePromptPayload) => listener(payload)
      ipcRenderer.on(WORKSPACE_RULE_PROMPT_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(WORKSPACE_RULE_PROMPT_CHANNEL, handler) }
    }
  },
  workspacePortal: {
    manage: (request) => ipcRenderer.invoke(WORKSPACE_PORTAL_CHANNEL, request)
  },
  projects: {
    request: (request) => ipcRenderer.invoke(PROJECTS_CHANNEL, request)
  },
  dispatchMcp: {
    request: (request) => ipcRenderer.invoke(DISPATCH_MCP_CHANNEL, request),
    onDecisionsChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(DISPATCH_MCP_DECISIONS_CHANGED_CHANNEL, handler) }
    }
  },
  dispatchRuntime: {
    pushRunEvent: (event) => ipcRenderer.send(DISPATCH_MCP_RUN_EVENT_CHANNEL, event),
    onRequest: (listener) => {
      const handler = (_event: unknown, requestId: string, request: DispatchRendererRuntimeRequest) => {
        Promise.resolve()
          .then(() => listener(request))
          .catch((error: unknown): DispatchRendererRuntimeResponse => ({
            op: request?.op ?? 'list_rooms',
            ok: false,
            error: 'unavailable',
            message: error instanceof Error ? error.message : 'Desktop could not answer the dispatch request'
          }))
          .then((result) => {
            ipcRenderer.send(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL, requestId, result)
          })
      }
      ipcRenderer.on(DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL, handler) }
    }
  },
  dispatchRuns: {
    list: () => ipcRenderer.invoke(DISPATCH_RUNS_LIST_CHANNEL),
    stop: (runId) => ipcRenderer.invoke(DISPATCH_RUNS_STOP_CHANNEL, runId),
    onChanged: (listener) => {
      const handler = (_event: unknown, snapshot: DesktopLiveRunsSnapshot) => listener(snapshot)
      ipcRenderer.on(DISPATCH_RUNS_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(DISPATCH_RUNS_CHANGED_CHANNEL, handler) }
    }
  },
  peerSync: {
    getState: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.getState),
    start: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.start),
    stop: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.stop),
    rotateInvite: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.rotateInvite),
    pair: (token) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.pair, token),
    accept: (peerId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.accept, peerId),
    decline: (peerId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.decline, peerId),
    revoke: (peerId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.revoke, peerId),
    cancelDm: (peerId, id, retry) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.cancelDm, peerId, id, retry),
    send: (peerId, body) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.send, peerId, body),
    createRoom: (title) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.createRoom, title),
    addRoomMember: (roomId, peerId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.addRoomMember, roomId, peerId),
    renameRoom: (roomId, title) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.renameRoom, roomId, title),
    leaveRoom: (roomId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.leaveRoom, roomId),
    sendRoom: (roomId, body) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.sendRoom, roomId, body),
    setRoomMuted: (roomId, muted) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.setRoomMuted, roomId, muted),
    setRoomArchived: (roomId, archived) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.setRoomArchived, roomId, archived),
    attachBot: (roomId, displayName, accountId, platformId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.attachBot, roomId, displayName, accountId, platformId),
    listIsolatedBots: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.listIsolatedBots),
    admitBot: (roomId, certId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.admitBot, roomId, certId),
    dispatchBot: (roomId, certId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.dispatchBot, roomId, certId),
    approveBot: (approvalId, nonce, roomId, rosterEpoch, certId, body) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.approveBot, approvalId, nonce, roomId, rosterEpoch, certId, body),
    denyBot: (approvalId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.denyBot, approvalId),
    recallBot: (roomId, certId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.recallBot, roomId, certId),
    revokeBotCert: (roomId, certId) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.revokeBotCert, roomId, certId),
    setRelay: (enabled, url) => ipcRenderer.invoke(PEER_SYNC_CHANNELS.setRelay, enabled, url),
    clearRelay: () => ipcRenderer.invoke(PEER_SYNC_CHANNELS.clearRelay),
    onStateChanged: (listener) => {
      const handler = (_event: unknown, payload: PeerSyncStateView) => listener(payload)
      ipcRenderer.on(PEER_SYNC_CHANNELS.stateChanged, handler)
      return () => ipcRenderer.removeListener(PEER_SYNC_CHANNELS.stateChanged, handler)
    },
    onInbound: (listener) => {
      const handler = (_event: unknown, payload: PeerInbound) => listener(payload)
      ipcRenderer.on(PEER_SYNC_CHANNELS.inbound, handler)
      return () => ipcRenderer.removeListener(PEER_SYNC_CHANNELS.inbound, handler)
    },
    onInviteLink: (listener) => {
      const handler = (_event: unknown, payload: PeerInviteLinkEvent) => listener(payload)
      ipcRenderer.on(PEER_SYNC_CHANNELS.inviteLink, handler)
      ipcRenderer.send(PEER_SYNC_CHANNELS.inviteLinkReady)
      return () => ipcRenderer.removeListener(PEER_SYNC_CHANNELS.inviteLink, handler)
    }
  },
  credentialVault: {
    request: (request) => ipcRenderer.invoke(CREDENTIAL_VAULT_CHANNEL, request),
    onDecisionsChanged: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(CREDENTIAL_VAULT_DECISIONS_CHANGED_CHANNEL, handler) }
    },
    onOpenWebSession: (listener) => {
      const handler = (_event: unknown, payload: CredentialOpenWebSessionEvent) => listener(payload)
      ipcRenderer.on(CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL, handler) }
    }
  },
  notifications: {
    request: (request: NotificationsRequest) => ipcRenderer.invoke(NOTIFICATIONS_CHANNEL, request),
    onClick: (listener) => {
      const handler = (_event: unknown, payload: DesktopNotificationClick) => listener(payload)
      ipcRenderer.on(NOTIFICATIONS_CLICK_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(NOTIFICATIONS_CLICK_CHANNEL, handler) }
    },
    onStateChanged: (listener) => {
      const handler = (_event: unknown, state: NotificationState) => listener(state)
      ipcRenderer.on(NOTIFICATIONS_STATE_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(NOTIFICATIONS_STATE_CHANGED_CHANNEL, handler) }
    }
  },
  outbox: {
    request: (request: OutboxRequest) => ipcRenderer.invoke(OUTBOX_CHANNEL, request),
    onChanged: (listener) => {
      const handler = (_event: unknown, state: OutboxStateView) => listener(state)
      ipcRenderer.on(OUTBOX_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(OUTBOX_CHANGED_CHANNEL, handler) }
    }
  },
  promptTemplates: {
    request: (request: PromptTemplatesRequest) => ipcRenderer.invoke(PROMPT_TEMPLATES_CHANNEL, request),
    onChanged: (listener) => {
      const handler = (_event: unknown, state: PromptTemplatesStateView) => listener(state)
      ipcRenderer.on(PROMPT_TEMPLATES_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(PROMPT_TEMPLATES_CHANGED_CHANNEL, handler) }
    }
  },
  sidebarVisibility: {
    request: (request: SidebarVisibilityRequest) => ipcRenderer.invoke(SIDEBAR_VISIBILITY_CHANNEL, request),
    onChanged: (listener) => {
      const handler = (_event: unknown, prefs: SidebarVisibilityPreferences) => listener(prefs)
      ipcRenderer.on(SIDEBAR_VISIBILITY_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(SIDEBAR_VISIBILITY_CHANGED_CHANNEL, handler) }
    }
  },
  schedules: {
    request: (request: SchedulesRequest) => ipcRenderer.invoke(SCHEDULES_CHANNEL, request),
    onChanged: (listener) => {
      const handler = (_event: unknown, state: SchedulesStateView) => listener(state)
      ipcRenderer.on(SCHEDULES_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(SCHEDULES_CHANGED_CHANNEL, handler) }
    },
    onDispatch: (listener) => {
      const handler = (_event: unknown, payload: ScheduleDispatchRequest) => listener(payload)
      ipcRenderer.on(SCHEDULES_DISPATCH_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(SCHEDULES_DISPATCH_CHANNEL, handler) }
    }
  },
  mobileSync: {
    getState: () => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.getState),
    start: () => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.start),
    stop: () => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.stop),
    rotatePairing: () => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.rotatePairing),
    setBindMode: (mode) => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.setBindMode, mode),
    setIncludeDirectCredentials: (enabled) =>
      ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.setIncludeDirectCredentials, enabled),
    revokeDevice: (deviceId) => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.revokeDevice, deviceId),
    exportOfflineBundle: () => ipcRenderer.invoke(MOBILE_SYNC_CHANNELS.exportOfflineBundle),
    pushSnapshot: (snapshot) => ipcRenderer.send(MOBILE_SYNC_CHANNELS.pushSnapshot, snapshot),
    pushSnapshotPatch: (patch) => ipcRenderer.send(MOBILE_SYNC_CHANNELS.pushSnapshotPatch, patch),
    pushEvent: (event) => ipcRenderer.send(MOBILE_SYNC_CHANNELS.pushEvent, event),
    onStateChanged: (listener) => {
      const handler = (_event: unknown, payload: MobileSyncStateView) => listener(payload)
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.stateChanged, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.stateChanged, handler)
    },
    onCommand: (listener) => {
      const handler = (_event: unknown, payload: MobileRelayCommand) => listener(payload)
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.command, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.command, handler)
    },
    onSendCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: MobileSendCommand) => {
        let result: MobileSendResult
        try {
          result = listener(command)
        } catch {
          result = { ok: false, status: 503, message: 'Desktop could not queue the message' }
        }
        ipcRenderer.send(MOBILE_SYNC_CHANNELS.sendCommandResult, requestId, result)
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.sendCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.sendCommand, handler)
    },
    onSendRoomCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: MobileRoomSendCommand) => {
        let result: MobileSendResult
        try {
          result = listener(command)
        } catch {
          result = { ok: false, status: 503, message: 'Desktop could not queue the room message' }
        }
        ipcRenderer.send(MOBILE_SYNC_CHANNELS.sendCommandResult, requestId, result)
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.sendRoomCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.sendRoomCommand, handler)
    },
    onSendConclusionCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: MobileRoomSendConclusionCommand) => {
        let result: MobileRoomSendConclusionResult
        try {
          result = listener(command)
        } catch {
          result = {
            ok: false,
            status: 503,
            code: 'unavailable',
            message: 'Desktop could not send the conclusion'
          }
        }
        ipcRenderer.send(MOBILE_SYNC_CHANNELS.sendConclusionCommandResult, requestId, result)
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.sendConclusionCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.sendConclusionCommand, handler)
    },
    onCreateRoomCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: MobileRoomCreateCommand) => {
        let result: MobileRoomCreateResult
        try {
          result = listener(command)
        } catch {
          result = { ok: false, status: 503, code: 'unavailable', message: 'Desktop could not create the room' }
        }
        ipcRenderer.send(MOBILE_SYNC_CHANNELS.createRoomCommandResult, requestId, result)
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.createRoomCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.createRoomCommand, handler)
    },
    onDecideDecisionCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: import('@shared/mobileSync').MobileDecisionDecideCommand) => {
        Promise.resolve()
          .then(() => listener(command))
          .catch((error: unknown): import('@shared/mobileSync').MobileDecisionDecideResult => ({
            ok: false,
            status: 503,
            code: 'unavailable',
            message: error instanceof Error ? error.message : 'Desktop could not resolve the decision'
          }))
          .then((result) => {
            ipcRenderer.send(MOBILE_SYNC_CHANNELS.decideDecisionCommandResult, requestId, result)
          })
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.decideDecisionCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.decideDecisionCommand, handler)
    },
    onExportTranscriptCommand: (listener) => {
      const handler = (_event: unknown, requestId: string, command: import('@shared/mobileSync').MobileTranscriptExportCommand) => {
        Promise.resolve()
          .then(() => listener(command))
          .catch((error: unknown): import('@shared/mobileSync').MobileTranscriptExportResult => ({
            ok: false,
            status: 503,
            code: 'unavailable',
            message: error instanceof Error ? error.message : 'Desktop could not export the transcript'
          }))
          .then((result) => {
            ipcRenderer.send(MOBILE_SYNC_CHANNELS.exportTranscriptCommandResult, requestId, result)
          })
      }
      ipcRenderer.on(MOBILE_SYNC_CHANNELS.exportTranscriptCommand, handler)
      return () => ipcRenderer.removeListener(MOBILE_SYNC_CHANNELS.exportTranscriptCommand, handler)
    }
  },
  vault: {
    status: (request) => ipcRenderer.invoke(VAULT_CHANNELS.status, request ?? {}),
    getSecret: (key) => ipcRenderer.invoke(VAULT_CHANNELS.getSecret, key),
    setSecret: (key, value) => ipcRenderer.invoke(VAULT_CHANNELS.setSecret, key, value),
    deleteSecret: (key) => ipcRenderer.invoke(VAULT_CHANNELS.deleteSecret, key),
    clearAll: () => ipcRenderer.invoke(VAULT_CHANNELS.clearAll),
    hardenPermissions: () => ipcRenderer.invoke(VAULT_CHANNELS.hardenPermissions)
  },
  transcriptExport: {
    save: (request) => ipcRenderer.invoke(TRANSCRIPT_EXPORT_CHANNEL, request)
  },
  tray: {
    request: (request) => ipcRenderer.invoke(TRAY_CHANNEL, request),
    reportStatus: (status: TrayStatusReport) => {
      ipcRenderer.send(TRAY_STATUS_CHANNEL, status)
    },
    onStateChanged: (listener) => {
      const handler = (_event: unknown, state: TrayStateView) => listener(state)
      ipcRenderer.on(TRAY_STATE_CHANGED_CHANNEL, handler)
      return () => { ipcRenderer.removeListener(TRAY_STATE_CHANGED_CHANNEL, handler) }
    },
    onOpenDecisionInbox: (listener) => {
      const handler = () => listener()
      ipcRenderer.on(TRAY_OPEN_DECISION_INBOX_CHANNEL, handler)
      ipcRenderer.send(TRAY_DECISION_INBOX_READY_CHANNEL)
      return () => { ipcRenderer.removeListener(TRAY_OPEN_DECISION_INBOX_CHANNEL, handler) }
    }
  }
}

try {
  contextBridge.exposeInMainWorld('electron', bridge)
} catch (error) {
  console.error('[preload] failed to expose bridge', error)
}
