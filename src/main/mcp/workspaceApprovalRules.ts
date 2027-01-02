import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  WorkspaceApprovalAuditView,
  WorkspaceApprovalRuleView,
  WorkspaceRuleOpGroup,
  WorkspaceRulePersistence
} from '@shared/workspace'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { redactDispatchSummary } from './dispatchAuditLog'

export const WORKSPACE_RULES_FILE = 'mcp-workspace-approval-rules.json'
export const WORKSPACE_APPROVAL_AUDIT_FILE = 'mcp-workspace-approval-audit.json'
export const WORKSPACE_APPROVAL_AUDIT_MAX_ENTRIES = 200
export const WORKSPACE_APPROVAL_AUDIT_VIEW_LIMIT = 20
const RULES_SCHEMA_VERSION = 1
const MAX_RULES = 200

/** Read-only workspace file tools. Everything else mutating falls under `write`. */
const READ_ONLY_TOOLS = new Set(['read', 'list', 'search'])
const WRITE_TOOLS = new Set(['write', 'patch'])
const VALID_OP_GROUPS = new Set<WorkspaceRuleOpGroup>(['read', 'write'])

/**
 * Operation group a workspace file tool belongs to. Project tools, credential
 * tools, external MCP tools, and server starts return `undefined` and can never
 * be auto-approved by a directory rule.
 */
export function workspaceToolOpGroup(tool: string): WorkspaceRuleOpGroup | undefined {
  if (READ_ONLY_TOOLS.has(tool)) return 'read'
  if (WRITE_TOOLS.has(tool)) return 'write'
  return undefined
}

export interface WorkspaceApprovalRule {
  id: string
  /** Collaboration room id (hub scope). */
  scopeId: string
  /** Canonical workspace root this rule is bound to; any rebind invalidates the rule. */
  bindingId: string
  /** Canonical workspace-relative directory, `/` separators, `"."` for the workspace root. */
  relativeDir: string
  ops: WorkspaceRuleOpGroup[]
  persistence: WorkspaceRulePersistence
  createdAtMs: number
}

export interface WorkspaceApprovalAuditEntry extends WorkspaceApprovalAuditView {
  scopeId: string
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

/**
 * Lexical gate applied before any filesystem call. Anything suspicious simply
 * fails to match a rule, so the caller falls back to a per-request prompt.
 */
export function isLexicallySafeRulePath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return false
  const slashed = rawPath.replace(/\\/g, '/')
  // Absolute POSIX, UNC (`//server/share`), drive-letter (`C:` / `C:\`), and home paths.
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed) || slashed.startsWith('~')) return false
  const segments = slashed.split('/')
  for (const segment of segments) {
    if (segment === '..') return false
    // Windows alternate data streams and drive-relative suffixes.
    if (process.platform === 'win32' && segment.includes(':')) return false
  }
  return true
}

/** Normalize a user-chosen rule directory to a canonical relative form; throws on escape attempts. */
export function normalizeRuleRelativeDir(raw: string): string {
  if (typeof raw !== 'string') throw new Error('请选择工作区内的目录')
  if (raw.includes('\0')) throw new Error('目录路径包含无效字符')
  const slashed = raw.replace(/\\/g, '/').trim()
  if (!slashed || slashed === '.') return '.'
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed) || slashed.startsWith('~')) {
    throw new Error('请选择相对于工作区的目录')
  }
  const segments = slashed.split('/').filter((segment) => segment && segment !== '.')
  if (segments.includes('..')) throw new Error('目录必须位于工作区内')
  if (process.platform === 'win32' && segments.some((segment) => segment.includes(':'))) {
    throw new Error('目录路径包含无效字符')
  }
  return segments.length ? segments.join('/') : '.'
}

function ruleDirAbsolute(root: string, relativeDir: string): string {
  return relativeDir === '.' ? root : join(root, ...relativeDir.split('/'))
}

function dirDepth(relativeDir: string): number {
  return relativeDir === '.' ? 0 : relativeDir.split('/').length
}

