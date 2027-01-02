import { EventEmitter } from 'node:events'
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (p: import('node:fs').PathLike) => /cloudflared(?:\.exe)?$/i.test(String(p)) || actual.existsSync(p)
  }
})

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string; method?: string; text?: string }) => {
    if (req.op === 'listAgents') {
      return {
        ok: true,
        data: {
          agents: [
            { agentId: 'agent-research', name: 'Research Bot' },
            { agentId: 'agent-private', name: 'Private Bot' }
          ]
        }
      }
    }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_cf' } }
    if (req.op === 'sendUserMessage') return { ok: true }
    if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: `reply:${req.text ?? 'ok'}` }] } }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  handleDispatchAccountPurged,
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

function makeTunnelToken(): string {
  return Buffer.from(
    JSON.stringify({
      a: '0123456789abcdef0123456789abcdef',
      t: '11111111-2222-4333-8444-555555555555',
      s: Buffer.alloc(32, 5).toString('base64')
    }),
    'utf8'
  ).toString('base64')
}

function makeAccessJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  claims: Record<string, unknown>,
  kid = 'kid-e2e'
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const sig = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')
  return `${header}.${payload}.${sig}`
}

describe('E2E: Named Cloudflare Tunnel + Cloudflare Access defense-in-depth (#245)', () => {
  const clients: Client[] = []
  const tunnelToken = makeTunnelToken()
  let fakeProc: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    electronHarness.reset()
    const win = electronHarness.ensurePrimaryWindow()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)

    fakeProc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true)
    })
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => {
        fakeProc.stderr.write('2026-12-21T00:00:00Z INF Registered tunnel connection connIndex=0\n')
      })
      return fakeProc
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('runs named tunnel + origin RS256 Access verification alongside Bearer, scopes, Decision Inbox, and redacted audit', async () => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const otherPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'kid-e2e', alg: 'RS256', use: 'sig' }
    const nowSec = Math.floor(Date.now() / 1000)
    const baseClaims = {
      iss: 'https://myteam.cloudflareaccess.com',
      aud: 'e2e-aud-tag',
      sub: 'user-42',
      email: 'alice@example.com',
      iat: nowSec - 5,
      nbf: nowSec - 5,
      exp: nowSec + 600
    }
    let jwksFetches = 0
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://myteam.cloudflareaccess.com/cdn-cgi/access/certs') {
        jwksFetches += 1
        expect(init?.redirect).toBe('error')
        return Response.json({ keys: [jwk] })
      }
      return realFetch(input, init)
    })

    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { accountId: 'acc-1', agentId: 'agent-private' }
      ]
    })
    await ipc({
      op: 'setNamedTunnelConfig',
      publicUrl: 'https://mcp.example.com',
      tunnelToken,
      persistent: true
    })
    await ipc({ op: 'setTunnelMode', mode: 'named' })
    await ipc({
      op: 'setCloudflareAccess',
      enabled: true,
      teamDomain: 'myteam.cloudflareaccess.com',
      audience: 'e2e-aud-tag'
    })
    const issued = await ipc({
      op: 'issueToken',
      label: 'ChatGPT Access Connector',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
    })
    const bearer = issued.issuedToken!.token
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.mcpUrl).toBe('https://mcp.example.com/mcp')

    const [binary, args, options] = spawnMock.mock.calls[0]!
    expect(binary).toMatch(/cloudflared/)
    expect(JSON.stringify(args)).not.toContain(tunnelToken)
    expect(options.env['TUNNEL_TOKEN']).toBe(tunnelToken)
    const localMcpUrl = `${args[3]}/mcp`

    // Direct origin bypass without Cf-Access-Jwt-Assertion -> 403.
    const bypass = await realFetch(localMcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}` },
      body: '{}'
    })
    expect(bypass.status).toBe(403)

    // Wrong AUD / wrong ISS / expired / bad signature -> 403.
    for (const badJwt of [
      makeAccessJwt(pair.privateKey, { ...baseClaims, aud: 'wrong-aud' }),
      makeAccessJwt(pair.privateKey, { ...baseClaims, iss: 'https://evil.cloudflareaccess.com' }),
      makeAccessJwt(pair.privateKey, { ...baseClaims, exp: nowSec - 300 }),
      makeAccessJwt(otherPair.privateKey, baseClaims)
    ]) {
      const res = await realFetch(localMcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Cf-Access-Jwt-Assertion': badJwt },
        body: '{}'
      })
      expect(res.status).toBe(403)
    }

    const validJwt = makeAccessJwt(pair.privateKey, baseClaims)
    const client = new Client({ name: 'e2e-cf-access', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(localMcpUrl), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Cf-Access-Jwt-Assertion': validJwt
          }
        }
      })
    )
    clients.push(client)

    const agentsRes = await client.callTool({ name: 'list_agents', arguments: {} })
    expect(JSON.parse((agentsRes.content as Array<{ text: string }>)[0]!.text)).toEqual({
      agents: [{ id: 'acc-1:agent-research', name: 'Research Bot', description: '', kind: 'bot', platform: 'grok', mode: 'fresh' }]
    })

    // Scoped token still blocks agent-private despite valid Access JWT.
    const outOfScope = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-private', task: 'Escalate' }
    })
    expect(outOfScope.isError).toBe(true)

    // Category approval (send=ask) still requires Decision Inbox approval.
    const pending = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Summarize release notes' }
    })
    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards).toHaveLength(1)
    })
    await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })
    const completed = await pending
    expect(completed.isError).toBeFalsy()
    expect(jwksFetches).toBe(1)

    // Audit log contains verified Access identity + token label, and never raw JWT / tokens.
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.accessIdentity === 'alice@example.com' && e.decision === 'approved')).toBe(true)
    const auditJson = JSON.stringify(audit)
    expect(auditJson).not.toContain(validJwt)
    expect(auditJson).not.toContain(bearer)
    expect(auditJson).not.toContain(tunnelToken)

    const userData = electronHarness.ensureUserDataDir()
    const auditPath = join(userData, 'botark-dispatch-audit.json')
    if (process.platform !== 'win32') expect((await stat(auditPath)).mode & 0o777).toBe(0o600)
    const auditDisk = await readFile(auditPath, 'utf8')
    expect(auditDisk).toContain('alice@example.com')
    expect(auditDisk).not.toContain(validJwt)
    expect(auditDisk).not.toContain(bearer)
    expect(auditDisk).not.toContain(tunnelToken)
    const configDisk = await readFile(join(userData, 'botark-dispatch-mcp.json'), 'utf8')
    expect(configDisk).not.toContain(tunnelToken)
    const vaultDisk = await readFile(join(userData, 'bothub-vault.json'), 'utf8')
    expect(vaultDisk).not.toContain(tunnelToken)

    // Account purge immediately kills the named tunnel process.
    await handleDispatchAccountPurged('*')
    expect(fakeProc.kill).toHaveBeenCalled()
    expect((await ipc({ op: 'getState' })).runtime.running).toBe(false)
  })
})
