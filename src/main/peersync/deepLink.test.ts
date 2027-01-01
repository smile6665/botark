import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { join as posixJoin } from 'node:path/posix'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PEER_SYNC_CHANNELS, type PeerInviteLinkEvent } from '@shared/peerSync'
import { PeerSyncIdentity } from './identity'
import { createInvite, INVITE_TOKEN_MAX_BYTES } from './invite'
import { inviteIdFromNonce, X25519_LOW_ORDER_PUBLIC_KEYS } from './keys'

const electronMock = vi.hoisted(() => ({
  isPackaged: false,
  isDefaultProtocolClient: vi.fn((_scheme: string) => false),
  setAsDefaultProtocolClient: vi.fn((_scheme: string) => true),
  listeners: new Map<string, Set<(...args: unknown[]) => void>>()
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronMock.isPackaged
    },
    isDefaultProtocolClient: (scheme: string) => electronMock.isDefaultProtocolClient(scheme),
    setAsDefaultProtocolClient: (scheme: string) => electronMock.setAsDefaultProtocolClient(scheme)
  },
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const set = electronMock.listeners.get(channel) ?? new Set()
      set.add(listener)
      electronMock.listeners.set(channel, set)
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      electronMock.listeners.get(channel)?.delete(listener)
    }
  }
}))

import {
  buildPeerInviteLinuxDesktopEntry,
  createPeerInviteDeepLinkRouter,
  findPeerInviteDeepLinkArg,
  isPeerInviteSchemeUrl,
  parsePeerInviteDeepLink,
  quoteDesktopExecArg,
  registerPeerInviteDeepLinkIpc,
  registerPeerInviteProtocol
} from './deepLink'

const NOW = 1_800_000_000_000
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-deeplink-')).replace(/\\/g, '/')
  dirs.push(dir)
  return dir
}

function makeKeys(): { staticPublicKey: Uint8Array; signingPublicKey: Uint8Array; peerId: string } {
  const id = PeerSyncIdentity.generate({ createdAt: NOW - 60_000 })
  const keys = { staticPublicKey: id.publicKey(), signingPublicKey: id.signingPublicKey(), peerId: id.peerId }
  id.destroy()
  return keys
}

const KEYS = makeKeys()
const OTHER_KEYS = makeKeys()

function makeToken(overrides: {
  keys?: typeof KEYS
  nonceByte?: number
  label?: string
  endpoints?: readonly string[]
  now?: number
  ttlMs?: number
} = {}): string {
  const keys = overrides.keys ?? KEYS
  return createInvite({
    staticPublicKey: keys.staticPublicKey,
    signingPublicKey: keys.signingPublicKey,
    nonce: new Uint8Array(32).fill(overrides.nonceByte ?? 7),
    label: overrides.label ?? 'Ada',
    endpoints: overrides.endpoints ?? ['192.168.1.20:38471'],
    now: overrides.now ?? NOW - 10_000,
    ttlMs: overrides.ttlMs ?? 300_000
  }).token
}

function queryOf(token: string): URLSearchParams {
  return new URLSearchParams(token.slice('botark://peer-invite?'.length))
}

function withQuery(token: string, mutate: (params: URLSearchParams) => void): string {
  const params = queryOf(token)
  mutate(params)
  return `botark://peer-invite?${params.toString()}`
}

