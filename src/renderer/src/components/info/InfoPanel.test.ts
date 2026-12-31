import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SIDEBAR_ENTRY_IDS,
  SIDEBAR_ENTRY_LABEL_KEYS,
  applySidebarVisibilityRequest,
  defaultSidebarVisibility,
  type SidebarEntryId,
  type SidebarVisibilityPreferences,
  type SidebarVisibilityRequest
} from '@shared/sidebarVisibility'
import { allNodes, clickNode, findButton, findByAriaLabel, type TestNode } from '@/components/info/fakeDom'
import { openSidebarEntry } from '@/lib/sidebarEntryNavigation'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { resetSidebarVisibilityStoreForTests, useSidebarVisibilityStore } from '@/store/sidebarVisibilityStore'
import type { Bot, BotAccount } from '@/types'
import { InfoPanel } from './InfoPanel'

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
      this.key = init.key ?? ''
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
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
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
    type = 'text'
    private currentValue = ''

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

    get className(): string {
      return this.attributes.class ?? ''
    }

    set className(value: string) {
      this.attributes.class = value
    }

    get children(): FakeNode[] {
      return this.childNodes.filter((child) => child.nodeType === 1)
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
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
      if (name === 'disabled') this.disabled = true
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

    querySelector(): FakeNode | null {
      return null
    }

    querySelectorAll(): FakeNode[] {
      return []
    }

    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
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
      if (!this.disabled) this.dispatchEvent(new FakeEvent('click'))
    }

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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const dispatched: string[] = []
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    CompositionEvent: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(event: { type: string }) {
      dispatched.push(event.type)
      return true
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis)
  }
  Object.assign(doc, { defaultView: win })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() {
      return storage.size
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(String(key), String(value))
    },
    removeItem: (key: string) => {
      storage.delete(key)
    },
    clear: () => {
      storage.clear()
    }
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
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    __infoPanelDispatchedEvents: dispatched
  })
})

vi.mock('@/components/muse/QuotaSection', () => ({ QuotaSection: () => null }))
vi.mock('@/components/muse/ApprovalsSection', () => ({ ApprovalsSection: () => null }))
vi.mock('@/components/muse/SessionsSection', () => ({ SessionsSection: () => null }))
vi.mock('@/components/muse/SchedulesSection', () => ({ SchedulesSection: () => null }))
vi.mock('@/components/muse/ProxySection', () => ({ ProxySection: () => null }))
vi.mock('./AccountList', () => ({ AccountList: () => null }))
vi.mock('./MemoryEditor', () => ({ MemoryEditor: () => null }))
vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ isWorking }: { isWorking: boolean }) => createElement('span', { 'data-working': String(isWorking) })
}))
vi.mock('@/components/ui/BotAvatarEditorDialog', () => ({ BotAvatarEditorDialog: () => null }))
vi.mock('@/components/grok/GrokInfoSections', () => ({
  GrokAccountAuthSection: () => null,
  GrokAgentsAndRoomsSection: () => null,
  GrokAutomationsSection: () => null,
  GrokComputerSection: () => null,
  GrokConnectorsAndMcpSection: () => null,
  GrokFilesSection: () => null,
  GrokMemoriesAndSkillsSection: () => null,
  GrokMembersSection: () => null,
  GrokSessionsSection: () => null,
  GrokTasksAndSubagentsSection: () => null
}))

function makeBot(id: string, platformId: Bot['platformId'], accountId: string): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId,
    groupId: 'g-1',
    accountIds: [accountId],
    activeAccountId: accountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(id: string, platformId: BotAccount['platformId'], status: BotAccount['status'] = 'online'): BotAccount {
  return { id, platformId, displayName: id, handle: `@${id}`, status }
}

function sectionHeader(root: TestNode, title: string): TestNode | undefined {
  return allNodes(root).find(
    (node) =>
      node.nodeName === 'BUTTON' &&
      node.attributes['aria-expanded'] !== undefined &&
      node.textContent.includes(title)
  )
}

