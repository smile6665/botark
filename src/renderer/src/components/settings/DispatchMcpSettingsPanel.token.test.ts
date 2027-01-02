import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DISPATCH_CATEGORY_POLICIES, type DispatchMcpBridge, type DispatchMcpStateView } from '@shared/dispatchMcp'
import { allNodes, clickNode, findButton, type TestNode } from '@/components/info/fakeDom'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'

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

function makeGrokBot(): Bot {
  return {
    id: 'bot_grok_1',
    name: 'Research Grok',
    emoji: '',
    description: '',
    platformId: 'grok',
    groupId: 'g1',
    accountIds: ['acc_grok_1'],
    activeAccountId: 'acc_grok_1',
    selectedAgentId: 'agent_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeGrokAccount(): BotAccount {
  return { id: 'acc_grok_1', platformId: 'grok', status: 'online', handle: '@grok_team', displayName: 'Grok User' }
}

describe('DispatchMcpSettingsPanel session token and persistent runtime state', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      bots: [makeGrokBot()],
      accounts: { acc_grok_1: makeGrokAccount() },
      settingsOpen: true,
      settingsTab: 'dispatch-mcp'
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
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
  })

  it('keeps the current-session bearer token visible after allowlist or confirmEachTask updates', async () => {
    let allowed = false
    const baseView = (): DispatchMcpStateView => ({
      config: {
        allowedTargets: allowed ? [{ accountId: 'acc_grok_1', agentId: 'agent_1' }] : [],
        confirmEachTask: false,
        categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES, send: 'allow' },
        hasToken: true,
        tokens: [
          {
            id: 'default',
            label: 'Default',
            kind: 'default',
            createdAtMs: 1,
            allowedTargets: allowed ? [{ accountId: 'acc_grok_1', agentId: 'agent_1' }] : [],
            sessionRevealable: true
          }
        ]
      },
      runtime: { running: false }
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      if (req.op === 'rotateToken') return { ...baseView(), token: 'session-secret-token', tokenId: 'default' }
      if (req.op === 'setAllowlist') {
        allowed = req.targets.length > 0
        return baseView() // main's stateView() omits `token` unless includeToken was requested
      }
      return baseView()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })

    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await Promise.resolve()
    })

    await clickNode(findButton(container, 'Regenerate token')!)
    const tokenInput = () => allNodes(container).find((n) => n.nodeName === 'INPUT' && n.type === 'text' && n.value.includes('session-secret-token'))
    expect(tokenInput()?.value).toBe('session-secret-token')

    const checkbox = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.type === 'checkbox')!
    await clickNode(checkbox)

    expect(request).toHaveBeenCalledWith({ op: 'setAllowlist', targets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }] })
    expect(tokenInput()?.value).toBe('session-secret-token')
    expect(container.textContent).not.toContain('created in a previous session')
  })

  it('describes an already-running persistent loopback connector instead of telling the user to enable cloudflared', async () => {
    const request = vi.fn<DispatchMcpBridge['request']>(async () => ({
      config: {
        allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
        confirmEachTask: false,
        categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES, send: 'allow' },
        hasToken: true,
        tokens: []
      },
      runtime: { running: true, mcpUrl: 'http://127.0.0.1:18765/mcp' }
    }))
    Object.assign(window, { electron: { dispatchMcp: { request } } })

    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await Promise.resolve()
    })

    expect(container.textContent).not.toContain('Enable the connector to publish a temporary public HTTPS MCP endpoint via cloudflared.')
    const urlInput = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.value === 'http://127.0.0.1:18765/mcp')!
    expect(urlInput).toBeDefined()
  })
})
