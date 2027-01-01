import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app } from 'electron'
import { DISPATCH_OPERATION_CATEGORIES, type DispatchAuditEntry } from '@shared/dispatchMcp'
import { toWellFormedText } from '@shared/transcriptExport'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

export const DISPATCH_AUDIT_FILE = 'botark-dispatch-audit.json'
export const DISPATCH_AUDIT_MAX_ENTRIES = 200
export const DISPATCH_AUDIT_SUMMARY_MAX_CHARS = 160

const SECRET_KEY_SOURCE =
  '(?:password|passwd|pwd|secret|token|tunnel[_-]?token|cf[_-]?access[_-]?[a-z0-9_-]*|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|id|key)|auth(?:[_-]?token|[_-]?key|orization)?|cookie|bearer|private[_-]?key|client[_-]?secret|otp|passcode|passkey|cvv|cvc|card[_-]?number|signature|googleaccessid|awsaccesskeyid)'

/**
 * Presigned / signed URL credential & signature query parameters (AWS SigV4 S3, GCS, CloudFront).
 * Applied BEFORE prefix redaction so an embedded `AKIA...` / `eyJ...` prefix cannot leave the
 * remainder of a credential or signature behind, and the unquoted value stops at `"`/`'` so a
 * quoted URL keeps its closing quote intact.
 */
const PRESIGNED_URL_PARAM_SOURCE =
  '(?:x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|googleaccessid|awsaccesskeyid|signature|key-pair-id|policy)'
const PRESIGNED_URL_PARAM_RE = new RegExp(
  `(\\b${PRESIGNED_URL_PARAM_SOURCE}\\b\\s*=\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^\\s,;&}"'\\]]+)`,
  'gi'
)

// `(?!\[REDACTED\])` keeps an earlier prefix-redacted value (e.g. `api_key=sk-...` -> `api_key=[REDACTED]`)
// from being matched a second time and leaving a stray `]` behind.
const JSON_DOUBLE_KEY_SECRET_RE = new RegExp(`("${SECRET_KEY_SOURCE}"\\s*:\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^,\\s}\\]]+)`, 'gi')
const JSON_SINGLE_KEY_SECRET_RE = new RegExp(`('${SECRET_KEY_SOURCE}'\\s*:\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^,\\s}\\]]+)`, 'gi')
const KEY_VALUE_SECRET_RE = new RegExp(`(\\b${SECRET_KEY_SOURCE}\\b\\s*[:=]\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^\\s,;&}\\]]+)`, 'gi')

const PREFIX_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\beyJ[A-Za-z0-9+/=_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}\b/g,
  /\b(?=[A-Za-z0-9._-]*[A-Z0-9_])[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:sk|pk|rk|ak|xai|xox[baprs]|ghp|gho|ghu|ghs|ghr|github_pat|glpat|hf|AIza)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g
]

const STANDALONE_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]+\b/g,
  /\b(?:\d[ -]*?){13,19}\b/g
]

function redactKeyValue(_match: string, prefix: string, value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return `${prefix}"[REDACTED]"`
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return `${prefix}'[REDACTED]'`
  return `${prefix}[REDACTED]`
}

/**
 * Apply the Dispatch secret-redaction patterns without collapsing whitespace, so
 * multi-line untrusted text (e.g. room messages) keeps its line structure.
 */
export function redactDispatchSecrets(raw: string): string {
  let redacted = raw.replace(PRESIGNED_URL_PARAM_RE, redactKeyValue)
  for (const pattern of PREFIX_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]')
  }
  redacted = redacted.replace(JSON_DOUBLE_KEY_SECRET_RE, redactKeyValue)
  redacted = redacted.replace(JSON_SINGLE_KEY_SECRET_RE, redactKeyValue)
  redacted = redacted.replace(KEY_VALUE_SECRET_RE, redactKeyValue)
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]')
  }
  return redacted
}

