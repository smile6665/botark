import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { clearMotion, rememberMotion } from '@/store/museMotion'
import { usePrefsStore } from '@/store/prefsStore'
import { BotListItem } from '@/components/sidebar/BotListItem'
import { BotList } from '@/components/sidebar/BotList'
import { PlatformAccountsSection, indexBotsByAccount } from '@/components/settings/PlatformAccountsSection'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { RoomInspectorPanel } from '@/rooms/RoomInspectorPanel'
import { useRooms } from '@/rooms/roomStore'
import type { Bot, BotAccount } from '@/types'
import { MusePortrait } from './MusePortrait'

// The fallback character uses a canvas and SVG engine outside this test DOM.
vi.mock('./GrokBotMark', async importOriginal => ({
  ...await importOriginal<typeof import('./GrokBotMark')>(),
  GrokBotMark: () => createElement('span', { 'data-character': true })
}))

const env = vi.hoisted(() => {
  const NativeEvent = globalThis.Event
  const NativeEventTarget = globalThis.EventTarget

  const counters = {
    reducedMotion: false,
    hidden: false,
    videosCreated: 0,
    videoSrcHistory: [] as string[],
    playCalls: 0,
    pauseCalls: 0,
    loadCalls: 0,
    intersectionObservers: 0,
    visibilityListeners: 0
  }
  const mediaListeners = new Set<() => void>()

  class FakeNode extends NativeEventTarget {
    static ELEMENT_NODE = 1
    static TEXT_NODE = 3
    static DOCUMENT_NODE = 9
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
    style: Record<string, unknown> = {}
    muted = false
    loop = false
    playsInline = false
    disablePictureInPicture = false
    private _src = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      super()
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get src(): string {
      return this.attributes['src'] ?? this._src
    }
    set src(next: string) {
      this._src = String(next)
      if (this.tagName === 'VIDEO') counters.videoSrcHistory.push(this._src)
    }
    get isConnected(): boolean {
      let cursor: FakeNode | null = this
      while (cursor) {
        if (cursor.nodeType === 9) return true
        cursor = cursor.parentNode
      }
      return false
    }
    get children(): FakeNode[] { return this.childNodes.filter((c) => c.nodeType === 1) }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
    get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null }
    get textContent(): string {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('')
    }
    set textContent(next: string) {
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }
    appendChild(child: FakeNode): FakeNode {
      child.parentNode?.removeChild(child)
      this.childNodes.push(child)
      child.parentNode = this
      return child
    }
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      child.parentNode?.removeChild(child)
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child)
      child.parentNode = this
      return child
    }
    removeChild(child: FakeNode): FakeNode {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) this.childNodes.splice(idx, 1)
      child.parentNode = null
      return child
    }
    querySelector() { return null }
    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
      if (name === 'src' && this.tagName === 'VIDEO') counters.videoSrcHistory.push(String(value))
    }
    removeAttribute(name: string) { delete this.attributes[name] }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    play(): Promise<void> {
      counters.playCalls++
      return Promise.resolve()
    }
    pause() {
      counters.pauseCalls++
    }
    load() {
      counters.loadCalls++
    }
    override addEventListener(type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (this.nodeType === 9 && type === 'visibilitychange') counters.visibilityListeners++
      super.addEventListener(type, cb, options)
    }
    override removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      if (this.nodeType === 9 && type === 'visibilitychange') {
        counters.visibilityListeners = Math.max(0, counters.visibilityListeners - 1)
      }
      super.removeEventListener(type, cb, options)
    }
    createElement(tag: string): FakeNode {
      if (tag.toLowerCase() === 'video') counters.videosCreated++
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }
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
  Object.assign(doc, { documentElement: html, body, visibilityState: 'visible' })
  Object.defineProperty(doc, 'hidden', { get: () => counters.hidden, configurable: true })

  const observers = new Set<(entries: Array<{ isIntersecting: boolean }>) => void>()
  class FakeIntersectionObserver {
    private active = true
    constructor(private cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      observers.add(cb)
      counters.intersectionObservers++
    }
    observe() {}
    unobserve() {}
    disconnect() {
      if (this.active) {
        this.active = false
        observers.delete(this.cb)
        counters.intersectionObservers--
      }
    }
  }

  const matchMedia = (query: string) => ({
    media: query,
    get matches() { return query.includes('prefers-reduced-motion') ? counters.reducedMotion : false },
    addEventListener(type: string, cb: () => void) {
      if (type === 'change' && query.includes('prefers-reduced-motion')) mediaListeners.add(cb)
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === 'change' && query.includes('prefers-reduced-motion')) mediaListeners.delete(cb)
    }
  })

  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => storage.clear()
  }

  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class {},
    Element: FakeNode,
    Node: FakeNode,
    Event: NativeEvent,
    IntersectionObserver: FakeIntersectionObserver,
    matchMedia,
    localStorage
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    IntersectionObserver: FakeIntersectionObserver,
    IS_REACT_ACT_ENVIRONMENT: true
  })

  return {
    counters,
    doc,
    body,
    intersect(isIntersecting: boolean) {
      for (const notify of observers) notify([{ isIntersecting }])
    },
    mediaListeners,
    setReducedMotion(next: boolean) {
      counters.reducedMotion = next
      for (const listener of [...mediaListeners]) listener()
    }
  }
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  src: string
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findTag(root: TestNode, tag: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === tag.toUpperCase())
}

