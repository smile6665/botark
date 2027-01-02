import { readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import {
  assertAddableProjectSource,
  isSensitiveProjectPath,
  projectFile,
  projectIndex
} from '../mcp/workspaceFiles'
import { summarizeTurnResult } from './projectResults'
import {
  PROJECT_RESULT_TEXT_MAX,
  PROJECT_RESULTS_MAX,
  formatProjectBrief,
  projectAllowsBot,
  projectTargetForScope,
  projectTargetKey,
  resolveProjectFor,
  type Project,
  type ProjectBrief,
  type ProjectFileEntry,
  type ProjectResult,
  type ProjectSource,
  type ProjectsState,
  type ProjectTarget,
  type ProjectToolAccess
} from '@shared/projects'

const NAME_MAX = 120
const INSTRUCTIONS_MAX = 8000
const RESULTS_MAX = 4000
const SOURCES_MAX = 32
const SHARE_MAX_BYTES = 96 * 1024
const BOTS_MAX = 200
const BOT_ID_MAX = 160

function emptyState(): ProjectsState {
  return { projects: [], attachments: {} }
}

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) : ''
  if (!name) throw new Error('Enter a project name')
  return name
}

function cleanBotIds(raw: readonly unknown[]): string[] {
  const ids = raw.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= BOT_ID_MAX)
  return [...new Set(ids)].slice(0, BOTS_MAX)
}

function cleanResults(raw: readonly unknown[]): ProjectResult[] {
  const out: ProjectResult[] = []
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue
    const r = value as Partial<ProjectResult>
    if (typeof r.id !== 'string' || typeof r.sourceKey !== 'string' || typeof r.botId !== 'string' ||
        typeof r.text !== 'string' || !r.text || typeof r.at !== 'number') continue
    out.push({
      id: r.id,
      sourceKey: r.sourceKey.slice(0, 220),
      sourceName: typeof r.sourceName === 'string' ? r.sourceName.slice(0, NAME_MAX) : '',
      botId: r.botId.slice(0, BOT_ID_MAX),
      ...(typeof r.botName === 'string' && r.botName ? { botName: r.botName.slice(0, NAME_MAX) } : {}),
      text: r.text.slice(0, PROJECT_RESULT_TEXT_MAX + 2),
      at: r.at
    })
    if (out.length >= PROJECT_RESULTS_MAX) break
  }
  return out
}

function sanitize(raw: unknown): ProjectsState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState()
  const value = raw as Partial<ProjectsState>
  const projects: Project[] = []
  for (const item of Array.isArray(value.projects) ? value.projects : []) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.name !== 'string') continue
    const sources = (Array.isArray(item.sources) ? item.sources : []).filter((s): s is ProjectSource =>
      Boolean(s) && typeof s.id === 'string' && typeof s.path === 'string' && typeof s.label === 'string' &&
      (s.kind === 'folder' || s.kind === 'file'))
    projects.push({
      id: item.id,
      name: item.name.slice(0, NAME_MAX),
      instructions: typeof item.instructions === 'string' ? item.instructions.slice(0, INSTRUCTIONS_MAX) : '',
      sources: sources.slice(0, SOURCES_MAX),
      ...(typeof item.latestResults === 'string' && item.latestResults ? { latestResults: item.latestResults.slice(0, RESULTS_MAX) } : {}),
      ...(Array.isArray(item.allowedBotIds) ? { allowedBotIds: cleanBotIds(item.allowedBotIds) } : {}),
      ...(Array.isArray(item.results) && item.results.length ? { results: cleanResults(item.results) } : {}),
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0
    })
  }
  const ids = new Set(projects.map((p) => p.id))
  const attachments: Record<string, string> = {}
  if (value.attachments && typeof value.attachments === 'object') {
    for (const [key, id] of Object.entries(value.attachments)) {
      if ((key.startsWith('room:') || key.startsWith('chat:')) && typeof id === 'string' && (id === '' || ids.has(id))) {
        attachments[key] = id
      }
    }
  }
  return {
    projects,
    attachments,
    ...(typeof value.defaultProjectId === 'string' && ids.has(value.defaultProjectId)
      ? { defaultProjectId: value.defaultProjectId }
      : {})
  }
}

