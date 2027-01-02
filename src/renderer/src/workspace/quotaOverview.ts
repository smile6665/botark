import type { PlatformId } from '@adapters/types'
import type { DisplayLocale } from '@shared/displayLocale'
import type { MuseQuotaSnapshot } from '@shared/ipc'
import {
  LOW_QUOTA_REMAINING_RATIO,
  normalizeResetEpochMs,
  summarizeMuseQuotaSnapshot
} from '@/components/muse/quotaDisplay'
import type { TFn } from '@/lib/i18n'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import type { BotAccount } from '@/types'

export type QuotaStatus = 'ok' | 'low' | 'exhausted' | 'unknown' | 'unlimited'

export interface AccountQuotaSummary {
  accountId: string
  platformId: PlatformId
  label: string
  /** Remaining fraction in `[0, 1]` when the platform reports a numeric quota. */
  remainingRatio?: number
  /** Human-readable fallback when numeric ratio is unavailable (e.g. Unlimited, Rate limited). */
  remainingText?: string
  /** Epoch milliseconds when the active quota window resets. */
  resetAt?: number
  status: QuotaStatus
  /** Model name (Antigravity), tier name (Muse), or window label (Dot). */
  detail?: string
  /** True when derived from a stale snapshot, non-selected model fallback, or error text. */
  approximate?: boolean
  /** Explicit staleness: the underlying snapshot is last-known data rather than a fresh fetch. */
  stale?: boolean
  /** True when the plan reports no metered usage (e.g. Muse UNLIMITED). */
  unlimited?: boolean
  /** True when the provider signalled rate limiting instead of a numeric quota window. */
  rateLimited?: boolean
}

export interface AntigravityModelQuota {
  modelEnum: number
  modelId?: string
  displayName: string
  isDefault?: boolean
  remainingFraction?: number
  resetTimeMs?: number
}

export interface AntigravityQuotaData {
  models: readonly AntigravityModelQuota[]
  selectedModelEnum?: number
}

export interface DotRateLimitsData {
  planType?: string
  primaryUsedPct?: number
  primaryResetsAt?: number
  secondaryUsedPct?: number
  secondaryResetsAt?: number
}

export interface QuotaSourceData {
  muse?: Readonly<Record<string, MuseQuotaSnapshot | null | undefined>>
  antigravity?: Readonly<Record<string, AntigravityQuotaData | null | undefined>>
  dot?: Readonly<Record<string, DotRateLimitsData | null | undefined>>
  /** Per-account freshness override supplied by the snapshot store when a refresh fails. */
  stale?: Readonly<Record<string, boolean | undefined>>
}

export const QUOTA_SUPPORTED_PLATFORMS: ReadonlySet<PlatformId> = new Set(['meta-muse', 'antigravity', 'dot'])

const QUOTA_ERROR_RE =
  /\b(?:429|rate[\s_-]?limit(?:ed)?|too many requests|quota(?:\s+(?:exceeded|exhausted|reached|limit))?|insufficient[\s_-]?(?:quota|credits|balance)|usage[\s_-]?limit(?:\s+reached)?|resource_exhausted|credit(?:s)?\s+(?:exhausted|depleted))\b/i

/** Detect provider rate-limit / quota-exhaustion diagnostics without matching unrelated errors. */
export function isQuotaExhaustedError(message: string | null | undefined): boolean {
  if (!message) return false
  return QUOTA_ERROR_RE.test(message)
}

export function quotaStatusFromRemaining(remainingRatio: number, exhausted = false): QuotaStatus {
  if (exhausted || remainingRatio <= 0) return 'exhausted'
  return remainingRatio <= LOW_QUOTA_REMAINING_RATIO ? 'low' : 'ok'
}

function clampRatio(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000
}

function accountLabel(account: BotAccount): string {
  return account.label?.trim() || account.displayName?.trim() || account.handle?.trim() || account.id
}

function percentText(ratio: number): string {
  return `${Math.round(clampRatio(ratio) * 100)}%`
}

function isRateLimitedAccount(account: BotAccount): boolean {
  return account.status === 'error' && isQuotaExhaustedError(account.statusDetail)
}

