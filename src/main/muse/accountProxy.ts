/**
 * Per-account BotHub client egress proxy (not a Muse RPC).
 * Persist via Electron safeStorage; apply to session partition + Noise WSS agent.
 */
import { statSync } from "node:fs"
import { isIP } from 'node:net'
import { join } from "node:path"
import { domainToASCII } from 'node:url'
import { app, safeStorage, session as electronSession, type Session } from "electron"
import { HttpsProxyAgent } from "https-proxy-agent"
import { SocksProxyAgent } from "socks-proxy-agent"
import type { Agent } from "node:https"
import { partitionForAccount } from "../webContentsViewManager"
import { readJsonFile, writeJsonAtomic } from "../jsonFile"
import { rejectLinuxBasicTextBackend } from "../safeStorageGuard"
import { ensureLocalProxyBridge } from "../localProxyBridge"
import { remoteDnsProxyUrl } from "../proxyUrl"
import { probeProxyUrl, runWithConcurrency, type ProxyProbeOptions } from "../proxyHealthCheck"
import type { MuseProxyTestResult } from "@shared/ipc"
import { createMutex, planPoolAssignment, releasePoolSlot } from "@shared/proxyPool"

/** One lock for both proxy files: every change is read-modify-write across awaits. */
const withProxyStoreLock = createMutex()

export type MuseProxyMode = "direct" | "http" | "https" | "socks5" | "socks5h"

export interface MuseProxyConfig {
  mode: MuseProxyMode
  host?: string
  port?: number
  username?: string
  password?: string
}

export interface ManagedMihomoMeta {
  slot: number
  port: number
}

interface StoredEntry {
  enc: string
  /** null means a manually saved configuration; undefined is the legacy format. */
  poolItemId?: string | null
  /** Present when this account proxy was written by managed Mihomo so corrupt `mihomo-settings.json` fails closed. */
  managedMihomo?: ManagedMihomoMeta
}

type StoreFile = Record<string, StoredEntry>

function storePath(): string {
  return join(app.getPath("userData"), "muse-account-proxy.json")
}

interface StoreStamp {
  path: string
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
}

let storeCache: { stamp: StoreStamp; store: StoreFile } | undefined

function statStore(path: string): StoreStamp | undefined {
  try {
    const st = statSync(path, { bigint: true })
    return { path, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, ino: st.ino }
  } catch {
    return undefined
  }
}

function readStore(): StoreFile {
  const path = storePath()
  if (storeCache) {
    const stamp = statStore(path)
    const prev = storeCache.stamp
    if (stamp && stamp.path === prev.path && stamp.mtimeNs === prev.mtimeNs &&
        stamp.ctimeNs === prev.ctimeNs && stamp.size === prev.size && stamp.ino === prev.ino) {
      // Return a copy so read-modify-write callers never mutate the cached snapshot before writeStore commits.
      return { ...storeCache.store }
    }
  }
  const store = readJsonFile<StoreFile>(path, {}, (raw) => Boolean(raw) && typeof raw === "object" && !Array.isArray(raw))
  const stamp = statStore(path)
  storeCache = stamp ? { stamp, store: { ...store } } : undefined
  return store
}

function writeStore(store: StoreFile): void {
  storeCache = undefined
  writeJsonAtomic(storePath(), store)
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function formatHostForUrl(host: string): string {
  const clean = host.trim()
  if (clean.includes(":") && !clean.startsWith("[")) return `[${clean}]`
  return clean
}

function splitHostAndPort(
  hostPort: string,
  fallbackPort?: number
): { host: string; port: number; extraParts?: string[] } | null {
  const raw = hostPort.trim()
  if (!raw) return null

  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]")
    if (closeIdx <= 1) return null
    const host = raw.slice(0, closeIdx + 1)
    const rest = raw.slice(closeIdx + 1)
    if (!rest) {
      if (!fallbackPort) return null
      return { host, port: fallbackPort }
    }
    if (!rest.startsWith(":")) return null
    const afterColon = rest.slice(1).split(":")
    const port = Number(afterColon[0])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      host,
      port,
      extraParts: afterColon.length > 1 ? afterColon.slice(1) : undefined
    }
  }

  const parts = raw.split(":")
  if (parts.length === 1) {
    if (!fallbackPort) return null
    const host = parts[0]!.trim()
    if (!host) return null
    return { host, port: fallbackPort }
  }

  // `host:port` or `host:port:username:password`
  const host = parts[0]!.trim()
  const port = Number(parts[1])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    host,
    port,
    extraParts: parts.length > 2 ? parts.slice(2) : undefined
  }
}

