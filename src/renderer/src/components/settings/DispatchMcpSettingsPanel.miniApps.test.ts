import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchMcpBridge,
  type DispatchMcpRequest,
  type DispatchMcpStateView
} from '@shared/dispatchMcp'
import type { MiniAppView } from '@shared/miniApps'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }
    preventDefault() { this.defaultPrevented = true }
    stopPropagation() { this.propagationStopped = true }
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
    attributes: Record<string, string> = {}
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
    type = 'text'
    private currentValue = ''
    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }
    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }
    get children(): FakeNode[] { return this.childNodes.filter((child) => child.nodeType === 1) }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
    querySelector(_selector: string): FakeNode | null { return null }
    querySelectorAll(_selector: string): FakeNode[] { return [] }
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }
    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }
    appendChild(child: FakeNode): FakeNode { return this.insertBefore(child, null) }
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
      if (name === 'disabled') this.disabled = true
      if (name === 'type') this.type = String(value)
    }
    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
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
    click() { this.dispatchEvent(new FakeEvent('click')) }
    createElement(tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined, onchange: undefined })
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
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
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  disabled: boolean
  type: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === label)
    ?? allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.includes(label))
}

function makeMiniApp(overrides: Partial<MiniAppView> = {}): MiniAppView {
  return {
    id: 'word-count',
    name: 'Word Counter',
    description: 'Counts words in text',
    code: 'function run(input) { return { count: input.text.split(/\\s+/).length }; }',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
    permissions: [],
    digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    status: 'approved',
    authorTokenId: 'tok_claude',
    authorTokenLabel: 'Claude Desktop',
    createdAtMs: 1_800_000_000_000,
    updatedAtMs: 1_800_000_000_000,
    callCount: 7,
    lastUsedAtMs: 1_800_000_050_000,
    ...overrides
  }
}

function makeState(miniApps: MiniAppView[]): DispatchMcpStateView {
  return {
    config: {
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
      confirmEachTask: true,
      categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
      hasToken: true,
      tokens: []
    },
    runtime: { running: false },
    miniApps
  }
}

describe('DispatchMcpSettingsPanel mini apps management', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useBotStore.setState({
      bots: [
        {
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
        } satisfies Bot
      ],
      accounts: {
        acc_grok_1: { id: 'acc_grok_1', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok User' } satisfies BotAccount
      },
      settingsOpen: true,
      settingsTab: 'dispatch-mcp'
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    consoleError.mockRestore()
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
  })

  async function mount(request: DispatchMcpBridge['request']) {
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  async function click(node: TestNode) {
    await act(async () => {
      node.dispatchEvent(new Event('click', { bubbles: true }))
      await Promise.resolve()
    })
  }

  it('renders mini apps list, tools category policy, code preview, and handles Revoke and Delete actions', async () => {
    const requests: DispatchMcpRequest[] = []
    let apps: MiniAppView[] = [
      makeMiniApp(),
      makeMiniApp({ id: 'draft-app', name: 'Draft App', status: 'pending', callCount: 0, lastUsedAtMs: undefined })
    ]
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'revokeMiniApp') {
        apps = apps.map((a) => (a.id === req.appId ? { ...a, status: 'revoked', approvedDigest: undefined } : a))
      }
      if (req.op === 'deleteMiniApp') {
        apps = apps.filter((a) => a.id !== req.appId)
      }
      if (req.op === 'approveMiniApp') {
        apps = apps.map((a) => (a.id === req.appId ? { ...a, status: 'approved', approvedDigest: a.digest } : a))
      }
      return makeState(apps)
    })
    await mount(request)

    expect(container.textContent).toContain('Mini apps & sandboxed tools')
    expect(container.textContent).toContain('Agent-built mini apps')
    expect(container.textContent).toContain('Word Counter')
    expect(container.textContent).toContain('Draft App')
    expect(container.textContent).toContain('0123456789ab')
    expect(container.textContent).toContain('7 calls')

    // Expand read-only code preview for Word Counter.
    const approvedRow = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.attributes['data-mini-app-row'] === 'word-count'
    )!
    await click(findButton(approvedRow, 'View code')!)
    expect(container.textContent).toContain('input.text.split')

    // Revoke approved app.
    await click(findButton(approvedRow, 'Revoke')!)
    expect(requests).toContainEqual({ op: 'revokeMiniApp', appId: 'word-count' })

    // Approve pending app.
    const pendingRow = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.attributes['data-mini-app-row'] === 'draft-app'
    )!
    await click(findButton(pendingRow, 'Approve')!)
    expect(requests).toContainEqual({
      op: 'approveMiniApp',
      appId: 'draft-app',
      digest: apps.find((a) => a.id === 'draft-app')!.digest
    })

    // Delete app: icon-only trigger arms a visible two-step confirm before firing deleteMiniApp.
    const updatedRow = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.attributes['data-mini-app-row'] === 'draft-app'
    )!
    const deleteTrigger = allNodes(updatedRow).find(
      (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Delete mini app Draft App'
    )
    expect(deleteTrigger).toBeDefined()
    expect(deleteTrigger!.attributes['title']).toBe('Delete mini app Draft App')
    expect(deleteTrigger!.textContent.trim()).toBe('')
    await click(deleteTrigger!)
    expect(requests.filter((r) => r.op === 'deleteMiniApp')).toEqual([])

    const armedRow = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.attributes['data-mini-app-row'] === 'draft-app'
    )!
    await click(findButton(armedRow, 'Confirm delete')!)
    expect(requests.filter((r) => r.op === 'deleteMiniApp')).toEqual([{ op: 'deleteMiniApp', appId: 'draft-app' }])
    expect(container.textContent).not.toContain('Draft App')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('renders mini apps section cleanly across all 6 locales without React errors', async () => {
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    const request = vi.fn<DispatchMcpBridge['request']>(async () => makeState([makeMiniApp()]))
    await mount(request)
    for (const locale of locales) {
      await act(async () => {
        usePrefsStore.setState({ locale })
      })
      await Promise.resolve()
      expect(container.textContent).toContain('Word Counter')
    }
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('visibly escapes residual bidi control characters in code and schema previews', async () => {
    const appWithBidi = makeMiniApp({
      id: 'bidi-app',
      name: 'Bidi App',
      code: 'function run() { /* \u202E spoof */ return { count: 1 }; }'
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async () => makeState([appWithBidi]))
    await mount(request)

    const row = allNodes(container).find(
      (n) => n.nodeName === 'LI' && n.attributes['data-mini-app-row'] === 'bidi-app'
    )!
    await click(findButton(row, 'View code')!)
    expect(container.textContent).toContain('\\u202E')
    expect(container.textContent).not.toContain('\u202E')
    expect(consoleError).not.toHaveBeenCalled()
  })
})
