import { describe, expect, it } from 'vitest'
import type { PlatformId } from '@adapters/types'
import type { MuseQuotaSnapshot } from '@shared/ipc'
import { normalizeResetEpochMs, summarizeMuseQuotaSnapshot } from '@/components/muse/quotaDisplay'
import { translate } from '@/lib/i18n'
import type { BotAccount } from '@/types'
import {
  collectQuotaOverview,
  compareQuotaSummaries,
  formatQuotaFleetSummary,
  formatQuotaRemainingLabel,
  formatQuotaResetCountdown,
  formatQuotaResetLabel,
  formatQuotaShortText,
  isQuotaExhaustedError,
  isQuotaHealthy,
  quotaStatusFromRemaining,
  suggestAccount,
  summarizeAntigravityAccountQuota,
  summarizeDotAccountQuota,
  summarizeMuseAccountQuota,
  type AccountQuotaSummary,
  type AntigravityQuotaData
} from './quotaOverview'

function account(id: string, platformId: PlatformId = 'meta-muse', overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId,
    displayName: `Account ${id}`,
    handle: `@${id}`,
    status: 'online',
    ...overrides
  }
}

function museSnapshot(percentUsed: number, overrides: Partial<MuseQuotaSnapshot> = {}): MuseQuotaSnapshot {
  return {
    fetchedAt: 1_760_000_000_000,
    stale: false,
    success: true,
    subscription: {
      tier: { tierId: 'pro', name: 'Muse Pro', tierCode: 'PRO', isPaid: true, rank: 1 },
      usage: { state: 'METERED', percentUsed, resetsAt: 1_794_231_590, quotaStatus: 'SUFFICIENT' },
      statusSubtitle: null,
      usageRowLabel: null,
      usageRowValueLabel: null,
      usageRowFooter: null,
      billingSubtitle: null,
      topupBalance: null,
      topupTotal: null,
      topupRowLabel: null,
      topupRowValueLabel: null,
      topupEligible: null,
      entryPointCtaLabel: null
    },
    ...overrides
  }
}

describe('summarizeMuseQuotaSnapshot', () => {
  it('normalizes metered usage into remaining ratio, ok/low/exhausted status, and millisecond reset timestamps', () => {
    const healthy = summarizeMuseQuotaSnapshot(museSnapshot(28))
    expect(healthy).toEqual({
      level: 'ok',
      remainingRatio: 0.72,
      resetAt: 1_794_231_590_000,
      tierName: 'Muse Pro',
      stale: false,
      unlimited: false,
      rateLimited: false
    })

    expect(summarizeMuseQuotaSnapshot(museSnapshot(80)).level).toBe('low')
    expect(summarizeMuseQuotaSnapshot(museSnapshot(95)).level).toBe('low')
    expect(summarizeMuseQuotaSnapshot(museSnapshot(100)).level).toBe('exhausted')
    expect(summarizeMuseQuotaSnapshot(museSnapshot(79)).level).toBe('ok')
  })

  it('treats UNLIMITED plans as ok without inventing a metered percentage', () => {
    const snap = museSnapshot(0)
    snap.subscription!.usage.state = 'UNLIMITED'
    const summary = summarizeMuseAccountQuota(account('m1'), snap)
    expect(summary.status).toBe('ok')
    expect(summary.remainingText).toBe('Unlimited')
    expect(summary.remainingRatio).toBeUndefined()
    expect(summarizeMuseQuotaSnapshot(snap).unlimited).toBe(true)
  })

  it('keeps UNKNOWN usage and missing snapshots as unknown, but flags HTTP 429 as exhausted', () => {
    expect(summarizeMuseAccountQuota(account('m1'), null).status).toBe('unknown')

    const unknownSnap = museSnapshot(0)
    unknownSnap.subscription!.usage.state = 'UNKNOWN'
    expect(summarizeMuseAccountQuota(account('m1'), unknownSnap).status).toBe('unknown')

    const insufficient = museSnapshot(40)
    insufficient.subscription!.usage.quotaStatus = 'SUFFICIENT'
    expect(summarizeMuseQuotaSnapshot(insufficient).level).toBe('ok')
    insufficient.subscription!.usage.quotaStatus = 'INSUFFICIENT'
    expect(summarizeMuseQuotaSnapshot(insufficient).level).toBe('exhausted')

    const rateLimited: MuseQuotaSnapshot = {
      fetchedAt: 1,
      stale: false,
      success: false,
      subscription: null,
      error: 'Muse rate limit reached (HTTP 429)',
      errorCode: 'http',
      errorStatus: 429
    }
    const limited = summarizeMuseAccountQuota(account('m1'), rateLimited)
    expect(limited.status).toBe('exhausted')
    expect(limited.remainingText).toBe('Rate limited')
  })

  it('marks stale cached snapshots explicitly (and keeps approximate for derived values)', () => {
    const summary = summarizeMuseAccountQuota(account('m1'), museSnapshot(50, { stale: true }))
    expect(summary).toMatchObject({ status: 'ok', remainingRatio: 0.5, approximate: true, stale: true })
  })

  it('classifies 99.6% used as low with remaining quota instead of rounding to exhausted', () => {
    const summary = summarizeMuseAccountQuota(account('m1'), museSnapshot(99.6))
    expect(summary.status).toBe('low')
    expect(summary.remainingRatio).toBe(0.004)
    const en = (text: string, vars?: Record<string, string | number>) => translate('en', text, vars)
    expect(formatQuotaRemainingLabel(summary, en)).toBe('0% left')
    expect(formatQuotaShortText(summary, en)).toBe('0%')
  })

  it('keeps a tiny positive remaining fraction low with a non-exhausted label', () => {
    const summary = summarizeMuseAccountQuota(account('m1'), museSnapshot(99.9999))
    expect(summary.status).toBe('low')
    expect(summary.remainingRatio).toBe(0)
    const en = (text: string, vars?: Record<string, string | number>) => translate('en', text, vars)
    expect(formatQuotaRemainingLabel(summary, en)).toBe('0% left')
    expect(formatQuotaShortText(summary, en)).toBe('0%')
    expect(formatQuotaFleetSummary([summary], 1_800_000_000_000, en)).toBe(
      '0/1 accounts healthy · Account m1 0% left'
    )
  })
})

