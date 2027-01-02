import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))

describe('museWanted', () => {
  it('connects only while used, in a turn, or when kept online', async () => {
    const { museWanted, MUSE_IDLE_MS } = await import('./museBackgroundOnline')
    const now = 1_000_000_000
    expect(museWanted({ backgroundOnline: false, turnActive: false, lastUseAt: undefined, now })).toBe(false)
    expect(museWanted({ backgroundOnline: false, turnActive: false, lastUseAt: now - 60_000, now })).toBe(true)
    expect(museWanted({ backgroundOnline: false, turnActive: false, lastUseAt: now - MUSE_IDLE_MS, now })).toBe(false)
    expect(museWanted({ backgroundOnline: false, turnActive: true, lastUseAt: undefined, now })).toBe(true)
    expect(museWanted({ backgroundOnline: true, turnActive: false, lastUseAt: undefined, now })).toBe(true)
  })
})
