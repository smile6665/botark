import { allNodes, type TestNode } from '@/components/peers/fakeDom.testkit'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchMcpRequest,
  type DispatchMcpStateView
} from '@shared/dispatchMcp'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import type { MiniAppView } from '@shared/miniApps'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import { useRooms } from '@/rooms/roomStore'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'

// `useGlide` (inside SegmentedControl) queries the DOM for the selected item;
// returning null makes it skip measuring in the minimal fake DOM.
;(globalThis.HTMLElement as unknown as { prototype: Record<string, unknown> }).prototype['querySelector'] = () => null

const MINI_APP: MiniAppView = {
  id: 'word-count',
  name: 'Word Counter',
  description: 'Counts words in text',
  code: 'function run(input) { return { count: input.text.split(/\\s+/).length }; }',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
  permissions: [],
  digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  status: 'approved',
  authorTokenId: 'tok_claude',
  authorTokenLabel: 'Claude Desktop',
  createdAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
  callCount: 7
}

/** Rich state that renders every converted icon-only control in the panel at once. */
function richState(): DispatchMcpStateView {
  return {
    config: {
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
      confirmEachTask: true,
      categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
      hasToken: true,
      tokens: [
        {
          id: 'tok_claude',
          label: 'Claude Desktop',
          kind: 'named',
          createdAtMs: 1_800_000_000_000,
          allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }]
        }
      ],
      tunnelMode: 'tailscale',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: true,
      tailscale: { serveHttps: true, httpsPort: 443 }
    },
    runtime: {
      running: true,
      tunnelMode: 'tailscale',
      mcpUrl: 'https://my-mac.tail1234.ts.net/mcp'
    },
    token: 'session-bearer-token-123',
    tokenId: 'default',
    issuedToken: { id: 'tok_claude', label: 'Claude Desktop', token: 'issued-once-token-456' },
    tailscaleStatus: {
      cliInstalled: true,
      backendState: 'running',
      tailscaleIpv4: '100.101.102.103',
      dnsName: 'my-mac.tail1234.ts.net',
      canBind: true,
      serveAvailable: true
    },
    miniApps: [MINI_APP],
    auditLog: [
      {
        id: 'aud_1',
        timestampMs: 1_800_000_000_000,
        tokenId: 'tok_claude',
        tokenLabel: 'Claude Desktop',
        clientAddress: '127.0.0.1',
        tool: 'delegate_task',
        category: 'send',
        decision: 'allow',
        outcome: 'ok'
      }
    ],
    agents: [
      {
        id: 'session:meta-muse:muse_1:sess_launch',
        kind: 'session',
        platformId: 'meta-muse',
        mode: 'continue',
        name: 'Launch plan',
        description: 'Continues this existing Meta Muse conversation',
        accountLabel: 'muse_alice',
        sessionUpdatedAtMs: 1_800_000_002_000,
        target: { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_launch' }
      }
    ]
  }
}

function buttons(root: TestNode): TestNode[] {
  return allNodes(root).filter((node) => node.nodeName === 'BUTTON')
}

function iconOnlyButtons(root: TestNode): TestNode[] {
  return buttons(root).filter((node) => node.textContent.trim() === '')
}

function findButtonByLabel(root: TestNode, label: string): TestNode | undefined {
  return buttons(root).find((node) => node.attributes['aria-label'] === label)
}

function findButtonByText(root: TestNode, text: string): TestNode | undefined {
  return buttons(root).find((node) => node.textContent.trim() === text)
}

function svgClasses(node: TestNode): string[] {
  return allNodes(node)
    .filter((child) => child.nodeName === 'svg' || child.nodeName === 'SVG')
    .map((child) => child.attributes['class'] ?? '')
}

