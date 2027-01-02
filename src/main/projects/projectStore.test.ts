import { mkdir, mkdtemp, readdir, readFile, rename, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PROJECT_BRIEF_CLOSE, PROJECT_BRIEF_OPEN, stripProjectBrief } from '@shared/projects'
import { assertAddableProjectSource, isSensitiveProjectPath, projectFile } from '../mcp/workspaceFiles'
import { JsonStoreReadError } from '../jsonFile'
import { ProjectStore } from './projectStore'

let base: string
let home: string
let docs: string
let notes: string
let store: ProjectStore

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-store-')))
  home = join(base, 'home')
  docs = join(home, 'work', 'docs')
  await mkdir(join(docs, 'guides'), { recursive: true })
  await writeFile(join(docs, 'readme.md'), 'PROJECT-README-CONTENT')
  await writeFile(join(docs, 'guides', 'setup.md'), 'setup steps')
  await writeFile(join(docs, '.env'), 'API_KEY=very-secret')
  await writeFile(join(docs, 'wallet.dat'), 'wallet-bytes')
  await writeFile(join(docs, 'seed-phrase.txt'), 'abandon abandon')
  await writeFile(join(docs, 'id_ed25519'), 'PRIVATE KEY')
  await writeFile(join(docs, '.env.example'), 'API_KEY=changeme')
  notes = join(home, 'notes.txt')
  await writeFile(notes, 'loose notes')
  await writeFile(join(home, 'outside.txt'), 'OUTSIDE-CONTENT')
  store = new ProjectStore(join(base, 'projects.json'), home)
})
afterEach(() => rm(base, { recursive: true, force: true }))

async function projectWithDocs() {
  const project = store.create('Launch site')
  store.update(project.id, { instructions: 'Keep copy short.', latestResults: 'Landing page drafted.' })
  await store.addSource(project.id, docs, 'folder')
  await store.addSource(project.id, notes, 'file')
  return store.snapshot().projects.find((p) => p.id === project.id)!
}

describe('project brief', () => {
  it('reaches rooms and 1:1 chats the project is attached to', async () => {
    const project = await projectWithDocs()
    store.attach({ kind: 'room', id: 'room_a' }, project.id)
    store.attach({ kind: 'room', id: 'room_b' }, project.id)
    store.attach({ kind: 'chat', botId: 'bot_1' }, project.id)

    for (const target of [{ kind: 'room', id: 'room_a' }, { kind: 'room', id: 'room_b' }, { kind: 'chat', botId: 'bot_1' }] as const) {
      const brief = await store.brief(target, 'tools')
      expect(brief?.projectId).toBe(project.id)
      expect(brief?.viaDefault).toBe(false)
      expect(brief?.text.startsWith(PROJECT_BRIEF_OPEN)).toBe(true)
      expect(brief?.text).toContain('Project: Launch site')
      expect(brief?.text).toContain('Instructions: Keep copy short.')
      expect(brief?.text).toContain('Latest results: Landing page drafted.')
      expect(brief?.text).toContain('- docs/')
      expect(brief?.text).toContain('- docs/readme.md')
      expect(brief?.text).toContain('- notes.txt')
      expect(brief?.text).toContain('project_read')
    }
    expect(await store.brief({ kind: 'chat', botId: 'bot_other' }, 'tools')).toBeNull()
  })

  it('never pastes file contents and hides secret files from the index', async () => {
    const project = await projectWithDocs()
    store.attach({ kind: 'chat', botId: 'bot_1' }, project.id)
    const text = (await store.brief({ kind: 'chat', botId: 'bot_1' }, 'manual'))!.text
    expect(text).not.toContain('PROJECT-README-CONTENT')
    expect(text).not.toContain('loose notes')
    const lines = text.split('\n')
    for (const secret of ['.env', 'wallet.dat', 'seed-phrase.txt', 'id_ed25519']) expect(lines).not.toContain(`- docs/${secret}`)
    expect(text).toContain('docs/.env.example')
    expect(text).toContain('Ask the owner to attach a file')
    expect(text.length).toBeLessThan(3000)
  })

  it('applies the app default to the owner’s chats unless a chat opts out or mirrors to others', async () => {
    const project = await projectWithDocs()
    store.setDefault(project.id)
    expect((await store.brief({ kind: 'chat', botId: 'bot_x' }, 'manual'))?.viaDefault).toBe(true)
    expect((await store.brief({ kind: 'room', id: 'room_x' }, 'tools'))?.viaDefault).toBe(true)
    store.attach({ kind: 'chat', botId: 'bot_x' }, '')
    expect(await store.brief({ kind: 'chat', botId: 'bot_x' }, 'manual')).toBeNull()
    expect(await store.brief({ kind: 'room', id: 'room_slack', external: true }, 'tools')).toBeNull()
    store.attach({ kind: 'room', id: 'room_slack' }, project.id)
    expect(await store.brief({ kind: 'room', id: 'room_slack', external: true }, 'tools')).not.toBeNull()
  })

  it('maps hub scopes to the same project', async () => {
    const project = await projectWithDocs()
    store.attach({ kind: 'chat', botId: 'bot_1' }, project.id)
    store.attach({ kind: 'room', id: 'room_a' }, project.id)
    expect(store.forScope('bot_1:acct_1')?.id).toBe(project.id)
    expect(store.forScope('room_a')?.id).toBe(project.id)
    expect(store.forScope('__global__')).toBeUndefined()
    expect(store.forScope('room_b')).toBeUndefined()
  })

  it('survives a reload and strips an echoed brief', async () => {
    const project = await projectWithDocs()
    store.attach({ kind: 'room', id: 'room_a' }, project.id)
    const reloaded = new ProjectStore(join(base, 'projects.json'), home)
    expect(reloaded.forScope('room_a')?.name).toBe('Launch site')
    const raw = await readFile(join(base, 'projects.json'), 'utf8')
    expect(raw).not.toContain('PROJECT-README-CONTENT')
    const text = (await reloaded.brief({ kind: 'room', id: 'room_a' }, 'tools'))!.text
    expect(stripProjectBrief(`${text}\n\nhello`)).toBe('hello')
    expect(text.endsWith(PROJECT_BRIEF_CLOSE)).toBe(true)
  })

  it('renames projects', async () => {
    const project = store.create('  First   name ')
    expect(project.name).toBe('First name')
    store.update(project.id, { name: 'Second' })
    expect(store.snapshot().projects[0]!.name).toBe('Second')
    expect(() => store.update(project.id, { name: '   ' })).toThrow()
  })
})