/** Segment-aware containment on canonical paths: `/ws/docs-secret` is never inside `/ws/docs`. */
export function isCanonicalWithin(root: string, target: string): boolean {
  const rel = relative(root, target)
  return !(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
}

/**
 * Canonical path for a target that may not exist yet (a new file for `write`).
 * Walks up to the nearest existing ancestor, canonicalizes it, and re-appends
 * the missing tail so a symlinked ancestor is always resolved.
 *
 * A dangling symlink (or a non-directory component) also reports `ENOENT` /
 * `ENOTDIR` from `realpath`; `lstat` still sees the entry itself, so we fail
 * closed instead of walking up to a lexical path inside the allowed folder.
 */
export async function realpathNearestExisting(lexicalPath: string): Promise<string> {
  const trailing: string[] = []
  let current = lexicalPath
  for (;;) {
    try {
      const real = await realpath(current)
      return trailing.length ? join(real, ...trailing.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const entry = await lstat(current).catch(() => undefined)
      if (entry) throw error
      const parent = dirname(current)
      if (parent === current) throw error
      trailing.push(basename(current))
      current = parent
    }
  }
}

function sanitizeOps(raw: unknown): WorkspaceRuleOpGroup[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined
  const ops: WorkspaceRuleOpGroup[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_OP_GROUPS.has(item as WorkspaceRuleOpGroup)) return undefined
    if (!ops.includes(item as WorkspaceRuleOpGroup)) ops.push(item as WorkspaceRuleOpGroup)
  }
  return ops
}

function sanitizeStoredRule(raw: unknown): WorkspaceApprovalRule | undefined {
  if (!isRecord(raw)) return undefined
  const id = raw['id']
  const scopeId = raw['scopeId']
  const bindingId = raw['bindingId']
  const relativeDir = raw['relativeDir']
  const createdAtMs = raw['createdAtMs']
  if (typeof id !== 'string' || !id || id.length > 80) return undefined
  if (typeof scopeId !== 'string' || !scopeId.trim() || scopeId.length > 200) return undefined
  if (typeof bindingId !== 'string' || !bindingId || !isAbsolute(bindingId) || bindingId.includes('\0')) {
    return undefined
  }
  if (typeof relativeDir !== 'string') return undefined
  let normalizedDir: string
  try {
    normalizedDir = normalizeRuleRelativeDir(relativeDir)
  } catch {
    return undefined
  }
  if (normalizedDir !== relativeDir) return undefined
  const ops = sanitizeOps(raw['ops'])
  if (!ops) return undefined
  if (typeof createdAtMs !== 'number' || !Number.isFinite(createdAtMs) || createdAtMs <= 0) return undefined
  return { id, scopeId, bindingId, relativeDir: normalizedDir, ops, persistence: 'remembered', createdAtMs }
}

function isValidRuleFile(raw: unknown): boolean {
  return isRecord(raw) && raw['version'] === RULES_SCHEMA_VERSION && Array.isArray(raw['rules'])
}

export function toRuleView(rule: WorkspaceApprovalRule): WorkspaceApprovalRuleView {
  return {
    id: rule.id,
    directory: rule.relativeDir,
    ops: [...rule.ops],
    persistence: rule.persistence,
    createdAtMs: rule.createdAtMs
  }
}

/**
 * Per-room, per-directory auto-approval allowlists.
 *
 * Session rules live only in this process's memory; remembered rules are stored
 * atomically at mode 0600 and loaded with strict validation that fails closed
 * (corrupt or unknown file → zero rules). Lookups always read the live maps, so
 * a revocation or workspace change takes effect on the very next tool call.
 */
export class WorkspaceApprovalRuleStore {
  private readonly filePath: () => string
  private readonly now: () => number
  private remembered: Map<string, WorkspaceApprovalRule> | null = null
  private readonly session = new Map<string, WorkspaceApprovalRule>()

  constructor(opts: { filePath: () => string; now?: () => number }) {
    this.filePath = opts.filePath
    this.now = opts.now ?? Date.now
  }

  private loadRemembered(): Map<string, WorkspaceApprovalRule> {
    if (this.remembered) return this.remembered
    const map = new Map<string, WorkspaceApprovalRule>()
    try {
      const raw = readJsonFile<unknown>(this.filePath(), null, isValidRuleFile, { strict: true })
      if (isRecord(raw) && Array.isArray(raw['rules'])) {
        for (const item of raw['rules'].slice(-MAX_RULES)) {
          const rule = sanitizeStoredRule(item)
          if (rule) map.set(rule.id, rule)
        }
      }
    } catch {
      /* unreadable store fails closed with no rules */
    }
    this.remembered = map
    return map
  }

  private persistRemembered(next: Map<string, WorkspaceApprovalRule>): void {
    writeJsonAtomic(this.filePath(), { version: RULES_SCHEMA_VERSION, rules: [...next.values()] }, 0o600)
    this.remembered = next
  }

  private rulesForBinding(scopeId: string, workspaceRoot: string): WorkspaceApprovalRule[] {
    const out: WorkspaceApprovalRule[] = []
    for (const rule of this.session.values()) {
      if (rule.scopeId === scopeId && rule.bindingId === workspaceRoot) out.push(rule)
    }
    for (const rule of this.loadRemembered().values()) {
      if (rule.scopeId === scopeId && rule.bindingId === workspaceRoot) out.push(rule)
    }
    return out
  }

  listForBinding(scopeId: string, workspaceRoot: string | undefined): WorkspaceApprovalRuleView[] {
    if (!workspaceRoot) return []
    return this.rulesForBinding(scopeId, workspaceRoot)
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
      .map(toRuleView)
  }

  /** Live lookup used to re-verify a matched rule right before touching disk. */
  getActive(scopeId: string, ruleId: string, workspaceRoot: string): WorkspaceApprovalRule | undefined {
    const rule = this.session.get(ruleId) ?? this.loadRemembered().get(ruleId)
    if (!rule || rule.scopeId !== scopeId || rule.bindingId !== workspaceRoot) return undefined
    return rule
  }

  /**
   * Validate the folder on disk (must be an existing directory canonically
   * inside `workspaceRoot`) and store a new rule. Remembered rules are written
   * to disk before they become active in memory.
   */
  async create(
    input: {
      scopeId: string
      workspaceRoot: string
      relativeDir: string
      ops: readonly WorkspaceRuleOpGroup[]
      persistence: WorkspaceRulePersistence
    },
    assertCurrent?: () => void
  ): Promise<WorkspaceApprovalRule> {
    const ops = sanitizeOps([...input.ops])
    if (!ops) throw new Error('请至少选择一种操作')
    if (input.persistence !== 'session' && input.persistence !== 'remembered') {
      throw new Error('未知的规则生效时长')
    }
    const realRoot = await realpath(input.workspaceRoot)
    if (realRoot !== input.workspaceRoot) throw new Error('工作区目录已不可用')
    const normalized = normalizeRuleRelativeDir(input.relativeDir)
    const candidate = ruleDirAbsolute(realRoot, normalized)
    const realDir = await realpath(candidate).catch(() => {
      throw new Error('请选择工作区内已存在的目录')
    })
    if (!isCanonicalWithin(realRoot, realDir)) throw new Error('目录必须位于工作区内')
    const info = await stat(realDir)
    if (!info.isDirectory()) throw new Error('请选择目录而不是文件')
    const canonicalRel = relative(realRoot, realDir).split(sep).join('/') || '.'
    // Re-check the caller's binding synchronously right before committing.
    assertCurrent?.()

    const rule: WorkspaceApprovalRule = {
      id: randomUUID(),
      scopeId: input.scopeId,
      bindingId: realRoot,
      relativeDir: canonicalRel,
      ops,
      persistence: input.persistence,
      createdAtMs: this.now()
    }
    if (rule.persistence === 'remembered') {
      const next = new Map(this.loadRemembered())
      next.set(rule.id, rule)
      while (next.size > MAX_RULES) {
        const oldest = next.keys().next().value
        if (oldest === undefined) break
        next.delete(oldest)
      }
      this.persistRemembered(next)
    } else {
      this.session.set(rule.id, rule)
    }
    return rule
  }

  revoke(scopeId: string, ruleId: string): boolean {
    const sessionRule = this.session.get(ruleId)
    let changed = false
    if (sessionRule && sessionRule.scopeId === scopeId) {
      this.session.delete(ruleId)
      changed = true
    }
    const remembered = this.loadRemembered()
    const existing = remembered.get(ruleId)
    if (existing && existing.scopeId === scopeId) {
      const next = new Map(remembered)
      next.delete(ruleId)
      this.persistRemembered(next)
      changed = true
    }
    return changed
  }

  /** Drop every rule (session and remembered) for a room: unbind, rebind, dispose, or reset. */
  clearScope(scopeId: string): void {
    for (const [id, rule] of this.session) {
      if (rule.scopeId === scopeId) this.session.delete(id)
    }
    const remembered = this.loadRemembered()
    const next = new Map(remembered)
    let changed = false
    for (const [id, rule] of remembered) {
      if (rule.scopeId === scopeId) {
        next.delete(id)
        changed = true
      }
    }
    if (changed) {
      try {
        this.persistRemembered(next)
      } catch {
        this.remembered = next
      }
    }
  }

  /** Factory reset / global reset: wipe every rule in memory and on disk. */
  clearAll(): void {
    this.session.clear()
    const remembered = this.loadRemembered()
    if (!remembered.size && !existsSync(this.filePath())) return
    try {
      this.persistRemembered(new Map())
    } catch {
      this.remembered = new Map()
    }
  }

  /**
   * Find the most specific rule that authorizes `opGroup` on `rawPath`, or
   * `undefined` (default deny). Both the rule directory and the target are
   * canonicalized with `realpath` on every call so a symlink, `..`, sibling
   * prefix, or swapped folder can never escape the allowed directory.
   */
  async match(input: {
    scopeId: string
    workspaceRoot: string
    opGroup: WorkspaceRuleOpGroup
    rawPath: string
  }): Promise<WorkspaceApprovalRule | undefined> {
    const { scopeId, workspaceRoot, opGroup, rawPath } = input
    if (!isLexicallySafeRulePath(rawPath)) return undefined
    const candidates = this.rulesForBinding(scopeId, workspaceRoot).filter((rule) => rule.ops.includes(opGroup))
    if (!candidates.length) return undefined

    let realRoot: string
    try {
      realRoot = await realpath(workspaceRoot)
    } catch {
      return undefined
    }
    if (realRoot !== workspaceRoot) return undefined

    const lexical = resolve(realRoot, rawPath)
    if (!isCanonicalWithin(realRoot, lexical)) return undefined
    const realTarget = await realpathNearestExisting(lexical).catch(() => undefined)
    if (!realTarget || !isCanonicalWithin(realRoot, realTarget)) return undefined

    const ordered = [...candidates].sort(
      (a, b) =>
        dirDepth(b.relativeDir) - dirDepth(a.relativeDir) ||
        b.createdAtMs - a.createdAtMs ||
        a.id.localeCompare(b.id)
    )
    for (const rule of ordered) {
      const expected = ruleDirAbsolute(realRoot, rule.relativeDir)
      let realRuleDir: string
      try {
        realRuleDir = await realpath(expected)
      } catch {
        continue
      }
      // The folder must still be the exact canonical directory the rule was created for.
      if (realRuleDir !== expected || !isCanonicalWithin(realRoot, realRuleDir)) continue
      const info = await stat(realRuleDir).catch(() => undefined)
      if (!info?.isDirectory()) continue
      if (isCanonicalWithin(realRuleDir, realTarget)) return rule
    }
    return undefined
  }

  /** Drop in-memory state on shutdown so session rules vanish and remembered rules reload. */
  resetMemory(): void {
    this.session.clear()
    this.remembered = null
  }
}

function sanitizeStoredAudit(raw: unknown): WorkspaceApprovalAuditEntry | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['id'] !== 'string' || typeof raw['timestampMs'] !== 'number' || !Number.isFinite(raw['timestampMs'])) {
    return undefined
  }
  if (typeof raw['scopeId'] !== 'string' || typeof raw['ruleId'] !== 'string' || typeof raw['tool'] !== 'string') {
    return undefined
  }
  const outcome = raw['outcome'] === 'ok' || raw['outcome'] === 'error' ? raw['outcome'] : undefined
  if (!outcome) return undefined
  return {
    id: raw['id'].slice(0, 80),
    timestampMs: raw['timestampMs'],
    scopeId: raw['scopeId'].slice(0, 200),
    ruleId: raw['ruleId'].slice(0, 80),
    tool: raw['tool'].slice(0, 80),
    path: redactDispatchSummary(typeof raw['path'] === 'string' ? raw['path'] : '', 256),
    recipient: redactDispatchSummary(typeof raw['recipient'] === 'string' ? raw['recipient'] : '', 120),
    outcome
  }
}

