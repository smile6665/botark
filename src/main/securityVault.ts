/**
 * Product-grade Security & Encryption Vault for BotHub.
 *
 * 1. Hardware-backed `safeStorage` (macOS Keychain / Windows DPAPI / Linux Secret Service)
 *    encrypted key-value vault (`bothub-vault.json`, atomic `0600` writes, fail-closed).
 *    Used for sensitive local data such as Dot cross-account memory migration snapshots
 *    so nothing sensitive ever touches `window.localStorage` in plaintext.
 * 2. Live runtime security & file-permission auditor (`getSecurityVaultStatus`,
 *    `hardenVaultFilePermissions`) surfaced in the Right-Side Inspector & Settings.
 * 3. Shared macOS `Developer ID Application` code-signature detector for `updater.ts`.
 */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { app, ipcMain, safeStorage, type BrowserWindow } from 'electron'
import { PROMPT_TEMPLATES_FILE } from '@shared/promptTemplates'
import { createMutex } from '@shared/proxyPool'
import {
  VAULT_CHANNELS,
  type MuseProxyMode,
  type SecurityAccountAudit,
  type SecurityStoreAudit,
  type SecurityVaultStatus,
  type VaultStatusRequest
} from '@shared/ipc'
import { readJsonFile, writeJsonAtomicAsync } from './jsonFile'
import { assertPrimaryWindowSender } from './ipcSenderGuard'
import { getProxyView, ProxyConfigUnreadableError } from './muse/accountProxy'
import { nativeDisplayCopy } from './nativeDisplayCopy'
import {
  isLinuxBasicTextBackend,
  isSafeStorageBackendAvailable,
  isSafeStorageEncryptionAvailable,
  keychainUnavailableMessage,
  linuxBasicTextUnavailableMessage
} from './safeStorageGuard'
import { partitionForAccount } from './webContentsViewManager'

const VAULT_FILE = 'bothub-vault.json'
const KEY_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/
const MAX_SECRET_BYTES = 2 * 1024 * 1024

interface VaultEntry {
  enc: string
  updatedAtMs: number
}

type VaultStore = Record<string, VaultEntry>

const withVaultLock = createMutex()

const AUDITED_STORES: ReadonlyArray<{ id: string; label: string; fileName: string }> = [
  { id: 'proxy', label: '账号独立代理密文库', fileName: 'muse-account-proxy.json' },
  { id: 'proxy-pool', label: '全局代理池密文库', fileName: 'muse-proxy-pool.json' },
  { id: 'grok-tokens', label: 'Grok Sand 令牌保险箱', fileName: 'grok-sand-tokens.json' },
  { id: 'dot-tokens', label: 'Dot OAuth 凭据保险箱', fileName: 'dot-accounts.json' },
  { id: 'cue-tokens', label: 'Cue 会话凭据保险箱', fileName: 'cue-tokens.json' },
  { id: 'hermes-accounts', label: 'Hermes 网关密钥保险箱', fileName: 'hermes-accounts.json' },
  { id: 'today-accounts', label: 'Today 凭据保险箱', fileName: 'today-accounts.json' },
  { id: 'dsbot-accounts', label: 'DS Bot 凭据与密钥保险箱', fileName: 'dsbot-accounts.json' },
  { id: 'mcp-registry', label: 'MCP 服务密钥库', fileName: 'mcp-registry.json' },
  { id: 'mobile-sync', label: 'iOS 配对设备令牌哈希库', fileName: 'mobile-sync-devices.json' },
  { id: 'secrets-vault', label: '记忆快照与私密数据保险箱', fileName: VAULT_FILE },
  { id: 'credential-vault', label: '统一密码库（本地加密条目）', fileName: 'botark-credential-vault.json' },
  { id: 'credential-bitwarden', label: 'Bitwarden / Vaultwarden 连接配置', fileName: 'botark-credential-bitwarden.json' },
  { id: 'credential-policies', label: '密码库访问范围策略', fileName: 'botark-credential-policies.json' },
  { id: 'credential-audit', label: '密码库使用审计日志', fileName: 'botark-credential-audit.json' },
  { id: 'mini-apps', label: '智能体小程序注册库', fileName: 'botark-mini-apps.json' },
  { id: 'projects', label: '项目', fileName: 'projects.json' },
  { id: 'prompt-templates', label: '提示词模板库', fileName: PROMPT_TEMPLATES_FILE }
]