describe('project file boundaries', () => {
  it('reads only inside the added folders and files', async () => {
    const { sources } = await projectWithDocs()
    expect(await projectFile(sources, 'read', { path: 'docs/readme.md' })).toBe('PROJECT-README-CONTENT')
    expect(await projectFile(sources, 'read', { path: 'notes.txt' })).toBe('loose notes')
    expect(await projectFile(sources, 'list', { path: '.' })).toBe('docs/\nnotes.txt')
    for (const path of [join(home, 'outside.txt'), '/etc/hosts', '~/outside.txt', 'outside.txt', 'work/docs/readme.md', 'notes.txt/x']) {
      await expect(projectFile(sources, 'read', { path })).rejects.toThrow()
    }
  })

  it('refuses .. and symlink escapes', async () => {
    await symlink(home, join(docs, 'up'), 'dir')
    await symlink(join(home, 'outside.txt'), join(docs, 'link.txt'))
    const { sources } = await projectWithDocs()
    for (const path of ['docs/../outside.txt', 'docs/../../outside.txt', 'docs/guides/../../notes.txt', '../outside.txt',
      'docs/up/outside.txt', 'docs/link.txt', 'docs/up']) {
      await expect(projectFile(sources, 'read', { path }), path).rejects.toThrow()
      await expect(projectFile(sources, 'write', { path, text: 'x' }), path).rejects.toThrow()
    }
    await expect(projectFile(sources, 'list', { path: 'docs/up' })).rejects.toThrow()
    expect(await readFile(join(home, 'outside.txt'), 'utf8')).toBe('OUTSIDE-CONTENT')
  })

  it('refuses a file source that was swapped for a symlink', async () => {
    const { sources } = await projectWithDocs()
    await rm(notes)
    await symlink(join(home, 'outside.txt'), notes)
    await expect(projectFile(sources, 'read', { path: 'notes.txt' })).rejects.toThrow()
  })

  it('refuses secret files by default', async () => {
    const { sources } = await projectWithDocs()
    await symlink(join(docs, '.env'), join(docs, 'harmless.txt'))
    for (const path of ['docs/.env', 'docs/wallet.dat', 'docs/seed-phrase.txt', 'docs/id_ed25519', 'docs/harmless.txt']) {
      await expect(projectFile(sources, 'read', { path }), path).rejects.toThrow()
    }
    await expect(projectFile(sources, 'write', { path: 'docs/.env', text: 'x' })).rejects.toThrow()
    const listing = await projectFile(sources, 'list', { path: 'docs' })
    expect(listing).not.toMatch(/\.env$|wallet\.dat|seed-phrase|id_ed25519/m)
    expect(listing).toContain('docs/.env.example')
    const search = await projectFile(sources, 'search', { path: '.', query: 'e' })
    expect(search).not.toMatch(/docs\/\.env$|wallet\.dat|seed-phrase/m)
    for (const name of ['keystore/UTC--2024-01-01--abc', 'my.wallet', 'backup-mnemonic.txt', 'client_secret_123.json',
      'prod.env', 'deploy.pem', '.ssh/config', 'secrets.toml']) {
      expect(isSensitiveProjectPath(name), name).toBe(true)
    }
    for (const name of ['seeds.ts', 'README.md', '.env.example', 'wallet-ui/App.tsx', 'docs/recovery-plan.md']) {
      expect(isSensitiveProjectPath(name), name).toBe(false)
    }
  })

  it('refuses to add secret locations, the home folder, or the disk root', async () => {
    const project = store.create('P')
    await mkdir(join(home, '.ssh'))
    await expect(store.addSource(project.id, join(home, '.ssh'), 'folder')).rejects.toThrow()
    await expect(store.addSource(project.id, join(docs, '.env'), 'file')).rejects.toThrow()
    await expect(store.addSource(project.id, join(docs, 'wallet.dat'), 'file')).rejects.toThrow()
    await expect(store.addSource(project.id, home, 'folder')).rejects.toThrow()
    await expect(store.addSource(project.id, '/', 'folder')).rejects.toThrow()
    await expect(store.addSource(project.id, docs, 'file')).rejects.toThrow()
    expect(store.snapshot().projects[0]!.sources).toEqual([])
  })

  it('writes through the same boundary checks', async () => {
    const { sources } = await projectWithDocs()
    expect(await projectFile(sources, 'write', { path: 'docs/out.md', text: 'new' })).toBe('Saved docs/out.md')
    expect(await readFile(join(docs, 'out.md'), 'utf8')).toBe('new')
    expect(await projectFile(sources, 'patch', { path: 'notes.txt', before: 'loose', after: 'tidy' })).toBe('Saved notes.txt')
    expect(await readFile(notes, 'utf8')).toBe('tidy notes')
  })
})

