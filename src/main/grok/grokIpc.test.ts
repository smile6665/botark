import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { GROK_CHANNELS } from '@shared/ipc'

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  replaceGrokCredentials: vi.fn(),
  clearGrokCredentials: vi.fn(),
  loadGrokCredential: vi.fn(),
  runGrokRpc: vi.fn(),
  openGrokLoginWindow: vi.fn(),
  cancelGrokLogin: vi.fn(),
  cancelAllGrokLogins: vi.fn(),
  handleDispatchAccountPurged: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.handlers.set(channel, handler)
    }
  }
}))
vi.mock('./grokSandAuth', () => ({
  clearGrokCredentials: mock.clearGrokCredentials,
  loadGrokCredential: mock.loadGrokCredential,
  parseAnyGrokCredentialInput: () => ({ accessToken: 'tok', authId: 'slot', selectedTeamId: 'team' }),
  replaceGrokCredentials: mock.replaceGrokCredentials
}))
vi.mock('./grokRpc', () => ({ runGrokRpc: mock.runGrokRpc }))
vi.mock('./grokLogin', () => ({
  cancelAllGrokLogins: mock.cancelAllGrokLogins,
  cancelGrokLogin: mock.cancelGrokLogin,
  onGrokAuthCaptured: vi.fn(),
  openGrokLoginWindow: mock.openGrokLoginWindow
}))
vi.mock('./grokMachineId', () => ({ getOrCreateGrokMachineId: () => 'machine-1' }))
vi.mock('../mcp/dispatchIpc', () => ({ handleDispatchAccountPurged: mock.handleDispatchAccountPurged }))
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: vi.fn(async () => undefined) }))

import { registerGrokIpc } from './grokIpc'

const mainFrame = { id: 'main' }
const webContents = { id: 1, mainFrame, isDestroyed: () => false, once: vi.fn(), off: vi.fn() }
const primaryWindow = { isDestroyed: () => false, webContents }
const validEvent = { sender: webContents, senderFrame: mainFrame }

const invalidEvents: Array<[string, unknown]> = [
  ['foreign sender', { sender: { id: 2, mainFrame }, senderFrame: mainFrame }],
  ['spoofed sender id', { sender: { id: webContents.id, mainFrame }, senderFrame: mainFrame }],
  ['subframe', { sender: webContents, senderFrame: { id: 'sub' } }],
  ['null senderFrame', { sender: webContents, senderFrame: null }],
  ['missing senderFrame', { sender: webContents }],
  ['undefined event', undefined]
]

function invoke(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  const handler = mock.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler for ${channel}`)
  return Promise.resolve().then(() => handler(event, ...args))
}

describe('grokIpc primary-window mainFrame sender guard', () => {
  beforeAll(() => {
    registerGrokIpc(() => primaryWindow as never)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mock.loadGrokCredential.mockResolvedValue({
      tokens: { accessToken: 'tok', authId: 'slot', selectedTeamId: 'team' },
      machineId: 'machine-1'
    })
    mock.runGrokRpc.mockResolvedValue({ ok: true, data: { agents: [] } })
    mock.replaceGrokCredentials.mockImplementation(async (_id, _parse, opts) => {
      const tokens = { accessToken: 'tok', authId: 'slot', selectedTeamId: 'team' }
      opts?.committed?.({ tokens })
      return { tokens }
    })
  })

  it('rejects invalid senders on every channel with zero credential, network, or login side effects', async () => {
    const calls: Array<[string, unknown[]]> = [
      [GROK_CHANNELS.openLogin, [{ accountId: 'acc-1' }]],
      [GROK_CHANNELS.cancelLogin, ['acc-1']],
      [GROK_CHANNELS.setAccessToken, [{ accountId: 'acc-1', accessToken: 'eyJhbGciOiJIUzI1NiJ9.e30.sig' }]],
      [GROK_CHANNELS.clearAuth, ['acc-1']],
      [GROK_CHANNELS.authStatus, ['acc-1']],
      [GROK_CHANNELS.getSession, ['acc-1']],
      [GROK_CHANNELS.rpc, [{ accountId: 'acc-1', op: 'listAgents' }]]
    ]
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        await expect(invoke(channel, event, ...args), `${label} -> ${channel}`).rejects.toThrow('Desktop window required')
      }
    }
    expect(mock.replaceGrokCredentials).not.toHaveBeenCalled()
    expect(mock.clearGrokCredentials).not.toHaveBeenCalled()
    expect(mock.loadGrokCredential).not.toHaveBeenCalled()
    expect(mock.runGrokRpc).not.toHaveBeenCalled()
    expect(mock.openGrokLoginWindow).not.toHaveBeenCalled()
    expect(mock.cancelGrokLogin).not.toHaveBeenCalled()
    expect(mock.handleDispatchAccountPurged).not.toHaveBeenCalled()
  })

  it('allows the primary window main frame to write a token and run rpc', async () => {
    await expect(
      invoke(GROK_CHANNELS.setAccessToken, validEvent, { accountId: 'acc-1', accessToken: 'eyJhbGciOiJIUzI1NiJ9.e30.sig' })
    ).resolves.toMatchObject({ accountId: 'acc-1', signedIn: true, teamId: 'team' })
    expect(mock.replaceGrokCredentials).toHaveBeenCalledTimes(1)

    await expect(invoke(GROK_CHANNELS.rpc, validEvent, { accountId: 'acc-1', op: 'listAgents' })).resolves.toEqual({
      ok: true,
      data: { agents: [] }
    })
    expect(mock.runGrokRpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'listAgents' })
  })

  it('rejects when the primary window is destroyed and accepts once it is live again', async () => {
    let destroyed = true
    const mutableWin = { isDestroyed: () => destroyed, webContents }
    vi.resetModules()
    const fresh = await import('./grokIpc')
    fresh.registerGrokIpc(() => mutableWin as never)
    const setToken = mock.handlers.get(GROK_CHANNELS.setAccessToken)!
    await expect(
      Promise.resolve().then(() => setToken(validEvent, { accountId: 'a', accessToken: 'x' }))
    ).rejects.toThrow('Desktop window required')
    expect(mock.replaceGrokCredentials).not.toHaveBeenCalled()

    destroyed = false
    await expect(
      Promise.resolve().then(() => setToken(validEvent, { accountId: 'a', accessToken: 'x' }))
    ).resolves.toMatchObject({ accountId: 'a', signedIn: true })
    expect(mock.replaceGrokCredentials).toHaveBeenCalledTimes(1)
  })
})
