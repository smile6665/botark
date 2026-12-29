/**
 * Managed Mihomo sidecar for per-account airport node selection.
 *
 * Isolation guarantees:
 * - Main process fetches & parses subscriptions directly; `config.yaml` never contains
 *   the subscription URL or any `proxy-providers` cache, and temp startup YAML is deleted
 *   immediately after Mihomo binds (and on stop / clear / error).
 * - Each `MUSE-<slot>` group has an explicit `proxies` list containing ONLY the exact
 *   bound node (`[nodeName]`) or `['REJECT']` when unbound / missing / filtered.
 *   Nodes can never silently fall back to another account's node or `COMPATIBLE`/`DIRECT`.
 * - Runtime node changes and subscription refreshes apply atomically in memory via
 *   `PUT /configs?force=true` (`payload`), verified against live `/proxies` state.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, Socket } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { app, safeStorage } from 'electron'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type {
  MihomoBindingView,
  MihomoConfigInput,
  MihomoNodeItem,
  MihomoStatusView,
  MuseProxyTestResult
} from '@shared/ipc'
import { createMutex } from '@shared/proxyPool'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import { probeProxyUrl, runWithConcurrency } from '../proxyHealthCheck'
import { closeProxyDispatchersForPort, proxyFetch } from '../proxyTransport'
import { isCanonicalManagedLoopback, isLoopbackHost } from '../proxyUrl'
import { rejectLinuxBasicTextBackend } from '../safeStorageGuard'
import {
  blockAccountPartition,
  listStoredAccountProxies,
  normalizeProxyConfig,
  ProxyConfigUnreadableError,
  setManagedProxyGuard,
  type ManagedMihomoMeta,
  type MuseProxyConfig
} from './accountProxy'

export const DEFAULT_MIHOMO_BASE_PORT = 18101
export const DEFAULT_MIN_MIHOMO_SLOTS = 4
export const MAX_MIHOMO_SLOTS = 64
export const DEFAULT_MIHOMO_PROVIDER_PROXY = 'DIRECT'
export const DEFAULT_MIHOMO_EXCLUDE_FILTER = '(?i)剩余流量|套餐到期|官网|距离下次重置'

const EXCLUDE_NAME_RE = /剩余流量|套餐到期|官网|距离下次重置/i
const VIRTUAL_IFACE_RE =
  /tun|tap|tailscale|wireguard|wintun|clash|karing|vethernet|virtual|vmware|vbox|hyper-v|docker|wsl|bluetooth|teredo|isatap|npcap/i
const ALLOWED_CORE_BASENAME_RE = /^mihomo(?:[-_.][a-z0-9]+)*(?:\.exe)?$/i
const ALLOWED_PROXY_TYPES = new Set([
  'ss',
  'ssr',
  'vmess',
  'vless',
  'trojan',
  'hysteria',
  'hysteria2',
  'tuic',
  'anytls',
  'wireguard',
  'snell',
  'ssh',
  'mieru',
  'sudoku',
  'http',
  'https',
  'socks5'
])

export interface MihomoProxyEntry {
  name: string
  type: string
  [key: string]: unknown
}

interface StoredBinding {
  slot: number
  nodeName?: string
}

interface StoredMihomoSettings {
  enabled: boolean
  corePath?: string
  subscriptionEnc?: string
  /** True when subscription changed while stopped and cached nodes must be re-fetched on next start. */
  nodesDirty?: boolean
  /** Random version token paired with `mihomo-nodes.json` so partial disk writes trigger re-fetch. */
  nodesVersion?: string
  basePort: number
  interfaceName?: string
  /** Encrypted provider pull proxy URL (never store user:pass in plaintext). */
  providerProxyEnc?: string
  /** Legacy plaintext field migrated on write; only used when `providerProxyEnc` is absent. */
  providerProxy?: string
  bindings: Record<string, StoredBinding>
}

interface StoredNodesFile {
  enc?: string
  nodesVersion?: string
}

export interface MihomoAccountHooks {
  pauseAccount: (accountId: string) => () => void
  closeAccountConnections: (accountId: string) => Promise<void>
  rebindAccountStreams: (accountId: string) => void
  reapplyAccountProxy?: (accountId: string) => Promise<void>
}

interface RuntimeState {
  proc?: ChildProcess
  controllerPort?: number
  secret?: string
  activeSlots: number
  activeBasePort: number
  activeCorePath?: string
  coreVersion?: string
  verified: boolean
  verifiedSlots: Set<number>
  /** Exact node snapshot last verified inside the live Mihomo process (paired with `liveNodesVersion`). */
  liveNodes?: MihomoProxyEntry[]
  liveNodesVersion?: string
  nodeCount: number
  cachedNodes?: MihomoProxyEntry[]
  cachedNodesEnc?: string
  cachedNodesVersion?: string
  lastError?: string
  stderrTail: string[]
  tempFiles: Set<string>
}

const withMihomoLock = createMutex()
let accountHooks: MihomoAccountHooks | undefined

export function setMihomoAccountHooks(hooks: MihomoAccountHooks | undefined): void {
  accountHooks = hooks
}

/** Run a cross-module mutation under the global outer lock (`withMihomoLock` -> `withProxyStoreLock`). */
export function runWithMihomoLock<T>(fn: () => Promise<T>): Promise<T> {
  return withMihomoLock(fn)
}

const runtime: RuntimeState = {
  activeSlots: DEFAULT_MIN_MIHOMO_SLOTS,
  activeBasePort: DEFAULT_MIHOMO_BASE_PORT,
  verified: false,
  verifiedSlots: new Set(),
  nodeCount: 0,
  stderrTail: [],
  tempFiles: new Set()
}

process.once('exit', () => {
  for (const file of runtime.tempFiles) {
    try {
      unlinkSync(file)
    } catch {
      // Ignore missing/locked file during exit.
    }
  }
  runtime.tempFiles.clear()
})

function trackTempFile(filePath: string): void {
  runtime.tempFiles.add(filePath)
}

function removeTempFile(filePath: string): void {
  runtime.tempFiles.delete(filePath)
  try {
    unlinkSync(filePath)
  } catch {
    // Ignore missing file.
  }
}

export function redactProviderProxyForView(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || trimmed.toUpperCase() === 'DIRECT') return DEFAULT_MIHOMO_PROVIDER_PROXY
  try {
    const u = new URL(trimmed)
    const auth = u.username || u.password ? '***@' : ''
    return `${u.protocol}//${auth}${u.host}`
  } catch {
    return '***'
  }
}

async function encryptProviderProxy(raw: string): Promise<string | undefined> {
  const validated = validateProviderProxy(raw)
  if (validated === 'DIRECT') return undefined
  rejectLinuxBasicTextBackend(safeStorage)
  const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  if (!available) throw new Error('系统钥匙串不可用，拒绝明文保存订阅拉取代理')
  const enc = await safeStorage.encryptStringAsync(validated)
  return enc.toString('base64')
}

async function decryptProviderProxy(settings: StoredMihomoSettings): Promise<string> {
  if (settings.providerProxyEnc) {
    const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
    if (!available) throw new Error('系统钥匙串不可用，无法读取已加密的订阅拉取代理')
    const dec = await safeStorage.decryptStringAsync(Buffer.from(settings.providerProxyEnc, 'base64'))
    return validateProviderProxy(dec.result)
  }
  if (settings.providerProxy) {
    return validateProviderProxy(settings.providerProxy)
  }
  return DEFAULT_MIHOMO_PROVIDER_PROXY
}

/** Check whether a manual proxy config collides with or matches an account's managed Mihomo port. */
export function inspectManualProxyAgainstMihomo(
  accountId: string,
  rawCfg: MuseProxyConfig
): 'own' | 'conflict' | 'external' {
  const cfg = normalizeProxyConfig(rawCfg)
  if (cfg.mode === 'direct' || !cfg.host || !cfg.port) return 'external'
  if (!isLoopbackHost(cfg.host)) return 'external'
  const settings = readSettings()
  // Do not reserve default managed ports before Mihomo is ever enabled or bound.
  if (!settings.enabled && !isRunning() && Object.keys(settings.bindings).length === 0) {
    return 'external'
  }
  const managedStart = settings.basePort
  const managedEnd = settings.basePort + MAX_MIHOMO_SLOTS - 1
  if (cfg.port < managedStart || cfg.port > managedEnd) return 'external'
  const binding = settings.bindings[accountId]
  const ownPort = binding ? settings.basePort + binding.slot - 1 : undefined
  if (
    ownPort === cfg.port &&
    isCanonicalManagedLoopback(cfg.host) &&
    !cfg.username &&
    !cfg.password &&
    (cfg.mode === 'socks5' || cfg.mode === 'socks5h' || cfg.mode === 'http')
  ) {
    return 'own'
  }
  return 'conflict'
}

function assertAccountBindingAndCoreReady(
  accountId: string,
  cfg: MuseProxyConfig,
  managedMeta?: ManagedMihomoMeta
): void {
  const settings = readSettings()
  const binding = settings.bindings[accountId]
  if (managedMeta) {
    if (
      !binding ||
      binding.slot !== managedMeta.slot ||
      settings.basePort + managedMeta.slot - 1 !== managedMeta.port
    ) {
      throw new ProxyConfigUnreadableError('托管设置记录缺失或与账号代理不一致，已阻断直连')
    }
  }
  if (!binding) return
  const expectedPort = settings.basePort + binding.slot - 1
  if (
    cfg.mode === 'direct' ||
    !cfg.host ||
    !cfg.port ||
    !isCanonicalManagedLoopback(cfg.host) ||
    cfg.port !== expectedPort ||
    cfg.username ||
    cfg.password ||
    (cfg.mode !== 'socks5' && cfg.mode !== 'socks5h' && cfg.mode !== 'http')
  ) {
    throw new ProxyConfigUnreadableError('账号代理与 Mihomo 托管绑定不一致或缺失，已阻断直连')
  }
  if (
    !settings.enabled ||
    !isRunning() ||
    !runtime.verified ||
    runtime.activeBasePort !== settings.basePort ||
    binding.slot > runtime.activeSlots ||
    !runtime.verifiedSlots.has(binding.slot)
  ) {
    throw new ProxyConfigUnreadableError('Mihomo 托管未运行或未完成校验，已阻断账号请求')
  }
}

