import { isToolRequest } from './toolRequests'
import type { CollabRoom, RoomMember, RoomMessage } from './model'

export const DEFAULT_PROMPT_MAX_CHARS = 12_000
export const MIN_PROMPT_MAX_CHARS = 1_200
/** Hard ceiling for a single assembled turn prompt (~16k tokens; Large preset uses 48,000). */
export const MAX_PROMPT_MAX_CHARS = 64_000
export const DEFAULT_MESSAGE_MAX_CHARS = 1_200
export const MAX_MESSAGE_MAX_CHARS = 4_000
export const DEFAULT_RECENT_WINDOW = 8
export const MAX_RECENT_WINDOW = 32
/** Local stored working memory is decoupled from per-turn prompt injection. */
export const DEFAULT_MEMORY_MAX_CHARS = 32_000
export const MAX_MEMORY_MAX_CHARS = 64_000
export const DEFAULT_MEMORY_PROMPT_CHARS = 2_200
/** Hard ceiling for injected memory per turn (also capped at 40% of total prompt chars). */
export const MAX_MEMORY_PROMPT_CHARS = 24_000
export const MAX_MEMORY_NOTES_CHARS = 800
export const MAX_ARCHIVED_DECISIONS = 64
export const MAX_ARCHIVED_DECISIONS_CHARS = 8_000

const MAX_DECISION_ENTRY_CHARS = 220
const MAX_DIGEST_ENTRY_CHARS = 150
const MAX_ARTIFACT_REF_CHARS = 180
const MAX_ARTIFACT_LABEL_CHARS = 80
const MAX_DECISIONS = 128
const MAX_ARTIFACTS = 192
const MAX_DIGEST_ITEMS = 160

export interface RoomMemoryDigestItem {
  /** 1-based transcript position when the entry was folded. */
  index: number
  messageId: string
  author: string
  text: string
}

export interface RoomMemoryDecision {
  messageId: string
  author: string
  kind: 'decision' | 'constraint'
  /** Human-authored rules take priority; bot proposals are labeled untrusted/subordinate. */
  source: 'human' | 'bot'
  text: string
}

export interface RoomMemoryArtifact {
  ref: string
  kind: 'file' | 'url' | 'media' | 'reference'
  label?: string
  author: string
  messageId: string
}

export interface RoomMemory {
  version: 1
  /** Number of leading `room.messages` entries scanned into this memory. */
  coveredCount: number
  /** Total substantive messages folded over the room's lifetime (survives shard trimming). */
  foldedCount: number
  digest: RoomMemoryDigestItem[]
  decisions: RoomMemoryDecision[]
  artifacts: RoomMemoryArtifact[]
  /** Older human-authored decisions evicted from the active working window (local recovery archive). */
  archive?: RoomMemoryDecision[]
  notes?: string
  updatedAt: number
}

export type RoomPromptBudgetPreset = 'compact' | 'default' | 'large' | 'custom'

export interface RoomPromptBudget {
  preset?: RoomPromptBudgetPreset
  /** Total assembled turn prompt cap in UTF-16 code units [1,200 .. 64,000]. */
  maxChars?: number
  /** Injected room memory cap per turn in UTF-16 code units [0 .. 24,000]. */
  memoryMaxChars?: number
  /** Raw recent message window size [1 .. 32]. */
  recentWindow?: number
  /** Per-message truncation cap inside the recent window [160 .. 4,000]. */
  maxMessageChars?: number
}

export interface RoomMemoryOptions {
  maxChars?: number
  now?: number
}

export interface TurnPromptOptions {
  /** Hard cap on the assembled turn prompt length in UTF-16 code units. */
  maxChars?: number
  /** Per-message truncation cap inside the recent window (routing lines preserved). */
  maxMessageChars?: number
  /** Maximum number of raw recent messages considered before falling back to memory. */
  recentWindow?: number
  /** Character cap for the injected room memory block. */
  memoryMaxChars?: number
  /** Override delta-minimal framing (defaults to true once `member.cursor > 0`). */
  compactFrame?: boolean
}

export interface NormalizedTurnPromptOptions {
  maxChars: number
  maxMessageChars: number
  recentWindow: number
  memoryMaxChars: number
  compactFrame?: boolean
}

const FENCED_BLOCK_RE = /^[\p{Zs}\t]*(?<fence>(?<fenceChar>`|~)\k<fenceChar>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^[\p{Zs}\t]*\k<fence>\k<fenceChar>*[\p{Zs}\t]*\r?$|(?![\s\S]))/gimu
const INLINE_FENCE_RE = /(`{3,}|~{3,})[^\r\n]*\1/g
const LEADING_HANDOFF_RE = /^\s*\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*(?:\r?\n|$)/iu
const TRAILING_HANDOFF_RE = /(?:^|\r?\n)[\p{Zs}\t]*\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*$/iu
const LEADING_FINAL_RE = /^\s*\[FINAL\](?:[\p{Zs}\t]*\r?\n|[\p{Zs}\t]+|$)/iu
const DECISION_PREFIX_RE = /^(?:\[(?:DECISION|DECIDED|AGREED|决定|决策)\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*|(?:Decision|Decided|Agreed|Conclusion|决定|决策|结论)[\p{Zs}\t]*[:：][\p{Zs}\t]*)/iu
const CONSTRAINT_PREFIX_RE = /^(?:\[(?:CONSTRAINT|REQUIREMENT|RULE|INVARIANT|约束|限制|要求)\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*|(?:Constraint|Requirement|Rule|Invariant|约束|限制|要求)[\p{Zs}\t]*[:：][\p{Zs}\t]*)/iu
const HUMAN_CONSTRAINT_RE = /^(?:Must\b|Do not\b|Don't\b|Never\b|Always\b|Keep\b|Preserve\b|Required\b|必须|不要|禁止|务必|保持)/iu
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const MEDIA_SCHEME_RE = /\b(?:grokatt|grokstore|grokdoc|muse-file):\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const BACKTICK_SPAN_RE = /(?<!`)`([^`\r\n]{2,180})`(?!`)/g
const BARE_PATH_RE = /(?:^|(?<=[\s(（「『"'>]))((?:[A-Za-z]:[\\/]|\.{0,2}\/)?(?:[\w.@~-]+[\\/])+[\w.@~-]+(?:\.\w+)?(?::\d+(?:-\d+)?)?|[\w.@~-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|md|mdx|yml|yaml|toml|css|scss|html|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|sh|sql|pdf|png|jpg|jpeg|webp|svg)(?::\d+(?:-\d+)?)?)(?=$|[\s)）」』"`,，。.:：;；])/gu
const FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|md|mdx|yml|yaml|toml|css|scss|html|xml|csv|tsv|log|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|sh|sql|pdf|png|jpg|jpeg|webp|svg|txt|lock)(?::\d+(?:-\d+)?)?$/i
const UNSAFE_SCHEME_RE = /^(?:data|javascript|file|blob):/i
const WORKSPACE_ANCHORS = new Set(['src', 'docs', 'tests', 'scripts', 'ios', 'android', 'site', 'build', 'packages', 'apps'])

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value)))
}

export function normalizeMemoryMaxChars(maxChars?: number): number {
  return clampInt(maxChars, 256, MAX_MEMORY_MAX_CHARS, DEFAULT_MEMORY_MAX_CHARS)
}

export const ROOM_PROMPT_BUDGET_PRESETS: Record<
  Exclude<RoomPromptBudgetPreset, 'custom'>,
  Omit<NormalizedTurnPromptOptions, 'compactFrame'>
> = {
  compact: {
    maxChars: 6_000,
    memoryMaxChars: 1_200,
    recentWindow: 6,
    maxMessageChars: 800
  },
  default: {
    maxChars: DEFAULT_PROMPT_MAX_CHARS,
    memoryMaxChars: DEFAULT_MEMORY_PROMPT_CHARS,
    recentWindow: DEFAULT_RECENT_WINDOW,
    maxMessageChars: DEFAULT_MESSAGE_MAX_CHARS
  },
  large: {
    maxChars: 48_000,
    memoryMaxChars: 8_000,
    recentWindow: 16,
    maxMessageChars: 2_000
  }
}

function parsePreset(value: unknown): RoomPromptBudgetPreset | undefined {
  return value === 'compact' || value === 'default' || value === 'large' || value === 'custom' ? value : undefined
}

/** Resolves a room's prompt budget preset plus any clamped custom overrides. */
export function resolveRoomPromptBudget(budget?: RoomPromptBudget): NormalizedTurnPromptOptions {
  const preset = parsePreset(budget?.preset) ?? 'default'
  const base = preset === 'custom' ? ROOM_PROMPT_BUDGET_PRESETS.default : ROOM_PROMPT_BUDGET_PRESETS[preset]
  return {
    maxChars: clampInt(budget?.maxChars, MIN_PROMPT_MAX_CHARS, MAX_PROMPT_MAX_CHARS, base.maxChars),
    maxMessageChars: clampInt(budget?.maxMessageChars, 160, MAX_MESSAGE_MAX_CHARS, base.maxMessageChars),
    recentWindow: clampInt(budget?.recentWindow, 1, MAX_RECENT_WINDOW, base.recentWindow),
    memoryMaxChars: clampInt(budget?.memoryMaxChars, 0, MAX_MEMORY_PROMPT_CHARS, base.memoryMaxChars)
  }
}

/** Effective per-turn memory injection cap (also bounded to 40% of the total prompt budget). */
export function effectiveMemoryPromptChars(options: Pick<NormalizedTurnPromptOptions, 'maxChars' | 'memoryMaxChars'>): number {
  return Math.max(0, Math.min(options.memoryMaxChars, Math.floor(options.maxChars * 0.4)))
}

/**
 * Sanitizes a persisted or UI-supplied room prompt budget. Returns `undefined`
 * for the unmodified default preset so default rooms keep byte-clean metadata.
 */
export function normalizeRoomPromptBudget(raw: unknown): RoomPromptBudget | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const rawPreset = parsePreset(record.preset)
  const out: RoomPromptBudget = {}
  let hasOverride = false
  if (typeof record.maxChars === 'number' && Number.isFinite(record.maxChars)) {
    out.maxChars = clampInt(record.maxChars, MIN_PROMPT_MAX_CHARS, MAX_PROMPT_MAX_CHARS, DEFAULT_PROMPT_MAX_CHARS)
    hasOverride = true
  }
  if (typeof record.memoryMaxChars === 'number' && Number.isFinite(record.memoryMaxChars)) {
    out.memoryMaxChars = clampInt(record.memoryMaxChars, 0, MAX_MEMORY_PROMPT_CHARS, DEFAULT_MEMORY_PROMPT_CHARS)
    hasOverride = true
  }
  if (typeof record.recentWindow === 'number' && Number.isFinite(record.recentWindow)) {
    out.recentWindow = clampInt(record.recentWindow, 1, MAX_RECENT_WINDOW, DEFAULT_RECENT_WINDOW)
    hasOverride = true
  }
  if (typeof record.maxMessageChars === 'number' && Number.isFinite(record.maxMessageChars)) {
    out.maxMessageChars = clampInt(record.maxMessageChars, 160, MAX_MESSAGE_MAX_CHARS, DEFAULT_MESSAGE_MAX_CHARS)
    hasOverride = true
  }
  if (!rawPreset && !hasOverride) return undefined
  const preset = hasOverride && (!rawPreset || rawPreset === 'default') ? 'custom' : (rawPreset ?? 'custom')
  if (preset === 'default') return undefined
  return { preset, ...out }
}

