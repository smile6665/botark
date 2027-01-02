import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { BrowserWindow } from 'electron'
import { MCP_USER_CANCELED_MESSAGE, type WorkspaceRequest, type WorkspaceView } from '@shared/workspace'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  encryptionAvailable: true
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: { handle: mocks.handle },
  dialog: { showOpenDialog: mocks.open, showMessageBox: mocks.confirm },
  app: {
    getPath: () => mocks.userDataDir,
    isReady: () => false
  },
  safeStorage: {
    isEncryptionAvailable: () => mocks.encryptionAvailable,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const s = buf.toString('utf8')
      if (!s.startsWith('enc:')) throw new Error('invalid ciphertext')
      return s.slice(4)
    }
  }
}))

vi.mock('../hermes/hermesStore', () => ({
  getHermesAccount: () => ({ baseUrl: 'http://localhost:8080' }),
  listHermesAccountRecords: () => [],
  readLocalHermesEnv: () => ({
    baseUrl: 'http://127.0.0.1:8642',
    host: '127.0.0.1',
    port: 8642,
    hasApiKey: false
  })
}))

import { onWorkspaceRootChanged, registerWorkspaceIpc, stopWorkspaces } from './hub'
import { getMcpRegistryPath } from './mcpStore'
import { dsBotServer } from '@shared/dsBotMcp'

const sender = { mainFrame: {} }
let root: string
let tempBase: string

const request = (scope: string, req: WorkspaceRequest | { op: 'dispose' }): Promise<WorkspaceView> =>
  mocks.handle.mock.calls[0]![1]({ sender, senderFrame: sender.mainFrame }, scope, req)

const runTool = (
  scope: string,
  tool: string,
  args: Record<string, unknown>,
  recipient = 'Tester'
): Promise<string> =>
  mocks.handle.mock.calls[0]![1]({ sender, senderFrame: sender.mainFrame }, scope, {
    op: 'run',
    tool,
    args,
    recipient
  })

async function persistedAutoStart(scopeId: string, serverName: string): Promise<boolean | undefined> {
  const raw = JSON.parse(await readFile(getMcpRegistryPath(), 'utf8')) as {
    globalServers?: Record<string, { autoStart?: boolean }>
    scopes?: Record<string, { servers?: Record<string, { autoStart?: boolean }> }>
  }
  return raw.scopes?.[scopeId]?.servers?.[serverName]?.autoStart ?? raw.globalServers?.[serverName]?.autoStart
}

const sdkServerIndex = require.resolve('@modelcontextprotocol/sdk/server/index.js')
const sdkStdio = require.resolve('@modelcontextprotocol/sdk/server/stdio.js')
const sdkTypes = require.resolve('@modelcontextprotocol/sdk/types.js')

function stdioEchoScript(toolName = 'hello', extraInit = '', result = "{content:[{type:'text',text:'ok:'+req.params.name}]}") {
  return [
    `const { Server } = require(${JSON.stringify(sdkServerIndex)})`,
    `const { StdioServerTransport } = require(${JSON.stringify(sdkStdio)})`,
    `const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(sdkTypes)})`,
    extraInit,
    `const server = new Server({name:'fixture',version:'1'}, {capabilities:{tools:{}}})`,
    `server.setRequestHandler(ListToolsRequestSchema, async () => ({tools:[{name:'${toolName}',inputSchema:{type:'object'}}]}))`,
    `server.setRequestHandler(CallToolRequestSchema, async (req) => (${result}))`,
    'server.connect(new StdioServerTransport())'
  ]
    .filter(Boolean)
    .join('\n')
}

function stdioMultiToolScript(toolNames: string[]) {
  return [
    `const { Server } = require(${JSON.stringify(sdkServerIndex)})`,
    `const { StdioServerTransport } = require(${JSON.stringify(sdkStdio)})`,
    `const { ListToolsRequestSchema, CallToolRequestSchema } = require(${JSON.stringify(sdkTypes)})`,
    `const server = new Server({name:'multi',version:'1'}, {capabilities:{tools:{}}})`,
    `server.setRequestHandler(ListToolsRequestSchema, async () => ({tools:${JSON.stringify(
      toolNames.map((name) => ({ name, inputSchema: { type: 'object' } }))
    )}}))`,
    `server.setRequestHandler(CallToolRequestSchema, async (req) => ({content:[{type:'text',text:req.params.name+':'+JSON.stringify(req.params.arguments)}]}))`,
    'server.connect(new StdioServerTransport())'
  ].join('\n')
}

