import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DispatchAgentTarget } from '@shared/dispatchMcp'
import { generateDispatchToken, hashDispatchToken } from './dispatchServer'

const mocks = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userDataDir }
}))

import { isValidDispatchSessionId, loadDispatchMcpConfig, sanitizeDispatchTargets, saveDispatchMcpConfig } from './dispatchStore'

describe('dispatchStore', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'botark-dispatch-store-'))
    mocks.userDataDir = dir
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('defaults to an empty allowlist, local-only tunnel mode, and safe category policies (send=ask, manage/file/credentials/payment=deny)', () => {
    const cfg = loadDispatchMcpConfig()
    expect(cfg.allowedTargets).toEqual([])
    expect(cfg.tokens).toEqual([])
    expect(cfg.tunnelMode).toBe('off')
    expect(cfg.publicTunnelOptIn).toBe(false)
    expect(cfg.legacyQuickTunnelNotice).toBe(false)
    expect(cfg.categoryPolicies).toEqual({
      read: 'allow',
      send: 'ask',
      manage: 'deny',
      tools: 'ask',
      file: 'deny',
      credentials: 'deny',
      payment: 'deny'
    })
  })

  it('migrates legacy single-token config and confirmEachTask into a default token entry and category policy', async () => {
    const { writeFile } = await import('node:fs/promises')
    const legacyHash = hashDispatchToken('legacy-single-token-123456')
    await writeFile(
      join(dir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        tokenSha256: legacyHash,
        tokenCreatedAtMs: 999,
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
        confirmEachTask: false
      }),
      'utf8'
    )
    const cfg = loadDispatchMcpConfig()
    expect(cfg.categoryPolicies.send).toBe('allow')
    expect(cfg.tokens).toEqual([
      {
        id: 'default',
        label: 'Default',
        kind: 'default',
        tokenSha256: legacyHash,
        createdAtMs: 999,
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
      }
    ])
  })

  it('persists multiple named scoped tokens as SHA-256 hashes only and preserves revocation state', async () => {
    const rawToken = generateDispatchToken()
    saveDispatchMcpConfig({
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
      categoryPolicies: {
        read: 'allow',
        send: 'ask',
        manage: 'deny',
        tools: 'ask',
        file: 'deny',
        credentials: 'allow',
        payment: 'ask'
      },
      tokens: [
        {
          id: 'tok_named_1',
          label: 'Claude Desktop',
          kind: 'named',
          tokenSha256: hashDispatchToken(rawToken),
          createdAtMs: 1000,
          allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
          revokedAtMs: 2000
        }
      ]
    })
    const raw = await readFile(join(dir, 'botark-dispatch-mcp.json'), 'utf8')
    expect(raw).not.toContain(rawToken)
    const loaded = loadDispatchMcpConfig()
    expect(loaded.tokens).toHaveLength(1)
    expect(loaded.tokens[0]).toMatchObject({
      id: 'tok_named_1',
      label: 'Claude Desktop',
      revokedAtMs: 2000,
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
    })
    // Hard-denied categories are always forced back to deny on load.
    expect(loaded.categoryPolicies.credentials).toBe('deny')
    expect(loaded.categoryPolicies.payment).toBe('deny')
  })

  it('persists only the token hash, allowlist, and category policies with 0600 permissions', async () => {
    const { stat } = await import('node:fs/promises')
    const token = generateDispatchToken()
    saveDispatchMcpConfig({
      tokenSha256: hashDispatchToken(token),
      tokenCreatedAtMs: 12345,
      allowedTargets: [
        { accountId: ' acc-1 ', agentId: ' agent-1 ' },
        { accountId: 'acc-1', agentId: 'agent-1' }
      ],
      confirmEachTask: true
    })

    const filePath = join(dir, 'botark-dispatch-mcp.json')
    const raw = await readFile(filePath, 'utf8')
    expect(raw).not.toContain(token)
    if (process.platform !== 'win32') expect((await stat(filePath)).mode & 0o777).toBe(0o600)
    const parsed = JSON.parse(raw)
    expect(parsed).toEqual({
      tokens: [
        {
          id: 'default',
          label: 'Default',
          kind: 'default',
          tokenSha256: hashDispatchToken(token),
          createdAtMs: 12345,
          allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
        }
      ],
      allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }],
      categoryPolicies: {
        read: 'allow',
        send: 'ask',
        manage: 'deny',
        tools: 'ask',
        file: 'deny',
        credentials: 'deny',
        payment: 'deny'
      },
      tunnelMode: 'off',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: false,
      namedTunnel: { publicUrl: '', persistent: true },
      cloudflareAccess: { enabled: false, teamDomain: '', audience: '' },
      tailscale: { serveHttps: false, httpsPort: 443 }
    })
    expect(loadDispatchMcpConfig()).toEqual(parsed)
  })

  it('migrates a legacy implicit quick-tunnel config to local-only with a notice while preserving explicit opt-in, named, and tailscale modes', async () => {
    const { writeFile } = await import('node:fs/promises')
    const storeFile = join(dir, 'botark-dispatch-mcp.json')

    // 1. Legacy config written when `quick` was the implicit default (no publicTunnelOptIn field).
    await writeFile(
      storeFile,
      JSON.stringify({
        tunnelMode: 'quick',
        allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
      }),
      'utf8'
    )
    const migrated = loadDispatchMcpConfig()
    expect(migrated.tunnelMode).toBe('off')
    expect(migrated.publicTunnelOptIn).toBe(false)
    expect(migrated.legacyQuickTunnelNotice).toBe(true)

    // Unrelated saves preserve the notice until tunnel mode is explicitly chosen.
    saveDispatchMcpConfig({ ...migrated, allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-2' }] })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'off',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: true
    })

    // 2. Explicit opt-in persists quick mode without any migration notice.
    saveDispatchMcpConfig({ tunnelMode: 'quick', publicTunnelOptIn: true, legacyQuickTunnelNotice: false })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'quick',
      publicTunnelOptIn: true,
      legacyQuickTunnelNotice: false
    })

    // 3. Hand-edited `quick` with `publicTunnelOptIn: false` still fails closed to local-only.
    await writeFile(storeFile, JSON.stringify({ tunnelMode: 'quick', publicTunnelOptIn: false }), 'utf8')
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'off',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: true
    })

    // 4. Explicit named and tailscale modes from older versions are preserved without a notice.
    await writeFile(
      storeFile,
      JSON.stringify({ tunnelMode: 'named', namedTunnel: { publicUrl: 'https://mcp.example.com', persistent: true } }),
      'utf8'
    )
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'named',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: false,
      namedTunnel: { publicUrl: 'https://mcp.example.com', persistent: true }
    })

    await writeFile(storeFile, JSON.stringify({ tunnelMode: 'tailscale' }), 'utf8')
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'tailscale',
      publicTunnelOptIn: false,
      legacyQuickTunnelNotice: false
    })
  })

  it('persists tailscale tunnel mode and sanitizes invalid tailscale serve options', () => {
    saveDispatchMcpConfig({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 8443 }
    })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 8443 }
    })

    saveDispatchMcpConfig({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 99_999 }
    })
    expect(loadDispatchMcpConfig()).toMatchObject({
      tunnelMode: 'tailscale',
      tailscale: { serveHttps: true, httpsPort: 443 }
    })
  })

  it('drops malformed allowlist entries', () => {
    expect(
      sanitizeDispatchTargets([
        null,
        { accountId: '', agentId: 'a' },
        { accountId: 'acc', agentId: 12 },
        { accountId: 'acc:bad', agentId: 'a' },
        { accountId: 'acc', agentId: 'ok' }
      ])
    ).toEqual([{ accountId: 'acc', agentId: 'ok' }])
  })

  it('migrates a legacy Grok-only allowlist and token scopes unchanged without widening access (#376)', async () => {
    const { writeFile } = await import('node:fs/promises')
    const namedHash = hashDispatchToken('named-token-legacy-123456')
    await writeFile(
      join(dir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        allowedTargets: [
          { accountId: 'acc-1', agentId: 'agent-1' },
          { accountId: 'acc-2', agentId: 'agent-2' }
        ],
        tokens: [
          {
            id: 'tok_legacy',
            label: 'Legacy scoped',
            kind: 'named',
            tokenSha256: namedHash,
            createdAtMs: 1000,
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
          }
        ]
      }),
      'utf8'
    )
    const cfg = loadDispatchMcpConfig()
    expect(cfg.allowedTargets).toEqual([
      { accountId: 'acc-1', agentId: 'agent-1' },
      { accountId: 'acc-2', agentId: 'agent-2' }
    ])
    expect(cfg.tokens[0]!.allowedTargets).toEqual([{ accountId: 'acc-1', agentId: 'agent-1' }])
    // No room or non-Grok bot target is synthesized from legacy Grok entries.
    expect(cfg.allowedTargets.every((t) => !('kind' in t) && !('platformId' in t))).toBe(true)
  })

  it('accepts typed room, stateless API bot, and Meta Muse targets while failing closed on excluded or malformed entries (#376)', () => {
    expect(
      sanitizeDispatchTargets([
        // Legacy Grok and explicit Grok both normalize to the legacy persisted shape.
        { accountId: 'acc-grok', agentId: 'agent-1' },
        { kind: 'bot', platformId: 'grok', accountId: 'acc-grok', agentId: 'agent-1' },
        // Stateless API bots (gemini / qwen / doubao).
        { kind: 'bot', platformId: 'gemini', accountId: 'gem_1' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'bot', platformId: 'doubao', accountId: 'db_1' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        // Meta Muse (opt-in, fresh isolated session per task).
        { kind: 'bot', platformId: 'meta-muse', accountId: 'm_1' },
        // Local collaboration room.
        { kind: 'room', roomId: 'room_abc' },
        // Excluded / non-delegatable platforms fail closed.
        { kind: 'bot', platformId: 'fo', accountId: 'fo_1' },
        { kind: 'bot', platformId: 'hermes', accountId: 'h_1' },
        { kind: 'bot', platformId: 'gemini-web', accountId: 'gw_1' },
        { platformId: 'fo', accountId: 'fo_2', agentId: 'x' },
        // Unknown kind fails closed.
        { kind: 'channel', roomId: 'room_xyz' },
        // An unexpected agentId on an account-scoped platform drops the entry rather than widening scope.
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_2', agentId: 'qwen-max' },
        { kind: 'bot', platformId: 'meta-muse', accountId: 'm_2', agentId: 'sess_existing' },
        // Prototype-pollution, traversal, separator, control-char, and lone-surrogate ids are rejected.
        { kind: 'room', roomId: '__proto__' },
        { kind: 'room', roomId: 'constructor' },
        { kind: 'room', roomId: '..' },
        { kind: 'room', roomId: '../etc/passwd' },
        { kind: 'room', roomId: 'room\\escape' },
        { kind: 'room', roomId: 'room:colon' },
        { kind: 'room', roomId: 'room\nnewline' },
        { kind: 'room', roomId: 'room\ud800lone' },
        { kind: 'bot', platformId: 'gemini', accountId: '__proto__' },
        { kind: 'bot', platformId: 'meta-muse', accountId: 'm:colon' },
        { accountId: 'acc', agentId: 'prototype' },
        { accountId: '../acc', agentId: 'a' }
      ])
    ).toEqual([
      { accountId: 'acc-grok', agentId: 'agent-1' },
      { kind: 'bot', platformId: 'gemini', accountId: 'gem_1' },
      { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
      { kind: 'bot', platformId: 'doubao', accountId: 'db_1' },
      { kind: 'bot', platformId: 'meta-muse', accountId: 'm_1' },
      { kind: 'room', roomId: 'room_abc' }
    ])
  })

  it('never grants Meta Muse access to an existing persisted config that has no Muse targets (#376)', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(
      join(dir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        allowedTargets: [
          { accountId: 'acc-1', agentId: 'agent-1' },
          { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
          { kind: 'room', roomId: 'room_1' }
        ],
        tokens: [
          {
            id: 'tok_existing',
            label: 'Existing scoped',
            kind: 'named',
            tokenSha256: hashDispatchToken('existing-token-123456'),
            createdAtMs: 1000,
            allowedTargets: [{ accountId: 'acc-1', agentId: 'agent-1' }]
          }
        ]
      }),
      'utf8'
    )
    const cfg = loadDispatchMcpConfig()
    expect(cfg.allowedTargets).toEqual([
      { accountId: 'acc-1', agentId: 'agent-1' },
      { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
      { kind: 'room', roomId: 'room_1' }
    ])
    expect(cfg.tokens[0]!.allowedTargets).toEqual([{ accountId: 'acc-1', agentId: 'agent-1' }])
    const hasMuse = (targets: readonly DispatchAgentTarget[]): boolean =>
      targets.some((t) => 'platformId' in t && t.platformId === 'meta-muse')
    expect(hasMuse(cfg.allowedTargets)).toBe(false)
    expect(cfg.tokens.every((t) => !hasMuse(t.allowedTargets))).toBe(true)
  })

  it('round-trips mixed bot and room allowlists through disk (#376)', () => {
    saveDispatchMcpConfig({
      allowedTargets: [
        { accountId: 'acc-1', agentId: 'agent-1' },
        { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
        { kind: 'room', roomId: 'room_1' }
      ]
    })
    expect(loadDispatchMcpConfig().allowedTargets).toEqual([
      { accountId: 'acc-1', agentId: 'agent-1' },
      { kind: 'bot', platformId: 'qwen', accountId: 'qwen_1' },
      { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
      { kind: 'room', roomId: 'room_1' }
    ])
  })

  it('loads a legacy config with fresh Meta Muse targets as zero continuable-session targets (#376)', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(
      join(dir, 'botark-dispatch-mcp.json'),
      JSON.stringify({
        allowedTargets: [
          { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
          { accountId: 'acc-1', agentId: 'agent-1' }
        ],
        tokens: [
          {
            id: 'tok_muse',
            label: 'Muse scoped',
            kind: 'named',
            tokenSha256: hashDispatchToken('muse-scoped-token-123456'),
            createdAtMs: 1000,
            allowedTargets: [{ kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' }]
          }
        ]
      }),
      'utf8'
    )
    const cfg = loadDispatchMcpConfig()
    expect(cfg.allowedTargets).toEqual([
      { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
      { accountId: 'acc-1', agentId: 'agent-1' }
    ])
    expect(cfg.tokens[0]!.allowedTargets).toEqual([{ kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' }])
    expect(cfg.allowedTargets.some((t) => t.kind === 'session')).toBe(false)
    expect(cfg.tokens.every((t) => t.allowedTargets.every((x) => x.kind !== 'session'))).toBe(true)
  })

  it('validates continuable Meta Muse session targets strictly and round-trips valid entries (#376)', () => {
    expect(isValidDispatchSessionId('sess_ok-1')).toBe(true)
    for (const bad of [
      '',
      '   ',
      '*',
      ' * ',
      'all',
      'ALL',
      '..',
      'a..b',
      '../x',
      'a/b',
      'a\\b',
      'a:b',
      '__proto__',
      'constructor',
      'prototype',
      'a\nb',
      'a\u0000b',
      'a\ud800b',
      'x'.repeat(257),
      42,
      null
    ]) {
      expect(isValidDispatchSessionId(bad), `expected ${String(bad)} to be rejected`).toBe(false)
    }

    expect(
      sanitizeDispatchTargets([
        { kind: 'session', platformId: 'meta-muse', accountId: ' muse_1 ', sessionId: ' sess_a ' },
        // Duplicate canonical id is deduplicated.
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_a' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_b' },
        // A fresh bot target for the same account is a distinct target, never merged or widened.
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
        // Wildcard-shaped ids are rejected (NIT 4: no wildcard contract is explicit).
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: '*' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'all' },
        // Wrong platform / missing platform / unexpected agentId / malformed ids all fail closed.
        { kind: 'session', platformId: 'grok', accountId: 'muse_1', sessionId: 'sess_c' },
        { kind: 'session', platformId: 'qwen', accountId: 'qwen_1', sessionId: 'sess_c' },
        { kind: 'session', accountId: 'muse_1', sessionId: 'sess_c' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_c', agentId: 'x' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: '' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: '../escape' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'a/b' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: '__proto__' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'a\u0001b' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'x'.repeat(300) },
        { kind: 'session', platformId: 'meta-muse', accountId: '__proto__', sessionId: 'sess_c' }
      ])
    ).toEqual([
      { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_a' },
      { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_b' },
      { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' }
    ])

    saveDispatchMcpConfig({
      allowedTargets: [
        { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
        { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_a' }
      ]
    })
    expect(loadDispatchMcpConfig().allowedTargets).toEqual([
      { kind: 'bot', platformId: 'meta-muse', accountId: 'muse_1' },
      { kind: 'session', platformId: 'meta-muse', accountId: 'muse_1', sessionId: 'sess_a' }
    ])
  })
})
