/**
 * `botark://peer-invite` deep links (#263).
 *
 * A deep link is untrusted external input: any web page, chat message, or local process can ask
 * the OS to open `botark://…`. Every link is validated with the exact same `decodeInvite` used by
 * the paste path (scheme, host, query allowlist, key checks, endpoint allowlist, TTL, expiry),
 * queued until the main window and its renderer listener exist, and handed to the renderer only
 * to pre-fill the pairing dialog. Nothing here starts PeerSync, dials a peer, accepts an invite,
 * navigates a window, or logs the raw URL (which carries the invite secret).
 *
 * OS delivery:
 * - macOS: `CFBundleURLTypes` (electron-builder `protocols`) -> `app.on('open-url')`, which can
 *   fire before `app.whenReady()`.
 * - Windows: `app.setAsDefaultProtocolClient('botark')` (HKCU) -> argv on cold start, or
 *   `second-instance` argv when BotArk is already running.
 * - Linux `.deb`: electron-builder writes `MimeType=x-scheme-handler/botark;` into
 *   `botark.desktop` -> argv / `second-instance`.
 * - Linux AppImage: no system desktop file exists, so (like `cueDesktopHandoff.ts`) we write a
 *   user-level `botark-peer-invite.desktop` pointing at `$APPIMAGE` and register it with
 *   `xdg-mime default`. Any failure degrades to paste-only without crashing.
 * - Unpackaged / dev runs never claim the OS handler, so `npm run dev` cannot steal links from an
 *   installed BotArk; links can still be passed on argv (`electron . 'botark://peer-invite?...'`).
 */
import { execFile as nodeExecFile } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname as posixDirname, isAbsolute as posixIsAbsolute, join as posixJoin } from 'node:path/posix'
import { isAbsolute as win32IsAbsolute } from 'node:path/win32'
import { app, ipcMain, type IpcMainEvent } from 'electron'
import { PEER_SYNC_CHANNELS, type PeerInviteLinkEvent } from '@shared/peerSync'
import { decodeInvite, INVITE_TOKEN_MAX_BYTES } from './invite'
import { inviteIdFromNonce } from './keys'

export const PEER_INVITE_SCHEME = 'botark'
const PEER_INVITE_SCHEME_PREFIX = `${PEER_INVITE_SCHEME}://`
const LINUX_DESKTOP_FILE = 'botark-peer-invite.desktop'
const LINUX_MIME_TYPE = `x-scheme-handler/${PEER_INVITE_SCHEME}`
const XDG_MIME_TIMEOUT_MS = 5_000
/** Room for surrounding whitespace and one pair of quotes around a max-size token. */
const MAX_RAW_ARG_LENGTH = INVITE_TOKEN_MAX_BYTES + 16
/** Remembered deliveries (by SHA-256 of the invite secret, never the secret) so a link opens once. */
const MAX_DELIVERED_INVITES = 32

export interface ParsedPeerInviteDeepLink {
  event: PeerInviteLinkEvent
  /** `SHA-256` of the invite nonce, base64url. Used only for duplicate suppression. */
  inviteId: string
}

export interface ParsePeerInviteOptions {
  now?: number
}

/**
 * True when `raw` starts with `botark://` (any casing of the scheme), so `open-url` can claim it
 * with `preventDefault()` even when the rest of the link is malformed. Inspects only a short prefix.
 */
export function isPeerInviteSchemeUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  return raw.slice(0, 64).trimStart().toLowerCase().startsWith(PEER_INVITE_SCHEME_PREFIX)
}

function unwrapArg(raw: string): string {
  let text = raw.trim()
  if (text.length >= 2) {
    const quote = text[0]
    if ((quote === '"' || quote === "'") && text.endsWith(quote)) {
      text = text.slice(1, -1).trim()
    }
  }
  return text
}

/**
 * Validate one untrusted `botark://peer-invite?...` link. Returns `null` for anything malformed,
 * oversized, expired, or unknown; never throws.
 */
