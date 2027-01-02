import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
  startQuick: vi.fn(),
  startNamed: vi.fn(),
  stopTunnel: vi.fn()
}))

vi.mock('./cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: mocks.startQuick,
  startCloudflaredNamedTunnel: mocks.startNamed,
  stopCloudflaredTunnel: mocks.stopTunnel
}))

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

import { getVaultSecret } from '../securityVault'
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

describe('Dispatch MCP named tunnel & Cloudflare Access IPC (#245)', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-named-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.startQuick.mockReset()
    mocks.startNamed.mockReset()
    mocks.stopTunnel.mockReset()
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string }) => {
      if (req.op === 'listAgents') {
        return { ok: true, data: { agents: [{ agentId: 'agent-1', name: 'Research Bot', description: '' }] } }
      }
      if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_1' } }
      if (req.op === 'sendUserMessage') return { ok: true }
      if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: 'ok' }] } }
      return { ok: true, data: {} }
    })
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    await rm(tempDir, { recursive: true, force: true })
  })

  it('stores the tunnel token only in the private securityVault namespace and never exposes it in state or disk JSON', async () => {
    const token = makeTunnelToken()
    const state = await ipc({
      op: 'setNamedTunnelConfig',
      publicUrl: 'https://mcp.example.com/',
      tunnelToken: token,
      persistent: true
    })
    expect(state.config.namedTunnel).toEqual({
      publicUrl: 'https://mcp.example.com',
      hasToken: true,
      persistent: true
    })
    expect(JSON.stringify(state)).not.toContain(token)
    expect(await getVaultSecret('internal.dispatch.cloudflare-tunnel-token')).toBe(token)

    const storeOnDisk = await readFile(join(tempDir, 'botark-dispatch-mcp.json'), 'utf8')
    const vaultOnDisk = await readFile(join(tempDir, 'bothub-vault.json'), 'utf8')
    expect(storeOnDisk).not.toContain(token)
    expect(vaultOnDisk).not.toContain(token)
  })

  it('starts the named tunnel with explicit confirmation, exposes the configured MCP URL, and kills it on toggle-off and account purge', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const token = makeTunnelToken()
    await ipc({ op: 'setNamedTunnelConfig', publicUrl: 'https://mcp.example.com', tunnelToken: token })
    await ipc({ op: 'setTunnelMode', mode: 'named' })

    const kill = vi.fn()
    const proc = { kill, once: vi.fn(), exitCode: null }
    mocks.startNamed.mockResolvedValue({ publicUrl: 'https://mcp.example.com', proc })

    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.mcpUrl).toBe('https://mcp.example.com/mcp')
    expect(started.runtime.tunnelMode).toBe('named')
    expect(started.runtime.expiresAt).toBeUndefined()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.startNamed).toHaveBeenCalledWith(
      expect.objectContaining({
        publicUrl: 'https://mcp.example.com',
        tunnelToken: token,
        localUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/)
      }),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        onSpawn: expect.any(Function)
      })
    )
    expect(JSON.stringify(started)).not.toContain(token)

    await handleDispatchAccountPurged('acc-1')
    expect(mocks.stopTunnel).toHaveBeenCalledWith(proc)
    const afterPurge = await ipc({ op: 'getState' })
    expect(afterPurge.runtime.running).toBe(false)
    expect(afterPurge.config.allowedTargets).toEqual([])

    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    mocks.stopTunnel.mockClear()
    const startedAgain = await ipc({ op: 'start' })
    expect(startedAgain.runtime.running).toBe(true)
    const toggledOff = await ipc({ op: 'setTunnelMode', mode: 'off' })
    expect(toggledOff.runtime.running).toBe(false)
    expect(mocks.stopTunnel).toHaveBeenCalledWith(proc)
  })

  it('rejects SSRF team domains and enforces Cloudflare Access + Bearer + Decision Inbox approval end-to-end over IPC', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const ssrf = await ipc({
      op: 'setCloudflareAccess',
      enabled: true,
      teamDomain: 'http://169.254.169.254/latest',
      audience: 'aud-tag'
    })
    expect(ssrf.config.cloudflareAccess?.enabled).toBe(false)
    expect(ssrf.runtime.error).toBeTruthy()

    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
    const realFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://myteam.cloudflareaccess.com/cdn-cgi/access/certs') {
        expect(init?.redirect).toBe('error')
        return Response.json({ keys: [jwk] })
      }
      return realFetch(input, init)
    })
    try {
      const configured = await ipc({
        op: 'setCloudflareAccess',
        enabled: true,
        teamDomain: 'myteam.cloudflareaccess.com',
        audience: 'aud-tag-123'
      })
      expect(configured.config.cloudflareAccess).toEqual({
        enabled: true,
        teamDomain: 'myteam.cloudflareaccess.com',
        audience: 'aud-tag-123'
      })

      await ipc({ op: 'setTunnelMode', mode: 'off' })
      const started = await ipc({ op: 'start' })
      const mcpUrl = started.runtime.mcpUrl!
      const bearer = started.token!
      expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

      const directBypass = await realFetch(mcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}` },
        body: '{}'
      })
      expect(directBypass.status).toBe(403)

      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
      const now = Math.floor(Date.now() / 1000)
      const payload = Buffer.from(
        JSON.stringify({
          iss: 'https://myteam.cloudflareaccess.com',
          aud: 'aud-tag-123',
          sub: 'u1',
          email: 'alice@example.com',
          iat: now - 5,
          nbf: now - 5,
          exp: now + 300
        })
      ).toString('base64url')
      const sig = sign('sha256', Buffer.from(`${header}.${payload}`), pair.privateKey).toString('base64url')
      const accessJwt = `${header}.${payload}.${sig}`

      const sendTask = () =>
        realFetch(mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Cf-Access-Jwt-Assertion': accessJwt,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-1', task: 'Hello via Access' } }
          })
        }).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as { result?: { isError?: boolean; content: Array<{ text: string }> } }
        }))

      const pendingSend = sendTask()
      let cards: DispatchMcpStateView['decisions'] = []
      await vi.waitFor(async () => {
        cards = (await ipc({ op: 'listPendingDecisions' })).decisions
        expect(cards).toHaveLength(1)
      })
      await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })
      const result = await pendingSend
      expect(result.status).toBe(200)
      expect(result.body.result?.isError).toBeFalsy()

      const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
      expect(audit.some((e) => e.accessIdentity === 'alice@example.com' && e.decision === 'approved')).toBe(true)
      expect(JSON.stringify(audit)).not.toContain(accessJwt)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('stops the connector and strips fresh + continuable Meta Muse targets from the allowlist and token scopes when the Muse account is purged (#376)', async () => {
    const museFresh = { kind: 'bot' as const, platformId: 'meta-muse' as const, accountId: 'muse_1' }
    const museSession = { kind: 'session' as const, platformId: 'meta-muse' as const, accountId: 'muse_1', sessionId: 'sess_a' }
    const otherMuseSession = { kind: 'session' as const, platformId: 'meta-muse' as const, accountId: 'muse_2', sessionId: 'sess_b' }
    const otherGrok = { accountId: 'acc-2', agentId: 'agent-2' }
    await ipc({ op: 'setAllowlist', targets: [museFresh, museSession, otherMuseSession, otherGrok] })
    const issued = await ipc({ op: 'issueToken', label: 'Muse continue', targets: [museFresh, museSession, otherMuseSession] })
    expect(issued.config.tokens.find((t) => t.id === issued.issuedToken?.id)?.allowedTargets).toEqual([
      museFresh,
      museSession,
      otherMuseSession
    ])

    setDispatchTunnelEnabled(false)
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)

    await handleDispatchAccountPurged('muse_1')
    const afterPurge = await ipc({ op: 'getState' })
    expect(afterPurge.runtime.running).toBe(false)
    expect(afterPurge.config.allowedTargets).toEqual([otherMuseSession, otherGrok])
    expect(afterPurge.config.tokens.find((t) => t.id === issued.issuedToken?.id)?.allowedTargets).toEqual([otherMuseSession])
    expect(afterPurge.config.tokens.find((t) => t.id === 'default')?.allowedTargets).toEqual([otherMuseSession, otherGrok])
  })
})