describe('summarizeAntigravityAccountQuota', () => {
  const models: AntigravityQuotaData = {
    selectedModelEnum: 2,
    models: [
      { modelEnum: 1, displayName: 'Gemini Flash', isDefault: false, remainingFraction: 0.9, resetTimeMs: 1_800_000_000_000 },
      { modelEnum: 2, displayName: 'Claude Sonnet', isDefault: true, remainingFraction: 0.15, resetTimeMs: 1_800_003_600_000 },
      { modelEnum: 3, displayName: 'GPT-OSS', isDefault: false, remainingFraction: 0.65 }
    ]
  }

  it('uses the selected model quota and reset time when available', () => {
    const summary = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), models)
    expect(summary).toEqual({
      accountId: 'agy',
      platformId: 'antigravity',
      label: 'Account agy',
      remainingRatio: 0.15,
      remainingText: '15%',
      resetAt: 1_800_003_600_000,
      status: 'low',
      detail: 'Claude Sonnet'
    })
  })

  it('falls back to the default model when no explicit selection exists, and never guesses when selected model has no fraction', () => {
    const byDefault = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), {
      models: models.models
    })
    expect(byDefault).toMatchObject({ status: 'low', remainingRatio: 0.15, detail: 'Claude Sonnet' })

    const unknownSelected = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), {
      selectedModelEnum: 2,
      models: [
        models.models[0]!,
        { modelEnum: 2, displayName: 'Claude Sonnet', isDefault: true }
      ]
    })
    expect(unknownSelected.status).toBe('unknown')
    expect(unknownSelected.remainingRatio).toBeUndefined()
  })

  it('falls back to the best known model as approximate only when no selected or default model exists', () => {
    const fallback = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), {
      models: models.models.map((m) => ({ ...m, isDefault: false }))
    })
    expect(fallback).toMatchObject({ remainingRatio: 0.9, status: 'ok', detail: 'Gemini Flash', approximate: true })

    const empty = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), { models: [] })
    expect(empty.status).toBe('unknown')
  })

  it('clamps out-of-range fractions and classifies zero remaining as exhausted', () => {
    const zero = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), {
      models: [{ modelEnum: 1, displayName: 'Pro', isDefault: true, remainingFraction: 0 }]
    })
    expect(zero).toMatchObject({ remainingRatio: 0, remainingText: '0%', status: 'exhausted' })

    const over = summarizeAntigravityAccountQuota(account('agy', 'antigravity'), {
      models: [{ modelEnum: 1, displayName: 'Pro', isDefault: true, remainingFraction: 1.4 }]
    })
    expect(over).toMatchObject({ remainingRatio: 1, remainingText: '100%', status: 'ok' })
  })
})

