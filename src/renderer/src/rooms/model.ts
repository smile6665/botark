import type { PlatformId } from '@adapters/types'
import { createId } from '@shared/id'
import { isToolRequest } from './toolRequests'
import {
  DEFAULT_MEMORY_MAX_CHARS,
  effectiveMemoryPromptChars,
  normalizeTurnPromptOptions,
  resolveTurnMemory,
  roomMemoryBlock,
  sliceSafe,
  stripRoomProtocolLines,
  truncateRoomMessage,
  type RoomMemory,
  type RoomPromptBudget,
  type TurnPromptOptions
} from './roomMemory'
import type { ChatMediaPart } from '@/types'
import type { RoomRelayChainState } from './roomRelayCaps'
import type { RoomStallState } from './roomStallReminder'

export { advanceRoomMemory } from './roomMemory'
export type { RoomMemory, RoomPromptBudget, RoomPromptBudgetPreset, TurnPromptOptions } from './roomMemory'
export type { RoomRelayCaps, RoomRelayChainState, RoomRelayPauseReason } from './roomRelayCaps'
export type { RoomStallConfig, RoomStallPauseReason, RoomStallState } from './roomStallReminder'

export interface RoomMember {
  botId: string
  accountId: string
  platform: PlatformId
  name: string
  agentId?: string
  sessionId?: string
  hermesSessionKey?: string
  cursor: number
  /** Revision key of the last human brief already delivered to this member's upstream session. */
  briefKey?: string
}

export function freshRoomSession(platform: PlatformId) {
  return {
    cursor: 0, sessionId: undefined, briefKey: undefined,
    hermesSessionKey: platform === 'hermes' ? createId('hermes') : undefined
  }
}

export interface RoomReference {
  label: string
  text: string
}

/** Lightweight parent link stored on a room branched from another local room (#272). */
export interface RoomBranchOrigin {
  parentRoomId: string
  parentMessageId: string
  branchedAtMessageCount: number
  branchedAt: number
  /** Parent title captured at branch time, shown as a fallback after the parent is deleted. */
  parentRoomTitle?: string
}

/** Provenance attached to a user-attributed conclusion sent from a branch back to its parent room. */
export interface RoomMessageBranchSource {
  roomId: string
  roomTitle: string
  messageId: string
  author: string
}

export interface RoomMessage {
  id: string
  author: string
  text: string
  media?: ChatMediaPart[]
  mediaSource?: Pick<RoomMember, 'accountId' | 'platform' | 'agentId' | 'sessionId'>
  references?: RoomReference[]
  authorBotId?: string
  notice?: boolean
  /** Non-blocking BotArk stall nudge posted once per stall episode; not a failure notice. */
  stallReminder?: boolean
  final?: boolean
  handoffBotIds?: string[]
  localOnly?: boolean
  /** Platform message ID of a forwarded spontaneous bot post, used for per-room dedupe. */
  sourceMessageId?: string
  /** Local schedule ID when this human brief was sent by a scheduled automation. */
  scheduleId?: string
  /** Present when this user-attributed message was sent back from a branched room. */
  branchSource?: RoomMessageBranchSource
  createdAt?: number
}

export interface CollabRoom {
  id: string
  title: string
  pinned?: boolean
  /** Local unread bot replies since the room was last opened. */
  unread?: number
  /** Optional local room appearance (photo or Grok Bot character). */
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  members: RoomMember[]
  messages: RoomMessage[]
  mode: 'manual' | 'auto'
  limit: number
  brief: string
  /** Present on a native coordination room owned by this administrator. */
  coordinatorId?: string
  slackParent?: string
  slackChannel?: string
  slackThread?: string
  finalId?: string
  createdAt?: number
  /** Bounded local memory covering earlier turns beyond the raw recent window. */
  memory?: RoomMemory
  /** Optional per-room per-turn prompt injection budget (defaults to the `default` preset). */
  promptBudget?: RoomPromptBudget
  /** Present on a local room branched from a parent room message; never injected into prompts (mirrored to mobile as `MobileSyncedRoom.branchOrigin`). */
  branchOrigin?: RoomBranchOrigin
  /** Max consecutive bot→bot relay hops without a human message in `auto` mode (default 6, min 1, max 15). */
  maxRelayHops?: number
  /** Max turns a single member may take in one autonomous chain (default 3, min 1, max 10). */
  maxRevisitsPerMember?: number
  /** When false, a member cannot immediately hand back to the member that just invoked it (default true). */
  allowRelayReturn?: boolean
  /** Local-only autonomous relay chain counters; reset on human briefs, Continue, clear, and branch. */
  relayChain?: RoomRelayChainState
  /** Consecutive non-progress autonomous turns before a stall reminder (default 4, 0 = off, range 2..12). */
  stallRemindAfter?: number
  /** Additional non-progress turns after the reminder before pausing for review (default 4, range 1..12). */
  stallEscalateAfter?: number
  /** Local-only stall counters; reset on human messages, progress, Continue, clear, disable, and branch. */
  stallState?: RoomStallState
}

export function normalizeMentionName(name: string): string {
  return name.normalize('NFC').replace(/[\p{Zs}\t]+/gu, ' ').replace(/ *[·•・] */g, '·').trim().toLowerCase()
}