const PLATFORM_SECURITY_SPECS: Record<
  'meta-muse' | 'grok' | 'hark' | 'dot' | 'hermes' | 'antigravity' | 'cue' | 'ds-bot' | 'gemini' | 'gemini-web' | 'qwen' | 'doubao' | 'orca' | 'today' | 'fo',
  { transportProtocol: string; credentialIsolation: string }
> = {
  'meta-muse': {
    transportProtocol: 'Noise_XX_25519_ChaChaPoly_SHA256 + TLS 1.3',
    credentialIsolation: '独立 Chromium persist 分区 Cookie 沙盒（渲染层零接触）'
  },
  grok: {
    transportProtocol: 'Connect-RPC (TLS 1.3) · 主进程代理转发',
    credentialIsolation: 'PKCE + 系统钥匙串 SafeStorage 密文存储（渲染层零 Bearer 暴露）'
  },
  hark: {
    transportProtocol: 'HTTPS REST + Sync SSE v2（分区级防泄漏守卫）',
    credentialIsolation: '独立 persist 分区 HttpOnly 会话隔离（主进程代发请求）'
  },
  dot: {
    transportProtocol: 'Calpico REST + Celsius WSS（TLS 1.3）',
    credentialIsolation: '系统钥匙串 SafeStorage 令牌库 + 加密记忆迁移保险箱'
  },
  gemini: {
    transportProtocol: 'Gemini REST + SSE · 主进程代理转发',
    credentialIsolation: '系统钥匙串加密 API Key + 独立网页会话分区'
  },
  qwen: {
    transportProtocol: 'DashScope compatible-mode HTTPS · 主进程代理转发',
    credentialIsolation: '系统钥匙串加密 API Key（渲染层零密钥暴露）'
  },
  doubao: {
    transportProtocol: 'Volcengine Ark HTTPS · 主进程代理转发',
    credentialIsolation: '系统钥匙串加密 API Key（渲染层零密钥暴露）'
  },
  'gemini-web': {
    transportProtocol: 'Gemini Web BardChatUi batchexecute (StreamGenerate) · TLS 1.3',
    credentialIsolation: '独立 persist 分区 Google 会话 + 主进程 SAPISIDHASH 签名（渲染层零 Cookie 接触）'
  },
  hermes: {
    transportProtocol: 'Hermes Gateway REST + Native Session SSE（主进程代理转发）',
    credentialIsolation: '系统钥匙串 SafeStorage API Key 密文存储（渲染层零密钥暴露）'
  },
  antigravity: {
    transportProtocol: 'Google gRPC-Web (JSPB) + StreamAgentStateUpdates（TLS 1.3）',
    credentialIsolation: '独立 persist 分区 Google 会话 + 主进程 SAPISIDHASH 签名（渲染层零 Cookie 接触）'
  },
  cue: {
    transportProtocol: 'Manus Connect-RPC + REST v2（TLS 1.3 · 主进程代理转发）',
    credentialIsolation: '独立 persist 分区 + 系统钥匙串 SafeStorage 密文存储（渲染层零密钥暴露）'
  },
  'ds-bot': {
    transportProtocol: 'DS Bot Native Channel SSE / Noise_IK 端到端加密中继 / MCP Streamable HTTP',
    credentialIsolation: '系统钥匙串 SafeStorage 加密存储令牌、Cookie 与 X25519 私钥（渲染层零暴露）'
  },
  orca: {
    transportProtocol: '本机 orca CLI（JSON）连接 Orca 运行时 / 配对主机',
    credentialIsolation: 'BotArk 不保存任何凭据；认证由用户本机 Orca 登录态与 CLI 托管'
  },
  today: {
    transportProtocol: 'Today REST /v1/messages（Bearer 令牌 · 主进程代理转发）',
    credentialIsolation: 'Today 桌面应用签发的 OAuth 凭据经系统钥匙串保险箱加密保存（仅主进程持有）'
  },
  fo: {
    transportProtocol: 'Fo MCP streamable HTTP (mcp.api.wajo.ai/fo · X-API-Key · main-process proxy)',
    credentialIsolation: 'Wajo API key encrypted in the system-keychain vault (main process only)'
  }
}

