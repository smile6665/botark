import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { PlatformAdapter, PlatformId } from '@adapters/types'
import type { MuseQuotaSnapshot } from '@shared/ipc'
import { useRooms } from '@/rooms/roomStore'
import type { CollabRoom, RoomMember } from '@/rooms/model'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { jumpToLiveRun, LiveRunsPanel } from './LiveRunsPanel'
import { QuotaOverviewStrip } from './QuotaOverviewStrip'
import { useQuotaSnapshotStore } from './quotaSnapshotStore'

const { renderCounts } = vi.hoisted(() => ({
  renderCounts: { rows: new Map<string, number>() }
}))

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key: string

    constructor(type: string, init: { key?: string; bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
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
    type = 'button'

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get children(): FakeNode[] {
      return this.childNodes.filter((child) => child.nodeType === 1)
    }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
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

    getAttribute(name: string): string | null {
      return this.attributes[name] ?? null
    }

    hasAttribute(name: string): boolean {
      return Object.hasOwn(this.attributes, name)
    }

    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }

    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }

    dispatchEvent(event: FakeEvent): boolean {
      if (this.disabled && event.type === 'click') return false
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
      let cursor = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
    }

    blur() {
      const doc = this.ownerDocument as unknown as { activeElement: FakeNode; body: FakeNode }
      if (doc.activeElement === this) doc.activeElement = doc.body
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, visibilityState: 'visible' })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true
    }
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
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ seed }: { seed: string }) => {
    renderCounts.rows.set(seed, (renderCounts.rows.get(seed) ?? 0) + 1)
    return createElement('span', { 'data-bot-avatar': seed })
  },
  AccountAvatar: ({ name }: { name: string }) => createElement('span', { 'data-account-avatar': name })
}))

vi.mock('@/rooms/RoomAvatarCluster', () => ({
  RoomAvatarCluster: ({ members }: { members: readonly RoomMember[] }) => {
    const key = `room:${members.map((m) => m.botId).join(',')}`
    renderCounts.rows.set(key, (renderCounts.rows.get(key) ?? 0) + 1)
    return createElement('span', { 'data-room-avatar': members.map((m) => m.botId).join(',') })
  }
}))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  disabled: boolean
  dispatchEvent: (event: Event) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByAttr(root: TestNode, name: string, value: string): TestNode {
  const match = allNodes(root).find((node) => node.attributes?.[name] === value)
  if (!match) throw new Error(`Expected [${name}="${value}"] was not rendered`)
  return match
}

function findButton(root: TestNode, predicate: (node: TestNode) => boolean): TestNode {
  const match = allNodes(root).find((node) => node.nodeName === 'BUTTON' && predicate(node))
  if (!match) throw new Error('Expected button was not rendered')
  return match
}

async function click(node: TestNode): Promise<void> {
  await act(async () => {
    node.dispatchEvent(new Event('click', { bubbles: true }))
    await Promise.resolve()
  })
}

const NOW = 1_800_000_000_000