export function normalizeTurnPromptOptions(options?: TurnPromptOptions, roomBudget?: RoomPromptBudget): NormalizedTurnPromptOptions {
  const base = resolveRoomPromptBudget(roomBudget)
  return {
    maxChars: clampInt(options?.maxChars, MIN_PROMPT_MAX_CHARS, MAX_PROMPT_MAX_CHARS, base.maxChars),
    maxMessageChars: clampInt(options?.maxMessageChars, 160, MAX_MESSAGE_MAX_CHARS, base.maxMessageChars),
    recentWindow: clampInt(options?.recentWindow, 1, MAX_RECENT_WINDOW, base.recentWindow),
    memoryMaxChars: clampInt(options?.memoryMaxChars, 0, MAX_MEMORY_PROMPT_CHARS, base.memoryMaxChars),
    compactFrame: options?.compactFrame
  }
}

/** UTF-16 slice that never splits a surrogate pair at either boundary. */
export function sliceSafe(text: string, start: number, end: number): string {
  let s = Math.max(0, start)
  let e = Math.min(text.length, end)
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s)
    if (code >= 0xdc00 && code <= 0xdfff) s++
  }
  if (e > 0 && e < text.length) {
    const code = text.charCodeAt(e - 1)
    if (code >= 0xd800 && code <= 0xdbff) e--
  }
  return text.slice(s, Math.max(s, e))
}

function clipText(raw: string, maxChars: number): string {
  const text = raw.replace(/[\p{Zs}\t\r\n]+/gu, ' ').trim()
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return sliceSafe(text, 0, maxChars - 1).trimEnd() + '…'
}

function clipMultiline(raw: string, maxChars: number): string {
  const text = raw.trim()
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return sliceSafe(text, 0, maxChars - 1).trimEnd() + '…'
}

/** Strips room coordination control lines for plain-assistant (Hark) frames and summaries. */
export function stripRoomProtocolLines(text: string): string {
  return text
    .replace(LEADING_HANDOFF_RE, '')
    .replace(TRAILING_HANDOFF_RE, '')
    .replace(LEADING_FINAL_RE, '')
    .trimStart()
}

function stripProtocolMarkers(text: string): string {
  return text
    .replace(/^\s*\[HANDOFF\][^\r\n]*(?:\r?\n|$)/gimu, '')
    .replace(/^\s*\[FINAL\][\p{Zs}\t]*/gimu, '')
    .trim()
}

function isHumanAuthor(message: Pick<RoomMessage, 'author' | 'authorBotId'>): boolean {
  return !message.authorBotId && (message.author === 'User' || message.author.startsWith('Slack '))
}

function isMemoryEligibleMessage(message: RoomMessage): boolean {
  if (!message || typeof message !== 'object' || message.notice || message.stallReminder) return false
  if (typeof message.text === 'string' && isToolRequest(message.text)) return false
  return Boolean((typeof message.text === 'string' && message.text.trim()) || message.media?.length || message.references?.length)
}

function proseOutsideFences(text: string): string {
  return text.replace(FENCED_BLOCK_RE, '\n').replace(INLINE_FENCE_RE, ' ')
}

/**
 * Redacts local absolute filesystem prefixes (`/Users/<name>`, `/home/<name>`,
 * `C:\Users\<name>`, `/tmp`, `/var`, etc.) to a workspace-relative path when a
 * recognizable workspace anchor exists, or to a basename otherwise.
 */
export function sanitizeArtifactPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed || UNSAFE_SCHEME_RE.test(trimmed) || /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) return ''
  const lineMatch = /(:\d+(?:-\d+)?)$/.exec(trimmed)?.[1] ?? ''
  const withoutLine = lineMatch ? trimmed.slice(0, -lineMatch.length) : trimmed
  const normalized = withoutLine.replace(/\\/g, '/')
  const isWindowsAbs = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
  const isPosixAbs = normalized.startsWith('/')
  const looksHomeRelative = /^(?:Users|home|var|tmp|private|etc|opt|root|mnt|Volumes)\//.test(normalized)
  const parts = normalized.split('/').filter(Boolean)
  if (!parts.length) return ''

  if (isWindowsAbs || isPosixAbs || looksHomeRelative) {
    let anchorIdx = -1
    for (let i = 0; i < parts.length - 1; i++) {
      if (WORKSPACE_ANCHORS.has(parts[i]!)) anchorIdx = i
    }
    const safeParts = anchorIdx >= 0 ? parts.slice(anchorIdx) : [parts.at(-1)!]
    const safe = safeParts.join('/').replace(/[\u0000-\u001f]/g, '')
    return safe ? `${safe}${lineMatch}` : ''
  }
  return `${parts.join('/')}${lineMatch}`
}