/** Normalize and validate a proxy config input (exposed for unified port-ownership checks). */
export function normalizeProxyConfig(cfg: MuseProxyConfig | null | undefined): MuseProxyConfig {
  return normalize(cfg)
}

/** List all readable stored account proxy configs for cross-module port-ownership checks. */
export async function listStoredAccountProxies(): Promise<Array<{ accountId: string; config: MuseProxyConfig }>> {
  const ids = Object.keys(readStore())
  const out: Array<{ accountId: string; config: MuseProxyConfig }> = []
  for (const accountId of ids) {
    try {
      const config = await loadProxyConfig(accountId)
      if (config.mode !== "direct") out.push({ accountId, config })
    } catch {
      // Skip unreadable entries (fail-closed guard already blocks them).
    }
  }
  return out
}

function normalize(cfg: MuseProxyConfig | null | undefined): MuseProxyConfig {
  if (!cfg || cfg.mode === "direct") return { mode: "direct" }
  const rawHost = (cfg.host || "").trim()

  // If the user pasted a full URL (`https://user:pass@host:port`) or `host:port:user:pass`
  // into the single-account Host input, honor the scheme (`https` stays `https`) and credentials.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) || (!cfg.port && rawHost.includes(":"))) {
    const parsed = parseProxyLine(rawHost, cfg.mode)
    if (parsed && parsed.mode !== "direct" && parsed.host && parsed.port) {
      const explicitPort = Number(cfg.port)
      const validExplicitPort = Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
      return {
        mode: /^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) ? parsed.mode : cfg.mode,
        host: parsed.host,
        port: /^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) ? parsed.port : validExplicitPort ? explicitPort : parsed.port,
        username: cfg.username?.trim() || parsed.username?.trim() || undefined,
        password: cfg.password || parsed.password || undefined
      }
    }
  }

  const host = rawHost
  // A bare host must not be able to introduce URL userinfo, a path, or another port.
  if ((host.includes(':') && isIP(host.replace(/^\[|\]$/g, '')) !== 6) || /[\s/@\\?#]/.test(host)) {
    throw new Error('Invalid proxy host')
  }
  const rawPort = cfg.port ?? (cfg.mode === 'https' ? 443 : cfg.mode === 'http' ? 80 : undefined)
  const port = Number(rawPort)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Proxy host and port (1–65535) are required")
  }
  return {
    mode: cfg.mode,
    host,
    port,
    username: cfg.username?.trim() || undefined,
    password: cfg.password || undefined
  }
}

function proxyIdentity(cfg: MuseProxyConfig): string {
  const rawHost = cfg.host?.trim().toLowerCase() ?? ''
  const address = rawHost.replace(/^\[|\]$/g, '')
  const host = isIP(address) === 6 && !address.includes('%')
    ? new URL(`http://[${address}]`).hostname
    : /^[\p{L}\p{N}\p{M}_.-]+$/u.test(rawHost)
      ? (domainToASCII(rawHost) || rawHost).replace(/\.$/, '')
      : rawHost
  return JSON.stringify([cfg.mode, host, cfg.port, cfg.username])
}

/** Public view never returns the password; only whether one is stored. */
export type MuseProxyView = {
  mode: MuseProxyMode
  host?: string
  port?: number
  username?: string
  hasPassword: boolean
}

/** A proxy is configured but cannot be read (keychain/safeStorage). Never go direct silently. */
export class ProxyConfigUnreadableError extends Error {
  constructor(detail?: string) {
    super(`代理配置无法读取（系统钥匙串/加密不可用${detail ? `：${detail}` : ""}），已阻止直连；请重新保存该账号的代理`)
    this.name = "ProxyConfigUnreadableError"
  }
}

/** Unreachable proxy used to block a partition whose real proxy cannot be read. */
const BLOCKING_PROXY_RULE = "http://127.0.0.1:9"

const DECRYPTED_CONFIG_CACHE_LIMIT = 256
const decryptedConfigCache = new Map<string, { enc: string; config: MuseProxyConfig }>()

/** Optional guard wired by `mihomoManager` so bound accounts fail closed on missing/corrupt proxy store or stopped core. */
export interface ManagedProxyGuard {
  hasBoundAccount(accountId: string): boolean
  getBoundAccountIds(): string[]
  assertAccountProxyReady(accountId: string, cfg: MuseProxyConfig, managedMeta?: ManagedMihomoMeta): void
}

let managedProxyGuard: ManagedProxyGuard | undefined
const quarantinedPoolIds = new Set<string>()

export function setManagedProxyGuard(guard: ManagedProxyGuard | undefined): void {
  managedProxyGuard = guard
}

