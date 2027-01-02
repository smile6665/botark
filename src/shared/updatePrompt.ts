import type { DisplayLocale } from './displayLocale'

/** IPC surface dedicated to the update popup window (kept separate from the main bridge). */
export const UPDATE_WINDOW_CHANNELS = {
  getInfo: 'botark:update-window:info',
  updateNow: 'botark:update-window:update-now',
  remindLater: 'botark:update-window:remind-later',
  skipVersion: 'botark:update-window:skip',
  event: 'botark:update-window:event'
} as const

export const RELEASE_NOTES_MAX_LENGTH = 8_000
/** Hard cap applied to untrusted release-note input before any scanning. */
export const RELEASE_NOTES_RAW_MAX_LENGTH = 32 * 1024
export const UPDATE_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000
export const UPDATE_PREFERENCES_FILE = 'update-preferences.json'
export const UPDATE_CHECK_PREFERENCES_FILE = 'update-check-preferences.json'

export interface UpdateCheckPreferences {
  /** Whether BotArk checks GitHub Releases automatically in the background (default: true). */
  autoCheckForUpdates: boolean
}

export const DEFAULT_UPDATE_CHECK_PREFERENCES: Readonly<UpdateCheckPreferences> = {
  autoCheckForUpdates: true
}

/**
 * Strict validator for the on-disk automatic-update-check preferences file.
 * Corrupt, unknown, or wrongly-typed payloads return null so callers fall back to `true`.
 */
export function parseUpdateCheckPreferences(raw: unknown): UpdateCheckPreferences | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'version' && key !== 'autoCheckForUpdates') return null
  }
  if (record['version'] !== undefined && record['version'] !== 1) return null
  if (typeof record['autoCheckForUpdates'] !== 'boolean') return null
  return { autoCheckForUpdates: record['autoCheckForUpdates'] }
}

export type UpdatePromptPhase = 'available' | 'downloading' | 'downloaded' | 'installing' | 'opened-release' | 'error'

export interface UpdatePromptInfo {
  appName: string
  currentVersion: string
  version: string
  /** Plain text only: HTML stripped, control/bidi chars removed, capped at RELEASE_NOTES_MAX_LENGTH. */
  releaseNotes: string
  releaseNotesTruncated: boolean
  /** True when in-place install is unavailable and "Update now" opens the GitHub release page. */
  manualInstall: boolean
  phase: UpdatePromptPhase
  percent?: number
  errorMessage?: string
  /** True when opened via a manual check for a version the user previously skipped. */
  wasSkipped: boolean
  locale: DisplayLocale
}

export type UpdateWindowEvent = { type: 'info'; info: UpdatePromptInfo }

/** Narrow preload surface exposed to the update popup only (`window.updateWindow`). */
export interface UpdateWindowBridge {
  getInfo(): Promise<UpdatePromptInfo>
  updateNow(): Promise<{ ok: true }>
  remindLater(): Promise<{ ok: true }>
  skipVersion(): Promise<{ ok: true }>
  onEvent(listener: (event: UpdateWindowEvent) => void): () => void
}

export interface UpdatePromptPreferences {
  skippedVersion?: string
  snoozedVersion?: string
  snoozedUntil?: number
}

export interface ParsedSemver {
  core: [number, number, number]
  prerelease: Array<number | string>
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i

export function parseSemver(version: string): ParsedSemver | null {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version.trim())
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease }
}

/** Canonical form without a leading `v` or build metadata (`v1.2.3+build.1` -> `1.2.3`). */
export function normalizeSemver(version: string): string | null {
  const parsed = parseSemver(version)
  if (!parsed) return null
  const core = parsed.core.join('.')
  return parsed.prerelease.length ? `${core}-${parsed.prerelease.join('.')}` : core
}

