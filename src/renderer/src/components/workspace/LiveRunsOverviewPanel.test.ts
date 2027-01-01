import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopLiveRunView, DesktopLiveRunsSnapshot } from '@shared/dispatchMcp'
import type { MuseQuotaSnapshot } from '@shared/ipc'
import type { CollabRoom, RoomMember } from '@/rooms/model'
import { useRooms } from '@/rooms/roomStore'
import { LiveRunsNavButton } from '@/components/sidebar/LiveRunsNavButton'
import {
  resetDesktopLiveRunsSyncForTests,
  useDesktopLiveRunsStore
} from '@/services/desktopLiveRunsSync'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { LiveRunsOverviewPanel } from './LiveRunsOverviewPanel'
import { useQuotaSnapshotStore } from './quotaSnapshotStore'

// Deliberately do NOT mock @radix-ui/react-dialog: exercise the real Radix mount/exit
// lifecycle so focus management and the rapid double-click stop guard are tested for real.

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
  Object.assign(doc, {
    documentElement: html,
    head,
    body,
    activeElement: body,
    oninput: undefined,
    visibilityState: 'visible',
    hasFocus: () => true
  })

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

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => createElement('span', { 'data-bot-avatar': seed })
}))
vi.mock('@/rooms/RoomAvatarCluster', () => ({
  RoomAvatarCluster: ({ members }: { members: readonly RoomMember[] }) =>
    createElement('span', { 'data-room-avatar': members.map((m) => m.botId).join(',') })
}))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  disabled?: boolean
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByTestId(root: TestNode, testId: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['data-testid'] === testId)
}

function findByRole(root: TestNode, role: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['role'] === role)
}

async function click(node: TestNode): Promise<void> {
  await act(async () => {
    node.dispatchEvent(new Event('click', { bubbles: true }))
    await Promise.resolve()
  })
}

const NOW = 1_800_000_000_000
const originalLocale = usePrefsStore.getState().locale

