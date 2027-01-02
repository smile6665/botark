import {
  STALL_REMINDER_PROMPT_LINE,
  splitMentionSegments,
  type CollabRoom,
  type RoomMember,
  type RoomMessage
} from './model'
import { extractMessageDecisions, stripRoomProtocolLines } from './roomMemory'
import { isToolRequest } from './toolRequests'

export { STALL_REMINDER_PROMPT_LINE }

export const DEFAULT_STALL_REMIND_AFTER = 4
export const MIN_STALL_REMIND_AFTER = 2
export const MAX_STALL_REMIND_AFTER = 12

export const DEFAULT_STALL_ESCALATE_AFTER = 4
export const MIN_STALL_ESCALATE_AFTER = 1
export const MAX_STALL_ESCALATE_AFTER = 12

/** Standalone information weight (CJK grapheme = 3, other letter/digit = 1, symbols/emoji = 0) for novel prose. */
export const MIN_SUBSTANTIVE_WEIGHT = 24
/** Lower bar when novel prose also carries a concrete token (number, acronym, code span, or file path). */
export const MIN_CONCRETE_WEIGHT = 14
/** CJK ideograph/kana/hangul count that stands on its own (7+ characters carry a full clause; 5-6 char acks do not). */
export const MIN_SUBSTANTIVE_CJK_GRAPHEMES = 7
/** Number of recent bot messages compared for novelty (catches repeats across speakers and A-B-A-B loops). */
export const STALL_NOVELTY_WINDOW = 10
/** Bigram-shingle Jaccard similarity at or above which a reply counts as a rephrased repeat. */
export const STALL_SIMILARITY_THRESHOLD = 0.85

const MAX_TRACKED_STALL_TURNS = MAX_STALL_REMIND_AFTER * 2 + MAX_STALL_ESCALATE_AFTER

export interface RoomStallConfig {
  /** Consecutive non-progress autonomous turns before the Stage 1 reminder; `0` disables stall detection. */
  remindAfter: number
  /** Additional consecutive non-progress turns after the reminder before the Stage 2 escalation pause. */
  escalateAfter: number
}

/**
 * Per-room autonomous stall counters.
 *
 * Reset whenever a human message steers the room, a member turn shows observable
 * progress, or the user clicks Continue on a pause. Never injected into provider
 * prompts or mirrored to mobile snapshots.
 */
export interface RoomStallState {
  /** Consecutive completed autonomous member turns without observable progress. */
  turns: number
  /** True once the Stage 1 reminder has been posted for the current stall episode. */
  reminded: boolean
  /** Value of `turns` when the reminder fired, so escalation always waits a full `escalateAfter`. */
  remindedAtTurn?: number
}

export type RoomStallPauseReason = 'stall-escalated'

export type RoomStallAction = 'none' | 'remind' | 'escalate'

/**
 * Counter-free nudge appended to the transcript once per stall episode. Stored
 * in the app's canonical diagnostic language for `desktopNotice` localization;
 * provider prompts use `STALL_REMINDER_PROMPT_LINE` (see `turnPrompt`).
 */
export const STALL_REMINDER_NOTICE =
  '讨论已持续数轮但尚无新进展。请汇总已达成的共识，并推进下一步或给出最终结论。'

/** Clamp persisted/user `stallRemindAfter`: `<= 0` disables, otherwise [2, 12], default 4. */
export function clampStallRemindAfter(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_STALL_REMIND_AFTER
  const rounded = Math.round(raw)
  if (rounded <= 0) return 0
  return Math.max(MIN_STALL_REMIND_AFTER, Math.min(MAX_STALL_REMIND_AFTER, rounded))
}

/** Clamp persisted/user `stallEscalateAfter` into [1, 12], falling back to 4 for non-finite or non-numeric input. */
export function clampStallEscalateAfter(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_STALL_ESCALATE_AFTER
  return Math.max(MIN_STALL_ESCALATE_AFTER, Math.min(MAX_STALL_ESCALATE_AFTER, Math.round(raw)))
}

/** Resolve effective per-room stall thresholds, applying safe defaults and clamping out-of-range values. */
export function resolveRoomStallConfig(
  room: Pick<CollabRoom, 'stallRemindAfter' | 'stallEscalateAfter'>
): RoomStallConfig & { enabled: boolean } {
  const remindAfter = clampStallRemindAfter(room.stallRemindAfter)
  return {
    remindAfter,
    escalateAfter: clampStallEscalateAfter(room.stallEscalateAfter),
    enabled: remindAfter > 0
  }
}

