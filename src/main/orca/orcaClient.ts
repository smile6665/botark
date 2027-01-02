/**
 * Native Orca (https://orca.dev) client for the Electron main process.
 *
 * Talks to a running Orca runtime exclusively through the documented `orca`
 * CLI (https://orca.dev/docs/cli/reference) with `--json` output:
 *
 *   orca status --json
 *   orca bot list --json
 *   orca bot chats --bot <name> --json
 *   orca agent send orca_session_id:<id> "<text>" --json
 *   orca agent wait <request-id> --timeout <seconds> --json
 *   orca agent read orca_session_id:<id> --json
 *
 * A paired Remote Orca Server is selected with `--environment <host>`.
 * Commands run via `execFile` with an argument array — never a shell — so
 * bot names and message text cannot be interpreted by a shell.
 *
 * SCHEMA: `status`, `bot list`, `bot chats`, `agent send`, and `agent read`
 * verified against Orca v1.4.305, `agent wait` and error envelopes verified
 * against v1.4.309 (2026-12-14): envelope `{ id, ok, result, _meta }`, bots
 * under `result.bots` with `id`/`name`/`agent`/`specialty`, chats under
 * `result.chats` with `id`/`title`/`lastActivityAt` (ms epoch)/`home`/`closed`,
 * send request id nested at `result.receipt.requestId`, read entries under
 * `result.entries` (`kind: 'tool' | 'message'`, `role`, `text`; no ids or
 * timestamps; `--limit` max 100), wait verdicts under `result.status` +
 * `result.reason` (`ok: true` even on non-zero exits), and CLI errors under
 * `error: { code, message }`. Parsers also accept legacy/bare variants pinned
 * by fixture tests.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import type { OrcaBotInfo, OrcaChatInfo, OrcaHistoryMessage } from '@shared/ipc'
import { orcaHash, orcaHistoryHash } from '@shared/orcaHistory'

export { orcaHash }

export interface OrcaClientConfig {
  /** Path to the `orca` binary; empty/omitted means `orca` from PATH. */
  binaryPath?: string
  /** Paired Remote Orca Server name (`--environment <host>`); empty = local. */
  environment?: string
}

export type OrcaErrorCode =
  | 'cli-missing'
  | 'cli-failed'
  | 'invalid-input'
  | 'invalid-json'
  | 'timeout'
  | 'aborted'
  | 'no-chat'
  | 'no-reply'

export class OrcaCliError extends Error {
  readonly code: OrcaErrorCode
  readonly exitCode?: number
  readonly stderr?: string

  constructor(code: OrcaErrorCode, message: string, opts?: { exitCode?: number; stderr?: string }) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
    this.exitCode = opts?.exitCode
    this.stderr = opts?.stderr
  }
}

export interface OrcaRunResult {
  stdout: string
  stderr: string
  exitCode: number
}

/** Injectable process runner so parsers/flows are unit-testable without Orca. */
export type OrcaRunner = (
  binary: string,
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal }
) => Promise<OrcaRunResult>

/**
 * Format a command for diagnostics without ever embedding the outbound user
 * message (`agent send` positional text), which can contain private prompts
 * and would otherwise be persisted in account `statusDetail`.
 */
export function formatOrcaCommand(binary: string, args: string[]): string {
  const isSend = args[0] === 'agent' && args[1] === 'send'
  const hasPositionalTarget = isSend && Boolean(args[2]) && !args[2]!.startsWith('--')
  const safeArgs = isSend
    ? args.map((arg, idx) =>
        (hasPositionalTarget && idx === 3) || (idx > 0 && args[idx - 1] === '--text')
          ? '<message redacted>'
          : arg
      )
    : args
  return `${binary} ${safeArgs.join(' ')}`
}

/**
 * The Orca CLI argument parser treats any token starting with `--` as a flag
 * (even in positional slots) and does not support `--` end-of-options.
 */
export function assertSafeOrcaArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new OrcaCliError('invalid-input', `${label}不能为空`)
  }
  if (trimmed.startsWith('--') || trimmed.includes('\0')) {
    throw new OrcaCliError(
      'invalid-input',
      `${label}不能以 "--" 开头（orca CLI 会将其解析为命令行参数）`
    )
  }
  return trimmed
}

/** Validate outbound message text before it becomes an `orca` CLI positional arg. */
function assertSafeOrcaMessageText(text: string): void {
  if (!text.trim()) {
    throw new OrcaCliError('invalid-input', 'Orca 消息内容不能为空')
  }
  if (text.startsWith('--') || text.includes('\0')) {
    throw new OrcaCliError(
      'invalid-input',
      '暂不支持发送以 "--" 开头的消息（orca CLI 参数解析器会将其当作命令行参数）。请调整开头措辞后重试。'
    )
  }
}

export const defaultOrcaRunner: OrcaRunner = (binary, args, { timeoutMs, signal }) =>
  new Promise<OrcaRunResult>((resolve, reject) => {
    execFile(
      binary,
      args,
      { timeout: timeoutMs, signal, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 })
          return
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean }
        if (err.code === 'ENOENT') {
          reject(
            new OrcaCliError(
              'cli-missing',
              `未找到 Orca CLI（${binary}）。请安装 Orca 并在「设置 → 通用 → Orca CLI」注册命令行工具，或手动填写可执行文件路径。`
            )
          )
          return
        }
        if (err.name === 'AbortError' || signal?.aborted) {
          reject(new OrcaCliError('aborted', 'Orca CLI 命令已取消'))
          return
        }
        if (err.killed) {
          reject(
            new OrcaCliError(
              'timeout',
              `Orca CLI 执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）：${formatOrcaCommand(binary, args)}`
            )
          )
          return
        }
        // Non-zero exit: hand stdout/stderr back so callers that expect a
        // JSON verdict on stdout (e.g. `agent wait` exit 2 = timed_out)
        // can still parse it.
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: typeof err.code === 'number' ? err.code : 1
        })
      }
    )
  })

