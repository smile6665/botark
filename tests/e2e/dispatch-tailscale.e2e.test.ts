import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'
import type { NetworkInterfaceMap } from '@main/mobileSync/mobileSyncBindPolicy'
import type { TailscaleCliRunResult, TailscaleCliRunner } from '@main/mcp/tailscaleTunnel'

const SIMULATED_TS_IP = '100.101.102.103'

const httpMockState = vi.hoisted(() => ({
  simulatedPrimaryPorts: new Set<number>(),
  nextRemoteAddress: undefined as string | undefined
}))

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const srv = actual.createServer(...args)
      srv.prependListener('connection', (socket) => {
        if (httpMockState.nextRemoteAddress !== undefined) {
          Object.defineProperty(socket, 'remoteAddress', {
            value: httpMockState.nextRemoteAddress,
            configurable: true
          })
        }
      })
      const origListen = srv.listen.bind(srv) as (...a: unknown[]) => typeof srv
      const origAddress = srv.address.bind(srv)
      let simulated = false
      ;(srv as unknown as { listen: (...a: unknown[]) => typeof srv }).listen = (...listenArgs: unknown[]) => {
        const port = listenArgs[0]
        const host = listenArgs[1]
        if (host === SIMULATED_TS_IP) {
          simulated = true
          srv.once('listening', () => {
            const addr = origAddress()
            if (addr && typeof addr !== 'string') httpMockState.simulatedPrimaryPorts.add(addr.port)
          })
          return origListen(port, '127.0.0.1', listenArgs[2])
        }
        if (host === '127.0.0.1' && typeof port === 'number' && httpMockState.simulatedPrimaryPorts.has(port)) {
          return origListen(0, '127.0.0.1', listenArgs[2])
        }
        return origListen(...listenArgs)
      }
      ;(srv as unknown as { address: () => ReturnType<typeof srv.address> }).address = () => {
        const addr = origAddress()
        if (addr && typeof addr !== 'string' && simulated) return { ...addr, address: SIMULATED_TS_IP }
        return addr
      }
      return srv
    }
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
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_ts_e2e' } }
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
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTailscaleDepsForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { readTailscaleServeMarker } from '@main/mcp/tailscaleTunnel'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

const TS_IFACES: NetworkInterfaceMap = {
  lo0: [
    {
      address: '127.0.0.1',
      netmask: '255.0.0.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: true,
      cidr: '127.0.0.1/8'
    }
  ],
  utun3: [
    {
      address: SIMULATED_TS_IP,
      netmask: '255.192.0.0',
      family: 'IPv4',
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: `${SIMULATED_TS_IP}/10`
    }
  ]
}

function makeFakeTailscaleCli() {
  const dnsName = 'my-mac.tail1234.ts.net'
  const proxies = new Map<string, string>()
  const calls: string[][] = []
  const runCli: TailscaleCliRunner = async (_binary, args) => {
    calls.push([...args])
    if (args[0] === 'status') {
      const res: TailscaleCliRunResult = {
        ok: true,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: `${dnsName}.` },
          TailscaleIPs: [SIMULATED_TS_IP]
        }),
        stderr: ''
      }
      return res
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      const tcp: Record<string, { HTTPS: boolean }> = {}
      const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {}
      for (const [port, proxy] of proxies) {
        tcp[port] = { HTTPS: true }
        web[`${dnsName}:${port}`] = { Handlers: { '/': { Proxy: proxy } } }
      }
      return { ok: true, stdout: JSON.stringify({ TCP: tcp, Web: web }), stderr: '' }
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      proxies.set(args[2]!.replace(/^--https=/, ''), args[3]!)
      return { ok: true, stdout: '', stderr: '' }
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      proxies.delete(args[1]!.replace(/^--https=/, ''))
      return { ok: true, stdout: '', stderr: '' }
    }
    return { ok: false, stdout: '', stderr: 'unexpected args', code: 'exit_nonzero' }
  }
  return { runCli, calls, proxies }
}