function bot(id: string, overrides: Partial<Bot> = {}): Bot {
  return {
    id,
    name: id[0]!.toUpperCase() + id.slice(1),
    emoji: '🤖',
    description: '',
    platformId: 'meta-muse',
    groupId: 'default',
    accountIds: [`acct-${id}`],
    activeAccountId: `acct-${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0,
    ...overrides
  }
}

function account(id: string, platformId: PlatformId = 'meta-muse', overrides: Partial<BotAccount> = {}): BotAccount {
  return { id, platformId, displayName: id, handle: `@${id}`, status: 'online', ...overrides }
}

function museSnap(percentUsed: number): MuseQuotaSnapshot {
  return {
    fetchedAt: NOW,
    stale: false,
    success: true,
    subscription: {
      tier: { tierId: 'pro', name: 'Muse Pro', tierCode: 'PRO', isPaid: true, rank: 1 },
      usage: { state: 'METERED', percentUsed, resetsAt: 1_800_003_600, quotaStatus: 'SUFFICIENT' },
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

function fakeAdapter(id: PlatformId): PlatformAdapter {
  return {
    id,
    name: id,
    listAccounts: async () => [],
    connect: async () => 'online',
    disconnect: async () => {},
    sendMessage: async (m) => {
      m.onAccepted?.()
      return { messageId: 'ack', acceptedAt: Date.now() }
    },
    subscribe: () => () => {},
    onMessage: () => () => {},
    getStatus: () => 'online'
  }
}

const originalLocale = usePrefsStore.getState().locale

beforeEach(() => {
  if (!adapterRegistry.has('meta-muse')) adapterRegistry.register(fakeAdapter('meta-muse'))
  usePrefsStore.setState({ locale: 'en' })
  useQuotaSnapshotStore.getState().reset()
  useBotStore.setState({
    bots: [],
    accounts: {},
    messages: {},
    typing: {},
    activity: {},
    chatActionErrors: {},
    selectedBotId: null,
    canvasOpen: true,
    settingsOpen: false,
    webSessionOpen: false
  })
  useRooms.setState({
    rooms: [],
    speakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    slackDestinations: {},
    externalAudiences: {}
  })
})

describe('LiveRunsPanel & QuotaOverviewStrip rendering and interactions', () => {
  let container: TestNode
  let root: Root

  beforeEach(() => {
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
    vi.useRealTimers()
    vi.restoreAllMocks()
    delete (window as unknown as { electron?: unknown }).electron
  })

  it('renders localized empty states for Live runs and Quota across en/zh/ja/es/ko/ca', async () => {
    const expected: Record<Locale, [string, string]> = {
      en: ['Nothing is running right now.', 'No Muse, Antigravity, or Dot accounts yet.'],
      zh: ['当前没有正在运行的任务。', '暂无 Muse、Antigravity 或 Dot 账号。'],
      ja: ['現在実行中のタスクはありません。', 'Muse・Antigravity・Dot のアカウントがありません。'],
      es: ['No hay nada en ejecución ahora mismo.', 'Aún no hay cuentas de Muse, Antigravity ni Dot.'],
      ko: ['지금 실행 중인 작업이 없어요.', '아직 Muse, Antigravity 또는 Dot 계정이 없어요.'],
      ca: ['Ara mateix no hi ha res en execució.', 'Encara no hi ha comptes de Muse, Antigravity ni Dot.']
    }
    for (const [locale, [emptyRuns, emptyQuota]] of Object.entries(expected) as Array<[Locale, [string, string]]>) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        root.render(
          createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip))
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(container.textContent).toContain(emptyRuns)
      expect(container.textContent).toContain(emptyQuota)
    }
  })

  it('renders approval and quota-waiting runs with elapsed time and recommended account hint', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const bots = [
      bot('muse', { name: 'Muse Main', accountIds: ['acct-exhausted', 'acct-healthy'], activeAccountId: 'acct-exhausted' }),
      bot('agy', { name: 'AGY Cloud', platformId: 'antigravity', activeAccountId: 'acct-agy', accountIds: ['acct-agy'] })
    ]
    useBotStore.setState({
      bots,
      accounts: {
        'acct-exhausted': account('acct-exhausted', 'meta-muse', { label: 'Personal', status: 'busy' }),
        'acct-healthy': account('acct-healthy', 'meta-muse', { label: 'Work', status: 'online' }),
        'acct-agy': account('acct-agy', 'antigravity', { label: 'AGY', status: 'attention', statusDetail: 'Confirm command' })
      },
      typing: { muse: true },
      messages: {
        muse: [{ id: 'u1', botId: 'muse', accountId: 'acct-exhausted', role: 'user', text: 'Write summary', createdAt: NOW - 90_000, delivery: 'accepted' }],
        agy: [{ id: 'u2', botId: 'agy', accountId: 'acct-agy', role: 'user', text: 'Run tests', createdAt: NOW - 30_000, delivery: 'sent' }]
      }
    })
    useQuotaSnapshotStore.setState({
      muse: {
        'acct-exhausted': museSnap(100),
        'acct-healthy': museSnap(25)
      },
      antigravity: {
        'acct-agy': {
          selectedModelEnum: 1,
          models: [{ modelEnum: 1, displayName: 'Claude Sonnet', isDefault: true, remainingFraction: 0.62 }]
        }
      },
      loadedAt: { 'acct-exhausted': NOW, 'acct-healthy': NOW, 'acct-agy': NOW }
    })

    await act(async () => {
      root.render(createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip)))
    })

    expect(findByAttr(container, 'data-testid', 'live-run-bot:agy').attributes['data-waiting-on']).toBe('approval')
    const museRow = findByAttr(container, 'data-testid', 'live-run-bot:muse')
    expect(museRow.attributes['data-waiting-on']).toBe('quota')
    expect(museRow.textContent).toContain('Muse Main')
    expect(museRow.textContent).toContain('1m')
    expect(museRow.textContent).toContain('Recommended: Work (75% left)')

    await act(async () => {
      usePrefsStore.setState({ locale: 'zh' })
      root.render(createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip)))
    })
    expect(container.textContent).toContain('待审批')
    expect(container.textContent).toContain('额度受限')
    expect(container.textContent).toContain('推荐：Work（剩余 75%）')

    expect(findByAttr(container, 'data-testid', 'quota-tile-acct-healthy').textContent).toContain('剩余 75%')
    expect(findByAttr(container, 'data-testid', 'quota-tile-acct-exhausted').textContent).toContain('已用尽')
    expect(findByAttr(container, 'data-testid', 'quota-tile-acct-agy').textContent).toContain('剩余 62%')
  })

  it('wires Stop, Retry, and Jump buttons for both 1:1 bot runs and collaboration rooms', async () => {
    const cancelSpy = vi.spyOn(useBotStore.getState(), 'cancelGeneration').mockResolvedValue(undefined)
    const sent: string[] = []
    vi.spyOn(adapterRegistry.require('meta-muse'), 'sendMessage').mockImplementation(async (m) => {
      sent.push(m.text)
      m.onAccepted?.()
      return { messageId: 'retried', acceptedAt: Date.now() }
    })

    const runningBot = bot('running')
    const failedBot = bot('failed')
    const roomTarget: CollabRoom = {
      id: 'room-1',
      title: 'Launch Room',
      members: [{ botId: 'running', name: 'Running', accountId: 'acct-running', platform: 'meta-muse', cursor: 0 }],
      messages: [{ id: 'h1', author: 'User', text: 'Plan launch', createdAt: NOW - 20_000 }],
      mode: 'auto',
      limit: 4,
      brief: 'Plan launch'
    }
    useBotStore.setState({
      bots: [runningBot, failedBot],
      accounts: {
        'acct-running': account('acct-running'),
        'acct-failed': account('acct-failed')
      },
      typing: { running: true },
      messages: {
        running: [{ id: 'u1', botId: 'running', accountId: 'acct-running', role: 'user', text: 'Go', createdAt: NOW - 10_000 }],
        failed: [
          { id: 'f1', botId: 'failed', accountId: 'acct-failed', role: 'user', text: 'Resend me', createdAt: NOW - 15_000, delivery: 'failed' }
        ]
      },
      canvasOpen: true,
      selectedBotId: null
    })
    useRooms.setState({ rooms: [roomTarget], speakers: { 'room-1': 'Running' }, turnProgress: { 'room-1': { turn: 1, limit: 4 } } })

    await act(async () => {
      root.render(createElement(LiveRunsPanel))
    })

    const botRow = findByAttr(container, 'data-testid', 'live-run-bot:running')
    await click(findButton(botRow, (n) => (n.attributes['aria-label'] ?? '').startsWith('Stop ')))
    expect(cancelSpy).toHaveBeenCalledWith('running')

    const roomRow = findByAttr(container, 'data-testid', 'live-run-room:room-1')
    await click(findButton(roomRow, (n) => (n.attributes['aria-label'] ?? '').startsWith('Stop ')))
    expect(useRooms.getState().speakers['room-1']).toBeUndefined()

    const failedRow = findByAttr(container, 'data-testid', 'live-run-bot:failed')
    await click(findButton(failedRow, (n) => (n.attributes['aria-label'] ?? '').startsWith('Retry ')))
    expect(sent).toEqual(['Resend me'])
    expect(allNodes(container).some((n) => n.attributes['data-testid'] === 'live-run-bot:failed')).toBe(false)

    const jumpRunningBtn = findButton(container, (n) => n.attributes['aria-label'] === 'Jump to Running')
    await click(jumpRunningBtn)
    expect(useBotStore.getState().selectedBotId).toBe('running')
    expect(useBotStore.getState().canvasOpen).toBe(false)
  })

  it('shows the compact fleet summary in the Live Runs header and explicit staleness on quota tiles', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const targetBot = bot('muse', {
      name: 'Muse Main',
      accountIds: ['acct-a', 'acct-b', 'acct-c'],
      activeAccountId: 'acct-a'
    })
    useBotStore.setState({
      bots: [targetBot],
      accounts: {
        'acct-a': account('acct-a', 'meta-muse', { label: 'Muse #1' }),
        'acct-b': account('acct-b', 'meta-muse', { label: 'Muse #2' }),
        'acct-c': account('acct-c', 'meta-muse', { label: 'Muse #3' })
      }
    })
    const staleSnap = museSnap(30)
    staleSnap.stale = true
    useQuotaSnapshotStore.setState({
      muse: { 'acct-a': museSnap(10), 'acct-b': museSnap(95), 'acct-c': staleSnap },
      loadedAt: { 'acct-a': NOW, 'acct-b': NOW, 'acct-c': NOW },
      // A failed refresh after a prior successful load turns the retained snapshot stale.
      failures: { 'acct-a': 1 }
    })

    await act(async () => {
      root.render(createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip)))
    })

    const headerSummary = findByAttr(container, 'data-testid', 'live-runs-quota-summary')
    expect(headerSummary.textContent).toBe('0/3 accounts healthy · Muse #2 resets in 1h 0m')
    expect(findByAttr(container, 'data-testid', 'quota-fleet-summary').textContent).toBe(
      '0/3 accounts healthy · Muse #2 resets in 1h 0m'
    )
    const tileA = findByAttr(container, 'data-testid', 'quota-tile-acct-a')
    expect(tileA.attributes['data-stale']).toBe('true')
    expect(tileA.textContent).toContain('Last known')
    const tileC = findByAttr(container, 'data-testid', 'quota-tile-acct-c')
    expect(tileC.attributes['data-stale']).toBe('true')
    expect(tileC.textContent).toContain('Last known')
    expect(findByAttr(container, 'data-testid', 'quota-tile-acct-b').attributes['data-stale']).toBeUndefined()
  })

  it('switches to the recommended account on click and refreshes quota over the bridge', async () => {
    const refreshQuota = vi.fn(async (_id: string) => museSnap(20))
    const agyRpc = vi.fn(async () => ({
      ok: true as const,
      status: 200,
      data: { selectedModelEnum: 1, models: [{ modelEnum: 1, displayName: 'Pro', isDefault: true, remainingFraction: 0.5 }] }
    }))
    ;(window as unknown as { electron: unknown }).electron = {
      muse: {
        getQuota: vi.fn(async (id: string) => (id === 'acct-low' ? museSnap(98) : museSnap(30))),
        refreshQuota,
        onEvent: () => () => {}
      },
      antigravity: { rpc: agyRpc },
      dot: { rpc: vi.fn(async () => ({ ok: true, data: {} })) }
    }

    const targetBot = bot('muse', {
      accountIds: ['acct-low', 'acct-good'],
      activeAccountId: 'acct-low'
    })
    useBotStore.setState({
      bots: [targetBot],
      accounts: {
        'acct-low': account('acct-low', 'meta-muse', { label: 'Low Acct' }),
        'acct-good': account('acct-good', 'meta-muse', { label: 'Good Acct' }),
        'acct-agy': account('acct-agy', 'antigravity', { label: 'AGY Acct' })
      }
    })

    useQuotaSnapshotStore.setState({
      muse: { 'acct-low': museSnap(98), 'acct-good': museSnap(30) }
    })
    await act(async () => {
      root.render(createElement(QuotaOverviewStrip))
      await Promise.resolve()
    })

    await click(findButton(container, (n) => n.attributes['aria-label'] === 'Switch to Good Acct'))
    expect(useBotStore.getState().bots[0]?.activeAccountId).toBe('acct-good')

    await click(findButton(container, (n) => n.attributes['aria-label'] === 'Refresh quota'))
    expect(refreshQuota).toHaveBeenCalledWith('acct-low')
    expect(refreshQuota).toHaveBeenCalledWith('acct-good')
    expect(agyRpc).toHaveBeenCalledWith({ accountId: 'acct-agy', action: 'models' })
    expect(useQuotaSnapshotStore.getState().antigravity['acct-agy']?.models[0]?.remainingFraction).toBe(0.5)
  })

  it('recommends and switches to another single-account bot on the same platform (#1)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const museA = bot('muse-a', { name: 'Muse A', accountIds: ['acct-a'], activeAccountId: 'acct-a' })
    const museB = bot('muse-b', { name: 'Muse B', accountIds: ['acct-b'], activeAccountId: 'acct-b' })
    useBotStore.setState({
      bots: [museA, museB],
      accounts: {
        'acct-a': account('acct-a', 'meta-muse', { label: 'Muse A', status: 'busy' }),
        'acct-b': account('acct-b', 'meta-muse', { label: 'Muse B', status: 'online' })
      },
      typing: { 'muse-a': true },
      messages: {
        'muse-a': [{ id: 'u1', botId: 'muse-a', accountId: 'acct-a', role: 'user', text: 'Draft report', createdAt: NOW - 30_000, delivery: 'accepted' }]
      },
      selectedBotId: 'muse-a',
      canvasOpen: true
    })
    useQuotaSnapshotStore.setState({
      muse: { 'acct-a': museSnap(100), 'acct-b': museSnap(25) },
      loadedAt: { 'acct-a': NOW, 'acct-b': NOW }
    })

    await act(async () => {
      root.render(createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip)))
    })

    const hints = allNodes(container).filter((n) => n.attributes['data-testid'] === 'quota-account-hint')
    expect(hints.length).toBeGreaterThanOrEqual(2)
    expect(hints[0]!.textContent).toContain('Recommended: Muse B (75% left)')

    await click(findButton(hints[0]!, (n) => n.attributes['aria-label'] === 'Switch to Muse B'))
    expect(useBotStore.getState().selectedBotId).toBe('muse-b')
    expect(useBotStore.getState().canvasOpen).toBe(false)
  })

  it('renders (Unlimited) without "left" and exposes per-run and progressbar aria-labels (#7)', async () => {
    const museA = bot('muse-a', { name: 'Muse A', accountIds: ['acct-a'], activeAccountId: 'acct-a' })
    const museB = bot('muse-b', { name: 'Muse Unlimited', accountIds: ['acct-b'], activeAccountId: 'acct-b' })
    const unlimited = museSnap(0)
    unlimited.subscription!.usage.state = 'UNLIMITED'
    useBotStore.setState({
      bots: [museA, museB],
      accounts: {
        'acct-a': account('acct-a', 'meta-muse', { label: 'Muse A', status: 'busy' }),
        'acct-b': account('acct-b', 'meta-muse', { label: 'Muse Unlimited', status: 'online' })
      },
      typing: { 'muse-a': true },
      messages: {
        'muse-a': [{ id: 'u1', botId: 'muse-a', accountId: 'acct-a', role: 'user', text: 'Draft', createdAt: Date.now() - 10_000 }]
      }
    })
    useQuotaSnapshotStore.setState({
      muse: { 'acct-a': museSnap(100), 'acct-b': unlimited }
    })

    await act(async () => {
      root.render(createElement('div', null, createElement(LiveRunsPanel), createElement(QuotaOverviewStrip)))
    })

    expect(container.textContent).toContain('Recommended: Muse Unlimited (Unlimited)')
    expect(container.textContent).not.toContain('Unlimited left')
    expect(findButton(container, (n) => n.attributes['aria-label'] === 'Stop Muse A')).toBeDefined()
    expect(findByAttr(container, 'aria-label', 'Quota remaining for Muse A')).toBeDefined()
  })

  it('re-renders only the streaming row across 50 deltas with 15 bots and 5 rooms (#3)', async () => {
    const bots = Array.from({ length: 15 }, (_, i) => bot(`bot-${i}`))
    const accounts = Object.fromEntries(bots.map((b) => [b.activeAccountId, account(b.activeAccountId, 'meta-muse', { status: 'busy' })]))
    const messages = Object.fromEntries(
      bots.map((b) => [
        b.id,
        [{ id: `u-${b.id}`, botId: b.id, accountId: b.activeAccountId, role: 'user' as const, text: `Task ${b.id}`, createdAt: Date.now() - 90_000, delivery: 'sent' as const }]
      ])
    )
    const typing = Object.fromEntries(bots.map((b) => [b.id, true]))
    const rooms = Array.from({ length: 5 }, (_, i) => ({
      id: `room-${i}`,
      title: `Room ${i}`,
      members: [{ botId: `bot-${i}`, name: `Bot-${i}`, accountId: `acct-bot-${i}`, platform: 'meta-muse' as const, cursor: 0 }],
      messages: [{ id: `h-${i}`, author: 'User', text: `Brief ${i}`, createdAt: Date.now() - 90_000 }],
      mode: 'auto' as const,
      limit: 4,
      brief: `Brief ${i}`
    }))
    useBotStore.setState({ bots, accounts, messages, typing })
    useRooms.setState({
      rooms,
      speakers: Object.fromEntries(rooms.map((r) => [r.id, r.members[0]!.name])),
      turnProgress: Object.fromEntries(rooms.map((r) => [r.id, { turn: 1, limit: 4 }]))
    })

    await act(async () => {
      root.render(createElement(LiveRunsPanel))
    })
    renderCounts.rows.clear()

    for (let step = 1; step <= 50; step++) {
      act(() => {
        useBotStore.getState().applyMessageDelta('stream-0', 'bot-0', 'acct-bot-0', `Partial reply ${step} ${'x'.repeat(step)}`)
      })
    }

    expect(renderCounts.rows.get('bot-0')).toBe(50)
    // Room 0 speaks as bot-0, whose Bot object gains unread=1 on the first delta; all other 18 rows never re-render.
    expect(renderCounts.rows.get('room:bot-0') ?? 0).toBeLessThanOrEqual(1)
    for (const [key, count] of renderCounts.rows.entries()) {
      if (key !== 'bot-0' && key !== 'room:bot-0') {
        expect(count, `unexpected re-render of ${key}`).toBe(0)
      }
    }
  })

  it('jumpToLiveRun shows the target conversation without clobbering previous webSessionByBot or double-refreshing (#5)', () => {
    const refreshSpy = vi.spyOn(useBotStore.getState(), 'refreshBotHistory').mockResolvedValue(undefined)
    const prevBot = bot('prev')
    const targetBot = bot('target', { activeSessionId: 'sess-target' })
    useBotStore.setState({
      bots: [prevBot, targetBot],
      accounts: { 'acct-prev': account('acct-prev'), 'acct-target': account('acct-target') },
      selectedBotId: 'prev',
      webSessionOpen: true,
      webSessionByBot: { prev: true, target: true },
      canvasOpen: true
    })

    jumpToLiveRun({
      id: 'bot:target',
      kind: 'bot',
      botId: 'target',
      sessionId: 'sess-target',
      platformId: 'meta-muse',
      accountId: 'acct-target',
      accountLabel: 'Target',
      title: 'Target',
      timingApproximate: false,
      waitingOn: 'running',
      isRunning: true,
      canStop: true,
      canRetry: false
    })

    const state = useBotStore.getState()
    expect(state.selectedBotId).toBe('target')
    expect(state.webSessionOpen).toBe(false)
    expect(state.webSessionByBot.prev).toBe(true)
    expect(refreshSpy.mock.calls.filter(([id]) => id === 'target')).toHaveLength(1)
  })
})
