import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { canonicalDispatchTargetId, type DispatchAgentTarget, type DispatchCategoryPolicies, type DispatchGrokAgentOption } from '@shared/dispatchMcp'
import {
  generateDispatchToken,
  hashDispatchToken,
  resolveAllowedTarget,
  startDispatchMcpServer,
  verifyDispatchBearer,
  type RunningDispatchServer
} from './dispatchServer'

const ALL_AGENTS: DispatchGrokAgentOption[] = [
  {
    accountId: 'acc-1',
    agentId: 'agent-research',
    id: 'acc-1:agent-research',
    name: 'Research Bot',
    description: 'Finds and summarizes sources',
    accountLabel: 'researcher@example.com'
  },
  {
    accountId: 'acc-1',
    agentId: 'agent-private',
    id: 'acc-1:agent-private',
    name: 'Private Bot',
    description: 'Not allowlisted',
    accountLabel: 'researcher@example.com'
  },
  {
    accountId: 'acc-2',
    agentId: 'agent-writer',
    id: 'acc-2:agent-writer',
    name: 'Writer Bot',
    description: 'Drafts documents',
    accountLabel: 'writer@example.com'
  }
]

describe('dispatch MCP bearer auth & allowlist helpers', () => {
  it('generates 256-bit tokens and verifies only the exact SHA-256 match', () => {
    const token = generateDispatchToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const hash = hashDispatchToken(token)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toContain(token)

    expect(verifyDispatchBearer(`Bearer ${token}`, hash)).toBe(true)
    expect(verifyDispatchBearer(`bearer ${token}`, hash)).toBe(true)
    expect(verifyDispatchBearer(undefined, hash)).toBe(false)
    expect(verifyDispatchBearer('', hash)).toBe(false)
    expect(verifyDispatchBearer('Basic abc', hash)).toBe(false)
    expect(verifyDispatchBearer(`Bearer ${generateDispatchToken()}`, hash)).toBe(false)
    expect(verifyDispatchBearer(`Bearer ${token}`, undefined)).toBe(false)
  })

  it('resolves canonical ids and unambiguous bare ids strictly within the allowlist', () => {
    const allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    expect(resolveAllowedTarget('acc-1:agent-research', allowlist)).toEqual(allowlist[0])
    expect(resolveAllowedTarget('agent-research', allowlist)).toEqual(allowlist[0])
    expect(resolveAllowedTarget('agent-private', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget('acc-2:agent-research', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget('', allowlist)).toBeUndefined()
    expect(resolveAllowedTarget(42, allowlist)).toBeUndefined()
  })
})

describe('dispatch MCP HTTP server', () => {
  let server: RunningDispatchServer | undefined
  const clients: Client[] = []

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await server?.close()
    server = undefined
  })

  async function connectClient(url: string, token: string): Promise<Client> {
    const client = new Client({ name: 'test-dot', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
    await client.connect(transport)
    clients.push(client)
    return client
  }

  function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    const content = result.content as Array<{ type: string; text: string }>
    return JSON.parse(content[0]!.text) as Record<string, unknown>
  }

  it('rejects missing, malformed, or wrong bearer tokens with 401 and browser origins with 403', async () => {
    const token = generateDispatchToken()
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [],
      listAgents: async () => [],
      runTask: async () => 'ok'
    })
    expect(server.localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const noAuth = await fetch(server.mcpUrl, { method: 'POST', body: '{}' })
    expect(noAuth.status).toBe(401)

    const wrongAuth = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${generateDispatchToken()}` },
      body: '{}'
    })
    expect(wrongAuth.status).toBe(401)

    const browserOrigin = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
      body: '{}'
    })
    expect(browserOrigin.status).toBe(403)

    const client = await connectClient(server.mcpUrl, token)
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      'call_mini_app',
      'delegate_task',
      'get_room_messages',
      'get_status',
      'get_task_result',
      'list_active_runs',
      'list_agents',
      'list_mini_apps',
      'list_rooms',
      'stop_run',
      'submit_mini_app'
    ])
  })

  it('lists only allowlisted agents and rejects delegate_task for non-allowlisted agents', async () => {
    const token = generateDispatchToken()
    let allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    const runTask = vi.fn(async () => 'done')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => allowlist,
      listAgents: async (targets) => {
        const keys = new Set(targets.map(canonicalDispatchTargetId))
        return ALL_AGENTS.filter((agent) => keys.has(agent.id))
      },
      runTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const listed = parseToolJson(await client.callTool({ name: 'list_agents', arguments: {} }))
    expect(listed).toEqual({
      agents: [
        {
          id: 'acc-1:agent-research',
          name: 'Research Bot',
          description: 'Finds and summarizes sources',
          kind: 'bot',
          platform: 'grok'
        }
      ]
    })

    const blocked = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-private', task: 'Read private notes' }
    })
    expect(blocked.isError).toBe(true)
    expect(parseToolJson(blocked)['error']).toBe('agent_not_allowed')
    expect(runTask).not.toHaveBeenCalled()

    allowlist = [{ accountId: 'acc-2', agentId: 'agent-writer' }]
    const revoked = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Summarize this' }
    })
    expect(revoked.isError).toBe(true)
    expect(runTask).not.toHaveBeenCalled()
  })

  it('sends only the task text to the allowlisted target and returns the completed result', async () => {
    const token = generateDispatchToken()
    const allowlist: DispatchAgentTarget[] = [{ accountId: 'acc-1', agentId: 'agent-research' }]
    const runTask = vi.fn(async (target: DispatchAgentTarget, task: string) => {
      expect(target).toEqual(allowlist[0])
      expect(task).toBe('Summarize https://example.com in 3 bullets')
      return '• Point 1\n• Point 2\n• Point 3'
    })

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => allowlist,
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const res = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: '  Summarize https://example.com in 3 bullets  ' }
    })
    expect(res.isError).toBeFalsy()
    const payload = parseToolJson(res)
    expect(payload['status']).toBe('completed')
    expect(payload['result']).toBe('• Point 1\n• Point 2\n• Point 3')
    expect(typeof payload['task_id']).toBe('string')
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('returns running when a task outlives the inline wait, then serves the finished result via get_task_result', async () => {
    const token = generateDispatchToken()
    let finishTask!: (value: string) => void
    const pending = new Promise<string>((resolve) => {
      finishTask = resolve
    })

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask: () => pending,
      defaultWaitMs: 40
    })

    const client = await connectClient(server.mcpUrl, token)
    const started = parseToolJson(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Long research task' }
      })
    )
    expect(started['status']).toBe('running')
    const taskId = started['task_id'] as string
    expect(taskId).toBeTruthy()

    expect(parseToolJson(await client.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))['status']).toBe('running')

    finishTask('Final report')
    await new Promise((resolve) => setTimeout(resolve, 20))

    const finished = parseToolJson(await client.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))
    expect(finished).toEqual({ task_id: taskId, status: 'completed', result: 'Final report' })
  })

  it('marks tasks failed when the executor rejects or times out', async () => {
    const token = generateDispatchToken()
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask: async (_target, _task, signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        throw new Error('aborted')
      },
      defaultWaitMs: 20,
      maxWaitMs: 60
    })

    const client = await connectClient(server.mcpUrl, token)
    const started = parseToolJson(
      await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Will time out' }
      })
    )
    expect(started['status']).toBe('running')
    await new Promise((resolve) => setTimeout(resolve, 80))
    const failed = parseToolJson(
      await client.callTool({ name: 'get_task_result', arguments: { task_id: started['task_id'] as string } })
    )
    expect(failed['status']).toBe('failed')
    expect(String(failed['error'])).toContain('Timed out')
  })

  it('asks for desktop confirmation when enabled and blocks declined tasks', async () => {
    const token = generateDispatchToken()
    let confirmEach = true
    const confirmTask = vi.fn(async () => false)
    const runTask = vi.fn(async () => 'should not run')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask,
      shouldConfirmTask: () => confirmEach,
      confirmTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const declined = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Draft a tweet' }
    })
    expect(declined.isError).toBe(true)
    expect(parseToolJson(declined)['error']).toBe('declined')
    expect(confirmTask).toHaveBeenCalledWith({ agentName: 'Research Bot', task: 'Draft a tweet' })
    expect(runTask).not.toHaveBeenCalled()

    confirmEach = false
    const allowed = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Draft a tweet' }
    })
    expect(confirmTask).toHaveBeenCalledTimes(1)
    expect(parseToolJson(allowed)['status']).toBe('completed')
  })

  it('does not execute a delegated task approved after the server was closed', async () => {
    const token = generateDispatchToken()
    let resolveConfirm!: (approved: boolean) => void
    const confirmTask = vi.fn(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve }))
    const runTask = vi.fn(async () => 'should not run')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask,
      shouldConfirmTask: () => true,
      confirmTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const pending = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Stale approval' }
    }).catch(() => undefined)
    await vi.waitFor(() => expect(confirmTask).toHaveBeenCalledTimes(1))

    await server.close()
    server = undefined
    resolveConfirm(true)
    await pending
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runTask).not.toHaveBeenCalled()
  })

  it('declines a delegated task when desktop confirmation exceeds the timeout', async () => {
    const token = generateDispatchToken()
    const runTask = vi.fn(async () => 'should not run')
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask,
      shouldConfirmTask: () => true,
      confirmTask: () => new Promise<boolean>(() => undefined),
      confirmTimeoutMs: 30
    })

    const client = await connectClient(server.mcpUrl, token)
    const res = await client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Unattended approval' }
    })
    expect(res.isError).toBe(true)
    expect(parseToolJson(res)['error']).toBe('declined')
    expect(runTask).not.toHaveBeenCalled()
  })

  it('does not open a confirmation dialog if the server closes while listAgents is resolving', async () => {
    const token = generateDispatchToken()
    let resolveAgents!: (agents: DispatchGrokAgentOption[]) => void
    const listAgents = vi.fn(() => new Promise<DispatchGrokAgentOption[]>((resolve) => { resolveAgents = resolve }))
    const confirmTask = vi.fn(async () => true)
    const runTask = vi.fn(async () => 'should not run')

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents,
      runTask,
      shouldConfirmTask: () => true,
      confirmTask
    })

    const client = await connectClient(server.mcpUrl, token)
    const pending = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-research', task: 'Close during lookup' }
    }).catch(() => undefined)
    await vi.waitFor(() => expect(listAgents).toHaveBeenCalledTimes(1))

    await server.close()
    server = undefined
    resolveAgents(ALL_AGENTS.slice(0, 1))
    await pending
    expect(confirmTask).not.toHaveBeenCalled()
    expect(runTask).not.toHaveBeenCalled()
  })

  it('serves unauthenticated GET/HEAD /healthz without triggering onActivity, binds fixed ports, and rejects EADDRINUSE', async () => {
    const token = generateDispatchToken()
    const onActivity = vi.fn()
    const probe = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [],
      listAgents: async () => [],
      runTask: async () => 'ok',
      host: '0.0.0.0',
      port: 0,
      onActivity
    })
    const fixedPort = probe.port
    expect(probe.localUrl).toBe(`http://127.0.0.1:${fixedPort}`)
    try {
      await expect(
        startDispatchMcpServer({
          getTokenHash: () => hashDispatchToken(token),
          getAllowlist: () => [],
          listAgents: async () => [],
          runTask: async () => 'ok',
          host: '0.0.0.0',
          port: fixedPort
        })
      ).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await probe.close()
    }

    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [],
      listAgents: async () => [],
      runTask: async () => 'ok',
      host: '127.0.0.1',
      port: fixedPort,
      onActivity
    })
    expect(server.port).toBe(fixedPort)
    expect(server.healthUrl).toBe(`http://127.0.0.1:${fixedPort}/healthz`)

    const res = await fetch(server.healthUrl)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body['ok']).toBe(true)
    expect(body['service']).toBe('botark-dispatch')
    expect(typeof body['uptime_ms']).toBe('number')
    expect(body['in_flight']).toBe(0)
    expect(JSON.stringify(body)).not.toContain(token)

    const headRes = await fetch(server.healthUrl, { method: 'HEAD' })
    expect(headRes.status).toBe(200)

    const postRes = await fetch(server.healthUrl, { method: 'POST' })
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get('allow')).toBe('GET, HEAD')

    expect(onActivity).not.toHaveBeenCalled()
  })

  it('serves concurrent stateless tools/list and tools/call POSTs with identical schemas and isolated responses', async () => {
    const token = generateDispatchToken()
    server = await startDispatchMcpServer({
      getTokenHash: () => hashDispatchToken(token),
      getAllowlist: () => [{ accountId: 'acc-1', agentId: 'agent-research' }],
      listAgents: async () => ALL_AGENTS.slice(0, 1),
      runTask: async (_target, task) => `done:${task}`
    })
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    }
    const responses = await Promise.all(
      Array.from({ length: 30 }, (_, i) => {
        const body = i % 3 === 0
          ? { jsonrpc: '2.0', id: i, method: 'tools/list', params: {} }
          : i % 3 === 1
            ? { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'list_agents', arguments: {} } }
            : { jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-research', task: `t${i}` } } }
        return fetch(server!.mcpUrl, { method: 'POST', headers, body: JSON.stringify(body) })
          .then(async (r) => ({ status: r.status, json: await r.json() as { id: number; result: Record<string, unknown> } }))
      })
    )
    for (let i = 0; i < responses.length; i++) {
      const res = responses[i]!
      expect(res.status).toBe(200)
      expect(res.json.id).toBe(i)
      if (i % 3 === 0) {
        expect((res.json.result['tools'] as Array<{ name: string }>).map((t) => t.name)).toEqual([
          'list_agents',
          'delegate_task',
          'get_task_result',
          'get_status',
          'submit_mini_app',
          'list_mini_apps',
          'call_mini_app',
          'list_rooms',
          'get_room_messages',
          'list_active_runs',
          'stop_run'
        ])
      } else if (i % 3 === 1) {
        const content = res.json.result['content'] as Array<{ text: string }>
        expect(JSON.parse(content[0]!.text)).toEqual({
          agents: [
            {
              id: 'acc-1:agent-research',
              name: 'Research Bot',
              description: 'Finds and summarizes sources',
              kind: 'bot',
              platform: 'grok'
            }
          ]
        })
      } else {
        const content = res.json.result['content'] as Array<{ text: string }>
        expect(JSON.parse(content[0]!.text)).toMatchObject({ status: 'completed', result: `done:t${i}` })
      }
    }
  })

  describe('category policies, scoped tokens, revocation & audit log', () => {
    it('enforces allow/ask/deny per category and hard-denies credentials/payment tools', async () => {
      const token = generateDispatchToken()
      const runTask = vi.fn(async () => 'ok')
      const requestApproval = vi.fn<NonNullable<Parameters<typeof startDispatchMcpServer>[0]['requestApproval']>>(
        async () => 'approved'
      )
      const audit: Array<Record<string, unknown>> = []
      let policies: DispatchCategoryPolicies = {
        read: 'allow',
        send: 'ask',
        manage: 'deny',
        tools: 'ask',
        file: 'deny',
        credentials: 'deny',
        payment: 'deny'
      }

      server = await startDispatchMcpServer({
        authenticate: () => ({
          status: 'ok',
          caller: {
            tokenId: 'tok_test',
            tokenLabel: 'Test Caller',
            kind: 'named',
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
          }
        }),
        getPolicy: (category) => policies[category],
        listAgents: async (targets) => ALL_AGENTS.filter((a) => targets.some((t) => canonicalDispatchTargetId(t) === a.id)),
        runTask,
        requestApproval,
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const client = await connectClient(server.mcpUrl, token)
      expect(parseToolJson(await client.callTool({ name: 'get_status', arguments: {} }))['ok']).toBe(true)
      expect(parseToolJson(await client.callTool({ name: 'list_agents', arguments: {} }))).toHaveProperty('agents')

      const sent = await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Summarize AI news' }
      })
      expect(sent.isError).toBeFalsy()
      expect(requestApproval).toHaveBeenCalledTimes(1)
      expect(requestApproval.mock.calls[0]![0]).toMatchObject({
        tokenId: 'tok_test',
        tokenLabel: 'Test Caller',
        category: 'send',
        agentName: 'Research Bot',
        summary: 'Summarize AI news'
      })

      for (const [tool, expectedCategory] of [
        ['create_bot', 'manage'],
        ['read_file', 'file'],
        ['get_credentials', 'credentials'],
        ['pay_invoice', 'payment']
      ] as const) {
        const blocked = await client.callTool({ name: tool, arguments: {} })
        expect(blocked.isError).toBe(true)
        expect(parseToolJson(blocked)['error']).toBe('policy_denied')
        expect(audit.some((e) => e['tool'] === tool && e['category'] === expectedCategory && e['decision'] === 'denied')).toBe(true)
      }

      // Immediate policy change: read=deny blocks list_agents right away; send=allow skips approval.
      policies = { ...policies, read: 'deny', send: 'allow' }
      const readDenied = await client.callTool({ name: 'list_agents', arguments: {} })
      expect(readDenied.isError).toBe(true)
      expect(parseToolJson(readDenied)['error']).toBe('policy_denied')

      const directSend = await client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Now allowed directly' }
      })
      expect(directSend.isError).toBeFalsy()
      expect(requestApproval).toHaveBeenCalledTimes(1)
      expect(runTask).toHaveBeenCalledTimes(2)
    })

    it('isolates scoped tokens (list_agents, delegate_task, get_task_result) and audits out_of_scope', async () => {
      const tokenA = generateDispatchToken()
      const tokenB = generateDispatchToken()
      const hashA = hashDispatchToken(tokenA)
      const audit: Array<Record<string, unknown>> = []
      let finish!: (v: string) => void
      const gate = new Promise<string>((resolve) => { finish = resolve })

      server = await startDispatchMcpServer({
        authenticate: (header) => {
          const raw = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : ''
          const h = hashDispatchToken(raw)
          if (h === hashA) {
            return {
              status: 'ok',
              caller: {
                tokenId: 'tok_a',
                tokenLabel: 'Token A',
                kind: 'named',
                allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
              }
            }
          }
          return {
            status: 'ok',
            caller: {
              tokenId: 'tok_b',
              tokenLabel: 'Token B',
              kind: 'named',
              allowedTargets: [{ accountId: 'acc-2', agentId: 'agent-writer' }]
            }
          }
        },
        getPolicy: () => 'allow',
        listAgents: async (targets) => ALL_AGENTS.filter((a) => targets.some((t) => canonicalDispatchTargetId(t) === a.id)),
        runTask: () => gate,
        defaultWaitMs: 20,
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const clientA = await connectClient(server.mcpUrl, tokenA)
      const clientB = await connectClient(server.mcpUrl, tokenB)
      expect(parseToolJson(await clientA.callTool({ name: 'list_agents', arguments: {} }))).toEqual({
        agents: [
          {
            id: 'acc-1:agent-research',
            name: 'Research Bot',
            description: 'Finds and summarizes sources',
            kind: 'bot',
            platform: 'grok'
          }
        ]
      })
      expect(parseToolJson(await clientB.callTool({ name: 'list_agents', arguments: {} }))).toEqual({
        agents: [
          { id: 'acc-2:agent-writer', name: 'Writer Bot', description: 'Drafts documents', kind: 'bot', platform: 'grok' }
        ]
      })

      const crossSend = await clientB.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Steal research' }
      })
      expect(crossSend.isError).toBe(true)
      expect(parseToolJson(crossSend)['error']).toBe('agent_not_allowed')

      const started = parseToolJson(
        await clientA.callTool({
          name: 'delegate_task',
          arguments: { agent_id: 'acc-1:agent-research', task: 'Private research' }
        })
      )
      const taskId = started['task_id'] as string
      const crossRead = parseToolJson(await clientB.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))
      expect(crossRead['status']).toBe('not_found')
      expect(audit.some((e) => e['tokenId'] === 'tok_b' && e['decision'] === 'out_of_scope')).toBe(true)

      finish('secret result')
      await vi.waitFor(async () => {
        const own = parseToolJson(await clientA.callTool({ name: 'get_task_result', arguments: { task_id: taskId } }))
        expect(own['status']).toBe('completed')
      })
    })

    it('re-checks token revocation and policy after an ask approval resolves', async () => {
      const token = generateDispatchToken()
      let revoked = false
      let policy: 'allow' | 'ask' | 'deny' = 'ask'
      let resolveApproval!: (v: 'approved' | 'denied' | 'timeout') => void
      const runTask = vi.fn(async () => 'done')
      const audit: Array<Record<string, unknown>> = []

      server = await startDispatchMcpServer({
        authenticate: () =>
          revoked
            ? { status: 'revoked', tokenId: 'tok_r', tokenLabel: 'Revoked' }
            : {
                status: 'ok',
                caller: {
                  tokenId: 'tok_r',
                  tokenLabel: 'Revoked',
                  kind: 'named',
                  allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
                }
              },
        isCallerActive: () => !revoked,
        getPolicy: () => policy,
        listAgents: async () => ALL_AGENTS.slice(0, 1),
        runTask,
        requestApproval: () => new Promise((resolve) => { resolveApproval = resolve }),
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const client = await connectClient(server.mcpUrl, token)
      const pending = client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Waiting for approval' }
      }).catch(() => undefined)
      await vi.waitFor(() => expect(resolveApproval).toBeDefined())

      revoked = true
      resolveApproval('approved')
      const res = await pending
      expect(runTask).not.toHaveBeenCalled()
      if (res) expect(parseToolJson(res)['error']).toBe('token_revoked')
      expect(audit.some((e) => e['decision'] === 'revoked')).toBe(true)

      const after = await fetch(server.mcpUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: '{}'
      })
      expect(after.status).toBe(401)
      expect(await after.json()).toMatchObject({ error: 'token_revoked' })
    })

    it('routes read=ask tools (list_agents, get_status, get_task_result) through approval with honest audit entries and no result leak on cards', async () => {
      const token = generateDispatchToken()
      const approvals: Array<{ tool: string; category: string; summary: string }> = []
      const pendingResolvers: Array<(r: 'approved' | 'denied' | 'timeout') => void> = []
      const audit: Array<Record<string, unknown>> = []

      server = await startDispatchMcpServer({
        authenticate: () => ({
          status: 'ok',
          caller: {
            tokenId: 'tok_read',
            tokenLabel: 'Read Caller',
            kind: 'named',
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
          }
        }),
        getPolicy: (category) => (category === 'read' ? 'ask' : 'allow'),
        listAgents: async () => ALL_AGENTS.slice(0, 1),
        runTask: async () => 'PRIVATE_TASK_RESULT_BODY',
        requestApproval: (req) => {
          approvals.push({ tool: req.tool, category: req.category, summary: req.summary })
          return new Promise((resolve) => { pendingResolvers.push(resolve) })
        },
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const callRaw = (name: string, args: Record<string, unknown>) =>
        fetch(server!.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
        }).then(async (r) => (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } })

      // list_agents denied under read=ask
      const listPromise = callRaw('list_agents', {})
      await vi.waitFor(() => expect(pendingResolvers).toHaveLength(1))
      expect(approvals[0]).toMatchObject({ tool: 'list_agents', category: 'read' })
      pendingResolvers[0]!('denied')
      const listDenied = await listPromise
      expect(listDenied.result.isError).toBe(true)
      expect(parseToolJson(listDenied.result as never)['error']).toBe('declined')
      expect(audit.find((e) => e['tool'] === 'list_agents')).toMatchObject({ decision: 'denied', errorCategory: 'declined' })

      // get_status timeout under read=ask
      const statusPromise = callRaw('get_status', {})
      await vi.waitFor(() => expect(pendingResolvers).toHaveLength(2))
      expect(approvals[1]).toMatchObject({ tool: 'get_status', category: 'read' })
      pendingResolvers[1]!('timeout')
      const statusTimeout = await statusPromise
      expect(statusTimeout.result.isError).toBe(true)
      expect(parseToolJson(statusTimeout.result as never)['error']).toBe('approval_timeout')
      expect(audit.find((e) => e['tool'] === 'get_status')).toMatchObject({ decision: 'timeout', errorCategory: 'timeout' })

      // Create a completed task (send=allow), then poll get_task_result under read=ask.
      const started = await callRaw('delegate_task', { agent_id: 'acc-1:agent-research', task: 'Do work' })
      const taskId = parseToolJson(started.result as never)['task_id'] as string
      const resultPromise = callRaw('get_task_result', { task_id: taskId })
      await vi.waitFor(() => expect(pendingResolvers).toHaveLength(3))
      expect(approvals[2]).toMatchObject({ tool: 'get_task_result', category: 'read' })
      expect(JSON.stringify(approvals[2])).not.toContain('PRIVATE_TASK_RESULT_BODY')
      pendingResolvers[2]!('approved')
      const resultOk = await resultPromise
      expect(resultOk.result.isError).toBeFalsy()
      expect(parseToolJson(resultOk.result as never)['result']).toBe('PRIVATE_TASK_RESULT_BODY')
      expect(audit.find((e) => e['tool'] === 'get_task_result')).toMatchObject({ decision: 'approved', outcome: 'ok' })
    })

    it('re-resolves live caller scope after approval so narrowing allowlist mid-approval fails closed', async () => {
      const token = generateDispatchToken()
      let liveScope = [{ accountId: 'acc-1', agentId: 'agent-research' }]
      let resolveApproval!: (r: 'approved' | 'denied' | 'timeout') => void
      const runTask = vi.fn(async () => 'should not run')
      const audit: Array<Record<string, unknown>> = []

      server = await startDispatchMcpServer({
        authenticate: () => ({
          status: 'ok',
          caller: {
            tokenId: 'tok_scope',
            tokenLabel: 'Scoped',
            kind: 'named',
            allowedTargets: [...liveScope]
          }
        }),
        getCallerScope: () => liveScope,
        getPolicy: (category) => (category === 'send' ? 'ask' : 'allow'),
        listAgents: async (targets) => ALL_AGENTS.filter((a) => targets.some((t) => canonicalDispatchTargetId(t) === a.id)),
        runTask,
        requestApproval: () => new Promise((resolve) => { resolveApproval = resolve }),
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const client = await connectClient(server.mcpUrl, token)
      const pending = client.callTool({
        name: 'delegate_task',
        arguments: { agent_id: 'acc-1:agent-research', task: 'Run on soon-to-be-removed agent' }
      })
      await vi.waitFor(() => expect(resolveApproval).toBeDefined())

      // Global allowlist removes the agent while the approval card is pending.
      liveScope = []
      resolveApproval('approved')
      const res = await pending
      expect(res.isError).toBe(true)
      expect(parseToolJson(res)['error']).toBe('agent_not_allowed')
      expect(runTask).not.toHaveBeenCalled()
      expect(audit.some((e) => e['decision'] === 'out_of_scope' && e['tool'] === 'delegate_task')).toBe(true)
    })

    it('aborts in-flight executions on abortToken and returns HTTP 401 instead of a 200 result', async () => {
      const token = generateDispatchToken()
      let active = true
      let observedSignal: AbortSignal | undefined
      let finishLate!: (v: string) => void
      const audit: Array<Record<string, unknown>> = []

      server = await startDispatchMcpServer({
        authenticate: () => ({
          status: 'ok',
          caller: {
            tokenId: 'tok_inflight',
            tokenLabel: 'In Flight',
            kind: 'named',
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
          }
        }),
        isCallerActive: () => active,
        getPolicy: () => 'allow',
        listAgents: async () => ALL_AGENTS.slice(0, 1),
        runTask: (_target, _task, signal) => {
          observedSignal = signal
          return new Promise<string>((resolve) => { finishLate = resolve })
        },
        onAudit: (entry) => audit.push(entry as unknown as Record<string, unknown>)
      })

      const pending = fetch(server.mcpUrl, {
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
          params: { name: 'delegate_task', arguments: { agent_id: 'acc-1:agent-research', task: 'Long task' } }
        })
      })
      await vi.waitFor(() => expect(observedSignal).toBeDefined())
      expect(observedSignal!.aborted).toBe(false)

      active = false
      server.abortToken('tok_inflight')
      expect(observedSignal!.aborted).toBe(true)
      finishLate('LATE_SECRET_RESULT')

      const res = await pending
      expect(res.status).toBe(401)
      const body = await res.json() as Record<string, unknown>
      expect(body['error']).toBe('token_revoked')
      expect(JSON.stringify(body)).not.toContain('LATE_SECRET_RESULT')
      expect(audit.some((e) => e['tokenId'] === 'tok_inflight' && e['decision'] === 'revoked')).toBe(true)
    })

    it('keys revocation and task ownership by credentialId so aborting an old credential never poisons its replacement on the same slot id', async () => {
      const tokenOld = generateDispatchToken()
      const tokenNew = generateDispatchToken()
      const hashOld = hashDispatchToken(tokenOld)
      const hashNew = hashDispatchToken(tokenNew)
      let releaseOld!: (v: string) => void
      let oldActive = true

      server = await startDispatchMcpServer({
        authenticate: (header) => {
          const raw = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : ''
          const hash = hashDispatchToken(raw)
          if (hash === hashOld) {
            return {
              status: 'ok',
              caller: {
                tokenId: 'default',
                credentialId: hashOld,
                tokenLabel: 'Default',
                kind: 'default',
                allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
              }
            }
          }
          if (hash === hashNew) {
            return {
              status: 'ok',
              caller: {
                tokenId: 'default',
                credentialId: hashNew,
                tokenLabel: 'Default',
                kind: 'default',
                allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-research' }]
              }
            }
          }
          return { status: 'revoked', tokenId: 'default', tokenLabel: 'Default' }
        },
        isCallerActive: (_tokenId, credentialId) =>
          credentialId === hashNew || (credentialId === hashOld && oldActive),
        getCallerScope: (_tokenId, credentialId) =>
          credentialId === hashNew || (credentialId === hashOld && oldActive)
            ? [{ accountId: 'acc-1', agentId: 'agent-research' }]
            : undefined,
        getPolicy: () => 'allow',
        listAgents: async () => ALL_AGENTS.slice(0, 1),
        runTask: (_target, task) =>
          task === 'old'
            ? new Promise<string>((resolve) => { releaseOld = resolve })
            : Promise.resolve(`ok:${task}`)
      })

      const callRaw = (bearer: string, name: string, args: Record<string, unknown>) =>
        fetch(server!.mcpUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bearer}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
        })

      const oldPending = callRaw(tokenOld, 'delegate_task', { agent_id: 'acc-1:agent-research', task: 'old' })
      await vi.waitFor(() => expect(releaseOld).toBeDefined())
      oldActive = false
      server.abortToken(hashOld)
      releaseOld('late')
      expect((await oldPending).status).toBe(401)

      // Replacement credential reusing tokenId 'default' works immediately.
      const newList = await callRaw(tokenNew, 'list_agents', {})
      expect(newList.status).toBe(200)
      const newTaskRes = await callRaw(tokenNew, 'delegate_task', { agent_id: 'acc-1:agent-research', task: 'new' })
      expect(newTaskRes.status).toBe(200)
      const newTaskJson = await newTaskRes.json() as { result: { isError?: boolean; content: Array<{ text: string }> } }
      expect(newTaskJson.result.isError).toBeFalsy()
      expect(parseToolJson(newTaskJson.result as never)['result']).toBe('ok:new')
    })
  })
})