/** Validate that re-saving an account's own managed port does not bypass a stopped/unverified core. */
export function assertManagedOwnPortReady(accountId: string, cfg: MuseProxyConfig): void {
  assertAccountBindingAndCoreReady(accountId, normalizeProxyConfig(cfg))
}

setManagedProxyGuard({
  hasBoundAccount(accountId: string): boolean {
    return Boolean(readSettings().bindings[accountId])
  },
  getBoundAccountIds(): string[] {
    return Object.keys(readSettings().bindings)
  },
  assertAccountProxyReady: assertAccountBindingAndCoreReady
})

async function assertPortRangeUnclaimedByAccounts(
  basePort: number,
  slotCount: number,
  bindings: Readonly<Record<string, StoredBinding>>
): Promise<void> {
  const stored = await listStoredAccountProxies()
  const rangeEnd = basePort + slotCount - 1
  for (const { accountId, config } of stored) {
    if (!isLoopbackHost(config.host) || !config.port) continue
    if (config.port < basePort || config.port > rangeEnd) continue
    const binding = bindings[accountId]
    const ownPort = binding ? basePort + binding.slot - 1 : undefined
    if (ownPort !== config.port) {
      throw new Error(`端口 127.0.0.1:${config.port} 已被账号 ${accountId} 的代理配置占用，无法作为托管端口使用`)
    }
  }
}

async function assertPortUnclaimedByOtherAccounts(
  accountId: string,
  port: number
): Promise<void> {
  const stored = await listStoredAccountProxies()
  for (const other of stored) {
    if (other.accountId === accountId) continue
    if (isLoopbackHost(other.config.host) && other.config.port === port) {
      throw new Error(`端口 127.0.0.1:${port} 已被其他账号 (${other.accountId}) 使用，拒绝共用端口`)
    }
  }
}

function settingsPath(): string {
  return join(app.getPath('userData'), 'mihomo-settings.json')
}

function nodesStorePath(): string {
  return join(app.getPath('userData'), 'mihomo-nodes.json')
}

function mihomoDir(): string {
  return join(app.getPath('userData'), 'mihomo')
}

function mihomoPidPath(): string {
  return join(mihomoDir(), 'mihomo.pid')
}

/** Scrub subscription URLs, secret tokens, and auth query params from error messages. */
export function redactSensitiveError(raw: unknown, secrets: readonly (string | undefined)[] = []): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? '')
  for (const s of secrets) {
    if (s && s.length >= 4) {
      msg = msg.split(s).join('[REDACTED]')
    }
  }
  msg = msg.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const u = new URL(match)
      if (u.search || u.username || u.password) return `${u.origin}${u.pathname}?[REDACTED]`
      return `${u.origin}${u.pathname}`
    } catch {
      return '[REDACTED_URL]'
    }
  })
  msg = msg.replace(/(token|key|secret|password|auth|sig|bearer)[=:]\s*[^\s&"';,]+/gi, '$1=[REDACTED]')
  return msg
}

function cleanupMihomoDiskArtifacts(options: { removeProviders?: boolean; removeCacheDb?: boolean } = {}): void {
  const dir = mihomoDir()
  if (!existsSync(dir)) return
  try {
    for (const entry of readdirSync(dir)) {
      // Match config.yaml, config.<nonce>.yaml, config.check.<nonce>.yaml, and .yml variants.
      if (/^config(?:\..+)?\.ya?ml$/i.test(entry)) {
        try {
          unlinkSync(join(dir, entry))
        } catch {
          // Ignore locked/missing temp file.
        }
      }
    }
  } catch {
    // Ignore directory read error.
  }
  if (options.removeProviders) {
    try {
      rmSync(join(dir, 'providers'), { recursive: true, force: true })
    } catch {
      // Ignore.
    }
  }
  if (options.removeCacheDb) {
    try {
      unlinkSync(join(dir, 'cache.db'))
    } catch {
      // Ignore.
    }
  }
}

function readSettings(): StoredMihomoSettings {
  const raw = readJsonFile<Partial<StoredMihomoSettings>>(
    settingsPath(),
    {},
    (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val)
  )
  const basePort =
    typeof raw.basePort === 'number' && Number.isInteger(raw.basePort) && raw.basePort >= 1024 && raw.basePort <= 65000
      ? raw.basePort
      : DEFAULT_MIHOMO_BASE_PORT
  const bindings: Record<string, StoredBinding> = {}
  if (raw.bindings && typeof raw.bindings === 'object' && !Array.isArray(raw.bindings)) {
    for (const [accountId, entry] of Object.entries(raw.bindings)) {
      if (!entry || typeof entry !== 'object') continue
      const slot = Number((entry as StoredBinding).slot)
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_MIHOMO_SLOTS) continue
      const nodeName = typeof entry.nodeName === 'string' && entry.nodeName.trim() ? entry.nodeName : undefined
      bindings[accountId] = { slot, ...(nodeName ? { nodeName } : {}) }
    }
  }
  return {
    enabled: Boolean(raw.enabled),
    ...(typeof raw.corePath === 'string' && raw.corePath.trim() ? { corePath: raw.corePath.trim() } : {}),
    ...(typeof raw.subscriptionEnc === 'string' && raw.subscriptionEnc ? { subscriptionEnc: raw.subscriptionEnc } : {}),
    ...(raw.nodesDirty ? { nodesDirty: true } : {}),
    ...(typeof raw.nodesVersion === 'string' && raw.nodesVersion ? { nodesVersion: raw.nodesVersion } : {}),
    basePort,
    ...(typeof raw.interfaceName === 'string' && raw.interfaceName.trim()
      ? { interfaceName: raw.interfaceName.trim() }
      : {}),
    ...(typeof raw.providerProxyEnc === 'string' && raw.providerProxyEnc
      ? { providerProxyEnc: raw.providerProxyEnc }
      : typeof raw.providerProxy === 'string' && raw.providerProxy.trim() && raw.providerProxy.trim().toUpperCase() !== 'DIRECT'
        ? { providerProxy: raw.providerProxy.trim() }
        : {}),
    bindings
  }
}

function writeSettings(next: StoredMihomoSettings): void {
  writeJsonAtomic(settingsPath(), next)
}

function isValidSingleProxyNode(rec: Record<string, unknown>): MihomoProxyEntry | null {
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : ''
  const type = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : ''
  if (!name || !type) return null
  if (name === 'COMPATIBLE' || name === 'DIRECT' || name === 'REJECT') return null
  if (EXCLUDE_NAME_RE.test(name)) return null
  if (!ALLOWED_PROXY_TYPES.has(type)) return null
  if (type === 'wireguard') {
    const server = typeof rec['server'] === 'string' ? rec['server'].trim() : ''
    const port = Number(rec['port'])
    const hasTopEndpoint = Boolean(server) && Number.isInteger(port) && port >= 1 && port <= 65535
    const hasPeers = Array.isArray(rec['peers']) && rec['peers'].length > 0
    if (!hasTopEndpoint && !hasPeers) return null
  } else {
    const server = typeof rec['server'] === 'string' ? rec['server'].trim() : ''
    const port = Number(rec['port'])
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null
  }
  return { ...rec, name, type }
}

/** Filter outbound proxy entries to real, non-direct proxy protocols with valid `dialer-proxy` chains. */
function filterValidProxyNodes(entries: readonly unknown[]): MihomoProxyEntry[] {
  const seen = new Set<string>()
  const byName = new Map<string, MihomoProxyEntry>()
  const order: string[] = []
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const valid = isValidSingleProxyNode(item as Record<string, unknown>)
    if (!valid || seen.has(valid.name)) continue
    seen.add(valid.name)
    byName.set(valid.name, valid)
    order.push(valid.name)
  }
  // Iteratively drop nodes whose `dialer-proxy` is missing/forbidden or forms a cycle
  // (including any node whose chain leads into a cycle).
  let changed = true
  while (changed) {
    changed = false
    for (const [name, entry] of [...byName.entries()]) {
      const depName = typeof entry['dialer-proxy'] === 'string' ? entry['dialer-proxy'].trim() : ''
      if (depName && !byName.has(depName)) {
        byName.delete(name)
        changed = true
      }
    }
    const cyclic = new Set<string>()
    for (const name of byName.keys()) {
      const visiting = new Set<string>()
      let cur: MihomoProxyEntry | undefined = byName.get(name)
      while (cur) {
        if (visiting.has(cur.name)) {
          for (const v of visiting) cyclic.add(v)
          break
        }
        visiting.add(cur.name)
        const depName = typeof cur['dialer-proxy'] === 'string' ? cur['dialer-proxy'].trim() : ''
        cur = depName ? byName.get(depName) : undefined
      }
    }
    for (const name of cyclic) {
      byName.delete(name)
      changed = true
    }
  }
  const out: MihomoProxyEntry[] = []
  for (const name of order) {
    const entry = byName.get(name)
    if (entry) out.push(entry)
  }
  return out
}

function invalidateNodesCacheMemory(): void {
  runtime.cachedNodes = undefined
  runtime.cachedNodesEnc = undefined
  runtime.cachedNodesVersion = undefined
  runtime.nodeCount = 0
}

