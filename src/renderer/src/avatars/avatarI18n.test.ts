import { describe, expect, it } from 'vitest'
import { STATES } from '@meowsora/bloub-core'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { SCOPED_EN, translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import type { Locale } from '@/store/prefsStore'
import { avatarStateCopyKey } from './avatarState'

const AVATAR_KEYS = [
  'Animated agent avatars',
  'Show Bloub avatars that react to agent activity. Turn off to use static platform icons.',
  SCOPED_EN['avatar.label']!,
  ...STATES.map((state) => avatarStateCopyKey(state.id))
] as const

const DICTIONARIES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/
const HAN_RE = /\p{Script=Han}/u
const placeholders = (text: string): string[] => (text.match(/\{[^{}]+\}/g) ?? []).sort()

describe('agent avatar i18n', () => {
  it('translates every avatar string in all five non-English locales with matching placeholders', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of AVATAR_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(placeholders(value!), `${locale} placeholders for ${key}`).toEqual(placeholders(key))
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
      }
    }
  })

  it('uses real Hangul syllables without Han or kana for every Korean string', () => {
    for (const key of AVATAR_KEYS) {
      const value = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(value), `ko lacks Hangul syllables: ${value}`).toBe(true)
      expect(HAN_RE.test(value), `ko contains Han: ${value}`).toBe(false)
      expect(KANA_RE.test(value), `ko contains kana: ${value}`).toBe(false)
    }
  })

  it('uses kana or established shinjitai state labels in Japanese and keeps the Bloub brand verbatim', () => {
    // Short state labels written purely in standard Japanese kanji (matching `liveRunsOverview.phase.queued` = 待機中).
    const kanjiOnlyLabels = new Set(['待機中', '思考中', '作業中', '発言中', '一時停止中'])
    for (const key of AVATAR_KEYS) {
      const value = JA[key]!
      if (!kanjiOnlyLabels.has(value)) {
        expect(KANA_RE.test(value), `ja lacks kana: ${value}`).toBe(true)
      }
      if (key.includes('Bloub')) expect(value).toContain('Bloub')
    }
  })

  it('interpolates the non-decorative aria-label in all six locales', () => {
    const locales: Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
    for (const locale of locales) {
      const state = translate(locale, 'avatar.state.think')
      const label = translate(locale, 'avatar.label', { name: 'Muse', state })
      expect(label).toContain('Muse')
      expect(label).toContain(state)
      expect(label).not.toContain('{name}')
      expect(label).not.toContain('{state}')
    }
    expect(translate('en', 'avatar.label', { name: 'Muse', state: 'thinking' })).toBe('Muse avatar, thinking')
  })
})