/** Semver 2.0 precedence: returns -1, 0, or 1; `null` when either side is not valid semver. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! > pb.core[i]!) return 1
    if (pa.core[i]! < pb.core[i]!) return -1
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

/** True when `remote` outranks `current`. An unparseable remote is never newer; an unparseable current yields true. */
export function isNewerSemver(remote: string, current: string): boolean {
  const r = parseSemver(remote)
  if (!r) return false
  if (!parseSemver(current)) return true
  return compareSemver(remote, current) === 1
}

/** True when `candidate` is the skipped version or older. Invalid skip values fail open (prompt). */
export function isVersionSkipped(candidate: string, skippedVersion: string | undefined): boolean {
  if (!skippedVersion) return false
  const cmp = compareSemver(candidate, skippedVersion)
  if (cmp === null) return false
  return cmp <= 0
}

function isSameVersion(a: string, b: string | undefined): boolean {
  if (!b) return false
  return compareSemver(a, b) === 0
}

/** Optional step counter for deterministic linearity tests; unused in production. */
export interface SanitizeStats {
  steps: number
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
}

const RAW_TEXT_TAGS = new Set(['script', 'style', 'iframe', 'noscript', 'template', 'object', 'svg', 'math', 'head'])
const NEWLINE_CLOSE_TAGS = new Set([
  'p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'ul', 'ol', 'blockquote', 'pre', 'section', 'article'
])
const MAX_TAG_NAME = 16
const MAX_AUTOLINK = 2_048
const MAX_LINK_LABEL = 500
const MAX_LINK_URL = 2_048
const MAX_ENTITY = 12

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
}

function isTagBoundary(code: number): boolean {
  return (
    Number.isNaN(code) ||
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c ||
    code === 0x2f /* / */ ||
    code === 0x3e /* > */
  )
}

// C0 (except \t, \n), DEL, C1, bidi overrides/isolates/marks, zero-width space/non-joiner, BOM.
// ZWJ (\u200D) is preserved so emoji sequences stay intact.
function isUnsafeCodePoint(code: number): boolean {
  return (
    code <= 0x08 ||
    (code >= 0x0b && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  )
}

/**
 * Single forward pass that strips comments, raw-text blocks (<script>, <style>, ...), and HTML tags,
 * keeping <https://...> autolinks as plain text. Every forward search either consumes everything it
 * scanned or terminates the loop, so total work is strictly O(n) with no regex backtracking.
 */
function stripHtml(input: string, stats?: SanitizeStats): string {
  const lower = input.toLowerCase()
  const n = input.length
  const out: string[] = []
  let i = 0
  while (i < n) {
    if (stats) stats.steps++
    if (input.charCodeAt(i) !== 0x3c /* < */) {
      out.push(input[i]!)
      i++
      continue
    }
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4)
      if (end === -1) break
      i = end + 3
      continue
    }
    if (lower.startsWith('<https://', i) || lower.startsWith('<http://', i)) {
      const gt = input.indexOf('>', i + 1)
      if (gt === -1) {
        out.push(input.slice(i))
        break
      }
      const inner = input.slice(i + 1, gt)
      if (inner.length <= MAX_AUTOLINK && !/\s/.test(inner)) {
        out.push(inner)
        i = gt + 1
        continue
      }
    }
    const next = input.charCodeAt(i + 1)
    const closing = next === 0x2f /* / */
    const nameStart = closing ? i + 2 : i + 1
    if (isAsciiLetter(input.charCodeAt(nameStart))) {
      let nameEnd = nameStart
      while (nameEnd < n && nameEnd - nameStart < MAX_TAG_NAME && isAsciiLetter(input.charCodeAt(nameEnd))) {
        if (stats) stats.steps++
        nameEnd++
      }
      if (isTagBoundary(input.charCodeAt(nameEnd))) {
        const name = lower.slice(nameStart, nameEnd)
        // No '>' anywhere ahead: nothing later can form a tag either, so stop in O(n).
        const gt = input.indexOf('>', nameEnd)
        if (gt === -1) break
        if (closing) {
          if (NEWLINE_CLOSE_TAGS.has(name)) out.push('\n')
        } else if (RAW_TEXT_TAGS.has(name)) {
          const closeIdx = lower.indexOf(`</${name}`, gt + 1)
          if (closeIdx === -1) break
          const closeGt = input.indexOf('>', closeIdx)
          if (closeGt === -1) break
          i = closeGt + 1
          continue
        } else if (name === 'br') {
          out.push('\n')
        } else if (name === 'hr') {
          out.push('\n---\n')
        } else if (name === 'li') {
          out.push('\n- ')
        } else if (name.length === 2 && name[0] === 'h' && name[1]! >= '1' && name[1]! <= '6') {
          out.push('\n')
        }
        i = gt + 1
        continue
      }
      out.push('<')
      i++
      continue
    }
    if (next === 0x21 /* ! */ || next === 0x3f /* ? */) {
      const gt = input.indexOf('>', i + 2)
      if (gt === -1) break
      i = gt + 1
      continue
    }
    // A lone '<' in prose (e.g. "a < b").
    out.push('<')
    i++
  }
  return out.join('')
}