beforeEach(async () => {
  vi.clearAllMocks()
  tempBase = await realpath(await mkdtemp(join(tmpdir(), 'hub-fixture-')))
  root = join(tempBase, 'workspace')
  mocks.userDataDir = join(tempBase, 'userdata')
  mocks.encryptionAvailable = true
  await mkdir(root, { recursive: true })
  await mkdir(mocks.userDataDir, { recursive: true })
  mocks.open.mockResolvedValue({ canceled: false, filePaths: [root] })
  mocks.confirm.mockResolvedValue({ response: 1 })
  registerWorkspaceIpc(() => ({ webContents: sender } as unknown as BrowserWindow))
  await request('room', { op: 'bind' })
})

afterEach(async () => {
  await stopWorkspaces()
  await rm(tempBase, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => undefined)
})

describe('workspace MCP hub', () => {
  it('serves an authenticated loopback MCP client and requires approval for each write', async () => {
    const yaml = join(root, 'config.yaml')
    await writeFile(yaml, 'model: fixture\n')
    mocks.open.mockResolvedValue({ canceled: false, filePaths: [yaml] })
    await request('room', { op: 'hermes', accountId: 'local' })
    const config = parse(await readFile(yaml, 'utf8'))
    expect(config.model).toBe('fixture')
    const { url, headers } = config.mcp_servers.botark_workspace
    expect((await fetch(url, { method: 'POST' })).status).toBe(403)
    const client = new Client({ name: 'fixture', version: '1' })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('patch')
      const call = { name: 'write', arguments: { path: 'draft.txt', text: 'accepted' } }
      mocks.confirm.mockResolvedValueOnce({ response: 0 })
      expect((await client.callTool(call)).isError).toBe(true)
      await expect(readFile(join(root, 'draft.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await client.callTool(call)).isError).toBeFalsy()
      expect(await readFile(join(root, 'draft.txt'), 'utf8')).toBe('accepted')

      const imported = join(root, 'mcp.json')
      await writeFile(imported, JSON.stringify({ mcpServers: { fixture: { url, headers } } }))
      mocks.open.mockResolvedValue({ canceled: false, filePaths: [root] })
      await request('other', { op: 'bind' })
      mocks.open.mockResolvedValue({ canceled: false, filePaths: [imported] })
      await request('other', { op: 'import' })
      expect((await request('other', { op: 'start', server: 'fixture' })).tools.map((t) => t.name)).toContain(
        'fixture__read'
      )
      expect((await request('other', { op: 'stop', server: 'fixture' })).tools.map((t) => t.name)).not.toContain(
        'fixture__read'
      )
    } finally {
      await client.close()
    }
    await stopWorkspaces()
    expect(parse(await readFile(yaml, 'utf8')).mcp_servers.botark_workspace).toBeUndefined()
  })

  it('starts and stops an imported stdio server using its actual MCP handshake', async () => {
    const file = join(root, 'fixture.json')
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: { local: { command: process.execPath, args: ['-e', stdioEchoScript('hello')] } }
      })
    )
    mocks.open.mockResolvedValue({ canceled: false, filePaths: [file] })
    await request('room', { op: 'import' })
    const started = await request('room', { op: 'start', server: 'local' })
    expect(started.tools.map((t) => t.name)).toContain('local__hello')
    const stopped = await request('room', { op: 'stop', server: 'local' })
    expect(stopped.servers).toMatchObject([{ name: 'local', running: false }])
  })

  it('allows full MCP CRUD, start, invoke, and persistence WITHOUT binding a directory and preserves servers on bind/unbind', async () => {
    const script = stdioEchoScript('ping')
    // 1. Add and start global MCP without any bound directory
    const added = await request('__global__', {
      op: 'upsert',
      autoStart: true,
      server: {
        name: 'global.mcp',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', script],
        env: { SECRET_ENV: 'TOP_SECRET_123' },
        targetScope: 'global'
      }
    })
    expect(added.directory).toBeUndefined()
    expect(added.servers[0]).toMatchObject({
      name: 'global.mcp',
      running: true,
      scope: 'global',
      envKeys: ['SECRET_ENV'],
      toolCount: 1
    })
    // Ensure plaintext secret is NEVER returned in WorkspaceView or persisted plaintext on disk
    expect(JSON.stringify(added)).not.toContain('TOP_SECRET_123')
    const diskText = await readFile(getMcpRegistryPath(), 'utf8')
    expect(diskText).not.toContain('TOP_SECRET_123')

    // 2. Unbound room sees global MCP tool and can invoke it without a directory
    const unboundStatus = await request('unbound-room', { op: 'status' })
    expect(unboundStatus.directory).toBeUndefined()
    expect(unboundStatus.tools.map((t) => t.name)).toContain('global_mcp__ping')
    expect(await runTool('unbound-room', 'global_mcp__ping', {})).toContain('ok:ping')

    // 3. Add scoped MCP to unbound room, then bind and unbind directory — servers must survive!
    await request('unbound-room', {
      op: 'upsert',
      server: {
        name: '@org/scoped tool',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('pong')],
        targetScope: 'scope'
      }
    })
    const secondDir = join(tempBase, 'workspace-2')
    await mkdir(secondDir)
    const bound = await request('unbound-room', { op: 'bind', directory: secondDir })
    expect(bound.directory).toBe(secondDir)
    expect(bound.servers.map((s) => s.name)).toEqual(['global.mcp', '@org/scoped tool'])

    const unbound = await request('unbound-room', { op: 'unbind' })
    expect(unbound.directory).toBeUndefined()
    expect(unbound.servers.map((s) => s.name)).toEqual(['global.mcp', '@org/scoped tool'])

    // 4. Simulate app restart: stopWorkspaces() clears in-memory state, next status hydrates from disk
    stopWorkspaces()
    const rehydrated = await request('unbound-room', { op: 'status' })
    expect(rehydrated.servers.map((s) => s.name)).toEqual(['global.mcp', '@org/scoped tool'])
    expect(rehydrated.servers.find((s) => s.name === 'global.mcp')?.envKeys).toEqual(['SECRET_ENV'])
  })

  it('supports update (rename + keepExistingSecrets), restart, remove, import cancel, and JSONC importJson', async () => {
    await request('unbound', {
      op: 'upsert',
      server: {
        name: 's1',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('v1')],
        env: { API_KEY: 'KEEP_ME_SECRET' }
      }
    })

    // Rename & keepExistingSecrets
    const updated = await request('unbound', {
      op: 'update',
      previousName: 's1',
      autoStart: true,
      server: {
        name: 's1-renamed',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('v2')],
        keepExistingSecrets: true
      }
    })
    expect(updated.servers.map((s) => s.name)).toEqual(['s1-renamed'])
    expect(updated.servers[0]).toMatchObject({ running: true, envKeys: ['API_KEY'] })

    const restarted = await request('unbound', { op: 'restart', server: 's1-renamed' })
    expect(restarted.servers[0]?.running).toBe(true)

    const removed = await request('unbound', { op: 'remove', server: 's1-renamed' })
    expect(removed.servers).toEqual([])

    // Cancel import returns canceled: true & importedCount: 0
    mocks.open.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    const canceled = await request('unbound', { op: 'import' })
    expect(canceled.canceled).toBe(true)
    expect(canceled.importedCount).toBe(0)

    // importJson with BOM + JSONC comments + VS Code `servers`
    const imported = await request('unbound', {
      op: 'importJson',
      autoStart: true,
      rawJson: `\uFEFF{\n// comment\n"servers": {\n"vs.tool": { "command": ${JSON.stringify(process.execPath)}, "args": ["-e", ${JSON.stringify(stdioEchoScript('vs'))}], },\n}\n}`
    })
    expect(imported.importedCount).toBe(1)
    expect(imported.tools.map((t) => t.name)).toContain('vs_tool__vs')
    expect(imported.servers.find((s) => s.name === 'vs.tool')).toMatchObject({
      autoStart: true,
      running: true
    })
  })

  it('falls back from StreamableHTTP to legacy SSEClientTransport when transport is auto', async () => {
    const transports = new Map<string, SSEServerTransport>()
    const httpServer = createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (req.method === 'POST' && reqUrl.pathname === '/sse') {
        res.writeHead(405).end('Method Not Allowed')
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res)
        transports.set(transport.sessionId, transport)
        const mcpServer = new Server(
          { name: 'legacy-sse', version: '1' },
          { capabilities: { tools: {} } }
        )
        mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: 'sse_tool', inputSchema: { type: 'object' } }]
        }))
        res.on('close', () => {
          transports.delete(transport.sessionId)
          void mcpServer.close()
        })
        await mcpServer.connect(transport)
        return
      }
      if (req.method === 'POST' && reqUrl.pathname === '/messages') {
        const sid = reqUrl.searchParams.get('sessionId') || ''
        const transport = transports.get(sid)
        if (!transport) {
          res.writeHead(404).end()
          return
        }
        await transport.handlePostMessage(req, res)
        return
      }
      res.writeHead(404).end()
    })

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const addr = httpServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      const view = await request('sse-room', {
        op: 'upsert',
        autoStart: true,
        server: {
          name: 'legacy-sse',
          transport: 'auto',
          url: `http://127.0.0.1:${port}/sse`
        }
      })
      expect(view.servers[0]).toMatchObject({
        name: 'legacy-sse',
        running: true,
        resolvedTransport: 'sse',
        toolCount: 1
      })
      expect(view.tools.map((t) => t.name)).toContain('legacy-sse__sse_tool')
    } finally {
      stopWorkspaces()
      httpServer.closeAllConnections()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    }
  })

  it('captures stderr into lastError, guards tools-less servers, and avoids mutex deadlock on pending approval', async () => {
    // 1. Failing stdio server captures stderr into lastError
    await request('diag', {
      op: 'upsert',
      server: {
        name: 'broken',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', "process.stderr.write('BOOM_STDERR_REASON\\n'); process.exit(1)"]
      }
    })
    await expect(request('diag', { op: 'start', server: 'broken' })).rejects.toThrow()
    const afterFail = await request('diag', { op: 'status' })
    expect(afterFail.servers[0]?.lastError).toContain('BOOM_STDERR_REASON')

    // 2. Server without `tools` capability connects cleanly with 0 tools
    const promptsOnly = [
      `const { Server } = require(${JSON.stringify(sdkServerIndex)})`,
      `const { StdioServerTransport } = require(${JSON.stringify(sdkStdio)})`,
      "const server = new Server({name:'prompts-only',version:'1'}, {capabilities:{prompts:{}}})",
      'server.connect(new StdioServerTransport())'
    ].join('\n')
    const noToolsView = await request('diag', {
      op: 'upsert',
      autoStart: true,
      server: {
        name: 'prompts-only',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', promptsOnly]
      }
    })
    const promptsSrv = noToolsView.servers.find((s) => s.name === 'prompts-only')
    expect(promptsSrv?.running).toBe(true)
    expect(promptsSrv?.toolCount).toBe(0)

    // 3. Pending approval dialog on start does NOT deadlock concurrent status requests
    let releaseConfirm!: (v: { response: number }) => void
    mocks.confirm.mockImplementationOnce(
      () =>
        new Promise<{ response: number }>((resolve) => {
          releaseConfirm = resolve
        })
    )
    await request('diag', {
      op: 'upsert',
      server: {
        name: 'slow-approve',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('ok')]
      }
    })
    const pendingStart = request('diag', { op: 'start', server: 'slow-approve' })
    const statusWhilePending = await request('diag', { op: 'status' })
    expect(statusWhilePending.servers.some((s) => s.name === 'slow-approve')).toBe(true)
    releaseConfirm({ response: 0 })
    await expect(pendingStart).rejects.toThrow(/取消/)
  })

  it('does not start a removed server after batch approval and disposes the deleted scope', async () => {
    const pendingApproval = vi.fn()
    let allow!: (choice: { response: number }) => void
    mocks.confirm.mockImplementationOnce(() => new Promise((resolve) => {
      allow = resolve
      pendingApproval()
    }))
    const importer = request('room', {
      op: 'importJson', autoStart: true,
      rawJson: JSON.stringify({ mcpServers: { removed: {
        command: process.execPath, args: ['-e', stdioEchoScript('ghost')]
      } } })
    })
    await vi.waitFor(() => expect(pendingApproval).toHaveBeenCalledOnce())
    await request('room', { op: 'dispose' })
    allow({ response: 1 })
    expect((await importer).tools).toEqual([])
    expect((await request('room', { op: 'status' })).directory).toBeUndefined()
    await stopWorkspaces()
    expect((await request('room', { op: 'status' })).servers).toEqual([])
  })

  it('bounds a stalled HTTP session shutdown', async () => {
    const deleted = vi.fn()
    const mcp = new Server({ name: 'Stalled transport', version: '1' }, { capabilities: {} })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'stalled-delete',
      enableJsonResponse: true
    })
    await mcp.connect(transport)
    const http = createServer((req, res) => {
      if (req.method === 'DELETE') {
        deleted()
        return
      }
      void transport.handleRequest(req, res)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    try {
      const port = (http.address() as { port: number }).port
      await request('room', { op: 'upsert', autoStart: true, server: dsBotServer(port, 'fixture', 'scope') })
      await request('room', { op: 'stop', server: 'ds-bot' })
      expect(deleted).toHaveBeenCalledOnce()
    } finally {
      await mcp.close()
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  })

  it('notifies workspace-root listeners before awaiting slow server shutdown on dispose', async () => {
    const mcp = new Server({ name: 'Stalled dispose', version: '1' }, { capabilities: {} })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'stalled-dispose',
      enableJsonResponse: true
    })
    await mcp.connect(transport)
    const http = createServer((req, res) => {
      if (req.method === 'DELETE') return
      void transport.handleRequest(req, res)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    try {
      const port = (http.address() as { port: number }).port
      await request('room', { op: 'upsert', autoStart: true, server: dsBotServer(port, 'disposing-fixture', 'scope') })
      const events: string[] = []
      const off = onWorkspaceRootChanged((scopeId) => events.push(scopeId))
      let settled = false
      const disposing = request('room', { op: 'dispose' }).then(() => { settled = true })
      try {
        await vi.waitFor(() => expect(events).toContain('room'), { timeout: 500 })
        expect(settled).toBe(false)
      } finally {
        await disposing
        off()
      }
    } finally {
      await mcp.close()
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  })

  it('uses fixed global cwd, restarts scoped servers after a workspace change, and routes aliases ending in underscores', async () => {
    const script = stdioEchoScript('cwd', '', "{structuredContent:{cwd:process.cwd()},isError:true}")
    const nodeTool = { command: process.execPath, args: ['-e', script] }
    await request('room', { op: 'upsert', autoStart: true, server: { ...nodeTool, name: 'global_', targetScope: 'global' } })
    expect(mocks.confirm.mock.lastCall?.[1]).toMatchObject({
      message: 'Start MCP server global_', buttons: ['Cancel', 'Allow once', "Always allow (don't ask again)"], defaultId: 0, cancelId: 0
    })
    const warning = mocks.confirm.mock.lastCall?.[1].detail
    expect(warning).toContain(process.execPath)
    expect(warning).toContain(JSON.stringify(nodeTool.args))
    expect(warning).toContain(`Directory: ${homedir()}`)
    expect(warning).toContain('This program can access any file the current user can access.')
    await request('room', { op: 'upsert', autoStart: true, server: { ...nodeTool, name: 'scoped' } })
    expect(mocks.confirm.mock.lastCall?.[1].detail).toContain(root)
    expect(JSON.parse(await runTool('room', 'global___cwd', {}))).toMatchObject({
      isError: true, structuredContent: { cwd: homedir() }
    })
    expect(JSON.parse(await runTool('room', 'scoped__cwd', {}))).toMatchObject({ structuredContent: { cwd: root } })
    const otherRoot = join(tempBase, 'other')
    await mkdir(otherRoot)
    const rebound = await request('room', { op: 'bind', directory: otherRoot })
    expect(rebound.servers).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'global_', cwd: homedir(), running: true }),
      expect.objectContaining({ name: 'scoped', cwd: otherRoot, running: true })
    ]))
    expect(JSON.parse(await runTool('room', 'scoped__cwd', {}))).toMatchObject({ structuredContent: { cwd: otherRoot } })
  })

  it('keeps a running DS Bot client when key encryption fails and terminates its negotiated HTTP session on stop', async () => {
    const deletions = vi.fn()
    const mcp = new Server({ name: 'DS fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'fixture-session',
      enableJsonResponse: true
    })
    await mcp.connect(transport)
    const http = createServer((req, res) => {
      if (req.method === 'DELETE') deletions(req.headers['mcp-session-id'])
      void transport.handleRequest(req, res)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as { port: number }).port
    try {
      await request('room', { op: 'upsert', autoStart: true, server: dsBotServer(port, 'working-fixture', 'scope') })
      mocks.encryptionAvailable = false
      await expect(request('room', {
        op: 'upsert', autoStart: true, server: dsBotServer(port, 'unwritable-fixture', 'scope')
      })).rejects.toThrow('safeStorage')
      expect((await request('room', { op: 'status' })).tools.map((tool) => tool.name)).toContain('ds-bot__ping')
      expect(deletions).not.toHaveBeenCalled()
      await request('room', { op: 'stop', server: 'ds-bot' })
      expect(deletions).toHaveBeenCalledExactlyOnceWith('fixture-session')
    } finally {
      await mcp.close()
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  })

  it('detectConfigs and optimizeReady discover, merge non-destructively, isolate failures, and return readiness report', async () => {
    // Pre-existing user server should NOT be overwritten by .mcp.json
    await request('opt-room', {
      op: 'upsert',
      server: {
        name: 'keep-me',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('custom_kept')]
      }
    })

    // Create .mcp.json (valid + shadowed/existing), .vscode/mcp.json (valid + broken), .cursor/mcp.json (malformed)
    await writeFile(
      join(root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'keep-me': { command: 'echo', args: ['should-not-overwrite'] },
          'auto-ok': { command: process.execPath, args: ['-e', stdioEchoScript('auto_tool')] }
        }
      })
    )
    await mkdir(join(root, '.vscode'), { recursive: true })
    await writeFile(
      join(root, '.vscode', 'mcp.json'),
      `// VS Code JSONC\n{\n  "servers": {\n    "auto-ok": { "command": "echo", "args": ["shadowed"] },\n    "vs-broken": { "command": ${JSON.stringify(process.execPath)}, "args": ["-e", "process.stderr.write('VS_FAIL\\n'); process.exit(1)"] }\n  }\n}`
    )
    await mkdir(join(root, '.cursor'), { recursive: true })
    await writeFile(join(root, '.cursor', 'mcp.json'), '{ malformed json !!!')

    const detectedView = await request('opt-room', { op: 'bind', directory: root })
    expect(detectedView.detectedConfigs?.length).toBe(3)

    const readyView = await request('opt-room', {
      op: 'optimizeReady',
      directory: root,
      autoStart: true
    })

    expect(readyView.directory).toBe(root)
    expect(readyView.trusted).toBe(true)
    expect(readyView.lastReport).toBeDefined()
    expect(readyView.lastReport!.importedServers).toEqual(['auto-ok', 'vs-broken'])
    expect(readyView.lastReport!.skippedExisting).toEqual(['keep-me'])
    expect(readyView.lastReport!.skippedShadowed).toEqual(['auto-ok'])
    expect(readyView.lastReport!.malformedFiles).toHaveLength(1)
    expect(readyView.lastReport!.startedServers).toEqual(expect.arrayContaining(['keep-me', 'auto-ok']))
    expect(readyView.lastReport!.failedServers).toEqual([
      expect.objectContaining({ name: 'vs-broken' })
    ])
    expect(readyView.tools.map((t) => t.name)).toContain('auto-ok__auto_tool')
    expect(readyView.tools.map((t) => t.name)).toContain('keep-me__custom_kept')
    // Existing server command was preserved, not overwritten
    expect(readyView.servers.find((s) => s.name === 'keep-me')?.args).toEqual([
      '-e',
      stdioEchoScript('custom_kept')
    ])
  })

  it('keeps a fast-connected server alive when tools/list finishes after the connect timeout', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const mcp = new Server({ name: 'slow-tools', version: '1' }, { capabilities: { tools: {} } })
    let markListStarted!: () => void
    const listStarted = new Promise<void>((resolve) => {
      markListStarted = resolve
    })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
      markListStarted()
      // Under VITEST, CONNECT_TIMEOUT_MS is 2_500 and LIST_TOOLS_TIMEOUT_MS is 4_000.
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      return { tools: [{ name: 'slow_ping', inputSchema: { type: 'object' } }] }
    })
    await mcp.connect(serverTransport)

    const realConnect = Client.prototype.connect
    const connectSpy = vi.spyOn(Client.prototype, 'connect').mockImplementation(function (
      this: Client,
      _transport,
      options
    ) {
      return realConnect.call(this, clientTransport, options)
    })

    vi.useFakeTimers()
    try {
      await request('room', {
        op: 'upsert',
        server: {
          name: 'slow-tools',
          transport: 'streamable-http',
          url: 'http://127.0.0.1:9/mcp'
        }
      })
      const outcome = request('room', { op: 'start', server: 'slow-tools' }).then(
        (view) => ({ ok: true as const, view }),
        (error: unknown) => ({ ok: false as const, error })
      )

      await listStarted
      await vi.advanceTimersByTimeAsync(2_600)
      await vi.advanceTimersByTimeAsync(1_000)

      const result = await outcome
      expect(result.ok ? undefined : result.error).toBeUndefined()
      if (!result.ok) throw result.error
      expect(result.view.servers.find((s) => s.name === 'slow-tools')).toMatchObject({
        running: true,
        toolCount: 1
      })
      expect(result.view.tools.some((t) => t.name.endsWith('__slow_ping'))).toBe(true)
    } finally {
      connectSpy.mockRestore()
      vi.useRealTimers()
      await stopWorkspaces()
      await mcp.close()
    }
  })

  it('persists explicit autoStart consent instead of treating imported servers as launch-enabled', async () => {
    const file = join(root, 'auto.json')
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          imported: { command: process.execPath, args: ['-e', stdioEchoScript('auto')] }
        }
      })
    )
    mocks.open.mockResolvedValue({ canceled: false, filePaths: [file] })
    const imported = await request('room', { op: 'import' })
    expect(imported.servers.find((s) => s.name === 'imported')).toMatchObject({
      enabled: true,
      autoStart: false,
      running: false
    })
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(await persistedAutoStart('room', 'imported')).toBe(false)

    // Explicit start records launch consent.
    const started = await request('room', { op: 'start', server: 'imported' })
    expect(started.servers.find((s) => s.name === 'imported')).toMatchObject({
      running: true,
      autoStart: true
    })
    expect(await persistedAutoStart('room', 'imported')).toBe(true)

    // Explicit stop clears it and survives a main-process restart.
    const stopped = await request('room', { op: 'stop', server: 'imported' })
    expect(stopped.servers.find((s) => s.name === 'imported')).toMatchObject({
      running: false,
      autoStart: false
    })
    await stopWorkspaces()
    const rehydrated = await request('room', { op: 'status' })
    expect(rehydrated.servers.find((s) => s.name === 'imported')).toMatchObject({
      running: false,
      autoStart: false
    })

    // Running consent also survives a restart (the renderer starts only these).
    await request('room', { op: 'start', server: 'imported' })
    await stopWorkspaces()
    const optedIn = await request('room', { op: 'status' })
    expect(optedIn.servers.find((s) => s.name === 'imported')).toMatchObject({
      running: false,
      autoStart: true
    })
    expect(await persistedAutoStart('room', 'imported')).toBe(true)
  })

  it('clears persisted autoStart consent when the user cancels a start dialog', async () => {
    await request('room', {
      op: 'upsert',
      autoStart: true,
      server: {
        name: 'guarded',
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', stdioEchoScript('guarded')]
      }
    })
    expect(await persistedAutoStart('room', 'guarded')).toBe(true)
    await stopWorkspaces()
    expect((await request('room', { op: 'status' })).servers.find((s) => s.name === 'guarded')).toMatchObject({
      autoStart: true,
      running: false
    })

    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(request('room', { op: 'start', server: 'guarded' })).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual([
      'Cancel', 'Allow once', "Always allow (don't ask again)"
    ])
    expect(await persistedAutoStart('room', 'guarded')).toBe(false)
    const canceled = await request('room', { op: 'status' })
    expect(canceled.servers.find((s) => s.name === 'guarded')).toMatchObject({
      autoStart: false,
      running: false
    })
    expect(canceled.rememberedApprovals).toEqual([])

    // Cancelling after previously choosing Always allow (then resetting approvals) also clears autoStart.
    mocks.confirm.mockResolvedValueOnce({ response: 2 })
    await request('room', { op: 'start', server: 'guarded' })
    expect(await persistedAutoStart('room', 'guarded')).toBe(true)
    await stopWorkspaces()
    await request('room', { op: 'clearApprovals' })
    expect((await request('room', { op: 'status' })).rememberedApprovals).toEqual([])

    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(request('room', { op: 'start', server: 'guarded' })).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(await persistedAutoStart('room', 'guarded')).toBe(false)
    expect((await request('room', { op: 'status' })).servers.find((s) => s.name === 'guarded')).toMatchObject({
      autoStart: false,
      running: false
    })
  })

  it('binds remembered server-start approvals to exact server/scope/config and invalidates on edit', async () => {
    mocks.confirm.mockResolvedValue({ response: 2 })
    const scriptA = stdioEchoScript('alpha')
    const baseServer = { transport: 'stdio' as const, command: process.execPath, args: ['-e', scriptA] }
    await request('start-a', {
      op: 'upsert', autoStart: true,
      server: { ...baseServer, name: 'served', targetScope: 'global' }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    await request('start-a', { op: 'stop', server: 'served', targetScope: 'global' })
    await request('start-a', { op: 'start', server: 'served', targetScope: 'global' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // Consent is scoped to the room/scope that approved it.
    await request('start-a', { op: 'stop', server: 'served', targetScope: 'global' })
    await request('start-b', { op: 'start', server: 'served', targetScope: 'global' })
    expect(mocks.confirm).toHaveBeenCalledTimes(2)

    // A different server name does not inherit consent.
    await request('start-a', {
      op: 'upsert', autoStart: true,
      server: { ...baseServer, name: 'other', targetScope: 'global' }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(3)

    const status = await request('start-a', { op: 'status' })
    expect(status.rememberedApprovals?.map((item) => `${item.kind}:${item.serverName}`)).toEqual(
      expect.arrayContaining(['start:served', 'start:other'])
    )

    // Editing the server command invalidates old consent across scopes.
    await request('start-a', {
      op: 'update', previousName: 'served', autoStart: true,
      server: {
        name: 'served', targetScope: 'global', transport: 'stdio', command: process.execPath,
        args: ['-e', stdioEchoScript('beta')]
      }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(4)
    expect((await request('start-b', { op: 'status' })).rememberedApprovals).toEqual([])

    // Allow once is never persisted.
    await request('start-a', { op: 'clearApprovals' })
    expect((await request('start-a', { op: 'status' })).rememberedApprovals).toEqual([])
    await request('start-a', { op: 'stop', server: 'served', targetScope: 'global' })
    mocks.confirm.mockResolvedValue({ response: 1 })
    await request('start-a', { op: 'start', server: 'served', targetScope: 'global' })
    const onceCount = mocks.confirm.mock.calls.length
    await request('start-a', { op: 'stop', server: 'served', targetScope: 'global' })
    await request('start-a', { op: 'start', server: 'served', targetScope: 'global' })
    expect(mocks.confirm).toHaveBeenCalledTimes(onceCount + 1)
  })

  it('binds remembered MCP tool approvals to exact tool, args, recipient, owner, and config', async () => {
    mocks.confirm.mockResolvedValue({ response: 2 })
    const script = stdioMultiToolScript(['read_only', 'delete_repo'])
    const server = { name: 'svc', transport: 'stdio' as const, command: process.execPath, args: ['-e', script] }
    await request('tool-a', {
      op: 'upsert', autoStart: true,
      server: { ...server, targetScope: 'global' }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    expect(await runTool('tool-a', 'svc__read_only', { q: 'a' }, 'bot-a')).toContain('read_only')
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    await runTool('tool-a', 'svc__read_only', { q: 'a' }, 'bot-a')
    expect(mocks.confirm).toHaveBeenCalledTimes(2)

    // Different arguments, recipient, or exact tool name require fresh consent.
    await runTool('tool-a', 'svc__read_only', { q: 'b' }, 'bot-a')
    expect(mocks.confirm).toHaveBeenCalledTimes(3)
    await runTool('tool-a', 'svc__read_only', { q: 'a' }, 'bot-b')
    expect(mocks.confirm).toHaveBeenCalledTimes(4)
    await runTool('tool-a', 'svc__delete_repo', { q: 'a' }, 'bot-a')
    expect(mocks.confirm).toHaveBeenCalledTimes(5)

    // A room-scoped server shadowing the same global server name has separate consent.
    await request('tool-a', {
      op: 'upsert', autoStart: true,
      server: { ...server, targetScope: 'scope' }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(6)
    await runTool('tool-a', 'svc__read_only', { q: 'a' }, 'bot-a')
    expect(mocks.confirm).toHaveBeenCalledTimes(7)

    // Config changes invalidate remembered tool consent for that server.
    await request('tool-a', {
      op: 'update', previousName: 'svc', autoStart: true,
      server: {
        ...server, targetScope: 'scope',
        args: ['-e', stdioMultiToolScript(['read_only', 'delete_repo', 'extra'])]
      }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(8)
    await runTool('tool-a', 'svc__read_only', { q: 'a' }, 'bot-a')
    expect(mocks.confirm).toHaveBeenCalledTimes(9)
  })

  it('keeps file writes per-call and binds remembered reads to root and exact path', async () => {
    await writeFile(join(root, 'a.txt'), 'A')
    await writeFile(join(root, 'b.txt'), 'B')
    mocks.confirm.mockResolvedValue({ response: 2 })

    expect(await runTool('room', 'read', { path: 'a.txt' })).toBe('A')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual([
      'Cancel', 'Allow once', 'Always allow reading this file', 'Set rule for this directory…'
    ])
    expect(await runTool('room', 'read', { path: 'a.txt' })).toBe('A')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(await runTool('room', 'read', { path: 'b.txt' })).toBe('B')
    expect(mocks.confirm).toHaveBeenCalledTimes(2)

    // write/patch never offer per-file Always allow; without a write rule they prompt every time.
    mocks.confirm.mockResolvedValue({ response: 1 })
    await runTool('room', 'write', { path: 'a.txt', text: 'AA' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual(['Cancel', 'Allow once', 'Set rule for this directory…'])
    await runTool('room', 'write', { path: 'a.txt', text: 'AAA' })
    expect(mocks.confirm).toHaveBeenCalledTimes(4)
    await runTool('room', 'patch', { path: 'a.txt', before: 'AAA', after: 'AA' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual(['Cancel', 'Allow once', 'Set rule for this directory…'])
    expect(mocks.confirm).toHaveBeenCalledTimes(5)

    // Rebinding a directory clears remembered file approvals.
    const secondRoot = join(tempBase, 'workspace-2')
    await mkdir(secondRoot)
    await writeFile(join(secondRoot, 'a.txt'), 'A2')
    await request('room', { op: 'bind', directory: secondRoot })
    expect((await request('room', { op: 'status' })).rememberedApprovals).toEqual([])
    mocks.confirm.mockResolvedValue({ response: 1 })
    expect(await runTool('room', 'read', { path: 'a.txt' })).toBe('A2')
    expect(mocks.confirm).toHaveBeenCalledTimes(6)
  })

  it('clears the remembered-approval cache on stopWorkspaces so persisted changes reload', async () => {
    mocks.confirm.mockResolvedValue({ response: 2 })
    await request('cache-room', {
      op: 'upsert', autoStart: true,
      server: {
        name: 'cached', transport: 'stdio', command: process.execPath,
        args: ['-e', stdioEchoScript('cached')]
      }
    })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    await stopWorkspaces()
    await rm(join(dirname(getMcpRegistryPath()), 'mcp-tool-approvals.json'), { force: true })
    await request('cache-room', { op: 'status' })
    mocks.confirm.mockResolvedValue({ response: 1 })
    await request('cache-room', { op: 'start', server: 'cached' })
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
  })
})