describe('E2E: Tailscale mode for Dispatch MCP connector (#325)', () => {
  const clients: Client[] = []
  let fakeCli: ReturnType<typeof makeFakeTailscaleCli>

  beforeEach(() => {
    electronHarness.reset()
    const win = electronHarness.ensurePrimaryWindow()
    httpMockState.simulatedPrimaryPorts.clear()
    httpMockState.nextRemoteAddress = undefined
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    setDispatchApprovalTimeoutMs(60_000)
    fakeCli = makeFakeTailscaleCli()
    setDispatchTailscaleDepsForTests({
      detect: { ifaces: TS_IFACES, binary: '/usr/bin/tailscale', runCli: fakeCli.runCli },
      serve: { binary: '/usr/bin/tailscale', runCli: fakeCli.runCli }
    })
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    httpMockState.nextRemoteAddress = undefined
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('serves scoped MCP tools over Tailscale with remote-address gate, Decision Inbox, audit log, and serve teardown', async () => {
    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { accountId: 'acc-1', agentId: 'agent-private' }
      ]
    })
    const issued = await ipc({
      op: 'issueToken',
      label: 'Tailnet Connector',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
    })
    const bearer = issued.issuedToken!.token

    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.tunnelMode).toBe('tailscale')
    expect(started.runtime.mcpUrl).toMatch(new RegExp(`^http://${SIMULATED_TS_IP.replace(/\./g, '\\.')}:\\d+/mcp$`))
    expect(electronHarness.showMessageBoxMock).toHaveBeenCalledTimes(1)

    const port = Number(new URL(started.runtime.mcpUrl!).port)
    const localMcpUrl = `http://127.0.0.1:${port}/mcp`

    // LAN peer spoofing X-Forwarded-For is rejected with HTTP 403 before Bearer auth.
    httpMockState.nextRemoteAddress = '192.168.1.50'
    const spoofed = await fetch(localMcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        Connection: 'close',
        'X-Forwarded-For': '100.64.0.5'
      },
      body: '{}'
    })
    expect(spoofed.status).toBe(403)
    httpMockState.nextRemoteAddress = undefined

    // Real MCP SDK client over the Tailscale-bound listener (scoped Bearer + Decision Inbox).
    const client = new Client({ name: 'e2e-tailscale', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(localMcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } }
      })
    )
    clients.push(client)

    const agentsRes = await client.callTool({ name: 'list_agents', arguments: {} })
    expect(JSON.parse((agentsRes.content as Array<{ text: string }>)[0]!.text)).toEqual({
      agents: [{ id: 'acc-1:agent-research', name: 'Research Bot', description: '', kind: 'bot', platform: 'grok', mode: 'fresh' }]
    })

    const outOfScope = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-private', task: 'Escalate' }
    })
    expect(outOfScope.isError).toBe(true)

    const pending = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Summarize tailnet status' }
    })
    let cards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      cards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(cards).toHaveLength(1)
    })
    await ipc({ op: 'decideApproval', decisionId: cards![0]!.id, optionId: 'allow_once' })
    const completed = await pending
    expect(completed.isError).toBeFalsy()

    // Credentials & payment remain hard-denied.
    const tampered = await ipc({ op: 'setCategoryPolicy', category: 'credentials', policy: 'allow' })
    expect(tampered.config.categoryPolicies.credentials).toBe('deny')
    expect(tampered.config.categoryPolicies.payment).toBe('deny')

    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.tokenLabel === 'Tailnet Connector' && e.decision === 'approved')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(bearer)
    const auditPath = join(electronHarness.ensureUserDataDir(), 'botark-dispatch-audit.json')
    if (process.platform !== 'win32') expect((await stat(auditPath)).mode & 0o777).toBe(0o600)

    for (const c of clients.splice(0)) await c.close().catch(() => undefined)

    // Switch to tailscale serve HTTPS opt-in, verify rule creation and clean teardown on Off.
    await ipc({ op: 'setTunnelMode', mode: 'off' })
    await ipc({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 443 })
    await ipc({ op: 'setTunnelMode', mode: 'tailscale' })
    const serveStarted = await ipc({ op: 'start' })
    expect(serveStarted.runtime.running).toBe(true)
    expect(serveStarted.runtime.mcpUrl).toBe('https://my-mac.tail1234.ts.net/mcp')
    expect(fakeCli.proxies.get('443')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(readTailscaleServeMarker()).toMatchObject({ httpsPort: 443, host: 'my-mac.tail1234.ts.net' })

    const stopped = await ipc({ op: 'setTunnelMode', mode: 'off' })
    expect(stopped.runtime.running).toBe(false)
    expect(fakeCli.proxies.has('443')).toBe(false)
    expect(fakeCli.calls.some((c) => c.includes('reset'))).toBe(false)
    expect(readTailscaleServeMarker()).toBeUndefined()

    // Re-enabling in Off mode binds loopback only.
    const loopback = await ipc({ op: 'start' })
    expect(loopback.runtime.running).toBe(true)
    expect(loopback.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })
})
