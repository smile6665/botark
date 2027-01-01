import { afterEach, describe, expect, it } from 'vitest'
import { getPlatform } from '@adapters/platforms'
import { FO_ERROR_KEYS } from '@shared/fo'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { PLATFORM_SETTINGS_ENTRIES } from '@/components/settings/settingsTabs'
import { desktopNotice } from '@/lib/desktopCopy'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import { supportsCollabRooms } from '@/rooms/model'
import { usePrefsStore, type Locale } from '@/store/prefsStore'

const FO_UI_KEYS = [
  'Add Fo bot',
  'Connect Fo',
  'Connect Fo in the desktop app.',
  'Could not connect Fo. Check the API key.',
  'Fo via its official MCP server',
  'No Fo bot connected yet.',
  'Replace API key',
  'Wajo API key',
  'Fo by Wajo · calls, email and errands via the official MCP server',
  'Fo by Wajo · MCP',
  'Paste your Wajo API key (wak_…, OG Fo plan or higher). It is verified in the main process and stored encrypted. Fo approvals for calls, email and purchases stay in Wajo.',
  'Fo connects through its official MCP server (mcp.api.wajo.ai/fo). The API key is stored encrypted in the local vault.',
  'Remove key',
  'Remove the saved Fo API key? The bot stays in your sidebar; reconnect with a new key anytime.',
  'Disconnected from Fo. Your API key is kept; reconnect anytime.',
  'Removed the saved Fo API key.',
  ...FO_ERROR_KEYS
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
const MOJIBAKE_RE = /\uFFFD|Ã[\u0080-\u00BF]|â€|ï¿½/

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('Fo i18n parity and error localization', () => {
  const originalLocale = usePrefsStore.getState().locale

  afterEach(() => {
    usePrefsStore.setState({ locale: originalLocale })
  })

  it('translates every Fo UI and error key in all five non-English locales without mojibake', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of FO_UI_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${locale} not NFC-normalized for ${key}`).toBe(value)
        expect(MOJIBAKE_RE.test(value!), `${locale} mojibake in ${key}`).toBe(false)
        expect(hasLoneSurrogate(value!), `${locale} lone surrogate in ${key}`).toBe(false)
        if (/\bFo\b/.test(key)) expect(value, `${locale} dropped Fo brand in ${key}`).toContain('Fo')
      }
    }
  })

  it('keeps Korean Fo copy in precomposed Hangul 해요체 and Japanese free of Hangul/half-width kana', () => {
    for (const key of FO_UI_KEYS) {
      const ko = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul: ${ko}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han: ${ko}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana: ${ko}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(ko), `ko contains isolated jamo: ${ko}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses 합쇼체: ${ko}`).toBe(false)
      const ja = JA[key]!
      expect(KANA_RE.test(ja), `ja lacks kana: ${ja}`).toBe(true)
      expect(HANGUL_SYLLABLE_RE.test(ja), `ja contains Hangul: ${ja}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(ja), `ja contains half-width kana: ${ja}`).toBe(false)
    }
  })

  it('routes Fo app errors through desktopNotice in zh, ko, ja, es, and ca (M8)', () => {
    for (const [locale, dict] of DICTIONARIES) {
      usePrefsStore.setState({ locale })
      for (const key of FO_ERROR_KEYS) {
        expect(desktopNotice(key), `${locale} ${key}`).toBe(dict[key])
        expect(
          desktopNotice(`Error invoking remote method 'bothub:fo:ask': Error: ${key}`),
          `${locale} IPC-wrapped ${key}`
        ).toBe(dict[key])
      }
    }
    usePrefsStore.setState({ locale: 'zh' })
    expect(desktopNotice('Fo rejected the API key (check the Wajo key and OG Fo plan)')).toBe(
      'Fo 拒绝了该 API Key（请检查 Wajo 密钥与 OG Fo 套餐）'
    )
    usePrefsStore.setState({ locale: 'ko' })
    expect(desktopNotice('Fo is rate limiting requests. Try again shortly.')).toBe(
      'Fo가 요청을 제한하고 있어요. 잠시 후 다시 시도하세요.'
    )
    usePrefsStore.setState({ locale: 'ja' })
    expect(desktopNotice('Fo could not complete the task')).toBe('Fo はタスクを完了できませんでした')
  })

  it('localizes Fo errors wrapped in the accepted-then-failed notice and leaves provider text alone (M8)', () => {
    usePrefsStore.setState({ locale: 'ja' })
    const wrapped = desktopNotice('已送达，但等待回复时出错；重发前先确认对方是否已回复（Fo account not configured）')
    expect(wrapped).toContain(JA['Fo account not configured'])
    expect(wrapped).not.toContain('Fo account not configured')
    expect(desktopNotice('No openings on Tuesday')).toBe('No openings on Tuesday')
    usePrefsStore.setState({ locale: 'en' })
    expect(desktopNotice('Fo account not configured')).toBe('Fo account not configured')
  })

  it('translates the Bot Connections Fo description in all 6 locales (M8)', () => {
    const entry = PLATFORM_SETTINGS_ENTRIES.find((item) => item.id === 'fo')
    expect(entry?.desc).toBe('Fo by Wajo · MCP')
    for (const locale of ['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const) {
      expect(translate(locale, entry!.desc)).toBe(
        locale === 'en' ? 'Fo by Wajo · MCP' : DICTIONARIES.find(([id]) => id === locale)![1]['Fo by Wajo · MCP']
      )
    }
    expect(getPlatform('fo').description).toBe('Fo by Wajo · calls, email and errands via the official MCP server')
  })

  it('offers New conversation for Fo in ChatHeader while keeping Fo 1:1 only (M6)', () => {
    expect(getPlatformInspector('fo').supportsQuickNewConversation).toBe(true)
    expect(supportsCollabRooms('fo')).toBe(false)
  })
})