beforeEach(() => {
  electronMock.isPackaged = false
  electronMock.isDefaultProtocolClient.mockReset()
  electronMock.isDefaultProtocolClient.mockReturnValue(false)
  electronMock.setAsDefaultProtocolClient.mockReset()
  electronMock.setAsDefaultProtocolClient.mockReturnValue(true)
  electronMock.listeners.clear()
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('parsePeerInviteDeepLink', () => {
  it('accepts a valid botark://peer-invite link and returns only the review payload', () => {
    const token = makeToken()
    const parsed = parsePeerInviteDeepLink(token, { now: NOW })
    expect(parsed).not.toBeNull()
    expect(parsed!.event).toEqual({
      token,
      peerId: KEYS.peerId,
      label: 'Ada',
      expiresAt: NOW - 10_000 + 300_000
    })
    expect(parsed!.inviteId).toBe(inviteIdFromNonce(new Uint8Array(32).fill(7)))
    // The nonce (pairing secret) is never exposed as a separate field.
    expect(JSON.stringify(Object.keys(parsed!.event))).not.toContain('nonce')
  })

  it('unwraps Windows-style double quotes and surrounding whitespace', () => {
    const token = makeToken()
    expect(parsePeerInviteDeepLink(`"${token}"`, { now: NOW })?.event.token).toBe(token)
    expect(parsePeerInviteDeepLink(`  "${token}"  `, { now: NOW })?.event.token).toBe(token)
    expect(parsePeerInviteDeepLink(`'${token}'`, { now: NOW })?.event.token).toBe(token)
  })

  it('accepts an uppercase scheme and a trailing slash exactly like decodeInvite', () => {
    const token = makeToken()
    expect(parsePeerInviteDeepLink(token.replace('botark://', 'BOTARK://'), { now: NOW })?.event.peerId).toBe(KEYS.peerId)
    expect(parsePeerInviteDeepLink(token.replace('peer-invite?', 'peer-invite/?'), { now: NOW })?.event.peerId).toBe(KEYS.peerId)
  })

  it('rejects wrong schemes and non-URL inputs', () => {
    const token = makeToken()
    const tail = token.slice('botark://'.length)
    for (const bad of [
      `botarkx://${tail}`,
      `https://${tail}`,
      `http://${tail}`,
      `cuedev://${tail}`,
      `javascript:alert(1)//${tail}`,
      `file:///${tail}`,
      `data:text/plain,${tail}`,
      `botark:${tail}`,
      `botark:///${tail}`,
      ` ${'x'.repeat(10)}${token}`,
      '',
      '   ',
      null,
      undefined,
      42,
      {},
      [token]
    ]) {
      expect(parsePeerInviteDeepLink(bad, { now: NOW }), String(bad).slice(0, 40)).toBeNull()
    }
  })

  it('rejects unknown actions, paths, userinfo, ports, fragments, and uppercase host', () => {
    const token = makeToken()
    const query = token.slice('botark://peer-invite'.length)
    for (const bad of [
      `botark://evil${query}`,
      `botark://pair${query}`,
      `botark://peer-invite.evil.example${query}`,
      `botark://peer-invite/extra${query}`,
      `botark://PEER-INVITE${query}`,
      `botark://user@peer-invite${query}`,
      `botark://user:pw@peer-invite${query}`,
      `botark://peer-invite:443${query}`,
      `${token}#frag`,
      `${token}#`
    ]) {
      expect(parsePeerInviteDeepLink(bad, { now: NOW }), bad.slice(0, 48)).toBeNull()
    }
  })

  it('rejects missing, duplicated, unknown, and prototype-pollution query parameters', () => {
    const token = makeToken()
    for (const required of ['v', 'pk', 'spk', 'nonce', 'iat', 'exp']) {
      expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.delete(required)), { now: NOW }), required).toBeNull()
    }
    for (const duplicate of ['v=1', `pk=${queryOf(token).get('pk')}`, `exp=${NOW + 1000}`, 'label=Bob', 'iat=1']) {
      expect(parsePeerInviteDeepLink(`${token}&${duplicate}`, { now: NOW }), duplicate).toBeNull()
    }
    for (const extra of [
      'foo=bar',
      '__proto__=polluted',
      '__proto__[polluted]=1',
      'constructor=polluted',
      'prototype=polluted',
      'toString=polluted',
      'hasOwnProperty=polluted',
      'V=1',
      'PK=x'
    ]) {
      expect(parsePeerInviteDeepLink(`${token}&${extra}`, { now: NOW }), extra).toBeNull()
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined()
    expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.set('v', '2')), { now: NOW })).toBeNull()
  })

  it('rejects oversized links before and after unwrapping', () => {
    const token = makeToken()
    const huge = `${token}&label=${'a'.repeat(INVITE_TOKEN_MAX_BYTES)}`
    expect(parsePeerInviteDeepLink(huge, { now: NOW })).toBeNull()
    const padded = ' '.repeat(INVITE_TOKEN_MAX_BYTES + 32)
    expect(parsePeerInviteDeepLink(`${padded}${token}`, { now: NOW })).toBeNull()
    expect(parsePeerInviteDeepLink(`"${padded}${token}"`, { now: NOW })).toBeNull()
    // Multi-byte characters count in UTF-8 bytes, not UTF-16 code units.
    const multibyte = withQuery(token, (p) => p.set('label', '字'.repeat(700)))
    expect(parsePeerInviteDeepLink(multibyte, { now: NOW })).toBeNull()
  })

  it('rejects expired, future-issued, and over-long invites at deterministic timestamps', () => {
    const token = makeToken({ now: NOW - 10_000, ttlMs: 300_000 })
    const exp = NOW - 10_000 + 300_000
    expect(parsePeerInviteDeepLink(token, { now: exp - 1 })).not.toBeNull()
    expect(parsePeerInviteDeepLink(token, { now: exp })).toBeNull()
    expect(parsePeerInviteDeepLink(token, { now: exp + 1 })).toBeNull()

    const future = withQuery(token, (p) => {
      p.set('iat', String(NOW + 60_001))
      p.set('exp', String(NOW + 120_001))
    })
    expect(parsePeerInviteDeepLink(future, { now: NOW })).toBeNull()

    const tooLong = withQuery(token, (p) => {
      p.set('iat', String(NOW))
      p.set('exp', String(NOW + 600_001))
    })
    expect(parsePeerInviteDeepLink(tooLong, { now: NOW })).toBeNull()

    const tooShort = withQuery(token, (p) => {
      p.set('iat', String(NOW))
      p.set('exp', String(NOW + 999))
    })
    expect(parsePeerInviteDeepLink(tooShort, { now: NOW })).toBeNull()
  })

  it('rejects embedded control characters, whitespace, invalid UTF-8, and invisible label characters', () => {
    const token = makeToken()
    for (const ch of ['\n', '\r', '\t', '\0', '\u0007', '\u001B', '\u007F', '\u0085', ' ', '\u00A0', '\u2028']) {
      // Insert mid-token where WHATWG `new URL` would otherwise silently strip tab/LF/CR.
      const cut = token.indexOf('label=') + 'label='.length
      const injected = `${token.slice(0, cut)}${ch}${token.slice(cut)}`
      expect(parsePeerInviteDeepLink(injected, { now: NOW }), JSON.stringify(ch)).toBeNull()
    }
    for (const raw of [
      'label=%FF',
      'label=%E0%A4%A',
      'label=%ED%A0%80',
      'label=%EF%BF%BD',
      'label=%E2%80%8B',
      'label=%E2%80%AE',
      'label=+',
      'pk=%FF'
    ]) {
      const key = raw.slice(0, raw.indexOf('='))
      const replaced = withQuery(token, (p) => p.delete(key))
      expect(parsePeerInviteDeepLink(`${replaced}&${raw}`, { now: NOW }), raw).toBeNull()
    }
    // Well-formed NFC Unicode labels are fine.
    const unicode = makeToken({ label: "Ada's Café 日本語 🚀" })
    expect(parsePeerInviteDeepLink(unicode, { now: NOW })?.event.label).toBe("Ada's Café 日本語 🚀")
  })

  it('rejects weak keys and non-LAN endpoints using the same validator as the paste path', () => {
    const token = makeToken()
    const zero = Buffer.alloc(32).toString('base64url')
    expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.set('pk', zero)), { now: NOW })).toBeNull()
    expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.set('spk', zero)), { now: NOW })).toBeNull()
    const lowOrder = Buffer.from(X25519_LOW_ORDER_PUBLIC_KEYS[3]!).toString('base64url')
    expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.set('pk', lowOrder)), { now: NOW })).toBeNull()
    expect(parsePeerInviteDeepLink(withQuery(token, (p) => p.set('nonce', 'short')), { now: NOW })).toBeNull()
    for (const endpoint of ['127.0.0.1:9', '8.8.8.8:53', '169.254.169.254:80', '192.168.1.5:19472', 'https://evil.example']) {
      expect(parsePeerInviteDeepLink(withQuery(token, (p) => { p.delete('ep'); p.append('ep', endpoint) }), { now: NOW }), endpoint).toBeNull()
    }
  })

  it('classifies botark:// scheme URLs for open-url without claiming other schemes', () => {
    expect(isPeerInviteSchemeUrl('botark://evil')).toBe(true)
    expect(isPeerInviteSchemeUrl('BOTARK://peer-invite?v=1')).toBe(true)
    expect(isPeerInviteSchemeUrl(`botark://${'a'.repeat(5000)}`)).toBe(true)
    expect(isPeerInviteSchemeUrl('botarkx://peer-invite?v=1')).toBe(false)
    expect(isPeerInviteSchemeUrl('cuedev://oauth/desktop-callback')).toBe(false)
    expect(isPeerInviteSchemeUrl('https://botark.space')).toBe(false)
    expect(isPeerInviteSchemeUrl(undefined)).toBe(false)
  })
})