export function parsePeerInviteDeepLink(raw: unknown, options: ParsePeerInviteOptions = {}): ParsedPeerInviteDeepLink | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW_ARG_LENGTH) return null
  const token = unwrapArg(raw)
  if (token.length === 0 || token.length > INVITE_TOKEN_MAX_BYTES) return null
  if (!token.toLowerCase().startsWith(PEER_INVITE_SCHEME_PREFIX)) return null
  // WHATWG `new URL` silently strips ASCII tab/LF/CR; a canonical invite never contains whitespace or controls.
  if (/[\s\u0000-\u001F\u007F-\u009F]/u.test(token)) return null
  // Reject any fragment, including a bare `#` that `url.hash` reports as empty.
  if (token.includes('#')) return null
  if (Buffer.byteLength(token, 'utf8') > INVITE_TOKEN_MAX_BYTES) return null
  try {
    const invite = decodeInvite(token, { now: options.now })
    const event: PeerInviteLinkEvent = {
      token,
      peerId: invite.peerId,
      expiresAt: invite.expiresAt
    }
    if (invite.label) event.label = invite.label
    return { event, inviteId: inviteIdFromNonce(invite.nonce) }
  } catch {
    return null
  }
}

export interface FindDeepLinkArgOptions extends ParsePeerInviteOptions {
  /** In unpackaged `electron <entry> …` runs, `argv[1]` is the app entry and is skipped too. */
  defaultApp?: boolean
}

/**
 * Extract the first valid `botark://peer-invite` link from a cold-start or `second-instance` argv.
 * Skips the executable (`argv[0]`) and, in dev (`defaultApp`), the app entry (`argv[1]`).
 */
export function findPeerInviteDeepLinkArg(
  argv: readonly string[] | undefined,
  options: FindDeepLinkArgOptions = {}
): ParsedPeerInviteDeepLink | null {
  if (!Array.isArray(argv)) return null
  const defaultApp = options.defaultApp ?? Boolean((process as { defaultApp?: boolean }).defaultApp)
  const start = defaultApp ? 2 : 1
  for (let index = start; index < argv.length; index += 1) {
    const parsed = parsePeerInviteDeepLink(argv[index], { now: options.now })
    if (parsed) return parsed
  }
  return null
}

export interface PeerInviteDeepLinkRouterOptions {
  /** Deliver to the main window's renderer. Return `false` if the window is gone so the link stays queued. */
  send: (invite: PeerInviteLinkEvent) => boolean
  /** Bring BotArk to the front. Called only when `canActivate()` allows it (after `app.whenReady()`). */
  onActivate?: () => void
  canActivate?: () => boolean
  now?: () => number
  /** Receives only a static reason code — never the URL or any part of it. */
  onIgnored?: (reason: 'invalid' | 'duplicate') => void
}

export interface PeerInviteDeepLinkRouter {
  handleUrl(raw: unknown): boolean
  handleArgv(argv: readonly string[] | undefined, options?: { defaultApp?: boolean }): boolean
  markWindowReady(): void
  markWindowUnavailable(): void
  markRendererReady(): void
  markRendererUnavailable(): void
  hasPending(): boolean
}

/**
 * Holds at most one validated invite until both the main window and its renderer listener are
 * ready, then delivers it once. A newer link replaces an undelivered one; an invite that has
 * already been delivered is never delivered twice in the same process (a web page firing the same
 * link repeatedly cannot spam the pairing dialog).
 */
