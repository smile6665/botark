/** Grapheme-aware helpers that turn bursty stream snapshots into a steady reveal. */

const graphemeSegmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

export function splitGraphemes(text: string): string[] {
  if (!text) return []
  if (graphemeSegmenter) return [...graphemeSegmenter.segment(text)].map((part) => part.segment)
  return Array.from(text)
}

export function commonPrefix(a: string, b: string): string {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1
  if (index > 0 && index < a.length && (a.charCodeAt(index - 1) & 0xfc00) === 0xd800) index -= 1
  return a.slice(0, index)
}

/** How many graphemes to reveal this frame so a burst catches up in about 10 frames. */
export function streamingRevealBudget(displayed: string, target: string, finishing = false): number {
  const shown = target.startsWith(displayed) ? displayed : commonPrefix(displayed, target)
  const backlog = splitGraphemes(target.slice(shown.length)).length
  if (backlog <= 0) return 0
  if (finishing) return Math.min(backlog, Math.max(8, Math.ceil(backlog / 4)))
  return Math.min(36, Math.max(2, Math.ceil(backlog / 10)))
}

export function advanceStreamingReveal(displayed: string, target: string, maxGraphemes: number): string {
  if (!target) return ''
  if (displayed === target) return target
  const prefix = target.startsWith(displayed) ? displayed : commonPrefix(displayed, target)
  if (prefix === target) return target
  const next = splitGraphemes(target.slice(prefix.length))
  const take = Math.min(next.length, Math.max(1, maxGraphemes))
  return prefix + next.slice(0, take).join('')
}

export function revealStreamingText(displayed: string, target: string, finishing = false): string {
  return advanceStreamingReveal(displayed, target, streamingRevealBudget(displayed, target, finishing))
}
