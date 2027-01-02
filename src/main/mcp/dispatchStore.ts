import { join } from 'node:path'
import { app } from 'electron'
import {
  canonicalDispatchTargetId,
  DISPATCH_ROOM_ID_MAX_CHARS,
  DISPATCH_SESSION_ID_MAX_CHARS,
  DISPATCH_TARGET_ID_MAX_CHARS,
  isDispatchDelegatableBotPlatform,
  type DispatchAgentTarget,
  type DispatchCategoryPolicies,
  type DispatchTunnelMode
} from '@shared/dispatchMcp'
import { MINI_APP_MAX_APPS } from '@shared/miniApps'
import { toWellFormedText } from '@shared/transcriptExport'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { tryNormalizeCloudflareAccessTeamDomain } from './cloudflareAccess'
import { sanitizeDispatchCategoryPolicies } from './dispatchPolicy'

const STORE_FILE = 'botark-dispatch-mcp.json'
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const TEAM_DOMAIN_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i
const MINI_APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
export const DISPATCH_MAX_STORED_TOKENS = 50

export interface StoredDispatchToken {
  id: string
  label: string
  kind: 'default' | 'named'
  /** SHA-256 hex digest of the Bearer token. Plaintext tokens are never written to disk. */
  tokenSha256: string
  createdAtMs: number
  allowedTargets: DispatchAgentTarget[]
  /** Optional per-token mini-app allowlist. Omitted = all approved mini apps; `[]` = none. */
  allowedMiniApps?: string[]
  revokedAtMs?: number
  lastUsedAtMs?: number
}

export interface StoredDispatchNamedTunnelConfig {
  publicUrl: string
  persistent: boolean
}

export interface StoredDispatchCloudflareAccessConfig {
  enabled: boolean
  teamDomain: string
  audience: string
}

export interface StoredDispatchTailscaleConfig {
  serveHttps: boolean
  httpsPort: number
}

export interface StoredDispatchMcpConfig {
  allowedTargets: DispatchAgentTarget[]
  categoryPolicies: DispatchCategoryPolicies
  tokens: StoredDispatchToken[]
  tunnelMode: DispatchTunnelMode
  /** Explicit opt-in for public Cloudflare quick tunnels; never implied by enabling the connector. */
  publicTunnelOptIn: boolean
  /** Surfaced in Settings when a legacy config's implicit `quick` default was downgraded to local-only. */
  legacyQuickTunnelNotice: boolean
  namedTunnel: StoredDispatchNamedTunnelConfig
  cloudflareAccess: StoredDispatchCloudflareAccessConfig
  tailscale: StoredDispatchTailscaleConfig
}

/** Accepted when writing so legacy callers migrate cleanly onto the multi-token schema. */
export type DispatchMcpConfigInput = Partial<StoredDispatchMcpConfig> & {
  tokenSha256?: string
  tokenCreatedAtMs?: number
  confirmEachTask?: boolean
}

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

/** Keys that could collide with `Object.prototype` if ever used to index a plain object. */
const FORBIDDEN_ID_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

/**
 * Strict validator for a single target id component. Rejects empty/overlong values, control
 * characters, lone surrogates, `:` (canonical-id separator), path separators / traversal
 * segments, and prototype-pollution keys so ids can never traverse or alias across accounts.
 */
export function isValidDispatchTargetIdPart(raw: unknown, maxChars = DISPATCH_TARGET_ID_MAX_CHARS): raw is string {
  if (typeof raw !== 'string') return false
  const value = raw.trim()
  if (!value || value.length > maxChars) return false
  if (CONTROL_CHAR_RE.test(value)) return false
  if (toWellFormedText(value) !== value) return false
  if (value.includes(':') || value.includes('/') || value.includes('\\')) return false
  if (value === '.' || value === '..') return false
  if (FORBIDDEN_ID_KEYS.has(value.toLowerCase())) return false
  return true
}

/** Wildcard-shaped values are never valid conversation ids: every conversation is allowlisted individually. */
const FORBIDDEN_SESSION_IDS: ReadonlySet<string> = new Set(['*', 'all'])

/**
 * Strict validator for an allowlisted Meta Muse conversation id. Applies every target-id rule
 * (non-empty, bounded, no control chars / lone surrogates / `:` / `/` / `\` / prototype keys),
 * rejects any `..` traversal segment, and rejects wildcard-shaped ids (`*`, `all`) so the
 * "no wildcard" contract is explicit.
 */
export function isValidDispatchSessionId(raw: unknown): raw is string {
  if (!isValidDispatchTargetIdPart(raw, DISPATCH_SESSION_ID_MAX_CHARS)) return false
  const value = raw.trim()
  if (value.includes('..')) return false
  return !FORBIDDEN_SESSION_IDS.has(value.toLowerCase())
}