function uniqueLabel(project: Project, path: string): string {
  const base = basename(path) || 'source'
  const taken = new Set(project.sources.map((s) => s.label.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) {
    const label = `${base}-${n}`
    if (!taken.has(label.toLowerCase())) return label
  }
}

/**
 * Local project registry. Everything is stored in one JSON file in the app's
 * user data folder; file contents are never copied into it.
 */
export class ProjectStore {
  private disposed = false
  private state: ProjectsState | undefined
  /**
   * Rooms the renderer last reported as mirrored to an outside audience. Each
   * room turn asks for a brief first, so callers that cannot tell (Hermes over
   * MCP) still treat the room as external. Kept in memory only.
   */
  private readonly externalRooms = new Set<string>()

  constructor(private readonly file: string, private readonly home: string) {}

  purge(): void {
    // A pending picker or source validation may still hold this instance.
    this.disposed = true
    this.state = undefined
    this.externalRooms.clear()
    rmSync(this.file, { force: true })
    const dir = dirname(this.file)
    const prefix = basename(this.file) + '.corrupt-'
    for (const name of readdirSync(dir)) {
      if (name.startsWith(prefix)) rmSync(join(dir, name), { force: true })
    }
  }

  snapshot(): ProjectsState {
    if (this.disposed) throw new Error('Project store was reset')
    if (!this.state) {
      this.state = sanitize(readJsonFile(this.file, emptyState(),
        (raw) => Array.isArray((raw as Partial<ProjectsState> | null)?.projects),
        { strict: true }
      ))
    }
    return this.state
  }

  private commit(next: ProjectsState): ProjectsState {
    if (this.disposed) throw new Error('Project store was reset')
    writeJsonAtomic(this.file, { version: 1, ...next })
    this.state = next
    return next
  }

  private project(id: string): Project {
    const project = this.snapshot().projects.find((p) => p.id === id)
    if (!project) throw new Error('Project not found')
    return project
  }

  private replace(project: Project): ProjectsState {
    const state = this.snapshot()
    return this.commit({
      ...state,
      projects: state.projects.map((p) => (p.id === project.id ? { ...project, updatedAt: Date.now() } : p))
    })
  }

  create(name: string): Project {
    const now = Date.now()
    const project: Project = { id: 'proj_' + randomUUID(), name: cleanName(name), instructions: '', sources: [], createdAt: now, updatedAt: now }
    const state = this.snapshot()
    this.commit({ ...state, projects: [...state.projects, project] })
    return project
  }

  update(id: string, patch: { name?: string; instructions?: string; latestResults?: string }): ProjectsState {
    const project = this.project(id)
    return this.replace({
      ...project,
      ...(patch.name !== undefined ? { name: cleanName(patch.name) } : {}),
      ...(typeof patch.instructions === 'string' ? { instructions: patch.instructions.slice(0, INSTRUCTIONS_MAX) } : {}),
      ...(typeof patch.latestResults === 'string' ? { latestResults: patch.latestResults.slice(0, RESULTS_MAX) } : {})
    })
  }

  /** `null` lets all of the owner's bots use the project again. */
  setBots(id: string, botIds: readonly string[] | null): ProjectsState {
    const { allowedBotIds: _drop, ...project } = this.project(id)
    return this.replace(botIds === null ? project : { ...project, allowedBotIds: cleanBotIds(botIds) })
  }

  delete(id: string): ProjectsState {
    const state = this.snapshot()
    const attachments = Object.fromEntries(Object.entries(state.attachments).filter(([, value]) => value !== id))
    const { defaultProjectId: _drop, ...rest } = state
    return this.commit({
      ...rest,
      projects: state.projects.filter((p) => p.id !== id),
      attachments,
      ...(state.defaultProjectId && state.defaultProjectId !== id ? { defaultProjectId: state.defaultProjectId } : {})
    })
  }

  async addSource(id: string, path: string, kind: 'folder' | 'file'): Promise<ProjectsState> {
    const canonical = await assertAddableProjectSource(path, kind, this.home)
    const project = this.project(id)
    if (project.sources.some((s) => s.path === canonical)) return this.snapshot()
    if (project.sources.length >= SOURCES_MAX) throw new Error('This project already has the maximum number of sources')
    const source: ProjectSource = { id: 'src_' + randomUUID(), path: canonical, kind, label: uniqueLabel(project, canonical) }
    return this.replace({ ...project, sources: [...project.sources, source] })
  }

  removeSource(id: string, sourceId: string): ProjectsState {
    const project = this.project(id)
    return this.replace({ ...project, sources: project.sources.filter((s) => s.id !== sourceId) })
  }

  /** `null` follows the app default again; `''` turns projects off for this chat. */
  attach(target: ProjectTarget, projectId: string | null): ProjectsState {
    if (target.kind === 'peer') throw new Error('Projects cannot be attached to PeerSync rooms. Share chosen files instead.')
    const key = projectTargetKey(target)
    if (!key) throw new Error('Unknown chat')
    if (projectId) this.project(projectId)
    const state = this.snapshot()
    const attachments = { ...state.attachments }
    if (projectId === null) delete attachments[key]
    else attachments[key] = projectId
    return this.commit({ ...state, attachments })
  }

  setDefault(projectId: string | null): ProjectsState {
    if (projectId) this.project(projectId)
    const { defaultProjectId: _drop, ...rest } = this.snapshot()
    return this.commit({ ...rest, ...(projectId ? { defaultProjectId: projectId } : {}) })
  }

  resolve(target: ProjectTarget | undefined): { project: Project; viaDefault: boolean } | undefined {
    return resolveProjectFor(this.snapshot(), target)
  }

  /**
   * The project a workspace hub scope uses (rooms: room id; 1:1 chats:
   * `<botId>:<accountId>`). With `checkBot`, a bot the project does not allow
   * gets none: 1:1 chats use the scope's bot, rooms the given `botId`.
   */
  forScope(scope: string, options?: { external?: boolean; checkBot?: boolean; botId?: string }): Project | undefined {
    const target = projectTargetForScope(scope)
    if (target?.kind === 'room' && (options?.external || this.externalRooms.has(target.id))) target.external = true
    const project = this.resolve(target)?.project
    if (!project || !options?.checkBot) return project
    const botId = target?.kind === 'chat' ? target.botId : options.botId
    return projectAllowsBot(project, botId) ? project : undefined
  }

  /** Whether a hub scope is a room last reported as mirrored to an outside audience. */
  isExternalScope(scope: string): boolean {
    const target = projectTargetForScope(scope)
    return target?.kind === 'room' && this.externalRooms.has(target.id)
  }

  private noteAudience(target: ProjectTarget): void {
    if (target.kind !== 'room' || !target.id) return
    if (target.external) this.externalRooms.add(target.id)
    else this.externalRooms.delete(target.id)
  }

  /** The project for a target if `botId` may use it (1:1 chats: the chat's bot). */
  private resolveFor(target: ProjectTarget, botId?: string): { project: Project; viaDefault: boolean } | undefined {
    const resolved = this.resolve(target)
    if (!resolved) return undefined
    return projectAllowsBot(resolved.project, target.kind === 'chat' ? target.botId : botId) ? resolved : undefined
  }

  async brief(target: ProjectTarget, access: ProjectToolAccess, botId?: string, maxChars?: number): Promise<ProjectBrief | null> {
    this.noteAudience(target)
    const resolved = this.resolveFor(target, botId)
    if (!resolved) return null
    const index = await projectIndex(resolved.project.sources)
    return {
      projectId: resolved.project.id,
      name: resolved.project.name,
      viaDefault: resolved.viaDefault,
      text: formatProjectBrief(resolved.project, index, access, projectTargetKey(target), maxChars)
    }
  }

  /**
   * Keep a short summary of a finished bot turn in the session's project, so
   * other attached sessions see it in their brief. Nothing is kept for
   * PeerSync or Slack-mirrored rooms, for a bot the project does not allow,
   * or when no project applies. Each session/bot pair keeps its newest entry.
   */
  collect(input: {
    target: ProjectTarget
    botId: string
    botName?: string
    sourceName: string
    text: string
  }): boolean {
    const { target } = input
    if (target.kind === 'peer' || (target.kind === 'room' && (target.external || this.externalRooms.has(target.id)))) return false
    const sourceKey = projectTargetKey(target)
    const botId = target.kind === 'chat' ? target.botId : input.botId
    if (!sourceKey || !botId) return false
    const resolved = this.resolveFor(target, botId)
    if (!resolved) return false
    const text = summarizeTurnResult(input.text)
    if (!text) return false
    const result: ProjectResult = {
      id: 'res_' + randomUUID(),
      sourceKey,
      sourceName: input.sourceName.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX),
      botId: botId.slice(0, BOT_ID_MAX),
      ...(input.botName?.trim() ? { botName: input.botName.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) } : {}),
      text,
      at: Date.now()
    }
    const project = resolved.project
    const kept = (project.results ?? []).filter((r) => !(r.sourceKey === sourceKey && r.botId === result.botId))
    this.replace({ ...project, results: [result, ...kept].slice(0, PROJECT_RESULTS_MAX) })
    return true
  }

  deleteResult(id: string, resultId: string): ProjectsState {
    const { results, ...project } = this.project(id)
    const kept = (results ?? []).filter((r) => r.id !== resultId)
    return this.replace(kept.length ? { ...project, results: kept } : project)
  }

  async files(id: string, path = '.'): Promise<ProjectFileEntry[]> {
    const project = this.project(id)
    const listing = await projectFile(project.sources, 'list', { path })
    return listing.split('\n').filter((line) => line && !line.startsWith('…')).map((line) => ({
      path: line.replace(/\/$/, ''),
      directory: line.endsWith('/')
    }))
  }

  /** Owner-initiated read (manual attach). Same boundaries and secret refusals as the bot tools. */
  readFile(id: string, path: string): Promise<string> {
    return projectFile(this.project(id).sources, 'read', { path })
  }

  /**
   * Text for a PeerSync message built only from files the owner picked. Nothing
   * else from the project (name, instructions, index) is included.
   */
  async sharePeer(id: string, paths: readonly string[]): Promise<string> {
    const project = this.project(id)
    const chosen = [...new Set(paths.filter((p) => typeof p === 'string' && p.trim()))]
    if (!chosen.length) throw new Error('Choose at least one file to share')
    const parts: string[] = []
    let bytes = 0
    for (const path of chosen) {
      if (isSensitiveProjectPath(path)) throw new Error('This file is protected and cannot be opened in a project')
      const text = await projectFile(project.sources, 'read', { path })
      const block = `[${path}]\n${text}`
      bytes += Buffer.byteLength(block)
      if (bytes > SHARE_MAX_BYTES) throw new Error('The chosen files are too large to share at once')
      parts.push(block)
    }
    return parts.join('\n\n')
  }
}
