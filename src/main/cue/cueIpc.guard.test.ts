import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CUE_CHANNELS } from '@shared/ipc'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  roster: vi.fn(),
  callCueApi: vi.fn(),
  persistTokens: vi.fn(),
  clearCueAccountAuth: vi.fn(),
  openCueLoginWindow: vi.fn(),
  cancelCueLogin: vi.fn(),
  loadTokens: vi.fn(),
  parseInput: vi.fn(),
  verifyApiKey: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      fixture.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      fixture.handlers.delete(channel)
    }
  }
}))
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: vi.fn(async () => undefined) }))
vi.mock('./cueDeviceId', () => ({ getOrCreateCueDeviceId: () => 'dev_guard_1' }))
vi.mock('./cueDesktopHandoff', () => ({ onCueHandoffSignedIn: vi.fn(), revokeCueLoginNonce: vi.fn() }))
vi.mock('./cueLogin', () => ({
  cancelCueLogin: fixture.cancelCueLogin,
  closeCueLoginWindow: vi.fn(),
  onCueLoginEvent: vi.fn(),
  openCueLoginWindow: fixture.openCueLoginWindow,
  tryCapturePartitionCookies: vi.fn(async () => ({ captured: false }))
}))
vi.mock('./cueWatchManager', () => ({
  emitCueWatchEvent: vi.fn(),
  ensureCueAccountWatch: vi.fn(),
  setCueWatchEventEmitter: vi.fn(),
  stopCueAccountWatch: vi.fn()
}))
vi.mock('./cueAuth', () => ({
  clearCueAccountAuth: fixture.clearCueAccountAuth,
  currentCueAuthForIdentity: (auth: unknown) => auth,
  getCueCredentialRevision: () => Symbol.for('cue_guard_rev'),
  hasValidCueAuth: vi.fn(async () => true),
  importCueCredentials: vi.fn(),
  listSavedCueAccountIds: () => [],
  loadCueTokens: fixture.loadTokens,
  parseAnyCueCredentialInput: fixture.parseInput,
  persistCueTokens: fixture.persistTokens
}))
vi.mock('./cueClient', () => ({
  callCueApi: fixture.callCueApi,
  downloadCueMedia: vi.fn(),
  fetchCueAgents: fixture.roster,
  fetchCueAgentById: vi.fn(),
  fetchCueQuota: vi.fn(),
  fetchCueSessionHistory: vi.fn(),
  verifyCueNativeCredentials: vi.fn()
}))
vi.mock('./cueChatSocket', () => ({
  cancelCueNativeTurn: vi.fn(),
  sendCueNativeMessage: vi.fn(),
  syncCueWatchedSessions: vi.fn()
}))
vi.mock('./cueOpenApi', () => ({
  runCueOpenApi: vi.fn(),
  stopCueOpenApiTask: vi.fn(),
  uploadCueOpenApiAttachment: vi.fn(),
  verifyCueApiKey: fixture.verifyApiKey
}))

import { registerCueIpc } from './cueIpc'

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
  const handler = fixture.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler for ${channel}`)
  return Promise.resolve().then(() => handler(event, ...args))
}

describe('cueIpc primary-window mainFrame sender guard', () => {
  beforeAll(() => {
    registerCueIpc(() => primaryWindow as never)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    fixture.loadTokens.mockResolvedValue({ accessToken: 'tok', authKind: 'session' })
    fixture.roster.mockResolvedValue({ ok: true, status: 200, agents: [] })
    fixture.parseInput.mockReturnValue({ apiKey: 'sk-manus-good', authKind: 'api-key' })
    fixture.verifyApiKey.mockResolvedValue({ ok: true })
    fixture.persistTokens.mockResolvedValue(undefined)
  })

  it('rejects invalid senders on all 7 channels with zero token, network, or login side effects', async () => {
    const calls: Array<[string, unknown[]]> = [
      [CUE_CHANNELS.openLogin, [{ accountId: 'acc-1' }]],
      [CUE_CHANNELS.cancelLogin, ['acc-1']],
      [CUE_CHANNELS.importCredentials, [{ accountId: 'acc-1', credential: 'sk-manus-bad' }]],
      [CUE_CHANNELS.clearAuth, ['acc-1']],
      [CUE_CHANNELS.authStatus, ['acc-1']],
      [CUE_CHANNELS.getSession, ['acc-1']],
      [CUE_CHANNELS.rpc, [{ accountId: 'acc-1', op: 'health' }]]
    ]
    expect(fixture.handlers.size).toBe(7)
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        await expect(invoke(channel, event, ...args), `${label} -> ${channel}`).rejects.toThrow('Desktop window required')
      }
    }
    expect(fixture.openCueLoginWindow).not.toHaveBeenCalled()
    expect(fixture.cancelCueLogin).not.toHaveBeenCalled()
    expect(fixture.persistTokens).not.toHaveBeenCalled()
    expect(fixture.clearCueAccountAuth).not.toHaveBeenCalled()
    expect(fixture.loadTokens).not.toHaveBeenCalled()
    expect(fixture.roster).not.toHaveBeenCalled()
    expect(fixture.callCueApi).not.toHaveBeenCalled()
  })

  it('allows the primary window main frame to read auth status and run rpc', async () => {
    await expect(invoke(CUE_CHANNELS.authStatus, validEvent, 'acc-1')).resolves.toMatchObject({
      accountId: 'acc-1',
      signedIn: true
    })
    await expect(invoke(CUE_CHANNELS.rpc, validEvent, { accountId: 'acc-1', op: 'health' })).resolves.toMatchObject({
      ok: true,
      data: { status: 'online' }
    })
    expect(fixture.roster).toHaveBeenCalledWith('acc-1', { limit: 1 })
  })
})
