import type { Frame, Rgb } from '@meowsora/bloub-core'

/**
 * Side length of Bloub's square viewBox in reference radii (`DESIGN_SIZE / DESIGN_RADIUS`
 * in `@meowsora/bloub-core`). Mirrors the WebGL flat shader's projection so an SVG
 * frame sampled from `createEngine()` lines up with `<BloubBot>` pixel-for-pixel.
 */
export const BLOUB_VIEW_EXTENT = 3.05

const VIEW_CENTER = BLOUB_VIEW_EXTENT / 2
const RAD_TO_DEG = 180 / Math.PI
const TAU = Math.PI * 2

export interface BloubSvgPaths {
  /** SVG transform mapping body space into the `0 0 3.05 3.05` viewBox. */
  readonly groupTransform: string
  readonly bodyPath: string
  readonly eyePaths: readonly string[]
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function rgbToCss([r, g, b]: Rgb): string {
  const to255 = (channel: number) => Math.max(0, Math.min(255, Math.round(channel * 255)))
  return `rgb(${to255(r)} ${to255(g)} ${to255(b)})`
}

/** Interpolate a radius between the two nearest angular samples (matches `radiusAt` in bloub-core). */
function radiusAt(radii: readonly number[], angle: number): number {
  const length = radii.length
  if (length === 0) return 0
  const wrapped = ((angle / TAU) % 1 + 1) % 1
  const position = wrapped * length
  const index = Math.floor(position)
  const from = radii[index % length]!
  const to = radii[(index + 1) % length]!
  return from + (to - from) * (position - index)
}

/**
 * Convert a sampled Bloub `Frame` into SVG path data. The WebGL shader projects
 * `world = R(roll) * S(scaleX, scaleY) * p + (x, y)` and centers it in the
 * viewport with y pointing down, which is exactly SVG's
 * `translate(cx + x, cy + y) rotate(rollDeg) scale(scaleX, scaleY)`.
 */
export function frameToSvgPaths(frame: Frame, radialSteps = 64): BloubSvgPaths {
  const steps = Math.max(8, Math.floor(radialSteps))
  const { x, y, scaleX, scaleY, roll } = frame.transform
  const groupTransform = `translate(${round(VIEW_CENTER + x)} ${round(VIEW_CENTER + y)}) rotate(${round(roll * RAD_TO_DEG)}) scale(${round(scaleX)} ${round(scaleY)})`

  const radii = frame.body.radii
  let bodyPath = ''
  for (let i = 0; i < steps; i++) {
    const angle = (i / steps) * TAU
    const radius = radiusAt(radii, angle)
    const px = round(Math.cos(angle) * radius)
    const py = round(Math.sin(angle) * radius)
    bodyPath += `${i === 0 ? 'M' : 'L'}${px} ${py}`
  }
  bodyPath += 'Z'

  const eyePaths = frame.eyes
    .filter((eye) => eye.points.length > 0)
    .map((eye) => {
      let path = ''
      for (let i = 0; i < eye.points.length; i++) {
        const point = eye.points[i]!
        path += `${i === 0 ? 'M' : 'L'}${round(point.x)} ${round(point.y)}`
      }
      return `${path}Z`
    })

  return { groupTransform, bodyPath, eyePaths }
}

export interface BloubSvgColors {
  readonly body: Rgb
  readonly eyes: Rgb
}

/** Serialize a frame to standalone SVG markup (useful for caching or data URLs). */
export function frameToSvgMarkup(frame: Frame, colors: BloubSvgColors, size: number, radialSteps = 64): string {
  const { groupTransform, bodyPath, eyePaths } = frameToSvgPaths(frame, radialSteps)
  const bodyFill = rgbToCss(colors.body)
  const eyeFill = rgbToCss(colors.eyes)
  const eyes = eyePaths.map((d) => `<path d="${d}" fill="${eyeFill}"/>`).join('')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" ` +
    `viewBox="0 0 ${BLOUB_VIEW_EXTENT} ${BLOUB_VIEW_EXTENT}">` +
    `<g transform="${groupTransform}"><path d="${bodyPath}" fill="${bodyFill}"/>${eyes}</g></svg>`
  )
}
