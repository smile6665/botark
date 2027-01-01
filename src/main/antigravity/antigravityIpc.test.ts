import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANTIGRAVITY_CHANNELS } from '@shared/ipc'

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sendAndStreamAntigravityMessage: vi.fn(),
  fetchAntigravityProfile: vi.fn(),
  cancelAntigravityRun: vi.fn(),
  probeAntigravitySession: vi.fn(),
  listAntigravityCookieNames: vi.fn(),
  importAntigravityCredentials: vi.fn(),
  clearStorageData: vi.fn(),
  openAntigravityLoginWindow: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.handlers.set(channel, handler)
    }
  },
  session: {
    fromPartition: () => ({ clearStorageData: mock.clearStorageData })
  }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => `persist:${id}` }))
vi.mock('./antigravityClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./antigravityClient')>()
  return {
    ...actual,
    cancelAntigravityRun: mock.cancelAntigravityRun,
    clearAntigravityAccountState: vi.fn(),
    fetchAntigravityProfile: mock.fetchAntigravityProfile,
    listAntigravityCookieNames: mock.listAntigravityCookieNames,
    probeAntigravitySession: mock.probeAntigravitySession,
    sendAndStreamAntigravityMessage: mock.sendAndStreamAntigravityMessage
  }
})
vi.mock('./antigravityLogin', () => ({
  closeAntigravityLoginWindow: vi.fn(),
  completeAntigravityCredentialImport: vi.fn(),
  onAntigravityLoginEvent: vi.fn(),
  openAntigravityLoginWindow: mock.openAntigravityLoginWindow
}))
vi.mock('./antigravityCredentials', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./antigravityCredentials')>()
  return {
    ...actual,
    importAntigravityCredentials: mock.importAntigravityCredentials,
    withAntigravityCredentials: (_accountId: string, fn: () => unknown) => fn()
  }
})

import { registerAntigravityIpc } from './antigravityIpc'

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

describe('antigravityIpc primary-window mainFrame sender guard', () => {
  beforeAll(() => {
    registerAntigravityIpc(() => primaryWindow as never)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mock.sendAndStreamAntigravityMessage.mockResolvedValue({ cascadeId: 'c1', messageId: 'm1' })
    mock.fetchAntigravityProfile.mockResolvedValue({ email: 'person@example.com' })
    mock.probeAntigravitySession.mockResolvedValue({ signedIn: false })
    mock.listAntigravityCookieNames.mockResolvedValue([])
    mock.importAntigravityCredentials.mockResolvedValue({})
  })

  it('rejects invalid senders on all 8 channels with zero network, credential, or partition side effects', async () => {
    const calls: Array<[string, unknown[]]> = [
      [ANTIGRAVITY_CHANNELS.openLogin, [{ accountId: 'acc-1' }]],
      [ANTIGRAVITY_CHANNELS.importCredentials, [{ accountId: 'acc-1', rawInput: 'SAPISID=x' }]],
      [ANTIGRAVITY_CHANNELS.cancelLogin, ['acc-1']],
      [ANTIGRAVITY_CHANNELS.clearAuth, ['acc-1']],
      [ANTIGRAVITY_CHANNELS.authStatus, ['acc-1']],
      [ANTIGRAVITY_CHANNELS.cancelRun, ['acc-1']],
      [ANTIGRAVITY_CHANNELS.sendMessage, [{ accountId: 'acc-1', conversationId: 'bot-1', text: 'hello' }]],
      [ANTIGRAVITY_CHANNELS.rpc, [{ accountId: 'acc-1', action: 'profile' }]]
    ]
    expect(mock.handlers.size).toBe(8)
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        await expect(invoke(channel, event, ...args), `${label} -> ${channel}`).rejects.toThrow('Desktop window required')
      }
    }
    expect(mock.openAntigravityLoginWindow).not.toHaveBeenCalled()
    expect(mock.importAntigravityCredentials).not.toHaveBeenCalled()
    expect(mock.clearStorageData).not.toHaveBeenCalled()
    expect(mock.probeAntigravitySession).not.toHaveBeenCalled()
    expect(mock.cancelAntigravityRun).not.toHaveBeenCalled()
    expect(mock.sendAndStreamAntigravityMessage).not.toHaveBeenCalled()
    expect(mock.fetchAntigravityProfile).not.toHaveBeenCalled()
  })

  it('allows the primary window main frame to send a message and run rpc', async () => {
    await expect(
      invoke(ANTIGRAVITY_CHANNELS.sendMessage, validEvent, { accountId: 'acc-1', conversationId: 'bot-1', text: 'hello' })
    ).resolves.toEqual({ ok: true, cascadeId: 'c1', messageId: 'm1' })
    expect(mock.sendAndStreamAntigravityMessage).toHaveBeenCalledTimes(1)

    await expect(invoke(ANTIGRAVITY_CHANNELS.rpc, validEvent, { accountId: 'acc-1', action: 'profile' })).resolves.toEqual({
      ok: true,
      status: 200,
      data: { email: 'person@example.com' }
    })
    expect(mock.fetchAntigravityProfile).toHaveBeenCalledWith('acc-1')
  })
})
