import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isSensitiveProjectPath, projectFile, projectIndex, type ProjectRootSource } from '../mcp/workspaceFiles'
import { ProjectStore } from './projectStore'

/**
 * Local file boundary for project tools and owner reads. Every case here is
 * something a bot (through project_* tools) or the renderer (through the
 * projects IPC) could try; none of them may reach a path outside the added
 * folders and files, or a secret file inside them.
 */

let base: string
let home: string
let docs: string
let outside: string
let store: ProjectStore

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'project-boundary-')))
  home = join(base, 'home')
  docs = join(home, 'work', 'docs')
  outside = join(base, 'elsewhere')
  await mkdir(join(docs, '.ssh'), { recursive: true })
  await writeFile(join(docs, 'readme.md'), 'README')
  await writeFile(join(docs, '.ssh', 'id_rsa'), 'PRIVATE-KEY')
  await writeFile(join(docs, '.ssh', 'authorized_keys'), 'ORIGINAL-KEYS')
  await writeFile(join(docs, 'secrets.json'), '{"token":"ORIGINAL"}')
  await mkdir(join(outside, 'docs'), { recursive: true })
  await writeFile(join(outside, 'docs', 'readme.md'), 'OUTSIDE-README')
  await writeFile(join(outside, 'docs', 'outside-only.md'), 'OUTSIDE-ONLY')
  store = new ProjectStore(join(base, 'projects.json'), home)
})
afterEach(() => rm(base, { recursive: true, force: true }))

async function sourcesWithDocs(): Promise<ProjectRootSource[]> {
  const project = store.create('Boundary')
  await store.addSource(project.id, docs, 'folder')
  return store.snapshot().projects[0]!.sources
}

async function expectAllRefused(sources: readonly ProjectRootSource[], path: string) {
  await expect(projectFile(sources, 'read', { path }), `read ${path}`).rejects.toThrow()
  await expect(projectFile(sources, 'list', { path }), `list ${path}`).rejects.toThrow()
  await expect(projectFile(sources, 'search', { path, query: '' }), `search ${path}`).rejects.toThrow()
  await expect(projectFile(sources, 'write', { path: `${path}/new.md`, text: 'x' }), `write ${path}`).rejects.toThrow()
}

describe('project folder swapped after it was added', () => {
  it('refuses a project folder that was replaced by a symlink to somewhere else', async () => {
    const sources = await sourcesWithDocs()
    await rename(docs, join(home, 'work', 'docs-moved'))
    await symlink(join(outside, 'docs'), docs, 'dir')
    await expectAllRefused(sources, 'docs')
    await expect(projectFile(sources, 'read', { path: 'docs/readme.md' })).rejects.toThrow()
    await expect(projectFile(sources, 'write', { path: 'docs/readme.md', text: 'x' })).rejects.toThrow()
    expect(await projectFile(sources, 'search', { path: '.', query: 'outside' })).not.toContain('outside-only')
    expect((await projectIndex(sources)).map((entry) => entry.path)).not.toContain('docs/outside-only.md')
    expect(await readFile(join(outside, 'docs', 'readme.md'), 'utf8')).toBe('OUTSIDE-README')
  })

  it('refuses a project folder whose parent was replaced by a symlink', async () => {
    const sources = await sourcesWithDocs()
    await rename(join(home, 'work'), join(home, 'work-moved'))
    await symlink(outside, join(home, 'work'), 'dir')
    await expectAllRefused(sources, 'docs')
    await expect(projectFile(sources, 'read', { path: 'docs/outside-only.md' })).rejects.toThrow()
    expect(await readFile(join(outside, 'docs', 'readme.md'), 'utf8')).toBe('OUTSIDE-README')
  })

  it('refuses owner reads and PeerSync sharing through a swapped folder', async () => {
    await sourcesWithDocs()
    const id = store.snapshot().projects[0]!.id
    await rename(docs, join(home, 'work', 'docs-moved'))
    await symlink(join(outside, 'docs'), docs, 'dir')
    await expect(store.readFile(id, 'docs/outside-only.md')).rejects.toThrow()
    await expect(store.files(id, 'docs')).rejects.toThrow()
    await expect(store.sharePeer(id, ['docs/outside-only.md'])).rejects.toThrow()
  })
})

