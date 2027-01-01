import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, session: {}, ipcMain: {}, webContents: {}, net: {}, shell: {}, dialog: {}, nativeTheme: {}, screen: {} }))

describe('coalesce', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('runs the first call now and folds a burst into one trailing run', async () => {
    const { coalesce } = await import('./museSessionManager')
    const run = vi.fn()
    const call = coalesce(15_000, run)
    call()
    expect(run).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 20; i++) call()
    expect(run).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(15_000)
    expect(run).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(60_000)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('cancel drops the pending run', async () => {
    const { coalesce } = await import('./museSessionManager')
    const run = vi.fn()
    const call = coalesce(1000, run)
    call()
    call()
    call.cancel()
    vi.advanceTimersByTime(5000)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