function entryWrappers(root: TestNode): string[] {
  return allNodes(root)
    .map((node) => node.attributes['data-sidebar-entry'])
    .filter((value): value is string => Boolean(value))
}

describe('InfoPanel advanced sidebar entries', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  let remote: SidebarVisibilityPreferences
  let rpc: ReturnType<typeof vi.fn>
  let listConnectors: ReturnType<typeof vi.fn>

  function installBridge({ withMuseRpc = true }: { withMuseRpc?: boolean } = {}) {
    rpc = vi.fn(async () => ({}))
    listConnectors = vi.fn(async () => [])
    const muse: Record<string, unknown> = { listConnectors }
    if (withMuseRpc) muse.rpc = rpc
    Object.assign(window, {
      electron: {
        muse,
        sidebarVisibility: {
          request: async (req: SidebarVisibilityRequest) => {
            remote = applySidebarVisibilityRequest(remote, req)
            return remote
          },
          onChanged: () => () => {}
        }
      }
    })
  }

  function selectBot(bot: Bot, account: BotAccount) {
    useBotStore.setState({
      bots: [bot],
      accounts: { [account.id]: account },
      selectedBotId: bot.id,
      infoPanelOpen: true,
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false
    })
  }

  async function renderPanel() {
    await act(async () => {
      root.render(createElement(InfoPanel))
      await Promise.resolve()
    })
  }

  async function setPrefs(req: SidebarVisibilityRequest) {
    await act(async () => {
      await useSidebarVisibilityStore.getState().update(req)
    })
  }

  beforeEach(() => {
    localStorage.clear()
    ;(globalThis as unknown as { __infoPanelDispatchedEvents: string[] }).__infoPanelDispatchedEvents.length = 0
    usePrefsStore.setState({ locale: 'en' })
    remote = defaultSidebarVisibility()
    resetSidebarVisibilityStoreForTests(remote)
    installBridge()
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
    localStorage.clear()
    resetSidebarVisibilityStoreForTests()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({
      bots: [],
      accounts: {},
      selectedBotId: null,
      infoPanelOpen: false,
      settingsOpen: false,
      settingsTab: 'overview'
    })
  })

  it('shows a working avatar for account activity without typing', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    useBotStore.setState({ typing: {}, activity: { a1: { busy: true, code: 'working', text: null, emoji: null } } })
    await renderPanel()
    expect(allNodes(container).some(n => n.attributes['data-working'] === 'true')).toBe(true)
    await act(async () => { useBotStore.setState({ activity: {} }) })
    expect(allNodes(container).some(n => n.attributes['data-working'] === 'false')).toBe(true)
  })

  it('hides all five advanced entries by default and shows a one-time discovery hint', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    expect(entryWrappers(container)).toEqual([])
    for (const label of Object.values(SIDEBAR_ENTRY_LABEL_KEYS)) {
      expect(sectionHeader(container, label), label).toBeUndefined()
    }
    expect(container.textContent).toContain('Some advanced entries are hidden to keep this panel tidy.')
    // No hidden section fires Muse RPCs on mount.
    expect(rpc).not.toHaveBeenCalled()
    expect(listConnectors).not.toHaveBeenCalled()

    await clickNode(findByAriaLabel(container, 'Dismiss')!)
    expect(container.textContent).not.toContain('Some advanced entries are hidden to keep this panel tidy.')
    expect(remote.hintDismissed).toBe(true)
  })

  it('sends the hint Customize action to Settings → General', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()
    await clickNode(findButton(container, 'Customize')!)
    expect(useBotStore.getState().settingsOpen).toBe(true)
    expect(useBotStore.getState().settingsTab).toBe('general')
    expect(remote.hintDismissed).toBe(true)
  })

  it('renders each entry strictly according to its own preference', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    for (const id of SIDEBAR_ENTRY_IDS) {
      await setPrefs({ op: 'setEntry', entry: id, visible: true })
      expect(entryWrappers(container)).toEqual([id])
      expect(sectionHeader(container, SIDEBAR_ENTRY_LABEL_KEYS[id])).toBeDefined()
      await setPrefs({ op: 'setEntry', entry: id, visible: false })
      expect(entryWrappers(container)).toEqual([])
    }
  })

  it('shows every entry for a Muse account under the master switch and hides them again on reset', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    await setPrefs({ op: 'setShowAll', showAll: true })
    expect(entryWrappers(container)).toEqual([...SIDEBAR_ENTRY_IDS])

    await setPrefs({ op: 'reset' })
    expect(entryWrappers(container)).toEqual([])
    expect(container.textContent).toContain('Some advanced entries are hidden to keep this panel tidy.')
  })

  it('never renders Muse memory or Muse skills for non-Muse bots, even with the master switch on', async () => {
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('g1', 'grok', 'ga1'), makeAccount('ga1', 'grok'))
    await renderPanel()

    expect(entryWrappers(container)).toEqual([])
    expect(container.textContent).not.toContain('Muse memory')
    expect(container.textContent).not.toContain('Muse skills')
    expect(container.textContent).not.toContain('Some advanced entries are hidden')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('hides Muse entries when a Muse bot points at a non-Muse active account', async () => {
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'wrong'), makeAccount('wrong', 'hark'))
    await renderPanel()

    expect(entryWrappers(container)).toEqual([])
    expect(rpc).not.toHaveBeenCalled()
    expect(listConnectors).not.toHaveBeenCalled()
  })

  it('hides Muse memory and Muse skills when the Muse RPC bridge is unavailable', async () => {
    installBridge({ withMuseRpc: false })
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setShowAll', showAll: true })
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    expect(entryWrappers(container)).toEqual(['connectors', 'goals', 'suggestions'])
    expect(container.textContent).not.toContain('Muse memory')
    expect(container.textContent).not.toContain('Muse skills')
  })

  it('reveals a panel opened from the command palette and falls back cleanly when it is hidden', async () => {
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), {
      op: 'setEntry',
      entry: 'museMemory',
      visible: true
    })
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    // Collapsed-group section starts closed until opened.
    expect(sectionHeader(container, 'Muse memory')?.attributes['aria-expanded']).toBe('false')

    await act(async () => {
      expect(openSidebarEntry('museMemory')).toBe(true)
    })
    expect(useSidebarVisibilityStore.getState().activeEntry).toBe<SidebarEntryId>('museMemory')
    expect(sectionHeader(container, 'Muse memory')?.attributes['aria-expanded']).toBe('true')

    // Hiding the currently viewed panel clears it and leaves the user on the regular overview.
    await setPrefs({ op: 'setEntry', entry: 'museMemory', visible: false })
    expect(sectionHeader(container, 'Muse memory')).toBeUndefined()
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()
    expect(container.textContent).toContain('Accounts')
    expect(container.textContent).toContain('Overview')
    expect(
      (globalThis as unknown as { __infoPanelDispatchedEvents: string[] }).__infoPanelDispatchedEvents
    ).toContain('bothub:focus-composer')
  })

  it('expands collapsed entries jumped to from ⌘K even when the inspector was on another tab', async () => {
    remote = applySidebarVisibilityRequest(
      applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setEntry', entry: 'goals', visible: true }),
      { op: 'setEntry', entry: 'museMemory', visible: true }
    )
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    const tabButton = (label: string) =>
      allNodes(container).find(
        (node) => node.nodeName === 'BUTTON' && node.attributes.role === 'tab' && node.textContent === label
      )!

    for (const [entry, label] of [
      ['goals', 'Goals'],
      ['museMemory', 'Muse memory']
    ] as const) {
      // Move off Overview so the Overview subtree (and its Sections) unmounts,
      // and forget any persisted open state so a fresh mount defaults to collapsed.
      await clickNode(tabButton('Library'))
      expect(sectionHeader(container, label)).toBeUndefined()
      localStorage.removeItem('bothub.info.sections')

      await act(async () => {
        expect(openSidebarEntry(entry)).toBe(true)
      })
      expect(sectionHeader(container, label)?.attributes['aria-expanded'], label).toBe('true')
    }
  })

  it('expands collapsed entries jumped to from ⌘K after Details was closed and reopened on another tab', async () => {
    remote = applySidebarVisibilityRequest(
      applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setEntry', entry: 'goals', visible: true }),
      { op: 'setEntry', entry: 'museMemory', visible: true }
    )
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    const libraryTab = allNodes(container).find(
      (node) => node.nodeName === 'BUTTON' && node.attributes.role === 'tab' && node.textContent === 'Library'
    )!

    for (const [entry, label] of [
      ['goals', 'Goals'],
      ['museMemory', 'Muse memory']
    ] as const) {
      await clickNode(libraryTab)
      // Close and reopen Details (OnDemandMount keeps InfoPanel mounted on the Library tab).
      await act(async () => {
        useBotStore.getState().toggleInfoPanel()
      })
      await act(async () => {
        useBotStore.getState().toggleInfoPanel()
      })
      localStorage.removeItem('bothub.info.sections')

      await act(async () => {
        expect(openSidebarEntry(entry)).toBe(true)
      })
      expect(sectionHeader(container, label)?.attributes['aria-expanded'], label).toBe('true')
    }
  })

  it('waits for persisted preferences before showing entries or the discovery hint', async () => {
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), { op: 'setEntry', entry: 'goals', visible: true })
    resetSidebarVisibilityStoreForTests(remote)
    useSidebarVisibilityStore.setState({ hydrated: false })
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    expect(entryWrappers(container)).toEqual([])
    expect(container.textContent).not.toContain('Some advanced entries are hidden')

    await act(async () => {
      useSidebarVisibilityStore.getState().hydrate(remote)
    })
    expect(entryWrappers(container)).toEqual(['goals'])
  })

  it('keeps the ⌘I details shortcut working with all advanced entries hidden', async () => {
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()
    expect(entryWrappers(container)).toEqual([])

    // ⌘I toggles the details panel itself; it never targets or opens a hidden entry.
    await act(async () => {
      useBotStore.getState().toggleInfoPanel()
    })
    expect(useBotStore.getState().infoPanelOpen).toBe(false)
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()

    await act(async () => {
      useBotStore.getState().toggleInfoPanel()
    })
    expect(useBotStore.getState().infoPanelOpen).toBe(true)
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()
    expect(entryWrappers(container)).toEqual([])
    expect(container.textContent).toContain('Overview')
  })

  it('clears the active entry when the user switches to another inspector tab', async () => {
    remote = applySidebarVisibilityRequest(defaultSidebarVisibility(), {
      op: 'setEntry',
      entry: 'goals',
      visible: true
    })
    resetSidebarVisibilityStoreForTests(remote)
    selectBot(makeBot('b1', 'meta-muse', 'a1'), makeAccount('a1', 'meta-muse'))
    await renderPanel()

    await act(async () => {
      expect(openSidebarEntry('goals')).toBe(true)
    })
    expect(sectionHeader(container, 'Goals')?.attributes['aria-expanded']).toBe('true')
    expect(useSidebarVisibilityStore.getState().activeEntry).toBe<SidebarEntryId>('goals')

    const libraryTab = allNodes(container).find(
      (node) => node.nodeName === 'BUTTON' && node.attributes.role === 'tab' && node.textContent === 'Library'
    )!
    await clickNode(libraryTab)
    expect(useSidebarVisibilityStore.getState().activeEntry).toBeNull()
  })
})