function userDataDir(): string {
  return app.getPath('userData')
}

function vaultPath(): string {
  return join(userDataDir(), VAULT_FILE)
}

function readVault(): VaultStore {
  return readJsonFile<VaultStore>(
    vaultPath(),
    {},
    (raw) => Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
  )
}

function writeVault(store: VaultStore): Promise<void> {
  return writeJsonAtomicAsync(vaultPath(), store)
}

function validateKey(key: string): string {
  const trimmed = (key ?? '').trim()
  if (!KEY_PATTERN.test(trimmed)) {
    throw new TypeError('Invalid vault key')
  }
  return trimmed
}

function isPrivateKey(key: string): boolean {
  return key.startsWith('internal.')
}

function validatePublicKey(key: string): string {
  const cleanKey = validateKey(key)
  if (isPrivateKey(cleanKey)) throw new Error('Private vault key')
  return cleanKey
}

export function isVaultEncryptionAvailable(): Promise<boolean> {
  return isSafeStorageEncryptionAvailable(safeStorage)
}

async function encryptPayload(plaintext: string): Promise<string> {
  if (isLinuxBasicTextBackend(safeStorage)) {
    throw new Error(linuxBasicTextUnavailableMessage())
  }
  if (!(await isVaultEncryptionAvailable())) {
    throw new Error(keychainUnavailableMessage())
  }
  try {
    if (typeof safeStorage.encryptStringAsync === 'function') {
      const buf = await safeStorage.encryptStringAsync(plaintext)
      return buf.toString('base64')
    }
    return safeStorage.encryptString(plaintext).toString('base64')
  } catch (cause) {
    throw new Error(keychainUnavailableMessage(), { cause })
  }
}

async function decryptPayload(encBase64: string): Promise<string> {
  // Allow recovery of legacy ciphertext from the backend that wrote it.
  const available = await isSafeStorageBackendAvailable(safeStorage)
  if (!available) {
    throw new Error('系统钥匙串加密（safeStorage）当前不可用，无法解密保险箱数据')
  }
  const buf = Buffer.from(encBase64, 'base64')
  if (typeof safeStorage.decryptStringAsync === 'function') {
    const out = await safeStorage.decryptStringAsync(buf)
    return out.result
  }
  return safeStorage.decryptString(buf)
}

/** Main-process namespace enumeration for private credential cleanup. */
export function listVaultKeys(prefix: string): string[] {
  return Object.keys(readVault()).filter((key) => key.startsWith(prefix))
}

export async function getVaultSecret(key: string): Promise<string | null> {
  const cleanKey = validateKey(key)
  const store = readVault()
  const entry = Object.hasOwn(store, cleanKey) ? store[cleanKey] : undefined
  if (!entry?.enc) return null
  try {
    return await decryptPayload(entry.enc)
  } catch {
    return null
  }
}

export async function setVaultSecret(
  key: string,
  value: string
): Promise<{ ok: boolean; encrypted: boolean; updatedAtMs: number }> {
  const cleanKey = validateKey(key)
  if (typeof value !== 'string') throw new TypeError('Secret value must be a string')
  if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) {
    throw new RangeError('Secret value exceeds 2 MiB vault limit')
  }
  if (!value) {
    await deleteVaultSecret(cleanKey)
    return { ok: true, encrypted: true, updatedAtMs: Date.now() }
  }
  return withVaultLock(async () => {
    const enc = await encryptPayload(value)
    const updatedAtMs = Date.now()
    const store = { ...readVault(), [cleanKey]: { enc, updatedAtMs } }
    await writeVault(store)
    return { ok: true, encrypted: true, updatedAtMs }
  })
}

export async function deleteVaultSecret(key: string): Promise<void> {
  const cleanKey = validateKey(key)
  await withVaultLock(async () => {
    const store = readVault()
    if (Object.hasOwn(store, cleanKey)) {
      delete store[cleanKey]
      await writeVault(store)
    }
  })
}

export async function clearAllVaultSecrets(): Promise<void> {
  await withVaultLock(() => writeVault({}))
}

function clearPublicVaultSecrets(): Promise<void> {
  return withVaultLock(() => writeVault(Object.fromEntries(
    Object.entries(readVault()).filter(([key]) => isPrivateKey(key))
  )))
}