/** Default binary name: `orca` on macOS/Windows, `orca-ide` on Linux. */
export function defaultOrcaBinary(platform: string = process.platform): string {
  return platform === 'linux' ? 'orca-ide' : 'orca'
}

/**
 * Well-known install locations probed when no explicit binary path is set.
 * GUI apps launched from Finder/Dock inherit a minimal PATH that usually
 * excludes ~/.local/bin (where Orca registers its macOS shim) and
 * /usr/local/bin / /opt/homebrew/bin, so a bare `orca` lookup fails even
 * though the CLI is installed.
 */
export function orcaBinaryCandidates(
  platform: string = process.platform,
  home: string = homedir()
): string[] {
  const name = defaultOrcaBinary(platform)
  if (platform === 'win32') return []
  return [posix.join(home, '.local', 'bin', name), `/usr/local/bin/${name}`, `/opt/homebrew/bin/${name}`]
}

export function isExecutableFile(path: string, platform: string = process.platform): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveOrcaBinary(
  config: OrcaClientConfig,
  probe: (path: string) => boolean = isExecutableFile,
  platform: string = process.platform,
  home: string = homedir()
): string {
  const trimmed = config.binaryPath?.trim()
  if (trimmed) {
    if (trimmed.startsWith('-') || trimmed.includes('\0')) {
      throw new OrcaCliError('invalid-input', 'Orca 可执行文件路径不能以 "-" 开头')
    }
    const expanded = trimmed.startsWith('~/') ? posix.join(home, trimmed.slice(2)) : trimmed
    const isPath = expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.')
    if (!isPath) return expanded
    if (!probe(expanded)) {
      throw new OrcaCliError('cli-missing', `Orca 可执行文件路径无效或不可执行：${expanded}`)
    }
    return expanded
  }
  for (const candidate of orcaBinaryCandidates(platform, home)) {
    if (probe(candidate)) return candidate
  }
  return defaultOrcaBinary(platform)
}

const DEFAULT_TIMEOUT_MS = 30_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** Unwrap `{ result: ... }` / `{ data: ... }` envelopes some CLIs emit. */
function unwrapEnvelope(value: unknown): unknown {
  let current = value
  for (let depth = 0; depth < 3 && isRecord(current); depth++) {
    const inner = current.result ?? current.data
    if (inner === undefined || inner === current) break
    // Only unwrap when the envelope carries no payload fields of its own
    // that the parsers look for.
    const keys = Object.keys(current).filter(
      (k) => k !== 'result' && k !== 'data' && k !== 'ok' && k !== 'id' && k !== '_meta'
    )
    if (keys.length > 0) break
    current = inner
  }
  return current
}

function listFrom(value: unknown, wrapperKeys: string[]): unknown[] {
  const unwrapped = unwrapEnvelope(value)
  if (Array.isArray(unwrapped)) return unwrapped
  if (isRecord(unwrapped)) {
    for (const key of wrapperKeys) {
      if (Array.isArray(unwrapped[key])) return unwrapped[key] as unknown[]
    }
    if (Array.isArray(unwrapped.items)) return unwrapped.items
  }
  return []
}

/** Parse `orca bot list --json` output (assumed schema, see header). */
export function parseOrcaBotList(value: unknown): OrcaBotInfo[] {
  const bots: OrcaBotInfo[] = []
  for (const entry of listFrom(value, ['bots', 'agents'])) {
    if (typeof entry === 'string' && entry.trim()) {
      bots.push({ name: entry.trim() })
      continue
    }
    if (!isRecord(entry)) continue
    const name = asString(entry.name) ?? asString(entry.bot) ?? asString(entry.id)
    if (!name) continue
    bots.push({
      name,
      id: asString(entry.id),
      model: asString(entry.model) ?? asString(entry.modelId) ?? asString(entry.agent),
      description: asString(entry.description) ?? asString(entry.purpose) ?? asString(entry.specialty)
    })
  }
  return bots
}

/** Parse `orca bot chats --bot <name> --json` output (verified v1.4.305). */
export function parseOrcaChatList(value: unknown): OrcaChatInfo[] {
  const chats: OrcaChatInfo[] = []
  for (const entry of listFrom(value, ['chats', 'conversations', 'sessions'])) {
    if (typeof entry === 'string' && entry.trim()) {
      chats.push({ id: entry.trim() })
      continue
    }
    if (!isRecord(entry)) continue
    const rawSession =
      asString(entry.orcaSessionId) ??
      asString(entry.orca_session_id) ??
      asString(entry.sessionId) ??
      asString(entry.session_id)
    const sessionId = rawSession?.replace(/^orca_session_id:/, '')
    const id = asString(entry.id) ?? asString(entry.chatId) ?? asString(entry.chat_id) ?? sessionId
    if (!id) continue
    const updatedAt =
      typeof entry.updatedAt === 'string' || typeof entry.updatedAt === 'number'
        ? entry.updatedAt
        : typeof entry.updated_at === 'string' || typeof entry.updated_at === 'number'
          ? entry.updated_at
          : typeof entry.lastActivityAt === 'string' || typeof entry.lastActivityAt === 'number'
            ? entry.lastActivityAt
            : undefined
    chats.push({
      id,
      sessionId,
      title: asString(entry.title) ?? asString(entry.name),
      updatedAt,
      home: typeof entry.home === 'boolean' ? entry.home : undefined,
      closed: typeof entry.closed === 'boolean' ? entry.closed : undefined
    })
  }
  return chats
}