export function summarizeMuseAccountQuota(
  account: BotAccount,
  snapshot: MuseQuotaSnapshot | null | undefined
): AccountQuotaSummary {
  const base = { accountId: account.id, platformId: account.platformId, label: accountLabel(account) }
  const summary = summarizeMuseQuotaSnapshot(snapshot)
  const stale = summary.stale ? { stale: true } : {}
  if (summary.level === 'unknown' && isRateLimitedAccount(account)) {
    return {
      ...base,
      remainingText: 'Rate limited',
      status: 'exhausted',
      approximate: true,
      rateLimited: true,
      ...stale
    }
  }
  if (summary.level === 'unknown') {
    return {
      ...base,
      status: 'unknown',
      ...(summary.tierName ? { detail: summary.tierName } : {}),
      ...stale
    }
  }
  return {
    ...base,
    ...(summary.unlimited
      ? { remainingText: 'Unlimited', unlimited: true }
      : summary.remainingRatio !== undefined
        ? { remainingRatio: summary.remainingRatio, remainingText: percentText(summary.remainingRatio) }
        : { remainingText: summary.rateLimited ? 'Rate limited' : 'Exhausted', ...(summary.rateLimited ? { rateLimited: true } : {}) }),
    ...(summary.resetAt !== undefined ? { resetAt: summary.resetAt } : {}),
    status: summary.level,
    ...(summary.tierName ? { detail: summary.tierName } : {}),
    ...(summary.stale ? { approximate: true, stale: true } : {})
  }
}

/**
 * Antigravity reports quota per model rather than per account. Prefer the
 * account's selected model (or default model); if that model exists but omits
 * `remainingFraction`, report `'unknown'` rather than guessing from another model.
 * Only when no selected/default model exists do we fall back to the highest
 * remaining model and flag the summary approximate.
 */
export function summarizeAntigravityAccountQuota(
  account: BotAccount,
  data: AntigravityQuotaData | null | undefined
): AccountQuotaSummary {
  const base = { accountId: account.id, platformId: account.platformId, label: accountLabel(account) }
  const models = data?.models ?? []
  const selected =
    (data?.selectedModelEnum !== undefined
      ? models.find((model) => model.modelEnum === data.selectedModelEnum)
      : undefined) ??
    models.find((model) => model.isDefault)

  const fromModel = (model: AntigravityModelQuota, approximate: boolean): AccountQuotaSummary => {
    const rawRatio = Math.max(0, Math.min(1, model.remainingFraction!))
    const ratio = clampRatio(rawRatio)
    const resetAt = normalizeResetEpochMs(model.resetTimeMs)
    return {
      ...base,
      remainingRatio: ratio,
      remainingText: percentText(ratio),
      ...(resetAt !== undefined ? { resetAt } : {}),
      status: quotaStatusFromRemaining(rawRatio),
      detail: model.displayName,
      ...(approximate ? { approximate: true } : {})
    }
  }

  if (selected) {
    if (typeof selected.remainingFraction === 'number' && Number.isFinite(selected.remainingFraction)) {
      return fromModel(selected, false)
    }
    return {
      ...base,
      status: isRateLimitedAccount(account) ? 'exhausted' : 'unknown',
      ...(isRateLimitedAccount(account) ? { remainingText: 'Rate limited', approximate: true, rateLimited: true } : {}),
      detail: selected.displayName
    }
  }

  let best: AntigravityModelQuota | undefined
  for (const model of models) {
    if (typeof model.remainingFraction !== 'number' || !Number.isFinite(model.remainingFraction)) continue
    if (!best || model.remainingFraction > best.remainingFraction!) best = model
  }
  if (best) return fromModel(best, true)
  if (isRateLimitedAccount(account)) {
    return { ...base, remainingText: 'Rate limited', status: 'exhausted', approximate: true, rateLimited: true }
  }
  return { ...base, status: 'unknown' }
}

function parseDotRateLimits(raw: unknown): DotRateLimitsData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const root = raw as Record<string, unknown>
  const rl =
    root['rateLimits'] && typeof root['rateLimits'] === 'object' && !Array.isArray(root['rateLimits'])
      ? (root['rateLimits'] as Record<string, unknown>)
      : root
  const primary =
    rl['primary'] && typeof rl['primary'] === 'object' && !Array.isArray(rl['primary'])
      ? (rl['primary'] as Record<string, unknown>)
      : undefined
  const secondary =
    rl['secondary'] && typeof rl['secondary'] === 'object' && !Array.isArray(rl['secondary'])
      ? (rl['secondary'] as Record<string, unknown>)
      : undefined
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const primaryUsed = num(primary?.['usedPercent']) ?? num(root['primaryUsedPct'])
  const primaryReset = num(primary?.['resetsAt']) ?? num(root['primaryResetsAt'])
  const secondaryUsed = num(secondary?.['usedPercent']) ?? num(root['secondaryUsedPct'])
  const secondaryReset = num(secondary?.['resetsAt']) ?? num(root['secondaryResetsAt'])
  return {
    ...(typeof rl['planType'] === 'string'
      ? { planType: rl['planType'] }
      : typeof root['planType'] === 'string'
        ? { planType: root['planType'] }
        : {}),
    ...(primaryUsed !== undefined ? { primaryUsedPct: primaryUsed } : {}),
    ...(primaryReset !== undefined ? { primaryResetsAt: primaryReset } : {}),
    ...(secondaryUsed !== undefined ? { secondaryUsedPct: secondaryUsed } : {}),
    ...(secondaryReset !== undefined ? { secondaryResetsAt: secondaryReset } : {})
  }
}

