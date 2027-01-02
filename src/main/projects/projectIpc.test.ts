import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { PROJECTS_CHANNEL } from '@shared/projects'

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  showOpenDialog: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  app: { getPath: () => base }
}))

import { getProjectStore, registerProjectsIpc, setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

const mainFrame = { name: 'main' }
const sender = { mainFrame }
let destroyed = false
const win = { webContents: sender, isDestroyed: () => destroyed }
let base: string
let folder: string
let store: ProjectStore

function handler(): (event: unknown, request: unknown) => Promise<unknown> {
  const call = mocks.handle.mock.calls.find((c) => c[0] === PROJECTS_CHANNEL)
  if (!call) throw new Error('projects IPC not registered')
  return call[1]
}

beforeEach(async () => {
  mocks.handle.mockReset()
  mocks.showOpenDialog.mockReset()
  destroyed = false
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-ipc-')))
  folder = join(base, 'home', 'site')
  await mkdir(folder, { recursive: true })
  store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
  setProjectStoreForTests(store)
  registerProjectsIpc(() => win as unknown as BrowserWindow)
})
afterEach(async () => {
  setProjectStoreForTests(undefined)
  await rm(base, { recursive: true, force: true })
})

describe('projects IPC', () => {
  it('purges the registry and backups, invalidates pending writes and preserves sources', async () => {
    const project = store.create('Old')
    await store.addSource(project.id, folder, 'folder')
    store.setDefault(project.id)
    const source = join(folder, 'notes.txt')
    await writeFile(source, 'keep')
    for (const suffix of ['1', '2']) await writeFile(join(base, 'projects.json.corrupt-' + suffix), 'old')
    const pending = store.addSource(project.id, source, 'file')
    await handler()({ sender, senderFrame: mainFrame }, { op: 'purge' })
    await expect(pending).rejects.toThrow('reset')
    expect(() => store.create('Stale')).toThrow('reset')
    expect(getProjectStore()).not.toBe(store)
    expect(getProjectStore().snapshot()).toEqual({ projects: [], attachments: {} })
    expect(await readdir(base)).toEqual(['home'])
    expect(await readFile(source, 'utf8')).toBe('keep')
  })

  it('applies the requested room allowance without clipping the closing delimiter', async () => {
    const project = store.create('Launch')
    store.update(project.id, { instructions: 'long '.repeat(500) })
    store.setDefault(project.id)
    const brief = await handler()({ sender, senderFrame: mainFrame }, {
      op: 'brief', target: { kind: 'room', id: 'room_compact' }, access: 'tools', maxChars: 300
    }) as { text: string }
    expect(brief.text.length).toBeLessThanOrEqual(300)
    expect(brief.text).toContain('Instructions:')
    expect(brief.text.endsWith('</botark-project>')).toBe(true)
  })

  it('copies an explicit room project or opt-out and leaves default followers unattached', async () => {
    const project = store.create('Explicit')
    store.setDefault(store.create('Default').id)
    for (const [i, choice] of [project.id, '', null].entries()) {
      store.attach({ kind: 'room', id: 'room_parent' }, choice)
      const roomId = 'room_child_' + i
      await handler()({ sender, senderFrame: mainFrame }, { op: 'branchRoom', parentId: 'room_parent', roomId })
      const saved = new ProjectStore(join(base, 'projects.json'), join(base, 'home')).snapshot()
      expect(saved.attachments['room:' + roomId]).toBe(choice ?? undefined)
    }
  })

  it('only answers the main window’s main frame', async () => {
    const list = { op: 'list' }
    await expect(handler()({ sender, senderFrame: mainFrame }, list)).resolves.toEqual(store.snapshot())
    for (const event of [
      { sender, senderFrame: { name: 'subframe' } },
      { sender, senderFrame: null },
      { sender },
      { sender: { mainFrame }, senderFrame: mainFrame },
      { sender: { mainFrame: {} }, senderFrame: {} }
    ]) {
      await expect(handler()(event, list)).rejects.toThrow('Desktop window required')
    }
    destroyed = true
    await expect(handler()({ sender, senderFrame: mainFrame }, list)).rejects.toThrow('Desktop window required')
  })

  it('refuses requests that are not objects', async () => {
    for (const request of [null, undefined, 'list', 42, ['list']]) {
      await expect(handler()({ sender, senderFrame: mainFrame }, request)).rejects.toThrow()
    }
  })

  it('adds a source only from the native dialog, never from a path the renderer sends', async () => {
    const project = store.create('P')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'folder', path: '/etc' })
    expect(store.snapshot().projects[0]!.sources).toEqual([])

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [folder] })
    await handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'folder', path: '/etc' })
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(win, expect.objectContaining({ properties: ['openDirectory'] }))
    expect(store.snapshot().projects[0]!.sources.map((s) => [s.path, s.kind])).toEqual([[folder, 'folder']])
  })

  it('treats an unknown source kind as a file pick', async () => {
    const project = store.create('P')
    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [folder] })
    await expect(handler()({ sender, senderFrame: mainFrame }, { op: 'addSource', id: project.id, kind: 'anything' }))
      .rejects.toThrow('Choose a file')
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(win, expect.objectContaining({ properties: ['openFile'] }))
    expect(store.snapshot().projects[0]!.sources).toEqual([])
  })

  it('cannot set a source path through update', async () => {
    const project = store.create('P')
    await handler()({ sender, senderFrame: mainFrame }, {
      op: 'update', id: project.id, name: 'Q', sources: [{ id: 's', path: '/', kind: 'folder', label: 'root' }]
    })
    expect(store.snapshot().projects[0]).toMatchObject({ name: 'Q', sources: [] })
  })
})