/**
 * Normalize untrusted or persisted allowlist entries into canonical targets (fail closed):
 * - Legacy Grok entries `{ accountId, agentId }` (or `{ kind: 'bot', platformId: 'grok', ... }`)
 *   are preserved as `{ accountId, agentId }` so existing configs round-trip unchanged.
 * - Stateless API bots persist `{ kind: 'bot', platformId, accountId }`; an unexpected `agentId`
 *   on those platforms drops the entry rather than silently widening scope to the whole account.
 * - Rooms persist `{ kind: 'room', roomId }`.
 * - Continuable Meta Muse conversations persist `{ kind: 'session', platformId: 'meta-muse', accountId, sessionId }`;
 *   they are never derived from `bot` targets or synthesized on upgrade.
 * - Unknown `kind` values and non-delegatable platforms (e.g. `fo`) are dropped.
 */
export function sanitizeDispatchTargets(raw: unknown): DispatchAgentTarget[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: DispatchAgentTarget[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const kind = rec['kind']
    let target: DispatchAgentTarget | undefined
    if (kind === 'room') {
      const roomId = typeof rec['roomId'] === 'string' ? rec['roomId'].trim() : ''
      if (!isValidDispatchTargetIdPart(roomId, DISPATCH_ROOM_ID_MAX_CHARS)) continue
      target = { kind: 'room', roomId }
    } else if (kind === 'session') {
      if (rec['platformId'] !== 'meta-muse') continue
      const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'].trim() : ''
      const sessionId = typeof rec['sessionId'] === 'string' ? rec['sessionId'].trim() : ''
      if (!isValidDispatchTargetIdPart(accountId) || !isValidDispatchSessionId(sessionId)) continue
      const agentId = rec['agentId']
      if (agentId !== undefined && (typeof agentId !== 'string' || agentId.trim() !== '')) continue
      target = { kind: 'session', platformId: 'meta-muse', accountId, sessionId }
    } else if (kind === undefined || kind === 'bot') {
      const rawPlatform = rec['platformId']
      const platform = rawPlatform === undefined ? 'grok' : rawPlatform
      if (!isDispatchDelegatableBotPlatform(platform)) continue
      const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'].trim() : ''
      if (!isValidDispatchTargetIdPart(accountId)) continue
      if (platform === 'grok') {
        const agentId = typeof rec['agentId'] === 'string' ? rec['agentId'].trim() : ''
        if (!isValidDispatchTargetIdPart(agentId)) continue
        target = { accountId, agentId }
      } else {
        const agentId = rec['agentId']
        if (agentId !== undefined && (typeof agentId !== 'string' || agentId.trim() !== '')) continue
        target = { kind: 'bot', platformId: platform, accountId }
      }
    } else {
      continue
    }
    const key = canonicalDispatchTargetId(target)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(target)
  }
  return out
}

export function sanitizeDispatchMiniAppIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim().toLowerCase()
    if (!MINI_APP_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MINI_APP_MAX_APPS) break
  }
  return out
}

function sanitizeTokenLabel(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80)
  return clean || fallback
}

function sanitizeStoredTokens(raw: unknown): StoredDispatchToken[] {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const seenHashes = new Set<string>()
  const out: StoredDispatchToken[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' ? rec['id'].trim().slice(0, 80) : ''
    const hash = typeof rec['tokenSha256'] === 'string' ? rec['tokenSha256'].trim().toLowerCase() : ''
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !SHA256_HEX_RE.test(hash)) continue
    if (seenIds.has(id) || seenHashes.has(hash)) continue
    seenIds.add(id)
    seenHashes.add(hash)
    const kind = rec['kind'] === 'default' || id === 'default' ? 'default' : 'named'
    const createdAtMs =
      typeof rec['createdAtMs'] === 'number' && Number.isFinite(rec['createdAtMs']) && rec['createdAtMs'] > 0
        ? rec['createdAtMs']
        : Date.now()
    const revokedAtMs =
      typeof rec['revokedAtMs'] === 'number' && Number.isFinite(rec['revokedAtMs']) && rec['revokedAtMs'] > 0
        ? rec['revokedAtMs']
        : undefined
    const lastUsedAtMs =
      typeof rec['lastUsedAtMs'] === 'number' && Number.isFinite(rec['lastUsedAtMs']) && rec['lastUsedAtMs'] > 0
        ? rec['lastUsedAtMs']
        : undefined
    const allowedMiniApps = sanitizeDispatchMiniAppIds(rec['allowedMiniApps'])
    out.push({
      id,
      label: sanitizeTokenLabel(rec['label'], kind === 'default' ? 'Default' : id),
      kind,
      tokenSha256: hash,
      createdAtMs,
      allowedTargets: sanitizeDispatchTargets(rec['allowedTargets']),
      ...(allowedMiniApps !== undefined ? { allowedMiniApps } : {}),
      ...(revokedAtMs !== undefined ? { revokedAtMs } : {}),
      ...(lastUsedAtMs !== undefined ? { lastUsedAtMs } : {})
    })
  }
  if (out.length <= DISPATCH_MAX_STORED_TOKENS) return out
  const active = out.filter((t) => t.revokedAtMs === undefined)
  const revoked = out.filter((t) => t.revokedAtMs !== undefined)
  const keepRevoked = Math.max(0, DISPATCH_MAX_STORED_TOKENS - active.length)
  return [...revoked.slice(-keepRevoked), ...active.slice(-DISPATCH_MAX_STORED_TOKENS)]
}