const POSTER = 'data:image/png;base64,POSTER'
const IDLE_CLIP = 'data:video/mp4;base64,IDLE'
const WORKING_CLIP = 'data:video/mp4;base64,WORKING'

function seedMuseBot(): Bot {
  const bot: Bot = {
    id: 'bot_muse',
    name: 'Muse',
    emoji: '',
    description: '',
    platformId: 'meta-muse',
    groupId: 'g1',
    accountIds: ['acc_muse'],
    activeAccountId: 'acc_muse',
    avatar: POSTER,
    avatarMode: 'muse',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
  useBotStore.setState({ bots: [bot], selectedBotId: bot.id, messages: {}, typing: {}, activity: {} })
  return bot
}

let container: TestNode
let root: Root | undefined

beforeEach(() => {
  env.counters.reducedMotion = false
  env.counters.hidden = false
  env.counters.videosCreated = 0
  env.counters.videoSrcHistory.length = 0
  env.counters.playCalls = 0
  env.counters.pauseCalls = 0
  env.counters.loadCalls = 0
  env.counters.intersectionObservers = 0
  env.counters.visibilityListeners = 0
  clearMotion()
  seedMuseBot()
  container = (env.doc as unknown as { createElement: (t: string) => TestNode }).createElement('div')
  ;(env.body as unknown as { appendChild: (c: unknown) => void }).appendChild(container)
  root = createRoot(container as unknown as Element)
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = undefined
  }
  ;(container as unknown as { parentNode: { removeChild: (c: unknown) => void } | null }).parentNode?.removeChild(container)
  clearMotion()
  flushWorkspacePersistence()
})

async function renderPortrait(working: boolean): Promise<void> {
  await act(async () => {
    root!.render(createElement(MusePortrait, { id: 'bot_muse', poster: POSTER, working, className: 'avatar' }))
  })
}

async function dispatchError(node: TestNode): Promise<void> {
  await act(async () => {
    ;(node as unknown as EventTarget).dispatchEvent(new Event('error'))
  })
}

it('shows the active Muse portrait only on its own account row', async () => {
  const bot = { ...useBotStore.getState().bots[0]!, accountIds: ['acc_muse', 'secondary'] }
  const accounts: BotAccount[] = bot.accountIds.map(id => ({
    id, platformId: 'meta-muse', displayName: id, handle: '@' + id, status: 'online'
  }))
  useBotStore.setState({ bots: [bot] })
  rememberMotion(bot.id, bot.activeAccountId, { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP } })
  await act(async () => {
    root!.render(createElement(PlatformAccountsSection, {
      tab: 'muse-accounts', accountsByPlatform: new Map([[bot.platformId, accounts]]),
      botsByAccountId: indexBotsByAccount([bot]), credentialRevision: 0,
      activity: { busy: false, setBusy: vi.fn(), setHint: vi.fn(), setError: vi.fn() },
      proxyPool: { pool: [], accountProxies: {}, refresh: vi.fn(), assignMuseProxies: vi.fn() },
      dot: { dotMetaMap: {}, refresh: vi.fn() }
    }))
  })
  const rows = allNodes(container).filter(node => node.nodeName === 'LI')
  expect(rows.length).toBe(2)
  expect(findTag(rows[0]!, 'video')?.src).toBe(IDLE_CLIP)
  expect(findTag(rows[1]!, 'video')).toBeUndefined()
  expect(findTag(rows[1]!, 'img')?.src).not.toBe(POSTER)
})

