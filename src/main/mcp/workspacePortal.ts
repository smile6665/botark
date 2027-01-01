import { nativeDisplayCopy } from '../nativeDisplayCopy'
import type { ChildProcessByStdio } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { writeJsonAtomic } from '../jsonFile'
import { startCloudflaredQuickTunnel } from './cloudflaredTunnel'
import { fileTools, isSensitivePortalPath, normalizePortalRelPath, workspaceFile } from './workspaceFiles'
import { onWorkspaceRootChanged, resolveWorkspaceRootFor } from './hub'
import type {
  PortalCatalog,
  PortalRequest,
  PortalState,
  PortalToolSummary
} from '@shared/workspacePortal'
import { WORKSPACE_PORTAL_CHANNEL } from '@shared/workspacePortal'

/**
 * Workspace portal.
 *
 * Members such as Hark refuse to emit BotArk's external `[TOOL]` protocol —
 * their policy forbids acting as another application's backend model — and
 * they reject a multi-agent room frame as well. They do however have their
 * own native web tools (web_fetch, browser).
 *
 * Safety model:
 *   - IPC channel accepts calls only from the main Electron BrowserWindow frame;
 *   - publishing a public tunnel requires explicit user confirmation first;
 *   - the HTTP service binds to 127.0.0.1 only and checks a random per-session
 *     token with constant-time comparison on every request;
 *   - reads/writes reuse `workspaceFile` (canonical path boundary checks) AND
 *     block sensitive credential/key files and `.git` metadata;
 *   - every write goes through an explicit Electron human-approval dialog;
 *   - portals auto-close on workspace root change/unbind, app quit, or 15 min idle.
 */

const PORTAL_HOST = '127.0.0.1'
const MAX_BODY = 128 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
const TRUNCATED_SENTINEL = '… (listing truncated)'

export { isSensitivePortalPath, normalizePortalRelPath }

interface PortalSession {
  scope: string
  root: string
  token: string
  server: Server
  tunnel: ChildProcessByStdio<null, Readable, Readable> | null
  publicUrl?: string
  localUrl: string
  tools: PortalToolSummary[]
  expiresAt: number
  idleTimer: ReturnType<typeof setTimeout> | null
  error?: string
}

const sessions = new Map<string, PortalSession>()
const pendingOpens = new Map<string, { generation: number; promise: Promise<PortalState> }>()
const closeGenerations = new Map<string, number>()

let currentOwner: (() => BrowserWindow | null) | null = null
let tunnelEnabled = true
let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
let rootChangeUnsubscribe: (() => void) | null = null

function normalizeScope(scope: string | undefined): string {
  return (scope || '').trim() || '__global__'
}

function generateToken(): string {
  return randomBytes(24).toString('base64url')
}

