import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { PLATFORM_CONNECTIVITY_REASONS, type PlatformConnectivityResult } from '@shared/platformConnectivity'
import {
  CONNECTIVITY_I18N_KEYS,
  CONNECTIVITY_REASON_KEYS,
  formatConnectivityBadge,
  formatConnectivityReason,
  formatConnectivitySummary
} from './connectivityCopy'
import { SCOPED_EN, translate, type TFn } from './i18n'
import { ZH } from './i18n.zh'
import type { Locale } from '@/store/prefsStore'

const LOCALES: readonly Locale[] = ['en', 'zh', 'ja', 'ko', 'es', 'ca']
const DICTIONARIES: Record<Exclude<Locale, 'en'>, Record<string, string>> = {
  zh: ZH,
  ja: JA,
  ko: KO,
  es: ES,
  ca: CA
}

const placeholders = (text: string): string[] => (text.match(/\{[^{}]+\}/g) ?? []).sort()

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const tFor = (locale: Locale): TFn => (text, vars) => translate(locale, text, vars)

describe('connectivity copy 6-locale parity', () => {
  it('covers every failure reason in the closed enum', () => {
    expect(Object.keys(CONNECTIVITY_REASON_KEYS).sort()).toEqual([...PLATFORM_CONNECTIVITY_REASONS].sort())
  })

  it('defines every connectivity key in English and all five translation dictionaries', () => {
    for (const key of CONNECTIVITY_I18N_KEYS) {
      const source = SCOPED_EN[key]
      expect(source, `SCOPED_EN ${key}`).toBeTruthy()
      for (const [locale, dict] of Object.entries(DICTIONARIES)) {
        expect(dict[key] ?? dict[source!], `${locale} ${key}`).toBeTruthy()
      }
    }
  })

  it('preserves placeholders and stays NFC-clean with no lone surrogates or U+FFFD in every locale', () => {
    for (const key of CONNECTIVITY_I18N_KEYS) {
      const source = SCOPED_EN[key]!
      for (const locale of LOCALES) {
        const value = translate(locale, key)
        expect(placeholders(value), `${locale} ${key} placeholders`).toEqual(placeholders(source))
        expect(value.normalize('NFC'), `${locale} ${key} NFC`).toBe(value)
        expect(hasLoneSurrogate(value), `${locale} ${key} lone surrogate`).toBe(false)
        expect(value.includes('\uFFFD'), `${locale} ${key} replacement char`).toBe(false)
        if (locale !== 'en' && key !== 'connectivity.rtt') {
          expect(value, `${locale} ${key} untranslated`).not.toBe(source)
        }
      }
    }
  })
})

describe('connectivity copy formatting', () => {
  const base: PlatformConnectivityResult = {
    ok: true,
    platformId: 'grok',
    targetHost: 'api2.cursor.sh',
    egress: 'proxy',
    rttMs: 142,
    statusCode: 404,
    statusClass: '4xx',
    checkedAt: 1_700_000_000_000
  }

  it('formats reachable probes with RTT, HTTP class, egress, and host', () => {
    expect(formatConnectivityBadge(base, tFor('en'))).toBe('142 ms')
    expect(formatConnectivitySummary(base, tFor('en'))).toBe('Reachable · 142 ms · HTTP 4xx · via proxy · api2.cursor.sh')
    expect(formatConnectivitySummary({ ...base, egress: 'direct', statusClass: undefined }, tFor('zh'))).toBe(
      '可达 · 142 ms · 直连 · api2.cursor.sh'
    )
  })

  it('localizes every structured failure reason across all 6 locales', () => {
    for (const reason of PLATFORM_CONNECTIVITY_REASONS) {
      const failed: PlatformConnectivityResult = {
        ok: false,
        platformId: 'grok',
        targetHost: 'api2.cursor.sh',
        egress: 'proxy',
        reason,
        ...(reason === 'http_error' ? { statusCode: 503 } : {}),
        checkedAt: 1_700_000_000_000
      }
      for (const locale of LOCALES) {
        const label = formatConnectivityReason(failed, tFor(locale))
        expect(label.trim().length, `${locale} ${reason}`).toBeGreaterThan(0)
        expect(label, `${locale} ${reason} raw key`).not.toContain('connectivity.reason.')
        expect(label, `${locale} ${reason} placeholder`).not.toContain('{status}')
        expect(formatConnectivityBadge(failed, tFor(locale))).toBe(translate(locale, 'connectivity.unreachable'))
      }
    }
    expect(formatConnectivityReason({ ...base, ok: false, reason: 'http_error', statusCode: 502 }, tFor('en'))).toBe(
      'Endpoint returned HTTP 502'
    )
    expect(formatConnectivityReason({ ...base, ok: false, reason: 'timeout' }, tFor('ja'))).toBe(
      '接続がタイムアウトしました'
    )
  })

  it('formats a direct-egress manual-redirect 3xx result as a localized reachable summary', () => {
    const directRedirect: PlatformConnectivityResult = {
      ok: true,
      platformId: 'meta-muse',
      targetHost: 'muse.ai',
      egress: 'direct',
      rttMs: 48,
      statusClass: '3xx',
      checkedAt: 1_700_000_000_000
    }
    expect(formatConnectivitySummary(directRedirect, tFor('en'))).toBe('Reachable · 48 ms · HTTP 3xx · direct · muse.ai')
    expect(formatConnectivityBadge(directRedirect, tFor('en'))).toBe('48 ms')
    for (const locale of LOCALES) {
      const summary = formatConnectivitySummary(directRedirect, tFor(locale))
      expect(summary, `${locale} reachable`).toContain(translate(locale, 'connectivity.reachable'))
      expect(summary, `${locale} rtt`).toContain('48 ms')
      expect(summary, `${locale} statusClass`).toContain('HTTP 3xx')
      expect(summary, `${locale} no raw electron error`).not.toContain('Redirect was cancelled')
    }
  })

  it('shows the already-redacted detail for generic network errors', () => {
    const failed: PlatformConnectivityResult = {
      ok: false,
      platformId: 'hark',
      targetHost: 'app.hark.com',
      egress: 'direct',
      reason: 'network',
      detail: 'connect ECONNREFUSED 203.0.113.5:443',
      checkedAt: 1_700_000_000_000
    }
    expect(formatConnectivitySummary(failed, tFor('en'))).toBe(
      'Unreachable: connect ECONNREFUSED 203.0.113.5:443 · direct · app.hark.com'
    )
  })
})
