import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { outboxQueueKey, type OutboxTarget } from '@shared/outbox'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'
import { BotOutboxPanel, OutboxQueueCard, RoomOutboxPanel } from './OutboxPanel'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key: string
    shiftKey: boolean
    metaKey: boolean
    ctrlKey: boolean
    isComposing: boolean

    constructor(
      type: string,
      init: { bubbles?: boolean; key?: string; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean } = {}
    ) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.shiftKey = init.shiftKey ?? false
      this.metaKey = init.metaKey ?? false
      this.ctrlKey = init.ctrlKey ?? false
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
    private currentValue = ''
    private currentDefaultValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get defaultValue(): string {
      return this.currentDefaultValue
    }
    set defaultValue(next: string) {
      this.currentDefaultValue = String(next)
      if (this.tagName === 'TEXTAREA') this.currentValue = this.currentDefaultValue
    }
    get value(): string {
      return this.currentValue
    }
    set value(next: string) {
      this.currentValue = String(next)
    }
    get textContent(): string {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('')
    }
    set textContent(next: string) {
      for (const c of this.childNodes) c.parentNode = null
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
    focus() {
      ;(this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this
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
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    CompositionEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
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

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  disabled: boolean
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((n) => n.attributes?.['aria-label'] === label)
}

function findAllByLabel(root: TestNode, label: string): TestNode[] {
  return allNodes(root).filter((n) => n.attributes?.['aria-label'] === label)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(node: TestNode, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set
  await act(async () => {
    setter?.call(node, value)
  })
  await fire(node, 'input')
}

const target: OutboxTarget = { kind: 'bot', botId: 'bot-1', accountId: 'acc-1' }
const key = outboxQueueKey(target)

describe('OutboxPanel UI', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(async () => {
    usePrefsStore.setState({ locale: 'en' })
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    await useOutboxStore.getState().enqueue({ id: 'out_1', target, text: 'First follow-up' })
    await useOutboxStore.getState().enqueue({ id: 'out_2', target, text: 'Second follow-up' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    usePrefsStore.setState({ locale: originalLocale })
    vi.restoreAllMocks()
  })

  it('renders queued, paused, sending, and error states with accessible controls', async () => {
    const queue = useOutboxStore.getState().queues[key]!
    const tr = (k: string, vars?: Record<string, string | number>) => translate('en', k, vars)
    const html = renderToStaticMarkup(createElement(OutboxQueueCard, { queue, tr }))
    expect(html).toContain('Queued follow-ups')
    expect(html).toContain('2 queued')
    expect(html).toContain('aria-label="Send now"')
    expect(html).toContain('aria-label="Move up"')
    expect(html).toContain('aria-label="Move down"')
    expect(html).toContain('aria-label="Edit follow-up"')
    expect(html).toContain('aria-label="Delete follow-up"')
    expect(html).toContain('aria-label="Pause queue"')
    expect(html).toContain('aria-expanded="true"')

    await useOutboxStore.getState().pause(key, 'stopped')
    const pausedQueue = useOutboxStore.getState().queues[key]!
    const pausedHtml = renderToStaticMarkup(createElement(OutboxQueueCard, { queue: pausedQueue, tr }))
    expect(pausedHtml).toContain('Paused: stopped by user')
    expect(pausedHtml).toContain('aria-label="Resume queue"')
  })

  it('supports pause/resume, reorder, edit (Enter/Escape), Send now, and delete end to end', async () => {
    await act(async () => {
      root.render(createElement(BotOutboxPanel, { botId: 'bot-1', accountId: 'acc-1' }))
    })
    expect(container.textContent).toContain('First follow-up')

    await fire(findByLabel(container, 'Pause queue')!, 'click')
    expect(useOutboxStore.getState().queues[key]?.paused?.reason).toBe('manual')
    expect(container.textContent).toContain('Paused manually')

    await fire(findByLabel(container, 'Resume queue')!, 'click')
    expect(useOutboxStore.getState().queues[key]?.paused).toBeUndefined()

    // Reorder second item up.
    const moveUps = findAllByLabel(container, 'Move up')
    expect(moveUps[0]?.disabled).toBe(true)
    await fire(moveUps[1]!, 'click')
    expect(useOutboxStore.getState().queues[key]?.items.map((i) => i.id)).toEqual(['out_2', 'out_1'])

    // Edit head item and save with Enter.
    await fire(findAllByLabel(container, 'Edit follow-up')[0]!, 'click')
    const editArea = findByLabel(container, 'Edit follow-up')!
    expect(editArea.value).toBe('Second follow-up')
    await typeInto(editArea, 'Second (edited)')
    await fire(editArea, 'keydown', { key: 'Enter' })
    expect(useOutboxStore.getState().queues[key]?.items[0]?.text).toBe('Second (edited)')

    // Edit then Escape cancels without mutating.
    await fire(findAllByLabel(container, 'Edit follow-up')[0]!, 'click')
    const editArea2 = findByLabel(container, 'Edit follow-up')!
    await typeInto(editArea2, 'Discard me')
    await fire(editArea2, 'keydown', { key: 'Escape' })
    expect(useOutboxStore.getState().queues[key]?.items[0]?.text).toBe('Second (edited)')

    // Send now promotes tail item and unpauses.
    await act(async () => {
      await useOutboxStore.getState().pause(key, 'stopped')
    })
    await fire(findAllByLabel(container, 'Send now')[1]!, 'click')
    expect(useOutboxStore.getState().queues[key]?.paused).toBeUndefined()
    expect(useOutboxStore.getState().queues[key]?.items.map((i) => i.id)).toEqual(['out_1', 'out_2'])
    expect(useOutboxStore.getState().isForceSend('out_1')).toBe(true)

    // Delete tail item.
    await fire(findAllByLabel(container, 'Delete follow-up')[1]!, 'click')
    expect(useOutboxStore.getState().queues[key]?.items.map((i) => i.id)).toEqual(['out_1'])
  })

  it('keeps RoomOutboxPanel stable under unrelated store updates without React #185 loops', async () => {
    const roomTarget: OutboxTarget = { kind: 'room-member', roomId: 'room-1', memberBotId: 'bot-2' }
    await useOutboxStore.getState().enqueue({ id: 'out_r1', target: roomTarget, text: '@Beta check' })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await act(async () => {
      root.render(createElement(RoomOutboxPanel, { roomId: 'room-1' }))
    })
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        useOutboxStore.setState({ error: `unrelated-${i}` })
      })
    }
    expect(container.textContent).toContain('@bot-2')
    expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('#185'))).toBe(false)
  })

  it('surfaces localized waiting-for-conversation and waiting-for-account banners when the bot switches away', async () => {
    const bot: Bot = {
      id: 'bot-1',
      name: 'Muse',
      emoji: '',
      description: '',
      platformId: 'meta-muse',
      groupId: 'g1',
      accountIds: ['acc-1', 'acc-2'],
      activeAccountId: 'acc-1',
      activeSessionId: 'sess-1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
    useBotStore.setState({ bots: [bot], conversationEpochs: {} })
    const epoch = useBotStore.getState().getConversationEpoch(bot.id)
    await act(async () => {
      await useOutboxStore.getState().enqueue(
        { id: 'out_sess1', target: { kind: 'bot', botId: 'bot-1', accountId: 'acc-1', sessionId: 'sess-1' }, text: 'For sess-1' },
        { draftEpoch: epoch }
      )
    })

    // Switch to New Chat (activeSessionId undefined).
    useBotStore.setState((s) => ({ bots: [{ ...s.bots[0]!, activeSessionId: undefined }] }))
    await act(async () => {
      root.render(createElement(BotOutboxPanel, { botId: 'bot-1', accountId: 'acc-1' }))
    })
    expect(container.textContent).toContain('Waiting for conversation: switch back to the original chat to send')

    // Switch back to sess-1 but on another account -> waiting for account.
    await act(async () => {
      useBotStore.setState((s) => ({ bots: [{ ...s.bots[0]!, activeSessionId: 'sess-1', activeAccountId: 'acc-2' }] }))
    })
    expect(container.textContent).toContain('Waiting for account: switch back to the original account to send')

    // Restore original account + conversation -> banner clears.
    await act(async () => {
      useBotStore.setState({ bots: [bot] })
    })
    expect(container.textContent).not.toContain('Waiting for')
  })
})
