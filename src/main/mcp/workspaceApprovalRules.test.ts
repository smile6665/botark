import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  WORKSPACE_APPROVAL_AUDIT_FILE,
  WORKSPACE_RULES_FILE,
  WorkspaceApprovalAuditLog,
  WorkspaceApprovalRuleStore,
  isCanonicalWithin,
  isLexicallySafeRulePath,
  normalizeRuleRelativeDir,
  realpathNearestExisting,
  workspaceToolOpGroup
} from './workspaceApprovalRules'

const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir'

let base: string
let ws: string
let outside: string
let rulesPath: string
let auditPath: string
let store: WorkspaceApprovalRuleStore

const SCOPE = 'room_1'

function makeStore(now?: () => number): WorkspaceApprovalRuleStore {
  return new WorkspaceApprovalRuleStore({ filePath: () => rulesPath, ...(now ? { now } : {}) })
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ws-rules-')))
  ws = join(base, 'workspace')
  outside = join(base, 'outside')
  rulesPath = join(base, 'userdata', WORKSPACE_RULES_FILE)
  auditPath = join(base, 'userdata', WORKSPACE_APPROVAL_AUDIT_FILE)
  await mkdir(join(ws, 'docs', 'nested'), { recursive: true })
  await mkdir(join(ws, 'docs-secret'), { recursive: true })
  await mkdir(join(ws, 'results'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(ws, 'docs', 'spec.md'), 'spec')
  await writeFile(join(ws, 'docs', 'nested', 'deep.md'), 'deep')
  await writeFile(join(ws, 'docs-secret', 'hidden.md'), 'hidden')
  await writeFile(join(ws, 'root.md'), 'root')
  await writeFile(join(outside, 'secret.txt'), 'TOP-SECRET')
  store = makeStore()
})

afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
})

