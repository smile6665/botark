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
import { deriveRoomTasks } from '@/workspace/roomTasks'
import { turnPrompt, type CollabRoom, type RoomMember, type RoomMessage } from './model'
import {
  DEFAULT_STALL_ESCALATE_AFTER,
  DEFAULT_STALL_REMIND_AFTER,
  MAX_STALL_ESCALATE_AFTER,
  MAX_STALL_REMIND_AFTER,
  MIN_STALL_ESCALATE_AFTER,
  MIN_STALL_REMIND_AFTER,
  STALL_REMINDER_NOTICE,
  STALL_REMINDER_PROMPT_LINE,
  clampStallEscalateAfter,
  clampStallRemindAfter,
  evaluateRoomStall,
  hasObservableProgress,
  normalizeRoomStallState,
  recordStallTurn,
  resolveRoomStallConfig,
  stallEscalationTarget,
  stallEscalationTurns,
  visibleReplyBody
} from './roomStallReminder'
import {
  branchRoom,
  continueRoom,
  deleteRoom,
  flushRoomPersistence,
  isRoomRunning,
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
  disabled?: boolean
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

function findAllByTestId(root: TestNode, testId: string): TestNode[] {
  const out: TestNode[] = []
  const walk = (node: TestNode) => {
    if (node.attributes?.['data-testid'] === testId) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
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
const COORD_ROSTER = [makeMember('coord', 'Coord'), makeMember('w1', 'Worker1'), makeMember('w2', 'Worker2')]

/** Relay caps high enough that stall detection is what fires in ping-pong tests. */
const LOOSE_RELAY = { maxRelayHops: 15, maxRevisitsPerMember: 10 }

function setupRoom(opts: {
  room?: Partial<CollabRoom>
  roster?: RoomMember[]
  getStatus?: (accountId: string) => ConnectionStatus
  respond: (msg: OutgoingMessage, turn: number) => string | Promise<string>
}) {
  const roster = opts.roster ?? ROSTER_2
  const room: CollabRoom = {
    id: 'room-stall-remind',
    title: 'Stall Room',
    brief: '',
    members: roster.map((m) => ({ ...m })),
    mode: 'auto',
    limit: 24,
    messages: [],
    ...LOOSE_RELAY,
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
      const n = sent.length
      const text = await opts.respond(msg, n)
      if (msg.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      msg.onAccepted?.()
      for (const listener of [...listeners]) {
        listener({
          id: `reply_${n}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId ?? `sess_${msg.accountId}`,
          text,
          createdAt: n
        })
      }
      return { messageId: `rcpt_${n}`, acceptedAt: n, sessionId: msg.sessionId ?? `sess_${msg.accountId}` }
    }
  } as unknown as PlatformAdapter
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return { room, sent, listeners }
}

const remindersIn = (room: CollabRoom | undefined): RoomMessage[] =>
  room?.messages.filter((m) => m.stallReminder) ?? []

const pingPong = (msg: OutgoingMessage, n: number) =>
  `@${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'} ping ${n}`

const STALL_UI_KEYS = [
  'Stall reminder',
  'Nudge autonomous rooms that stop making progress, then pause for your review.',
  'Remind after idle turns',
  'Pause after extra idle turns',
  'Idle turns {count}/{max}',
  'Continue anyway',
  'This room has gone several turns without new progress. Summarize what is settled and move to the next step or a final conclusion.',
  'Room stalled ({0} turns without progress). Still awaiting: {1}',
  'Room stalled ({0} turns without progress).'
] as const

describe('Stall reminder and escalation pause for autonomous rooms (#330)', () => {
  const initialLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    vi.stubGlobal('localStorage', memoryStorage())
    delete (window as unknown as Record<string, unknown>).electron
    resetOutboxPumpLifecycle()
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set<string>(), error: null })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [], roundLimitPauses: {}, errors: {} })
    usePrefsStore.setState({ locale: initialLocale })
    delete (window as unknown as Record<string, unknown>).electron
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('clamping and normalization', () => {
    it('clamps stallRemindAfter with 0/negative = off, [2, 12] when enabled, and default 4 for invalid input', () => {
      expect(clampStallRemindAfter(0)).toBe(0)
      expect(clampStallRemindAfter(-1)).toBe(0)
      expect(clampStallRemindAfter(-50)).toBe(0)
      expect(clampStallRemindAfter(1)).toBe(MIN_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(2)).toBe(2)
      expect(clampStallRemindAfter(12)).toBe(MAX_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(999)).toBe(MAX_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(4.6)).toBe(5)
      expect(clampStallRemindAfter(Number.NaN)).toBe(DEFAULT_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter('4')).toBe(DEFAULT_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(Infinity)).toBe(DEFAULT_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(undefined)).toBe(DEFAULT_STALL_REMIND_AFTER)
      expect(clampStallRemindAfter(null)).toBe(DEFAULT_STALL_REMIND_AFTER)
    })

    it('clamps stallEscalateAfter to [1, 12] with default 4 for invalid input', () => {
      expect(clampStallEscalateAfter(0)).toBe(MIN_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter(-3)).toBe(MIN_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter(999)).toBe(MAX_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter(Number.NaN)).toBe(DEFAULT_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter('2')).toBe(DEFAULT_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter(undefined)).toBe(DEFAULT_STALL_ESCALATE_AFTER)
      expect(clampStallEscalateAfter(6)).toBe(6)
    })

    it('resolves defaults, reports enabled=false when remindAfter is 0, and computes escalation total', () => {
      expect(resolveRoomStallConfig({})).toEqual({ remindAfter: 4, escalateAfter: 4, enabled: true })
      expect(resolveRoomStallConfig({ stallRemindAfter: 0, stallEscalateAfter: 99 })).toEqual({
        remindAfter: 0,
        escalateAfter: 12,
        enabled: false
      })
      expect(stallEscalationTurns({ remindAfter: 4, escalateAfter: 4 })).toBe(8)
      expect(stallEscalationTurns({ remindAfter: 2, escalateAfter: 1 })).toBe(3)
    })

    it('normalizes persisted stallState safely and drops zeroed episodes', () => {
      expect(normalizeRoomStallState(undefined)).toBeUndefined()
      expect(normalizeRoomStallState('bad')).toBeUndefined()
      expect(normalizeRoomStallState([])).toBeUndefined()
      expect(normalizeRoomStallState({ turns: 0, reminded: false })).toBeUndefined()
      expect(normalizeRoomStallState({ turns: 0, reminded: true })).toBeUndefined()
      expect(normalizeRoomStallState({ turns: -2, reminded: true })).toBeUndefined()
      expect(normalizeRoomStallState({ turns: 999, reminded: true })).toEqual({ turns: 36, reminded: true })
      expect(normalizeRoomStallState({ turns: 3.9, reminded: 'yes' })).toEqual({ turns: 3, reminded: false })
      expect(normalizeRoomStallState({ turns: 10, reminded: true, remindedAtTurn: 8 })).toEqual({
        turns: 10,
        reminded: true,
        remindedAtTurn: 8
      })
      expect(normalizeRoomStallState({ turns: 5, reminded: false, remindedAtTurn: 3 })).toEqual({
        turns: 5,
        reminded: false
      })
    })

    it('anchors escalation a full escalateAfter turns after the reminder fired', () => {
      const config = { remindAfter: 2, escalateAfter: 3, enabled: true }
      expect(stallEscalationTarget(undefined, config)).toBe(5)
      // Thresholds lowered mid-episode when turns was already 9: remind at 9, escalate at 12 (not 10).
      expect(stallEscalationTarget({ remindedAtTurn: 9 }, config)).toBe(12)
      expect(evaluateRoomStall({ turns: 9, reminded: false }, config, true)).toBe('remind')
      expect(evaluateRoomStall({ turns: 10, reminded: true, remindedAtTurn: 9 }, config, true)).toBe('none')
      expect(evaluateRoomStall({ turns: 11, reminded: true, remindedAtTurn: 9 }, config, true)).toBe('none')
      expect(evaluateRoomStall({ turns: 12, reminded: true, remindedAtTurn: 9 }, config, true)).toBe('escalate')
    })
  })

  describe('pure progress detection and stall evaluation', () => {
    const members = ROSTER_2
    const post = (text: string, extra: Partial<RoomMessage> = {}): RoomMessage => ({
      id: 'p',
      author: 'Alpha',
      authorBotId: 'alpha',
      text,
      ...extra
    })
    const ctx = (priorMessages: RoomMessage[] = [], overrides: Partial<{ isFinalDeliverable: boolean; isToolAction: boolean }> = {}) => ({
      isFinalDeliverable: false,
      isToolAction: false,
      members,
      priorMessages,
      ...overrides
    })

    it('treats [FINAL], [TOOL], media, decisions, constraints, and artifacts as progress', () => {
      expect(hasObservableProgress(post('[FINAL]\nDone'), ctx([], { isFinalDeliverable: true }))).toBe(true)
      expect(hasObservableProgress(post('[TOOL] {"name":"read","args":{}}'), ctx([], { isToolAction: true }))).toBe(true)
      expect(
        hasObservableProgress(
          post('', { media: [{ kind: 'image', path: 'data:image/png;base64,AA' } as never] }),
          ctx()
        )
      ).toBe(true)
      expect(hasObservableProgress(post('[DECISION] Use sharded storage.'), ctx())).toBe(true)
      expect(hasObservableProgress(post('Constraint: Keep all 6 locales in parity.'), ctx())).toBe(true)
      expect(hasObservableProgress(post('See docs/stall-design.md'), ctx())).toBe(true)
      expect(hasObservableProgress(post('Reference https://example.com/spec'), ctx())).toBe(true)
    })

    it('treats short handoffs and acknowledgements as non-progress and strips mentions from length', () => {
      expect(visibleReplyBody('@Beta please check this', members)).toBe('please check this')
      expect(hasObservableProgress(post('@Beta please check this'), ctx())).toBe(false)
      expect(hasObservableProgress(post('On it.'), ctx())).toBe(false)
      const paddingMentions = `@Beta ${'@Alpha '.repeat(30)}ok`
      expect(hasObservableProgress(post(paddingMentions), ctx())).toBe(false)
    })

    it('treats substantive new prose as progress, but a verbatim self-repeat as a stall', () => {
      const longAnalysis =
        'Revenue grew 12% quarter over quarter while churn held at 2.1%, so the cohort looks healthy. @Beta please verify.'
      expect(visibleReplyBody(longAnalysis, members)).toContain('Revenue grew 12%')
      expect(hasObservableProgress(post(longAnalysis), ctx())).toBe(true)

      const prior = post(longAnalysis, { id: 'prev' })
      expect(hasObservableProgress(post(`  ${longAnalysis}  `, { id: 'next' }), ctx([prior]))).toBe(false)
      const different =
        'Churn rose to 4.8% in the newest cohort after the pricing change, which needs investigation. @Beta please verify.'
      expect(hasObservableProgress(post(different, { id: 'next' }), ctx([prior]))).toBe(true)
    })

    it('weights concise CJK and brief factual English turns as substantive without padding', () => {
      // Short Chinese finding + delegation clause: the delegation clause is dropped, the finding counts.
      expect(
        hasObservableProgress(post('已定位到根因：重试循环在 502 响应后没有重置退避计时器。@Beta 请确认修复方案'), ctx())
      ).toBe(true)
      expect(hasObservableProgress(post('根因是退避计时器未重置。'), ctx())).toBe(true)
      expect(hasObservableProgress(post('已定位到根因了。'), ctx())).toBe(true)
      expect(hasObservableProgress(post('好的，我马上看'), ctx())).toBe(false)
      expect(hasObservableProgress(post('收到，马上看'), ctx())).toBe(false)
      // Brief factual English answers (coordinator style).
      expect(hasObservableProgress(post('Staging is green since 14:02 UTC.'), ctx())).toBe(true)
      expect(hasObservableProgress(post('Rolled back release v42.'), ctx())).toBe(true)
      expect(hasObservableProgress(post('step 3 done, tests green'), ctx())).toBe(true)
      // Short real code diff counts even though prose length is tiny.
      expect(hasObservableProgress(post('```diff\n-  backoff = 0\n+  backoff = Math.min(backoff * 2, 30_000)\n```'), ctx())).toBe(true)
      expect(hasObservableProgress(post('- const retries = 0\n+ const retries = 3'), ctx())).toBe(true)
      // Pure delegation requests carry no information.
      expect(hasObservableProgress(post('@Beta please look into it'), ctx())).toBe(false)
      expect(hasObservableProgress(post('@Beta 请确认一下'), ctx())).toBe(false)
    })

    it('rejects bare word/word tokens, placeholder decisions, and repeated decisions/artifacts/URLs', () => {
      for (const text of ['@Beta N/A', '@Beta yes/no', '@Beta 24/7', '@Beta input/output looks fine']) {
        expect(hasObservableProgress(post(text), ctx()), text).toBe(false)
      }
      for (const text of [
        'Decision: keep discussing. @Beta your turn',
        '结论：继续讨论',
        'Constraint: none.',
        'Decision: TBD',
        'Decision: 待定'
      ]) {
        expect(hasObservableProgress(post(text), ctx()), text).toBe(false)
      }
      // A real decision, artifact, or URL counts once, then repeating it (by any member) does not.
      const decision = post('Decision: Use Postgres 16 for the orders table.', { id: 'd1' })
      expect(hasObservableProgress(decision, ctx())).toBe(true)
      expect(
        hasObservableProgress(post('Decision: Use Postgres 16 for the orders table!', { id: 'd2', authorBotId: 'beta' }), ctx([decision]))
      ).toBe(false)

      const artifact = post('@Beta see notes.md', { id: 'a1' })
      expect(hasObservableProgress(artifact, ctx())).toBe(true)
      expect(hasObservableProgress(post('@Beta see notes.md', { id: 'a2' }), ctx([artifact]))).toBe(false)

      const url = post('Spec: https://example.com/spec', { id: 'u1' })
      expect(hasObservableProgress(url, ctx())).toBe(true)
      expect(hasObservableProgress(post('Spec: https://example.com/spec', { id: 'u2' }), ctx([url]))).toBe(false)
    })

    it('ignores zero-width, ZWJ emoji, and lone-surrogate padding', () => {
      expect(hasObservableProgress(post(`@Beta ${'\u200B'.repeat(80)}`), ctx())).toBe(false)
      expect(hasObservableProgress(post(`@Beta ${'👨‍👩‍👧‍👦'.repeat(8)}`), ctx())).toBe(false)
      expect(hasObservableProgress(post(`@Beta ${'\uD800'.repeat(80)}`), ctx())).toBe(false)
      expect(hasObservableProgress(post(`@Beta ${'\uDC00'.repeat(40)}${'\u200D'.repeat(40)}`), ctx())).toBe(false)
      // Padding around a trivial ack still does not count.
      expect(hasObservableProgress(post(`@Beta ${'\u200B'.repeat(60)}ok${'👨‍👩‍👧‍👦'.repeat(6)}`), ctx())).toBe(false)
    })

    it('detects punctuation/markdown/case variants, near-rephrases, and A-B-A-B alternation as non-progress', () => {
      const base =
        'The retry loop never resets its backoff timer after a 502 response from the upstream gateway'
      expect(hasObservableProgress(post(base, { id: 'v0' }), ctx())).toBe(true)
      for (const variant of [
        `${base}.`,
        `${base}!`,
        `**${base}**`,
        base.toUpperCase(),
        `  ${base}…  `,
        base.replace('The retry loop', 'Retry loop')
      ]) {
        expect(hasObservableProgress(post(variant, { id: 'v1' }), ctx([post(base, { id: 'v0' })])), variant).toBe(false)
      }
      // Same-speaker A-B-A-B alternation across >80-char messages is caught by the recent window.
      const a = `${base} in service alpha during peak traffic windows`
      const b = 'The connection pool leaks sockets whenever the upstream gateway closes idle keep-alive links early'
      const history = [
        post(a, { id: 'a1' }),
        post(b, { id: 'b1', author: 'Beta', authorBotId: 'beta' }),
        post(a, { id: 'a2' })
      ]
      expect(hasObservableProgress(post(b, { id: 'b2', author: 'Beta', authorBotId: 'beta' }), ctx(history))).toBe(false)
      expect(hasObservableProgress(post(a, { id: 'a3' }), ctx([...history, post(b, { id: 'b2' })]))).toBe(false)
    })

    it('applies exact ASCII and CJK information-weight boundaries without grapheme padding', () => {
      // Pure ASCII: 13 letters/digits is below the concrete bar (14) even with a digit; 14 with a digit counts.
      expect(hasObservableProgress(post('abcdefghijklm'), ctx())).toBe(false)
      expect(hasObservableProgress(post('abcdefghijkl 9'), ctx())).toBe(false)
      expect(hasObservableProgress(post('abcdefghijklm 9'), ctx())).toBe(true)
      // 24 plain ASCII letters stand on their own; 23 do not.
      expect(hasObservableProgress(post('abcdefghijklmnopqrstuvw'), ctx())).toBe(false)
      expect(hasObservableProgress(post('abcdefghijklmnopqrstuvwx'), ctx())).toBe(true)
      // CJK: 6 ideographs (weight 18, no concrete token) fall short of 7 graphemes; 7 stand alone.
      expect(hasObservableProgress(post('根因已经定位'), ctx())).toBe(false)
      expect(hasObservableProgress(post('根因已经定位到'), ctx())).toBe(true)
      // Mixed CJK + ASCII reaches weight 24 (6 CJK * 3 + 6 ASCII = 24) even below 7 CJK graphemes.
      expect(hasObservableProgress(post('根因已经定位 abcde'), ctx())).toBe(false)
      expect(hasObservableProgress(post('根因已经定位 abcdef'), ctx())).toBe(true)
    })

    it('matches prior decisions, artifact refs, and code blocks lazily without changing novelty results', () => {
      const priors = [
        post('Decision: Ship behind a feature flag for enterprise tenants.', { id: 'p1' }),
        post('Logs are in logs/x.log and https://ex.co/a', { id: 'p2', authorBotId: 'beta' }),
        post('```ts\nexport const MAX_RETRIES = 5\n```', { id: 'p3' })
      ]
      // Repeating an older decision, ref, or code block is not progress; new ones are.
      expect(
        hasObservableProgress(post('Decision: Ship behind a feature flag for enterprise tenants!', { id: 'n1' }), ctx(priors))
      ).toBe(false)
      expect(hasObservableProgress(post('Decision: Roll out to all tenants immediately.', { id: 'n2' }), ctx(priors))).toBe(true)
      expect(hasObservableProgress(post('@Beta logs/x.log', { id: 'n3' }), ctx(priors))).toBe(false)
      expect(hasObservableProgress(post('@Beta https://ex.co/a', { id: 'n3b' }), ctx(priors))).toBe(false)
      expect(hasObservableProgress(post('@Beta https://ex.co/b', { id: 'n4' }), ctx(priors))).toBe(true)
      expect(hasObservableProgress(post('```ts\nexport const MAX_RETRIES = 5\n```', { id: 'n5' }), ctx(priors))).toBe(false)
      expect(hasObservableProgress(post('```ts\nexport const BACKOFF_CAP_MS = 30_000\n```', { id: 'n6' }), ctx(priors))).toBe(true)
      // A repeated message with no decisions/refs/code still compares prose against the full window.
      expect(hasObservableProgress(post('ok', { id: 'n7' }), ctx(priors))).toBe(false)
    })

    it('does not treat short repetitive strings with very different lengths as Jaccard repeats', () => {
      // Bigram set sizes are tiny ({ab, ba} vs {ab, ba, ...}); length alone must never force a match.
      const shortRepeat = 'ab'.repeat(12)
      const longerDistinct = `${'ab'.repeat(12)} cd ef gh ij kl mn op qr st uv wx yz`
      expect(hasObservableProgress(post(longerDistinct, { id: 'l1' }), ctx([post(shortRepeat, { id: 's1' })]))).toBe(true)
      // A long run of one repeated character still equals itself (bigram set size 1).
      const run = 'a'.repeat(24)
      expect(hasObservableProgress(post('a'.repeat(48), { id: 'r2' }), ctx([post(run, { id: 'r1' })]))).toBe(false)
    })

    it('increments on non-progress, resets on progress, and fires remind once before escalate', () => {
      const config = { remindAfter: 2, escalateAfter: 2, enabled: true }
      let state = recordStallTurn(undefined, false)
      expect(state).toEqual({ turns: 1, reminded: false })
      expect(evaluateRoomStall(state, config, true)).toBe('none')
      // Never fires when the queue has drained.
      state = recordStallTurn(state, false)
      expect(evaluateRoomStall(state, config, false)).toBe('none')
      expect(evaluateRoomStall(state, config, true)).toBe('remind')

      state = { turns: state!.turns, reminded: true, remindedAtTurn: state!.turns }
      expect(evaluateRoomStall(state, config, true)).toBe('none')
      state = recordStallTurn(state, false)
      expect(state).toEqual({ turns: 3, reminded: true, remindedAtTurn: 2 })
      expect(evaluateRoomStall(state, config, true)).toBe('none')
      state = recordStallTurn(state, false)
      expect(state).toEqual({ turns: 4, reminded: true, remindedAtTurn: 2 })
      expect(evaluateRoomStall(state, config, true)).toBe('escalate')

      // Disabled config never fires; progress zeroes the episode.
      expect(evaluateRoomStall(state, { ...config, enabled: false }, true)).toBe('none')
      expect(recordStallTurn(state, true)).toBeUndefined()
      // Resuming past the escalation total without a reminder reminds first.
      expect(evaluateRoomStall({ turns: 9, reminded: false }, config, true)).toBe('remind')
    })
  })

  describe('autonomous room loop integration', () => {
    it('increments on non-progress turns and resets on [DECISION], [FINAL], and human briefs', async () => {
      let turn = 0
      setupRoom({
        room: { stallRemindAfter: 6, stallEscalateAfter: 6 },
        respond: (msg) => {
          turn++
          const other = msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'
          if (turn === 3) return `[DECISION] Ship behind a flag.\n@${other} please continue`
          if (turn === 7) return '[FINAL]\nConsensus reached'
          return `@${other} ping ${turn}`
        }
      })

      await submitBrief('room-stall-remind', '@Alpha start')
      let room = useRooms.getState().rooms[0]!
      // Turns 1-2 stall (2), turn 3 decision resets, turns 4-6 stall (3), turn 7 [FINAL] resets.
      expect(turn).toBe(7)
      expect(room.finalId).toBe(room.messages.at(-1)?.id)
      expect(room.stallState).toBeUndefined()
      expect(remindersIn(room)).toHaveLength(0)

      // Mid-chain counter is visible before a reset: run 2 non-progress turns then drain.
      turn = 0
      setupRoom({
        room: { stallRemindAfter: 6, stallEscalateAfter: 6 },
        respond: (_msg, n) => (n === 1 ? '@Beta ping 1' : 'ack')
      })
      await submitBrief('room-stall-remind', '@Alpha start')
      room = useRooms.getState().rooms[0]!
      expect(room.stallState).toEqual({ turns: 2, reminded: false })

      // A new human brief resets the counter.
      turn = 0
      setupRoom({
        room: { stallRemindAfter: 6, stallEscalateAfter: 6, stallState: { turns: 4, reminded: true } },
        respond: () => '[FINAL]\nDone'
      })
      await submitBrief('room-stall-remind', '@Alpha fresh human steering')
      expect(useRooms.getState().rooms[0]?.stallState).toBeUndefined()
    })

    it('resets the stall counter on a workspace [TOOL] request and skips its tool continuation', async () => {
      const run = vi.fn().mockResolvedValue('file contents')
      ;(window as unknown as Record<string, unknown>).electron = {
        workspace: {
          manage: vi.fn().mockResolvedValue({ tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }] }),
          run
        }
      }
      let turn = 0
      setupRoom({
        room: { stallRemindAfter: 3, stallEscalateAfter: 3 },
        respond: (msg) => {
          turn++
          const other = msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'
          if (turn === 2) return '[TOOL] {"name":"read","args":{"path":"notes.txt"}}'
          if (turn === 3) return `@${other} checked notes`
          return `@${other} ping ${turn}`
        }
      })

      await submitBrief('room-stall-remind', '@Alpha start')
      const state = useRooms.getState()
      const room = state.rooms[0]!
      expect(run).toHaveBeenCalledTimes(1)
      // Turn 1 stalls (1); turn 2 [TOOL] resets to 0; turn 3 is Beta's tool continuation (skipped);
      // turns 4-6 stall (1..3) -> reminder after turn 6; turns 7-9 stall (4..6) -> escalate after turn 9.
      // Without the tool reset + continuation skip, reminder/escalation would have fired at turns 3/6.
      expect(turn).toBe(9)
      const reminders = remindersIn(room)
      expect(reminders).toHaveLength(1)
      const reminderIndex = room.messages.findIndex((m) => m.stallReminder)
      expect(room.messages[reminderIndex - 1]?.text).toContain('ping 6')
      expect(room.messages[reminderIndex + 1]?.text).toContain('ping 7')
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated', limit: 6 })
    })

    it('posts a single non-blocking counter-free reminder at the threshold and never repeats it each turn', async () => {
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 4, limit: 5 },
        respond: pingPong
      })

      await submitBrief('room-stall-remind', '@Alpha discuss the plan')

      // 5 turns run (round limit), reminder fired once right after turn 2.
      expect(sent).toHaveLength(5)
      const state = useRooms.getState()
      const room = state.rooms[0]!
      const reminders = remindersIn(room)
      expect(reminders).toHaveLength(1)
      expect(reminders[0]).toMatchObject({
        author: 'BotArk',
        stallReminder: true,
        localOnly: true,
        text: STALL_REMINDER_NOTICE
      })
      expect(reminders[0]?.notice).toBeUndefined()
      expect(reminders[0]?.authorBotId).toBeUndefined()
      expect(STALL_REMINDER_NOTICE).not.toMatch(/\d/)
      // Placed after turn 2's post and before turn 3's post.
      const reminderIndex = room.messages.findIndex((m) => m.stallReminder)
      expect(room.messages[reminderIndex - 1]?.text).toContain('ping 2')
      expect(room.messages[reminderIndex + 1]?.text).toContain('ping 3')
      // The run paused on the #258 round limit, not a stall escalation (turns 5 < 2+4).
      expect(state.roundLimitPauses['room-stall-remind']?.reason).toBeUndefined()

      // The next speaker (turn 3) received the gentle nudge once via the normal context window,
      // rendered in the English prompt-scaffolding language (never the Chinese diagnostic),
      // while no stall counter, threshold, or field name ever entered any provider prompt.
      expect(sent[2]!.text).toContain(`[BotArk] ${STALL_REMINDER_PROMPT_LINE}`)
      for (const msg of sent) {
        expect(msg.text).not.toContain(STALL_REMINDER_NOTICE)
        expect(msg.text).not.toContain('stallState')
        expect(msg.text).not.toContain('stallRemindAfter')
        expect(msg.text).not.toContain('stallEscalateAfter')
        expect(msg.text).not.toContain('reminded')
        expect(msg.text).not.toContain('remindedAtTurn')
      }

      // Non-blocking: the reminder neither fails open tasks nor enters room memory.
      const tasks = deriveRoomTasks(room)
      expect(tasks.counts.failed).toBe(0)
      expect(room.memory?.digest.some((d) => d.messageId === reminders[0]!.id)).toBe(false)
    })

    it('escalates with a distinct stall-escalated pause and Continue resumes cleanly with outbox preserved', async () => {
      let finish = false
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 2 },
        respond: (msg, n) => (finish ? '[FINAL]\nWrapped up after Continue' : pingPong(msg, n))
      })

      await submitBrief('room-stall-remind', '@Alpha start looping')

      expect(sent).toHaveLength(4)
      let state = useRooms.getState()
      let room = state.rooms[0]!
      expect(remindersIn(room)).toHaveLength(1)
      expect(room.stallState).toEqual({ turns: 4, reminded: true, remindedAtTurn: 2 })
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({
        reason: 'stall-escalated',
        limit: 4,
        pending: [{ botId: 'alpha' }]
      })
      expect(state.errors['room-stall-remind']).toBe('讨论已停滞（连续 4 轮无新进展），待回复：@Alpha')
      expect(desktopNotice(state.errors['room-stall-remind'])).toBe(
        'Room stalled (4 turns without progress). Still awaiting: @Alpha'
      )

      // A deferred outbox follow-up queued while paused is preserved across Continue.
      await useOutboxStore.getState().enqueue({
        id: 'out_stall_beta',
        target: { kind: 'room-member', roomId: 'room-stall-remind', memberBotId: 'beta', accountId: 'acc_beta' },
        text: 'Deferred follow-up for Beta',
        roomTriggerId: room.messages[0]!.id,
        roomRoundBudget: 3
      })
      const outboxKey = 'room:room-stall-remind:beta'
      expect(useOutboxStore.getState().queues[outboxKey]?.items).toHaveLength(1)

      finish = true
      await continueRoom('room-stall-remind')

      state = useRooms.getState()
      room = state.rooms[0]!
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(state.errors['room-stall-remind']).toBeUndefined()
      // Pending @Alpha turn ran and finalized; stall window reset; the deferred item stayed queued (not dropped).
      expect(sent.map((m) => m.accountId)).toEqual(['acc_alpha', 'acc_beta', 'acc_alpha', 'acc_beta', 'acc_alpha'])
      expect(room.finalId).toBe(room.messages.at(-1)?.id)
      expect(room.stallState).toBeUndefined()
      expect(useOutboxStore.getState().queues[outboxKey]?.items.map((i) => i.id)).toEqual(['out_stall_beta'])
    })

    it('catches coordinator rooms that stall even though teammate reports reset relay depth', async () => {
      let healthy = false
      const { sent } = setupRoom({
        roster: COORD_ROSTER,
        room: { coordinatorId: 'coord', stallRemindAfter: 2, stallEscalateAfter: 2, maxRelayHops: 2, maxRevisitsPerMember: 5 },
        respond: (msg) => {
          if (msg.accountId === 'acc_coord') {
            const n = sent.filter((m) => m.accountId === 'acc_coord').length
            if (healthy && n >= 3) return '[FINAL]\nCoordinator synthesized the substantive report'
            return n % 2 === 1 ? '@Worker1 please look into it' : '@Worker2 please also look'
          }
          return healthy
            ? 'Investigated the logs and found the root cause: the retry loop never resets its backoff timer after a 502 response.'
            : 'On it.'
        }
      })

      await submitBrief('room-stall-remind', 'Investigate the incident')

      // Coord -> W1 -> Coord -> W2: 4 non-progress turns, relay hops never exceeded 1.
      expect(sent).toHaveLength(4)
      const state = useRooms.getState()
      expect(state.rooms[0]?.relayChain?.hops ?? 0).toBeLessThanOrEqual(1)
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated', limit: 4 })
      expect(remindersIn(state.rooms[0])).toHaveLength(1)

      // With substantive worker reports, the same coordinator room never stalls.
      healthy = true
      const { sent: healthySent } = setupRoom({
        roster: COORD_ROSTER,
        room: { coordinatorId: 'coord', stallRemindAfter: 2, stallEscalateAfter: 2, maxRelayHops: 2, maxRevisitsPerMember: 5 },
        respond: (msg) => {
          if (msg.accountId === 'acc_coord') {
            const n = healthySent.filter((m) => m.accountId === 'acc_coord').length
            if (n >= 2) return '[FINAL]\nCoordinator synthesized the substantive report'
            return '@Worker1 please investigate'
          }
          return 'Investigated the logs and found the root cause: the retry loop never resets its backoff timer after a 502 response.'
        }
      })
      await submitBrief('room-stall-remind', 'Investigate the incident')
      const settled = useRooms.getState()
      expect(healthySent.map((m) => m.accountId)).toEqual(['acc_coord', 'acc_w1', 'acc_coord'])
      expect(settled.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(remindersIn(settled.rooms[0])).toHaveLength(0)
      expect(settled.rooms[0]?.finalId).toBe(settled.rooms[0]?.messages.at(-1)?.id)
    })

    it('does not remind or pause a 10-turn productive Chinese debugging room (review regression 1)', async () => {
      const turns = [
        '已定位到根因：重试循环在 502 响应后没有重置退避计时器。@Beta 请确认修复方案',
        '确认过了，catch 分支里漏掉了 backoff 归零，建议改成指数退避并加上 30 秒上限。@Alpha 请评估影响面',
        '影响面仅限支付回调 Worker，订单主链路走的是独立队列，不受影响。@Beta 请补一个回归用例',
        '回归用例已加：模拟连续三次 502 后第四次成功，断言总耗时小于 60 秒。@Alpha 请复核断言',
        '断言合理，不过建议再覆盖 429 限流场景，确保 Retry-After 头优先于本地退避。@Beta 请补充',
        '已补充 429 用例，Retry-After 为 5 秒时首次重试间隔精确等于 5 秒。@Alpha 请看下测试结果',
        '本地跑完 42 个用例全部通过，覆盖率从 81% 提升到 89%。@Beta 请检查类型和 lint',
        'tsc 与 eslint 均无报错，改动只涉及 retry.ts 和 retry.test.ts 两个文件。@Alpha 请总结',
        '结论：修复重试退避未重置问题，新增 502 与 429 回归用例，全量测试通过。@Beta 确认无异议',
        '[FINAL]\n已修复重试循环在 502 后未重置退避的问题，并补齐 502/429 回归测试，42 项用例全部通过。'
      ]
      let index = 0
      const { sent } = setupRoom({
        respond: () => turns[index++]!
      })

      await submitBrief('room-stall-remind', '@Alpha 排查线上支付回调重试风暴')

      expect(sent).toHaveLength(10)
      const state = useRooms.getState()
      const room = state.rooms[0]!
      expect(remindersIn(room)).toHaveLength(0)
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(room.stallState).toBeUndefined()
      expect(room.finalId).toBe(room.messages.at(-1)?.id)
    })

    it('does not pause a concise English technical room (43-67 char turns, review regression 2)', async () => {
      const turns = [
        'Trace shows p99 spike starts at 14:02 UTC right after deploy v42.',
        'Confirmed: v42 raised pool acquire timeout from 2s to 30s in prod.',
        'Rolled back release v42; p99 dropped back under 180ms within 3 min.',
        'Staging is green since 14:02 UTC with the old pool config restored.',
        'step 1 done, tests green across api, worker, and billing suites.',
        'Root cause: missing upper bound on acquire timeout in pool.ts line 88.',
        'Patched pool.ts to cap acquire timeout at 5s and log slow checkouts.',
        'step 2 done, tests green including new slow-checkout regression case.',
        '[FINAL]\nRolled back v42, capped pool acquire timeout at 5s, all suites green.'
      ]
      let index = 0
      const { sent } = setupRoom({
        respond: (msg) => {
          const line = turns[index++]!
          if (line.startsWith('[FINAL]')) return line
          return `${line} @${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'}`
        }
      })
      await submitBrief('room-stall-remind', '@Alpha investigate the latency spike')
      expect(sent).toHaveLength(9)
      const state = useRooms.getState()
      expect(remindersIn(state.rooms[0])).toHaveLength(0)
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(state.rooms[0]?.finalId).toBe(state.rooms[0]?.messages.at(-1)?.id)
    })

    it('does not pause a coordinator room whose workers give brief factual answers (review regression 2)', async () => {
      const workerAnswers = [
        'Staging is green since 14:02 UTC.',
        'Rolled back release v42.',
        'Cache hit ratio recovered to 96.4%.',
        'No 5xx errors in the last 15 minutes.'
      ]
      let coordTurn = 0
      let workerTurn = 0
      setupRoom({
        roster: COORD_ROSTER,
        room: { coordinatorId: 'coord', maxRelayHops: 2, maxRevisitsPerMember: 5 },
        respond: (msg) => {
          if (msg.accountId === 'acc_coord') {
            coordTurn++
            if (coordTurn === 1) return '@Worker1 check staging'
            if (coordTurn === 2) return '@Worker2 confirm rollback'
            if (coordTurn === 3) return '@Worker1 check cache'
            if (coordTurn === 4) return '@Worker2 check error rate'
            return '[FINAL]\nIncident resolved: staging green, v42 rolled back, cache at 96.4%, zero 5xx.'
          }
          return workerAnswers[workerTurn++]!
        }
      })
      await submitBrief('room-stall-remind', 'Verify staging recovery')
      const state = useRooms.getState()
      expect(remindersIn(state.rooms[0])).toHaveLength(0)
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(state.rooms[0]?.finalId).toBe(state.rooms[0]?.messages.at(-1)?.id)
    })

    it('counts short real code diffs as progress (review regression 3)', async () => {
      const turns = [
        '```diff\n-  backoff = 0\n+  backoff = Math.min(backoff * 2, 30_000)\n```\n@Beta please review',
        '```diff\n-  if (status === 502) retry()\n+  if (status === 502 || status === 429) retry()\n```\n@Alpha looks good?',
        '- const TIMEOUT = 0\n+ const TIMEOUT = 5_000\n@Beta check this',
        '[FINAL]\nThree diffs reviewed and merged.'
      ]
      let index = 0
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 1 },
        respond: () => turns[index++]!
      })
      await submitBrief('room-stall-remind', '@Alpha draft the retry fix')
      expect(sent).toHaveLength(4)
      const state = useRooms.getState()
      expect(remindersIn(state.rooms[0])).toHaveLength(0)
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
    })

    it('reminds then escalates a coordinator room repeating placeholder decisions, notes.md, and ZWJ emoji (review regression 4)', async () => {
      const filler = [
        'Decision: keep discussing. @Worker1 your turn',
        '@Coord see notes.md',
        `Decision: keep discussing. @Worker2 your turn ${'👨‍👩‍👧‍👦'.repeat(8)}`,
        '结论：继续讨论',
        'Constraint: none.'
      ]
      let n = 0
      const { sent } = setupRoom({
        roster: COORD_ROSTER,
        room: { coordinatorId: 'coord', stallRemindAfter: 2, stallEscalateAfter: 2, maxRelayHops: 2, maxRevisitsPerMember: 10 },
        respond: (msg) => {
          n++
          if (msg.accountId === 'acc_coord') return n % 4 === 1 ? filler[0]! : filler[2]!
          return n % 4 === 2 ? filler[1]! : filler[3 + (n % 2)]!
        }
      })
      await submitBrief('room-stall-remind', 'Decide on the rollout')
      const state = useRooms.getState()
      expect(sent.length).toBeLessThan(24)
      expect(remindersIn(state.rooms[0])).toHaveLength(1)
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated' })
    })

    it('stalls a room trading bare word/word replies like N/A, yes/no, and 24/7 (review regression 5)', async () => {
      const replies = ['@Beta N/A', '@Alpha yes/no', '@Beta 24/7', '@Alpha input/output looks fine']
      let n = 0
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 2 },
        respond: () => replies[n++ % replies.length]!
      })
      await submitBrief('room-stall-remind', '@Alpha start')
      expect(sent).toHaveLength(4)
      const state = useRooms.getState()
      expect(remindersIn(state.rooms[0])).toHaveLength(1)
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated', limit: 4 })
    })

    it('stalls >80-char circular ping-pong with punctuation/markdown/case variants and A-B-A-B alternation (review regression 7)', async () => {
      const a =
        'The retry loop never resets its backoff timer after a 502 response from the upstream gateway during peak traffic'
      const b =
        'The connection pool leaks idle sockets whenever the upstream gateway closes keep-alive links before the timeout'
      const decorate = (text: string, n: number) => {
        const mode = n % 4
        if (mode === 0) return `${text}.`
        if (mode === 1) return `**${text.toUpperCase()}**!`
        if (mode === 2) return `${text}…`
        return text
      }
      let n = 0
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 2 },
        respond: (msg) => {
          n++
          const base = msg.accountId === 'acc_alpha' ? a : b
          return `${decorate(base, n)} @${msg.accountId === 'acc_alpha' ? 'Beta' : 'Alpha'}`
        }
      })
      await submitBrief('room-stall-remind', '@Alpha start')
      // First A and first B are novel (progress); their decorated repeats stall: remind at turn 4, escalate at turn 6.
      expect(sent).toHaveLength(6)
      const state = useRooms.getState()
      expect(remindersIn(state.rooms[0])).toHaveLength(1)
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated', limit: 4 })
    })

    it('honors a full escalateAfter window when thresholds are lowered mid-episode', async () => {
      let finish = false
      const { sent } = setupRoom({
        room: { stallRemindAfter: 12, stallEscalateAfter: 3 },
        respond: (msg, n) => (finish ? '[FINAL]\nDone' : pingPong(msg, n))
      })
      // Seed an episode that already has 5 non-progress turns without a reminder.
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => ({ ...r, stallState: { turns: 5, reminded: false } }))
      }))
      // Lower remindAfter to 2: turn 1 reminds at turns=6, so escalation must wait until turns=9 (turn 4).
      updateRoomConfig('room-stall-remind', { stallRemindAfter: 2 })
      await submitBrief('room-stall-remind', '@Alpha start')
      // submitBrief resets stallState on human brief, so deliver via outbox to keep the seeded episode.
      expect(sent.length).toBeGreaterThan(0)

      sent.length = 0
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => ({ ...r, finalId: undefined, stallState: { turns: 5, reminded: false } })),
        roundLimitPauses: {}
      }))
      const triggerId = useRooms.getState().rooms[0]!.messages[0]!.id
      await useOutboxStore.getState().enqueue({
        id: 'out_lower',
        target: { kind: 'room-member', roomId: 'room-stall-remind', memberBotId: 'alpha', accountId: 'acc_alpha' },
        text: 'continue',
        roomTriggerId: triggerId,
        roomRoundBudget: 10
      })
      const { deliverQueuedRoomMemberTurn } = await import('./roomStore')
      await deliverQueuedRoomMemberTurn(useOutboxStore.getState().queues['room:room-stall-remind:alpha']!.items[0]!)
      // Turns 6 (remind), 7, 8, 9 (escalate) => 4 model calls, not 2.
      expect(sent).toHaveLength(4)
      const state = useRooms.getState()
      expect(state.rooms[0]?.stallState).toEqual({ turns: 9, reminded: true, remindedAtTurn: 6 })
      expect(state.roundLimitPauses['room-stall-remind']).toMatchObject({ reason: 'stall-escalated', limit: 9 })
      expect(finish).toBe(false)
    })

    it('leaves manual rooms completely unaffected', async () => {
      const { sent } = setupRoom({
        room: { mode: 'manual', stallRemindAfter: 2, stallEscalateAfter: 1 },
        respond: () => 'ok'
      })
      await submitBrief('room-stall-remind', '@Alpha @Beta quick check')
      expect(sent).toHaveLength(2)
      const state = useRooms.getState()
      expect(state.rooms[0]?.stallState).toBeUndefined()
      expect(remindersIn(state.rooms[0])).toHaveLength(0)
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()
      expect(state.errors['room-stall-remind']).toBeUndefined()
    })

    it('restores exact current behavior when disabled (stallRemindAfter: 0) and clears counters on disable', async () => {
      const { sent } = setupRoom({
        room: { stallRemindAfter: 0 },
        respond: (msg, n) => (n === 10 ? '[FINAL]\nDone after 10 short turns' : pingPong(msg, n))
      })
      await submitBrief('room-stall-remind', '@Alpha start')
      expect(sent).toHaveLength(10)
      const state = useRooms.getState()
      const room = state.rooms[0]!
      expect(room.messages).toHaveLength(11)
      expect(remindersIn(room)).toHaveLength(0)
      expect(room.stallState).toBeUndefined()
      expect(state.roundLimitPauses['room-stall-remind']).toBeUndefined()

      // Disabling mid-episode clears an active stall counter.
      useRooms.setState((s) => ({
        rooms: s.rooms.map((r) => ({ ...r, stallState: { turns: 3, reminded: true } }))
      }))
      updateRoomConfig('room-stall-remind', { stallRemindAfter: 0 })
      expect(useRooms.getState().rooms[0]?.stallState).toBeUndefined()
    })

    it('keeps stall counters and settings out of provider prompts and mobile snapshots', () => {
      setupRoom({
        room: {
          stallRemindAfter: 6,
          stallEscalateAfter: 5,
          stallState: { turns: 5, reminded: true },
          messages: [{ id: 'm1', author: 'User', text: 'Discuss the launch plan', createdAt: 1 }]
        },
        respond: () => '[FINAL]\nDone'
      })
      const room = useRooms.getState().rooms[0]!
      const prompt = turnPrompt(room, room.members[0]!)
      for (const forbidden of ['stallState', 'stallRemindAfter', 'stallEscalateAfter', 'reminded', 'remindedAtTurn']) {
        expect(prompt).not.toContain(forbidden)
      }

      const snapshot = createMobileSnapshotBuilder()(undefined, {})
      const mobileRoom = snapshot.rooms?.find((r) => r.id === 'room-stall-remind')
      expect(mobileRoom).toBeDefined()
      expect(mobileRoom).not.toHaveProperty('stallState')
      expect(mobileRoom).not.toHaveProperty('stallRemindAfter')
      expect(mobileRoom).not.toHaveProperty('stallEscalateAfter')
      expect(JSON.stringify(mobileRoom)).not.toContain('reminded')
    })
  })

  describe('persistence and branching (#299)', () => {
    it('round-trips stall settings and counters, omits them on legacy rooms, and clamps corrupt values', async () => {
      const configured: CollabRoom = {
        id: 'room-cfg',
        title: 'Configured',
        brief: '',
        members: ROSTER_2,
        mode: 'auto',
        limit: 12,
        messages: [],
        stallRemindAfter: 6,
        stallEscalateAfter: 2,
        stallState: { turns: 6, reminded: true }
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
        stallRemindAfter: 6,
        stallEscalateAfter: 2,
        stallState: { turns: 6, reminded: true }
      })
      expect(restoredLegacy).not.toHaveProperty('stallRemindAfter')
      expect(restoredLegacy).not.toHaveProperty('stallEscalateAfter')
      expect(restoredLegacy).not.toHaveProperty('stallState')
      expect(resolveRoomStallConfig(restoredLegacy!)).toEqual({ remindAfter: 4, escalateAfter: 4, enabled: true })

      globalThis.localStorage.setItem(
        'botark-collaboration-rooms',
        JSON.stringify({
          state: {
            rooms: [
              { id: 'bad-1', mode: 'auto', limit: 6, stallRemindAfter: -2, stallEscalateAfter: 0, stallState: { turns: 0, reminded: true } },
              { id: 'bad-2', mode: 'auto', limit: 6, stallRemindAfter: 1, stallEscalateAfter: 999 },
              { id: 'bad-3', mode: 'auto', limit: 6, stallRemindAfter: 999, stallEscalateAfter: null }
            ]
          },
          version: 0
        })
      )
      await useRooms.persist.rehydrate()
      const [bad1, bad2, bad3] = useRooms.getState().rooms
      expect(bad1).toMatchObject({ stallRemindAfter: 0, stallEscalateAfter: 1 })
      expect(bad1).not.toHaveProperty('stallState')
      expect(bad2).toMatchObject({ stallRemindAfter: 2, stallEscalateAfter: 12 })
      expect(bad3).toMatchObject({ stallRemindAfter: 12, stallEscalateAfter: 4 })
    })

    it('branched rooms inherit stall settings with zeroed counters and exclude reminders from conclusions', async () => {
      const parent: CollabRoom = {
        id: 'room-parent',
        title: 'Parent Room',
        brief: 'Parent brief',
        members: ROSTER_2,
        mode: 'auto',
        limit: 10,
        stallRemindAfter: 3,
        stallEscalateAfter: 2,
        stallState: { turns: 3, reminded: true },
        messages: [
          { id: 'm1', author: 'User', text: 'Start', createdAt: 1 },
          { id: 'm2', author: 'Alpha', authorBotId: 'alpha', text: '@Beta check', createdAt: 2 },
          { id: 'm3', author: 'BotArk', stallReminder: true, localOnly: true, text: STALL_REMINDER_NOTICE, createdAt: 3 }
        ]
      }
      useRooms.setState({ rooms: [parent], roundLimitPauses: {} })

      const branched = (await branchRoom(parent.id, 'm3'))!
      expect(branched.stallRemindAfter).toBe(3)
      expect(branched.stallEscalateAfter).toBe(2)
      expect(branched.stallState).toBeUndefined()
      expect(useRooms.getState().rooms.find((r) => r.id === parent.id)?.stallState).toEqual({ turns: 3, reminded: true })

      const { listBranchConclusionCandidates } = await import('./roomBranch')
      expect(listBranchConclusionCandidates(branched).map((c) => c.message.id)).toEqual(['m2'])
    })
  })

  describe('lifecycle hygiene (fake timers)', () => {
    it('leaks no timers or adapter listeners across remind, escalate, stop, room switch, and delete', async () => {
      vi.useFakeTimers()
      let releaseHung: (() => void) | undefined
      let hang = false
      const { listeners } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 2 },
        respond: (msg, n) => {
          if (hang) {
            return new Promise<string>((resolve) => {
              releaseHung = () => resolve(pingPong(msg, n))
            })
          }
          return pingPong(msg, n)
        }
      })
      flushRoomPersistence()
      const baselineTimers = vi.getTimerCount()

      await submitBrief('room-stall-remind', '@Alpha start')
      expect(useRooms.getState().roundLimitPauses['room-stall-remind']?.reason).toBe('stall-escalated')
      expect(listeners.size).toBe(0)
      flushRoomPersistence()
      expect(vi.getTimerCount()).toBe(baselineTimers)

      // Start a hung turn, stop mid-flight, switch selection to another room, then delete.
      hang = true
      const running = submitBrief('room-stall-remind', '@Alpha hang')
      await vi.advanceTimersByTimeAsync(0)
      expect(isRoomRunning('room-stall-remind')).toBe(true)
      stopRoom('room-stall-remind')
      releaseHung?.()
      await running
      expect(isRoomRunning('room-stall-remind')).toBe(false)
      expect(listeners.size).toBe(0)

      useBotStore.getState().selectBot('some-other-bot')
      deleteRoom('room-stall-remind')
      flushRoomPersistence()
      expect(useRooms.getState().rooms).toHaveLength(0)
      expect(listeners.size).toBe(0)
      expect(vi.getTimerCount()).toBe(baselineTimers)
      // Advancing fake time far into the future triggers no stray stall callbacks.
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      expect(useRooms.getState().errors['room-stall-remind']).toBeUndefined()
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

    it('renders the localized reminder notice and stall Continue banner, and resumes on click', async () => {
      let finish = false
      const { sent } = setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 2 },
        respond: (msg, n) => (finish ? '[FINAL]\nDone after user Continue' : pingPong(msg, n))
      })
      root = createRoot(container as unknown as Element)
      await act(async () => {
        root!.render(createElement(RoomView, { id: 'room-stall-remind' }))
      })
      await act(async () => {
        await submitBrief('room-stall-remind', '@Alpha start UI stall test')
      })

      expect(sent).toHaveLength(4)
      const notices = findAllByTestId(container, 'room-stall-reminder')
      expect(notices).toHaveLength(1)
      expect(notices[0]!.textContent).toBe(
        'This room has gone several turns without new progress. Summarize what is settled and move to the next step or a final conclusion.'
      )
      expect(container.textContent).toContain('Room stalled (4 turns without progress). Still awaiting: @Alpha')

      const continueBtn = findByTestId(container, 'room-continue-stall')
      expect(continueBtn).toBeDefined()
      expect(continueBtn!.textContent).toBe('Continue anyway')
      expect(findByTestId(container, 'room-continue-rounds')).toBeUndefined()
      expect(findByTestId(container, 'room-continue-relay')).toBeUndefined()

      finish = true
      await act(async () => {
        continueBtn!.dispatchEvent(new Event('click'))
      })
      expect(sent).toHaveLength(5)
      expect(findByTestId(container, 'room-continue-stall')).toBeUndefined()
      expect(useRooms.getState().rooms[0]?.finalId).toBe(useRooms.getState().rooms[0]?.messages.at(-1)?.id)
    })

    it('exposes stall thresholds in RoomInspectorPanel for auto rooms, toggles Off/On, and hides in manual mode', async () => {
      setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 4, stallState: { turns: 2, reminded: true } },
        respond: () => 'ok'
      })
      root = createRoot(container as unknown as Element)
      const renderInspector = async () => {
        await act(async () => {
          root!.render(createElement(RoomInspectorPanel, { room: useRooms.getState().rooms[0]! }))
        })
      }
      await renderInspector()

      const panel = findByTestId(container, 'room-stall-settings')
      expect(panel).toBeDefined()
      expect(findByTestId(container, 'room-inspector-stall-turns')?.textContent).toBe('Idle turns 2/6')

      // Stepping below the minimum (2) turns the feature Off (0).
      const remindGroup = findByAriaLabel(panel!, 'Remind after idle turns')[0]!
      await act(async () => { findByAriaLabel(remindGroup, 'Decrease')[0]!.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.stallRemindAfter).toBe(0)
      expect(useRooms.getState().rooms[0]?.stallState).toBeUndefined()
      await renderInspector()

      const offPanel = findByTestId(container, 'room-stall-settings')!
      expect(offPanel.textContent).toContain('Off')
      expect(findByTestId(container, 'room-inspector-stall-turns')).toBeUndefined()
      // Escalate stepper is disabled while Off.
      const disabledEscalate = findByAriaLabel(offPanel, 'Pause after extra idle turns')[0]!
      const increaseEscalate = findByAriaLabel(disabledEscalate, 'Increase')[0]!
      expect(increaseEscalate.attributes['disabled'] !== undefined || Boolean(increaseEscalate.disabled)).toBe(true)

      // Stepping up from Off jumps straight to the minimum threshold (2).
      const offRemind = findByAriaLabel(offPanel, 'Remind after idle turns')[0]!
      await act(async () => { findByAriaLabel(offRemind, 'Increase')[0]!.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.stallRemindAfter).toBe(2)
      await renderInspector()

      const escalateGroup = findByAriaLabel(findByTestId(container, 'room-stall-settings')!, 'Pause after extra idle turns')[0]!
      await act(async () => { findByAriaLabel(escalateGroup, 'Increase')[0]!.dispatchEvent(new Event('click')) })
      expect(useRooms.getState().rooms[0]?.stallEscalateAfter).toBe(5)
      await renderInspector()

      await act(async () => {
        updateRoomConfig('room-stall-remind', { mode: 'manual' })
      })
      await renderInspector()
      expect(findByTestId(container, 'room-stall-settings')).toBeUndefined()
    })

    it('clamps the inspector idle-turn badge when thresholds are lowered below the current count', async () => {
      setupRoom({
        room: { stallRemindAfter: 2, stallEscalateAfter: 1, stallState: { turns: 10, reminded: true, remindedAtTurn: 2 } },
        respond: () => 'ok'
      })
      root = createRoot(container as unknown as Element)
      await act(async () => {
        root!.render(createElement(RoomInspectorPanel, { room: useRooms.getState().rooms[0]! }))
      })
      expect(findByTestId(container, 'room-inspector-stall-turns')?.textContent).toBe('Idle turns 3/3')
    })
  })

  describe('i18n parity across all 6 locales', () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1)
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true
          i++
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true
        }
      }
      return false
    }

    it.each(['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const)(
      'translates every stall UI key and notice template in %s with intact placeholders and clean Unicode',
      (locale: Locale) => {
        for (const key of STALL_UI_KEYS) {
          const rendered = translate(locale, key)
          expect(rendered.trim().length, `${locale}:${key}`).toBeGreaterThan(0)
          if (locale !== 'en') {
            expect(rendered, `${locale}:${key} should be translated`).not.toBe(key)
          }
          const expectedSlots = (key.match(/\{[^{}]+\}/g) ?? []).sort()
          const actualSlots = (rendered.match(/\{[^{}]+\}/g) ?? []).sort()
          expect(actualSlots, `${locale}:${key}`).toEqual(expectedSlots)
          expect(rendered.normalize('NFC'), `${locale}:${key} NFC`).toBe(rendered)
          expect(hasLoneSurrogate(rendered), `${locale}:${key} lone surrogate`).toBe(false)
          expect(rendered.includes('\uFFFD'), `${locale}:${key} U+FFFD`).toBe(false)
        }
      }
    )

    it('includes every stall key in all 5 non-English dictionaries and desktopNotices', () => {
      for (const dict of [ZH, JA, ES, KO, CA]) {
        for (const key of STALL_UI_KEYS) {
          expect(Object.hasOwn(dict, key), `missing ${key}`).toBe(true)
        }
      }
      expect(desktopNotices[STALL_REMINDER_NOTICE]).toBe(
        'This room has gone several turns without new progress. Summarize what is settled and move to the next step or a final conclusion.'
      )
      expect(desktopNotices['讨论已停滞（连续 {0} 轮无新进展），待回复：{1}']).toBe(
        'Room stalled ({0} turns without progress). Still awaiting: {1}'
      )
      expect(desktopNotices['讨论已停滞（连续 {0} 轮无新进展）']).toBe('Room stalled ({0} turns without progress).')
    })

    it.each(['zh', 'en', 'ja', 'es', 'ko', 'ca'] as const)(
      'localizes runtime stall reminder and escalation notices via desktopNotice in %s',
      (locale: Locale) => {
        usePrefsStore.setState({ locale })
        expect(desktopNotice(STALL_REMINDER_NOTICE)).toBe(
          translate(
            locale,
            'This room has gone several turns without new progress. Summarize what is settled and move to the next step or a final conclusion.'
          )
        )
        expect(desktopNotice('讨论已停滞（连续 8 轮无新进展），待回复：@Alpha、@Beta')).toBe(
          translate(locale, 'Room stalled ({0} turns without progress). Still awaiting: {1}')
            .replace('{0}', '8')
            .replace('{1}', '@Alpha、@Beta')
        )
        expect(desktopNotice('讨论已停滞（连续 8 轮无新进展）')).toBe(
          translate(locale, 'Room stalled ({0} turns without progress).').replace('{0}', '8')
        )
      }
    )
  })
})