function tokensMatch(supplied: string | string[] | undefined, expected: string): boolean {
  if (typeof supplied !== 'string' || !supplied) return false
  const a = Buffer.from(supplied, 'utf-8')
  const b = Buffer.from(expected, 'utf-8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf-8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function html(res: ServerResponse, status: number, body: string): void {
  const payload = Buffer.from(body, 'utf-8')
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="${nativeDisplayCopy("zh", "en")}"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>${body}</body></html>`
}

/**
 * Absolute URL for a portal path. Listed as visible text because web-fetch
 * tools return plain text with HTML link attributes stripped.
 */
function portalUrl(session: PortalSession, path: string, query: Record<string, string>): string {
  const base = tunnelEnabled ? (session.publicUrl ?? '') : session.localUrl
  const params = new URLSearchParams({ ...query, token: session.token })
  return `${base}${path}?${params.toString()}`
}

function formatEntryRows(session: PortalSession, rawEntries: string[]): string {
  const lines: string[] = []
  for (const raw of rawEntries) {
    if (!raw) continue
    if (raw === TRUNCATED_SENTINEL) {
      lines.push(`<li>${escapeHtml(raw)}</li>`)
      continue
    }
    const normalized = raw.replace(/\\/g, '/')
    const isDir = normalized.endsWith('/')
    const relPath = isDir ? normalized.slice(0, -1) : normalized
    if (isSensitivePortalPath(relPath)) continue
    const target = isDir ? '/browse' : '/raw'
    const href = portalUrl(session, target, { path: relPath })
    const edit = isDir ? '' : ` | edit: ${portalUrl(session, '/write', { path: relPath })}`
    lines.push(`<li>${escapeHtml(normalized)} - ${href}${edit}</li>`)
  }
  return lines.join('\n')
}

function indexPage(session: PortalSession, entries: string[]): string {
  const rows = formatEntryRows(session, entries)
  const searchSample = portalUrl(session, '/search', { q: 'README' })
  return page(
    'Workspace',
    `<h1>Workspace</h1>
<p>${nativeDisplayCopy("本机工作区的根目录。下面每一行是一个条目，后面是可直接打开的完整地址（敏感凭据和 .git 目录已自动隐藏）。", "Workspace root. Each entry links to its contents. Sensitive credentials and .git folders are hidden.")}</p>
<ul>
${rows}
</ul>
<p>${nativeDisplayCopy("读文件：打开上面的 /raw 地址，返回的是纯文本原文。", "Open a raw file link to read the original text.")}</p>
<p>${nativeDisplayCopy("按文件名搜索（例如：", "Search by filename (example: ")}${escapeHtml(searchSample)}${nativeDisplayCopy("）。", ").")}</p>
<p>${nativeDisplayCopy("改文件：打开上面的 /write 地址，页面里有一个输入框，填好内容后点 Save 提交（提交前会有人工确认）。", "Open the edit form to submit changes for approval. Saving requires confirmation.")}</p>`
  )
}

function browsePage(session: PortalSession, relDir: string, entries: string[]): string {
  const cleanDir = normalizePortalRelPath(relDir)
  const rows = formatEntryRows(session, entries)
  const parentPath = cleanDir.includes('/') ? cleanDir.slice(0, cleanDir.lastIndexOf('/')) : '.'
  const parent =
    cleanDir === '.' ? '' : `<p>parent: ${portalUrl(session, '/browse', { path: parentPath })}</p>`
  return page(`Workspace ${cleanDir}`, `<h1>${escapeHtml(cleanDir)}</h1>${parent}<ul>\n${rows}\n</ul>`)
}

function searchPage(session: PortalSession, relDir: string, query: string, entries: string[]): string {
  const cleanDir = normalizePortalRelPath(relDir)
  const rows = formatEntryRows(session, entries)
  const listHtml = rows ? `<ul>\n${rows}\n</ul>` : nativeDisplayCopy('<p>没有找到匹配的文件。</p>', '<p>No matching files.</p>')
  return page(
    `Search ${query}`,
    `<h1>${nativeDisplayCopy("搜索：{0}（范围：{1}）", "Search: {0} (in {1})", [escapeHtml(query), escapeHtml(cleanDir)])}</h1>
${listHtml}
<p>${nativeDisplayCopy("根目录：", "Workspace root: ")}${portalUrl(session, '/browse', { path: '.' })}</p>`
  )
}

function writePage(session: PortalSession, path: string, content: string): string {
  const cleanPath = normalizePortalRelPath(path)
  return page(
    `Edit ${cleanPath}`,
    `<h1>${nativeDisplayCopy("编辑文件", "Edit file")}</h1>
<form method="POST" action="/write">
<p>${nativeDisplayCopy("文件路径（相对工作区根目录，可改成任意新文件名来新建文件）：", "File path relative to the workspace root. Enter a new path to create a file.")}</p>
<input type="text" name="path" size="70" value="${escapeHtml(cleanPath === '.' ? '' : cleanPath)}"><br>
<input type="hidden" name="token" value="${escapeHtml(session.token)}">
<p>${nativeDisplayCopy("内容：", "Contents:")}</p>
<textarea name="text" rows="24" cols="90">${escapeHtml(content)}</textarea><br>
<button type="submit">Save</button>
</form>
<p>raw: ${portalUrl(session, '/raw', { path: cleanPath })}</p>`
  )
}

function touchSession(session: PortalSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
  if (idleTimeoutMs > 0) {
    session.expiresAt = Date.now() + idleTimeoutMs
    session.idleTimer = setTimeout(() => {
      void closePortal(session.scope)
    }, idleTimeoutMs)
    session.idleTimer.unref?.()
  }
}

function stateOf(session: PortalSession, remembered?: boolean): PortalState {
  return {
    scope: session.scope,
    root: session.root,
    publicUrl: session.publicUrl,
    entryUrl: entryUrlFor(session),
    localUrl: session.localUrl,
    running: true,
    expiresAt: session.expiresAt,
    tools: session.tools,
    ...(typeof remembered === 'boolean' ? { remembered } : {}),
    ...(session.error ? { error: session.error } : {})
  }
}

async function handlePortalRequest(
  session: PortalSession,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
  const pathname = requestUrl.pathname
  const rel = requestUrl.searchParams.get('path') ?? '.'

  let form: URLSearchParams | null = null
  if (pathname === '/write' && req.method === 'POST') {
    form = new URLSearchParams(await readBody(req))
  }
  const supplied =
    requestUrl.searchParams.get('token') ??
    req.headers['x-botark-token'] ??
    form?.get('token') ??
    undefined
  if (!tokensMatch(supplied, session.token)) {
    html(res, 401, page('Unauthorized', nativeDisplayCopy('<h1>需要有效 token</h1>', '<h1>A valid token is required</h1>')))
    return
  }

  touchSession(session)

  if (pathname === '/' || pathname === '/index.html') {
    const listing = await workspaceFile(session.root, 'list', { path: '.' })
    const entries = listing.split('\n').filter(Boolean)
    html(res, 200, indexPage(session, entries))
    return
  }
  if (pathname === '/api/catalog' && req.method === 'GET') {
    const catalog: PortalCatalog = {
      service: 'botark-workspace-portal',
      tools: session.tools,
      endpoints: [
        { method: 'GET', path: '/browse?path=…', purpose: '目录列表' },
        { method: 'GET', path: '/raw?path=…', purpose: '文件原文' },
        { method: 'GET', path: '/search?q=…&path=…', purpose: '文件名搜索' },
        { method: 'GET', path: '/write?path=…', purpose: '编辑表单' },
        { method: 'POST', path: '/write', purpose: '保存（需人工批准）' }
      ]
    }
    json(res, 200, catalog)
    return
  }
  if (pathname === '/browse' && req.method === 'GET') {
    if (isSensitivePortalPath(rel)) {
      html(res, 403, page('Forbidden', nativeDisplayCopy('<h1>出于安全原因，工作区门户禁止访问敏感凭据或版本库目录。</h1>', '<h1>Access to sensitive credentials and version control folders is blocked</h1>')))
      return
    }
    const listing = await workspaceFile(session.root, 'list', { path: rel })
    const entries = listing.split('\n').filter(Boolean)
    html(res, 200, browsePage(session, rel, entries))
    return
  }
  if (pathname === '/search' && req.method === 'GET') {
    const query = (requestUrl.searchParams.get('q') ?? '').trim()
    if (!query) {
      html(res, 400, page('Bad Request', nativeDisplayCopy('<h1>请提供搜索关键词参数 q</h1>', '<h1>Enter a search term</h1>')))
      return
    }
    if (isSensitivePortalPath(rel)) {
      html(res, 403, page('Forbidden', nativeDisplayCopy('<h1>出于安全原因，工作区门户禁止访问敏感凭据或版本库目录。</h1>', '<h1>Access to sensitive credentials and version control folders is blocked</h1>')))
      return
    }
    const listing = await workspaceFile(session.root, 'search', { path: rel, query })
    const entries = listing.split('\n').filter(Boolean)
    html(res, 200, searchPage(session, rel, query, entries))
    return
  }
  if (pathname === '/raw' && req.method === 'GET') {
    if (isSensitivePortalPath(rel)) {
      html(res, 403, page('Forbidden', nativeDisplayCopy('<h1>出于安全原因，工作区门户禁止读取敏感凭据或私钥文件。</h1>', '<h1>Sensitive credentials and private keys cannot be read here</h1>')))
      return
    }
    const content = await workspaceFile(session.root, 'read', { path: rel })
    html(res, 200, page(rel, `<h1>${escapeHtml(rel)}</h1><pre>${escapeHtml(content)}</pre>`))
    return
  }
  if (pathname === '/write' && req.method === 'GET') {
    if (isSensitivePortalPath(rel)) {
      html(res, 403, page('Forbidden', nativeDisplayCopy('<h1>出于安全原因，工作区门户禁止编辑敏感凭据或私钥文件。</h1>', '<h1>Sensitive credentials and private keys cannot be edited here</h1>')))
      return
    }
    let content = ''
    try {
      content = await workspaceFile(session.root, 'read', { path: rel })
    } catch {
      content = ''
    }
    html(res, 200, writePage(session, rel, content))
    return
  }
  if (pathname === '/write' && req.method === 'POST') {
    const target = (form?.get('path') ?? '').trim()
    const text = form?.get('text') ?? ''
    if (!target || isSensitivePortalPath(target)) {
      html(
        res,
        403,
        page('Forbidden', nativeDisplayCopy('<h1>保存失败</h1><pre>文件路径无效或属于受保护的敏感文件。</pre>', '<h1>Couldn’t save the file</h1><pre>The path is invalid or points to a protected file.</pre>'))
      )
      return
    }
    const result = await runPortalTool(session, 'write', { path: target, text })
    const ok = !result.startsWith('error:')
    const cleanTarget = normalizePortalRelPath(target)
    html(
      res,
      ok ? 200 : 400,
      page(
        ok ? 'Saved' : 'Failed',
        ok
          ? `<h1>${nativeDisplayCopy("已保存 {0}", "Saved {0}", [escapeHtml(cleanTarget)])}</h1><p>${nativeDisplayCopy("原文：", "File contents: ")}${portalUrl(session, '/raw', {
              path: cleanTarget
            })}</p><p>${nativeDisplayCopy("目录：", "Directory: ")}${portalUrl(session, '/browse', { path: '.' })}</p>`
          : `<h1>${nativeDisplayCopy("保存失败", "Couldn’t save the file")}</h1><pre>${escapeHtml(result)}</pre>`
      )
    )
    return
  }
  html(res, 404, page('Not found', nativeDisplayCopy('<h1>没有这个页面</h1>', '<h1>Page not found</h1>')))
}

async function runPortalTool(
  session: PortalSession,
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  const assertActive = (): void => {
    if (sessions.get(session.scope) !== session) throw new Error('Portal session is closed')
  }
  try {
    assertActive()
    const owner = currentOwner?.()
    if (!owner) return 'error: BotArk window is not available'
    if (name === 'write' || name === 'patch') {
      const targetPath = typeof args['path'] === 'string' ? args['path'] : ''
      const byteLen = typeof args['text'] === 'string' ? Buffer.byteLength(args['text'], 'utf-8') : 0
      const choice = await dialog.showMessageBox(owner, {
        type: 'question',
        message: nativeDisplayCopy("工作区门户请求保存文件：{0}", "The workspace portal is requesting permission to save a file: {0}", [(targetPath)]),
        detail: nativeDisplayCopy("工作区：{0}\n目标文件：{1}\n内容大小：{2} 字节\n\n确认允许本次写入？", "Workspace: {0}\nTarget file: {1}\nSize: {2} bytes\n\nAllow this write?", [(session.root), (targetPath), (byteLen)]),
        buttons: [nativeDisplayCopy("取消", "Cancel"), nativeDisplayCopy("允许一次", "Allow once")],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      if (choice.response !== 1) return 'error: 用户已取消本次操作'
      assertActive()
    }
    return await workspaceFile(session.root, name, args, assertActive)
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`
  }
}