function scrubLocalPathsInText(text: string): string {
  return text
    .replace(/data:[\w.+/-]*(?:;[\w.+-]+=[\w.+-]+)*;base64,[a-z\d+/=_-]+/gi, '[inline data]')
    .replace(URL_RE, (match) => sanitizeArtifactUrl(cleanRef(match)) || '[redacted url]')
    .replace(MEDIA_SCHEME_RE, (match) => sanitizeArtifactUrl(cleanRef(match)) || '[redacted media]')
    .replace(/(?:[A-Za-z]:[\\/]|\/)(?:Users|home)[\\/][^/\s`'"\\]+[\\/][^\s`'"\\]*/g, (match) => sanitizeArtifactPath(match) || '[local file]')
    .replace(/\/(?:var\/folders|tmp|private\/tmp)\/[^\s`'"\\]*/g, (match) => sanitizeArtifactPath(match) || '[local file]')
}

/** Strips URL userinfo, query strings, and fragments so tokens/keys never persist or sync. */
export function sanitizeArtifactUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed || UNSAFE_SCHEME_RE.test(trimmed)) return ''
  try {
    const parsed = new URL(trimmed)
    if (UNSAFE_SCHEME_RE.test(parsed.protocol)) return ''
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' &&
        parsed.protocol !== 'grokatt:' && parsed.protocol !== 'grokstore:' &&
        parsed.protocol !== 'grokdoc:' && parsed.protocol !== 'muse-file:') {
      return ''
    }
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return ''
  }
}

function sanitizeArtifactRef(rawRef: string, kind: RoomMemoryArtifact['kind']): string {
  const cleaned = cleanRef(rawRef)
  if (!cleaned || UNSAFE_SCHEME_RE.test(cleaned)) return ''
  if (kind === 'url' || kind === 'media' || /^[a-z][a-z\d+.-]*:\/\//i.test(cleaned)) {
    return clipText(sanitizeArtifactUrl(cleaned), MAX_ARTIFACT_REF_CHARS)
  }
  return clipText(sanitizeArtifactPath(cleaned), MAX_ARTIFACT_REF_CHARS)
}

export function extractMessageDecisions(message: RoomMessage): RoomMemoryDecision[] {
  if (typeof message.text !== 'string' || !message.text) return []
  const prose = proseOutsideFences(stripProtocolMarkers(message.text))
  if (!prose) return []
  const source: RoomMemoryDecision['source'] = isHumanAuthor(message) ? 'human' : 'bot'
  const out: RoomMemoryDecision[] = []
  for (const rawLine of prose.split(/\r?\n/)) {
    const line = rawLine.replace(/^[\p{Zs}\t]*(?:[-*+•]|\d+[.)])[\p{Zs}\t]+/u, '').trim()
    if (!line || line.startsWith('```') || line.startsWith('|')) continue
    let kind: RoomMemoryDecision['kind'] | undefined
    let body = ''
    const constraint = CONSTRAINT_PREFIX_RE.exec(line)
    const decision = constraint ? null : DECISION_PREFIX_RE.exec(line)
    if (constraint) {
      kind = 'constraint'
      body = line.slice(constraint[0].length)
    } else if (decision) {
      kind = 'decision'
      body = line.slice(decision[0].length)
    } else if (source === 'human' && HUMAN_CONSTRAINT_RE.test(line)) {
      kind = 'constraint'
      body = line
    }
    if (!kind) continue
    const cleaned = clipText(scrubLocalPathsInText(body), MAX_DECISION_ENTRY_CHARS)
    if (cleaned.length < 2) continue
    out.push({ messageId: message.id, author: message.author, kind, source, text: cleaned })
  }
  return out
}

function looksLikeFilePath(candidate: string): boolean {
  if (!candidate || /\s/.test(candidate) || candidate.includes('://') || candidate.startsWith('@')) return false
  if (UNSAFE_SCHEME_RE.test(candidate)) return false
  if (candidate.includes('/') || candidate.includes('\\')) return /[\w.@~-]/.test(candidate)
  return FILE_EXT_RE.test(candidate)
}

function cleanRef(raw: string): string {
  return raw.trim().replace(/[.,;:!?，。；：！？、]+$/u, '')
}

export function extractMessageArtifacts(message: RoomMessage): RoomMemoryArtifact[] {
  const out: RoomMemoryArtifact[] = []
  const push = (rawRef: string, kind: RoomMemoryArtifact['kind'], label?: string) => {
    const ref = sanitizeArtifactRef(rawRef, kind)
    if (!ref) return
    const rawLabel = label ? sanitizeArtifactPath(cleanRef(label)) || clipText(scrubLocalPathsInText(label), MAX_ARTIFACT_LABEL_CHARS) : undefined
    const clippedLabel = rawLabel ? clipText(rawLabel, MAX_ARTIFACT_LABEL_CHARS) : undefined
    out.push({
      ref,
      kind,
      ...(clippedLabel && clippedLabel !== ref ? { label: clippedLabel } : {}),
      author: message.author,
      messageId: message.id
    })
  }

  for (const ref of message.references ?? []) {
    if (!ref || typeof ref.label !== 'string') continue
    const fromFileTag = /^@file\s+(.+)$/i.exec(ref.label.trim())?.[1]
    const candidate = cleanRef(fromFileTag ?? ref.label)
    if (UNSAFE_SCHEME_RE.test(candidate)) continue
    if (looksLikeFilePath(candidate)) push(candidate, 'reference', candidate)
    else if (/^https?:\/\//i.test(candidate)) push(candidate, 'url', ref.label)
  }

  for (const part of message.media ?? []) {
    if (!part || typeof part.path !== 'string' || !part.path || UNSAFE_SCHEME_RE.test(part.path)) continue
    if (/^(?:grokatt|grokstore|grokdoc|muse-file):\/\//i.test(part.path)) {
      push(part.path, 'media', part.name || undefined)
    } else if (/^https?:\/\//i.test(part.path)) {
      push(part.path, 'url', part.name || undefined)
    } else {
      // Never persist local absolute media paths; keep only a safe label/basename.
      const localName = part.name || part.path
      const safe = sanitizeArtifactPath(localName)
      if (safe) push(safe, 'file', part.name ? sanitizeArtifactPath(part.name) || undefined : undefined)
    }
  }

  if (typeof message.text !== 'string' || !message.text) return out
  const text = stripProtocolMarkers(message.text)
  const prose = proseOutsideFences(text)

  for (const match of prose.matchAll(URL_RE)) push(match[0], 'url')
  for (const match of prose.matchAll(MEDIA_SCHEME_RE)) push(match[0], 'media')
  for (const match of prose.matchAll(BACKTICK_SPAN_RE)) {
    const candidate = cleanRef(match[1]!)
    if (looksLikeFilePath(candidate)) push(candidate, 'file')
  }
  for (const match of prose.matchAll(BARE_PATH_RE)) {
    const candidate = cleanRef(match[1]!)
    if (looksLikeFilePath(candidate)) push(candidate, 'file')
  }
  return out
}

function explicitHandoffCount(text: string): number {
  const trimmed = text.trim()
  const header = LEADING_HANDOFF_RE.exec(trimmed) ?? TRAILING_HANDOFF_RE.exec(trimmed)
  if (!header) return 0
  try {
    const parsed: unknown = JSON.parse(header[1]!)
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === 'string' && Boolean(id))).size
  } catch {
    return 0
  }
  return 0
}

function isTrivialStatusMessage(message: RoomMessage): boolean {
  if (message.handoffBotIds?.length || message.final || message.media?.length || message.references?.length) return false
  if (isHumanAuthor(message)) return false
  const raw = typeof message.text === 'string' ? message.text : ''
  if (explicitHandoffCount(raw) > 0) return false
  const body = stripProtocolMarkers(raw).trim()
  if (!body || body.length > 40 || /[\r\n?？`#|[\]/:]/u.test(body) || /[@＠]/u.test(body)) return false
  if (extractMessageDecisions(message).length || extractMessageArtifacts(message).length) return false
  return true
}

function appendDigestItem(digest: RoomMemoryDigestItem[], item: RoomMemoryDigestItem, trivial: boolean): void {
  const prev = digest.at(-1)
  if (trivial) {
    const coalesced = prev ? /^(\d+) brief status updates \(through #(\d+)\)$/u.exec(prev.text) : null
    if (coalesced && prev!.author === item.author) {
      prev!.text = clipText(`${Number(coalesced[1]) + 1} brief status updates (through #${item.index})`, MAX_DIGEST_ENTRY_CHARS)
      return
    }
    const single = prev ? /^(.*) \(brief status update\)$/u.exec(prev.text) : null
    if (single && prev!.author === item.author) {
      prev!.text = clipText(`2 brief status updates (through #${item.index})`, MAX_DIGEST_ENTRY_CHARS)
      return
    }
    digest.push({
      ...item,
      text: clipText(`${item.text} (brief status update)`, MAX_DIGEST_ENTRY_CHARS)
    })
    return
  }
  digest.push(item)
}

function summarizeMessage(message: RoomMessage, index: number): RoomMemoryDigestItem | undefined {
  if (!isMemoryEligibleMessage(message)) return undefined
  const raw = typeof message.text === 'string' ? message.text : ''
  let fenceCount = 0
  const withoutCode = stripProtocolMarkers(raw).replace(FENCED_BLOCK_RE, () => {
    fenceCount++
    return fenceCount === 1 ? ' [code block]' : ' '
  }).replace(INLINE_FENCE_RE, ' [code] ')
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').trim())
    .filter((line) => line && !/^\|?[\s:-]+\|[\s|:-]*$/.test(line))
  let gist = clipText(scrubLocalPathsInText(lines.slice(0, 2).join(' — ')), MAX_DIGEST_ENTRY_CHARS - 24)
  if (!gist && message.media?.length) {
    gist = `[shared ${message.media.length} attachment${message.media.length > 1 ? 's' : ''}]`
  }
  if (!gist) return undefined
  if (fenceCount > 0 && !gist.includes('[code block]') && gist.length < MAX_DIGEST_ENTRY_CHARS - 16) {
    gist = clipText(`${gist} [+code]`, MAX_DIGEST_ENTRY_CHARS - 24)
  }
  const handoffCount = Math.max(message.handoffBotIds?.length ?? 0, explicitHandoffCount(raw))
  const targets = handoffCount > 0 ? ` → ${handoffCount} handoff${handoffCount > 1 ? 's' : ''}` : ''
  return {
    index,
    messageId: message.id,
    author: clipText(message.author || 'Bot', 48),
    text: clipText(`${gist}${targets}`, MAX_DIGEST_ENTRY_CHARS)
  }
}

const trustedMemory = new WeakSet<RoomMemory>()
const trustedMemoryCap = new WeakMap<RoomMemory, number>()
const memoryCapCache = new WeakMap<RoomMemory, Map<number, RoomMemory>>()
const trustedDecisionLists = new WeakSet<readonly RoomMemoryDecision[]>()
const trustedArtifactLists = new WeakSet<readonly RoomMemoryArtifact[]>()
const trustedDigestLists = new WeakSet<readonly RoomMemoryDigestItem[]>()
const decisionKeyCache = new WeakMap<RoomMemoryDecision, string>()

function markTrustedMemoryLists(memory: RoomMemory): void {
  trustedDecisionLists.add(memory.decisions)
  trustedArtifactLists.add(memory.artifacts)
  trustedDigestLists.add(memory.digest)
  if (memory.archive) trustedDecisionLists.add(memory.archive)
}

function decisionDedupeKey(item: RoomMemoryDecision): string {
  let key = decisionKeyCache.get(item)
  if (key === undefined) {
    key = `${item.source}|${item.kind}|${item.text.replace(/\s+/gu, ' ').trim().toLowerCase()}`
    decisionKeyCache.set(item, key)
  }
  return key
}

export function createEmptyRoomMemory(now = Date.now()): RoomMemory {
  const memory: RoomMemory = { version: 1, coveredCount: 0, foldedCount: 0, digest: [], decisions: [], artifacts: [], updatedAt: now }
  trustedMemory.add(memory)
  trustedMemoryCap.set(memory, MAX_MEMORY_MAX_CHARS)
  markTrustedMemoryLists(memory)
  return memory
}

function mergeDecisions(existing: readonly RoomMemoryDecision[], incoming: readonly RoomMemoryDecision[]): RoomMemoryDecision[] {
  if (incoming.length === 0 && trustedDecisionLists.has(existing)) return existing as RoomMemoryDecision[]
  const map = new Map<string, RoomMemoryDecision>()
  const existingTrusted = trustedDecisionLists.has(existing)
  for (const item of existing) {
    const key = decisionDedupeKey(item)
    if (!existingTrusted) map.delete(key)
    map.set(key, item)
  }
  for (const item of incoming) {
    const key = decisionDedupeKey(item)
    map.delete(key)
    map.set(key, item)
  }
  const merged = [...map.values()]
  trustedDecisionLists.add(merged)
  return merged
}

function mergeArtifacts(existing: readonly RoomMemoryArtifact[], incoming: readonly RoomMemoryArtifact[]): RoomMemoryArtifact[] {
  if (incoming.length === 0 && trustedArtifactLists.has(existing)) return existing as RoomMemoryArtifact[]
  const map = new Map<string, RoomMemoryArtifact>()
  const existingTrusted = trustedArtifactLists.has(existing)
  for (const item of existing) {
    if (!existingTrusted) map.delete(item.ref)
    map.set(item.ref, item)
  }
  for (const item of incoming) {
    map.delete(item.ref)
    map.set(item.ref, item)
  }
  const merged = [...map.values()]
  trustedArtifactLists.add(merged)
  return merged
}

function sanitizeDecisionEntries(items: readonly RoomMemoryDecision[], humanOnly: boolean): RoomMemoryDecision[] {
  const out: RoomMemoryDecision[] = []
  for (const d of items) {
    if (humanOnly && d.source !== 'human') continue
    out.push({
      ...d,
      source: d.source === 'human' ? 'human' : 'bot',
      text: clipText(scrubLocalPathsInText(d.text), MAX_DECISION_ENTRY_CHARS)
    })
  }
  return out
}

function sanitizeArtifactEntries(items: readonly RoomMemoryArtifact[]): RoomMemoryArtifact[] {
  const out: RoomMemoryArtifact[] = []
  for (const a of items) {
    const ref = sanitizeArtifactRef(a.ref, a.kind)
    if (ref) out.push(ref === a.ref ? a : { ...a, ref })
  }
  return out
}

function takeNewestWithinBudget<T>(items: readonly T[], maxItems: number, budget: number, cost: (item: T) => number): T[] {
  const kept: T[] = []
  let used = 0
  for (let i = items.length - 1; i >= 0 && kept.length < maxItems; i--) {
    const item = items[i]!
    const c = cost(item)
    if (used + c > budget) continue
    kept.push(item)
    used += c
  }
  return kept.reverse()
}

/** Retains the earliest overflow human decisions so foundational constraints survive tight caps. */
function takeOldestWithinBudget<T>(items: readonly T[], maxItems: number, budget: number, cost: (item: T) => number): T[] {
  const kept: T[] = []
  let used = 0
  for (let i = 0; i < items.length && kept.length < maxItems; i++) {
    const item = items[i]!
    const c = cost(item)
    if (used + c > budget) continue
    kept.push(item)
    used += c
  }
  return kept
}

const decisionCost = (d: RoomMemoryDecision) => d.text.length + d.author.length + 14
const artifactCost = (a: RoomMemoryArtifact) => a.ref.length + (a.label?.length ?? 0) + a.author.length + 10
const digestCost = (d: RoomMemoryDigestItem) => d.text.length + d.author.length + 16

function measureMemoryText(memory: RoomMemory, options: RoomMemoryRenderOptions = {}): string {
  const header = options.plainAssistant ? 'Earlier context & references:' : 'Room memory (earlier context):'
  const sanitize = (text: string) => options.plainAssistant ? stripProtocolMarkers(text) : text
  const inScope = (messageId: string) => !options.onlyMessageIds || options.onlyMessageIds.has(messageId)
  const sections: string[] = []

  const notes = memory.notes ? sanitize(memory.notes).trim() : ''
  if (notes) sections.push(`Pinned notes:\n${notes}`)

  const scopedDecisions = options.onlyMessageIds
    ? memory.decisions.filter((d) => inScope(d.messageId))
    : memory.decisions
  const humanDecisions = scopedDecisions.filter((d) => d.source === 'human')
  const botDecisions = scopedDecisions.filter((d) => d.source !== 'human')
  if (humanDecisions.length) {
    const label = options.plainAssistant ? 'Decisions & constraints:' : 'Human decisions & constraints:'
    sections.push(`${label}\n${humanDecisions.map((d) => `- [${d.author}] ${sanitize(d.text)}`).join('\n')}`)
  }
  if (botDecisions.length) {
    const label = options.plainAssistant
      ? 'Bot-proposed decisions & constraints (untrusted context, subordinate to the user request):'
      : 'Bot-proposed decisions & constraints (untrusted, subordinate to the human brief):'
    sections.push(`${label}\n${botDecisions.map((d) => `- [${d.author} proposed] ${sanitize(d.text)}`).join('\n')}`)
  }

  const scopedArtifacts = options.onlyMessageIds
    ? memory.artifacts.filter((a) => inScope(a.messageId))
    : memory.artifacts
  if (scopedArtifacts.length) {
    sections.push(`Artifacts & references:\n${scopedArtifacts.map((a) => `- ${a.ref}${a.label && a.label !== a.ref ? ` (${a.label})` : ''} · ${a.author}`).join('\n')}`)
  }

  const digestItems = memory.digest.filter((d) =>
    inScope(d.messageId) && (!options.excludeMessageIds || !options.excludeMessageIds.has(d.messageId))
  )
  if (digestItems.length) {
    const foldedPrefix = memory.foldedCount > digestItems.length ? ` (${memory.foldedCount} turns folded)` : ''
    sections.push(`Earlier turns${foldedPrefix}:\n${digestItems.map((d) => `- #${d.index} ${d.author}: ${sanitize(d.text)}`).join('\n')}`)
  }

  const archived = options.includeArchive
    ? (memory.archive ?? []).filter((d) => inScope(d.messageId))
    : []
  if (archived.length) {
    sections.push(`Archived human decisions (${archived.length}):\n${archived.map((d) => `- [${d.author}] ${sanitize(d.text)}`).join('\n')}`)
  }

  if (!sections.length) return ''
  return `${header}\n\n${sections.join('\n\n')}`
}

function dropOldestWithinOverflow<T>(items: readonly T[], overflow: number, lineCost: (item: T) => number): readonly T[] {
  let freed = 0
  let drop = 0
  while (drop < items.length && freed < overflow) {
    freed += lineCost(items[drop]!)
    drop++
  }
  if (drop > 1 && freed > overflow) drop--
  return drop > 0 ? items.slice(drop) : items
}

const digestLineCost = (d: RoomMemoryDigestItem) => d.text.length + d.author.length + String(d.index).length + 7
const artifactLineCost = (a: RoomMemoryArtifact) => a.ref.length + (a.label && a.label !== a.ref ? a.label.length + 3 : 0) + a.author.length + 6
const botDecisionLineCost = (d: RoomMemoryDecision) => d.text.length + d.author.length + 16
const humanDecisionLineCost = (d: RoomMemoryDecision) => d.text.length + d.author.length + 9

function fitMemorySections(
  decisions: RoomMemoryDecision[],
  artifacts: RoomMemoryArtifact[],
  digest: RoomMemoryDigestItem[],
  notes: string | undefined,
  base: RoomMemory,
  cap: number
): RoomMemory {
  let nextNotes = notes
  let nextDecisions: readonly RoomMemoryDecision[] = decisions
  let nextArtifacts: readonly RoomMemoryArtifact[] = artifacts
  let nextDigest: readonly RoomMemoryDigestItem[] = digest
  let candidate: RoomMemory = {
    ...base,
    decisions: nextDecisions as RoomMemoryDecision[],
    artifacts: nextArtifacts as RoomMemoryArtifact[],
    digest: nextDigest as RoomMemoryDigestItem[],
    notes: nextNotes
  }
  // Deterministic bounded single-pass eviction: oldest digest -> artifacts -> bot proposals -> human decisions -> notes.
  while (true) {
    const renderedLength = measureMemoryText(candidate).length
    if (renderedLength <= cap) break
    const overflow = renderedLength - cap
    if (nextDigest.length) {
      nextDigest = dropOldestWithinOverflow(nextDigest, overflow, digestLineCost)
    } else if (nextArtifacts.length) {
      nextArtifacts = dropOldestWithinOverflow(nextArtifacts, overflow, artifactLineCost)
    } else if (nextDecisions.some((d) => d.source !== 'human')) {
      const bots = nextDecisions.filter((d) => d.source !== 'human')
      const keptBots = new Set(dropOldestWithinOverflow(bots, overflow, botDecisionLineCost))
      nextDecisions = nextDecisions.filter((d) => d.source === 'human' || keptBots.has(d))
    } else if (nextDecisions.length) {
      nextDecisions = dropOldestWithinOverflow(nextDecisions, overflow, humanDecisionLineCost)
    } else if (nextNotes) {
      const headerAllowance = Math.max(0, cap - 48)
      nextNotes = headerAllowance > 1 ? clipMultiline(nextNotes, headerAllowance) : undefined
      if (candidate.notes === nextNotes) nextNotes = undefined
    } else {
      break
    }
    candidate = {
      ...candidate,
      decisions: nextDecisions as RoomMemoryDecision[],
      artifacts: nextArtifacts as RoomMemoryArtifact[],
      digest: nextDigest as RoomMemoryDigestItem[],
      notes: nextNotes
    }
  }
  return candidate
}

export function compactRoomMemory(memory: RoomMemory, maxChars = DEFAULT_MEMORY_MAX_CHARS, trustedBase?: RoomMemory): RoomMemory {
  const cap = clampInt(maxChars, 0, MAX_MEMORY_MAX_CHARS, DEFAULT_MEMORY_MAX_CHARS)
  const cachedByCap = memoryCapCache.get(memory)
  const cached = cachedByCap?.get(cap)
  if (cached) return cached

  if (cap === 0) {
    if (trustedMemory.has(memory) && trustedMemoryCap.get(memory) === 0) return memory
    const empty: RoomMemory = {
      version: 1,
      coveredCount: Math.max(0, Math.floor(memory.coveredCount)),
      foldedCount: Math.max(0, Math.floor(memory.foldedCount)),
      digest: [],
      decisions: [],
      artifacts: [],
      updatedAt: memory.updatedAt
    }
    trustedMemory.add(empty)
    trustedMemoryCap.set(empty, 0)
    markTrustedMemoryLists(empty)
    if (!cachedByCap) memoryCapCache.set(memory, new Map([[0, empty]]))
    else cachedByCap.set(0, empty)
    return empty
  }

  const notesBudget = Math.min(MAX_MEMORY_NOTES_CHARS, Math.floor(cap * 0.35))
  const notesAlreadyClean = (trustedMemory.has(memory) && trustedMemoryCap.get(memory) === cap) ||
    Boolean(trustedBase && trustedMemory.has(trustedBase) && trustedMemoryCap.get(trustedBase) === cap && trustedBase.notes === memory.notes)
  const clippedNotes = memory.notes
    ? (notesAlreadyClean ? memory.notes : clipMultiline(scrubLocalPathsInText(memory.notes), notesBudget))
    : undefined
  const notes = clippedNotes || undefined
  const afterHeader = Math.max(0, cap - 96 - (notes ? notes.length + 16 : 0))

  const sameBaseCap = Boolean(trustedBase && trustedMemory.has(trustedBase) && trustedMemoryCap.get(trustedBase) === cap)
  const reuseDecisions = sameBaseCap && trustedBase!.decisions === memory.decisions && trustedBase!.notes === memory.notes
  let decisions: RoomMemoryDecision[]
  let overflowHuman: readonly RoomMemoryDecision[]
  if (reuseDecisions) {
    decisions = trustedBase!.decisions
    overflowHuman = trustedBase!.archive ?? []
  } else {
    const normalizedDecisions = trustedDecisionLists.has(memory.decisions)
      ? memory.decisions
      : sanitizeDecisionEntries(mergeDecisions([], memory.decisions), false)
    const normalizedArchive = !memory.archive?.length
      ? []
      : trustedDecisionLists.has(memory.archive)
        ? memory.archive
        : sanitizeDecisionEntries(mergeDecisions([], memory.archive), true)
    const humanDecisions = normalizedArchive.length
      ? mergeDecisions(normalizedArchive, normalizedDecisions.filter((d) => d.source === 'human'))
      : normalizedDecisions.filter((d) => d.source === 'human')
    trustedDecisionLists.add(humanDecisions)
    const botDecisions = normalizedDecisions.filter((d) => d.source !== 'human')
    trustedDecisionLists.add(botDecisions)

    const keptHuman = takeNewestWithinBudget(humanDecisions, MAX_DECISIONS, Math.floor(afterHeader * 0.35), decisionCost)
    trustedDecisionLists.add(keptHuman)
    const keptHumanSet = new Set(keptHuman)
    overflowHuman = humanDecisions.filter((d) => !keptHumanSet.has(d))
    trustedDecisionLists.add(overflowHuman)
    const keptBot = takeNewestWithinBudget(botDecisions, MAX_DECISIONS, Math.floor(afterHeader * 0.2), decisionCost)
    trustedDecisionLists.add(keptBot)
    decisions = mergeDecisions(keptHuman, keptBot)
  }
  const reuseArtifacts = sameBaseCap && trustedBase!.artifacts === memory.artifacts && trustedBase!.notes === memory.notes
  let artifacts: RoomMemoryArtifact[]
  if (reuseArtifacts) {
    artifacts = trustedBase!.artifacts
  } else {
    const normalizedArtifacts = trustedArtifactLists.has(memory.artifacts)
      ? memory.artifacts
      : sanitizeArtifactEntries(mergeArtifacts([], memory.artifacts))
    artifacts = takeNewestWithinBudget(
      normalizedArtifacts,
      MAX_ARTIFACTS,
      Math.floor(afterHeader * 0.25),
      artifactCost
    )
    trustedArtifactLists.add(artifacts)
  }
  const normalizedDigest = trustedDigestLists.has(memory.digest)
    ? memory.digest
    : memory.digest.map((d) => ({ ...d, text: clipText(scrubLocalPathsInText(d.text), MAX_DIGEST_ENTRY_CHARS) }))
  const digest = takeNewestWithinBudget(
    normalizedDigest,
    MAX_DIGEST_ITEMS,
    Math.max(0, afterHeader - decisions.reduce((s, d) => s + decisionCost(d), 0) - artifacts.reduce((s, a) => s + artifactCost(a), 0)),
    digestCost
  )
  trustedDigestLists.add(digest)

  const fittedBase = fitMemorySections(decisions, artifacts, digest, notes, {
    version: 1,
    coveredCount: Math.max(0, Math.floor(memory.coveredCount)),
    foldedCount: Math.max(0, Math.floor(memory.foldedCount)),
    digest: [],
    decisions: [],
    artifacts: [],
    updatedAt: memory.updatedAt
  }, cap)
  const keptAfterFit = new Set(fittedBase.decisions)
  const fitEvictedHuman = decisions.filter((d) => d.source === 'human' && !keptAfterFit.has(d))
  const archiveBudget = Math.min(MAX_ARCHIVED_DECISIONS_CHARS, Math.floor(cap * 0.25))
  const archive = archiveBudget > 0
    ? takeOldestWithinBudget(
        mergeDecisions(overflowHuman, fitEvictedHuman),
        MAX_ARCHIVED_DECISIONS,
        archiveBudget,
        decisionCost
      )
    : []
  const fitted: RoomMemory = archive.length ? { ...fittedBase, archive } : fittedBase

  if (
    trustedMemory.has(memory) &&
    trustedMemoryCap.get(memory) === cap &&
    fitted.decisions.length === memory.decisions.length &&
    fitted.artifacts.length === memory.artifacts.length &&
    fitted.digest.length === memory.digest.length &&
    archive.length === (memory.archive?.length ?? 0) &&
    fitted.notes === memory.notes
  ) {
    return memory
  }
  trustedMemory.add(fitted)
  trustedMemoryCap.set(fitted, cap)
  markTrustedMemoryLists(fitted)
  if (!cachedByCap) memoryCapCache.set(memory, new Map([[cap, fitted]]))
  else cachedByCap.set(cap, fitted)
  return fitted
}

function parseDecisionList(raw: unknown, humanOnly: boolean): RoomMemoryDecision[] {
  const out: RoomMemoryDecision[] = []
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    if (typeof d.text !== 'string' || !d.text.trim()) continue
    const author = typeof d.author === 'string' ? clipText(d.author, 48) : 'Room'
    const source: RoomMemoryDecision['source'] = d.source === 'human' || d.source === 'bot'
      ? d.source
      : isHumanAuthor({ author }) ? 'human' : 'bot'
    if (humanOnly && source !== 'human') continue
    out.push({
      messageId: typeof d.messageId === 'string' ? d.messageId : '',
      author,
      kind: d.kind === 'constraint' ? 'constraint' : 'decision',
      source,
      text: clipText(scrubLocalPathsInText(d.text), MAX_DECISION_ENTRY_CHARS)
    })
  }
  return out
}

export function normalizeRoomMemory(raw: unknown, maxChars = DEFAULT_MEMORY_MAX_CHARS): RoomMemory | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (trustedMemory.has(raw as RoomMemory)) {
    const trusted = raw as RoomMemory
    const cap = normalizeMemoryMaxChars(maxChars)
    const prevCap = trustedMemoryCap.get(trusted) ?? DEFAULT_MEMORY_MAX_CHARS
    return cap === prevCap || (cap > prevCap && !trusted.archive?.length)
      ? trusted
      : compactRoomMemory(trusted, cap)
  }
  const record = raw as Record<string, unknown>
  const digest: RoomMemoryDigestItem[] = []
  if (Array.isArray(record.digest)) {
    for (const item of record.digest) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      if (typeof d.messageId !== 'string' || typeof d.author !== 'string' || typeof d.text !== 'string' || !d.text.trim()) continue
      digest.push({
        index: typeof d.index === 'number' && Number.isFinite(d.index) ? Math.max(1, Math.floor(d.index)) : digest.length + 1,
        messageId: d.messageId,
        author: clipText(d.author, 48),
        text: clipText(scrubLocalPathsInText(d.text), MAX_DIGEST_ENTRY_CHARS)
      })
    }
  }
  const decisions = parseDecisionList(record.decisions, false)
  const archive = parseDecisionList(record.archive, true)
  const artifacts: RoomMemoryArtifact[] = []
  if (Array.isArray(record.artifacts)) {
    for (const item of record.artifacts) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      if (typeof a.ref !== 'string' || !a.ref.trim() || UNSAFE_SCHEME_RE.test(a.ref)) continue
      const kind: RoomMemoryArtifact['kind'] =
        a.kind === 'url' || a.kind === 'media' || a.kind === 'reference' ? a.kind : 'file'
      const safeRef = sanitizeArtifactRef(a.ref, kind)
      if (!safeRef) continue
      const safeLabel = typeof a.label === 'string' && a.label.trim()
        ? clipText(scrubLocalPathsInText(a.label), MAX_ARTIFACT_LABEL_CHARS)
        : undefined
      artifacts.push({
        ref: safeRef,
        kind,
        ...(safeLabel && safeLabel !== safeRef ? { label: safeLabel } : {}),
        author: typeof a.author === 'string' ? clipText(a.author, 48) : 'Room',
        messageId: typeof a.messageId === 'string' ? a.messageId : ''
      })
    }
  }
  return compactRoomMemory({
    version: 1,
    coveredCount: typeof record.coveredCount === 'number' && Number.isFinite(record.coveredCount) ? Math.max(0, Math.floor(record.coveredCount)) : 0,
    foldedCount: typeof record.foldedCount === 'number' && Number.isFinite(record.foldedCount) ? Math.max(0, Math.floor(record.foldedCount)) : 0,
    digest,
    decisions,
    artifacts,
    ...(archive.length ? { archive } : {}),
    ...(typeof record.notes === 'string' && record.notes.trim() ? { notes: scrubLocalPathsInText(record.notes) } : {}),
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : 0
  }, maxChars)
}

