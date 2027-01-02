import { describe, expect, it, vi } from 'vitest'
import {
  emptyDsBotSecretsView,
  mapDsBotSecretsState,
  mapDsBotSecretWriteError,
  redactDsBotSecretText,
  sanitizeDsBotSecretMetadata,
  toWellFormedSafe,
  validateDsBotSecretReference,
  validateDsBotSecretValue
} from './dsBotSecrets'

const CANARY = 'SuperSecretCanaryValue!987'

describe('dsBotSecrets protocol mapping & security boundaries', () => {
  it('projects secretRequests and secrets metadata while stripping any value fields', () => {
    const now = 1_800_000_000_000
    const view = mapDsBotSecretsState(
      'acc-1',
      {
        bots: [
          { id: 'chief', name: 'Chief' },
          { id: 'helper', name: 'Helper' },
          { id: 'hidden-bot', name: 'Hidden', hidden: true }
        ],
        rooms: [{ id: 'room-1', name: 'Ops Room' }],
        prefs: { secretShellMode: 'file' },
        secretStore: { mode: 'encrypted', locked: true, reason: 'missing-passphrase', passphrase: CANARY },
        readOnly: 'Another window holds the lock',
        secrets: [
          {
            name: 'GITHUB_TOKEN',
            purpose: 'Push to repo',
            scope: 'all',
            value: CANARY,
            requestedBy: 'chief',
            createdAt: 100,
            updatedAt: 200,
            lastUsedAt: 300
          },
          {
            name: 'OP_KEY',
            purpose: '1Password key',
            scope: ['chief'],
            kind: 'external',
            providerId: 'onepassword',
            reference: 'op://vault/item/field',
            externalStatus: 'ready',
            value: CANARY
          },
          { name: '', value: CANARY },
          null
        ],
        secretRequests: {
          chief: [
            {
              id: 'req-1',
              callId: 'call-1',
              rootCallId: 'root-1',
              sessionId: 'sess-1',
              name: 'NAS_PASSWORD',
              purpose: 'Unlock NAS share',
              kind: 'fill',
              delivery: 'vault',
              status: 'pending',
              askedAt: now - 1_000,
              value: CANARY
            },
            {
              id: 'req-2',
              callId: 'call-2',
              sessionId: 'sess-1',
              name: 'GITHUB_TOKEN',
              purpose: 'Use saved key',
              kind: 'allow',
              status: 'allowed',
              scope: ['chief'],
              askedAt: now - 5_000,
              settledAt: now - 4_000
            },
            {
              id: 'req-3',
              sessionId: 'sess-room',
              roomId: 'room-1',
              name: 'PRIVATE_KEY',
              kind: 'fill',
              delivery: 'ref',
              status: 'canceled',
              askedAt: now - 8_000,
              settledAt: now - 7_000
            }
          ],
          helper: [
            {
              id: 'req-4',
              sessionId: 'sess-h',
              name: 'SSH_KEY',
              kind: 'fill',
              delivery: 'file',
              status: 'saved',
              askedAt: now - 9_000,
              settledAt: now - 8_500
            }
          ],
          'hidden-bot': [{ id: 'req-hidden', name: 'HIDDEN', kind: 'fill', status: 'pending' }]
        }
      },
      now
    )

    expect(view.accountId).toBe('acc-1')
    expect(view.supported).toBe(true)
    expect(view.readOnly).toBe(true)
    expect(view.locked).toBe(true)
    expect(view.lockReason).toBe('missing-passphrase')
    expect(view.secretShellMode).toBe('file')
    expect(view.requests).toHaveLength(4)
    expect(view.requests.map((r) => r.id)).toEqual(['req-1', 'req-2', 'req-3', 'req-4'])
    expect(view.requests[0]).toMatchObject({
      id: 'req-1',
      accountId: 'acc-1',
      botId: 'chief',
      agentId: 'bot:chief',
      botName: 'Chief',
      callId: 'call-1',
      name: 'NAS_PASSWORD',
      purpose: 'Unlock NAS share',
      kind: 'fill',
      delivery: 'vault',
      status: 'pending'
    })
    expect(view.requests[2]).toMatchObject({
      id: 'req-3',
      roomId: 'room-1',
      roomName: 'Ops Room',
      delivery: 'ref',
      status: 'canceled'
    })
    expect(view.secrets).toHaveLength(2)
    expect(view.secrets[0]).toEqual({
      name: 'GITHUB_TOKEN',
      purpose: 'Push to repo',
      scope: 'all',
      createdAt: 100,
      updatedAt: 200,
      lastUsedAt: 300
    })
    expect(JSON.stringify(view)).not.toContain(CANARY)
    expect('value' in (view.secrets[0] as object)).toBe(false)
    expect('value' in (view.requests[0] as object)).toBe(false)
  })

  it('marks pending requests past expiresAt as expired', () => {
    const now = 1_800_000_000_000
    const view = mapDsBotSecretsState(
      'acc-1',
      {
        bots: [{ id: 'chief', name: 'Chief' }],
        secretRequests: {
          chief: [
            { id: 'r-exp', name: 'API_KEY', kind: 'fill', status: 'pending', askedAt: now - 100, expiresAt: now - 1 },
            { id: 'r-live', name: 'API_KEY_2', kind: 'fill', status: 'pending', askedAt: now - 100, expiresAt: now + 5_000 }
          ]
        }
      },
      now
    )
    expect(view.requests.find((r) => r.id === 'r-exp')?.status).toBe('expired')
    expect(view.requests.find((r) => r.id === 'r-live')?.status).toBe('pending')
  })

  it('sanitizeDsBotSecretMetadata drops values and non-whitelisted keys', () => {
    const meta = sanitizeDsBotSecretMetadata({
      name: 'TOKEN',
      purpose: 'test',
      scope: ['b1', 123, 'b2'],
      value: CANARY,
      extraSecret: CANARY
    })
    expect(meta).toEqual({ name: 'TOKEN', purpose: 'test', scope: ['b1', 'b2'] })
    expect(JSON.stringify(meta)).not.toContain(CANARY)
    expect(sanitizeDsBotSecretMetadata(null)).toBeNull()
  })

  it('validates direct secret values with upstream length and null-byte rules', () => {
    expect(validateDsBotSecretValue('abcd').ok).toBe(true)
    expect(validateDsBotSecretValue('  abcd  ').ok).toBe(true)
    expect(validateDsBotSecretValue('abc').ok).toBe(false)
    expect(validateDsBotSecretValue('    ').ok).toBe(false)
    expect(validateDsBotSecretValue('').ok).toBe(false)
    expect(validateDsBotSecretValue(undefined).ok).toBe(false)
    expect(validateDsBotSecretValue('abcd\0efgh').ok).toBe(false)
    expect(validateDsBotSecretValue('x'.repeat(16_385)).ok).toBe(false)
    expect(validateDsBotSecretValue('x'.repeat(16_384)).ok).toBe(true)
  })

  it('validates 1Password op:// references', () => {
    expect(validateDsBotSecretReference('op://vault/item/field')).toEqual({
      ok: true,
      reference: 'op://vault/item/field'
    })
    expect(validateDsBotSecretReference('op://vault/item/field/sub').ok).toBe(true)
    expect(validateDsBotSecretReference('op://vault/../field').ok).toBe(false)
    expect(validateDsBotSecretReference('https://example.com').ok).toBe(false)
    expect(validateDsBotSecretReference('not-a-ref').ok).toBe(false)
  })

  it('redacts raw, trimmed, newline, JSON, and URL-encoded forms of submitted secrets from errors', () => {
    const secret = '  p@ss word\nline2  '
    const variants = [
      secret,
      secret.trim(),
      'p@ss word\r\nline2',
      'p@ss%20word%0Aline2',
      JSON.stringify(secret.trim()).slice(1, -1)
    ]
    for (const v of variants) {
      const out = redactDsBotSecretText(`Upstream failed with "${v}"`, [secret])
      expect(out).toContain('[secret]')
      expect(out).not.toContain('p@ss')
      expect(out).not.toContain('line2')
    }
  })

  it('maps upstream secret errors to safe codes without reflecting submitted values', () => {
    expect(mapDsBotSecretWriteError(new Error(`Invalid value ${CANARY}`), [CANARY])).toEqual({
      ok: false,
      code: 'failed',
      message: 'Invalid value [secret]'
    })
    expect(mapDsBotSecretWriteError(new Error('This request was already answered'), [CANARY]).code).toBe('already_settled')
    expect(mapDsBotSecretWriteError(new Error('This request is gone'), [CANARY]).code).toBe('unknown_request')
    expect(mapDsBotSecretWriteError(new Error('The secrets store is locked.'), [CANARY]).code).toBe('locked')
    expect(mapDsBotSecretWriteError({ status: 401, message: `Auth ${CANARY}` }, [CANARY])).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'Auth [secret]'
    })
  })

  it('creates an empty unsupported view for MCP mode', () => {
    const empty = emptyDsBotSecretsView('acc-mcp')
    expect(empty).toMatchObject({ accountId: 'acc-mcp', supported: false, requests: [], secrets: [] })
  })

  it('redacts base64, base64url, double-JSON-escaped, space-folded, and partial secret reflections', () => {
    const secret = '  MultilineSecret!42\nSecondLineKey!88  '
    const trimmed = secret.trim()
    const lf = trimmed.replace(/\n/g, '\r\n')
    const b64 = Buffer.from(trimmed, 'utf8').toString('base64')
    const b64url = Buffer.from(trimmed, 'utf8').toString('base64url')
    const doubleJson = JSON.stringify(JSON.stringify(trimmed).slice(1, -1)).slice(1, -1)
    const folded = trimmed.replace(/\s*\n\s*/g, ' ')
    const partial = trimmed.slice(3, 24)

    for (const reflected of [b64, b64url, doubleJson, folded, partial, lf]) {
      const out = redactDsBotSecretText(`Host error: ${reflected}`, [secret])
      expect(out, `reflection ${reflected}`).toContain('[secret]')
      expect(out).not.toContain('MultilineSecret')
      expect(out).not.toContain('SecondLineKey')
    }
  })

  it('handles lone surrogates in submitted secrets without throwing URIError and redacts well-formed forms', () => {
    const lone = 'Key\uD800Secret!\uDFFF42'
    expect(() => redactDsBotSecretText(`Bad key ${toWellFormedSafe(lone)}`, [lone])).not.toThrow()
    const out = redactDsBotSecretText(`Bad key ${toWellFormedSafe(lone)}`, [lone])
    expect(out).toContain('[secret]')
    expect(out).not.toContain('Key')
  })

  it('returns a generic safe message for unrecognized secret-write host errors instead of reflecting arbitrary text', () => {
    const weird = mapDsBotSecretWriteError(new Error('Unexpected host dump: eyJhbGciOiJIUzI1NiJ9'), [CANARY])
    expect(weird.ok).toBe(false)
    expect(weird.message).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })

  it('redacts partial reflections of a 16,384-char secret in <50ms without O(N^2) substring materialization', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let bigSecret = ''
    let seed = 0x12345678
    for (let i = 0; i < 16_384; i += 1) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      bigSecret += alphabet[(seed >>> 0) % alphabet.length]
    }
    const slice = bigSecret.slice(8_000, 8_060)
    const hostError = `Upstream rejected key fragment "${slice}" and full ${bigSecret}`

    // Rolling-hash scan is O(|secret| + |text|): it never materializes O(|secret|^2)
    // substrings of the 16 KiB secret. Assert bounded work instead of a 50 ms budget.
    const charCodeAtSpy = vi.spyOn(String.prototype, 'charCodeAt')
    const sliceSpy = vi.spyOn(String.prototype, 'slice')
    let out: string
    let charCodeAtCalls: number
    let sliceCalls: number
    try {
      out = redactDsBotSecretText(hostError, [bigSecret])
      charCodeAtCalls = charCodeAtSpy.mock.calls.length
      sliceCalls = sliceSpy.mock.calls.length
    } finally {
      charCodeAtSpy.mockRestore()
      sliceSpy.mockRestore()
    }

    expect(charCodeAtCalls).toBeLessThanOrEqual(8 * (bigSecret.length + hostError.length))
    expect(sliceCalls).toBeLessThanOrEqual(64)
    expect(out).not.toContain(slice)
    expect(out).not.toContain(bigSecret.slice(0, 100))
    expect(out).toContain('[secret]')
  })
})
