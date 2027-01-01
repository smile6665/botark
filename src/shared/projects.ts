/**
 * Projects — a set of local folders/files plus instructions that the owner can
 * attach to local rooms and 1:1 bot chats.
 *
 * Projects reuse the workspace file tools (`src/main/mcp/workspaceFiles.ts`):
 * the `project_*` tools below are the same list/read/search/write/patch tools,
 * addressed through a virtual path `<source name>/<relative path>`.
 *
 * Content never leaves the machine on its own. A bot only receives a short
 * brief (name, instructions, a file index, latest results) and whatever files
 * it reads through the tools. PeerSync rooms (other people) never resolve a
 * project; the owner can only share chosen files by hand.
 */
import type { WorkspaceTool } from './workspace'

export interface ProjectSource {
  id: string
  /** Absolute path as picked by the owner (canonicalised when added). */
  path: string
  kind: 'folder' | 'file'
  /** Unique within the project; the first segment of every project path. */
  label: string
}

export interface Project {
  id: string
  name: string
  instructions: string
  sources: ProjectSource[]
  /** Short free-text "latest results" note. Extension point for a later results list. */
  latestResults?: string
  /**
   * Which of the owner's bots may use this project. Absent means all of them
   * (the slice 1 behaviour). A bot not listed gets no brief and no project tools.
   */
  allowedBotIds?: string[]
  /** Short outcomes of finished bot turns in attached sessions, newest first. */
  results?: ProjectResult[]
  createdAt: number
  updatedAt: number
}

/**
 * The outcome of one finished bot turn, collected from a room or 1:1 chat the
 * project is attached to. Only a short, redacted summary is kept — never the
 * transcript — and each session/bot pair keeps its newest entry.
 */
export interface ProjectResult {
  id: string
  /** `room:<id>` or `chat:<botId>` — the session it came from. */
  sourceKey: string
  sourceName: string
  botId: string
  botName?: string
  text: string
  at: number
}

/**
 * Where a project can be attached. `peer` exists so PeerSync code can ask and
 * always get "no project": peer rooms are never attached and never get the
 * default.
 */
export type ProjectTarget =
  | { kind: 'room'; id: string; /** Room mirrors to an outside audience (e.g. Slack). */ external?: boolean }
  | { kind: 'chat'; botId: string }
  | { kind: 'peer'; roomId: string }

export interface ProjectsState {
  projects: Project[]
  /** targetKey -> projectId. An empty string means "no project" (opts out of the default). */
  attachments: Record<string, string>
  defaultProjectId?: string
}

/** How the bot on a turn can reach project files. */
export type ProjectToolAccess = 'tools' | 'manual'

export interface ProjectBrief {
  projectId: string
  name: string
  text: string
  /** True when the project came from the app default rather than an explicit attachment. */
  viaDefault: boolean
}

export interface ProjectFileEntry {
  /** Virtual path: `<source label>/<relative path>`. */
  path: string
  directory: boolean
}

export type ProjectsRequest =
  | { op: 'purge' }
  | { op: 'list' }
  | { op: 'create'; name: string }
  | { op: 'update'; id: string; name?: string; instructions?: string; latestResults?: string }
  | { op: 'delete'; id: string }
  | { op: 'addSource'; id: string; kind: 'folder' | 'file' }
  | { op: 'removeSource'; id: string; sourceId: string }
  | { op: 'branchRoom'; parentId: string; roomId: string }
  | { op: 'attach'; target: ProjectTarget; projectId: string | null }
  | { op: 'setDefault'; projectId: string | null }
  | { op: 'setBots'; id: string; botIds: string[] | null }
  /** A bot turn finished in `target`; keep a short summary in its project. Resolves to whether it was kept. */
  | { op: 'collect'; target: ProjectTarget; botId: string; botName?: string; sourceName: string; text: string }
  | { op: 'deleteResult'; id: string; resultId: string }
  /**
   * `botId`: the room member taking the turn (1:1 chats carry it in the target).
   * `scope`: a 1:1 chat's hub scope (`<botId>:<accountId>`); `tools` access there
   * holds only while that scope's bot can reach the project tools.
   */
  | { op: 'brief'; maxChars?: number; target: ProjectTarget; access: ProjectToolAccess; botId?: string; scope?: string }
  | { op: 'files'; id: string; path?: string }
  | { op: 'readFile'; id: string; path: string }
  | { op: 'sharePeer'; id: string; paths: string[] }

