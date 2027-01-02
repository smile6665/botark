import { describe, expect, it } from 'vitest'
import {
  assertAttachedWindowSender,
  assertPrimaryWindowSender,
  attachedWindowGetter,
  DESKTOP_WINDOW_REQUIRED_MESSAGE,
  isAttachedWindowSender,
  isPrimaryWindowSender,
  type IpcWindowLike
} from './ipcSenderGuard'

function makeWindow(id = 1) {
  const mainFrame = { id: id * 100 + 1, name: 'main' }
  const state = { destroyed: false, contentsDestroyed: false }
  const webContents = {
    id,
    mainFrame,
    isDestroyed: () => state.contentsDestroyed
  }
  const win: IpcWindowLike & { webContents: typeof webContents } = {
    isDestroyed: () => state.destroyed,
    webContents
  }
  return { win, webContents, mainFrame, state }
}

describe('ipcSenderGuard: isPrimaryWindowSender / assertPrimaryWindowSender', () => {
  it('accepts the primary window main frame and returns the window', () => {
    const { win, webContents, mainFrame } = makeWindow()
    const event = { sender: webContents, senderFrame: mainFrame }
    expect(isPrimaryWindowSender(event, () => win)).toBe(true)
    expect(assertPrimaryWindowSender(event, () => win)).toBe(win)
  })

  it('rejects a foreign sender from another window', () => {
    const primary = makeWindow(1)
    const other = makeWindow(2)
    const event = { sender: other.webContents, senderFrame: other.mainFrame }
    expect(isPrimaryWindowSender(event, () => primary.win)).toBe(false)
    expect(() => assertPrimaryWindowSender(event, () => primary.win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('rejects a spoofed sender that copies the primary webContents id but is a different object', () => {
    const { win, webContents, mainFrame } = makeWindow(7)
    const spoofed = { sender: { id: webContents.id, mainFrame }, senderFrame: mainFrame }
    expect(isPrimaryWindowSender(spoofed, () => win)).toBe(false)
    expect(() => assertPrimaryWindowSender(spoofed, () => win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('rejects a subframe of the primary window', () => {
    const { win, webContents } = makeWindow()
    const event = { sender: webContents, senderFrame: { id: 999, name: 'iframe' } }
    expect(isPrimaryWindowSender(event, () => win)).toBe(false)
    expect(() => assertPrimaryWindowSender(event, () => win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('rejects senderFrame: null and a missing senderFrame', () => {
    const { win, webContents } = makeWindow()
    for (const event of [{ sender: webContents, senderFrame: null }, { sender: webContents }, { sender: webContents, senderFrame: undefined }]) {
      expect(isPrimaryWindowSender(event, () => win)).toBe(false)
      expect(() => assertPrimaryWindowSender(event, () => win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
    }
  })

  it('rejects undefined, null, and non-object events', () => {
    const { win } = makeWindow()
    for (const event of [undefined, null, 0, 'event']) {
      expect(isPrimaryWindowSender(event as never, () => win)).toBe(false)
      expect(() => assertPrimaryWindowSender(event as never, () => win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
    }
  })

  it('rejects a destroyed window and destroyed webContents', () => {
    const destroyedWin = makeWindow(1)
    destroyedWin.state.destroyed = true
    const event1 = { sender: destroyedWin.webContents, senderFrame: destroyedWin.mainFrame }
    expect(isPrimaryWindowSender(event1, () => destroyedWin.win)).toBe(false)
    expect(() => assertPrimaryWindowSender(event1, () => destroyedWin.win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)

    const destroyedContents = makeWindow(2)
    destroyedContents.state.contentsDestroyed = true
    const event2 = { sender: destroyedContents.webContents, senderFrame: destroyedContents.mainFrame }
    expect(isPrimaryWindowSender(event2, () => destroyedContents.win)).toBe(false)
    expect(() => assertPrimaryWindowSender(event2, () => destroyedContents.win)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('rejects after the window is closed (getter cleared to null) and before it is attached', () => {
    const { win, webContents, mainFrame } = makeWindow()
    let current: typeof win | null = null
    const getWindow = () => current
    const event = { sender: webContents, senderFrame: mainFrame }

    // Unattached (registration happened before createMainWindow populated the reference).
    expect(isPrimaryWindowSender(event, getWindow)).toBe(false)
    expect(() => assertPrimaryWindowSender(event, getWindow)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)

    // Attached later: the same handler closure now accepts the primary main frame.
    current = win
    expect(assertPrimaryWindowSender(event, getWindow)).toBe(win)

    // Closed: `closed` handler cleared the reference.
    current = null
    expect(isPrimaryWindowSender(event, getWindow)).toBe(false)
    expect(() => assertPrimaryWindowSender(event, getWindow)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('tolerates minimal window mocks without webContents.isDestroyed', () => {
    const mainFrame = { id: 1 }
    const webContents = { mainFrame }
    const win = { isDestroyed: () => false, webContents }
    expect(isPrimaryWindowSender({ sender: webContents, senderFrame: mainFrame }, () => win)).toBe(true)
  })

  it('normalizes throwing getters and Proxies on event.sender / event.senderFrame to Desktop window required', () => {
    const { win, webContents, mainFrame } = makeWindow(3)
    const throwingSender = Object.defineProperty({ senderFrame: mainFrame }, 'sender', {
      get() {
        throw new TypeError('Object has been destroyed')
      }
    })
    const throwingFrame = Object.defineProperty({ sender: webContents }, 'senderFrame', {
      get() {
        throw new TypeError('frame disposed')
      }
    })
    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new TypeError('proxy trap')
        }
      }
    )
    for (const [label, event] of [
      ['throwing sender getter', throwingSender],
      ['throwing senderFrame getter', throwingFrame],
      ['throwing Proxy', throwingProxy]
    ] as const) {
      expect(isPrimaryWindowSender(event, () => win), label).toBe(false)
      expect(() => assertPrimaryWindowSender(event, () => win), label).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
    }
  })
})

describe('ipcSenderGuard: attached-window registry', () => {
  it('resolves by sender id, accepts the attached main frame, and rejects spoofed ids, subframes, and unattached senders', () => {
    const primary = makeWindow(11)
    const secondary = makeWindow(22)
    const registry = new Map<number, typeof primary.win>([[primary.webContents.id, primary.win]])
    const getter = attachedWindowGetter(registry)

    const valid = { sender: primary.webContents, senderFrame: primary.mainFrame }
    expect(getter(valid)).toBe(primary.win)
    expect(isAttachedWindowSender(valid, registry)).toBe(true)
    expect(assertAttachedWindowSender(valid, registry)).toBe(primary.win)

    const invalid: Array<[string, unknown]> = [
      ['spoofed id', { sender: { id: primary.webContents.id }, senderFrame: primary.mainFrame }],
      ['subframe', { sender: primary.webContents, senderFrame: { id: 2 } }],
      ['null senderFrame', { sender: primary.webContents, senderFrame: null }],
      ['unattached window', { sender: secondary.webContents, senderFrame: secondary.mainFrame }],
      ['non-numeric sender id', { sender: { id: '11' }, senderFrame: primary.mainFrame }],
      ['undefined event', undefined]
    ]
    for (const [label, event] of invalid) {
      expect(isAttachedWindowSender(event as never, registry), label).toBe(false)
      expect(() => assertAttachedWindowSender(event as never, registry), label).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
    }
  })

  it('rejects once the window is removed from the registry on closed, or destroyed', () => {
    const primary = makeWindow(5)
    const registry = new Map<number, typeof primary.win>([[primary.webContents.id, primary.win]])
    const event = { sender: primary.webContents, senderFrame: primary.mainFrame }

    primary.state.destroyed = true
    expect(isAttachedWindowSender(event, registry)).toBe(false)
    primary.state.destroyed = false

    registry.delete(primary.webContents.id)
    expect(isAttachedWindowSender(event, registry)).toBe(false)
    expect(() => assertAttachedWindowSender(event, registry)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
  })

  it('normalizes throwing getters and Proxies on event.sender / sender.id to Desktop window required', () => {
    const primary = makeWindow(9)
    const registry = new Map<number, typeof primary.win>([[primary.webContents.id, primary.win]])
    const throwingSender = Object.defineProperty({ senderFrame: primary.mainFrame }, 'sender', {
      get() {
        throw new TypeError('destroyed')
      }
    })
    const throwingId = new Proxy(
      {},
      {
        get() {
          throw new TypeError('id trap')
        }
      }
    )
    for (const event of [throwingSender, { sender: throwingId, senderFrame: primary.mainFrame }]) {
      expect(isAttachedWindowSender(event, registry)).toBe(false)
      expect(() => assertAttachedWindowSender(event, registry)).toThrow(DESKTOP_WINDOW_REQUIRED_MESSAGE)
    }
  })
})
