import { act, cloneElement, createContext, createElement, Fragment, useContext, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { advanceRoomMemory } from './roomMemory'
import { takeRoomMessageFocus } from './roomFocus'
import { branchRoom, deleteRoom, flushRoomPersistence, stopRoom, useRooms } from './roomStore'
import type { CollabRoom, RoomMember, RoomMessage } from './model'
import { RoomView } from './RoomView'

vi.mock('@/components/chat/PromptSlashMenu', () => ({
  usePromptSlashMenu: () => ({
    handleKey: () => false,
    menu: null,
    button: null,
    textareaProps: {},
    sync: () => {}
  })
}))
vi.mock('@/components/chat/TranscriptSearchBar', () => ({
  TranscriptSearchBar: () => null,
  TranscriptSearchButton: () => null
}))
vi.mock('@/components/chat/MarkdownText', () => ({
  MarkdownText: ({ text }: { text: string }) => createElement('div', null, text)
}))
vi.mock('@/components/chat/MediaPreview', () => ({
  MediaPreview: () => null
}))
vi.mock('@/components/chat/NativeDocumentDialog', () => ({
  NativeDocumentDialog: () => null
}))
vi.mock('@/rooms/RoomGoalStrip', () => ({
  RoomGoalStrip: () => null
}))
vi.mock('@/rooms/WorkspaceTools', () => ({
  WorkspaceTools: () => null
}))
vi.mock('@/components/ui/GrokBotMark', () => ({
  GrokBotMark: () => null
}))
vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: () => null
}))
vi.mock('@/rooms/RoomAvatarCluster', () => ({
  RoomAvatarCluster: () => null
}))

const DialogContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {}
})

vi.mock('@radix-ui/react-dialog', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(DialogContext.Provider, { value: { open, onOpenChange } }, children),
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(DialogContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Overlay: (props: Record<string, unknown>) => createElement('div', props),
  Content: ({ children, onOpenAutoFocus: _oa, onCloseAutoFocus: _oc, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', { role: 'dialog', 'data-state': 'open', ...props }, children),
  Title: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('h2', props, children),
  Description: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) => createElement('p', props, children),
  Close: ({ asChild, children }: { asChild?: boolean; children?: ReactElement }) => {
    const ctx = useContext(DialogContext)
    if (asChild && children) {
      return cloneElement(children, { onClick: () => ctx.onOpenChange(false) } as Record<string, unknown>)
    }
    return createElement('button', { type: 'button', onClick: () => ctx.onOpenChange(false) }, children)
  }
}))

const MenuContext = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {}
})