function makeBot(id: string, name: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId: 'meta-muse',
    groupId: 'default',
    accountIds: [`acc-${id}`],
    activeAccountId: `acc-${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

const ROOM: CollabRoom = {
  id: 'room-1',
  title: 'Launch Room',
  members: [{ botId: 'bot-1', accountId: 'acc-bot-1', platform: 'meta-muse', name: 'Muse Writer', cursor: 0 }],
  messages: [],
  mode: 'manual',
  limit: 6,
  brief: '',
  createdAt: 1
}

const BOT_RUN: DesktopLiveRunView = {
  runId: 'bot:bot-1',
  kind: 'bot',
  botId: 'bot-1',
  botName: 'Muse Writer',
  platformId: 'meta-muse',
  phase: 'streaming',
  startedAt: NOW - 42_000,
  lastActivityAt: NOW - 1_000,
  stuck: false,
  lastSummary: 'Streaming reply'
}

const ROOM_RUN: DesktopLiveRunView = {
  runId: 'room:room-1',
  kind: 'room',
  botId: 'bot-1',
  botName: 'Muse Writer',
  platformId: 'grok',
  roomId: 'room-1',
  phase: 'waiting_approval',
  startedAt: NOW - 180_000,
  lastActivityAt: NOW - 180_000,
  stuck: false,
  lastSummary: 'Waiting for approval'
}

function seedRuns(runs: DesktopLiveRunView[], stuckThresholdMs = 120_000): void {
  useDesktopLiveRunsStore.getState().applySnapshot({ runs, stuckThresholdMs, now: NOW })
}

function museSnap(percentUsed: number, resetsInMs: number): MuseQuotaSnapshot {
  return {
    fetchedAt: NOW,
    stale: false,
    success: true,
    subscription: {
      tier: { tierId: 'pro', name: 'Muse Pro', tierCode: 'PRO', isPaid: true, rank: 1 },
      usage: {
        state: 'METERED',
        percentUsed,
        resetsAt: (NOW + resetsInMs) / 1000,
        quotaStatus: 'SUFFICIENT'
      },
      statusSubtitle: null,
      usageRowLabel: null,
      usageRowValueLabel: null,
      usageRowFooter: null,
      billingSubtitle: null,
      topupBalance: null,
      topupTotal: null,
      topupRowLabel: null,
      topupRowValueLabel: null,
      topupEligible: null,
      entryPointCtaLabel: null
    }
  }
}

describe('LiveRunsOverviewPanel', () => {
  let host: TestNode
  let root: Root | undefined

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    resetDesktopLiveRunsSyncForTests()
    useQuotaSnapshotStore.getState().reset()
    const accounts: Record<string, BotAccount> = {
      'acc-bot-1': { id: 'acc-bot-1', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'online' }
    }
    useBotStore.setState({
      bots: [makeBot('bot-1', 'Muse Writer')],
      accounts,
      typing: {},
      activity: {},
      selectedBotId: null,
      liveRunsOpen: true,
      canvasOpen: false,
      settingsOpen: false,
      webSessionOpen: false,
      webSessionByBot: {}
    })
    useRooms.setState({ rooms: [ROOM], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    ;(document as unknown as { activeElement: unknown }).activeElement = document.body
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
    resetDesktopLiveRunsSyncForTests()
    useQuotaSnapshotStore.getState().reset()
    flushWorkspacePersistence()
    useRooms.setState({ rooms: [] })
    useBotStore.setState({ liveRunsOpen: false, selectedBotId: null, bots: [] })
    usePrefsStore.setState({ locale: originalLocale })
    delete (window as unknown as { electron?: unknown }).electron
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('renders each run with platform badge, room/direct-chat context, localized phase, injected elapsed, stuck badge, and summary', async () => {
    seedRuns([BOT_RUN, ROOM_RUN])
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
    })

    const list = allNodes(host).find((n) => n.nodeName === 'UL')!
    expect(list.attributes['aria-label']).toBe('Active runs')
    expect(allNodes(list).filter((c) => c.nodeName === 'LI')).toHaveLength(2)
    expect(findByTestId(host, 'live-runs-count')!.textContent).toBe('2')
    expect(findByTestId(host, 'live-runs-stuck-count')!.textContent).toBe('1 stuck')

    // Stuck room run sorts ahead of the healthy streaming bot run.
    const rows = allNodes(list).filter((n) => n.nodeName === 'LI')
    expect(rows[0]!.attributes['data-testid']).toBe('live-run-room:room-1')
    expect(rows[0]!.attributes['data-stuck']).toBe('true')
    expect(findByTestId(rows[0]!, 'live-run-stuck')!.textContent).toBe('Stuck')
    expect(findByTestId(rows[0]!, 'live-run-phase')!.textContent).toBe('Waiting for approval')
    expect(findByTestId(rows[0]!, 'live-run-context')!.textContent).toBe('Room: Launch Room')
    expect(findByTestId(rows[0]!, 'live-run-elapsed')!.textContent).toBe('3m')
    expect(findByTestId(rows[0]!, 'live-run-platform')!.textContent).toBe('Grok Bot')
    expect(findByTestId(rows[0]!, 'live-run-summary')!.textContent).toBe('Waiting for approval')

    const botRow = findByTestId(host, 'live-run-bot:bot-1')!
    expect(botRow.attributes['data-stuck']).toBe('false')
    expect(findByTestId(botRow, 'live-run-stuck')).toBeUndefined()
    expect(findByTestId(botRow, 'live-run-phase')!.textContent).toBe('Streaming')
    expect(findByTestId(botRow, 'live-run-context')!.textContent).toBe('Direct chat')
    expect(findByTestId(botRow, 'live-run-elapsed')!.textContent).toBe('42s')
    expect(findByTestId(botRow, 'live-run-elapsed')!.attributes['aria-label']).toBe('Elapsed 42s')
    expect(findByTestId(botRow, 'live-run-stop-bot:bot-1')!.attributes['aria-label']).toBe('Stop Muse Writer')
    expect(findByTestId(botRow, 'live-run-jump-bot:bot-1')!.attributes['aria-label']).toBe('Jump to Muse Writer')
  })

  it('wires fleet quota summary and per-run headroom into the Live Runs overview', async () => {
    useBotStore.setState({
      bots: [makeBot('bot-1', 'Muse Writer')],
      accounts: {
        'acc-bot-1': {
          id: 'acc-bot-1',
          platformId: 'meta-muse',
          label: 'Muse #2',
          displayName: 'Muse #2',
          handle: '@muse2',
          status: 'online'
        },
        'acc-other': {
          id: 'acc-other',
          platformId: 'meta-muse',
          label: 'Other',
          displayName: 'Other',
          handle: '@other',
          status: 'online'
        }
      }
    })
    useQuotaSnapshotStore.setState({
      muse: {
        'acc-bot-1': museSnap(92, 42 * 60_000),
        'acc-other': museSnap(10, 60 * 60_000)
      },
      loadedAt: { 'acc-bot-1': NOW, 'acc-other': NOW }
    })
    seedRuns([BOT_RUN])

    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
    })

    expect(findByTestId(host, 'live-runs-fleet-summary')!.textContent).toBe(
      '1/2 accounts healthy · Muse #2 resets in 42m'
    )
    const row = findByTestId(host, 'live-run-bot:bot-1')!
    const quotaBadge = findByTestId(row, 'live-run-quota')!
    expect(quotaBadge.textContent).toBe('8% Muse #2')
    expect(findByTestId(row, 'quota-account-hint')!.textContent).toContain('Recommended: Other (90% left)')
  })

  it('omits quota badges and switch hints for room runs whose platform matches no room member', async () => {
    useBotStore.setState({
      bots: [makeBot('bot-1', 'Muse Writer')],
      accounts: {
        'acc-bot-1': {
          id: 'acc-bot-1',
          platformId: 'meta-muse',
          label: 'Muse #2',
          displayName: 'Muse #2',
          handle: '@muse2',
          status: 'online'
        }
      }
    })
    useQuotaSnapshotStore.setState({
      muse: { 'acc-bot-1': museSnap(92, 42 * 60_000) },
      loadedAt: { 'acc-bot-1': NOW }
    })
    const crossPlatformRoomRun: DesktopLiveRunView = {
      ...ROOM_RUN,
      botId: '',
      botName: 'Grok',
      platformId: 'grok'
    }
    seedRuns([crossPlatformRoomRun])
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
    })

    const row = findByTestId(host, 'live-run-room:room-1')!
    expect(findByTestId(row, 'live-run-quota')).toBeUndefined()
    expect(findByTestId(row, 'quota-account-hint')).toBeUndefined()
  })

  it('renders the localized empty state across all 6 locales', async () => {
    const expected: Record<Locale, string> = {
      en: 'No active runs',
      zh: '当前没有正在运行的任务',
      ja: '実行中のものはありません',
      es: 'No hay ejecuciones activas',
      ko: '진행 중인 실행이 없어요',
      ca: 'No hi ha execucions actives'
    }
    for (const [locale, text] of Object.entries(expected) as Array<[Locale, string]>) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
      })
      expect(findByTestId(host, 'live-runs-empty')!.textContent, locale).toContain(text)
    }
  })

  it('confirms Stop in a real Radix dialog, focuses Cancel on open, guards rapid double-click, and resets on reopen', async () => {
    seedRuns([BOT_RUN, ROOM_RUN])
    const onStop = vi.fn(async (target: DesktopLiveRunView) => {
      seedRuns(useDesktopLiveRunsStore.getState().runs.filter((r) => r.runId !== target.runId))
      return { ok: true, stopped: true }
    })
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false, onStop }))
    })

    const stopBtn = findByTestId(host, 'live-run-stop-bot:bot-1')!
    await click(stopBtn)
    const body = document.body as unknown as TestNode
    expect(findByRole(body, 'dialog')).toBeDefined()
    // Destructive confirmation moves focus to Cancel on open.
    expect((document as unknown as { activeElement: TestNode }).activeElement.attributes['data-testid']).toBe(
      'live-run-cancel-stop'
    )
    expect(body.textContent).toContain('Stop this run?')
    expect(body.textContent).toContain('Muse Writer will be interrupted immediately')

    // Rapid double-click during Radix's close transition must dispatch stop only once.
    const confirmBtn = findByTestId(body, 'live-run-confirm-stop')!
    await act(async () => {
      confirmBtn.dispatchEvent(new Event('click', { bubbles: true }))
      confirmBtn.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onStop.mock.calls[0]![0].runId).toBe('bot:bot-1')
    // Once the run has ended, its row (and Stop action) is gone.
    expect(findByTestId(host, 'live-run-stop-bot:bot-1')).toBeUndefined()

    // Re-opening for another run resets the synchronous guard.
    await click(findByTestId(host, 'live-run-stop-room:room-1')!)
    const reopened = findByTestId(body, 'live-run-confirm-stop')!
    expect(reopened.disabled).toBe(false)
    await click(reopened)
    expect(onStop).toHaveBeenCalledTimes(2)
    expect(onStop.mock.calls[1]![0].runId).toBe('room:room-1')
    expect(findByTestId(host, 'live-runs-empty')).toBeDefined()
  })

  it('disables Cancel as well as Confirm while a stop request is in flight', async () => {
    seedRuns([BOT_RUN])
    let release: ((result: { ok: boolean; stopped: boolean; code?: 'unavailable' }) => void) | undefined
    const onStop = vi.fn(
      () =>
        new Promise<{ ok: boolean; stopped: boolean; code?: 'unavailable' }>((resolve) => {
          release = resolve
        })
    )
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false, onStop }))
    })
    const body = document.body as unknown as TestNode

    await click(findByTestId(host, 'live-run-stop-bot:bot-1')!)
    expect(findByTestId(body, 'live-run-cancel-stop')!.disabled).toBe(false)
    await click(findByTestId(body, 'live-run-confirm-stop')!)
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(findByTestId(body, 'live-run-confirm-stop')!.disabled).toBe(true)
    expect(findByTestId(body, 'live-run-cancel-stop')!.disabled).toBe(true)

    // A failed stop keeps the dialog open and re-enables both buttons for retry or cancel.
    await act(async () => {
      release?.({ ok: false, stopped: false, code: 'unavailable' })
      await Promise.resolve()
    })
    expect(findByRole(body, 'dialog')).toBeDefined()
    expect(findByTestId(body, 'live-run-confirm-stop')!.disabled).toBe(false)
    expect(findByTestId(body, 'live-run-cancel-stop')!.disabled).toBe(false)
  })

  it('returns focus to the Stop trigger on cancel, and to the panel heading when the row disappears', async () => {
    seedRuns([BOT_RUN])
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
    })
    const body = document.body as unknown as TestNode
    const activeTestId = () =>
      (document as unknown as { activeElement: TestNode }).activeElement?.attributes?.['data-testid']

    await click(findByTestId(host, 'live-run-stop-bot:bot-1')!)
    await click(findByTestId(body, 'live-run-cancel-stop')!)
    // Radix FocusScope dispatches its unmount autofocus in a 0ms macrotask.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(findByRole(body, 'dialog')).toBeUndefined()
    expect(activeTestId()).toBe('live-run-stop-bot:bot-1')

    // If the run finishes while the confirmation is open, confirm is disabled and focus falls back to the heading.
    await click(findByTestId(host, 'live-run-stop-bot:bot-1')!)
    await act(async () => {
      seedRuns([])
    })
    expect(body.textContent).toContain('This run already finished.')
    expect(findByTestId(body, 'live-run-confirm-stop')!.disabled).toBe(true)
    await click(findByTestId(body, 'live-run-cancel-stop')!)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect((document as unknown as { activeElement: TestNode }).activeElement?.nodeName).toBe('H1')
  })

  it('jumps to a bot chat, a collaboration room, and shows a localized notice for deleted targets', async () => {
    vi.spyOn(useBotStore.getState(), 'refreshBotHistory').mockResolvedValue(undefined)
    const orphanRoomRun: DesktopLiveRunView = {
      ...ROOM_RUN,
      runId: 'room:deleted',
      roomId: 'deleted',
      lastActivityAt: NOW - 1_000
    }
    const orphanBotRun: DesktopLiveRunView = { ...BOT_RUN, runId: 'bot:deleted', botId: 'deleted', botName: 'Ghost' }
    seedRuns([BOT_RUN, ROOM_RUN, orphanRoomRun, orphanBotRun])
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel, { now: NOW, sync: false }))
    })

    expect(findByTestId(findByTestId(host, 'live-run-room:deleted')!, 'live-run-context')!.textContent).toBe('Deleted room')

    await click(findByTestId(host, 'live-run-jump-room:deleted')!)
    expect(findByTestId(host, 'live-runs-notice')!.textContent).toBe('This conversation or room no longer exists.')
    expect(useBotStore.getState().selectedBotId).toBeNull()

    await click(findByTestId(host, 'live-run-jump-bot:deleted')!)
    expect(useBotStore.getState().selectedBotId).toBeNull()

    await click(findByTestId(host, 'live-run-jump-bot:bot-1')!)
    expect(findByTestId(host, 'live-runs-notice')).toBeUndefined()
    expect(useBotStore.getState().selectedBotId).toBe('bot-1')
    expect(useBotStore.getState().liveRunsOpen).toBe(false)

    useBotStore.setState({ liveRunsOpen: true, selectedBotId: null })
    await click(findByTestId(host, 'live-run-jump-room:room-1')!)
    expect(useBotStore.getState().selectedBotId).toBe('room-1')
    expect(useBotStore.getState().liveRunsOpen).toBe(false)
  })

  it('shows a live count badge in the sidebar nav button and opens the panel on click', async () => {
    useBotStore.setState({ liveRunsOpen: false })
    seedRuns([])
    await act(async () => {
      root!.render(createElement('div', null, createElement(LiveRunsNavButton), createElement(LiveRunsNavButton, { compact: true })))
    })
    const navButtons = () => allNodes(host).filter((n) => n.attributes?.['data-testid'] === 'live-runs-nav')
    expect(navButtons()).toHaveLength(2)
    expect(findByTestId(host, 'live-runs-nav-badge')).toBeUndefined()
    expect(navButtons()[0]!.attributes['aria-label']).toBe('Live runs')

    await act(async () => {
      seedRuns([BOT_RUN, ROOM_RUN])
    })
    const badges = allNodes(host).filter((n) => n.attributes?.['data-testid'] === 'live-runs-nav-badge')
    expect(badges).toHaveLength(2)
    expect(badges.map((b) => b.textContent)).toEqual(['2', '2'])
    expect(navButtons()[0]!.attributes['aria-label']).toBe('Live runs (2 active)')
    expect(navButtons()[0]!.attributes['aria-current']).toBeUndefined()

    await click(navButtons()[0]!)
    expect(useBotStore.getState().liveRunsOpen).toBe(true)
    expect(navButtons()[0]!.attributes['aria-current']).toBe('page')
  })

  it('subscribes to IPC pushes, ticks elapsed with fake timers, delegates stop over IPC, and cleans up on unmount', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const initial: DesktopLiveRunsSnapshot = {
      runs: [{ ...BOT_RUN, startedAt: NOW - 10_000, lastActivityAt: NOW - 1_000 }],
      stuckThresholdMs: 120_000,
      now: NOW
    }
    let pushListener: ((snapshot: DesktopLiveRunsSnapshot) => void) | undefined
    const unsubscribe = vi.fn(() => { pushListener = undefined })
    const list = vi.fn(async () => initial)
    const stop = vi.fn(async () => ({ ok: true as const, stopped: true }))
    const onChanged = vi.fn((listener: (snapshot: DesktopLiveRunsSnapshot) => void) => {
      pushListener = listener
      return unsubscribe
    })
    ;(window as unknown as { electron: unknown }).electron = { dispatchRuns: { list, stop, onChanged } }

    // Two consumers share a single IPC subscription (App shell + panel).
    const otherHost = document.createElement('div') as unknown as TestNode
    document.body.appendChild(otherHost as unknown as Node)
    const otherRoot = createRoot(otherHost as unknown as Element)
    await act(async () => {
      root!.render(createElement(LiveRunsOverviewPanel))
      otherRoot.render(createElement(LiveRunsOverviewPanel, { now: NOW }))
      await Promise.resolve()
    })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(1)
    expect(findByTestId(host, 'live-run-elapsed')!.textContent).toBe('10s')
    expect(findByTestId(otherHost, 'live-run-elapsed')!.textContent).toBe('10s')

    // Ticking clock advances elapsed deterministically without wall-clock waits.
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(findByTestId(host, 'live-run-elapsed')!.textContent).toBe('15s')
    // Injected-clock panel stays pinned.
    expect(findByTestId(otherHost, 'live-run-elapsed')!.textContent).toBe('10s')

    // A pushed snapshot from main updates the list immediately.
    await act(async () => {
      pushListener?.({ runs: [initial.runs[0]!, ROOM_RUN], stuckThresholdMs: 120_000, now: NOW + 5_000 })
    })
    expect(findByTestId(host, 'live-runs-count')!.textContent).toBe('2')

    // Default Stop path goes through IPC `dispatch:runs:stop` and refreshes via `dispatch:runs:list`.
    await click(findByTestId(host, 'live-run-stop-bot:bot-1')!)
    await click(findByTestId(document.body as unknown as TestNode, 'live-run-confirm-stop')!)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(stop).toHaveBeenCalledWith('bot:bot-1')
    expect(list).toHaveBeenCalledTimes(2)
    // Flush Radix FocusScope's 0ms unmount-autofocus macrotask (without advancing the 1s clock).
    await act(async () => { vi.advanceTimersByTime(0) })

    // Unmounting one consumer keeps the shared subscription; unmounting the last tears everything down.
    await act(async () => { otherRoot.unmount() })
    ;(otherHost as unknown as Node).parentNode?.removeChild(otherHost as unknown as Node)
    expect(unsubscribe).not.toHaveBeenCalled()

    await act(async () => { root!.unmount() })
    root = undefined
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
