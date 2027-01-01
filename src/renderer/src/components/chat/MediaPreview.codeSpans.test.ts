import { describe, expect, it, vi } from 'vitest'
import { getMessageMedia } from './MediaPreview'

/** Straightforward CommonMark single-line code-span matcher used as a parity oracle. */
function referenceExtractedPaths(line: string): string[] {
  const runs: Array<{ start: number; end: number; length: number }> = []
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1
      continue
    }
    let end = i + 1
    while (line[end] === '`') end += 1
    runs.push({ start: i, end, length: end - i })
    i = end
  }
  const consumed = new Array<boolean>(runs.length).fill(false)
  let stripped = ''
  let cursor = 0
  for (let r = 0; r < runs.length; r += 1) {
    if (consumed[r]) continue
    const open = runs[r]!
    let partner = -1
    for (let k = r + 1; k < runs.length; k += 1) {
      if (!consumed[k] && runs[k]!.length === open.length) {
        partner = k
        break
      }
    }
    if (partner < 0) continue
    stripped += line.slice(cursor, open.start)
    for (let k = r; k <= partner; k += 1) consumed[k] = true
    cursor = runs[partner]!.end
  }
  stripped += line.slice(cursor)
  return [...new Set([...stripped.matchAll(/!\[[^\]]*\]\((workspace\/[^)]+)\)/g)].map((m) => m[1]!))]
}

describe('inline code span stripping parity & linear-time scaling', () => {
  it('matches exact-length CommonMark code-span pairing across mixed and unmatched backtick runs', () => {
    const cases = [
      '`![a](workspace/a.png)` ![b](workspace/b.png)',
      '``![a](workspace/a.png)` ![b](workspace/b.png)',
      '`unmatched ``![a](workspace/a.png)`` ![b](workspace/b.png)',
      '``outer `![a](workspace/a.png)` inner`` ![b](workspace/b.png)',
      '`one `![a](workspace/a.png)` trailing `',
      '```not-a-fence-inline``` ![b](workspace/b.png)',
      '```` `` ` ![a](workspace/a.png) ` `` ```` ![b](workspace/b.png)',
      '`a ``b ```c `![a](workspace/a.png) ![b](workspace/b.png)'
    ]
    for (const body of cases) {
      const text = `prose ${body}`
      expect(getMessageMedia({ role: 'bot', text }).map((p) => p.path), text).toEqual(referenceExtractedPaths(text))
    }
  })

  it('matches the reference matcher on seeded randomized backtick-run lines', () => {
    let seed = 0x5eed1234
    const rand = (n: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed % n
    }
    const tokens = ['`', '``', '```', '````', 'x', ' ', '![p](workspace/p.png)', '![q](workspace/q.png)', '[t](workspace/t.md)']
    for (let trial = 0; trial < 250; trial += 1) {
      const parts: string[] = []
      const count = 5 + rand(30)
      for (let k = 0; k < count; k += 1) parts.push(tokens[rand(tokens.length)]!)
      const line = `prose ${parts.join('')}`
      expect(getMessageMedia({ role: 'bot', text: line }).map((p) => p.path), line).toEqual(referenceExtractedPaths(line))
    }
  })

  it('extracts media in a single indexed pass on a 300+ KB adversarial line of distinct backtick-run lengths', () => {
    const buildAdversarial = (maxRun: number) => {
      const parts: string[] = ['prose ![before](workspace/before.png) ']
      for (let len = 1; len <= maxRun; len += 1) {
        parts.push('`'.repeat(len), ' x ')
      }
      parts.push('![real](workspace/real.png)')
      return parts.join('')
    }
    const adversarial = buildAdversarial(780)
    expect(adversarial.length).toBeGreaterThan(300_000)

    getMessageMedia({ role: 'bot', text: 'warmup `![a](workspace/a.png)`' })
    // Structural guard: runs are indexed by length in one pass, so the scanner
    // never searches the remainder with `indexOf` for a closing backtick run.
    const indexOfSpy = vi.spyOn(String.prototype, 'indexOf')
    let partsOut: ReturnType<typeof getMessageMedia>
    let backtickSearches: number
    try {
      partsOut = getMessageMedia({ role: 'bot', text: adversarial })
      backtickSearches = indexOfSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('`')
      ).length
    } finally {
      indexOfSpy.mockRestore()
    }

    expect(partsOut.map((p) => p.path)).toEqual(['workspace/before.png', 'workspace/real.png'])
    expect(backtickSearches).toBe(0)
  })
})