describe('Muse room portraits', () => {
  function restoreRoom(snapshot: string) {
    const bot = useBotStore.getState().bots[0]!
    const member = {
      botId: bot.id, accountId: bot.activeAccountId, name: bot.name, cursor: 0,
      ...(snapshot === 'stale' ? { platform: 'dot' } : {})
    }
    rememberMotion(bot.id, bot.activeAccountId, {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    const merge = useRooms.persist.getOptions().merge!
    return merge({
      rooms: [{ id: 'legacy', title: 'Room', members: [member], messages: [], mode: 'auto', limit: 6, brief: '' }]
    }, useRooms.getState()).rooms[0]!
  }

  it('renders the inspector member and cluster when an older room lacks the platform', async () => {
    const room = restoreRoom('missing')
    await act(async () => {
      root!.render(createElement(RoomInspectorPanel, { room }))
    })
    const videos = allNodes(container).filter(node => node.nodeName === 'VIDEO')
    expect(videos.map(video => video.src)).toEqual([IDLE_CLIP, IDLE_CLIP])
  })

  it.each(['stale', 'missing'])('uses the bot platform when the saved member platform is %s', async (snapshot) => {
    const { members } = restoreRoom(snapshot)
    const renderCluster = async (speakingName?: string) => {
      await act(async () => {
        root!.render(createElement(RoomAvatarCluster, { members, speakingName }))
      })
    }
    await renderCluster()
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    await renderCluster(members[0]!.name)
    expect(findTag(container, 'video')?.src).toBe(WORKING_CLIP)
  })
})

describe('Muse sidebar portraits', () => {
  it.each(['expanded', 'collapsed', 'pinned'])('tracks activity.busy through BotList in %s layout', async layout => {
    const bot = useBotStore.getState().bots[0]!
    rememberMotion(bot.id, bot.activeAccountId, { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP, working: WORKING_CLIP } })
    useBotStore.setState({
      groups: [{ id: bot.groupId, name: 'Bots' }], collapsedGroups: {}, sidebarCollapsed: layout === 'collapsed',
      bots: [{ ...bot, pinned: layout === 'pinned' }]
    })
    await act(async () => { root!.render(createElement(BotList)) })
    expect(env.counters.videosCreated).toBe(1)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    expect(allNodes(container).some(node => node.attributes.role === 'dialog')).toBe(false)
    await act(async () => {
      useBotStore.setState({ activity: { [bot.activeAccountId]: { busy: true, text: null, emoji: null, code: 'working' } } })
    })
    expect(findTag(container, 'video')?.src).toBe(WORKING_CLIP)
    await act(async () => { useBotStore.setState({ activity: {} }) })
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
  })

  it.each(['expanded', 'collapsed', 'pinned'] as const)('switches clips in the %s row with the editor closed', async (layout) => {
    const bot = useBotStore.getState().bots[0]!
    rememberMotion(bot.id, bot.activeAccountId, {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    const renderRow = async (typing: boolean) => {
      await act(async () => {
        root!.render(createElement(BotListItem, {
          bot, layout, status: 'online', typing, last: undefined, selected: false, onSelect: () => {}
        }))
      })
    }
    await renderRow(false)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    await renderRow(true)
    expect(findTag(container, 'video')?.src).toBe(WORKING_CLIP)
    await renderRow(false)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
  })
})

describe('MusePortrait playback fallback', () => {
  it('ignores a delayed working error after switching to idle', async () => {
    rememberMotion('bot_muse', 'acc_muse', { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP, working: WORKING_CLIP } })
    await renderPortrait(true)
    const working = findTag(container, 'video')!
    await renderPortrait(false)
    await dispatchError(working)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    expect(findTag(container, 'video') === working).toBe(false)
  })

  it('does not inherit failures from another bot using the same clips', async () => {
    const bot = useBotStore.getState().bots[0]!
    useBotStore.setState({ bots: [bot, { ...bot, id: 'other' }] })
    for (const id of [bot.id, 'other']) rememberMotion(id, bot.activeAccountId, { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP } })
    await renderPortrait(false)
    await dispatchError(findTag(container, 'video')!)
    expect(findTag(container, 'img')?.src).toBe(POSTER)
    await act(async () => { root!.render(createElement(MusePortrait, { id: 'other', poster: POSTER, className: 'avatar' })) })
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
  })

  it('waits for intersection and pauses when leaving the viewport', async () => {
    rememberMotion('bot_muse', 'acc_muse', { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP } })
    await renderPortrait(false)
    expect(env.counters.playCalls).toBe(0)
    env.intersect(false)
    expect(env.counters.playCalls).toBe(0)
    env.intersect(true)
    expect(env.counters.playCalls).toBe(1)
    const pauses = env.counters.pauseCalls
    env.intersect(false)
    expect(env.counters.pauseCalls).toBeGreaterThan(pauses)
  })

  it('settles on the still image without ping-ponging when both working and idle clips fail', async () => {
    rememberMotion('bot_muse', 'acc_muse', {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    await renderPortrait(true)

    const first = findTag(container, 'video')
    expect(first?.src).toBe(WORKING_CLIP)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP])

    await dispatchError(first!)
    const second = findTag(container, 'video')
    expect(second?.src).toBe(IDLE_CLIP)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP, IDLE_CLIP])

    await dispatchError(second!)
    expect(findTag(container, 'video')).toBeUndefined()
    expect(findTag(container, 'img')?.src).toBe(POSTER)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP, IDLE_CLIP])
    expect(env.counters.intersectionObservers).toBe(0)
    expect(env.counters.visibilityListeners).toBe(0)

    const playsAfterFailure = env.counters.playCalls
    // Toggling working or firing stale errors must never reload a broken clip.
    await renderPortrait(false)
    await renderPortrait(true)
    await dispatchError(first!)
    await dispatchError(second!)
    expect(findTag(container, 'video')).toBeUndefined()
    expect(findTag(container, 'img')?.src).toBe(POSTER)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP, IDLE_CLIP])
    expect(env.counters.playCalls).toBe(playsAfterFailure)
  })

  it('falls back to the idle clip when the working clip fails and keeps it across working toggles', async () => {
    rememberMotion('bot_muse', 'acc_muse', {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    await renderPortrait(true)
    await dispatchError(findTag(container, 'video')!)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP, IDLE_CLIP])

    await renderPortrait(false)
    await renderPortrait(true)
    expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    expect(env.counters.videoSrcHistory).toEqual([WORKING_CLIP, IDLE_CLIP])
  })

  it('retries playback when fresh clip URLs replace the failed ones', async () => {
    rememberMotion('bot_muse', 'acc_muse', {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    await renderPortrait(true)
    await dispatchError(findTag(container, 'video')!)
    await dispatchError(findTag(container, 'video')!)
    expect(findTag(container, 'img')?.src).toBe(POSTER)

    const nextWorking = 'data:video/mp4;base64,WORKING_V2'
    await act(async () => {
      rememberMotion('bot_muse', 'acc_muse', {
        avatarDataUrl: POSTER,
        motion: { idle: 'data:video/mp4;base64,IDLE_V2', working: nextWorking }
      })
    })
    expect(findTag(container, 'video')?.src).toBe(nextWorking)
  })
})

