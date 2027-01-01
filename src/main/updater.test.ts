import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_CHANNELS, type UpdateStatusEvent } from '@shared/ipc'
import { UPDATE_PREFERENCES_FILE, UPDATE_WINDOW_CHANNELS, type UpdatePromptInfo } from '@shared/updatePrompt'

const mocks = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')

  class FakeWebContents extends EventEmitter {
    readonly mainFrame = { id: 'main' }
    destroyed = false
    sent: Array<{ channel: string; payload: unknown }> = []
    isDestroyed(): boolean {
      return this.destroyed
    }
    setWindowOpenHandler(): void {}
    send(channel: string, payload: unknown): void {
      this.sent.push({ channel, payload })
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    static popups: FakeBrowserWindow[] = []
    readonly webContents = new FakeWebContents()
    destroyed = false
    visible = false
    constructor(readonly options: Record<string, unknown> = {}) {
      super()
      FakeBrowserWindow.popups.push(this)
    }
    isDestroyed(): boolean {
      return this.destroyed
    }
    isVisible(): boolean {
      return this.visible
    }
    show(): void {
      this.visible = true
    }
    focus(): void {}
    setAlwaysOnTop(): void {}
    setTitle(): void {}
    async loadFile(): Promise<void> {}
    async loadURL(): Promise<void> {}
    close(): void {
      if (this.destroyed) return
      this.emit('close', { preventDefault: () => undefined })
      this.destroy()
    }
    destroy(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.webContents.destroyed = true
      this.emit('closed')
    }
  }

  const emitter = new EventEmitter()
  const autoUpdater = Object.assign(emitter, {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    logger: null as unknown,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(async () => undefined),
    quitAndInstall: vi.fn()
  })

  return {
    FakeBrowserWindow,
    autoUpdater,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    sentEvents: [] as UpdateStatusEvent[],
    openExternal: vi.fn(async () => undefined),
    state: {
      isPackaged: true,
      version: '0.22.1',
      platform: 'linux' as NodeJS.Platform,
      appImage: '/opt/BotArk.AppImage' as string | undefined,
      hasUpdateConfig: true,
      userDataDir: ''
    },
    mainWindow: { webContents: { mainFrame: { id: 'primary-main' }, isDestroyed: () => false }, isDestroyed: () => false }
  }
})

const { autoUpdater: autoUpdaterMock, handlers, sentEvents, openExternal, state } = mocks
const originalPlatform = process.platform
const originalResourcesPath = process.resourcesPath
const originalAppImage = process.env['APPIMAGE']
const originalFetch = globalThis.fetch

const mainEvent = () => ({ sender: mocks.mainWindow.webContents, senderFrame: mocks.mainWindow.webContents.mainFrame })

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: string) => String(path).endsWith('app-update.yml') ? state.hasUpdateConfig : actual.existsSync(path)
  }
})

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return state.isPackaged },
    getVersion: () => state.version,
    getName: () => 'BotArk',
    getLocale: () => 'en-US',
    getPath: () => state.userDataDir
  },
  BrowserWindow: Object.assign(mocks.FakeBrowserWindow, {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, event: UpdateStatusEvent) => { sentEvents.push(event) }
      }
    }]
  }),
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel)
  },
  shell: { openExternal },
  nativeImage: undefined
}))

vi.mock('electron-updater', () => ({ autoUpdater: autoUpdaterMock }))
vi.mock('./securityVault', () => ({ inspectMacCodeSignature: vi.fn(async () => ({ codeSigned: true })) }))

async function loadUpdater() {
  vi.resetModules()
  handlers.clear()
  mocks.FakeBrowserWindow.popups = []
  autoUpdaterMock.removeAllListeners()
  autoUpdaterMock.checkForUpdates.mockReset()
  autoUpdaterMock.downloadUpdate.mockReset()
  autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined)
  autoUpdaterMock.quitAndInstall.mockReset()
  const mod = await import('./updater')
  mod.registerUpdaterIpc(() => mocks.mainWindow as unknown as Electron.BrowserWindow)
  mod.startAutoUpdater()
  await Promise.resolve()
  await Promise.resolve()
  return mod
}