/** Total consecutive non-progress turns at which Stage 2 escalation pauses the room. */
export function stallEscalationTurns(config: Pick<RoomStallConfig, 'remindAfter' | 'escalateAfter'>): number {
  return config.remindAfter + config.escalateAfter
}

/**
 * Turn count at which an episode escalates: a full `escalateAfter` turns after
 * the reminder actually fired (so lowering thresholds mid-episode never
 * shortens the grace window), capped at the tracked ceiling.
 */
export function stallEscalationTarget(
  state: Pick<RoomStallState, 'remindedAtTurn'> | undefined,
  config: Pick<RoomStallConfig, 'remindAfter' | 'escalateAfter'>
): number {
  const anchor = state?.remindedAtTurn ?? config.remindAfter
  return Math.min(MAX_TRACKED_STALL_TURNS, anchor + config.escalateAfter)
}

/** Normalize a persisted `stallState` object; zeroed or malformed counters normalize to `undefined`. */
export function normalizeRoomStallState(raw: unknown): RoomStallState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const rawTurns = record['turns']
  const turns =
    typeof rawTurns === 'number' && Number.isFinite(rawTurns) && rawTurns > 0
      ? Math.min(MAX_TRACKED_STALL_TURNS, Math.floor(rawTurns))
      : 0
  if (turns === 0) return undefined
  const reminded = record['reminded'] === true
  const rawAnchor = record['remindedAtTurn']
  const remindedAtTurn =
    reminded && typeof rawAnchor === 'number' && Number.isFinite(rawAnchor) && rawAnchor > 0
      ? Math.min(turns, Math.floor(rawAnchor))
      : undefined
  return { turns, reminded, ...(remindedAtTurn !== undefined ? { remindedAtTurn } : {}) }
}

/* -------------------------------------------------------------------------- */
/* Normalization, information weight, and novelty                             */
/* -------------------------------------------------------------------------- */

// Format characters (zero-width space/joiners, BOM, soft hyphen, bidi controls),
// lone surrogates, and C0/C1 controls other than tab/newline.
const INVISIBLE_RE = /[\p{Cf}\p{Cs}]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
const CJK_GRAPHEME_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u
const DECISION_LABEL_RE =
  /^[\p{Zs}\t]*(?:\[(?:DECISION|DECIDED|AGREED|CONSTRAINT|REQUIREMENT|RULE|INVARIANT|决定|决策|约束|限制|要求)\][\p{Zs}\t]*[:：-]?[\p{Zs}\t]*|(?:Decision|Decided|Agreed|Conclusion|Constraint|Requirement|Rule|Invariant|决定|决策|结论|约束|限制|要求)[\p{Zs}\t]*[:：][\p{Zs}\t]*)/iu