export interface ProjectsBridge {
  request(request: ProjectsRequest): Promise<unknown>
}

export const PROJECTS_CHANNEL = 'botark:projects'

export const PROJECT_TOOL_PREFIX = 'project_'

const projectPath = {
  type: 'string',
  description: 'Project path: the source name first, e.g. "docs/readme.md". Use "." to list the project sources.'
}
function projectTool(name: string, description: string, fields: string[]): WorkspaceTool {
  return {
    name: PROJECT_TOOL_PREFIX + name,
    description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(fields.map((key) => [key, key === 'path' ? projectPath : { type: 'string' }])),
      required: fields,
      additionalProperties: false
    }
  }
}

export const projectFileTools: WorkspaceTool[] = [
  projectTool('list', 'List entries in a project folder.', ['path']),
  projectTool('read', 'Read a UTF-8 text file from the project (up to 96 KiB).', ['path']),
  projectTool('search', 'Find matching file names in the project.', ['path', 'query']),
  projectTool('write', 'Create or replace a UTF-8 text file in the project after approval.', ['path', 'text']),
  projectTool('patch', 'Replace one exact, unique piece of text in a project file after approval.', ['path', 'before', 'after'])
]

export function isProjectTool(name: string): boolean {
  return projectFileTools.some((tool) => tool.name === name)
}

/** The workspace tool behind a project tool (`project_read` -> `read`). */
export function projectToolBase(name: string): string {
  return name.startsWith(PROJECT_TOOL_PREFIX) ? name.slice(PROJECT_TOOL_PREFIX.length) : name
}

export function projectTargetKey(target: ProjectTarget): string | undefined {
  if (target.kind === 'room') return target.id ? `room:${target.id}` : undefined
  if (target.kind === 'chat') return target.botId ? `chat:${target.botId}` : undefined
  return undefined
}

/**
 * Map a workspace hub scope to a project target. Rooms use the room id as the
 * scope; 1:1 chats use `<botId>:<accountId>`. The global scope has no target.
 */
export function projectTargetForScope(scope: string): ProjectTarget | undefined {
  const id = (scope || '').trim()
  if (!id || id === '__global__') return undefined
  const colon = id.indexOf(':')
  if (colon > 0) return { kind: 'chat', botId: id.slice(0, colon) }
  return { kind: 'room', id }
}

/** The bot behind a 1:1 chat hub scope (`<botId>:<accountId>`); rooms have none. */
export function projectBotForScope(scope: string): string | undefined {
  const target = projectTargetForScope(scope)
  return target?.kind === 'chat' ? target.botId : undefined
}

/**
 * Whether a bot may use a project. Without a list every bot may; with a list
 * an unknown bot never may (fail closed).
 */
export function projectAllowsBot(project: Pick<Project, 'allowedBotIds'>, botId: string | undefined): boolean {
  if (!project.allowedBotIds) return true
  return Boolean(botId) && project.allowedBotIds.includes(botId!)
}

/** Which project applies to a target: explicit attachment first, then the app default. */
export function resolveProjectFor(
  state: ProjectsState,
  target: ProjectTarget | undefined
): { project: Project; viaDefault: boolean } | undefined {
  if (!target || target.kind === 'peer') return undefined
  const key = projectTargetKey(target)
  if (!key) return undefined
  const byId = (id: string | undefined) => (id ? state.projects.find((p) => p.id === id) : undefined)
  if (Object.hasOwn(state.attachments, key)) {
    const explicit = byId(state.attachments[key])
    return explicit ? { project: explicit, viaDefault: false } : undefined
  }
  // The default covers the owner's own chats only, never rooms mirrored to other people.
  if (target.kind === 'room' && target.external) return undefined
  const fallback = byId(state.defaultProjectId)
  return fallback ? { project: fallback, viaDefault: true } : undefined
}

