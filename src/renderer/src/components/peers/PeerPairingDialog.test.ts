import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerSyncStateView } from '@shared/peerSync'
import { usePeerSelection } from '@/services/peerSelection'
import { usePrefsStore } from '@/store/prefsStore'
import { PeerSyncIdentity } from '../../../../main/peersync/identity'
import { createInvite } from '../../../../main/peersync/invite'
import { PeerPairingDialog } from './PeerPairingDialog'

const peerMock = vi.hoisted(() => ({
  state: null as PeerSyncStateView | null,
  clipboard: '',
  focusListeners: new Set<() => void>()
}))

vi.mock('@/services/peerSyncBridge', () => ({
  usePeerSyncState: () => peerMock.state
}))

vi.mock('./PeerInviteCard', () => ({
  PeerInviteCard: () => createElement('div', { 'data-invite-card': 'true' })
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
    value = ''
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
    addEventListener(type: string, listener: () => void) {
      if (type === 'focus') peerMock.focusListeners.add(listener)
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'focus') peerMock.focusListeners.delete(listener)
    }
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
      clipboard: {
        readText: () => Promise.resolve(peerMock.clipboard),
        writeText: () => Promise.resolve()
      }
    }
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

const NOW = Date.now()

function issueInvite(id: PeerSyncIdentity, nonceByte: number) {
  return createInvite({
    staticPublicKey: id.publicKey(),
    signingPublicKey: id.signingPublicKey(),
    nonce: new Uint8Array(32).fill(nonceByte),
    now: NOW - 10_000,
    ttlMs: 300_000
  }).token
}

describe('PeerPairingDialog clipboard invite banner', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    peerMock.focusListeners.clear()
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    usePeerSelection.getState().clear()
    usePrefsStore.setState({ locale: initialLocale })
    peerMock.state = null
    peerMock.clipboard = ''
  })

  it('suppresses rotated/reformatted self-invites by peerId and offers another peer\'s invite', async () => {
    const selfId = PeerSyncIdentity.generate({ createdAt: NOW - 20_000 })
    const otherId = PeerSyncIdentity.generate({ createdAt: NOW - 20_000 })
    const oldSelfToken = issueInvite(selfId, 1)
    const currentSelfToken = issueInvite(selfId, 2)
    const otherToken = issueInvite(otherId, 3)
    const ownPeerId = selfId.peerId
    selfId.destroy()
    otherId.destroy()
    const reorderedOldSelf = `botark://peer-invite?${[
      ...new URLSearchParams(oldSelfToken.slice('botark://peer-invite?'.length)).entries()
    ].reverse().map(([k, v]) => `${k}=${v}`).join('&')}`

    peerMock.clipboard = reorderedOldSelf
    peerMock.state = {
      peerId: ownPeerId,
      running: true,
      disabledReason: null,
      port: 4242,
      hosts: [],
      inviteToken: currentSelfToken,
      inviteExpiresAt: NOW + 290_000,
      peers: [],
      transcripts: {},
      rooms: [],
      roomTranscripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null }
    }
    usePeerSelection.getState().setPairingOpen(true)

    await act(async () => {
      root.render(createElement(PeerPairingDialog))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).not.toContain('Invite found on the clipboard')

    peerMock.clipboard = otherToken
    await act(async () => {
      for (const listener of peerMock.focusListeners) listener()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Invite found on the clipboard')
    })

    const useButton = allNodes(container).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === 'Use invite')!
    await act(async () => {
      useButton.dispatchEvent(new Event('click'))
    })
    const textarea = allNodes(container).find((node) => node.nodeName === 'TEXTAREA')!
    expect(textarea.value).toBe(otherToken)
  })

  it('pre-fills a botark:// deep-link invite for review and waits for an explicit Pair click', async () => {
    const pair = vi.fn(async () => peerMock.state)
    ;(window as unknown as { electron: unknown }).electron = { peerSync: { pair } }
    const otherId = PeerSyncIdentity.generate({ createdAt: NOW - 20_000 })
    const otherToken = issueInvite(otherId, 5)
    const otherPeerId = otherId.peerId
    otherId.destroy()
    peerMock.state = {
      peerId: 'self-peer',
      running: false,
      disabledReason: null,
      port: null,
      hosts: [],
      inviteToken: null,
      inviteExpiresAt: null,
      peers: [],
      transcripts: {},
      rooms: [],
      roomTranscripts: {},
      localBots: [],
      pendingBots: [],
      botApprovals: [],
      relay: { enabled: false, url: null, status: 'off', error: null }
    }
    usePeerSelection.getState().openPairingWithInvite({
      token: otherToken,
      peerId: otherPeerId,
      label: 'Grace',
      expiresAt: Date.now() + 290_000
    })

    await act(async () => {
      root.render(createElement(PeerPairingDialog))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const textarea = allNodes(container).find((node) => node.nodeName === 'TEXTAREA')!
    expect(textarea.value).toBe(otherToken)
    expect(container.textContent).toContain('Invite link received')
    expect(container.textContent).toContain('Grace')
    expect(container.textContent).toContain(otherPeerId.slice(0, 12))
    expect(container.textContent).toContain('Review the invite, then select Pair.')
    expect(container.textContent).toContain('Select Listen first if PeerSync is not running yet.')
    expect(pair).not.toHaveBeenCalled()

    const pairButton = allNodes(container).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === 'Pair')!
    await act(async () => {
      pairButton.dispatchEvent(new Event('click'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(pair).toHaveBeenCalledTimes(1)
    expect(pair).toHaveBeenCalledWith(otherToken)
    expect(usePeerSelection.getState().pairingOpen).toBe(false)
    expect(usePeerSelection.getState().pairingInvite).toBeNull()
    delete (window as unknown as { electron?: unknown }).electron
  })

  it('does not overwrite text the user already typed when a deep-link invite arrives', async () => {
    const firstId = PeerSyncIdentity.generate({ createdAt: NOW - 20_000 })
    const secondId = PeerSyncIdentity.generate({ createdAt: NOW - 20_000 })
    const typedToken = issueInvite(firstId, 6)
    const linkToken = issueInvite(secondId, 7)
    const linkPeerId = secondId.peerId
    firstId.destroy()
    secondId.destroy()

    usePeerSelection.getState().openPairingWithInvite({
      token: typedToken,
      peerId: 'first-peer',
      expiresAt: Date.now() + 290_000
    })
    await act(async () => {
      root.render(createElement(PeerPairingDialog))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    const textarea = allNodes(container).find((node) => node.nodeName === 'TEXTAREA')!
    expect(textarea.value).toBe(typedToken)

    await act(async () => {
      usePeerSelection.getState().openPairingWithInvite({
        token: linkToken,
        peerId: linkPeerId,
        expiresAt: Date.now() + 290_000
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(textarea.value).toBe(typedToken)
    expect(container.textContent).toContain('Invite link received')

    const useButton = allNodes(container).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === 'Use invite')!
    await act(async () => {
      useButton.dispatchEvent(new Event('click'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(textarea.value).toBe(linkToken)
    expect(container.textContent).toContain(linkPeerId.slice(0, 12))
  })
})