describe('findPeerInviteDeepLinkArg', () => {
  it('extracts a link from packaged cold-start and second-instance argv, skipping the executable', () => {
    const token = makeToken()
    expect(findPeerInviteDeepLinkArg(['/Applications/BotArk.app/Contents/MacOS/BotArk', token], { now: NOW, defaultApp: false })?.event.token).toBe(token)
    expect(findPeerInviteDeepLinkArg(['C:\\Program Files\\BotArk\\BotArk.exe', '--hidden', `"${token}"`], { now: NOW, defaultApp: false })?.event.token).toBe(token)
    expect(findPeerInviteDeepLinkArg(['C:\\BotArk\\BotArk.exe', '--user-data-dir=C:\\tmp\\p2', token], { now: NOW, defaultApp: false })?.event.token).toBe(token)
    // argv[0] is never treated as a link.
    expect(findPeerInviteDeepLinkArg([token], { now: NOW, defaultApp: false })).toBeNull()
  })

  it('extracts a link from dev-mode `electron .` argv while skipping the app entry', () => {
    const token = makeToken()
    expect(findPeerInviteDeepLinkArg(['/repo/node_modules/.bin/electron', '.', token], { now: NOW, defaultApp: true })?.event.token).toBe(token)
    expect(findPeerInviteDeepLinkArg(['electron', '/repo/out/main/index.js', '--inspect', token], { now: NOW, defaultApp: true })?.event.token).toBe(token)
    expect(findPeerInviteDeepLinkArg(['electron', token], { now: NOW, defaultApp: true })).toBeNull()
  })

  it('skips malformed botark:// args and ignores argv without a valid invite', () => {
    const token = makeToken()
    expect(findPeerInviteDeepLinkArg(['BotArk', 'botark://evil', 'botarkx://peer-invite?v=1', token], { now: NOW, defaultApp: false })?.event.token).toBe(token)
    expect(findPeerInviteDeepLinkArg(['BotArk', '--open-grok-login'], { now: NOW, defaultApp: false })).toBeNull()
    expect(findPeerInviteDeepLinkArg(['BotArk', 'botark://pair?v=1'], { now: NOW, defaultApp: false })).toBeNull()
    expect(findPeerInviteDeepLinkArg([], { now: NOW })).toBeNull()
    expect(findPeerInviteDeepLinkArg(undefined, { now: NOW })).toBeNull()
  })
})