describe('workspace approval rule helpers', () => {
  it('classifies only workspace file tools into read vs write groups', () => {
    for (const tool of ['read', 'list', 'search']) expect(workspaceToolOpGroup(tool)).toBe('read')
    for (const tool of ['write', 'patch']) expect(workspaceToolOpGroup(tool)).toBe('write')
    for (const tool of ['delete', 'exec', 'shell', 'project_read', 'project_write', 'credential_list', 'svc__run']) {
      expect(workspaceToolOpGroup(tool)).toBeUndefined()
    }
  })

  it('normalizes rule directories and rejects escapes, absolutes, and NUL bytes', () => {
    expect(normalizeRuleRelativeDir('')).toBe('.')
    expect(normalizeRuleRelativeDir('.')).toBe('.')
    expect(normalizeRuleRelativeDir('./docs/')).toBe('docs')
    expect(normalizeRuleRelativeDir('docs\\nested')).toBe('docs/nested')
    for (const bad of ['../etc', 'docs/../../etc', '/etc', 'C:\\Windows', 'C:relative', '~/.ssh', 'docs\0x']) {
      expect(() => normalizeRuleRelativeDir(bad), bad).toThrow()
    }
  })

  it('rejects lexically unsafe target paths before touching disk', () => {
    expect(isLexicallySafeRulePath('docs/spec.md')).toBe(true)
    expect(isLexicallySafeRulePath('.')).toBe(true)
    for (const bad of ['', 'a\0b', '/etc/passwd', '\\\\server\\share\\x', '//server/share', 'C:\\x', 'c:x', '~/x', '..', '../x', 'docs/../docs-secret/x', 'docs\\..\\other']) {
      expect(isLexicallySafeRulePath(bad), JSON.stringify(bad)).toBe(false)
    }
  })

  it('treats sibling prefix collisions as outside the directory', () => {
    expect(isCanonicalWithin('/ws/docs', '/ws/docs')).toBe(true)
    expect(isCanonicalWithin('/ws/docs', '/ws/docs/a/b.md')).toBe(true)
    expect(isCanonicalWithin('/ws/docs', '/ws/docs-secret')).toBe(false)
    expect(isCanonicalWithin('/ws/docs', '/ws/docs-secret/x.md')).toBe(false)
    expect(isCanonicalWithin('/ws/docs', '/ws')).toBe(false)
  })

  it('resolves the nearest existing ancestor for non-existent write targets', async () => {
    expect(await realpathNearestExisting(join(ws, 'results', 'new.csv'))).toBe(join(ws, 'results', 'new.csv'))
    expect(await realpathNearestExisting(join(ws, 'results', 'a', 'b', 'new.csv'))).toBe(
      join(ws, 'results', 'a', 'b', 'new.csv')
    )
    await symlink(outside, join(ws, 'results', 'escape'), DIR_LINK)
    expect(await realpathNearestExisting(join(ws, 'results', 'escape', 'new.csv'))).toBe(
      join(outside, 'new.csv')
    )
  })

  it('fails closed on dangling file and directory symlinks instead of reconstructing a lexical path', async () => {
    const secrets = join(base, 'secrets')
    await mkdir(secrets, { recursive: true })
    // (a) Dangling file symlink: docs/peek.md -> ../secrets/k.txt (k.txt absent).
    await symlink(join(secrets, 'k.txt'), join(ws, 'docs', 'peek.md'))
    await expect(realpathNearestExisting(join(ws, 'docs', 'peek.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    // (b) Dangling directory symlink: docs/out -> ../secrets/newsub (newsub absent).
    await symlink(join(secrets, 'newsub'), join(ws, 'docs', 'out'), DIR_LINK)
    await expect(realpathNearestExisting(join(ws, 'docs', 'out', 'pwn.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read', 'write'], persistence: 'session' })
    for (const opGroup of ['read', 'write'] as const) {
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/peek.md' })).toBeUndefined()
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/out/pwn.txt' })).toBeUndefined()
    }
    // Once the symlink target exists it resolves outside docs/, so it still never matches.
    await writeFile(join(secrets, 'k.txt'), 'SECRET')
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/peek.md' })).toBeUndefined()
  })
})

describe('WorkspaceApprovalRuleStore matching', () => {
  it('matches the exact folder and nested subfolders, but not siblings, parents, or traversal', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    const match = (rawPath: string) => store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath })

    expect(await match('docs/spec.md')).toBeDefined()
    expect(await match('docs/nested/deep.md')).toBeDefined()
    expect(await match('docs')).toBeDefined()
    expect(await match('./docs/spec.md')).toBeDefined()
    // Backslash is a separator only on Windows; on POSIX it is a literal root-level filename char.
    const backslash = await match('docs\\nested\\deep.md')
    if (process.platform === 'win32') expect(backslash).toBeDefined()
    else expect(backslash).toBeUndefined()

    // Sibling prefix collision, parent listing, root files, traversal, absolute, UNC, NUL.
    expect(await match('docs-secret/hidden.md')).toBeUndefined()
    expect(await match('.')).toBeUndefined()
    expect(await match('root.md')).toBeUndefined()
    expect(await match('docs/../docs-secret/hidden.md')).toBeUndefined()
    expect(await match('docs/../docs/spec.md')).toBeUndefined()
    expect(await match('../outside/secret.txt')).toBeUndefined()
    expect(await match(join(ws, 'docs', 'spec.md'))).toBeUndefined()
    expect(await match('\\\\server\\share\\docs\\spec.md')).toBeUndefined()
    expect(await match('docs/spec.md\0')).toBeUndefined()
  })

  it('blocks file-symlink and directory-symlink escapes while allowing in-folder symlinks', async () => {
    await symlink(join(outside, 'secret.txt'), join(ws, 'docs', 'leak.txt'))
    await symlink(outside, join(ws, 'docs', 'outdir'), DIR_LINK)
    await symlink(join(ws, 'docs', 'nested'), join(ws, 'docs', 'inside-link'), DIR_LINK)
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read', 'write'], persistence: 'session' })

    for (const opGroup of ['read', 'write'] as const) {
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/leak.txt' })).toBeUndefined()
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/outdir/secret.txt' })).toBeUndefined()
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/outdir/new.txt' })).toBeUndefined()
      expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup, rawPath: 'docs/inside-link/deep.md' })).toBeDefined()
    }
  })

  it('refuses a rule folder that was replaced by a symlink after the rule was created', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeDefined()

    await rm(join(ws, 'docs'), { recursive: true, force: true })
    await symlink(join(ws, 'docs-secret'), join(ws, 'docs'), DIR_LINK)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/hidden.md' })).toBeUndefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeUndefined()
  })

  it('handles case-variant paths according to the real on-disk canonical path', async () => {
    const caseInsensitive = await realpath(join(ws, 'DOCS')).then(
      () => true,
      () => false
    )
    if (caseInsensitive) {
      await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'DOCS', ops: ['read'], persistence: 'session' })
      // The stored directory is canonicalized to the on-disk casing.
      expect(store.listForBinding(SCOPE, ws)[0]?.directory).toBe('docs')
    } else {
      // Case-sensitive filesystem: a non-existent case variant is refused at creation (fail closed).
      await expect(
        store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'DOCS', ops: ['read'], persistence: 'session' })
      ).rejects.toThrow(/已存在的目录/)
      await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    }

    const upper = await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'DOCS/SPEC.MD' })
    // Case-insensitive filesystems resolve DOCS/SPEC.MD to the same file; case-sensitive ones fail closed.
    expect(Boolean(upper)).toBe(caseInsensitive)
    // A case-variant sibling never matches on any filesystem.
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'DOCS-SECRET/hidden.md' })).toBeUndefined()
  })

  it('handles non-existent write targets under allowed vs disallowed ancestors', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'results', ops: ['write'], persistence: 'session' })
    const write = (rawPath: string) => store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'write', rawPath })

    expect(await write('results/new.csv')).toBeDefined()
    expect(await write('results/sub/new.csv')).toBeDefined()
    expect(await write('docs/new.md')).toBeUndefined()
    expect(await write('results-other/new.csv')).toBeUndefined()
    expect(await write('results/../docs/new.md')).toBeUndefined()
    expect(await write('new.csv')).toBeUndefined()
  })

  it('supports a workspace-root rule without ever escaping the workspace', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: '.', ops: ['read', 'write'], persistence: 'session' })
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'root.md' })).toBeDefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs-secret/hidden.md' })).toBeDefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'write', rawPath: 'anywhere/new.txt' })).toBeDefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: '../outside/secret.txt' })).toBeUndefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: join(outside, 'secret.txt') })).toBeUndefined()
  })

  it('never lets a read rule authorize write/patch or a write rule authorize reads', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'results', ops: ['write'], persistence: 'session' })

    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeDefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'write', rawPath: 'docs/spec.md' })).toBeUndefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'write', rawPath: 'results/out.csv' })).toBeDefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'results/out.csv' })).toBeUndefined()
  })

  it('binds rules to the exact room and workspace root and prefers the most specific rule', async () => {
    const otherWs = join(base, 'workspace-2')
    await mkdir(join(otherWs, 'docs'), { recursive: true })
    await writeFile(join(otherWs, 'docs', 'spec.md'), 'other')
    const broad = await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: '.', ops: ['read'], persistence: 'session' })
    const narrow = await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs/nested', ops: ['read'], persistence: 'session' })

    expect((await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/nested/deep.md' }))?.id).toBe(narrow.id)
    expect((await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'root.md' }))?.id).toBe(broad.id)
    expect(await store.match({ scopeId: 'room_2', workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/nested/deep.md' })).toBeUndefined()
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: otherWs, opGroup: 'read', rawPath: 'docs/nested/deep.md' })).toBeUndefined()
    expect(store.listForBinding(SCOPE, otherWs)).toEqual([])
    expect(store.listForBinding(SCOPE, undefined)).toEqual([])
  })

  it('refuses to create rules for files, missing folders, or folders outside the workspace', async () => {
    await expect(store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs/spec.md', ops: ['read'], persistence: 'session' })).rejects.toThrow(/目录而不是文件/)
    await expect(store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'missing', ops: ['read'], persistence: 'session' })).rejects.toThrow()
    await expect(store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: '../outside', ops: ['read'], persistence: 'session' })).rejects.toThrow()
    await symlink(outside, join(ws, 'out-link'), DIR_LINK)
    await expect(store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'out-link', ops: ['read'], persistence: 'session' })).rejects.toThrow()
    await expect(store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: [], persistence: 'session' })).rejects.toThrow()
  })
})