function isValidConfig(raw: unknown): boolean {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

function sanitizeTunnelMode(raw: unknown): DispatchTunnelMode {
  return raw === 'quick' || raw === 'named' || raw === 'tailscale' ? raw : 'off'
}

function sanitizeStoredPublicOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('https://') || raw.length > 300) return ''
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return ''
    const path = parsed.pathname.replace(/\/+$/, '')
    if (path && path !== '/mcp') return ''
    return parsed.origin
  } catch {
    return ''
  }
}

function sanitizeNamedTunnelConfig(raw: unknown): StoredDispatchNamedTunnelConfig {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    publicUrl: sanitizeStoredPublicOrigin(rec['publicUrl']),
    persistent: typeof rec['persistent'] === 'boolean' ? rec['persistent'] : true
  }
}

function sanitizeCloudflareAccessConfig(raw: unknown): StoredDispatchCloudflareAccessConfig {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const issuer = tryNormalizeCloudflareAccessTeamDomain(rec['teamDomain']) ?? ''
  const teamDomain = issuer.replace(/^https:\/\//, '')
  const rawAud = typeof rec['audience'] === 'string' ? rec['audience'].trim() : ''
  const audience = rawAud && rawAud.length <= 256 && !/[\u0000-\u001f\u007f]/.test(rawAud) ? rawAud : ''
  const valid = TEAM_DOMAIN_HOST_RE.test(teamDomain) && Boolean(audience)
  return {
    enabled: rec['enabled'] === true && valid,
    teamDomain,
    audience
  }
}

function sanitizeTailscaleConfig(raw: unknown): StoredDispatchTailscaleConfig {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const rawPort = rec['httpsPort']
  const httpsPort =
    typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65_535 ? rawPort : 443
  return {
    serveHttps: rec['serveHttps'] === true,
    httpsPort
  }
}

function normalizeConfig(raw: Record<string, unknown>): StoredDispatchMcpConfig {
  const allowedTargets = sanitizeDispatchTargets(raw['allowedTargets'])
  const legacyConfirm = typeof raw['confirmEachTask'] === 'boolean' ? raw['confirmEachTask'] : undefined
  const categoryPolicies = sanitizeDispatchCategoryPolicies(raw['categoryPolicies'], legacyConfirm)
  const tokens = sanitizeStoredTokens(raw['tokens'])

  const legacyHash = typeof raw['tokenSha256'] === 'string' ? raw['tokenSha256'].trim().toLowerCase() : ''
  if (SHA256_HEX_RE.test(legacyHash) && !tokens.some((t) => t.tokenSha256 === legacyHash)) {
    const createdAtMs =
      typeof raw['tokenCreatedAtMs'] === 'number' && Number.isFinite(raw['tokenCreatedAtMs']) && raw['tokenCreatedAtMs'] > 0
        ? raw['tokenCreatedAtMs']
        : Date.now()
    tokens.unshift({
      id: 'default',
      label: 'Default',
      kind: 'default',
      tokenSha256: legacyHash,
      createdAtMs,
      allowedTargets
    })
  }

  const rawTunnelMode = sanitizeTunnelMode(raw['tunnelMode'])
  // Older versions defaulted `tunnelMode` to `'quick'` and wrote it on every save, so a persisted
  // `'quick'` without `publicTunnelOptIn: true` is ambiguous. Fail closed to local-only (`'off'`)
  // and surface a one-line notice in Settings; explicit `named`/`tailscale` choices are preserved.
  const publicTunnelOptIn = rawTunnelMode === 'quick' && raw['publicTunnelOptIn'] === true
  const tunnelMode: DispatchTunnelMode =
    rawTunnelMode === 'quick' && !publicTunnelOptIn ? 'off' : rawTunnelMode
  const legacyQuickTunnelNotice =
    (rawTunnelMode === 'quick' && !publicTunnelOptIn) ||
    (tunnelMode === 'off' && raw['legacyQuickTunnelNotice'] === true)

  return {
    allowedTargets,
    categoryPolicies,
    tokens,
    tunnelMode,
    publicTunnelOptIn,
    legacyQuickTunnelNotice,
    namedTunnel: sanitizeNamedTunnelConfig(raw['namedTunnel']),
    cloudflareAccess: sanitizeCloudflareAccessConfig(raw['cloudflareAccess']),
    tailscale: sanitizeTailscaleConfig(raw['tailscale'])
  }
}

export function loadDispatchMcpConfig(): StoredDispatchMcpConfig {
  const raw = readJsonFile<Record<string, unknown>>(storePath(), {}, isValidConfig)
  return normalizeConfig(raw)
}

export function saveDispatchMcpConfig(config: DispatchMcpConfigInput): StoredDispatchMcpConfig {
  const normalized = normalizeConfig(config as Record<string, unknown>)
  writeJsonAtomic(storePath(), normalized, 0o600)
  return normalized
}
