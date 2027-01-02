import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalDispatchTargetId,
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  DISPATCH_CANONICAL_TARGET_ID_MAX_CHARS,
  DISPATCH_SESSION_ID_MAX_CHARS,
  DISPATCH_TARGET_ID_MAX_CHARS,
  type DispatchAgentTarget,
  type DispatchCategoryPolicies
} from '@shared/dispatchMcp'
import { ActiveRunsRegistry } from './activeRuns'
import type { DispatchAuditInput } from './dispatchAuditLog'
import {
  MUSE_DISPATCH_SESSION_BUSY_ERROR,
  MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR,
  MuseDispatchError
} from './dispatchMuse'
import {
  generateDispatchToken,
  hashDispatchToken,
  resolveAllowedTarget,
  startDispatchMcpServer,
  type DispatchCallerContext,
  type RunningDispatchServer
} from './dispatchServer'
import { sanitizeDispatchTargets } from './dispatchStore'

const GROK_TARGET: DispatchAgentTarget = { accountId: 'acc-1', agentId: 'agent-research' }
const QWEN_TARGET: DispatchAgentTarget = { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' }
const MUSE_TARGET: DispatchAgentTarget = { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' }
const MUSE_SESSION_TARGET: DispatchAgentTarget = {
  kind: 'session',
  platformId: 'meta-muse',
  accountId: 'muse_1',
  sessionId: 'sess_launch'
}
const MUSE_SESSION_ID = 'session:meta-muse:muse_1:sess_launch'
const ROOM_TARGET: DispatchAgentTarget = { kind: 'room', roomId: 'room_research' }
const OTHER_ROOM: DispatchAgentTarget = { kind: 'room', roomId: 'room_private' }

const CATALOG = [
  { id: 'acc-1:agent-research', name: 'Research Bot', description: 'Finds sources', kind: 'bot' as const, platformId: 'grok' },
  { id: 'bot:qwen:qwen_1', name: 'Qwen (API Key)', description: 'Stateless', kind: 'bot' as const, platformId: 'qwen' },
  { id: 'bot:meta-muse:muse_1', name: 'Meta Muse', description: 'Fresh session', kind: 'bot' as const, platformId: 'meta-muse' },
  {
    id: MUSE_SESSION_ID,
    name: 'Launch plan',
    description: 'Continues this existing Meta Muse conversation',
    kind: 'session' as const,
    platformId: 'meta-muse',
    mode: 'continue' as const
  },
  { id: 'room:room_research', name: 'Research Squad', description: 'Collaboration room', kind: 'room' as const, platformId: 'room' }
]

function callTool(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ status: number; isError?: boolean; payload: Record<string, unknown> }> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  }).then(async (res) => {
    const body = (await res.json()) as {
      error?: string
      result?: { isError?: boolean; content: Array<{ text: string }> }
    }
    return {
      status: res.status,
      ...(body.result?.isError ? { isError: true } : {}),
      payload: body.result?.content?.[0]?.text
        ? (JSON.parse(body.result.content[0].text) as Record<string, unknown>)
        : { error: body.error }
    }
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Dispatch MCP multi-platform & room targets (#376)', () => {
  let server: RunningDispatchServer | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  async function startServer(opts: {
    globalAllowlist: DispatchAgentTarget[]
    tokenScopes?: Record<string, DispatchAgentTarget[]>
    policies?: Partial<DispatchCategoryPolicies>
    runTask?: (target: DispatchAgentTarget, task: string, signal: AbortSignal) => Promise<string>
    requestApproval?: () => Promise<'approved' | 'denied'>
    onAudit?: (entry: DispatchAuditInput) => void
    activeRuns?: ActiveRunsRegistry
  }) {
    const audit: DispatchAuditInput[] = []
    const tokens = opts.tokenScopes ?? { main: opts.globalAllowlist }
    const rawTokens = new Map<string, string>()
    const callersByHash = new Map<string, DispatchCallerContext>()
    for (const [label, scope] of Object.entries(tokens)) {
      const raw = generateDispatchToken()
      const hash = hashDispatchToken(raw)
      rawTokens.set(label, raw)
      callersByHash.set(hash, {
        tokenId: `tok_${label}`,
        credentialId: hash,
        tokenLabel: label,
        kind: 'named',
        allowedTargets: scope
      })
    }
    const revoked = new Set<string>()
    const policies: DispatchCategoryPolicies = { ...DEFAULT_DISPATCH_CATEGORY_POLICIES, send: 'allow', ...opts.policies }
    const runTask =
      opts.runTask ??
      (async (target: DispatchAgentTarget, task: string) => `${canonicalDispatchTargetId(target)} => ${task}`)

    server = await startDispatchMcpServer({
      authenticate: (header) => {
        const raw = typeof header === 'string' ? header.replace(/^Bearer\s+/i, '') : ''
        const hash = hashDispatchToken(raw)
        if (revoked.has(hash)) return { status: 'revoked', tokenId: 'revoked', tokenLabel: 'Revoked' }
        const caller = callersByHash.get(hash)
        return caller ? { status: 'ok', caller } : { status: 'unauthorized' }
      },
      isCallerActive: (_tokenId, credentialId) => Boolean(credentialId && !revoked.has(credentialId)),
      getCallerScope: (_tokenId, credentialId) => {
        if (!credentialId || revoked.has(credentialId)) return undefined
        const tokenScope = callersByHash.get(credentialId)?.allowedTargets ?? []
        const globalKeys = new Set(opts.globalAllowlist.map(canonicalDispatchTargetId))
        return tokenScope.filter((t) => globalKeys.has(canonicalDispatchTargetId(t)))
      },
      getPolicy: (category) => policies[category],
      listAgents: async (targets) => {
        const keys = new Set(targets.map(canonicalDispatchTargetId))
        return CATALOG.filter((entry) => keys.has(entry.id))
      },
      runTask,
      ...(opts.activeRuns ? { activeRuns: opts.activeRuns } : {}),
      ...(opts.requestApproval ? { requestApproval: opts.requestApproval } : {}),
      onAudit: (entry) => {
        audit.push(entry)
        opts.onAudit?.(entry)
      }
    })
    return {
      server,
      audit,
      token: (label = 'main') => rawTokens.get(label)!,
      revoke: (label = 'main') => {
        const hash = hashDispatchToken(rawTokens.get(label)!)
        revoked.add(hash)
        server!.abortToken(hash)
      }
    }
  }

  it('list_agents exposes Grok bots, stateless API bots, and rooms with kind/platform metadata', async () => {
    const ctx = await startServer({ globalAllowlist: [GROK_TARGET, QWEN_TARGET, ROOM_TARGET] })
    const listed = await callTool(ctx.server.mcpUrl, ctx.token(), 'list_agents')
    expect(listed.status).toBe(200)
    expect(listed.payload).toEqual({
      agents: [
        { id: 'acc-1:agent-research', name: 'Research Bot', description: 'Finds sources', kind: 'bot', platform: 'grok' },
        { id: 'bot:qwen:qwen_1', name: 'Qwen (API Key)', description: 'Stateless', kind: 'bot', platform: 'qwen' },
        { id: 'room:room_research', name: 'Research Squad', description: 'Collaboration room', kind: 'room', platform: 'room' }
      ]
    })
  })

  it('delegates to an allowlisted room and stateless API bot, and isolates get_task_result per token', async () => {
    const seen: DispatchAgentTarget[] = []
    const ctx = await startServer({
      globalAllowlist: [QWEN_TARGET, ROOM_TARGET],
      tokenScopes: { a: [QWEN_TARGET, ROOM_TARGET], b: [QWEN_TARGET] },
      runTask: async (target, task) => {
        seen.push(target)
        return `reply from ${canonicalDispatchTargetId(target)}: ${task}`
      }
    })

    const roomRes = await callTool(ctx.server.mcpUrl, ctx.token('a'), 'delegate_task', {
      agent_id: 'room:room_research',
      task: 'Draft the launch checklist'
    })
    expect(roomRes.isError).toBeUndefined()
    expect(roomRes.payload).toMatchObject({
      status: 'completed',
      result: 'reply from room:room_research: Draft the launch checklist'
    })

    const qwenRes = await callTool(ctx.server.mcpUrl, ctx.token('a'), 'delegate_task', {
      agent_id: 'bot:qwen:qwen_1',
      task: 'Translate hello'
    })
    expect(qwenRes.payload).toMatchObject({ status: 'completed' })
    expect(seen).toEqual([ROOM_TARGET, QWEN_TARGET])

    // A different token cannot read token A's room task result.
    const crossRead = await callTool(ctx.server.mcpUrl, ctx.token('b'), 'get_task_result', {
      task_id: roomRes.payload['task_id']
    })
    expect(crossRead.payload).toMatchObject({ status: 'not_found' })
  })

  it('refuses non-allowlisted rooms and bots with agent_not_allowed and audits out_of_scope', async () => {
    const runTask = vi.fn(async () => 'should never run')
    const ctx = await startServer({
      globalAllowlist: [GROK_TARGET],
      tokenScopes: { main: [GROK_TARGET, OTHER_ROOM, QWEN_TARGET] },
      runTask
    })

    for (const agentId of ['room:room_private', 'bot:qwen:qwen_1', 'bot:fo:fo_1', '__proto__', '../room_private']) {
      const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', { agent_id: agentId, task: 'Nope' })
      expect(res.isError).toBe(true)
      expect(res.payload['error']).toBe('agent_not_allowed')
    }
    expect(runTask).not.toHaveBeenCalled()
    const outOfScope = ctx.audit.filter((entry) => entry.decision === 'out_of_scope')
    expect(outOfScope).toHaveLength(5)
    expect(outOfScope.map((entry) => entry.target)).toEqual([
      'room:room_private',
      'bot:qwen:qwen_1',
      'bot:fo:fo_1',
      '__proto__',
      '../room_private'
    ])
  })

  it('enforces per-token target scope on scoped named tokens even when the global allowlist includes the room', async () => {
    const runTask = vi.fn(async () => 'ok')
    const ctx = await startServer({
      globalAllowlist: [GROK_TARGET, ROOM_TARGET],
      tokenScopes: { grokOnly: [GROK_TARGET], roomOnly: [ROOM_TARGET] },
      runTask
    })

    const listed = await callTool(ctx.server.mcpUrl, ctx.token('grokOnly'), 'list_agents')
    expect((listed.payload['agents'] as Array<{ id: string }>).map((a) => a.id)).toEqual(['acc-1:agent-research'])

    const denied = await callTool(ctx.server.mcpUrl, ctx.token('grokOnly'), 'delegate_task', {
      agent_id: 'room:room_research',
      task: 'Escalate'
    })
    expect(denied.isError).toBe(true)
    expect(denied.payload['error']).toBe('agent_not_allowed')
    expect(runTask).not.toHaveBeenCalled()
    expect(ctx.audit.some((e) => e.decision === 'out_of_scope' && e.target === 'room:room_research')).toBe(true)
  })

  it('refuses excluded platforms fail-closed even if a forged Fo target reaches the allowlist', async () => {
    const forgedFo = { kind: 'bot', platformId: 'fo', accountId: 'fo_1' } as unknown as DispatchAgentTarget
    const { runDelegatedDispatchTask } = await import('./dispatchTargets')
    const ctx = await startServer({
      globalAllowlist: [forgedFo],
      runTask: (target, task, signal) =>
        runDelegatedDispatchTask(target, task, signal, {
          listStatelessAccounts: async () => ['fo_1'],
          completeStateless: vi.fn(async () => 'should never run'),
          runRoomTask: vi.fn(async () => 'should never run')
        })
    })
    const listed = await callTool(ctx.server.mcpUrl, ctx.token(), 'list_agents')
    expect(listed.payload).toEqual({ agents: [] })

    const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'bot:fo:fo_1',
      task: 'Place a phone call'
    })
    expect(res.payload['status']).toBe('failed')
    expect(String(res.payload['error'])).toMatch(/not supported/)
  })

  it('enforces send=deny and Decision Inbox send=ask for rooms and stateless bots, with post-approval scope re-check', async () => {
    const runTask = vi.fn(async (target: DispatchAgentTarget) => `done:${canonicalDispatchTargetId(target)}`)
    const deniedCtx = await startServer({
      globalAllowlist: [QWEN_TARGET, ROOM_TARGET],
      policies: { send: 'deny' },
      runTask
    })
    for (const id of ['room:room_research', 'bot:qwen:qwen_1']) {
      const res = await callTool(deniedCtx.server.mcpUrl, deniedCtx.token(), 'delegate_task', { agent_id: id, task: 'Hi' })
      expect(res.payload['error']).toBe('policy_denied')
    }
    expect(runTask).not.toHaveBeenCalled()
    await deniedCtx.server.close()
    server = undefined

    const approval = deferred<'approved' | 'denied'>()
    const liveAllowlist: DispatchAgentTarget[] = [QWEN_TARGET, ROOM_TARGET]
    const askCtx = await startServer({
      globalAllowlist: liveAllowlist,
      policies: { send: 'ask' },
      runTask,
      requestApproval: () => approval.promise
    })
    const pending = callTool(askCtx.server.mcpUrl, askCtx.token(), 'delegate_task', {
      agent_id: 'room:room_research',
      task: 'Plan the sprint'
    })
    // Drop the room from the live allowlist while approval is pending: post-approval re-check must refuse.
    liveAllowlist.splice(1, 1)
    approval.resolve('approved')
    const afterRemoval = await pending
    expect(afterRemoval.isError).toBe(true)
    expect(afterRemoval.payload['error']).toBe('agent_not_allowed')
    expect(runTask).not.toHaveBeenCalled()

    // Approving an in-scope stateless bot delegation runs it.
    const approvedRes = await callTool(askCtx.server.mcpUrl, askCtx.token(), 'delegate_task', {
      agent_id: 'bot:qwen:qwen_1',
      task: 'Translate'
    })
    expect(approvedRes.payload).toMatchObject({ status: 'completed', result: 'done:bot:qwen:qwen_1' })
    expect(runTask).toHaveBeenCalledTimes(1)
  })

  it('keeps credentials and payment hard-denied regardless of target types', async () => {
    const ctx = await startServer({
      globalAllowlist: [QWEN_TARGET, ROOM_TARGET],
      policies: { credentials: 'allow', payment: 'allow' }
    })
    for (const tool of ['vault_autofill', 'checkout_payment']) {
      const res = await callTool(ctx.server.mcpUrl, ctx.token(), tool, {})
      expect(res.isError).toBe(true)
      expect(res.payload['error']).toBe('policy_denied')
    }
    expect(ctx.audit.filter((e) => e.errorCategory === 'hard_denied')).toHaveLength(2)
  })

  it('aborts an in-flight room delegation immediately when its token is revoked mid-run', async () => {
    const started = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    const ctx = await startServer({
      globalAllowlist: [ROOM_TARGET],
      runTask: (_target, _task, signal) => {
        capturedSignal = signal
        started.resolve()
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
    })

    const inflight = callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'room:room_research',
      task: 'Long room task'
    })
    await started.promise
    expect(capturedSignal?.aborted).toBe(false)
    ctx.revoke()
    expect(capturedSignal?.aborted).toBe(true)

    const res = await inflight
    expect(res.status).toBe(401)
    expect(res.payload['error']).toBe('token_revoked')
    expect(ctx.audit.some((e) => e.decision === 'revoked' && e.target === 'room:room_research')).toBe(true)
  })

  it('redacts presigned URL signatures from delegated task summaries in the persisted audit log (N4)', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { DispatchAuditLog } = await import('./dispatchAuditLog')
    const dir = await mkdtemp(join(tmpdir(), 'botark-dispatch-presigned-'))
    const filePath = join(dir, 'botark-dispatch-audit.json')
    const log = new DispatchAuditLog({ filePath })
    try {
      const awsSig = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
      const awsToken = 'FwoGZXIvYXdzEBYaDHpresignedsessiontoken'
      const gcsId = 'signer@proj.iam.gserviceaccount.com'
      const gcsSig = 'aB3%2Fcd%2Bef%3D'
      const ctx = await startServer({
        globalAllowlist: [ROOM_TARGET],
        runTask: async () => 'ok',
        onAudit: (entry) => log.record(entry)
      })
      const task =
        `Download https://bucket.s3.amazonaws.com/x.pdf?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261230%2Fus-east-1%2Fs3%2Faws4_request` +
        `&X-Amz-Security-Token=${awsToken}&X-Amz-Signature=${awsSig} ` +
        `and https://storage.googleapis.com/b/o?GoogleAccessId=${gcsId}&Expires=1790000000&Signature=${gcsSig}`
      const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
        agent_id: 'room:room_research',
        task
      })
      expect(res.payload['status']).toBe('completed')
      const delegated = log.list().filter((entry) => entry.tool === 'delegate_task')
      expect(delegated.length).toBeGreaterThan(0)
      const onDisk = await readFile(filePath, 'utf8')
      for (const leaked of [awsSig, awsToken, gcsId, gcsSig, 'AKIAIOSFODNN7EXAMPLE']) {
        expect(JSON.stringify(delegated), `audit entry leaked ${leaked}`).not.toContain(leaked)
        expect(onDisk, `audit file leaked ${leaked}`).not.toContain(leaked)
      }
      expect(delegated.some((entry) => entry.summary?.includes('X-Amz-Signature=[REDACTED]'))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('aborts an in-flight stateless bot delegation immediately when its token is revoked mid-run', async () => {
    const started = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    const ctx = await startServer({
      globalAllowlist: [QWEN_TARGET],
      runTask: (_target, _task, signal) => {
        capturedSignal = signal
        started.resolve()
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
    })

    const inflight = callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'bot:qwen:qwen_1',
      task: 'Long completion'
    })
    await started.promise
    ctx.revoke()
    expect(capturedSignal?.aborted).toBe(true)

    const res = await inflight
    expect(res.status).toBe(401)
    expect(res.payload['error']).toBe('token_revoked')
  })

  it('refuses a non-allowlisted Meta Muse target with agent_not_allowed, audits out_of_scope, and makes zero Muse calls (#376)', async () => {
    const runTask = vi.fn(async () => 'should never run')
    // The token asks for Muse, but the global allowlist does not include it (legacy config upgraded in place).
    const ctx = await startServer({
      globalAllowlist: [GROK_TARGET],
      tokenScopes: { main: [GROK_TARGET, MUSE_TARGET] },
      runTask
    })

    const listed = await callTool(ctx.server.mcpUrl, ctx.token(), 'list_agents')
    expect((listed.payload['agents'] as Array<{ id: string }>).map((a) => a.id)).toEqual(['acc-1:agent-research'])

    for (const agentId of ['bot:meta-muse:muse_1', 'muse_1']) {
      const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', { agent_id: agentId, task: 'Hi Muse' })
      expect(res.isError).toBe(true)
      expect(res.payload['error']).toBe('agent_not_allowed')
    }
    expect(runTask).not.toHaveBeenCalled()
    expect(ctx.audit.filter((e) => e.decision === 'out_of_scope')).toHaveLength(2)
  })

  it('delegates to an allowlisted Meta Muse target and returns its reply via get_task_result only to the owning token (#376)', async () => {
    const seen: Array<{ target: DispatchAgentTarget; task: string }> = []
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET],
      tokenScopes: { owner: [MUSE_TARGET], other: [GROK_TARGET] },
      runTask: async (target, task) => {
        seen.push({ target, task })
        return `muse fresh reply: ${task}`
      }
    })

    const listed = await callTool(ctx.server.mcpUrl, ctx.token('owner'), 'list_agents')
    expect(listed.payload).toEqual({
      agents: [{ id: 'bot:meta-muse:muse_1', name: 'Meta Muse', description: 'Fresh session', kind: 'bot', platform: 'meta-muse' }]
    })

    const delegated = await callTool(ctx.server.mcpUrl, ctx.token('owner'), 'delegate_task', {
      agent_id: 'bot:meta-muse:muse_1',
      task: 'Summarize the launch plan'
    })
    expect(delegated.isError).toBeUndefined()
    expect(delegated.payload).toMatchObject({ status: 'completed', result: 'muse fresh reply: Summarize the launch plan' })
    expect(seen).toEqual([{ target: MUSE_TARGET, task: 'Summarize the launch plan' }])

    const fetched = await callTool(ctx.server.mcpUrl, ctx.token('owner'), 'get_task_result', {
      task_id: delegated.payload['task_id']
    })
    expect(fetched.payload).toMatchObject({ status: 'completed', result: 'muse fresh reply: Summarize the launch plan' })

    const crossToken = await callTool(ctx.server.mcpUrl, ctx.token('other'), 'get_task_result', {
      task_id: delegated.payload['task_id']
    })
    expect(crossToken.payload).toMatchObject({ status: 'not_found' })
  })

  it('aborts an in-flight Meta Muse delegation and returns HTTP 401 when its token is revoked mid-run (#376)', async () => {
    const started = deferred<void>()
    const cancelled = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET],
      runTask: (_target, _task, signal) => {
        capturedSignal = signal
        started.resolve()
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            cancelled.resolve()
            reject(new Error('muse run cancelled upstream'))
          }, { once: true })
        })
      }
    })

    const inflight = callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'bot:meta-muse:muse_1',
      task: 'Long Muse task'
    })
    await started.promise
    expect(capturedSignal?.aborted).toBe(false)
    ctx.revoke()
    await cancelled.promise
    expect(capturedSignal?.aborted).toBe(true)

    const res = await inflight
    expect(res.status).toBe(401)
    expect(res.payload['error']).toBe('token_revoked')
    expect(ctx.audit.some((e) => e.decision === 'revoked' && e.target === 'bot:meta-muse:muse_1')).toBe(true)
  })

  it('never leaks malformed proxy plaintext fragments to the external caller for a Muse target (#376 security review NIT 3)', async () => {
    const { runDelegatedMuseTask, MUSE_DISPATCH_PROXY_ERROR } = await import('./dispatchMuse')
    const node24ParseDetail = '代理配置无法读取（系统钥匙串/加密不可用：Unexpected token \'s\', "socks5://a"... is not valid JSON），已阻止直连'
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET],
      runTask: (_target, task, signal) =>
        runDelegatedMuseTask('muse_1', task, signal, {
          prepareProxy: async () => {
            throw Object.assign(new Error(node24ParseDetail), { name: 'ProxyConfigUnreadableError' })
          },
          isSignedIn: async () => true,
          getClient: () => undefined
        })
    })

    const delegated = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'bot:meta-muse:muse_1',
      task: 'Hi Muse'
    })
    expect(delegated.payload['status']).toBe('failed')
    expect(delegated.payload['error']).toBe(MUSE_DISPATCH_PROXY_ERROR)

    const fetched = await callTool(ctx.server.mcpUrl, ctx.token(), 'get_task_result', {
      task_id: delegated.payload['task_id']
    })
    const serialized = JSON.stringify(fetched.payload)
    for (const fragment of ['socks5://a', 'socks5', 'not valid JSON', 'Unexpected token', '代理配置无法读取']) {
      expect(serialized, `external result leaked ${fragment}`).not.toContain(fragment)
    }
  })

  it('refuses a non-allowlisted continuable session id with agent_not_allowed, audits out_of_scope, and makes zero Muse calls (#376)', async () => {
    const runTask = vi.fn(async () => 'should never run')
    // The fresh Muse target for the same account IS allowlisted; the continuable conversation is not.
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET],
      tokenScopes: { main: [MUSE_TARGET, MUSE_SESSION_TARGET] },
      runTask
    })

    const listed = await callTool(ctx.server.mcpUrl, ctx.token(), 'list_agents')
    expect((listed.payload['agents'] as Array<{ id: string }>).map((a) => a.id)).toEqual(['bot:meta-muse:muse_1'])

    for (const agentId of [MUSE_SESSION_ID, 'sess_launch', 'session:meta-muse:muse_1:sess_other']) {
      const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', { agent_id: agentId, task: 'Continue' })
      expect(res.isError).toBe(true)
      expect(res.payload['error']).toBe('agent_not_allowed')
    }
    expect(runTask).not.toHaveBeenCalled()
    expect(ctx.audit.filter((e) => e.decision === 'out_of_scope').map((e) => e.target)).toEqual([
      MUSE_SESSION_ID,
      'sess_launch',
      'session:meta-muse:muse_1:sess_other'
    ])
  })

  it('marks fresh vs continuable Muse targets in list_agents and isolates scoped tokens in both directions (#376)', async () => {
    const seen: DispatchAgentTarget[] = []
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET, MUSE_SESSION_TARGET],
      tokenScopes: { freshOnly: [MUSE_TARGET], continueOnly: [MUSE_SESSION_TARGET] },
      runTask: async (target, task) => {
        seen.push(target)
        return `reply from ${canonicalDispatchTargetId(target)}: ${task}`
      }
    })

    const continueListed = await callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'list_agents')
    expect(continueListed.payload).toEqual({
      agents: [
        {
          id: MUSE_SESSION_ID,
          name: 'Launch plan',
          description: 'Continues this existing Meta Muse conversation',
          kind: 'session',
          platform: 'meta-muse',
          mode: 'continue'
        }
      ]
    })
    const freshListed = await callTool(ctx.server.mcpUrl, ctx.token('freshOnly'), 'list_agents')
    expect((freshListed.payload['agents'] as Array<{ id: string }>).map((a) => a.id)).toEqual(['bot:meta-muse:muse_1'])

    // A fresh-scoped token cannot reach the continuable conversation; a continue-scoped token cannot reach fresh.
    const freshToContinue = await callTool(ctx.server.mcpUrl, ctx.token('freshOnly'), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'Escalate'
    })
    expect(freshToContinue.payload['error']).toBe('agent_not_allowed')
    const continueToFresh = await callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'delegate_task', {
      agent_id: 'bot:meta-muse:muse_1',
      task: 'Escalate'
    })
    expect(continueToFresh.payload['error']).toBe('agent_not_allowed')
    // A bare accountId on a continue-only token never resolves to the continuable conversation.
    const bareAccount = await callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'delegate_task', {
      agent_id: 'muse_1',
      task: 'Escalate'
    })
    expect(bareAccount.payload['error']).toBe('agent_not_allowed')
    expect(seen).toEqual([])

    // The continue-scoped token delegates using the exact canonical id; the fresh token cannot read its result.
    const delegated = await callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'What is the next milestone?'
    })
    expect(delegated.payload).toMatchObject({
      status: 'completed',
      result: `reply from ${MUSE_SESSION_ID}: What is the next milestone?`
    })
    expect(seen).toEqual([MUSE_SESSION_TARGET])

    const crossRead = await callTool(ctx.server.mcpUrl, ctx.token('freshOnly'), 'get_task_result', {
      task_id: delegated.payload['task_id']
    })
    expect(crossRead.payload).toMatchObject({ status: 'not_found' })
  })

  it('records targetMode fresh vs continue in the audit log and maps session_busy / session_not_found (#376)', async () => {
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET, MUSE_SESSION_TARGET],
      runTask: async (target, task) => {
        if (canonicalDispatchTargetId(target) === MUSE_SESSION_ID) {
          if (task === 'busy') throw new MuseDispatchError('session_busy', MUSE_DISPATCH_SESSION_BUSY_ERROR)
          if (task === 'gone') throw new MuseDispatchError('session_not_found', MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR)
        }
        return `ok:${task}`
      }
    })

    const freshRes = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: 'bot:meta-muse:muse_1',
      task: 'fresh task'
    })
    expect(freshRes.payload['status']).toBe('completed')
    const continueRes = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'continue task'
    })
    expect(continueRes.payload['status']).toBe('completed')

    const busyRes = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'busy'
    })
    expect(busyRes.payload).toMatchObject({
      status: 'failed',
      error_code: 'session_busy',
      error: MUSE_DISPATCH_SESSION_BUSY_ERROR
    })
    const goneRes = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'gone'
    })
    expect(goneRes.payload).toMatchObject({
      status: 'failed',
      error_code: 'session_not_found',
      error: MUSE_DISPATCH_SESSION_NOT_FOUND_ERROR
    })

    const delegated = ctx.audit.filter((e) => e.tool === 'delegate_task')
    expect(delegated.map((e) => ({ target: e.target, targetMode: e.targetMode, outcome: e.outcome, errorCategory: e.errorCategory }))).toEqual([
      { target: 'bot:meta-muse:muse_1', targetMode: 'fresh', outcome: 'ok', errorCategory: undefined },
      { target: MUSE_SESSION_ID, targetMode: 'continue', outcome: 'ok', errorCategory: undefined },
      { target: MUSE_SESSION_ID, targetMode: 'continue', outcome: 'error', errorCategory: 'session_busy' },
      { target: MUSE_SESSION_ID, targetMode: 'continue', outcome: 'error', errorCategory: 'session_not_found' }
    ])
  })

  it('aborts an in-flight continued-session delegation on token revocation and isolates live-run visibility (#376)', async () => {
    const activeRuns = new ActiveRunsRegistry()
    const started = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    const ctx = await startServer({
      globalAllowlist: [MUSE_TARGET, MUSE_SESSION_TARGET],
      tokenScopes: { continueOnly: [MUSE_SESSION_TARGET], freshOnly: [MUSE_TARGET] },
      policies: { manage: 'allow' },
      activeRuns,
      runTask: (_target, _task, signal) => {
        capturedSignal = signal
        started.resolve()
        return new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('continued turn cancelled upstream')), { once: true })
        })
      }
    })

    const inflight = callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'delegate_task', {
      agent_id: MUSE_SESSION_ID,
      task: 'Long continued task'
    })
    await started.promise

    // The continued-session run is visible to its own token and invisible to the fresh-scoped token.
    const ownRuns = await callTool(ctx.server.mcpUrl, ctx.token('continueOnly'), 'list_active_runs')
    const ownRunIds = (ownRuns.payload['runs'] as Array<{ runId: string }>).map((r) => r.runId)
    expect(ownRunIds).toHaveLength(1)
    expect(JSON.stringify(ownRuns.payload)).not.toContain('sess_launch')
    const freshRuns = await callTool(ctx.server.mcpUrl, ctx.token('freshOnly'), 'list_active_runs')
    expect(freshRuns.payload['runs']).toEqual([])
    const freshStop = await callTool(ctx.server.mcpUrl, ctx.token('freshOnly'), 'stop_run', { run_id: ownRunIds[0]! })
    expect(freshStop.payload['error']).toBe('run_not_found')
    expect(capturedSignal?.aborted).toBe(false)

    ctx.revoke('continueOnly')
    expect(capturedSignal?.aborted).toBe(true)
    const res = await inflight
    expect(res.status).toBe(401)
    expect(res.payload['error']).toBe('token_revoked')
    expect(
      ctx.audit.some((e) => e.decision === 'revoked' && e.target === MUSE_SESSION_ID && e.targetMode === 'continue')
    ).toBe(true)
  })

  it('resolves and delegates to a maximum-length continuable session id (256-char accountId + 256-char sessionId) (#376 NIT 3)', async () => {
    const accountId = `a${'1'.repeat(DISPATCH_TARGET_ID_MAX_CHARS - 1)}`
    const sessionId = `s${'2'.repeat(DISPATCH_SESSION_ID_MAX_CHARS - 1)}`
    const [sanitized] = sanitizeDispatchTargets([{ kind: 'session', platformId: 'meta-muse', accountId, sessionId }])
    expect(sanitized).toEqual({ kind: 'session', platformId: 'meta-muse', accountId, sessionId })
    const canonicalId = canonicalDispatchTargetId(sanitized!)
    expect(canonicalId.length).toBe(DISPATCH_CANONICAL_TARGET_ID_MAX_CHARS)
    expect(canonicalId.length).toBeGreaterThan(512)
    expect(resolveAllowedTarget(canonicalId, [sanitized!])).toEqual(sanitized)
    expect(resolveAllowedTarget(`${canonicalId}x`, [sanitized!])).toBeUndefined()

    const runTask = vi.fn(async (target: DispatchAgentTarget) => `ok:${canonicalDispatchTargetId(target).length}`)
    const ctx = await startServer({ globalAllowlist: [sanitized!], runTask })
    const res = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: canonicalId,
      task: 'Max length id'
    })
    expect(res.isError).toBeUndefined()
    expect(res.payload).toMatchObject({ status: 'completed', result: `ok:${DISPATCH_CANONICAL_TARGET_ID_MAX_CHARS}` })
    expect(runTask).toHaveBeenCalledTimes(1)

    const tooLong = await callTool(ctx.server.mcpUrl, ctx.token(), 'delegate_task', {
      agent_id: `${canonicalId}x`,
      task: 'Over cap'
    })
    expect(tooLong.payload['error']).toBe('agent_not_allowed')
    expect(runTask).toHaveBeenCalledTimes(1)
  })
})