export function getManagedMihomoMeta(accountId: string): ManagedMihomoMeta | undefined {
  return readStore()[accountId]?.managedMihomo
}

export interface SaveProxyConfigOptions {
  /** Runs after persisting `muse-account-proxy.json` and BEFORE updating the Electron partition. May return an undo callback. */
  beforePartitionApply?: (accountId: string, cfg: MuseProxyConfig) => Promise<void | (() => Promise<void>)>
  /** Runs after applying the Electron partition (e.g. persisting pool ownership). Failures roll back store, binding, and partition. */
  afterPartitionApply?: (accountId: string, cfg: MuseProxyConfig) => Promise<void>
  /** Skip managed-Mihomo readiness check when the caller owns the binding transition. */
  skipManagedGuard?: boolean
  /** Mark this entry as owned by a managed Mihomo slot (cleared on manual/direct/pool saves unless explicitly passed). */
  managedMihomo?: ManagedMihomoMeta
}

export async function loadProxyConfig(accountId: string): Promise<MuseProxyConfig> {
  const entry = readStore()[accountId]
  if (!entry?.enc) {
    decryptedConfigCache.delete(accountId)
    if (managedProxyGuard?.hasBoundAccount(accountId)) {
      throw new ProxyConfigUnreadableError("托管节点绑定仍在，但账号代理记录缺失或已损坏")
    }
    return { mode: "direct" }
  }
  let available = false
  try {
    available = await safeStorage.isAsyncEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw new ProxyConfigUnreadableError()
  const cached = decryptedConfigCache.get(accountId)
  if (cached && cached.enc === entry.enc) return { ...cached.config }
  try {
    const decrypted = await safeStorage.decryptStringAsync(Buffer.from(entry.enc, "base64"))
    const config = normalize(JSON.parse(decrypted.result) as MuseProxyConfig)
    decryptedConfigCache.delete(accountId)
    decryptedConfigCache.set(accountId, { enc: entry.enc, config })
    if (decryptedConfigCache.size > DECRYPTED_CONFIG_CACHE_LIMIT) {
      decryptedConfigCache.delete(decryptedConfigCache.keys().next().value!)
    }
    return { ...config }
  } catch {
    // Never attach the underlying parser/decrypt message: on Node 24 `JSON.parse` errors echo a
    // snippet of the decrypted proxy plaintext (which may carry credentials), and this error
    // propagates to local UI and to external Dispatch MCP callers.
    throw new ProxyConfigUnreadableError()
  }
}

export async function getProxyView(accountId: string): Promise<MuseProxyView> {
  const cfg = await loadProxyConfig(accountId)
  if (cfg.mode === "direct") return { mode: "direct", hasPassword: false }
  return {
    mode: cfg.mode,
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    hasPassword: Boolean(cfg.password)
  }
}

export async function saveProxyConfig(
  accountId: string,
  input: MuseProxyConfig,
  options?: SaveProxyConfigOptions
): Promise<MuseProxyView> {
  return withProxyStoreLock(() => saveProxyConfigUnlocked(accountId, input, null, options))
}

async function saveProxyConfigUnlocked(
  accountId: string,
  input: MuseProxyConfig,
  poolItemId: string | null = null,
  options?: SaveProxyConfigOptions
): Promise<MuseProxyView> {
  const next = normalize(input)
  const store = readStore()
  const prevEntry = store[accountId]
  const prevCached = decryptedConfigCache.get(accountId)
  const prevCfg = prevEntry?.enc ? await loadProxyConfig(accountId).catch(() => null) : null

  const restorePrev = (): boolean => {
    try {
      const rollbackStore = readStore()
      if (prevEntry) rollbackStore[accountId] = prevEntry
      else delete rollbackStore[accountId]
      writeStore(rollbackStore)
      if (prevCached) decryptedConfigCache.set(accountId, prevCached)
      else decryptedConfigCache.delete(accountId)
      return true
    } catch {
      // Preserve the original failure when disk rollback also fails.
      return false
    }
  }

  const rollbackApplied = async (
    undoBeforeApply: void | (() => Promise<void>),
    partitionModified: boolean
  ): Promise<boolean> => {
    let ok = true
    if (typeof undoBeforeApply === "function") {
      try {
        await undoBeforeApply()
      } catch {
        ok = false
      }
    }
    const storeRestored = restorePrev()
    if (!storeRestored) ok = false
    if (partitionModified) {
      if (ok) {
        await applyProxyToPartition(accountId, prevCfg ?? { mode: "direct" }, { skipManagedGuard: true }).catch(
          async () => {
            ok = false
            await blockAccountPartition(accountId).catch(() => undefined)
          }
        )
      } else {
        await blockAccountPartition(accountId).catch(() => undefined)
      }
    }
    return ok
  }

  let undoBeforeApply: void | (() => Promise<void>) = undefined
  if (next.mode === "direct") {
    delete store[accountId]
    writeStore(store)
    let partitionApplied = false
    try {
      undoBeforeApply = await options?.beforePartitionApply?.(accountId, next)
      await applyProxyToPartition(accountId, next, { skipManagedGuard: options?.skipManagedGuard ?? true })
      partitionApplied = true
      await options?.afterPartitionApply?.(accountId, next)
    } catch (err) {
      await rollbackApplied(undoBeforeApply, partitionApplied)
      throw err
    }
    return { mode: "direct", hasPassword: false }
  }
  // A blank password in the editor can retain credentials for the same proxy identity.
  if (!next.password && poolItemId === null) {
    if (prevCfg?.password && proxyIdentity(prevCfg) === proxyIdentity(next)) next.password = prevCfg.password
  }
  rejectLinuxBasicTextBackend(safeStorage)
  const available = await safeStorage.isAsyncEncryptionAvailable()
  if (!available) {
    throw new Error("safeStorage encryption unavailable; refusing to store proxy credentials in plaintext")
  }
  const enc = await safeStorage.encryptStringAsync(JSON.stringify(next))
  store[accountId] = {
    enc: enc.toString("base64"),
    poolItemId,
    ...(options?.managedMihomo ? { managedMihomo: options.managedMihomo } : {})
  }
  writeStore(store)
  let partitionApplied = false
  try {
    undoBeforeApply = await options?.beforePartitionApply?.(accountId, next)
    await applyProxyToPartition(accountId, next, { skipManagedGuard: options?.skipManagedGuard ?? true })
    partitionApplied = true
    await options?.afterPartitionApply?.(accountId, next)
  } catch (err) {
    const rolledBack = await rollbackApplied(undoBeforeApply, partitionApplied)
    if (!rolledBack && poolItemId) {
      quarantinedPoolIds.add(poolItemId)
    }
    throw err
  }
  return {
    mode: next.mode,
    host: next.host,
    port: next.port,
    username: next.username,
    hasPassword: Boolean(next.password)
  }
}

export async function clearProxyConfig(accountId: string): Promise<void> {
  await withProxyStoreLock(() => saveProxyConfigUnlocked(accountId, { mode: "direct" }))
}

export function buildAccountProxyUrl(cfg: MuseProxyConfig): string | null {
  if (cfg.mode === "direct" || !cfg.host || !cfg.port) return null
  const auth =
    cfg.username && cfg.password
      ? `${encodeURIComponent(cfg.username)}:${encodeURIComponent(cfg.password)}@`
      : cfg.username
        ? `${encodeURIComponent(cfg.username)}@`
        : ""
  const host = formatHostForUrl(cfg.host)
  return `${cfg.mode}://${auth}${host}:${cfg.port}`
}

/**
 * Resolve the per-account proxy URL string (`http://...`, `https://...`, `socks5://...`, `socks5h://...`)
 * for Node-side `proxyFetch` / `proxyWsAgent` callers (Grok, Dot, Hermes, etc.).
 * Throws `ProxyConfigUnreadableError` if a proxy is configured on disk yet
 * `safeStorage` cannot decrypt it — never silently falls back to direct.
 */
export async function loadAccountProxyUrl(accountId: string): Promise<string | undefined> {
  const cfg = await loadProxyConfig(accountId)
  const managedMeta = readStore()[accountId]?.managedMihomo
  managedProxyGuard?.assertAccountProxyReady(accountId, cfg, managedMeta)
  return buildAccountProxyUrl(cfg) ?? undefined
}

async function resolvePartitionProxyRules(cfg: MuseProxyConfig): Promise<string | null> {
  if (cfg.mode === "direct" || !cfg.host || !cfg.port) return null

  const hasAuth = Boolean(cfg.username || cfg.password)
  // Chromium's session.setProxy neither supports RFC 1929 SOCKS5 auth nor extracts
  // `user:pass@` from proxyRules, and HTTPS proxies need HTTP/1.1 ALPN CONNECT over TLS.
  // Route `https://` proxies and any authenticated proxy via a loopback-only local bridge.
  if (cfg.mode === "https" || hasAuth) {
    return ensureLocalProxyBridge({
      mode: cfg.mode,
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      password: cfg.password
    })
  }

  const host = formatHostForUrl(cfg.host)
  // Chromium's `socks5://` already performs remote DNS resolution on the SOCKS5 proxy,
  // whereas `socks5h://` is not a recognized scheme in Chromium's proxy string parser.
  const scheme = cfg.mode === "socks5h" ? "socks5" : cfg.mode
  return `${scheme}://${host}:${cfg.port}`
}

async function closePartitionConnections(ses: Electron.Session): Promise<void> {
  if (typeof ses.closeAllConnections === "function") {
    await ses.closeAllConnections().catch(() => undefined)
  }
}

/** Force-close keep-alive sockets for an account partition (e.g. node swap on the same port). */
export async function closeAccountPartitionConnections(accountId: string): Promise<void> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  await closePartitionConnections(ses)
}

