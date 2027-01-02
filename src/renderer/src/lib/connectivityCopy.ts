import {
  isPlatformConnectivityReason,
  type PlatformConnectivityReason,
  type PlatformConnectivityResult
} from '@shared/platformConnectivity'
import type { TFn } from './i18n'

export const CONNECTIVITY_REASON_KEYS: Record<PlatformConnectivityReason, string> = {
  timeout: 'connectivity.reason.timeout',
  aborted: 'connectivity.reason.aborted',
  dns: 'connectivity.reason.dns',
  tls: 'connectivity.reason.tls',
  proxy_auth: 'connectivity.reason.proxy_auth',
  proxy_refused: 'connectivity.reason.proxy_refused',
  proxy_unreachable: 'connectivity.reason.proxy_unreachable',
  proxy_config: 'connectivity.reason.proxy_config',
  http_error: 'connectivity.reason.http_error',
  redirect_blocked: 'connectivity.reason.redirect_blocked',
  unsupported_platform: 'connectivity.reason.unsupported_platform',
  network: 'connectivity.reason.network'
}

/** Every scoped i18n key used by the connectivity probe UI (for 6-locale parity tests). */
export const CONNECTIVITY_I18N_KEYS: readonly string[] = [
  'connectivity.test',
  'connectivity.testing',
  'connectivity.reachable',
  'connectivity.unreachable',
  'connectivity.rtt',
  'connectivity.egressProxy',
  'connectivity.egressDirect',
  ...Object.values(CONNECTIVITY_REASON_KEYS)
]

/** Localized failure reason for a failed probe; falls back to the redacted detail. */
export function formatConnectivityReason(result: PlatformConnectivityResult, t: TFn): string {
  if (result.reason && isPlatformConnectivityReason(result.reason)) {
    if (result.reason === 'http_error') {
      return t(CONNECTIVITY_REASON_KEYS.http_error, { status: result.statusCode ?? 500 })
    }
    if (result.reason === 'network' && result.detail) return result.detail
    return t(CONNECTIVITY_REASON_KEYS[result.reason])
  }
  return result.detail || t(CONNECTIVITY_REASON_KEYS.network)
}

/** Compact badge text: `{rtt} ms` when reachable, otherwise the short localized reason. */
export function formatConnectivityBadge(result: PlatformConnectivityResult, t: TFn): string {
  if (result.ok) {
    return typeof result.rttMs === 'number' ? t('connectivity.rtt', { rtt: result.rttMs }) : t('connectivity.reachable')
  }
  return t('connectivity.unreachable')
}

/** Full one-line summary: status, RTT, HTTP status class, egress path, and target host. */
export function formatConnectivitySummary(result: PlatformConnectivityResult, t: TFn): string {
  const parts: string[] = []
  if (result.ok) {
    parts.push(t('connectivity.reachable'))
    if (typeof result.rttMs === 'number') parts.push(t('connectivity.rtt', { rtt: result.rttMs }))
    if (result.statusClass) parts.push(`HTTP ${result.statusClass}`)
  } else {
    parts.push(`${t('connectivity.unreachable')}: ${formatConnectivityReason(result, t)}`)
  }
  parts.push(result.egress === 'proxy' ? t('connectivity.egressProxy') : t('connectivity.egressDirect'))
  if (result.targetHost) parts.push(result.targetHost)
  return parts.join(' · ')
}
