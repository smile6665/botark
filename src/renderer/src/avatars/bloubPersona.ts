import type { ColorId, MaterialId, ShapeId } from '@meowsora/bloub-react'

export interface BloubPersona {
  readonly shape: ShapeId
  readonly color: ColorId
  readonly material: MaterialId
}

/** All built-in Bloub body shapes (`SHAPES` in `@meowsora/bloub-core`). */
export const PERSONA_SHAPES: readonly ShapeId[] = [
  'circle',
  'triangle',
  'diamond',
  'squircle',
  'capsule',
  'hexagon',
  'pebble',
  'cloud',
  'droplet',
  'ghost',
  'spark',
  'pentagon',
  'octopus',
  'flower'
]

/**
 * Built-in Bloub palette swatches (`COLORS`) that keep strong body/eye contrast
 * against both Sand Light and Sand Dark surfaces (every swatch ships tuned
 * light/dark hex values and matching eye colors in Bloub).
 */
export const PERSONA_COLORS: readonly ColorId[] = [
  'blue',
  'purple',
  'pink',
  'orange',
  'green',
  'turquoise',
  'red',
  'amber',
  'brown',
  'ink'
]

/** Built-in Bloub finishes (`MATERIALS` in `@meowsora/bloub-core/player`). */
export const PERSONA_MATERIALS: readonly MaterialId[] = ['flat', 'plush', 'sticker', 'matrix']

const SHAPE_SALT = 0x9e3779b9
const COLOR_SALT = 0x85ebca6b
const MATERIAL_SALT = 0xc2b2ae35

/** FNV-1a 32-bit hash, matching `roomBriefKey` so ids hash consistently across sessions. */
export function hashAvatarSeed(seed: string): number {
  const input = seed.trim() || 'agent'
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** MurmurHash3 32-bit finalizer so sequential ids (`bot-1`, `bot-2`, …) scatter across axes. */
function mix32(value: number): number {
  let h = (value ^ (value >>> 16)) >>> 0
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h = (h ^ (h >>> 13)) >>> 0
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  return (h ^ (h >>> 16)) >>> 0
}

/**
 * Deterministic per-agent look derived only from the stable bot/member id, so
 * an agent keeps the same shape, color, and material across reloads regardless
 * of roster order or which other members are present.
 */
export function deriveBloubPersona(seed: string): BloubPersona {
  const base = hashAvatarSeed(seed)
  return {
    shape: PERSONA_SHAPES[mix32(base ^ SHAPE_SALT) % PERSONA_SHAPES.length]!,
    color: PERSONA_COLORS[mix32(base ^ COLOR_SALT) % PERSONA_COLORS.length]!,
    material: PERSONA_MATERIALS[mix32(base ^ MATERIAL_SALT) % PERSONA_MATERIALS.length]!
  }
}
