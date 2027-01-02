import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { allNodes, changeInput, clickNode, fireEvent, keyDown, type TestNode } from '@/components/info/fakeDom'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { GeneralSettingsSection } from './GeneralSettingsSection'
import { BotConnectionsSection } from './BotConnectionsSection'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    key: string
    keyCode: number
    isComposing: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null

    constructor(type: string, init: { bubbles?: boolean; key?: string; keyCode?: number; isComposing?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ""
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
    }

    preventDefault() {
      this.defaultPrevented = true
    }

    stopPropagation() {
      this.propagationStopped = true
    }
  }

  class FakeNode {
    nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = "http://www.w3.org/1999/xhtml"
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ""
    attributes: Record<string, string> = {}
    dataset: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    disabled = false
    checked = false
    type = "text"
    files: Array<{ text: () => Promise<string> }> = []
    private currentValue = ""

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string {
      return this.currentValue
    }

    set value(next: string) {
      this.currentValue = String(next)
    }

    get children(): FakeNode[] {
      return this.childNodes.filter((child) => child.nodeType === 1)
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    querySelector(_selector: string): FakeNode | null {
      return null
    }

    querySelectorAll(_selector: string): FakeNode[] {
      return []
    }

    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join("")
    }

    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== "") this.appendChild(this.ownerDocument.createTextNode(next))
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
      if (name === "disabled") this.disabled = true
      if (name === "checked") this.checked = true
      if (name === "type") this.type = String(value)
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === "disabled") this.disabled = false
      if (name === "checked") this.checked = false
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cursor: FakeNode | null = this
      while (cursor) {
        path.push(cursor)
        cursor = cursor.parentNode
      }
      for (const node of path) {
        event.currentTarget = node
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

    focus() {}
    blur() {}

    click() {
      if (!this.disabled) this.dispatchEvent(new FakeEvent("click"))
    }

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, "#text", this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new FakeNode(9, "#document", null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement("html")
  const body = doc.createElement("body")
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    CompositionEvent: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  }
  Object.assign(doc, { defaultView: win })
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
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  })
})

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => createElement('span', { 'data-bot-avatar': seed })
}))

function makeBot(): Bot {
  return {
    id: 'bot_1',
    name: 'Original Bot Name',
    emoji: '',
    description: '',
    platformId: 'meta-muse',
    groupId: 'g1',
    accountIds: ['acc_1'],
    activeAccountId: 'acc_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(): BotAccount {
  return { id: 'acc_1', platformId: 'meta-muse', status: 'online', displayName: 'alice@example.com', handle: '@alice', label: 'Work Account' }
}

describe('Bot Connections inline bot rename', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  const originalSettingsOpen = useBotStore.getState().settingsOpen
  const originalSettingsTab = useBotStore.getState().settingsTab
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      bots: [makeBot()],
      accounts: { acc_1: makeAccount() },
      settingsOpen: true,
      settingsTab: 'overview'
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({
      bots: originalBots,
      accounts: originalAccounts,
      settingsOpen: originalSettingsOpen,
      settingsTab: originalSettingsTab
    })
  })

  async function renderAndStartRename(): Promise<TestNode> {
    await act(async () => {
      root.render(
        createElement(BotConnectionsSection, {
          active: true,
          tab: 'bot-connections',
          accountsByPlatform: new Map<Bot['platformId'], BotAccount[]>([['meta-muse', [makeAccount()]]]),
          botsByAccountId: new Map(),
          activity: { busy: false, setBusy: vi.fn(), setHint: vi.fn(), setError: vi.fn() },
          credentialRevision: 0,
          proxyPool: { pool: [], accountProxies: {}, refresh: vi.fn(), assignMuseProxies: vi.fn() } as never,
          dot: { dotMetaMap: {}, refresh: vi.fn() },
          onSelectTab: vi.fn()
        })
      )
      await Promise.resolve()
    })
    const renameBtn = Array.from(container.childNodes.length ? [container] : [])
      .flatMap(function walk(n: TestNode): TestNode[] {
        return [n, ...n.childNodes.flatMap(walk)]
      })
      .find((n) => n.nodeName === 'BUTTON' && n.attributes['title'] === 'Rename bot')!
    expect(renameBtn).toBeDefined()
    await act(async () => {
      renameBtn.click()
      await Promise.resolve()
    })
    const input = Array.from([container])
      .flatMap(function walk(n: TestNode): TestNode[] {
        return [n, ...n.childNodes.flatMap(walk)]
      })
      .find((n) => n.nodeName === 'INPUT' && n.value === 'Original Bot Name')!
    expect(input).toBeDefined()
    return input
  }

  it('renames only the bot on Enter without clobbering the linked account label (matching blur)', async () => {
    const input = await renderAndStartRename()
    await changeInput(input, 'Renamed Bot')
    await keyDown(input, 'Enter')
    // React form submit fires via requestSubmit/submit event; dispatch submit on the parent form as Enter does.
    await fireEvent(input.parentNode!, 'submit', { bubbles: true })

    expect(useBotStore.getState().bots[0]?.name).toBe('Renamed Bot')
    expect(useBotStore.getState().accounts['acc_1']?.label).toBe('Work Account')
    expect(useBotStore.getState().accounts['acc_1']?.displayName).toBe('alice@example.com')
  })

  it('cancels inline rename on Escape instead of committing on blur', async () => {
    const input = await renderAndStartRename()
    await changeInput(input, 'Accidental keystrokes')
    await keyDown(input, 'Escape')
    await fireEvent(input, 'focusout', { bubbles: true })

    expect(useBotStore.getState().bots[0]?.name).toBe('Original Bot Name')
  })

  it('does not cancel inline bot or group rename when Escape dismisses an IME candidate', async () => {
    const input = await renderAndStartRename()
    await changeInput(input, 'ボット')
    await fireEvent(input, 'compositionstart')
    await keyDown(input, 'Escape', { isComposing: true })
    await keyDown(input, 'Escape', { keyCode: 229 })
    expect(allNodes(container).some((n) => n === input)).toBe(true)
    await fireEvent(input, 'compositionend')
    await keyDown(input, 'Escape')
    expect(allNodes(container).some((n) => n === input)).toBe(false)

    // GeneralSettingsSection sidebar group rename must also ignore IME Escape.
    const group = useBotStore.getState().groups[0]!
    await act(async () => {
      root.render(
        createElement(function GeneralWrapper() {
          const cleaning = useRef(false)
          return createElement(GeneralSettingsSection, {
            active: true,
            navigationRevision: 0,
            activity: { busy: false, setBusy: vi.fn(), setHint: vi.fn(), setError: vi.fn() },
            cleaning,
            onCleanupStart: vi.fn(),
            onCleanupSuccess: vi.fn(),
            onCleanupFinish: vi.fn()
          })
        })
      )
      await Promise.resolve()
    })
    const renameGroupBtn = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Rename')!
    await clickNode(renameGroupBtn)
    const groupInput = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.value === group.name)!
    expect(groupInput).toBeDefined()
    await changeInput(groupInput, 'グループ')
    await fireEvent(groupInput, 'compositionstart')
    await keyDown(groupInput, 'Escape', { isComposing: true })
    await keyDown(groupInput, 'Enter', { keyCode: 229 })
    expect(allNodes(container).some((n) => n === groupInput)).toBe(true)
  })
})
