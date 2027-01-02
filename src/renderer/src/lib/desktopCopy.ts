import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { FO_ERROR_KEYS } from '@shared/fo'
import { desktopNotices } from './desktopNotices'
import { translate } from './i18n'
import { JA } from '@shared/i18n.ja'
import { ES } from '@shared/i18n.es'
import { KO } from '@shared/i18n.ko'
import { CA } from '@shared/i18n.ca'

function fillSlots(text: string, values?: readonly unknown[]): string {
  return values ? text.replace(/\{(\d+)\}/g, (part, i: string) => (
    Object.hasOwn(values, i) ? String(values[Number(i)]) : part
  )) : text
}

function englishDictionary(locale: Locale, en: string): string | undefined {
  if (locale === 'ja') return JA[en]
  if (locale === 'es') return ES[en]
  if (locale === 'ko') return KO[en]
  if (locale === 'ca') return CA[en]
  return undefined
}

/** Localize legacy BotArk-owned text. Never translate user chat or provider pages. */
export function desktopCopy(zh: string, en: string, values?: readonly unknown[]): string {
  const locale = usePrefsStore.getState().locale
  const text = locale === 'zh' ? zh : (englishDictionary(locale, en) ?? en)
  return fillSlots(text, values)
}

/**
 * Pair of Chinese and English copy. Japanese, Spanish, Korean, and Catalan use their
 * dictionaries when the English string is a known key and otherwise fall back
 * to English.
 */
export function desktopPair(zh: string, en: string, values?: readonly unknown[]): string {
  return desktopCopy(zh, en, values)
}


const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Subscribe copy-rendering components without remounting the chat or losing drafts. */
export function useDesktopLocale(): void {
  usePrefsStore((state) => state.locale)
}

const numericSlot = /\{(\d+)\}/g
const noticePatterns = Object.entries(desktopNotices).flatMap(([zh, en]) => {
  const slots = [...zh.matchAll(numericSlot)].map((match) => Number(match[1]))
  const parts = zh.split(/\{\d+\}/g)
  const literal = parts.join('')
  // Judge the whole diagnostic, not just its prefix: e.g. «已达 {0} 轮上限…».
  // Keep generic labels like «目录：{0}» out of free-form error matching.
  if (!slots.length || literal.trim().length < 5 || !/\p{Script=Han}/u.test(literal)) return []
  return [{ fixedLength: literal.length, regex: new RegExp('^'+parts.map(escapeRe).join('([\\s\\S]*?)')+'$'), slots, en }]
}).sort((a, b) => b.fixedLength - a.fixedLength)

const FO_ERROR_KEY_SET: ReadonlySet<string> = new Set(FO_ERROR_KEYS)
const ACCEPTED_THEN_FAILED_ZH = '已送达，但等待回复时出错；重发前先确认对方是否已回复'
const ACCEPTED_THEN_FAILED_EN = 'Delivered, but waiting for the reply failed. Check for a reply before sending again.'

/**
 * Fo main-process and adapter errors are English i18n keys. Translate exact
 * matches (and the accepted-then-failed wrapper around them) in every
 * non-English locale, including Simplified Chinese.
 */
function localizeFoError(diagnostic: string, locale: Locale): string | undefined {
  if (locale === 'en') return undefined
  const trimmed = diagnostic.trim()
  if (FO_ERROR_KEY_SET.has(trimmed)) return translate(locale, trimmed)
  for (const prefix of [ACCEPTED_THEN_FAILED_ZH, ACCEPTED_THEN_FAILED_EN]) {
    if (!trimmed.startsWith(`${prefix}（`) || !trimmed.endsWith('）')) continue
    const inner = trimmed.slice(prefix.length + 1, -1).trim()
    if (!FO_ERROR_KEY_SET.has(inner)) return undefined
    const outer = locale === 'zh' ? ACCEPTED_THEN_FAILED_ZH : translate(locale, ACCEPTED_THEN_FAILED_EN)
    return `${outer}（${translate(locale, inner)}）`
  }
  return undefined
}

