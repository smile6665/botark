/**
 * Managed Mihomo sidecar for per-account airport node selection.
 * Exposes loopback-only mixed listeners (127.0.0.1:basePort+slot-1) mapped 1-to-1
 * to `select` groups (`MUSE-1..N`), keeping accountProxy's fail-closed model intact.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, Socket } from 'node:net'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { app, safeStorage } from 'electron'
import { stringify as stringifyYaml } from 'yaml'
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
import { rejectLinuxBasicTextBackend } from '../safeStorageGuard'
import type { MuseProxyConfig } from './accountProxy'

export const DEFAULT_MIHOMO_BASE_PORT = 18101
export const DEFAULT_MIN_MIHOMO_SLOTS = 4
export const DEFAULT_MIHOMO_PROVIDER_PROXY = 'DIRECT'
export const DEFAULT_MIHOMO_EXCLUDE_FILTER = '(?i)剩余流量|套餐到期|官网|距离下次重置'

const VIRTUAL_IFACE_RE =
  /tun|tap|tailscale|wireguard|wintun|clash|karing|vethernet|virtual|vmware|vbox|hyper-v|docker|wsl|bluetooth|teredo|isatap|npcap/i

interface StoredBinding {
  slot: number
  nodeName?: string
}

interface StoredMihomoSettings {
  enabled: boolean
  corePath?: string
  subscriptionEnc?: string
  basePort: number
  interfaceName?: string
  providerProxy: string
  bindings: Record<string, StoredBinding>
}

interface RuntimeState {
  proc?: ChildProcess
  controllerPort?: number
  secret?: string
  activeSlots: number
  activeBasePort: number
  activeCorePath?: string
  coreVersion?: string
  nodeCount: number
  lastError?: string
  stderrTail: string[]
}

const withMihomoLock = createMutex()
const runtime: RuntimeState = {
  activeSlots: DEFAULT_MIN_MIHOMO_SLOTS,
  activeBasePort: DEFAULT_MIHOMO_BASE_PORT,
  nodeCount: 0,
  stderrTail: []
}

function settingsPath(): string {
  return join(app.getPath('userData'), 'mihomo-settings.json')
}

function mihomoDir(): string {
  return join(app.getPath('userData'), 'mihomo')
}

function mihomoConfigPath(): string {
  return join(mihomoDir(), 'config.yaml')
}

function mihomoPidPath(): string {
  return join(mihomoDir(), 'mihomo.pid')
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
      if (!Number.isInteger(slot) || slot < 1 || slot > 64) continue
      const nodeName = typeof entry.nodeName === 'string' && entry.nodeName.trim() ? entry.nodeName : undefined
      bindings[accountId] = { slot, ...(nodeName ? { nodeName } : {}) }
    }
  }
  return {
    enabled: Boolean(raw.enabled),
    ...(typeof raw.corePath === 'string' && raw.corePath.trim() ? { corePath: raw.corePath.trim() } : {}),
    ...(typeof raw.subscriptionEnc === 'string' && raw.subscriptionEnc ? { subscriptionEnc: raw.subscriptionEnc } : {}),
    basePort,
    ...(typeof raw.interfaceName === 'string' && raw.interfaceName.trim()
      ? { interfaceName: raw.interfaceName.trim() }
      : {}),
    providerProxy:
      typeof raw.providerProxy === 'string' && raw.providerProxy.trim()
        ? raw.providerProxy.trim()
        : DEFAULT_MIHOMO_PROVIDER_PROXY,
    bindings
  }
}

function writeSettings(next: StoredMihomoSettings): void {
  writeJsonAtomic(settingsPath(), next)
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
  if (existing && Number.isInteger(existing.slot) && existing.slot >= 1) return existing.slot
  const used = new Set(Object.values(bindings).map((b) => b.slot))
  let slot = 1
  while (used.has(slot)) slot += 1
  return slot
}

export function slotCountForBindings(bindings: Readonly<Record<string, StoredBinding>>): number {
  let maxSlot = DEFAULT_MIN_MIHOMO_SLOTS
  for (const b of Object.values(bindings)) {
    if (b.slot > maxSlot) maxSlot = b.slot
  }
  return maxSlot
}

export function groupNameForSlot(slot: number): string {
  return `MUSE-${slot}`
}

export interface BuildMihomoConfigOptions {
  subscriptionUrl: string
  basePort: number
  controllerPort: number
  secret: string
  slotCount: number
  interfaceName?: string
  providerProxy?: string
}

/** Generate a loopback-only Mihomo YAML config (pure helper for unit tests). */
export function buildMihomoConfigYaml(opts: BuildMihomoConfigOptions): string {
  const providerProxy = opts.providerProxy?.trim() || DEFAULT_MIHOMO_PROVIDER_PROXY
  const slotCount = Math.max(1, Math.min(64, Math.floor(opts.slotCount)))
  const groups = Array.from({ length: slotCount }, (_, idx) => {
    const slot = idx + 1
    return {
      name: groupNameForSlot(slot),
      type: 'select',
      use: ['airport'],
      'include-all-proxies': true,
      'exclude-filter': DEFAULT_MIHOMO_EXCLUDE_FILTER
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
    'log-level': 'info',
    'external-controller': `127.0.0.1:${opts.controllerPort}`,
    secret: opts.secret,
    profile: { 'store-selected': true },
    'proxy-providers': {
      airport: {
        type: 'http',
        url: opts.subscriptionUrl,
        interval: 86400,
        path: './providers/airport.yaml',
        proxy: providerProxy,
        header: {
          'User-Agent': ['clash-verge/v2.2.0']
        },
        'health-check': {
          enable: false
        }
      }
    },
    'proxy-groups': groups,
    listeners,
    rules: ['MATCH,REJECT']
  }

  return stringifyYaml(doc)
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
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

export function detectMihomoBinary(manualPath?: string): string | undefined {
  const candidates: string[] = []
  if (manualPath?.trim()) candidates.push(manualPath.trim())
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
    if (existsSync(candidate)) return candidate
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
  method: 'GET' | 'PUT',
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
            reject(new Error(`Mihomo API ${method} ${path} failed (${status}): ${text.slice(0, 200)}`))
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

function cleanupStalePid(): void {
  const pidFile = mihomoPidPath()
  if (!existsSync(pidFile)) return
  try {
    const pid = Number(readFileSync(pidFile, 'ascii').trim())
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Process already exited.
      }
    }
  } finally {
    try {
      unlinkSync(pidFile)
    } catch {
      // Ignore missing file.
    }
  }
}

async function stopProcessUnlocked(): Promise<void> {
  const proc = runtime.proc
  runtime.proc = undefined
  runtime.controllerPort = undefined
  runtime.secret = undefined
  runtime.stderrTail = []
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
}

async function replayBindingsUnlocked(settings: StoredMihomoSettings): Promise<void> {
  if (!isRunning()) return
  for (const binding of Object.values(settings.bindings)) {
    if (!binding.nodeName) continue
    const group = encodeURIComponent(groupNameForSlot(binding.slot))
    await controllerRequest('PUT', `/proxies/${group}`, { name: binding.nodeName }).catch((err) => {
      console.warn(`[mihomo] failed to restore ${groupNameForSlot(binding.slot)}`, err)
    })
  }
}

async function fetchNodeNamesUnlocked(): Promise<string[]> {
  if (!isRunning()) return []
  const data = await controllerRequest<{ proxies?: Record<string, { all?: string[] }> }>('GET', '/proxies')
  const sample = data?.proxies?.[groupNameForSlot(1)]
  const names = Array.isArray(sample?.all)
    ? sample.all.filter((name): name is string => typeof name === 'string' && name.length > 0 && name !== 'COMPATIBLE')
    : []
  runtime.nodeCount = names.length
  return names
}

async function startUnlocked(settings: StoredMihomoSettings): Promise<void> {
  await stopProcessUnlocked()
  runtime.lastError = undefined

  const corePath = detectMihomoBinary(settings.corePath)
  if (!corePath) {
    const err = '未找到 mihomo.exe（请在配置中指定路径，或安装到 resources/bin/mihomo.exe）'
    runtime.lastError = err
    throw new Error(err)
  }
  const subscriptionUrl = await decryptSubscription(settings)
  if (!subscriptionUrl) {
    const err = '尚未设置机场订阅链接'
    runtime.lastError = err
    throw new Error(err)
  }

  const slotCount = slotCountForBindings(settings.bindings)
  for (let i = 1; i <= slotCount; i += 1) {
    const port = settings.basePort + i - 1
    if (await isTcpPortOpen(port, 200)) {
      const err = `本地端口 127.0.0.1:${port} 已被占用（请更换基准端口或先停止外部代理脚本）`
      runtime.lastError = err
      throw new Error(err)
    }
  }

  const dir = mihomoDir()
  mkdirSync(join(dir, 'providers'), { recursive: true })
  const cfgPath = mihomoConfigPath()
  const controllerPort = await findFreeLoopbackPort()
  const secret = randomBytes(24).toString('hex')
  const physicalIfaces = listPhysicalInterfaces()
  const interfaceName = settings.interfaceName || physicalIfaces[0]

  const yamlText = buildMihomoConfigYaml({
    subscriptionUrl,
    basePort: settings.basePort,
    controllerPort,
    secret,
    slotCount,
    interfaceName,
    providerProxy: settings.providerProxy
  })
  writeFileSync(cfgPath, yamlText, { encoding: 'utf8', mode: 0o600 })

  // Validate config before launching so broken YAML fails cleanly.
  await execFileText(corePath, ['-t', '-d', dir, '-f', cfgPath])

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
  runtime.stderrTail = []

  if (proc.pid) {
    writeFileSync(mihomoPidPath(), String(proc.pid), { encoding: 'ascii', mode: 0o600 })
  }
  proc.stderr?.on('data', (chunk: Buffer) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean)
    runtime.stderrTail.push(...lines)
    if (runtime.stderrTail.length > 20) {
      runtime.stderrTail.splice(0, runtime.stderrTail.length - 20)
    }
  })
  proc.once('exit', (code) => {
    if (runtime.proc === proc) {
      runtime.proc = undefined
      runtime.controllerPort = undefined
      runtime.secret = undefined
      if (code && code !== 0) {
        runtime.lastError = `Mihomo 异常退出（code ${code}）：${runtime.stderrTail.slice(-3).join(' | ')}`
      }
    }
  })
  proc.once('error', (err) => {
    if (runtime.proc === proc) {
      runtime.lastError = err.message
      runtime.proc = undefined
      runtime.controllerPort = undefined
      runtime.secret = undefined
    }
  })

  // Wait for controller and all listeners to bind.
  const requiredPorts = [controllerPort, ...Array.from({ length: slotCount }, (_, i) => settings.basePort + i)]
  let ready = false
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!isRunning()) {
      const detail = runtime.stderrTail.slice(-5).join(' | ')
      runtime.lastError = `Mihomo 启动失败${detail ? `：${detail}` : ''}`
      throw new Error(runtime.lastError)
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
    runtime.lastError = 'Mihomo 启动超时，本地端口未在预期时间内就绪'
    throw new Error(runtime.lastError)
  }

  // Wait briefly for initial subscription pull if cache doesn't exist yet.
  for (let i = 0; i < 12; i += 1) {
    const names = await fetchNodeNamesUnlocked().catch(() => [])
    if (names.length > 0) break
    await new Promise((r) => setTimeout(r, 400))
  }
  await replayBindingsUnlocked(settings)
}