describe('summarizeDotAccountQuota', () => {
  it('uses the tighter of the 5-hour and weekly windows and converts reset seconds to milliseconds', () => {
    const summary = summarizeDotAccountQuota(account('dot', 'dot'), {
      rateLimits: {
        planType: 'pro',
        primary: { usedPercent: 30, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 92, resetsAt: 1_800_500_000 }
      }
    })
    expect(summary).toEqual({
      accountId: 'dot',
      platformId: 'dot',
      label: 'Account dot',
      remainingRatio: 0.08,
      remainingText: '8%',
      resetAt: 1_800_500_000_000,
      status: 'low',
      detail: 'pro'
    })
  })

  it('marks an exhausted secondary window as exhausted even if primary has headroom', () => {
    const summary = summarizeDotAccountQuota(account('dot', 'dot'), {
      primaryUsedPct: 10,
      secondaryUsedPct: 100
    })
    expect(summary.status).toBe('exhausted')
    expect(summary.remainingRatio).toBe(0)
  })

  it('classifies 99.6% used as low (before rounding) and keeps a single row per account across both windows', () => {
    const summary = summarizeDotAccountQuota(account('dot', 'dot'), {
      primaryUsedPct: 99.6,
      secondaryUsedPct: 40
    })
    expect(summary.status).toBe('low')
    expect(summary.remainingRatio).toBe(0.004)

    const overview = collectQuotaOverview([account('dot', 'dot', { label: 'Dot Main' })], {
      dot: {
        dot: {
          primaryUsedPct: 30,
          primaryResetsAt: 1_800_003_600,
          secondaryUsedPct: 92,
          secondaryResetsAt: 1_800_500_000
        }
      }
    })
    expect(overview).toHaveLength(1)
    expect(overview[0]).toMatchObject({
      accountId: 'dot',
      status: 'low',
      remainingRatio: 0.08,
      resetAt: 1_800_500_000_000
    })
  })
})

describe('isQuotaExhaustedError & quotaStatusFromRemaining', () => {
  it('recognizes rate-limit and quota errors without flagging unrelated network failures', () => {
    expect(isQuotaExhaustedError('HTTP 429 Too Many Requests')).toBe(true)
    expect(isQuotaExhaustedError('Gemini rate_limit exceeded, retry later')).toBe(true)
    expect(isQuotaExhaustedError('RESOURCE_EXHAUSTED: quota exceeded')).toBe(true)
    expect(isQuotaExhaustedError('Insufficient credits on plan')).toBe(true)
    expect(isQuotaExhaustedError('HTTP 503 Service Unavailable')).toBe(false)
    expect(isQuotaExhaustedError('WebSocket disconnected')).toBe(false)
    expect(isQuotaExhaustedError(undefined)).toBe(false)

    expect(quotaStatusFromRemaining(0)).toBe('exhausted')
    expect(quotaStatusFromRemaining(0.2)).toBe('low')
    expect(quotaStatusFromRemaining(0.21)).toBe('ok')
  })
})

describe('collectQuotaOverview', () => {
  it('aggregates supported platforms, skips unsupported platforms instead of guessing, and sorts by urgency', () => {
    const accounts: Record<string, BotAccount> = {
      museOk: account('museOk', 'meta-muse', { label: 'Muse Work' }),
      museLow: account('museLow', 'meta-muse', { label: 'Muse Personal' }),
      agyOut: account('agyOut', 'antigravity', { label: 'AGY Main' }),
      grok: account('grok', 'grok'),
      agyErr: account('agyErr', 'antigravity', { status: 'error', statusDetail: 'HTTP 429 rate limit' })
    }
    const overview = collectQuotaOverview(accounts, {
      muse: {
        museOk: museSnapshot(25),
        museLow: museSnapshot(88)
      },
      antigravity: {
        agyOut: { models: [{ modelEnum: 1, displayName: 'Pro', isDefault: true, remainingFraction: 0 }] }
      }
    })
    expect(overview.map((q) => [q.accountId, q.status])).toEqual([
      ['agyOut', 'exhausted'],
      ['agyErr', 'exhausted'],
      ['museLow', 'low'],
      ['museOk', 'ok']
    ])
    expect(overview.some((q) => q.platformId === 'grok')).toBe(false)
  })
})

