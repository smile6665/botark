import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePrefsStore } from '@/store/prefsStore'

const env = vi.hoisted(() => {
  const NativeEvent = globalThis.Event
  const NativeEventTarget = globalThis.EventTarget

  const counters = {
    docListeners: new Map<string, number>(),
    mediaListeners: 0,
    intersectionObservers: 0,
    mutationObservers: 0,
    rafIds: new Set<number>(),
    reducedMotion: false,
    hidden: false,
    webgl2Available: false,
    nextRafId: 1
  }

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
    width = 0
    height = 0

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      super()
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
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
    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
        this.dataset[key] = String(value)
      }
    }
    removeAttribute(name: string) { delete this.attributes[name] }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { top: 0, left: 0, right: 36, bottom: 36, width: 36, height: 36, x: 0, y: 0 } }
    /** Mirrors Chromium when WebGL2 / bitmaprenderer are unavailable: returns null. */
    getContext(kind: string): unknown {
      if (kind === 'webgl2' && counters.webgl2Available) return {}
      return null
    }
    override addEventListener(type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (this.nodeType === 9 && typeof cb === 'function') {
        counters.docListeners.set(type, (counters.docListeners.get(type) ?? 0) + 1)
      }
      super.addEventListener(type, cb, options)
    }
    override removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
      if (this.nodeType === 9 && typeof cb === 'function') {
        counters.docListeners.set(type, Math.max(0, (counters.docListeners.get(type) ?? 0) - 1))
      }
      super.removeEventListener(type, cb, options)
    }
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
  Object.assign(doc, {
    documentElement: html,
    body,
    visibilityState: 'visible'
  })
  // `Object.assign` would evaluate a getter; define it so `document.hidden` stays live.
  Object.defineProperty(doc, 'hidden', { get: () => counters.hidden, configurable: true })

  const intersectionInstances: Array<{ trigger: (isIntersecting: boolean) => void; disconnected: boolean }> = []
  class FakeIntersectionObserver {
    private readonly record: { trigger: (isIntersecting: boolean) => void; disconnected: boolean }
    constructor(private readonly cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      counters.intersectionObservers++
      this.record = {
        disconnected: false,
        trigger: (isIntersecting: boolean) => this.cb([{ isIntersecting }])
      }
      intersectionInstances.push(this.record)
    }
    observe(target: FakeNode) {
      // Report on-screen initially, matching a visible element in Chromium.
      queueMicrotask(() => {
        if (!this.record.disconnected && target.isConnected) this.record.trigger(true)
      })
    }
    unobserve() {}
    disconnect() {
      if (!this.record.disconnected) {
        this.record.disconnected = true
        counters.intersectionObservers--
      }
    }
  }

  class FakeMutationObserver {
    private active = true
    constructor(_cb: () => void) { counters.mutationObservers++ }
    observe() {}
    disconnect() {
      if (this.active) {
        this.active = false
        counters.mutationObservers--
      }
    }
  }

  const matchMedia = (query: string) => ({
    media: query,
    get matches() { return query.includes('prefers-reduced-motion') ? counters.reducedMotion : false },
    addEventListener() { counters.mediaListeners++ },
    removeEventListener() { counters.mediaListeners = Math.max(0, counters.mediaListeners - 1) }
  })

  const storage = new Map<string, string>()
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => storage.clear()
  }

  const requestAnimationFrame = (_cb: (t: number) => void) => {
    const id = counters.nextRafId++
    counters.rafIds.add(id)
    return id
  }
  const cancelAnimationFrame = (id: number) => { counters.rafIds.delete(id) }

  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class {},
    Element: FakeNode,
    Node: FakeNode,
    Event: NativeEvent,
    IntersectionObserver: FakeIntersectionObserver,
    MutationObserver: FakeMutationObserver,
    matchMedia,
    localStorage,
    devicePixelRatio: 2,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    requestAnimationFrame,
    cancelAnimationFrame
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
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true
  })

  return { counters, doc, body, intersectionInstances }
})

import { AgentAvatar } from './AgentAvatar'
import { avatarBudget } from './avatarBudget'
import { canAnimateAvatar, reduceWebglAvailability } from './avatarEnvironment'
import { clearAvatarPosterCache } from './BloubAvatarStage'

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByAttr(root: TestNode, name: string, value?: string): TestNode | undefined {
  return allNodes(root).find((node) =>
    node.attributes && Object.hasOwn(node.attributes, name) && (value === undefined || node.attributes[name] === value)
  )
}

