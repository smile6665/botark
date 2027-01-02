import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WorkspaceTool } from '@shared/workspace'

const MAX_BYTES = 96 * 1024
const SEARCH_EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules', 'dist', 'out', '.next', 'target'])
const edits = new Map<string, Promise<string>>()
const string = { type: 'string' }
const workspacePath = { type: 'string', description: 'Relative to the selected workspace. Use "." for its root.' }
function tool(name: string, description: string, fields: string[]): WorkspaceTool {
  return { name, description, inputSchema: {
    type: 'object', properties: Object.fromEntries(fields.map((key) => [key, key === 'path' ? workspacePath : string])), required: fields, additionalProperties: false
  } }
}
export const fileTools = [
  tool('list', 'List entries in a workspace directory.', ['path']),
  tool('read', 'Read a UTF-8 text file (up to 96 KiB).', ['path']),
  tool('search', 'Find matching file names below a directory.', ['path', 'query']),
  tool('write', 'Create or replace a UTF-8 text file after approval.', ['path', 'text']),
  tool('patch', 'Replace one exact, unique piece of text after approval.', ['path', 'before', 'after'])
]
function within(root: string, file: string) {
  const rel = relative(root, file)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Path is outside the selected workspace')
}
function field(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (typeof value !== 'string') throw new Error(`Expected text for ${key}`)
  return value
}
async function readText(path: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Select a text file of at most 96 KiB')
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > MAX_BYTES) throw new Error('File exceeds 96 KiB')
    const view = buffer.subarray(0, used)
    if (view.includes(0)) throw new Error('Select a UTF-8 text file')
    return new TextDecoder('utf-8', { fatal: true }).decode(view)
  } finally { await file.close() }
}

async function editFile(
  root: string,
  dest: string,
  name: string,
  args: Record<string, unknown>,
  assertCurrent?: () => void
): Promise<string> {
  assertCurrent?.()
  const parent = dirname(dest)
  if (await realpath(parent) !== parent) throw new Error('Workspace directory changed during edit')
  const existing = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (existing && !existing.isFile()) throw new Error('Target must be a regular file')
  let output: string
  if (name === 'patch') {
    const source = await readText(dest)
    const before = field(args, 'before')
    const at = source.indexOf(before)
    if (!before || at < 0 || source.indexOf(before, at + 1) !== -1) throw new Error('Patch must match exactly once')
    output = source.slice(0, at) + field(args, 'after') + source.slice(at + before.length)
  } else output = field(args, 'text')
  if (Buffer.byteLength(output) > MAX_BYTES) throw new Error('Output exceeds 96 KiB')
  const tmp = join(parent, '.botark-' + randomUUID())
  const file = await open(tmp, 'wx', existing ? existing.mode & 0o777 : 0o600)
  try {
    try {
      await file.writeFile(output)
    } finally {
      await file.close()
    }
    if (await realpath(parent) !== parent) throw new Error('Workspace directory changed during edit')
    const now = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (now?.dev !== existing?.dev || now?.ino !== existing?.ino || now?.ctimeMs !== existing?.ctimeMs) {
      throw new Error('File changed during edit')
    }
    assertCurrent?.()
    await rename(tmp, dest)
  } finally {
    await rm(tmp, { force: true })
  }
  return `Saved ${relative(root, dest)}`
}

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template|dist)$/i
const SENSITIVE_DIR_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube'])
const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
  '.dockercfg',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml'
])
const SENSITIVE_EXT_RE = /\.(pem|key|p12|pfx|jks|kdbx)$/i
const SENSITIVE_NAME_RE = /^(id_(rsa|ed25519|ecdsa|dsa)\..+|service-account.*\.json|.*credentials.*\.json)$/i

export function normalizePortalRelPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  return normalized || '.'
}

/** Credential, key, and VCS paths the workspace portal never serves. */
export function isSensitivePortalPath(rawPath: string): boolean {
  const normalized = normalizePortalRelPath(rawPath)
  if (normalized === '.') return false
  const segments = normalized.split('/').filter(Boolean)
  for (const seg of segments) {
    const lower = seg.toLowerCase()
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return true
  }
  const base = segments[segments.length - 1] ?? ''
  const lowerBase = base.toLowerCase()
  if (lowerBase.startsWith('.env.') && !SAFE_ENV_TEMPLATE_RE.test(lowerBase)) return true
  if (SENSITIVE_EXACT_NAMES.has(lowerBase)) return true
  if (SENSITIVE_EXT_RE.test(lowerBase)) return true
  if (SENSITIVE_NAME_RE.test(lowerBase)) return true
  return false
}

