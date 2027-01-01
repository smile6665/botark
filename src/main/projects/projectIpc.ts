import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { PROJECTS_CHANNEL, type ProjectsRequest, type ProjectTarget, type ProjectToolAccess } from '@shared/projects'
import { projectToolsReachable } from './projectReach'
import { ProjectStore } from './projectStore'

let store: ProjectStore | undefined

export function getProjectStore(): ProjectStore {
  store ??= new ProjectStore(join(app.getPath('userData'), 'projects.json'), homedir())
  return store
}

/** Test hook. */
export function setProjectStoreForTests(next: ProjectStore | undefined): void {
  store = next
}

function cleanTarget(raw: unknown): ProjectTarget {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const id = (key: string) => (typeof value[key] === 'string' ? (value[key] as string).slice(0, 200) : '')
  if (value['kind'] === 'room') return { kind: 'room', id: id('id'), ...(value['external'] === true ? { external: true } : {}) }
  if (value['kind'] === 'chat') return { kind: 'chat', botId: id('botId') }
  return { kind: 'peer', roomId: id('roomId') }
}

function cleanBotId(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw ? raw.slice(0, 160) : undefined
}

export async function handleProjectsRequest(request: ProjectsRequest, win: BrowserWindow | null): Promise<unknown> {
  const projects = getProjectStore()
  switch (request.op) {
    case 'purge':
      store = undefined
      return projects.purge()
    case 'list':
      return projects.snapshot()
    case 'create':
      projects.create(request.name)
      return projects.snapshot()
    case 'update':
      return projects.update(request.id, request)
    case 'delete':
      return projects.delete(request.id)
    case 'addSource': {
      // The path always comes from the native dialog; the renderer only picks folder or file.
      if (!win) throw new Error('Desktop window required')
      const kind = request.kind === 'folder' ? 'folder' : 'file'
      const folder = kind === 'folder'
      const pick = await dialog.showOpenDialog(win, {
        title: folder
          ? nativeDisplayCopy('添加项目文件夹', 'Add a project folder')
          : nativeDisplayCopy('添加项目文件', 'Add a project file'),
        properties: folder ? ['openDirectory'] : ['openFile']
      })
      if (pick.canceled || !pick.filePaths[0]) return projects.snapshot()
      return projects.addSource(request.id, pick.filePaths[0], kind)
    }
    case 'removeSource':
      return projects.removeSource(request.id, request.sourceId)
    case 'branchRoom': {
      const { parentId, roomId } = request
      if (typeof parentId !== 'string' || !parentId || typeof roomId !== 'string' || !roomId) throw new Error('Invalid room')
      const state = projects.snapshot()
      const explicit = state.attachments['room:' + parentId]
      return explicit === undefined ? state : projects.attach({ kind: 'room', id: roomId }, explicit)
    }
    case 'attach':
      return projects.attach(cleanTarget(request.target), request.projectId)
    case 'setDefault':
      return projects.setDefault(request.projectId)
    case 'setBots':
      return projects.setBots(
        request.id,
        Array.isArray(request.botIds) ? request.botIds.filter((id): id is string => typeof id === 'string') : null
      )
    case 'collect': {
      const botId = cleanBotId(request.botId)
      if (!botId || typeof request.text !== 'string') return false
      return projects.collect({
        target: cleanTarget(request.target),
        botId,
        botName: typeof request.botName === 'string' ? request.botName : undefined,
        sourceName: typeof request.sourceName === 'string' ? request.sourceName : '',
        // Bound the input before summarizing; only a short summary is stored.
        text: request.text.slice(0, 64 * 1024)
      })
    }
    case 'deleteResult':
      return projects.deleteResult(request.id, request.resultId)
    case 'brief': {
      const target = cleanTarget(request.target)
      let access: ProjectToolAccess = request.access === 'tools' ? 'tools' : 'manual'
      // A 1:1 bot reaches project tools only through its hub scope (Hermes once connected);
      // otherwise the brief must not tell it to use tools it does not have.
      if (access === 'tools' && target.kind === 'chat') {
        const scope = typeof request.scope === 'string' ? request.scope.slice(0, 400) : ''
        if (!scope.startsWith(target.botId + ':') || !projectToolsReachable(scope)) access = 'manual'
      }
      const maxChars = target.kind === 'room' && typeof request.maxChars === 'number' && Number.isFinite(request.maxChars)
        ? Math.max(0, Math.floor(request.maxChars)) : undefined
      return projects.brief(target, access, cleanBotId(request.botId), maxChars)
    }
    case 'files':
      return projects.files(request.id, request.path)
    case 'readFile':
      return projects.readFile(request.id, request.path)
    case 'sharePeer':
      return projects.sharePeer(request.id, Array.isArray(request.paths) ? request.paths : [])
    default:
      throw new Error('Unknown project request')
  }
}

export function registerProjectsIpc(owner: () => BrowserWindow | null): void {
  ipcMain.handle(PROJECTS_CHANNEL, async (event, request: unknown) => {
    // Only the main window's own top-level page: never another window, a webview, or a subframe.
    const win = owner()
    if (
      !win ||
      win.isDestroyed() ||
      !event.senderFrame ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error('Desktop window required')
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Unknown project request')
    return handleProjectsRequest(request as ProjectsRequest, win)
  })
}
