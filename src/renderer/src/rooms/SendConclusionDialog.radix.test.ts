import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { advanceRoomMemory } from './roomMemory'
import { branchRoom, flushRoomPersistence, stopRoom, useRooms } from './roomStore'
import type { CollabRoom, RoomMember, RoomMessage } from './model'
import { SendConclusionDialog } from './RoomBranchControls'

// Deliberately do NOT mock @radix-ui/react-dialog here: exercise the real Radix Dialog
// mount/exit lifecycle so a rapid double-click on the confirm button cannot dispatch twice.

vi.hoisted(() => {
  const NativeEvent = globalThis.Event
  const NativeEventTarget = globalThis.EventTarget

  class FakeEvent extends NativeEvent {
    propagationStopped = false
    constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
      super(type, { bubbles: init.bubbles ?? true, cancelable: init.cancelable ?? true })
    }
    override stopPropagation() {
      this.propagationStopped = true
      super.stopPropagation()
    }
    override stopImmediatePropagation() {
      this.propagationStopped = true
      super.stopImmediatePropagation()
    }
  }

  class FakeNode extends NativeEventTarget {
    static ELEMENT_NODE = 1
    static TEXT_NODE = 3
    static DOCUMENT_NODE = 9
    private _nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    private _parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
    attributes: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    activeElement: FakeNode | null = null
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void; removeProperty: (name: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) { this[name] = value },
        removeProperty(this: Record<string, unknown>, name: string) { delete this[name] }
      }
    )
    scrollHeight = 0
    scrollTop = 0
    clientHeight = 0
    clientWidth = 0
    disabled = false
    hidden = false
    tabIndex = 0
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      super()
      this._nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get nodeType(): number { return this._nodeType }
    get parentNode(): FakeNode | null { return this._parentNode }
    set parentNode(next: FakeNode | null) { this._parentNode = next }
    get parentElement(): FakeNode | null { return this._parentNode && this._parentNode.nodeType === 1 ? this._parentNode : null }
    get isConnected(): boolean {
      let cursor: FakeNode | null = this
      while (cursor) {
        if (cursor.nodeType === 9) return true
        cursor = cursor.parentNode
      }
      return false
    }
    get localName(): string { return this.tagName.toLowerCase() }
    get firstElementChild(): FakeNode | null { return this.children[0] ?? null }
    get nextElementSibling(): FakeNode | null {
      if (!this._parentNode) return null
      const siblings = this._parentNode.children
      const idx = siblings.indexOf(this)
      return idx >= 0 ? (siblings[idx + 1] ?? null) : null
    }
    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }
    get children(): FakeNode[] { return this.childNodes.filter((c) => c.nodeType === 1) }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
    get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null }
    get nextSibling(): FakeNode | null {
      if (!this._parentNode) return null
      const idx = this._parentNode.childNodes.indexOf(this)
      return idx >= 0 ? (this._parentNode.childNodes[idx + 1] ?? null) : null
    }
    get previousSibling(): FakeNode | null {
      if (!this._parentNode) return null
      const idx = this._parentNode.childNodes.indexOf(this)
      return idx > 0 ? (this._parentNode.childNodes[idx - 1] ?? null) : null
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    appendChild(child: FakeNode): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      this.childNodes.push(child)
      child.parentNode = this
      return child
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
    insertAdjacentElement(position: string, element: FakeNode): FakeNode {
      if (position === 'afterbegin') this.insertBefore(element, this.firstChild)
      else this.appendChild(element)
      return element
    }
    remove() { this.parentNode?.removeChild(this) }
    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
      if (name === 'disabled') this.disabled = true
    }
    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
    }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    hasAttribute(name: string): boolean { return Object.hasOwn(this.attributes, name) }
    override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, _options?: boolean | AddEventListenerOptions) {
      if (typeof callback === 'function') {
        ;(this.listeners[type] ??= []).push(callback as (event: FakeEvent) => void)
      }
    }
    override removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null, _options?: boolean | EventListenerOptions) {
      if (typeof callback === 'function') {
        this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== callback)
      }
    }
    dispatchEvent(event: FakeEvent): boolean {
      Object.defineProperty(event, 'target', { value: this, configurable: true })
      const path: FakeNode[] = []
      let cursor: FakeNode | null = this
      while (cursor) {
        path.push(cursor)
        cursor = cursor.parentNode
      }
      for (const node of path) {
        Object.defineProperty(event, 'currentTarget', { value: node, configurable: true })
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }
    getRootNode(): FakeNode {
      let cursor: FakeNode = this
      while (cursor.parentNode) cursor = cursor.parentNode
      return cursor
    }
    closest(): FakeNode | null { return null }
    matches(): boolean { return false }
    querySelector(): FakeNode | null { return null }
    querySelectorAll(): FakeNode[] { return [] }
    getElementsByTagName(): FakeNode[] { return [] }
    getClientRects(): Array<{ width: number; height: number }> { return [{ width: 10, height: 10 }] }
    getBoundingClientRect() { return { top: 0, left: 0, right: 10, bottom: 10, width: 10, height: 10, x: 0, y: 0 } }
    hasPointerCapture() { return false }
    setPointerCapture() {}
    releasePointerCapture() {}
    scrollIntoView() {}
    focus() { this.ownerDocument.activeElement = this }
    blur() {}
    select() {}
    createElement(tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
    createTreeWalker(root: FakeNode, _whatToShow: number, filter?: { acceptNode: (node: FakeNode) => number }) {
      const accepted: FakeNode[] = []
      const walk = (node: FakeNode) => {
        for (const child of node.children) {
          if (!filter || filter.acceptNode(child) === 1) accepted.push(child)
          walk(child)
        }
      }
      walk(root)
      let index = -1
      return {
        currentNode: root,
        nextNode() {
          index += 1
          if (index >= accepted.length) return null
          this.currentNode = accepted[index]!
          return this.currentNode
        }
      }
    }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode) as FakeNode & { activeElement: FakeNode }
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const head = doc.createElement('head')
  const body = doc.createElement('body')
  html.appendChild(head)
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, head, body, activeElement: body, oninput: undefined })

  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  class FakeMutationObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return [] }
  }
  const getComputedStyle = () => ({
    display: 'block',
    visibility: 'visible',
    pointerEvents: 'auto',
    overflow: 'visible',
    position: 'static',
    getPropertyValue: () => ''
  })
  const NodeFilter = { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 }
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    NodeFilter,
    Event: FakeEvent,
    CustomEvent: class extends FakeEvent { detail: unknown; constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail } },
    MutationObserver: FakeMutationObserver,
    localStorage,
    getComputedStyle,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    dispatchEvent: () => true,
    requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1 },
    cancelAnimationFrame: () => {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    CustomEvent: win.CustomEvent,
    MutationObserver: FakeMutationObserver,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    NodeFilter,
    getComputedStyle,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  disabled?: boolean
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function findByTestId(root: TestNode, testId: string): TestNode | undefined {
  if (root.attributes?.['data-testid'] === testId) return root
  for (const child of root.childNodes) {
    const found = findByTestId(child, testId)
    if (found) return found
  }
  return undefined
}

function findByRole(root: TestNode, role: string): TestNode | undefined {
  if (root.attributes?.['role'] === role) return root
  for (const child of root.childNodes) {
    const found = findByRole(child, role)
    if (found) return found
  }
  return undefined
}

const MEMBERS: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'dot', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

const MESSAGES: RoomMessage[] = [
  { id: 'm0', author: 'User', text: 'Compare options', createdAt: 10 },
  { id: 'm1', author: 'Muse', authorBotId: 'muse', text: 'Option A is safest.', createdAt: 11 }
]

function DialogHarness({ branch, onSent }: { branch: CollabRoom; onSent: () => void }) {
  const [open, setOpen] = useState(true)
  return createElement(
    'div',
    null,
    createElement('button', { type: 'button', 'data-testid': 'harness-reopen', onClick: () => setOpen(true) }, 'Reopen'),
    createElement(SendConclusionDialog, {
      branch,
      open,
      initialMessageId: 'm1',
      onOpenChange: setOpen,
      onSent
    })
  )
}

describe('SendConclusionDialog with real @radix-ui/react-dialog (#272)', () => {
  const initialLocale = usePrefsStore.getState().locale
  let host: TestNode
  let root: Root | undefined

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    const accounts: Record<string, BotAccount> = {
      acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
      acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
    }
    const bots: Bot[] = MEMBERS.map((m) => ({
      id: m.botId,
      name: m.name,
      emoji: '',
      description: '',
      platformId: m.platform,
      groupId: 'g1',
      accountIds: [m.accountId],
      activeAccountId: m.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }))
    useBotStore.setState({ bots, accounts, typing: {}, activity: {}, selectedBotId: 'room-parent' })
    const parent: CollabRoom = advanceRoomMemory({
      id: 'room-parent',
      title: 'Launch Plan',
      members: MEMBERS.map((m) => ({ ...m })),
      messages: MESSAGES.map((m) => ({ ...m })),
      mode: 'manual',
      limit: 6,
      brief: '',
      createdAt: 1
    })
    useRooms.setState({
      rooms: [parent],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
    host = document.createElement('div') as unknown as TestNode
    document.body.appendChild(host as unknown as Node)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = undefined
    }
    ;(host as unknown as Node).parentNode?.removeChild(host as unknown as Node)
    for (const r of useRooms.getState().rooms) stopRoom(r.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [] })
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  it('mounts via real Radix Dialog and dispatches only once on rapid double-click, then resets on reopen', async () => {
    const branched = (await branchRoom('room-parent', 'm1'))!
    const onSent = vi.fn()

    await act(async () => {
      root!.render(createElement(DialogHarness, { branch: branched, onSent }))
    })

    const body = document.body as unknown as TestNode
    const dialog = findByRole(body, 'dialog')
    expect(dialog).toBeDefined()
    const confirmBtn = findByTestId(body, 'room-branch-confirm-send')
    expect(confirmBtn).toBeDefined()
    expect(confirmBtn!.disabled).toBe(false)

    // Rapid double-click during Radix's close transition must only post one conclusion.
    await act(async () => {
      confirmBtn!.dispatchEvent(new Event('click'))
      confirmBtn!.dispatchEvent(new Event('click'))
    })

    expect(onSent).toHaveBeenCalledTimes(1)
    let parent = useRooms.getState().rooms.find((r) => r.id === 'room-parent')!
    expect(parent.messages).toHaveLength(3)
    expect(parent.messages.filter((m) => m.branchSource?.roomId === branched.id)).toHaveLength(1)

    // Re-opening resets the synchronous guard so an intentional second send still works.
    await act(async () => {
      findByTestId(host, 'harness-reopen')!.dispatchEvent(new Event('click'))
    })
    const reopenedConfirm = findByTestId(body, 'room-branch-confirm-send')
    expect(reopenedConfirm).toBeDefined()
    expect(reopenedConfirm!.disabled).toBe(false)
    await act(async () => {
      reopenedConfirm!.dispatchEvent(new Event('click'))
    })
    expect(onSent).toHaveBeenCalledTimes(2)
    parent = useRooms.getState().rooms.find((r) => r.id === 'room-parent')!
    expect(parent.messages).toHaveLength(4)
  })
})
