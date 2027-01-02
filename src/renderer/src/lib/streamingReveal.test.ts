import { describe, expect, it } from 'vitest'
import {
  advanceStreamingReveal,
  commonPrefix,
  revealStreamingText,
  splitGraphemes,
  streamingRevealBudget
} from './streamingReveal'

describe('streamingReveal', () => {
  it('splits Chinese, emoji, and combining marks without tearing surrogate pairs', () => {
    expect(splitGraphemes('你好')).toEqual(['你', '好'])
    expect(splitGraphemes('A👨‍👩‍👧B').join('')).toBe('A👨‍👩‍👧B')
    expect(splitGraphemes('e\u0301')).toEqual(['e\u0301'])
  })

  it('keeps a shared prefix when a snapshot rewrites the tail', () => {
    expect(commonPrefix('Hello world', 'Hello Muse')).toBe('Hello ')
    expect(advanceStreamingReveal('Hello world', 'Hello Muse', 2)).toBe('Hello Mu')
  })

  it('reveals appended snapshots gradually and never drops the final characters', () => {
    let shown = ''
    const target = '流式输出要跟手。'
    const frames: string[] = []
    while (shown !== target) {
      shown = revealStreamingText(shown, target)
      frames.push(shown)
      expect(target.startsWith(shown)).toBe(true)
    }
    expect(frames.length).toBeGreaterThan(1)
    expect(frames.at(-1)).toBe(target)
  })

  it('finishes the remaining tail faster after the stream ends', () => {
    expect(streamingRevealBudget('Hello', 'Hello world!!', true)).toBeGreaterThan(
      streamingRevealBudget('Hello', 'Hello world!!')
    )
    expect(revealStreamingText('Hello world', 'Hello world', true)).toBe('Hello world')
  })
})