vi.mock('@radix-ui/react-dropdown-menu', () => ({
  Root: ({ open = false, onOpenChange = () => {}, children }: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
    createElement(MenuContext.Provider, { value: { open, onOpenChange } }, children),
  Trigger: ({ asChild, children, ...props }: Record<string, unknown> & { asChild?: boolean; children?: ReactElement }) => {
    const ctx = useContext(MenuContext)
    if (asChild && children) {
      return cloneElement(children, { onClick: () => ctx.onOpenChange(!ctx.open) } as Record<string, unknown>)
    }
    return createElement('button', { type: 'button', ...props, onClick: () => ctx.onOpenChange(!ctx.open) }, children)
  },
  Portal: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(MenuContext)
    return ctx.open ? createElement(Fragment, null, children) : null
  },
  Content: ({ children, sideOffset: _so, side: _s, align: _a, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', props, children),
  Item: ({ children, onSelect, disabled, ...props }: Record<string, unknown> & { children?: ReactNode; onSelect?: () => void; disabled?: boolean }) => {
    const ctx = useContext(MenuContext)
    return createElement('button', {
      type: 'button',
      ...props,
      onClick: () => {
        if (disabled) return
        onSelect?.()
        ctx.onOpenChange(false)
      }
    }, children)
  },
  Separator: (props: Record<string, unknown>) => createElement('hr', props)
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    scrollHeight = 0
    scrollTop = 0
    clientHeight = 0
    disabled = false
    private currentValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }

    appendChild(child: FakeNode): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      this.childNodes.push(child)
      child.parentNode = this
      return child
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
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }
    focus() {}
    blur() {}
    select() {}
    querySelector(): FakeNode | null { return null }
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
    CustomEvent: class extends FakeEvent { detail: unknown; constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail } },
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    requestAnimationFrame: (cb: (t: number) => void) => { cb(0); return 1 },
    cancelAnimationFrame: () => {}
  }
  Object.assign(doc, { defaultView: win })
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    CustomEvent: win.CustomEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    CSS: { escape: (value: string) => value },
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  disabled?: boolean
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function findAllByTestId(root: TestNode, testId: string): TestNode[] {
  const out: TestNode[] = []
  const walk = (node: TestNode) => {
    if (node.attributes?.['data-testid'] === testId) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function findByTestId(root: TestNode, testId: string): TestNode | undefined {
  return findAllByTestId(root, testId)[0]
}

function findButtonByText(root: TestNode, text: string): TestNode | undefined {
  const walk = (node: TestNode): TestNode | undefined => {
    if (node.nodeName === 'BUTTON' && node.textContent.trim() === text) return node
    for (const child of node.childNodes) {
      const found = walk(child)
      if (found) return found
    }
    return undefined
  }
  return walk(root)
}

const MEMBERS: RoomMember[] = [
  { botId: 'muse', accountId: 'acc_muse', platform: 'dot', name: 'Muse', cursor: 0 },
  { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 }
]

const MESSAGES: RoomMessage[] = [
  { id: 'm0', author: 'User', text: 'Compare budget options', createdAt: 10 },
  { id: 'm1', author: 'Muse', authorBotId: 'muse', text: 'Option A keeps scope tight.', createdAt: 11 },
  { id: 'm2', author: 'Dot', authorBotId: 'dot', text: 'Option B doubles runway.', createdAt: 12 }
]

function makeParent(overrides: Partial<CollabRoom> = {}): CollabRoom {
  return advanceRoomMemory({
    id: 'room-parent',
    title: 'Budget Review',
    members: MEMBERS.map((m) => ({ ...m })),
    messages: MESSAGES.map((m) => ({ ...m })),
    mode: 'auto',
    limit: 6,
    brief: 'Compare budget options',
    createdAt: 1,
    ...overrides
  })
}

describe('Room branching UI (#272)', () => {
  const initialLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root | undefined

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    const accounts: Record<string, BotAccount> = {
      acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
      acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
    }
    const bots: Bot[] = MEMBERS.map((m) => ({
      id: m.botId,
      name: m.name,
      emoji: '',
      description: '',
      platformId: m.platform,
      groupId: 'g1',
      accountIds: [m.accountId],
      activeAccountId: m.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }))
    useBotStore.setState({
      bots,
      accounts,
      typing: {},
      activity: {},
      infoPanelOpen: false,
      selectedBotId: 'room-parent'
    })
    useRooms.setState({
      rooms: [makeParent()],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = undefined
    }
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    for (const r of useRooms.getState().rooms) stopRoom(r.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [] })
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
  })

  it('renders "Branch from here" on human and assistant messages in local rooms and navigates to the new branch on click', async () => {
    await act(async () => {
      root!.render(createElement(RoomView, { id: 'room-parent' }))
    })
    const branchButtons = findAllByTestId(container, 'room-branch-from-here')
    expect(branchButtons).toHaveLength(3)

    // Click the branch action on the second message (m1).
    await act(async () => {
      branchButtons[1]!.dispatchEvent(new Event('click'))
    })
    const rooms = useRooms.getState().rooms
    expect(rooms).toHaveLength(2)
    const created = rooms[1]!
    expect(created.branchOrigin).toMatchObject({ parentRoomId: 'room-parent', parentMessageId: 'm1', branchedAtMessageCount: 2 })
    expect(created.messages.map((m) => m.id)).toEqual(['m0', 'm1'])
    expect(useBotStore.getState().selectedBotId).toBe(created.id)
  })

  it('hides "Branch from here" for coordinator and Slack-bound rooms', async () => {
    await act(async () => {
      useRooms.setState({
        rooms: [makeParent({ id: 'room-coord', coordinatorId: 'muse' })],
        slackDestinations: {}
      })
      root!.render(createElement(RoomView, { id: 'room-coord' }))
    })
    expect(findAllByTestId(container, 'room-branch-from-here')).toHaveLength(0)

    await act(async () => {
      useRooms.setState({
        rooms: [makeParent({ id: 'room-slack' })],
        slackDestinations: { 'room-slack': { channel: 'C123' } }
      })
      root!.render(createElement(RoomView, { id: 'room-slack' }))
    })
    expect(findAllByTestId(container, 'room-branch-from-here')).toHaveLength(0)
  })

  it('shows the branch banner, navigates back to the parent message, and degrades cleanly when parent is deleted', async () => {
    const branched = (await branchRoom('room-parent', 'm2'))!
    await act(async () => {
      root!.render(createElement(RoomView, { id: branched.id }))
    })

    const banner = findByTestId(container, 'room-branch-banner')
    expect(banner).toBeDefined()
    const parentLink = findByTestId(container, 'room-branch-parent-link')
    expect(parentLink?.textContent).toBe('Branched from Budget Review')
    expect(findAllByTestId(container, 'room-send-to-parent').length).toBeGreaterThan(0)

    await act(async () => {
      parentLink!.dispatchEvent(new Event('click'))
    })
    expect(useBotStore.getState().selectedBotId).toBe('room-parent')
    expect(takeRoomMessageFocus('room-parent')).toBe('m2')

    // Delete parent room: banner degrades gracefully and disables sending (banner + per-message).
    await act(async () => {
      deleteRoom('room-parent')
    })
    expect(findByTestId(container, 'room-branch-parent-link')).toBeUndefined()
    expect(findByTestId(container, 'room-branch-parent-missing')?.textContent).toBe('Branched from Budget Review (deleted)')
    expect(findByTestId(container, 'room-branch-send-conclusion')?.disabled).toBe(true)
    expect(findAllByTestId(container, 'room-send-to-parent')).toHaveLength(0)
  })

  it('requires explicit confirmation before sending a conclusion, attributes provenance, and links back to the branch', async () => {
    const branched = (await branchRoom('room-parent', 'm2'))!
    await act(async () => {
      root!.render(createElement(RoomView, { id: branched.id }))
    })

    const sendBtn = findByTestId(container, 'room-branch-send-conclusion')!
    expect(sendBtn.disabled).toBe(false)
    await act(async () => {
      sendBtn.dispatchEvent(new Event('click'))
    })

    // Dialog opens with a preview, but nothing has been posted to the parent yet.
    expect(findByTestId(container, 'room-branch-conclusion-preview')?.textContent).toContain('Option B doubles runway.')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-parent')?.messages).toHaveLength(3)

    // Cancel does not send anything.
    const cancelBtn = findButtonByText(container, 'Cancel')!
    await act(async () => {
      cancelBtn.dispatchEvent(new Event('click'))
    })
    expect(findByTestId(container, 'room-branch-confirm-send')).toBeUndefined()
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-parent')?.messages).toHaveLength(3)

    // Open from a specific assistant message ("Send to parent") and explicitly confirm.
    const sendToParentBtns = findAllByTestId(container, 'room-send-to-parent')
    expect(sendToParentBtns).toHaveLength(2)
    await act(async () => {
      sendToParentBtns[0]!.dispatchEvent(new Event('click'))
    })
    expect(findByTestId(container, 'room-branch-conclusion-preview')?.textContent).toContain('Option A keeps scope tight.')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room-parent')?.messages).toHaveLength(3)

    await act(async () => {
      findByTestId(container, 'room-branch-confirm-send')!.dispatchEvent(new Event('click'))
    })

    const parent = useRooms.getState().rooms.find((r) => r.id === 'room-parent')!
    expect(parent.messages).toHaveLength(4)
    const posted = parent.messages.at(-1)!
    expect(posted.author).toBe('User')
    expect(posted.text).toContain('Option A keeps scope tight.')
    expect(posted.branchSource).toEqual({
      roomId: branched.id,
      roomTitle: branched.title,
      messageId: 'm1',
      author: 'Muse'
    })
    expect(findByTestId(container, 'room-branch-sent-notice')?.textContent).toContain('Sent to Budget Review')
    expect(findByTestId(container, 'room-branch-view-parent')).toBeDefined()

    // Render parent room: provenance badge links back to the branch message.
    await act(async () => {
      root!.render(createElement(RoomView, { id: 'room-parent' }))
    })
    const sourceLink = findByTestId(container, 'room-branch-source-link')
    expect(sourceLink?.textContent).toBe(`From branch: ${branched.title}`)
    await act(async () => {
      sourceLink!.dispatchEvent(new Event('click'))
    })
    expect(useBotStore.getState().selectedBotId).toBe(branched.id)
    expect(takeRoomMessageFocus(branched.id)).toBe('m1')

    // Deleting the branch room degrades the provenance badge to non-clickable text.
    await act(async () => {
      deleteRoom(branched.id)
    })
    expect(findByTestId(container, 'room-branch-source-link')).toBeUndefined()
    expect(findByTestId(container, 'room-branch-source-badge')?.textContent).toBe(`From branch: ${branched.title}`)
  })

  it('warns in the confirmation dialog when the parent room is linked to Slack', async () => {
    const branched = (await branchRoom('room-parent', 'm2'))!
    await act(async () => {
      useRooms.setState((s) => ({
        slackDestinations: { ...s.slackDestinations, 'room-parent': { channel: 'C42-launch' } }
      }))
      root!.render(createElement(RoomView, { id: branched.id }))
    })

    await act(async () => {
      findByTestId(container, 'room-branch-send-conclusion')!.dispatchEvent(new Event('click'))
    })
    const warning = findByTestId(container, 'room-branch-slack-warning')
    expect(warning).toBeDefined()
    expect(warning!.textContent).toBe(
      translate('en', 'This parent room is linked to Slack ({channel}); sending will also post this conclusion to that channel.', {
        channel: 'C42-launch'
      })
    )

    // Removing the Slack binding hides the warning.
    await act(async () => {
      useRooms.setState({ slackDestinations: {} })
    })
    expect(findByTestId(container, 'room-branch-slack-warning')).toBeUndefined()
  })

  it('deduplicates rapid double-clicks on the confirm button so only one conclusion is posted', async () => {
    const branched = (await branchRoom('room-parent', 'm2'))!
    await act(async () => {
      root!.render(createElement(RoomView, { id: branched.id }))
    })
    await act(async () => {
      findByTestId(container, 'room-branch-send-conclusion')!.dispatchEvent(new Event('click'))
    })
    const confirmBtn = findByTestId(container, 'room-branch-confirm-send')!
    await act(async () => {
      confirmBtn.dispatchEvent(new Event('click'))
      confirmBtn.dispatchEvent(new Event('click'))
    })
    const parent = useRooms.getState().rooms.find((r) => r.id === 'room-parent')!
    expect(parent.messages).toHaveLength(4)
    expect(parent.messages.filter((m) => m.branchSource?.roomId === branched.id)).toHaveLength(1)
  })

  it.each(['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const)('renders localized branch banner and actions in %s', async (locale: Locale) => {
    usePrefsStore.setState({ locale })
    const branched = (await branchRoom('room-parent', 'm1'))!
    await act(async () => {
      root!.render(createElement(RoomView, { id: branched.id }))
    })
    expect(findByTestId(container, 'room-branch-parent-link')?.textContent).toBe(
      translate(locale, 'Branched from {room}', { room: 'Budget Review' })
    )
    expect(findByTestId(container, 'room-branch-send-conclusion')?.textContent).toBe(
      translate(locale, 'Send conclusion…')
    )
    expect(findByTestId(container, 'room-send-to-parent')?.textContent).toBe(
      translate(locale, 'Send to parent')
    )
  })
})
