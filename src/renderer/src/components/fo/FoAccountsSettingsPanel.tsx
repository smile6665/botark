import { useState } from 'react'
import { CheckCircle2, LogOut, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { Button } from '@/components/ui/Button'
import { StatusDot } from '@/components/ui/Status'
import { useBotStore } from '@/store/botStore'
import { FoConnectForm } from './FoConnectForm'

/**
 * Settings → Fo: Fo bots connected through the official Wajo MCP server.
 * Adding a bot goes through the New bot flow; an existing bot's key can be
 * replaced here without recreating it. Disconnect only pauses the connection
 * (the key stays in the vault); removing the key asks for confirmation first.
 */
export function FoAccountsSettingsPanel() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const disconnectAccount = useBotStore((s) => s.disconnectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const detachFoConversation = useBotStore((s) => s.detachFoConversation)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const [rekeyAccountId, setRekeyAccountId] = useState<string | null>(null)
  const [hint, setHint] = useState<string>()

  const foBots = bots.filter((b) => b.platformId === 'fo')

  const handleAddBot = () => {
    setSettingsOpen(false)
    setAddBotOpen(true, 'fo')
  }

  const handleDisconnect = async (accountId: string) => {
    setHint(undefined)
    setRekeyAccountId((current) => (current === accountId ? null : current))
    await disconnectAccount(accountId)
    setHint(desktopCopy(
      '已断开 Fo 连接（API Key 已保留，可随时重新连接）。',
      'Disconnected from Fo. Your API key is kept; reconnect anytime.'
    ))
  }

  const handleRemoveKey = async (accountId: string) => {
    const confirmed = window.confirm(desktopCopy(
      '移除已保存的 Fo API Key？Bot 会保留在侧边栏，之后可随时用新密钥重新连接。',
      'Remove the saved Fo API key? The bot stays in your sidebar; reconnect with a new key anytime.'
    ))
    if (!confirmed) return
    setHint(undefined)
    setRekeyAccountId((current) => (current === accountId ? null : current))
    await signOutAccount(accountId)
    for (const bot of foBots) {
      if (bot.activeAccountId === accountId) detachFoConversation(bot.id)
    }
    setHint(desktopCopy('已移除保存的 Fo API Key。', 'Removed the saved Fo API key.'))
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[12px] leading-relaxed text-ink-secondary">
          {desktopCopy(
            'Fo 通过官方 MCP 服务连接（mcp.api.wajo.ai/fo）。API Key 加密保存在本机保险箱中。',
            'Fo connects through its official MCP server (mcp.api.wajo.ai/fo). The API key is stored encrypted in the local vault.'
          )}
        </p>
        <Button type="button" variant="primary" size="sm" onClick={handleAddBot}>
          <Plus className="size-3.5" aria-hidden />
          {desktopCopy('添加 Fo Bot', 'Add Fo bot')}
        </Button>
      </div>

      {hint && (
        <div className="flex items-center gap-2 rounded-xl border border-status-online/30 bg-status-online/8 px-3 py-2 text-[12px] text-status-online-ink">
          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
          <span>{desktopNotice(hint)}</span>
        </div>
      )}

      {foBots.length === 0 && (
        <p className="text-[12px] text-ink-muted">
          {desktopCopy('尚未连接 Fo Bot。', 'No Fo bot connected yet.')}
        </p>
      )}

      <ul className="divide-y divide-line">
        {foBots.map((bot) => {
          const account = bot.activeAccountId ? accounts[bot.activeAccountId] : undefined
          const connected = account?.status === 'online' || account?.status === 'busy' || account?.status === 'attention'
          return (
            <li key={bot.id} className="flex flex-col gap-2 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <StatusDot status={account?.status ?? 'offline'} />
                <button
                  type="button"
                  className="text-[13px] font-medium text-ink hover:underline"
                  onClick={() => selectBot(bot.id)}
                >
                  {bot.name}
                </button>
                <span className="text-[11.5px] text-ink-muted">{account?.handle || 'Fo · Wajo'}</span>
                <span className="ml-auto flex flex-wrap items-center gap-1.5">
                  {account && !connected && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={account.pending}
                      onClick={() => void connectAccount(account.id)}
                    >
                      <RefreshCw className="size-3.5" aria-hidden />
                      {desktopCopy('重新连接', 'Reconnect')}
                    </Button>
                  )}
                  {account && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={account.pending}
                      onClick={() => setRekeyAccountId(rekeyAccountId === account.id ? null : account.id)}
                    >
                      {desktopCopy('更换 API Key', 'Replace API key')}
                    </Button>
                  )}
                  {account && connected && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={account.pending}
                      onClick={() => void handleDisconnect(account.id)}
                    >
                      <LogOut className="size-3.5" aria-hidden />
                      {desktopCopy('断开连接', 'Disconnect')}
                    </Button>
                  )}
                  {account && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={account.pending}
                      className="text-status-error hover:bg-status-error/10"
                      onClick={() => void handleRemoveKey(account.id)}
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                      {desktopCopy('移除密钥', 'Remove key')}
                    </Button>
                  )}
                </span>
              </div>
              {account && rekeyAccountId === account.id && (
                <FoConnectForm
                  accountId={account.id}
                  onConnected={(info) => {
                    setRekeyAccountId(null)
                    // A different Wajo key starts a fresh Fo conversation; drop the previous thread binding.
                    if (!info.conversationId) detachFoConversation(bot.id)
                    void connectAccount(account.id)
                  }}
                />
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