// Projects are attached to many chats at once, so they refuse a wider set by default:
// wallet data and backups, seed phrases, keystores, tokens, and other secret stores.
const PROJECT_SENSITIVE_DIR_SEGMENTS = new Set([
  '.electrum', '.bitcoin', '.ethereum', '.solana', 'solana', 'keystore', 'keystores', '.password-store',
  '.docker', '.gcloud', '.azure', 'gcloud', 'wallets', 'wallet'
])
const PROJECT_SENSITIVE_NAME_RE = new RegExp([
  String.raw`^wallet\.dat$`,
  String.raw`.*\.wallet$`,
  String.raw`.*wallet.*\.(json|dat|bak|backup|txt|key)$`,
  String.raw`^utc--.*`,
  String.raw`.*mnemonic.*`,
  String.raw`.*(seed|recovery)[-_ .]?(phrase|words|key|backup).*`,
  String.raw`.*private[-_ .]?key.*`,
  String.raw`^keypair\.json$`,
  String.raw`^client_secret.*\.json$`,
  String.raw`.*\.env$`,
  String.raw`^\.env\..*`,
  String.raw`^secrets?(\..*)?$`,
  String.raw`.*\.secrets?$`,
  String.raw`^tokens?\.json$`,
  String.raw`^auth\.json$`,
  String.raw`^\.pgpass$`,
  String.raw`^\.my\.cnf$`,
  String.raw`^.*\.(ppk|keystore|asc|gpg|age|ovpn|keychain|keychain-db|kdb|wallet)$`
].join('|'), 'i')

/**
 * Sensitive paths for projects: everything the portal blocks plus wallets, seeds, keystores and tokens.
 *
 * Also checks the NFKC form, so look-alike characters that a case-insensitive
 * file system folds onto an ASCII name (U+017F "ſ" for "s", fullwidth dots)
 * cannot dodge the list. Callers still check the canonical on-disk path, which
 * is what actually decides for files that exist.
 */
export function isSensitiveProjectPath(rawPath: string): boolean {
  if (sensitiveProjectPath(rawPath)) return true
  const folded = rawPath.normalize('NFKC')
  return folded !== rawPath && sensitiveProjectPath(folded)
}

function sensitiveProjectPath(rawPath: string): boolean {
  if (isSensitivePortalPath(rawPath)) return true
  const normalized = normalizePortalRelPath(rawPath)
  if (normalized === '.') return false
  const segments = normalized.split('/').filter(Boolean)
  for (const seg of segments.slice(0, -1)) {
    if (PROJECT_SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) return true
  }
  const base = segments[segments.length - 1] ?? ''
  if (SAFE_ENV_TEMPLATE_RE.test(base)) return false
  return PROJECT_SENSITIVE_DIR_SEGMENTS.has(base.toLowerCase()) || PROJECT_SENSITIVE_NAME_RE.test(base)
}

export interface ProjectRootSource {
  label: string
  path: string
  kind: 'folder' | 'file'
}

const TRUNCATED = '… (listing truncated)'
const PROJECT_BASE_TOOLS = new Set(['list', 'read', 'search', 'write', 'patch'])

function splitProjectPath(raw: string): { label?: string; rest: string } {
  const normalized = raw.replace(/\\/g, '/').trim()
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith('~')) {
    throw new Error('Use a project path that starts with a source name')
  }
  const segments = normalized.split('/').filter((segment) => segment && segment !== '.')
  if (segments.includes('..')) throw new Error('Path is outside the project')
  if (!segments.length) return { rest: '' }
  return { label: segments[0], rest: segments.slice(1).join('/') }
}

function sourceFor(sources: readonly ProjectRootSource[], label: string): ProjectRootSource {
  const source = sources.find((s) => s.label === label) ??
    sources.find((s) => s.label.toLowerCase() === label.toLowerCase())
  if (!source) throw new Error('Path is outside the project')
  return source
}

/**
 * A folder source must still be the same real directory that was added. Its
 * path was canonical when added, so if it (or any folder above it) has since
 * been replaced by a symlink, the canonical path no longer matches and the
 * folder is refused instead of following the link somewhere else.
 */