describe('MusePortrait reduced motion', () => {
  it('normalizes unknown persisted motion without resetting other preferences', () => {
    const merge = usePrefsStore.persist.getOptions().merge!
    const next = merge({ motion: 'invalid', theme: 'dark', locale: 'ja' }, usePrefsStore.getState())
    expect(next).toMatchObject({ motion: 'system', theme: 'dark', locale: 'ja' })
  })

  it('responds to changes in the app motion preference', async () => {
    const { motion, setMotion } = usePrefsStore.getState()
    rememberMotion('bot_muse', 'acc_muse', { avatarDataUrl: POSTER, motion: { idle: IDLE_CLIP } })
    await renderPortrait(false)
    try {
      await act(async () => setMotion('reduced'))
      expect(findTag(container, 'video')).toBeUndefined()
      expect(findTag(container, 'img')?.src).toBe(POSTER)
      await act(async () => setMotion('smooth'))
      expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
      expect(env.mediaListeners.size).toBe(0)
      await act(async () => env.setReducedMotion(true))
      await act(async () => setMotion('system'))
      expect(findTag(container, 'img')?.src).toBe(POSTER)
      await act(async () => env.setReducedMotion(false))
      expect(findTag(container, 'video')?.src).toBe(IDLE_CLIP)
    } finally {
      await act(async () => setMotion(motion))
    }
  })

  it('renders the still image instead of auto-playing video under prefers-reduced-motion', async () => {
    env.counters.reducedMotion = true
    rememberMotion('bot_muse', 'acc_muse', {
      avatarDataUrl: POSTER,
      motion: { idle: IDLE_CLIP, working: WORKING_CLIP }
    })
    await renderPortrait(true)

    expect(findTag(container, 'video')).toBeUndefined()
    expect(findTag(container, 'img')?.src).toBe(POSTER)
    expect(env.counters.videosCreated).toBe(0)
    expect(env.counters.playCalls).toBe(0)
    expect(env.counters.intersectionObservers).toBe(0)

    await act(async () => {
      env.setReducedMotion(false)
    })
    expect(findTag(container, 'video')?.src).toBe(WORKING_CLIP)
    env.intersect(true)
    expect(env.counters.playCalls).toBeGreaterThan(0)

    const pausesBefore = env.counters.pauseCalls
    await act(async () => {
      env.setReducedMotion(true)
    })
    expect(findTag(container, 'video')).toBeUndefined()
    expect(findTag(container, 'img')?.src).toBe(POSTER)
    expect(env.counters.pauseCalls).toBeGreaterThan(pausesBefore)
    expect(env.counters.intersectionObservers).toBe(0)
    expect(env.counters.visibilityListeners).toBe(0)
  })
})