/** Dot exposes 5-hour (primary) and weekly (secondary) used-percent windows; the tighter window governs. */
export function summarizeDotAccountQuota(
  account: BotAccount,
  raw: DotRateLimitsData | unknown
): AccountQuotaSummary {
  const base = { accountId: account.id, platformId: account.platformId, label: accountLabel(account) }
  const data = parseDotRateLimits(raw)
  // One summary per account: collapse the 5-hour + weekly windows to the tightest window
  // instead of emitting a row per window and double-counting the account in fleet totals.
  const windows: Array<{ rawRemaining: number; remaining: number; resetAt?: number }> = []
  const pushWindow = (usedPercent: number, resetRaw: number | undefined) => {
    const rawRemaining = Math.max(0, Math.min(1, 1 - usedPercent / 100))
    const resetAt = normalizeResetEpochMs(resetRaw)
    windows.push({ rawRemaining, remaining: clampRatio(rawRemaining), ...(resetAt !== undefined ? { resetAt } : {}) })
  }
  if (data?.primaryUsedPct !== undefined) pushWindow(data.primaryUsedPct, data.primaryResetsAt)
  if (data?.secondaryUsedPct !== undefined) pushWindow(data.secondaryUsedPct, data.secondaryResetsAt)
  if (windows.length === 0) {
    if (isRateLimitedAccount(account)) {
      return { ...base, remainingText: 'Rate limited', status: 'exhausted', approximate: true, rateLimited: true }
    }
    return { ...base, status: 'unknown' }
  }
  const tightest = windows.reduce((a, b) => (b.rawRemaining < a.rawRemaining ? b : a))
  return {
    ...base,
    remainingRatio: tightest.remaining,
    remainingText: percentText(tightest.remaining),
    ...(tightest.resetAt !== undefined ? { resetAt: tightest.resetAt } : {}),
    status: quotaStatusFromRemaining(tightest.rawRemaining, windows.some((w) => w.rawRemaining <= 0)),
    ...(data?.planType ? { detail: data.planType } : {})
  }
}

/** Explicit, locale-independent urgency ranking; never rely on alphabetical status names. */
const STATUS_RANK: Record<QuotaStatus, number> = {
  exhausted: 0,
  low: 1,
  ok: 2,
  unlimited: 2,
  unknown: 3
}

/** At equal status, stale rows sort ahead of fresh ones so last-known data is surfaced first. */
const STALE_RANK: Record<'stale' | 'fresh', number> = {
  stale: 0,
  fresh: 1
}

export function compareQuotaSummaries(a: AccountQuotaSummary, b: AccountQuotaSummary): number {
  const severity = STATUS_RANK[a.status] - STATUS_RANK[b.status]
  if (severity !== 0) return severity
  const stale = STALE_RANK[a.stale ? 'stale' : 'fresh'] - STALE_RANK[b.stale ? 'stale' : 'fresh']
  if (stale !== 0) return stale
  const approx = Number(Boolean(a.approximate)) - Number(Boolean(b.approximate))
  if (approx !== 0) return approx
  const aRemaining = a.remainingRatio ?? (a.status === 'ok' || a.status === 'unlimited' ? 1 : 0)
  const bRemaining = b.remainingRatio ?? (b.status === 'ok' || b.status === 'unlimited' ? 1 : 0)
  if (aRemaining !== bRemaining) return aRemaining - bRemaining
  return a.platformId.localeCompare(b.platformId) || a.label.localeCompare(b.label) || a.accountId.localeCompare(b.accountId)
}

/**
 * Aggregate per-account quota for platforms that expose usage data today
 * (Muse, Antigravity, and Dot). Other platforms are omitted rather than guessed.
 */
