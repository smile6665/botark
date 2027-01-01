import { memo, useMemo } from 'react'
import { ArrowRightLeft, Sparkles } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import {
  formatQuotaRemainingLabel,
  formatQuotaShortText,
  suggestAccount,
  type AccountQuotaSummary,
  type QuotaStatus
} from '@/workspace/quotaOverview'
import { useNormalizedQuotas } from './quotaSnapshotStore'

export const QUOTA_BADGE_TONE: Record<QuotaStatus, string> = {
  ok: 'bg-status-online/10 text-status-online-ink',
  unlimited: 'bg-status-online/10 text-status-online-ink',
  low: 'bg-status-attention/12 text-status-attention-ink',
  exhausted: 'bg-status-error/10 text-status-error-ink',
  unknown: 'bg-sunken text-ink-muted'
}

export const QUOTA_DOT_TONE: Record<QuotaStatus, string> = {
  ok: 'bg-status-online',
  unlimited: 'bg-status-online',
  low: 'bg-status-attention',
  exhausted: 'bg-status-error',
  unknown: 'bg-ink-faint'
}

export const QuotaStatusBadge = memo(function QuotaStatusBadge({
  quota,
  className
}: {
  quota: AccountQuotaSummary | undefined
  className?: string
}) {
  const t = useT()
  const status = quota?.status ?? 'unknown'
  const stale = quota?.stale === true
  const short = formatQuotaShortText(quota, t)
  const staleLabel = stale ? t('quotaOverview.stale') : undefined
  return (
    <span
      data-quota-status={status}
      data-stale={stale ? 'true' : undefined}
      title={quota?.detail ? `${quota.detail} · ${short}${staleLabel ? ` · ${staleLabel}` : ''}` : `${short}${staleLabel ? ` · ${staleLabel}` : ''}`}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium tabular-nums',
        QUOTA_BADGE_TONE[status],
        className
      )}
    >
      <span className={cn('size-1.5 rounded-full', QUOTA_DOT_TONE[status])} aria-hidden />
      {short}
      {staleLabel ? ` · ${staleLabel}` : quota?.approximate && status !== 'unknown' ? ' ~' : ''}
    </span>
  )
})

export function switchBotsToAccount(
  bots: readonly { id: string; activeAccountId: string; accountIds: string[]; platformId: PlatformId }[],
  currentAccountId: string,
  nextAccountId: string,
  botId?: string
): void {
  const store = useBotStore.getState()
  const scopedBot = botId ? bots.find((bot) => bot.id === botId) : undefined
  if (scopedBot?.accountIds.includes(nextAccountId)) {
    if (scopedBot.activeAccountId !== nextAccountId) store.setActiveAccount(scopedBot.id, nextAccountId)
    return
  }
  if (!botId) {
    const attached = bots.filter(
      (bot) => bot.activeAccountId === currentAccountId && bot.accountIds.includes(nextAccountId)
    )
    if (attached.length > 0) {
      for (const bot of attached) store.setActiveAccount(bot.id, nextAccountId)
      return
    }
  }
  // One-bot-per-account workspaces: activate/select the bot that owns nextAccountId.
  const owner =
    bots.find((bot) => bot.activeAccountId === nextAccountId) ??
    bots.find((bot) => bot.accountIds.includes(nextAccountId))
  if (!owner) return
  if (owner.accountIds.includes(nextAccountId) && owner.activeAccountId !== nextAccountId) {
    store.setActiveAccount(owner.id, nextAccountId)
  }
  store.selectBot(owner.id)
}

export interface AccountQuotaHintProps {
  platformId: PlatformId
  currentAccountId: string
  botId?: string
  accountIds?: readonly string[]
  onSwitch?: (nextAccountId: string) => void
  className?: string
}

/**
 * Subtle "Recommended: <account> (xx% left)" switch hint shown only when the
 * active account is low or exhausted and another account on the same platform
 * has known remaining quota.
 */
export const AccountQuotaHint = memo(function AccountQuotaHint({
  platformId,
  currentAccountId,
  botId,
  accountIds,
  onSwitch,
  className
}: AccountQuotaHintProps) {
  const t = useT()
  const bots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const { list: quotas, byAccount } = useNormalizedQuotas()

  const candidates = useMemo(() => {
    const all = Object.values(allAccounts).filter((account) => account.platformId === platformId)
    return accountIds ? all.filter((account) => accountIds.includes(account.id)) : all
  }, [allAccounts, platformId, accountIds])

  const currentQuota = byAccount[currentAccountId]
  const suggestion = useMemo(() => {
    if (!currentQuota || (currentQuota.status !== 'low' && currentQuota.status !== 'exhausted')) return null
    const best = suggestAccount(candidates as BotAccount[], quotas, currentAccountId)
    return best && best.accountId !== currentAccountId ? best : null
  }, [candidates, quotas, currentAccountId, currentQuota])

  if (!suggestion) return null

  const handleSwitch = () => {
    if (onSwitch) onSwitch(suggestion.accountId)
    else switchBotsToAccount(bots, currentAccountId, suggestion.accountId, botId)
  }

  return (
    <div
      data-testid="quota-account-hint"
      className={cn(
        'flex flex-wrap items-center gap-1.5 rounded-xl bg-accent-50/70 px-2.5 py-1.5 text-[11.5px] text-accent-600 dark:text-accent-300',
        className
      )}
    >
      <Sparkles className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate">
        {t('quotaOverview.recommended', {
          name: suggestion.label,
          quota: formatQuotaRemainingLabel(suggestion, t)
        })}
      </span>
      <button
        type="button"
        onClick={handleSwitch}
        aria-label={t('quotaOverview.switchTo', { name: suggestion.label })}
        className="press inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-accent-600 shadow-xs ring-1 ring-accent-100 hover:bg-accent-50 dark:text-accent-300"
      >
        <ArrowRightLeft className="size-3" aria-hidden />
        {t('quotaOverview.switch')}
      </button>
    </div>
  )
})