describe('suggestAccount', () => {
  const accounts = [
    account('m-exhausted', 'meta-muse', { label: 'Exhausted' }),
    account('m-low', 'meta-muse', { label: 'Low' }),
    account('m-best', 'meta-muse', { label: 'Best' }),
    account('m-unknown', 'meta-muse', { label: 'Unknown' }),
    account('m-offline', 'meta-muse', { label: 'Offline', status: 'offline' }),
    account('m-error', 'meta-muse', { label: 'Errored', status: 'error' }),
    account('m-pending', 'meta-muse', { label: 'Pending', status: 'online', pending: true }),
    account('agy-full', 'antigravity', { label: 'AGY Full' })
  ]
  const quotas: AccountQuotaSummary[] = [
    { accountId: 'm-exhausted', platformId: 'meta-muse', label: 'Exhausted', remainingRatio: 0, status: 'exhausted' },
    { accountId: 'm-low', platformId: 'meta-muse', label: 'Low', remainingRatio: 0.15, status: 'low' },
    { accountId: 'm-best', platformId: 'meta-muse', label: 'Best', remainingRatio: 0.8, status: 'ok' },
    { accountId: 'm-unknown', platformId: 'meta-muse', label: 'Unknown', status: 'unknown' },
    { accountId: 'm-offline', platformId: 'meta-muse', label: 'Offline', remainingRatio: 1, status: 'ok' },
    { accountId: 'm-error', platformId: 'meta-muse', label: 'Errored', remainingRatio: 1, status: 'ok' },
    { accountId: 'm-pending', platformId: 'meta-muse', label: 'Pending', remainingRatio: 1, status: 'ok' },
    { accountId: 'agy-full', platformId: 'antigravity', label: 'AGY Full', remainingRatio: 1, status: 'ok' }
  ]

  it('recommends the same-platform account with the highest known remaining quota', () => {
    expect(suggestAccount(accounts, quotas, 'm-exhausted')?.accountId).toBe('m-best')
    expect(suggestAccount(accounts, quotas, 'm-low')?.accountId).toBe('m-best')
  })

  it('prefers staying on the current account when it already has healthy quota', () => {
    expect(suggestAccount(accounts, quotas, 'm-best')?.accountId).toBe('m-best')
    const nearlyTied: AccountQuotaSummary[] = quotas.map((q) =>
      q.accountId === 'm-best' ? { ...q, remainingRatio: 0.82 } : q
    )
    expect(suggestAccount(accounts, nearlyTied, 'm-best')?.accountId).toBe('m-best')
  })

  it('never guesses when quota data is unknown, missing, exhausted, offline, or errored', () => {
    expect(
      suggestAccount(
        [account('a1'), account('a2')],
        [
          { accountId: 'a1', platformId: 'meta-muse', label: 'A1', remainingRatio: 0, status: 'exhausted' },
          { accountId: 'a2', platformId: 'meta-muse', label: 'A2', status: 'unknown' }
        ],
        'a1'
      )
    ).toBeNull()

    expect(
      suggestAccount(
        [account('a1'), account('a2', 'meta-muse', { status: 'error' })],
        [
          { accountId: 'a1', platformId: 'meta-muse', label: 'A1', remainingRatio: 0, status: 'exhausted' },
          { accountId: 'a2', platformId: 'meta-muse', label: 'A2', remainingRatio: 0.9, status: 'ok' }
        ],
        'a1'
      )
    ).toBeNull()

    expect(suggestAccount(accounts, quotas, 'does-not-exist')).toBeNull()
    expect(suggestAccount([account('solo')], [], 'solo')).toBeNull()
  })

  it('ignores higher-quota accounts on a different platform when a current account is set', () => {
    const onlyOtherPlatform = [
      account('m1', 'meta-muse'),
      account('agy1', 'antigravity')
    ]
    const crossQuotas: AccountQuotaSummary[] = [
      { accountId: 'm1', platformId: 'meta-muse', label: 'M1', remainingRatio: 0, status: 'exhausted' },
      { accountId: 'agy1', platformId: 'antigravity', label: 'AGY1', remainingRatio: 1, status: 'ok' }
    ]
    expect(suggestAccount(onlyOtherPlatform, crossQuotas, 'm1')).toBeNull()
    expect(suggestAccount(onlyOtherPlatform, crossQuotas, null)?.accountId).toBe('agy1')
  })
})