/**
 * Single forward pass decoding length-bounded HTML entities and dropping unsafe control/bidi
 * characters and lone UTF-16 surrogates.
 */
function decodeAndClean(input: string, stats?: SanitizeStats): string {
  const n = input.length
  const out: string[] = []
  let i = 0
  while (i < n) {
    if (stats) stats.steps++
    const code = input.charCodeAt(i)
    if (code === 0x26 /* & */) {
      const limit = Math.min(n, i + MAX_ENTITY)
      let semi = -1
      for (let j = i + 1; j < limit; j++) {
        if (stats) stats.steps++
        if (input.charCodeAt(j) === 0x3b /* ; */) {
          semi = j
          break
        }
      }
      if (semi !== -1) {
        const entity = input.slice(i + 1, semi).toLowerCase()
        let decoded: string | undefined
        if (entity.startsWith('#x') || entity.startsWith('#')) {
          const hex = entity.startsWith('#x')
          const digits = hex ? entity.slice(2) : entity.slice(1)
          if (digits.length > 0 && (hex ? /^[\da-f]+$/ : /^\d+$/).test(digits)) {
            const cp = Number.parseInt(digits, hex ? 16 : 10)
            decoded = cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) && !isUnsafeCodePoint(cp)
              ? String.fromCodePoint(cp)
              : ''
          }
        } else if (Object.hasOwn(NAMED_ENTITIES, entity)) {
          decoded = NAMED_ENTITIES[entity]
        }
        if (decoded !== undefined) {
          out.push(decoded)
          i = semi + 1
          continue
        }
      }
      out.push('&')
      i++
      continue
    }
    if (isUnsafeCodePoint(code)) {
      i++
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = input.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        out.push(input[i]!, input[i + 1]!)
        i += 2
      } else {
        i++
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      i++
      continue
    }
    out.push(input[i]!)
    i++
  }
  return out.join('')
}

/**
 * Single forward pass over Markdown images/links. The next `](` and `)` positions are cached and
 * only recomputed forward, so adversarial runs like "[" x 100k or "![" x 50k stay amortized O(n).
 */
