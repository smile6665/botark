import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { BotAccount } from '@/types'
import * as MediaPreviewModule from './MediaPreview'

const { MediaPreview, fetchPlatformMediaBytes } = MediaPreviewModule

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
    href = ''
    download = ''
    target = ''
    rel = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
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

    focus() {}
    blur() {}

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
  Object.assign(doc, { documentElement: html, body, activeElement: body })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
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
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

describe('MediaPreview download guards, filename sanitization & data URL handling', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalDocument = globalThis.document
  let container: TestNode
  let root: Root
  let bridge: Record<string, unknown>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    bridge = {}
    ;(globalThis.window as unknown as Record<string, unknown>).electron = bridge
    useBotStore.setState({
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', handle: '', displayName: 'Muse' } as BotAccount
      }
    })
    container = originalDocument.createElement('div') as unknown as TestNode
    originalDocument.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
  })

  it('ignores a same-frame second download click while the first download is still in flight', async () => {
    let finishDownload!: () => void
    const downloadWorkspaceFile = vi.fn(() => new Promise<void>((resolve) => { finishDownload = resolve }))
    bridge.muse = { downloadWorkspaceFile }

    await act(async () => {
      root.render(createElement(MediaPreview, {
        accountId: 'acc_muse',
        parts: [{ kind: 'file', path: 'workspace/archive.zip', name: 'archive.zip', mimeType: 'application/zip' }]
      }))
    })
    const downloadBtn = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Download')!
    expect(downloadBtn).toBeDefined()

    act(() => {
      downloadBtn.dispatchEvent(new globalThis.Event('click'))
      downloadBtn.dispatchEvent(new globalThis.Event('click'))
    })
    expect(downloadWorkspaceFile).toHaveBeenCalledTimes(1)

    await act(async () => {
      finishDownload()
      await Promise.resolve()
    })
  })

  it('parses uppercase, non-base64, and malformed data URLs in fetchPlatformMediaBytes', async () => {
    const museRpc = vi.fn()
    bridge.muse = { rpc: museRpc, previewWorkspaceFile: museRpc }

    const upper = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'DATA:TEXT/PLAIN;BASE64,SGVsbG8=',
      name: 'hello.txt'
    })
    expect(upper).toMatchObject({ dataBase64: 'SGVsbG8=', mimeType: 'text/plain' })

    const percent = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain;charset=utf-8,Hello%20world%21',
      name: 'greeting.txt'
    })
    expect(percent).toMatchObject({
      dataBase64: Buffer.from('Hello world!', 'utf8').toString('base64'),
      mimeType: 'text/plain'
    })

    const malformedEscape = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain,100% sure',
      name: 'raw.txt'
    })
    expect(malformedEscape).toMatchObject({
      dataBase64: Buffer.from('100% sure', 'utf8').toString('base64'),
      mimeType: 'text/plain'
    })

    const noComma = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain;base64',
      name: 'broken.txt'
    })
    expect(noComma).toBeNull()
    expect(museRpc).not.toHaveBeenCalled()
  })

  it('decodes RFC 2397 percent-escaped octets as raw bytes and accepts percent-escaped base64', async () => {
    const pngMagic = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'image',
      path: 'data:application/octet-stream,%89PNG%0D%0A%1A%0A',
      name: 'pixel.bin'
    })
    expect(Buffer.from(pngMagic!.dataBase64, 'base64').toString('hex')).toBe('89504e470d0a1a0a')

    const escapedBase64 = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain;base64,SGVsbG8%3D',
      name: 'hello.txt'
    })
    expect(Buffer.from(escapedBase64!.dataBase64, 'base64').toString('utf8')).toBe('Hello')

    const mixedBase64 = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain;base64,SGVs%62G8%3D%0A',
      name: 'mixed.txt'
    })
    expect(Buffer.from(mixedBase64!.dataBase64, 'base64').toString('utf8')).toBe('Hello')

    const utf8Octets = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain,%E4%B8%AD%E6%96%87',
      name: 'zh.txt'
    })
    expect(Buffer.from(utf8Octets!.dataBase64, 'base64').toString('utf8')).toBe('中文')

    const invalidBase64 = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'data:text/plain;base64,SGVsbG8%21',
      name: 'bad.txt'
    })
    expect(invalidBase64).toBeNull()

    const anchors: Array<{ download: string; click: ReturnType<typeof vi.fn> }> = []
    vi.stubGlobal('document', {
      createElement: vi.fn(() => {
        const anchor = { href: '', download: '', click: vi.fn() }
        anchors.push(anchor)
        return anchor
      })
    })
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      blobs.push(obj as Blob)
      return `blob:octet-${blobs.length}`
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    MediaPreviewModule.saveDataOrUrlToDisk('data:application/octet-stream,%89PNG%0D%0A%1A%0A', 'magic.bin')
    MediaPreviewModule.saveDataOrUrlToDisk('data:text/plain;base64,SGVsbG8%3D', 'hello.txt')
    expect(Buffer.from(await blobs[0]!.arrayBuffer()).toString('hex')).toBe('89504e470d0a1a0a')
    expect(await blobs[1]!.text()).toBe('Hello')
  })

  it('saves data URLs with decoded bytes, sanitized filenames, and inferred MIME extensions', async () => {
    const saveDataOrUrlToDisk = (MediaPreviewModule as unknown as Record<string, unknown>).saveDataOrUrlToDisk as
      | ((src: string, filename: string, mimeType?: string) => void)
      | undefined
    expect(typeof saveDataOrUrlToDisk).toBe('function')

    const anchors: Array<{ href: string; download: string; click: ReturnType<typeof vi.fn> }> = []
    const fakeDoc = {
      createElement: vi.fn((tag: string) => {
        expect(tag).toBe('a')
        const anchor = { href: '', download: '', click: vi.fn() }
        anchors.push(anchor)
        return anchor
      })
    }
    vi.stubGlobal('document', fakeDoc)
    const createdBlobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      createdBlobs.push(obj as Blob)
      return `blob:test-${createdBlobs.length}`
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    saveDataOrUrlToDisk!('DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=', '../../evil/CON', 'image/png')
    saveDataOrUrlToDisk!('data:text/plain,Hello%20world%21', 'notes')
    saveDataOrUrlToDisk!('data:application/pdf;base64,JVBERi0=', 'folder\\..\\report\x1f', 'application/pdf')
    saveDataOrUrlToDisk!('data:image/png;base64,iVBORw0KGgo=', '..\\..\\trav?ersal\x00.png', 'image/png')
    saveDataOrUrlToDisk!('data:text/plain;base64', 'broken.txt')

    expect(anchors).toHaveLength(4)
    expect(anchors[0]!.download).toBe('_CON.png')
    expect(anchors[1]!.download).toBe('notes.txt')
    expect(anchors[2]!.download).toBe('report_.pdf')
    expect(anchors[3]!.download).toBe('trav_ersal_.png')
    expect(createdBlobs[0]!.type).toBe('image/png')
    expect(await createdBlobs[1]!.text()).toBe('Hello world!')
    expect(createdBlobs[2]!.type).toBe('application/pdf')
  })

  it('caps sanitized filenames to a UTF-8-safe byte budget without splitting code points', () => {
    const cjk = MediaPreviewModule.sanitizeMediaFilename('海'.repeat(100), 'image/png')
    expect(cjk).toBe(`${'海'.repeat(66)}.png`)
    expect(Buffer.byteLength(cjk, 'utf8')).toBeLessThanOrEqual(255)

    const emoji = MediaPreviewModule.sanitizeMediaFilename(`${'😀'.repeat(80)}.txt`)
    expect(emoji).toBe(`${'😀'.repeat(50)}.txt`)
    expect(emoji).not.toContain('\uFFFD')
    expect(Buffer.byteLength(emoji, 'utf8')).toBeLessThanOrEqual(255)

    const ascii = MediaPreviewModule.sanitizeMediaFilename(`${'a'.repeat(300)}.pdf`)
    expect(ascii).toBe(`${'a'.repeat(200)}.pdf`)
  })

  it('strips query strings and hashes from WorkspaceImage and WorkspaceAV path-fallback download names', async () => {
    const anchors: Array<{ href: string; download: string; click: ReturnType<typeof vi.fn> }> = []
    const origCreateElement = originalDocument.createElement.bind(originalDocument)
    vi.spyOn(originalDocument, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'a') {
        const anchor = { href: '', download: '', click: vi.fn() }
        anchors.push(anchor)
        return anchor as unknown as HTMLElement
      }
      return origCreateElement(tag)
    }) as typeof originalDocument.createElement)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:av-save')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    bridge.muse = {
      previewWorkspaceFile: vi.fn(async (_acc: string, path: string) => ({
        path,
        mimeType: path.endsWith('.mp3') || path.includes('.mp3?') ? 'audio/mpeg' : 'image/png',
        dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
        byteLength: 68
      }))
    }

    await act(async () => {
      root.render(createElement(MediaPreview, {
        accountId: 'acc_muse',
        parts: [
          { kind: 'image', path: 'workspace/generated/chart.png?sig=secret&se=1#frag', mimeType: 'image/png' },
          { kind: 'file', path: 'workspace/audio/voice.mp3?sig=secret#t=1', mimeType: 'audio/mpeg' }
        ]
      }))
    })

    const imageSave = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.attributes.title === 'Save Picture')!
    const audioSave = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.attributes.title === 'Save download')!
    expect(imageSave).toBeDefined()
    expect(audioSave).toBeDefined()

    imageSave.dispatchEvent(new globalThis.Event('click'))
    audioSave.dispatchEvent(new globalThis.Event('click'))

    expect(anchors.map((a) => a.download)).toEqual(['chart.png', 'voice.mp3'])
  })
})