/**
 * Extract a chat/session id from `orca orchestration send --chat new --json`
 * output when the runtime includes one. The concise JSON view only prints a
 * message id on some versions, so callers combine this with a before/after
 * `bot chats` diff and verify the id against the chat list.
 */
export function parseOrcaCreatedChatId(value: unknown): string | undefined {
  const keys = ['newChatId', 'chatId', 'chat_id', 'orcaSessionId', 'orca_session_id', 'sessionId', 'session_id']
  const seen = new Set<unknown>()
  const walk = (node: unknown, depth: number): string | undefined => {
    if (depth > 6 || !node || typeof node !== 'object' || seen.has(node)) return undefined
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item, depth + 1)
        if (found) return found
      }
      return undefined
    }
    const record = node as Record<string, unknown>
    for (const key of keys) {
      const raw = record[key]
      if (typeof raw === 'string' && raw.trim()) {
        const cleaned = raw.trim().replace(/^orca_session_id:/, '')
        if (cleaned) return cleaned
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === 'from' || key === 'caller' || key === 'sender' || key === 'source') continue
      const found = walk(child, depth + 1)
      if (found) return found
    }
    return undefined
  }
  return walk(value, 0)
}

function chatTarget(chat: OrcaChatInfo): string {
  return chat.sessionId ?? chat.id
}

function findChatByTarget(chats: OrcaChatInfo[], target: string): OrcaChatInfo | undefined {
  return chats.find((chat) => chat.id === target || chat.sessionId === target)
}

/** Room chats must be open and explicitly NOT Home (`home: false`); fail closed. */
function isOpenDedicatedRoomChat(chat: OrcaChatInfo | undefined): chat is OrcaChatInfo {
  return Boolean(chat && !chat.closed && chat.home === false)
}

function chatBaselineKeys(chats: OrcaChatInfo[]): Set<string> {
  const keys = new Set<string>()
  for (const chat of chats) {
    keys.add(chat.id)
    if (chat.sessionId) keys.add(chat.sessionId)
  }
  return keys
}

function chatInBaseline(chat: OrcaChatInfo, baseline: Set<string>): boolean {
  return baseline.has(chat.id) || Boolean(chat.sessionId && baseline.has(chat.sessionId))
}

interface PendingRoomChat {
  baseline: Set<string>
  id?: string
  /** Consecutive retries where the created chat was not yet visible in `bot chats`. */
  misses: number
}

/** Per bot + scope memory of a chat creation whose verification failed, so retries reuse it instead of orphaning chats. */
const pendingRoomChats = new Map<string, PendingRoomChat>()

/** Bound how many retries wait for a just-created chat to appear before giving up and creating a fresh one. */
const MAX_PENDING_ROOM_CHAT_MISSES = 3

/** Parse `orca status --json` (assumed schema): version + reachability. */
export function parseOrcaStatus(value: unknown): { version?: string; host?: string } {
  const unwrapped = unwrapEnvelope(value)
  if (!isRecord(unwrapped)) return {}
  const runtime = isRecord(unwrapped.runtime) ? unwrapped.runtime : undefined
  const target = isRecord(unwrapped.target) ? unwrapped.target : undefined
  return {
    version:
      asString(unwrapped.version) ??
      asString(unwrapped.appVersion) ??
      (runtime ? asString(runtime.appVersion) : undefined),
    host:
      asString(unwrapped.host) ??
      asString(unwrapped.hostname) ??
      asString(unwrapped.name) ??
      (target ? asString(target.environment) : undefined)
  }
}

/**
 * Parse `orca agent send ... --json`: the docs say it "reports the message
 * as accepted … and prints a request ID". Accept `requestId`/`request_id`/
 * `id`, optionally nested.
 */
export function parseOrcaSendReceipt(value: unknown): { requestId?: string; accepted: boolean } {
  const unwrapped = unwrapEnvelope(value)
  if (!isRecord(unwrapped)) return { accepted: false }
  const receipt = isRecord(unwrapped.receipt) ? unwrapped.receipt : undefined
  const mutation = isRecord(unwrapped.mutation) ? unwrapped.mutation : undefined
  const requestId =
    asString(unwrapped.requestId) ??
    asString(unwrapped.request_id) ??
    (receipt ? asString(receipt.requestId) : undefined) ??
    (mutation ? asString(mutation.requestId) : undefined)
  const status = asString(unwrapped.status) ?? asString(unwrapped.state) ?? asString(unwrapped.outcome)
  const accepted =
    unwrapped.accepted === true ||
    status === 'accepted' ||
    status === 'queued' ||
    status === 'running' ||
    Boolean(requestId)
  return { requestId, accepted }
}

