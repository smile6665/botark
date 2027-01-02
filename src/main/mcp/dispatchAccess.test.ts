import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalDispatchTargetId, type DispatchAuditEntry } from '@shared/dispatchMcp'
import type { DispatchAuditInput } from './dispatchAuditLog'
import {
  generateDispatchToken,
  startDispatchMcpServer,
  type RunningDispatchServer
} from './dispatchServer'

function mcpCall(url: string, headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  }).then(async (res) => ({
    status: res.status,
    body: (await res.json()) as {
      error?: string
      result?: { isError?: boolean; content: Array<{ text: string }> }
    }
  }))
}

function parseTool(body: { result?: { content: Array<{ text: string }> } }): Record<string, unknown> {
  return JSON.parse(body.result!.content[0]!.text) as Record<string, unknown>
}

describe('Dispatch MCP additive Cloudflare Access enforcement (#245)', () => {
  let server: RunningDispatchServer | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it('fails closed with 403 when Access JWT is missing/invalid while keeping Bearer, scope, approval & audit intact', async () => {
    const token = generateDispatchToken()
    const audits: DispatchAuditEntry[] = []
    let accessEnabled = true
    const rawJwt = 'eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.eyJzdWIiOiJ1c2VyLTEiLCJlbWFpbCI6ImFsaWNlQGV4YW1wbGUuY29tIn0.c2lnbmF0dXJlLWJ5dGVzLTEyMzQ1Njc4'
    const requestApproval = vi.fn(async () => 'approved' as const)
    const runTask = vi.fn(async () => 'done')

    server = await startDispatchMcpServer({
      authenticate: (header) => {
        if (header !== `Bearer ${token}`) return { status: 'unauthorized' }
        return {
          status: 'ok',
          caller: {
            tokenId: 'tok_scoped',
            tokenLabel: 'ChatGPT Scoped',
            kind: 'named',
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
          }
        }
      },
      verifyAccess: async (headers) => {
        if (!accessEnabled) return { ok: true, identity: undefined }
        const assertion = headers['cf-access-jwt-assertion']
        if (typeof assertion !== 'string' || !assertion) return { ok: false, reason: 'access_missing' }
        if (assertion !== rawJwt) return { ok: false, reason: 'access_signature' }
        return { ok: true, identity: 'alice@example.com' }
      },
      getPolicy: (category) => (category === 'send' ? 'ask' : 'allow'),
      listAgents: async (targets) =>
        targets.map((t) => {
          const id = canonicalDispatchTargetId(t)
          return {
            id,
            name: id.split(':').at(-1) ?? id,
            description: '',
            accountLabel: 'Grok',
            kind: 'bot' as const,
            platformId: 'grok'
          }
        }),
      requestApproval,
      runTask,
      onAudit: (entry: DispatchAuditInput) => {
        audits.push({ ...entry, id: `aud_${audits.length}`, timestampMs: 1_800_000_000_000 })
      }
    })

    // 1. Valid BotArk Bearer but missing Access assertion -> 403 (direct origin bypass rejected).
    const bypass = await mcpCall(server.mcpUrl, { Authorization: `Bearer ${token}` }, 'list_agents')
    expect(bypass.status).toBe(403)
    expect(bypass.body.error).toBe('access_forbidden')

    // 2. Invalid Access assertion -> 403.
    const badJwt = await mcpCall(
      server.mcpUrl,
      { Authorization: `Bearer ${token}`, 'Cf-Access-Jwt-Assertion': `${rawJwt}tampered` },
      'list_agents'
    )
    expect(badJwt.status).toBe(403)

    // 3. Valid Access assertion but missing/wrong BotArk Bearer -> 401 (Bearer still enforced).
    const noBearer = await mcpCall(server.mcpUrl, { 'Cf-Access-Jwt-Assertion': rawJwt }, 'list_agents')
    expect(noBearer.status).toBe(401)

    // 4. Valid Access + valid Bearer -> list_agents succeeds with accessIdentity in audit.
    const listed = await mcpCall(
      server.mcpUrl,
      { Authorization: `Bearer ${token}`, 'Cf-Access-Jwt-Assertion': rawJwt },
      'list_agents'
    )
    expect(listed.status).toBe(200)
    expect(parseTool(listed.body)).toEqual({
      agents: [{ id: 'acc-1:agent-research', name: 'agent-research', description: '', kind: 'bot', platform: 'grok' }]
    })

    // 5. Valid Access + valid Bearer + out-of-scope target -> still blocked by token scope.
    const outOfScope = await mcpCall(
      server.mcpUrl,
      { Authorization: `Bearer ${token}`, 'Cf-Access-Jwt-Assertion': rawJwt },
      'delegate_task',
      { agent_id: 'acc-1:agent-private', task: 'Escalate' }
    )
    expect(outOfScope.status).toBe(200)
    expect(parseTool(outOfScope.body)['error']).toBe('agent_not_allowed')
    expect(requestApproval).not.toHaveBeenCalled()

    // 6. Valid Access + valid Bearer + allowed target -> still requires category approval.
    const delegated = await mcpCall(
      server.mcpUrl,
      { Authorization: `Bearer ${token}`, 'Cf-Access-Jwt-Assertion': rawJwt },
      'delegate_task',
      { agent_id: 'acc-1:agent-research', task: 'Summarize news' }
    )
    expect(delegated.status).toBe(200)
    expect(requestApproval).toHaveBeenCalledTimes(1)
    expect(parseTool(delegated.body)['status']).toBe('completed')

    const approvedAudit = audits.find((e) => e.tool === 'delegate_task' && e.decision === 'approved')
    expect(approvedAudit).toMatchObject({
      tokenLabel: 'ChatGPT Scoped',
      accessIdentity: 'alice@example.com'
    })
    expect(audits.some((e) => e.errorCategory === 'access_missing')).toBe(true)
    expect(JSON.stringify(audits)).not.toContain(rawJwt)
    expect(JSON.stringify(audits)).not.toContain(token)
  })
})