interface PartitionProxyState {
  lock: ReturnType<typeof createMutex>
  applied?: string | null
}

const partitionProxies = new WeakMap<Session, PartitionProxyState>()

function partitionProxyState(ses: Session): PartitionProxyState {
  let state = partitionProxies.get(ses)
  if (!state) {
    state = { lock: createMutex() }
    partitionProxies.set(ses, state)
  }
  return state
}

async function setPartitionProxyRules(ses: Session, proxyState: PartitionProxyState, rules: string | null): Promise<void> {
  // Setting unchanged rules and closing the session would abort concurrent
  // requests and Hark's live response stream on this same partition.
  if (proxyState.applied === rules) return
  await ses.setProxy(rules
    ? { proxyRules: rules, proxyBypassRules: rules === BLOCKING_PROXY_RULE ? "" : "<local>" }
    : { mode: "system" })
  await closePartitionConnections(ses)
  proxyState.applied = rules
}

/** Fail-closed block an account partition (e.g. when its managed Mihomo core exits or fails verification). */
export async function blockAccountPartition(accountId: string): Promise<void> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const proxyState = partitionProxyState(ses)
  await proxyState.lock(() => setPartitionProxyRules(ses, proxyState, BLOCKING_PROXY_RULE))
}

export async function applyProxyToPartition(
  accountId: string,
  cfg?: MuseProxyConfig,
  options?: { skipManagedGuard?: boolean }
): Promise<void> {
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const proxyState = partitionProxyState(ses)
  await proxyState.lock(async () => {
    let rules: string | null
    try {
      const resolved = cfg ?? await loadProxyConfig(accountId)
      if (!options?.skipManagedGuard) {
        const managedMeta = readStore()[accountId]?.managedMihomo
        managedProxyGuard?.assertAccountProxyReady(accountId, resolved, managedMeta)
      }
      rules = await resolvePartitionProxyRules(resolved)
    } catch (error) {
      // An unreadable or unusable configured proxy must not fall back to direct.
      await setPartitionProxyRules(ses, proxyState, BLOCKING_PROXY_RULE)
      throw error
    }
    await setPartitionProxyRules(ses, proxyState, rules)
  })
}