describe('createPeerInviteDeepLinkRouter', () => {
  function harness(startReady = false) {
    const sent: PeerInviteLinkEvent[] = []
    const ignored: string[] = []
    let clock = NOW
    let canActivate = startReady
    let sendOk = true
    const activate = vi.fn()
    const router = createPeerInviteDeepLinkRouter({
      send: (invite) => {
        if (!sendOk) return false
        sent.push(invite)
        return true
      },
      onActivate: activate,
      canActivate: () => canActivate,
      now: () => clock,
      onIgnored: (reason) => ignored.push(reason)
    })
    return {
      router,
      sent,
      ignored,
      activate,
      setClock: (next: number) => { clock = next },
      setCanActivate: (next: boolean) => { canActivate = next },
      setSendOk: (next: boolean) => { sendOk = next }
    }
  }

  it('queues a macOS open-url that arrives before the window exists and delivers it once ready', () => {
    const h = harness(false)
    const token = makeToken()
    expect(h.router.handleUrl(token)).toBe(true)
    expect(h.router.hasPending()).toBe(true)
    expect(h.activate).not.toHaveBeenCalled()
    expect(h.sent).toEqual([])

    // Readiness before any window exists is ignored; the window alone is not enough either.
    h.router.markRendererReady()
    h.setCanActivate(true)
    h.router.markWindowReady()
    expect(h.sent).toEqual([])
    expect(h.router.hasPending()).toBe(true)

    h.router.markRendererReady()
    expect(h.sent).toEqual([expect.objectContaining({ token, peerId: KEYS.peerId })])
    expect(h.router.hasPending()).toBe(false)

    // React StrictMode remount / repeated ready signals must not re-open.
    h.router.markRendererReady()
    h.router.markWindowReady()
    expect(h.sent).toHaveLength(1)
  })

  it('focuses the window and opens the review UI immediately for a second-instance link', () => {
    const h = harness(true)
    h.router.markWindowReady()
    h.router.markRendererReady()
    const token = makeToken()
    expect(h.router.handleArgv(['C:\\BotArk\\BotArk.exe', token], { defaultApp: false })).toBe(true)
    expect(h.activate).toHaveBeenCalledTimes(1)
    expect(h.sent).toEqual([expect.objectContaining({ token })])
  })

  it('does not double-open a duplicate invite, including a reordered query with the same nonce', () => {
    const h = harness(true)
    h.router.markWindowReady()
    h.router.markRendererReady()
    const token = makeToken()
    const reordered = `botark://peer-invite?${[...queryOf(token).entries()].reverse().map(([k, v]) => `${k}=${v}`).join('&')}`
    expect(h.router.handleUrl(token)).toBe(true)
    expect(h.router.handleUrl(token)).toBe(false)
    expect(h.router.handleUrl(reordered)).toBe(false)
    expect(h.router.handleArgv(['BotArk', token], { defaultApp: false })).toBe(false)
    expect(h.sent).toHaveLength(1)
    expect(h.ignored).toEqual(['duplicate', 'duplicate', 'duplicate'])
    // Clicking the link again still brings BotArk forward.
    expect(h.activate).toHaveBeenCalledTimes(4)
  })

  it('replaces an undelivered invite with a newer one and delivers different invites separately', () => {
    const h = harness(false)
    const first = makeToken({ nonceByte: 1 })
    const second = makeToken({ keys: OTHER_KEYS, nonceByte: 2, label: 'Grace' })
    h.router.handleUrl(first)
    h.router.handleUrl(second)
    h.router.markWindowReady()
    h.router.markRendererReady()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ token: second, peerId: OTHER_KEYS.peerId, label: 'Grace' })

    const third = makeToken({ nonceByte: 3 })
    expect(h.router.handleUrl(third)).toBe(true)
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]?.token).toBe(third)
  })

  it('drops a queued invite that expires before the renderer becomes ready', () => {
    const h = harness(false)
    const token = makeToken({ now: NOW, ttlMs: 5_000 })
    h.router.handleUrl(token)
    h.setClock(NOW + 5_000)
    h.router.markWindowReady()
    h.router.markRendererReady()
    expect(h.sent).toEqual([])
    expect(h.router.hasPending()).toBe(false)
    expect(h.ignored).toEqual(['invalid'])
  })

  it('retains the invite when the window vanishes mid-send or reloads, then delivers once', () => {
    const h = harness(true)
    h.router.markWindowReady()
    h.router.markRendererReady()
    h.setSendOk(false)
    const token = makeToken()
    h.router.handleUrl(token)
    expect(h.router.hasPending()).toBe(true)
    expect(h.sent).toEqual([])

    h.router.markWindowUnavailable()
    h.setSendOk(true)
    h.router.markRendererReady()
    expect(h.sent).toEqual([])

    h.router.markWindowReady()
    h.router.markRendererUnavailable()
    expect(h.sent).toEqual([])
    h.router.markRendererReady()
    expect(h.sent).toHaveLength(1)
  })

  it('ignores malformed and unknown botark:// links safely without activating or leaking input', () => {
    const h = harness(true)
    h.router.markWindowReady()
    h.router.markRendererReady()
    const secretNonce = queryOf(makeToken()).get('nonce')!
    for (const bad of ['botark://evil', `botark://peer-invite?v=1&nonce=${secretNonce}`, 'https://example.com', 'a'.repeat(10_000)]) {
      expect(h.router.handleUrl(bad)).toBe(false)
    }
    expect(h.sent).toEqual([])
    expect(h.activate).not.toHaveBeenCalled()
    expect(h.ignored).toEqual(['invalid', 'invalid', 'invalid', 'invalid'])
    expect(h.ignored.join(' ')).not.toContain(secretNonce)
  })

  it('bounds duplicate memory so a flood of distinct invites cannot grow it without limit', () => {
    const h = harness(true)
    h.router.markWindowReady()
    h.router.markRendererReady()
    const tokens = Array.from({ length: 40 }, (_, index) => makeToken({ nonceByte: index + 1 }))
    for (const token of tokens) h.router.handleUrl(token)
    expect(h.sent).toHaveLength(40)
    // Most recent invite is still suppressed; the oldest was evicted after 32 entries.
    expect(h.router.handleUrl(tokens[39]!)).toBe(false)
    expect(h.router.handleUrl(tokens[0]!)).toBe(true)
    expect(h.sent).toHaveLength(41)
  })
})