describe('PeerSync isolation', () => {
  it('never attaches or defaults a project to a PeerSync room', async () => {
    const project = await projectWithDocs()
    store.setDefault(project.id)
    expect(() => store.attach({ kind: 'peer', roomId: 'peer_room' }, project.id)).toThrow()
    expect(store.resolve({ kind: 'peer', roomId: 'peer_room' })).toBeUndefined()
    expect(await store.brief({ kind: 'peer', roomId: 'peer_room' }, 'tools')).toBeNull()
    expect(Object.keys(store.snapshot().attachments)).toEqual([])
  })

  it('shares only the files the owner chose, and nothing else from the project', async () => {
    const project = await projectWithDocs()
    const shared = await store.sharePeer(project.id, ['docs/guides/setup.md'])
    expect(shared).toBe('[docs/guides/setup.md]\nsetup steps')
    expect(shared).not.toContain('Keep copy short')
    expect(shared).not.toContain('Launch site')
    expect(shared).not.toContain('PROJECT-README-CONTENT')
    await expect(store.sharePeer(project.id, [])).rejects.toThrow()
    await expect(store.sharePeer(project.id, ['docs/.env'])).rejects.toThrow()
    await expect(store.sharePeer(project.id, ['docs/../outside.txt'])).rejects.toThrow()
  })
})

describe('project registry recovery', () => {
  it('blocks mutations after a read failure and retries when the file becomes readable', async () => {
    const file = join(base, 'projects.json')
    const saved = join(base, 'saved')
    store.create('Original')
    const retry = new ProjectStore(file, home)
    await rename(file, saved)
    await mkdir(file)
    expect(() => retry.snapshot()).toThrow(JsonStoreReadError)
    expect(() => retry.create('Blocked')).toThrow(JsonStoreReadError)
    await rm(file, { recursive: true })
    await rename(saved, file)
    retry.create('New')
    expect(new ProjectStore(file, home).snapshot().projects.map(p => p.name)).toEqual(['Original', 'New'])
  })

  it('keeps malformed JSON for recovery before writing a new registry', async () => {
    await writeFile(join(base, 'projects.json'), '{broken')
    store.create('New')
    const backup = (await readdir(base)).find(name => name.startsWith('projects.json.corrupt-'))
    expect(await readFile(join(base, backup!), 'utf8')).toBe('{broken')
  })

  it('blocks replacement if the backup cannot be created', async () => {
    // Adding the recovery suffix exceeds the filesystem component length limit.
    const file = join(base, 'x'.repeat(250))
    await writeFile(file, '{broken')
    const registry = new ProjectStore(file, home)
    expect(() => registry.create('Blocked')).toThrow(JsonStoreReadError)
    expect(await readFile(file, 'utf8')).toBe('{broken')
  })

  it('refuses a symlinked registry without reading or replacing it', async () => {
    const file = join(base, 'projects.json')
    await symlink(notes, file)
    expect(() => store.create('Blocked')).toThrow(JsonStoreReadError)
    expect(await realpath(file)).toBe(notes)
    expect(await readFile(notes, 'utf8')).toBe('loose notes')
  })
})

it.skipIf(process.platform === 'win32')('rejects broad directories and aliases while allowing specific subfolders', async () => {
  const alias = join(home, 'temp-link')
  await symlink('/tmp', alias, 'dir')
  const paths = ['/tmp', '/etc', alias]
  if (process.platform === 'darwin') paths.push('/Users', '/private/tmp', '/private/etc')
  for (const path of paths) {
    await expect(assertAddableProjectSource(path, 'folder', home)).rejects.toThrow('smaller folder')
  }
  await expect(assertAddableProjectSource(docs, 'folder', home)).resolves.toBe(docs)
})