const PLACEHOLDER_DECISION_RE =
  /^(?:tbd|tbc|todo|none|n\/?a|nil|null|pending|no decision|nothing(?: yet)?|keep discussing|continue discussing|discuss(?:ing)? further|to be decided|let'?s keep talking|待定|暂定|暂无|无|没有|无结论|继续讨论|继续沟通|继续协商|待讨论|稍后再定|待确认|再看看|再说吧|再议)[\s.!。！~]*$/iu
const DELEGATION_REQUEST_RE =
  /^(?:在吗|在不在|回一声|回一下|说话|回复|回答|看看|请|麻烦|帮忙|能否|可否|能不能|(?:你|您)(?:在吗|能否|能不能|可以|方便)|\b(?:please|pls|reply|review|check|confirm|verify|could you|can you|would you|take a look|look into|have a look|your turn|over to you|any thoughts|thoughts|what do you think|wdyt)\b)/iu
const FENCED_CODE_RE = /(?:^|\n)[\p{Zs}\t]*(?:`{3,}|~{3,})[^\n]*\n([\s\S]*?)(?:\n[\p{Zs}\t]*(?:`{3,}|~{3,})[\p{Zs}\t]*(?=\n|$)|$)/u
const DIFF_LINE_RE = /^[\p{Zs}\t]*[+-](?![+-])[\p{Zs}\t]*\S.*$/gmu
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const MEDIA_SCHEME_RE = /\b(?:grokatt|grokstore|grokdoc|muse-file):\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
// A concrete file reference needs a real extension or >= 2 path segments; bare
// word/word tokens ("N/A", "yes/no", "24/7", "input/output") are not artifacts.
const FILE_WITH_EXT_RE =
  /(?:^|(?<=[\s(（「『"'`>:：]))((?:[A-Za-z]:[\\/]|\.{0,2}\/)?(?:[\w.@~-]+[\\/])*[\w.@~-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|md|mdx|yml|yaml|toml|css|scss|html|xml|csv|tsv|log|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|sh|sql|pdf|png|jpg|jpeg|webp|svg|txt|lock))(?=$|[\s)）」』"'`,，。.:：;；])/giu
const MULTI_SEGMENT_PATH_RE =
  /(?:^|(?<=[\s(（「『"'`>:：]))((?:[A-Za-z]:[\\/]|\.{0,2}\/)?(?:[\w.@~-]+[\\/]){2,}[\w.@~-]+)(?=$|[\s)）」』"'`,，。.:：;；])/gu
const ACRONYM_RE = /\b[A-Z]{2,}\b/
const INLINE_CODE_RE = /`[^`\r\n]+`/

// Non-global twins for stateless `.test()` probes (`matchAll` still uses the `/g` originals).
const FILE_WITH_EXT_TEST_RE = new RegExp(FILE_WITH_EXT_RE.source, 'iu')
const MULTI_SEGMENT_PATH_TEST_RE = new RegExp(MULTI_SEGMENT_PATH_RE.source, 'u')
const ASCII_ONLY_RE = /^[\x00-\x7f]*$/

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined

function stripInvisible(text: string): string {
  return text.normalize('NFC').replace(INVISIBLE_RE, '')
}

/** Concatenate the non-mention segments of `text` without intermediate filter/map arrays. */
function stripMentions(text: string, members: readonly RoomMember[]): string {
  const segments = splitMentionSegments(text, members)
  if (segments.length === 1 && !segments[0]!.member) return text
  let out = ''
  for (const segment of segments) {
    if (!segment.member) out += segment.text
  }
  return out
}

/** Reply body without room protocol lines or member @mentions, with whitespace collapsed. */
export function visibleReplyBody(text: string, members: readonly RoomMember[]): string {
  const stripped = stripRoomProtocolLines(stripInvisible(text))
  if (!stripped) return ''
  return stripMentions(stripped, members).replace(/\s+/gu, ' ').trim()
}

/** Drop clauses whose only content is asking a mentioned teammate to act (or handing the floor over). */
function stripDelegationClauses(text: string, members: readonly RoomMember[]): string {
  const kept: string[] = []
  for (const rawChunk of text.split(/(?:\r?\n)+|(?<=[。！？!?；;])|(?<=\.)[\p{Zs}\t]+/u)) {
    const chunk = rawChunk.trim()
    if (!chunk) continue
    const segments = splitMentionSegments(chunk, members)
    let hasMember = false
    for (const segment of segments) {
      if (segment.member) {
        hasMember = true
        break
      }
    }
    if (!hasMember) {
      kept.push(chunk)
      continue
    }
    let bare = ''
    for (const segment of segments) {
      if (!segment.member) bare += segment.text
    }
    bare = bare.replace(/^[\s,，:：、]+/u, '').trim()
    if (!bare || DELEGATION_REQUEST_RE.test(bare) || /[?？]\s*$/u.test(bare)) continue
    kept.push(chunk)
  }
  return kept.join('\n')
}

/** Case-folded, punctuation/markdown-collapsed key used for equality and similarity checks. */
function normalizeKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Normalized prose key (plus its label-stripped source) without running the substantiveness pass. */
function proseKey(text: string, members: readonly RoomMember[]): { key: string; withoutLabels: string } {
  const cleaned = stripDelegationClauses(stripRoomProtocolLines(stripInvisible(text)), members)
  if (!cleaned) return { key: '', withoutLabels: '' }
  const withoutLabels = stripMentions(cleaned, members)
    .split(/\r?\n/)
    .map((line) => line.replace(DECISION_LABEL_RE, ''))
    .join('\n')
  return { key: normalizeKey(withoutLabels), withoutLabels }
}

/**
 * Information-weight substantiveness check for an already-normalized prose `key`.
 * `key` holds only `\p{L}`, `\p{N}`, and single spaces, so an ASCII-only key needs no
 * grapheme segmentation; non-ASCII keys stop as soon as either standalone bar is met.
 */
function isSubstantiveKey(key: string, withoutLabels: string): boolean {
  if (!key) return false
  let weight = 0
  if (ASCII_ONLY_RE.test(key)) {
    for (let i = 0; i < key.length; i++) {
      if (key.charCodeAt(i) !== 0x20) weight++
    }
  } else {
    let cjk = 0
    const segments = graphemeSegmenter ? graphemeSegmenter.segment(key) : undefined
    const count = (g: string): boolean => {
      if (CJK_GRAPHEME_RE.test(g)) {
        cjk++
        weight += 3
        return cjk >= MIN_SUBSTANTIVE_CJK_GRAPHEMES || weight >= MIN_SUBSTANTIVE_WEIGHT
      }
      if (LETTER_OR_DIGIT_RE.test(g)) weight += 1
      return weight >= MIN_SUBSTANTIVE_WEIGHT
    }
    if (segments) {
      for (const { segment } of segments) {
        if (count(segment)) return true
      }
    } else {
      for (const g of Array.from(key)) {
        if (count(g)) return true
      }
    }
  }
  if (weight >= MIN_SUBSTANTIVE_WEIGHT) return true
  if (weight < MIN_CONCRETE_WEIGHT) return false
  return (
    /\p{N}/u.test(key) ||
    ACRONYM_RE.test(withoutLabels) ||
    INLINE_CODE_RE.test(withoutLabels) ||
    FILE_WITH_EXT_TEST_RE.test(withoutLabels)
  )
}

function extractCodeOrDiff(text: string): string {
  const cleaned = stripInvisible(text)
  const fenced = FENCED_CODE_RE.exec(cleaned)?.[1]
  if (fenced) {
    const fencedKey = normalizeKey(fenced)
    if (fencedKey) return fencedKey
  }
  const diffLines = cleaned.match(DIFF_LINE_RE)
  if (diffLines && diffLines.length >= 2) return normalizeKey(diffLines.join('\n'))
  return ''
}

/** Strict, concrete artifact refs (URLs, media schemes, file paths with an extension or >= 2 segments). */
function extractConcreteArtifactRefs(post: RoomMessage): string[] {
  const refs = new Set<string>()
  const add = (raw: string) => {
    const key = raw.trim().replace(/[.,;:!?，。；：！？、]+$/u, '').toLowerCase()
    if (key) refs.add(key)
  }
  for (const ref of post.references ?? []) {
    if (typeof ref?.label !== 'string') continue
    const label = ref.label.trim().replace(/^@file\s+/i, '')
    if (/^https?:\/\//i.test(label)) add(label)
    else if (FILE_WITH_EXT_TEST_RE.test(label) || MULTI_SEGMENT_PATH_TEST_RE.test(label)) add(label)
  }
  const text = stripInvisible(typeof post.text === 'string' ? post.text : '')
  if (text) {
    for (const m of text.matchAll(URL_RE)) add(m[0])
    for (const m of text.matchAll(MEDIA_SCHEME_RE)) add(m[0])
    for (const m of text.matchAll(FILE_WITH_EXT_RE)) add(m[1]!)
    for (const m of text.matchAll(MULTI_SEGMENT_PATH_RE)) add(m[1]!)
  }
  return [...refs]
}

function bigrams(key: string): Set<string> {
  const compact = key.replace(/ /g, '')
  const out = new Set<string>()
  for (let i = 0; i + 1 < compact.length; i++) out.add(compact.slice(i, i + 2))
  return out
}

function jaccardAtLeastThreshold(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  // Jaccard is bounded above by |small| / |large| (IEEE-754 division is monotonic), so skip
  // the intersection pass when even identical `small` cannot reach the threshold.
  if (small.size / large.size < STALL_SIMILARITY_THRESHOLD) return false
  let shared = 0
  for (const item of small) if (large.has(item)) shared++
  return shared / (a.size + b.size - shared) >= STALL_SIMILARITY_THRESHOLD
}

function isNovelKey(key: string, recentKeys: readonly string[]): boolean {
  if (!key) return false
  const keyBigrams = key.length >= 20 ? bigrams(key) : undefined
  for (const prev of recentKeys) {
    if (!prev) continue
    if (prev === key) return false
    if (keyBigrams && prev.length >= 20 && jaccardAtLeastThreshold(keyBigrams, bigrams(prev))) {
      return false
    }
  }
  return true
}

function recentBotMessages(priorMessages: readonly RoomMessage[]): RoomMessage[] {
  const out: RoomMessage[] = []
  for (let i = priorMessages.length - 1; i >= 0 && out.length < STALL_NOVELTY_WINDOW; i--) {
    const message = priorMessages[i]!
    if (!message.authorBotId || message.notice || message.stallReminder || isToolRequest(message.text)) continue
    out.push(message)
  }
  return out
}

/**
 * Conservative, deterministic progress check for a completed member turn.
 *
 * A turn counts as progress only when it produces an observable, NOVEL state
 * change the room store can verify without an LLM:
 * - a `[FINAL]` consensus deliverable or workspace `[TOOL]` request;
 * - attached media;
 * - a non-placeholder decision/constraint not seen in the recent window;
 * - a concrete artifact (URL, media ref, or real file path) not seen recently;
 * - a novel fenced code block or unified diff;
 * - novel substantive prose measured by information weight (CJK graphemes
 *   weighted 3x, other letters/digits 1x, emoji/punctuation/zero-width 0)
 *   after stripping delegation clauses, compared against the last
 *   `STALL_NOVELTY_WINDOW` bot messages via normalized equality and bigram
 *   Jaccard similarity.
 */
export function hasObservableProgress(
  post: RoomMessage,
  context: {
    isFinalDeliverable: boolean
    isToolAction: boolean
    members: readonly RoomMember[]
    priorMessages: readonly RoomMessage[]
  }
): boolean {
  if (context.isFinalDeliverable || context.isToolAction) return true
  if (post.media?.length) return true

  const decisionKey = (text: string): string =>
    normalizeKey(stripMentions(stripDelegationClauses(stripInvisible(text), context.members), context.members))

  const recent = recentBotMessages(context.priorMessages)

  // Recent-window features are derived lazily so a plain prose turn never scans the 10 prior
  // messages for decisions, artifact refs, or code blocks, and prose keys/bigrams are built once.
  let recentKeys: string[] | undefined
  let recentKeyBigrams: Array<Set<string> | undefined> | undefined
  const isNovelProseKey = (key: string): boolean => {
    if (!key) return false
    recentKeys ??= recent.map((m) => proseKey(m.text, context.members).key)
    const keyBigrams = key.length >= 20 ? bigrams(key) : undefined
    for (let i = 0; i < recentKeys.length; i++) {
      const prev = recentKeys[i]!
      if (!prev) continue
      if (prev === key) return false
      if (!keyBigrams || prev.length < 20) continue
      recentKeyBigrams ??= new Array<Set<string> | undefined>(recentKeys.length)
      let prevBigrams = recentKeyBigrams[i]
      if (!prevBigrams) {
        prevBigrams = bigrams(prev)
        recentKeyBigrams[i] = prevBigrams
      }
      if (jaccardAtLeastThreshold(keyBigrams, prevBigrams)) return false
    }
    return true
  }

  const decisions = extractMessageDecisions(post)
    .map((d) => decisionKey(d.text))
    .filter((key) => key && !PLACEHOLDER_DECISION_RE.test(key))
  if (decisions.length > 0) {
    const recentDecisions = new Set<string>()
    for (const m of recent) {
      for (const d of extractMessageDecisions(m)) recentDecisions.add(decisionKey(d.text))
    }
    if (decisions.some((key) => !recentDecisions.has(key) && isNovelProseKey(key))) return true
  }

  const postRefs = extractConcreteArtifactRefs(post)
  if (postRefs.length > 0) {
    const unseenRefs = new Set(postRefs)
    for (const m of recent) {
      for (const ref of extractConcreteArtifactRefs(m)) unseenRefs.delete(ref)
      if (unseenRefs.size === 0) break
    }
    if (unseenRefs.size > 0) return true
  }

  const codeKey = extractCodeOrDiff(post.text)
  if (codeKey && isNovelKey(codeKey, recent.map((m) => extractCodeOrDiff(m.text)))) return true

  const { key, withoutLabels } = proseKey(post.text, context.members)
  return isSubstantiveKey(key, withoutLabels) && isNovelProseKey(key)
}

/**
 * Advance stall counters after a completed autonomous member turn.
 * Progress zeroes the episode (`undefined`); otherwise the counter increments
 * while preserving whether the Stage 1 reminder already fired and when.
 */
export function recordStallTurn(
  state: RoomStallState | undefined,
  progressed: boolean
): RoomStallState | undefined {
  if (progressed) return undefined
  return {
    turns: Math.min(MAX_TRACKED_STALL_TURNS, (state?.turns ?? 0) + 1),
    reminded: state?.reminded ?? false,
    ...(state?.reminded && state.remindedAtTurn !== undefined ? { remindedAtTurn: state.remindedAtTurn } : {})
  }
}

/**
 * Decide the stall action after a non-progress turn.
 *
 * Both stages only fire when the room is about to continue (`hasQueuedTurns`);
 * a run that drains its queue simply ends instead of being nudged or paused.
 * The reminder always precedes escalation, and escalation waits a full
 * `escalateAfter` turns from the turn the reminder fired.
 */
export function evaluateRoomStall(
  state: RoomStallState | undefined,
  config: RoomStallConfig & { enabled: boolean },
  hasQueuedTurns: boolean
): RoomStallAction {
  if (!config.enabled || !hasQueuedTurns || !state) return 'none'
  if (!state.reminded) {
    return state.turns >= config.remindAfter ? 'remind' : 'none'
  }
  return state.turns >= stallEscalationTarget(state, config) ? 'escalate' : 'none'
}
