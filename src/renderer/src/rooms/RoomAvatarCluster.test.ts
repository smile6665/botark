import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const NativeEventTarget = globalThis.EventTarget
  class FakeNode extends NativeEventTarget {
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
    setAttribute(name: string, value: unknown) { this.attributes[name] = String(value) }
    removeAttribute(name: string) { delete this.attributes[name] }
    getBoundingClientRect() { return { top: 0, left: 0, right: 24, bottom: 24, width: 24, height: 24, x: 0, y: 0 } }
    getContext() { return null }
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
  Object.assign(doc, { documentElement: html, body, hidden: false, visibilityState: 'visible' })
  const storage = new Map<string, string>()
  const localStorage = {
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
    localStorage,
    devicePixelRatio: 2,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis)
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    HTMLElement: FakeNode,
    Element: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

import { AgentAvatar } from '@/avatars/AgentAvatar'
import { avatarBudget } from '@/avatars/avatarBudget'
import { usePrefsStore } from '@/store/prefsStore'
import { RoomAvatarCluster } from './RoomAvatarCluster'
import type { RoomMember } from './model'

type TestNode = { nodeName: string; childNodes: TestNode[]; attributes: Record<string, string> }

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

const MEMBERS: RoomMember[] = [
  { botId: 'bot-1', accountId: 'a1', platform: 'meta-muse', name: 'Muse Writer', cursor: 0 },
  { botId: 'bot-2', accountId: 'a2', platform: 'grok', name: 'Grok Research', cursor: 0 },
  { botId: 'bot-3', accountId: 'a3', platform: 'dot', name: 'Dot Planner', cursor: 0 }
]

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

let container: TestNode
let root: Root | undefined

beforeEach(() => {
  usePrefsStore.setState({ animatedAvatars: true, locale: 'en' })
  avatarBudget.reset()
  container = (document as unknown as { createElement: (t: string) => TestNode }).createElement('div')
  ;(document.body as unknown as { appendChild: (c: unknown) => void }).appendChild(container)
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
})

async function render(node: ReturnType<typeof createElement>): Promise<void> {
  root = createRoot(container as unknown as Element)
  await act(async () => {
    root!.render(node)
    await flush()
  })
}

describe('RoomAvatarCluster WebGL budget', () => {
  it('never requests a WebGL focal slot for sidebar or list room rows, even with an active speaker', async () => {
    // Mirrors RoomSidebarList (`size="row"` / `"tile"`) and LiveRunsOverviewPanel (`size="md"`).
    for (const size of ['row', 'tile', 'md', 'xs'] as const) {
      await render(
        createElement(RoomAvatarCluster, {
          members: MEMBERS,
          speakingName: 'Muse Writer',
          size
        })
      )
      expect(avatarBudget.webglSlots.requestCount, `size=${size} requested WebGL`).toBe(0)
      expect(avatarBudget.webglSlots.size).toBe(0)
      const nodes = allNodes(container)
      expect(nodes.some((n) => n.attributes?.['data-avatar-mode'] === 'webgl')).toBe(false)
      expect(nodes.filter((n) => n.attributes?.['data-avatar-renderer'] === 'engine').length).toBeGreaterThan(0)

      await act(async () => {
        root!.unmount()
        await flush()
      })
      root = undefined
    }
  })

  it('still animates the speaking member on the engine SVG renderer', async () => {
    await render(
      createElement(RoomAvatarCluster, {
        members: MEMBERS,
        speakingName: 'Muse Writer',
        size: 'row'
      })
    )
    const speakerSvg = allNodes(container).find(
      (n) => n.attributes?.['data-avatar-renderer'] === 'engine' && n.attributes?.['data-avatar-state'] === 'speak'
    )
    expect(speakerSvg).toBeDefined()
    expect(speakerSvg!.attributes['data-avatar-animating']).toBe('true')
    expect(avatarBudget.webglSlots.requestCount).toBe(0)
  })

  it('never calls requestWebgl for a cluster, while a focal room-stage avatar does', async () => {
    const requestSpy = vi.spyOn(avatarBudget, 'requestWebgl')
    try {
      await render(
        createElement(RoomAvatarCluster, {
          members: MEMBERS,
          speakingName: 'Muse Writer',
          size: 'md'
        })
      )
      expect(requestSpy).not.toHaveBeenCalled()

      await act(async () => {
        root!.unmount()
        await flush()
      })
      root = undefined

      await render(
        createElement(AgentAvatar, {
          botId: 'bot-1',
          platformId: 'meta-muse',
          state: 'think',
          focal: true,
          focalPriority: 'room-stage'
        })
      )
      expect(requestSpy).toHaveBeenCalledWith(expect.any(String), 'room-stage')
    } finally {
      requestSpy.mockRestore()
    }
  })
})
