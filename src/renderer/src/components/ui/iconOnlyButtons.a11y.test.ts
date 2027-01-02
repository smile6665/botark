import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Copy, Download, Trash2 } from 'lucide-react'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutboxQueue } from '@shared/outbox'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { WorkingNowCard } from '@/components/canvas/WorkingNowCard'
import { JumpToLatest } from '@/components/chat/JumpToLatest'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { MediaPreview } from '@/components/chat/MediaPreview'
import { OutboxQueueCard } from '@/components/outbox/OutboxPanel'
import { PeerInviteCard } from '@/components/peers/PeerInviteCard'
import { DispatchMcpSettingsPanel } from '@/components/settings/DispatchMcpSettingsPanel'
import { SCOPED_EN, translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { IconButton, type IconButtonTone } from './IconButton'

interface RenderedButton {
  attrs: Record<string, string>
  /** Visible text after stripping icons (`<svg>`) and markup. */
  text: string
}

function parseButtons(html: string): RenderedButton[] {
  const out: RenderedButton[] = []
  for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const attrs: Record<string, string> = {}
    for (const attr of match[1]!.matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) {
      attrs[attr[1]!] = attr[2] ?? ''
    }
    const text = match[2]!
      .replace(/<svg[\s\S]*?<\/svg>/g, '')
      .replace(/<[^>]+>/g, '')
      .trim()
    out.push({ attrs, text })
  }
  return out
}

function iconOnlyButtons(html: string): RenderedButton[] {
  return parseButtons(html).filter((button) => button.text === '')
}