function findAllByAttr(root: TestNode, name: string, value?: string): TestNode[] {
  return allNodes(root).filter((node) =>
    node.attributes && Object.hasOwn(node.attributes, name) && (value === undefined || node.attributes[name] === value)
  )
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const originalPrefs = usePrefsStore.getState()
let container: TestNode & { removeChild: (c: unknown) => void }
let root: Root | undefined

beforeEach(() => {
  env.counters.reducedMotion = false
  env.counters.hidden = false
  env.counters.webgl2Available = false
  usePrefsStore.setState({ animatedAvatars: true, locale: 'en' })
  clearAvatarPosterCache()
  container = (env.doc as unknown as { createElement: (t: string) => typeof container }).createElement('div')
  ;(env.body as unknown as { appendChild: (c: unknown) => void }).appendChild(container)
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
      await flush()
    })
    root = undefined
  }
  avatarBudget.reset()
  usePrefsStore.setState({ animatedAvatars: originalPrefs.animatedAvatars, locale: originalPrefs.locale })
})

async function renderAvatar(props: Parameters<typeof AgentAvatar>[0]): Promise<void> {
  root = createRoot(container as unknown as Element)
  await act(async () => {
    root!.render(createElement(AgentAvatar, props))
    await flush()
  })
}

describe('canAnimateAvatar / reduceWebglAvailability', () => {
  it('pauses animation for reduced motion, hidden windows, and offscreen elements', () => {
    expect(canAnimateAvatar({ enabled: true, reducedMotion: false, documentHidden: false, onScreen: true })).toBe(true)
    expect(canAnimateAvatar({ enabled: true, reducedMotion: true, documentHidden: false, onScreen: true })).toBe(false)
    expect(canAnimateAvatar({ enabled: true, reducedMotion: false, documentHidden: true, onScreen: true })).toBe(false)
    expect(canAnimateAvatar({ enabled: true, reducedMotion: false, documentHidden: false, onScreen: false })).toBe(false)
    expect(canAnimateAvatar({ enabled: false, reducedMotion: false, documentHidden: false, onScreen: true })).toBe(false)
  })

  it('falls back permanently on unavailable/error and rides through transient context loss', () => {
    expect(reduceWebglAvailability('webgl', 'ready')).toBe('webgl')
    expect(reduceWebglAvailability('webgl', 'lost')).toBe('webgl')
    expect(reduceWebglAvailability('webgl', 'unavailable')).toBe('fallback')
    expect(reduceWebglAvailability('webgl', 'error')).toBe('fallback')
    expect(reduceWebglAvailability('fallback', 'ready')).toBe('fallback')
  })
})