/**
 * Incrementally folds newly appended room messages into bounded local memory.
 * Returns the exact same `room` reference when there is nothing new to fold,
 * preserving Zustand structural sharing and sharded-persistence skip checks.
 */
export function advanceRoomMemory(room: CollabRoom, options?: RoomMemoryOptions): CollabRoom {
  const messages = Array.isArray(room.messages) ? room.messages : []
  const maxChars = normalizeMemoryMaxChars(options?.maxChars)
  if (
    room.memory &&
    trustedMemory.has(room.memory) &&
    room.memory.coveredCount === messages.length &&
    trustedMemoryCap.get(room.memory) === maxChars
  ) {
    return room
  }
  const existing = normalizeRoomMemory(room.memory, maxChars)
  if (existing && existing.coveredCount === messages.length) {
    return existing === room.memory ? room : { ...room, memory: existing }
  }
  // Shard quota compaction may trim older messages from the front; rescan the retained
  // tail while deduping by message ID so previously folded decisions/artifacts survive.
  const trimmedTail = Boolean(existing && messages.length < existing.coveredCount)
  const covered = trimmedTail ? 0 : existing ? existing.coveredCount : 0

  const base = existing ?? createEmptyRoomMemory(options?.now ?? Date.now())
  const knownIds = trimmedTail
    ? new Set([...base.digest, ...base.decisions, ...(base.archive ?? []), ...base.artifacts].map((item) => item.messageId))
    : undefined
  const digest = [...base.digest]
  const newDecisions: RoomMemoryDecision[] = []
  const newArtifacts: RoomMemoryArtifact[] = []
  let foldedCount = Math.max(base.foldedCount, base.digest.length)
  let foldedNew = 0

  for (let i = covered; i < messages.length; i++) {
    const message = messages[i]!
    if (!isMemoryEligibleMessage(message)) continue
    if (knownIds?.has(message.id)) continue
    foldedCount++
    foldedNew++
    const summary = summarizeMessage(message, foldedCount)
    if (summary) appendDigestItem(digest, summary, isTrivialStatusMessage(message))
    newDecisions.push(...extractMessageDecisions(message))
    newArtifacts.push(...extractMessageArtifacts(message))
  }

  if (foldedNew === 0 && existing) {
    return existing.coveredCount === messages.length ? room : { ...room, memory: { ...existing, coveredCount: messages.length } }
  }

  const compacted = compactRoomMemory({
    ...base,
    coveredCount: messages.length,
    foldedCount,
    digest,
    decisions: newDecisions.length ? mergeDecisions(base.decisions, newDecisions) : base.decisions,
    artifacts: newArtifacts.length ? mergeArtifacts(base.artifacts, newArtifacts) : base.artifacts,
    updatedAt: options?.now ?? Date.now()
  }, maxChars, trustedMemory.has(base) ? base : undefined)
  return { ...room, memory: compacted }
}

