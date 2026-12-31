import { getEventBot } from './sessionEvents'
import { evictMotion, rememberMotion } from '@/store/museMotion'
import { adapterRegistry } from "@adapters/registry"
import type { AdapterEvent, IncomingMessage, PlatformId } from "@adapters/types"
import { useBotStore } from "@/store/botStore"
import { useDsBotSecretsStore } from "@/store/dsBotSecretsStore"
import { usePeerSelection } from "@/services/peerSelection"
import { HISTORY_POLL_INTERVAL_MS, historyRefreshCoordinator, type HistoryRefreshReason } from "@/store/historyRefresh"
import { replyWatchdog as watchdog } from "@/store/replyWatchdog"
import { appendSpontaneousBotMessage } from "@/rooms/roomStore"
import { notifyBotReply } from "@/services/desktopNotifications"
import type { Bot } from "@/types"

const SPONTANEOUS_RECENT_TURN_MS = 10 * 60_000

function shouldForwardSpontaneousMessage(
  store: ReturnType<typeof useBotStore.getState>,
  bot: Bot,
  message: IncomingMessage
): boolean {
  if (!message.spontaneous || message.replyTo) return false
  const text = message.text.trim()
  if (!text || /^\s*\[TOOL\]/i.test(text)) return false
  if (store.typing[bot.id] || store.activity[message.accountId]?.busy) return false
  const now = Date.now()
  const prior = store.messages[bot.id] ?? []
  for (let i = prior.length - 1; i >= 0; i--) {
    const entry = prior[i]!
    if (entry.role !== "user" || entry.accountId !== message.accountId) continue
    if (entry.delivery === "sending" || entry.delivery === "accepted") return false
    if (now - (entry.createdAt ?? 0) < SPONTANEOUS_RECENT_TURN_MS) return false
  }
  return true
}

/** Clear stale "thinking" and flag the unanswered message. */
function checkStalledReplies(): void {
  const store = useBotStore.getState()
  const waitingIds = store.bots.filter((bot) => store.typing[bot.id] || store.activity[bot.activeAccountId]?.busy)
    .map((bot) => bot.id)
  const stalled = watchdog.stalled(waitingIds, (botId) => {
    const bot = store.bots.find((b) => b.id === botId)
    return Boolean(bot && store.activity[bot.activeAccountId]?.busy)
  })
  for (const botId of stalled) store.finishReply(botId, true)
}

function electronBridge(): Window["electron"] | undefined {
  return typeof window !== "undefined" ? window.electron : undefined
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible"
}

function refreshOpenBot(reason: HistoryRefreshReason): void {
  const store = useBotStore.getState()
  if (usePeerSelection.getState().selectedPeerId) return
  if (!store.selectedBotId || store.settingsOpen || store.canvasOpen || store.liveRunsOpen || store.webSessionOpen) return
  const bot = store.bots.find((b) => b.id === store.selectedBotId)
  if (!bot) return
  void store.refreshBotHistory(bot.id, { reason })
}

