import { describe, expect, it } from 'vitest'
import { createEngine } from '@meowsora/bloub-core'
import { BLOUB_VIEW_EXTENT, frameToSvgMarkup, frameToSvgPaths, rgbToCss } from './bloubFrameSvg'

describe('frameToSvgPaths', () => {
  it('maps an identity unit circle to the center of Bloub’s 3.05 viewBox', () => {
    const radii = Array.from({ length: 512 }, () => 1)
    const paths = frameToSvgPaths(
      {
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, roll: 0 },
        body: { radii },
        eyes: []
      },
      64
    )
    expect(paths.groupTransform).toBe(`translate(${BLOUB_VIEW_EXTENT / 2} ${BLOUB_VIEW_EXTENT / 2}) rotate(0) scale(1 1)`)
    expect(paths.eyePaths).toEqual([])
    const coords = [...paths.bodyPath.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])])
    expect(coords).toHaveLength(64)
    for (const [x, y] of coords) {
      expect(Math.hypot(x!, y!)).toBeCloseTo(1, 3)
    }
    expect(paths.bodyPath.startsWith('M1 0')).toBe(true)
    expect(paths.bodyPath.endsWith('Z')).toBe(true)
  })

  it('applies translation, clockwise roll, and scale like the WebGL shader', () => {
    const paths = frameToSvgPaths({
      transform: { x: 0.1, y: -0.2, scaleX: 1.05, scaleY: 0.95, roll: Math.PI / 2 },
      body: { radii: Array.from({ length: 512 }, () => 1) },
      eyes: [{ x: 0, y: 0, matrix: [1, 0, 0, 1], width: 0.2, height: 0.4, points: [{ x: 0.1, y: 0.2 }, { x: -0.1, y: 0.2 }] }]
    })
    expect(paths.groupTransform).toBe('translate(1.625 1.325) rotate(90) scale(1.05 0.95)')
    expect(paths.eyePaths).toEqual(['M0.1 0.2L-0.1 0.2Z'])
  })

  it('converts real createEngine() frames for every state into finite SVG paths', () => {
    for (const state of ['idle', 'listen', 'think', 'work', 'speak', 'sleep'] as const) {
      const engine = createEngine({ state })
      const frame = engine.sample(0.75, 48)
      const paths = frameToSvgPaths(frame)
      expect(paths.bodyPath).toMatch(/^M-?[\d.]+ -?[\d.]+(L-?[\d.]+ -?[\d.]+)+Z$/)
      expect(paths.bodyPath).not.toContain('NaN')
      expect(paths.eyePaths.length).toBe(frame.eyes.length)
      for (const eye of paths.eyePaths) expect(eye).not.toContain('NaN')
    }
  })

  it('renders standalone SVG markup with rgb() fills', () => {
    const engine = createEngine({ state: 'speak' })
    const markup = frameToSvgMarkup(engine.sample(0.5, 32), { body: [0, 0.5, 1], eyes: [1, 1, 1] }, 32)
    expect(markup).toContain(`viewBox="0 0 ${BLOUB_VIEW_EXTENT} ${BLOUB_VIEW_EXTENT}"`)
    expect(markup).toContain('width="32" height="32"')
    expect(markup).toContain('fill="rgb(0 128 255)"')
    expect(markup).toContain('fill="rgb(255 255 255)"')
    expect(rgbToCss([2, -1, 0.25])).toBe('rgb(255 0 64)')
  })
})