type MacSignatureInfo = { codeSigned: boolean; authority?: string }
let signaturePromise: Promise<MacSignatureInfo> | undefined

/**
 * Inspect whether the running macOS `.app` bundle carries a valid
 * `Developer ID Application` signature without blocking the main process
 * (single-flight, cached per process).
 */
export function inspectMacCodeSignature(): Promise<MacSignatureInfo> {
  if (signaturePromise) return signaturePromise
  if (process.platform !== 'darwin' || !app.isPackaged) {
    signaturePromise = Promise.resolve({ codeSigned: process.platform !== 'darwin' && Boolean(app.isPackaged) })
    return signaturePromise
  }
  signaturePromise = new Promise<MacSignatureInfo>((resolve) => {
    const exe = process.execPath
    const appIdx = exe.lastIndexOf('.app/')
    const bundlePath = appIdx > 0 ? exe.slice(0, appIdx + 4) : exe
    let child: ReturnType<typeof spawn>
    try {
      // `codesign -dv` writes its signature metadata to stderr.
      child = spawn('/usr/bin/codesign', ['-dv', '--verbose=2', bundlePath], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      resolve({ codeSigned: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (info: MacSignatureInfo) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(info)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 3_500)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 65_536) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr += chunk.toString('utf8')
    })
    child.on('error', () => finish({ codeSigned: false }))
    child.on('close', (code) => {
      if (code !== 0) {
        finish({ codeSigned: false })
        return
      }
      const match = /^Authority=(Developer ID Application:[^\r\n]+)$/m.exec(`${stdout}\n${stderr}`)
      finish(match?.[1] ? { codeSigned: true, authority: match[1].trim() } : { codeSigned: false })
    })
  })
  return signaturePromise
}

function countEntriesInStore(filePath: string, strict: boolean): number {
  try {
    const parsed = readJsonFile<unknown>(filePath, null, (r) => r !== null && typeof r === 'object', { strict })
    if (!parsed) return 0
    if (Array.isArray(parsed)) return parsed.length
    const obj = parsed as Record<string, unknown>
    if (obj['accounts'] && typeof obj['accounts'] === 'object' && !Array.isArray(obj['accounts'])) {
      return Object.keys(obj['accounts'] as Record<string, unknown>).length
    }
    if (Array.isArray(obj['projects'])) return obj['projects'].length
    if (Array.isArray(obj['templates'])) return obj['templates'].length
    return Object.keys(obj).length
  } catch {
    return 0
  }
}

function auditStoreFile(spec: { id: string; label: string; fileName: string }): SecurityStoreAudit {
  const fullPath = join(userDataDir(), spec.fileName)
  if (!existsSync(fullPath)) {
    return {
      id: spec.id,
      label: spec.label,
      fileName: spec.fileName,
      exists: false,
      modeOctal: null,
      ownerOnly: true,
      entryCount: 0
    }
  }
  try {
    const st = lstatSync(fullPath)
    if (!st.isFile()) throw new Error('Expected a regular file')
    const perm = st.mode & 0o777
    const ownerOnly = process.platform === 'win32' ? true : (perm & 0o077) === 0
    return {
      id: spec.id,
      label: spec.label,
      fileName: spec.fileName,
      exists: true,
      modeOctal: `0${perm.toString(8)}`,
      ownerOnly,
      entryCount: countEntriesInStore(fullPath, spec.id === 'projects')
    }
  } catch {
    return {
      id: spec.id,
      label: spec.label,
      fileName: spec.fileName,
      exists: true,
      modeOctal: null,
      ownerOnly: false,
      entryCount: 0
    }
  }
}

/**
 * Enforce `0600` (owner read/write only) on all sensitive credential & proxy JSON files.
 * Safe to invoke on every app startup and on user demand.
 */
export function hardenVaultFilePermissions(): number {
  if (process.platform === 'win32') return 0
  let repaired = 0
  const extraFiles = [...AUDITED_STORES.map((s) => s.fileName), 'grok-machine-ids.json']
  for (const name of extraFiles) {
    const fullPath = join(userDataDir(), name)
    if (!existsSync(fullPath)) continue
    try {
      const st = lstatSync(fullPath)
      if (!st.isFile()) continue
      if ((st.mode & 0o077) !== 0) {
        chmodSync(fullPath, 0o600)
        repaired += 1
      }
    } catch {
      /* ignore */
    }
  }
  return repaired
}

