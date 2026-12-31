import { act, createContext, createElement, Fragment, useContext, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MuseProxyTestResult, MuseProxyView, MuseSchedule } from '@shared/ipc'
import type { PlatformConnectivityResult } from '@shared/platformConnectivity'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, PlatformAdapter } from '@adapters/types'
import {
  allNodes,
  changeInput,
  clickNode,
  deferred,
  fireEvent,
  findButton,
  findByAriaLabel,
  findInputByPlaceholder,
  keyDown,
  type TestNode
} from '@/components/info/fakeDom'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { BotAccount } from '@/types'
import { ApprovalsSection } from './ApprovalsSection'
import { ConnectorsSection } from './ConnectorsSection'
import { GoalsSection } from './GoalsSection'
import { clearIdeaCardsCache, IdeaCardsSection } from './IdeaCardsSection'
import { MemorySection } from './MemorySection'
import { ProxySection, validateProxyDraft } from './ProxySection'
import { SchedulesSection } from './SchedulesSection'
import { SESSIONS_HEIGHT_MAX, SESSIONS_HEIGHT_MIN, SessionsSection } from './SessionsSection'
import { SkillsSection } from './SkillsSection'

const MenuContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {}
})

vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(MenuContext.Provider, { value: { open, onOpenChange } }, children),
  Trigger: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => {
    const ctx = useContext(MenuContext)
    return createElement('button', {
      type: 'button',
      ...props,
      'aria-expanded': ctx.open,
      onClick: () => ctx.onOpenChange(!ctx.open)
    }, children)
  },
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(MenuContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Content: ({ children, sideOffset: _so, side: _s, align: _a, collisionPadding: _cp, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', props, children),
  Item: ({ children, onSelect, disabled, ...props }: Record<string, unknown> & { children?: ReactNode; onSelect?: (event: Event) => void; disabled?: boolean }) => {
    const ctx = useContext(MenuContext)
    return createElement('button', {
      type: 'button',
      ...props,
      onClick: () => {
        if (disabled) return
        const event = new Event('select', { cancelable: true })
        onSelect?.(event)
        if (!event.defaultPrevented) ctx.onOpenChange(false)
      }
    }, children)
  },
  Label: (props: Record<string, unknown>) => createElement('div', props),
  Separator: (props: Record<string, unknown>) => createElement('hr', props)
}))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    key: string
    keyCode: number
    isComposing: boolean
    button: number
    pointerId: number
    clientY: number
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null

    constructor(type: string, init: { bubbles?: boolean; key?: string; keyCode?: number; isComposing?: boolean; button?: number; pointerId?: number; clientY?: number } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ""
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
      this.button = init.button ?? 0
      this.pointerId = init.pointerId ?? 0
      this.clientY = init.clientY ?? 0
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void; removeProperty: (name: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        },
        removeProperty(this: Record<string, unknown>, name: string) {
          delete this[name]
          const camel = name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          delete this[camel]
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

function makeAccount(id: string, status: BotAccount['status'] = 'online'): BotAccount {
  return { id, platformId: 'meta-muse', status, handle: `@${id}`, displayName: id }
}

function makeSchedule(id: string, title: string): MuseSchedule {
  return {
    id,
    title,
    enabled: true,
    cadenceLabel: 'Daily',
    nextRunAtUtc: null,
    timezone: null
  } as MuseSchedule
}

describe('Muse info sections account isolation and status-flip dedup', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalAccounts = useBotStore.getState().accounts
  const originalBots = useBotStore.getState().bots
  const originalSelectedBotId = useBotStore.getState().selectedBotId
  let container: TestNode
  let root: Root

  beforeEach(() => {
    clearIdeaCardsCache()
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      accounts: { acc_a: makeAccount('acc_a'), acc_b: makeAccount('acc_b') },
      bots: [],
      selectedBotId: null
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
    useBotStore.setState({
      accounts: originalAccounts,
      bots: originalBots,
      selectedBotId: originalSelectedBotId
    })
  })

  it('GoalsSection drops late responses and clears drafts on account switch, dedups status flips, and blocks Enter double-submit', async () => {
    const slowA = deferred<unknown>()
    const rpc = vi.fn(async (req: { accountId: string; method: string; params: Record<string, unknown> }) => {
      if (req.method === 'goals.list') {
        if (req.accountId === 'acc_a') return slowA.promise
        return { goals: [{ id: 'g_b', title: 'Account B goal' }] }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(GoalsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    expect(rpc).toHaveBeenCalledTimes(1)

    // Status flips among online states must not spam goals.list.
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'busy') } }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'attention') } }))
    })
    expect(rpc).toHaveBeenCalledTimes(1)

    // Type an unsubmitted draft into account A's goal prompt.
    const promptInputA = findInputByPlaceholder(container, 'Add a long-term goal…')!
    expect(promptInputA).toBeDefined()
    await changeInput(promptInputA, 'Unsubmitted goal for A')
    expect(promptInputA.value).toBe('Unsubmitted goal for A')

    // Switch to account B before A's slow RPC settles.
    await act(async () => {
      root.render(createElement(GoalsSection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Account B goal')
    const promptInputB = findInputByPlaceholder(container, 'Add a long-term goal…')!
    expect(promptInputB.value).toBe('')

    // Account A's stale response must not overwrite B's goals.
    await act(async () => {
      slowA.resolve({ goals: [{ id: 'g_a', title: 'Stale account A goal' }] })
      await slowA.promise
    })
    expect(container.textContent).not.toContain('Stale account A goal')
    expect(container.textContent).toContain('Account B goal')

    // Reconnecting from offline -> online should fetch again.
    const listCallsBeforeReconnect = rpc.mock.calls.filter(([req]) => req.method === 'goals.list' && req.accountId === 'acc_b').length
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_b: makeAccount('acc_b', 'offline') } }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_b: makeAccount('acc_b', 'online') } }))
    })
    expect(rpc.mock.calls.filter(([req]) => req.method === 'goals.list' && req.accountId === 'acc_b').length).toBe(listCallsBeforeReconnect + 1)

    // Pressing Enter twice quickly while busy must only submit one goal_prompt.
    const pendingSubmit = deferred<unknown>()
    rpc.mockImplementation(async (req) => {
      if (req.method === 'goal_prompt') return pendingSubmit.promise
      return { goals: [] }
    })
    await changeInput(promptInputB, 'New goal')
    await keyDown(promptInputB, 'Enter')
    expect(findButton(container, 'Add')!.disabled).toBe(true)
    await keyDown(promptInputB, 'Enter')
    expect(rpc.mock.calls.filter(([req]) => req.method === 'goal_prompt')).toHaveLength(1)
    await act(async () => {
      pendingSubmit.resolve({})
      await pendingSubmit.promise
    })
  })

  it('SchedulesSection clears schedules/history on account switch, drops stale lists, and dedups online status flips', async () => {
    const slowA = deferred<MuseSchedule[]>()
    const listSchedules = vi.fn(async (accountId: string) => {
      if (accountId === 'acc_a') return slowA.promise
      return [makeSchedule('sched_b', 'B daily digest')]
    })
    const listScheduleRuns = vi.fn(async () => [])
    Object.assign(window, { electron: { muse: { listSchedules, listScheduleRuns } } })

    await act(async () => {
      root.render(createElement(SchedulesSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'busy') } }))
    })
    expect(listSchedules).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.render(createElement(SchedulesSection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('B daily digest')

    await act(async () => {
      slowA.resolve([makeSchedule('sched_a', 'Stale A schedule')])
      await slowA.promise
    })
    expect(container.textContent).not.toContain('Stale A schedule')
    expect(container.textContent).toContain('B daily digest')
  })

  it('SkillsSection dedups online -> busy -> attention flips and resets skills on account switch', async () => {
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'skills.list') {
        return { skills: [{ id: `skill_${req.accountId}`, name: `Skill ${req.accountId}` }] }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(SkillsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Skill acc_a')
    expect(rpc).toHaveBeenCalledTimes(1)

    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'busy') } }))
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'attention') } }))
    })
    expect(rpc).toHaveBeenCalledTimes(1)

    await act(async () => {
      root.render(createElement(SkillsSection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Skill acc_b')
    expect(container.textContent).not.toContain('Skill acc_a')
  })

  it('SessionsSection refreshes once per pin or unpin and shows the returned order', async () => {
    const newer = { id: 'newer', title: 'Newer', updatedAtMs: 2000, archived: false, pinned: false }
    const older = { ...newer, id: 'older', title: 'Older', updatedAtMs: 1000 }
    const listSessions = vi.fn().mockResolvedValue([newer, older])
      .mockResolvedValueOnce([newer, older])
      .mockResolvedValueOnce([{ ...older, pinned: true }, newer])
    const mutateSession = vi.fn().mockResolvedValue({ success: true })
    Object.assign(window, { electron: { muse: { listSessions, mutateSession } } })
    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
    })

    const rows = () => allNodes(container).filter((node) => node.nodeName === 'LI')
    await clickNode(findByAriaLabel(rows()[1]!, 'More actions for Older')!)
    await clickNode(findButton(rows()[1]!, 'Pin')!)
    expect(mutateSession).toHaveBeenLastCalledWith('acc_a', { op: 'pin', sessionId: 'older' })
    expect(listSessions).toHaveBeenCalledTimes(2)
    expect(rows()[0]?.textContent).toContain('Older')
    await clickNode(findByAriaLabel(rows()[0]!, 'More actions for Older')!)
    await clickNode(findButton(rows()[0]!, 'Unpin')!)
    expect(mutateSession).toHaveBeenLastCalledWith('acc_a', { op: 'unpin', sessionId: 'older' })
    expect(listSessions).toHaveBeenCalledTimes(3)
    expect(rows()[0]?.textContent).toContain('Newer')
    await clickNode(findByAriaLabel(rows()[1]!, 'More actions for Older')!)
    expect(findButton(rows()[1]!, 'Pin')).toBeDefined()
  })

  it('does not let a stale listSessions response overwrite a newer sessions event', async () => {
    let emitEvent: ((event: { type: string; accountId: string; sessions: Array<{ id: string; title: string; updatedAtMs: number; archived: boolean; pinned: boolean; createdAtMs: number | null; preview: string | null }> }) => void) | undefined
    let resolveStale!: (value: Array<{ id: string; title: string; updatedAtMs: number; archived: boolean; pinned: boolean; createdAtMs: number | null; preview: string | null }>) => void
    const stalePromise = new Promise<Array<{ id: string; title: string; updatedAtMs: number; archived: boolean; pinned: boolean; createdAtMs: number | null; preview: string | null }>>((resolve) => {
      resolveStale = resolve
    })
    const listSessions = vi.fn().mockReturnValueOnce(stalePromise)
    const onEvent = vi.fn((listener: typeof emitEvent) => {
      emitEvent = listener
      return () => { emitEvent = undefined }
    })
    Object.assign(window, { electron: { muse: { listSessions, onEvent } } })
    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
    })
    expect(listSessions).toHaveBeenCalledTimes(1)
    await act(async () => {
      emitEvent?.({
        type: 'sessions',
        accountId: 'acc_a',
        sessions: [{ id: 's1', title: 'Weather', updatedAtMs: 2000, archived: false, pinned: false, createdAtMs: 1000, preview: null }]
      })
    })
    expect(container.textContent).toContain('Weather')
    await act(async () => {
      resolveStale([{ id: 's1', title: 'Untitled session', updatedAtMs: 1000, archived: false, pinned: false, createdAtMs: 1000, preview: null }])
      await stalePromise
    })
    expect(container.textContent).toContain('Weather')
    expect(container.textContent).not.toContain('Untitled session')
  })

  it('opens a Muse chat from its title and keeps session actions in the collapsed menu', async () => {
    const listSessions = async () => [
      { id: 's1', title: 'Daily notes', pinned: true, archived: false, updatedAtMs: null, preview: 'Private preview' },
      { id: 's2', title: 'Past notes', pinned: false, archived: true, updatedAtMs: null }
    ]
    Object.assign(window, { electron: { muse: { listSessions } } })
    const originalSwitchSession = useBotStore.getState().switchMuseSession
    const switchSession = vi.fn(async () => {})
    try {
      useBotStore.setState({
        switchMuseSession: switchSession,
        selectedBotId: 'muse',
        bots: [{
          id: 'muse', name: 'Muse', platformId: 'meta-muse', activeAccountId: 'acc_a', accountIds: ['acc_a'],
          emoji: '', description: '', groupId: '', memory: [], notes: '', createdAt: 0, unread: 0
        }]
      })
      await act(async () => { root.render(createElement(SessionsSection, { accountId: 'acc_a' })) })
      const row = allNodes(container).find((node) => node.nodeName === 'LI')!
      expect(row.textContent).toBe('Daily notes')
      expect(allNodes(row).filter((node) => node.nodeName === 'BUTTON')).toHaveLength(2)
      expect(findByAriaLabel(row, 'More actions for Daily notes')?.attributes['aria-expanded']).toBe('false')
      expect(container.textContent).not.toContain('Past notes')
      await clickNode(findButton(row, 'Daily notes')!)
      expect(switchSession).toHaveBeenCalledWith('muse', 's1')
      await clickNode(findByAriaLabel(container, 'Archived')!)
      expect(findButton(container, 'Past notes')).toBeDefined()
    } finally {
      useBotStore.setState({ switchMuseSession: originalSwitchSession })
    }
  })

  it('SessionsSection dedups status flips and clears chat search hits when switching accounts', async () => {
    const listSessions = vi.fn(async (accountId: string) => [
      { id: `s_${accountId}`, title: `Session ${accountId}`, updatedAtMs: 1000, archived: false, pinned: false }
    ])
    const rpc = vi.fn(async () => ({ results: [{ id: 'm1', text: 'Private A chat snippet' }] }))
    Object.assign(window, { electron: { muse: { listSessions, rpc } } })

    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    expect(listSessions).toHaveBeenCalledTimes(1)
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'attention') } }))
    })
    expect(listSessions).toHaveBeenCalledTimes(1)

    await clickNode(findByAriaLabel(container, 'Search for chat content')!)
    await changeInput(findInputByPlaceholder(container, 'Search for chat content…')!, 'private')
    await clickNode(findButton(container, 'Search')!)
    expect(container.textContent).toContain('Private A chat snippet')

    const input = findInputByPlaceholder(container, 'Search for chat content…')!
    await keyDown(input, 'Escape', { isComposing: true })
    expect(findInputByPlaceholder(container, 'Search for chat content…')).toBe(input)
    await keyDown(input, 'Escape')
    expect(findInputByPlaceholder(container, 'Search for chat content…')).toBeUndefined()
    expect(container.textContent).not.toContain('Private A chat snippet')
    await clickNode(findByAriaLabel(container, 'Search for chat content')!)
    expect(findInputByPlaceholder(container, 'Search for chat content…')!.value).toBe('private')
    expect(container.textContent).toContain('Private A chat snippet')

    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Private A chat snippet')
    await clickNode(findByAriaLabel(container, 'Search for chat content')!)
    expect(findInputByPlaceholder(container, 'Search for chat content…')!.value).toBe('')
  })

  it('SessionsSection constrains side chat list and search results to internal scroll areas', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `s_${i}`,
      title: `Session ${i}`,
      updatedAtMs: 2000 - i,
      archived: false,
      pinned: i < 8
    }))
    const listSessions = vi.fn(async () => many)
    const rpc = vi.fn(async () => ({
      results: Array.from({ length: 10 }, (_, i) => ({ id: `h_${i}`, sessionId: `s_${i}`, text: `Hit ${i}` }))
    }))
    Object.assign(window, { electron: { muse: { listSessions, rpc } } })

    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })

    const section = allNodes(container).find((node) => node.nodeName === 'SECTION')!
    const classOf = (node?: TestNode) => node?.attributes.class ?? ''
    const lists = () => allNodes(container).filter((node) => node.nodeName === 'UL')
    expect(section.attributes['data-section-constrain']).toBe('true')
    expect(classOf(section)).toContain('min-h-[196px]')
    expect(classOf(lists()[0])).toContain('overflow-y-auto')
    expect(classOf(lists()[0])).toContain('overscroll-contain')
    expect(classOf(lists()[0])).toContain('min-h-0')

    await clickNode(findByAriaLabel(container, 'Search for chat content')!)
    expect(classOf(section)).toContain('min-h-[240px]')
    await changeInput(findInputByPlaceholder(container, 'Search for chat content…')!, 'hit')
    await clickNode(findButton(container, 'Search')!)

    expect(classOf(section)).toContain('min-h-[296px]')
    expect(lists()).toHaveLength(2)
    expect(classOf(lists()[0])).toContain('overflow-y-auto')
    expect(classOf(lists()[0])).toContain('overscroll-contain')
    expect(classOf(lists()[0]?.parentNode ?? undefined)).toContain('max-h-40')
    expect(classOf(lists()[1])).toContain('overflow-y-auto')
    expect(classOf(lists()[1])).toContain('overscroll-contain')

    // Collapsing the section drops the expanded minimum height floor and keeps shrink-0 so the header never overlaps siblings.
    await clickNode(allNodes(section).find((node) => node.nodeName === 'BUTTON' && node.attributes['aria-expanded'] !== undefined)!)
    expect(classOf(section)).not.toContain('min-h-[296px]')
    expect(classOf(section)).not.toContain('min-h-[196px]')
    expect(classOf(section)).toContain('shrink-0')
    expect(classOf(section)).not.toContain('-mb-1')
    // Restore default expanded state so later tests in this file are unaffected.
    localStorage.removeItem('bothub.info.sections')
  })

  it('SessionsSection keeps shrink-0 when expanded with fewer than 4 items so short lists cannot collapse onto sibling headers', async () => {
    const listSessions = vi.fn(async () => [
      { id: 's_0', title: 'Only one', updatedAtMs: 2000, archived: false, pinned: false }
    ])
    Object.assign(window, { electron: { muse: { listSessions } } })

    await act(async () => {
      root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })

    const section = allNodes(container).find((node) => node.nodeName === 'SECTION')!
    const classOf = (node?: TestNode) => node?.attributes.class ?? ''
    expect(classOf(section)).toContain('shrink-0')
    expect(classOf(section)).toContain('-mb-1')
  })

  it('SessionsSection lets users drag, clamp, keyboard-adjust, persist, and reset the card height', async () => {
    localStorage.removeItem('bothub.muse.sessionsHeight')
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `s_${i}`,
      title: `Session ${i}`,
      updatedAtMs: 2000 - i,
      archived: false,
      pinned: i < 8
    }))
    const listSessions = vi.fn(async (accountId: string) => (accountId === 'acc_empty' ? [] : many))
    const rpc = vi.fn(async () => ({
      results: Array.from({ length: 10 }, (_, i) => ({ id: `h_${i}`, sessionId: `s_${i}`, text: `Hit ${i}` }))
    }))
    Object.assign(window, { electron: { muse: { listSessions, rpc } } })

    const pointer = async (node: TestNode, type: string, clientY: number) => {
      const EventCtor = globalThis.Event as unknown as new (t: string, init?: Record<string, unknown>) => unknown
      await act(async () => {
        node.dispatchEvent(new EventCtor(type, { bubbles: true, button: 0, pointerId: 1, clientY }))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }

    try {
      await act(async () => {
        root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
        await Promise.resolve()
      })

      const section = () => allNodes(container).find((node) => node.nodeName === 'SECTION')!
      const grip = () => allNodes(container).find((node) => node.attributes['role'] === 'separator')!
      const card = () => grip().parentNode!.childNodes[0] as TestNode & {
        style: Record<string, unknown>
        getBoundingClientRect: () => DOMRect
      }
      const classOf = (node?: TestNode) => node?.attributes.class ?? ''

      expect(grip().attributes['aria-orientation']).toBe('horizontal')
      expect(grip().attributes['aria-valuemin']).toBe(String(SESSIONS_HEIGHT_MIN))
      expect(grip().attributes['aria-valuemax']).toBe(String(SESSIONS_HEIGHT_MAX))
      expect(classOf(section())).toContain('min-h-[196px]')
      expect(classOf(section())).not.toContain('shrink-0')

      // Simple click or sub-threshold movement (< 4px) must not lock auto height.
      await pointer(grip(), 'pointerdown', 100)
      await pointer(grip(), 'pointermove', 102)
      await pointer(grip(), 'pointerup', 103)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBeNull()
      expect(grip().attributes['aria-valuenow']).toBeUndefined()
      expect(classOf(section())).not.toContain('shrink-0')
      expect(classOf(section())).toContain('min-h-[196px]')

      // Pointerdown on a short auto card (< min) must not jump height before moving past threshold.
      const originalRect = card().getBoundingClientRect
      card().getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 280, height: 60, toJSON: () => ({}) })
      await pointer(grip(), 'pointerdown', 100)
      expect(card().style.height).toBeUndefined()
      await pointer(grip(), 'pointermove', 102)
      expect(card().style.height).toBeUndefined()
      await pointer(grip(), 'pointerup', 102)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBeNull()
      card().getBoundingClientRect = originalRect

      // Drag down by 300px from fallback min height -> clamped and persisted.
      await pointer(grip(), 'pointerdown', 100)
      await pointer(grip(), 'pointermove', 400)
      await pointer(grip(), 'pointerup', 400)
      const dragged = SESSIONS_HEIGHT_MIN + 300
      expect(card().style.height).toBe(`${dragged}px`)
      expect(grip().attributes['aria-valuenow']).toBe(String(dragged))
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(dragged))
      expect(classOf(section())).toContain('shrink-0')
      expect(classOf(section())).not.toContain('min-h-[196px]')

      // Keyboard adjustment updates persisted height and respects bounds.
      await keyDown(grip(), 'ArrowDown')
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(dragged + 24))
      await keyDown(grip(), 'ArrowUp')
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(dragged))

      // Dragging past max clamps to SESSIONS_HEIGHT_MAX.
      await pointer(grip(), 'pointerdown', 100)
      await pointer(grip(), 'pointerup', 2000)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(SESSIONS_HEIGHT_MAX))

      // Dragging above min clamps to SESSIONS_HEIGHT_MIN.
      await pointer(grip(), 'pointerdown', 500)
      await pointer(grip(), 'pointerup', -1000)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(SESSIONS_HEIGHT_MIN))

      // Opening search hits raises the effective height floor without overwriting the saved 120px.
      await clickNode(findByAriaLabel(container, 'Search for chat content')!)
      await changeInput(findInputByPlaceholder(container, 'Search for chat content…')!, 'hit')
      await clickNode(findButton(container, 'Search')!)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(SESSIONS_HEIGHT_MIN))
      expect(Number(grip().attributes['aria-valuemin'])).toBe(224)
      expect(card().style.height).toBe('224px')
      expect(classOf(allNodes(container).filter((node) => node.nodeName === 'UL')[1])).toContain('min-h-[80px]')

      // Clicking the grip while searching must not overwrite the saved 120px with 224px.
      await pointer(grip(), 'pointerdown', 200)
      await pointer(grip(), 'pointerup', 202)
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(SESSIONS_HEIGHT_MIN))

      // Closing search returns the card to the saved 120px.
      await clickNode(findByAriaLabel(container, 'Search for chat content')!)
      expect(card().style.height).toBe(`${SESSIONS_HEIGHT_MIN}px`)

      // Empty account hides the grip without losing the saved height.
      await act(async () => {
        root.render(createElement(SessionsSection, { accountId: 'acc_empty' }))
        await Promise.resolve()
      })
      expect(allNodes(container).find((node) => node.attributes['role'] === 'separator')).toBeUndefined()
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBe(String(SESSIONS_HEIGHT_MIN))

      // Returning to populated account restores saved height; double-click resets to auto.
      await act(async () => {
        root.render(createElement(SessionsSection, { accountId: 'acc_a' }))
        await Promise.resolve()
      })
      expect(grip().attributes['aria-valuenow']).toBe(String(SESSIONS_HEIGHT_MIN))
      await fireEvent(grip(), 'dblclick', { bubbles: true })
      expect(localStorage.getItem('bothub.muse.sessionsHeight')).toBeNull()
      expect(grip().attributes['aria-valuenow']).toBeUndefined()
      expect(classOf(section())).toContain('min-h-[196px]')
    } finally {
      localStorage.removeItem('bothub.muse.sessionsHeight')
      localStorage.removeItem('bothub.info.sections')
    }
  })

  it('ProxySection clears previous account credentials on switch, ignores stale reads, validates port, and localizes test errors', async () => {
    const slowA = deferred<MuseProxyView>()
    const getProxy = vi.fn(async (accountId: string): Promise<MuseProxyView> => {
      if (accountId === 'acc_a') return slowA.promise
      return { mode: 'direct', hasPassword: false } as MuseProxyView
    })
    const testProxy = vi.fn(async (): Promise<MuseProxyTestResult> => ({
      ok: false,
      error: 'Connection refused',
      checkedAt: Date.now()
    }))
    const setProxy = vi.fn(async (): Promise<MuseProxyView> => ({ mode: 'http', hasPassword: false }) as MuseProxyView)
    Object.assign(window, { electron: { muse: { getProxy, testProxy, setProxy } } })

    await act(async () => {
      root.render(createElement(ProxySection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    await act(async () => {
      slowA.resolve({ mode: 'socks5', host: '10.0.0.1', port: 1080, username: 'alice', hasPassword: true } as MuseProxyView)
      await slowA.promise
    })

    const inputs = () => allNodes(container).filter((n) => n.nodeName === 'INPUT' && n.type !== 'button')
    const hostInput = () => inputs().find((n) => n.attributes['placeholder']?.includes('paste'))!
    const passwordInput = () => inputs().find((n) => n.type === 'password')!

    await changeInput(hostInput(), '10.0.0.2')
    await changeInput(passwordInput(), 'secret-a-password')
    expect(passwordInput().value).toBe('secret-a-password')

    // Failed test result in English must not carry the hardcoded Chinese prefix "不可用：".
    await clickNode(findButton(container, 'Test delay')!)
    expect(container.textContent).toContain('Connection refused')
    expect(container.textContent).not.toContain('不可用')

    // Out-of-range port must be rejected locally without calling setProxy.
    const portInput = () => {
      const all = inputs()
      return all[all.findIndex((n) => n === hostInput()) + 1]!
    }
    await changeInput(portInput(), '70000')
    await clickNode(findButton(container, 'Save proxy')!)
    expect(setProxy).not.toHaveBeenCalled()

    // Switching accounts must immediately clear A's host, username, and password draft.
    const pendingB = deferred<MuseProxyView>()
    getProxy.mockImplementation(async (accountId: string) => {
      if (accountId === 'acc_b') return pendingB.promise
      return { mode: 'direct', hasPassword: false } as MuseProxyView
    })
    await act(async () => {
      root.render(createElement(ProxySection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(inputs().find((n) => n.type === 'password')?.value ?? '').toBe('')
    expect(container.textContent).not.toContain('10.0.0.2')

    await act(async () => {
      pendingB.resolve({ mode: 'direct', hasPassword: false } as MuseProxyView)
      await pendingB.promise
    })
    expect(findByAriaLabel(container, 'Refresh')).toBeDefined()
  })

  it('ProxySection does not wedge Save/Test buttons when Refresh is clicked during an in-flight save or test', async () => {
    const getProxy = vi.fn(async (): Promise<MuseProxyView> => ({ mode: 'http', host: '127.0.0.1', port: 7890, hasPassword: false }))
    const pendingSave = deferred<MuseProxyView>()
    const pendingTest = deferred<MuseProxyTestResult>()
    const setProxy = vi.fn(() => pendingSave.promise)
    const testProxy = vi.fn(() => pendingTest.promise)
    Object.assign(window, { electron: { muse: { getProxy, setProxy, testProxy } } })

    await act(async () => {
      root.render(createElement(ProxySection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })

    const refreshBtn = () => findByAriaLabel(container, 'Refresh')!
    const saveBtn = () => findButton(container, 'Save proxy')!
    const testBtn = () => allNodes(container).find((n) => n.nodeName === 'BUTTON' && (n.textContent.includes('Test delay') || n.textContent.includes('Testing…')))!

    // Start an in-flight save, then click Refresh before it settles.
    await act(async () => { saveBtn().click() })
    expect(saveBtn().disabled).toBe(true)
    await act(async () => { refreshBtn().click() })
    await act(async () => {
      pendingSave.resolve({ mode: 'http', host: '127.0.0.1', port: 7890, hasPassword: false })
      await pendingSave.promise
    })
    expect(saveBtn().disabled).toBe(false)
    expect(testBtn().disabled).toBe(false)

    // Start an in-flight latency test, then click Refresh before it settles.
    await act(async () => { testBtn().click() })
    expect(testBtn().disabled).toBe(true)
    expect(refreshBtn().disabled).toBe(true)
    await act(async () => { refreshBtn().click() })
    await act(async () => {
      pendingTest.resolve({ ok: true, latencyMs: 12, checkedAt: Date.now() })
      await pendingTest.promise
    })
    expect(testBtn().disabled).toBe(false)
    expect(saveBtn().disabled).toBe(false)
  })

  it('ProxySection runs an on-demand platform connectivity probe and renders localized RTT and failure reasons', async () => {
    const getProxy = vi.fn(async (): Promise<MuseProxyView> => ({ mode: 'direct', hasPassword: false }))
    const firstProbe = deferred<PlatformConnectivityResult>()
    const testPlatformConnectivity = vi.fn(() => firstProbe.promise)
    Object.assign(window, { electron: { muse: { getProxy, testPlatformConnectivity } } })

    await act(async () => {
      root.render(createElement(ProxySection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })

    const probeBtn = () =>
      allNodes(container).find(
        (n) => n.nodeName === 'BUTTON' && (n.textContent.includes('Test connectivity') || n.textContent.includes('Testing…') || n.textContent.includes('接続をテスト'))
      )!

    await act(async () => { probeBtn().click() })
    expect(testPlatformConnectivity).toHaveBeenCalledWith('acc_a', 'meta-muse')
    expect(probeBtn().disabled).toBe(true)
    expect(probeBtn().textContent).toContain('Testing…')

    await act(async () => {
      firstProbe.resolve({
        ok: true,
        platformId: 'meta-muse',
        targetHost: 'muse.ai',
        egress: 'proxy',
        rttMs: 128,
        statusCode: 200,
        statusClass: '2xx',
        checkedAt: 1
      })
      await firstProbe.promise
    })
    expect(container.textContent).toContain('Reachable · 128 ms · HTTP 2xx · via proxy · muse.ai')
    expect(probeBtn().disabled).toBe(false)

    // A structured failure reason is localized in the active locale (never shown as a raw enum key).
    await act(async () => { usePrefsStore.setState({ locale: 'ja' }) })
    const secondProbe = deferred<PlatformConnectivityResult>()
    testPlatformConnectivity.mockImplementationOnce(() => secondProbe.promise)
    await act(async () => { probeBtn().click() })
    await act(async () => {
      secondProbe.resolve({
        ok: false,
        platformId: 'meta-muse',
        targetHost: 'muse.ai',
        egress: 'proxy',
        reason: 'proxy_config',
        checkedAt: 2
      })
      await secondProbe.promise
    })
    expect(container.textContent).toContain('保存済みプロキシを読み取れません。直接接続はブロックされました')
    expect(container.textContent).not.toContain('proxy_config')
  })

  it('ProxySection rejects an unparsed proxy URL with an out-of-range port left in Host instead of falling back to port 80', async () => {
    expect(validateProxyDraft({ mode: 'http', host: 'http://127.0.0.1:70000' })).toMatch(/1–65535/)
    expect(validateProxyDraft({ mode: 'socks5', host: '127.0.0.1:70000' })).toMatch(/1–65535/)

    const getProxy = vi.fn(async (): Promise<MuseProxyView> => ({ mode: 'http', host: '127.0.0.1', port: 7890, hasPassword: false }))
    const setProxy = vi.fn(async (): Promise<MuseProxyView> => ({ mode: 'http', hasPassword: false }))
    Object.assign(window, { electron: { muse: { getProxy, setProxy } } })

    await act(async () => {
      root.render(createElement(ProxySection, { accountId: 'acc_a' }))
      await Promise.resolve()
    })
    const hostInput = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.attributes['placeholder']?.includes('paste'))!
    await changeInput(hostInput, 'http://127.0.0.1:70000')
    await clickNode(findButton(container, 'Save proxy')!)

    expect(setProxy).not.toHaveBeenCalled()
    expect(container.textContent).toContain('1–65535')
  })

  it('GoalsSection and SessionsSection ignore Enter while composing CJK text in an IME', async () => {
    const listSessions = vi.fn(async () => [])
    const rpc = vi.fn(async (_req: { accountId: string; method: string; params?: Record<string, unknown> }) => ({ goals: [], results: [] }))
    Object.assign(window, { electron: { muse: { rpc, listSessions } } })

    await act(async () => {
      root.render(
        createElement('div', null,
          createElement(GoalsSection, { accountId: 'acc_a' }),
          createElement(SessionsSection, { accountId: 'acc_a' })
        )
      )
      await Promise.resolve()
    })

    const goalInput = findInputByPlaceholder(container, 'Add a long-term goal…')!
    await clickNode(findByAriaLabel(container, 'Search for chat content')!)
    const searchInput = findInputByPlaceholder(container, 'Search for chat content…')!

    await changeInput(goalInput, '目標')
    await fireEvent(goalInput, 'compositionstart')
    await keyDown(goalInput, 'Enter', { isComposing: true })
    await keyDown(goalInput, 'Enter', { keyCode: 229 })
    expect(rpc.mock.calls.filter(([req]) => req.method === 'goal_prompt')).toHaveLength(0)
    await fireEvent(goalInput, 'compositionend')
    await keyDown(goalInput, 'Enter')
    expect(rpc.mock.calls.filter(([req]) => req.method === 'goal_prompt')).toHaveLength(1)

    await changeInput(searchInput, '検索')
    await keyDown(searchInput, 'Enter', { isComposing: true })
    await fireEvent(searchInput, 'compositionstart')
    await keyDown(searchInput, 'Enter', { keyCode: 229 })
    expect(rpc.mock.calls.filter(([req]) => req.method === 'chat.search')).toHaveLength(0)
  })

  it('ApprovalsSection fetches pending Sentinel approvals for error and connecting accounts, skipping only offline', async () => {
    const listApprovals = vi.fn(async (): Promise<MuseApproval[]> => [{
      id: 'appr_sentinel_1',
      approvalType: 'network',
      status: 'pending',
      title: 'Allow Terminal command?',
      decisionOptions: ['allow_once', 'deny'],
      raw: {}
    }])
    const getSpy = vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      listApprovals,
      subscribe: () => () => {}
    } as unknown as PlatformAdapter)

    try {
      await act(async () => {
        useBotStore.setState({ accounts: { acc_err: makeAccount('acc_err', 'error') } })
        root.render(createElement(ApprovalsSection, { accountId: 'acc_err' }))
        await Promise.resolve()
      })
      expect(listApprovals).toHaveBeenCalledWith('acc_err')
      expect(container.textContent).toContain('Allow Terminal command?')

      listApprovals.mockClear()
      await act(async () => {
        useBotStore.setState({ accounts: { acc_off: makeAccount('acc_off', 'offline') } })
        root.render(createElement(ApprovalsSection, { accountId: 'acc_off' }))
        await Promise.resolve()
      })
      expect(listApprovals).not.toHaveBeenCalled()
    } finally {
      getSpy.mockRestore()
    }
  })

  it('IdeaCardsSection shows loading, unavailable, and error states', async () => {
    const pending = deferred<unknown>()
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'api.idea-cards.list') return pending.promise
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Loading advice…')

    await act(async () => {
      pending.resolve({ cards: [{ id: 'c1', title: 'Plan my week', subtitle: 'Organize tasks' }] })
      await pending.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Plan my week')
    expect(container.textContent).toContain('Organize tasks')
    expect(container.textContent).not.toContain('Loading advice…')

    // Incompatible API errors render the unavailable copy instead of “No advice yet”.
    clearIdeaCardsCache()
    rpc.mockImplementation(async () => { throw new Error('unknown_method') })
    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_b' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Advice isn’t available here.')
    expect(container.textContent).not.toContain('No advice yet')

    // Non-incompatible errors surface the message and hide empty-state copy.
    clearIdeaCardsCache()
    rpc.mockImplementation(async () => { throw new Error('network exploded') })
    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('network exploded')
    expect(container.textContent).not.toContain('No advice yet')
  })

  it('IdeaCardsSection reports unavailable without the Muse bridge', async () => {
    Object.assign(window, { electron: {} })
    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Advice isn’t available here.')
    expect(container.textContent).not.toContain('No advice yet')
  })

  it('IdeaCardsSection dedups status flips, caches per account across remounts, and refreshes manually or on reconnect', async () => {
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'api.idea-cards.list') {
        return { cards: [{ id: `card_${req.accountId}`, title: `Card ${req.accountId}` }] }
      }
      return {}
    })
    const listCalls = () => rpc.mock.calls.filter(([req]) => req.method === 'api.idea-cards.list').length
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Card acc_a')
    expect(listCalls()).toBe(1)

    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'busy') } }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'attention') } }))
    })
    expect(listCalls()).toBe(1)

    // Remount within TTL reuses the per-account cache.
    await act(async () => { root.render(null) })
    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Card acc_a')
    expect(listCalls()).toBe(1)

    // Manual refresh bypasses the cache.
    await clickNode(findByAriaLabel(container, 'Refresh')!)
    expect(listCalls()).toBe(2)

    // Reconnecting after offline refreshes immediately.
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'offline') } }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({ accounts: { ...s.accounts, acc_a: makeAccount('acc_a', 'online') } }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(listCalls()).toBe(3)
  })

  it('IdeaCardsSection drops late list responses and clears previous cards on account switch', async () => {
    const slowA = deferred<unknown>()
    const rpc = vi.fn(async (req: { accountId: string; method: string }) => {
      if (req.method === 'api.idea-cards.list') {
        if (req.accountId === 'acc_a') return slowA.promise
        return { cards: [{ id: 'b1', title: 'Account B card' }] }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Loading advice…')

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_b' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Account B card')
    expect(container.textContent).not.toContain('Loading advice…')

    await act(async () => {
      slowA.resolve({ cards: [{ id: 'a1', title: 'Stale account A card' }] })
      await slowA.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).not.toContain('Stale account A card')
    expect(container.textContent).toContain('Account B card')
  })

  it('IdeaCardsSection does not leak an in-flight execution or feedback across accounts', async () => {
    const pendingExecA = deferred<unknown>()
    const rpc = vi.fn(async (req: { accountId: string; method: string; params: Record<string, unknown> }) => {
      if (req.method === 'api.idea-cards.list') {
        return { cards: [{ id: `card_${req.accountId}`, title: `Card ${req.accountId}` }] }
      }
      if (req.method === 'api.idea-cards.execute') {
        if (req.accountId === 'acc_a') return pendingExecA.promise
        return { success: true }
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Card acc_a')
    await clickNode(findButton(container, 'Run')!)
    const executions = () => rpc.mock.calls.filter(([req]) => req.method === 'api.idea-cards.execute')
    expect(executions()).toHaveLength(1)
    expect(executions()[0]![0].accountId).toBe('acc_a')
    expect(container.textContent).toContain('Running…')

    // Switch to B while A's execution is still pending: A's cards/busy/feedback must vanish.
    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_b' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Card acc_b')
    expect(container.textContent).not.toContain('Card acc_a')
    expect(container.textContent).not.toContain('Running…')

    await act(async () => {
      pendingExecA.resolve({ success: true })
      await pendingExecA.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).not.toContain('Suggestion started')

    // Running B's card executes against B's account id.
    await clickNode(findButton(container, 'Run')!)
    expect(executions()).toHaveLength(2)
    expect(executions()[1]![0]).toMatchObject({ accountId: 'acc_b', params: { ideaCardId: 'card_acc_b' } })
    expect(container.textContent).toContain('Suggestion started')
  })

  it('IdeaCardsSection disables all Run buttons while busy and handles success and HTTP 200 failure envelopes', async () => {
    const pendingExec = deferred<unknown>()
    let executeImpl: (req: { accountId: string; method: string; params: Record<string, unknown> }) => Promise<unknown> =
      () => pendingExec.promise
    const rpc = vi.fn(async (req: { accountId: string; method: string; params: Record<string, unknown> }) => {
      if (req.method === 'api.idea-cards.list') {
        return { cards: [{ id: 'c1', title: 'First card' }, { id: 'c2', title: 'Second card' }] }
      }
      if (req.method === 'api.idea-cards.execute') return executeImpl(req)
      return {}
    })
    const listCalls = () => rpc.mock.calls.filter(([req]) => req.method === 'api.idea-cards.list').length
    Object.assign(window, { electron: { muse: { rpc } } })

    await act(async () => {
      root.render(createElement(IdeaCardsSection, { accountId: 'acc_a' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(listCalls()).toBe(1)
    const runButtons = () => allNodes(container).filter(
      (n) => n.nodeName === 'BUTTON' && (n.textContent === 'Run' || n.textContent === 'Running…')
    )
    expect(runButtons()).toHaveLength(2)

    await clickNode(runButtons()[0]!)
    expect(container.textContent).toContain('Running…')
    expect(runButtons().every((b) => b.disabled)).toBe(true)
    expect(rpc.mock.calls.filter(([req]) => req.method === 'api.idea-cards.execute')).toHaveLength(1)
    runButtons()[1]!.click()
    expect(rpc.mock.calls.filter(([req]) => req.method === 'api.idea-cards.execute')).toHaveLength(1)

    await act(async () => {
      pendingExec.resolve({ success: true })
      await pendingExec.promise
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.textContent).toContain('Suggestion started')
    expect(runButtons().every((b) => !b.disabled)).toBe(true)
    expect(listCalls()).toBe(2)

    executeImpl = async (req) => {
      expect(req.params.ideaCardId).toBe('c1')
      return { success: false, error: 'Quota exceeded' }
    }
    await clickNode(runButtons()[0]!)
    expect(container.textContent).toContain('Quota exceeded')
    expect(container.textContent).not.toContain('Suggestion started')
    expect(listCalls()).toBe(2)
    expect(container.textContent).not.toContain('Running…')
  })

  it('ConnectorsSection shows reconnect and unavailable states instead of a misleading empty list', async () => {
    useBotStore.setState({
      accounts: {
        acc_a: makeAccount('acc_a'),
        acc_b: makeAccount('acc_b'),
        acc_off: makeAccount('acc_off', 'offline')
      }
    })
    const listConnectors = vi.fn(async () => [{ id: 'github', name: 'GitHub', connected: true }])
    Object.assign(window, { electron: { muse: { listConnectors } } })

    await act(async () => {
      root.render(createElement(ConnectorsSection, { accountId: 'acc_off' }))
      await Promise.resolve()
    })
    expect(listConnectors).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Reconnect this account to load Connectors.')
    expect(container.textContent).not.toContain('No connectors yet')

    // Incompatible upstream API -> quiet unavailable state, not "No connectors yet".
    listConnectors.mockImplementationOnce(async () => {
      throw new Error('HTTP 404 unknown_method')
    })
    await act(async () => {
      root.render(createElement(ConnectorsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Connectors aren’t available for this account.')
    expect(container.textContent).not.toContain('No connectors yet')

    // Missing bridge method -> unavailable rather than empty.
    Object.assign(window, { electron: { muse: {} } })
    await act(async () => {
      root.render(createElement(ConnectorsSection, { accountId: 'acc_b' }))
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Connectors aren’t available for this account.')
    expect(container.textContent).not.toContain('No connectors yet')
  })

  it('Goals, IdeaCards, Memory, and Skills show an explicit reconnect state while offline', async () => {
    clearIdeaCardsCache()
    useBotStore.setState({ accounts: { acc_off: makeAccount('acc_off', 'offline') } })
    const rpc = vi.fn(async () => ({}))
    Object.assign(window, { electron: { muse: { rpc } } })

    const cases: Array<[ReturnType<typeof createElement>, string, string]> = [
      [createElement(GoalsSection, { accountId: 'acc_off' }), 'Reconnect this account to load Goals.', 'No long-term goals yet'],
      [createElement(IdeaCardsSection, { accountId: 'acc_off' }), 'Reconnect this account to load Smart advice.', 'No advice yet'],
      [createElement(MemorySection, { accountId: 'acc_off' }), 'Reconnect this account to load Muse memory.', 'No memory hits'],
      [createElement(SkillsSection, { accountId: 'acc_off' }), 'Reconnect this account to load Muse skills.', 'No skills']
    ]
    for (const [element, expected, misleading] of cases) {
      await act(async () => {
        root.render(element)
        await Promise.resolve()
      })
      expect(container.textContent).toContain(expected)
      expect(container.textContent).not.toContain(misleading)
    }
    expect(rpc).not.toHaveBeenCalled()
  })

  it('SkillsSection degrades quietly to unavailable on incompatible API errors without a red error wall', async () => {
    const rpc = vi.fn(async () => {
      throw new Error('HTTP 501 unimplemented: skills.list')
    })
    Object.assign(window, { electron: { muse: { rpc } } })
    await act(async () => {
      root.render(createElement(SkillsSection, { accountId: 'acc_a' }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.textContent).toContain('Skills unavailable')
    expect(container.textContent).not.toContain('501')
    expect(allNodes(container).some((n) => n.attributes.role === 'alert')).toBe(false)
  })

  it('Connectors, Goals, and Skills show only the error message (no empty-state line) on genuine failures', async () => {
    const listConnectors = vi.fn(async () => {
      throw new Error('network exploded')
    })
    const rpc = vi.fn(async () => {
      throw new Error('network exploded')
    })
    Object.assign(window, { electron: { muse: { rpc, listConnectors } } })

    const cases: Array<[ReturnType<typeof createElement>, string]> = [
      [createElement(ConnectorsSection, { accountId: 'acc_a' }), 'No connectors yet'],
      [createElement(GoalsSection, { accountId: 'acc_a' }), 'No long-term goals yet'],
      [createElement(SkillsSection, { accountId: 'acc_a' }), 'No skills']
    ]
    for (const [element, emptyCopy] of cases) {
      await act(async () => {
        root.render(element)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(container.textContent).toContain('network exploded')
      expect(container.textContent).not.toContain(emptyCopy)
      expect(container.textContent).not.toContain('unavailable')
    }
  })
})