export type OrcaWaitOutcome = 'done' | 'timed_out' | 'unproven' | 'fenced' | 'refused' | 'unknown'

/**
 * Parse `orca agent wait <request-id> --json` (envelope verified v1.4.309:
 * `{ ok: true, result: { requestId, status, reason } }`). Documented outcomes:
 * `done` (only `success` means it answered; `shared` joined another turn),
 * `timed_out`, `unproven`, `fenced`, `refused`. Exit 0 only for `done`,
 * 2 for `timed_out`, 1 otherwise.
 */
export function parseOrcaWait(value: unknown, exitCode: number): {
  outcome: OrcaWaitOutcome
  answered: boolean
  detail?: string
  replyText?: string
} {
  const unwrapped = unwrapEnvelope(value)
  let outcome: OrcaWaitOutcome = 'unknown'
  let detail: string | undefined
  let replyText: string | undefined
  if (isRecord(unwrapped)) {
    const raw =
      asString(unwrapped.outcome) ?? asString(unwrapped.status) ?? asString(unwrapped.state) ?? asString(unwrapped.result)
    if (raw === 'done') {
      outcome = 'done'
    } else if (raw === 'success' || raw === 'shared' || raw === 'completed') {
      outcome = 'done'
      detail = raw
    } else if (raw === 'timed_out' || raw === 'timeout' || raw === 'timed-out') {
      outcome = 'timed_out'
    } else if (raw === 'unproven' || raw === 'fenced' || raw === 'refused') {
      outcome = raw
    }
    detail = detail ?? asString(unwrapped.detail) ?? asString(unwrapped.reason) ?? asString(unwrapped.turnOutcome)
    replyText =
      asString(unwrapped.reply) ?? asString(unwrapped.replyText) ?? asString(unwrapped.text) ?? asString(unwrapped.answer)
  }
  if (outcome === 'unknown') {
    if (exitCode === 0) outcome = 'done'
    else if (exitCode === 2) outcome = 'timed_out'
  }
  const answered = outcome === 'done' && detail !== 'shared'
  return { outcome, answered, detail, replyText }
}

/**
 * Extract the latest assistant reply from `orca agent read --json`
 * (assumed schema): a messages/turns array with role + text/content, or a
 * plain `text`/`reply` field.
 */
export function parseOrcaReadReply(value: unknown): string | undefined {
  const unwrapped = unwrapEnvelope(value)
  if (typeof unwrapped === 'string' && unwrapped.trim()) return unwrapped.trim()
  if (!isRecord(unwrapped)) return undefined
  const direct = asString(unwrapped.reply) ?? asString(unwrapped.replyText) ?? asString(unwrapped.answer)
  if (direct) return direct
  const messages = listFrom(unwrapped, ['messages', 'turns', 'entries', 'history'])
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i]
    if (!isRecord(entry)) continue
    const role = asString(entry.role) ?? asString(entry.author) ?? asString(entry.kind)
    if (role && role !== 'assistant' && role !== 'agent' && role !== 'bot' && role !== 'model') continue
    const text =
      asString(entry.text) ??
      asString(entry.content) ??
      asString(entry.body) ??
      asString(entry.message)
    if (text) return text
  }
  return asString(unwrapped.text)
}

export interface OrcaTranscriptEntry {
  role: 'user' | 'assistant'
  text: string
}

/**
 * Parse ordered message entries from `agent read --json`, preserving entry
 * order (and `NO_REPLY` markers) so turn-reply extraction can prove a new
 * assistant entry appeared after the sent user message rather than comparing
 * reply strings.
 */
export function parseOrcaTranscriptEntries(value: unknown): OrcaTranscriptEntry[] {
  const entries: OrcaTranscriptEntry[] = []
  for (const entry of listFrom(value, ['entries', 'messages', 'turns', 'history'])) {
    if (!isRecord(entry)) continue
    const kind = asString(entry.kind)
    if (kind && kind !== 'message') continue
    const rawRole = asString(entry.role) ?? asString(entry.author)
    const role =
      rawRole === 'user'
        ? 'user'
        : rawRole === 'assistant' || rawRole === 'agent' || rawRole === 'bot' || rawRole === 'model'
          ? 'assistant'
          : undefined
    if (!role) continue
    const text =
      typeof entry.text === 'string'
        ? entry.text
        : typeof entry.content === 'string'
          ? entry.content
          : typeof entry.body === 'string'
            ? entry.body
            : typeof entry.message === 'string'
              ? entry.message
              : ''
    if (!text.trim()) continue
    entries.push({ role, text })
  }
  return entries
}

function sameTranscriptEntry(a: OrcaTranscriptEntry, b: OrcaTranscriptEntry): boolean {
  return a.role === b.role && a.text === b.text
}

/**
 * Extract the reply for the turn that sent `sentText` after `baseline`.
 *
 * `agent read` returns the newest N entries, so the previously seen portion of
 * `after` is a suffix of `baseline`; aligning that overlap isolates entries
 * appended during this turn even when the bot repeats the exact same reply
 * text twice in a row. When `baseline` is unavailable, only an assistant entry
 * strictly after the sent user message is accepted.
 */
