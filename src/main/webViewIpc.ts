import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { assertAttachedWindowSender, isAttachedWindowSender } from './ipcSenderGuard'
import {
  WEB_VIEW_CHANNELS,
  type CreateWebViewRequest,
  type OpenInPartitionRequest,
  type WebViewBounds
} from '@shared/ipc'
import { handleDispatchAccountPurged } from './mcp/dispatchIpc'
import { isHttpUrl, WebContentsViewManager, webViewId } from './webContentsViewManager'

/** One manager per window, keyed by the window's own webContents id. */
const managers = new Map<number, WebContentsViewManager>()
const windows = new Map<number, BrowserWindow>()

export function attachWebViewManager(window: BrowserWindow): WebContentsViewManager {
  const contents = window.webContents
  const senderId = contents.id
  const unregister = (): void => {
    managers.delete(senderId)
    windows.delete(senderId)
  }
  // Register cleanup before the manager's native view teardown.
  window.once('closed', unregister)
  contents.once('destroyed', unregister)
  const manager = new WebContentsViewManager(window)
  managers.set(senderId, manager)
  windows.set(senderId, window)
  return manager
}

/** Reload the embedded views of one account in every window (see `WebContentsViewManager.reloadAccount`). */
export function reloadAccountWebViews(
  accountId: string,
  resolveUrl?: (currentUrl: string) => string | undefined
): number {
  let count = 0
  for (const manager of managers.values()) count += manager.reloadAccount(accountId, resolveUrl)
  return count
}

/**
 * Resolve the isolated WebContentsView for a bot + account for credential autofill (#234).
 * Never hijacks an already-loaded http(s) page on another origin: existing live pages are
 * returned as-is so the broker's origin check can fail closed; only uncreated or placeholder
 * views are navigated to the requested login URL.
 */
export async function resolveAutofillWebContents(
  botId: string,
  accountId: string,
  url: string
): Promise<WebContents | undefined> {
  for (const manager of managers.values()) {
    if (!manager.isAlive()) continue
    const existing = manager.getView(webViewId(botId, accountId))
    const existingContents = existing?.webContents
    if (existingContents && !existingContents.isDestroyed() && isHttpUrl(existingContents.getURL())) {
      return existingContents
    }
    const info = await manager.createReady({
      botId,
      accountId,
      url,
      label: 'BotArk Secure Login'
    })
    const view = manager.getView(info.viewId)
    const contents = view?.webContents
    if (!contents || contents.isDestroyed()) return undefined
    if (isHttpUrl(contents.getURL())) return contents
    await new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        contents.removeListener('did-finish-load', done)
        contents.removeListener('did-navigate', done)
        resolve()
      }
      const timer = setTimeout(done, 15_000)
      timer.unref?.()
      contents.once('did-finish-load', done)
      contents.once('did-navigate', done)
    })
    return contents.isDestroyed() ? undefined : contents
  }
  return undefined
}

function managerFor(event: IpcMainEvent | IpcMainInvokeEvent): WebContentsViewManager {
  assertAttachedWindowSender(event, windows)
  const manager = managers.get(event.sender.id)
  if (!manager?.isAlive()) throw new Error('Web views are not available for this sender')
  return manager
}

function parseString(value: unknown, field: string, maxLength = 256): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

function parseOptionalString(value: unknown, field: string, maxLength: number): string | undefined {
  return value === undefined ? undefined : parseString(value, field, maxLength)
}

function parseCreateRequest(value: unknown): CreateWebViewRequest {
  if (typeof value !== 'object' || value === null) throw new TypeError('Invalid web view request')
  const request = value as Record<string, unknown>
  return {
    botId: parseString(request['botId'], 'botId'),
    accountId: parseString(request['accountId'], 'accountId'),
    url: parseOptionalString(request['url'], 'url', 2048),
    label: parseOptionalString(request['label'], 'label', 200)
  }
}

function parseOpenInPartitionRequest(value: unknown): OpenInPartitionRequest {
  if (typeof value !== 'object' || value === null) throw new TypeError('Invalid openInPartition request')
  const request = value as Record<string, unknown>
  return {
    accountId: parseString(request['accountId'], 'accountId'),
    url: parseString(request['url'], 'url', 2048),
    title: parseOptionalString(request['title'], 'title', 200)
  }
}

function parseBounds(value: unknown): WebViewBounds {
  if (typeof value !== 'object' || value === null) throw new TypeError('Invalid bounds')
  const b = value as Record<string, unknown>
  const numbers = [b['x'], b['y'], b['width'], b['height']]
  if (!numbers.every((n) => typeof n === 'number' && Number.isFinite(n))) throw new TypeError('Invalid bounds')
  const [x, y, width, height] = numbers as number[]
  return { x: x!, y: y!, width: width!, height: height! }
}

let registered = false

/** Register web view IPC handlers once for the whole app. */
export function registerWebViewIpc(): void {
  if (registered) return
  registered = true

  ipcMain.handle(WEB_VIEW_CHANNELS.create, (event, request: unknown) =>
    managerFor(event).createReady(parseCreateRequest(request))
  )

  ipcMain.handle(WEB_VIEW_CHANNELS.attach, (event, viewId: unknown, bounds: unknown) =>
    managerFor(event).attach(parseString(viewId, 'viewId', 600), parseBounds(bounds))
  )

  ipcMain.on(WEB_VIEW_CHANNELS.resize, (event, viewId: unknown, bounds: unknown) => {
    if (!isAttachedWindowSender(event, windows)) return
    const manager = managers.get(event.sender.id)
    if (!manager?.isAlive() || typeof viewId !== 'string') return
    try {
      manager.resize(viewId, parseBounds(bounds))
    } catch {
      // ignore
    }
  })

  ipcMain.handle(WEB_VIEW_CHANNELS.detach, (event, viewId: unknown) => {
    managerFor(event).detach(parseString(viewId, 'viewId', 600))
  })

  ipcMain.handle(WEB_VIEW_CHANNELS.destroy, (event, viewId: unknown) => {
    managerFor(event).destroy(parseString(viewId, 'viewId', 600))
  })

  ipcMain.handle(WEB_VIEW_CHANNELS.clearPartition, async (event, accountId: unknown) => {
    const id = parseString(accountId, 'accountId')
    await managerFor(event).clearPartition(id)
    await handleDispatchAccountPurged(id)
  })

  ipcMain.handle(WEB_VIEW_CHANNELS.navigate, (event, viewId: unknown, url: unknown) =>
    managerFor(event).navigate(
      parseString(viewId, 'viewId', 600),
      url === undefined ? undefined : parseString(url, 'url', 2048)
    )
  )

  ipcMain.handle(WEB_VIEW_CHANNELS.openInPartition, async (event, request: unknown) => {
    await managerFor(event).openInPartition(parseOpenInPartitionRequest(request))
  })
}