const BRIEF_INSTRUCTIONS_MAX = 1200
const BRIEF_RESULTS_MAX = 600
const BRIEF_INDEX_MAX = 40
const BRIEF_COLLECTED_MAX = 3
const BRIEF_COLLECTED_TEXT_MAX = 200
/** Stored size of one collected result. */
export const PROJECT_RESULT_TEXT_MAX = 300
/** Collected results kept per project. */
export const PROJECT_RESULTS_MAX = 30
export const PROJECT_BRIEF_OPEN = '<botark-project>'
export const PROJECT_BRIEF_CLOSE = '</botark-project>'

function clip(text: string, max: number): string {
  const clean = text.trim()
  return clean.length > max ? clean.slice(0, max).trimEnd() + ' …' : clean
}

/**
 * The short per-turn project brief. Never includes file contents: only the
 * name, instructions, a bounded file index, and the latest results note.
 */
export function formatProjectBrief(
  project: Project,
  index: readonly ProjectFileEntry[],
  access: ProjectToolAccess,
  /** The session the brief is for; its own results are left out (it already has them). */
  forSourceKey?: string,
  maxChars = Infinity
): string {
  const guidance = access === 'tools'
    ? 'To open a file, use the project_list, project_read, or project_search tools with the paths above. Writes need the owner’s approval.'
    : 'You cannot open these files yourself here. Ask the owner to attach a file if you need its contents.'
  const lines = [PROJECT_BRIEF_OPEN, guidance, PROJECT_BRIEF_CLOSE]
  let remaining = maxChars - lines.join('\n').length
  function add(line: string, position = lines.length - 2): boolean {
    if (line.length + 1 > remaining) return false
    lines.splice(position, 0, line.replace(/<\/?botark-project>/gi, tag => '‹' + tag.slice(1, -1) + '›'))
    remaining -= line.length + 1
    return true
  }

  if (!add(`Project: ${clip(project.name, Math.min(120, Math.floor(maxChars / 5)))}`)) return ''
  if (project.instructions.trim()) {
    add(`Instructions: ${clip(project.instructions, Math.min(BRIEF_INSTRUCTIONS_MAX, Math.floor(remaining * 0.45)))}`)
  }
  let filesAt = lines.length - 2
  if (project.latestResults?.trim()) {
    add(`Latest results: ${clip(project.latestResults, Math.min(BRIEF_RESULTS_MAX, Math.floor(remaining / 3)))}`)
  }
  const recent = (project.results ?? []).filter((r) => r.sourceKey !== forSourceKey).slice(0, BRIEF_COLLECTED_MAX)
  const reservedForFiles = index.length ? remaining / 2 : 0
  for (const result of recent) {
    const who = [result.sourceName, result.botName].filter(Boolean).map((part) => clip(part!, 60)).join(' · ')
    const heading = result === recent[0] ? 'Recent results from other chats:\n' : ''
    const line = `${heading}- ${who}: ${clip(result.text, BRIEF_COLLECTED_TEXT_MAX)}`
    if (remaining - line.length - 1 < reservedForFiles || !add(line)) break
  }
  // Spend the remaining space on complete paths. Never truncate the tool guidance or closing tag.
  if (!index.length) add('Files: (none added)', filesAt)
  else if (add('Files:', filesAt)) {
    filesAt++
    let shown = 0
    for (const entry of index.slice(0, BRIEF_INDEX_MAX)) {
      if (!add(`- ${entry.path}${entry.directory ? '/' : ''}`, filesAt)) break
      filesAt++
      shown++
    }
    if (shown < index.length) add(`- … ${index.length - shown} more`, filesAt)
  }
  return lines.join('\n')
}

/** Remove every complete project brief echoed in history. */
export function stripProjectBrief(text: string): string {
  let cursor = 0
  const parts: string[] = []
  while (cursor < text.length) {
    const start = text.indexOf(PROJECT_BRIEF_OPEN, cursor)
    if (start < 0) break
    const end = text.indexOf(PROJECT_BRIEF_CLOSE, start + PROJECT_BRIEF_OPEN.length)
    if (end < 0) break
    parts.push(text.slice(cursor, start))
    cursor = end + PROJECT_BRIEF_CLOSE.length
  }
  if (!cursor) return text
  parts.push(text.slice(cursor))
  return parts.join('').trimStart()
}