async function readNodesWithMetaUnlocked(): Promise<{ nodes: MihomoProxyEntry[]; version?: string }> {
  const file = readJsonFile<StoredNodesFile>(
    nodesStorePath(),
    {},
    (val) => Boolean(val) && typeof val === 'object' && !Array.isArray(val)
  )
  if (!file.enc) {
    runtime.cachedNodes = []
    runtime.cachedNodesEnc = undefined
    runtime.cachedNodesVersion = undefined
    runtime.nodeCount = 0
    return { nodes: [], version: undefined }
  }
  const version = typeof file.nodesVersion === 'string' && file.nodesVersion ? file.nodesVersion : undefined
  if (runtime.cachedNodes && runtime.cachedNodesEnc === file.enc && runtime.cachedNodesVersion === version) {
    runtime.nodeCount = runtime.cachedNodes.length
    return { nodes: runtime.cachedNodes, version }
  }
  const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  if (!available) throw new Error('系统钥匙串不可用，无法读取已加密的机场节点缓存')
  const dec = await safeStorage.decryptStringAsync(Buffer.from(file.enc, 'base64'))
  const parsed = JSON.parse(dec.result)
  const nodes = Array.isArray(parsed) ? filterValidProxyNodes(parsed) : []
  runtime.cachedNodes = nodes
  runtime.cachedNodesEnc = file.enc
  runtime.cachedNodesVersion = version
  runtime.nodeCount = nodes.length
  return { nodes, version }
}

async function writeNodesUnlocked(nodes: MihomoProxyEntry[], version?: string): Promise<void> {
  rejectLinuxBasicTextBackend(safeStorage)
  const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  if (!available) throw new Error('系统钥匙串不可用，拒绝明文保存机场节点')
  const safeNodes = filterValidProxyNodes(nodes)
  const enc = (await safeStorage.encryptStringAsync(JSON.stringify(safeNodes))).toString('base64')
  const payload: StoredNodesFile = version ? { enc, nodesVersion: version } : { enc }
  writeJsonAtomic(nodesStorePath(), payload)
  runtime.cachedNodes = safeNodes
  runtime.cachedNodesEnc = enc
  runtime.cachedNodesVersion = version
  runtime.nodeCount = safeNodes.length
}

function clearNodesUnlocked(): void {
  runtime.cachedNodes = []
  runtime.cachedNodesEnc = undefined
  runtime.cachedNodesVersion = undefined
  runtime.nodeCount = 0
  try {
    if (existsSync(nodesStorePath())) unlinkSync(nodesStorePath())
  } catch {
    // Ignore.
  }
}

export function validateSubscriptionUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('订阅链接无效：需要 http:// 或 https:// 开头')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('订阅链接无效：仅支持 http:// 或 https://')
  }
  return parsed.toString()
}

export function validateBasePort(raw: number): number {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65000) {
    throw new Error('基准端口必须在 1024–65000 之间')
  }
  return port
}

export function validateProviderProxy(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toUpperCase() === 'DIRECT') return 'DIRECT'
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('订阅拉取出站格式无效：使用 DIRECT 或 http:// / socks5:// 地址')
  }
  if (!['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
    throw new Error('订阅拉取出站格式无效：仅支持 DIRECT、http、https、socks5')
  }
  return parsed.toString()
}

function sanitizeYamlParseError(err: unknown): string {
  const e = err as { code?: unknown; linePos?: Array<{ line?: number; col?: number }> } | null
  const code = typeof e?.code === 'string' && /^[A-Z0-9_]+$/i.test(e.code) ? e.code : 'SYNTAX_ERROR'
  const pos = e?.linePos?.[0]
  const loc =
    pos && typeof pos.line === 'number'
      ? `第 ${pos.line} 行${typeof pos.col === 'number' ? `第 ${pos.col} 列` : ''}`
      : '未知位置'
  return `订阅 YAML 解析失败（${code}，${loc}；已隐藏原文以防泄露节点凭据）`
}

export function parseSubscriptionProxiesYaml(rawYaml: string): MihomoProxyEntry[] {
  let doc: unknown
  try {
    doc = parseYaml(rawYaml)
  } catch (err) {
    throw new Error(sanitizeYamlParseError(err))
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray((doc as { proxies?: unknown }).proxies)) {
    throw new Error('订阅内容缺少 proxies 数组（请确认是 Clash/Mihomo 格式订阅）')
  }
  return filterValidProxyNodes((doc as { proxies: unknown[] }).proxies)
}

async function fetchSubscriptionNodes(subscriptionUrl: string, providerProxy: string): Promise<MihomoProxyEntry[]> {
  const headers = { 'User-Agent': 'clash-verge/v2.2.0', Accept: '*/*' }
  const signal = AbortSignal.timeout(20_000)
  let res: Response
  try {
    if (!providerProxy || providerProxy.toUpperCase() === 'DIRECT') {
      res = await fetch(subscriptionUrl, { method: 'GET', headers, signal })
    } else {
      res = await proxyFetch(providerProxy, subscriptionUrl, { method: 'GET', headers, signal })
    }
  } catch (err) {
    throw new Error(`拉取订阅失败：${redactSensitiveError(err, [subscriptionUrl])}`)
  }
  if (!res.ok) {
    throw new Error(`拉取订阅返回 HTTP ${res.status}`)
  }
  const text = await res.text()
  return parseSubscriptionProxiesYaml(text)
}

/** Return active physical network interface names (excluding TUN/VPN/virtual adapters). */
export function listPhysicalInterfaces(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): string[] {
  const candidates: Array<{ name: string; score: number }> = []
  for (const [name, infos] of Object.entries(ifaces)) {
    if (!infos || infos.length === 0) continue
    if (VIRTUAL_IFACE_RE.test(name)) continue
    const usable = infos.filter((info) => !info.internal && info.family === 'IPv4' && info.address !== '0.0.0.0')
    if (usable.length === 0) continue
    let score = 10
    if (/wi-?fi|wlan|airport|en0/i.test(name)) score = 1
    else if (/ethernet|eth|以太网/i.test(name)) score = 2
    candidates.push({ name, score })
  }
  return candidates
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .map((item) => item.name)
}

export function allocateSlotForAccount(
  bindings: Readonly<Record<string, StoredBinding>>,
  accountId: string
): number {
  const existing = bindings[accountId]
  if (existing && Number.isInteger(existing.slot) && existing.slot >= 1 && existing.slot <= MAX_MIHOMO_SLOTS) {
    return existing.slot
  }
  const used = new Set(Object.values(bindings).map((b) => b.slot))
  let slot = 1
  while (used.has(slot)) slot += 1
  if (slot > MAX_MIHOMO_SLOTS) {
    throw new Error(`托管端口槽位已满（最多 ${MAX_MIHOMO_SLOTS} 个账号）`)
  }
  return slot
}

export function slotCountForBindings(bindings: Readonly<Record<string, StoredBinding>>): number {
  let maxSlot = DEFAULT_MIN_MIHOMO_SLOTS
  for (const b of Object.values(bindings)) {
    if (b.slot > maxSlot) maxSlot = b.slot
  }
  return Math.min(MAX_MIHOMO_SLOTS, maxSlot)
}

export function groupNameForSlot(slot: number): string {
  return `MUSE-${slot}`
}

export interface BuildMihomoConfigOptions {
  /** Parsed subscription nodes (optional if legacy callers omit it). */
  nodes?: readonly MihomoProxyEntry[]
  /** Slot -> desired node name mapping (strict 1-to-1; missing/unbound resolves to REJECT). */
  bindings?: Readonly<Record<string, StoredBinding>>
  basePort: number
  controllerPort: number
  secret: string
  slotCount: number
  interfaceName?: string
}

function collectDialerDeps(
  start: MihomoProxyEntry,
  nodesByName: ReadonlyMap<string, MihomoProxyEntry>,
  needed: Map<string, MihomoProxyEntry>
): void {
  const queue: MihomoProxyEntry[] = [start]
  while (queue.length > 0) {
    const cur = queue.shift()!
    if (needed.has(cur.name)) continue
    needed.set(cur.name, cur)
    const depName = typeof cur['dialer-proxy'] === 'string' ? cur['dialer-proxy'].trim() : ''
    if (depName && !needed.has(depName)) {
      const dep = nodesByName.get(depName)
      if (dep) queue.push(dep)
    }
  }
}

export function expectedGroupTargets(
  bindings: Readonly<Record<string, StoredBinding>>,
  nodes: readonly MihomoProxyEntry[],
  slotCount: number
): Map<number, string> {
  const safeNodes = filterValidProxyNodes(nodes)
  const available = new Set(safeNodes.map((n) => n.name))
  const bySlot = new Map<number, string>()
  for (const binding of Object.values(bindings)) {
    if (binding.nodeName && available.has(binding.nodeName)) {
      bySlot.set(binding.slot, binding.nodeName)
    }
  }
  const expected = new Map<number, string>()
  for (let slot = 1; slot <= slotCount; slot += 1) {
    expected.set(slot, bySlot.get(slot) ?? 'REJECT')
  }
  return expected
}

/**
 * Generate a loopback-only Mihomo YAML config with NO subscription URL and NO provider cache.
 * Each `MUSE-<i>` selector contains strictly `[exactBoundNode]` or `['REJECT']`.
 */
