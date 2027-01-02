import { describe, expect, it } from 'vitest'
import { windowControlsInsets } from './windowControlsOverlay'

describe('windowControlsInsets', () => {
  it('reserves the right edge when caption buttons sit on the right', () => {
    expect(windowControlsInsets({ x: 0, width: 1227 }, 1365)).toEqual({ start: 0, end: 138 })
  })

  it('reserves the left edge when caption buttons sit on the left', () => {
    expect(windowControlsInsets({ x: 113, width: 1252 }, 1365)).toEqual({ start: 113, end: 0 })
  })

  it('reserves nothing when the titlebar area spans the window', () => {
    expect(windowControlsInsets({ x: 0, width: 1365 }, 1365)).toEqual({ start: 0, end: 0 })
  })
})
