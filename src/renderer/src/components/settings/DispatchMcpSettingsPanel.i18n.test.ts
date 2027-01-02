import { describe, expect, it } from 'vitest'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { translate } from '@/lib/i18n'
import { ZH } from '@/lib/i18n.zh'
import type { Locale } from '@/store/prefsStore'

const DISPATCH_TUNNEL_OPTIN_KEYS = [
  'Tunnel is off. Enabling the connector listens on 127.0.0.1 only; switching to Off immediately stops any running tunnel.',
  'Expose via public Cloudflare tunnel',
  'Opens a temporary public https://….trycloudflare.com URL reachable from the internet. Requires a risk confirmation; Bearer token auth still applies.',
  'Public Cloudflare quick tunnels are now opt-in. The connector now starts on 127.0.0.1 only — choose Expose via public Cloudflare tunnel if you still need a public URL.',
  'Public internet URL (https://….trycloudflare.com) protected by your Bearer token. Generates a new URL each time you enable the connector and auto-closes after 15 minutes of inactivity or when stopped.',
  'Temporary public HTTPS tunnel via cloudflared. Auto-closes around {time} when idle.',
  'Local connector is running on 127.0.0.1 only (no public tunnel). Auto-closes around {time} when idle.',
  'Enable the connector to publish a temporary public HTTPS MCP endpoint via cloudflared. Only a SHA-256 hash of the token is stored on disk.',
  'Enable the connector to listen on loopback (127.0.0.1) without a public tunnel. Only a SHA-256 hash of the token is stored on disk.',
  'Check the bots and rooms above. By default the connector listens on 127.0.0.1 only; for ChatGPT / Dot cloud access, explicitly choose Expose via public Cloudflare tunnel, Named domain (requires cloudflared, e.g. `brew install cloudflared` on macOS, `winget install --id Cloudflare.cloudflared` on Windows, or official apt/.deb/.rpm packages or binary on Linux), or Tailscale, then click Enable connector.',
  'Expose the dispatch connector via a public Cloudflare tunnel?',
  'Anyone who has the temporary URL (https://<random>.trycloudflare.com/mcp) can reach this MCP endpoint from the public internet.\n\n',
  '• Every request still requires your random 256-bit Bearer token (only its hash is stored on disk), and only your allowlisted bots, rooms, and category approval policies apply.\n',
  '• The tunnel closes automatically after {0} minutes of inactivity, or immediately when you click Stop connector, switch tunnel mode Off, or quit BotArk.\n',
  '• Switching tunnel mode Off revokes this opt-in; enabling the connector alone never opens a public tunnel.',
  'This publishes a dedicated MCP connector at {0}/mcp through your own named Cloudflare Tunnel, reachable from the public internet, so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed BotArk targets (bots and rooms).\n\n',
  'This publishes a dedicated MCP connector through a temporary public HTTPS tunnel (trycloudflare.com) reachable from the public internet so you can delegate tasks from a ChatGPT / Dot private chat to your {0} allowed BotArk targets (bots and rooms).\n\n',
  'Enable the BotArk dispatch connector for ChatGPT / Dot?',
  '• Only the targets you checked in Settings are reachable; bot tasks run in a fresh, isolated session unless you explicitly allowlisted a continuable Meta Muse conversation.\n• Every request requires a random 256-bit Bearer token (only its hash is stored on disk).\n',
  '• Closes automatically after {0} minutes of inactivity, when you click Stop, or when BotArk quits.'
] as const

const DISPATCH_MULTI_TARGET_KEYS = [
  'Delegate a single task from ChatGPT / Dot, Claude, Cursor, or a local script to an authorized BotArk bot or collaboration room over a secure MCP connector.',
  'Allowed bots & rooms',
  'Only checked targets are visible to external AI apps. Bot tasks run in a fresh, isolated session with only the task text unless you explicitly check a continuable Meta Muse conversation below; room tasks post only that text through the room’s normal orchestration.',
  'Local rooms and live runs follow the same scope: a room is visible when it is checked above or when every bot member is an allowed bot.',
  'No delegatable bots or rooms found yet. Connect a Grok Bot, Meta Muse, Gemini, Qwen, or Doubao account, or create a collaboration room, then refresh this list.',
  'Meta Muse tasks create a new session in your Muse account with only the task text (BotArk chat history is never shared). Your Muse account’s cloud settings and quota still apply, and any Muse approval request stops the task instead of auto-approving.',
  'Grok Bot agents',
  'Other platform bots',
  'Collaboration rooms',
  'Room',
  'Manual @',
  'Auto',
  '{count} members',
  'All allowed targets · from environment',
  '{count} targets in scope',
  'This publishes a dedicated MCP connector at {0}/mcp exclusively on your Tailscale tailnet (never the public internet) so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed BotArk targets (bots and rooms).\n\n',
  'This binds a dedicated MCP connector to your Tailscale interface ({0}) and 127.0.0.1 — reachable only from devices on your Tailscale tailnet, never from the public internet — so you can delegate tasks to your {1} allowed BotArk targets (bots and rooms).\n\n',
  'Select at least one bot or room below before enabling the connector.'
] as const