function buildStatusView(settings: StoredMihomoSettings): MihomoStatusView {
  const corePath = detectMihomoBinary(settings.corePath)
  const availableInterfaces = listPhysicalInterfaces()
  const bindings: MihomoBindingView[] = Object.entries(settings.bindings)
    .map(([accountId, entry]) => ({
      accountId,
      slot: entry.slot,
      port: settings.basePort + entry.slot - 1,
      ...(entry.nodeName ? { nodeName: entry.nodeName } : {})
    }))
    .sort((a, b) => a.slot - b.slot)

  return {
    enabled: settings.enabled,
    running: isRunning(),
    ...(isRunning() && runtime.proc?.pid ? { pid: runtime.proc.pid } : {}),
    ...(corePath ? { corePath } : {}),
    ...(runtime.coreVersion ? { coreVersion: runtime.coreVersion } : {}),
    basePort: settings.basePort,
    ...(isRunning() && runtime.controllerPort ? { controllerPort: runtime.controllerPort } : {}),
    ...(settings.interfaceName || availableInterfaces[0]
      ? { interfaceName: settings.interfaceName || availableInterfaces[0] }
      : {}),
    availableInterfaces,
    providerProxy: settings.providerProxy,
    hasSubscription: Boolean(settings.subscriptionEnc),
    nodeCount: runtime.nodeCount,
    bindings,
    ...(runtime.lastError ? { lastError: runtime.lastError } : {})
  }
}