describe('secret files reached under another name', () => {
  it('refuses case-folded and Unicode-folded names on every tool', async () => {
    const sources = await sourcesWithDocs()
    // U+017F (long s) folds to "s" on case-insensitive file systems such as APFS.
    for (const path of ['docs/.SSH/id_rsa', 'docs/.\u017Fsh/id_rsa', 'docs/.ssh/ID_RSA', 'docs/SECRETS.JSON', 'docs/\u017Fecrets.json']) {
      await expect(projectFile(sources, 'read', { path }), `read ${path}`).rejects.toThrow()
    }
    for (const path of ['docs/.\u017Fsh/authorized_keys', 'docs/.SSH/authorized_keys', 'docs/\u017Fecrets.json']) {
      await expect(projectFile(sources, 'write', { path, text: 'ATTACKER' }), `write ${path}`).rejects.toThrow()
      await expect(projectFile(sources, 'patch', { path, before: 'ORIGINAL', after: 'ATTACKER' }), `patch ${path}`).rejects.toThrow()
    }
    expect(await readFile(join(docs, '.ssh', 'authorized_keys'), 'utf8')).toBe('ORIGINAL-KEYS')
    expect(await readFile(join(docs, 'secrets.json'), 'utf8')).toBe('{"token":"ORIGINAL"}')
    for (const path of ['.\u017Fsh/config', '\u017Fecrets.json', 'wa\u217Clet.dat', '\uFF0Eenv']) {
      expect(isSensitiveProjectPath(path), path).toBe(true)
    }
  })

  it('refuses edits through a symlinked folder that points at a secret folder inside the project', async () => {
    await symlink(join(docs, '.ssh'), join(docs, 'keys'), 'dir')
    const sources = await sourcesWithDocs()
    await expect(projectFile(sources, 'read', { path: 'docs/keys/id_rsa' })).rejects.toThrow()
    await expect(projectFile(sources, 'write', { path: 'docs/keys/authorized_keys', text: 'ATTACKER' })).rejects.toThrow()
    await expect(projectFile(sources, 'write', { path: 'docs/keys/new_key', text: 'ATTACKER' })).rejects.toThrow()
    await expect(projectFile(sources, 'patch', { path: 'docs/keys/authorized_keys', before: 'ORIGINAL', after: 'X' })).rejects.toThrow()
    expect(await projectFile(sources, 'list', { path: 'docs/keys' }).catch(() => '')).not.toMatch(/id_rsa|authorized_keys/)
    expect(await readFile(join(docs, '.ssh', 'authorized_keys'), 'utf8')).toBe('ORIGINAL-KEYS')
  })
})

describe('paths a bot or the renderer may send', () => {
  it('refuses .., absolute, home-relative, backslash, and drive paths', async () => {
    const sources = await sourcesWithDocs()
    for (const path of [
      '../elsewhere/docs/readme.md', 'docs/../../../elsewhere/docs/readme.md', 'docs\\..\\..\\..\\elsewhere\\docs\\readme.md',
      join(outside, 'docs', 'readme.md'), '~/work/docs/readme.md', 'C:\\Windows\\win.ini', '\\\\server\\share\\x', 'docs/\0/readme.md'
    ]) {
      await expect(projectFile(sources, 'read', { path }), path).rejects.toThrow()
      await expect(projectFile(sources, 'write', { path, text: 'x' }), path).rejects.toThrow()
    }
  })

  it('never walks into symlinked folders when listing or searching', async () => {
    await symlink(outside, join(docs, 'up'), 'dir')
    const sources = await sourcesWithDocs()
    const search = await projectFile(sources, 'search', { path: 'docs', query: 'outside' })
    expect(search).not.toContain('outside-only')
    const all = await projectFile(sources, 'search', { path: '.', query: '' })
    expect(all).not.toContain('outside-only')
    await expect(projectFile(sources, 'list', { path: 'docs/up' })).rejects.toThrow()
    await expect(projectFile(sources, 'search', { path: 'docs/up', query: '' })).rejects.toThrow()
  })
})
