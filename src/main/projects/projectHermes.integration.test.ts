import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { parse } from 'yaml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { WorkspaceView } from '@shared/workspace'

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
import { handleProjectsRequest, setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const sender = { mainFrame: {} }
const win = { webContents: sender }
const SCOPE = 'bot_h:acc_h'
let base: string
let home: string
let folder: string
let yaml: string
let store: ProjectStore
let projectId: string
const clients: Client[] = []

function workspaceOp(scope: string, request: Record<string, unknown>): Promise<WorkspaceView> {
  const handler = mocks.handle.mock.calls.find((call) => call[0] === 'botark:workspace')![1]
  return handler({ sender, senderFrame: sender.mainFrame }, scope, request)
}

async function connect(scope = SCOPE): Promise<WorkspaceView> {
  mocks.open.mockResolvedValueOnce({ canceled: false, filePaths: [yaml] })
  mocks.confirm.mockResolvedValueOnce({ response: 1 })
  const view = await workspaceOp(scope, { op: 'hermes', accountId: 'acc_h' })
  mocks.confirm.mockReset()
  return view
}

async function hermesClient(): Promise<Client> {
  const { url, headers } = parse(await readFile(yaml, 'utf8')).mcp_servers.botark_workspace
  const client = new Client({ name: 'hermes-fixture', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  clients.push(client)
  return client
}

const call = (client: Client, name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
const text = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as Array<{ type: string; text: string }>)[0]!.text

describe('Hermes 1:1 chats read project files without a workspace folder', () => {
  beforeEach(async () => {
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.open.mockReset()
    base = await realpath(await mkdtemp(join(tmpdir(), 'project-hermes-')))
    mocks.userDataDir = join(base, 'userdata')
    await mkdir(mocks.userDataDir, { recursive: true })
    home = join(base, 'home')
    folder = join(home, 'site')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'plan.md'), 'the plan')
    await writeFile(join(folder, '.env'), 'TOKEN=secret')
    await writeFile(join(folder, 'id_ed25519'), 'PRIVATE KEY')
    await writeFile(join(home, 'outside.txt'), 'OUTSIDE')
    yaml = join(base, 'hermes.yaml')
    await writeFile(yaml, 'model: fixture\n')
    store = new ProjectStore(join(base, 'projects.json'), home)
    setProjectStoreForTests(store)
    registerWorkspaceIpc(() => win as unknown as BrowserWindow)
    projectId = store.create('Site').id
    await store.addSource(projectId, folder, 'folder')
    store.attach({ kind: 'chat', botId: 'bot_h' }, projectId)
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopWorkspaces()
    setProjectStoreForTests(undefined)
    await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
  })

  it('connects with no bound folder and serves only the project tools', async () => {
    const before = await workspaceOp(SCOPE, { op: 'status' })
    expect(before.directory).toBeUndefined()
    const view = await connect()
    expect(view).toMatchObject({ hermesConnected: true, hermesProjectOnly: true })
    expect(view.directory).toBeUndefined()
    const client = await hermesClient()
    expect((await client.listTools()).tools.map((t) => t.name).sort())
      .toEqual(['project_list', 'project_patch', 'project_read', 'project_search', 'project_write'])

    expect(text(await call(client, 'project_read', { path: 'site/plan.md' }))).toBe('the plan')
    expect(text(await call(client, 'project_list', { path: '.' }))).toBe('site/')
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('refuses paths outside the project, secret files, and every non-project tool', async () => {
    await connect()
    const client = await hermesClient()
    for (const path of ['site/../outside.txt', '../outside.txt', join(home, 'outside.txt'), '~/outside.txt', 'outside.txt']) {
      const result = await call(client, 'project_read', { path })
      expect(result.isError, path).toBe(true)
      expect(text(result)).not.toContain('OUTSIDE')
    }
    for (const path of ['site/.env', 'site/id_ed25519']) {
      const result = await call(client, 'project_read', { path })
      expect(result.isError, path).toBe(true)
      expect(text(result)).toContain('protected')
    }
    expect(text(await call(client, 'project_list', { path: 'site' }))).not.toContain('.env')
    for (const name of ['read', 'list', 'write', 'credential_list']) {
      const result = await call(client, name, { path: '.' })
      expect(result.isError, name).toBe(true)
      expect(text(result)).toContain('Only project tools')
    }
    expect(mocks.confirm).not.toHaveBeenCalled()
  })

  it('keeps the approval card for writes', async () => {
    await connect()
    const client = await hermesClient()
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    expect((await call(client, 'project_write', { path: 'site/plan.md', text: 'changed' })).isError).toBe(true)
    expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe('the plan')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('needs an attached project the bot may use, and only for 1:1 chats', async () => {
    await expect(workspaceOp('room_a', { op: 'hermes', accountId: 'acc_h' })).rejects.toThrow()
    store.attach({ kind: 'room', id: 'room_a' }, projectId)
    await expect(workspaceOp('room_a', { op: 'hermes', accountId: 'acc_h' })).rejects.toThrow()
    await expect(workspaceOp('bot_other:acc', { op: 'hermes', accountId: 'acc_h' })).rejects.toThrow()
    store.setBots(projectId, ['bot_other'])
    await expect(workspaceOp(SCOPE, { op: 'hermes', accountId: 'acc_h' })).rejects.toThrow()
    expect(parse(await readFile(yaml, 'utf8')).mcp_servers).toBeUndefined()
  })

  it('stops serving the project once it is detached or the bot is no longer allowed', async () => {
    await connect()
    const client = await hermesClient()
    store.setBots(projectId, ['bot_other'])
    expect((await client.listTools()).tools).toEqual([])
    expect((await call(client, 'project_read', { path: 'site/plan.md' })).isError).toBe(true)
    store.setBots(projectId, null)
    store.attach({ kind: 'chat', botId: 'bot_h' }, '')
    expect((await call(client, 'project_read', { path: 'site/plan.md' })).isError).toBe(true)
  })

  it('closes the project-only connection when a workspace folder is bound later', async () => {
    await connect()
    const workspace = join(base, 'workspace')
    await mkdir(workspace)
    mocks.open.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    const bound = await workspaceOp(SCOPE, { op: 'bind' })
    expect(bound.hermesConnected).toBeUndefined()
    expect(parse(await readFile(yaml, 'utf8')).mcp_servers?.botark_workspace).toBeUndefined()
  })

  it('tells Hermes to use the tools only once it is connected', async () => {
    const brief = () => handleProjectsRequest(
      { op: 'brief', target: { kind: 'chat', botId: 'bot_h' }, access: 'tools', scope: SCOPE }, null
    ) as Promise<{ text: string }>
    expect((await brief()).text).toContain('You cannot open these files yourself here.')
    await connect()
    expect((await brief()).text).toContain('use the project_list, project_read, or project_search tools')
    // A scope that is not this chat's cannot vouch for it.
    expect((await handleProjectsRequest(
      { op: 'brief', target: { kind: 'chat', botId: 'bot_x' }, access: 'tools', scope: SCOPE }, null
    ) as null)).toBeNull()
    store.attach({ kind: 'chat', botId: 'bot_x' }, projectId)
    expect(((await handleProjectsRequest(
      { op: 'brief', target: { kind: 'chat', botId: 'bot_x' }, access: 'tools', scope: SCOPE }, null
    )) as { text: string }).text).toContain('You cannot open these files yourself here.')
  })
})