beforeEach(() => {
  sentEvents.length = 0
  openExternal.mockClear()
  state.isPackaged = true
  state.version = '0.22.1'
  state.platform = 'linux'
  state.appImage = '/opt/BotArk.AppImage'
  state.hasUpdateConfig = true
  state.userDataDir = mkdtempSync(join(tmpdir(), 'botark-updater-test-'))
  Object.defineProperty(process, 'platform', { get: () => state.platform, configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: '/tmp/BotArk-resources', configurable: true })
  if (state.appImage === undefined) delete process.env['APPIMAGE']
  else process.env['APPIMAGE'] = state.appImage
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true })
  if (originalAppImage === undefined) delete process.env['APPIMAGE']
  else process.env['APPIMAGE'] = originalAppImage
  globalThis.fetch = originalFetch
  vi.useRealTimers()
  rmSync(state.userDataDir, { recursive: true, force: true })
})

describe('updater', () => {
  it('disables autoDownload, autoInstallOnAppQuit, and background update checks', async () => {
    vi.useFakeTimers()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

    await loadUpdater()
    expect(autoUpdaterMock.autoDownload).toBe(false)
    expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(false)

    await vi.advanceTimersByTimeAsync(8_000)
    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
    for (let i = 0; i < 5; i++) await Promise.resolve()

    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled()
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('keeps automatic checks disabled even if the auto-check switch is turned back on', async () => {
    vi.useFakeTimers()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch

    await loadUpdater()
    expect(await handlers.get(UPDATE_CHANNELS.getAutoCheck)!(mainEvent())).toEqual({ autoCheckForUpdates: false })
    expect(await handlers.get(UPDATE_CHANNELS.setAutoCheck)!(mainEvent(), true)).toEqual({ autoCheckForUpdates: false })
    expect(await handlers.get(UPDATE_CHANNELS.getAutoCheck)!(mainEvent())).toEqual({ autoCheckForUpdates: false })

    await vi.advanceTimersByTimeAsync(8_000)
    await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
    for (let i = 0; i < 5; i++) await Promise.resolve()

    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('keeps manual checks via GitHub fallback and never calls downloadUpdate or quitAndInstall', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.30.0',
      prerelease: false,
      draft: false,
      body: 'Release notes'
    }), { status: 200 })) as unknown as typeof fetch

    await loadUpdater()
    await handlers.get(UPDATE_CHANNELS.check)!(mainEvent())

    expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled()
    expect(sentEvents).toContainEqual(expect.objectContaining({
      type: 'available',
      version: '0.30.0',
      manualInstall: true
    }))

    await handlers.get(UPDATE_CHANNELS.install)!(mainEvent())
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled()
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/qybaihe/botark/releases/tag/v0.30.0')
  })

  it('offers the stable release to prerelease installs via the GitHub fallback on Linux deb', async () => {
    state.appImage = undefined
    delete process.env['APPIMAGE']
    state.version = '0.22.1-beta.1'
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.22.1',
      prerelease: false,
      draft: false,
      body: 'Stable release'
    }), { status: 200 })) as unknown as typeof fetch

    await loadUpdater()
    await handlers.get(UPDATE_CHANNELS.check)!(mainEvent())

    expect(sentEvents).toContainEqual(expect.objectContaining({
      type: 'available',
      version: '0.22.1',
      manualInstall: true
    }))
  })

  it('opens the release page instead of invoking quitAndInstall when install is triggered', async () => {
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.23.0', releaseNotes: 'notes' })
    autoUpdaterMock.emit('update-downloaded', { version: '0.23.0', releaseNotes: 'notes' })
    sentEvents.length = 0

    await handlers.get(UPDATE_CHANNELS.install)!(mainEvent())
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled()
    expect(autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/qybaihe/botark/releases/tag/v0.23.0')
  })

  it('opens the dedicated popup once per version per session with sanitized release notes', async () => {
    await loadUpdater()
    const { getUpdateWindow } = await import('./updateWindow')
    autoUpdaterMock.emit('update-available', {
      version: '0.23.0',
      releaseNotes: '<h2>New</h2><script>alert(1)</script><ul><li>Popup window</li></ul>'
    })

    expect(mocks.FakeBrowserWindow.popups).toHaveLength(1)
    const popup = mocks.FakeBrowserWindow.popups[0]!
    const info = (await handlers.get(UPDATE_WINDOW_CHANNELS.getInfo)!({
      sender: popup.webContents,
      senderFrame: popup.webContents.mainFrame
    })) as UpdatePromptInfo
    expect(info).toMatchObject({ appName: 'BotArk', currentVersion: '0.22.1', version: '0.23.0', manualInstall: true })
    expect(info.releaseNotes).not.toContain('alert')
    expect(info.releaseNotes).toContain('- Popup window')

    // Closing via X snoozes ("Remind me later"); a periodic re-check must not reopen it.
    popup.close()
    expect(getUpdateWindow()).toBeNull()
    autoUpdaterMock.emit('update-available', { version: '0.23.0' })
    expect(mocks.FakeBrowserWindow.popups).toHaveLength(1)
    const prefs = JSON.parse(readFileSync(join(state.userDataDir, UPDATE_PREFERENCES_FILE), 'utf8'))
    expect(prefs.snoozedVersion).toBe('0.23.0')
  })

  it('persists "Skip this version", suppresses that version on passive events, but manual checks still show it', async () => {
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.23.0', releaseNotes: 'notes' })
    const popup = mocks.FakeBrowserWindow.popups[0]!
    await handlers.get(UPDATE_WINDOW_CHANNELS.skipVersion)!({
      sender: popup.webContents,
      senderFrame: popup.webContents.mainFrame
    })
    expect(popup.isDestroyed()).toBe(true)
    expect(JSON.parse(readFileSync(join(state.userDataDir, UPDATE_PREFERENCES_FILE), 'utf8'))).toEqual({
      skippedVersion: '0.23.0'
    })

    // Passive event for the skipped version: no popup.
    autoUpdaterMock.emit('update-available', { version: '0.23.0' })
    expect(mocks.FakeBrowserWindow.popups).toHaveLength(1)

    // Manual check via GitHub fallback still surfaces the skipped update with a "previously skipped" flag.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.23.0',
      prerelease: false,
      draft: false,
      body: 'notes'
    }), { status: 200 })) as unknown as typeof fetch
    await handlers.get(UPDATE_CHANNELS.check)!(mainEvent())
    expect(mocks.FakeBrowserWindow.popups).toHaveLength(2)
    const reopened = mocks.FakeBrowserWindow.popups[1]!
    const info = (await handlers.get(UPDATE_WINDOW_CHANNELS.getInfo)!({
      sender: reopened.webContents,
      senderFrame: reopened.webContents.mainFrame
    })) as UpdatePromptInfo
    expect(info.wasSkipped).toBe(true)

    // A newer version prompts again even in a fresh session.
    reopened.close()
    const mod = await loadUpdater()
    void mod
    autoUpdaterMock.emit('update-available', { version: '0.24.0' })
    expect(mocks.FakeBrowserWindow.popups).toHaveLength(1)
  })

  it('does not carry stale release notes from a previous version into a release without notes', async () => {
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.28.0', releaseNotes: '<p>0.28 highlights</p>' })
    const first = mocks.FakeBrowserWindow.popups[0]!
    const firstInfo = (await handlers.get(UPDATE_WINDOW_CHANNELS.getInfo)!({
      sender: first.webContents,
      senderFrame: first.webContents.mainFrame
    })) as UpdatePromptInfo
    expect(firstInfo.releaseNotes).toBe('0.28 highlights')
    first.close()

    autoUpdaterMock.emit('update-available', { version: '0.29.0' })
    expect(mocks.FakeBrowserWindow.popups).toHaveLength(2)
    const second = mocks.FakeBrowserWindow.popups[1]!
    const secondInfo = (await handlers.get(UPDATE_WINDOW_CHANNELS.getInfo)!({
      sender: second.webContents,
      senderFrame: second.webContents.mainFrame
    })) as UpdatePromptInfo
    expect(secondInfo).toMatchObject({ version: '0.29.0', releaseNotes: '', releaseNotesTruncated: false })
  })

  it('validates the primary window sender on every primary update IPC handler', async () => {
    await loadUpdater()
    const channels = [UPDATE_CHANNELS.check, UPDATE_CHANNELS.install, UPDATE_CHANNELS.version, UPDATE_CHANNELS.openPrompt, UPDATE_CHANNELS.getAutoCheck, UPDATE_CHANNELS.setAutoCheck]
    for (const channel of channels) {
      const handler = handlers.get(channel)!
      for (const bad of [
        { sender: mocks.mainWindow.webContents, senderFrame: { id: 'subframe' } },
        { sender: mocks.mainWindow.webContents, senderFrame: undefined },
        { sender: {}, senderFrame: mocks.mainWindow.webContents.mainFrame }
      ]) {
        await expect(Promise.resolve().then(() => handler(bad)), channel).rejects.toThrow('Desktop window required')
      }
    }
    expect(await handlers.get(UPDATE_CHANNELS.version)!(mainEvent())).toBe('0.22.1')
    expect(sentEvents).toEqual([])
  })
})