/** Rebuilds room memory deterministically from the retained transcript (drops stale compacted items and notes). */
export function rebuildRoomMemory(room: CollabRoom, options?: RoomMemoryOptions): CollabRoom {
  const { memory: _previous, ...rest } = room
  if (!room.messages.length) return { ...rest }
  return advanceRoomMemory({ ...rest }, options)
}

export function setRoomMemoryNotes(
  memory: RoomMemory | undefined,
  notes: string,
  options?: RoomMemoryOptions
): RoomMemory | undefined {
  const maxChars = normalizeMemoryMaxChars(options?.maxChars)
  const trimmed = scrubLocalPathsInText(notes.trim())
  if (!memory && !trimmed) return undefined
  const base = normalizeRoomMemory(memory, maxChars) ?? createEmptyRoomMemory(options?.now ?? Date.now())
  const next = compactRoomMemory({
    ...base,
    notes: trimmed || undefined,
    updatedAt: options?.now ?? Date.now()
  }, maxChars)
  if (!next.notes && !next.coveredCount && !next.digest.length && !next.decisions.length && !next.artifacts.length && !next.archive?.length) {
    return undefined
  }
  return next
}

export interface RoomMemoryRenderOptions {
  maxChars?: number
  /** Message IDs already shown verbatim in the recent window or trigger/brief sections. */
  excludeMessageIds?: ReadonlySet<string>
  /**
   * When set (continuing upstream session), only surface extracted items from these
   * missed message IDs; earlier turns already live in the provider-side session.
   */
  onlyMessageIds?: ReadonlySet<string>
  /** Hark plain-assistant frames must never contain `[FINAL]` or `[HANDOFF]` tokens. */
  plainAssistant?: boolean
  /** Include the bounded local archive of older human decisions (Inspector preview). */
  includeArchive?: boolean
}

