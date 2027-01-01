import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { usePromptStore } from '@/store/promptStore'
import { GeneralSettingsSection } from './GeneralSettingsSection'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    key = ''
    constructor(type: string, init: { bubbles?: boolean; key?: string } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.key = init.key ?? ''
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
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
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
    getAttribute(name: string): string | null { return this.attributes[name] ?? null }
    hasAttribute(name: string): boolean { return Object.hasOwn(this.attributes, name) }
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
    focus() { (this.ownerDocument as unknown as { activeElement: FakeNode }).activeElement = this }
    blur() {}
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }
    click() { this.dispatchEvent(new FakeEvent('click')) }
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
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    localStorage,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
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

const mocks = vi.hoisted(() => ({
  clearVaultCredentials: vi.fn(),
  clearRoomPersistence: vi.fn(),
  stopRoom: vi.fn(async () => {})
}))

vi.mock('@/components/info/SecurityVaultCard', () => ({ SecurityVaultCenter: () => null }))
vi.mock('@/components/settings/NotificationSettingsCard', () => ({ NotificationSettingsCard: () => null }))
vi.mock('@/components/ui/SegmentedControl', () => ({ SegmentedControl: () => null }))
vi.mock('@/lib/vaultClient', () => ({ clearVaultCredentials: mocks.clearVaultCredentials }))
vi.mock('@adapters/grokbot/tokenStore', () => ({ listGrokAuthAccountIds: () => [] }))
vi.mock('@adapters/registry', () => ({ adapterRegistry: { get: () => undefined } }))
vi.mock('@/rooms/roomStore', () => ({
  clearRoomPersistence: mocks.clearRoomPersistence,
  stopRoom: mocks.stopRoom,
  useRooms: { getState: () => ({ rooms: [] }), setState: vi.fn() }
}))
vi.mock('./PlatformAccountsSection', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  PLATFORM_LABELS: { 'meta-muse': 'Muse', hermes: 'Hermes' }
}))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  textContent: string
  attributes: Record<string, string>
  disabled: boolean
  dispatchEvent: (event: unknown) => boolean
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  const walk = (node: TestNode): TestNode | undefined => {
    if (node.nodeName === 'BUTTON' && node.textContent.trim() === label) return node
    for (const child of node.childNodes) {
      const found = walk(child)
      if (found) return found
    }
    return undefined
  }
  return walk(root)
}

function findSwitch(root: TestNode, ariaLabel: string): TestNode | undefined {
  const walk = (node: TestNode): TestNode | undefined => {
    if (node.nodeName === 'BUTTON' && node.attributes['role'] === 'switch' && node.attributes['aria-label'] === ariaLabel) {
      return node
    }
    for (const child of node.childNodes) {
      const found = walk(child)
      if (found) return found
    }
    return undefined
  }
  return walk(root)
}

