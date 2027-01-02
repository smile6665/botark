import { create } from 'zustand'
import type { PlatformId } from '@adapters/types'
import { getBridge } from '@/lib/bridge'
import {
  resolveProjectFor,
  type ProjectBrief,
  type ProjectFileEntry,
  type ProjectsRequest,
  type ProjectsState,
  type ProjectTarget,
  type ProjectToolAccess
} from '@shared/projects'

const EMPTY: ProjectsState = { projects: [], attachments: {} }
const BRIEF_TIMEOUT_MS = 4_000

// A reply from before a wipe must never repopulate the renderer cache.
let generation = 0
let wiping = false

async function call<T>(request: ProjectsRequest): Promise<T> {
  if (wiping && request.op !== 'purge') throw new Error('Project cleanup in progress')
  const bridge = getBridge()?.projects
  if (!bridge) throw new Error('Projects are available in the desktop app')
  return (await bridge.request(request)) as T
}

interface ProjectsStore {
  wipeAll: () => Promise<void>
  state: ProjectsState
  loaded: boolean
  error?: string
  refresh: () => Promise<void>
  /** Run a request that returns the new projects state, and keep it. */
  mutate: (request: ProjectsRequest) => Promise<void>
}

export const useProjects = create<ProjectsStore>((set) => ({
  state: EMPTY,
  loaded: false,
  wipeAll: async () => {
    const started = ++generation
    wiping = true
    try {
      set({ state: EMPTY, loaded: false, error: undefined })
      if (getBridge()?.projects) await call({ op: 'purge' })
    } finally {
      if (started === generation) wiping = false
    }
  },
  refresh: async () => {
    const started = generation
    if (wiping || !getBridge()?.projects) return
    try {
      const state = await call<ProjectsState>({ op: 'list' })
      if (started === generation) set({ state, loaded: true, error: undefined })
    } catch (error) {
      if (!wiping && started === generation) set({ error: error instanceof Error ? error.message : String(error) })
    }
  },
  mutate: async (request) => {
    const started = generation
    try {
      const next = await call<ProjectsState>(request)
      if (started === generation) set({ state: next, loaded: true, error: undefined })
    } catch (error) {
      if (!wiping && started === generation) set({ error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }
}))

export function useProjectFor(target: ProjectTarget | undefined) {
  const state = useProjects((s) => s.state)
  return resolveProjectFor(state, target)
}

/** Explicit project id for a target: a project id, `''` (off), or undefined (follows the default). */
export function attachmentValue(state: ProjectsState, key: string | undefined): string | undefined {
  return key && Object.hasOwn(state.attachments, key) ? state.attachments[key] : undefined
}

/**
 * Whether the bot on this turn can open project files itself.
 * Room members get the `[TOOL]` protocol (except Hark, which refuses it);
 * Hermes reaches the hub through its MCP endpoint. Other 1:1 chats cannot.
 */
export function projectAccessFor(platform: PlatformId, where: 'room' | 'chat'): ProjectToolAccess {
  if (where === 'room') return platform === 'hark' ? 'manual' : 'tools'
  return platform === 'hermes' ? 'tools' : 'manual'
}

export function projectsAvailable(): boolean {
  return Boolean(getBridge()?.projects)
}

/** Short project brief for a turn, or '' when none applies or Projects are unavailable. Never throws. */
export async function projectBriefText(
  target: ProjectTarget,
  access: ProjectToolAccess,
  /** `botId`: a room's member on this turn. `scope`: a 1:1 chat's hub scope, when its bot may have tools. */
  context: { botId?: string; scope?: string; maxChars?: number } = {}
): Promise<string> {
  if (target.kind === 'peer' || !getBridge()?.projects) return ''
  const started = generation
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const brief = await Promise.race([
      call<ProjectBrief | null>({
        op: 'brief', target, access,
        ...(context.maxChars !== undefined ? { maxChars: context.maxChars } : {}),
        ...(context.botId ? { botId: context.botId } : {}),
        ...(context.scope ? { scope: context.scope } : {})
      }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), BRIEF_TIMEOUT_MS) })
    ])
    return started === generation ? brief?.text ?? '' : ''
  } catch {
    return ''
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Hand a finished bot turn to the session's project. The main process keeps
 * only a short, redacted summary, and only where a project applies to this
 * bot. PeerSync and Slack-mirrored rooms are never collected. Never throws.
 */
export function collectProjectResult(input: {
  target: ProjectTarget
  botId: string
  botName?: string
  sourceName: string
  text: string
}): void {
  const { target } = input
  if (target.kind === 'peer' || (target.kind === 'room' && target.external) || !input.text.trim()) return
  if (!getBridge()?.projects) return
  void call<boolean>({ op: 'collect', ...input })
    .then((kept) => { if (kept && useProjects.getState().loaded) void useProjects.getState().refresh() })
    .catch(() => undefined)
}

export function listProjectFiles(id: string, path = '.'): Promise<ProjectFileEntry[]> {
  return call<ProjectFileEntry[]>({ op: 'files', id, path })
}

export function readProjectFile(id: string, path: string): Promise<string> {
  return call<string>({ op: 'readFile', id, path })
}

export function sharePeerProjectFiles(id: string, paths: string[]): Promise<string> {
  return call<string>({ op: 'sharePeer', id, paths })
}
