import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { PlatformConnectivityResult } from '@shared/platformConnectivity'

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const probeAccountPlatformConnectivityDeduped = vi.hoisted(() =>
  vi.fn<(accountId: string, platformId: string) => Promise<PlatformConnectivityResult>>()
)
const museManagerSpies = vi.hoisted(() => ({
  signOut: vi.fn(async () => undefined),
  cancelLogin: vi.fn(async () => undefined)
}))
const handleDispatchAccountPurged = vi.hoisted(() => vi.fn(async (_accountId: string) => undefined))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel)
    }
  },
  shell: { openExternal: vi.fn() }
}))
vi.mock('./museSessionManager', () => ({
  MuseSessionManager: class {
    onEvent() {}
    destroyAll() {}
    pauseAccountProxy() {
      return () => {}
    }
    isLoginInFlight() {
      return false
    }
    signOut = museManagerSpies.signOut
    cancelLogin = museManagerSpies.cancelLogin
  }
}))
vi.mock('../mcp/dispatchIpc', () => ({ handleDispatchAccountPurged }))
vi.mock('../webContentsViewManager', () => ({ WebContentsViewManager: class {} }))
vi.mock('./accountProxy', () => ({
  applyProxyToPartition: vi.fn(),
  assignProxyPoolToAccounts: vi.fn(),
  clearProxyPool: vi.fn(),
  closeAccountPartitionConnections: vi.fn(),
  getManagedMihomoMeta: vi.fn(),
  getProxyView: vi.fn(),
  importProxyPool: vi.fn(),
  listProxyPool: vi.fn(),
  removeProxyPoolItem: vi.fn(),
  saveProxyConfig: vi.fn(),
  setManagedProxyGuard: vi.fn(),
  testAccountProxy: vi.fn(),
  testProxyPoolItems: vi.fn()
}))
vi.mock('./mihomoManager', () => ({
  assertManagedOwnPortReady: vi.fn(),
  getMihomoStatus: vi.fn(),
  inspectManualProxyAgainstMihomo: vi.fn(),
  listMihomoNodes: vi.fn(),
  probeMihomoBindings: vi.fn(),
  refreshMihomoSubscription: vi.fn(),
  releaseMihomoBindingUnlocked: vi.fn(),
  runWithMihomoLock: vi.fn(),
  saveMihomoConfig: vi.fn(),
  selectMihomoNodeForAccount: vi.fn(),
  setMihomoAccountHooks: vi.fn()
}))
vi.mock('../grok/grokWatchManager', () => ({ rebindGrokAccountWatch: vi.fn() }))
vi.mock('../dot/dotClient', () => ({ rebindDotAccountNetwork: vi.fn() }))
vi.mock('../hark/harkClient', () => ({ cancelHarkWatch: vi.fn() }))
vi.mock('../platformConnectivityProbe', () => ({ probeAccountPlatformConnectivityDeduped }))

import { MUSE_CHANNELS } from '@shared/ipc'
import { attachMuseSessionManager, disposeAllMuseManagers, registerMuseIpc } from './museIpc'

const mainFrame = { id: 1, name: 'main' }
const webContents = { id: 42, mainFrame, isDestroyed: () => false, send: vi.fn() }
let closedListeners: Array<() => void> = []
const win = {
  webContents,
  isDestroyed: () => false,
  on: (event: string, listener: () => void) => {
    if (event === 'closed') closedListeners.push(listener)
  }
} as unknown as BrowserWindow

const okResult: PlatformConnectivityResult = {
  ok: true,
  platformId: 'grok',
  targetHost: 'api2.cursor.sh',
  egress: 'proxy',
  rttMs: 87,
  statusCode: 404,
  statusClass: '4xx',
  checkedAt: 1
}

function invokeConnectivity(event: unknown, accountId: unknown = 'acc-1', platformId: unknown = 'grok'): Promise<unknown> {
  const handler = handlers.get(MUSE_CHANNELS.testPlatformConnectivity)
  if (!handler) throw new Error('testPlatformConnectivity handler not registered')
  return Promise.resolve().then(() => handler(event, accountId, platformId))
}