function flattenMarkdownLinks(input: string, stats?: SanitizeStats): string {
  const n = input.length
  const out: string[] = []
  let bracketClose = -2 // -2 = unknown, -1 = none remaining
  let parenClose = -2
  let i = 0
  while (i < n) {
    if (stats) stats.steps++
    const ch = input[i]!
    const isImage = ch === '!' && input[i + 1] === '['
    const open = isImage ? i + 1 : i
    if (ch !== '[' && !isImage) {
      out.push(ch)
      i++
      continue
    }
    if (bracketClose === -2 || bracketClose < open + 1) {
      bracketClose = input.indexOf('](', open + 1)
    }
    if (bracketClose === -1) {
      out.push(input.slice(i))
      break
    }
    const labelLen = bracketClose - (open + 1)
    if (labelLen > MAX_LINK_LABEL || (!isImage && labelLen === 0) || input[bracketClose + 1] !== '(') {
      out.push(ch)
      i++
      continue
    }
    const urlStart = bracketClose + 2
    if (parenClose === -2 || parenClose < urlStart) {
      parenClose = input.indexOf(')', urlStart)
    }
    if (parenClose === -1 || parenClose - urlStart > MAX_LINK_URL) {
      out.push(ch)
      i++
      continue
    }
    const label = input.slice(open + 1, bracketClose)
    const rawTarget = input.slice(urlStart, parenClose)
    if (rawTarget.includes('\n')) {
      out.push(ch)
      i++
      continue
    }
    if (isImage) {
      out.push(label)
    } else {
      const wsIdx = rawTarget.search(/\s/)
      const url = wsIdx === -1 ? rawTarget : rawTarget.slice(0, wsIdx)
      out.push(url && /^https?:\/\//i.test(url) ? `${label} (${url})` : label)
    }
    i = parenClose + 1
  }
  return out.join('')
}

function extractRawNotes(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    const parts: string[] = []
    let total = 0
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const note = (item as { note?: unknown }).note
      const version = (item as { version?: unknown }).version
      if (typeof note !== 'string' || !note.trim()) continue
      const heading = raw.length > 1 && typeof version === 'string' && parseSemver(version) ? `## ${version.trim()}\n` : ''
      const part = `${heading}${note}`
      parts.push(part)
      total += part.length + 2
      if (total > RELEASE_NOTES_RAW_MAX_LENGTH) break
    }
    return parts.join('\n\n')
  }
  return ''
}

/**
 * Turn untrusted GitHub release notes (Markdown or HTML) into safe plain text for React text-node rendering.
 * Input is hard-capped at RELEASE_NOTES_RAW_MAX_LENGTH before any scanning; every pass is a single
 * forward O(n) scan (no backtracking regexes). Strips scripts/styles/tags/images, decodes entities,
 * removes control/bidi characters and lone surrogates, drops non-http(s) link targets, and caps the
 * output at `maxLength` without splitting surrogate pairs.
 */
export function sanitizeReleaseNotes(
  raw: unknown,
  maxLength = RELEASE_NOTES_MAX_LENGTH,
  stats?: SanitizeStats
): { text: string; truncated: boolean } {
  let text = extractRawNotes(raw).replace(/\r\n?/g, '\n')
  if (!text) return { text: '', truncated: false }

  let truncated = false
  if (text.length > RELEASE_NOTES_RAW_MAX_LENGTH) {
    let cut = RELEASE_NOTES_RAW_MAX_LENGTH
    const last = text.charCodeAt(cut - 1)
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1
    text = text.slice(0, cut)
    truncated = true
  }

  text = stripHtml(text, stats)
  text = decodeAndClean(text, stats)
  text = flattenMarkdownLinks(text, stats)

  text = text
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const cap = Math.max(0, Math.floor(maxLength))
  if (text.length <= cap) return { text, truncated }
  let end = cap
  const last = text.charCodeAt(end - 1)
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1
  return { text: text.slice(0, end).trimEnd(), truncated: true }
}

/** Strict validator for the on-disk preferences file. Unknown extra keys are ignored; bad field types reject. */
export function parseUpdatePromptPreferences(raw: unknown): UpdatePromptPreferences | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const out: UpdatePromptPreferences = {}
  if (record['skippedVersion'] !== undefined) {
    if (typeof record['skippedVersion'] !== 'string') return null
    const normalized = normalizeSemver(record['skippedVersion'])
    if (!normalized) return null
    out.skippedVersion = normalized
  }
  if (record['snoozedVersion'] !== undefined) {
    if (typeof record['snoozedVersion'] !== 'string') return null
    const normalized = normalizeSemver(record['snoozedVersion'])
    if (!normalized) return null
    out.snoozedVersion = normalized
  }
  if (record['snoozedUntil'] !== undefined) {
    const until = record['snoozedUntil']
    if (typeof until !== 'number' || !Number.isFinite(until) || until < 0) return null
    out.snoozedUntil = until
  }
  if ((out.snoozedVersion === undefined) !== (out.snoozedUntil === undefined)) return null
  return out
}