export function createPeerInviteDeepLinkRouter(options: PeerInviteDeepLinkRouterOptions): PeerInviteDeepLinkRouter {
  const now = options.now ?? Date.now
  let windowReady = false
  let rendererReady = false
  let pending: ParsedPeerInviteDeepLink | null = null
  const delivered = new Set<string>()

  const remember = (inviteId: string): void => {
    delivered.delete(inviteId)
    delivered.add(inviteId)
    while (delivered.size > MAX_DELIVERED_INVITES) {
      const oldest = delivered.values().next().value
      if (oldest === undefined) break
      delivered.delete(oldest)
    }
  }

  const activate = (): void => {
    if (options.canActivate && !options.canActivate()) return
    options.onActivate?.()
  }

  const flush = (): void => {
    if (!windowReady || !rendererReady || !pending) return
    // Re-validate at delivery time so a link queued across a long startup or sleep never opens expired.
    const fresh = parsePeerInviteDeepLink(pending.event.token, { now: now() })
    if (!fresh) {
      pending = null
      options.onIgnored?.('invalid')
      return
    }
    if (delivered.has(fresh.inviteId)) {
      pending = null
      return
    }
    if (!options.send(fresh.event)) return
    remember(fresh.inviteId)
    pending = null
  }

  const accept = (parsed: ParsedPeerInviteDeepLink): boolean => {
    if (delivered.has(parsed.inviteId)) {
      options.onIgnored?.('duplicate')
      activate()
      return false
    }
    pending = parsed
    activate()
    flush()
    return true
  }

  return {
    handleUrl(raw) {
      const parsed = parsePeerInviteDeepLink(raw, { now: now() })
      if (!parsed) {
        options.onIgnored?.('invalid')
        return false
      }
      return accept(parsed)
    },
    handleArgv(argv, argOptions) {
      const parsed = findPeerInviteDeepLinkArg(argv, { now: now(), defaultApp: argOptions?.defaultApp })
      if (!parsed) return false
      return accept(parsed)
    },
    markWindowReady() {
      windowReady = true
      flush()
    },
    markWindowUnavailable() {
      windowReady = false
      rendererReady = false
    },
    markRendererReady() {
      // A renderer cannot be ready without a live window; ignore stale readiness after teardown.
      if (!windowReady) return
      rendererReady = true
      flush()
    },
    markRendererUnavailable() {
      rendererReady = false
    },
    hasPending() {
      return pending !== null
    }
  }
}

/**
 * Quote one argument for a Desktop Entry `Exec=` line: `Exec` double-quote escaping (`\`, `"`, `$`,
 * `` ` ``), then desktop-entry string escaping (`\` -> `\\`), plus `%%` for literal `%`.
 */
