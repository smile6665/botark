import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { parse } from 'yaml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  open: vi.fn(),
  handle: vi.fn(),
  userDataDir: ''
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm, showOpenDialog: mocks.open },
  app: { getPath: () => mocks.userDataDir, isReady: () => false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').slice(4)
  }
}))

vi.mock('../hermes/hermesStore', () => ({
  getHermesAccount: () => ({ baseUrl: 'http://localhost:8642' }),
  listHermesAccountRecords: () => [],
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', host: '127.0.0.1', port: 8642, hasApiKey: false })
}))

import { registerWorkspaceIpc, stopWorkspaces } from '../mcp/hub'
import { setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const sender = { mainFrame: {} }
const win = { webContents: sender }
let base: string
let folder: string
let store: ProjectStore

function workspaceOp(scope: string, request: Record<string, unknown>): Promise<unknown> {
  const handler = mocks.handle.mock.calls.find((call) => call[0] === 'botark:workspace')![1]
  return handler({ sender, senderFrame: sender.mainFrame }, scope, request)
}

function run(scope: string, tool: string, args: Record<string, unknown>, caller?: Record<string, unknown>): Promise<string> {
  return workspaceOp(scope, { op: 'run', tool, args, recipient: 'Room', ...(caller ? { caller } : {}) }) as Promise<string>
}

/** Bind a workspace folder to a room and connect Hermes to it (the existing, slice 1 route). */
async function connectRoomHermes(scope: string): Promise<Client> {
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  const yaml = join(base, 'hermes.yaml')
  await writeFile(yaml, 'model: fixture\n')
  mocks.open.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
  await workspaceOp(scope, { op: 'bind' })
  mocks.open.mockResolvedValueOnce({ canceled: false, filePaths: [yaml] })
  mocks.confirm.mockResolvedValueOnce({ response: 1 })
  await workspaceOp(scope, { op: 'hermes', accountId: 'local' })
  const { url, headers } = parse(await readFile(yaml, 'utf8')).mcp_servers.botark_workspace
  const client = new Client({ name: 'fixture', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  mocks.confirm.mockReset()
  return client
}

const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as Array<{ type: string; text: string }>)[0]!.text

describe('project reads need no approval; writes still do, on every bot path', () => {
  beforeEach(async () => {
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.open.mockReset()
    base = await realpath(await mkdtemp(join(tmpdir(), 'project-approvals-')))
    mocks.userDataDir = join(base, 'userdata')
    await mkdir(mocks.userDataDir, { recursive: true })
    folder = join(base, 'home', 'site')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'plan.md'), 'the plan')
    store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
    setProjectStoreForTests(store)
    registerWorkspaceIpc(() => win as unknown as BrowserWindow)
    const project = store.create('Site')
    await store.addSource(project.id, folder, 'folder')
    store.attach({ kind: 'room', id: 'room_a' }, project.id)
    store.attach({ kind: 'chat', botId: 'bot_1' }, project.id)
  })

  afterEach(async () => {
    await stopWorkspaces()
    setProjectStoreForTests(undefined)
    await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
  })

  it('room [TOOL] requests and 1:1 runs', async () => {
    for (const [scope, caller] of [['room_a', { botId: 'bot_m' }], ['bot_1:acc', { botId: 'bot_1' }]] as const) {
      mocks.confirm.mockReset()
      expect(await run(scope, 'project_list', { path: 'site' }, caller)).toBe('site/plan.md')
      expect(await run(scope, 'project_read', { path: 'site/plan.md' }, caller)).toBe('the plan')
      expect(await run(scope, 'project_search', { path: '.', query: 'plan' }, caller)).toContain('site/plan.md')
      expect(mocks.confirm).not.toHaveBeenCalled()

      mocks.confirm.mockResolvedValueOnce({ response: 0 })
      await expect(run(scope, 'project_write', { path: 'site/new.md', text: 'x' }, caller)).rejects.toThrow()
      mocks.confirm.mockResolvedValueOnce({ response: 0 })
      await expect(run(scope, 'project_patch', { path: 'site/plan.md', before: 'the', after: 'a' }, caller)).rejects.toThrow()
      expect(mocks.confirm).toHaveBeenCalledTimes(2)
      expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe('the plan')
    }
  })

  it('Hermes over its MCP endpoint', async () => {
    const client = await connectRoomHermes('room_a')
    try {
      expect(text(await client.callTool({ name: 'project_read', arguments: { path: 'site/plan.md' } }))).toBe('the plan')
      expect(mocks.confirm).not.toHaveBeenCalled()
      mocks.confirm.mockResolvedValueOnce({ response: 0 })
      expect((await client.callTool({ name: 'project_write', arguments: { path: 'site/plan.md', text: 'x' } })).isError).toBe(true)
      expect(mocks.confirm).toHaveBeenCalledTimes(1)
      mocks.confirm.mockResolvedValueOnce({ response: 1 })
      expect(text(await client.callTool({ name: 'project_write', arguments: { path: 'site/plan.md', text: 'x' } }))).toBe('Saved site/plan.md')
      expect(mocks.confirm).toHaveBeenCalledTimes(2)
    } finally {
      await client.close()
    }
  })

  it('Hermes in a Slack-mirrored room still asks before reads, and never gets the default there', async () => {
    const client = await connectRoomHermes('room_a')
    try {
      // The room turn's brief request tells main the room mirrors to Slack.
      await store.brief({ kind: 'room', id: 'room_a', external: true }, 'tools')
      mocks.confirm.mockResolvedValueOnce({ response: 0 })
      expect((await client.callTool({ name: 'project_read', arguments: { path: 'site/plan.md' } })).isError).toBe(true)
      expect(mocks.confirm).toHaveBeenCalledTimes(1)

      store.attach({ kind: 'room', id: 'room_a' }, null)
      store.setDefault(store.snapshot().projects[0]!.id)
      const listed = await client.listTools()
      expect(listed.tools.some((t) => t.name.startsWith('project_'))).toBe(false)
      expect(text(await client.callTool({ name: 'project_read', arguments: { path: 'site/plan.md' } }))).toContain('No project')

      // Once the room stops mirroring, it is the owner's own room again.
      await store.brief({ kind: 'room', id: 'room_a' }, 'tools')
      mocks.confirm.mockReset()
      expect(text(await client.callTool({ name: 'project_read', arguments: { path: 'site/plan.md' } }))).toBe('the plan')
      expect(mocks.confirm).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })
})
