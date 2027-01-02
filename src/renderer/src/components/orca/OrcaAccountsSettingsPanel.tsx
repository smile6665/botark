import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, LogOut, Plus, RefreshCw, Trash2 } from 'lucide-react'
import type { OrcaAuthStatus } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { StatusDot } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

/**
 * Settings → Orca: configured Orca accounts (one BotArk bot bound to one
 * Orca bot on one host, reached through the local `orca` CLI). Adding a bot
 * goes through the New bot flow, which owns the connect form; this panel
 * lists what is configured and can re-check, disconnect, or remove it.
 */
export function OrcaAccountsSettingsPanel() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const disconnectAccount = useBotStore((s) => s.disconnectAccount)
  const signOutAccount = useBotStore((s) => s.signOutAccount)
  const removeBot = useBotStore((s) => s.removeBot)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)

  const orcaAccounts = Object.values(accounts).filter((a) => a.platformId === 'orca')
  const orcaBots = bots.filter((b) => b.platformId === 'orca')

  const [metaMap, setMetaMap] = useState<Record<string, OrcaAuthStatus>>({})
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()

  const refreshMeta = useCallback(async () => {
    const orca = getBridge()?.orca
    if (!orca?.listAccounts) return
    try {
      const list = await orca.listAccounts()
      const next: Record<string, OrcaAuthStatus> = {}
      for (const item of list) next[item.accountId] = item
      setMetaMap(next)
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    void refreshMeta()
  }, [refreshMeta])

  const handleAddBot = () => {
    setSettingsOpen(false)
    setAddBotOpen(true, 'orca')
  }

  const handleRecheck = async (accountId: string) => {
    setCheckingId(accountId)
    setError(undefined)
    setHint(undefined)
    try {
      await connectAccount(accountId)
      await refreshMeta()
      setHint(desktopCopy('已重新检查 Orca 连接', 'Rechecked the Orca connection'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingId(null)
    }
  }

  const handleDisconnect = async (accountId: string) => {
    setError(undefined)
    setHint(undefined)
    await disconnectAccount(accountId)
    await refreshMeta()
    setHint(desktopCopy('已断开 Orca 连接（保留配置，可随时重新检查连接）', 'Disconnected from Orca. Configuration kept; re-check anytime to reconnect.'))
  }

  const handleRemoveAccount = async (accountId: string) => {
    const ownedBots = orcaBots.filter((b) => b.accountIds.includes(accountId))
    await signOutAccount(accountId)
    for (const bot of ownedBots) {
      await removeBot(bot.id)
    }
    await refreshMeta()
    setHint(desktopCopy('已断开并移除该 Orca Bot', 'Disconnected and removed the Orca bot'))
  }

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">
            {desktopCopy('Orca Bot 管理', 'Orca bot management')}
          </h2>
          <p className="mt-0.5 text-[13px] text-ink-secondary">
            {desktopCopy(
              '通过本机 orca CLI 连接 Orca Bot（本机或配对的远程主机）；不保存任何凭据，审批仍在 Orca 应用中处理',
              'Orca bots reached through the local orca CLI, on this computer or a paired host. No credentials are stored; approvals stay in the Orca app.'
            )}
          </p>
        </div>
        <Button size="sm" variant="primary" onClick={handleAddBot}>
          <Plus className="size-3.5" />
          {desktopCopy('添加 Orca Bot', 'Add Orca bot')}
        </Button>
      </div>

      {hint && (
        <div className="flex items-center gap-2 rounded-xl border border-status-online/30 bg-status-online/8 px-3.5 py-2.5 text-[12.5px] text-status-online-ink">
          <CheckCircle2 className="size-4 shrink-0" />
          <span>{desktopNotice(hint)}</span>
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {desktopNotice(error)}
        </div>
      )}

      {orcaAccounts.length === 0 ? (
        <div className="rounded-2xl border border-line bg-surface p-4 text-[13px] text-ink-secondary shadow-soft">
          {desktopCopy(
            '尚未连接 Orca Bot。点击「添加 Orca Bot」，或使用新建 Bot（+）→ Orca。',
            'No Orca bot connected yet. Use “Add Orca bot” above, or New bot (+) → Orca.'
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          <h3 className="text-[13px] font-semibold text-ink-secondary">
            {desktopCopy('已连接的 Orca Bot（{0}）', 'Connected Orca bots ({0})', [
              orcaAccounts.length
            ])}
          </h3>
          {orcaAccounts.map((acc) => {
            const meta = metaMap[acc.id]
            const ownedBots = orcaBots.filter((b) => b.accountIds.includes(acc.id))
            const isChecking = checkingId === acc.id
            const hostLabel =
              meta?.environment || desktopCopy('本机', 'this computer')
            return (
              <div
                key={acc.id}
                className="flex flex-col gap-2.5 rounded-2xl border border-line bg-surface p-4 shadow-soft"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <StatusDot status={acc.status} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[14px] font-semibold text-ink">
                          {acc.label || acc.displayName || meta?.botName || 'Orca'}
                        </span>
                        <span className="rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-600">
                          {desktopNotice(hostLabel)}
                        </span>
                        {meta?.version && (
                          <span className="rounded-full bg-sunken px-2 py-0.5 font-mono text-[10.5px] text-ink-muted">
                            v{meta.version}
                          </span>
                        )}
                      </div>
                      <p className="truncate font-mono text-[11.5px] text-ink-muted">
                        {meta?.botName || acc.handle || acc.id}
                        {meta?.binaryPath ? ` · ${meta.binaryPath}` : ''}
                      </p>
                      {(meta?.error || acc.statusDetail) && (
                        <p className="truncate text-[11.5px] text-status-error">
                          {desktopNotice(meta?.error || acc.statusDetail || '')}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isChecking}
                      onClick={() => void handleRecheck(acc.id)}
                    >
                      <RefreshCw className={cn('size-3.5', isChecking && 'animate-spin')} />
                      {desktopCopy('重新检查', 'Re-check')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void handleDisconnect(acc.id)}
                    >
                      <LogOut className="size-3.5" />
                      {desktopCopy('断开', 'Disconnect')}
                    </Button>
                    <IconButton
                      tone="danger"
                      label={t('Remove this account and its bots')}
                      onClick={() => void handleRemoveAccount(acc.id)}
                    >
                      <Trash2 />
                    </IconButton>
                  </div>
                </div>

                {ownedBots.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 border-t border-line/70 pt-2.5">
                    {ownedBots.map((bot) => (
                      <button
                        key={bot.id}
                        type="button"
                        onClick={() => selectBot(bot.id)}
                        className="rounded-lg border border-line bg-main px-2.5 py-1 text-[12px] text-ink hover:bg-hover"
                      >
                        {bot.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
