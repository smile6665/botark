import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  app: { getPath: () => tmpdir() }
}))

import { handleProjectsRequest, setProjectStoreForTests } from './projectIpc'
import { ProjectStore } from './projectStore'

let base: string
let store: ProjectStore

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-peer-')))
  const folder = join(base, 'home', 'site')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'shared.md'), 'SHARED-CONTENT')
  await writeFile(join(folder, 'private.md'), 'PRIVATE-CONTENT')
  store = new ProjectStore(join(base, 'projects.json'), join(base, 'home'))
  setProjectStoreForTests(store)
  const project = store.create('Secret launch')
  store.update(project.id, { instructions: 'INTERNAL-INSTRUCTIONS', latestResults: 'INTERNAL-NOTE' })
  await store.addSource(project.id, folder, 'folder')
  store.attach({ kind: 'room', id: 'room_a' }, project.id)
  store.setDefault(project.id)
  store.collect({ target: { kind: 'room', id: 'room_a' }, botId: 'bot_m', sourceName: 'Room', text: 'INTERNAL-RESULT' })
})
afterEach(async () => {
  setProjectStoreForTests(undefined)
  await rm(base, { recursive: true, force: true })
})

describe('PeerSync stays isolated from projects', () => {
  it('gives a PeerSync room no brief, no collected results, and no way to attach', async () => {
    const id = store.snapshot().projects[0]!.id
    expect(await handleProjectsRequest({ op: 'brief', target: { kind: 'peer', roomId: 'peer_1' }, access: 'tools', botId: 'bot_m' }, null))
      .toBeNull()
    await expect(handleProjectsRequest({ op: 'attach', target: { kind: 'peer', roomId: 'peer_1' }, projectId: id }, null)).rejects.toThrow()
    expect(await handleProjectsRequest({
      op: 'collect', target: { kind: 'peer', roomId: 'peer_1' }, botId: 'bot_m', sourceName: 'Peer', text: 'FROM-PEER'
    }, null)).toBe(false)
    expect(JSON.stringify(store.snapshot())).not.toContain('FROM-PEER')
    // An unknown target kind is treated as a peer.
    expect(await handleProjectsRequest({ op: 'brief', target: { kind: 'other' } as never, access: 'tools' }, null)).toBeNull()
  })

  it('shares only the chosen files: no name, instructions, notes, index, or collected results', async () => {
    const id = store.snapshot().projects[0]!.id
    const text = await handleProjectsRequest({ op: 'sharePeer', id, paths: ['site/shared.md'] }, null) as string
    expect(text).toBe('[site/shared.md]\nSHARED-CONTENT')
    for (const leak of ['PRIVATE-CONTENT', 'Secret launch', 'INTERNAL-INSTRUCTIONS', 'INTERNAL-NOTE', 'INTERNAL-RESULT', 'private.md']) {
      expect(text).not.toContain(leak)
    }
  })
})