function toAuditView(entry: WorkspaceApprovalAuditEntry): WorkspaceApprovalAuditView {
  return {
    id: entry.id,
    timestampMs: entry.timestampMs,
    ruleId: entry.ruleId,
    tool: entry.tool,
    path: entry.path,
    recipient: entry.recipient,
    outcome: entry.outcome
  }
}

/** Bounded local audit trail of every tool call auto-approved by a workspace rule. */
export class WorkspaceApprovalAuditLog {
  private readonly filePath: () => string
  private readonly maxEntries: number
  private readonly now: () => number
  private entries: WorkspaceApprovalAuditEntry[] | null = null

  constructor(opts: { filePath: () => string; maxEntries?: number; now?: () => number }) {
    this.filePath = opts.filePath
    this.maxEntries = Math.max(1, opts.maxEntries ?? WORKSPACE_APPROVAL_AUDIT_MAX_ENTRIES)
    this.now = opts.now ?? Date.now
  }

  private load(): WorkspaceApprovalAuditEntry[] {
    if (this.entries) return this.entries
    let list: WorkspaceApprovalAuditEntry[] = []
    try {
      const raw = readJsonFile<unknown>(this.filePath(), [], (v) => Array.isArray(v), { strict: true })
      if (Array.isArray(raw)) {
        list = raw
          .map(sanitizeStoredAudit)
          .filter((entry): entry is WorkspaceApprovalAuditEntry => Boolean(entry))
          .slice(-this.maxEntries)
      }
    } catch {
      list = []
    }
    this.entries = list
    return list
  }

