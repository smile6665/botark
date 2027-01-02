import { afterEach, describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { WORKSPACE_APPROVAL_STRINGS, WORKSPACE_APPROVAL_ZH } from '@shared/workspaceApprovalCopy'
import { desktopNotice, desktopPair } from '@/lib/desktopCopy'
import { desktopNotices } from '@/lib/desktopNotices'
import { usePrefsStore, type Locale } from '@/store/prefsStore'

const HAN_RE = /\p{Script=Han}/u
const KANA_RE = /[\u3040-\u30ff]/
const HANGUL_RE = /[\uac00-\ud7af]/
const FORMAL_KO_RE = /습니다|합니다|십시오|하시오/
const SIMPLIFIED_ONLY_IN_ZH = /[读写设规则记许请这为个时间开关门类该书对发现过还将从与话销]/
// Korean "folder" is 폴(U+D3F4) + 더(U+B354); U+D3F4 U+D130 is a typo.
const KO_FOLDER = '\uD3F4\uB354'
const KO_FOLDER_TYPO = '\uD3F4\uD130'

/** Main-process validation notices for workspace approval rules (zh -> en). */
const RULE_VALIDATION_NOTICES: ReadonlyArray<readonly [string, string]> = [
  ['请选择工作区内的目录', 'Choose a folder inside the workspace'],
  ['目录路径包含无效字符', 'Folder path contains an invalid character'],
  ['请选择相对于工作区的目录', 'Choose a folder relative to the workspace'],
  ['目录必须位于工作区内', 'Folder must stay inside the workspace'],
  ['请至少选择一种操作', 'Select at least one operation'],
  ['未知的规则生效时长', 'Unknown rule duration'],
  ['工作区目录已不可用', 'Workspace folder is no longer available'],
  ['请选择工作区内已存在的目录', 'Choose an existing folder inside the workspace'],
  ['请选择目录而不是文件', 'Choose a folder, not a file'],
  ['自动审批规则仅适用于本地协作群', 'Auto-approval rules are only available in local collaboration rooms'],
  ['请先绑定工作区目录', 'Bind a workspace folder first'],
  ['未知的自动审批规则', 'Unknown approval rule'],
  ['无效的规则设置响应', 'Invalid rule prompt response'],
  ['规则设置请求已失效', 'Rule prompt is no longer pending']
]

const originalLocale = usePrefsStore.getState().locale

afterEach(() => {
  usePrefsStore.setState({ locale: originalLocale })
})

function slots(text: string): string[] {
  return (text.match(/\{\d+\}/g) ?? []).sort()
}

describe('workspace approval rule copy', () => {
  it('translates every string into all six locales (en, zh, ja, es, ko, ca)', () => {
    expect(WORKSPACE_APPROVAL_STRINGS.length).toBeGreaterThan(30)
    for (const key of WORKSPACE_APPROVAL_STRINGS) {
      expect(key.trim().length, key).toBeGreaterThan(0)
      for (const [locale, value] of [
        ['zh', WORKSPACE_APPROVAL_ZH[key]],
        ['ja', JA[key]],
        ['es', ES[key]],
        ['ko', KO[key]],
        ['ca', CA[key]]
      ] as const) {
        expect(typeof value, `${locale}:${key}`).toBe('string')
        expect(value!.trim().length, `${locale}:${key}`).toBeGreaterThan(0)
        expect(slots(value!), `${locale}:${key} slots`).toEqual(slots(key))
      }
      expect(WORKSPACE_APPROVAL_ZH[key], `zh:${key}`).toMatch(HAN_RE)
    }
  })

  it('checks Korean and Japanese translations at the syllable level', () => {
    let jaWithKana = 0
    for (const key of WORKSPACE_APPROVAL_STRINGS) {
      const ko = KO[key]!
      expect(ko, `ko:${key}`).toMatch(HANGUL_RE)
      expect(HAN_RE.test(ko), `ko hanja in ${key}`).toBe(false)
      expect(KANA_RE.test(ko), `ko kana in ${key}`).toBe(false)
      expect(FORMAL_KO_RE.test(ko), `ko formal ending in ${key}`).toBe(false)

      const ja = JA[key]!
      expect(ja, `ja untranslated: ${key}`).not.toBe(key)
      expect(ja, `ja:${key}`).toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/)
      expect(SIMPLIFIED_ONLY_IN_ZH.test(ja), `ja simplified char in ${key} -> ${ja}`).toBe(false)
      if (KANA_RE.test(ja)) jaWithKana++

      expect(HAN_RE.test(ES[key]!), `es han in ${key}`).toBe(false)
      expect(HAN_RE.test(CA[key]!), `ca han in ${key}`).toBe(false)
    }
    // Short kanji-only labels (e.g. 有効期間) are idiomatic; the rest must use kana.
    expect(jaWithKana).toBeGreaterThanOrEqual(WORKSPACE_APPROVAL_STRINGS.length - 3)
  })

  it('renders the relabeled remember option and rule entry in each display locale', () => {
    const expected: Record<Locale, string> = {
      en: 'Always allow reading this file',
      zh: WORKSPACE_APPROVAL_ZH['Always allow reading this file']!,
      ja: JA['Always allow reading this file']!,
      es: ES['Always allow reading this file']!,
      ko: KO['Always allow reading this file']!,
      ca: CA['Always allow reading this file']!
    }
    for (const [locale, text] of Object.entries(expected) as Array<[Locale, string]>) {
      usePrefsStore.setState({ locale })
      expect(desktopPair(WORKSPACE_APPROVAL_ZH['Always allow reading this file']!, 'Always allow reading this file')).toBe(text)
      const ruleEntry = desktopPair(WORKSPACE_APPROVAL_ZH['Set rule for this directory…']!, 'Set rule for this directory…')
      expect(ruleEntry.trim().length).toBeGreaterThan(0)
      if (locale !== 'en') expect(ruleEntry).not.toBe('Set rule for this directory…')
    }
  })

  it('spells Korean "folder" with U+D3F4 U+B354 everywhere, never the U+D3F4 U+D130 typo', () => {
    expect(KO['Folder (relative to workspace)']).toContain(KO_FOLDER)
    for (const key of WORKSPACE_APPROVAL_STRINGS) {
      expect(KO[key]!.includes(KO_FOLDER_TYPO), `ko typo in ${key}`).toBe(false)
    }
    for (const [, en] of RULE_VALIDATION_NOTICES) {
      expect(KO[en]!.includes(KO_FOLDER_TYPO), `ko typo in ${en}`).toBe(false)
    }
    const typoEntries = Object.entries(KO).filter(([, value]) => value.includes(KO_FOLDER_TYPO))
    expect(typoEntries).toEqual([])
  })

  it('localizes every main-process rule validation notice across all six locales', () => {
    for (const [zh, en] of RULE_VALIDATION_NOTICES) {
      expect(desktopNotices[zh], `desktopNotices missing ${zh}`).toBe(en)
      const byLocale: Record<Locale, string> = { en, zh, ja: JA[en]!, es: ES[en]!, ko: KO[en]!, ca: CA[en]! }
      for (const [locale, expected] of Object.entries(byLocale) as Array<[Locale, string]>) {
        expect(typeof expected, `${locale}:${en}`).toBe('string')
        expect(expected.trim().length, `${locale}:${en}`).toBeGreaterThan(0)
        usePrefsStore.setState({ locale })
        // `desktopNotice` returns Chinese input untouched and strips the Electron prefix for other locales.
        const input = locale === 'zh' ? zh : `Error invoking remote method 'botark:workspace': Error: ${zh}`
        expect(desktopNotice(input), `${locale}:${zh}`).toBe(expected)
      }
    }
  })
})