/** Node `ws` / HTTPS agent for Noise WSS (session.setProxy does not cover Node ws). */
export async function createProxyAgent(accountId: string): Promise<Agent | undefined> {
  const cfg = await loadProxyConfig(accountId)
  const managedMeta = readStore()[accountId]?.managedMihomo
  managedProxyGuard?.assertAccountProxyReady(accountId, cfg, managedMeta)
  const url = buildAccountProxyUrl(cfg)
  if (!url) return undefined
  if (cfg.mode === "http" || cfg.mode === "https") return new HttpsProxyAgent(url) as unknown as Agent
  return new SocksProxyAgent(remoteDnsProxyUrl(url)) as unknown as Agent
}

export interface MuseProxyPoolItemView {
  id: string
  mode: Exclude<MuseProxyMode, "direct">
  host: string
  port: number
  username?: string
  hasPassword: boolean
  assignedAccountId?: string
}

interface StoredPoolItem {
  id: string
  enc: string
  assignedAccountId?: string
}

function poolStorePath(): string {
  return join(app.getPath("userData"), "muse-proxy-pool.json")
}

function readPoolStore(): StoredPoolItem[] {
  return readJsonFile<StoredPoolItem[]>(poolStorePath(), [], Array.isArray)
}

function writePoolStore(list: StoredPoolItem[]): void {
  writeJsonAtomic(poolStorePath(), list)
}