  record(input: {
    scopeId: string
    ruleId: string
    tool: string
    path: string
    recipient: string
    outcome: 'ok' | 'error'
  }): WorkspaceApprovalAuditEntry {
    const entry: WorkspaceApprovalAuditEntry = {
      id: randomUUID(),
      timestampMs: this.now(),
      scopeId: input.scopeId.slice(0, 200),
      ruleId: input.ruleId.slice(0, 80),
      tool: input.tool.slice(0, 80),
      path: redactDispatchSummary(input.path, 256),
      recipient: redactDispatchSummary(input.recipient, 120),
      outcome: input.outcome
    }
    const list = [...this.load(), entry].slice(-this.maxEntries)
    this.entries = list
    try {
      writeJsonAtomic(this.filePath(), list, 0o600)
    } catch {
      /* audit persistence is best effort; never block the tool call */
    }
    return entry
  }

  listForScope(scopeId: string, limit = WORKSPACE_APPROVAL_AUDIT_VIEW_LIMIT): WorkspaceApprovalAuditView[] {
    const list = this.load()
    const out: WorkspaceApprovalAuditView[] = []
    for (let i = list.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = list[i]!
      if (entry.scopeId === scopeId) out.push(toAuditView(entry))
    }
    return out
  }

  clear(): void {
    this.entries = []
    try {
      if (existsSync(this.filePath())) writeJsonAtomic(this.filePath(), [], 0o600)
    } catch {
      /* best effort */
    }
  }

  resetMemory(): void {
    this.entries = null
  }
}