const horizontalSpace = '[\\p{Zs}\\t]'
export const mentionStartPattern = String.raw`(?:(?<![\p{Script=Latin}\p{M}\p{N}_.+@＠-])|(?<=(?<![\p{Script=Latin}\p{N}_])__))[@＠]`
const ignoredMentionText = new RegExp([
  // Fenced blocks (including unclosed blocks), blockquotes, and inline backtick spans.
  /^[\p{Zs}\t]*(?<fence>(?<fenceChar>`|~)\k<fenceChar>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^[\p{Zs}\t]*\k<fence>\k<fenceChar>*[\p{Zs}\t]*\r?$|(?![\s\S]))/u.source,
  String.raw`^[\p{Zs}\t]*>[^\n]*`,
  /(?<!`)(?<ticks>`+)(?!`)[\s\S]*?(?<!`)\k<ticks>(?!`)/u.source,
  // Markdown link destinations, absolute URLs, and slash-prefixed paths.
  String.raw`(?<=\]\()[^)\r\n]+`,
  /(?:\b(?:[a-z][a-z\d+.-]*:\/\/|www\.|(?:[a-z\d-]+\.)+[a-z]{2,}(?=[/#?]))|\/)[^\s<>"'`()\[\]，。！？；、：]+/u.source
].join('|'), 'gimu')

function mentionNamePattern(name: string): string {
  return name.split(/([ ·])/).map((part) => {
    if (part === ' ') return `${horizontalSpace}+`
    if (part === '·') return `${horizontalSpace}*[·•・]${horizontalSpace}*`
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }).join('')
}

export interface MentionSegment {
  text: string
  member?: RoomMember
}

interface CompiledMentionRoster {
  botIds: string[]
  names: string[]
  byName: Map<string, RoomMember>
  matcher?: RegExp
}

const MAX_COMPILED_MENTION_ROSTERS = 32
const compiledMentionMatchers = new Map<string, RegExp | undefined>()
let lastMentionRoster: CompiledMentionRoster | undefined

function compileMentionRoster(members: ReadonlyArray<RoomMember>): CompiledMentionRoster {
  if (
    lastMentionRoster &&
    lastMentionRoster.botIds.length === members.length &&
    lastMentionRoster.botIds.every((id, i) => id === members[i]!.botId && lastMentionRoster!.names[i] === members[i]!.name)
  ) {
    return lastMentionRoster
  }

  const byName = new Map<string, RoomMember>()
  let signature = ''
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!
    const name = normalizeMentionName(member.name)
    if (name && !byName.has(name)) byName.set(name, member)
    signature += `${member.botId.length}:${member.botId}${member.name.length}:${member.name};`
  }

  let matcher: RegExp | undefined
  if (byName.size > 0) {
    if (compiledMentionMatchers.has(signature)) {
      matcher = compiledMentionMatchers.get(signature)
    } else {
      const names = [...byName.keys()].sort((a, b) => b.length - a.length).map(mentionNamePattern)
      // Allow Markdown's double underscores at either boundary while excluding word and domain suffixes.
      const after = String.raw`(?![\p{Script=Latin}\p{M}\p{N}]|_(?!_(?![\p{Script=Latin}\p{N}_]))|[.-][\p{L}\p{N}_]|${horizontalSpace}*[·•・]${horizontalSpace}*[\p{L}\p{N}])`
      matcher = new RegExp(`${mentionStartPattern}(${names.join('|')})${after}`, 'giu')
      if (compiledMentionMatchers.size >= MAX_COMPILED_MENTION_ROSTERS) {
        const oldest = compiledMentionMatchers.keys().next().value
        if (oldest !== undefined) compiledMentionMatchers.delete(oldest)
      }
      compiledMentionMatchers.set(signature, matcher)
    }
  }

  const compiled: CompiledMentionRoster = {
    botIds: members.map((m) => m.botId),
    names: members.map((m) => m.name),
    byName,
    matcher
  }
  lastMentionRoster = compiled
  return compiled
}

export function splitMentionSegments(
  text: string,
  members: ReadonlyArray<RoomMember>
): MentionSegment[] {
  if (!text || !members.length || !/[@＠]/u.test(text)) return text ? [{ text }] : []
  const { byName, matcher } = compileMentionRoster(members)
  if (!matcher) return [{ text }]

  const normalized = text.normalize('NFC')
  // Only decomposed text needs an offset map to preserve the original spelling in the segments.
  const offsets = normalized === text ? undefined : new Map<number, number>()
  if (offsets) {
    let offset = 0
    for (const { index, segment } of new Intl.Segmenter().segment(text)) {
      offsets.set(offset, index)
      offset += segment.normalize('NFC').length
    }
    offsets.set(offset, text.length)
  }
  const ignored = normalized.matchAll(ignoredMentionText)
  let excluded = ignored.next().value

  const segments: MentionSegment[] = []
  let cursor = 0
  for (const match of normalized.matchAll(matcher)) {
    const end = match.index + match[0].length
    while (excluded && excluded.index + excluded[0].length <= match.index) excluded = ignored.next().value
    if (excluded && end > excluded.index) continue
    const member = byName.get(normalizeMentionName(match[1]!))
    if (!member) continue
    const startOriginal = offsets?.get(match.index) ?? match.index
    const endOriginal = offsets?.get(end) ?? end
    if (startOriginal > cursor) segments.push({ text: text.slice(cursor, startOriginal) })
    segments.push({ text: text.slice(startOriginal, endOriginal), member })
    cursor = endOriginal
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) })
  }
  return segments
}

export function mentions(text: string, members: ReadonlyArray<RoomMember>): RoomMember[] {
  const seen = new Set<string>()
  const result: RoomMember[] = []
  for (const seg of splitMentionSegments(text, members)) {
    if (!seg.member) continue
    const key = seg.member.botId || seg.member.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(seg.member)
  }
  return result
}

function explicitHandoff(text: string): { botIds: string[]; text: string } | undefined {
  const reply = text.trimStart()
  const parse = (raw: string): string[] | undefined => {
    try {
      const botIds: unknown = JSON.parse(raw)
      if (Array.isArray(botIds) && botIds.every((id): id is string => typeof id === 'string' && Boolean(id))) {
        return [...new Set(botIds)]
      }
    } catch {
      /* invalid header is ordinary text */
    }
    return undefined
  }
  const header = /^\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*(?:\r?\n|$)/iu.exec(reply)
  if (header) {
    const botIds = parse(header[1]!)
    if (botIds) return { botIds, text: reply.slice(header[0].length).trimStart() }
  }
  // Some agents append the control line at the end instead of the first line.
  const trailing = /(?:^|\r?\n)[\p{Zs}\t]*\[HANDOFF\][\p{Zs}\t]*(\[[^\r\n]*\])[\p{Zs}\t]*$/iu.exec(reply)
  if (trailing) {
    const botIds = parse(trailing[1]!)
    if (botIds) return { botIds, text: reply.slice(0, trailing.index).trimEnd() }
  }
  return undefined
}

const handoffRequest = /^(?:在吗|在不在|回一声|回一下|说话|回复|回答|测试|看看|请|帮忙|处理|核实|检查|确认|审阅|评估|麻烦|能否|可否|能不能|(?:你|您)(?:在吗|在不在|能否|能不能|可以|方便)|\b(?:please|reply|review|check|could you|can you|would you)\b)/iu
const relayedHandoffRequest = /^用户(?:在问|叫|让|请|想让|想知道)(?:你|您).*?(?:在不在|在吗|回一声|回一下|说话|回复|回答)/u
const thanksOrCourtesy = /^(?:感谢|多谢|谢谢|thanks\b|thank you\b|请(?:查收|知悉|参考)|please\s+(?:see|find|note)\s+(?!if\b|whether\b))/iu
const completedWork = /^(?:[^，,？?]*(?:已完成|已通过|已确认|完毕|(?:结果|结论|报告)(?:如下|显示|表明)|\b(?:is|are|was|were)\s+(?:now\s+)?(?:complete|finished|attached)\b)|(?:确认|核实|审阅|检查|评估|测试)(?:了|完了|(?:结果|结论|报告)?\s*[:：]))/iu

function directHandoff(text: string, members: ReadonlyArray<RoomMember>): RoomMember | undefined {
  const paragraph = text
    .replace(/^(?:[\p{Zs}\t]*>[^\n]*(?:\n|$)|[\p{Zs}\t]*\r?\n)+/u, '')
    .split(/\r?\n(?=[\p{Zs}\t]*(?:\r?\n|>))/u, 1)[0]!.trimStart()
  const segments = splitMentionSegments(paragraph, members)
  const opening = segments[0]?.text
  const formatted = opening === '**' || opening === '__'
  const address = segments[formatted ? 1 : 0]
  if (!address?.member) return
  const remainder = paragraph.slice(address.text.length + (formatted ? 2 : 0))
  if (formatted && !remainder.startsWith(opening)) return
  const callout = (formatted ? remainder.slice(2) : remainder).replace(/^[\s,:，：、]+/u, '')
  const firstSentence = callout.split(/[。！!；;]|\.(?:\s|$)/u, 1)[0]!

  // Match the request at the start of the address. Words about work completed later in
  // the paragraph should not turn a deliverable (or a thank-you) into another turn.
  if (thanksOrCourtesy.test(firstSentence) || completedWork.test(firstSentence)) return
  if (handoffRequest.test(firstSentence) || relayedHandoffRequest.test(firstSentence) ||
    /[?？](?:\s|$)/u.test(firstSentence)) {
    return address.member
  }
}

type RoomReply =
  | { kind: 'tool'; text: string }
  | { kind: 'final'; text: string }
  | { kind: 'post'; text: string; botIds: string[] }

export function classifyRoomReply(reply: string, speakerId: string, roster: RoomMember[], room: CollabRoom, hasMedia = false): RoomReply {
  if (isToolRequest(reply)) return { kind: 'tool', text: reply }
  const isCoordinator = speakerId === room.coordinatorId
  const canDelegate = isCoordinator || (!room.coordinatorId && room.mode === 'auto')
  const handoff = explicitHandoff(reply)
  let text = handoff?.text ?? reply

  if ((!room.coordinatorId || isCoordinator) && isFinal(reply)) {
    const body = stripFinalPrefix(reply)
    if (!body.trim() && !hasMedia) return { kind: 'post', text: body, botIds: [] }
    const target = canDelegate ? directHandoff(body, roster) : undefined
    if (!target || target.botId === speakerId || !room.members.some((m) => m.botId === target.botId)) {
      return { kind: 'final', text: reply }
    }
    text = body
  }

  if (room.coordinatorId && !isCoordinator) return { kind: 'post', text, botIds: [room.coordinatorId] }
  if (!canDelegate) return { kind: 'post', text, botIds: [] }
  const botIds = handoff
    ? handoff.botIds.filter((id) => roster.some((m) => m.botId === id))
    : mentions(text, roster).map((m) => m.botId)
  return { kind: 'post', text, botIds }
}

function messageWithReferences(message: RoomMessage, text = message.text): string {
  return [text, ...(message.references ?? []).map((ref) =>
    `[Reference: ${ref.label}]\n${ref.text}`
  )].join('\n\n')
}

/** Human-readable label for media-only room messages, matching sidebar previews. */
export function roomMediaPreview(media: readonly ChatMediaPart[] | undefined): string {
  const first = media?.[0]
  if (!first) return ''
  const path = first.path || ''
  const rawName = first.name?.trim() ||
    (!/^data:/i.test(path) ? path.split(/[\\/]/).filter(Boolean).at(-1)?.split(/[?#]/)[0] : '') ||
    ''
  const mime = (first.mimeType || '').toLowerCase()
  const isVideo = mime.startsWith('video/') || /^data:video\//i.test(path) ||
    /\.(mp4|m4v|webm|mov|mkv|avi)(?:[?#].*)?$/i.test(rawName || path)
  const isImage = first.kind === 'image' || mime.startsWith('image/') || /^data:image\//i.test(path) ||
    /\.(png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#].*)?$/i.test(rawName || path)
  if (isImage) return rawName ? `[Image] ${rawName}` : '[Image]'
  if (isVideo) return rawName ? `[Video] ${rawName}` : '[Video]'
  return rawName ? `📎 ${rawName}` : '📎 Attachment'
}

export function isHumanRoomMessage(message: RoomMessage): boolean {
  return !message.authorBotId && (message.author === 'User' || message.author.startsWith('Slack '))
}

/**
 * Hide raw workspace `[TOOL]` request and result rows from the room transcript while
 * keeping media-only bot replies (which are marked `localOnly` for text-only mirrors).
 */
export function visibleRoomMessages(messages: readonly RoomMessage[]): RoomMessage[] {
  return messages.filter((message) =>
    !isToolRequest(message.text) && (Boolean(message.authorBotId) || message.author !== 'Tool')
  )
}

export function roomFailureNotice(name: string, delivered: boolean): string {
  return delivered ? `${name} 已收到消息，本轮还没有回复。` : `${name} 本轮未送达。`
}

/**
 * English, counter-free stall nudge shown to the next speaker inside `turnPrompt`,
 * matching the rest of the room prompt scaffolding (the transcript keeps the
 * localized `STALL_REMINDER_NOTICE` diagnostic).
 */
export const STALL_REMINDER_PROMPT_LINE =
  'This room has gone several turns without new progress. Summarize what is settled and move to the next step or a final conclusion.'

const ROOM_NOTICE_SUFFIXES = [
  ' 已收到消息，本轮还没有回复。',
  ' 本轮未送达。',
  ' received the message but hasn’t replied yet.',
  ' received the message but has not replied yet.'
] as const

export function roomNoticeMember(text: string, members: ReadonlyArray<RoomMember>): RoomMember | undefined {
  const trimmed = text.trim()
  if (!trimmed || !members.length) return undefined
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length)
  for (const suffix of ROOM_NOTICE_SUFFIXES) {
    if (!trimmed.endsWith(suffix)) continue
    const name = normalizeMentionName(trimmed.slice(0, -suffix.length))
    const exact = byLength.find((m) => normalizeMentionName(m.name) === name)
    if (exact) return exact
  }
  const enPrefix = 'The message wasn’t delivered to '
  if (trimmed.startsWith(enPrefix) && trimmed.endsWith('.')) {
    const name = normalizeMentionName(trimmed.slice(enPrefix.length, -1))
    const exact = byLength.find((m) => normalizeMentionName(m.name) === name)
    if (exact) return exact
  }
  if (/^[@＠]/u.test(trimmed)) return mentions(trimmed, members)[0]
  for (const member of byLength) {
    if (trimmed.startsWith(`${member.name} `) || trimmed.startsWith(`${member.name}：`) || trimmed.startsWith(`${member.name}:`)) {
      return member
    }
  }
  return undefined
}

export function roomRecipient(room: CollabRoom, externalAudience?: string): string {
  return [room.title, room.members.map((m) => m.name).join(', '), externalAudience].filter(Boolean).join(' · ')
}

/**
 * Members whose platform refuses to run behind another application's tool
 * protocol. Hark's policy rejects a multi-agent room frame outright, so it
 * gets a plain assistant frame and accesses local workspaces via the hardened
 * workspace portal instead of `[TOOL]` instructions.
 */
export function refusesRoomFrame(platform: PlatformId): boolean {
  return platform === 'hark'
}

/**
 * Orca bots message a dedicated per-room chat via the CLI (`ensureRoomChat`
 * creates one and Home is never resolved for room traffic), so they can join
 * rooms like any other platform. Today's adapter has no session/conversation
 * model a room turn could target, and Fo tasks run as 1-1 Wajo MCP
 * conversations, so both stay 1-1 only.
 */
export function supportsCollabRooms(platform: PlatformId): boolean {
  return platform !== 'today' && platform !== 'fo'
}

/** Deterministic revision key for the room's current human brief. */
export function roomBriefKey(room: CollabRoom): string {
  const briefIndex = room.messages.findLastIndex(isHumanRoomMessage)
  const briefId = briefIndex >= 0 ? room.messages[briefIndex]!.id : ''
  const text = room.brief ?? ''
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${briefId}:${text.length}:${(hash >>> 0).toString(36)}`
}

export function turnPrompt(
  room: CollabRoom,
  member: RoomMember,
  trigger?: RoomMessage,
  options?: TurnPromptOptions
): string {
  const opts = normalizeTurnPromptOptions(options, room.promptBudget)
  const isCoordinator = member.botId === room.coordinatorId
  const plainAssistant = refusesRoomFrame(member.platform) && !isCoordinator
  const canDelegate = isCoordinator || (!room.coordinatorId && room.mode === 'auto')

  // Repair un-rebased cursors (e.g. after legacy front-trimming): replay the retained
  // window with full framing and memory instead of silently dropping unseen messages.
  const rawCursor = Number.isFinite(member.cursor) ? Math.max(0, Math.floor(member.cursor)) : 0
  const cursorOutOfRange = rawCursor > room.messages.length
  const cursor = cursorOutOfRange ? Math.max(0, room.messages.length - opts.recentWindow) : rawCursor
  const compactFrame = opts.compactFrame ?? (rawCursor > 0 && !cursorOutOfRange)

  const rawPostText = (message: RoomMessage): string => {
    if (message.stallReminder) return STALL_REMINDER_PROMPT_LINE
    const text = plainAssistant && (message.authorBotId || message.final)
      ? stripRoomProtocolLines(message.text)
      : message.text
    return messageWithReferences(message, text)
  }
  const formatPost = (message: RoomMessage, cap = opts.maxMessageChars): string => {
    const raw = rawPostText(message)
    if (raw.length + message.author.length + 3 <= cap) return `[${message.author}] ${raw}`
    const body = truncateRoomMessage(raw, Math.max(80, cap - message.author.length - 3), room.members)
    return `[${message.author}] ${body}`
  }
  const isContextMessage = (m: RoomMessage) => !m.authorBotId || !isToolRequest(m.text)

  const botIds = room.members.map((m) => `@${m.name} = ${JSON.stringify(m.botId)}`).join(', ')
  const frame = plainAssistant
    ? 'Please help with the user’s request using the discussion and references below.'
    : [
        `Collaboration room: ${room.title}. You are @${member.name}.`,
        `Members: ${room.members.map((m) => '@' + m.name).join(', ')}.`,
        room.coordinatorId
          ? isCoordinator
            ? 'Coordinate the human brief and assign work as needed. Teammates’ replies come back to you.'
            : 'Answer the administrator’s request. Your reply returns to the administrator for review.'
          : canDelegate ? 'Review, revise and choose a writer as needed.' : 'Reply to the human brief.',
        canDelegate && (compactFrame
          ? `Room protocol: hand off with @ExactName or [HANDOFF] ["<botId>"] on line 1 (never with [FINAL]). Bot IDs: ${botIds}.`
          : 'To ask a teammate to speak next, use @ExactName in your request or put [HANDOFF] ["<botId>"] on the first line. ' +
            'Do not start with [FINAL] when handing off. [FINAL] immediately ends the round and prevents @mentions from being delivered. ' +
            `Bot IDs: ${botIds}.`),
        (!room.coordinatorId || isCoordinator) &&
          (compactFrame
            ? 'Use [FINAL] on its own first line only when no teammate needs to speak and you are giving the final answer.'
            : 'Use [FINAL] on its own first line only when no teammate needs to speak anymore and you are giving the final answer to the user.')
      ].filter(Boolean).join('\n\n')

  const briefIndex = room.messages.findLastIndex(isHumanRoomMessage)
  const currentBriefKey = roomBriefKey(room)
  const briefCap = Math.min(3_600, Math.max(480, Math.floor(opts.maxChars * 0.35)))
  const briefLabel = plainAssistant ? 'User request:\n' : 'Human brief: '
  const buildBriefSection = (missedBrief: RoomMessage | undefined): string => {
    if (missedBrief) {
      const raw = messageWithReferences(missedBrief)
      const text = raw.length <= briefCap ? raw : truncateRoomMessage(raw, briefCap, room.members)
      return `${briefLabel}${text}`
    }
    const hasSeenBrief = compactFrame && (
      member.briefKey !== undefined
        ? member.briefKey === currentBriefKey
        : briefIndex >= 0 && cursor > briefIndex && (!room.brief || room.messages[briefIndex]?.text === room.brief)
    )
    if (hasSeenBrief && room.brief.length > 240) {
      const head = room.brief.replace(/\s+/gu, ' ').trim()
      const preview = head.length > 200 ? `${sliceSafe(head, 0, 197).trimEnd()}…` : head
      return `${briefLabel}${preview} (full brief earlier in session)`
    }
    const text = room.brief.length <= briefCap ? room.brief : truncateRoomMessage(room.brief, briefCap, room.members)
    return `${briefLabel}${text}`
  }
  const buildTriggerSection = (missedTrigger: RoomMessage | undefined): string =>
    missedTrigger
      ? `${plainAssistant ? 'Earlier message relevant to this request' : 'Message that assigned this turn'}:\n${formatPost(missedTrigger)}`
      : ''

  const windowStart = Math.max(cursor, room.messages.length - opts.recentWindow)
  const memoryCap = effectiveMemoryPromptChars(opts)
  const wantsMemory = (start: number) =>
    memoryCap > 0 && (cursor === 0 || cursorOutOfRange || start > cursor || Boolean(room.memory?.notes))

  // Reserve actual frame + brief + trigger + memory budgets BEFORE choosing recent
  // messages, so heavy windows shrink instead of evicting folded room memory.
  const provisionalBrief = briefIndex >= cursor && briefIndex < windowStart ? room.messages[briefIndex] : undefined
  const provisionalTrigger = trigger && trigger.id !== provisionalBrief?.id &&
    !room.messages.slice(windowStart).some((m) => m.id === trigger.id && isContextMessage(m))
    ? trigger : undefined
  let briefSection = buildBriefSection(provisionalBrief)
  let triggerSection = buildTriggerSection(provisionalTrigger)
  const reservedMemory = wantsMemory(windowStart) ? memoryCap + 2 : 0
  const reservedFixed = frame.length + briefSection.length + triggerSection.length + reservedMemory + 16

  let chosen: Array<{ index: number; message: RoomMessage; formatted: string }> = []
  const selectRecent = (budget: number, startIndex = windowStart) => {
    chosen = []
    let used = 0
    for (let i = room.messages.length - 1; i >= startIndex; i--) {
      const message = room.messages[i]!
      if (!isContextMessage(message)) continue
      const formatted = formatPost(message)
      const cost = formatted.length + (chosen.length ? 1 : 0)
      if (chosen.length > 0 && used + cost > budget) break
      if (chosen.length === 0 && cost > budget) {
        const tight = formatPost(message, Math.max(120, budget))
        chosen.push({ index: i, message, formatted: tight })
        used += tight.length
      } else {
        chosen.push({ index: i, message, formatted })
        used += cost
      }
    }
    chosen.reverse()
  }

  let effectiveStart = windowStart
  let memorySource: RoomMemory | undefined
  let memoryRenderCap = memoryCap
  let memoryOptions: { excludeMessageIds: Set<string>; onlyMessageIds?: Set<string>; plainAssistant: boolean } | undefined
  let memorySection = ''

  const refreshDerivedSections = () => {
    effectiveStart = chosen.length ? chosen[0]!.index : room.messages.length
    const includedIds = new Set(chosen.map((c) => c.message.id))
    const missedBrief = briefIndex >= cursor && briefIndex < effectiveStart ? room.messages[briefIndex] : undefined
    if (missedBrief) includedIds.add(missedBrief.id)
    const missedTrigger = trigger && trigger.id !== missedBrief?.id && !includedIds.has(trigger.id) ? trigger : undefined
    if (missedTrigger) includedIds.add(missedTrigger.id)
    briefSection = buildBriefSection(missedBrief)
    triggerSection = buildTriggerSection(missedTrigger)

    if (!wantsMemory(effectiveStart)) {
      memorySource = undefined
      memorySection = ''
      return
    }
    memorySource = resolveTurnMemory(room, effectiveStart, DEFAULT_MEMORY_MAX_CHARS)
    const onlyMessageIds = cursor > 0 && !cursorOutOfRange
      ? new Set(room.messages.slice(cursor, effectiveStart).map((m) => m.id))
      : undefined
    memoryOptions = { excludeMessageIds: includedIds, onlyMessageIds, plainAssistant }
    memorySection = memorySource
      ? roomMemoryBlock(memorySource, { maxChars: memoryRenderCap, ...memoryOptions })
      : ''
  }

  const assemble = (): string => {
    const joined = chosen.map((c) => c.formatted).join('\n')
    const context = joined ? (plainAssistant ? `Recent discussion:\n${joined}` : joined) : ''
    return [frame, briefSection, triggerSection, memorySection, context].filter(Boolean).join('\n\n')
  }

  selectRecent(Math.max(120, opts.maxChars - reservedFixed))
  refreshDerivedSections()
  let result = assemble()

  // If sections grew after resolving missed brief/trigger/memory, shrink the raw window first.
  while (result.length > opts.maxChars && chosen.length > 1) {
    const nextStart = chosen[1]!.index
    memoryRenderCap = memoryCap
    selectRecent(Math.max(120, opts.maxChars - (result.length - chosen[0]!.formatted.length - 1)), nextStart)
    refreshDerivedSections()
    const next = assemble()
    if (next.length >= result.length) {
      chosen = chosen.slice(1)
      refreshDerivedSections()
      result = assemble()
    } else {
      result = next
    }
  }
  if (result.length > opts.maxChars && chosen.length === 1) {
    const only = chosen[0]!
    const overflow = result.length - opts.maxChars
    chosen = [{ ...only, formatted: formatPost(only.message, Math.max(160, only.formatted.length - overflow - 16)) }]
    result = assemble()
  }
  if (result.length > opts.maxChars && memorySource && memoryOptions && memorySection.length > 64) {
    memoryRenderCap = Math.max(64, memorySection.length - (result.length - opts.maxChars) - 8)
    memorySection = roomMemoryBlock(memorySource, { maxChars: memoryRenderCap, ...memoryOptions })
    result = assemble()
  }
  if (result.length > opts.maxChars && briefSection.length > 120) {
    briefSection = `${briefLabel}${sliceSafe(briefSection, briefLabel.length, briefLabel.length + 80).trimEnd()}…`
    result = assemble()
  }
  if (result.length > opts.maxChars) {
    result = sliceSafe(result, 0, opts.maxChars)
  }
  return result
}

export function isFinal(text: string): boolean {
  return /^\[FINAL\](?:\s|$)/i.test(text.trimStart())
}

export function stripFinalPrefix(text: string): string {
  return text.replace(/^\s*\[FINAL\]\s*/i, '')
}

const PROTOCOL_TAG_NAMES = new Set(['event-ref', 'elicitation', 'elicitationsgroup'])
const PROTOCOL_TAG_CANDIDATE_RE = /<\/?(?:event-ref|elicitationsgroup|elicitation)(?=[\s/>]|$)/i
const PROSE_STOP_RE = /[<`~\r\n]/g
const ELICITATIONS_CLOSE_TAG = '</elicitationsgroup'

function isTagNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-'
}

/** Case-insensitive search for a lowercase ASCII needle; -1 when absent. */
function indexOfAsciiCI(text: string, needle: string, from: number): number {
  const lastStart = text.length - needle.length
  for (let i = Math.max(0, from); i <= lastStart; i++) {
    let match = true
    for (let j = 0; j < needle.length; j++) {
      let code = text.charCodeAt(i + j)
      if (code >= 65 && code <= 90) code += 32
      if (code !== needle.charCodeAt(j)) { match = false; break }
    }
    if (match) return i
  }
  return -1
}

/**
 * True when `raw` has no protocol-tag candidate, no CR, and no 3+ newline run,
 * so `cleanRoomReplyText` can return `raw.trim()` directly without scanning
 * code spans and fences. Tag candidates or blank-line runs inside code
 * conservatively return false so the code-aware scanner can verify context.
 */
export function canFastPathCleanRoomReplyText(raw: string): boolean {
  return raw.length === 0 ||
    (!PROTOCOL_TAG_CANDIDATE_RE.test(raw) && !raw.includes('\r') && !raw.includes('\n\n\n'))
}

/**
 * Cleans one room reply bubble for display: strips protocol-only tags
 * (<event-ref>, <Elicitation>, <ElicitationsGroup>) and collapses runs of 3+
 * newlines to one blank line. Fenced code blocks and inline code spans are
 * copied verbatim — tag-like text and blank lines inside code are content,
 * not protocol.
 *
 * Implemented as a single linear scan. A tag only counts when its closing '>'
 * appears before any '<' or newline, so an unclosed streamed tag can never
 * trigger the quadratic backtracking the previous regex implementation
 * suffered from (it re-ran over the full accumulated buffer on every stream
 * delta and froze the renderer on large unclosed tags).
 *
 * publishLiveReply calls this on the full accumulated buffer on every stream
 * delta, so inputs accepted by `canFastPathCleanRoomReplyText` return
 * raw.trim() directly instead of rebuilding every character.
 */
export function cleanRoomReplyText(raw: string): string {
  if (canFastPathCleanRoomReplyText(raw)) {
    return raw.trim()
  }
  const n = raw.length
  let out = ''
  let pendingNewlines = 0
  // One failed search for a closing </ElicitationsGroup proves every later
  // search would fail too, so it is never repeated.
  let groupCloseMissing = false

  const flushNewlines = () => {
    if (pendingNewlines > 0) {
      out += pendingNewlines >= 2 ? '\n\n' : '\n'
      pendingNewlines = 0
    }
  }
  // Set when the previously emitted character was '\r': a following '\n' is
  // the second half of the same CRLF newline, not another line break.
  // Tracked across calls so a CRLF split between two chunks counts once
  // (without it, CRLF blank lines never collapse).
  let lastWasCR = false
  const emitProse = (s: string) => {
    let runStart = 0
    for (let k = 0; k < s.length; k++) {
      const code = s.charCodeAt(k)
      if (code !== 10 && code !== 13) continue
      if (k > runStart) {
        lastWasCR = false
        flushNewlines()
        out += s.slice(runStart, k)
      }
      if (code === 13) {
        pendingNewlines++
        lastWasCR = true
      } else {
        if (!lastWasCR) pendingNewlines++
        lastWasCR = false
      }
      runStart = k + 1
    }
    if (runStart < s.length) {
      lastWasCR = false
      flushNewlines()
      out += runStart === 0 ? s : s.slice(runStart)
    }
  }
  // Single SIMD-assisted pass over plain prose (no intermediate slice per span):
  // copies non-newline runs in bulk and folds CR/LF runs up to the next '<', '`', or '~'.
  const emitPlainProse = (start: number): number => {
    let runStart = start
    PROSE_STOP_RE.lastIndex = raw[start] === '~' ? start + 1 : start
    for (;;) {
      const match = PROSE_STOP_RE.exec(raw)
      if (!match) {
        if (runStart < n) {
          lastWasCR = false
          flushNewlines()
          out += runStart === 0 ? raw : raw.slice(runStart)
        }
        return n
      }
      const idx = match.index
      const code = match[0].charCodeAt(0)
      if (code !== 10 && code !== 13) {
        if (runStart < idx) {
          lastWasCR = false
          flushNewlines()
          out += raw.slice(runStart, idx)
        }
        return idx
      }
      if (idx > runStart) {
        lastWasCR = false
        flushNewlines()
        out += raw.slice(runStart, idx)
      }
      if (code === 13) {
        pendingNewlines++
        lastWasCR = true
      } else {
        if (!lastWasCR) pendingNewlines++
        lastWasCR = false
      }
      runStart = idx + 1
    }
  }
  const emitCode = (s: string) => {
    flushNewlines()
    out += s
  }
  const atLineStart = (i: number): boolean => {
    for (let j = i - 1; j >= 0; j--) {
      const ch = raw[j]!
      if (ch === '\n') return true
      if (ch !== ' ' && ch !== '\t' && ch !== '\r') return false
    }
    return true
  }
  // Length of the run of `ch` starting at `i`.
  const runLength = (i: number, ch: string): number => {
    let run = 0
    while (i + run < n && raw[i + run] === ch) run++
    return run
  }
  // Position of the blank line that ends the paragraph containing `from`
  // (or the end of the text when there is none). A blank line here is a
  // '\n' followed only by spaces/tabs/'\r' and then another '\n' or the end
  // of the text — the same stop condition the inline-span search uses.
  const paragraphEnd = (from: number): number => {
    let j = from
    while (j < n) {
      if (raw[j] === '\n') {
        let k = j + 1
        while (k < n && (raw[k] === ' ' || raw[k] === '\t' || raw[k] === '\r')) k++
        if (k >= n || raw[k] === '\n') return j
      }
      j++
    }
    return n
  }
  // Backtick runs of the paragraph currently being scanned, indexed by run
  // length (values are sorted run-start positions). Built lazily by the
  // first inline-span search in a paragraph and reused until the scan moves
  // past that paragraph's end.
  let spanParaEnd = -1
  let spanRuns: Map<number, number[]> | null = null

  let i = 0
  while (i < n) {
    const ch = raw[i]!

    if ((ch === '`' || ch === '~') && atLineStart(i)) {
      const run = runLength(i, ch)
      if (run >= 3) {
        // A backtick run closed again on the same line (```code```) is an
        // inline span, not a fence opening.
        let sameLineClose = false
        if (ch === '`') {
          const lineEnd = raw.indexOf('\n', i)
          const rest = lineEnd === -1 ? raw.slice(i + run) : raw.slice(i + run, lineEnd)
          for (let q = 0; q < rest.length; q++) {
            if (rest[q] !== '`') continue
            let r = 0
            while (q + r < rest.length && rest[q + r] === '`') r++
            if (r === run) { sameLineClose = true; break }
            q += r - 1
          }
        }
        if (!sameLineClose) {
          // Fenced block: copy verbatim through the closing fence line, or to
          // the end of the text when the fence is never closed.
          let end = n
          let p = raw.indexOf('\n', i)
          p = p === -1 ? n : p + 1
          while (p < n) {
            const nl = raw.indexOf('\n', p)
            const lineEnd = nl === -1 ? n : nl
            let q = p
            while (q < lineEnd && (raw[q] === ' ' || raw[q] === '\t')) q++
            let r = 0
            while (q + r < lineEnd && raw[q + r] === ch) r++
            const restBlank = raw.slice(q + r, lineEnd).trim() === ''
            if (r >= run && restBlank) { end = lineEnd; break }
            if (nl === -1) break
            p = nl + 1
          }
          emitCode(raw.slice(i, end))
          i = end
          continue
        }
      }
    }

    if (ch === '`') {
      const run = runLength(i, '`')
      // Inline code span: the closing run is the next run of exactly `run`
      // backticks before a blank line. The paragraph's runs are indexed
      // once and reused by every later search in that paragraph — a fresh
      // rescan per run is O(N^1.5) on text like "`".repeat(r) + "x" for
      // r = 1..K with no blank line, where every distinct run length fails
      // its search over the whole remainder.
      if (spanRuns === null || i >= spanParaEnd) {
        spanParaEnd = paragraphEnd(i)
        spanRuns = new Map()
        let p = i
        while (p < spanParaEnd) {
          if (raw[p] === '`') {
            const len = runLength(p, '`')
            const starts = spanRuns.get(len)
            if (starts) starts.push(p)
            else spanRuns.set(len, [p])
            p += len
          } else p++
        }
      }
      let close = -1
      const starts = spanRuns.get(run)
      if (starts) {
        let lo = 0
        let hi = starts.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (starts[mid]! <= i) lo = mid + 1
          else hi = mid
        }
        if (lo < starts.length) close = starts[lo]!
      }
      if (close !== -1) {
        emitCode(raw.slice(i, close + run))
        i = close + run
      } else {
        emitProse(raw.slice(i, i + run))
        i += run
      }
      continue
    }

    if (ch === '<') {
      let j = i + 1
      let closingTag = false
      if (raw[j] === '/') { closingTag = true; j++ }
      const nameStart = j
      while (j < n && isTagNameChar(raw[j]!)) j++
      const name = raw.slice(nameStart, j).toLowerCase()
      const boundary = j >= n || raw[j] === '>' || raw[j] === '/' || raw[j] === ' ' ||
        raw[j] === '\t' || raw[j] === '\r' || raw[j] === '\n'
      if (PROTOCOL_TAG_NAMES.has(name) && boundary) {
        // The tag must end at the first '>' before any '<' or newline;
        // otherwise it is unclosed streamed text, kept literally.
        let k = j
        while (k < n && raw[k] !== '>' && raw[k] !== '<' && raw[k] !== '\n') k++
        if (k < n && raw[k] === '>') {
          const tagText = raw.slice(i, k + 1)
          const selfClosing = raw[k - 1] === '/'
          if (name === 'elicitationsgroup' && !closingTag && !selfClosing && !groupCloseMissing) {
            const msgStart = indexOfAsciiCI(tagText, 'message="', 0)
            const valStart = msgStart === -1 ? -1 : msgStart + 'message="'.length
            const valEnd = valStart === -1 ? -1 : tagText.indexOf('"', valStart)
            if (valEnd !== -1) {
              // The closing tag obeys the same bound as opening tags: the
              // name must end at a boundary and its '>' must appear before
              // any '<' or newline. (An unbounded indexOf('>') jumped
              // across newlines and deleted prose, and a missing '>' left
              // groupCloseMissing unset so every later group re-ran the
              // search — quadratic during streaming.) Candidates failing
              // the bound are skipped; reaching the end without a valid
              // closing tag sets groupCloseMissing, since no later group
              // can close either.
              let closeGt = -1
              let bodyEnd = -1
              let searchFrom = k + 1
              while (!groupCloseMissing) {
                const closeIdx = indexOfAsciiCI(raw, ELICITATIONS_CLOSE_TAG, searchFrom)
                if (closeIdx === -1) { groupCloseMissing = true; break }
                const afterName = closeIdx + ELICITATIONS_CLOSE_TAG.length
                if (afterName < n && isTagNameChar(raw[afterName]!)) { searchFrom = afterName; continue }
                let g = afterName
                while (g < n && raw[g] !== '>' && raw[g] !== '<' && raw[g] !== '\n') g++
                if (g < n && raw[g] === '>') { closeGt = g; bodyEnd = closeIdx; break }
                searchFrom = afterName
              }
              if (closeGt !== -1) {
                const body = raw.slice(k + 1, bodyEnd)
                const labels: string[] = []
                let lp = 0
                for (;;) {
                  const li = indexOfAsciiCI(body, 'label="', lp)
                  if (li === -1) break
                  const lvStart = li + 'label="'.length
                  const lvEnd = body.indexOf('"', lvStart)
                  if (lvEnd === -1) break
                  labels.push(`- ${body.slice(lvStart, lvEnd)}`)
                  lp = lvEnd + 1
                }
                emitProse(`\n${tagText.slice(valStart, valEnd)}${labels.length ? '\n' + labels.join('\n') : ''}\n`)
                i = closeGt + 1
                continue
              }
            }
          }
          // event-ref / Elicitation / stray ElicitationsGroup tags — and a
          // group whose message or closing tag is unusable — drop just the tag.
          i = k + 1
          continue
        }
      }
      emitProse('<')
      i++
      continue
    }

    i = emitPlainProse(i)
  }
  flushNewlines()
  return out.trim()
}

export function roomMarkdown(room: CollabRoom, finalId = room.finalId): string {
  const final = room.messages.find((m) => m.id === finalId)
  return final
    ? `# ${room.title}\n\n${stripFinalPrefix(final.text)}\n`
    : `# ${room.title}\n\n${room.messages.map((m) => `## ${m.author}\n\n${messageWithReferences(m)}`).join('\n\n')}\n`
}
