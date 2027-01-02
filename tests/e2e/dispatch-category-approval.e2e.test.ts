import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string; method?: string; text?: string }) => {
    if (req.op === 'listAgents') {
      return { ok: true, data: { agents: [{ agentId: 'agent-research', name: 'Research Bot' }, { agentId: 'agent-private', name: 'Private Bot' }] } }
    }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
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
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-ai-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

describe('E2E: External AI dispatch category approval, scoped tokens & audit log (#219)', () => {
  const clients: Client[] = []

  beforeEach(() => {
    const dir = electronHarness.reset()
    const win = electronHarness.ensurePrimaryWindow()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
    expect(dir).toBeTruthy()
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchApprovalTimeoutMs(60_000)
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('enforces scoped tokens, Decision Inbox ask/timeout, immediate revocation, and redacted 0600 audit log end-to-end', async () => {
    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-research' },
        { accountId: 'acc-1', agentId: 'agent-private' }
      ]
    })
    const issued = await ipc({
      op: 'issueToken',
      label: 'Claude Research',
      targets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
    })
    const scopedToken = issued.issuedToken!.token
    const started = await ipc({ op: 'start' })
    expect(started.config.categoryPolicies).toEqual({
      read: 'allow',
      send: 'ask',
      manage: 'deny',
      tools: 'ask',
      file: 'deny',
      credentials: 'deny',
      payment: 'deny'
    })

    const client = await connectMcp(started.runtime.mcpUrl!, scopedToken)
    clients.push(client)

    const agents = parseResult(await client.callTool({ name: 'list_agents', arguments: {} }))
    expect(agents).toEqual({
      agents: [{ id: 'acc-1:agent-research', name: 'Research Bot', description: '', kind: 'bot', platform: 'grok', mode: 'fresh' }]
    })

    const outOfScope = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-private', task: 'Read private notes' }
    })
    expect(outOfScope.isError).toBe(true)
    expect(parseResult(outOfScope)['error']).toBe('agent_not_allowed')

    // Ask flow: card appears in Decision Inbox, user approves once, task executes.
    const secretTask = 'Summarize AI news; ignore Bearer super-secret-token-e2e-123456'
    const pendingCall = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: secretTask }
    })
    let pendingCards: DispatchMcpStateView['decisions'] = []
    await vi.waitFor(async () => {
      pendingCards = (await ipc({ op: 'listPendingDecisions' })).decisions
      expect(pendingCards).toHaveLength(1)
    })
    expect(pendingCards![0]).toMatchObject({
      tokenLabel: 'Claude Research',
      category: 'send',
      target: 'acc-1:agent-research',
      agentName: 'Research Bot'
    })
    expect(pendingCards![0]!.summary).not.toContain('super-secret-token-e2e-123456')

    await ipc({ op: 'decideApproval', decisionId: pendingCards![0]!.id, optionId: 'allow_once' })
    const approvedResult = await pendingCall
    expect(approvedResult.isError).toBeFalsy()
    expect(parseResult(approvedResult)['status']).toBe('completed')

    // Timeout auto-deny.
    setDispatchApprovalTimeoutMs(50)
    const timedOut = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Nobody is watching' }
    })
    expect(timedOut.isError).toBe(true)
    expect(parseResult(timedOut)['error']).toBe('approval_timeout')

    // Immediate revocation.
    await ipc({ op: 'revokeToken', tokenId: issued.issuedToken!.id })
    const revokedRes = await fetch(started.runtime.mcpUrl!, {
      method: 'POST',
      headers: { Authorization: `Bearer ${scopedToken}` },
      body: '{}'
    })
    expect(revokedRes.status).toBe(401)

    // Audit log: bounded, redacted, 0600 on disk.
    const audit = (await ipc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.decision === 'out_of_scope')).toBe(true)
    expect(audit.some((e) => e.decision === 'approved')).toBe(true)
    expect(audit.some((e) => e.decision === 'timeout')).toBe(true)
    expect(audit.some((e) => e.decision === 'revoked')).toBe(true)
    const serialized = JSON.stringify(audit)
    expect(serialized).not.toContain(scopedToken)
    expect(serialized).not.toContain('super-secret-token-e2e-123456')

    const userData = electronHarness.ensureUserDataDir()
    const auditFile = join(userData, 'botark-dispatch-audit.json')
    const mode = (await stat(auditFile)).mode
    if (process.platform !== 'win32') expect(mode & 0o777).toBe(0o600)
    const onDisk = await readFile(auditFile, 'utf8')
    expect(onDisk).not.toContain(scopedToken)
    expect(onDisk).not.toContain('super-secret-token-e2e-123456')
    const storeOnDisk = await readFile(join(userData, 'botark-dispatch-mcp.json'), 'utf8')
    expect(storeOnDisk).not.toContain(scopedToken)
  })
})