describe('registerPeerInviteProtocol', () => {
  type ExecFileCb = (err: Error | null, stdout: string, stderr: string) => void

  function fakeXdg(state: { query: string; fail?: boolean }) {
    return vi.fn((_file: string, args: readonly string[], _opts: unknown, cb: ExecFileCb) => {
      if (state.fail) {
        cb(new Error('xdg-mime: command not found'), '', 'not found')
        return
      }
      if (args[0] === 'query') cb(null, state.query ? `${state.query}\n` : '', '')
      else cb(null, '', '')
    }) as unknown as typeof import('node:child_process').execFile
  }

  it('never claims the OS handler in unpackaged/dev runs', async () => {
    const warn = vi.fn()
    const result = await registerPeerInviteProtocol({ platform: 'win32', isPackaged: false, warn })
    expect(result).toEqual({ status: 'skipped', reason: 'unpackaged' })
    expect(electronMock.setAsDefaultProtocolClient).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('registers botark on packaged macOS and Windows and skips when already default', async () => {
    for (const platform of ['darwin', 'win32'] as const) {
      electronMock.setAsDefaultProtocolClient.mockClear()
      expect(await registerPeerInviteProtocol({ platform, isPackaged: true, env: {} })).toEqual({ status: 'registered' })
      expect(electronMock.setAsDefaultProtocolClient).toHaveBeenCalledWith('botark')

      electronMock.setAsDefaultProtocolClient.mockClear()
      electronMock.isDefaultProtocolClient.mockReturnValueOnce(true)
      expect(await registerPeerInviteProtocol({ platform, isPackaged: true, env: {} })).toEqual({ status: 'already-registered' })
      expect(electronMock.setAsDefaultProtocolClient).not.toHaveBeenCalled()
    }
  })

  it('degrades gracefully when setAsDefaultProtocolClient returns false or throws', async () => {
    const warn = vi.fn()
    electronMock.setAsDefaultProtocolClient.mockReturnValueOnce(false)
    expect(await registerPeerInviteProtocol({ platform: 'win32', isPackaged: true, env: {}, warn })).toEqual({
      status: 'unavailable',
      reason: 'not-registered'
    })
    electronMock.setAsDefaultProtocolClient.mockImplementationOnce(() => {
      throw new Error('registry denied')
    })
    expect(await registerPeerInviteProtocol({ platform: 'darwin', isPackaged: true, env: {}, warn })).toEqual({
      status: 'unavailable',
      reason: 'registration-failed'
    })
    expect(warn).toHaveBeenCalledTimes(2)
    for (const [message] of warn.mock.calls) expect(message).not.toContain('botark://peer-invite?')
  })

  it('writes a user desktop entry for Linux AppImage pointing at $APPIMAGE and registers it via xdg-mime', async () => {
    const xdg = tempDir()
    const state = { query: '' }
    const execFile = fakeXdg(state)
    const env = { XDG_DATA_HOME: xdg, APPIMAGE: '/opt/My Apps/BotArk 100% $HOME `dev` "Pro" \\Edition.AppImage' }

    expect(await registerPeerInviteProtocol({ platform: 'linux', isPackaged: true, env, homeDir: xdg, execFile })).toEqual({
      status: 'registered'
    })
    const desktopPath = posixJoin(xdg, 'applications', 'botark-peer-invite.desktop')
    expect(existsSync(desktopPath)).toBe(true)
    const raw = readFileSync(desktopPath, 'utf8')
    expect(raw).toContain('MimeType=x-scheme-handler/botark;\n')
    expect(raw).toContain('NoDisplay=true\n')
    expect(raw).toContain(
      'Exec="/opt/My Apps/BotArk 100%% \\\\$HOME \\\\`dev\\\\` \\\\"Pro\\\\" \\\\\\\\Edition.AppImage" %u\n'
    )
    expect(raw).not.toContain('/tmp/.mount_')
    expect(execFile).toHaveBeenCalledWith(
      'xdg-mime',
      ['default', 'botark-peer-invite.desktop', 'x-scheme-handler/botark'],
      expect.objectContaining({ timeout: expect.any(Number) }),
      expect.any(Function)
    )
    expect(electronMock.setAsDefaultProtocolClient).not.toHaveBeenCalled()

    // Unchanged entry that is already the default is a no-op.
    ;(execFile as unknown as ReturnType<typeof vi.fn>).mockClear()
    state.query = 'botark-peer-invite.desktop'
    expect(await registerPeerInviteProtocol({ platform: 'linux', isPackaged: true, env, homeDir: xdg, execFile })).toEqual({
      status: 'already-registered'
    })
    expect((execFile as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([, args]) => args[0] === 'default')).toHaveLength(0)

    // Moving the AppImage rewrites the entry and re-registers.
    env.APPIMAGE = '/opt/BotArk-v2.AppImage'
    expect(await registerPeerInviteProtocol({ platform: 'linux', isPackaged: true, env, homeDir: xdg, execFile })).toEqual({
      status: 'registered'
    })
    expect(readFileSync(desktopPath, 'utf8')).toContain('Exec="/opt/BotArk-v2.AppImage" %u\n')
  })

  it('keeps Linux .deb installs on Electron setAsDefaultProtocolClient (botark.desktop)', async () => {
    const xdg = tempDir()
    const execFile = fakeXdg({ query: '' })
    expect(await registerPeerInviteProtocol({
      platform: 'linux',
      isPackaged: true,
      env: { XDG_DATA_HOME: xdg },
      homeDir: xdg,
      execFile
    })).toEqual({ status: 'registered' })
    expect(electronMock.setAsDefaultProtocolClient).toHaveBeenCalledWith('botark')
    expect(execFile).not.toHaveBeenCalled()
    expect(existsSync(posixJoin(xdg, 'applications', 'botark-peer-invite.desktop'))).toBe(false)
  })

  it('degrades gracefully when xdg-mime fails on Linux AppImage', async () => {
    const xdg = tempDir()
    const warn = vi.fn()
    const result = await registerPeerInviteProtocol({
      platform: 'linux',
      isPackaged: true,
      env: { XDG_DATA_HOME: xdg, APPIMAGE: '/opt/BotArk.AppImage' },
      homeDir: xdg,
      execFile: fakeXdg({ query: '', fail: true }),
      warn
    })
    expect(result).toEqual({ status: 'unavailable', reason: 'registration-failed' })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('escapes Desktop Entry Exec arguments and rejects newline injection', () => {
    expect(quoteDesktopExecArg('/plain/path')).toBe('"/plain/path"')
    expect(quoteDesktopExecArg('/a b/"q"/$v/`t`/\\x/100%')).toBe('"/a b/\\\\"q\\\\"/\\\\$v/\\\\`t\\\\`/\\\\\\\\x/100%%"')
    expect(() => quoteDesktopExecArg('/bad\nMimeType=x-scheme-handler/evil;')).toThrow(/newline/i)
    expect(() => buildPeerInviteLinuxDesktopEntry([])).toThrow(/required/i)
  })
})

describe('registerPeerInviteDeepLinkIpc', () => {
  it('accepts only the primary window main frame and disposes cleanly', () => {
    const mainFrame = {}
    const webContents = { mainFrame, isDestroyed: () => false }
    const win = { isDestroyed: () => false, webContents }
    const onRendererReady = vi.fn()
    const dispose = registerPeerInviteDeepLinkIpc({ getWindow: () => win, onRendererReady })
    const listeners = electronMock.listeners.get(PEER_SYNC_CHANNELS.inviteLinkReady)!
    expect(listeners.size).toBe(1)
    const fire = (event: unknown) => {
      for (const listener of listeners) listener(event)
    }

    fire({ sender: {}, senderFrame: mainFrame })
    fire({ sender: webContents, senderFrame: {} })
    fire({ sender: webContents, senderFrame: undefined })
    fire({ sender: webContents })
    fire(null)
    expect(onRendererReady).not.toHaveBeenCalled()

    fire({ sender: webContents, senderFrame: mainFrame })
    expect(onRendererReady).toHaveBeenCalledTimes(1)

    dispose()
    expect(listeners.size).toBe(0)
  })
})

describe('electron-builder protocol registration', () => {
  it('declares botark alongside the existing cuedev and today-connector schemes', () => {
    const require = createRequire(import.meta.url)
    const config = require('../../../electron-builder.config.cjs') as {
      protocols: Array<{ name: string; schemes: string[] }>
    }
    const schemes = config.protocols.flatMap((entry) => entry.schemes)
    expect(schemes).toContain('cuedev')
    expect(schemes).toContain('today-connector')
    expect(schemes).toContain('botark')
    expect(config.protocols.find((entry) => entry.schemes.includes('botark'))?.name).toBe('BotArk')
    expect(new Set(schemes).size).toBe(schemes.length)
  })
})

describe('random invite sanity', () => {
  it('accepts freshly generated invites with random nonces', () => {
    const nonce = new Uint8Array(randomBytes(32))
    const { token } = createInvite({
      staticPublicKey: KEYS.staticPublicKey,
      signingPublicKey: KEYS.signingPublicKey,
      nonce,
      endpoints: ['100.64.1.8:38471', 'printer.local:38471'],
      now: NOW
    })
    const parsed = parsePeerInviteDeepLink(token, { now: NOW + 1 })
    expect(parsed?.inviteId).toBe(inviteIdFromNonce(nonce))
  })
})
