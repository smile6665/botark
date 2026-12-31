/** Only the primary renderer may send this display preference to the main process. */
export const DISPLAY_THEME_CHANNEL = 'display-theme:changed'

export type DisplayTheme = 'system' | 'light' | 'dark'

export function isDisplayTheme(value: unknown): value is DisplayTheme {
  return value === 'system' || value === 'light' || value === 'dark'
}

/** Match the window backing surface to the active canvas token in globals.css. */
export function windowBackgroundColor(isDark: boolean): '#0e0e0e' | '#f5f5f5' {
  return isDark ? '#0e0e0e' : '#f5f5f5'
}