function countByLabel(list: TestNode[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const node of list) {
    const label = node.attributes['aria-label'] ?? ''
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return counts
}

const DISPATCH_ICON_ONLY_LABEL_KEYS = [
  'Confirm delete',
  'Copied',
  'Copy',
  'Delete mini app {name}',
  'Dismiss',
  'Refresh',
  'Toggle token visibility'
] as const

const DICTIONARIES: ReadonlyArray<[Exclude<Locale, 'en'>, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const HAN_RE = /\p{Script=Han}/u
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const slots = (text: string): string[] => (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g) ?? []).sort()

describe('DispatchMcpSettingsPanel converted icon-only controls accessibility', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root
  let consoleError: ReturnType<typeof vi.spyOn>
  let clipboardWrites: string[]

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({ bots: [], accounts: {}, settingsOpen: true, settingsTab: 'dispatch-mcp' })
    useRooms.setState({ rooms: [] })
    clipboardWrites = []
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        userAgent: 'node',
        language: 'en-US',
        languages: ['en-US'],
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            clipboardWrites.push(text)
          })
        }
      }
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    consoleError.mockRestore()
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
    useRooms.setState({ rooms: [] })
  })

  async function mountRichPanel() {
    const ops: DispatchMcpRequest[] = []
    const request = vi.fn(async (req: DispatchMcpRequest) => {
      ops.push(req)
      return richState()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    return { ops, request }
  }

  async function fire(node: TestNode, type: string): Promise<void> {
    await act(async () => {
      const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
      node.dispatchEvent(new EventCtor(type, { bubbles: true }))
      await Promise.resolve()
    })
  }

  it('renders all 13 converted controls as real icon-only type="button" with localized aria-label, matching tooltip, and >= 32px hit target (en)', async () => {
    await mountRichPanel()

    const icons = iconOnlyButtons(container)
    expect(icons).toHaveLength(13)
    for (const button of icons) {
      expect(button.attributes['type']).toBe('button')
      expect(button.attributes['aria-label']?.trim().length ?? 0).toBeGreaterThan(0)
      expect(button.attributes['title']).toBe(button.attributes['aria-label'])
      expect(button.attributes['class'] ?? '').toMatch(/\bsize-8\b/)
      expect(button.attributes['class'] ?? '').not.toMatch(/\bsize-[1-7]\b/)
    }

    expect(Object.fromEntries(countByLabel(icons))).toEqual({
      Refresh: 4,
      Copy: 5,
      Dismiss: 2,
      'Toggle token visibility': 1,
      'Delete mini app Word Counter': 1
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('switches every converted icon-only accessible name and tooltip live between en and zh', async () => {
    await mountRichPanel()

    await act(async () => {
      usePrefsStore.setState({ locale: 'zh' })
    })

    const icons = iconOnlyButtons(container)
    expect(icons).toHaveLength(13)
    for (const button of icons) {
      const label = button.attributes['aria-label'] ?? ''
      expect(label).toBe(button.attributes['title'])
      expect(HAN_RE.test(label), `zh accessible name lacks Han: ${label}`).toBe(true)
      expect(button.attributes['class'] ?? '').toMatch(/\bsize-8\b/)
    }

    expect(Object.fromEntries(countByLabel(icons))).toEqual({
      [translate('zh', 'Refresh')]: 4,
      [translate('zh', 'Copy')]: 5,
      [translate('zh', 'Dismiss')]: 2,
      [translate('zh', 'Toggle token visibility')]: 1,
      [translate('zh', 'Delete mini app {name}', { name: 'Word Counter' })]: 1
    })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps visible labels on ambiguous, security-critical, and Muse continuation controls', async () => {
    await mountRichPanel()

    for (const kept of [
      'Stop connector',
      'View code',
      'Revoke',
      'Save Tailscale settings',
      'Regenerate token',
      'Issue token',
      'Clear'
    ]) {
      expect(findButtonByText(container, kept), `kept visible label "${kept}"`).toBeDefined()
    }
    // Muse continuation opt-in is an explicit per-conversation checkbox with a visible history-sharing warning (#384).
    const warning = allNodes(container).find((node) => node.attributes['data-dispatch-muse-continue-warning'] === 'true')
    expect(warning).toBeDefined()
    expect(warning!.textContent).toContain('External AI agents you authorize can see and append to the history')

    await act(async () => {
      usePrefsStore.setState({ locale: 'zh' })
    })
    for (const kept of ['Stop connector', 'Regenerate token', 'Issue token', 'Clear']) {
      const zhLabel = translate('zh', kept)
      expect(zhLabel).not.toBe(kept)
      expect(findButtonByText(container, zhLabel), `zh kept visible label "${kept}"`).toBeDefined()
    }
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('exposes token visibility toggle with Eye/EyeOff glyph and aria-pressed reflecting visibility', async () => {
    await mountRichPanel()

    const toggle = () => findButtonByLabel(container, 'Toggle token visibility')!
    expect(toggle()).toBeDefined()
    expect(toggle().attributes['aria-pressed']).toBe('false')
    expect(svgClasses(toggle()).some((cls) => cls.includes('lucide-eye') && !cls.includes('lucide-eye-off'))).toBe(true)

    await fire(toggle(), 'click')
    expect(toggle().attributes['aria-pressed']).toBe('true')
    expect(svgClasses(toggle()).some((cls) => cls.includes('lucide-eye-off'))).toBe(true)
    expect(toggle().attributes['title']).toBe('Toggle token visibility')

    await fire(toggle(), 'click')
    expect(toggle().attributes['aria-pressed']).toBe('false')
    expect(svgClasses(toggle()).some((cls) => cls.includes('lucide-eye') && !cls.includes('lucide-eye-off'))).toBe(true)
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('updates both glyph and accessible name from Copy to Copied after copying', async () => {
    await mountRichPanel()

    const copyUrl = allNodes(container).find((node) => node.attributes['data-tailscale-copy-url'] === 'true')!
    expect(copyUrl.attributes['aria-label']).toBe('Copy')
    expect(copyUrl.attributes['title']).toBe('Copy')
    expect(svgClasses(copyUrl).some((cls) => cls.includes('lucide-copy'))).toBe(true)

    await fire(copyUrl, 'click')
    await act(async () => {
      await Promise.resolve()
    })

    expect(clipboardWrites).toContain('https://my-mac.tail1234.ts.net/mcp')
    const copied = allNodes(container).find((node) => node.attributes['data-tailscale-copy-url'] === 'true')!
    expect(copied.attributes['aria-label']).toBe('Copied')
    expect(copied.attributes['title']).toBe('Copied')
    expect(svgClasses(copied).some((cls) => cls.includes('lucide-check'))).toBe(true)
    expect(consoleError).not.toHaveBeenCalled()
  })
})

describe('DispatchMcpSettingsPanel icon-only label 6-locale parity', () => {
  it('translates every converted label across zh, ja, es, ko, and ca with NFC-clean Unicode and matching placeholders', () => {
    for (const key of DISPATCH_ICON_ONLY_LABEL_KEYS) {
      expect(translate('en', key)).toBe(key)
      for (const [locale, dict] of DICTIONARIES) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(value, `${locale} English fallback for ${key}`).not.toBe(key)
        expect(slots(value!), `${locale} placeholders for ${key}`).toEqual(slots(key))
        expect(translate(locale, key), `${locale} translate(${key})`).toBe(value)
        for (const text of [key, value!]) {
          expect(text.normalize('NFC'), `${locale} non-NFC ${key}`).toBe(text)
          expect(LONE_SURROGATE_RE.test(text), `${locale} lone surrogate in ${key}`).toBe(false)
          expect(text.includes('\uFFFD'), `${locale} U+FFFD in ${key}`).toBe(false)
        }
      }
    }
  })
})