export async function getSecurityVaultStatus(
  req: VaultStatusRequest = {}
): Promise<SecurityVaultStatus> {
  const [keychainAvailable, sig] = await Promise.all([isVaultEncryptionAvailable(), inspectMacCodeSignature()])
  const stores = AUDITED_STORES.map(auditStoreFile)

  let accountAudit: SecurityAccountAudit | undefined
  if (req.accountId && typeof req.accountId === 'string') {
    const spec = req.platformId ? PLATFORM_SECURITY_SPECS[req.platformId] : undefined
    let proxyMode: MuseProxyMode = 'direct'
    let proxyEndpoint: string | undefined
    let proxyReadable = true
    try {
      const pv = await getProxyView(req.accountId)
      proxyMode = pv.mode
      if (pv.mode !== 'direct' && pv.host && pv.port) {
        proxyEndpoint = `${pv.mode}://${pv.host}:${pv.port}`
      }
    } catch (err) {
      if (err instanceof ProxyConfigUnreadableError) {
        proxyReadable = false
        proxyMode = 'socks5'
      }
    }
    accountAudit = {
      accountId: req.accountId,
      platformId: req.platformId,
      partition: partitionForAccount(req.accountId),
      transportProtocol: spec?.transportProtocol ?? 'TLS 1.3 + 分区隔离',
      credentialIsolation: spec?.credentialIsolation ?? '独立会话沙盒 + 系统钥匙串加密',
      proxyMode,
      proxyEndpoint,
      proxyReadable,
      failClosedGuard: true
    }
  }

  return {
    checkedAtMs: Date.now(),
    keychainAvailable,
    cipherSuite: keychainAvailable
      ? 'OS Keychain · AES-256-GCM (safeStorage)'
      : isLinuxBasicTextBackend(safeStorage)
        ? nativeDisplayCopy(
            'Linux 未启用 Secret Service 密钥环（gnome-keyring / KWallet），拒绝 basic_text 明文等效加密',
            'Linux Secret Service keyring (gnome-keyring / KWallet) unavailable; refusing plaintext-equivalent basic_text encryption'
          )
        : nativeDisplayCopy(
            '钥匙串未就绪（拒绝明文落盘）',
            'OS keychain unavailable; unlock your keyring and retry (refused to save secrets in plaintext)'
          ),
    codeSigned: sig.codeSigned,
    signingAuthority: sig.authority,
    rendererSandbox: {
      contextIsolation: true,
      sandbox: true,
      zeroRendererTokens: true
    },
    stores,
    accountAudit
  }
}

let registered = false

export function registerVaultIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  ipcMain.handle(VAULT_CHANNELS.status, async (event, request: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    const req =
      request && typeof request === 'object' ? (request as VaultStatusRequest) : {}
    return getSecurityVaultStatus(req)
  })

  ipcMain.handle(VAULT_CHANNELS.getSecret, async (event, key: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof key !== 'string') throw new TypeError('Vault key required')
    return getVaultSecret(validatePublicKey(key))
  })

  ipcMain.handle(VAULT_CHANNELS.setSecret, async (event, key: unknown, value: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new TypeError('Vault key and string value required')
    }
    return setVaultSecret(validatePublicKey(key), value)
  })

  ipcMain.handle(VAULT_CHANNELS.deleteSecret, async (event, key: unknown) => {
    assertPrimaryWindowSender(event, getWindow)
    if (typeof key !== 'string') throw new TypeError('Vault key required')
    await deleteVaultSecret(validatePublicKey(key))
    return { ok: true as const }
  })

  ipcMain.handle(VAULT_CHANNELS.clearAll, async (event) => {
    assertPrimaryWindowSender(event, getWindow)
    await clearPublicVaultSecrets()
    return { ok: true as const }
  })

  ipcMain.handle(VAULT_CHANNELS.hardenPermissions, async (event) => {
    assertPrimaryWindowSender(event, getWindow)
    const repaired = hardenVaultFilePermissions()
    const status = await getSecurityVaultStatus()
    return { repaired, status }
  })
}
