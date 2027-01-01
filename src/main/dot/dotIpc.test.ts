import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOT_CHANNELS } from '@shared/ipc'

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  getDotAuthStatus: vi.fn(),
  importDotCredentialsFromRaw: vi.fn(),
  clearStoredDotAccount: vi.fn(),
  clearAllStoredDotAccounts: vi.fn(),
  listDots: vi.fn(),
  cancelDotLogin: vi.fn(),
  openDotLoginWindow: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.handlers.set(channel, handler)
    }
  }
}))
vi.mock('./dotClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dotClient')>()
  return {
    ...actual,
    getDotAuthStatus: mock.getDotAuthStatus,
    getDotCredentialRevision: () => 1,
    getStoredDotAccount: () => null,
    importDotCredentialsFromRaw: mock.importDotCredentialsFromRaw,
    clearStoredDotAccount: mock.clearStoredDotAccount,
    clearAllStoredDotAccounts: mock.clearAllStoredDotAccounts,
    listDots: mock.listDots,
    onDotRealtimeEvent: vi.fn()
  }
})
vi.mock('./dotLogin', () => ({
  cancelDotLogin: mock.cancelDotLogin,
  onDotLoginEvent: vi.fn(),
  openDotLoginWindow: mock.openDotLoginWindow
}))

import { registerDotIpc } from './dotIpc'

const mainFrame = { id: 'main' }
const webContents = { id: 1, mainFrame, isDestroyed: () => false }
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

describe('dotIpc primary-window mainFrame sender guard', () => {
  beforeAll(() => {
    registerDotIpc(() => primaryWindow as never)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mock.getDotAuthStatus.mockResolvedValue({ accountId: 'acc-1', signedIn: true })
    mock.importDotCredentialsFromRaw.mockResolvedValue({ planType: 'pro', chatgptAccountId: 'cg-1' })
    mock.listDots.mockResolvedValue([{ id: 'dot-1' }])
  })

  it('rejects invalid senders on every channel with zero token writes, network calls, or login windows', async () => {
    const calls: Array<[string, unknown[]]> = [
      [DOT_CHANNELS.openLogin, [{ accountId: 'acc-1' }]],
      [DOT_CHANNELS.cancelLogin, ['acc-1']],
      [DOT_CHANNELS.authStatus, ['acc-1']],
      [DOT_CHANNELS.importCredentials, [{ accountId: 'acc-1', rawInput: '{"access_token":"secret"}' }]],
      [DOT_CHANNELS.clearAuth, ['acc-1']],
      [DOT_CHANNELS.rpc, [{ accountId: 'acc-1', op: 'listDots' }]]
    ]
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        await expect(invoke(channel, event, ...args), `${label} -> ${channel}`).rejects.toThrow('Desktop window required')
      }
    }
    expect(mock.openDotLoginWindow).not.toHaveBeenCalled()
    expect(mock.cancelDotLogin).not.toHaveBeenCalled()
    expect(mock.getDotAuthStatus).not.toHaveBeenCalled()
    expect(mock.importDotCredentialsFromRaw).not.toHaveBeenCalled()
    expect(mock.clearStoredDotAccount).not.toHaveBeenCalled()
    expect(mock.clearAllStoredDotAccounts).not.toHaveBeenCalled()
    expect(mock.listDots).not.toHaveBeenCalled()
  })

  it('allows the primary window main frame to import credentials and run rpc', async () => {
    await expect(
      invoke(DOT_CHANNELS.importCredentials, validEvent, { accountId: 'acc-1', rawInput: '{"access_token":"secret"}' })
    ).resolves.toMatchObject({ accountId: 'acc-1', signedIn: true })
    expect(mock.importDotCredentialsFromRaw).toHaveBeenCalledTimes(1)

    await expect(invoke(DOT_CHANNELS.rpc, validEvent, { accountId: 'acc-1', op: 'listDots' })).resolves.toEqual({
      ok: true,
      data: [{ id: 'dot-1' }]
    })
    expect(mock.listDots).toHaveBeenCalledWith('acc-1')
  })
})
