import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: ''
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm, showOpenDialog: vi.fn() },
  app: { getPath: () => mocks.userDataDir, isReady: () => false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').slice(4)
  }
}))

vi.mock('../hermes/hermesStore', () => ({
  getHermesAccount: () => undefined,
  listHermesAccountRecords: () => [],
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', host: '127.0.0.1', port: 8642, hasApiKey: false })
}))

import { registerWorkspaceIpc, stopWorkspaces } from '../mcp/hub'
import { handleProjectsRequest, setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const sender = { mainFrame: {} }
const win = { webContents: sender }
let base: string
let folder: string
let store: ProjectStore

function workspaceOp(scope: string, request: Record<string, unknown>): Promise<{ tools: Array<{ name: string }> }> {
  const handler = mocks.handle.mock.calls.find((call) => call[0] === 'botark:workspace')![1]
  return handler({ sender, senderFrame: sender.mainFrame }, scope, request)
}

function run(scope: string, tool: string, args: Record<string, unknown>, caller?: Record<string, unknown>): Promise<string> {
  return workspaceOp(scope, { op: 'run', tool, args, recipient: 'Room', ...(caller ? { caller } : {}) }) as unknown as Promise<string>
}

const projectToolNames = (view: { tools: Array<{ name: string }> }) =>
  view.tools.map((t) => t.name).filter((name) => name.startsWith('project_'))

describe('which bots may use a project', () => {
  beforeEach(async () => {
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    base = await realpath(await mkdtemp(join(tmpdir(), 'project-bots-')))
    mocks.userDataDir = base
    folder = join(base, 'home', 'site')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'plan.md'), 'the plan')
    store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
    setProjectStoreForTests(store)
    registerWorkspaceIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopWorkspaces()
    setProjectStoreForTests(undefined)
    await rm(base, { recursive: true, force: true })
  })

  async function sharedProject() {
    const project = store.create('Site')
    await store.addSource(project.id, folder, 'folder')
    store.attach({ kind: 'room', id: 'room_a' }, project.id)
    store.attach({ kind: 'chat', botId: 'bot_ok' }, project.id)
    store.attach({ kind: 'chat', botId: 'bot_no' }, project.id)
    return project
  }

  it('lets every bot use a project until the owner picks bots, and survives a reload', async () => {
    const project = await sharedProject()
    expect(await store.brief({ kind: 'chat', botId: 'bot_no' }, 'tools')).not.toBeNull()
    expect(await run('bot_no:acc', 'project_read', { path: 'site/plan.md' })).toBe('the plan')

    await handleProjectsRequest({ op: 'setBots', id: project.id, botIds: ['bot_ok', 'bot_ok', 7 as unknown as string] }, null)
    expect(store.snapshot().projects[0]!.allowedBotIds).toEqual(['bot_ok'])
    const reloaded = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
    expect(reloaded.snapshot().projects[0]!.allowedBotIds).toEqual(['bot_ok'])

    await handleProjectsRequest({ op: 'setBots', id: project.id, botIds: null }, null)
    expect(store.snapshot().projects[0]!.allowedBotIds).toBeUndefined()
  })

  it('gives a disallowed bot no brief in a 1:1 chat or a room', async () => {
    const project = await sharedProject()
    store.setBots(project.id, ['bot_ok'])
    expect((await store.brief({ kind: 'chat', botId: 'bot_ok' }, 'tools'))?.projectId).toBe(project.id)
    expect(await store.brief({ kind: 'chat', botId: 'bot_no' }, 'tools')).toBeNull()
    expect(await handleProjectsRequest({ op: 'brief', target: { kind: 'room', id: 'room_a' }, access: 'tools', botId: 'bot_ok' }, null))
      .toMatchObject({ projectId: project.id })
    expect(await handleProjectsRequest({ op: 'brief', target: { kind: 'room', id: 'room_a' }, access: 'tools', botId: 'bot_no' }, null))
      .toBeNull()
    // A room turn that does not say which bot it is for fails closed once a list exists.
    expect(await store.brief({ kind: 'room', id: 'room_a' }, 'tools')).toBeNull()
  })

  it('gives a disallowed bot no project tools, listed or run', async () => {
    const project = await sharedProject()
    store.setBots(project.id, ['bot_ok'])
    expect(projectToolNames(await workspaceOp('bot_ok:acc', { op: 'status' }))).toContain('project_read')
    expect(projectToolNames(await workspaceOp('bot_no:acc', { op: 'status' }))).toEqual([])
    expect(projectToolNames(await workspaceOp('room_a', { op: 'status', botId: 'bot_ok' }))).toContain('project_read')
    expect(projectToolNames(await workspaceOp('room_a', { op: 'status', botId: 'bot_no' }))).toEqual([])

    expect(await run('bot_ok:acc', 'project_read', { path: 'site/plan.md' })).toBe('the plan')
    await expect(run('bot_no:acc', 'project_read', { path: 'site/plan.md' })).rejects.toThrow('No project')
    // A 1:1 scope names its own bot; a caller cannot borrow another bot's permission.
    await expect(run('bot_no:acc', 'project_read', { path: 'site/plan.md' }, { botId: 'bot_ok' })).rejects.toThrow('No project')
    expect(await run('room_a', 'project_read', { path: 'site/plan.md' }, { botId: 'bot_ok' })).toBe('the plan')
    await expect(run('room_a', 'project_read', { path: 'site/plan.md' }, { botId: 'bot_no' })).rejects.toThrow('No project')
    await expect(run('room_a', 'project_read', { path: 'site/plan.md' })).rejects.toThrow('No project')
    await expect(run('room_a', 'project_write', { path: 'site/plan.md', text: 'x' }, { botId: 'bot_no' })).rejects.toThrow('No project')
    expect(mocks.confirm).not.toHaveBeenCalled()
  })
})