function handleEvent(platformId: PlatformId, event: AdapterEvent): void {
  const store = useBotStore.getState()
  const accountId = event.type === "message" ? event.message.accountId : event.accountId
  const account = store.accounts[accountId]
  if (!account || account.platformId !== platformId) return
  switch (event.type) {
    case "message": {
      const message = event.message
      const bot = getEventBot(store.bots, accountId, message.conversationId, message.sessionId)
      if (!bot) return
      watchdog.touch(bot.id)
      const forwardToRooms = shouldForwardSpontaneousMessage(store, bot, message)
      store.receiveMessage({ ...message, conversationId: bot.id })
      if (forwardToRooms) appendSpontaneousBotMessage(bot.id, message.text, message.id)
      notifyBotReply(bot, message)
      break
    }
    case "typing": {
      const bot = getEventBot(store.bots, accountId, event.conversationId, event.sessionId)
      if (!bot) return
      historyRefreshCoordinator.touchLive(bot.id)
      if (event.isTyping) {
        watchdog.touch(bot.id)
        if (!store.typing[bot.id]) store.setTyping(bot.id, true)
      } else {
        store.finishReply(bot.id)
      }
      break
    }
    case "status":
      store.setAccountStatus(event.accountId, event.status, event.detail)
      break
    case "message_delta": {
      const bot = getEventBot(store.bots, accountId, event.conversationId, event.sessionId)
      if (!bot) return
      watchdog.touch(bot.id)
      if (!store.typing[bot.id]) store.setTyping(bot.id, true)
      if (
        event.text ||
        event.widgets?.length ||
        event.richWidgets?.length ||
        event.tools?.length ||
        event.media?.length
      ) {
        store.applyMessageDelta(
          event.messageId,
          bot.id,
          event.accountId,
          event.text || "",
          event.widgets,
          event.tools,
          event.media,
          event.richWidgets,
          event.sessionId
        )
      }
      break
    }
    case "approvals":
      if (event.pending.length > 0) store.setAccountStatus(event.accountId, "attention")
      break
    case "login":
      store.setAccountStatus(event.accountId, event.signedIn ? "online" : "offline")
      break
    case "activity": {
      const targets = store.bots.filter((bot) => bot.activeAccountId === accountId &&
        (!event.sessionId || !bot.activeSessionId || bot.activeSessionId === event.sessionId))
      if (!targets.length) return
      for (const bot of targets) {
        watchdog.touch(bot.id)
        historyRefreshCoordinator.touchLive(bot.id)
      }
      store.setActivity(event.accountId, {
        code: event.activity.code,
        text: event.activity.text,
        emoji: event.activity.emoji,
        busy: event.activity.busy,
        subagents: event.activity.subagents,
        ctaLabel: event.activity.ctaLabel
      })
      break
    }
  }
}

/**
 * Pipe events from every registered platform adapter into the store.
 * Also listen for main-process Grok auth capture (login window).
 * Returns a cleanup function that unsubscribes all listeners.
 */