export async function getMihomoStatus(): Promise<MihomoStatusView> {
  return buildStatusView(readSettings())
}

export async function startMihomoIfEnabled(): Promise<void> {
  await withMihomoLock(async () => {
    cleanupStalePid()
    const settings = readSettings()
    if (!settings.enabled || !settings.subscriptionEnc) return
    await startUnlocked(settings)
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
    const next: StoredMihomoSettings = {
      ...prev,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : prev.enabled,
      basePort: input.basePort !== undefined ? validateBasePort(input.basePort) : prev.basePort,
      providerProxy:
        input.providerProxy !== undefined
          ? input.providerProxy.trim() || DEFAULT_MIHOMO_PROVIDER_PROXY
          : prev.providerProxy
    }
    if (input.corePath !== undefined) {
      next.corePath = input.corePath.trim() || undefined
    }
    if (input.interfaceName !== undefined) {
      next.interfaceName = input.interfaceName.trim() || undefined
    }
    if (input.clearSubscription) {
      next.subscriptionEnc = undefined
    } else if (typeof input.subscriptionUrl === 'string' && input.subscriptionUrl.trim()) {
      next.subscriptionEnc = await encryptSubscription(input.subscriptionUrl)
    }
    writeSettings(next)

    if (!next.enabled) {
      runtime.lastError = undefined
      await stopProcessUnlocked()
      return buildStatusView(next)
    }

    await startUnlocked(next)
    return buildStatusView(next)
  })
}

