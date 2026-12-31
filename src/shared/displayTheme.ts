/** Only the primary renderer may send these display preferences to the main process. */
export const DISPLAY_THEME_CHANNEL = 'display-theme:changed'
export const DISPLAY_STYLE_CHANNEL = 'display-style:changed'

export type DisplayTheme = 'system' | 'light' | 'dark'
export type DisplayStyle = 'default' | 'claude-code'

export function isDisplayTheme(value: unknown): value is DisplayTheme {
  return value === 'system' || value === 'light' || value === 'dark'
}

export function isDisplayStyle(value: unknown): value is DisplayStyle {
  return value === 'default' || value === 'claude-code'
}

/** Match the window backing surface to the active canvas token in globals.css. */
export function windowBackgroundColor(
  isDark: boolean,
  style: DisplayStyle = 'default'
): '#0e0e0e' | '#f5f5f5' | '#1a1916' | '#f5f2eb' {
  if (style === 'claude-code') return isDark ? '#1a1916' : '#f5f2eb'
  return isDark ? '#0e0e0e' : '#f5f5f5'
}