export function buildMihomoConfigYaml(opts: BuildMihomoConfigOptions): string {
  const slotCount = Math.max(1, Math.min(MAX_MIHOMO_SLOTS, Math.floor(opts.slotCount)))
  const nodes = filterValidProxyNodes(opts.nodes ?? [])
  const bindings = opts.bindings ?? {}
  const nodesByName = new Map(nodes.map((n) => [n.name, n]))
  const expected = expectedGroupTargets(bindings, nodes, slotCount)

  const neededProxies = new Map<string, MihomoProxyEntry>()
  for (const target of expected.values()) {
    if (target === 'REJECT') continue
    const node = nodesByName.get(target)
    if (node) collectDialerDeps(node, nodesByName, neededProxies)
  }

  const groups = Array.from({ length: slotCount }, (_, idx) => {
    const slot = idx + 1
    const target = expected.get(slot) ?? 'REJECT'
    return {
      name: groupNameForSlot(slot),
      type: 'select',
      proxies: [target]
    }
  })

  const listeners = Array.from({ length: slotCount }, (_, idx) => {
    const slot = idx + 1
    return {
      name: `muse-in-${slot}`,
      type: 'mixed',
      listen: '127.0.0.1',
      port: opts.basePort + slot - 1,
      proxy: groupNameForSlot(slot)
    }
  })

  const doc: Record<string, unknown> = {
    'mixed-port': 0,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    ...(opts.interfaceName?.trim() ? { 'interface-name': opts.interfaceName.trim() } : {}),
    mode: 'rule',
    'log-level': 'warning',
    'external-controller': `127.0.0.1:${opts.controllerPort}`,
    secret: opts.secret,
    profile: { 'store-selected': false },
    proxies: [...neededProxies.values()],
    'proxy-groups': groups,
    listeners,
    rules: ['MATCH,REJECT']
  }

  return stringifyYaml(doc)
}

function isAllowedCoreExecutable(filePath: string): boolean {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
  } catch {
    return false
  }
  return ALLOWED_CORE_BASENAME_RE.test(basename(filePath))
}

function executableNames(): string[] {
  return process.platform === 'win32' ? ['mihomo.exe', 'mihomo-windows-amd64.exe'] : ['mihomo']
}

function findInPath(names: string[]): string | undefined {
  const pathEnv = process.env.PATH || ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (isAllowedCoreExecutable(candidate)) return candidate
    }
  }
  return undefined
}

export function detectMihomoBinary(manualPath?: string): string | undefined {
  if (manualPath?.trim()) {
    const p = manualPath.trim()
    return isAllowedCoreExecutable(p) ? p : undefined
  }
  const candidates: string[] = []
  const names = executableNames()
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    for (const name of names) candidates.push(join(resourcesPath, 'bin', name))
  }
  if (process.platform === 'win32') {
    candidates.push('D:\\soft\\v2rayN\\bin\\mihomo\\mihomo.exe')
    candidates.push('C:\\Program Files\\mihomo\\mihomo.exe')
  }
  for (const candidate of candidates) {
    if (isAllowedCoreExecutable(candidate)) return candidate
  }
  return findInPath(names)
}

function execFileText(exe: string, args: string[], timeoutMs = 8_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${stderr || stdout || err.message}`.trim()))
        return
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

async function decryptSubscription(settings: StoredMihomoSettings): Promise<string | undefined> {
  if (!settings.subscriptionEnc) return undefined
  const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  if (!available) throw new Error('系统钥匙串不可用，无法读取已加密的订阅链接')
  const decrypted = await safeStorage.decryptStringAsync(Buffer.from(settings.subscriptionEnc, 'base64'))
  return validateSubscriptionUrl(decrypted.result)
}

async function encryptSubscription(url: string): Promise<string> {
  rejectLinuxBasicTextBackend(safeStorage)
  const available = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  if (!available) throw new Error('系统钥匙串不可用，拒绝明文保存订阅链接')
  const enc = await safeStorage.encryptStringAsync(validateSubscriptionUrl(url))
  return enc.toString('base64')
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close(() => {
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to allocate controller port'))
          return
        }
        resolve(addr.port)
      })
    })
  })
}

function isTcpPortOpen(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket()
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
    socket.connect(port, '127.0.0.1')
  })
}

function controllerRequest<T>(
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 15_000
): Promise<T> {
  const port = runtime.controllerPort
  const secret = runtime.secret
  if (!port || !runtime.proc || runtime.proc.exitCode !== null) {
    throw new Error('Mihomo 尚未运行')
  }
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
  return new Promise<T>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        timeout: timeoutMs,
        headers: {
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          ...(payload
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': String(payload.byteLength)
              }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            reject(new Error(`Mihomo API ${method} ${path} failed (${status}): ${redactSensitiveError(text.slice(0, 200), [secret])}`))
            return
          }
          if (!text.trim()) {
            resolve(undefined as T)
            return
          }
          try {
            resolve(JSON.parse(text) as T)
          } catch (err) {
            reject(err)
          }
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error(`Mihomo API timeout: ${method} ${path}`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function isRunning(): boolean {
  return Boolean(runtime.proc && runtime.proc.exitCode === null && !runtime.proc.killed)
}

function processBelongsToMihomoDir(pid: number, dir: string): Promise<boolean> {
  if (process.platform === 'win32') {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { "$($p.Name)|$($p.CommandLine)" }`
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 3_000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(false)
            return
          }
          const line = String(stdout).trim().toLowerCase()
          resolve(line.includes('mihomo') && line.includes(dir.toLowerCase()))
        }
      )
    })
  }
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').toLowerCase()
    return Promise.resolve(cmdline.includes('mihomo') && cmdline.includes(dir.toLowerCase()))
  } catch {
    return Promise.resolve(false)
  }
}

async function cleanupStalePid(): Promise<void> {
  const pidFile = mihomoPidPath()
  if (!existsSync(pidFile)) return
  try {
    const pid = Number(readFileSync(pidFile, 'ascii').trim())
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      const owned = await processBelongsToMihomoDir(pid, mihomoDir())
      if (owned) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // Already gone.
        }
      }
    }
  } catch {
    // Ignore unreadable PID file.
  } finally {
    try {
      unlinkSync(pidFile)
    } catch {
      // Ignore.
    }
  }
}

async function closeDispatchersForPorts(ports: Iterable<number>): Promise<void> {
  await Promise.allSettled([...new Set(ports)].map((port) => closeProxyDispatchersForPort(port)))
}

function portsForSlots(basePort: number, slots: Iterable<number>): number[] {
  const out: number[] = []
  for (const slot of slots) out.push(basePort + slot - 1)
  return out
}

async function readVerifiedNodesForSettingsUnlocked(
  settings: StoredMihomoSettings
): Promise<MihomoProxyEntry[]> {
  const cached = await readNodesWithMetaUnlocked().catch(() => ({ nodes: [] as MihomoProxyEntry[], version: undefined }))
  const versionMatches =
    !settings.nodesDirty &&
    Boolean(settings.nodesVersion) &&
    cached.version === settings.nodesVersion &&
    cached.nodes.length > 0
  if (versionMatches) return cached.nodes
  if (
    isRunning() &&
    runtime.verified &&
    runtime.liveNodes &&
    runtime.liveNodes.length > 0 &&
    runtime.liveNodesVersion === settings.nodesVersion
  ) {
    return runtime.liveNodes
  }
  // Legacy settings without `nodesVersion`: accept readable cache only if not dirty and no mismatch exists.
  if (!settings.nodesDirty && !settings.nodesVersion && cached.nodes.length > 0 && !cached.version) {
    return cached.nodes
  }
  throw new Error('节点缓存与已提交订阅版本不一致，请先刷新订阅')
}

async function listMatchingConnectionIds(
  slots: ReadonlySet<number>,
  basePort: number
): Promise<string[]> {
  const groupNames = new Set<string>()
  const inboundNames = new Set<string>()
  const inboundPorts = new Set<number>()
  for (const slot of slots) {
    groupNames.add(groupNameForSlot(slot))
    inboundNames.add(`muse-in-${slot}`)
    inboundPorts.add(basePort + slot - 1)
  }
  const data = await controllerRequest<{
    connections?: Array<{
      id?: string
      chains?: string[]
      metadata?: { inboundPort?: string | number; inboundName?: string }
    }>
  }>('GET', '/connections', undefined, 2_000)
  const list = Array.isArray(data?.connections) ? data.connections : []
  const idsToClose: string[] = []
  for (const conn of list) {
    if (!conn?.id) continue
    const inPort = Number(conn.metadata?.inboundPort)
    const inName = conn.metadata?.inboundName
    const chains = Array.isArray(conn.chains) ? conn.chains : []
    if (
      (Number.isInteger(inPort) && inboundPorts.has(inPort)) ||
      (inName && inboundNames.has(inName)) ||
      chains.some((c) => groupNames.has(c))
    ) {
      idsToClose.push(conn.id)
    }
  }
  return idsToClose
}

async function closeMihomoConnectionsForSlots(
  slots: ReadonlySet<number>,
  basePort: number
): Promise<void> {
  if (!isRunning() || slots.size === 0) return
  try {
    const idsToClose = await listMatchingConnectionIds(slots, basePort)
    if (idsToClose.length === 0) return
    const results = await Promise.allSettled(
      idsToClose.map((id) =>
        controllerRequest<void>('DELETE', `/connections/${encodeURIComponent(id)}`, undefined, 2_000)
      )
    )
    const failed = results.some((r) => r.status === 'rejected')
    if (failed) {
      throw new Error('部分旧连接单条关闭失败，改用全量断开')
    }
  } catch {
    await controllerRequest<void>('DELETE', '/connections', undefined, 2_000)
  }
  const remaining = await listMatchingConnectionIds(slots, basePort)
  if (remaining.length > 0) {
    throw new Error(`受影响槽位仍有 ${remaining.length} 条旧连接未关闭，已阻断`)
  }
}

function serializeNodeWithDeps(
  target: string,
  nodesByName: ReadonlyMap<string, MihomoProxyEntry>
): string {
  if (target === 'REJECT') return 'REJECT'
  const start = nodesByName.get(target)
  if (!start) return 'REJECT'
  const needed = new Map<string, MihomoProxyEntry>()
  collectDialerDeps(start, nodesByName, needed)
  return JSON.stringify([...needed.entries()].sort(([a], [b]) => a.localeCompare(b)))
}