describe('museIpc testPlatformConnectivity sender guard', () => {
  beforeAll(() => {
    registerMuseIpc()
  })

  beforeEach(() => {
    closedListeners = []
    probeAccountPlatformConnectivityDeduped.mockReset()
    probeAccountPlatformConnectivityDeduped.mockResolvedValue(okResult)
    museManagerSpies.signOut.mockClear()
    museManagerSpies.cancelLogin.mockClear()
    handleDispatchAccountPurged.mockClear()
    attachMuseSessionManager(win, {} as never)
  })

  afterEach(() => {
    for (const listener of closedListeners) listener()
    disposeAllMuseManagers()
  })

  it('rejects a foreign sender, a subframe, a null senderFrame, and an undefined event with zero probes executed', async () => {
    const invalidEvents: Array<[string, unknown]> = [
      ['foreign sender', { sender: { id: 999 }, senderFrame: mainFrame }],
      ['foreign sender spoofing the window id', { sender: { id: webContents.id }, senderFrame: mainFrame }],
      ['subframe', { sender: webContents, senderFrame: { id: 7, name: 'iframe' } }],
      ['null senderFrame', { sender: webContents, senderFrame: null }],
      ['undefined event', undefined]
    ]
    for (const [label, event] of invalidEvents) {
      await expect(invokeConnectivity(event), label).rejects.toThrow('Desktop window required')
    }
    expect(probeAccountPlatformConnectivityDeduped).not.toHaveBeenCalled()
  })

  it('runs the deduped probe for the primary window main frame and validates arguments', async () => {
    const event = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    await expect(invokeConnectivity(event, 'acc-1', 'grok')).resolves.toEqual(okResult)
    expect(probeAccountPlatformConnectivityDeduped).toHaveBeenCalledWith('acc-1', 'grok')

    probeAccountPlatformConnectivityDeduped.mockClear()
    await expect(invokeConnectivity(event, '', 'grok')).rejects.toThrow(TypeError)
    await expect(invokeConnectivity(event, 'acc-1', 123)).rejects.toThrow(TypeError)
    await expect(invokeConnectivity(event, 'a'.repeat(257), 'grok')).rejects.toThrow(TypeError)
    expect(probeAccountPlatformConnectivityDeduped).not.toHaveBeenCalled()
  })

  it('rejects probes after the owning window has closed', async () => {
    for (const listener of closedListeners) listener()
    const event = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    await expect(invokeConnectivity(event)).rejects.toThrow('Desktop window required')
    expect(probeAccountPlatformConnectivityDeduped).not.toHaveBeenCalled()
  })

  it('guards proxy, proxy-pool, external-open, and session-manager handlers with zero side effects', async () => {
    const proxy = await import('./accountProxy')
    const { shell } = await import('electron')
    const invalidEvents: Array<[string, unknown]> = [
      ['foreign sender', { sender: { id: 999 }, senderFrame: mainFrame }],
      ['spoofed sender id', { sender: { id: webContents.id }, senderFrame: mainFrame }],
      ['subframe', { sender: webContents, senderFrame: { id: 'sub' } }],
      ['null senderFrame', { sender: webContents, senderFrame: null }],
      ['undefined event', undefined]
    ]
    const calls: Array<[string, unknown[]]> = [
      [MUSE_CHANNELS.getProxy, ['acc-1']],
      [MUSE_CHANNELS.testProxy, ['acc-1', { mode: 'http', host: '127.0.0.1', port: 8080 }]],
      [MUSE_CHANNELS.listProxyPool, []],
      [MUSE_CHANNELS.testProxyPool, [undefined]],
      [MUSE_CHANNELS.importProxyPool, ['127.0.0.1:8080', 'http']],
      [MUSE_CHANNELS.removeProxyPoolItem, ['id-1']],
      [MUSE_CHANNELS.clearProxyPool, []],
      [MUSE_CHANNELS.openExternal, ['https://muse.ai/']],
      [MUSE_CHANNELS.openHttps, ['https://example.com/']],
      [MUSE_CHANNELS.setProxy, ['acc-1', { mode: 'direct' }]],
      [MUSE_CHANNELS.status, ['acc-1']],
      [MUSE_CHANNELS.rpc, [{ accountId: 'acc-1', method: 'ping' }]]
    ]
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        const handler = handlers.get(channel)
        expect(handler, channel).toBeDefined()
        await expect(Promise.resolve().then(() => handler!(event, ...args)), `${label} -> ${channel}`).rejects.toThrow(
          'Desktop window required'
        )
      }
    }
    expect(proxy.getProxyView).not.toHaveBeenCalled()
    expect(proxy.testAccountProxy).not.toHaveBeenCalled()
    expect(proxy.listProxyPool).not.toHaveBeenCalled()
    expect(proxy.testProxyPoolItems).not.toHaveBeenCalled()
    expect(proxy.importProxyPool).not.toHaveBeenCalled()
    expect(proxy.removeProxyPoolItem).not.toHaveBeenCalled()
    expect(proxy.clearProxyPool).not.toHaveBeenCalled()
    expect(proxy.saveProxyConfig).not.toHaveBeenCalled()
    expect(shell.openExternal).not.toHaveBeenCalled()

    const valid = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    vi.mocked(proxy.testAccountProxy).mockResolvedValueOnce({ ok: true } as never)
    await expect(Promise.resolve().then(() => handlers.get(MUSE_CHANNELS.testProxy)!(valid, 'acc-1'))).resolves.toEqual({
      ok: true
    })
    expect(proxy.testAccountProxy).toHaveBeenCalledWith('acc-1', undefined)
  })

  it('purges Dispatch targets for the account on Muse signOut and cancelLogin, and never for rejected senders (#376 NIT 2)', async () => {
    const valid = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    await Promise.resolve().then(() => handlers.get(MUSE_CHANNELS.signOut)!(valid, 'muse_1'))
    expect(museManagerSpies.signOut).toHaveBeenCalledWith('muse_1')
    expect(handleDispatchAccountPurged).toHaveBeenCalledExactlyOnceWith('muse_1')

    handleDispatchAccountPurged.mockClear()
    await Promise.resolve().then(() => handlers.get(MUSE_CHANNELS.cancelLogin)!(valid, 'muse_2'))
    expect(museManagerSpies.cancelLogin).toHaveBeenCalledWith('muse_2')
    expect(handleDispatchAccountPurged).toHaveBeenCalledExactlyOnceWith('muse_2')

    // Rejected senders and invalid account ids never sign out or purge.
    museManagerSpies.signOut.mockClear()
    handleDispatchAccountPurged.mockClear()
    const foreign = { sender: { id: 999 }, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent
    await expect(Promise.resolve().then(() => handlers.get(MUSE_CHANNELS.signOut)!(foreign, 'muse_1'))).rejects.toThrow(
      'Desktop window required'
    )
    await expect(Promise.resolve().then(() => handlers.get(MUSE_CHANNELS.signOut)!(valid, 42))).rejects.toThrow(TypeError)
    expect(museManagerSpies.signOut).not.toHaveBeenCalled()
    expect(handleDispatchAccountPurged).not.toHaveBeenCalled()
  })
})
