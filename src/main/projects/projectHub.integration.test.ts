import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
import { setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const sender = { mainFrame: {} }
const win = { webContents: sender }
let base: string
let folder: string
let store: ProjectStore

function workspaceOp(scope: string, request: Record<string, unknown>): Promise<{ tools: Array<{ name: string }> } & Record<string, unknown>> {
  const handler = mocks.handle.mock.calls.find((call) => call[0] === 'botark:workspace')![1]
  return handler({ sender, senderFrame: sender.mainFrame }, scope, request)
}

function run(scope: string, tool: string, args: Record<string, unknown>, caller?: Record<string, unknown>): Promise<string> {
  return workspaceOp(scope, { op: 'run', tool, args, recipient: 'Room', ...(caller ? { caller } : {}) }) as unknown as Promise<string>
}

describe('project tools in the workspace hub', () => {
  beforeEach(async () => {
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    base = await realpath(await mkdtemp(join(tmpdir(), 'project-hub-')))
    mocks.userDataDir = base
    folder = join(base, 'home', 'site')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'plan.md'), 'the plan')
    await writeFile(join(folder, '.env'), 'TOKEN=secret')
    store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
    setProjectStoreForTests(store)
    registerWorkspaceIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopWorkspaces()
    setProjectStoreForTests(undefined)
    await rm(base, { recursive: true, force: true })
  })

  async function attachedProject(target: { kind: 'room'; id: string } | { kind: 'chat'; botId: string }) {
    const project = store.create('Site')
    await store.addSource(project.id, folder, 'folder')
    store.attach(target, project.id)
    return project
  }

  it('advertises project tools only where a project is attached', async () => {
    await attachedProject({ kind: 'room', id: 'room_a' })
    const room = await workspaceOp('room_a', { op: 'status' })
    expect(room.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['project_list', 'project_read', 'project_write']))
    expect(room.tools.map((t) => t.name)).not.toContain('read')
    const other = await workspaceOp('room_b', { op: 'status' })
    expect(other.tools.some((t) => t.name.startsWith('project_'))).toBe(false)
    const global = await workspaceOp('__global__', { op: 'status' })
    expect(global.tools.some((t) => t.name.startsWith('project_'))).toBe(false)
    await expect(run('room_b', 'project_read', { path: 'site/plan.md' })).rejects.toThrow('No project')
  })

  it('lets attached rooms and 1:1 chats read project files, refusing secrets', async () => {
    await attachedProject({ kind: 'room', id: 'room_a' })
    store.attach({ kind: 'chat', botId: 'bot_1' }, store.snapshot().projects[0]!.id)
    expect(await run('room_a', 'project_read', { path: 'site/plan.md' })).toBe('the plan')
    expect(await run('bot_1:acct_1', 'project_read', { path: 'site/plan.md' })).toBe('the plan')
    expect(mocks.confirm).not.toHaveBeenCalled()
    await expect(run('room_a', 'project_read', { path: 'site/.env' })).rejects.toThrow('protected')
    await expect(run('room_a', 'project_read', { path: 'site/../projects.json' })).rejects.toThrow()
  })

  it('keeps the approval card for writes', async () => {
    await attachedProject({ kind: 'room', id: 'room_a' })
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(run('room_a', 'project_write', { path: 'site/plan.md', text: 'changed' })).rejects.toThrow()
    expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe('the plan')
    mocks.confirm.mockResolvedValueOnce({ response: 1 })
    expect(await run('room_a', 'project_write', { path: 'site/plan.md', text: 'changed' })).toBe('Saved site/plan.md')
    expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe('changed')
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    const buttons = mocks.confirm.mock.calls[0]![1].buttons as string[]
    expect(buttons).toHaveLength(2)
  })

  it('asks before reads in rooms mirrored to other people, and never uses the default there', async () => {
    const project = await attachedProject({ kind: 'room', id: 'room_slack' })
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(run('room_slack', 'project_read', { path: 'site/plan.md' }, { external: true })).rejects.toThrow()
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    store.setDefault(project.id)
    await expect(run('room_other', 'project_read', { path: 'site/plan.md' }, { external: true })).rejects.toThrow('No project')
    expect(await run('room_other', 'project_read', { path: 'site/plan.md' })).toBe('the plan')
  })
})