export function extractOrcaTurnReply(
  baseline: OrcaTranscriptEntry[] | undefined,
  afterValue: unknown,
  sentText: string
): string | undefined {
  const after = parseOrcaTranscriptEntries(afterValue)
  if (after.length === 0) {
    const unwrapped = unwrapEnvelope(afterValue)
    if (isRecord(unwrapped)) {
      const direct = asString(unwrapped.reply) ?? asString(unwrapped.replyText) ?? asString(unwrapped.answer)
      return direct && direct.trim() !== 'NO_REPLY' ? direct : undefined
    }
    return undefined
  }

  let candidates: OrcaTranscriptEntry[]
  if (baseline) {
    let overlap = 0
    const maxOverlap = Math.min(baseline.length, after.length)
    for (let k = 1; k <= maxOverlap; k++) {
      let matches = true
      for (let i = 0; i < k; i++) {
        if (!sameTranscriptEntry(after[i]!, baseline[baseline.length - k + i]!)) {
          matches = false
          break
        }
      }
      if (matches) overlap = k
    }
    candidates = after.slice(overlap)
  } else {
    candidates = after
  }

  let sentIdx = -1
  for (let i = candidates.length - 1; i >= 0; i--) {
    if (candidates[i]!.role === 'user' && candidates[i]!.text.trim() === sentText.trim()) {
      sentIdx = i
      break
    }
  }
  if (sentIdx < 0) {
    if (!baseline) return undefined
    const lastUserIdx = candidates.findLastIndex((entry) => entry.role === 'user')
    if (lastUserIdx >= 0) return undefined
    sentIdx = -1
  }
  for (let i = candidates.length - 1; i > sentIdx; i--) {
    const entry = candidates[i]!
    if (entry.role !== 'assistant') continue
    return entry.text.trim() === 'NO_REPLY' ? undefined : entry.text
  }
  return undefined
}

/** FNV-1a hash re-exported from `@shared/orcaHistory`; see `orcaHistoryHash`. */