export function startAdapterBridge(): () => void {
  const unsubscribers = adapterRegistry.list().map((adapter) =>
    adapter.subscribe((event) => handleEvent(adapter.id, event))
  )

  const bridge = electronBridge()
  if (bridge?.grok?.onEvent) {
    unsubscribers.push(
      bridge.grok.onEvent((event) => {
        const store = useBotStore.getState()
        if (event.type === "auth") {
          if (event.signedIn) {
            if (store.accounts[event.accountId]) {
              void store
                .setGrokAccessToken(
                  event.accountId,
                  event.accessToken,
                  event.accountSlot,
                  event.machineId
                )
                .catch(() => undefined)
            }
          } else if (store.accounts[event.accountId]) {
            store.setAccountStatus(
              event.accountId,
              "offline",
              event.windowClosed ? "登录窗口已关闭，未完成授权" : "已退出 Grok Bot"
            )
          }
          return
        }
        if (event.type === "roster_changed") {
          if (store.accounts[event.accountId]) {
            const grok = adapterRegistry.get("grok") as {
              applyRosterChanged?: (
                accountId: string,
                delta: { kind: string; agentId: string; agent?: Record<string, unknown> }
              ) => Promise<unknown>
            } | undefined
            void Promise.resolve(grok?.applyRosterChanged?.(event.accountId, event))
              .then(() => {
                if (useBotStore.getState().accounts[event.accountId]) {
                  return store.syncGrokAccountBots(event.accountId)
                }
                return undefined
              })
              .catch(() => undefined)
          }
          return
        }
        const matchGrokBots = (accountId: string, agentId: string, sessionId?: string) => {
          const eligible = store.bots.filter((b) =>
            b.platformId === "grok" && b.activeAccountId === accountId &&
            (!sessionId || !b.activeSessionId || b.activeSessionId === sessionId))
          const exact = eligible.filter((b) => b.selectedAgentId === agentId)
          if (exact.length > 0) return exact
          return eligible.filter((b) => !b.selectedAgentId)
        }
        if (event.type === "activity") {
          const targets = matchGrokBots(event.accountId, event.agentId, event.sessionId)
          if (!targets.length) return
          store.setActivity(
            event.accountId,
            event.busy
              ? {
                  code: event.activityCode,
                  text: event.activityText ?? "正在运行…",
                  emoji: event.activityEmoji ?? null,
                  busy: true,
                  subagents: event.hasRunningSubagents ? 1 : undefined
                }
              : null
          )
          for (const targetBot of targets) {
            historyRefreshCoordinator.touchLive(targetBot.id)
            if (event.busy) {
              watchdog.touch(targetBot.id)
              if (!store.typing[targetBot.id]) store.setTyping(targetBot.id, true)
            } else {
              store.finishReply(targetBot.id)
            }
          }
          return
        }
        if (event.type === "turn_failed") {
          for (const targetBot of matchGrokBots(event.accountId, event.agentId, event.sessionId)) {
            store.finishReply(targetBot.id)
            store.receiveMessage({
              id: `grok_err_${event.turnId || Date.now()}`,
              conversationId: targetBot.id,
              accountId: event.accountId,
              text: `⚠️ **Grok Bot 执行中断 (${event.code})**：${event.summary}`,
              createdAt: Date.now()
            })
          }
          return
        }
        if (event.type === "message_deleted") {
          for (const targetBot of matchGrokBots(event.accountId, event.agentId, event.sessionId)) {
            store.deleteMessages(targetBot.id, event.messageIds)
          }
          return
        }
        if (event.type === "stream") {
          // Route strictly to `(accountId, selectedAgentId)` or explicit `conversationId`
          const targets = event.conversationId
            ? store.bots.filter(
                (b) =>
                  b.id === event.conversationId &&
                  b.platformId === "grok" &&
                  b.activeAccountId === event.accountId &&
                  (!event.sessionId || !b.activeSessionId || b.activeSessionId === event.sessionId) &&
                  (!b.selectedAgentId || b.selectedAgentId === event.agentId)
              )
            : matchGrokBots(event.accountId, event.agentId, event.sessionId)
          if (targets.length === 0) return
          const hasPayload = Boolean(
            event.text ||
              event.widgets?.length ||
              event.richWidgets?.length ||
              event.tools?.length ||
              event.media?.length
          )
          for (const matchingBot of targets) {
            const convId = matchingBot.id
            historyRefreshCoordinator.touchLive(convId)
            if (!event.done) {
              watchdog.touch(convId)
              if (!store.typing[convId]) store.setTyping(convId, true)
              if (hasPayload) {
                store.applyMessageDelta(
                  event.messageId,
                  convId,
                  event.accountId,
                  event.text || "",
                  event.widgets,
                  event.tools,
                  event.media,
                  event.richWidgets
                )
              }
            } else {
              store.finishReply(convId)
              if (hasPayload) {
                store.receiveMessage({
                  id: event.messageId,
                  conversationId: convId,
                  accountId: event.accountId,
                  text: event.text || "",
                  createdAt: Date.now(),
                  widgets: event.widgets,
                  tools: event.tools,
                  media: event.media,
                  richWidgets: event.richWidgets
                })
                notifyBotReply(matchingBot, {
                  id: event.messageId,
                  accountId: event.accountId,
                  text: event.text || "",
                  media: event.media
                })
              }
            }
          }
          return
        }
      })
    )
  }

  const museBridge = electronBridge()?.muse
  if (museBridge?.onEvent) {
    unsubscribers.push(
      museBridge.onEvent((event) => {
        if (event.type === 'login' && !event.signedIn) evictMotion({ accountId: event.accountId })
        if (event.type !== "identity") return
        const store = useBotStore.getState()
        const { displayName, avatarDataUrl } = event.identity
        if (displayName) {
          store.renameAccount(event.accountId, displayName)
        }
        const museBots = store.bots.filter(
          (b) => b.platformId === "meta-muse" && b.accountIds.includes(event.accountId)
        )
        for (const bot of museBots) {
          if (avatarDataUrl && bot.activeAccountId === event.accountId &&
              (bot.avatarMode === 'muse' || bot.avatarMode === 'still' ||
                (!bot.avatarMode && (!bot.avatar || bot.avatar === avatarDataUrl)))) {
            rememberMotion(bot.id, event.accountId, event.identity)
            const mode = bot.avatarMode === 'still' ? 'still' : 'muse'
            if (bot.avatar !== avatarDataUrl || bot.avatarMode !== mode) {
              store.setBotAvatar(bot.id, avatarDataUrl, mode)
            }
          }
          if (displayName && /^(?:Meta Muse|Muse)(?:\s+\d+)?$/i.test(bot.name.trim())) {
            store.renameBot(bot.id, `Muse · ${displayName}`, { lock: false })
          }
        }
      })
    )
  }

  const cueBridge = electronBridge()?.cue
  if (cueBridge?.onEvent) {
    unsubscribers.push(
      cueBridge.onEvent((event) => {
        const store = useBotStore.getState()
        if (!store.accounts[event.accountId]) {
          // Account is not materialized in botStore yet (e.g. AddBotDialog is still on NameStep);
          // avoid creating a duplicate bot prematurely before the user finishes naming.
          return
        }
        if (event.type === "auth") {
          if (event.signedIn) {
            store.setAccountStatus(event.accountId, "online")
              void store.syncCueAccountBots(event.accountId).catch(() => undefined)
          } else if (!event.windowClosed) {
            store.setAccountStatus(event.accountId, "offline", "未登录 Cue")
          }
          return
        }
        if (event.type === "roster_changed") {
          void store.syncCueAccountBots(event.accountId).catch(() => undefined)
        }
      })
    )
  }

  const dsBotBridge = electronBridge()?.dsBot
  if (dsBotBridge?.onEvent) {
    unsubscribers.push(
      dsBotBridge.onEvent((event) => {
        if (event.type === "secrets") {
          useDsBotSecretsStore.getState().applySnapshot(event.snapshot)
          return
        }
        const store = useBotStore.getState()
        if (!store.accounts[event.accountId]) return
        if (event.type === "roster_changed") {
          void store.syncDsBotAccountBots(event.accountId).catch(() => undefined)
          void useDsBotSecretsStore.getState().refresh(event.accountId).catch(() => undefined)
          return
        }
        if (event.type === "login" && !event.signedIn) {
          useDsBotSecretsStore.getState().clearAccount(event.accountId)
          return
        }
        if (event.type === "stream" && !event.conversationId && event.agentId) {
          const targets = store.bots.filter(
            (b) =>
              b.platformId === "ds-bot" &&
              b.activeAccountId === event.accountId &&
              b.selectedAgentId === event.agentId
          )
          for (const targetBot of targets) {
            historyRefreshCoordinator.touchLive(targetBot.id)
            if (!event.done) {
              watchdog.touch(targetBot.id)
              if (!store.typing[targetBot.id]) store.setTyping(targetBot.id, true)
              if (event.text) {
                store.applyMessageDelta(event.messageId, targetBot.id, event.accountId, event.text)
              }
            } else if (event.text) {
              const incoming: IncomingMessage = {
                id: event.messageId,
                conversationId: targetBot.id,
                accountId: event.accountId,
                text: event.text,
                createdAt: Date.now(),
                spontaneous: true
              }
              const forwardToRooms = shouldForwardSpontaneousMessage(store, targetBot, incoming)
              store.finishReply(targetBot.id)
              store.receiveMessage(incoming)
              if (forwardToRooms) appendSpontaneousBotMessage(targetBot.id, incoming.text, incoming.id)
              notifyBotReply(targetBot, incoming)
            } else {
              store.finishReply(targetBot.id)
            }
          }
        }
      })
    )
  }

  const onWindowFocus = () => {
    if (isDocumentVisible()) refreshOpenBot("focus")
  }
  const onVisibilityChange = () => {
    if (isDocumentVisible()) refreshOpenBot("focus")
  }
  if (typeof window !== "undefined") window.addEventListener?.("focus", onWindowFocus)
  if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", onVisibilityChange)

  const watchdogTimer = setInterval(checkStalledReplies, 15_000)
  const historyTimer = setInterval(() => {
    if (isDocumentVisible()) refreshOpenBot("poll")
  }, HISTORY_POLL_INTERVAL_MS)

  return () => {
    clearInterval(watchdogTimer)
    clearInterval(historyTimer)
    if (typeof window !== "undefined") window.removeEventListener?.("focus", onWindowFocus)
    if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", onVisibilityChange)
    for (const unsubscribe of unsubscribers) unsubscribe()
  }
}