export function collectQuotaOverview(
  accounts: Readonly<Record<string, BotAccount>> | readonly BotAccount[],
  data: QuotaSourceData = {}
): AccountQuotaSummary[] {
  const list = Array.isArray(accounts) ? accounts : Object.values(accounts)
  const summaries: AccountQuotaSummary[] = []
  for (const account of list) {
    let summary: AccountQuotaSummary | undefined
    switch (account.platformId) {
      case 'meta-muse':
        summary = summarizeMuseAccountQuota(account, data.muse?.[account.id])
        break
      case 'antigravity':
        summary = summarizeAntigravityAccountQuota(account, data.antigravity?.[account.id])
        break
      case 'dot':
        summary = summarizeDotAccountQuota(account, data.dot?.[account.id])
        break
      default:
        break
    }
    if (!summary) continue
    if (data.stale?.[account.id] === true && !summary.stale) summary = { ...summary, stale: true }
    summaries.push(summary)
  }
  summaries.sort(compareQuotaSummaries)
  return summaries
}

function isUsableAccount(account: BotAccount | undefined): account is BotAccount {
  return Boolean(account && isOnlineAccountStatus(account.status) && !account.pending)
}

/**
 * Recommend the best connected account with known remaining quota.
 * Prefers the same platform as `currentAccountId`, highest remaining ratio,
 * and never guesses when quota data is missing, exhausted, or the account is errored/offline.
 */
export function suggestAccount(
  accounts: readonly BotAccount[],
  quotas: readonly AccountQuotaSummary[],
  currentAccountId?: string | null
): AccountQuotaSummary | null {
  const current = currentAccountId ? accounts.find((account) => account.id === currentAccountId) : undefined
  if (currentAccountId && !current) return null

  const byAccountId = new Map(quotas.map((quota) => [quota.accountId, quota]))
  let best: AccountQuotaSummary | null = null
  let bestScore = -Infinity

  for (const account of accounts) {
    if (current && account.platformId !== current.platformId) continue
    if (!isUsableAccount(account)) continue
    const quota = byAccountId.get(account.id)
    if (!quota || (quota.status !== 'ok' && quota.status !== 'low' && quota.status !== 'unlimited')) continue
    const ratio = quota.remainingRatio ?? (quota.unlimited || quota.status === 'unlimited' || quota.remainingText === 'Unlimited' ? 1 : undefined)
    if (ratio === undefined || ratio <= 0) continue

    const samePlatformBonus = current && account.platformId === current.platformId ? 2 : 0
    const statusBonus = quota.status === 'ok' || quota.status === 'unlimited' ? 0.5 : 0
    const keepCurrentBonus = account.id === currentAccountId ? 0.25 : 0
    const score = samePlatformBonus + ratio + statusBonus + keepCurrentBonus
    if (
      score > bestScore ||
      (score === bestScore && best && account.id.localeCompare(best.accountId) < 0)
    ) {
      best = quota
      bestScore = score
    }
  }
  return best
}

function isUnlimitedQuota(quota: AccountQuotaSummary): boolean {
  return quota.status === 'unlimited' || quota.unlimited === true || quota.remainingText === 'Unlimited'
}

function isRateLimitedQuota(quota: AccountQuotaSummary): boolean {
  return quota.rateLimited === true || quota.remainingText === 'Rate limited'
}

/** Short localized remaining label (`72%` / `Unlimited` / `Exhausted` / `Unknown`). */
export function formatQuotaShortText(quota: AccountQuotaSummary | undefined, t: TFn): string {
  if (!quota || quota.status === 'unknown') return t('quotaOverview.unknown')
  if (isUnlimitedQuota(quota)) return t('quotaOverview.unlimited')
  if (isRateLimitedQuota(quota)) return t('quotaOverview.rateLimited')
  if (quota.status === 'exhausted') return t('quotaOverview.exhausted')
  if (quota.remainingRatio !== undefined) return `${Math.round(quota.remainingRatio * 100)}%`
  return quota.remainingText ?? t('quotaOverview.unknown')
}

export function formatQuotaRemainingLabel(quota: AccountQuotaSummary, t: TFn): string {
  if (quota.status === 'unknown') return t('quotaOverview.unknown')
  if (isUnlimitedQuota(quota)) return t('quotaOverview.unlimited')
  if (isRateLimitedQuota(quota)) return t('quotaOverview.rateLimited')
  if (quota.status === 'exhausted') return t('quotaOverview.exhausted')
  if (quota.remainingRatio !== undefined) {
    // Only `exhausted` (handled above) may claim exhaustion. A positive but tiny remaining
    // fraction can clamp to `0` in AccountQuotaSummary while the status stays `low`.
    const pct = Math.round(Math.max(0, Math.min(1, quota.remainingRatio)) * 100)
    return t('quotaOverview.remaining', { pct })
  }
  return quota.remainingText ?? t('quotaOverview.unknown')
}

