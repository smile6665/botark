import { act, createContext, createElement, Fragment, useContext, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlatformId } from '@adapters/types'
import type { PlatformConnectivityResult } from '@shared/platformConnectivity'
import { translate } from '@/lib/i18n'
import { useOverlayStore } from '@/lib/overlay'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { BotConnectionsSection } from './BotConnectionsSection'
import type { SettingsActivity, SettingsTab } from './SettingsView'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key: string
    keyCode: number
    isComposing = false

    constructor(type: string, init: { key?: string; keyCode?: number; bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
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
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  })
})

interface MenuContextValue {
  open: boolean
  onOpenChange: (open: boolean) => void
}

const RadixMenuContext = createContext<MenuContextValue>({ open: false, onOpenChange: () => {} })

interface FakeEventLike {
  defaultPrevented: boolean
  preventDefault: () => void
}

vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(RadixMenuContext.Provider, { value: { open, onOpenChange } }, children),
  Trigger: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
    const ctx = useContext(RadixMenuContext)
    return createElement(
      'button',
      {
        type: 'button',
        ...props,
        'data-state': ctx.open ? 'open' : 'closed',
        onClick: () => ctx.onOpenChange(!ctx.open)
      },
      children
    )
  },
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(RadixMenuContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Content: ({ children, sideOffset: _sideOffset, side: _side, align: _align, alignOffset: _alignOffset, collisionPadding: _collisionPadding, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', { role: 'menu', ...props }, children),
  Item: ({ onSelect, disabled, children, ...props }: Record<string, unknown> & {
    onSelect?: (event: FakeEventLike) => void
    disabled?: boolean
    children?: ReactNode
  }) => {
    const ctx = useContext(RadixMenuContext)
    return createElement(
      'div',
      {
        role: 'menuitem',
        ...props,
        onClick: () => {
          if (disabled) return
          const event: FakeEventLike = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
          onSelect?.(event)
          if (!event.defaultPrevented) ctx.onOpenChange(false)
        }
      },
      children
    )
  },
  Label: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('div', props, children),
  Separator: (props: Record<string, unknown>) => createElement('hr', props)
}))

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => createElement('span', { 'data-bot-avatar': seed })
}))

const activity: SettingsActivity = {
  busy: false,
  setBusy: () => {},
  setHint: () => {},
  setError: () => {}
}

const proxyPool = {
  pool: [],
  accountProxies: {},
  refresh: async () => {},
  assignMuseProxies: async () => {}
} as unknown as Parameters<typeof BotConnectionsSection>[0]['proxyPool']

const dot = { dotMetaMap: {}, refresh: async () => {} }

// SSR uses zustand's initial state snapshot, whose locale depends on the host
// (zh-CN on some dev machines, en on CI). Derive expected copy from that same
// snapshot so the test is locale-independent.
const l = (key: string) => translate(usePrefsStore.getInitialState().locale, key)

function sectionProps(tab: SettingsTab, accounts: Record<string, BotAccount>) {
  const accountsByPlatform = new Map<PlatformId, BotAccount[]>()
  for (const account of Object.values(accounts)) {
    const list = accountsByPlatform.get(account.platformId) ?? []
    list.push(account)
    accountsByPlatform.set(account.platformId, list)
  }
  return {
    active: true,
    tab,
    accountsByPlatform,
    botsByAccountId: new Map<string, Bot[]>(),
    activity,
    credentialRevision: 0,
    proxyPool,
    dot,
    onSelectTab: () => {}
  }
}

function makeBot(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: `Bot ${id}`,
    emoji: '',
    description: '',
    platformId: 'grok',
    groupId: 'g-work',
    accountIds: [],
    activeAccountId: '',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

interface TestNode {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByAttr(root: TestNode, name: string, value: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.[name] === value)
}

function findItem(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.role === 'menuitem' && node.textContent.trim() === label)
}

