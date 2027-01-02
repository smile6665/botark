import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  runGrokRpc: vi.fn(),
  startTunnel: vi.fn()
}))

vi.mock('./cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: mocks.startTunnel,
  startCloudflaredNamedTunnel: vi.fn(),
  stopCloudflaredTunnel: vi.fn((proc: { kill?: () => void }) => proc?.kill?.())
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false }
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  hashDispatchToken
} from './dispatchServer'
import {
  maybeStartDispatchConnectorFromEnv,
  readDispatchServerEnvConfig,
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchIdleTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from './dispatchIpc'

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }

let registeredHandler: ((event: unknown, request: DispatchMcpRequest) => Promise<unknown>) | undefined

function ipc(
  request: DispatchMcpRequest,
  eventOverride?: { sender: unknown; senderFrame: unknown }
): Promise<DispatchMcpStateView> {
  registeredHandler ??= mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!registeredHandler) throw new Error('IPC handler not registered')
  return registeredHandler(eventOverride ?? { sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

describe('dispatch MCP IPC controller', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-ipc-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string }) => {
      if (req.op === 'listAgents') {
        return {
          ok: true,
          data: {
            agents: [
              { agentId: 'agent-1', name: 'Research Bot', description: 'Finds sources' },
              { agentId: 'agent-2', name: 'Writer Bot', description: 'Drafts docs' }
            ]
          }
        }
      }
      if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_1' } }
      if (req.op === 'sendUserMessage') return { ok: true }
      if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: 'Task complete' }] } }
      return { ok: true, data: {} }
    })
    mocks.startTunnel.mockReset()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    setDispatchIdleTimeoutMs(15 * 60 * 1000)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    setDispatchIdleTimeoutMs(15 * 60 * 1000)
    setDispatchApprovalTimeoutMs(60_000)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('rejects IPC calls from non-main frames or foreign senders', async () => {
    await expect(ipc({ op: 'getState' }, { sender: {}, senderFrame: sender.mainFrame })).rejects.toThrow(
      'Desktop window required'
    )
    await expect(ipc({ op: 'getState' }, { sender, senderFrame: {} })).rejects.toThrow('Desktop window required')
  })

  it('requires an allowlist and user consent before starting, and auto-closes when idle', async () => {
    const empty = await ipc({ op: 'start' })
    expect(empty.runtime.running).toBe(false)
    expect(empty.runtime.error).toBeTruthy()
    expect(mocks.confirm).not.toHaveBeenCalled()

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    setDispatchTunnelEnabled(true)
    await ipc({ op: 'setTunnelMode', mode: 'quick' })
    mocks.confirm.mockClear()
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    const canceled = await ipc({ op: 'start' })
    expect(canceled.runtime.running).toBe(false)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    setDispatchTunnelEnabled(false)
    setDispatchIdleTimeoutMs(80)
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(started.token).toMatch(/^[A-Za-z0-9_-]{43}$/)

    await new Promise((resolve) => setTimeout(resolve, 150))
    const after = await ipc({ op: 'getState' })
    expect(after.runtime.running).toBe(false)
  })

  it('rotates tokens and invalidates the previous token immediately', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await ipc({ op: 'start' })
    const firstToken = started.token!

    const beforeRotate = await fetch(started.runtime.mcpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstToken}` },
      body: '{}'
    })
    expect(beforeRotate.status).not.toBe(401)

    const rotated = await ipc({ op: 'rotateToken' })
    expect(rotated.token).toBeTruthy()
    expect(rotated.token).not.toBe(firstToken)

    const oldTokenRes = await fetch(started.runtime.mcpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstToken}` },
      body: '{}'
    })
    expect(oldTokenRes.status).toBe(401)

    const revealed = await ipc({ op: 'revealToken' })
    expect(revealed.token).toBe(rotated.token)
  })

  it('does not leave the connector running when stopped while tunnel startup is pending', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    setDispatchTunnelEnabled(true)
    await ipc({ op: 'setTunnelMode', mode: 'quick' })
    mocks.confirm.mockClear()
    let resolveConfirm!: (value: { response: number }) => void
    mocks.confirm.mockImplementationOnce(() => new Promise((resolve) => { resolveConfirm = resolve }))

    const startingDuringConfirm = ipc({ op: 'start' })
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    await ipc({ op: 'stop' })
    resolveConfirm({ response: 1 })
    expect((await startingDuringConfirm).runtime.running).toBe(false)
    expect(mocks.startTunnel).not.toHaveBeenCalled()

    const kill = vi.fn()
    let resolveTunnel!: (handle: unknown) => void
    mocks.startTunnel.mockImplementationOnce(() => new Promise((resolve) => { resolveTunnel = resolve }))
    const startingDuringTunnel = ipc({ op: 'start' })
    await vi.waitFor(() => expect(mocks.startTunnel).toHaveBeenCalledTimes(1))
    const stopped = await ipc({ op: 'stop' })
    expect(stopped.runtime.running).toBe(false)

    resolveTunnel({
      publicUrl: 'https://fixture.trycloudflare.com',
      proc: { kill, once: vi.fn(), exitCode: null }
    })
    const late = await startingDuringTunnel
    expect(late.runtime.running).toBe(false)
    expect(kill).toHaveBeenCalledTimes(1)
    expect((await ipc({ op: 'getState' })).runtime.running).toBe(false)
  })

  it('enabling the connector from Settings defaults to local-only and never spawns cloudflared', async () => {
    setDispatchTunnelEnabled(true)
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })

    const initial = await ipc({ op: 'getState' })
    expect(initial.config.tunnelMode).toBe('off')
    expect(initial.config.publicTunnelOptIn).toBe(false)

    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.tunnelMode).toBe('off')
    expect(started.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(mocks.startTunnel).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Bearer auth is still enforced on the loopback listener.
    const unauth = await fetch(started.runtime.mcpUrl!, { method: 'POST', body: '{}' })
    expect(unauth.status).toBe(401)
    const authed = await fetch(started.runtime.mcpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${started.token!}` },
      body: '{}'
    })
    expect(authed.status).not.toBe(401)

    // Stopping and re-enabling the connector without opt-in stays local-only.
    await ipc({ op: 'stop' })
    const restarted = await ipc({ op: 'start' })
    expect(restarted.runtime.running).toBe(true)
    expect(restarted.runtime.tunnelMode).toBe('off')
    expect(restarted.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(mocks.startTunnel).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('requires explicit opt-in with informed confirmation for public quick tunnel and respects stored preference across restarts', async () => {
    setDispatchTunnelEnabled(true)
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })

    // 1. Declining the risk confirmation keeps local-only mode and never opens a tunnel.
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    const declined = await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(declined.config.tunnelMode).toBe('off')
    expect(declined.config.publicTunnelOptIn).toBe(false)
    const dialogOpts = mocks.confirm.mock.calls[0]![1] as {
      message: string
      detail: string
      buttons: string[]
      defaultId: number
      cancelId: number
    }
    expect(dialogOpts.message).toContain('public Cloudflare tunnel')
    expect(dialogOpts.detail).toContain('public internet')
    expect(dialogOpts.detail).toContain('Bearer token')
    expect(dialogOpts.detail).toContain('closes automatically')
    expect(dialogOpts.buttons).toContain('Expose via public Cloudflare tunnel')
    expect(dialogOpts.defaultId).toBe(0)
    expect(dialogOpts.cancelId).toBe(0)

    const localStart = await ipc({ op: 'start' })
    expect(localStart.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(mocks.startTunnel).not.toHaveBeenCalled()
    await ipc({ op: 'stop' })

    // 2. Confirming the risk dialog persists explicit opt-in and starts the public quick tunnel.
    mocks.confirm.mockResolvedValueOnce({ response: 1 })
    const optedIn = await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(optedIn.config.tunnelMode).toBe('quick')
    expect(optedIn.config.publicTunnelOptIn).toBe(true)

    const kill1 = vi.fn()
    mocks.startTunnel.mockResolvedValueOnce({
      publicUrl: 'https://optin-1.trycloudflare.com',
      proc: { kill: kill1, once: vi.fn(), exitCode: null }
    })
    mocks.confirm.mockClear()
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.tunnelMode).toBe('quick')
    expect(started.runtime.mcpUrl).toBe('https://optin-1.trycloudflare.com/mcp')
    expect(mocks.startTunnel).toHaveBeenCalledTimes(1)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect((mocks.confirm.mock.calls[0]![1] as { detail: string }).detail).toContain('public internet')

    // 3. Disabling then re-enabling the connector respects the stored explicit preference.
    await ipc({ op: 'stop' })
    expect(kill1).toHaveBeenCalledTimes(1)

    const kill2 = vi.fn()
    mocks.startTunnel.mockResolvedValueOnce({
      publicUrl: 'https://optin-2.trycloudflare.com',
      proc: { kill: kill2, once: vi.fn(), exitCode: null }
    })
    mocks.confirm.mockClear()
    const restarted = await ipc({ op: 'start' })
    expect(restarted.runtime.running).toBe(true)
    expect(restarted.runtime.mcpUrl).toBe('https://optin-2.trycloudflare.com/mcp')
    expect(mocks.startTunnel).toHaveBeenCalledTimes(2)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // 4. Switching tunnel mode Off kills the tunnel and revokes opt-in, so returning to quick re-prompts.
    const switchedOff = await ipc({ op: 'setTunnelMode', mode: 'off' })
    expect(switchedOff.runtime.running).toBe(false)
    expect(kill2).toHaveBeenCalledTimes(1)
    expect(switchedOff.config.tunnelMode).toBe('off')
    expect(switchedOff.config.publicTunnelOptIn).toBe(false)

    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    const declinedAgain = await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(declinedAgain.config.tunnelMode).toBe('off')
    expect(declinedAgain.config.publicTunnelOptIn).toBe(false)
  })

  it('migrates a legacy implicit quick-tunnel config to local-only with a Settings notice and never auto-opens a tunnel', async () => {
    await writeFile(
      join(tempDir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        tunnelMode: 'quick',
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
      }),
      'utf8'
    )
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)

    const loaded = await ipc({ op: 'getState' })
    expect(loaded.config.tunnelMode).toBe('off')
    expect(loaded.config.publicTunnelOptIn).toBe(false)
    expect(loaded.config.legacyQuickTunnelNotice).toBe(true)

    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.tunnelMode).toBe('off')
    expect(started.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(mocks.startTunnel).not.toHaveBeenCalled()
    expect(mocks.confirm).not.toHaveBeenCalled()
    await ipc({ op: 'stop' })

    // Explicit opt-in clears the migration notice.
    mocks.confirm.mockResolvedValueOnce({ response: 1 })
    const opted = await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(opted.config.tunnelMode).toBe('quick')
    expect(opted.config.publicTunnelOptIn).toBe(true)
    expect(opted.config.legacyQuickTunnelNotice).toBeUndefined()
  })

  it('persists dismissLegacyTunnelNotice across reloads without changing tunnel mode, opt-in, or starting a tunnel', async () => {
    await writeFile(
      join(tempDir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        tunnelMode: 'quick',
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
      }),
      'utf8'
    )
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)

    const loaded = await ipc({ op: 'getState' })
    expect(loaded.config.tunnelMode).toBe('off')
    expect(loaded.config.publicTunnelOptIn).toBe(false)
    expect(loaded.config.legacyQuickTunnelNotice).toBe(true)

    // Same main-frame guard as every other dispatch IPC op.
    await expect(
      ipc({ op: 'dismissLegacyTunnelNotice' }, { sender: {}, senderFrame: sender.mainFrame })
    ).rejects.toThrow('Desktop window required')

    const dismissed = await ipc({ op: 'dismissLegacyTunnelNotice' })
    expect(dismissed.config.legacyQuickTunnelNotice).toBeUndefined()
    expect(dismissed.config.tunnelMode).toBe('off')
    expect(dismissed.config.publicTunnelOptIn).toBe(false)
    expect(dismissed.runtime.running).toBe(false)
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.startTunnel).not.toHaveBeenCalled()

    const onDisk = JSON.parse(await readFile(join(tempDir, 'botark-dispatch-mcp.json'), 'utf8')) as Record<string, unknown>
    expect(onDisk['tunnelMode']).toBe('off')
    expect(onDisk['publicTunnelOptIn']).toBe(false)
    expect(onDisk['legacyQuickTunnelNotice']).toBe(false)

    // Reopening Settings (or restarting) reloads from disk and stays dismissed.
    resetDispatchMcpForTests()
    const reloaded = await ipc({ op: 'getState' })
    expect(reloaded.config.legacyQuickTunnelNotice).toBeUndefined()
    expect(reloaded.config.tunnelMode).toBe('off')
    expect(reloaded.config.publicTunnelOptIn).toBe(false)
  })

  it('keeps headless autostart loopback-only unless BOTARK_DISPATCH_TUNNEL=1 is explicitly set, even after UI opt-in', async () => {
    setDispatchTunnelEnabled(true)
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    mocks.confirm.mockResolvedValueOnce({ response: 1 })
    const opted = await ipc({ op: 'setTunnelMode', mode: 'quick' })
    expect(opted.config.publicTunnelOptIn).toBe(true)

    const headless = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken('headless-local-only-token-123456')
    })
    expect(headless?.runtime.running).toBe(true)
    expect(headless?.runtime.tunnelMode).toBe('off')
    expect(headless?.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(mocks.startTunnel).not.toHaveBeenCalled()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    await stopDispatchConnector()

    mocks.startTunnel.mockResolvedValueOnce({
      publicUrl: 'https://headless-explicit.trycloudflare.com',
      proc: { kill: vi.fn(), once: vi.fn(), exitCode: null }
    })
    const withTunnel = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_TUNNEL: '1',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken('headless-explicit-token-123456')
    })
    expect(withTunnel?.runtime.mcpUrl).toBe('https://headless-explicit.trycloudflare.com/mcp')
    expect(mocks.startTunnel).toHaveBeenCalledTimes(1)
  })

  it('parses server-mode env config safely and rejects invalid ports, idle timeouts, or short tokens', () => {
    const defaults = readDispatchServerEnvConfig({})
    expect(defaults).toEqual({
      autostart: false,
      persistent: false,
      tunnel: false,
      host: '127.0.0.1',
      port: 0,
      warnings: []
    })

    const rawToken = 'super-secret-server-token-123456'
    const custom = readDispatchServerEnvConfig({
      BOTARK_DISPATCH_AUTOSTART: 'true',
      BOTARK_DISPATCH_PERSISTENT: '1',
      BOTARK_DISPATCH_HOST: '127.0.0.1',
      BOTARK_DISPATCH_PORT: '18765',
      BOTARK_DISPATCH_TOKEN: rawToken
    })
    expect(custom.autostart).toBe(true)
    expect(custom.persistent).toBe(true)
    expect(custom.tunnel).toBe(false)
    expect(custom.port).toBe(18765)
    expect(custom.tokenSha256).toBe(hashDispatchToken(rawToken))
    expect(custom.warnings).toEqual([])

    const customIdle = readDispatchServerEnvConfig({
      BOTARK_DISPATCH_IDLE_TIMEOUT_MS: '5000'
    })
    expect(customIdle.persistent).toBe(false)
    expect(customIdle.idleTimeoutMs).toBe(5000)
    expect(customIdle.warnings).toEqual([])

    const idleZero = readDispatchServerEnvConfig({
      BOTARK_DISPATCH_IDLE_TIMEOUT_MS: '0',
      BOTARK_DISPATCH_PORT: '99999',
      BOTARK_DISPATCH_TOKEN: 'short'
    })
    expect(idleZero.persistent).toBe(true)
    expect(idleZero.idleTimeoutMs).toBe(0)
    expect(idleZero.port).toBe(0)
    expect(idleZero.tokenSha256).toBeUndefined()
    expect(idleZero.tokenWarning).toBeTruthy()
    expect(idleZero.warnings.length).toBeGreaterThanOrEqual(2)

    const badIdle = readDispatchServerEnvConfig({
      BOTARK_DISPATCH_IDLE_TIMEOUT_MS: '-10'
    })
    expect(badIdle.idleTimeoutMs).toBeUndefined()
    expect(badIdle.warnings.length).toBe(1)
  })

  it('keeps manual UI starts isolated from env token and persistent overrides', async () => {
    const prevToken = process.env['BOTARK_DISPATCH_TOKEN']
    const prevPersistent = process.env['BOTARK_DISPATCH_PERSISTENT']
    process.env['BOTARK_DISPATCH_TOKEN'] = 'env-override-token-must-not-apply-to-ui'
    process.env['BOTARK_DISPATCH_PERSISTENT'] = '1'
    try {
      await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
      const rotated = await ipc({ op: 'rotateToken' })
      expect(rotated.token).toBeTruthy()

      const started = await ipc({ op: 'start' })
      expect(started.runtime.running).toBe(true)
      expect(started.runtime.expiresAt).toBeDefined()
      expect(started.token).toBe(rotated.token)

      const authWithRotated = await fetch(started.runtime.mcpUrl!, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rotated.token}` },
        body: '{}'
      })
      expect(authWithRotated.status).not.toBe(401)

      const authWithEnv = await fetch(started.runtime.mcpUrl!, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env['BOTARK_DISPATCH_TOKEN']}` },
        body: '{}'
      })
      expect(authWithEnv.status).toBe(401)
    } finally {
      if (prevToken === undefined) delete process.env['BOTARK_DISPATCH_TOKEN']
      else process.env['BOTARK_DISPATCH_TOKEN'] = prevToken
      if (prevPersistent === undefined) delete process.env['BOTARK_DISPATCH_PERSISTENT']
      else process.env['BOTARK_DISPATCH_PERSISTENT'] = prevPersistent
    }
  })

  it('surfaces autostart failures in getState without leaking envTokenHash, and honors custom idle timeout', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })

    // Use a real occupied loopback port instead of an unresolvable hostname (which stalls macOS DNS).
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const addr = blocker.address()
    if (!addr || typeof addr === 'string') throw new Error('blocker listener unavailable')
    let badBind: DispatchMcpStateView | null
    try {
      badBind = await maybeStartDispatchConnectorFromEnv({
        BOTARK_DISPATCH_AUTOSTART: '1',
        BOTARK_DISPATCH_HOST: '127.0.0.1',
        BOTARK_DISPATCH_PORT: String(addr.port),
        BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken('uncommitted-token-value-123456')
      })
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
    expect(badBind?.runtime.running).toBe(false)
    expect(badBind?.runtime.error).toContain('EADDRINUSE')
    expect(badBind?.config.hasToken).toBe(false)

    const afterFail = await ipc({ op: 'getState' })
    expect(afterFail.runtime.error).toBe(badBind?.runtime.error)
    expect(afterFail.config.hasToken).toBe(false)

    await ipc({ op: 'stop' })
    expect((await ipc({ op: 'getState' })).runtime.error).toBeUndefined()

    const customIdleStart = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_IDLE_TIMEOUT_MS: '80',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken('custom-idle-token-1234567890')
    })
    expect(customIdleStart?.runtime.running).toBe(true)
    expect(customIdleStart?.runtime.expiresAt).toBeDefined()
    await vi.waitFor(async () => {
      expect((await ipc({ op: 'getState' })).runtime.running).toBe(false)
    }, { timeout: 2000 })
  })

  it('autostarts persistently from env without closing on idle and refuses to start without a token', async () => {
    expect(await maybeStartDispatchConnectorFromEnv({})).toBeNull()

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const missingToken = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_PERSISTENT: '1'
    })
    expect(missingToken?.runtime.running).toBe(false)
    expect(missingToken?.runtime.error).toContain('BOTARK_DISPATCH_TOKEN_SHA256')
    expect((await ipc({ op: 'getState' })).runtime.error).toContain('BOTARK_DISPATCH_TOKEN_SHA256')

    setDispatchIdleTimeoutMs(50)
    const serverToken = 'server-mode-bearer-token-abcdef123456'
    const started = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_PERSISTENT: '1',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken(serverToken)
    })
    expect(started?.runtime.running).toBe(true)
    expect(started?.runtime.expiresAt).toBeUndefined()
    expect(started?.runtime.error).toBeUndefined()
    expect(started?.token).toBeUndefined()

    await new Promise((resolve) => setTimeout(resolve, 120))
    const stillRunning = await ipc({ op: 'getState' })
    expect(stillRunning.runtime.running).toBe(true)
    expect(stillRunning.runtime.expiresAt).toBeUndefined()

    const healthUrl = started!.runtime.mcpUrl!.replace(/\/mcp$/, '/healthz')
    expect((await fetch(healthUrl)).status).toBe(200)

    const authCheck = await fetch(started!.runtime.mcpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serverToken}` },
      body: '{}'
    })
    expect(authCheck.status).not.toBe(401)
  })

  it('supersedes a running headless env token on explicit UI rotation without restarting the connector', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const envToken = 'headless-env-token-abcdef123456'
    const kill = vi.fn()
    mocks.startTunnel.mockResolvedValueOnce({
      publicUrl: 'https://headless-fixture.trycloudflare.com',
      proc: { kill, once: vi.fn(), exitCode: null }
    })

    const started = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_PERSISTENT: '1',
      BOTARK_DISPATCH_TOKEN: envToken
    })
    expect(started?.runtime.running).toBe(true)
    expect(started?.token).toBeUndefined()
    expect(started?.config.hasToken).toBe(true)
    expect((await ipc({ op: 'revealToken' })).token).toBeUndefined()
    const mcpUrl = started!.runtime.mcpUrl!

    const envAuthBefore = await fetch(mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${envToken}` },
      body: '{}'
    })
    expect(envAuthBefore.status).not.toBe(401)

    const rotated = await ipc({ op: 'rotateToken' })
    expect(rotated.runtime.running).toBe(true)
    expect(rotated.runtime.mcpUrl).toBe(mcpUrl)
    expect(rotated.runtime.expiresAt).toBeUndefined()
    expect(rotated.runtime.error).toBeUndefined()
    expect(rotated.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(rotated.token).not.toBe(envToken)

    const newTokenRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotated.token}` },
      body: '{}'
    })
    expect(newTokenRes.status).not.toBe(401)

    const oldEnvTokenRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${envToken}` },
      body: '{}'
    })
    expect(oldEnvTokenRes.status).toBe(401)

    expect((await ipc({ op: 'revealToken' })).token).toBe(rotated.token)
    const state = await ipc({ op: 'getState' })
    expect(state.runtime.running).toBe(true)
    expect(state.config.hasToken).toBe(true)
    expect((await ipc({ op: 'start' })).token).toBe(rotated.token)
    expect(mocks.startTunnel).not.toHaveBeenCalled()

    await ipc({ op: 'stop' })
    const restarted = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_TUNNEL: '1',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken(envToken)
    })
    expect(restarted?.runtime.mcpUrl).toBe('https://headless-fixture.trycloudflare.com/mcp')
    expect(mocks.startTunnel).toHaveBeenCalledTimes(1)

    const tunnelRotated = await ipc({ op: 'rotateToken' })
    expect(tunnelRotated.runtime.mcpUrl).toBe('https://headless-fixture.trycloudflare.com/mcp')
    expect(tunnelRotated.token).toBeTruthy()
    expect(mocks.startTunnel).toHaveBeenCalledTimes(1)
    expect(kill).not.toHaveBeenCalled()
  })

  it('awaits pending autostart cleanup when stopDispatchConnector is called with awaitPending', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const kill = vi.fn()
    let resolveTunnel!: (handle: unknown) => void
    mocks.startTunnel.mockImplementationOnce(() => new Promise((resolve) => { resolveTunnel = resolve }))

    const pending = maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_TUNNEL: '1',
      BOTARK_DISPATCH_TOKEN_SHA256: hashDispatchToken('await-pending-token-1234567890')
    })
    await vi.waitFor(() => expect(mocks.startTunnel).toHaveBeenCalledTimes(1))

    let stopSettled = false
    const stopping = stopDispatchConnector({ awaitPending: true }).then(() => { stopSettled = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(stopSettled).toBe(false)

    resolveTunnel({
      publicUrl: 'https://late-fixture.trycloudflare.com',
      proc: { kill, once: vi.fn(), exitCode: null }
    })
    await stopping
    await pending
    expect(stopSettled).toBe(true)
    expect(kill).toHaveBeenCalledTimes(1)
    expect((await ipc({ op: 'getState' })).runtime.running).toBe(false)
  })

  it('issues copy-once named scoped tokens, enforces scope isolation, and revokes immediately', async () => {
    const targets = [
      { accountId: 'acc-1', agentId: 'agent-1' },
      { accountId: 'acc-1', agentId: 'agent-2' }
    ]
    await ipc({ op: 'setAllowlist', targets })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    expect(started.config.categoryPolicies).toMatchObject({ read: 'allow', send: 'allow', manage: 'deny' })

    const issued = await ipc({
      op: 'issueToken',
      label: 'Claude Research',
      targets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
    })
    expect(issued.issuedToken?.label).toBe('Claude Research')
    const scopedToken = issued.issuedToken!.token
    expect(scopedToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(issued.token).toBeUndefined()

    const later = await ipc({ op: 'getState' })
    expect(JSON.stringify(later)).not.toContain(scopedToken)
    const namedEntry = later.config.tokens.find((t) => t.id === issued.issuedToken!.id)
    expect(namedEntry).toMatchObject({ label: 'Claude Research', kind: 'named', allowedTargets: [targets[0]] })

    const callTool = async (bearer: string, name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      return { status: res.status, body: (await res.json()) as { result?: { isError?: boolean; content: Array<{ text: string }> } } }
    }

    const listed = await callTool(scopedToken, 'list_agents', {})
    expect(listed.status).toBe(200)
    expect(JSON.parse(listed.body.result!.content[0]!.text)).toEqual({
      agents: [
        { id: 'acc-1:agent-1', name: 'Research Bot', description: 'Finds sources', kind: 'bot', platform: 'grok', mode: 'fresh' }
      ]
    })

    const outOfScope = await callTool(scopedToken, 'delegate_task', { agent_id: 'acc-1:agent-2', task: 'Nope' })
    expect(JSON.parse(outOfScope.body.result!.content[0]!.text)['error']).toBe('agent_not_allowed')

    const revoked = await ipc({ op: 'revokeToken', tokenId: issued.issuedToken!.id })
    expect(revoked.config.tokens.find((t) => t.id === issued.issuedToken!.id)?.revokedAtMs).toBeTypeOf('number')

    const afterRevoke = await callTool(scopedToken, 'list_agents', {})
    expect(afterRevoke.status).toBe(401)

    // Default session token continues to work for both globally allowed targets.
    const defaultCall = await callTool(started.token!, 'delegate_task', { agent_id: 'acc-1:agent-2', task: 'Hello' })
    expect(defaultCall.status).toBe(200)
  })

  it('enforces category policies immediately, rejects changes to hard-denied categories, and maps legacy setConfirmEachTask', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const token = started.token!

    const callList = () =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
      }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

    const ok = await callList()
    expect(ok.result.isError).toBeFalsy()

    await ipc({ op: 'setCategoryPolicy', category: 'read', policy: 'deny' })
    const denied = await callList()
    expect(denied.result.isError).toBe(true)
    expect(JSON.parse(denied.result.content[0]!.text)['error']).toBe('policy_denied')

    const tampered = await ipc({ op: 'setCategoryPolicy', category: 'credentials', policy: 'allow' })
    expect(tampered.config.categoryPolicies.credentials).toBe('deny')
    const tamperedPay = await ipc({ op: 'setCategoryPolicy', category: 'payment', policy: 'ask' })
    expect(tamperedPay.config.categoryPolicies.payment).toBe('deny')

    const legacyOff = await ipc({ op: 'setConfirmEachTask', enabled: false })
    expect(legacyOff.config.categoryPolicies.send).toBe('allow')
    expect(legacyOff.config.confirmEachTask).toBe(false)
    const legacyOn = await ipc({ op: 'setConfirmEachTask', enabled: true })
    expect(legacyOn.config.categoryPolicies.send).toBe('ask')
    expect(legacyOn.config.confirmEachTask).toBe(true)
  })

  it('routes ask decisions through Decision Inbox IPC with caller/category/target/summary and auto-denies on timeout', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const issued = await ipc({
      op: 'issueToken',
      label: 'ChatGPT Connector',
      targets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
    })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const token = issued.issuedToken!.token

    const delegate = (task: string) =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-1', task } }
        })
      }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

    const pending = delegate('Draft release notes with Bearer raw-secret-token-1234567890')
    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards?.length ?? 0).toBe(1)
    })
    expect(cards![0]).toMatchObject({
      tokenLabel: 'ChatGPT Connector',
      category: 'send',
      target: 'acc-1:agent-1',
      status: 'pending'
    })
    expect(cards![0]!.summary).not.toContain('raw-secret-token-1234567890')

    const decided = await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })
    expect(decided.decisionResult).toEqual({ ok: true, optionId: 'allow_once' })
    const completed = await pending
    expect(completed.result.isError).toBeFalsy()
    expect((await ipc({ op: 'listPendingDecisions' })).decisions).toEqual([])

    // Timeout auto-deny without any user click.
    setDispatchApprovalTimeoutMs(40)
    const timedOut = await delegate('Unattended task')
    expect(timedOut.result.isError).toBe(true)
    expect(JSON.parse(timedOut.result.content[0]!.text)['error']).toBe('approval_timeout')
    expect((await ipc({ op: 'listPendingDecisions' })).decisions).toEqual([])

    const audited = await ipc({ op: 'listAuditLog' })
    const entries = audited.auditLog ?? []
    expect(entries.some((e) => e.decision === 'approved' && e.tokenLabel === 'ChatGPT Connector')).toBe(true)
    expect(entries.some((e) => e.decision === 'timeout')).toBe(true)
    expect(JSON.stringify(entries)).not.toContain('raw-secret-token-1234567890')
    expect(JSON.stringify(entries)).not.toContain(token)

    const cleared = await ipc({ op: 'clearAuditLog' })
    expect(cleared.auditLog).toEqual([])
  })

  it('enforces read=ask via Decision Inbox IPC and records honest denied audit entries', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({ op: 'setCategoryPolicy', category: 'read', policy: 'ask' })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const token = started.token!

    const listPromise = fetch(mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
    }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards).toHaveLength(1)
    })
    expect(cards![0]).toMatchObject({ tool: 'list_agents', category: 'read', status: 'pending' })

    await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'deny' })
    const denied = await listPromise
    expect(denied.result.isError).toBe(true)
    expect(JSON.parse(denied.result.content[0]!.text)['error']).toBe('declined')
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.find((e) => e.tool === 'list_agents')).toMatchObject({ decision: 'denied', errorCategory: 'declined' })
  })

  it('fails closed when global allowlist narrows while a send approval card is pending', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const token = started.token!

    const pending = fetch(mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-1', task: 'Run after removal' } }
      })
    }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards).toHaveLength(1)
    })
    mocks.runGrokRpc.mockClear()

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-2' }] })
    await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })

    const res = await pending
    expect(res.result.isError).toBe(true)
    expect(JSON.parse(res.result.content[0]!.text)['error']).toBe('agent_not_allowed')
    expect(mocks.runGrokRpc).not.toHaveBeenCalled()
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.find((e) => e.tool === 'delegate_task')).toMatchObject({ decision: 'out_of_scope', errorCategory: 'out_of_scope' })
  })

  it('aborts in-flight delegate_task and returns HTTP 401 when its token is revoked or rotated mid-run', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const issued = await ipc({ op: 'issueToken', label: 'Runner', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const scopedToken = issued.issuedToken!.token
    const defaultToken = started.token!

    const observedSignals: AbortSignal[] = []
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string }, signal?: AbortSignal) => {
      if (req.op === 'listAgents') return { ok: true, data: { agents: [{ agentId: 'agent-1', name: 'Research Bot' }] } }
      if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_abort' } }
      if (req.op === 'sendUserMessage') return { ok: true }
      if (req.op === 'watchUntilReply') {
        if (signal) observedSignals.push(signal)
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            resolve({ ok: true, data: { messages: [{ text: 'LATE_RESULT_SHOULD_NOT_RETURN' }] } })
          }, 500)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            resolve({ ok: false, message: 'aborted' })
          }, { once: true })
        })
      }
      return { ok: true, data: {} }
    })

    const delegate = (bearer: string) =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-1', task: 'Long task' } }
        })
      })

    // 1. Named token revoked mid-run.
    const namedPending = delegate(scopedToken)
    await vi.waitFor(() => expect(observedSignals).toHaveLength(1))
    await ipc({ op: 'revokeToken', tokenId: issued.issuedToken!.id })
    expect(observedSignals[0]!.aborted).toBe(true)
    const namedRes = await namedPending
    expect(namedRes.status).toBe(401)
    expect(await namedRes.json()).toMatchObject({ error: 'token_revoked' })

    // 2. Default token rotated mid-run.
    const defaultPending = delegate(defaultToken)
    await vi.waitFor(() => expect(observedSignals).toHaveLength(2))
    const rotated = await ipc({ op: 'rotateToken' })
    expect(rotated.token).not.toBe(defaultToken)
    expect(observedSignals[1]!.aborted).toBe(true)
    const defaultRes = await defaultPending
    expect(defaultRes.status).toBe(401)
    expect(await defaultRes.json()).toMatchObject({ error: 'token_revoked' })

    // 3. Replacement default token must still execute real tools/call on the same running server.
    const replacementRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rotated.token!}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
    })
    expect(replacementRes.status).toBe(200)
    const replacementBody = await replacementRes.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(replacementBody.result.isError).toBeFalsy()
    expect(JSON.parse(replacementBody.result.content[0]!.text)).toHaveProperty('agents')
  })

  it('rotates or reissues the default slot on a running connector and serves real tools/call with the new token while rejecting the old', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const firstToken = started.token!

    const callTool = (bearer: string, name: string, args: Record<string, unknown>, id = 1) =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
      }).then(async (r) => ({
        status: r.status,
        body: (await r.json()) as { error?: string; result?: { isError?: boolean; content: Array<{ text: string }> } }
      }))

    // 1. Direct rotation on the running server.
    const rotated = await ipc({ op: 'rotateToken' })
    expect(rotated.runtime.running).toBe(true)
    expect(rotated.runtime.mcpUrl).toBe(mcpUrl)
    const secondToken = rotated.token!
    expect(secondToken).not.toBe(firstToken)

    const listed = await callTool(secondToken, 'list_agents', {})
    expect(listed.status).toBe(200)
    expect(JSON.parse(listed.body.result!.content[0]!.text)).toEqual({
      agents: [
        { id: 'acc-1:agent-1', name: 'Research Bot', description: 'Finds sources', kind: 'bot', platform: 'grok', mode: 'fresh' },
        { id: 'acc-1:agent-2', name: 'Writer Bot', description: 'Drafts docs', kind: 'bot', platform: 'grok', mode: 'fresh' }
      ].slice(0, 1)
    })

    const delegated = await callTool(secondToken, 'delegate_task', { agent_id: 'acc-1:agent-1', task: 'Post-rotation task' }, 2)
    expect(delegated.status).toBe(200)
    const delegatedPayload = JSON.parse(delegated.body.result!.content[0]!.text)
    expect(delegatedPayload['status']).toBe('completed')

    const taskResult = await callTool(secondToken, 'get_task_result', { task_id: delegatedPayload['task_id'] }, 3)
    expect(taskResult.status).toBe(200)
    expect(JSON.parse(taskResult.body.result!.content[0]!.text)['status']).toBe('completed')

    const oldAfterRotate = await callTool(firstToken, 'list_agents', {}, 4)
    expect(oldAfterRotate.status).toBe(401)
    expect(oldAfterRotate.body.error).toBe('token_revoked')

    // 2. Revoke-then-reissue on the 'default' slot without restarting the server.
    await ipc({ op: 'revokeToken', tokenId: 'default' })
    const reissued = await ipc({ op: 'rotateToken' })
    const thirdToken = reissued.token!
    expect(thirdToken).not.toBe(secondToken)

    const reissuedCall = await callTool(thirdToken, 'delegate_task', { agent_id: 'acc-1:agent-1', task: 'After revoke + reissue' }, 5)
    expect(reissuedCall.status).toBe(200)
    expect(JSON.parse(reissuedCall.body.result!.content[0]!.text)['status']).toBe('completed')

    const revokedCall = await callTool(secondToken, 'list_agents', {}, 6)
    expect(revokedCall.status).toBe(401)
    expect(revokedCall.body.error).toBe('token_revoked')

    // 3. Revoke-then-reissue via start (ensureSessionToken) while the server stays running.
    await ipc({ op: 'revokeToken', tokenId: 'default' })
    const restartedInPlace = await ipc({ op: 'start' })
    const fourthToken = restartedInPlace.token!
    expect(fourthToken).not.toBe(thirdToken)
    const fourthCall = await callTool(fourthToken, 'list_agents', {}, 7)
    expect(fourthCall.status).toBe(200)
    const thirdRevoked = await callTool(thirdToken, 'list_agents', {}, 8)
    expect(thirdRevoked.status).toBe(401)
    expect(thirdRevoked.body.error).toBe('token_revoked')
  })

  it('supersedes a running headless env token on UI rotation and serves real tools/call with the new default token', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const envToken = 'headless-env-token-real-call-123456'
    const started = await maybeStartDispatchConnectorFromEnv({
      BOTARK_DISPATCH_AUTOSTART: '1',
      BOTARK_DISPATCH_PERSISTENT: '1',
      BOTARK_DISPATCH_TOKEN: envToken
    })
    const mcpUrl = started!.runtime.mcpUrl!

    const callList = (bearer: string) =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_agents', arguments: {} } })
      })

    expect((await callList(envToken)).status).toBe(200)

    const rotated = await ipc({ op: 'rotateToken' })
    const uiRes = await callList(rotated.token!)
    expect(uiRes.status).toBe(200)
    const uiBody = await uiRes.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }
    expect(uiBody.result.isError).toBeFalsy()
    expect(JSON.parse(uiBody.result.content[0]!.text)).toHaveProperty('agents')

    const envAfterRotate = await callList(envToken)
    expect(envAfterRotate.status).toBe(401)
    expect(await envAfterRotate.json()).toMatchObject({ error: 'token_revoked' })
  })

  it('intersects issueToken targets with the current global allowlist so widening it later never widens existing tokens', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const issued = await ipc({
      op: 'issueToken',
      label: 'Narrow Token',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-1' },
        { accountId: 'acc-1', agentId: 'agent-2' }
      ]
    })
    const tokenId = issued.issuedToken!.id
    const scopedToken = issued.issuedToken!.token
    expect(issued.config.tokens.find((t) => t.id === tokenId)?.allowedTargets).toEqual([
      { accountId: 'acc-1', agentId: 'agent-1' }
    ])

    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!

    // Widen global allowlist later; existing named token must NOT gain agent-2.
    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-1' },
        { accountId: 'acc-1', agentId: 'agent-2' }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })

    const callTool = (name: string, args: Record<string, unknown>) =>
      fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${scopedToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

    const listed = await callTool('list_agents', {})
    expect(JSON.parse(listed.result.content[0]!.text)).toEqual({
      agents: [
        { id: 'acc-1:agent-1', name: 'Research Bot', description: 'Finds sources', kind: 'bot', platform: 'grok', mode: 'fresh' }
      ]
    })
    const blocked = await callTool('delegate_task', { agent_id: 'acc-1:agent-2', task: 'Escalate scope' })
    expect(blocked.result.isError).toBe(true)
    expect(JSON.parse(blocked.result.content[0]!.text)['error']).toBe('agent_not_allowed')
  })
})
