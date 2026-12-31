import { resolveDisplayLocale, type DisplayLocale } from '@shared/displayLocale'
import type { DisplayStyle } from '@shared/displayTheme'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ThemePref = 'system' | 'light' | 'dark'
export type UiStylePref = DisplayStyle
export type MotionPref = 'system' | 'smooth' | 'reduced'
export type Locale = DisplayLocale

function normalizeUiStyle(uiStyle: unknown): UiStylePref {
  return uiStyle === 'claude-code' ? 'claude-code' : 'default'
}

interface PrefsState {
  theme: ThemePref
  uiStyle: UiStylePref
  motion: MotionPref
  locale: Locale
  /** Show Bloub animated agent avatars; when false, surfaces fall back to static platform icons. */
  animatedAvatars: boolean
  setTheme: (theme: ThemePref) => void
  setUiStyle: (uiStyle: UiStylePref) => void
  setMotion: (motion: MotionPref) => void
  setLocale: (locale: Locale) => void
  setAnimatedAvatars: (animatedAvatars: boolean) => void
}

/** Match the first supported system language; keep English as the fallback. */
export function resolveInitialLocale(preferredLanguages: readonly string[]): Locale {
  return resolveDisplayLocale(preferredLanguages)
}

/** Persist an explicit language selection without changing existing preferences. */
export const usePrefsStore = create<PrefsState>()(
  persist(
    (set) => ({
      theme: 'light',
      uiStyle: 'default',
      motion: 'system',
      locale: resolveInitialLocale(typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language]),
      animatedAvatars: true,
      setTheme: (theme) => set({ theme }),
      setUiStyle: (uiStyle) => set({ uiStyle }),
      setMotion: (motion) => set({ motion }),
      setLocale: (locale) => set({ locale }),
      setAnimatedAvatars: (animatedAvatars) => set({ animatedAvatars })
    }),
    {
      name: 'bothub-prefs-v1',
      merge(saved, current) {
        if (!saved || typeof saved !== 'object') return current
        const uiStyle = 'uiStyle' in saved ? saved.uiStyle : undefined
        return { ...current, ...saved, uiStyle: normalizeUiStyle(uiStyle) }
      }
    }
  )
)

/** Keep programmatic scrolling in sync with the CSS motion preference. */
export function prefersReducedMotion(): boolean {
  const { motion } = usePrefsStore.getState()
  return motion === 'reduced' || (motion === 'system' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true)
}

export function resolveThemeMode(theme: ThemePref): 'light' | 'dark' {
  if (theme !== 'system') return theme
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** Report the hydrated preference and real language changes, not theme changes. */
export function createLocaleSync(send: (locale: Locale) => void): (locale: Locale) => void {
  let last: Locale | undefined
  return (locale) => {
    if (locale === last) return
    last = locale
    send(locale)
  }
}

/** Report the hydrated preference and real theme changes without spamming IPC. */
export function createThemeSync(send: (theme: ThemePref) => void): (theme: ThemePref) => void {
  let last: ThemePref | undefined
  return (theme) => {
    if (theme === last) return
    last = theme
    send(theme)
  }
}

/** Report the hydrated preference and real style changes without spamming IPC. */
export function createStyleSync(send: (style: UiStylePref) => void): (style: UiStylePref) => void {
  let last: UiStylePref | undefined
  return (style) => {
    if (style === last) return
    last = style
    send(style)
  }
}

/** Keep HTML and the native application UI in sync with the same theme, style, motion, and language. */
export function startPrefsSync(): () => void {
  const root = document.documentElement
  const syncLocale = createLocaleSync((locale) => window.electron?.setDisplayLocale?.(locale))
  const syncTheme = createThemeSync((theme) => window.electron?.setDisplayTheme?.(theme))
  const syncStyle = createStyleSync((style) => window.electron?.setDisplayStyle?.(style))
  const apply = () => {
    const { theme, uiStyle, motion, locale } = usePrefsStore.getState()
    const normalizedStyle = normalizeUiStyle(uiStyle)
    syncTheme(theme)
    syncStyle(normalizedStyle)
    root.dataset.theme = resolveThemeMode(theme)
    root.dataset.style = normalizedStyle
    root.dataset.motion = motion
    root.lang = locale === 'zh' ? 'zh-CN' : locale === 'ja' ? 'ja' : locale === 'es' ? 'es-ES' : locale === 'ko' ? 'ko' : locale === 'ca' ? 'ca' : 'en'
    syncLocale(locale)
  }
  apply()
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
  mq?.addEventListener?.('change', apply)
  const unsub = usePrefsStore.subscribe(apply)
  return () => {
    mq?.removeEventListener?.('change', apply)
    unsub()
  }
}