/** At a diagnostic display boundary, localize only known app copy, never arbitrary text. */
export function desktopNotice(value: string): string
export function desktopNotice(value: string | undefined): string | undefined
export function desktopNotice(value: string | null | undefined): string | null | undefined
export function desktopNotice(value: string | null | undefined): string | null | undefined {
  const noticeLocale = usePrefsStore.getState().locale
  if (!value) return value
  const diagnostic = value.replace(/^Error invoking remote method ['"](?:botark|bothub):[^'"]+['"]:\s*(?:Error:\s*)?/, '')
  const foLocalized = localizeFoError(diagnostic, noticeLocale)
  if (foLocalized !== undefined) return foLocalized
  if (noticeLocale === 'zh') return value
  if (/\p{Script=Han}/u.test(value)) {
    const exact = Object.hasOwn(desktopNotices, diagnostic) ? desktopNotices[diagnostic] : undefined
    if (exact) return englishDictionary(noticeLocale, exact) ?? exact
    if (diagnostic.length > 1800) return value
    for (const { regex, slots, en } of noticePatterns) {
      const matched = regex.exec(diagnostic)
      if (!matched) continue
      const args: string[] = []
      slots.forEach((slot, i) => { args[slot] = matched[i + 1] ?? '' })
      const template = englishDictionary(noticeLocale, en) ?? en
      return template.replace(numericSlot, (part, i: string) => args[Number(i)] ?? part)
    }
    return value
  }
  // Provider-side diagnostics that have no CJK text.
  if (/remote agents are not available for this account yet/i.test(diagnostic)) {
    return englishDictionary(noticeLocale, 'Remote agents are not available for this account yet.') ?? diagnostic
  }
  if (/Grok Bot requires an Ultra subscription or a Premium (?:self-serve )?team seat/i.test(diagnostic)) {
    return englishDictionary(noticeLocale, 'Grok Bot requires an Ultra subscription or a Premium team seat.') ?? diagnostic
  }
  const geminiHttp = /^Gemini HTTP (\d{3})\b/i.exec(diagnostic.trim())
  if (geminiHttp) {
    const template = englishDictionary(noticeLocale, 'Gemini request failed (HTTP {0}). Wait a bit and try again.') ??
      'Gemini request failed (HTTP {0}). Wait a bit and try again.'
    return template.replace('{0}', geminiHttp[1])
  }
  const providerHttp = /^(Doubao|Qwen) HTTP (\d{3})\b/i.exec(diagnostic.trim())
  if (providerHttp) {
    const template = englishDictionary(noticeLocale, '{0} request failed (HTTP {1}). Check your API Key, model, and region, then try again.') ??
      '{0} request failed (HTTP {1}). Check your API Key, model, and region, then try again.'
    return fillSlots(template, [providerHttp[1], providerHttp[2]])
  }
  // Electron net/fetch failures surface as "ERR_FAILED (-2) loading 'https://…'" strings
  // (usually wrapped in "Error invoking remote method …"), even when they have no CJK text.
  const loadFailure = /^ERR_[A-Z_]+(?:\s*\(-?\d+\))?\s+loading ['"]([^'"]+)['"]/i.exec(diagnostic.trim())
  if (loadFailure) {
    let target = loadFailure[1]
    try { target = new URL(target).host || target } catch { /* keep the raw target */ }
    const template =
      englishDictionary(noticeLocale, 'Couldn’t load {0}. Check your network or proxy, then try again.') ??
      'Couldn’t load {0}. Check your network or proxy, then try again.'
    return template.replace('{0}', target)
  }
  return value
}


export type DecisionCopyKey =
  | 'decisions.inboxTitle'
  | 'decisions.emptyTitle'
  | 'decisions.emptyDetail'
  | 'decisions.badge.hermes'
  | 'decisions.badge.museSentinel'
  | 'decisions.badge.internal'
  | 'decisions.option.allowOnce'
  | 'decisions.option.allowSession'
  | 'decisions.option.allowAlways'
  | 'decisions.option.allowAlwaysSite'
  | 'decisions.option.allowAlwaysUploads'
  | 'decisions.option.allowAlwaysItem'
  | 'decisions.option.allowAlwaysRecipient'
  | 'decisions.option.allowAlwaysDestination'
  | 'decisions.option.allowAlwaysConnector'
  | 'decisions.option.allowAlwaysService {0}'
  | 'decisions.option.deny'
  | 'decisions.option.denyAlways'
  | 'decisions.option.confirm'
  | 'decisions.option.cancel'
  | 'decisions.submitting'
  | 'decisions.resolved {0}'
  | 'decisions.alreadyResolved'
  | 'decisions.expired'
  | 'decisions.jump'
  | 'decisions.museShareTitle {0}'
  | 'decisions.pendingCount {0}'

const DECISION_EN: Record<DecisionCopyKey, string> = {
  'decisions.inboxTitle': 'Decision inbox',
  'decisions.emptyTitle': "You're all caught up",
  'decisions.emptyDetail': 'No bots are waiting on your decision.',
  'decisions.badge.hermes': 'Hermes',
  'decisions.badge.museSentinel': 'Muse Sentinel',
  'decisions.badge.internal': 'BotArk',
  'decisions.option.allowOnce': 'Allow once',
  'decisions.option.allowSession': 'Allow for this task',
  'decisions.option.allowAlways': 'Always allow',
  'decisions.option.allowAlwaysSite': 'Always allow this site',
  'decisions.option.allowAlwaysUploads': 'Always allow uploads to this site',
  'decisions.option.allowAlwaysItem': 'Always allow for this item',
  'decisions.option.allowAlwaysRecipient': 'Always allow this recipient',
  'decisions.option.allowAlwaysDestination': 'Always allow this destination',
  'decisions.option.allowAlwaysConnector': 'Always allow all connector actions',
  'decisions.option.allowAlwaysService {0}': 'Always allow all {0} actions',
  'decisions.option.deny': 'Deny',
  'decisions.option.denyAlways': 'Always deny',
  'decisions.option.confirm': 'Confirm',
  'decisions.option.cancel': 'Cancel',
  'decisions.submitting': 'Sending…',
  'decisions.resolved {0}': 'Resolved · {0}',
  'decisions.alreadyResolved': 'Already resolved',
  'decisions.expired': 'Expired',
  'decisions.jump': 'Open conversation',
  'decisions.museShareTitle {0}': 'Allow Muse to share information with {0}?',
  'decisions.pendingCount {0}': '{0} pending'
}

/** Localized Decision Inbox copy (`decisions.*` keys in en/zh/ja/es/ko dictionaries). */
export function decisionCopy(key: DecisionCopyKey, values?: readonly (string | number)[]): string {
  const translated = translate(usePrefsStore.getState().locale, key)
  const template = translated === key ? DECISION_EN[key] : translated
  return fillSlots(template, values)
}
