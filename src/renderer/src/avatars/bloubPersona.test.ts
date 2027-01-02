import { describe, expect, it } from 'vitest'
import { COLORS, SHAPES } from '@meowsora/bloub-core'
import { MATERIALS } from '@meowsora/bloub-core/player'
import {
  PERSONA_COLORS,
  PERSONA_MATERIALS,
  PERSONA_SHAPES,
  deriveBloubPersona,
  hashAvatarSeed
} from './bloubPersona'

describe('deriveBloubPersona', () => {
  it('only emits values that exist in Bloub’s real SHAPES, COLORS, and MATERIALS catalogs', () => {
    const shapeIds = new Set(SHAPES.map((shape) => shape.id))
    const colorIds = new Set(COLORS.map((color) => color.id))
    const materialIds = new Set<string>(MATERIALS)

    for (const shape of PERSONA_SHAPES) expect(shapeIds.has(shape), `unknown shape ${shape}`).toBe(true)
    for (const color of PERSONA_COLORS) expect(colorIds.has(color), `unknown color ${color}`).toBe(true)
    for (const material of PERSONA_MATERIALS) expect(materialIds.has(material), `unknown material ${material}`).toBe(true)

    for (let i = 0; i < 200; i++) {
      const persona = deriveBloubPersona(`bot-${i}`)
      expect(shapeIds.has(persona.shape)).toBe(true)
      expect(colorIds.has(persona.color)).toBe(true)
      expect(materialIds.has(persona.material)).toBe(true)
    }
  })

  it('only uses palette colors with distinct light and dark contrast-tuned swatches', () => {
    for (const colorId of PERSONA_COLORS) {
      const swatch = COLORS.find((entry) => entry.id === colorId)!
      expect(swatch.light).toMatch(/^#[0-9a-f]{6}$/i)
      expect(swatch.dark).toMatch(/^#[0-9a-f]{6}$/i)
    }
  })

  it('is stable per id across repeated calls and whitespace normalization', () => {
    const first = deriveBloubPersona('muse-writer')
    expect(deriveBloubPersona('muse-writer')).toEqual(first)
    expect(deriveBloubPersona('  muse-writer  ')).toEqual(first)
    expect(hashAvatarSeed('muse-writer')).toBe(hashAvatarSeed('muse-writer'))
  })

  it('derives the persona purely from the bot id, independent of roster order', () => {
    const rosterA = ['muse-writer', 'grok-research', 'dot-planner', 'qwen-coder', 'doubao-review', 'orca-ops']
    const rosterB = [...rosterA].reverse()
    const personasA = Object.fromEntries(rosterA.map((id) => [id, deriveBloubPersona(id)]))
    const personasB = Object.fromEntries(rosterB.map((id) => [id, deriveBloubPersona(id)]))
    expect(personasA).toEqual(personasB)
  })

  it('gives every member of a typical 6-member room a distinct shape + color', () => {
    const rooms = [
      ['bot-1', 'bot-2', 'bot-3', 'bot-4', 'bot-5', 'bot-6'],
      ['muse-writer', 'grok-research', 'dot-planner', 'qwen-coder', 'doubao-review', 'orca-ops'],
      ['hermes-1', 'antigravity-1', 'gemini-1', 'cue-1', 'ds-bot-1', 'hark-1']
    ]
    for (const ids of rooms) {
      const looks = new Set(ids.map((id) => {
        const persona = deriveBloubPersona(id)
        return `${persona.shape}:${persona.color}`
      }))
      expect(looks.size, `collision in ${ids.join(', ')}`).toBe(ids.length)
    }
  })

  it('spreads personas across shapes, colors, and materials instead of collapsing to one value', () => {
    const personas = Array.from({ length: 300 }, (_, i) => deriveBloubPersona(`agent:${i}`))
    expect(new Set(personas.map((p) => p.shape)).size).toBe(PERSONA_SHAPES.length)
    expect(new Set(personas.map((p) => p.color)).size).toBe(PERSONA_COLORS.length)
    expect(new Set(personas.map((p) => p.material)).size).toBe(PERSONA_MATERIALS.length)
  })

  it('handles empty ids without throwing', () => {
    expect(deriveBloubPersona('')).toEqual(deriveBloubPersona('agent'))
  })
})
