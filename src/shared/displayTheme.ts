/** Only the primary renderer may send these display preferences to the main process. */
export const DISPLAY_THEME_CHANNEL = 'display-theme:changed'
export const DISPLAY_STYLE_CHANNEL = 'display-style:changed'
export const DISPLAY_CAPTION_SIDE_CHANNEL = 'display-caption-side:changed'

export type CaptionSide = 'start' | 'end'

export function isCaptionSide(value: unknown): value is CaptionSide {
  return value === 'start' || value === 'end'
}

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

/** Pane headers in the default style; Windows caption buttons sit in this row. */
export const DEFAULT_TITLEBAR_OVERLAY_HEIGHT = 52
/** Claude Code chrome bar height on Windows / Linux. */
export const CLAUDE_TITLEBAR_OVERLAY_HEIGHT = 38

export interface TitleBarOverlayAppearance {
  color: string
  symbolColor: string
  height: number
}

/**
 * Caption-button overlay colors. Default style paints the overlay with the
 * right-hand pane (`--color-main`); Claude Code paints it with the chrome rail.
 */
export function titleBarOverlayAppearance(
  isDark: boolean,
  style: DisplayStyle = 'default',
  captionSide: CaptionSide = 'end'
): TitleBarOverlayAppearance {
  if (style === 'claude-code') {
    return {
      color: isDark ? '#141311' : '#ece8df',
      symbolColor: isDark ? '#eae6de' : '#1f1e1b',
      height: CLAUDE_TITLEBAR_OVERLAY_HEIGHT
    }
  }
  const onSidebar = captionSide === 'start'
  return {
    color: onSidebar ? (isDark ? '#0e0e0e' : '#f5f5f5') : isDark ? '#161616' : '#ffffff',
    symbolColor: isDark ? '#f5f5f5' : '#1c1c1c',
    height: DEFAULT_TITLEBAR_OVERLAY_HEIGHT
  }
}

export type MainWindowTitleBarOptions =
  | { titleBarStyle: 'hiddenInset'; trafficLightPosition: { x: number; y: number } }
  | { titleBarStyle: 'hidden'; titleBarOverlay: TitleBarOverlayAppearance }

/** macOS keeps hiddenInset traffic lights; Windows / Linux hide the native bar and overlay caption buttons. */
export function mainWindowTitleBarOptions(
  platform: NodeJS.Platform,
  isDark: boolean,
  style: DisplayStyle = 'default'
): MainWindowTitleBarOptions {
  if (platform === 'darwin') {
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 28 } }
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlayAppearance(isDark, style, 'end')
  }
}