export function redactDispatchSummary(raw: string, maxChars = DISPATCH_AUDIT_SUMMARY_MAX_CHARS): string {
  const redacted = redactDispatchSecrets(
    raw
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
  if (redacted.length <= maxChars) return redacted
  // Re-apply `toWellFormedText` after slicing so truncation never splits a surrogate pair.
  return toWellFormedText(`${redacted.slice(0, maxChars)}…`)
}

export type DispatchAuditInput = Omit<DispatchAuditEntry, 'id' | 'timestampMs'>

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

const VALID_DECISIONS = new Set(['allow', 'approved', 'denied', 'timeout', 'revoked', 'out_of_scope'])
const VALID_OUTCOMES = new Set(['ok', 'error', 'pending'])
const VALID_TARGET_MODES = new Set(['fresh', 'continue'])

function sanitizeTargetMode(raw: unknown): DispatchAuditEntry['targetMode'] | undefined {
  return typeof raw === 'string' && VALID_TARGET_MODES.has(raw) ? (raw as DispatchAuditEntry['targetMode']) : undefined
}

function sanitizeStoredEntry(raw: unknown): DispatchAuditEntry | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['id'] !== 'string' || typeof raw['timestampMs'] !== 'number' || !Number.isFinite(raw['timestampMs'])) {
    return undefined
  }
  if (typeof raw['tokenId'] !== 'string' || typeof raw['tool'] !== 'string') return undefined
  const category = DISPATCH_OPERATION_CATEGORIES.find((c) => c === raw['category'])
  if (!category) return undefined
  const decision = typeof raw['decision'] === 'string' && VALID_DECISIONS.has(raw['decision'])
    ? (raw['decision'] as DispatchAuditEntry['decision'])
    : undefined
  const outcome = typeof raw['outcome'] === 'string' && VALID_OUTCOMES.has(raw['outcome'])
    ? (raw['outcome'] as DispatchAuditEntry['outcome'])
    : undefined
  if (!decision || !outcome) return undefined
  const targetMode = sanitizeTargetMode(raw['targetMode'])
  return {
    id: raw['id'].slice(0, 80),
    timestampMs: raw['timestampMs'],
    tokenId: raw['tokenId'].slice(0, 80),
    tokenLabel: typeof raw['tokenLabel'] === 'string' ? redactDispatchSummary(raw['tokenLabel'], 80) : '',
    ...(typeof raw['accessIdentity'] === 'string' && raw['accessIdentity']
      ? { accessIdentity: redactDispatchSummary(raw['accessIdentity'], 160) }
      : {}),
    clientAddress: typeof raw['clientAddress'] === 'string' ? raw['clientAddress'].slice(0, 80) : '',
    tool: raw['tool'].slice(0, 80),
    category,
    ...(typeof raw['target'] === 'string' && raw['target']
      ? { target: redactDispatchSummary(raw['target'], 256) }
      : {}),
    ...(targetMode ? { targetMode } : {}),
    ...(typeof raw['summary'] === 'string' && raw['summary']
      ? { summary: redactDispatchSummary(raw['summary']) }
      : {}),
    decision,
    outcome,
    ...(typeof raw['errorCategory'] === 'string' && raw['errorCategory']
      ? { errorCategory: raw['errorCategory'].slice(0, 80) }
      : {})
  }
}

export function defaultDispatchAuditPath(): string {
  return join(app.getPath('userData'), DISPATCH_AUDIT_FILE)
}

/**
 * Bounded local security audit trail. Persists only redacted metadata and short
 * summaries with atomic 0600 writes; never stores bearer tokens or full bodies.
 */
export class DispatchAuditLog {
  private readonly filePath: string
  private readonly maxEntries: number
  private readonly now: () => number
  private entries: DispatchAuditEntry[] = []

  constructor(opts: { filePath?: string; maxEntries?: number; now?: () => number } = {}) {
    this.filePath = opts.filePath ?? defaultDispatchAuditPath()
    this.maxEntries = Math.max(1, opts.maxEntries ?? DISPATCH_AUDIT_MAX_ENTRIES)
    this.now = opts.now ?? Date.now
    this.load()
  }

  private load(): void {
    const raw = readJsonFile<unknown>(
      this.filePath,
      [],
      (value): boolean => Array.isArray(value) || isRecord(value)
    )
    const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw['entries']) ? raw['entries'] : []
    this.entries = list
      .map(sanitizeStoredEntry)
      .filter((entry): entry is DispatchAuditEntry => Boolean(entry))
      .slice(-this.maxEntries)
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.entries, 0o600)
  }

  record(input: DispatchAuditInput): DispatchAuditEntry {
    const entry: DispatchAuditEntry = {
      id: randomUUID(),
      timestampMs: this.now(),
      tokenId: input.tokenId.slice(0, 80),
      tokenLabel: redactDispatchSummary(input.tokenLabel, 80),
      ...(input.accessIdentity ? { accessIdentity: redactDispatchSummary(input.accessIdentity, 160) } : {}),
      clientAddress: input.clientAddress.slice(0, 80),
      tool: input.tool.slice(0, 80),
      category: input.category,
      ...(input.target ? { target: redactDispatchSummary(input.target, 256) } : {}),
      ...(input.targetMode === 'fresh' || input.targetMode === 'continue' ? { targetMode: input.targetMode } : {}),
      ...(input.summary ? { summary: redactDispatchSummary(input.summary) } : {}),
      decision: input.decision,
      outcome: input.outcome,
      ...(input.errorCategory ? { errorCategory: input.errorCategory.slice(0, 80) } : {})
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    this.persist()
    return entry
  }

  /** Newest entries first. */
  list(limit = 50): DispatchAuditEntry[] {
    const count = Math.max(0, Math.min(this.entries.length, limit))
    const out: DispatchAuditEntry[] = []
    for (let i = this.entries.length - 1; i >= 0 && out.length < count; i--) {
      out.push({ ...this.entries[i]! })
    }
    return out
  }

  clear(): void {
    this.entries = []
    this.persist()
  }
}
