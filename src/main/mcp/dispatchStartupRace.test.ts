import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  spawn: vi.fn(),
  runGrokRpc: vi.fn()
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: mocks.spawn
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (p: import('node:fs').PathLike) => /cloudflared(?:\.exe)?$/i.test(String(p)) || actual.existsSync(p)
  }
})

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false, isPackaged: false },
  session: { fromPartition: () => ({ setProxy: vi.fn(async () => undefined) }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8').slice(4), shouldReEncrypt: false })
  }
}))

vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:bothub-account-${id}`
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  handleDispatchAccountPurged,
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from './dispatchIpc'

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }
let registeredHandler: ((event: unknown, request: DispatchMcpRequest) => Promise<unknown>) | undefined

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  registeredHandler ??= mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!registeredHandler) throw new Error('IPC handler not registered')
  return registeredHandler({ sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

function makeTunnelToken(): string {
  return Buffer.from(
    JSON.stringify({
      a: '0123456789abcdef0123456789abcdef',
      t: '11111111-2222-4333-8444-555555555555',
      s: Buffer.alloc(32, 9).toString('base64')
    }),
    'utf8'
  ).toString('base64')
}

type FakeChild = EventEmitter & {
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
  exitCode: number | null
  signalCode: string | null
  killed: boolean
}

function fakeChild(): FakeChild {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn(function (this: FakeChild, sig?: string) {
      this.killed = true
      if (sig === 'SIGKILL') this.exitCode = 137
      return true
    })
  }) as FakeChild
  mocks.spawn.mockReturnValueOnce(proc)
  return proc
}

describe('Dispatch connector mid-startup cancellation regressions (#247 review)', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-race-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.spawn.mockReset()
    mocks.runGrokRpc.mockReset()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopDispatchConnector({ awaitPending: true })
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    await rm(tempDir, { recursive: true, force: true })
  })

  async function beginNamedStartup(proc: FakeChild): Promise<{ starting: Promise<DispatchMcpStateView>; localUrl: string }> {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({
      op: 'setNamedTunnelConfig',
      publicUrl: 'https://mcp.example.com',
      tunnelToken: makeTunnelToken()
    })
    await ipc({ op: 'setTunnelMode', mode: 'named' })
    const starting = ipc({ op: 'start' })
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1))
    const args = mocks.spawn.mock.calls[0]![1] as string[]
    const localUrl = args[args.indexOf('--url') + 1]!
    expect(localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((await fetch(`${localUrl}/healthz`)).status).toBe(200)
    expect(proc.kill).not.toHaveBeenCalled()
    return { starting, localUrl }
  }

  it('Stop during named-tunnel startup immediately kills cloudflared and closes the HTTP listener', async () => {
    const proc = fakeChild()
    const { starting, localUrl } = await beginNamedStartup(proc)

    const stopped = await ipc({ op: 'stop' })
    expect(stopped.runtime.running).toBe(false)
    expect(proc.kill).toHaveBeenCalled()
    await expect(fetch(`${localUrl}/healthz`)).rejects.toThrow()

    const result = await starting
    expect(result.runtime.running).toBe(false)

    proc.stderr.write('2026-12-21T00:00:02Z INF Registered tunnel connection connIndex=0\n')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await ipc({ op: 'getState' })).runtime.running).toBe(false)
  })

  it('switching tunnel mode Off or purging an account mid-startup kills cloudflared and closes the listener', async () => {
    const proc1 = fakeChild()
    const first = await beginNamedStartup(proc1)
    const toggled = await ipc({ op: 'setTunnelMode', mode: 'off' })
    expect(toggled.runtime.running).toBe(false)
    expect(proc1.kill).toHaveBeenCalled()
    await expect(fetch(`${first.localUrl}/healthz`)).rejects.toThrow()
    await first.starting

    await ipc({ op: 'setTunnelMode', mode: 'quick' })
    const proc2 = fakeChild()
    const startingQuick = ipc({ op: 'start' })
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
    const quickArgs = mocks.spawn.mock.calls[1]![1] as string[]
    const quickUrl = quickArgs[quickArgs.indexOf('--url') + 1]!
    expect((await fetch(`${quickUrl}/healthz`)).status).toBe(200)

    await handleDispatchAccountPurged('acc-1')
    expect(proc2.kill).toHaveBeenCalled()
    await expect(fetch(`${quickUrl}/healthz`)).rejects.toThrow()
    expect((await startingQuick).runtime.running).toBe(false)
  })

  it('quit-path stopDispatchConnector({ awaitPending: true }) kills cloudflared and settles the pending startup', async () => {
    const proc = fakeChild()
    const { starting, localUrl } = await beginNamedStartup(proc)
    await stopDispatchConnector({ awaitPending: true })
    expect(proc.kill).toHaveBeenCalled()
    await expect(fetch(`${localUrl}/healthz`)).rejects.toThrow()
    // The pending startup itself settled (a regression that waited for the tunnel
    // startup timeout instead of aborting would exceed this test's own timeout).
    expect((await starting).runtime.running).toBe(false)
  })
})
