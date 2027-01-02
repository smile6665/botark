import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WEB_VIEW_CHANNELS } from '@shared/ipc'

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  createReady: vi.fn(),
  resize: vi.fn(),
  clearPartition: vi.fn(),
  openInPartition: vi.fn(),
  handleDispatchAccountPurged: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.handlers.set(channel, handler)
    },
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      mock.listeners.set(channel, listener)
    }
  }
}))
vi.mock('./mcp/dispatchIpc', () => ({ handleDispatchAccountPurged: mock.handleDispatchAccountPurged }))
vi.mock('./webContentsViewManager', () => ({
  isHttpUrl: () => false,
  webViewId: (botId: string, accountId: string) => `${botId}:${accountId}`,
  WebContentsViewManager: class {
    isAlive() {
      return true
    }
    createReady = mock.createReady
    resize = mock.resize
    clearPartition = mock.clearPartition
    openInPartition = mock.openInPartition
  }
}))

import { attachWebViewManager, registerWebViewIpc } from './webViewIpc'

const mainFrame = { id: 'main' }
const destroyedListeners: Array<() => void> = []
const closedListeners: Array<() => void> = []
const webContents = {
  id: 7,
  mainFrame,
  isDestroyed: () => false,
  once: (event: string, listener: () => void) => {
    if (event === 'destroyed') destroyedListeners.push(listener)
  }
}
const primaryWindow = {
  isDestroyed: () => false,
  webContents,
  once: (event: string, listener: () => void) => {
    if (event === 'closed') closedListeners.push(listener)
  }
}
const validEvent = { sender: webContents, senderFrame: mainFrame }

describe('webViewIpc attached primary-window mainFrame guard', () => {
  beforeAll(() => {
    registerWebViewIpc()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mock.createReady.mockResolvedValue({ viewId: 'b:a' })
    attachWebViewManager(primaryWindow as never)
  })

  it('rejects subframes, foreign senders, and spoofed ids on every handle channel with zero view side effects', async () => {
    const invalidEvents: Array<[string, unknown]> = [
      ['foreign sender', { sender: { id: 8, mainFrame }, senderFrame: mainFrame }],
      ['spoofed sender id', { sender: { id: webContents.id, mainFrame }, senderFrame: mainFrame }],
      ['subframe', { sender: webContents, senderFrame: { id: 'sub' } }],
      ['null senderFrame', { sender: webContents, senderFrame: null }],
      ['undefined event', undefined]
    ]
    const calls: Array<[string, unknown[]]> = [
      [WEB_VIEW_CHANNELS.create, [{ botId: 'b', accountId: 'a' }]],
      [WEB_VIEW_CHANNELS.attach, ['b:a', { x: 0, y: 0, width: 10, height: 10 }]],
      [WEB_VIEW_CHANNELS.detach, ['b:a']],
      [WEB_VIEW_CHANNELS.destroy, ['b:a']],
      [WEB_VIEW_CHANNELS.clearPartition, ['a']],
      [WEB_VIEW_CHANNELS.navigate, ['b:a', 'https://example.com']],
      [WEB_VIEW_CHANNELS.openInPartition, [{ accountId: 'a', url: 'https://example.com' }]]
    ]
    for (const [label, event] of invalidEvents) {
      for (const [channel, args] of calls) {
        const handler = mock.handlers.get(channel)!
        await expect(Promise.resolve().then(() => handler(event, ...args)), `${label} -> ${channel}`).rejects.toThrow(
          'Desktop window required'
        )
      }
      mock.listeners.get(WEB_VIEW_CHANNELS.resize)!(event, 'b:a', { x: 0, y: 0, width: 10, height: 10 })
    }
    expect(mock.createReady).not.toHaveBeenCalled()
    expect(mock.resize).not.toHaveBeenCalled()
    expect(mock.clearPartition).not.toHaveBeenCalled()
    expect(mock.openInPartition).not.toHaveBeenCalled()
    expect(mock.handleDispatchAccountPurged).not.toHaveBeenCalled()
  })

  it('accepts the attached primary window main frame for invoke and resize', async () => {
    await expect(mock.handlers.get(WEB_VIEW_CHANNELS.create)!(validEvent, { botId: 'b', accountId: 'a' })).resolves.toEqual({
      viewId: 'b:a'
    })
    mock.listeners.get(WEB_VIEW_CHANNELS.resize)!(validEvent, 'b:a', { x: 1, y: 2, width: 30, height: 40 })
    expect(mock.resize).toHaveBeenCalledWith('b:a', { x: 1, y: 2, width: 30, height: 40 })
  })

  it('rejects after the attached window closes', async () => {
    for (const listener of closedListeners.splice(0)) listener()
    await expect(
      Promise.resolve().then(() => mock.handlers.get(WEB_VIEW_CHANNELS.create)!(validEvent, { botId: 'b', accountId: 'a' }))
    ).rejects.toThrow('Desktop window required')
    expect(mock.createReady).not.toHaveBeenCalled()
  })
})
