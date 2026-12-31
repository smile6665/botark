import { describe, expect, it, vi } from 'vitest'
import { isDisplayStyle, isDisplayTheme, windowBackgroundColor } from '@shared/displayTheme'
import { createLocaleSync, createStyleSync, createThemeSync, prefersReducedMotion, resolveInitialLocale, startPrefsSync, usePrefsStore } from './prefsStore'

describe('interface motion', () => {
  it('follows the OS by default and syncs explicit choices to the page and scrolling', () => {
    const root = { dataset: { motion: '' }, lang: '' }
    let reduced = true
    vi.stubGlobal('document', { documentElement: root })
    vi.stubGlobal('window', { matchMedia: () => ({ matches: reduced }) })
    const stop = startPrefsSync()
    const { motion, setMotion } = usePrefsStore.getState()
    try {
      expect(root.dataset.motion).toBe('system')
      expect(prefersReducedMotion()).toBe(true)
      setMotion('smooth')
      expect(root.dataset.motion).toBe('smooth')
      expect(prefersReducedMotion()).toBe(false)
      reduced = false
      setMotion('reduced')
      expect(root.dataset.motion).toBe('reduced')
      expect(prefersReducedMotion()).toBe(true)
      setMotion('system')
      expect(prefersReducedMotion()).toBe(false)
    } finally {
      stop()
      setMotion(motion)
      vi.unstubAllGlobals()
    }
  })
})

describe('initial display language', () => {
  it('defaults usePrefsStore to English under Vitest regardless of host OS locale', () => {
    expect(navigator.language).toBe('en-US')
    expect(usePrefsStore.getInitialState().locale).toBe('en')
  })

  it('matches supported system languages in preference order', () => {
    expect(resolveInitialLocale(['en-GB', 'zh-CN'])).toBe('en')
    expect(resolveInitialLocale(['zh-Hant-TW', 'en-US'])).toBe('zh')
    expect(resolveInitialLocale(['fr-CA', 'ZH_cn', 'en-US'])).toBe('zh')
    expect(resolveInitialLocale(['ja-JP', 'en-US'])).toBe('ja')
    expect(resolveInitialLocale(['fr-FR', 'JA_ja'])).toBe('ja')
    expect(resolveInitialLocale(['es-ES', 'en-US'])).toBe('es')
    expect(resolveInitialLocale(['fr-FR', 'ES_es'])).toBe('es')
    expect(resolveInitialLocale(['ko-KR', 'en-US'])).toBe('ko')
    expect(resolveInitialLocale(['fr-FR', 'CA_es', 'en-US'])).toBe('ca')
    expect(resolveInitialLocale(['ko', 'zh-CN'])).toBe('ko')
    expect(resolveInitialLocale(['fr-FR', 'KO_kr'])).toBe('ko')
  })

  it('falls back to English for unsupported or absent preferences', () => {
    expect(resolveInitialLocale(['fr-FR', 'de-DE'])).toBe('en')
    expect(resolveInitialLocale([])).toBe('en')
  })
})

describe('native locale synchronization', () => {
  it('sends the saved or initial preference and each language change, once', () => {
    const send = vi.fn()
    const sync = createLocaleSync(send)
    sync('zh')
    sync('zh')
    sync('en')
    sync('en')
    sync('zh')
    expect(send.mock.calls).toEqual([['zh'], ['en'], ['zh']])
  })
})

describe('native theme synchronization', () => {
  it('validates display theme and style values and maps window backing colors', () => {
    expect(isDisplayTheme('system')).toBe(true)
    expect(isDisplayTheme('light')).toBe(true)
    expect(isDisplayTheme('dark')).toBe(true)
    expect(isDisplayTheme('sepia')).toBe(false)
    expect(isDisplayTheme(undefined)).toBe(false)
    expect(isDisplayStyle('default')).toBe(true)
    expect(isDisplayStyle('claude-code')).toBe(true)
    expect(isDisplayStyle('minimal')).toBe(false)
    expect(isDisplayStyle(undefined)).toBe(false)
    expect(windowBackgroundColor(true)).toBe('#0e0e0e')
    expect(windowBackgroundColor(false)).toBe('#f5f5f5')
    expect(windowBackgroundColor(true, 'claude-code')).toBe('#1a1916')
    expect(windowBackgroundColor(false, 'claude-code')).toBe('#f5f2eb')
  })

  it('sends the raw style preference once per change', () => {
    const send = vi.fn()
    const sync = createStyleSync(send)
    sync('claude-code')
    sync('claude-code')
    sync('default')
    sync('default')
    expect(send.mock.calls).toEqual([['claude-code'], ['default']])
  })

  it('sends the raw theme preference once per change so system fallback resets nativeTheme', () => {
    const send = vi.fn()
    const sync = createThemeSync(send)
    sync('dark')
    sync('dark')
    sync('system')
    sync('system')
    sync('light')
    expect(send.mock.calls).toEqual([['dark'], ['system'], ['light']])
  })

  it('syncs theme and style changes to the native bridge from startPrefsSync', () => {
    const root = { dataset: { motion: '', theme: '', style: '' }, lang: '' }
    const setDisplayTheme = vi.fn()
    const setDisplayStyle = vi.fn()
    vi.stubGlobal('document', { documentElement: root })
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
      electron: { setDisplayTheme, setDisplayStyle }
    })
    const originalTheme = usePrefsStore.getState().theme
    const originalStyle = usePrefsStore.getState().uiStyle
    const stop = startPrefsSync()
    try {
      expect(setDisplayTheme).toHaveBeenLastCalledWith(originalTheme)
      expect(setDisplayStyle).toHaveBeenLastCalledWith(originalStyle)
      expect(root.dataset.style).toBe(originalStyle)
      usePrefsStore.getState().setTheme('dark')
      expect(root.dataset.theme).toBe('dark')
      expect(setDisplayTheme).toHaveBeenLastCalledWith('dark')
      usePrefsStore.getState().setUiStyle('claude-code')
      expect(root.dataset.style).toBe('claude-code')
      expect(setDisplayStyle).toHaveBeenLastCalledWith('claude-code')
      usePrefsStore.getState().setTheme('system')
      expect(setDisplayTheme).toHaveBeenLastCalledWith('system')
    } finally {
      stop()
      usePrefsStore.getState().setTheme(originalTheme)
      usePrefsStore.getState().setUiStyle(originalStyle)
      vi.unstubAllGlobals()
    }
  })
})
