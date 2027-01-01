import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import type { Locale } from '@/store/prefsStore'

export const AUTO_UPDATE_CHECK_COPY_KEYS = [
  'Automatically check for updates',
  'Check GitHub Releases shortly after launch and every 4 hours. You can still check manually anytime.',
  'Could not update automatic update checks: {reason}'
] as const

const DICTIONARIES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const HANGUL_JAMO_RE = /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/
const HAN_RE = /\p{Script=Han}/u
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/
const HALFWIDTH_KANA_RE = /[\uFF61-\uFF9F]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/
const JA_SIMPLIFIED_TRAP_RE = /[现后为这请开关门问时间车马买读听电脑网络线页启动过设]/
const placeholders = (text: string): string[] => (text.match(/\{[^{}]+\}/g) ?? []).sort()

describe('GeneralSettingsSection auto-update-check i18n', () => {
  it('translates every key in all five non-English locales with matching placeholders', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of AUTO_UPDATE_CHECK_COPY_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(placeholders(value!), `${locale} placeholders for ${key}`).toEqual(placeholders(key))
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${locale} not NFC-normalized for ${key}`).toBe(value)
      }
    }
  })

  it('keeps Korean copy at the syllable level: precomposed Hangul only, no Han/Kana/jamo, polite 해요체', () => {
    for (const key of AUTO_UPDATE_CHECK_COPY_KEYS) {
      const value = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(value), `ko lacks Hangul syllables: ${value}`).toBe(true)
      expect(HAN_RE.test(value), `ko contains Han: ${value}`).toBe(false)
      expect(KANA_RE.test(value), `ko contains kana: ${value}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(value), `ko contains isolated jamo: ${value}`).toBe(false)
      expect(KO_FORMAL_RE.test(value), `ko uses 합쇼체: ${value}`).toBe(false)
      expect(value.includes('  '), `ko contains double space: ${value}`).toBe(false)
    }
    expect(KO['Automatically check for updates']).toBe('자동으로 업데이트 확인')
  })

  it('keeps Japanese copy free of Simplified-only kanji, Hangul, and half-width kana', () => {
    for (const key of AUTO_UPDATE_CHECK_COPY_KEYS) {
      const value = JA[key]!
      expect(KANA_RE.test(value), `ja lacks kana: ${value}`).toBe(true)
      expect(JA_SIMPLIFIED_TRAP_RE.test(value), `ja contains Simplified-only char: ${value}`).toBe(false)
      expect(HANGUL_SYLLABLE_RE.test(value), `ja contains Hangul: ${value}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(value), `ja contains half-width kana: ${value}`).toBe(false)
    }
    expect(JA['Automatically check for updates']).toBe('アップデートを自動で確認')
  })

  it('interpolates {reason} cleanly across all 6 locales', () => {
    const locales: Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      for (const key of AUTO_UPDATE_CHECK_COPY_KEYS) {
        const rendered = translate(locale, key, { reason: 'disk full' })
        expect(rendered.trim().length, `${locale} ${key}`).toBeGreaterThan(0)
        expect(rendered, `${locale} ${key}`).not.toMatch(/\{[^{}]+\}/)
        if (key.includes('{reason}')) expect(rendered).toContain('disk full')
      }
    }
  })
})