export type PromptGateReason = 'new-version' | 'manual-check' | 'skipped' | 'snoozed' | 'already-prompted'

export interface PromptGateDecision {
  show: boolean
  reason: PromptGateReason
  wasSkipped: boolean
}

export interface UpdatePromptGateDeps {
  load: () => UpdatePromptPreferences
  save: (prefs: UpdatePromptPreferences) => void
  now?: () => number
  snoozeMs?: number
}

/**
 * Decides when the update popup may auto-open:
 * - at most once per version per app session for background checks;
 * - never for a skipped version (until a semver-newer one appears) or while that version is snoozed;
 * - always for an explicit manual "Check for updates".
 * Call `markPrompted` only after the window is actually shown.
 */
export class UpdatePromptGate {
  private readonly prompted = new Set<string>()
  private readonly now: () => number
  private readonly snoozeMs: number

  constructor(private readonly deps: UpdatePromptGateDeps) {
    this.now = deps.now ?? Date.now
    this.snoozeMs = deps.snoozeMs ?? UPDATE_PROMPT_SNOOZE_MS
  }

  private key(version: string): string {
    return normalizeSemver(version) ?? version.trim()
  }

  private read(): UpdatePromptPreferences {
    try {
      return parseUpdatePromptPreferences(this.deps.load()) ?? {}
    } catch {
      return {}
    }
  }

  private write(prefs: UpdatePromptPreferences): void {
    try {
      this.deps.save(prefs)
    } catch {
      /* persistence is best-effort; never break the update flow */
    }
  }

  hasPromptedThisSession(version: string): boolean {
    return this.prompted.has(this.key(version))
  }

  isSkipped(version: string): boolean {
    return isVersionSkipped(version, this.read().skippedVersion)
  }

  evaluate(version: string, opts: { manual: boolean }): PromptGateDecision {
    const prefs = this.read()
    const wasSkipped = isVersionSkipped(version, prefs.skippedVersion)
    if (opts.manual) return { show: true, reason: 'manual-check', wasSkipped }
    if (wasSkipped) return { show: false, reason: 'skipped', wasSkipped: true }
    if (this.hasPromptedThisSession(version)) return { show: false, reason: 'already-prompted', wasSkipped: false }
    if (
      prefs.snoozedVersion &&
      prefs.snoozedUntil !== undefined &&
      isSameVersion(version, prefs.snoozedVersion) &&
      this.now() < prefs.snoozedUntil
    ) {
      return { show: false, reason: 'snoozed', wasSkipped: false }
    }
    return { show: true, reason: 'new-version', wasSkipped: false }
  }

  markPrompted(version: string): void {
    this.prompted.add(this.key(version))
  }

  /** "Remind me later" (also used when the window is closed via X): snooze this version; unskip if it was skipped. */
  remindLater(version: string): void {
    const normalized = this.key(version)
    this.prompted.add(normalized)
    const prefs = this.read()
    const next: UpdatePromptPreferences = {
      ...prefs,
      snoozedVersion: normalized,
      snoozedUntil: this.now() + this.snoozeMs
    }
    if (isSameVersion(normalized, prefs.skippedVersion)) delete next.skippedVersion
    this.write(next)
  }

  /** "Skip this version": suppress this exact version and older ones until something newer ships. */
  skipVersion(version: string): void {
    const normalized = this.key(version)
    this.prompted.add(normalized)
    const prefs = this.read()
    const next: UpdatePromptPreferences = { ...prefs, skippedVersion: normalized }
    if (isSameVersion(normalized, prefs.snoozedVersion)) {
      delete next.snoozedVersion
      delete next.snoozedUntil
    }
    this.write(next)
  }

  /** Clear a skip entry for `version` (e.g. when the user chooses to install it). */
  clearSkip(version: string): void {
    const prefs = this.read()
    if (!isSameVersion(version, prefs.skippedVersion)) return
    const next = { ...prefs }
    delete next.skippedVersion
    this.write(next)
  }
}