describe('GeneralSettingsSection cleanup flows with seeded prompt templates', () => {
  const initialPrompts = usePromptStore.getInitialState()
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  let promptEntryCount: number
  let promptRequest: ReturnType<typeof vi.fn>
  let signOutAccount: ReturnType<typeof vi.fn>
  let resetWorkspace: ReturnType<typeof vi.fn>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    localStorage.clear()
    mocks.clearVaultCredentials.mockReset()
    mocks.clearRoomPersistence.mockReset()
    mocks.stopRoom.mockClear()

    // Desktop bridge with 6 starter templates already seeded on disk (the v0.26.0+ default state).
    promptEntryCount = 6
    promptRequest = vi.fn(async (req: { op: string }) => {
      if (req.op === 'wipe') {
        promptEntryCount = 0
        return { seeded: false, templates: [] }
      }
      return { seeded: true, templates: usePromptStore.getState().templates }
    })
    ;(window as unknown as Record<string, unknown>).electron = {
      updates: { version: async () => '0.26.0' },
      webViews: { clearPartition: async () => {} },
      muse: {
        listProxyPool: async () => [],
        clearProxyPool: async () => [],
        setProxy: async () => ({ mode: 'direct', hasPassword: false }),
        signOut: async () => {}
      },
      promptTemplates: { request: promptRequest, onChanged: () => () => {} },
      vault: {
        status: async () => ({
          stores: [
            { id: 'mini-apps', fileName: 'botark-mini-apps.json', exists: false, modeOctal: null, ownerOnly: true, entryCount: 0 },
            {
              id: 'prompt-templates',
              fileName: 'botark-prompt-templates.json',
              exists: promptEntryCount > 0,
              modeOctal: promptEntryCount > 0 ? '0600' : null,
              ownerOnly: true,
              entryCount: promptEntryCount
            }
          ]
        })
      }
    }

    signOutAccount = vi.fn(async () => {})
    resetWorkspace = vi.fn(async () => {})
    useBotStore.setState({
      groups: [{ id: 'g1', name: 'General', collapsed: false }],
      bots: [],
      accounts: {},
      signOutAccount,
      resetWorkspace
    } as never)
    usePromptStore.setState({ ...initialPrompts, hydrated: true }, true)
    expect(usePromptStore.getState().templates).toHaveLength(6)

    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    delete (window as unknown as Record<string, unknown>).electron
    usePromptStore.setState(initialPrompts, true)
    usePrefsStore.setState({ locale: originalLocale })
    localStorage.clear()
  })

  async function renderSection() {
    const setError = vi.fn()
    const setHint = vi.fn()
    const setBusy = vi.fn()
    const onCleanupStart = vi.fn()
    const onCleanupSuccess = vi.fn()
    const onCleanupFinish = vi.fn()
    await act(async () => {
      root.render(
        createElement(GeneralSettingsSection, {
          active: true,
          navigationRevision: 0,
          activity: { busy: false, setBusy, setError, setHint },
          cleaning: { current: false },
          onCleanupStart,
          onCleanupSuccess,
          onCleanupFinish
        })
      )
    })
    return { setError, setHint, onCleanupSuccess, onCleanupFinish }
  }

  async function clickTwice(label: string, confirmLabel: string) {
    await act(async () => {
      findButton(container, label)!.dispatchEvent(new Event('click'))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await act(async () => {
      findButton(container, confirmLabel)!.dispatchEvent(new Event('click'))
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }

  it('Clear saved credentials succeeds and keeps seeded prompt templates intact', async () => {
    const { setError, onCleanupSuccess, onCleanupFinish } = await renderSection()

    await clickTwice('Clear saved credentials', 'Confirm credential cleanup')

    expect(onCleanupSuccess).toHaveBeenCalledOnce()
    expect(onCleanupFinish).toHaveBeenCalledOnce()
    expect(setError).not.toHaveBeenCalledWith(expect.any(String))
    expect(promptRequest).not.toHaveBeenCalledWith({ op: 'wipe' })
    expect(usePromptStore.getState().templates).toHaveLength(6)
    expect(resetWorkspace).not.toHaveBeenCalled()
  })

  it('Factory reset wipes prompt templates and workspace, then calls onCleanupSuccess', async () => {
    const { setError, onCleanupSuccess, onCleanupFinish } = await renderSection()

    await clickTwice('Factory reset', 'Confirm factory reset')

    expect(promptRequest).toHaveBeenCalledWith({ op: 'wipe' })
    expect(usePromptStore.getState().templates).toEqual([])
    expect(promptEntryCount).toBe(0)
    expect(resetWorkspace).toHaveBeenCalledOnce()
    expect(onCleanupSuccess).toHaveBeenCalledOnce()
    expect(onCleanupFinish).toHaveBeenCalledOnce()
    expect(setError).not.toHaveBeenCalledWith(expect.any(String))
  })

  it('Factory reset surfaces an error if templates remain on disk after wipe', async () => {
    promptRequest.mockImplementation(async () => ({ seeded: false, templates: [] }))
    const { setError, onCleanupSuccess } = await renderSection()

    await clickTwice('Factory reset', 'Confirm factory reset')

    expect(onCleanupSuccess).not.toHaveBeenCalled()
    expect(setError).toHaveBeenCalledWith('Could not remove the saved prompt templates')
  })

  it('loads autoCheckForUpdates, toggles it via the bridge, and keeps manual Check for updates working', async () => {
    let enabled = false
    const getAutoCheck = vi.fn(async () => ({ autoCheckForUpdates: enabled }))
    const setAutoCheck = vi.fn(async (next: boolean) => {
      enabled = next
      return { autoCheckForUpdates: enabled }
    })
    const check = vi.fn(async () => ({ ok: true as const }))
    ;((window as unknown as { electron: { updates: Record<string, unknown> } }).electron).updates = {
      version: async () => '0.29.0',
      getAutoCheck,
      setAutoCheck,
      check
    }

    const { setError } = await renderSection()
    expect(getAutoCheck).toHaveBeenCalledOnce()
    const toggle = () => findSwitch(container, 'Automatically check for updates')!
    expect(toggle().attributes['aria-checked']).toBe('false')

    await act(async () => {
      toggle().dispatchEvent(new Event('click'))
      await Promise.resolve()
    })
    expect(setAutoCheck).toHaveBeenCalledWith(true)
    expect(toggle().attributes['aria-checked']).toBe('true')

    // Manual check still works independently of the auto-check toggle.
    enabled = false
    await act(async () => {
      toggle().dispatchEvent(new Event('click'))
      await Promise.resolve()
    })
    expect(toggle().attributes['aria-checked']).toBe('false')
    await act(async () => {
      findButton(container, 'Check for updates')!.dispatchEvent(new Event('click'))
      await Promise.resolve()
    })
    expect(check).toHaveBeenCalledOnce()
    expect(setError).not.toHaveBeenCalledWith(expect.any(String))
  })

  it('rolls back the auto-check switch and reports an error when persisting fails', async () => {
    const getAutoCheck = vi.fn(async () => ({ autoCheckForUpdates: true }))
    const setAutoCheck = vi.fn(async () => {
      throw new Error('disk full')
    })
    ;((window as unknown as { electron: { updates: Record<string, unknown> } }).electron).updates = {
      version: async () => '0.29.0',
      getAutoCheck,
      setAutoCheck
    }

    const { setError } = await renderSection()
    const toggle = () => findSwitch(container, 'Automatically check for updates')!
    expect(toggle().attributes['aria-checked']).toBe('true')

    await act(async () => {
      toggle().dispatchEvent(new Event('click'))
      await Promise.resolve()
    })
    expect(setAutoCheck).toHaveBeenCalledWith(false)
    expect(toggle().attributes['aria-checked']).toBe('true')
    expect(setError).toHaveBeenCalledWith('Could not update automatic update checks: disk full')
  })
})
