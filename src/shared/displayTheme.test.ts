import { describe, expect, it } from 'vitest'
import {
  CLAUDE_TITLEBAR_OVERLAY_HEIGHT,
  DEFAULT_TITLEBAR_OVERLAY_HEIGHT,
  isCaptionSide,
  mainWindowTitleBarOptions,
  titleBarOverlayAppearance,
  windowBackgroundColor
} from './displayTheme'

describe('window chrome colors', () => {
  it('accepts only start or end caption sides', () => {
    expect(isCaptionSide('start')).toBe(true)
    expect(isCaptionSide('end')).toBe(true)
    expect(isCaptionSide('left')).toBe(false)
  })

  it('maps window backing colors to the canvas tokens', () => {
    expect(windowBackgroundColor(true)).toBe('#0e0e0e')
    expect(windowBackgroundColor(false)).toBe('#f5f5f5')
    expect(windowBackgroundColor(true, 'claude-code')).toBe('#1a1916')
    expect(windowBackgroundColor(false, 'claude-code')).toBe('#f5f2eb')
  })

  it('paints the caption overlay with the pane or chrome rail under the buttons', () => {
    expect(titleBarOverlayAppearance(false)).toEqual({
      color: '#ffffff',
      symbolColor: '#1c1c1c',
      height: DEFAULT_TITLEBAR_OVERLAY_HEIGHT
    })
    expect(titleBarOverlayAppearance(true)).toEqual({
      color: '#161616',
      symbolColor: '#f5f5f5',
      height: DEFAULT_TITLEBAR_OVERLAY_HEIGHT
    })
    expect(titleBarOverlayAppearance(false, 'default', 'start')).toEqual({
      color: '#f5f5f5',
      symbolColor: '#1c1c1c',
      height: DEFAULT_TITLEBAR_OVERLAY_HEIGHT
    })
    expect(titleBarOverlayAppearance(true, 'default', 'start')).toEqual({
      color: '#0e0e0e',
      symbolColor: '#f5f5f5',
      height: DEFAULT_TITLEBAR_OVERLAY_HEIGHT
    })
    expect(titleBarOverlayAppearance(false, 'claude-code')).toEqual({
      color: '#ece8df',
      symbolColor: '#1f1e1b',
      height: CLAUDE_TITLEBAR_OVERLAY_HEIGHT
    })
    expect(titleBarOverlayAppearance(true, 'claude-code')).toEqual({
      color: '#141311',
      symbolColor: '#eae6de',
      height: CLAUDE_TITLEBAR_OVERLAY_HEIGHT
    })
  })

  it('keeps macOS hiddenInset traffic lights and overlays caption buttons elsewhere', () => {
    expect(mainWindowTitleBarOptions('darwin', false)).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 28 }
    })
    expect(mainWindowTitleBarOptions('win32', false)).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: titleBarOverlayAppearance(false)
    })
    expect(mainWindowTitleBarOptions('linux', true, 'claude-code')).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: titleBarOverlayAppearance(true, 'claude-code')
    })
  })
})
