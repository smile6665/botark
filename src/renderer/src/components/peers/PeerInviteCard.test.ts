import { act, createElement, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'
import { PeerInviteCard } from './PeerInviteCard'

const clipboardMock = vi.hoisted(() => ({
  writeText: vi.fn<(text: string) => Promise<void>>()
}))

vi.mock('qrcode', () => ({
  default: {
    toDataURL: vi.fn(async (token: string) => `data:image/png;base64,${encodeURIComponent(token)}`)
  }
}))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    target: unknown = null

    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }

    preventDefault() {
      this.defaultPrevented = true
    }
  }

  class FakeNode {
    nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
    disabled = false
    attributes: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign({}, {
      setProperty(this: Record<string, unknown>, name: string, value: string) {
        this[name] = value
      }
    })

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get className(): string {
      return this.attributes.class ?? ''
    }

    set className(value: string) {
      this.attributes.class = value
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }

    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }

    appendChild(child: FakeNode): FakeNode {
      return this.insertBefore(child, null)
    }

    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      const index = ref ? this.childNodes.indexOf(ref) : -1
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
      child.parentNode = this
      return child
    }

    removeChild(child: FakeNode): FakeNode {
      const index = this.childNodes.indexOf(child)
      if (index >= 0) this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }

    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      let cursor: FakeNode | null = this
      while (cursor) {
        for (const listener of [...(cursor.listeners[event.type] ?? [])]) listener.call(cursor, event)
        cursor = cursor.parentNode
      }
      return !event.defaultPrevented
    }

    contains(): boolean {
      return false
    }

    focus() {}
    blur() {}

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body })
  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Node: FakeNode,
    Element: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  win.localStorage = localStorage
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      userAgent: 'node',
      language: 'en',
      clipboard: { writeText: clipboardMock.writeText }
    }
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function copyButton(root: TestNode): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && ['Copy invite', 'Copied'].includes(node.attributes['aria-label'] ?? ''))
}

function copyButtonLabel(root: TestNode): string | undefined {
  return copyButton(root)?.attributes['aria-label']
}

describe('PeerInviteCard rotation edge cases', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_800_000_000_000)
    usePrefsStore.setState({ locale: 'en' })
    clipboardMock.writeText.mockReset()
    clipboardMock.writeText.mockResolvedValue(undefined)
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    usePrefsStore.setState({ locale: initialLocale })
    vi.useRealTimers()
  })

  it('never flashes the expired message on any commit when rotating an expired invite', async () => {
    const now = Date.now()
    const freshCommits: string[] = []

    function Probe({ token, expiresAt }: { token: string; expiresAt: number }) {
      useLayoutEffect(() => {
        if (token === 'token-fresh') freshCommits.push(container.textContent)
      })
      return createElement(PeerInviteCard, { token, expiresAt })
    }

    await act(async () => {
      root.render(createElement(Probe, { token: 'token-expired', expiresAt: now - 5_000 }))
    })
    expect(container.textContent).toContain('This invite expired')

    await act(async () => {
      root.render(createElement(Probe, { token: 'token-fresh', expiresAt: now + 300_000 }))
    })

    expect(freshCommits.length).toBeGreaterThan(0)
    for (const commit of freshCommits) {
      expect(commit).not.toContain('This invite expired')
      expect(commit).toContain('Expires in 5:00')
    }
  })

  it('ignores a late clipboard.writeText resolution after the invite rotates', async () => {
    const now = Date.now()
    let resolveFirst!: () => void
    clipboardMock.writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve }))

    await act(async () => {
      root.render(createElement(PeerInviteCard, { token: 'token-old', expiresAt: now + 300_000 }))
    })
    await act(async () => {
      copyButton(container)!.dispatchEvent(new Event('click'))
    })
    expect(clipboardMock.writeText).toHaveBeenCalledWith('token-old')

    await act(async () => {
      root.render(createElement(PeerInviteCard, { token: 'token-new', expiresAt: now + 300_000 }))
    })
    await act(async () => {
      resolveFirst()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(2_000)
    })

    expect(copyButtonLabel(container)).toBe('Copy invite')
  })

  it('clears copied feedback on the very first commit of a rotated invite and still copies the new one', async () => {
    const now = Date.now()
    const rotatedCommits: string[] = []

    function Probe({ token, expiresAt }: { token: string; expiresAt: number }) {
      useLayoutEffect(() => {
        if (token === 'token-rotated') rotatedCommits.push(`${container.textContent}|${copyButtonLabel(container) ?? ''}`)
      })
      return createElement(PeerInviteCard, { token, expiresAt })
    }

    await act(async () => {
      root.render(createElement(Probe, { token: 'token-first', expiresAt: now + 300_000 }))
    })
    await act(async () => {
      copyButton(container)!.dispatchEvent(new Event('click'))
    })
    expect(copyButtonLabel(container)).toBe('Copied')

    await act(async () => {
      root.render(createElement(Probe, { token: 'token-rotated', expiresAt: now + 300_000 }))
    })
    expect(rotatedCommits.length).toBeGreaterThan(0)
    for (const commit of rotatedCommits) {
      expect(commit).not.toContain('Copied')
      expect(commit).toContain('Copy invite')
    }

    await act(async () => {
      copyButton(container)!.dispatchEvent(new Event('click'))
    })
    expect(clipboardMock.writeText).toHaveBeenLastCalledWith('token-rotated')
    expect(copyButtonLabel(container)).toBe('Copied')
  })
})
