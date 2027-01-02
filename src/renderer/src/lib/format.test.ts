import { describe, expect, it, vi } from 'vitest'
import { formatMessageTime, formatMessageTimeFull, previewTextSnippet } from './format'

describe('message timestamp formatters', () => {
  it('reuses Intl.DateTimeFormat instances per locale and options', () => {
    const ts = new Date(2026, 4, 3, 9, 7).getTime()
    const later = ts + 3 * 86_400_000
    const nextYear = ts + 366 * 86_400_000
    // Warm every (locale, options) pair before counting constructions.
    expect(formatMessageTimeFull(ts, 'en')).toBe(new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short' }).format(ts))
    expect(formatMessageTime(ts, 'en', later)).toContain(new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(ts))
    expect(formatMessageTime(ts, 'en', nextYear)).toContain(new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' }).format(ts))

    const construct = vi.spyOn(Intl, 'DateTimeFormat')
    try {
      for (let row = 0; row < 200; row++) {
        formatMessageTimeFull(ts + row, 'en')
        formatMessageTime(ts, 'en', later)
        formatMessageTime(ts, 'en', nextYear)
      }
      expect(construct).not.toHaveBeenCalled()

      // A new locale gets its own cached formatter, then reuses it too.
      formatMessageTimeFull(ts, 'ja')
      formatMessageTimeFull(ts, 'ja')
      expect(construct).toHaveBeenCalledTimes(1)
    } finally {
      construct.mockRestore()
    }
  })
})

describe('previewTextSnippet', () => {
  it('collapses whitespace identically to a full replace for short and multiline text', () => {
    const samples = [
      '',
      '   ',
      'Hello world',
      '  Leading and trailing  ',
      'Line one\n\nLine two\twith\ttabs',
      'Unicode\u3000space\u00a0and\u2028separator',
      '## Heading\n\nParagraph with **bold** and `code`.'
    ]
    for (const sample of samples) {
      expect(previewTextSnippet(sample)).toBe(sample.replace(/\s+/g, ' ').trim())
    }
  })

  it('bounds work on long streaming replies while keeping the exact visible prefix', () => {
    const long = `${'\n'.repeat(2_000)}${'word '.repeat(200)}${' '.repeat(5_000)}tail ${'x'.repeat(50_000)}`
    const full = long.replace(/\s+/g, ' ').trim()
    const snippet = previewTextSnippet(long, 200)
    expect(snippet).toBe(full.slice(0, 200).trimEnd())
    expect(full.startsWith(snippet)).toBe(true)
  })
})