function computeAffectedSlots(
  prevSettings: StoredMihomoSettings | undefined,
  prevNodes: readonly MihomoProxyEntry[] | undefined,
  nextSettings: StoredMihomoSettings,
  nextNodes: readonly MihomoProxyEntry[],
  slotCount: number
): { slots: Set<number>; accountIds: Set<string> } {
  const slots = new Set<number>()
  const nextSafe = filterValidProxyNodes(nextNodes)
  const nextByName = new Map(nextSafe.map((n) => [n.name, n]))
  const nextExpected = expectedGroupTargets(nextSettings.bindings, nextSafe, slotCount)
  if (!prevSettings || !prevNodes) {
    for (let s = 1; s <= slotCount; s += 1) slots.add(s)
  } else {
    const prevSafe = filterValidProxyNodes(prevNodes)
    const prevByName = new Map(prevSafe.map((n) => [n.name, n]))
    const prevExpected = expectedGroupTargets(prevSettings.bindings, prevSafe, slotCount)
    for (let s = 1; s <= slotCount; s += 1) {
      const pTarget = prevExpected.get(s) ?? 'REJECT'
      const nTarget = nextExpected.get(s) ?? 'REJECT'
      if (pTarget !== nTarget) {
        slots.add(s)
        continue
      }
      if (nTarget !== 'REJECT') {
        if (serializeNodeWithDeps(pTarget, prevByName) !== serializeNodeWithDeps(nTarget, nextByName)) {
          slots.add(s)
        }
      }
    }
  }
  const accountIds = new Set<string>()
  for (const [id, b] of Object.entries(prevSettings?.bindings ?? {})) {
    if (slots.has(b.slot)) accountIds.add(id)
  }
  for (const [id, b] of Object.entries(nextSettings.bindings)) {
    if (slots.has(b.slot)) accountIds.add(id)
  }
  return { slots, accountIds }
}

async function blockBoundAccountPartitions(bindings: Readonly<Record<string, StoredBinding>>): Promise<void> {
  await Promise.allSettled(Object.keys(bindings).map((id) => blockAccountPartition(id)))
}

async function reapplyBoundAccountPartitions(accountIds: Iterable<string>): Promise<void> {
  if (!accountHooks?.reapplyAccountProxy) return
  await Promise.allSettled([...new Set(accountIds)].map((id) => accountHooks!.reapplyAccountProxy!(id)))
}

async function stopProcessUnlocked(): Promise<void> {
  const proc = runtime.proc
  const activeBasePort = runtime.activeBasePort
  const activeSlots = runtime.activeSlots
  runtime.proc = undefined
  runtime.controllerPort = undefined
  runtime.secret = undefined
  runtime.verified = false
  runtime.verifiedSlots.clear()
  runtime.liveNodes = undefined
  runtime.liveNodesVersion = undefined
  runtime.stderrTail = []
  await blockBoundAccountPartitions(readSettings().bindings)
  await closeDispatchersForPorts(Array.from({ length: activeSlots }, (_, i) => activeBasePort + i))
  if (proc && proc.exitCode === null) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore.
        }
        resolve()
      }, 2_000)
      timer.unref?.()
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        proc.kill('SIGTERM')
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }
  try {
    if (existsSync(mihomoPidPath())) unlinkSync(mihomoPidPath())
  } catch {
    // Ignore.
  }
  cleanupMihomoDiskArtifacts({ removeProviders: true })
}

async function verifyGroupSelectionsUnlocked(
  expected: ReadonlyMap<number, string>
): Promise<void> {
  const data = await controllerRequest<{ proxies?: Record<string, { now?: string }> }>('GET', '/proxies')
  const map = data?.proxies ?? {}
  for (const [slot, target] of expected.entries()) {
    const name = groupNameForSlot(slot)
    const actual = map[name]?.now
    if (actual !== target) {
      throw new Error(`策略组 ${name} 实际指向 "${actual ?? 'unknown'}"，与预期 "${target}" 不一致`)
    }
  }
}

async function validateCandidateYaml(corePath: string, dir: string, yamlText: string, secret?: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  const checkPath = join(dir, `config.check.${randomBytes(6).toString('hex')}.yaml`)
  trackTempFile(checkPath)
  writeFileSync(checkPath, yamlText, { encoding: 'utf8', mode: 0o600 })
  try {
    await execFileText(corePath, ['-t', '-d', dir, '-f', checkPath])
  } catch (err) {
    throw new Error(`Mihomo 配置校验失败：${redactSensitiveError(err, [secret])}`)
  } finally {
    removeTempFile(checkPath)
  }
}

async function ensurePortsFree(
  basePort: number,
  slotCount: number,
  excludeOwnedRange?: { basePort: number; slotCount: number }
): Promise<void> {
  for (let i = 1; i <= slotCount; i += 1) {
    const port = basePort + i - 1
    const owned =
      excludeOwnedRange &&
      port >= excludeOwnedRange.basePort &&
      port < excludeOwnedRange.basePort + excludeOwnedRange.slotCount
    if (owned) continue
    if (await isTcpPortOpen(port, 200)) {
      throw new Error(`本地端口 127.0.0.1:${port} 已被占用（请更换基准端口或先停止外部代理脚本）`)
    }
  }
}

function buildYamlForState(
  settings: StoredMihomoSettings,
  nodes: readonly MihomoProxyEntry[],
  controllerPort: number,
  secret: string,
  slotCount: number
): { yamlText: string; expected: Map<number, string> } {
  const physicalIfaces = listPhysicalInterfaces()
  const interfaceName = settings.interfaceName || physicalIfaces[0]
  const expected = expectedGroupTargets(settings.bindings, nodes, slotCount)
  const yamlText = buildMihomoConfigYaml({
    nodes,
    bindings: settings.bindings,
    basePort: settings.basePort,
    controllerPort,
    secret,
    slotCount,
    interfaceName
  })
  return { yamlText, expected }
}

async function applyInMemoryReloadUnlocked(
  settings: StoredMihomoSettings,
  nodes: readonly MihomoProxyEntry[],
  corePath: string,
  prevContext?: { settings: StoredMihomoSettings; nodes: readonly MihomoProxyEntry[] },
  options?: { nodesVersion?: string; deferVerified?: boolean }
): Promise<() => Promise<void>> {
  const slotCount = runtime.activeSlots
  const safeNodes = filterValidProxyNodes(nodes)
  const { yamlText, expected } = buildYamlForState(
    settings,
    safeNodes,
    runtime.controllerPort!,
    runtime.secret!,
    slotCount
  )
  await validateCandidateYaml(corePath, mihomoDir(), yamlText, runtime.secret)

  const affected = computeAffectedSlots(prevContext?.settings, prevContext?.nodes, settings, safeNodes, slotCount)
  const resumeFns: Array<() => void> = []
  if (accountHooks) {
    for (const accId of affected.accountIds) {
      resumeFns.push(accountHooks.pauseAccount(accId))
    }
  }
  try {
    // Fail closed BEFORE PUT /configs so no in-flight request can hit an unverified candidate route.
    runtime.verified = false
    runtime.verifiedSlots.clear()
    await Promise.allSettled([...affected.accountIds].map((accId) => blockAccountPartition(accId)))
    await closeDispatchersForPorts(portsForSlots(runtime.activeBasePort, affected.slots))
    await controllerRequest('PUT', '/configs?force=true', { payload: yamlText })
    await verifyGroupSelectionsUnlocked(expected)
    await closeMihomoConnectionsForSlots(affected.slots, runtime.activeBasePort)
    await closeDispatchersForPorts(portsForSlots(runtime.activeBasePort, affected.slots))
    if (accountHooks) {
      await Promise.allSettled(
        [...affected.accountIds].map((accId) => accountHooks!.closeAccountConnections(accId))
      )
    }

    const markVerified = async (): Promise<void> => {
      runtime.verified = true
      runtime.verifiedSlots = new Set(expected.keys())
      runtime.liveNodes = safeNodes
      runtime.liveNodesVersion = options?.nodesVersion
      runtime.nodeCount = safeNodes.length
      await reapplyBoundAccountPartitions(Object.keys(settings.bindings))
      if (accountHooks) {
        for (const accId of affected.accountIds) {
          accountHooks.rebindAccountStreams(accId)
        }
      }
    }
    if (!options?.deferVerified) {
      await markVerified()
    }
    return markVerified
  } catch (err) {
    runtime.verified = false
    runtime.verifiedSlots.clear()
    throw err
  } finally {
    for (const resume of resumeFns) resume()
  }
}