async function folderRoot(source: ProjectRootSource): Promise<string> {
  const info = await lstat(source.path)
  if (!info.isDirectory()) throw new Error('Project folder is no longer available')
  const root = await realpath(source.path)
  if (root !== source.path) throw new Error('Project folder is no longer available')
  return root
}

const PROTECTED = 'This file is protected and cannot be opened in a project'

/**
 * Refuse a path inside a folder source whose canonical location is a secret,
 * even when the name the caller used is not (a symlinked alias folder, or a
 * case- or Unicode-folded spelling the file system resolves to the same file).
 * For edits the target may not exist yet: then its folder is resolved and the
 * new name is checked as given.
 */
async function assertCanonicalNotSensitive(root: string, rest: string, editing: boolean): Promise<void> {
  const lexical = resolve(root, rest || '.')
  let canonical: string
  try {
    canonical = await realpath(lexical)
  } catch (error) {
    if (!editing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    canonical = join(await realpath(dirname(lexical)), basename(lexical))
  }
  within(root, canonical)
  const rel = relative(root, canonical).split(sep).join('/')
  if (rel && isSensitiveProjectPath(rel)) throw new Error(PROTECTED)
}

/** A file source must still be the same regular file, not a link to somewhere else. */
async function fileSourcePath(source: ProjectRootSource): Promise<string> {
  const info = await lstat(source.path)
  if (!info.isFile()) throw new Error('Project file is no longer available')
  const canonical = await realpath(source.path)
  if (canonical !== source.path) throw new Error('Project file is no longer available')
  return canonical
}

function toProjectLines(label: string, listing: string): string[] {
  const out: string[] = []
  for (const line of listing.split('\n')) {
    if (!line) continue
    if (line === TRUNCATED) {
      out.push(line)
      continue
    }
    const rel = line.split(sep).join('/')
    if (isSensitiveProjectPath(rel.replace(/\/$/, ''))) continue
    out.push(`${label}/${rel}`)
  }
  return out
}

/**
 * Workspace file tools over a project's added folders and files.
 *
 * Paths are virtual: `<source label>/<relative path>`. Every folder access goes
 * through {@link workspaceFile} with that folder as the root, so symlink and
 * `..` escapes are refused the same way as in room workspaces. Sensitive files
 * are refused before any read or write.
 */
export async function projectFile(
  sources: readonly ProjectRootSource[],
  name: string,
  args: Record<string, unknown>,
  assertCurrent?: () => void
): Promise<string> {
  if (!PROJECT_BASE_TOOLS.has(name)) throw new Error('Unknown project tool')
  const { label, rest } = splitProjectPath(field(args, 'path'))
  const editing = name === 'write' || name === 'patch'
  const query = name === 'search' ? field(args, 'query').toLowerCase() : ''
  if (!label) {
    if (name === 'read' || editing) throw new Error('Select a file inside the project')
    if (name === 'list') return sources.map((s) => s.label + (s.kind === 'folder' ? '/' : '')).join('\n')
    const found: string[] = []
    for (const source of sources) {
      if (source.kind === 'file') {
        if (source.label.toLowerCase().includes(query)) found.push(source.label)
        continue
      }
      if (source.label.toLowerCase().includes(query)) found.push(source.label + '/')
      try {
        const root = await folderRoot(source)
        found.push(...toProjectLines(source.label, await workspaceFile(root, 'search', { path: '.', query }, assertCurrent)))
      } catch { /* an unavailable folder adds nothing */ }
      if (found.length >= 200) return [...found.slice(0, 200), TRUNCATED].join('\n')
    }
    return found.join('\n')
  }
  const source = sourceFor(sources, label)
  const virtual = rest ? `${source.label}/${rest}` : source.label
  if (rest && isSensitiveProjectPath(rest)) throw new Error(PROTECTED)
  if (source.kind === 'file') {
    if (rest) throw new Error('Path is outside the project')
    if (isSensitiveProjectPath(basename(source.path))) throw new Error(PROTECTED)
    if (name === 'list') return source.label
    if (name === 'search') return source.label.toLowerCase().includes(query) ? source.label : ''
    const file = await fileSourcePath(source)
    const result = await workspaceFile(dirname(file), name, { ...args, path: basename(file) }, assertCurrent)
    return editing ? `Saved ${virtual}` : result
  }
  const root = await folderRoot(source)
  if (editing && !rest) throw new Error('Select a file inside the project')
  // The lexical name was checked above; also check where it really lands on disk.
  await assertCanonicalNotSensitive(root, rest, editing)
  const result = await workspaceFile(root, name, { ...args, path: rest || '.' }, assertCurrent)
  if (name === 'list' || name === 'search') return toProjectLines(source.label, result).join('\n')
  return editing ? `Saved ${virtual}` : result
}

/** A bounded index for the project brief: each source and the top level of each folder. */
export async function projectIndex(
  sources: readonly ProjectRootSource[],
  max = 40
): Promise<Array<{ path: string; directory: boolean }>> {
  const index: Array<{ path: string; directory: boolean }> = []
  for (const source of sources) {
    if (source.kind === 'file') {
      if (!isSensitiveProjectPath(basename(source.path))) index.push({ path: source.label, directory: false })
      continue
    }
    index.push({ path: source.label, directory: true })
    let listing = ''
    try {
      listing = await workspaceFile(await folderRoot(source), 'list', { path: '.' })
    } catch { continue }
    for (const line of toProjectLines(source.label, listing)) {
      if (line === TRUNCATED) continue
      index.push({ path: line.replace(/\/$/, ''), directory: line.endsWith('/') })
      if (index.length >= max * 2) break
    }
  }
  return index
}

/**
 * Validate a folder or file the owner wants to add and return its canonical
 * path. Refuses the filesystem root, the home folder itself, and sensitive
 * locations such as ~/.ssh or a wallet backup.
 */
export async function assertAddableProjectSource(path: string, kind: 'folder' | 'file', home: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Choose an absolute path')
  const canonical = await realpath(path)
  const info = await lstat(canonical)
  if (kind === 'folder' ? !info.isDirectory() : !info.isFile()) {
    throw new Error(kind === 'folder' ? 'Choose a folder' : 'Choose a file')
  }
  const parsedRoot = resolve(canonical, '/')
  let canonicalHome = home
  try { canonicalHome = await realpath(home) } catch { /* keep as given */ }
  const rel = canonical.slice(parsedRoot.length).split(sep).join('/')
  // Compare the whole root-relative path after realpath, including macOS and Windows aliases.
  const broad = /^(?:etc|users|tmp|private\/(?:etc|tmp))$/i.test(rel) ||
    (process.platform === 'win32' && /^(?:temp|windows\/temp|documents and settings)$/i.test(rel))
  if (canonical === parsedRoot || canonical === canonicalHome || (kind === 'folder' && broad)) {
    throw new Error('Choose a smaller folder than the whole disk or home folder')
  }
  if (isSensitiveProjectPath(rel)) throw new Error('This location holds keys or secrets and cannot be added to a project')
  return canonical
}

export async function workspaceFile(
  root: string,
  name: string,
  args: Record<string, unknown>,
  assertCurrent?: () => void
): Promise<string> {
  const path = resolve(root, field(args, 'path'))
  within(root, path)
  if (name === 'write' || name === 'patch') {
    if (path === root) throw new Error('Select a file inside the workspace')
    const parent = await realpath(dirname(path))
    within(root, parent)
    const dest = join(parent, basename(path))
    const key = process.platform === 'win32' || process.platform === 'darwin'
      ? dest.normalize('NFC').toLowerCase()
      : dest
    const edit = (edits.get(key) ?? Promise.resolve()).catch(() => undefined)
      .then(() => editFile(root, dest, name, args, assertCurrent))
    edits.set(key, edit)
    try {
      return await edit
    } finally {
      if (edits.get(key) === edit) edits.delete(key)
    }
  }
  const canonical = await realpath(path)
  within(root, canonical)
  if (name === 'read') return readText(canonical)
  if (name !== 'list' && name !== 'search') throw new Error('Unknown workspace tool')
  const query = name === 'search' ? field(args, 'query').toLowerCase() : ''
  const entries: string[] = []
  const directories = [canonical]
  let visited = 0
  while (directories.length) {
    const directory = await realpath(directories.pop()!)
    within(root, directory)
    for await (const item of await opendir(directory)) {
      if (name === 'search' && item.isDirectory() && SEARCH_EXCLUDED_DIRECTORIES.has(item.name)) continue
      const entry = join(directory, item.name)
      if (item.name.toLowerCase().includes(query)) entries.push(relative(root, entry) + (item.isDirectory() ? '/' : ''))
      if (name === 'search' && item.isDirectory()) directories.push(entry)
      if (++visited >= 5000 || entries.length >= 200) return [...entries, '… (listing truncated)'].join('\n')
    }
  }
  return entries.sort().join('\n')
}
