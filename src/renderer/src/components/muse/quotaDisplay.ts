import type { MuseQuotaErrorCode, MuseQuotaSnapshot } from '@shared/ipc'
import { desktopCopy } from '@/lib/desktopCopy'

export interface QuotaViewState {
  accountId: string
  snap: MuseQuotaSnapshot | null
  error?: string
}

/** Never expose a previous account's quota or error while rendering a newly selected account. */
export function resolveQuotaView(view: QuotaViewState, accountId: string): { snap: MuseQuotaSnapshot | null; error?: string } {
  return view.accountId === accountId ? { snap: view.snap, error: view.error } : { snap: null, error: undefined }
}

/** Monotonic request gate so late IPC responses from an older refresh or previous account are ignored. */
export function createQuotaRequestGate() {
  let current = 0
  return {
    begin(): number {
      return ++current
    },
    invalidate(): void {
      current++
    },
    isCurrent(token: number): boolean {
      return token === current
    }
  }
}

const IPC_PREFIX_RE = /^Error invoking remote method ['"][^'"]+['"]:\s*(?:\w*Error:\s*)?/i

export function sanitizeQuotaErrorMessage(raw: string): string {
  return raw
    .replace(IPC_PREFIX_RE, '')
    .replace(/\b(hatch_sess|hatch_gw|hatch_vml|ecto_[a-z0-9_]+|authorization|cookie)=?[^;\s]*/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
}

export function inferMuseQuotaErrorCode(message: string): MuseQuotaErrorCode {
  const cleaned = sanitizeQuotaErrorMessage(message)
  if (/not signed in|sign in to muse\.ai first|hatchAdmissionInvalidated/i.test(cleaned)) return 'signed_out'
  if (/fetchSubscriptionAction unavailable|action[\s_-]?not[\s_-]?found/i.test(cleaned)) return 'action_not_found'
  if (/security check|challenge|forbidden/i.test(cleaned)) return 'challenge'
  if (/timed?\s*out|timeout/i.test(cleaned)) return 'timeout'
  if (/no subscription JSON|empty subscription/i.test(cleaned)) return 'parse'
  if (/connection updated|session is unavailable|proxy updated|disposed|interactive login started/i.test(cleaned)) return 'aborted'
  return 'http'
}

function extractHttpStatus(message: string): number | undefined {
  const match = /\b(?:HTTP\s+|\()([45]\d{2})\b/i.exec(message)
  return match ? Number(match[1]) : undefined
}

/**
 * Map a quota snapshot error or IPC rejection to a concise, localized, token-free message.
 * Unlike generic sidebar RPC helpers, quota errors must never collapse silently to "unavailable".
 */
export function describeMuseQuotaError(
  input: Pick<MuseQuotaSnapshot, 'error' | 'errorCode' | 'errorStatus'> | unknown
): string | undefined {
  const snapshot = input && typeof input === 'object' && !Array.isArray(input) && !(input instanceof Error)
    ? (input as Pick<MuseQuotaSnapshot, 'error' | 'errorCode' | 'errorStatus'>)
    : undefined
  const raw = snapshot
    ? snapshot.error
    : input instanceof Error
      ? input.message
      : typeof input === 'string'
        ? input
        : input == null
          ? ''
          : String(input)
  if (!raw && !snapshot?.errorCode) return undefined
  const cleaned = sanitizeQuotaErrorMessage(raw ?? '')
  const code = snapshot?.errorCode ?? inferMuseQuotaErrorCode(cleaned)
  const status = snapshot?.errorStatus ?? extractHttpStatus(cleaned)
  const statusSuffix = status ? desktopCopy("（HTTP {0}）", " (HTTP {0})", [status]) : ''

  switch (code) {
    case 'signed_out':
      return desktopCopy("Muse 登录状态已失效，请重新登录后刷新额度", "Muse session expired. Sign in again, then refresh usage.")
    case 'challenge':
      return desktopCopy(
        "Muse 安全验证拦截了额度请求{0}，请在网页会话完成验证后重试",
        "Muse security check blocked the usage request{0}. Complete it in the web session and retry.",
        [statusSuffix]
      )
    case 'action_not_found':
      return desktopCopy(
        "Muse 额度接口已更新，暂未获取到额度数据；可前往 Muse 网页端查看",
        "Muse updated its usage endpoint and usage data couldn't be fetched yet. Check Muse web."
      )
    case 'timeout':
      return desktopCopy("获取 Muse 额度超时，请检查连接后重试", "Fetching Muse usage timed out. Check your connection and retry.")
    case 'parse':
      return desktopCopy(
        "Muse 额度响应格式异常，请稍后重试或前往网页端查看",
        "Muse returned an unexpected usage response. Retry or check Muse web."
      )
    case 'aborted':
      return desktopCopy("Muse 连接正在更新，请稍后重试", "Muse connection is updating. Try again shortly.")
    case 'http':
    default:
      if (status === 429) {
        return desktopCopy("Muse 请求过于频繁（HTTP 429），请稍后再试", "Muse rate limit reached (HTTP 429). Try again shortly.")
      }
      return desktopCopy("获取 Muse 额度失败{0}，请稍后重试", "Couldn't fetch Muse usage{0}. Try again shortly.", [statusSuffix])
  }
}

export const LOW_QUOTA_REMAINING_RATIO = 0.2

export type MuseQuotaLevel = 'ok' | 'low' | 'exhausted' | 'unknown'

export interface MuseQuotaSummary {
  level: MuseQuotaLevel
  /** 0..1 when metered or unlimited; undefined when the provider did not report usage. */
  remainingRatio?: number
  /** Epoch milliseconds; Muse reports `resetsAt` in Unix seconds. */
  resetAt?: number
  tierName?: string
  stale: boolean
  unlimited: boolean
  rateLimited: boolean
}

const MAX_EPOCH_MS = 8_640_000_000_000_000

/** Normalize Unix seconds or milliseconds to epoch milliseconds, rejecting non-positive/invalid values. */
export function normalizeResetEpochMs(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const ms = value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value)
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_EPOCH_MS) return undefined
  return ms
}

