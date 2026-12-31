import { resolveDisplayLocale, type DisplayLocale } from '@shared/displayLocale'
import { useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export type ThemePref = 'system' | 'light' | 'dark'
export type MotionPref = 'system' | 'smooth' | 'reduced'
export type Locale = DisplayLocale

function normalizeMotion(motion: unknown): MotionPref {
  return motion === 'smooth' || motion === 'reduced' ? motion : 'system'
}

interface PrefsState {
  theme: ThemePref
  motion: MotionPref
  locale: Locale
  setTheme: (theme: ThemePref) => void
  setMotion: (motion: MotionPref) => void
  setLocale: (locale: Locale) => void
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
      motion: 'system',
      locale: resolveInitialLocale(typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language]),
      setTheme: (theme) => set({ theme }),
      setMotion: (motion) => set({ motion }),
      setLocale: (locale) => set({ locale })
    }),
    {
      name: 'bothub-prefs-v1',
      merge(saved, current) {
        if (!saved || typeof saved !== 'object') return current
        const motion = 'motion' in saved ? saved.motion : undefined
        return { ...current, ...saved, motion: normalizeMotion(motion) }
      }
    }
  )
)

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function mediaQuery(query: string) {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') return window.matchMedia(query)
  } catch { /* A restricted webview can deny media queries. */ }
  return undefined
}

export function prefersReducedMotion(): boolean {
  const motion = normalizeMotion(usePrefsStore.getState().motion)
  return motion === 'reduced' || (motion === 'system' && mediaQuery(REDUCED_MOTION_QUERY)?.matches === true)
}

function watchMedia(query: MediaQueryList | undefined, onChange: () => void) {
  if (typeof query?.addEventListener !== 'function' || typeof query.removeEventListener !== 'function') return () => {}
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}

export function usePrefersReducedMotion(): boolean {
  const motion = usePrefsStore(s => normalizeMotion(s.motion))
  const media = useMemo(() => {
    const query = motion === 'system' ? mediaQuery(REDUCED_MOTION_QUERY) : undefined
    return {
      subscribe: (notify: () => void) => watchMedia(query, notify),
      snapshot: () => motion === 'reduced' || query?.matches === true
    }
  }, [motion])
  return useSyncExternalStore(media.subscribe, media.snapshot, () => motion === 'reduced')
}

function resolve(theme: ThemePref): 'light' | 'dark' {
  if (theme !== 'system') return theme
  return mediaQuery('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light'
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

/** Keep HTML and the native application UI in sync with the same theme, motion, and language. */
export function startPrefsSync(): () => void {
  const root = document.documentElement
  const syncLocale = createLocaleSync((locale) => window.electron?.setDisplayLocale?.(locale))
  const syncTheme = createThemeSync((theme) => window.electron?.setDisplayTheme?.(theme))
  const apply = () => {
    const { theme, motion, locale } = usePrefsStore.getState()
    syncTheme(theme)
    root.dataset.theme = resolve(theme)
    root.dataset.motion = motion
    root.lang = locale === 'zh' ? 'zh-CN' : locale === 'ja' ? 'ja' : locale === 'es' ? 'es-ES' : locale === 'ko' ? 'ko' : locale === 'ca' ? 'ca' : 'en'
    syncLocale(locale)
  }
  apply()
  const unwatch = watchMedia(mediaQuery('(prefers-color-scheme: dark)'), apply)
  const unsub = usePrefsStore.subscribe(apply)
  return () => {
    unwatch()
    unsub()
  }
}