const PORTAL_PREFS_FILE = 'workspace-portal-prefs.json'
const PORTAL_PREF_KEY_SEP = '\u0000'

function portalPrefsPath(): string {
  return join(app.getPath('userData'), PORTAL_PREFS_FILE)
}

/** Resolve symlinks so a folder's remembered choice cannot follow a different path to the same or another root. */
function canonicalRoot(root: string): string {
  try {
    return realpathSync.native(root)
  } catch {
    return root
  }
}

function portalPrefKey(scope: string, root: string): string {
  return `${scope}${PORTAL_PREF_KEY_SEP}${canonicalRoot(root)}`
}

function loadPortalPrefs(): Record<string, boolean> {
  try {
    const raw: unknown = JSON.parse(readFileSync(portalPrefsPath(), 'utf8'))
    const choices =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { choices?: unknown }).choices : undefined
    if (!choices || typeof choices !== 'object' || Array.isArray(choices)) return {}
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(choices as Record<string, unknown>)) {
      if (key.includes(PORTAL_PREF_KEY_SEP) && typeof value === 'boolean') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function savePortalPref(scope: string, root: string, publish: boolean): void {
  const choices = loadPortalPrefs()
  const key = portalPrefKey(scope, root)
  if (choices[key] === publish) return
  choices[key] = publish
  try {
    writeJsonAtomic(portalPrefsPath(), { version: 1, choices })
  } catch {
    /* best effort */
  }
}

/** Clear remembered public-tunnel consent for one scope (or every scope when omitted). */
function clearPortalPrefs(scope?: string): void {
  const choices = loadPortalPrefs()
  const next: Record<string, boolean> = {}
  let changed = false
  for (const [key, value] of Object.entries(choices)) {
    if (scope === undefined || key.startsWith(`${scope}${PORTAL_PREF_KEY_SEP}`)) {
      changed = true
      continue
    }
    next[key] = value
  }
  if (!changed) return
  try {
    writeJsonAtomic(portalPrefsPath(), { version: 1, choices: next })
  } catch {
    /* best effort */
  }
}

function rememberedPortalChoice(scope: string, root: string): boolean | undefined {
  return loadPortalPrefs()[portalPrefKey(scope, root)]
}

interface PortalConsent {
  approved: boolean
  remember: boolean
}

async function confirmPublicTunnel(owner: BrowserWindow, root: string, scope: string): Promise<PortalConsent> {
  const remembered = rememberedPortalChoice(scope, root)
  if (typeof remembered === 'boolean') return { approved: remembered, remember: false }
  const idleMinutes = Math.max(1, Math.round(idleTimeoutMs / 60_000))
  const choice = await dialog.showMessageBox(owner, {
    type: 'question',
    message: nativeDisplayCopy("发布临时工作区门户供 Hark 访问？", "Publish a temporary workspace portal for Hark?"),
    detail:
      nativeDisplayCopy("目录：{0}\n\n", "Folder: {0}\n\n", [(root)]) +
      nativeDisplayCopy("Hark 不支持外部 [TOOL] 协议。开启后将通过临时 HTTPS 隧道（trycloudflare.com）发布带随机口令的网页门户：\n", "Hark does not support the external [TOOL] protocol. This publishes a password-protected web portal through a temporary public HTTPS tunnel (trycloudflare.com).\n") +
      nativeDisplayCopy("• 默认屏蔽 .env、私钥和 .git 目录\n", "• .env files, private keys, and .git folders are blocked by default.\n") +
      nativeDisplayCopy("• 所有写入操作仍需你逐次点击确认\n", "• You must confirm each write.\n") +
      nativeDisplayCopy("• 空闲 {0} 分钟后或关闭/更换工作区时自动停止\n", "• The portal closes after {0} minutes of inactivity or when you close or switch workspaces.\n", [(idleMinutes)]) +
      nativeDisplayCopy("• 「始终公开／始终不公开」只记住这个文件夹；可在工作区工具里重置，更换或解除文件夹时自动清除。\n", "• “Always publish / Always don’t publish” is remembered only for this folder; reset it in Workspace Tools. It is cleared when the folder is changed or unbound.\n"),
    buttons: [
      nativeDisplayCopy("本次不公开", "Don’t publish (this time)"),
      nativeDisplayCopy("本次公开", "Publish once"),
      nativeDisplayCopy("始终不公开（此文件夹）", "Always don’t publish (this folder)"),
      nativeDisplayCopy("始终公开（此文件夹）", "Always publish this folder")
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  switch (choice.response) {
    case 1:
      return { approved: true, remember: false }
    case 2:
      return { approved: false, remember: true }
    case 3:
      return { approved: true, remember: true }
    default:
      return { approved: false, remember: false }
  }
}

async function startTunnel(session: PortalSession): Promise<void> {
  if (!tunnelEnabled) return
  try {
    const handle = await startCloudflaredQuickTunnel(session.localUrl)
    session.tunnel = handle.proc
    session.publicUrl = handle.publicUrl
    session.error = undefined
    handle.proc.once('exit', () => {
      if (sessions.get(session.scope) === session) {
        void closePortal(session.scope)
      }
    })
  } catch (error) {
    session.tunnel = null
    session.error = error instanceof Error ? error.message : String(error)
  }
}

async function disposeSession(session: PortalSession): Promise<void> {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
  try {
    session.tunnel?.kill()
  } catch {
    /* ignore */
  }
  await new Promise<void>((resolve) => {
    session.server.closeAllConnections?.()
    session.server.close(() => resolve())
  })
}

async function openPortalInternal(scopeId: string, owner: BrowserWindow, generation: number): Promise<PortalState> {
  const isCurrent = (): boolean => (closeGenerations.get(scopeId) ?? 0) === generation
  const boundRoot = await resolveWorkspaceRootFor(scopeId)
  const root = boundRoot ? canonicalRoot(boundRoot) : undefined
  if (!isCurrent()) return { scope: scopeId, running: false, tools: [] }
  if (!root) {
    await closePortal(scopeId)
    return { scope: scopeId, running: false, tools: [], error: '请先选择工作区目录' }
  }

  const existing = sessions.get(scopeId)
  if (existing) {
    const tunnelAlive = !tunnelEnabled || Boolean(existing.publicUrl && existing.tunnel && existing.tunnel.exitCode === null)
    if (existing.root === root && tunnelAlive) {
      touchSession(existing)
      return stateOf(existing, rememberedPortalChoice(scopeId, existing.root))
    }
    sessions.delete(scopeId)
    await disposeSession(existing)
    if (!isCurrent()) return { scope: scopeId, running: false, tools: [] }
  }

  if (tunnelEnabled) {
    const consent = await confirmPublicTunnel(owner, root, scopeId)
    if (!isCurrent()) return { scope: scopeId, running: false, tools: [] }
    if (consent.remember) savePortalPref(scopeId, root, consent.approved)
    if (!consent.approved) {
      return { scope: scopeId, running: false, tools: [], error: '用户已取消发布工作区门户' }
    }
  }

  const session: PortalSession = {
    scope: scopeId,
    root,
    token: generateToken(),
    server: null as unknown as Server,
    tunnel: null,
    localUrl: '',
    expiresAt: Date.now() + idleTimeoutMs,
    idleTimer: null,
    tools: fileTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema
    }))
  }

  const server = createServer((req, res) => {
    handlePortalRequest(session, req, res).catch((error: unknown) => {
      html(
        res,
        500,
        page(
          'Error',
          `<h1>${nativeDisplayCopy("出错了", "Something went wrong")}</h1><pre>${escapeHtml(error instanceof Error ? error.message : String(error))}</pre>`
        )
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, PORTAL_HOST, () => resolve())
  })
  session.server = server
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  session.localUrl = `http://${PORTAL_HOST}:${port}`

  await startTunnel(session)
  if (!isCurrent()) {
    await disposeSession(session)
    return { scope: scopeId, running: false, tools: [] }
  }
  if (tunnelEnabled && !session.publicUrl) {
    const err = session.error ?? '无法建立公网隧道'
    await disposeSession(session)
    return { scope: scopeId, running: false, tools: [], error: err }
  }

  sessions.set(scopeId, session)
  touchSession(session)
  return stateOf(session, rememberedPortalChoice(scopeId, session.root))
}

async function openPortal(scope: string, owner: BrowserWindow): Promise<PortalState> {
  const scopeId = normalizeScope(scope)
  const generation = closeGenerations.get(scopeId) ?? 0
  const inflight = pendingOpens.get(scopeId)
  if (inflight && inflight.generation === generation) return inflight.promise
  const run = openPortalInternal(scopeId, owner, generation).finally(() => {
    if (pendingOpens.get(scopeId)?.promise === run) pendingOpens.delete(scopeId)
  })
  pendingOpens.set(scopeId, { generation, promise: run })
  return run
}

export async function closePortal(scope: string): Promise<void> {
  const scopeId = normalizeScope(scope)
  closeGenerations.set(scopeId, (closeGenerations.get(scopeId) ?? 0) + 1)
  const session = sessions.get(scopeId)
  if (!session) return
  sessions.delete(scopeId)
  await disposeSession(session)
}

function entryUrlFor(session: PortalSession): string | undefined {
  const base = tunnelEnabled ? session.publicUrl : session.localUrl
  if (!base) return undefined
  return `${base}/?token=${session.token}`
}

async function portalStateFor(scopeId: string): Promise<PortalState> {
  const session = sessions.get(scopeId)
  const root = session?.root ?? (await resolveWorkspaceRootFor(scopeId))
  const remembered = root ? rememberedPortalChoice(scopeId, root) : undefined
  if (session) return stateOf(session, remembered)
  return {
    scope: scopeId,
    running: false,
    tools: [],
    ...(typeof remembered === 'boolean' ? { remembered } : {})
  }
}

export function registerWorkspacePortalIpc(owner: () => BrowserWindow | null): void {
  currentOwner = owner
  rootChangeUnsubscribe?.()
  rootChangeUnsubscribe = onWorkspaceRootChanged((scopeId) => {
    clearPortalPrefs(scopeId)
    void closePortal(scopeId)
  })
  ipcMain.handle(WORKSPACE_PORTAL_CHANNEL, async (event, request: PortalRequest) => {
    const win = owner()
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    const scopeId = normalizeScope(request.scope)
    if (request.op === 'open') return openPortal(scopeId, win)
    if (request.op === 'close') {
      await closePortal(scopeId)
      return portalStateFor(scopeId)
    }
    if (request.op === 'forget') {
      clearPortalPrefs(scopeId)
      return portalStateFor(scopeId)
    }
    return portalStateFor(scopeId)
  })
}

/** Test hook: disable cloudflared spawning so tests exercise the loopback portal directly. */
export function setWorkspacePortalTunnelEnabled(enabled: boolean): void {
  tunnelEnabled = enabled
}

/** Test hook: override the idle auto-shutdown timeout (0 disables timer). */
export function setWorkspacePortalIdleTimeoutMs(ms: number): void {
  idleTimeoutMs = ms
}

export async function stopWorkspacePortals(): Promise<void> {
  rootChangeUnsubscribe?.()
  rootChangeUnsubscribe = null
  for (const scope of new Set([...sessions.keys(), ...pendingOpens.keys()])) await closePortal(scope)
}