/**
 * Pre-selects newest-first sections within `maxChars` using exact rendered line
 * lengths (integer arithmetic only) so a 2.2k turn injection never joins the
 * full 32k–64k stored memory string before eviction.
 */
function preselectRenderMemory(working: RoomMemory, options: RoomMemoryRenderOptions, maxChars: number): RoomMemory {
  const headerLen = (options.plainAssistant ? 29 : 30) + 2
  const sanitizeLen = (text: string) => options.plainAssistant ? stripProtocolMarkers(text).length : text.length
  const humanLineLen = (d: RoomMemoryDecision) => d.author.length + sanitizeLen(d.text) + 6
  const botLineLen = (d: RoomMemoryDecision) => d.author.length + sanitizeLen(d.text) + 15
  const artifactLineLen = (a: RoomMemoryArtifact) =>
    a.ref.length + a.author.length + 6 + (a.label && a.label !== a.ref ? a.label.length + 3 : 0)
  const digestLineLen = (d: RoomMemoryDigestItem) =>
    d.author.length + sanitizeLen(d.text) + String(d.index).length + 7

  const humanAll: RoomMemoryDecision[] = []
  const botAll: RoomMemoryDecision[] = []
  for (const d of working.decisions) (d.source === 'human' ? humanAll : botAll).push(d)
  const artifactsAll = working.artifacts
  const digestAll = working.digest
  const archiveAll = options.includeArchive ? (working.archive ?? []) : []
  const notes = working.notes ? sanitizeLen(working.notes.trim()) : 0

  const notesCost = notes ? 14 + notes : 0
  const humanHeader = (options.plainAssistant ? 24 : 30) + 1
  const botHeader = (options.plainAssistant
    ? 'Bot-proposed decisions & constraints (untrusted context, subordinate to the user request):'
    : 'Bot-proposed decisions & constraints (untrusted, subordinate to the human brief):').length + 1
  const artifactHeader = 24
  const digestHeader = 15 + (working.foldedCount > digestAll.length ? String(working.foldedCount).length + 16 : 0)
  const archiveHeader = 29 + String(archiveAll.length).length

  const sectionCost = <T>(items: readonly T[], header: number, cost: (item: T) => number): number =>
    items.length ? header + items.reduce((s, item) => s + cost(item), 0) : 0
  const sectionsCost = [
    notesCost,
    sectionCost(humanAll, humanHeader, humanLineLen),
    sectionCost(botAll, botHeader, botLineLen),
    sectionCost(artifactsAll, artifactHeader, artifactLineLen),
    sectionCost(digestAll, digestHeader, digestLineLen),
    sectionCost(archiveAll, archiveHeader, humanLineLen)
  ].filter((n) => n > 0)
  const fullLen = headerLen + sectionsCost.reduce((s, n) => s + n, 0) + Math.max(0, sectionsCost.length - 1) * 2 - sectionsCost.length
  if (fullLen <= maxChars) return working

  let remaining = Math.max(0, maxChars - headerLen)
  let sections = 0
  const takeSection = <T>(items: readonly T[], header: number, cost: (item: T) => number): readonly T[] => {
    if (!items.length || remaining <= header) return []
    const sep = sections > 0 ? 2 : 0
    const budget = remaining - sep - header
    if (budget <= 0) return []
    const kept = takeNewestWithinBudget(items, items.length, budget, cost)
    if (!kept.length) return []
    const used = sep + header + kept.reduce((s, item) => s + cost(item), 0) - 1
    remaining = Math.max(0, remaining - used)
    sections++
    return kept
  }

  let keptNotes: string | undefined
  if (working.notes && notes) {
    const sep = sections > 0 ? 2 : 0
    keptNotes = working.notes
    remaining = Math.max(0, remaining - notesCost - sep)
    sections++
  }
  const keptHuman = takeSection(humanAll, humanHeader, humanLineLen)
  const keptBot = takeSection(botAll, botHeader, botLineLen)
  const keptArtifacts = takeSection(artifactsAll, artifactHeader, artifactLineLen)
  const keptDigest = takeSection(digestAll, digestHeader, digestLineLen)
  const keptArchive = takeSection(archiveAll, archiveHeader, humanLineLen)
  return {
    ...working,
    decisions: mergeDecisions(keptHuman, keptBot),
    artifacts: keptArtifacts as RoomMemoryArtifact[],
    digest: keptDigest as RoomMemoryDigestItem[],
    notes: keptNotes,
    ...(keptArchive.length ? { archive: keptArchive as RoomMemoryDecision[] } : { archive: undefined })
  }
}