const OUTBOX_TARGET = { kind: 'bot', botId: 'bot-1', accountId: 'acc-1' } as const
const OUTBOX_QUEUE: OutboxQueue = {
  key: 'bot:bot-1:acc-1',
  target: OUTBOX_TARGET,
  items: [
    { id: 'out_1', target: OUTBOX_TARGET, text: 'First follow-up', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    { id: 'out_2', target: OUTBOX_TARGET, text: 'Second follow-up', status: 'queued', createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:01.000Z' }
  ]
}

/** Representative converted surfaces that render icon-only controls without a DOM. */
const SURFACES: ReadonlyArray<{
  name: string
  render: () => string
  expectedEnLabels: readonly string[]
  /**
   * `renderToStaticMarkup` reads Zustand's initial state via `useSyncExternalStore`'s
   * server snapshot (see `tests/setupLocale.ts`), so components that read the locale
   * through `useT()` always render the initial locale under SSR. Components calling
   * `t()` / `useDesktopLocale()` read live state and render the switched locale.
   */
  ssrLocaleReactive: boolean
}> = [
  {
    name: 'Markdown code block copy',
    render: () => renderToStaticMarkup(createElement(MarkdownText, { text: '```ts\nconst a = 1\n```' })),
    expectedEnLabels: ['Copy'],
    ssrLocaleReactive: true
  },
  {
    name: 'Media file artifact preview & download',
    render: () =>
      renderToStaticMarkup(
        createElement(MediaPreview, {
          accountId: 'acc_muse',
          parts: [{ kind: 'file', path: 'workspace/report.pdf', name: 'report.pdf', mimeType: 'application/pdf' }]
        })
      ),
    expectedEnLabels: ['Preview File', 'Download'],
    ssrLocaleReactive: true
  },
  {
    name: 'PeerSync invite copy',
    render: () => renderToStaticMarkup(createElement(PeerInviteCard, { token: 'invite-token', expiresAt: 4_000_000_000_000 })),
    expectedEnLabels: ['Copy invite'],
    ssrLocaleReactive: false
  },
  {
    name: 'Outbox queue header & row actions',
    render: () =>
      renderToStaticMarkup(
        createElement(OutboxQueueCard, { queue: OUTBOX_QUEUE, tr: (key, vars) => translate(usePrefsStore.getState().locale, key, vars) })
      ),
    expectedEnLabels: ['Pause queue', 'Collapse queue', 'Send now', 'Move up', 'Move down', 'Edit follow-up', 'Delete follow-up'],
    ssrLocaleReactive: true
  },
  {
    name: 'Workspace canvas Working-now stop',
    render: () =>
      renderToStaticMarkup(
        createElement(WorkingNowCard, {
          item: { id: 'w1', name: 'Writer', statusText: 'Drafting', busy: true, targetKind: 'bot', targetId: 'bot-1', botId: 'bot-1', platformId: 'meta-muse' },
          onOpen: () => {}
        })
      ),
    expectedEnLabels: ['Stop'],
    ssrLocaleReactive: true
  },
  {
    name: 'Jump to latest',
    render: () => renderToStaticMarkup(createElement(JumpToLatest, { unseen: 0, onClick: () => {} })),
    expectedEnLabels: ['Jump to latest'],
    ssrLocaleReactive: false
  },
  {
    name: 'Dispatch MCP settings refresh & copy actions',
    render: () => renderToStaticMarkup(createElement(DispatchMcpSettingsPanel)),
    expectedEnLabels: ['Refresh', 'Copy'],
    ssrLocaleReactive: false
  }
]

/** Every i18n key used as the accessible name / tooltip of a converted icon-only button. */
const ICON_ONLY_LABEL_KEYS = [
  'Back',
  'Clear search',
  'Click to zoom in',
  'Close',
  'Close Document Sidebar',
  'Close Preview',
  'Collapse queue',
  'Collapse to Sidebar',
  'Confirm delete',
  'Copied',
  'Copy',
  'Copy Code',
  'Copy Picture',
  'Copy invite',
  'Copy one-time key',
  'Copy pairing link',
  'Copy share link',
  'Delete',
  'Delete follow-up',
  'Delete group and move its bots to the default group',
  'Delete mini app {name}',
  'Dismiss',
  'Download',
  'Downloading…',
  'Edit',
  'Edit follow-up',
  'Edit scopes',
  'Expand queue',
  'Export',
  'Jump to latest',
  'Move down',
  'Move up',
  'New group chat',
  'New room',
  'Open in a larger window',
  'Pause queue',
  'Pin',
  'Preview',
  'Preview File',
  'Refresh',
  'Refresh QR code',
  'Remove',
  'Remove this account and its bots',
  'Rename',
  'Reset zoom',
  'Restart',
  'Resume queue',
  'Revoke access',
  'Save Picture',
  'Save download',
  'Send message',
  'Send now',
  'Sending…',
  'Sign out',
  'Stop',
  'Toggle token visibility',
  'Unpin',
  'Zoom In',
  'Zoom out',
  'liveRuns.retryRun',
  'liveRuns.stopRun',
  'liveRunsOverview.stopRun'
] as const

const DICTIONARIES: ReadonlyArray<[Exclude<Locale, 'en'>, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const ALL_LOCALES: readonly Locale[] = ['en', 'zh', 'ja', 'es', 'ko', 'ca']
const HAN_RE = /\p{Script=Han}/u
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/
const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const slots = (text: string): string[] => (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g) ?? []).sort()

const sourceOf = (key: string): string => (Object.hasOwn(SCOPED_EN, key) ? SCOPED_EN[key]! : key)

describe('IconButton primitive accessibility', () => {
  const tones: readonly IconButtonTone[] = ['default', 'primary', 'danger', 'overlay']

  it.each(tones)('renders a real type="button" with localized aria-label, tooltip, and >= 32px hit target (%s tone)', (tone) => {
    const html = renderToStaticMarkup(
      createElement(IconButton, { label: 'Delete', tone, onClick: () => {} }, createElement(Trash2))
    )
    const [button] = parseButtons(html)
    expect(button).toBeDefined()
    expect(button!.attrs['type']).toBe('button')
    expect(button!.attrs['aria-label']).toBe('Delete')
    expect(button!.attrs['title']).toBe('Delete')
    expect(button!.attrs['class']).toMatch(/\bsize-8\b/)
    expect(button!.text).toBe('')
  })

  it('appends the shortcut to the tooltip, exposes aria-pressed when active, and forwards disabled', () => {
    const html = renderToStaticMarkup(
      createElement(IconButton, { label: 'Copy', shortcut: '⌘C', active: true, disabled: true, onClick: () => {} }, createElement(Copy))
    )
    const [button] = parseButtons(html)
    expect(button!.attrs['aria-label']).toBe('Copy')
    expect(button!.attrs['title']).toBe('Copy (⌘C)')
    expect(button!.attrs['aria-pressed']).toBe('true')
    expect(button!.attrs).toHaveProperty('disabled')

    const inactive = parseButtons(
      renderToStaticMarkup(createElement(IconButton, { label: 'Download', onClick: () => {} }, createElement(Download)))
    )[0]!
    expect(inactive.attrs['aria-pressed']).toBeUndefined()
  })

  it('keeps size="sm" accessible while default md provides the >= 32x32 hit target used by converted controls', () => {
    const [sm] = parseButtons(
      renderToStaticMarkup(createElement(IconButton, { size: 'sm', label: 'Close', onClick: () => {} }, createElement(Copy)))
    )
    expect(sm!.attrs['type']).toBe('button')
    expect(sm!.attrs['aria-label']).toBe('Close')
    expect(sm!.attrs['title']).toBe('Close')
    expect(sm!.attrs['class']).toMatch(/\bsize-7\b/)

    const [md] = parseButtons(
      renderToStaticMarkup(createElement(IconButton, { label: 'Close', onClick: () => {} }, createElement(Copy)))
    )
    expect(md!.attrs['class']).toMatch(/\bsize-8\b/)
  })
})

describe('converted icon-only controls accessibility guard', () => {
  const originalLocale = usePrefsStore.getState().locale

  afterEach(() => {
    usePrefsStore.setState({ locale: originalLocale })
  })

  for (const locale of ['en', 'zh'] as const) {
    it.each(SURFACES)(`renders $name icon-only buttons with type="button", non-empty aria-label, and tooltip (${locale})`, (surface) => {
      usePrefsStore.setState({ locale })
      const effectiveLocale = surface.ssrLocaleReactive ? locale : usePrefsStore.getInitialState().locale
      const buttons = iconOnlyButtons(surface.render())
      expect(buttons.length).toBeGreaterThanOrEqual(surface.expectedEnLabels.length)
      for (const button of buttons) {
        expect(button.attrs['type']).toBe('button')
        expect(button.attrs['aria-label']?.trim().length ?? 0).toBeGreaterThan(0)
        expect(button.attrs['title']?.trim().length ?? 0).toBeGreaterThan(0)
        // Converted icon-only controls must keep a >= 32x32 CSS px hit target.
        expect(button.attrs['class'] ?? '', `${surface.name} hit target`).not.toMatch(/\bsize-[1-7]\b/)
      }
      const labels = new Set(buttons.map((button) => button.attrs['aria-label']))
      for (const enLabel of surface.expectedEnLabels) {
        expect(labels.has(translate(effectiveLocale, enLabel)), `${locale} missing accessible name for "${enLabel}"`).toBe(true)
      }
    })
  }

  it('renders localized Chinese accessible names and tooltips on live-locale surfaces', () => {
    usePrefsStore.setState({ locale: 'zh' })
    for (const surface of SURFACES.filter((entry) => entry.ssrLocaleReactive)) {
      const buttons = iconOnlyButtons(surface.render())
      const labels = new Set(buttons.map((button) => button.attrs['aria-label']))
      for (const button of buttons) {
        expect(button.attrs['title'], `${surface.name} tooltip`).toBe(button.attrs['aria-label'])
      }
      for (const enLabel of surface.expectedEnLabels) {
        const zhLabel = translate('zh', enLabel)
        expect(zhLabel, `zh label for ${enLabel}`).not.toBe(enLabel)
        expect(HAN_RE.test(zhLabel), `zh label lacks Han for ${enLabel}`).toBe(true)
        expect(labels.has(zhLabel), `${surface.name} missing zh accessible name for "${enLabel}"`).toBe(true)
      }
    }
  })
})

describe('icon-only accessible label 6-locale dictionary parity', () => {
  it('has a non-empty, NFC-clean translation with matching placeholders in all 6 locales', () => {
    for (const key of ICON_ONLY_LABEL_KEYS) {
      const source = sourceOf(key)
      expect(translate('en', key), `en ${key}`).toBe(source)
      for (const [locale, dictionary] of DICTIONARIES) {
        const value = dictionary[key] ?? dictionary[source]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(slots(value!), `${locale} placeholders for ${key}`).toEqual(slots(source))
        expect(translate(locale, key), `${locale} translate(${key})`).toBe(value)
        for (const text of [source, value!]) {
          expect(text.normalize('NFC'), `${locale} non-NFC ${key}`).toBe(text)
          expect(LONE_SURROGATE_RE.test(text), `${locale} lone surrogate in ${key}`).toBe(false)
          expect(text.includes('\uFFFD'), `${locale} U+FFFD in ${key}`).toBe(false)
        }
      }
    }
  })

  it('never falls back to English in zh, ja, es, ko, or ca', () => {
    for (const locale of ALL_LOCALES.filter((value) => value !== 'en')) {
      for (const key of ICON_ONLY_LABEL_KEYS) {
        expect(translate(locale, key), `${locale} untranslated ${key}`).not.toBe(sourceOf(key))
      }
    }
  })

  it('uses idiomatic Korean (Hangul, no Han/kana/formal style) and Japanese (kana or established kanji label)', () => {
    const kanjiOnlyJa = new Set(['Delete', 'Edit', 'Refresh', 'Restart', 'Sending…', 'Stop'])
    for (const key of ICON_ONLY_LABEL_KEYS) {
      const ko = translate('ko', key)
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul for ${key}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han for ${key}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana for ${key}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses formal style for ${key}`).toBe(false)
      const ja = translate('ja', key)
      if (!kanjiOnlyJa.has(key)) {
        expect(KANA_RE.test(ja), `ja lacks kana for ${key}`).toBe(true)
      }
    }
  })
})