/** Parse one proxy line (`https://u:p@h:p`, `socks5://u:p@h:p`, `http://h:p`, `h:p:u:p`, `h:p`). */
export function parseProxyLine(
  line: string,
  defaultMode: Exclude<MuseProxyMode, "direct"> = "socks5"
): MuseProxyConfig | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith("#")) return null

  const schemeMatch = /^(https?|socks5h?|socks):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1]!.toLowerCase()
    const mode: Exclude<MuseProxyMode, "direct"> =
      rawScheme === "https"
        ? "https"
        : rawScheme === "http"
          ? "http"
          : rawScheme === "socks5h"
            ? "socks5h"
            : "socks5"
    const rest = schemeMatch[2]!.replace(/[/?#].*$/, "")
    const atIdx = rest.lastIndexOf("@")
    const hostPortPart = atIdx >= 0 ? rest.slice(atIdx + 1) : rest
    const authPart = atIdx >= 0 ? rest.slice(0, atIdx) : ""
    const defaultPort = mode === "https" ? 443 : mode === "http" ? 80 : undefined
    const parsedHostPort = splitHostAndPort(hostPortPart, defaultPort)
    if (!parsedHostPort) return null

    let username: string | undefined
    let password: string | undefined
    if (authPart) {
      const cIdx = authPart.indexOf(":")
      if (cIdx >= 0) {
        username = safeDecodeURIComponent(authPart.slice(0, cIdx))
        password = safeDecodeURIComponent(authPart.slice(cIdx + 1))
      } else {
        username = safeDecodeURIComponent(authPart)
      }
    } else if (parsedHostPort.extraParts && parsedHostPort.extraParts.length > 0) {
      // Vendor format with scheme: `https://gate.provider.com:7000:user:pass`
      username = safeDecodeURIComponent(parsedHostPort.extraParts[0]?.trim() ?? "")
      password =
        parsedHostPort.extraParts.length > 1
          ? safeDecodeURIComponent(parsedHostPort.extraParts.slice(1).join(":"))
          : undefined
    }
    return {
      mode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  // `user:pass@host:port` without scheme
  if (trimmed.includes("@")) {
    const atIdx = trimmed.lastIndexOf("@")
    const authPart = trimmed.slice(0, atIdx)
    const hostPort = trimmed.slice(atIdx + 1)
    const parsedHostPort = splitHostAndPort(hostPort)
    if (!parsedHostPort) return null
    const cIdx = authPart.indexOf(":")
    const username = cIdx >= 0 ? safeDecodeURIComponent(authPart.slice(0, cIdx)).trim() : safeDecodeURIComponent(authPart).trim()
    const password = cIdx >= 0 ? safeDecodeURIComponent(authPart.slice(cIdx + 1)) : undefined
    return {
      mode: defaultMode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  // `host:port` or `host:port:user:pass` (including `[::1]:1080`)
  const parsedHostPort = splitHostAndPort(trimmed)
  if (parsedHostPort) {
    const username = parsedHostPort.extraParts?.[0]?.trim() || undefined
    const password =
      parsedHostPort.extraParts && parsedHostPort.extraParts.length > 1
        ? parsedHostPort.extraParts.slice(1).join(":")
        : undefined
    return {
      mode: defaultMode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username,
      password
    }
  }
  return null
}

async function decryptPoolItem(item: StoredPoolItem): Promise<MuseProxyConfig | null> {
  try {
    const available = await safeStorage.isAsyncEncryptionAvailable()
    if (!available) return null
    const dec = await safeStorage.decryptStringAsync(Buffer.from(item.enc, "base64"))
    return normalize(JSON.parse(dec.result) as MuseProxyConfig)
  } catch {
    return null
  }
}

async function clearPoolConfigUnlocked(accountId: string, slot: StoredPoolItem): Promise<void> {
  const entry = readStore()[accountId]
  if (!entry) return
  if (entry.poolItemId === undefined) {
    const config = await loadProxyConfig(accountId).catch(() => null)
    const poolConfig = await decryptPoolItem(slot)
    if (!config || !poolConfig || proxyIdentity(config) !== proxyIdentity(poolConfig) || config.password !== poolConfig.password) return
  } else if (entry.poolItemId !== slot.id) {
    return
  }
  await saveProxyConfigUnlocked(accountId, { mode: 'direct' })
}

export async function listProxyPool(): Promise<MuseProxyPoolItemView[]> {
  const list = readPoolStore()
  const out: MuseProxyPoolItemView[] = []
  for (const item of list) {
    const cfg = await decryptPoolItem(item)
    if (!cfg || cfg.mode === "direct" || !cfg.host || !cfg.port) continue
    out.push({
      id: item.id,
      mode: cfg.mode,
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      hasPassword: Boolean(cfg.password),
      assignedAccountId: item.assignedAccountId
    })
  }
  return out
}

export async function importProxyPool(
  rawText: string,
  defaultMode: Exclude<MuseProxyMode, "direct"> = "socks5"
): Promise<{ added: number; total: number; items: MuseProxyPoolItemView[] }> {
  rejectLinuxBasicTextBackend(safeStorage)
  const available = await safeStorage.isAsyncEncryptionAvailable()
  if (!available) {
    throw new Error("safeStorage encryption unavailable")
  }
  const added = await withProxyStoreLock(() => importIntoPoolUnlocked(rawText, defaultMode))
  const items = await listProxyPool()
  return { added, total: items.length, items }
}

async function importIntoPoolUnlocked(
  rawText: string,
  defaultMode: Exclude<MuseProxyMode, "direct">
): Promise<number> {
  const existing = readPoolStore()
  const existingConfigs = await Promise.all(existing.map(decryptPoolItem))
  const seenKeys = new Set(
    existingConfigs
      .filter((c): c is MuseProxyConfig => Boolean(c && c.host && c.port))
      .map(proxyIdentity)
  )

  let added = 0
  for (const line of rawText.split(/\r?\n/)) {
    const parsed = parseProxyLine(line, defaultMode)
    if (!parsed || parsed.mode === "direct" || !parsed.host || !parsed.port) continue
    const key = proxyIdentity(normalize(parsed))
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const enc = await safeStorage.encryptStringAsync(JSON.stringify(parsed))
    existing.push({
      id: `px_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      enc: enc.toString("base64")
    })
    added += 1
  }
  writePoolStore(existing)
  return added
}

export async function removeProxyPoolItem(id: string): Promise<MuseProxyPoolItemView[]> {
  await withProxyStoreLock(() => writePoolStore(readPoolStore().filter((x) => x.id !== id)))
  return listProxyPool()
}

export async function clearProxyPool(): Promise<MuseProxyPoolItemView[]> {
  await withProxyStoreLock(() => writePoolStore([]))
  return []
}

/**
 * Match 1 proxy from the pool to each accountId in `accountIds` (1-to-1).
 * Accounts that already have a pool proxy keep it; unassigned accounts get the
 * next free pool proxy (or stay on current setting if pool is smaller than accounts).
 */
export async function assignProxyPoolToAccounts(
  accountIds: string[],
  onAssigned?: (accountId: string) => Promise<void>,
  keep?: (accountId: string) => boolean,
  pauseAccount?: (accountId: string) => () => void,
  onAfterAssign?: (accountId: string, cfg: MuseProxyConfig) => Promise<void | (() => Promise<void>)>,
  validateConfig?: (accountId: string, cfg: MuseProxyConfig) => void
): Promise<{ assignedCount: number; items: MuseProxyPoolItemView[] }> {
  const configured = await withProxyStoreLock(async () => {
    const pool = readPoolStore()
    if (pool.length === 0 || accountIds.length === 0) return { changed: new Set<string>(), assignedCount: 0 }
    // Pool exhausted → the account keeps its current setting (no sharing).
    const plan = planPoolAssignment(pool, accountIds, keep)
    const plannedOwners = new Map(plan.pool.map((slot) => [slot.id, slot.assignedAccountId]))
    const persistedSlots = new Map(pool.map((slot) => [slot.id, slot]))
    const changed = new Set<string>()
    let assignedCount = 0
    for (const slot of pool) {
      const accountId = slot.assignedAccountId
      if (!accountId || accountId === plannedOwners.get(slot.id)) continue
      const resume = pauseAccount?.(accountId)
      try {
        await clearPoolConfigUnlocked(accountId, slot)
        slot.assignedAccountId = undefined
        writePoolStore(pool)
        changed.add(accountId)
      } finally {
        resume?.()
      }
    }
    for (const { accountId, slot } of plan.assigned) {
      let chosenSlot = slot
      let cfg = await decryptPoolItem(chosenSlot)
      if (validateConfig) {
        let valid = false
        const candidates = [
          slot,
          ...plan.pool.filter((candidate) => !candidate.assignedAccountId && candidate.id !== slot.id)
        ]
        for (const candidate of candidates) {
          const candidateCfg = candidate.id === slot.id ? cfg : await decryptPoolItem(candidate)
          if (!candidateCfg || candidateCfg.mode === "direct") continue
          try {
            validateConfig(accountId, candidateCfg)
            chosenSlot = candidate
            cfg = candidateCfg
            valid = true
            break
          } catch {
            // Skip pool entries colliding with managed Mihomo ports and try the next free slot.
          }
        }
        if (!valid) continue
        if (chosenSlot.id !== slot.id) {
          slot.assignedAccountId = undefined
          chosenSlot.assignedAccountId = accountId
        }
      }
      if (cfg && cfg.mode !== "direct") {
        if (quarantinedPoolIds.has(chosenSlot.id)) continue
        const resume = pauseAccount?.(accountId)
        try {
          const targetSlot = persistedSlots.get(chosenSlot.id)!
          const prevOwner = targetSlot.assignedAccountId
          await saveProxyConfigUnlocked(accountId, cfg, chosenSlot.id, {
            beforePartitionApply: onAfterAssign,
            skipManagedGuard: true,
            afterPartitionApply: async () => {
              targetSlot.assignedAccountId = accountId
              try {
                writePoolStore(pool)
              } catch (err) {
                targetSlot.assignedAccountId = prevOwner
                throw err
              }
            }
          })
          changed.add(accountId)
          assignedCount++
        } finally {
          resume?.()
        }
      }
    }
    return { changed, assignedCount }
  })
  for (const accountId of configured.changed) await onAssigned?.(accountId)
  return { assignedCount: configured.assignedCount, items: await listProxyPool() }
}

/** Give an account's pool proxy back (failed/cancelled login) and drop its config. */
export async function releaseProxyPoolAccount(accountId: string): Promise<void> {
  await withProxyStoreLock(async () => {
    const pool = readPoolStore()
    const held = pool.filter((slot) => slot.assignedAccountId === accountId)
    if (!held.length) return
    for (const slot of held) await clearPoolConfigUnlocked(accountId, slot)
    writePoolStore(releasePoolSlot(pool, accountId))
  })
}

/**
 * Test connectivity & latency for an account's saved proxy or an unsaved draft config.
 * When `draft` omits `password` for the same proxy identity already saved on `accountId`,
 * the stored password is reused in memory without returning it to the renderer.
 */
export async function testAccountProxy(
  accountId: string,
  draft?: MuseProxyConfig,
  opts?: ProxyProbeOptions
): Promise<MuseProxyTestResult> {
  try {
    let resolved: MuseProxyConfig
    if (draft) {
      resolved = normalize(draft)
      if (resolved.mode !== "direct" && !resolved.password) {
        const prev = await loadProxyConfig(accountId).catch(() => null)
        if (prev?.password && proxyIdentity(prev) === proxyIdentity(resolved)) {
          resolved = { ...resolved, password: prev.password }
        }
      }
    } else {
      resolved = await loadProxyConfig(accountId)
    }
    const proxyUrl = buildAccountProxyUrl(resolved) ?? undefined
    return await probeProxyUrl(proxyUrl, opts)
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: Date.now()
    }
  }
}

/**
 * Test availability & latency for all (or selected) items in the encrypted proxy pool.
 */
export async function testProxyPoolItems(
  ids?: readonly string[],
  opts?: ProxyProbeOptions
): Promise<Record<string, MuseProxyTestResult>> {
  const pool = readPoolStore()
  const filter = ids && ids.length > 0 ? new Set(ids) : null
  const targets = filter ? pool.filter((item) => filter.has(item.id)) : pool
  const entries = await runWithConcurrency(targets, async (slot) => {
    const cfg = await decryptPoolItem(slot)
    if (!cfg || cfg.mode === "direct" || !cfg.host || !cfg.port) {
      return [
        slot.id,
        {
          ok: false,
          error: "代理配置无法解密或无效（请检查系统钥匙串）",
          checkedAt: Date.now()
        } satisfies MuseProxyTestResult
      ] as const
    }
    const proxyUrl = buildAccountProxyUrl(cfg) ?? undefined
    const result = await probeProxyUrl(proxyUrl, opts)
    return [slot.id, result] as const
  })
  return Object.fromEntries(entries)
}

/**
 * Apply every stored account proxy before any window or request runs.
 * Partitions start direct after a restart; Hark (no connect step) used to
 * stay direct until the proxy was saved again.
 */
export async function applyAllStoredProxies(log: (msg: string, err: unknown) => void = console.warn): Promise<void> {
  const idSet = new Set<string>()
  try {
    for (const id of Object.keys(readStore())) idSet.add(id)
  } catch (err) {
    log("[proxy] proxy store unreadable at startup", err)
  }
  for (const id of managedProxyGuard?.getBoundAccountIds() ?? []) {
    idSet.add(id)
  }
  const ids = [...idSet]
  if (ids.length === 0) return
  // Fail closed first (no decryption needed), so a slow keychain prompt
  // never lets the first requests out with the real IP.
  await Promise.all(
    ids.map((id) => {
      const ses = electronSession.fromPartition(partitionForAccount(id))
      const proxyState = partitionProxyState(ses)
      return proxyState
        .lock(() => setPartitionProxyRules(ses, proxyState, BLOCKING_PROXY_RULE))
        .catch((err: unknown) => log(`[proxy] ${id} not blocked`, err))
    })
  )
  await Promise.all(
    ids.map((id) => applyProxyToPartition(id).catch((err) => log(`[proxy] ${id} not applied`, err)))
  )
}