describe('WorkspaceApprovalRuleStore persistence and revocation', () => {
  it('keeps session-only rules off disk and drops them on restart', async () => {
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    expect(existsSync(rulesPath)).toBe(false)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeDefined()

    store.resetMemory()
    expect(existsSync(rulesPath)).toBe(false)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeUndefined()
  })

  it('persists remembered rules atomically at 0600 and reloads them', async () => {
    const created = await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    expect(existsSync(rulesPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect((await stat(rulesPath)).mode & 0o777).toBe(0o600)
    }
    const raw = JSON.parse(await readFile(rulesPath, 'utf8')) as { version: number; rules: Array<{ id: string }> }
    expect(raw.version).toBe(1)
    expect(raw.rules.map((r) => r.id)).toEqual([created.id])

    const reloaded = makeStore()
    expect((await reloaded.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' }))?.id).toBe(created.id)
  })

  it('fails closed on corrupt JSON, unknown versions, and malformed entries', async () => {
    await mkdir(join(base, 'userdata'), { recursive: true })
    for (const corrupt of [
      '{ not json !!!',
      JSON.stringify({ version: 99, rules: [{ id: 'x' }] }),
      JSON.stringify([{ id: 'x', scopeId: SCOPE }]),
      JSON.stringify({ version: 1, rules: 'nope' })
    ]) {
      await writeFile(rulesPath, corrupt, { mode: 0o600 })
      const fresh = makeStore()
      expect(fresh.listForBinding(SCOPE, ws), corrupt).toEqual([])
      expect(await fresh.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeUndefined()
    }

    await writeFile(
      rulesPath,
      JSON.stringify({
        version: 1,
        rules: [
          { id: 'bad-ops', scopeId: SCOPE, bindingId: ws, relativeDir: 'docs', ops: ['read', 'delete'], persistence: 'remembered', createdAtMs: 1 },
          { id: 'bad-dir', scopeId: SCOPE, bindingId: ws, relativeDir: '../outside', ops: ['read'], persistence: 'remembered', createdAtMs: 1 },
          { id: 'bad-root', scopeId: SCOPE, bindingId: 'relative', relativeDir: 'docs', ops: ['read'], persistence: 'remembered', createdAtMs: 1 },
          { id: 'good', scopeId: SCOPE, bindingId: ws, relativeDir: 'docs', ops: ['read'], persistence: 'remembered', createdAtMs: 1 }
        ]
      }),
      { mode: 0o600 }
    )
    const mixed = makeStore()
    expect(mixed.listForBinding(SCOPE, ws).map((r) => r.id)).toEqual(['good'])
  })

  it('revokes immediately, ignores cross-room revocations, and clears scope or all rules', async () => {
    const session = await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    const remembered = await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'results', ops: ['write'], persistence: 'remembered' })
    const other = await store.create({ scopeId: 'room_2', workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })

    // A different room cannot revoke this room's rule.
    expect(store.revoke('room_2', session.id)).toBe(false)
    expect(store.revoke('room_2', remembered.id)).toBe(false)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeDefined()

    expect(store.revoke(SCOPE, session.id)).toBe(true)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'read', rawPath: 'docs/spec.md' })).toBeUndefined()
    expect(store.getActive(SCOPE, session.id, ws)).toBeUndefined()

    expect(store.revoke(SCOPE, remembered.id)).toBe(true)
    expect(await store.match({ scopeId: SCOPE, workspaceRoot: ws, opGroup: 'write', rawPath: 'results/a.csv' })).toBeUndefined()
    expect(makeStore().listForBinding(SCOPE, ws)).toEqual([])
    expect(makeStore().listForBinding('room_2', ws).map((r) => r.id)).toEqual([other.id])

    // clearScope wipes both session and remembered rules for that room only.
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    await store.create({ scopeId: SCOPE, workspaceRoot: ws, relativeDir: 'results', ops: ['write'], persistence: 'session' })
    store.clearScope(SCOPE)
    expect(store.listForBinding(SCOPE, ws)).toEqual([])
    expect(makeStore().listForBinding(SCOPE, ws)).toEqual([])
    expect(makeStore().listForBinding('room_2', ws)).toHaveLength(1)

    // clearAll (factory reset) wipes everything on disk.
    store.clearAll()
    expect(makeStore().listForBinding('room_2', ws)).toEqual([])
  })
})