const DISPATCH_MUSE_CONTINUE_KEYS = [
  'Continuable Meta Muse conversations',
  'External AI agents you authorize can see and append to the history of each conversation you check below. Only check specific conversations you want to share — there is no switch to expose all conversations. Uncheck a conversation to revoke access.',
  'Continue',
  'Fresh',
  'Updated {time}',
  'Unavailable Meta Muse conversation (it may have been deleted); uncheck to remove it.',
  'No Meta Muse conversations found yet. Open Meta Muse in BotArk, then refresh this list.'
] as const

const DICTIONARIES: ReadonlyArray<[Locale, Record<string, string>]> = [
  ['zh', ZH],
  ['ja', JA],
  ['es', ES],
  ['ko', KO],
  ['ca', CA]
]

const ALL_LOCALES: readonly Locale[] = ['en', 'zh', 'ja', 'ko', 'es', 'ca']
const VERBATIM_BRANDS = ['BotArk', 'ChatGPT', 'Dot', 'Grok Bot', 'MCP'] as const
const HANGUL_SYLLABLE_RE = /[\uAC00-\uD7A3]/
const HANGUL_JAMO_RE = /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uD7B0-\uD7FF]/
const HAN_RE = /\p{Script=Han}/u
const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/
const HALFWIDTH_KANA_RE = /[\uFF61-\uFF9F]/
const KO_FORMAL_RE = /습니다|합니다|십시오|하시오/
const MOJIBAKE_RE = /\uFFFD|Ã[\u0080-\u00BF]|â€|ï¿½/

function placeholders(text: string): string[] {
  return (text.match(/\{\{[^{}]+\}\}|\{[^{}]+\}|%[sdif]/g) ?? []).sort()
}

function hasLoneSurrogate(text: string): boolean {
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

describe('Dispatch MCP tunnel opt-in i18n parity (6 locales)', () => {
  it('translates every new and changed tunnel opt-in key across zh, ja, es, ko, and ca with clean Unicode', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of DISPATCH_TUNNEL_OPTIN_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${locale} not NFC-normalized for ${key}`).toBe(value)
        expect(MOJIBAKE_RE.test(value!), `${locale} mojibake or U+FFFD in ${key}`).toBe(false)
        expect(hasLoneSurrogate(value!), `${locale} lone surrogate in ${key}`).toBe(false)
        expect(placeholders(value!), `${locale} placeholder mismatch for ${key}`).toEqual(placeholders(key))
        for (const brand of VERBATIM_BRANDS) {
          const pattern = new RegExp(`(?<![A-Za-z0-9_])${brand.replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_])`)
          if (pattern.test(key)) {
            expect(value, `${locale} dropped ${brand} in ${key}`).toContain(brand)
          }
        }
      }
    }
  })

  it('keeps Korean in precomposed Hangul 해요체 and Japanese free of Hangul and half-width kana', () => {
    for (const key of DISPATCH_TUNNEL_OPTIN_KEYS) {
      const ko = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul: ${ko}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han: ${ko}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana: ${ko}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(ko), `ko contains isolated jamo: ${ko}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses 합쇼체: ${ko}`).toBe(false)

      const ja = JA[key]!
      expect(KANA_RE.test(ja), `ja lacks kana: ${ja}`).toBe(true)
      expect(HANGUL_SYLLABLE_RE.test(ja), `ja contains Hangul: ${ja}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(ja), `ja contains half-width kana: ${ja}`).toBe(false)
    }
  })

  it('resolves every tunnel opt-in key through translate() in all 6 locales', () => {
    for (const locale of ALL_LOCALES) {
      const dict = DICTIONARIES.find(([id]) => id === locale)?.[1]
      for (const key of DISPATCH_TUNNEL_OPTIN_KEYS) {
        expect(translate(locale, key), `${locale} translate ${key}`).toBe(dict ? dict[key] : key)
      }
    }
  })
})