describe('staleness, ranking, timestamps, and fleet summary', () => {
  const tEn = (text: string, vars?: Record<string, string | number>) => translate('en', text, vars)
  const tZh = (text: string, vars?: Record<string, string | number>) => translate('zh', text, vars)
  const NOW = 1_800_000_000_000
  const summary = (overrides: Partial<AccountQuotaSummary> & Pick<AccountQuotaSummary, 'accountId' | 'label'>): AccountQuotaSummary => ({
    platformId: 'meta-muse',
    status: 'ok',
    remainingRatio: 0.8,
    ...overrides
  })

  it('surfaces explicit staleness from Muse snapshots and from store-supplied stale overrides', () => {
    const staleMuse = summarizeMuseAccountQuota(account('m1'), museSnapshot(50, { stale: true }))
    expect(staleMuse.stale).toBe(true)

    const overview = collectQuotaOverview(
      [account('agy', 'antigravity', { label: 'AGY' })],
      {
        antigravity: {
          agy: { models: [{ modelEnum: 1, displayName: 'Pro', isDefault: true, remainingFraction: 0.5 }] }
        },
        stale: { agy: true }
      }
    )
    expect(overview[0]?.stale).toBe(true)
    expect(isQuotaHealthy(overview[0]!)).toBe(false)
  })

  it('uses an explicit rank map: urgency first, stale before fresh at equal status', () => {
    const rows: AccountQuotaSummary[] = [
      summary({ accountId: 'fresh-ok', label: 'Fresh', status: 'ok', stale: false }),
      summary({ accountId: 'stale-ok', label: 'Stale', status: 'ok', stale: true }),
      summary({ accountId: 'unknown', label: 'Unknown', status: 'unknown', remainingRatio: undefined }),
      summary({ accountId: 'low', label: 'Low', status: 'low', remainingRatio: 0.1 }),
      summary({ accountId: 'exhausted', label: 'Exhausted', status: 'exhausted', remainingRatio: 0 })
    ]
    expect([...rows].sort(compareQuotaSummaries).map((row) => row.accountId)).toEqual([
      'exhausted',
      'low',
      'stale-ok',
      'fresh-ok',
      'unknown'
    ])
  })

  it('normalizes Unix seconds and milliseconds and rejects unbounded/invalid reset timestamps', () => {
    const seconds = 1_800_000_000
    expect(normalizeResetEpochMs(seconds)).toBe(1_800_000_000_000)
    expect(normalizeResetEpochMs(1_800_000_000_000)).toBe(1_800_000_000_000)
    expect(normalizeResetEpochMs(Number.NaN)).toBeUndefined()
    expect(normalizeResetEpochMs(-1)).toBeUndefined()
    expect(normalizeResetEpochMs(1e30)).toBeUndefined()

    // Accepting seconds directly keeps formatQuotaResetLabel/countdown safe.
    expect(formatQuotaResetLabel(seconds, seconds * 1000 - 3_600_000, 'en', tEn)).toBeTruthy()
    expect(formatQuotaResetCountdown(seconds + 42 * 60, NOW, tEn)).toBe('42m')
    expect(formatQuotaResetCountdown(1e30, NOW, tEn)).toBeUndefined()
    expect(formatQuotaResetCountdown(NOW - 1, NOW, tEn)).toBeUndefined()
  })

  it('builds a localized one-line fleet summary matching "3/5 accounts healthy · Muse #2 resets in 42m"', () => {
    const quotas: AccountQuotaSummary[] = [
      summary({ accountId: 'a', label: 'A' }),
      summary({ accountId: 'b', label: 'B' }),
      summary({ accountId: 'c', label: 'C', status: 'ok', remainingRatio: 0.9 }),
      summary({
        accountId: 'd',
        label: 'Muse #2',
        status: 'low',
        remainingRatio: 0.05,
        resetAt: NOW + 42 * 60_000
      }),
      summary({ accountId: 'e', label: 'Other', status: 'low', remainingRatio: 0.25 })
    ]
    expect(formatQuotaFleetSummary(quotas, NOW, tEn)).toBe(
      '3/5 accounts healthy · Muse #2 resets in 42m'
    )
    // Same reset expressed in Unix seconds also formats cleanly.
    const secondsQuota = [
      ...quotas.slice(0, 4),
      summary({ accountId: 'e', label: 'Other', status: 'low', remainingRatio: 0.25, resetAt: (NOW + 42 * 60_000) / 1000 })
    ]
    expect(formatQuotaFleetSummary(secondsQuota, NOW, tEn)).toContain('Muse #2 resets in 42m')
  })

  it('keeps fleet summary localized in all six locales and counts unlimited as healthy', () => {
    const quotas: AccountQuotaSummary[] = [
      summary({ accountId: 'm', label: 'Muse', status: 'ok', unlimited: true, remainingRatio: undefined, remainingText: 'Unlimited' }),
      summary({ accountId: 'low', label: 'Low', status: 'low', remainingRatio: 0.1, resetAt: NOW + 2 * 3_600_000 + 5 * 60_000 })
    ]
    expect(isQuotaHealthy(quotas[0]!)).toBe(true)
    for (const locale of ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const) {
      const t = (text: string, vars?: Record<string, string | number>) => translate(locale, text, vars)
      const line = formatQuotaFleetSummary(quotas, NOW, t)
      expect(line, locale).toContain('1/2')
      expect(line, locale).toContain('Low')
      if (locale === 'en') expect(line).toBe('1/2 accounts healthy · Low resets in 2h 5m')
      if (locale === 'zh') expect(line).toBe('1/2 个账号健康 · Low 将在 2 小时 5 分 后重置')
      if (locale === 'ja') expect(line).toContain('2時間5分')
      if (locale === 'es') expect(line).toContain('2 h 5 min')
      if (locale === 'ko') expect(line).toContain('2시간 5분')
      if (locale === 'ca') expect(line).toContain('2 h 5 min')
    }
    expect(formatQuotaFleetSummary(quotas, NOW, tZh)).not.toContain('accounts healthy')
  })

  it('does not duplicate the remaining word in localized fleet summaries without a reset time', () => {
    const quotas: AccountQuotaSummary[] = [
      summary({ accountId: 'ok', label: 'Muse', status: 'ok', remainingRatio: 0.9 }),
      summary({ accountId: 'low', label: 'Low', status: 'low', remainingRatio: 0.15 })
    ]
    const expected: Record<'en' | 'zh' | 'ja' | 'es' | 'ko' | 'ca', string> = {
      en: '1/2 accounts healthy · Low 15% left',
      zh: '1/2 个账号健康 · Low 剩余 15%',
      ja: '1/2 アカウントが正常 · Low 残り 15%',
      es: '1/2 cuentas saludables · Low 15% restante',
      ko: '1/2개 계정 정상 · Low 15% 남음',
      ca: '1/2 comptes saludables · Low 15% restant'
    }
    for (const [locale, line] of Object.entries(expected) as Array<[keyof typeof expected, string]>) {
      const t = (text: string, vars?: Record<string, string | number>) => translate(locale, text, vars)
      expect(formatQuotaFleetSummary(quotas, NOW, t), locale).toBe(line)
    }
    const zh = (text: string, vars?: Record<string, string | number>) => translate('zh', text, vars)
    const ja = (text: string, vars?: Record<string, string | number>) => translate('ja', text, vars)
    const ko = (text: string, vars?: Record<string, string | number>) => translate('ko', text, vars)
    expect(formatQuotaFleetSummary(quotas, NOW, zh)).not.toContain('剩余 剩余')
    expect(formatQuotaFleetSummary(quotas, NOW, ja)).not.toContain('残り 残り')
    expect(formatQuotaFleetSummary(quotas, NOW, ko)).not.toContain('남음 남음')
  })

  it('shows staleness and unknown details in the fleet summary, and handles empty input', () => {
    expect(formatQuotaFleetSummary([], NOW, tEn)).toBe('')
    const stale = summary({ accountId: 's', label: 'Work', status: 'ok', stale: true })
    expect(formatQuotaFleetSummary([stale], NOW, tEn)).toBe('0/1 accounts healthy · Work Last known')
    const unknown = summary({ accountId: 'u', label: 'Secret', status: 'unknown', remainingRatio: undefined })
    expect(formatQuotaFleetSummary([unknown], NOW, tEn)).toBe('0/1 accounts healthy · Secret Unknown')
    const expired = summary({
      accountId: 'x',
      label: 'Old',
      status: 'exhausted',
      remainingRatio: 0,
      resetAt: NOW - 1_000
    })
    expect(formatQuotaFleetSummary([expired], NOW, tEn)).toBe('0/1 accounts healthy · Old Exhausted')
  })
})
