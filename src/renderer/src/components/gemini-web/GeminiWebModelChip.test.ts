import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { allNodes, clickNode, deferred, findButton, type TestNode } from '@/components/info/fakeDom'
import { usePrefsStore } from '@/store/prefsStore'
import { GeminiWebModelChip } from './GeminiWebModelChip'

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
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null
    }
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
  const win = { document: doc, HTMLIFrameElement: class {}, HTMLElement: FakeNode, Node: FakeNode, Event: FakeEvent, localStorage }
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

const MODELS = [
  { id: '1111111111111111', label: 'Auto', description: 'Adapts to your needs' },
  { id: '2222222222222222', label: 'Helium', description: 'Helium' },
  { id: '3333333333333333', label: 'Neon', description: 'Neon' }
]

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('GeminiWebModelChip', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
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

  it('omits web default and auto-selects the first available model when no model is saved', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: {} }
      if (req.action === 'listModels') return { ok: true, data: MODELS }
      if (req.action === 'setPrefs') return { ok: true, data: {} }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_1' }))
    })
    await flush()

    expect(rpc).toHaveBeenCalledWith({
      accountId: 'acc_1',
      action: 'setPrefs',
      modelId: MODELS[0]!.id,
      modelLabel: 'Auto'
    })
    expect(container.textContent).toBe('Auto')
    expect(container.textContent).not.toContain('Web default')

    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    const menuButtons = allNodes(container).filter((node) => node.nodeName === 'BUTTON').slice(1)
    expect(menuButtons.map((b) => b.textContent)).toEqual([
      'AutoAdapts to your needs',
      'HeliumHelium',
      'NeonNeon'
    ])
    expect(container.textContent).not.toContain('Web default')
    expect(container.textContent).not.toContain('网页默认')
  })

  it('waits for profile before auto-selecting so a saved model is never overwritten', async () => {
    const profileDeferred = deferred<{ ok: true; data: { modelId: string; modelLabel: string } }>()
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return profileDeferred.promise
      if (req.action === 'listModels') return { ok: true, data: MODELS }
      if (req.action === 'setPrefs') return { ok: true, data: {} }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_2' }))
    })
    await flush()
    expect(rpc.mock.calls.some(([r]) => (r as Record<string, unknown>).action === 'setPrefs')).toBe(false)

    await act(async () => {
      profileDeferred.resolve({ ok: true, data: { modelId: MODELS[1]!.id, modelLabel: 'Helium' } })
    })
    await flush()

    expect(container.textContent).toBe('Helium')
    expect(rpc.mock.calls.some(([r]) => (r as Record<string, unknown>).action === 'setPrefs')).toBe(false)
  })

  it('replaces an obsolete saved model with the first available model', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: { modelId: 'deadbeefdeadbeef', modelLabel: 'Old' } }
      if (req.action === 'listModels') return { ok: true, data: MODELS }
      if (req.action === 'setPrefs') return { ok: true, data: {} }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_3' }))
    })
    await flush()

    expect(rpc).toHaveBeenCalledWith({
      accountId: 'acc_3',
      action: 'setPrefs',
      modelId: MODELS[0]!.id,
      modelLabel: 'Auto'
    })
    expect(container.textContent).toBe('Auto')
  })

  it('keeps an explicit user selection over an in-flight auto-select and avoids web default copy when unavailable', async () => {
    const autoSetDeferred = deferred<{ ok: true; data: Record<string, never> }>()
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: {} }
      if (req.action === 'listModels') return { ok: true, data: MODELS }
      if (req.action === 'setPrefs' && req.modelId === MODELS[0]!.id) return autoSetDeferred.promise
      if (req.action === 'setPrefs') return { ok: true, data: {} }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_4' }))
    })
    await flush()
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    await clickNode(findButton(container, 'Neon')!)
    await act(async () => { autoSetDeferred.resolve({ ok: true, data: {} }) })
    await flush()

    expect(container.textContent).toBe('Neon')

    // Unmount and render with empty model list to verify no web default fallback copy.
    await act(async () => { root.unmount() })
    root = createRoot(container as unknown as Element)
    const emptyRpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: {} }
      return { ok: true, data: [] }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc: emptyRpc, onEvent: () => () => {} } } })
    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_5' }))
    })
    await flush()
    expect(container.textContent).toBe('Select model')
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    expect(container.textContent).toContain('Model list unavailable.')
    expect(container.textContent).not.toContain('web default')
    expect(container.textContent).not.toContain('Web default')
  })

  it('clears auto-select guard on save failure, shows save errors above models, and retries on reopen', async () => {
    let setPrefsCalls = 0
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: {} }
      if (req.action === 'listModels') return { ok: true, data: MODELS.map((m) => ({ ...m })) }
      if (req.action === 'setPrefs') {
        setPrefsCalls += 1
        if (setPrefsCalls === 1) return { ok: false, status: 500, message: 'Auto save failed' }
        if (setPrefsCalls === 2) return { ok: false, status: 500, message: 'Retry save failed' }
        return { ok: true, data: {} }
      }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_retry' }))
    })
    await flush()
    expect(setPrefsCalls).toBe(1)
    expect(container.textContent).toBe('Select model')

    // Reopen dropdown -> refreshes models -> retries auto-select and surfaces error above list.
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    await flush()
    expect(setPrefsCalls).toBe(2)
    expect(container.textContent).toContain('Retry save failed')
    expect(container.textContent).toContain('Helium')

    // Close and reopen -> retries again and succeeds, clearing the error and selecting Auto.
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    await flush()
    expect(setPrefsCalls).toBe(3)
    expect(container.textContent).not.toContain('Retry save failed')
    expect(allNodes(container).find((node) => node.nodeName === 'BUTTON')?.textContent).toBe('Auto')
  })

  it('shows manual model save errors even when models are loaded', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') return { ok: true, data: { modelId: MODELS[0]!.id, modelLabel: 'Auto' } }
      if (req.action === 'listModels') return { ok: true, data: MODELS }
      if (req.action === 'setPrefs') return { ok: false, status: 500, message: 'Manual save failed' }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, { electron: { geminiWeb: { rpc, onEvent: () => () => {} } } })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_err' }))
    })
    await flush()
    await clickNode(allNodes(container).find((node) => node.nodeName === 'BUTTON')!)
    await clickNode(findButton(container, 'Neon')!)
    await flush()

    expect(container.textContent).toContain('Manual save failed')
    expect(container.textContent).toContain('Auto')
    expect(container.textContent).toContain('Neon')
  })

  it('reloads profile after login so auto-selection recovers from an initial profile failure', async () => {
    let profileCalls = 0
    let onEventCb: ((ev: Record<string, unknown>) => void) | undefined
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.action === 'profile') {
        profileCalls += 1
        if (profileCalls === 1) return { ok: false, status: 401, message: 'Signed out' }
        return { ok: true, data: {} }
      }
      if (req.action === 'listModels') return { ok: true, data: MODELS.map((m) => ({ ...m })) }
      if (req.action === 'setPrefs') return { ok: true, data: {} }
      return { ok: false, status: 400, message: 'unexpected' }
    })
    Object.assign(window, {
      electron: {
        geminiWeb: {
          rpc,
          onEvent: (cb: (ev: Record<string, unknown>) => void) => {
            onEventCb = cb
            return () => { onEventCb = undefined }
          }
        }
      }
    })

    await act(async () => {
      root.render(createElement(GeminiWebModelChip, { accountId: 'acc_login' }))
    })
    await flush()
    expect(profileCalls).toBe(1)
    expect(rpc.mock.calls.some(([r]) => (r as Record<string, unknown>).action === 'setPrefs')).toBe(false)

    await act(async () => {
      onEventCb?.({ type: 'login', accountId: 'acc_login', signedIn: true })
    })
    await flush()
    expect(profileCalls).toBe(2)
    expect(rpc).toHaveBeenCalledWith({
      accountId: 'acc_login',
      action: 'setPrefs',
      modelId: MODELS[0]!.id,
      modelLabel: 'Auto'
    })
    expect(container.textContent).toBe('Auto')
  })
})
