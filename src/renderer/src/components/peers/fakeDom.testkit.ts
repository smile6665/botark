/**
 * Just enough DOM for React to mount a component in the node test environment.
 * Import it before anything that touches React DOM.
 */
export const domMock = { clipboard: '', focusListeners: new Set<() => void>() }

class FakeEvent {
  type: string
  bubbles: boolean
  defaultPrevented = false
  target: unknown = null

  constructor(type: string, init: { bubbles?: boolean } = {}) {
    this.type = type
    this.bubbles = init.bubbles ?? true
  }

  preventDefault() {
    this.defaultPrevented = true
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
  value = ''
  disabled = false
  attributes: Record<string, string> = {}
  listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
  style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign({}, {
    setProperty(this: Record<string, unknown>, name: string, value: string) {
      this[name] = value
    }
  })

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.tagName = nodeName
    this.ownerDocument = ownerDocument
  }

  get className(): string {
    return this.attributes.class ?? ''
  }

  set className(value: string) {
    this.attributes.class = value
  }

  get textContent(): string {
    return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
  }

  set textContent(next: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return this.parentNode.childNodes[index + 1] ?? null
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
    let cursor: FakeNode | null = this
    while (cursor) {
      for (const listener of [...(cursor.listeners[event.type] ?? [])]) listener.call(cursor, event)
      cursor = cursor.parentNode
    }
    return !event.defaultPrevented
  }

  contains(): boolean {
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
Object.assign(doc, { documentElement: html, body, activeElement: body })
const win: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeNode,
  HTMLIFrameElement: class HTMLIFrameElement {},
  Node: FakeNode,
  Element: FakeNode,
  Event: FakeEvent,
  addEventListener(type: string, listener: () => void) {
    if (type === 'focus') domMock.focusListeners.add(listener)
  },
  removeEventListener(type: string, listener: () => void) {
    if (type === 'focus') domMock.focusListeners.delete(listener)
  }
}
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
Object.assign(doc, { defaultView: win })
Object.assign(globalThis, {
  window: win,
  document: doc,
  localStorage,
  Event: FakeEvent,
  HTMLElement: FakeNode,
  HTMLIFrameElement: win.HTMLIFrameElement,
  Element: FakeNode,
  Node: FakeNode,
  IS_REACT_ACT_ENVIRONMENT: true
})
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  writable: true,
  value: {
    userAgent: 'node',
    language: 'en',
    clipboard: {
      readText: () => Promise.resolve(domMock.clipboard),
      writeText: () => Promise.resolve()
    }
  }
})

export type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

export function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}