const EXHAUSTED_QUOTA_STATUS_RE = /\b(?:exhausted|depleted|insufficient|blocked|over_limit|rate_limited|limited)\b/i

/**
 * Summarize a Muse quota snapshot without inventing precision: `UNKNOWN` usage
 * or a failed fetch stays `unknown` (except an explicit HTTP 429 rate limit).
 */
export function summarizeMuseQuotaSnapshot(snap: MuseQuotaSnapshot | null | undefined): MuseQuotaSummary {
  if (!snap) {
    return { level: 'unknown', stale: false, unlimited: false, rateLimited: false }
  }
  const rateLimited = snap.errorStatus === 429 || /\b429\b/.test(snap.error ?? '')
  const sub = snap.subscription
  if (!sub) {
    return {
      level: rateLimited ? 'exhausted' : 'unknown',
      stale: snap.stale,
      unlimited: false,
      rateLimited
    }
  }
  const usage = sub.usage
  const resetAt = normalizeResetEpochMs(usage.resetsAt)
  const tierName = sub.tier.name.trim() || undefined
  if (usage.state === 'UNLIMITED') {
    return {
      level: 'ok',
      remainingRatio: 1,
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tierName ? { tierName } : {}),
      stale: snap.stale,
      unlimited: true,
      rateLimited: false
    }
  }
  if (usage.state === 'UNKNOWN') {
    return {
      level: rateLimited ? 'exhausted' : 'unknown',
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(tierName ? { tierName } : {}),
      stale: snap.stale,
      unlimited: false,
      rateLimited
    }
  }
  const percentUsed = Math.max(0, Math.min(100, Number.isFinite(usage.percentUsed) ? usage.percentUsed : 0))
  // Classify against the unrounded remaining fraction so 99.6% used stays "low" with quota left,
  // then round only for presentation. (Rounding to 100% used must never manufacture exhausted.)
  const rawRemaining = Math.max(0, Math.min(1, (100 - percentUsed) / 100))
  const remainingRatio = Math.round(rawRemaining * 10_000) / 10_000
  const exhausted =
    rateLimited ||
    percentUsed >= 100 ||
    rawRemaining <= 0 ||
    EXHAUSTED_QUOTA_STATUS_RE.test(usage.quotaStatus)
  return {
    level: exhausted ? 'exhausted' : rawRemaining <= LOW_QUOTA_REMAINING_RATIO ? 'low' : 'ok',
    remainingRatio,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(tierName ? { tierName } : {}),
    stale: snap.stale,
    unlimited: false,
    rateLimited
  }
}
