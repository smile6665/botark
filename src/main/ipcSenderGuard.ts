/**
 * Shared primary-window main-frame guard for main-process IPC handlers.
 *
 * Only the primary desktop window's own top-level frame may invoke privileged
 * IPC. Other BrowserWindows (login popups, the update prompt), WebContentsViews,
 * subframes, events without a `senderFrame`, and destroyed or unattached windows
 * are rejected with the repo-standard `'Desktop window required'` error.
 */

export const DESKTOP_WINDOW_REQUIRED_MESSAGE = 'Desktop window required'

export interface IpcSenderEventLike {
  sender?: unknown
  senderFrame?: unknown
}

export interface IpcWindowLike {
  isDestroyed(): boolean
  webContents: {
    isDestroyed?(): boolean
    mainFrame: unknown
  }
}

export type IpcWindowGetter<W extends IpcWindowLike = IpcWindowLike> = () => W | null | undefined

function liveWindow<W extends IpcWindowLike>(getWindow: IpcWindowGetter<W>): W | null {
  if (typeof getWindow !== 'function') return null
  const win = getWindow()
  if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return null
  const contents = win.webContents
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return null
  return win
}

/** Read `sender` / `senderFrame` defensively: a throwing getter or Proxy must fail closed, never propagate. */
function readSenderFields(event: IpcSenderEventLike): { sender: unknown; senderFrame: unknown } | null {
  try {
    return { sender: event.sender, senderFrame: event.senderFrame }
  } catch {
    return null
  }
}

function validatedWindowFor<W extends IpcWindowLike>(
  event: IpcSenderEventLike | null | undefined,
  getWindow: IpcWindowGetter<W>
): W | null {
  if (!event || typeof event !== 'object') return null
  const win = liveWindow(getWindow)
  if (!win) return null
  const contents = win.webContents
  const fields = readSenderFields(event)
  if (!fields) return null
  if (fields.sender !== contents) return null
  if (!fields.senderFrame || fields.senderFrame !== contents.mainFrame) return null
  return win
}

/** True only when `event` comes from the live window's own `webContents.mainFrame`. */
export function isPrimaryWindowSender<W extends IpcWindowLike>(
  event: IpcSenderEventLike | null | undefined,
  getWindow: IpcWindowGetter<W>
): boolean {
  return validatedWindowFor(event, getWindow) !== null
}

/** Throw `'Desktop window required'` unless `event` is the primary window's main frame; returns the window. */
export function assertPrimaryWindowSender<W extends IpcWindowLike>(
  event: IpcSenderEventLike | null | undefined,
  getWindow: IpcWindowGetter<W>
): W {
  const win = validatedWindowFor(event, getWindow)
  if (!win) throw new Error(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  return win
}

/**
 * Look up the window registered for `event.sender.id` in an attached-window
 * registry (populated synchronously when the primary window is created, before
 * `loadURL`/`loadFile`, and cleared on `'closed'`). Reference equality against
 * `win.webContents` still rejects a forged sender that merely copies the id.
 */
export function attachedWindowGetter<W extends IpcWindowLike>(
  registry: ReadonlyMap<number, W>
): (event: IpcSenderEventLike | null | undefined) => W | null {
  return (event) => {
    if (!event || typeof event !== 'object') return null
    try {
      const senderId = (event.sender as { id?: unknown } | null | undefined)?.id
      if (typeof senderId !== 'number') return null
      return registry.get(senderId) ?? null
    } catch {
      return null
    }
  }
}

export function isAttachedWindowSender<W extends IpcWindowLike>(
  event: IpcSenderEventLike | null | undefined,
  registry: ReadonlyMap<number, W>
): boolean {
  const win = attachedWindowGetter(registry)(event)
  return isPrimaryWindowSender(event, () => win)
}

export function assertAttachedWindowSender<W extends IpcWindowLike>(
  event: IpcSenderEventLike | null | undefined,
  registry: ReadonlyMap<number, W>
): W {
  const win = attachedWindowGetter(registry)(event)
  return assertPrimaryWindowSender(event, () => win)
}
