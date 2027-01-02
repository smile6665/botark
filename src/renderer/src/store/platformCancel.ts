import type { Bot } from '@/types'

export async function cancelPlatformTurn(bot: Bot): Promise<void> {
  const bridge = typeof window === 'undefined' ? undefined : window.electron
  if (bot.platformId === 'meta-muse' && bridge?.muse?.cancelChat) {
    await bridge.muse.cancelChat(bot.activeAccountId, bot.activeSessionId)
  } else if (bot.platformId === 'grok' && bot.selectedAgentId && bridge?.grok?.rpc) {
    await bridge.grok
      .rpc({
        accountId: bot.activeAccountId,
        op: 'call',
        method: 'InterruptGrokBotAgentRun',
        params: {
          agent_id: bot.selectedAgentId,
          reason: 'user_interrupt',
          ...(bot.activeSessionId ? { session_id: bot.activeSessionId } : {})
        }
      })
      .catch(() => undefined)
  } else if (bot.platformId === 'hark' && bridge?.hark?.rpc) {
    await Promise.all([
      bridge.hark
        .rpc({
          accountId: bot.activeAccountId,
          op: 'call',
          method: 'POST',
          path: '/messages/pause-agent',
          body: bot.activeSessionId ? { conversationId: bot.activeSessionId } : {}
        })
        .catch(() => undefined),
      bridge.hark
        .rpc({
          accountId: bot.activeAccountId,
          op: 'call',
          method: 'POST',
          path: '/messages/stop-tool',
          body: bot.activeSessionId ? { conversationId: bot.activeSessionId } : {}
        })
        .catch(() => undefined)
    ])
  } else if (bot.platformId === 'dot' && bridge?.dot?.rpc) {
    await bridge.dot
      .rpc({
        accountId: bot.activeAccountId,
        op: 'cancelTurn'
      })
      .catch(() => undefined)
  } else if (bot.platformId === 'gemini') {
    await bridge?.gemini?.cancelChat(bot.activeAccountId, { conversationId: bot.id, sessionId: bot.activeSessionId })
  } else if (bot.platformId === 'qwen') {
    await bridge?.qwen?.cancelChat(bot.activeAccountId, { conversationId: bot.id, sessionId: bot.activeSessionId })
  } else if (bot.platformId === 'doubao') {
    await bridge?.doubao?.cancelChat(bot.activeAccountId, { conversationId: bot.id, sessionId: bot.activeSessionId })
  } else if (bot.platformId === 'hermes' && bridge?.hermes?.rpc) {
    const res = await bridge.hermes.rpc({
      accountId: bot.activeAccountId,
      op: 'stopRun'
    })
    if (res && res.ok === false) {
      throw new Error(res.message || '未能确认停止 Hermes 运行')
    }
  } else if (bot.platformId === 'antigravity' && bridge?.antigravity?.cancelRun) {
    await bridge.antigravity.cancelRun(bot.activeAccountId).catch(() => undefined)
  } else if (bot.platformId === 'gemini-web' && bridge?.geminiWeb?.cancelRun) {
    await bridge.geminiWeb.cancelRun(bot.activeAccountId).catch(() => undefined)
  } else if (bot.platformId === 'cue' && bridge?.cue?.rpc) {
    const res = await bridge.cue.rpc({
      accountId: bot.activeAccountId,
      op: 'stopRun',
      ...(bot.activeSessionId ? { sessionId: bot.activeSessionId } : {}),
      ...(bot.selectedAgentId ? { agentId: bot.selectedAgentId } : {})
    })
    if (res && res.ok === false) {
      throw new Error(res.message || '未能确认停止 Cue 运行')
    }
  } else if (bot.platformId === 'ds-bot' && bridge?.dsBot?.rpc) {
    const res = await bridge.dsBot.rpc({
      accountId: bot.activeAccountId,
      op: 'stopRun',
      ...(bot.selectedAgentId ? { agentId: bot.selectedAgentId } : {})
    })
    if (res && res.ok === false) {
      throw new Error(res.message || '未能确认停止 DS Bot 运行')
    }
  } else if (bot.platformId === 'today' || bot.platformId === 'fo') {
    // Today and Fo stop waiting locally through the delivery AbortController in cancelGeneration.
  } else if (bot.platformId === 'orca' && bridge?.orca?.rpc) {
    const res = await bridge.orca.rpc({
      accountId: bot.activeAccountId,
      op: 'stopRun'
    })
    if (res && res.ok === false) {
      throw new Error(res.message || '未能确认停止 Orca 运行')
    }
  }
}
