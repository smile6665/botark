import { useCallback, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Gauge, RefreshCw } from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { cn } from '@/lib/cn'
import { useLocale, useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import {
  formatQuotaFleetSummary,
  formatQuotaRemainingLabel,
  formatQuotaResetLabel,
  QUOTA_SUPPORTED_PLATFORMS,
  type AccountQuotaSummary
} from '@/workspace/quotaOverview'
import { AccountQuotaHint, QUOTA_DOT_TONE, switchBotsToAccount } from './AccountQuotaHint'
import { useNormalizedQuotas, useQuotaSnapshotStore } from './quotaSnapshotStore'

function QuotaTile({
  quota,
  active,
  onSelect
}: {
  quota: AccountQuotaSummary
  active: boolean
  onSelect: () => void
}) {
  const t = useT()
  const locale = useLocale()
  const resetLabel = useMemo(
    () => formatQuotaResetLabel(quota.resetAt, Date.now(), locale, t),
    [quota.resetAt, locale, t]
  )
  const pct = quota.remainingRatio !== undefined ? Math.round(quota.remainingRatio * 100) : undefined
  const barTone =
    quota.status === 'exhausted'
      ? 'bg-status-error'
      : quota.status === 'low'
        ? 'bg-status-attention'
        : 'bg-status-online'

  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid={`quota-tile-${quota.accountId}`}
      data-stale={quota.stale ? 'true' : undefined}
      className={cn(
        'press flex min-w-0 flex-col gap-1.5 rounded-xl border px-2.5 py-2 text-left transition-colors',
        active ? 'border-line-strong bg-sunken/60' : 'border-line bg-surface hover:bg-hover/60'
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <PlatformGlyph platform={getPlatform(quota.platformId)} size="sm" className="size-5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{quota.label}</span>
        <span className={cn('size-1.5 shrink-0 rounded-full', QUOTA_DOT_TONE[quota.status])} aria-hidden />
        <span
          className={cn(
            'shrink-0 text-[11.5px] font-medium tabular-nums',
            quota.status === 'exhausted'
              ? 'text-status-error-ink'
              : quota.status === 'low'
                ? 'text-status-attention-ink'
                : quota.status === 'unknown'
                  ? 'text-ink-muted'
                  : 'text-ink'
          )}
        >
          {formatQuotaRemainingLabel(quota, t)}
          {quota.approximate && !quota.stale && quota.status !== 'unknown' ? ' ~' : ''}
        </span>
      </div>
      {pct !== undefined && (
        <div
          className="h-1 overflow-hidden rounded-full bg-sunken"
          role="progressbar"
          aria-label={t('quotaOverview.remainingFor', { name: quota.label })}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div className={cn('h-full rounded-full transition-[width] duration-300', barTone)} style={{ width: `${pct}%` }} />
        </div>
      )}
      {(quota.detail || resetLabel || quota.approximate || quota.stale) && (
        <div className="flex items-center justify-between gap-2 text-[10.5px] leading-3.5 text-ink-muted">
          <span className="truncate">{quota.detail ?? (quota.approximate && !quota.stale ? '~' : '')}</span>
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {quota.stale && (
              <span data-testid={`quota-stale-${quota.accountId}`} className="font-medium text-status-attention-ink">
                {t('quotaOverview.stale')}
              </span>
            )}
            {resetLabel && <span>{resetLabel}</span>}
          </span>
        </div>
      )}
    </button>
  )
}

const QUOTA_VISIBLE_LIMIT = 6

export interface QuotaOverviewStripProps {
  quotas?: readonly AccountQuotaSummary[]
}

export function QuotaOverviewStrip({ quotas: quotasProp }: QuotaOverviewStripProps = {}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const bots = useBotStore((s) => s.bots)
  const accountsMap = useBotStore((s) => s.accounts)
  const loading = useQuotaSnapshotStore((s) => s.loading)
  const refreshAccounts = useQuotaSnapshotStore((s) => s.refreshAccounts)

  const accounts = useMemo(() => Object.values(accountsMap), [accountsMap])
  const normalized = useNormalizedQuotas()
  const quotas = quotasProp ?? normalized.list
  const fleetSummary = useMemo(
    () => formatQuotaFleetSummary(quotas, Date.now(), t),
    [quotas, t]
  )

  const supportedAccounts = useMemo(
    () => accounts.filter((account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId)),
    [accounts]
  )
  const isRefreshing = useMemo(
    () => supportedAccounts.some((account) => loading[account.id]),
    [supportedAccounts, loading]
  )

  const activeAccountByPlatform = useMemo(() => {
    const map = new Map<string, string>()
    for (const bot of bots) {
      if (QUOTA_SUPPORTED_PLATFORMS.has(bot.platformId) && !map.has(bot.activeAccountId)) {
        map.set(bot.activeAccountId, bot.id)
      }
    }
    return map
  }, [bots])

  const lowOrExhaustedActive = useMemo(() => {
    const seen = new Set<string>()
    const out: Array<{ account: BotAccount; botId: string }> = []
    for (const bot of bots) {
      if (!QUOTA_SUPPORTED_PLATFORMS.has(bot.platformId) || seen.has(bot.activeAccountId)) continue
      const quota = quotas.find((item) => item.accountId === bot.activeAccountId)
      if (!quota || (quota.status !== 'low' && quota.status !== 'exhausted')) continue
      const account = accountsMap[bot.activeAccountId]
      if (!account) continue
      seen.add(bot.activeAccountId)
      out.push({ account, botId: bot.id })
    }
    return out
  }, [bots, quotas, accountsMap])

  const handleRefresh = useCallback(() => {
    void refreshAccounts(supportedAccounts)
  }, [refreshAccounts, supportedAccounts])

  const handleSelect = useCallback(
    (accountId: string) => {
      const botId = activeAccountByPlatform.get(accountId)
      if (botId) {
        useBotStore.getState().selectBot(botId)
        return
      }
      const owner = bots.find((bot) => bot.accountIds.includes(accountId))
      if (owner) {
        switchBotsToAccount(bots, owner.activeAccountId, accountId, owner.id)
      }
    },
    [activeAccountByPlatform, bots]
  )

  return (
    <section aria-label={t('quotaOverview.title')} className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Gauge className="size-4 shrink-0 text-ink-secondary" aria-hidden />
          <h3 className="text-[13px] font-semibold text-ink">{t('quotaOverview.title')}</h3>
          <span className="truncate text-[11px] text-ink-muted">{t('quotaOverview.subtitle')}</span>
        </div>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isRefreshing || supportedAccounts.length === 0}
          aria-label={t('quotaOverview.refresh')}
          className="press-icon inline-flex size-6 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
        >
          <RefreshCw className={cn('size-3.5', isRefreshing && 'animate-spin')} aria-hidden />
        </button>
      </div>

      {quotas.length > 0 && fleetSummary && (
        <p
          data-testid="quota-fleet-summary"
          title={fleetSummary}
          className="mt-1.5 truncate text-[11px] leading-4 text-ink-secondary tabular-nums"
        >
          {fleetSummary}
        </p>
      )}

      {quotas.length === 0 ? (
        <p className="mt-2 text-[11.5px] text-ink-muted">{t('quotaOverview.empty')}</p>
      ) : (
        <>
          <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {(expanded ? quotas : quotas.slice(0, QUOTA_VISIBLE_LIMIT)).map((quota) => (
              <QuotaTile
                key={quota.accountId}
                quota={quota}
                active={activeAccountByPlatform.has(quota.accountId)}
                onSelect={() => handleSelect(quota.accountId)}
              />
            ))}
          </div>
          {quotas.length > QUOTA_VISIBLE_LIMIT && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="press mt-2 inline-flex items-center gap-1 self-center rounded-full px-2 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
            >
              {expanded ? (
                <>
                  <ChevronUp className="size-3" aria-hidden />
                  {t('quotaOverview.showLess')}
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" aria-hidden />
                  {t('quotaOverview.showAll', { count: quotas.length })}
                </>
              )}
            </button>
          )}
        </>
      )}

      {lowOrExhaustedActive.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1.5">
          {lowOrExhaustedActive.map(({ account, botId }) => (
            <AccountQuotaHint
              key={account.id}
              platformId={account.platformId}
              currentAccountId={account.id}
              botId={botId}
            />
          ))}
        </div>
      )}
    </section>
  )
}