async function startFreshProcessUnlocked(
  settings: StoredMihomoSettings,
  nodes: readonly MihomoProxyEntry[],
  nodesVersion?: string
): Promise<void> {
  const corePath = detectMihomoBinary(settings.corePath)
  if (!corePath) {
    throw new Error('未找到有效的 mihomo 可执行文件（请在配置中指定路径，或安装到 resources/bin/mihomo.exe）')
  }
  const slotCount = slotCountForBindings(settings.bindings)
  const ownedRange = isRunning()
    ? { basePort: runtime.activeBasePort, slotCount: runtime.activeSlots }
    : undefined
  // Validate ports and candidate YAML BEFORE stopping any running instance.
  await ensurePortsFree(settings.basePort, slotCount, ownedRange)

  const dir = mihomoDir()
  cleanupMihomoDiskArtifacts({ removeProviders: true })
  mkdirSync(dir, { recursive: true })
  const controllerPort = await findFreeLoopbackPort()
  const secret = randomBytes(24).toString('hex')
  const { yamlText, expected } = buildYamlForState(settings, nodes, controllerPort, secret, slotCount)

  await validateCandidateYaml(corePath, dir, yamlText, secret)

  await stopProcessUnlocked()

  const cfgPath = join(dir, `config.${randomBytes(6).toString('hex')}.yaml`)
  trackTempFile(cfgPath)
  writeFileSync(cfgPath, yamlText, { encoding: 'utf8', mode: 0o600 })

  try {
    if (!runtime.coreVersion || runtime.activeCorePath !== corePath) {
      const ver = await execFileText(corePath, ['-v']).catch(() => ({ stdout: '', stderr: '' }))
      runtime.coreVersion = ver.stdout.split(/\r?\n/)[0]?.trim() || undefined
    }

    const proc = spawn(corePath, ['-d', dir, '-f', cfgPath], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    runtime.proc = proc
    runtime.controllerPort = controllerPort
    runtime.secret = secret
    runtime.activeSlots = slotCount
    runtime.activeBasePort = settings.basePort
    runtime.activeCorePath = corePath
    runtime.verified = false
    runtime.verifiedSlots.clear()
    runtime.nodeCount = nodes.length
    runtime.stderrTail = []

    if (proc.pid) {
      writeFileSync(mihomoPidPath(), String(proc.pid), { encoding: 'ascii', mode: 0o600 })
    }
    proc.stderr?.on('data', (chunk: Buffer) => {
      const lines = redactSensitiveError(chunk.toString('utf8'), [secret]).split(/\r?\n/).filter(Boolean)
      runtime.stderrTail.push(...lines)
      if (runtime.stderrTail.length > 20) {
        runtime.stderrTail.splice(0, runtime.stderrTail.length - 20)
      }
    })
    proc.once('exit', (code) => {
      if (runtime.proc === proc) {
        const deadBase = runtime.activeBasePort
        const deadSlots = runtime.activeSlots
        runtime.proc = undefined
        runtime.controllerPort = undefined
        runtime.secret = undefined
        runtime.verified = false
        runtime.verifiedSlots.clear()
        runtime.liveNodes = undefined
        runtime.liveNodesVersion = undefined
        void closeDispatchersForPorts(Array.from({ length: deadSlots }, (_, i) => deadBase + i))
        void blockBoundAccountPartitions(readSettings().bindings)
        if (code && code !== 0) {
          runtime.lastError = `Mihomo 异常退出（code ${code}）：${runtime.stderrTail.slice(-3).join(' | ')}`
        }
      }
    })
    proc.once('error', (err) => {
      if (runtime.proc === proc) {
        const deadBase = runtime.activeBasePort
        const deadSlots = runtime.activeSlots
        runtime.lastError = redactSensitiveError(err, [secret])
        runtime.proc = undefined
        runtime.controllerPort = undefined
        runtime.secret = undefined
        runtime.verified = false
        runtime.verifiedSlots.clear()
        runtime.liveNodes = undefined
        runtime.liveNodesVersion = undefined
        void closeDispatchersForPorts(Array.from({ length: deadSlots }, (_, i) => deadBase + i))
        void blockBoundAccountPartitions(readSettings().bindings)
      }
    })

    const requiredPorts = [controllerPort, ...Array.from({ length: slotCount }, (_, i) => settings.basePort + i)]
    let ready = false
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (!isRunning()) {
        const detail = runtime.stderrTail.slice(-5).join(' | ')
        throw new Error(`Mihomo 启动失败${detail ? `：${detail}` : ''}`)
      }
      const checks = await Promise.all(requiredPorts.map((p) => isTcpPortOpen(p, 200)))
      if (checks.every(Boolean)) {
        ready = true
        break
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!ready) {
      await stopProcessUnlocked()
      throw new Error('Mihomo 启动超时，本地端口未在预期时间内就绪')
    }

    await verifyGroupSelectionsUnlocked(expected)
    runtime.verified = true
    runtime.verifiedSlots = new Set(expected.keys())
    runtime.liveNodes = filterValidProxyNodes(nodes)
    runtime.liveNodesVersion = nodesVersion
    runtime.lastError = undefined
  } catch (err) {
    // Stop unverified spawned core immediately (e.g. /proxies HTTP 503 on cold start).
    await stopProcessUnlocked()
    throw err
  } finally {
    // Always remove the temp startup config (Mihomo keeps config in memory).
    removeTempFile(cfgPath)
  }
}

async function buildStatusViewAsync(settings: StoredMihomoSettings, nodes?: readonly MihomoProxyEntry[]): Promise<MihomoStatusView> {
  const rawPullProxy = await decryptProviderProxy(settings).catch(() => settings.providerProxyEnc ? '***' : DEFAULT_MIHOMO_PROVIDER_PROXY)
  const mismatchedAccounts = new Set<string>()
  const boundIds = Object.keys(settings.bindings)
  if (boundIds.length > 0) {
    const stored = await listStoredAccountProxies().catch(() => [])
    const byId = new Map(stored.map((entry) => [entry.accountId, entry.config]))
    for (const accountId of boundIds) {
      const binding = settings.bindings[accountId]!
      const expectedPort = settings.basePort + binding.slot - 1
      const cfg = byId.get(accountId)
      const matches =
        cfg &&
        cfg.mode !== 'direct' &&
        isCanonicalManagedLoopback(cfg.host) &&
        cfg.port === expectedPort &&
        !cfg.username &&
        !cfg.password &&
        (cfg.mode === 'socks5' || cfg.mode === 'socks5h' || cfg.mode === 'http')
      if (!matches) mismatchedAccounts.add(accountId)
    }
  }
  return buildStatusView(settings, nodes, rawPullProxy, mismatchedAccounts)
}

function buildStatusView(
  settings: StoredMihomoSettings,
  nodes?: readonly MihomoProxyEntry[],
  rawProviderProxy?: string,
  mismatchedAccounts: ReadonlySet<string> = new Set()
): MihomoStatusView {
  const corePath = detectMihomoBinary(settings.corePath)
  const availableInterfaces = listPhysicalInterfaces()
  const knownNodes = filterValidProxyNodes(nodes ?? runtime.cachedNodes ?? [])
  const nodeSet = new Set(knownNodes.map((n) => n.name))
  const missingAccounts: string[] = []
  const coreReady = isRunning() && runtime.verified && runtime.activeBasePort === settings.basePort

  const bindings: MihomoBindingView[] = Object.entries(settings.bindings)
    .map(([accountId, entry]) => {
      let status: MihomoBindingView['status'] = 'unbound'
      if (entry.nodeName) {
        if (
          coreReady &&
          entry.slot <= runtime.activeSlots &&
          runtime.verifiedSlots.has(entry.slot) &&
          !mismatchedAccounts.has(accountId) &&
          knownNodes.length > 0 &&
          nodeSet.has(entry.nodeName)
        ) {
          status = 'active'
        } else {
          status = 'missing'
          missingAccounts.push(accountId)
        }
      }
      return {
        accountId,
        slot: entry.slot,
        port: settings.basePort + entry.slot - 1,
        ...(entry.nodeName ? { nodeName: entry.nodeName } : {}),
        status
      }
    })
    .sort((a, b) => a.slot - b.slot)

  const storeError =
    mismatchedAccounts.size > 0
      ? `账号 ${[...mismatchedAccounts].join(', ')} 的本地代理配置缺失或损坏，已阻断直连`
      : undefined

  return {
    enabled: settings.enabled,
    running: isRunning(),
    ...(isRunning() && runtime.proc?.pid ? { pid: runtime.proc.pid } : {}),
    ...(corePath ? { corePath } : {}),
    ...(runtime.coreVersion ? { coreVersion: runtime.coreVersion } : {}),
    basePort: settings.basePort,
    ...(isRunning() && runtime.controllerPort ? { controllerPort: runtime.controllerPort } : {}),
    ...(settings.interfaceName ? { interfaceName: settings.interfaceName } : {}),
    ...(availableInterfaces[0] ? { detectedInterfaceName: availableInterfaces[0] } : {}),
    availableInterfaces,
    providerProxy: redactProviderProxyForView(rawProviderProxy ?? (settings.providerProxyEnc ? '***' : settings.providerProxy)),
    hasSubscription: Boolean(settings.subscriptionEnc),
    nodeCount: runtime.nodeCount || knownNodes.length,
    bindings,
    missingAccounts,
    ...(runtime.lastError || storeError ? { lastError: runtime.lastError || storeError } : {})
  }
}

function buildNodeItems(nodes: readonly MihomoProxyEntry[], settings: StoredMihomoSettings): MihomoNodeItem[] {
  const ownersByNode = new Map<string, string[]>()
  for (const [accountId, binding] of Object.entries(settings.bindings)) {
    if (!binding.nodeName) continue
    const list = ownersByNode.get(binding.nodeName) ?? []
    list.push(accountId)
    ownersByNode.set(binding.nodeName, list)
  }
  return nodes.map((n) => {
    const assignedAccountIds = ownersByNode.get(n.name)
    return assignedAccountIds ? { name: n.name, assignedAccountIds } : { name: n.name }
  })
}

export async function getMihomoStatus(): Promise<MihomoStatusView> {
  return withMihomoLock(async () => {
    if (runtime.tempFiles.size === 0) {
      cleanupMihomoDiskArtifacts()
    }
    const settings = readSettings()
    const nodes = await readVerifiedNodesForSettingsUnlocked(settings).catch(() => [])
    return buildStatusViewAsync(settings, nodes)
  })
}

export async function startMihomoIfEnabled(): Promise<void> {
  await withMihomoLock(async () => {
    cleanupMihomoDiskArtifacts({ removeProviders: true })
    await cleanupStalePid()
    let settings = readSettings()
    if (!settings.enabled || !settings.subscriptionEnc) return
    const cached = await readNodesWithMetaUnlocked().catch(() => ({ nodes: [] as MihomoProxyEntry[], version: undefined }))
    let nodes = cached.nodes
    const versionMismatch = !settings.nodesVersion || cached.version !== settings.nodesVersion
    if (settings.nodesDirty || versionMismatch || nodes.length === 0) {
      const subUrl = await decryptSubscription(settings)
      const pullProxy = await decryptProviderProxy(settings)
      if (subUrl) {
        nodes = await fetchSubscriptionNodes(subUrl, pullProxy)
        const nextVersion = randomBytes(12).toString('hex')
        await writeNodesUnlocked(nodes, nextVersion)
        const updated: StoredMihomoSettings = { ...settings, nodesVersion: nextVersion }
        delete updated.nodesDirty
        writeSettings(updated)
        settings = updated
      }
    }
    await startFreshProcessUnlocked(settings, nodes, settings.nodesVersion)
    await reapplyBoundAccountPartitions(Object.keys(settings.bindings))
  })
}

export async function stopMihomo(): Promise<void> {
  await withMihomoLock(async () => {
    await stopProcessUnlocked()
  })
}

export async function saveMihomoConfig(input: MihomoConfigInput): Promise<MihomoStatusView> {
  return withMihomoLock(async () => {
    const prev = readSettings()
    const prevNodes = await readVerifiedNodesForSettingsUnlocked(prev).catch(() =>
      runtime.liveNodes && runtime.liveNodesVersion === prev.nodesVersion ? runtime.liveNodes : []
    )
    const nextBasePort = input.basePort !== undefined ? validateBasePort(input.basePort) : prev.basePort
    const nextCorePath = input.corePath !== undefined ? input.corePath.trim() || undefined : prev.corePath
    const nextInterfaceName =
      input.interfaceName !== undefined ? input.interfaceName.trim() || undefined : prev.interfaceName
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : prev.enabled

    // Reject basePort changes while accounts are bound or when existing account proxies occupy the target range.
    if (nextBasePort !== prev.basePort && Object.keys(prev.bindings).length > 0) {
      throw new Error('已有账号绑定托管端口，请先解除绑定再修改基准端口')
    }
    if (nextEnabled || nextBasePort !== prev.basePort) {
      await assertPortRangeUnclaimedByAccounts(nextBasePort, MAX_MIHOMO_SLOTS, prev.bindings)
    }

    if (nextCorePath && !detectMihomoBinary(nextCorePath)) {
      throw new Error('指定的 Mihomo 路径无效（必须是存在的 mihomo 可执行文件）')
    }

    const next: StoredMihomoSettings = {
      ...prev,
      enabled: nextEnabled,
      basePort: nextBasePort
    }
    delete next.providerProxy
    if (nextCorePath) next.corePath = nextCorePath
    else delete next.corePath
    if (nextInterfaceName) next.interfaceName = nextInterfaceName
    else delete next.interfaceName

    // Preserve and migrate encrypted pull proxy without treating real passwords containing `***` as placeholders.
    const prevRawPull =
      prev.providerProxyEnc || prev.providerProxy
        ? await decryptProviderProxy(prev).catch(() => undefined)
        : undefined
    const prevRedacted = prevRawPull ? redactProviderProxyForView(prevRawPull) : undefined
    const pullAction = input.providerProxyAction
    if (pullAction === 'keep') {
      if (!next.providerProxyEnc && prev.providerProxy) {
        next.providerProxyEnc = await encryptProviderProxy(prev.providerProxy)
      }
    } else if (pullAction === 'clear') {
      delete next.providerProxyEnc
    } else if (pullAction === 'set') {
      const rawPull = (input.providerProxy ?? '').trim()
      if (!rawPull || rawPull.toUpperCase() === 'DIRECT') {
        delete next.providerProxyEnc
      } else {
        next.providerProxyEnc = await encryptProviderProxy(rawPull)
      }
    } else if (input.providerProxy !== undefined) {
      const rawPull = input.providerProxy.trim()
      const matchesRedactedPlaceholder =
        Boolean(prev.providerProxyEnc || prev.providerProxy) &&
        (rawPull === '***' || (prevRedacted !== undefined && rawPull === prevRedacted))
      if (!rawPull || rawPull.toUpperCase() === 'DIRECT') {
        delete next.providerProxyEnc
      } else if (matchesRedactedPlaceholder) {
        if (!next.providerProxyEnc && prev.providerProxy) {
          next.providerProxyEnc = await encryptProviderProxy(prev.providerProxy)
        }
      } else {
        next.providerProxyEnc = await encryptProviderProxy(rawPull)
      }
    } else if (!prev.providerProxyEnc && prev.providerProxy) {
      next.providerProxyEnc = await encryptProviderProxy(prev.providerProxy)
    }

    const clearingSub = Boolean(input.clearSubscription)
    const changingSub = !clearingSub && typeof input.subscriptionUrl === 'string' && Boolean(input.subscriptionUrl.trim())
    let newSubUrl: string | undefined

    if (clearingSub) {
      delete next.subscriptionEnc
      delete next.nodesDirty
      delete next.nodesVersion
    } else if (changingSub) {
      newSubUrl = validateSubscriptionUrl(input.subscriptionUrl!)
      next.subscriptionEnc = await encryptSubscription(newSubUrl)
      next.nodesDirty = true
    }

    if (!next.enabled) {
      await stopProcessUnlocked()
      cleanupMihomoDiskArtifacts({ removeProviders: true, removeCacheDb: clearingSub || changingSub })
      if (clearingSub || changingSub) clearNodesUnlocked()
      writeSettings(next)
      runtime.lastError = undefined
      return buildStatusViewAsync(next, clearingSub || changingSub ? [] : prevNodes)
    }

    // Validate core binary and fetch candidate subscription BEFORE stopping any running instance.
    const corePath = detectMihomoBinary(next.corePath)
    if (!corePath) {
      throw new Error('未找到有效的 mihomo 可执行文件（请在配置中指定路径，或安装到 resources/bin/mihomo.exe）')
    }

    const effectiveSubUrl = newSubUrl ?? (await decryptSubscription(next))
    if (!effectiveSubUrl) {
      throw new Error('尚未设置机场订阅链接')
    }
    const pullProxy = await decryptProviderProxy(next)

    const prevMeta = await readNodesWithMetaUnlocked().catch(() => ({ nodes: [] as MihomoProxyEntry[], version: undefined }))
    const versionMismatch = !prev.nodesVersion || prevMeta.version !== prev.nodesVersion
    let candidateNodes = prevNodes
    const mustFetch = Boolean(newSubUrl) || Boolean(prev.nodesDirty) || versionMismatch || prevNodes.length === 0
    if (mustFetch) {
      candidateNodes = await fetchSubscriptionNodes(effectiveSubUrl, pullProxy)
    }

    const nextNodesVersion = mustFetch ? randomBytes(12).toString('hex') : prev.nodesVersion
    const wasRunning = isRunning()
    const hadPrevNodes = existsSync(nodesStorePath())
    const rollbackConfigAndNodes = async (): Promise<void> => {
      // Restore live controller FIRST so a disk write failure never leaves swapped exits running.
      try {
        if (wasRunning && isRunning()) {
          await applyInMemoryReloadUnlocked(
            prev,
            prevNodes,
            corePath,
            { settings: next, nodes: candidateNodes },
            { nodesVersion: prev.nodesVersion }
          )
        } else if (wasRunning && !isRunning()) {
          await startFreshProcessUnlocked(prev, prevNodes, prev.nodesVersion)
          await reapplyBoundAccountPartitions(Object.keys(prev.bindings))
        } else if (!wasRunning && isRunning()) {
          await stopProcessUnlocked()
        }
      } catch {
        await stopProcessUnlocked().catch(() => undefined)
      }
      if (mustFetch) {
        try {
          if (hadPrevNodes) await writeNodesUnlocked(prevNodes, prev.nodesVersion)
          else clearNodesUnlocked()
        } catch {
          invalidateNodesCacheMemory()
        }
      }
      try {
        writeSettings(prev)
      } catch {
        // Keep original error; nodesVersion mismatch forces safe re-fetch on reboot.
      }
    }

    const canReuseProcess =
      wasRunning &&
      runtime.activeBasePort === next.basePort &&
      runtime.activeCorePath === corePath &&
      prev.interfaceName === next.interfaceName

    try {
      let markVerified: (() => Promise<void>) | undefined
      if (canReuseProcess) {
        markVerified = await applyInMemoryReloadUnlocked(
          next,
          candidateNodes,
          corePath,
          { settings: prev, nodes: prevNodes },
          { nodesVersion: nextNodesVersion, deferVerified: true }
        )
      } else {
        await startFreshProcessUnlocked(next, candidateNodes, nextNodesVersion)
      }
      if (mustFetch) {
        await writeNodesUnlocked(candidateNodes, nextNodesVersion)
        next.nodesVersion = nextNodesVersion
        cleanupMihomoDiskArtifacts({ removeProviders: true, removeCacheDb: Boolean(newSubUrl) })
      }
      delete next.nodesDirty
      writeSettings(next)
      if (markVerified) {
        await markVerified()
      } else {
        runtime.liveNodesVersion = next.nodesVersion
        await reapplyBoundAccountPartitions(Object.keys(next.bindings))
      }
    } catch (err) {
      await rollbackConfigAndNodes()
      runtime.lastError = redactSensitiveError(err, [newSubUrl, effectiveSubUrl, pullProxy, runtime.secret])
      throw new Error(runtime.lastError)
    }
    return buildStatusViewAsync(next, candidateNodes)
  })
}

export async function listMihomoNodes(): Promise<MihomoNodeItem[]> {
  return withMihomoLock(async () => {
    const settings = readSettings()
    const nodes = await readVerifiedNodesForSettingsUnlocked(settings).catch(() => [])
    return buildNodeItems(nodes, settings)
  })
}

export async function refreshMihomoSubscription(): Promise<{ status: MihomoStatusView; nodes: MihomoNodeItem[] }> {
  return withMihomoLock(async () => {
    const settings = readSettings()
    if (!settings.enabled) throw new Error('Mihomo 托管尚未启用')
    const subUrl = await decryptSubscription(settings)
    if (!subUrl) throw new Error('尚未设置机场订阅链接')
    const pullProxy = await decryptProviderProxy(settings)
    const prevNodes = await readVerifiedNodesForSettingsUnlocked(settings).catch(() =>
      runtime.liveNodes && runtime.liveNodesVersion === settings.nodesVersion ? runtime.liveNodes : []
    )

    const freshNodes = await fetchSubscriptionNodes(subUrl, pullProxy)
    const corePath = detectMihomoBinary(settings.corePath)
    if (!corePath) throw new Error('未找到有效的 mihomo 可执行文件')

    const wasRunning = isRunning()
    const hadPrevNodes = existsSync(nodesStorePath())
    const nextNodesVersion = randomBytes(12).toString('hex')
    try {
      let markVerified: (() => Promise<void>) | undefined
      if (wasRunning) {
        markVerified = await applyInMemoryReloadUnlocked(
          settings,
          freshNodes,
          corePath,
          { settings, nodes: prevNodes },
          { nodesVersion: nextNodesVersion, deferVerified: true }
        )
      } else {
        await startFreshProcessUnlocked(settings, freshNodes, nextNodesVersion)
      }
      await writeNodesUnlocked(freshNodes, nextNodesVersion)
      const cleaned: StoredMihomoSettings = { ...settings, nodesVersion: nextNodesVersion }
      delete cleaned.nodesDirty
      writeSettings(cleaned)
      if (markVerified) {
        await markVerified()
      } else {
        await reapplyBoundAccountPartitions(Object.keys(cleaned.bindings))
      }
    } catch (err) {
      try {
        if (wasRunning && isRunning()) {
          await applyInMemoryReloadUnlocked(
            settings,
            prevNodes,
            corePath,
            { settings, nodes: freshNodes },
            { nodesVersion: settings.nodesVersion }
          )
        } else if (wasRunning && !isRunning()) {
          await startFreshProcessUnlocked(settings, prevNodes, settings.nodesVersion)
          await reapplyBoundAccountPartitions(Object.keys(settings.bindings))
        } else if (!wasRunning && isRunning()) {
          await stopProcessUnlocked()
        }
      } catch {
        await stopProcessUnlocked().catch(() => undefined)
      }
      try {
        if (hadPrevNodes) await writeNodesUnlocked(prevNodes, settings.nodesVersion)
        else clearNodesUnlocked()
      } catch {
        invalidateNodesCacheMemory()
      }
      try {
        writeSettings(settings)
      } catch {
        // Keep original error; nodesVersion mismatch forces safe re-fetch on reboot.
      }
      runtime.lastError = redactSensitiveError(err, [subUrl, pullProxy, runtime.secret])
      throw new Error(runtime.lastError)
    }
    return {
      status: await buildStatusViewAsync(settings, freshNodes),
      nodes: buildNodeItems(freshNodes, settings)
    }
  })
}

export async function selectMihomoNodeForAccount(
  accountId: string,
  nodeName: string,
  applyAccountProxy: (accountId: string, config: MuseProxyConfig, managedMeta?: ManagedMihomoMeta) => Promise<void>
): Promise<{ status: MihomoStatusView; port: number }> {
  const cleanNode = nodeName.trim()
  if (!cleanNode) throw new Error('节点名不能为空')
  return withMihomoLock(async () => {
    const settings = readSettings()
    if (!settings.enabled) {
      throw new Error('请先在「设置 → 代理池」启用 Mihomo 订阅托管')
    }
    const corePath = detectMihomoBinary(settings.corePath)
    if (!corePath) {
      throw new Error('未找到有效的 mihomo 可执行文件')
    }
    const nodes = await readVerifiedNodesForSettingsUnlocked(settings)
    if (!nodes.some((n) => n.name === cleanNode)) {
      throw new Error(`未在当前订阅中找到节点：${cleanNode}`)
    }

    const prevSettingsSnapshot: StoredMihomoSettings = {
      ...settings,
      bindings: { ...settings.bindings }
    }
    const wasRunning = isRunning()
    const slot = allocateSlotForAccount(settings.bindings, accountId)
    const port = settings.basePort + slot - 1
    await assertPortUnclaimedByOtherAccounts(accountId, port)
    const needRestart = !wasRunning || slot > runtime.activeSlots || settings.basePort !== runtime.activeBasePort
    const nextSettings: StoredMihomoSettings = {
      ...settings,
      bindings: {
        ...settings.bindings,
        [accountId]: { slot, nodeName: cleanNode }
      }
    }

    const prevAccountProxy = (await listStoredAccountProxies()).find((x) => x.accountId === accountId)?.config
    const prevManagedMeta = prevSettingsSnapshot.bindings[accountId]
      ? {
          slot: prevSettingsSnapshot.bindings[accountId]!.slot,
          port: prevSettingsSnapshot.basePort + prevSettingsSnapshot.bindings[accountId]!.slot - 1
        }
      : undefined
    let accountProxyApplied = false

    const rollbackAll = async (): Promise<void> => {
      if (accountProxyApplied) {
        await applyAccountProxy(accountId, prevAccountProxy ?? { mode: 'direct' }, prevManagedMeta).catch(() => undefined)
      }
      try {
        if (wasRunning && isRunning()) {
          await applyInMemoryReloadUnlocked(
            prevSettingsSnapshot,
            nodes,
            corePath,
            { settings: nextSettings, nodes },
            { nodesVersion: prevSettingsSnapshot.nodesVersion }
          )
        } else if (wasRunning && !isRunning()) {
          // Expansion stopped the old core before the new core failed verification — restart previous working config.
          await startFreshProcessUnlocked(prevSettingsSnapshot, nodes, prevSettingsSnapshot.nodesVersion)
          await reapplyBoundAccountPartitions(Object.keys(prevSettingsSnapshot.bindings))
        } else if (!wasRunning && isRunning()) {
          await stopProcessUnlocked()
        }
      } catch (rbErr) {
        runtime.lastError = `回滚节点失败：${redactSensitiveError(rbErr, [runtime.secret])}`
        await stopProcessUnlocked().catch(() => undefined)
      }
      try {
        writeSettings(prevSettingsSnapshot)
      } catch {
        // Keep original error.
      }
    }

    try {
      await closeProxyDispatchersForPort(port)
      let markVerified: (() => Promise<void>) | undefined
      if (needRestart) {
        await startFreshProcessUnlocked(nextSettings, nodes, nextSettings.nodesVersion)
      } else {
        markVerified = await applyInMemoryReloadUnlocked(
          nextSettings,
          nodes,
          corePath,
          { settings: prevSettingsSnapshot, nodes },
          { nodesVersion: nextSettings.nodesVersion, deferVerified: true }
        )
      }
      await closeProxyDispatchersForPort(port)
      await applyAccountProxy(accountId, { mode: 'socks5', host: '127.0.0.1', port }, { slot, port })
      accountProxyApplied = true
      writeSettings(nextSettings)
      if (markVerified) {
        await markVerified()
      } else {
        await reapplyBoundAccountPartitions(Object.keys(nextSettings.bindings))
      }
    } catch (err) {
      // Covers reload, /proxies 503 verification, applyAccountProxy, AND final writeSettings failures.
      await rollbackAll()
      throw err
    }

    return { status: await buildStatusViewAsync(nextSettings, nodes), port }
  })
}

/** Release an account's managed binding while caller already holds `withMihomoLock`. Returns an async undo callback. */
export async function releaseMihomoBindingUnlocked(accountId: string): Promise<() => Promise<void>> {
  const settings = readSettings()
  if (!(accountId in settings.bindings)) {
    return async () => undefined
  }
  const prevBinding = settings.bindings[accountId]!
  const prevPort = settings.basePort + prevBinding.slot - 1
  const nextBindings = { ...settings.bindings }
  delete nextBindings[accountId]
  const next: StoredMihomoSettings = { ...settings, bindings: nextBindings }
  writeSettings(next)

  const corePath = detectMihomoBinary(next.corePath)
  const nodes = isRunning() ? await readVerifiedNodesForSettingsUnlocked(settings).catch(() => null) : []
  await closeProxyDispatchersForPort(prevPort)
  if (isRunning() && corePath) {
    if (nodes) {
      await applyInMemoryReloadUnlocked(
        next,
        nodes,
        corePath,
        { settings, nodes },
        { nodesVersion: next.nodesVersion }
      ).catch((err) => {
        runtime.lastError = redactSensitiveError(err, [runtime.secret])
      })
    } else {
      await stopProcessUnlocked()
      runtime.lastError = '节点缓存与已提交订阅版本不一致，已停止 Mihomo 以防错路由'
    }
  }
  await closeProxyDispatchersForPort(prevPort)

  return async () => {
    const restoreSettings = readSettings()
    const restored: StoredMihomoSettings = {
      ...restoreSettings,
      bindings: { ...restoreSettings.bindings, [accountId]: prevBinding }
    }
    writeSettings(restored)
    if (isRunning() && corePath && nodes) {
      await applyInMemoryReloadUnlocked(
        restored,
        nodes,
        corePath,
        { settings: restoreSettings, nodes },
        { nodesVersion: restored.nodesVersion }
      )
    }
  }
}

/** Release an account's managed binding (when switching to direct/manual/pool or deleting account). */
export async function releaseMihomoBinding(accountId: string): Promise<void> {
  await withMihomoLock(async () => {
    await releaseMihomoBindingUnlocked(accountId)
  })
}

export async function probeMihomoBindings(accountIds?: readonly string[]): Promise<Record<string, MuseProxyTestResult>> {
  const settings = readSettings()
  const filter = accountIds && accountIds.length > 0 ? new Set(accountIds) : null
  const targets = Object.entries(settings.bindings).filter(([id]) => !filter || filter.has(id))
  const entries = await runWithConcurrency(targets, async ([accountId, binding]) => {
    const port = settings.basePort + binding.slot - 1
    const result = await probeProxyUrl(`socks5h://127.0.0.1:${port}`)
    return [accountId, result] as const
  })
  return Object.fromEntries(entries)
}