async function fire(node: TestNode, type: string) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string) => unknown
    node.dispatchEvent(new EventCtor(type))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('BotConnectionsSection', () => {
  const initialBots = useBotStore.getState().bots
  const initialGroups = useBotStore.getState().groups
  const initialAccounts = useBotStore.getState().accounts

  afterEach(() => {
    useBotStore.setState({ bots: initialBots, groups: initialGroups, accounts: initialAccounts })
  })

  it('renders all platforms, the add-bot entry, and the bot management controls', () => {
    useBotStore.setState({ bots: [], groups: [{ id: 'g-work', name: 'Workspace' }], accounts: {} })
    const html = renderToStaticMarkup(createElement(BotConnectionsSection, sectionProps('bot-connections', {})))
    expect(html).toContain(l('Bot Connections'))
    expect(html).toContain(l('New bot'))
    expect(html).toContain('Meta Muse')
    expect(html).toContain('ChatGPT Dot')
    expect(html).toContain('Grok Bot')
    expect(html).toContain('Orca')
    expect(html).toContain('Today')
    expect(html).toContain(l('All bots'))
  })

  it('renders a deep-linked platform tab inside Bot Connections with a way back', () => {
    useBotStore.setState({ bots: [], groups: [{ id: 'g-work', name: 'Workspace' }], accounts: {} })
    const html = renderToStaticMarkup(createElement(BotConnectionsSection, sectionProps('gemini-accounts', {})))
    expect(html).toContain(l('Bot Connections'))
    expect(html).toContain(l('Add Gemini account'))
    expect(html).toContain('Meta Muse')
    expect(html).toContain(l('New bot'))
  })

  it('renders the Today accounts panel when deep-linked to today-accounts', () => {
    useBotStore.setState({ bots: [], groups: [{ id: 'g-work', name: 'Workspace' }], accounts: {} })
    const html = renderToStaticMarkup(createElement(BotConnectionsSection, sectionProps('today-accounts', {})))
    expect(html).toContain(l('Bot Connections'))
    expect(html).toContain('Today bot management')
    expect(html).toContain('Import Today credential')
    expect(html).toContain('Add Today bot')
  })
})

