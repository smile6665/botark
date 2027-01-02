import { act, createContext, createElement, Fragment, useContext, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { allNodes, clickNode, findButton, type TestNode } from '@/components/info/fakeDom'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { GeminiWebConversationsSection } from './GeminiWebInfoSections'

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
  Content: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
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

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({
    open,
    onOpenChange,
    title,
    description,
    children,
    footer
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    title: string
    description?: string
    children?: ReactNode
    footer?: ReactNode
  }) => open ? createElement('div', { role: 'dialog', 'aria-label': title }, [
    createElement('h2', { key: 'title' }, title),
    description ? createElement('p', { key: 'desc' }, description) : null,
    createElement('div', { key: 'body' }, children),
    createElement('div', { key: 'footer' }, footer),
    createElement('button', { key: 'esc', type: 'button', onClick: () => onOpenChange(false) }, 'Dismiss dialog')
  ]) : null
}))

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
    disabled = false
    style: Record<string, unknown> = {}

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }
    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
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
      let cursor: FakeNode | null = this
      while (cursor) {
        event.currentTarget = cursor
        for (const listener of [...(cursor.listeners[event.type] ?? [])]) listener.call(cursor, event)
        if (event.propagationStopped) break
        cursor = cursor.parentNode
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
    click() { if (!this.disabled) this.dispatchEvent(new FakeEvent('click')) }
    createElement(tag: string) { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string) { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createTextNode(text: string) {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
    querySelector(): FakeNode | null { return null }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    localStorage,
    confirm: () => {
      throw new Error('window.confirm should not be used for Gemini Web conversation deletion')
    }
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

const ITEMS = [
  { conversationId: 'c_pinned1234567', title: 'Pinned notes', updatedAtMs: Date.now() - 86_400_000, pinned: true },
  { conversationId: 'c_gem1234567890', title: 'Gem tutor', updatedAtMs: Date.now() - 7_200_000, gemId: 'gem_tutor' },
  { conversationId: 'c_recent1234567', title: 'Recent draft', updatedAtMs: Date.now() - 3_600_000 }
]

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('GeminiWebConversationsSection', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  const deleteGeminiWebSession = vi.fn(async () => undefined)

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      switchGeminiWebSession: vi.fn(async () => undefined),
      startNewGeminiWebSession: vi.fn(),
      deleteGeminiWebSession
    })
    deleteGeminiWebSession.mockClear()
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    Reflect.deleteProperty(window, 'electron')
    usePrefsStore.setState({ locale: originalLocale })
  })

  async function renderList() {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'listConversationPage') {
        return { ok: true, data: { items: ITEMS, source: 'rpc', hasMore: false } }
      }
      return { ok: true, data: {} }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })
    await act(async () => {
      root.render(createElement(GeminiWebConversationsSection, {
        botId: 'bot_gw',
        accountId: 'acc_gw',
        activeSessionId: 'c_recent1234567'
      }))
    })
    await flush()
    return rpc
  }

  it('shows pinned Gemini Web conversations in a dedicated group above recent chats', async () => {
    await renderList()
    expect(container.textContent).toContain('Pinned')
    expect(container.textContent).toContain('Recent')
    expect(container.textContent).toContain('Pinned notes')
    expect(container.textContent).toContain('Recent draft')
    const text = container.textContent
    expect(text.indexOf('Pinned notes')).toBeLessThan(text.indexOf('Recent draft'))
    const badges = allNodes(container).filter((node) => node.attributes['data-kind'])
    expect(badges.map((node) => node.attributes['data-kind'])).toEqual(['pinned', 'active', 'gem'])
  })

  it('asks for in-app delete confirmation and never opens window.confirm', async () => {
    await renderList()
    const more = allNodes(container).find((node) => node.attributes['aria-label'] === 'More actions for Recent draft')
    expect(more).toBeDefined()
    await clickNode(more!)
    await clickNode(findButton(container, 'Delete')!)
    expect(container.textContent).toContain('Delete conversation')
    expect(container.textContent).toContain('Recent draft')
    expect(container.textContent).toContain('cannot be restored')
    expect(deleteGeminiWebSession).not.toHaveBeenCalled()

    await clickNode(findButton(container, 'Cancel')!)
    expect(deleteGeminiWebSession).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain('Delete conversation')

    await clickNode(allNodes(container).find((node) => node.attributes['aria-label'] === 'More actions for Recent draft')!)
    await clickNode(findButton(container, 'Delete')!)
    const confirmButtons = allNodes(container).filter((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === 'Delete')
    await clickNode(confirmButtons.at(-1)!)
    await flush()
    expect(deleteGeminiWebSession).toHaveBeenCalledWith('bot_gw', 'c_recent1234567')
  })
})