function parseOrcaTimestamp(entry: Record<string, unknown>): number | undefined {
  for (const key of ['createdAt', 'timestamp', 'ts', 'at', 'time']) {
    const value = entry[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      // Seconds vs ms epoch: current ms values are ~1.8e12, seconds ~1.8e9.
      return value < 1e11 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/**
 * Parse `orca agent read --json` into chat history (verified v1.4.305):
 * `result.entries[]` mixing `{ kind: 'tool', name, state }` with
 * `{ kind: 'message', role: 'user' | 'assistant', text }`. Tool entries and
 * literal `NO_REPLY` assistant entries are skipped. Verified entries carry
 * no id or timestamp, so ids are content-derived (session + role + text +
 * occurrence among identical messages) — stable across re-reads of the same
 * transcript window, so re-hydration never duplicates.
 */
export function parseOrcaHistory(value: unknown, sessionId?: string): OrcaHistoryMessage[] {
  const messages: OrcaHistoryMessage[] = []
  const occurrences = new Map<string, number>()
  for (const entry of listFrom(value, ['entries', 'messages', 'turns', 'history'])) {
    if (!isRecord(entry)) continue
    const kind = asString(entry.kind)
    if (kind && kind !== 'message') continue
    const rawRole = asString(entry.role) ?? asString(entry.author)
    const role =
      rawRole === 'user'
        ? 'user'
        : rawRole === 'assistant' || rawRole === 'agent' || rawRole === 'bot' || rawRole === 'model'
          ? 'assistant'
          : undefined
    if (!role) continue
    const text =
      typeof entry.text === 'string'
        ? entry.text
        : typeof entry.content === 'string'
          ? entry.content
          : typeof entry.body === 'string'
            ? entry.body
            : ''
    if (!text.trim()) continue
    if (role === 'assistant' && text.trim() === 'NO_REPLY') continue
    const cliId = asString(entry.id) ?? asString(entry.messageId) ?? asString(entry.message_id)
    let id: string
    if (cliId) {
      id = `orca_${cliId}`
    } else {
      const key = `${sessionId ?? ''}|${role}|${text}`
      const occurrence = occurrences.get(key) ?? 0
      occurrences.set(key, occurrence + 1)
      id = `orca_h_${orcaHistoryHash(sessionId, role, text)}_${occurrence}`
    }
    const createdAt = parseOrcaTimestamp(entry)
    messages.push({ id, role, text, ...(createdAt !== undefined ? { createdAt } : {}) })
  }
  return messages
}

/**
 * `orca agent read --limit` accepts at most 100 entries (default 20). Request
 * the maximum so history hydration covers the latest 100 message entries.
 */
export const ORCA_READ_LIMIT = 100
export const ORCA_HISTORY_LIMIT = 100

export interface OrcaSendResult {
  /** CLI request id from `agent send`, when reported. */
  requestId?: string
  sessionId: string
  replyText?: string
  /** Turn finished but no reply text could be extracted. */
  noReply: boolean
  waitOutcome: OrcaWaitOutcome
}

export class OrcaCliClient {
  private readonly config: OrcaClientConfig
  private readonly runner: OrcaRunner

  constructor(config: OrcaClientConfig = {}, runner: OrcaRunner = defaultOrcaRunner) {
    this.config = config
    this.runner = runner
  }

  get binary(): string {
    return resolveOrcaBinary(this.config)
  }

  private args(base: string[]): string[] {
    const environment = this.config.environment?.trim().replace(/^--environment[=\s]+/, '').trim()
    if (!environment) return base
    return [...base, '--environment', assertSafeOrcaArg(environment, 'Orca 配对主机')]
  }

  private async runJson(
    base: string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal; allowNonZero?: boolean }
  ): Promise<{ value: unknown; exitCode: number }> {
    const binary = this.binary
    const args = [...this.args(base), '--json']
    const commandLabel = formatOrcaCommand(binary, args)
    const result = await this.runner(binary, args, {
      timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: opts?.signal
    })
    const stdout = result.stdout.trim()
    let value: unknown
    if (stdout) {
      try {
        value = JSON.parse(stdout)
      } catch {
        throw new OrcaCliError(
          'invalid-json',
          `Orca CLI 未返回 JSON 输出（\`${commandLabel}\`）：${stdout.slice(0, 200)}`,
          { exitCode: result.exitCode, stderr: result.stderr }
        )
      }
    }
    if (result.exitCode !== 0 && !opts?.allowNonZero) {
      const errorRecord = isRecord(value) && isRecord(value.error) ? value.error : undefined
      const detail =
        ((errorRecord ? asString(errorRecord.message) : undefined) ??
          (isRecord(value) ? asString(value.error) ?? asString(value.message) : undefined)) ||
        result.stderr.trim() ||
        stdout.slice(0, 200)
      throw new OrcaCliError(
        'cli-failed',
        detail
          ? `Orca CLI 执行失败（退出码 ${result.exitCode}）：${commandLabel} — ${detail}`
          : `Orca CLI 执行失败（退出码 ${result.exitCode}）：${commandLabel}`,
        { exitCode: result.exitCode, stderr: result.stderr }
      )
    }
    return { value, exitCode: result.exitCode }
  }

  async status(signal?: AbortSignal): Promise<{ version?: string; host?: string }> {
    const { value } = await this.runJson(['status'], { signal })
    return parseOrcaStatus(value)
  }

  /**
   * Resolve the dedicated collaboration-room chat for a bot — never Home.
   *
   * With `chatId` given, the chat list is re-validated: the chat must still
   * exist (by chat id or session id), be open, and be explicitly NOT Home
   * (`home === false`); a stale, closed, or Home room chat is replaced with
   * a fresh dedicated one. Without `chatId`, a new dedicated chat is created
   * via `orca orchestration send --to bot:<name> --chat new --type handoff`,
   * and the exact created chat is identified from the send result and/or a
   * before/after chat-list diff, then verified open + non-Home. Home chats
   * are filtered out in every branch (fail closed when `home` is missing).
   * A creation whose post-check failed is remembered per bot + scope so the
   * next retry validates and reuses that exact chat instead of creating
   * another orphan.
   */
  async ensureRoomChat(
    botName: string,
    chatId?: string,
    signal?: AbortSignal,
    scope?: string
  ): Promise<string> {
    const safeBotName = assertSafeOrcaArg(botName, 'Orca Bot 名称')
    const safeChatId = chatId
      ? assertSafeOrcaArg(chatId.replace(/^orca_session_id:/, ''), 'Orca 会话 ID')
      : undefined
    const pendingKey = `${this.binary}\0${this.config.environment ?? ''}\0${safeBotName}\0${scope ?? ''}`
    const creationFailed = (): OrcaCliError =>
      new OrcaCliError('no-chat', `无法为 Orca Bot「${botName}」创建专用协作会话，请稍后重试。`)
    let chats: OrcaChatInfo[]
    if (safeChatId) {
      chats = await this.listChats(safeBotName, signal)
      const existing = findChatByTarget(chats, safeChatId)
      if (isOpenDedicatedRoomChat(existing)) return chatTarget(existing)
    } else {
      chats = await this.listChats(safeBotName, signal)
      const pending = pendingRoomChats.get(pendingKey)
      if (pending) {
        let reused: OrcaChatInfo | undefined
        // Whether the earlier creation is now observable (so a fresh baseline is
        // safe) versus still invisible to `bot chats` (eventual consistency).
        let settled: boolean
        if (pending.id) {
          const candidate = findChatByTarget(chats, pending.id)
          settled = candidate !== undefined
          if (isOpenDedicatedRoomChat(candidate)) reused = candidate
        } else {
          const fresh = chats.filter((chat) => !chatInBaseline(chat, pending.baseline))
          settled = fresh.length > 0
          if (fresh.length === 1 && isOpenDedicatedRoomChat(fresh[0])) reused = fresh[0]
        }
        if (reused) {
          pendingRoomChats.delete(pendingKey)
          return chatTarget(reused)
        }
        if (!settled && pending.misses < MAX_PENDING_ROOM_CHAT_MISSES) {
          // Keep the pending binding so the next retry picks up the chat we
          // already created instead of spawning a duplicate room chat.
          pendingRoomChats.set(pendingKey, { ...pending, misses: pending.misses + 1 })
          throw creationFailed()
        }
        pendingRoomChats.delete(pendingKey)
      }
    }
    const baseline = chatBaselineKeys(chats)
    pendingRoomChats.set(pendingKey, { baseline, misses: 0 })
    const inviteSubject = 'BotArk collaboration room'
    const inviteBody =
      'This chat is the dedicated channel for a BotArk collaboration room. ' +
      'Room messages from BotArk will arrive here; keep replies in this chat.'
    let createdFromOutput: string | undefined
    try {
      const sent = await this.runJson(
        [
          'orchestration', 'send',
          '--to', `bot:${safeBotName}`,
          '--chat', 'new',
          '--type', 'handoff',
          '--subject', inviteSubject,
          '--body', inviteBody
        ],
        { signal, timeoutMs: 60_000 }
      )
      createdFromOutput = parseOrcaCreatedChatId(sent.value)
      if (createdFromOutput) pendingRoomChats.set(pendingKey, { baseline, id: createdFromOutput, misses: 0 })
    } catch (error) {
      // Keep the baseline so a retry can detect a chat created before abort/timeout.
      throw error
    }
    let after: OrcaChatInfo[]
    try {
      after = await this.listChats(safeBotName, signal)
    } catch (error) {
      // Keep the pending record so the next retry can verify/reuse the created chat.
      throw error
    }
    const outputCandidate = createdFromOutput
      ? findChatByTarget(after, createdFromOutput)
      : undefined
    let created: OrcaChatInfo
    if (outputCandidate && !chatInBaseline(outputCandidate, baseline)) {
      created = outputCandidate
    } else {
      const fresh = after.filter((chat) => !chatInBaseline(chat, baseline))
      if (fresh.length !== 1) {
        // `fresh.length === 0` (or an exact id from send output not listed yet):
        // the chat we just created is not visible yet — keep the pending binding
        // so the next retry reuses it instead of creating a duplicate.
        // Multiple fresh chats with no id are ambiguous: drop the stale baseline.
        if (fresh.length > 1 && !createdFromOutput) pendingRoomChats.delete(pendingKey)
        else pendingRoomChats.set(pendingKey, { baseline, id: createdFromOutput, misses: 0 })
        throw creationFailed()
      }
      created = fresh[0]!
    }
    const createdId = createdFromOutput ?? created.id
    if (!isOpenDedicatedRoomChat(created)) {
      // Remember the exact chat so a retry can re-validate it once its metadata
      // settles (e.g. `home: false` populated) instead of creating a second chat.
      pendingRoomChats.set(pendingKey, { baseline, id: createdId, misses: 0 })
      throw creationFailed()
    }
    pendingRoomChats.delete(pendingKey)
    return chatTarget(created)
  }

  async listBots(signal?: AbortSignal): Promise<OrcaBotInfo[]> {
    const { value } = await this.runJson(['bot', 'list'], { signal })
    return parseOrcaBotList(value)
  }

  async listChats(botName: string, signal?: AbortSignal): Promise<OrcaChatInfo[]> {
    const safeBotName = assertSafeOrcaArg(botName, 'Orca Bot 名称')
    const { value } = await this.runJson(['bot', 'chats', '--bot', safeBotName], { signal })
    return parseOrcaChatList(value)
  }

  /**
   * Resolve the chat session to message for a bot.
   *
   * Prefer the owner's non-closed Home chat (`home: true`): a bot's most
   * recent chat is often an automation thread (scheduled watcher/tidy runs),
   * and user messages must never land in those. Only when no Home chat is
   * reported do we fall back to the most recently active non-closed chat.
   * Within the preferred group, a chat reporting an explicit session id
   * wins; otherwise its chat id is the `orca_session_id:` target.
   */
  async resolveBotSession(botName: string, signal?: AbortSignal): Promise<string> {
    const chats = await this.listChats(botName, signal)
    const open = chats.filter((c) => !c.closed)
    if (open.length === 0) {
      throw new OrcaCliError(
        'no-chat',
        chats.length === 0
          ? `Orca Bot「${botName}」还没有任何会话。请先在 Orca 中打开一次它的对话，然后重试。`
          : `Orca Bot「${botName}」没有未关闭的会话。请先在 Orca 中打开它的 Home 会话，然后重试。`
      )
    }
    const byRecency = (a: OrcaChatInfo, b: OrcaChatInfo): number => {
      const ta = typeof a.updatedAt === 'number' ? a.updatedAt : Date.parse(String(a.updatedAt ?? '')) || 0
      const tb = typeof b.updatedAt === 'number' ? b.updatedAt : Date.parse(String(b.updatedAt ?? '')) || 0
      return tb - ta
    }
    const home = open.filter((c) => c.home).sort(byRecency)
    const preferred = home.length > 0 ? home : [...open].sort(byRecency)
    const chat = preferred.find((c) => c.sessionId) ?? preferred[0]!
    return chat.sessionId ?? chat.id
  }

  /**
   * Read the bot's Home chat history via `agent read --limit 100`, so messages
   * sent outside BotArk (Orca app, automations reporting to Home) sync in
   * without waiting for the next BotArk send. The CLI caps `--limit` at 100
   * entries; provisional content-derived ids are reconciled against previously
   * hydrated ids in the renderer so sliding the window never renumbers older
   * repeats.
   */
  async getHistory(
    botName: string,
    signal?: AbortSignal
  ): Promise<{ sessionId: string; messages: OrcaHistoryMessage[] }> {
    const sessionId = await this.resolveBotSession(botName, signal)
    const { value } = await this.runJson(
      ['agent', 'read', `orca_session_id:${sessionId}`, '--limit', String(ORCA_READ_LIMIT)],
      { signal }
    )
    const messages = parseOrcaHistory(value, sessionId)
    return { sessionId, messages: messages.slice(-ORCA_HISTORY_LIMIT) }
  }

  /**
   * Send a message into one specific chat (by chat id / session id) and wait
   * for the turn to finish. Collaboration rooms use this with the member's
   * dedicated room chat; Home resolution never happens on this path.
   * `onAccepted` fires as soon as `agent send` reports acceptance.
   */
  async sendToChat(args: {
    botName: string
    chatId: string
    text: string
    waitTimeoutSeconds?: number
    signal?: AbortSignal
    onAccepted?: (requestId?: string) => void
  }): Promise<OrcaSendResult> {
    assertSafeOrcaMessageText(args.text)
    const chatId = assertSafeOrcaArg(args.chatId.replace(/^orca_session_id:/, ''), 'Orca 会话 ID')
    const chats = await this.listChats(args.botName, args.signal)
    const chat = findChatByTarget(chats, chatId)
    if (!isOpenDedicatedRoomChat(chat)) {
      throw new OrcaCliError(
        'no-chat',
        'Orca 协作会话不可用（会话不存在、已关闭或为 Home 会话）'
      )
    }
    return this.sendToSessionTarget(chatTarget(chat), args)
  }

  /**
   * Send a message to a bot chat and wait for the turn to finish.
   * `onAccepted` fires as soon as `agent send` reports acceptance — after
   * that point a failure is a missing reply, never "not sent".
   */
  async sendAndWait(args: {
    botName: string
    sessionId?: string
    text: string
    waitTimeoutSeconds?: number
    signal?: AbortSignal
    onAccepted?: (requestId?: string) => void
  }): Promise<OrcaSendResult> {
    assertSafeOrcaMessageText(args.text)
    const rawSession = args.sessionId?.replace(/^orca_session_id:/, '').trim()
    if (rawSession) assertSafeOrcaArg(rawSession, 'Orca 会话 ID')
    const sessionId = rawSession || (await this.resolveBotSession(args.botName, args.signal))
    return this.sendToSessionTarget(sessionId, args)
  }

  /**
   * Shared send / wait / read-back core for `sendAndWait` (1-1 Home chats)
   * and `sendToChat` (dedicated room chats). `sessionId` is the resolved
   * `orca_session_id:` target, already validated by the caller.
   */
  private async sendToSessionTarget(
    sessionId: string,
    args: {
      text: string
      waitTimeoutSeconds?: number
      signal?: AbortSignal
      onAccepted?: (requestId?: string) => void
    }
  ): Promise<OrcaSendResult> {
    assertSafeOrcaMessageText(args.text)
    const target = `orca_session_id:${sessionId}`
    // Baseline transcript snapshot before sending, so read-back only accepts
    // an assistant entry appended during this turn (even if identical to an
    // earlier reply).
    const baseline = await this.runJson(
      ['agent', 'read', target, '--limit', String(ORCA_READ_LIMIT)],
      { signal: args.signal }
    )
      .then((read) => parseOrcaTranscriptEntries(read.value))
      .catch((error: unknown) => {
        if (args.signal?.aborted) throw error
        return undefined
      })
    const sent = await this.runJson(['agent', 'send', target, args.text], { signal: args.signal })
    const receipt = parseOrcaSendReceipt(sent.value)
    if (!receipt.accepted) {
      throw new OrcaCliError('cli-failed', 'Orca CLI 未确认消息已被接受')
    }
    if (receipt.requestId) assertSafeOrcaArg(receipt.requestId, 'Orca 请求 ID')
    args.onAccepted?.(receipt.requestId)

    const waitSeconds = Math.min(600, Math.max(1, Math.round(args.waitTimeoutSeconds ?? 300)))
    let waitOutcome: OrcaWaitOutcome = 'unknown'
    let waitAnswered = false
    let replyText: string | undefined
    if (receipt.requestId) {
      const waited = await this.runJson(
        ['agent', 'wait', receipt.requestId, '--timeout', String(waitSeconds)],
        { timeoutMs: (waitSeconds + 30) * 1000, signal: args.signal, allowNonZero: true }
      )
      const parsed = parseOrcaWait(waited.value, waited.exitCode)
      waitOutcome = parsed.outcome
      waitAnswered = parsed.answered
      replyText = parsed.replyText
      if (waitOutcome === 'refused' || waitOutcome === 'fenced') {
        throw new OrcaCliError(
          'no-reply',
          waitOutcome === 'refused'
            ? 'Orca 智能体在开始运行前拒绝了该消息'
            : '等待回复期间，Orca 会话已被替换'
        )
      }
    }
    // Agents use the literal token NO_REPLY to stay silent in a chat; it is
    // not a message for the user. Treat it as a no-reply receipt, and do
    // not read the transcript back (its latest assistant entry could be a
    // stale earlier reply).
    const waitSaidNoReply = replyText?.trim() === 'NO_REPLY'
    if (waitSaidNoReply) replyText = undefined
    // Only read the transcript back when the turn was confirmed answered (or
    // when no request id was returned to wait on) — never for timed_out,
    // unproven, unknown, or shared turns.
    const shouldReadBack = receipt.requestId ? waitAnswered : true
    if (!replyText && !waitSaidNoReply && shouldReadBack) {
      const read = await this.runJson(
        ['agent', 'read', target, '--limit', String(ORCA_READ_LIMIT)],
        { signal: args.signal }
      ).catch((error: unknown) => {
        if (args.signal?.aborted) throw error
        return null
      })
      if (read) {
        replyText = extractOrcaTurnReply(baseline, read.value, args.text)
      }
    }
    if (replyText?.trim() === 'NO_REPLY') replyText = undefined
    return {
      requestId: receipt.requestId,
      sessionId,
      replyText,
      noReply: !replyText,
      waitOutcome
    }
  }
}