describe('WorkspaceApprovalAuditLog', () => {
  it('records auto-approved calls with rule id, newest first per scope, redacted and persisted at 0600', async () => {
    const audit = new WorkspaceApprovalAuditLog({ filePath: () => auditPath, maxEntries: 3 })
    audit.record({ scopeId: SCOPE, ruleId: 'r1', tool: 'read', path: 'docs/spec.md', recipient: 'Room · Bot', outcome: 'ok' })
    audit.record({ scopeId: 'room_2', ruleId: 'r9', tool: 'read', path: 'other.md', recipient: 'Other', outcome: 'ok' })
    audit.record({ scopeId: SCOPE, ruleId: 'r2', tool: 'write', path: 'results/api_key=sk-1234567890abcdef.csv', recipient: 'Room', outcome: 'error' })
    audit.record({ scopeId: SCOPE, ruleId: 'r3', tool: 'list', path: 'docs', recipient: 'Room', outcome: 'ok' })

    const listed = audit.listForScope(SCOPE)
    expect(listed.map((e) => e.ruleId)).toEqual(['r3', 'r2'])
    expect(listed[1]?.outcome).toBe('error')
    expect(listed[1]?.path).not.toContain('sk-1234567890abcdef')
    if (process.platform !== 'win32') {
      expect((await stat(auditPath)).mode & 0o777).toBe(0o600)
    }

    const reloaded = new WorkspaceApprovalAuditLog({ filePath: () => auditPath, maxEntries: 3 })
    expect(reloaded.listForScope(SCOPE).map((e) => e.ruleId)).toEqual(['r3', 'r2'])
    reloaded.clear()
    expect(reloaded.listForScope(SCOPE)).toEqual([])
  })
})
