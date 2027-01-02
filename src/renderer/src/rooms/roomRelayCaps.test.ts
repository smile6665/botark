import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus, IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { desktopNotice } from '@/lib/desktopCopy'
import { desktopNotices } from '@/lib/desktopNotices'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import { resetOutboxPumpLifecycle } from '@/services/outboxDispatcher'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { turnPrompt, type CollabRoom, type RoomMember } from './model'
import { branchRoom } from './roomStore'
import {
  DEFAULT_ALLOW_RELAY_RETURN,
  DEFAULT_MAX_RELAY_HOPS,
  DEFAULT_MAX_REVISITS_PER_MEMBER,
  MAX_MAX_RELAY_HOPS,
  MAX_MAX_REVISITS_PER_MEMBER,
  MIN_MAX_RELAY_HOPS,
  MIN_MAX_REVISITS_PER_MEMBER,
  clampMaxRelayHops,
  clampMaxRevisitsPerMember,
  evaluateRelayHandoff,
  normalizeAllowRelayReturn,
  normalizeRoomRelayChain,
  recordRelayTurn,
  resolveRoomRelayCaps
} from './roomRelayCaps'
import {
  continueRoom,
  deliverQueuedRoomMemberTurn,
  flushRoomPersistence,
  setRoomAdministrator,
  stopRoom,
  submitBrief,
  updateRoomConfig,
  useRooms
} from './roomStore'
import { RoomInspectorPanel } from './RoomInspectorPanel'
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
  MarkdownText: () => null
}))
vi.mock('@/components/chat/MediaPreview', () => ({
  MediaPreview: () => null
}))
vi.mock('@/components/chat/NativeDocumentDialog', () => ({
  NativeDocumentDialog: () => null
}))
vi.mock('@/rooms/RoomGoalStrip', () => ({
  RoomGoalStrip: () => null,
  collectOnlineBotIds: () => new Set<string>(),
  memberLiveStatusText: () => undefined
}))
vi.mock('@/rooms/WorkspaceTools', () => ({
  WorkspaceTools: () => null
}))
vi.mock('@/rooms/RoomMemorySection', () => ({
  RoomMemorySection: () => null
}))
vi.mock('@/rooms/SlackPanel', () => ({
  SlackPanel: () => null
}))
vi.mock('@/rooms/RoomAvatarEditorDialog', () => ({
  RoomAvatarEditorDialog: () => null
}))
vi.mock('@/components/ui/GrokBotMark', () => ({
  GrokBotMark: () => null
}))
vi.mock('@/components/ui/Menu', () => ({
  Menu: () => null,
  MenuTrigger: () => null,
  MenuContent: () => null,
  MenuItem: () => null,
  MENU_SURFACE: ''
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
    setAttribute(name: string, value: unknown) { this.attributes[name] = String(value) }
    removeAttribute(name: string) { delete this.attributes[name] }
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
  textContent: string
  dispatchEvent: (event: unknown) => boolean
}

function findByTestId(root: TestNode, testId: string): TestNode | undefined {
  if (root.attributes?.['data-testid'] === testId) return root
  for (const child of root.childNodes) {
    const found = findByTestId(child, testId)
    if (found) return found
  }
  return undefined
}

function findByAriaLabel(root: TestNode, label: string): TestNode[] {
  const out: TestNode[] = []
  const walk = (node: TestNode) => {
    if (node.attributes?.['aria-label'] === label) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    map,
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() }
  }
}

function makeMember(botId: string, name: string): RoomMember {
  return { botId, name, accountId: `acc_${botId}`, platform: 'dot', cursor: 0 }
}

const ROSTER_2 = [makeMember('alpha', 'Alpha'), makeMember('beta', 'Beta')]
const ROSTER_4 = [
  makeMember('alpha', 'Alpha'),
  makeMember('beta', 'Beta'),
  makeMember('gamma', 'Gamma'),
  makeMember('delta', 'Delta')
]

function setupRoom(opts: {
  room?: Partial<CollabRoom>
  roster?: RoomMember[]
  getStatus?: (accountId: string) => ConnectionStatus
  respond: (msg: OutgoingMessage, turn: number) => string
}) {
  const roster = opts.roster ?? ROSTER_2
  const room: CollabRoom = {
    id: 'room-relay',
    title: 'Relay Room',
    brief: '',
    members: roster.map((m) => ({ ...m })),
    mode: 'auto',
    limit: 24,
    messages: [],
    ...opts.room
  }
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = roster.map((m) => {
    accounts[m.accountId] = {
      id: m.accountId,
      platformId: m.platform,
      displayName: m.name,
      handle: m.name.toLowerCase(),
      status: 'online'
    }
    return {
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
    }
  })
  useRooms.setState({
    rooms: [room],
    speakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    roundLimitPauses: {},
    slackDestinations: {},
    externalAudiences: {}
  })
  useBotStore.setState({ bots, accounts, typing: {}, activity: {}, messages: {}, selectedBotId: room.id, infoPanelOpen: false })

  const sent: OutgoingMessage[] = []
  const listeners = new Set<(msg: IncomingMessage) => void>()
  const adapter = {
    id: 'dot',
    name: 'Dot',
    getStatus: (accountId: string) => opts.getStatus?.(accountId) ?? 'online',
    subscribe: () => () => {},
    onMessage: (cb: (msg: IncomingMessage) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
      sent.push(msg)
      const text = opts.respond(msg, sent.length)
      msg.onAccepted?.()
      for (const listener of [...listeners]) {
        listener({
          id: `reply_${sent.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId ?? `sess_${msg.accountId}`,
          text,
          createdAt: sent.length
        })
      }
      return { messageId: `rcpt_${sent.length}`, acceptedAt: sent.length, sessionId: msg.sessionId ?? `sess_${msg.accountId}` }
    }
  } as unknown as PlatformAdapter
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return { room, sent }
}

const RELAY_UI_KEYS = [
  'Relay {hops}/{max}',
  'Continue for {count} more relays',
  'Continue with a fresh chain',
  'Allow hand-back and continue',
  'Relay loop prevention',
  'Pause autonomous handoffs before bots get stuck in a loop.',
  'Max relay hops',
  'Max turns per member',
  'Allow relay return',
  'Relay hop limit reached ({0}). Still awaiting: {1}',
  'Relay hop limit reached ({0}).',
  'Per-member relay limit reached ({0}) for {1}. Still awaiting: {2}',
  'Per-member relay limit reached ({0}) for {1}.',
  'Immediate relay return blocked (@{0} → @{1}).'
] as const

describe('Relay loop-prevention caps (#330)', () => {
  const initialLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    vi.stubGlobal('localStorage', memoryStorage())
    resetOutboxPumpLifecycle()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [], roundLimitPauses: {} })
    usePrefsStore.setState({ locale: initialLocale })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('clamping and normalization', () => {
    it('clamps out-of-range maxRelayHops (0, -1, 999, NaN, string) to [1, 15] with default 6', () => {
      expect(clampMaxRelayHops(0)).toBe(MIN_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(-1)).toBe(MIN_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(-50)).toBe(MIN_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(999)).toBe(MAX_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(Number.NaN)).toBe(DEFAULT_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops('4')).toBe(DEFAULT_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(Infinity)).toBe(DEFAULT_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(undefined)).toBe(DEFAULT_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(null)).toBe(DEFAULT_MAX_RELAY_HOPS)
      expect(clampMaxRelayHops(8)).toBe(8)
      expect(clampMaxRelayHops(7.6)).toBe(8)
    })

    it('clamps out-of-range maxRevisitsPerMember (0, -1, 999, NaN, string) to [1, 10] with default 3', () => {
      expect(clampMaxRevisitsPerMember(0)).toBe(MIN_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(-1)).toBe(MIN_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(999)).toBe(MAX_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(Number.NaN)).toBe(DEFAULT_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember('2')).toBe(DEFAULT_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(-Infinity)).toBe(DEFAULT_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(undefined)).toBe(DEFAULT_MAX_REVISITS_PER_MEMBER)
      expect(clampMaxRevisitsPerMember(4)).toBe(4)
    })

    it('normalizes allowRelayReturn and resolves safe defaults for missing room fields', () => {
      expect(normalizeAllowRelayReturn(false)).toBe(false)
      expect(normalizeAllowRelayReturn(true)).toBe(true)
      expect(normalizeAllowRelayReturn('false')).toBe(DEFAULT_ALLOW_RELAY_RETURN)
      expect(normalizeAllowRelayReturn(0)).toBe(DEFAULT_ALLOW_RELAY_RETURN)
      expect(normalizeAllowRelayReturn(undefined)).toBe(DEFAULT_ALLOW_RELAY_RETURN)

      expect(resolveRoomRelayCaps({})).toEqual({
        maxRelayHops: 6,
        maxRevisitsPerMember: 3,
        allowRelayReturn: true
      })
      expect(resolveRoomRelayCaps({ maxRelayHops: 999, maxRevisitsPerMember: 0, allowRelayReturn: false })).toEqual({
        maxRelayHops: 15,
        maxRevisitsPerMember: 1,
        allowRelayReturn: false
      })
    })

    it('normalizes persisted relayChain counters safely', () => {
      expect(normalizeRoomRelayChain(undefined)).toBeUndefined()
      expect(normalizeRoomRelayChain('bad')).toBeUndefined()
      expect(normalizeRoomRelayChain({ hops: 0, memberTurns: {} })).toBeUndefined()
      expect(normalizeRoomRelayChain({ hops: 999, memberTurns: { a: 99, b: -1, '': 3, c: 'x' } })).toEqual({
        hops: 15,
        memberTurns: { a: 10 }
      })
    })
  })

  describe('pure handoff evaluation and turn recording', () => {
    it('never caps manual rooms or mandatory coordinator reports', () => {
      const manual = evaluateRelayHandoff({
        room: { mode: 'manual', maxRelayHops: 1, maxRevisitsPerMember: 1, allowRelayReturn: false, relayChain: { hops: 5, memberTurns: { b: 5 } } },
        speakerBotId: 'a',
        speakerDepth: 5,
        invokedByBotId: 'b',
        targetBotIds: ['b']
      })
      expect(manual).toEqual({ allowedBotIds: ['b'], blockedBotIds: [], nextDepth: 5 })

      const report = evaluateRelayHandoff({
        room: { mode: 'auto', coordinatorId: 'coord', maxRelayHops: 1, maxRevisitsPerMember: 1, allowRelayReturn: false, relayChain: { hops: 5, memberTurns: { coord: 5 } } },
        speakerBotId: 'worker',
        speakerDepth: 1,
        invokedByBotId: 'coord',
        targetBotIds: ['coord']
      })
      expect(report).toEqual({ allowedBotIds: ['coord'], blockedBotIds: [], nextDepth: 0 })
    })

    it('does not inflate counters for tool continuations or coordinator reports', () => {
      let chain = recordRelayTurn(undefined, { botId: 'a', depth: 0 })
      expect(chain).toEqual({ hops: 0, memberTurns: { a: 1 } })
      chain = recordRelayTurn(chain, { botId: 'a', depth: 0, isToolContinuation: true })
      expect(chain).toEqual({ hops: 0, memberTurns: { a: 1 } })
      chain = recordRelayTurn(chain, { botId: 'a', depth: 1, isCoordinatorReport: true })
      expect(chain).toEqual({ hops: 0, memberTurns: { a: 1 } })
      chain = recordRelayTurn(chain, { botId: 'b', depth: 1 })
      expect(chain).toEqual({ hops: 1, memberTurns: { a: 1, b: 1 } })
    })
  })

  describe('autonomous room loop integration', () => {
    it('stops A→B→A→B ping-pong at maxRevisitsPerMember before maxRelayHops', async () => {
      const { sent } = setupRoom({
        respond: (msg, n) => `@${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'} step ${n}`
      })

      await submitBrief('room-relay', '@Alpha start ping-pong')

      // Alpha(0) → Beta(1) → Alpha(2) → Beta(3) → Alpha(4) → Beta(5); Beta's next handoff to Alpha is blocked.
      expect(sent.map((m) => m.accountId)).toEqual([
        'acc_alpha', 'acc_beta', 'acc_alpha', 'acc_beta', 'acc_alpha', 'acc_beta'
      ])
      const state = useRooms.getState()
      const room = state.rooms[0]!
      expect(room.relayChain).toEqual({ hops: 5, memberTurns: { alpha: 3, beta: 3 } })
      expect(room.relayChain!.hops).toBeLessThan(6)
      const pause = state.roundLimitPauses['room-relay']
      expect(pause).toMatchObject({
        reason: 'max-revisits',
        limit: 3,
        relayMemberBotIds: ['alpha']
      })
      expect(pause?.pending.map((p) => p.botId)).toEqual(['alpha'])
      expect(state.errors['room-relay']).toBe('单成员接力已达 3 次上限（@Alpha），待回复：@Alpha')
      expect(desktopNotice(state.errors['room-relay'])).toBe(
        'Per-member relay limit reached (3) for @Alpha. Still awaiting: @Alpha'
      )
    })

    it('stops long multi-member chains at maxRelayHops', async () => {
      const order = ['Alpha', 'Beta', 'Gamma', 'Delta'] as const
      const { sent } = setupRoom({
        roster: ROSTER_4,
        room: { maxRelayHops: 6, maxRevisitsPerMember: 5 },
        respond: (msg, n) => {
          const idx = order.findIndex((name) => `acc_${name.toLowerCase()}` === msg.accountId)
          const next = order[(idx + 1) % order.length]!
          return `@${next} hop ${n}`
        }
      })

      await submitBrief('room-relay', '@Alpha begin long chain')

      // Depth 0 (Alpha) + 6 relay hops (Beta, Gamma, Delta, Alpha, Beta, Gamma) = 7 turns.
      expect(sent).toHaveLength(7)
      const state = useRooms.getState()
      expect(state.rooms[0]?.relayChain?.hops).toBe(6)
      const pause = state.roundLimitPauses['room-relay']
      expect(pause).toMatchObject({ reason: 'max-relay-hops', limit: 6 })
      expect(pause?.pending.map((p) => p.botId)).toEqual(['delta'])
      expect(state.errors['room-relay']).toBe('已达接力上限（6 跳），待回复：@Delta')
      expect(desktopNotice(state.errors['room-relay'])).toBe('Relay hop limit reached (6). Still awaiting: @Delta')
    })

    it('blocks immediate hand-back when allowRelayReturn is false while allowing A→B→C', async () => {
      // Case 1: B tries to hand straight back to A -> blocked & paused with relay-return reason.
      const first = setupRoom({
        room: { allowRelayReturn: false },
        respond: (msg) => (msg.accountId === 'acc_alpha' ? '@Beta please review' : '@Alpha here is my review')
      })
      await submitBrief('room-relay', '@Alpha start')
      expect(first.sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_beta'])
      const pause = useRooms.getState().roundLimitPauses['room-relay']
      expect(pause).toMatchObject({ reason: 'relay-return', relayMemberBotIds: ['alpha'] })
      expect(useRooms.getState().errors['room-relay']).toBe('已阻止立即回传接力（@Beta → @Alpha）')
      expect(desktopNotice(useRooms.getState().errors['room-relay'])).toBe(
        'Immediate relay return blocked (@Beta → @Alpha).'
      )

      // Case 2: B mentions both @Alpha (blocked return) and @Gamma (allowed forward) -> A→B→C runs.
      vi.restoreAllMocks()
      const roster3 = [makeMember('alpha', 'Alpha'), makeMember('beta', 'Beta'), makeMember('gamma', 'Gamma')]
      const second = setupRoom({
        roster: roster3,
        room: { allowRelayReturn: false },
        respond: (msg) => {
          if (msg.accountId === 'acc_alpha') return '@Beta review this'
          if (msg.accountId === 'acc_beta') return '@Alpha @Gamma please verify'
          return '[FINAL]\nVerified by Gamma'
        }
      })
      await submitBrief('room-relay', '@Alpha start')
      expect(second.sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_beta', 'acc_gamma'])
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
      expect(useRooms.getState().roundLimitPauses['room-relay']).toBeUndefined()
    })

    it('resets chain counters on a new human brief and on Continue while preserving queued outbox items', async () => {
      let gammaOffline = true
      const roster3 = [makeMember('alpha', 'Alpha'), makeMember('beta', 'Beta'), makeMember('gamma', 'Gamma')]
      let finishAfterContinue = false
      const { sent } = setupRoom({
        roster: roster3,
        room: { maxRelayHops: 6, maxRevisitsPerMember: 2 },
        getStatus: (acc) => (acc === 'acc_gamma' && gammaOffline ? 'offline' : 'online'),
        respond: (msg, n) => {
          if (msg.accountId === 'acc_gamma') return '[FINAL]\nGamma wrapped up'
          if (finishAfterContinue) return 'Alpha wrapping up before Gamma'
          return `@${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'} ping ${n}`
        }
      })

      await submitBrief('room-relay', '@Alpha start')
      // Alpha(1), Beta(1), Alpha(2), Beta(2) -> pauses at maxRevisitsPerMember=2.
      expect(sent).toHaveLength(4)
      expect(useRooms.getState().roundLimitPauses['room-relay']?.reason).toBe('max-revisits')

      // Enqueue a deferred outbox item for Gamma while the room is paused at the relay cap.
      const triggerId = useRooms.getState().rooms[0]!.messages.at(-1)!.id
      await useOutboxStore.getState().enqueue({
        id: 'out_gamma_followup',
        target: { kind: 'room-member', roomId: 'room-relay', memberBotId: 'gamma', accountId: 'acc_gamma' },
        text: '@Gamma queued follow-up during relay pause',
        roomTriggerId: triggerId,
        roomRoundBudget: 2
      })
      await useOutboxStore.getState().pause('room:room-relay:gamma', 'round-limit')

      // Direct outbox delivery while relay-paused must stay gated and keep the accurate relay error.
      gammaOffline = false
      const blocked = await deliverQueuedRoomMemberTurn(
        useOutboxStore.getState().queues['room:room-relay:gamma']!.items[0]!
      )
      expect(blocked.ok).toBe(false)
      expect(useRooms.getState().errors['room-relay']).toContain('单成员接力已达 2 次上限')

      // Continue resets chain counters, resumes pending Alpha, and delivers the queued Gamma outbox item.
      finishAfterContinue = true
      await continueRoom('room-relay')

      expect(sent.map((m) => m.accountId)).toEqual([
        'acc_alpha', 'acc_beta', 'acc_alpha', 'acc_beta', 'acc_alpha', 'acc_gamma'
      ])
      expect(useOutboxStore.getState().queues['room:room-relay:gamma']).toBeUndefined()
      expect(useRooms.getState().roundLimitPauses['room-relay']).toBeUndefined()
      expect(useRooms.getState().errors['room-relay']).toBeUndefined()

      // A fresh human brief also starts a brand-new chain with zeroed counters before the first turn.
      finishAfterContinue = false
      sent.length = 0
      await submitBrief('room-relay', '@Alpha new human instruction')
      expect(sent).toHaveLength(4)
      expect(useRooms.getState().rooms[0]?.relayChain).toEqual({ hops: 3, memberTurns: { alpha: 2, beta: 2 } })
    })

    it('composes cleanly with #258 round-limit pauses (whichever limit hits first wins)', async () => {
      const { sent } = setupRoom({
        room: { limit: 2, maxRelayHops: 6, maxRevisitsPerMember: 3 },
        respond: (msg, n) => (n >= 4 ? '[FINAL]\nDone after both continuations' : `@${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'} round ${n}`)
      })

      await submitBrief('room-relay', '@Alpha start')
      expect(sent).toHaveLength(2)
      const pause = useRooms.getState().roundLimitPauses['room-relay']
      expect(pause?.reason).toBeUndefined()
      expect(pause?.limit).toBe(2)
      expect(useRooms.getState().errors['room-relay']).toContain('已达 2 轮上限')

      await continueRoom('room-relay')
      expect(sent).toHaveLength(4)
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
      expect(useRooms.getState().roundLimitPauses['room-relay']).toBeUndefined()
    })

    it('never restricts manual mode rooms or coordinator teammate reports', async () => {
      // Manual mode: even with the tightest caps (1 hop, 1 turn, no return), user @mentions always run.
      const manual = setupRoom({
        room: { mode: 'manual', maxRelayHops: 1, maxRevisitsPerMember: 1, allowRelayReturn: false },
        respond: () => '@Beta unsolicited mention'
      })
      await submitBrief('room-relay', '@Alpha first')
      await submitBrief('room-relay', '@Alpha second')
      await submitBrief('room-relay', '@Beta third')
      expect(manual.sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_alpha', 'acc_beta'])
      expect(useRooms.getState().rooms[0]?.relayChain).toBeUndefined()
      expect(useRooms.getState().roundLimitPauses['room-relay']).toBeUndefined()

      // Coordinator room: teammate reports return to coordinator even when allowRelayReturn is false.
      vi.restoreAllMocks()
      const roster = [makeMember('coord', 'Coord'), makeMember('w1', 'Worker1'), makeMember('w2', 'Worker2')]
      const coordCalls: string[] = []
      setupRoom({
        roster,
        room: { id: 'room-coord', coordinatorId: 'coord', maxRevisitsPerMember: 2, allowRelayReturn: false },
        respond: (msg) => {
          coordCalls.push(msg.accountId)
          if (msg.accountId === 'acc_coord') {
            const n = coordCalls.filter((c) => c === 'acc_coord').length
            if (n === 1) return '@Worker1 check part 1'
            if (n === 2) return '@Worker2 check part 2'
            return '[FINAL]\nAll parts checked'
          }
          return 'Worker report ready'
        }
      })
      // Ensure botStore has coordinator room roster before creating via setRoomAdministrator check.
      await submitBrief('room-coord', 'Coordinate the review')
      expect(coordCalls).toEqual(['acc_coord', 'acc_w1', 'acc_coord', 'acc_w2', 'acc_coord'])
      expect(useRooms.getState().roundLimitPauses['room-coord']).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
      // Coordinator reports did not inflate coordinator's revisit counter.
      expect(useRooms.getState().rooms[0]?.relayChain?.memberTurns['coord']).toBe(1)
      expect(typeof setRoomAdministrator).toBe('function')
    })

    it('does not inflate coordinator relay depth on a deferred teammate report in the outbox or continueRoom', async () => {
      const coordRoster = [
        makeMember('coord', 'Coord'),
        makeMember('w1', 'Worker1'),
        makeMember('w2', 'Worker2'),
        makeMember('w3', 'Worker3')
      ]
      const seededMessages = [
        { id: 'm0', author: 'User', text: 'Coordinate review', createdAt: 1 },
        { id: 'm1', author: 'Coord', authorBotId: 'coord', text: '@Worker1 @Worker2 inspect', createdAt: 2 },
        { id: 'm2', author: 'Worker1', authorBotId: 'w1', text: 'Worker1 report ready', createdAt: 3 }
      ]
      let coordTurns = 0
      const { sent } = setupRoom({
        roster: coordRoster,
        room: {
          id: 'room-coord-defer',
          coordinatorId: 'coord',
          maxRelayHops: 2,
          maxRevisitsPerMember: 5,
          limit: 10,
          relayChain: { hops: 1, memberTurns: { coord: 1, w1: 1 } },
          messages: seededMessages
        },
        respond: (msg) => {
          if (msg.accountId === 'acc_coord') {
            coordTurns++
            return coordTurns === 1 ? '@Worker3 please cross-check' : '[FINAL]\nAll worker reports verified'
          }
          return 'Worker3 cross-check complete'
        }
      })

      await useOutboxStore.getState().enqueue({
        id: 'out_coord_report',
        target: { kind: 'room-member', roomId: 'room-coord-defer', memberBotId: 'coord', accountId: 'acc_coord' },
        text: 'Worker1 report ready',
        roomTriggerId: 'm2',
        roomHandoffId: 'm2',
        roomRoundBudget: 6
      })
      const queued = useOutboxStore.getState().queues['room:room-coord-defer:coord']!.items[0]!
      const outcome = await deliverQueuedRoomMemberTurn(queued)

      expect(outcome.ok).toBe(true)
      expect(sent.map((m) => m.accountId)).toEqual(['acc_coord', 'acc_w3', 'acc_coord'])
      expect(useRooms.getState().roundLimitPauses['room-coord-defer']).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)

      // Same exemption applies when continueRoom resumes a paused coordinator report.
      sent.length = 0
      coordTurns = 0
      useOutboxStore.setState({ queues: {} })
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => ({
          ...r,
          finalId: undefined,
          relayChain: { hops: 1, memberTurns: { coord: 1, w1: 1 } }
        })),
        roundLimitPauses: {
          ...s.roundLimitPauses,
          'room-coord-defer': {
            limit: 2,
            reason: 'max-relay-hops',
            pending: [{ botId: 'coord', triggerId: 'm2', handoffId: 'm2' }]
          }
        }
      }))
      await continueRoom('room-coord-defer')
      expect(sent.map((m) => m.accountId)).toEqual(['acc_coord', 'acc_w3', 'acc_coord'])
      expect(useRooms.getState().roundLimitPauses['room-coord-defer']).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.relayChain?.hops).toBe(1)
    })

    it('surfaces a blocked hand-back after the remaining queue drains instead of dropping it silently', async () => {
      const roster3 = [makeMember('alpha', 'Alpha'), makeMember('beta', 'Beta'), makeMember('gamma', 'Gamma')]
      let allowAlphaFinal = false
      const { sent } = setupRoom({
        roster: roster3,
        room: { allowRelayReturn: false },
        respond: (msg) => {
          if (msg.accountId === 'acc_alpha') {
            return allowAlphaFinal ? '[FINAL]\nAlpha synthesized after explicit Continue' : '@Beta @Gamma please review'
          }
          if (msg.accountId === 'acc_beta') return '@Alpha Beta result'
          return 'Gamma notes without a final marker'
        }
      })

      await submitBrief('room-relay', '@Alpha start parallel review')

      // Gamma still ran, and Beta's blocked hand-back to Alpha is surfaced once the queue drains.
      expect(sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_beta', 'acc_gamma'])
      const pause = useRooms.getState().roundLimitPauses['room-relay']
      expect(pause).toMatchObject({ reason: 'relay-return', relayMemberBotIds: ['alpha'] })
      expect(pause?.pending.map((p) => p.botId)).toEqual(['alpha'])
      expect(useRooms.getState().errors['room-relay']).toBe('已阻止立即回传接力（@Beta → @Alpha）')
      expect(desktopNotice(useRooms.getState().errors['room-relay'])).toBe(
        'Immediate relay return blocked (@Beta → @Alpha).'
      )

      // Continue lets the user explicitly allow the hand-back and finish.
      allowAlphaFinal = true
      await continueRoom('room-relay')
      expect(sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_beta', 'acc_gamma', 'acc_alpha'])
      expect(useRooms.getState().roundLimitPauses['room-relay']).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
    })

    it('excludes in-flight sending outbox items from Still awaiting member names', async () => {
      setupRoom({
        room: {
          limit: 6,
          messages: [{ id: 'm1', author: 'User', text: 'start', createdAt: 1 }]
        },
        respond: () => 'ok'
      })
      useOutboxStore.setState({
        queues: {
          'room:room-relay:alpha': {
            key: 'room:room-relay:alpha',
            target: { kind: 'room-member', roomId: 'room-relay', memberBotId: 'alpha', accountId: 'acc_alpha' },
            items: [
              {
                id: 'out_alpha_sending',
                target: { kind: 'room-member', roomId: 'room-relay', memberBotId: 'alpha', accountId: 'acc_alpha' },
                text: 'in flight',
                status: 'sending',
                createdAt: new Date(1).toISOString(),
                updatedAt: new Date(1).toISOString()
              }
            ]
          },
          'room:room-relay:beta': {
            key: 'room:room-relay:beta',
            target: { kind: 'room-member', roomId: 'room-relay', memberBotId: 'beta', accountId: 'acc_beta' },
            items: [
              {
                id: 'out_beta_queued',
                target: { kind: 'room-member', roomId: 'room-relay', memberBotId: 'beta', accountId: 'acc_beta' },
                text: 'still queued',
                roomTriggerId: 'm1',
                roomRoundBudget: 0,
                status: 'queued',
                createdAt: new Date(1).toISOString(),
                updatedAt: new Date(1).toISOString()
              }
            ]
          }
        }
      })

      await deliverQueuedRoomMemberTurn(
        useOutboxStore.getState().queues['room:room-relay:beta']!.items[0]!
      )
      expect(useRooms.getState().errors['room-relay']).toBe('已达 6 轮上限，待回复：@Beta')
      expect(useRooms.getState().errors['room-relay']).not.toContain('@Alpha')
    })

    it('keeps relay counters out of provider prompts and mobile snapshots', async () => {
      setupRoom({
        room: {
          maxRelayHops: 9,
          maxRevisitsPerMember: 4,
          allowRelayReturn: false,
          relayChain: { hops: 4, memberTurns: { alpha: 3, beta: 2 } },
          messages: [{ id: 'm1', author: 'User', text: 'Discuss the launch plan', createdAt: 1 }]
        },
        respond: () => '[FINAL]\nDone'
      })
      const room = useRooms.getState().rooms[0]!
      const prompt = turnPrompt(room, room.members[0]!)
      expect(prompt).not.toContain('relayChain')
      expect(prompt).not.toContain('maxRelayHops')
      expect(prompt).not.toContain('maxRevisitsPerMember')
      expect(prompt).not.toContain('allowRelayReturn')
      expect(prompt).not.toContain('memberTurns')

      const snapshot = createMobileSnapshotBuilder()(undefined, {})
      const mobileRoom = snapshot.rooms?.find((r) => r.id === 'room-relay')
      expect(mobileRoom).toBeDefined()
      expect(mobileRoom).not.toHaveProperty('relayChain')
      expect(mobileRoom).not.toHaveProperty('maxRelayHops')
      expect(mobileRoom).not.toHaveProperty('maxRevisitsPerMember')
      expect(mobileRoom).not.toHaveProperty('allowRelayReturn')
    })
  })

  describe('persistence and branching (#299)', () => {
    it('round-trips relay settings and counters, defaults missing fields, and clamps corrupt persisted values', async () => {
      const configured: CollabRoom = {
        id: 'room-cfg',
        title: 'Configured',
        brief: '',
        members: ROSTER_2,
        mode: 'auto',
        limit: 12,
        messages: [],
        maxRelayHops: 11,
        maxRevisitsPerMember: 5,
        allowRelayReturn: false,
        relayChain: { hops: 3, memberTurns: { alpha: 2, beta: 1 } }
      }
      const legacy: CollabRoom = {
        id: 'room-legacy',
        title: 'Legacy',
        brief: '',
        members: ROSTER_2,
        mode: 'auto',
        limit: 6,
        messages: []
      }
      useRooms.setState({ rooms: [configured, legacy] })
      flushRoomPersistence()
      await useRooms.persist.rehydrate()

      const [restoredCfg, restoredLegacy] = useRooms.getState().rooms
      expect(restoredCfg).toMatchObject({
        maxRelayHops: 11,
        maxRevisitsPerMember: 5,
        allowRelayReturn: false,
        relayChain: { hops: 3, memberTurns: { alpha: 2, beta: 1 } }
      })
      expect(restoredLegacy).not.toHaveProperty('maxRelayHops')
      expect(restoredLegacy).not.toHaveProperty('maxRevisitsPerMember')
      expect(restoredLegacy).not.toHaveProperty('allowRelayReturn')
      expect(restoredLegacy).not.toHaveProperty('relayChain')
      expect(resolveRoomRelayCaps(restoredLegacy!)).toEqual({
        maxRelayHops: 6,
        maxRevisitsPerMember: 3,
        allowRelayReturn: true
      })

      // Corrupt / out-of-range persisted values clamp safely on rehydrate.
      const store = globalThis.localStorage
      store.setItem(
        'botark-collaboration-rooms',
        JSON.stringify({
          state: {
            rooms: [
              { id: 'bad-1', title: 'Zero/Neg', mode: 'auto', limit: 6, maxRelayHops: 0, maxRevisitsPerMember: -1, allowRelayReturn: 'no' },
              { id: 'bad-2', title: 'Huge', mode: 'auto', limit: 6, maxRelayHops: 999, maxRevisitsPerMember: 999 },
              { id: 'bad-3', title: 'String', mode: 'auto', limit: 6, maxRelayHops: 'oops', maxRevisitsPerMember: null }
            ]
          },
          version: 0
        })
      )
      await useRooms.persist.rehydrate()
      const [bad1, bad2, bad3] = useRooms.getState().rooms
      expect(bad1).toMatchObject({ maxRelayHops: 1, maxRevisitsPerMember: 1, allowRelayReturn: true })
      expect(bad2).toMatchObject({ maxRelayHops: 15, maxRevisitsPerMember: 10 })
      expect(bad3).toMatchObject({ maxRelayHops: 6, maxRevisitsPerMember: 3 })
    })

    it('branched rooms inherit relay cap settings and start with zeroed counters and no pause', async () => {
      const parent: CollabRoom = {
        id: 'room-parent',
        title: 'Parent Room',
        brief: 'Parent brief',
        members: ROSTER_2,
        mode: 'auto',
        limit: 10,
        maxRelayHops: 12,
        maxRevisitsPerMember: 4,
        allowRelayReturn: false,
        relayChain: { hops: 5, memberTurns: { alpha: 3, beta: 2 } },
        messages: [
          { id: 'm1', author: 'User', text: 'Start', createdAt: 1 },
          { id: 'm2', author: 'Alpha', authorBotId: 'alpha', text: '@Beta check', createdAt: 2 }
        ]
      }
      useRooms.setState({
        rooms: [parent],
        roundLimitPauses: {
          [parent.id]: { limit: 3, reason: 'max-revisits', pending: [{ botId: 'beta', triggerId: 'm2', handoffId: 'm2' }] }
        }
      })

      const branched = (await branchRoom(parent.id, 'm2'))!
      expect(branched.maxRelayHops).toBe(12)
      expect(branched.maxRevisitsPerMember).toBe(4)
      expect(branched.allowRelayReturn).toBe(false)
      expect(branched.relayChain).toBeUndefined()
      expect(useRooms.getState().roundLimitPauses[branched.id]).toBeUndefined()
      // Parent counters and pause stay untouched.
      expect(useRooms.getState().rooms.find((r) => r.id === parent.id)?.relayChain).toEqual({
        hops: 5,
        memberTurns: { alpha: 3, beta: 2 }
      })
    })

    it('updateRoomConfig clamps settings and clears relayChain when switching to manual mode', () => {
      setupRoom({ respond: () => 'ok' })
      updateRoomConfig('room-relay', { maxRelayHops: 99, maxRevisitsPerMember: 0, allowRelayReturn: false })
      expect(useRooms.getState().rooms[0]).toMatchObject({
        maxRelayHops: 15,
        maxRevisitsPerMember: 1,
        allowRelayReturn: false
      })
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => ({ ...r, relayChain: { hops: 2, memberTurns: { alpha: 1 } } }))
      }))
      updateRoomConfig('room-relay', { mode: 'manual' })
      expect(useRooms.getState().rooms[0]?.relayChain).toBeUndefined()
    })
  })

  describe('RoomView & RoomInspectorPanel UI', () => {
    let container: TestNode
    let root: Root | undefined

    beforeEach(() => {
      container = document.createElement('div') as unknown as TestNode
      document.body.appendChild(container as unknown as Node)
    })

    afterEach(async () => {
      if (root) {
        await act(async () => { root!.unmount() })
        root = undefined
      }
      ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    })

    it('surfaces relay hop count and Continue action in RoomView and resumes on click', async () => {
      let finish = false
      const { sent } = setupRoom({
        room: { maxRelayHops: 6, maxRevisitsPerMember: 2 },
        respond: (msg, n) => (finish ? '[FINAL]\nResumed to final' : `@${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'} ping ${n}`)
      })

      root = createRoot(container as unknown as Element)
      await act(async () => {
        root!.render(createElement(RoomView, { id: 'room-relay' }))
      })
      await act(async () => {
        await submitBrief('room-relay', '@Alpha start UI relay test')
      })

      expect(sent).toHaveLength(4)
      const hopsBadge = findByTestId(container, 'room-relay-hops')
      expect(hopsBadge?.textContent).toBe('Relay 3/6')
      expect(container.textContent).toContain('Per-member relay limit reached (2) for @Alpha')

      const continueBtn = findByTestId(container, 'room-continue-relay')
      expect(continueBtn).toBeDefined()
      expect(continueBtn!.textContent).toBe('Continue with a fresh chain')
      expect(findByTestId(container, 'room-continue-rounds')).toBeUndefined()

      finish = true
      await act(async () => {
        continueBtn!.dispatchEvent(new Event('click'))
      })
      expect(sent).toHaveLength(5)
      expect(findByTestId(container, 'room-continue-relay')).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
    })

    it('exposes maxRelayHops, maxRevisitsPerMember, and allowRelayReturn in RoomInspectorPanel for auto rooms', async () => {
      setupRoom({
        room: { maxRelayHops: 6, maxRevisitsPerMember: 3, allowRelayReturn: true, relayChain: { hops: 2, memberTurns: { alpha: 1, beta: 1 } } },
        respond: () => 'ok'
      })
      root = createRoot(container as unknown as Element)
      const renderInspector = async () => {
        await act(async () => {
          root!.render(createElement(RoomInspectorPanel, { room: useRooms.getState().rooms[0]! }))
        })
      }
      await renderInspector()

      const panel = findByTestId(container, 'room-relay-caps')
      expect(panel).toBeDefined()
      expect(findByTestId(container, 'room-inspector-relay-hops')?.textContent).toBe('Relay 2/6')

      // Increase maxRelayHops via its NumberStepper group.
      const hopsGroup = findByAriaLabel(panel!, 'Max relay hops')[0]!
      const incHops = findByAriaLabel(hopsGroup, 'Increase')[0]!
      await act(async () => { incHops.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.maxRelayHops).toBe(7)
      await renderInspector()

      // Decrease maxRevisitsPerMember via its NumberStepper group.
      const revisitsGroup = findByAriaLabel(findByTestId(container, 'room-relay-caps')!, 'Max turns per member')[0]!
      const decRevisits = findByAriaLabel(revisitsGroup, 'Decrease')[0]!
      await act(async () => { decRevisits.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.maxRevisitsPerMember).toBe(2)
      await renderInspector()

      // Toggle allowRelayReturn off via SwitchPill.
      const toggle = findByAriaLabel(findByTestId(container, 'room-relay-caps')!, 'Allow relay return')[0]!
      expect(toggle.attributes['aria-checked']).toBe('true')
      await act(async () => { toggle.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.allowRelayReturn).toBe(false)
      await renderInspector()

      // Switching to manual mode hides autonomous relay controls.
      await act(async () => {
        updateRoomConfig('room-relay', { mode: 'manual' })
      })
      await renderInspector()
      expect(findByTestId(container, 'room-relay-caps')).toBeUndefined()
    })
  })

  describe('i18n parity across all 6 locales', () => {
    it.each(['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const)(
      'translates every relay-cap UI key and notice template in %s with intact placeholders',
      (locale: Locale) => {
        for (const key of RELAY_UI_KEYS) {
          const rendered = translate(locale, key)
          expect(rendered.trim().length, `${locale}:${key}`).toBeGreaterThan(0)
          if (locale !== 'en') {
            expect(rendered, `${locale}:${key} should be translated`).not.toBe(key)
          }
          const expectedSlots = (key.match(/\{[^{}]+\}/g) ?? []).sort()
          const actualSlots = (rendered.match(/\{[^{}]+\}/g) ?? []).sort()
          expect(actualSlots, `${locale}:${key}`).toEqual(expectedSlots)
        }
      }
    )

    it('includes every relay-cap key in all 5 non-English dictionaries and desktopNotices', () => {
      for (const dict of [ZH, JA, ES, KO, CA]) {
        for (const key of RELAY_UI_KEYS) {
          expect(Object.hasOwn(dict, key), `missing ${key}`).toBe(true)
        }
      }
      expect(desktopNotices['已达接力上限（{0} 跳），待回复：{1}']).toBe('Relay hop limit reached ({0}). Still awaiting: {1}')
      expect(desktopNotices['单成员接力已达 {0} 次上限（{1}），待回复：{2}']).toBe(
        'Per-member relay limit reached ({0}) for {1}. Still awaiting: {2}'
      )
      expect(desktopNotices['已阻止立即回传接力（@{0} → @{1}）']).toBe('Immediate relay return blocked (@{0} → @{1}).')
    })

    it.each(['zh', 'en', 'ja', 'es', 'ko', 'ca'] as const)(
      'localizes runtime relay pause notices via desktopNotice in %s',
      (locale: Locale) => {
        usePrefsStore.setState({ locale })
        const hopsNotice = desktopNotice('已达接力上限（6 跳），待回复：@Delta')
        const revisitNotice = desktopNotice('单成员接力已达 3 次上限（@Alpha），待回复：@Alpha')
        const returnNotice = desktopNotice('已阻止立即回传接力（@Beta → @Alpha）')
        expect(hopsNotice).toBe(translate(locale, 'Relay hop limit reached ({0}). Still awaiting: {1}').replace('{0}', '6').replace('{1}', '@Delta'))
        expect(revisitNotice).toBe(
          translate(locale, 'Per-member relay limit reached ({0}) for {1}. Still awaiting: {2}')
            .replace('{0}', '3')
            .replace('{1}', '@Alpha')
            .replace('{2}', '@Alpha')
        )
        expect(returnNotice).toBe(
          translate(locale, 'Immediate relay return blocked (@{0} → @{1}).')
            .replace('{0}', 'Beta')
            .replace('{1}', 'Alpha')
        )
      }
    )

    it('uses correct Korean syllables for relay (릴+레+이) without 릴+리 or U+BCC2 typos', () => {
      for (const key of RELAY_UI_KEYS) {
        const ko = translate('ko', key)
        expect(ko, key).not.toContain('\uBCC2')
        expect(ko, key).not.toContain('\uB9B4\uB9AC')
      }
      expect(translate('ko', 'Max relay hops')).toContain('\uB9B4\uB808\uC774')
      expect(translate('ko', 'Relay loop prevention')).toContain('\uB9B4\uB808\uC774')
    })
  })
})
