import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react'
import type { RenderStatus, Theme } from '@meowsora/bloub-react'

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function getMatchMedia(): ((query: string) => MediaQueryList) | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
  return window.matchMedia.bind(window)
}

export function readPrefersReducedMotion(): boolean {
  const matchMedia = getMatchMedia()
  if (!matchMedia) return false
  try {
    return matchMedia(REDUCED_MOTION_QUERY).matches === true
  } catch {
    return false
  }
}

export function subscribePrefersReducedMotion(onChange: () => void): () => void {
  const matchMedia = getMatchMedia()
  if (!matchMedia) return () => undefined
  let query: MediaQueryList
  try {
    query = matchMedia(REDUCED_MOTION_QUERY)
  } catch {
    return () => undefined
  }
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }
  return () => undefined
}

export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribePrefersReducedMotion, readPrefersReducedMotion, () => false)
}

export function readDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

export function subscribeDocumentHidden(onChange: () => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => undefined
  }
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}

export function useDocumentHidden(): boolean {
  return useSyncExternalStore(subscribeDocumentHidden, readDocumentHidden, () => false)
}

export function readAvatarTheme(): Theme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement?.dataset?.theme === 'dark' ? 'dark' : 'light'
}

export function subscribeAvatarTheme(onChange: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.documentElement) {
    return () => undefined
  }
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => observer.disconnect()
}

export function useAvatarTheme(): Theme {
  return useSyncExternalStore(subscribeAvatarTheme, readAvatarTheme, () => 'light')
}

/**
 * Observe whether `element` is on screen. Environments without
 * `IntersectionObserver` (SSR, unit-test DOMs) treat the element as visible.
 */
export function observeOnScreen(
  element: Element,
  onChange: (visible: boolean) => void,
  ObserverCtor: typeof IntersectionObserver | undefined = typeof IntersectionObserver === 'function'
    ? IntersectionObserver
    : undefined
): () => void {
  if (!ObserverCtor) {
    onChange(true)
    return () => undefined
  }
  const observer = new ObserverCtor((entries) => {
    const last = entries[entries.length - 1]
    if (last) onChange(last.isIntersecting)
  })
  observer.observe(element)
  return () => observer.disconnect()
}

export function useOnScreen(ref: RefObject<Element | null>): boolean {
  const [onScreen, setOnScreen] = useState(true)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    return observeOnScreen(element, setOnScreen)
  }, [ref])
  return onScreen
}

export type WebglAvailability = 'webgl' | 'fallback'

/**
 * Decide whether to keep using the WebGL `<BloubBot>` player after a render
 * status report. `lost` stays on WebGL because Bloub restores the context on
 * `webglcontextrestored`; `unavailable` and `error` switch permanently to the
 * engine-rendered SVG so a broken GPU path never retries in a loop.
 */
export function reduceWebglAvailability(current: WebglAvailability, status: RenderStatus): WebglAvailability {
  if (current === 'fallback') return 'fallback'
  if (status === 'unavailable' || status === 'error') return 'fallback'
  return 'webgl'
}

/** True when any animation (WebGL or low-fps engine) should advance right now. */
export function canAnimateAvatar(input: {
  readonly enabled: boolean
  readonly reducedMotion: boolean
  readonly documentHidden: boolean
  readonly onScreen: boolean
}): boolean {
  return input.enabled && !input.reducedMotion && !input.documentHidden && input.onScreen
}