const MAX_RESET_COUNTDOWN_MS = 366 * 24 * 60 * 60 * 1000

/**
 * Localized relative reset countdown for compact fleet summaries (`42m`, `2h 5m`, `3d 2h`).
 * Accepts Unix seconds or milliseconds, rejects elapsed/unbounded outliers, and returns
 * undefined when no trustworthy future reset time exists.
 */
export function formatQuotaResetCountdown(
  resetAt: number | undefined,
  now: number,
  t: TFn
): string | undefined {
  const epoch = normalizeResetEpochMs(resetAt)
  if (epoch === undefined || !Number.isFinite(now)) return undefined
  const deltaMs = epoch - now
  if (deltaMs <= 0 || deltaMs > MAX_RESET_COUNTDOWN_MS) return undefined
  const totalMin = Math.max(1, Math.floor(deltaMs / 60_000))
  const days = Math.floor(totalMin / 1_440)
  if (days >= 1) {
    return t('quotaOverview.durationDaysHours', { d: days, h: Math.floor((totalMin % 1_440) / 60) })
  }
  const hours = Math.floor(totalMin / 60)
  if (hours >= 1) {
    return t('quotaOverview.durationHoursMinutes', { h: hours, m: totalMin % 60 })
  }
  return t('quotaOverview.durationMinutes', { m: totalMin })
}

/** Healthy = metered or unlimited account with fresh ok quota. Unknown/stale/low/exhausted need attention. */
export function isQuotaHealthy(quota: AccountQuotaSummary): boolean {
  return (quota.status === 'ok' || quota.status === 'unlimited') && quota.stale !== true && !isRateLimitedQuota(quota)
}

/**
 * Compact one-line fleet summary for tray tooltips and Live Runs headers:
 * "3/5 accounts healthy · Muse #2 resets in 42m".
 * All copy goes through existing/new localized `quotaOverview.*` keys.
 */
export function formatQuotaFleetSummary(
  quotas: readonly AccountQuotaSummary[],
  now: number,
  t: TFn
): string {
  if (quotas.length === 0) return ''
  const sorted = [...quotas].sort(compareQuotaSummaries)
  const total = sorted.length
  const healthy = sorted.filter(isQuotaHealthy).length
  const summary = t('quotaOverview.fleetSummary', { healthy, total })
  const worst = sorted.find((quota) => !isQuotaHealthy(quota))
  if (!worst) return summary

  let detail: string
  if (worst.stale) {
    detail = t('quotaOverview.fleetIssueStatus', {
      name: worst.label,
      status: t('quotaOverview.stale')
    })
  } else if (worst.status === 'unknown') {
    detail = t('quotaOverview.fleetIssueStatus', {
      name: worst.label,
      status: t('quotaOverview.unknown')
    })
  } else {
    const reset = formatQuotaResetCountdown(worst.resetAt, now, t)
    if (reset) {
      detail = t('quotaOverview.fleetIssueReset', { name: worst.label, time: reset })
    } else if (worst.status === 'exhausted') {
      detail = t('quotaOverview.fleetIssueStatus', {
        name: worst.label,
        status: t('quotaOverview.exhausted')
      })
    } else if (worst.status === 'low' && worst.remainingRatio !== undefined) {
      detail = t('quotaOverview.fleetIssueRemaining', {
        name: worst.label,
        remaining: formatQuotaRemainingLabel(worst, t)
      })
    } else {
      detail = t('quotaOverview.fleetIssueStatus', {
        name: worst.label,
        status: formatQuotaShortText(worst, t)
      })
    }
  }
  return t('quotaOverview.fleetSummaryWithDetail', { summary, detail })
}

export function formatQuotaResetLabel(
  resetAt: number | undefined,
  now: number,
  locale: DisplayLocale,
  t: TFn
): string | undefined {
  const epoch = normalizeResetEpochMs(resetAt)
  if (epoch === undefined || !Number.isFinite(now)) return undefined
  const date = new Date(epoch)
  if (Number.isNaN(date.getTime())) return undefined
  const sameDay = date.toDateString() === new Date(now).toDateString()
  const localeTag =
    locale === 'zh' ? 'zh-CN' : locale === 'ja' ? 'ja-JP' : locale === 'es' ? 'es-ES' : locale === 'ko' ? 'ko-KR' : locale === 'ca' ? 'ca' : 'en-US'
  const time = date.toLocaleString(
    localeTag,
    sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
  )
  return t('quotaOverview.resetsAt', { time })
}