describe('BotConnectionsSection row actions', () => {
  const initialBots = useBotStore.getState().bots
  const initialGroups = useBotStore.getState().groups
  const initialAccounts = useBotStore.getState().accounts
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useOverlayStore.setState({ count: 0 })
    useBotStore.setState({
      bots: [],
      groups: [{ id: 'g-work', name: 'Workspace' }],
      accounts: {}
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
    useOverlayStore.setState({ count: 0 })
    useBotStore.setState({ bots: initialBots, groups: initialGroups, accounts: initialAccounts })
    usePrefsStore.setState({ locale: initialLocale })
  })

  async function renderSection() {
    await act(async () => {
      root.render(createElement(BotConnectionsSection, sectionProps('bot-connections', {})))
    })
  }

  it('hides Pin to sidebar for unpinned group-chat bots but keeps Unpin for legacy pinned group bots', async () => {
    const workspaceBot = makeBot('workspace', { name: 'Workspace Helper' })
    const groupBot = makeBot('room', { name: 'Research Room', selectedAgentId: 'room-1', isGroup: true })
    const legacyPinnedGroupBot = makeBot('legacy-room', {
      name: 'Pinned Room',
      selectedAgentId: 'room-2',
      isGroup: true,
      pinned: true
    })
    useBotStore.setState({ bots: [workspaceBot, groupBot, legacyPinnedGroupBot] })
    await renderSection()

    await fire(findByAttr(container, 'aria-label', 'More actions for Workspace Helper')!, 'click')
    expect(findItem(container, 'Pin to sidebar')).toBeDefined()
    await fire(findByAttr(container, 'aria-label', 'More actions for Workspace Helper')!, 'click')

    await fire(findByAttr(container, 'aria-label', 'More actions for Research Room')!, 'click')
    expect(findItem(container, 'Pin to sidebar')).toBeUndefined()
    expect(findItem(container, 'Unpin')).toBeUndefined()
    await fire(findByAttr(container, 'aria-label', 'More actions for Research Room')!, 'click')

    await fire(findByAttr(container, 'aria-label', 'More actions for Pinned Room')!, 'click')
    expect(findItem(container, 'Pin to sidebar')).toBeUndefined()
    const unpin = findItem(container, 'Unpin')
    expect(unpin).toBeDefined()
    await fire(unpin!, 'click')
    expect(useBotStore.getState().bots.find((b) => b.id === 'legacy-room')?.pinned).toBe(false)
  })

  it('requires a second click to delete a bot and resets confirmation when the menu closes', async () => {
    const target = makeBot('target', { name: 'Target Bot' })
    useBotStore.setState({ bots: [target] })
    await renderSection()

    const trigger = findByAttr(container, 'aria-label', 'More actions for Target Bot')!
    await fire(trigger, 'click')
    await fire(findItem(container, 'Delete bot')!, 'click')

    expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['target'])
    expect(findItem(container, 'Click again to delete')).toBeDefined()
    expect(findByAttr(container, 'role', 'menu')).toBeDefined()

    await fire(trigger, 'click')
    expect(findByAttr(container, 'role', 'menu')).toBeUndefined()

    await fire(findByAttr(container, 'aria-label', 'More actions for Target Bot')!, 'click')
    expect(findItem(container, 'Click again to delete')).toBeUndefined()
    await fire(findItem(container, 'Delete bot')!, 'click')
    expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['target'])

    await fire(findItem(container, 'Click again to delete')!, 'click')
    expect(useBotStore.getState().bots).toEqual([])
  })

  it('filters the All bots list to Today accounts from the platform dropdown', async () => {
    const grokBot = makeBot('grok-1', { name: 'Grok Helper', platformId: 'grok' })
    const todayBot = makeBot('today-1', { name: 'Today Assistant', platformId: 'today' })
    useBotStore.setState({ bots: [grokBot, todayBot] })
    await renderSection()

    const platformSelect = findByAttr(container, 'title', 'All platforms (2)')!
    expect(platformSelect).toBeDefined()
    await fire(platformSelect, 'click')

    const todayOption = findItem(container, 'Today (1)')
    expect(todayOption).toBeDefined()
    await fire(todayOption!, 'click')

    expect(findByAttr(container, 'title', 'Today (1)')).toBeDefined()
    const rows = allNodes(container).filter((node) => node.nodeName === 'LI')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toContain('Today Assistant')
    expect(findByAttr(container, 'aria-label', 'More actions for Grok Helper')).toBeUndefined()
    expect(findByAttr(container, 'aria-label', 'More actions for Today Assistant')).toBeDefined()
  })

  it('runs an on-demand platform connectivity probe from the row menu and renders the RTT badge', async () => {
    const account: BotAccount = {
      id: 'acc_grok',
      platformId: 'grok',
      status: 'online',
      handle: '@grok',
      displayName: 'Grok Account'
    }
    const bot = makeBot('grok-1', {
      name: 'Grok Helper',
      platformId: 'grok',
      accountIds: ['acc_grok'],
      activeAccountId: 'acc_grok'
    })
    let resolveProbe!: (value: PlatformConnectivityResult) => void
    const testPlatformConnectivity = vi.fn(
      () => new Promise<PlatformConnectivityResult>((resolve) => { resolveProbe = resolve })
    )
    Object.assign(window, { electron: { muse: { testPlatformConnectivity } } })
    useBotStore.setState({ bots: [bot], accounts: { acc_grok: account } })
    await renderSection()

    await fire(findByAttr(container, 'aria-label', 'More actions for Grok Helper')!, 'click')
    const item = findItem(container, 'Test connectivity')
    expect(item).toBeDefined()
    await fire(item!, 'click')
    expect(testPlatformConnectivity).toHaveBeenCalledWith('acc_grok', 'grok')
    expect(container.textContent).toContain('Testing…')

    await act(async () => {
      resolveProbe({
        ok: true,
        platformId: 'grok',
        targetHost: 'api2.cursor.sh',
        egress: 'proxy',
        rttMs: 142,
        statusCode: 404,
        statusClass: '4xx',
        checkedAt: 1
      })
      await Promise.resolve()
    })

    const badge = findByAttr(container, 'data-testid', 'connectivity-badge-acc_grok')
    expect(badge).toBeDefined()
    expect(badge!.textContent).toBe('142 ms')
    expect(badge!.attributes['title']).toBe('Reachable · 142 ms · HTTP 4xx · via proxy · api2.cursor.sh')
  })

  it('keeps the Today platform brand name in the filter dropdown across locales', async () => {
    usePrefsStore.setState({ locale: 'zh' })
    useBotStore.setState({ bots: [makeBot('today-1', { name: 'Today Assistant', platformId: 'today' })] })
    await renderSection()

    await fire(findByAttr(container, 'title', translate('zh', 'All platforms ({count})', { count: 1 }))!, 'click')
    expect(findItem(container, 'Today (1)')).toBeDefined()
    expect(findItem(container, `${translate('zh', 'Today')} (1)`)).toBeUndefined()
  })
})