describe('AgentAvatar rendering & fallbacks', () => {
  it('falls back to the static platform icon when animated avatars are turned off in Settings', async () => {
    usePrefsStore.setState({ animatedAvatars: false })
    await renderAvatar({ botId: 'bot-1', name: 'Muse', platformId: 'meta-muse', state: 'speak', focal: true })

    expect(findByAttr(container, 'data-avatar-renderer', 'static')).toBeDefined()
    expect(findByAttr(container, 'data-avatar-renderer', 'engine')).toBeUndefined()
    expect(container.childNodes.length).toBeGreaterThan(0)
    expect(avatarBudget.webglSlots.requestCount).toBe(0)
    expect(avatarBudget.ticker.running).toBe(false)
  })

  it('keeps a user-uploaded photo and still shows the platform corner badge', async () => {
    await renderAvatar({ botId: 'bot-1', name: 'Muse', platformId: 'grok', avatar: 'data:image/png;base64,AA==' })
    expect(findByAttr(container, 'data-avatar-renderer', 'photo')).toBeDefined()
    expect(findByAttr(container, 'data-avatar-platform', 'grok')).toBeDefined()
  })

  it('falls back silently to an engine SVG frame when WebGL2 is unavailable (focal request)', async () => {
    env.counters.webgl2Available = false
    await renderAvatar({ botId: 'bot-1', name: 'Muse', platformId: 'meta-muse', state: 'speak', focal: true })

    const svg = findByAttr(container, 'data-avatar-renderer', 'engine')
    expect(svg).toBeDefined()
    expect(svg!.attributes['data-avatar-state']).toBe('speak')
    expect(findByAttr(container, 'data-avatar-platform', 'meta-muse')).toBeDefined()
    expect(findAllByAttr(container, 'd').length).toBeGreaterThan(0)
  })

  it('renders a static poster frame (no animation loop) under prefers-reduced-motion', async () => {
    env.counters.reducedMotion = true
    await renderAvatar({ botId: 'bot-2', name: 'Grok', platformId: 'grok', state: 'think', focal: true })

    const svg = findByAttr(container, 'data-avatar-renderer', 'engine')
    expect(svg).toBeDefined()
    expect(svg!.attributes['data-avatar-animating']).toBe('false')
    expect(avatarBudget.ticker.running).toBe(false)
    expect(avatarBudget.ticker.subscriberCount).toBe(0)
  })

  it('does not animate idle list rows even when motion is allowed', async () => {
    await renderAvatar({ botId: 'bot-3', name: 'Dot', platformId: 'dot', state: 'idle' })
    const svg = findByAttr(container, 'data-avatar-renderer', 'engine')
    expect(svg).toBeDefined()
    expect(svg!.attributes['data-avatar-animating']).toBe('false')
    expect(avatarBudget.ticker.running).toBe(false)
  })

  it('pauses engine animation when the document is hidden or the avatar scrolls offscreen', async () => {
    await renderAvatar({ botId: 'bot-4', name: 'Qwen', platformId: 'qwen', state: 'speak' })
    expect(findByAttr(container, 'data-avatar-renderer', 'engine')!.attributes['data-avatar-animating']).toBe('true')
    expect(avatarBudget.ticker.running).toBe(true)

    // Window hidden -> visibilitychange pauses and unsubscribes from the shared ticker.
    await act(async () => {
      env.counters.hidden = true
      ;(env.doc as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent(new Event('visibilitychange'))
      await flush()
    })
    expect(findByAttr(container, 'data-avatar-renderer', 'engine')!.attributes['data-avatar-animating']).toBe('false')
    expect(avatarBudget.ticker.running).toBe(false)

    // Visible again -> resumes.
    await act(async () => {
      env.counters.hidden = false
      ;(env.doc as unknown as { dispatchEvent: (e: Event) => boolean }).dispatchEvent(new Event('visibilitychange'))
      await flush()
    })
    expect(findByAttr(container, 'data-avatar-renderer', 'engine')!.attributes['data-avatar-animating']).toBe('true')

    // Offscreen -> IntersectionObserver pauses.
    const observer = env.intersectionInstances.at(-1)!
    await act(async () => {
      observer.trigger(false)
      await flush()
    })
    expect(findByAttr(container, 'data-avatar-renderer', 'engine')!.attributes['data-avatar-animating']).toBe('false')
    expect(avatarBudget.ticker.running).toBe(false)
  })

  it('is aria-hidden by default and exposes a localized role="img" label when non-decorative', async () => {
    await renderAvatar({ botId: 'bot-5', name: 'Orca', platformId: 'orca', state: 'think' })
    expect(findByAttr(container, 'data-agent-avatar', 'bot-5')!.attributes['aria-hidden']).toBe('true')

    await act(async () => {
      root!.unmount()
      await flush()
    })
    root = undefined

    usePrefsStore.setState({ locale: 'ja' })
    await renderAvatar({ botId: 'bot-5', name: 'Orca', platformId: 'orca', state: 'think', decorative: false })
    const labelled = findByAttr(container, 'data-agent-avatar', 'bot-5')!
    expect(labelled.attributes['aria-hidden']).toBeUndefined()
    expect(labelled.attributes['role']).toBe('img')
    expect(labelled.attributes['aria-label']).toBe('Orca のアバター、思考中')
  })

  it('releases every listener, observer, rAF, ticker timer, and budget slot across 30 mount/unmount cycles', async () => {
    for (let cycle = 0; cycle < 30; cycle++) {
      const cycleContainer = (env.doc as unknown as { createElement: (t: string) => typeof container }).createElement('div')
      ;(env.body as unknown as { appendChild: (c: unknown) => void }).appendChild(cycleContainer)
      const cycleRoot = createRoot(cycleContainer as unknown as Element)
      await act(async () => {
        cycleRoot.render(
          createElement(
            'div',
            null,
            createElement(AgentAvatar, { botId: `bot-${cycle % 6}`, platformId: 'meta-muse', state: 'speak', focal: true, focalPriority: 'room-stage' }),
            createElement(AgentAvatar, { botId: `bot-${(cycle + 1) % 6}`, platformId: 'grok', state: 'think' }),
            createElement(AgentAvatar, { botId: `bot-${(cycle + 2) % 6}`, platformId: 'dot', state: 'listen' })
          )
        )
        await flush()
      })
      await act(async () => {
        cycleRoot.unmount()
        await flush()
      })
    }

    expect(avatarBudget.webglSlots.size).toBe(0)
    expect(avatarBudget.webglSlots.requestCount).toBe(0)
    expect(avatarBudget.engineSlots.size).toBe(0)
    expect(avatarBudget.engineSlots.requestCount).toBe(0)
    expect(avatarBudget.ticker.subscriberCount).toBe(0)
    expect(avatarBudget.ticker.running).toBe(false)
    expect(env.counters.docListeners.get('visibilitychange') ?? 0).toBe(0)
    expect(env.counters.mediaListeners).toBe(0)
    expect(env.counters.intersectionObservers).toBe(0)
    expect(env.counters.mutationObservers).toBe(0)
    expect(env.counters.rafIds.size).toBe(0)
  })
})