export async function listMihomoNodes(): Promise<MihomoNodeItem[]> {
  return withMihomoLock(async () => {
    const settings = readSettings()
    const names = await fetchNodeNamesUnlocked()
    const ownersByNode = new Map<string, string[]>()
    for (const [accountId, binding] of Object.entries(settings.bindings)) {
      if (!binding.nodeName) continue
      const list = ownersByNode.get(binding.nodeName) ?? []
      list.push(accountId)
      ownersByNode.set(binding.nodeName, list)
    }
    return names.map((name) => {
      const assignedAccountIds = ownersByNode.get(name)
      return assignedAccountIds ? { name, assignedAccountIds } : { name }
    })
  })
}

export async function refreshMihomoSubscription(): Promise<{ status: MihomoStatusView; nodes: MihomoNodeItem[] }> {
  return withMihomoLock(async () => {
    const settings = readSettings()
    if (!isRunning()) {
      if (!settings.enabled) throw new Error('Mihomo 托管尚未启用')
      await startUnlocked(settings)
    } else {
      await controllerRequest('PUT', '/providers/proxies/airport', undefined, 25_000)
      await replayBindingsUnlocked(settings)
    }
    const names = await fetchNodeNamesUnlocked()
    const ownersByNode = new Map<string, string[]>()
    for (const [accountId, binding] of Object.entries(settings.bindings)) {
      if (!binding.nodeName) continue
      const list = ownersByNode.get(binding.nodeName) ?? []
      list.push(accountId)
      ownersByNode.set(binding.nodeName, list)
    }
    return {
      status: buildStatusView(settings),
      nodes: names.map((name) => {
        const assignedAccountIds = ownersByNode.get(name)
        return assignedAccountIds ? { name, assignedAccountIds } : { name }
      })
    }
  })
}

export async function selectMihomoNodeForAccount(
  accountId: string,
  nodeName: string,
  applyAccountProxy: (accountId: string, config: MuseProxyConfig) => Promise<void>
): Promise<{ status: MihomoStatusView; port: number }> {
  const cleanNode = nodeName.trim()
  if (!cleanNode) throw new Error('节点名不能为空')
  return withMihomoLock(async () => {
    const settings = readSettings()
    if (!settings.enabled) {
      throw new Error('请先在「设置 → 代理池」启用 Mihomo 订阅托管')
    }
    if (isRunning()) {
      const available = await fetchNodeNamesUnlocked()
      if (available.length > 0 && !available.includes(cleanNode)) {
        throw new Error(`未在当前订阅中找到节点：${cleanNode}`)
      }
    }
    const prevBinding = settings.bindings[accountId]
    const slot = allocateSlotForAccount(settings.bindings, accountId)
    const needRestart = !isRunning() || slot > runtime.activeSlots || settings.basePort !== runtime.activeBasePort
    settings.bindings[accountId] = { slot, nodeName: cleanNode }

    if (needRestart) {
      await startUnlocked(settings)
      const available = await fetchNodeNamesUnlocked()
      if (available.length > 0 && !available.includes(cleanNode)) {
        if (prevBinding) settings.bindings[accountId] = prevBinding
        else delete settings.bindings[accountId]
        throw new Error(`未在当前订阅中找到节点：${cleanNode}`)
      }
    }
    writeSettings(settings)
    const group = encodeURIComponent(groupNameForSlot(slot))
    await controllerRequest('PUT', `/proxies/${group}`, { name: cleanNode })

    const port = settings.basePort + slot - 1
    await applyAccountProxy(accountId, { mode: 'socks5', host: '127.0.0.1', port })
    return { status: buildStatusView(settings), port }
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