describe('Dispatch MCP multi-platform & room target i18n parity (#376, 6 locales)', () => {
  it('translates every new multi-target UI key across zh, ja, es, ko, and ca with clean Unicode', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of DISPATCH_MULTI_TARGET_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${locale} not NFC-normalized for ${key}`).toBe(value)
        expect(MOJIBAKE_RE.test(value!), `${locale} mojibake or U+FFFD in ${key}`).toBe(false)
        expect(hasLoneSurrogate(value!), `${locale} lone surrogate in ${key}`).toBe(false)
        expect(placeholders(value!), `${locale} placeholder mismatch for ${key}`).toEqual(placeholders(key))
        for (const brand of VERBATIM_BRANDS) {
          const pattern = new RegExp(`(?<![A-Za-z0-9_])${brand.replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_])`)
          if (pattern.test(key)) {
            expect(value, `${locale} dropped ${brand} in ${key}`).toContain(brand)
          }
        }
      }
    }
  })

  it('keeps Korean in precomposed Hangul 해요체 and Japanese free of Hangul and half-width kana', () => {
    for (const key of DISPATCH_MULTI_TARGET_KEYS) {
      const ko = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul: ${ko}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han: ${ko}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana: ${ko}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(ko), `ko contains isolated jamo: ${ko}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses 합쇼체: ${ko}`).toBe(false)

      const ja = JA[key]!
      // `Auto` ("自動") is a pre-existing kanji-only entry reused here; every newly added key uses kana.
      if (key !== 'Auto') {
        expect(KANA_RE.test(ja), `ja lacks kana: ${ja}`).toBe(true)
      }
      expect(HANGUL_SYLLABLE_RE.test(ja), `ja contains Hangul: ${ja}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(ja), `ja contains half-width kana: ${ja}`).toBe(false)
    }
  })

  it('resolves every multi-target key through translate() in all 6 locales', () => {
    for (const locale of ALL_LOCALES) {
      const dict = DICTIONARIES.find(([id]) => id === locale)?.[1]
      for (const key of DISPATCH_MULTI_TARGET_KEYS) {
        expect(translate(locale, key), `${locale} translate ${key}`).toBe(dict ? dict[key] : key)
      }
    }
  })
})

describe('Dispatch MCP continuable Meta Muse conversation i18n parity (#376, 6 locales)', () => {
  it('translates every continuation picker and audit key across zh, ja, es, ko, and ca with clean Unicode', () => {
    for (const [locale, dict] of DICTIONARIES) {
      for (const key of DISPATCH_MUSE_CONTINUE_KEYS) {
        const value = dict[key]
        expect(value, `${locale} missing ${key}`).toEqual(expect.any(String))
        expect(value!.trim().length, `${locale} empty ${key}`).toBeGreaterThan(0)
        expect(value, `${locale} left English fallback for ${key}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${locale} not NFC-normalized for ${key}`).toBe(value)
        expect(MOJIBAKE_RE.test(value!), `${locale} mojibake or U+FFFD in ${key}`).toBe(false)
        expect(hasLoneSurrogate(value!), `${locale} lone surrogate in ${key}`).toBe(false)
        expect(placeholders(value!), `${locale} placeholder mismatch for ${key}`).toEqual(placeholders(key))
        for (const brand of [...VERBATIM_BRANDS, 'Meta Muse']) {
          const pattern = new RegExp(`(?<![A-Za-z0-9_])${brand.replace(/\s+/g, '\\s+')}(?![A-Za-z0-9_])`)
          if (pattern.test(key)) {
            expect(value, `${locale} dropped ${brand} in ${key}`).toContain(brand)
          }
        }
      }
    }
  })

  it('keeps Korean in precomposed Hangul 해요체 and Japanese free of Hangul and half-width kana', () => {
    for (const key of DISPATCH_MUSE_CONTINUE_KEYS) {
      const ko = KO[key]!
      expect(HANGUL_SYLLABLE_RE.test(ko), `ko lacks Hangul: ${ko}`).toBe(true)
      expect(HAN_RE.test(ko), `ko contains Han: ${ko}`).toBe(false)
      expect(KANA_RE.test(ko), `ko contains kana: ${ko}`).toBe(false)
      expect(HANGUL_JAMO_RE.test(ko), `ko contains isolated jamo: ${ko}`).toBe(false)
      expect(KO_FORMAL_RE.test(ko), `ko uses 합쇼체: ${ko}`).toBe(false)

      const ja = JA[key]!
      expect(KANA_RE.test(ja), `ja lacks kana: ${ja}`).toBe(true)
      expect(HANGUL_SYLLABLE_RE.test(ja), `ja contains Hangul: ${ja}`).toBe(false)
      expect(HALFWIDTH_KANA_RE.test(ja), `ja contains half-width kana: ${ja}`).toBe(false)
    }
  })

  it('resolves every continuation key through translate() in all 6 locales', () => {
    for (const locale of ALL_LOCALES) {
      const dict = DICTIONARIES.find(([id]) => id === locale)?.[1]
      for (const key of DISPATCH_MUSE_CONTINUE_KEYS) {
        expect(translate(locale, key), `${locale} translate ${key}`).toBe(dict ? dict[key] : key)
      }
    }
  })
})