export function quoteDesktopExecArg(arg: string): string {
  if (/[\0\r\n]/.test(arg)) {
    throw new Error('Desktop entry Exec argument cannot contain NUL or newline characters')
  }
  const execQuoted = arg
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`')
  const entryEscaped = execQuoted
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '%%')
  return `"${entryEscaped}"`
}

export function resolveLinuxApplicationsDir(
  env: Readonly<Record<string, string | undefined>>,
  home: string
): string {
  const xdgDataHome = env['XDG_DATA_HOME']?.trim()
  const isAbs = xdgDataHome ? posixIsAbsolute(xdgDataHome) || win32IsAbsolute(xdgDataHome) : false
  const dataHome = xdgDataHome && isAbs
    ? xdgDataHome.replace(/\\/g, '/')
    : posixJoin(home.replace(/\\/g, '/'), '.local', 'share')
  return posixJoin(dataHome, 'applications')
}

export function buildPeerInviteLinuxDesktopEntry(command: readonly string[]): string {
  if (command.length === 0 || !command[0]) {
    throw new Error('Desktop entry Exec command is required')
  }
  const execLine = [...command.map(quoteDesktopExecArg), '%u'].join(' ')
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=BotArk',
    'NoDisplay=true',
    'Terminal=false',
    `Exec=${execLine}`,
    `MimeType=${LINUX_MIME_TYPE};`,
    ''
  ].join('\n')
}

export type PeerInviteProtocolRegistration =
  | { status: 'skipped'; reason: 'unpackaged' | 'unsupported-platform' }
  | { status: 'already-registered' }
  | { status: 'registered' }
  | { status: 'unavailable'; reason: string }

export interface RegisterPeerInviteProtocolOptions {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  env?: Readonly<Record<string, string | undefined>>
  homeDir?: string
  isDefaultProtocolClient?: (scheme: string) => boolean
  setAsDefaultProtocolClient?: (scheme: string) => boolean
  execFile?: typeof nodeExecFile
  warn?: (message: string) => void
}

function writeDesktopEntryIfChanged(filePath: string, contents: string, existing: string | null): void {
  if (existing === contents) return
  mkdirSync(posixDirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, contents, { encoding: 'utf8', mode: 0o644 })
    try {
      chmodSync(tmp, 0o644)
    } catch {
      /* best effort */
    }
    renameSync(tmp, filePath)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
}

function runXdgMime(execFile: typeof nodeExecFile, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('xdg-mime', [...args], { timeout: XDG_MIME_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) rejectPromise(error)
      else resolvePromise(String(stdout).trim())
    })
  })
}

/**
 * Best-effort OS registration of the `botark` scheme. Never throws; every failure degrades to
 * paste-only pairing. Logs carry static text only.
 */
export async function registerPeerInviteProtocol(
  options: RegisterPeerInviteProtocolOptions = {}
): Promise<PeerInviteProtocolRegistration> {
  const platform = options.platform ?? process.platform
  const isPackaged = options.isPackaged ?? app.isPackaged === true
  const env = options.env ?? process.env
  const warn = options.warn ?? ((message: string) => console.warn(message))
  if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') {
    return { status: 'skipped', reason: 'unsupported-platform' }
  }
  if (!isPackaged) {
    return { status: 'skipped', reason: 'unpackaged' }
  }
  try {
    const appImage = platform === 'linux' ? env['APPIMAGE']?.trim() : undefined
    if (appImage) {
      const execFile = options.execFile ?? nodeExecFile
      const contents = buildPeerInviteLinuxDesktopEntry([appImage])
      const desktopPath = posixJoin(resolveLinuxApplicationsDir(env, options.homeDir ?? homedir()), LINUX_DESKTOP_FILE)
      let existing: string | null = null
      try {
        existing = readFileSync(desktopPath, 'utf8')
      } catch {
        /* not written yet */
      }
      if (existing === contents) {
        const current = await runXdgMime(execFile, ['query', 'default', LINUX_MIME_TYPE]).catch(() => '')
        if (current === LINUX_DESKTOP_FILE) return { status: 'already-registered' }
      }
      writeDesktopEntryIfChanged(desktopPath, contents, existing)
      await runXdgMime(execFile, ['default', LINUX_DESKTOP_FILE, LINUX_MIME_TYPE])
      return { status: 'registered' }
    }
    const isDefault = options.isDefaultProtocolClient
      ?? ((scheme: string) => app.isDefaultProtocolClient?.(scheme) === true)
    if (isDefault(PEER_INVITE_SCHEME)) return { status: 'already-registered' }
    const setDefault = options.setAsDefaultProtocolClient
      ?? ((scheme: string) => app.setAsDefaultProtocolClient(scheme))
    if (setDefault(PEER_INVITE_SCHEME)) return { status: 'registered' }
    warn('[peersync] botark:// links are unavailable on this install; paste the invite instead')
    return { status: 'unavailable', reason: 'not-registered' }
  } catch {
    warn('[peersync] botark:// links could not be registered on this install; paste the invite instead')
    return { status: 'unavailable', reason: 'registration-failed' }
  }
}

export interface PeerInviteDeepLinkWindowLike {
  isDestroyed(): boolean
  webContents: {
    isDestroyed(): boolean
    mainFrame: unknown
  }
}

/** Primary-window main-frame check for the renderer readiness signal, matching `isTrayDesktopSender`. */
export function isPeerInviteDeepLinkSender(
  event: Pick<IpcMainEvent, 'sender' | 'senderFrame'> | null | undefined,
  getWindow: () => PeerInviteDeepLinkWindowLike | null
): boolean {
  if (!event) return false
  const win = getWindow()
  if (!win || win.isDestroyed()) return false
  const contents = win.webContents
  if (!contents || contents.isDestroyed()) return false
  if (event.sender !== contents) return false
  if (!event.senderFrame || event.senderFrame !== contents.mainFrame) return false
  return true
}

export function registerPeerInviteDeepLinkIpc(options: {
  getWindow: () => PeerInviteDeepLinkWindowLike | null
  onRendererReady: () => void
}): () => void {
  const listener = (event: IpcMainEvent) => {
    if (!isPeerInviteDeepLinkSender(event, options.getWindow)) return
    options.onRendererReady()
  }
  ipcMain.on(PEER_SYNC_CHANNELS.inviteLinkReady, listener)
  return () => {
    ipcMain.removeListener(PEER_SYNC_CHANNELS.inviteLinkReady, listener)
  }
}