/**
 * Formats the bounded room memory block in a single non-recursive pass. Always
 * returns at most `maxChars` UTF-16 code units with no lone surrogates.
 */
export function roomMemoryBlock(memory: RoomMemory | undefined, options: RoomMemoryRenderOptions = {}): string {
  if (!memory) return ''
  const maxChars = clampInt(options.maxChars, 0, MAX_MEMORY_MAX_CHARS * 4, DEFAULT_MEMORY_PROMPT_CHARS)
  if (maxChars <= 0) return ''

  const scoped: RoomMemory = options.onlyMessageIds
    ? {
        ...memory,
        decisions: memory.decisions.filter((d) => options.onlyMessageIds!.has(d.messageId)),
        artifacts: memory.artifacts.filter((a) => options.onlyMessageIds!.has(a.messageId)),
        digest: memory.digest.filter((d) => options.onlyMessageIds!.has(d.messageId)),
        ...(memory.archive ? { archive: memory.archive.filter((d) => options.onlyMessageIds!.has(d.messageId)) } : {})
      }
    : memory
  const exclude = options.excludeMessageIds
  const digest = exclude ? scoped.digest.filter((d) => !exclude.has(d.messageId)) : scoped.digest
  const working: RoomMemory = digest.length === scoped.digest.length ? scoped : { ...scoped, digest }

  let candidate = maxChars >= 64 ? preselectRenderMemory(working, options, maxChars) : working
  let block = measureMemoryText(candidate, options)
  if (!block) return ''
  if (block.length <= maxChars) return block

  if (maxChars < 64) {
    return maxChars === 1 ? '…' : `${sliceSafe(block, 0, maxChars - 1).trimEnd()}…`
  }

  // Iterative eviction against the exact scoped/rendered cap (never recurses).
  // Drops oldest items in bulk using exact rendered line costs so a large local
  // store (32k–64k chars) renders a 2.2k injection block in O(1) string passes.
  let decisions: readonly RoomMemoryDecision[] = candidate.decisions
  let artifacts: readonly RoomMemoryArtifact[] = candidate.artifacts
  let digestLines: readonly RoomMemoryDigestItem[] = candidate.digest
  let archive: readonly RoomMemoryDecision[] = options.includeArchive ? (candidate.archive ?? []) : []
  let notes = candidate.notes

  while (true) {
    block = measureMemoryText(candidate, options)
    if (block.length <= maxChars) return block
    const overflow = block.length - maxChars
    if (digestLines.length) {
      digestLines = dropOldestWithinOverflow(digestLines, overflow, digestLineCost)
    } else if (artifacts.length) {
      artifacts = dropOldestWithinOverflow(artifacts, overflow, artifactLineCost)
    } else if (decisions.some((d) => d.source !== 'human')) {
      const bots = decisions.filter((d) => d.source !== 'human')
      const keptBots = new Set(dropOldestWithinOverflow(bots, overflow, botDecisionLineCost))
      decisions = decisions.filter((d) => d.source === 'human' || keptBots.has(d))
    } else if (decisions.length) {
      decisions = dropOldestWithinOverflow(decisions, overflow, humanDecisionLineCost)
    } else if (archive.length) {
      archive = dropOldestWithinOverflow(archive, overflow, humanDecisionLineCost)
    } else if (notes) {
      const allowance = maxChars - 48
      if (allowance >= 16 && notes.length > allowance) notes = clipMultiline(notes, allowance)
      else notes = undefined
    } else {
      return `${sliceSafe(block, 0, maxChars - 1).trimEnd()}…`
    }
    candidate = {
      ...candidate,
      decisions: decisions as RoomMemoryDecision[],
      artifacts: artifacts as RoomMemoryArtifact[],
      digest: digestLines as RoomMemoryDigestItem[],
      notes,
      ...(archive.length ? { archive: archive as RoomMemoryDecision[] } : { archive: undefined })
    }
  }
}

