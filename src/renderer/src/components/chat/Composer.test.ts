import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { Composer } from './Composer'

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
    isComposing: boolean
    shiftKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    clipboardData?: { files: File[] }

    constructor(type: string, init: { key?: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; bubbles?: boolean; clipboardData?: { files: File[] } } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
      this.keyCode = init.keyCode ?? 0
      this.isComposing = init.isComposing ?? false
      this.shiftKey = init.shiftKey ?? false
      this.ctrlKey = init.ctrlKey ?? false
      this.metaKey = init.metaKey ?? false
      this.clipboardData = init.clipboardData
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
    maxLength = -1
    scrollHeight = 32
    selectionStart = 0
    selectionEnd = 0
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

    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }

    click() {
      this.dispatchEvent(new FakeEvent('click'))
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

vi.mock('@/rooms/WorkspaceTools', () => ({
  WorkspaceTools: () => null
}))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  disabled: boolean
  selectionStart: number
  selectionEnd: number
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label || node.attributes?.title === label)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(textarea: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set
  setter?.call(textarea, text)
  textarea.selectionStart = text.length
  textarea.selectionEnd = text.length
  await fire(textarea, 'input')
}

function makeBot(platformId: Bot['platformId']): Bot {
  return {
    id: `bot_${platformId}`,
    name: platformId === 'gemini-web' ? 'Gemini Web' : 'Muse',
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: ['acc_1'],
    activeAccountId: 'acc_1',
    activeSessionId: 'sess_1',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(platformId: Bot['platformId']): BotAccount {
  return { id: 'acc_1', platformId, status: 'online', handle: '@user', displayName: 'User' }
}

describe('Composer interactions', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ replyingTo: {} })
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
    vi.unstubAllGlobals()
  })

  it('keeps the Stop generating button available while the user types a draft during streaming', async () => {
    const bot = makeBot('meta-muse')
    const onCancel = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: makeAccount('meta-muse'),
        typing: true,
        onSend: vi.fn(),
        onCancel,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    expect(findByLabel(container, 'Stop generating')).toBeDefined()

    await typeInto(textarea, 'Drafting a follow-up while it streams')

    const stop = findByLabel(container, 'Stop generating')
    expect(stop).toBeDefined()
    await fire(stop!, 'click')
    expect(onCancel).toHaveBeenCalledOnce()
    expect(textarea.value).toBe('Drafting a follow-up while it streams')
  })

  it('accepts pasted images on Gemini Web and sends them with the prompt', async () => {
    const bot = makeBot('gemini-web')
    const onSend = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: makeAccount('gemini-web'),
        onSend,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await typeInto(textarea, 'Please analyze this screenshot')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['png-bytes'], 'screenshot.png', { type: 'image/png' })] }
    })

    expect(container.textContent).toContain('screenshot.png')
    const send = findByLabel(container, 'Send message')!
    expect(send.disabled).toBe(false)

    await fire(send, 'click')
    expect(onSend).toHaveBeenCalledExactlyOnceWith('Please analyze this screenshot', [
      expect.objectContaining({ name: 'screenshot.png', mimeType: 'image/png', dataBase64: 'cG5nLWJ5dGVz' })
    ])
    expect(textarea.value).toBe('')
    expect(container.textContent).not.toContain('screenshot.png')
  })

  it('flags unsupported file types on Gemini Web and never wipes the draft until removed', async () => {
    const bot = makeBot('gemini-web')
    const onSend = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: makeAccount('gemini-web'),
        onSend,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await typeInto(textarea, 'Summarize this PDF')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' })] }
    })

    expect(container.textContent).toContain('report.pdf')
    expect(container.textContent).toContain('Gemini Web supports PNG, JPEG, WebP, and GIF images only')
    const send = findByLabel(container, 'Send message')!
    expect(send.disabled).toBe(true)

    await fire(textarea, 'keydown', { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe('Summarize this PDF')
    expect(container.textContent).toContain('report.pdf')

    await fire(findByLabel(container, 'Remove report.pdf')!, 'click')
    expect(findByLabel(container, 'Send message')!.disabled).toBe(false)
  })

  it('reads the latest bot.platformId on re-render and revalidates staged attachments for Gemini Web and Orca', async () => {
    const onSend = vi.fn()
    const renderWith = (platformId: Bot['platformId']) => {
      root.render(createElement(Composer, {
        bot: { ...makeBot(platformId), id: 'bot_same', name: 'Agent' },
        account: { ...makeAccount(platformId), id: 'acc_1' },
        onSend,
        onConnect: vi.fn()
      }))
    }
    await act(async () => {
      renderWith('meta-muse')
    })
    const textarea = findByLabel(container, 'Message Agent')!
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['pdf'], 'staged.pdf', { type: 'application/pdf' })] }
    })
    expect(findByLabel(container, 'Send message')!.disabled).toBe(false)

    await act(async () => {
      renderWith('gemini-web')
    })
    expect(container.textContent).toContain('Gemini Web supports PNG, JPEG, WebP, and GIF images only')
    expect(findByLabel(container, 'Send message')!.disabled).toBe(true)

    await fire(findByLabel(container, 'Remove staged.pdf')!, 'click')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['png-bytes'], 'after-switch.png', { type: 'image/png' })] }
    })
    expect(findByLabel(container, 'Send message')!.disabled).toBe(false)

    await act(async () => {
      renderWith('orca')
    })
    expect(container.textContent).toContain('Orca does not support direct attachments yet')
    expect(findByLabel(container, 'Send message')!.disabled).toBe(true)
  })

  it('re-localizes Gemini Web attachment chip errors when the app locale changes', async () => {
    const bot = makeBot('gemini-web')
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: makeAccount('gemini-web'),
        onSend: vi.fn(),
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['plain'], 'localized.txt', { type: 'text/plain' })] }
    })
    expect(container.textContent).toContain('Gemini Web supports PNG, JPEG, WebP, and GIF images only')

    await act(async () => {
      usePrefsStore.getState().setLocale('zh')
    })
    expect(container.textContent).toContain('Gemini 网页版仅支持 PNG、JPEG、WebP、GIF 图片')
    expect(container.textContent).not.toContain('Gemini Web supports PNG, JPEG, WebP, and GIF images only')

    await act(async () => {
      usePrefsStore.getState().setLocale('en')
    })
    expect(container.textContent).toContain('Gemini Web supports PNG, JPEG, WebP, and GIF images only')
  })

  it('does not send on IME composition Enter but sends on regular Enter for supported platforms', async () => {
    const bot = makeBot('meta-muse')
    const onSend = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: makeAccount('meta-muse'),
        onSend,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, '你好')
    await fire(textarea, 'compositionstart')
    await fire(textarea, 'keydown', { key: 'Enter', isComposing: true })
    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 229 })
    await fire(textarea, 'compositionend')
    expect(onSend).not.toHaveBeenCalled()

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onSend).toHaveBeenCalledExactlyOnceWith('你好', [])
    expect(textarea.value).toBe('')
  })

  it('keeps attachment staging, removal, and sending working under React StrictMode effect remounts', async () => {
    const bot = makeBot('meta-muse')
    const onSend = vi.fn()
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Composer, {
        bot,
        account: makeAccount('meta-muse'),
        onSend,
        onConnect: vi.fn()
      })))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'StrictMode draft')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['png-bytes'], 'strict.png', { type: 'image/png' })] }
    })

    expect(container.textContent).toContain('strict.png')
    const send = findByLabel(container, 'Send message')!
    expect(send.disabled).toBe(false)

    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['plain'], 'second.txt', { type: 'text/plain' })] }
    })
    expect(container.textContent).toContain('second.txt')
    await fire(findByLabel(container, 'Remove second.txt')!, 'click')
    expect(container.textContent).not.toContain('second.txt')
    expect(container.textContent).toContain('strict.png')

    await fire(send, 'click')
    expect(onSend).toHaveBeenCalledOnce()
    expect(onSend.mock.calls[0]![0]).toBe('StrictMode draft')
    expect(onSend.mock.calls[0]![1]).toMatchObject([{ name: 'strict.png', dataBase64: 'cG5nLWJ5dGVz' }])
    expect(textarea.value).toBe('')
    expect(container.textContent).not.toContain('strict.png')
  })

  it('queues follow-ups on Enter when the account is offline instead of dropping the draft', async () => {
    const bot = makeBot('meta-muse')
    const onSend = vi.fn()
    const onQueue = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'offline' },
        onSend,
        onQueue,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Send this once reconnected')
    expect(findByLabel(container, 'Send message')).toBeUndefined()

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    expect(onQueue).toHaveBeenCalledExactlyOnceWith('Send this once reconnected', [])
    expect(textarea.value).toBe('')
  })

  it('keeps primary Send for intentional Muse supersede while offering an explicit Queue follow-up when busy', async () => {
    const bot = makeBot('meta-muse')
    const onSend = vi.fn()
    const onQueue = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'busy' },
        typing: true,
        busy: true,
        onSend,
        onQueue,
        onCancel: vi.fn(),
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Hold for after this turn')

    await fire(findByLabel(container, 'Queue follow-up')!, 'click')
    expect(onQueue).toHaveBeenCalledExactlyOnceWith('Hold for after this turn', [])
    expect(onSend).not.toHaveBeenCalled()

    await typeInto(textarea, 'Actually supersede now')
    await fire(findByLabel(container, 'Send message')!, 'click')
    expect(onSend).toHaveBeenCalledExactlyOnceWith('Actually supersede now', [])
    expect(onQueue).toHaveBeenCalledTimes(1)
  })

  it('disables direct Send and routes Enter to Queue follow-up when Gemini Web is busy', async () => {
    const bot = makeBot('gemini-web')
    const onSend = vi.fn()
    const onQueue = vi.fn()
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('gemini-web'), status: 'busy' },
        typing: true,
        busy: true,
        onSend,
        onQueue,
        onCancel: vi.fn(),
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, `Message ${bot.name}`)!
    await typeInto(textarea, 'Wait until current turn finishes')

    expect(findByLabel(container, 'Send message')!.disabled).toBe(true)
    expect(findByLabel(container, 'Queue follow-up')!.disabled).toBe(false)

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    expect(onQueue).toHaveBeenCalledExactlyOnceWith('Wait until current turn finishes', [])
  })

  it('preserves offline draft and 5 MB PNG when attachments exceed outbox size limits and shows an inline error', async () => {
    const bot = makeBot('meta-muse')
    const onSend = vi.fn()
    const onQueue = vi.fn(async () => ({ ok: false, error: 'Attachments are too large to queue' }))
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'offline' },
        onSend,
        onQueue,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Analyze this large screenshot')
    class InstantReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      readAsDataURL() {
        this.result = `data:image/png;base64,${'A'.repeat(7 * 1024 * 1024)}`
        this.onload?.()
      }
    }
    vi.stubGlobal('FileReader', InstantReader)
    const largeFile = new File(['png'], 'large.png', { type: 'image/png' })
    vi.spyOn(largeFile, 'size', 'get').mockReturnValue(5 * 1024 * 1024)
    await fire(textarea, 'paste', {
      clipboardData: { files: [largeFile] }
    })
    expect(container.textContent).toContain('large.png')
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).not.toContain('Reading attachment…'), { timeout: 5000 })
    })

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe('Analyze this large screenshot')
    expect(container.textContent).toContain('large.png')
    expect(container.textContent).toMatch(/too large to queue/i)
  })

  it('preserves busy draft and 9 images on Ctrl+Enter when attachment count exceeds outbox limits', async () => {
    const bot = makeBot('gemini-web')
    const onQueue = vi.fn(async () => ({ ok: false, error: 'Too many attachments' }))
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('gemini-web'), status: 'busy' },
        typing: true,
        busy: true,
        onSend: vi.fn(),
        onQueue,
        onCancel: vi.fn(),
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await typeInto(textarea, 'Compare these nine screenshots')
    const files = Array.from({ length: 9 }, (_, i) => new File(['png'], `shot-${i + 1}.png`, { type: 'image/png' }))
    await fire(textarea, 'paste', { clipboardData: { files } })
    expect(container.textContent).toContain('shot-9.png')

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13, ctrlKey: true })
    expect(textarea.value).toBe('Compare these nine screenshots')
    expect(container.textContent).toContain('shot-1.png')
    expect(container.textContent).toContain('shot-9.png')
    expect(container.textContent).toMatch(/up to 8 attachments/i)
  })

  it('keeps draft and attachments when onQueue rejects, clears error on edit, and only clears after confirmed enqueue', async () => {
    const bot = makeBot('meta-muse')
    const onQueue = vi
      .fn<() => Promise<{ ok: boolean; error?: string }>>()
      .mockResolvedValueOnce({ ok: false, error: 'Maximum of 50 queued follow-ups per target reached' })
      .mockResolvedValueOnce({ ok: true })
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'offline' },
        onSend: vi.fn(),
        onQueue,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Keep my draft safe')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['hello'], 'small.txt', { type: 'text/plain' })] }
    })

    await fire(findByLabel(container, 'Queue follow-up')!, 'click')
    expect(onQueue).toHaveBeenCalledTimes(1)
    expect(textarea.value).toBe('Keep my draft safe')
    expect(container.textContent).toContain('small.txt')
    expect(container.textContent).toContain('Maximum of 50 queued follow-ups per target reached')

    await typeInto(textarea, 'Keep my draft safe!')
    expect(container.textContent).not.toContain('Maximum of 50 queued follow-ups per target reached')

    await fire(findByLabel(container, 'Queue follow-up')!, 'click')
    expect(onQueue).toHaveBeenCalledTimes(2)
    expect(textarea.value).toBe('')
    expect(container.textContent).not.toContain('small.txt')
  })

  it('guards against duplicate enqueue on rapid Enter presses and double-click while onQueue is in flight', async () => {
    const bot = makeBot('meta-muse')
    let resolveFirst!: (value: { ok: boolean }) => void
    const onQueue = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveFirst = resolve
        })
    )
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'offline' },
        onSend: vi.fn(),
        onQueue,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Only queue me once')

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    const queueButton = findByLabel(container, 'Queue follow-up')!
    expect(queueButton.disabled).toBe(true)
    await fire(queueButton, 'click')
    await fire(queueButton, 'click')
    expect(onQueue).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst!({ ok: true })
    })
    expect(textarea.value).toBe('')
    expect(findByLabel(container, 'Queue follow-up')!.disabled).toBe(true)
  })

  it('preserves text and new attachments typed while onQueue is in flight when the submitted snapshot resolves', async () => {
    const bot = makeBot('meta-muse')
    let resolveFirst!: (value: { ok: boolean }) => void
    const onQueue = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveFirst = resolve
        })
    )
    await act(async () => {
      root.render(createElement(Composer, {
        bot,
        account: { ...makeAccount('meta-muse'), status: 'offline' },
        onSend: vi.fn(),
        onQueue,
        onConnect: vi.fn()
      }))
    })
    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'First queued message')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['one'], 'first.txt', { type: 'text/plain' })] }
    })
    expect(container.textContent).toContain('first.txt')

    await fire(textarea, 'keydown', { key: 'Enter', keyCode: 13 })
    expect(onQueue).toHaveBeenCalledTimes(1)

    // User keeps typing the next draft and attaches a new file while the first enqueue is still awaiting IPC.
    await typeInto(textarea, 'Second message being typed')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['two'], 'second.txt', { type: 'text/plain' })] }
    })

    await act(async () => {
      resolveFirst!({ ok: true })
    })

    expect(textarea.value).toBe('Second message being typed')
    expect(container.textContent).toContain('second.txt')
    expect(container.textContent).not.toContain('first.txt')
  })
})