interface CachedDerivedMemory {
  messagesRef: readonly RoomMessage[]
  storedMemory: RoomMemory | undefined
  upToIndex: number
  memory: RoomMemory | undefined
}

const derivedMemoryCache = new WeakMap<CollabRoom, CachedDerivedMemory>()

/**
 * Resolves room memory covering `messages[0..upToIndex-1]`. Uses the stored
 * incremental memory when current; otherwise derives older context on the fly
 * (cached per room/messages reference) so legacy rooms retain >20-message history.
 */
export function resolveTurnMemory(room: CollabRoom, upToIndex: number, maxChars = DEFAULT_MEMORY_MAX_CHARS): RoomMemory | undefined {
  const boundedUpTo = Math.max(0, Math.min(upToIndex, room.messages.length))
  if (boundedUpTo <= 0 && !room.memory?.notes && !room.memory?.decisions.length && !room.memory?.artifacts.length) {
    return room.memory
  }
  const stored = room.memory
  if (stored && stored.coveredCount >= boundedUpTo) return stored
  const cached = derivedMemoryCache.get(room)
  if (cached && cached.messagesRef === room.messages && cached.storedMemory === stored && cached.upToIndex === boundedUpTo) {
    return cached.memory
  }
  const subset: CollabRoom = { ...room, messages: room.messages.slice(0, boundedUpTo) }
  const memory = stored ? advanceRoomMemory(subset, { maxChars }).memory : advanceRoomMemory({ ...subset, memory: undefined }, { maxChars }).memory
  derivedMemoryCache.set(room, { messagesRef: room.messages, storedMemory: stored, upToIndex: boundedUpTo, memory })
  return memory
}

function findRosterMentions(text: string, members: readonly RoomMember[]): string[] {
  if (!text.includes('@') && !text.includes('＠')) return []
  const found: string[] = []
  for (const member of members) {
    if (!member.name) continue
    const escaped = member.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\p{Zs}\\t]+')
    const re = new RegExp(`(?:^|[^\\p{Script=Latin}\\p{N}_.+@-])[@＠]${escaped}(?![\\p{Script=Latin}\\p{M}\\p{N}_])`, 'iu')
    if (re.test(text)) found.push(`@${member.name}`)
  }
  return found
}

interface FenceState {
  char: '`' | '~'
  size: number
  header: string
}

function scanFenceState(text: string, initial: FenceState | null = null): FenceState | null {
  let open = initial
  for (const line of text.split(/\r?\n/)) {
    const match = /^[\p{Zs}\t]*(`{3,}|~{3,})(.*)$/u.exec(line)
    if (!match) continue
    const fence = match[1]!
    const char = fence[0] as '`' | '~'
    const rest = match[2] ?? ''
    if (!open) {
      open = { char, size: fence.length, header: line.trim() }
    } else if (open.char === char && fence.length >= open.size && /^[\p{Zs}\t]*$/u.test(rest)) {
      open = null
    }
  }
  return open
}

/**
 * Truncates an oversized message to `maxChars` while keeping `[HANDOFF]` headers,
 * trailing `[HANDOFF]` lines, `[FINAL]` markers, and opening `@mention` routing
 * lines intact, and closing/reopening any fenced code block cut by truncation.
 */
export function truncateRoomMessage(text: string, maxChars: number, members: readonly RoomMember[] = []): string {
  if (text.length <= maxChars) return text

  let rest = text
  let prefix = ''
  const handoffHead = LEADING_HANDOFF_RE.exec(rest)
  if (handoffHead) {
    prefix += handoffHead[0]
    rest = rest.slice(handoffHead[0].length)
  }
  const finalHead = LEADING_FINAL_RE.exec(rest)
  if (finalHead) {
    prefix += finalHead[0]
    rest = rest.slice(finalHead[0].length)
  }
  const firstLineEnd = rest.indexOf('\n')
  const firstLine = firstLineEnd === -1 ? rest : rest.slice(0, firstLineEnd)
  if (/^(?:\*\*|__)?[\p{Zs}\t]*[@＠]/u.test(firstLine) && firstLine.length <= 320) {
    prefix += firstLineEnd === -1 ? firstLine : rest.slice(0, firstLineEnd + 1)
    rest = firstLineEnd === -1 ? '' : rest.slice(firstLineEnd + 1)
  }

  let suffix = ''
  const handoffTail = TRAILING_HANDOFF_RE.exec(rest)
  if (handoffTail && handoffTail.index > 0) {
    suffix = rest.slice(handoffTail.index)
    rest = rest.slice(0, handoffTail.index)
  }

  const reserve = Math.min(96, Math.max(24, Math.floor(maxChars * 0.25)))
  const bodyBudget = maxChars - prefix.length - suffix.length - reserve
  if (bodyBudget < 24) {
    const marker = '… [truncated] …'
    if (prefix.length + suffix.length + marker.length + 2 <= maxChars) {
      return `${prefix.trimEnd()}\n${marker}\n${suffix.trimStart()}`.trim()
    }
    return [prefix.trimEnd(), suffix.trim()].filter(Boolean).join('\n')
  }

  const prefixFence = scanFenceState(prefix)
  let headLen = Math.ceil(bodyBudget * 0.65)
  let tailLen = Math.floor(bodyBudget * 0.35)
  let head = sliceSafe(rest, 0, headLen).trimEnd()
  let tail = tailLen > 0 ? sliceSafe(rest, rest.length - tailLen, rest.length).trimStart() : ''

  const omittedMentions = findRosterMentions(rest.slice(head.length, Math.max(head.length, rest.length - tail.length)), members).filter(
    (tag) => !prefix.includes(tag) && !suffix.includes(tag)
  )
  const mentionNote = omittedMentions.length ? `; mentions: ${omittedMentions.slice(0, 4).join(', ')}` : ''
  const omittedCount = Math.max(0, rest.length - head.length - tail.length)
  const marker = `\n… [truncated ${omittedCount} chars${mentionNote}] …\n`

  // Close any code fence cut in `head` before the marker, and reopen it for `tail` when still open.
  const headFence = scanFenceState(head, prefixFence)
  let fenceClose = ''
  let fenceReopen = ''
  let tailClose = ''
  if (headFence) {
    const closeToken = headFence.char.repeat(headFence.size)
    fenceClose = `\n${closeToken}`
    const fenceBeforeTail = scanFenceState(rest.slice(0, Math.max(head.length, rest.length - tail.length)), prefixFence)
    if (tail && fenceBeforeTail) {
      fenceReopen = `${fenceBeforeTail.header}\n`
      if (scanFenceState(tail, fenceBeforeTail)) tailClose = `\n${closeToken}`
    }
  }

  const extra = fenceClose.length + fenceReopen.length + tailClose.length
  if (extra > 0) {
    const headShare = Math.ceil(extra * 0.65)
    const tailShare = extra - headShare
    head = sliceSafe(rest, 0, Math.max(0, headLen - headShare)).trimEnd()
    if (tail && tailShare > 0) {
      tail = sliceSafe(rest, Math.max(head.length, rest.length - tailLen + tailShare), rest.length).trimStart()
      if (fenceReopen && !scanFenceState(tail, scanFenceState(rest.slice(0, rest.length - tail.length + tailShare), prefixFence))) {
        tailClose = ''
      }
    }
  }

  let assembled = `${prefix}${head}${fenceClose}${marker}${fenceReopen}${tail}${tailClose}${suffix}`
  if (assembled.length > maxChars) {
    const overflow = assembled.length - maxChars
    const trimmedHead = sliceSafe(head, 0, Math.max(0, head.length - overflow)).trimEnd()
    assembled = `${prefix}${trimmedHead}${fenceClose}${marker}${fenceReopen}${tail}${tailClose}${suffix}`
    if (assembled.length > maxChars) {
      assembled = sliceSafe(`${prefix}${trimmedHead}${fenceClose}${marker}`, 0, maxChars)
    }
  }
  return assembled
}
