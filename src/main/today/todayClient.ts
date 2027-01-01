import { app, net, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import type {
  TodayAuthStatus,
  TodayRpcRequest,
  TodayRpcResult,
  TodayMessageView,
  TodayMessagesResult,
  TodaySendResult
} from '@shared/today'
import { deleteVaultSecret, getVaultSecret, listVaultKeys, setVaultSecret } from '../securityVault'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import { proxyFetch } from '../proxyTransport'
import { nativeDisplayCopy } from '../nativeDisplayCopy'

/**
 * Today (today.ai) personal agent client.
 *
 * The Today desktop app provisions an OAuth credential file under
 * `~/.config/today/credentials.<hash>.json` (apiBaseUrl + accessToken). We
 * import that credential per BotArk account into the encrypted vault and talk
 * to the public HTTP API through the per-account proxy (when configured):
 *   POST /v1/messages            → 202 { threadId, messageId, clientMessageId }
 *   GET  /v1/messages?threadId=  → list of canonical messages
 */

export const TODAY_API_BASE = 'https://api.today.ai'
const DEFAULT_API_BASE = TODAY_API_BASE
const DEFAULT_AUTH_BASE = 'https://auth.today.ai'
const VAULT_PREFIX = 'internal.today.'
const REQUEST_TIMEOUT_MS = 30_000

interface StoredTodayAccount {
  accountId: string
  accessToken: string
  accessTokenExpiresAt?: number
  refreshCredential?: string
  apiBaseUrl: string
  authBaseUrl?: string
  oauthClientId?: string
  audience?: string
  displayName: string
  handle?: string
  userId?: string
  threadId?: string
  updatedAt: number
}

interface TodayCredentialsFile {
  accessToken?: string
  accessTokenExpiresAt?: number
  refreshCredential?: string
  apiBaseUrl?: string
  authBaseUrl?: string
  oauthClientId?: string
  audience?: string
  user?: { id?: string; preferredName?: string; email?: string; identifier?: string }
}

function vaultKey(accountId: string): string {
  if (typeof accountId !== 'string' || !/^[\w-]{1,100}$/.test(accountId)) throw new Error('Invalid Today account ID')
  return VAULT_PREFIX + accountId
}

/**
 * Only HTTPS origins (or explicit loopback HTTP) are accepted; no credentials in the URL.
 * Returns the normalized base URL (no trailing slash) or null when invalid.
 */
export function validateTodayBaseUrl(value: unknown, fallback: string): string | null {
  if (typeof value !== 'string' || !value.trim()) return fallback
  try {
    const url = new URL(value.trim())
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password) {
      return null
    }
    if (url.search || url.hash) return null
    return url.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}


async function todayFetchWithProxy(accountId: string, url: string, init: RequestInit): Promise<Response> {
  // Fail closed: do NOT catch ProxyConfigUnreadableError here (falls through as rejection).
  const proxyUrl = await loadAccountProxyUrl(accountId)
  if (proxyUrl) return proxyFetch(proxyUrl, url, init)
  // No per-account proxy: use Electron net.fetch so the system proxy applies.
  return net.fetch(url, init)
}

let legacyMigrated = false

/** Move a legacy plaintext userData/today-accounts.json into the encrypted vault once. */
async function migrateLegacyStore(): Promise<void> {
  if (legacyMigrated) return
  legacyMigrated = true
  try {
    const legacyPath = join(app.getPath('userData'), 'today-accounts.json')
    if (!existsSync(legacyPath)) return
    const raw: unknown = JSON.parse(readFileSync(legacyPath, 'utf8'))
    if (!raw || typeof raw !== 'object') return
    for (const [accountId, value] of Object.entries(raw as Record<string, StoredTodayAccount>)) {
      if (!/^[\w-]{1,100}$/.test(accountId)) continue
      const existing = await getVaultSecret(vaultKey(accountId))
      if (existing) continue
      const apiBaseUrl = validateTodayBaseUrl(value.apiBaseUrl, DEFAULT_API_BASE)
      const authBaseUrl = validateTodayBaseUrl(value.authBaseUrl, DEFAULT_AUTH_BASE)
      if (!apiBaseUrl || !authBaseUrl) continue
      await setVaultSecret(
        vaultKey(accountId),
        JSON.stringify({ ...value, accountId, apiBaseUrl, authBaseUrl })
      )
    }
    rmSync(legacyPath, { force: true })
  } catch {
    /* best effort */
  }
}

async function readAccount(accountId: string): Promise<StoredTodayAccount | null> {
  await migrateLegacyStore()
  const value = await getVaultSecret(vaultKey(accountId))
  if (!value) return null
  try {
    return JSON.parse(value) as StoredTodayAccount
  } catch {
    return null
  }
}

async function writeAccount(account: StoredTodayAccount): Promise<void> {
  await setVaultSecret(vaultKey(account.accountId), JSON.stringify(account))
}

async function storedAccountIds(): Promise<string[]> {
  await migrateLegacyStore()
  return listVaultKeys(VAULT_PREFIX).map((key) => key.slice(VAULT_PREFIX.length))
}

export async function todayAuthStatus(accountId: string): Promise<TodayAuthStatus> {
  const account = await readAccount(accountId)
  if (!account) return { accountId, signedIn: false }
  return {
    accountId,
    signedIn: true,
    displayName: account.displayName,
    handle: account.handle,
    threadId: account.threadId
  }
}

export async function todayImportCredentials(accountId: string): Promise<TodayAuthStatus> {
  const files = listCredentialFiles()
  if (files.length === 0) {
    return {
      accountId,
      signedIn: false,
      detail: 'No Today credential found (sign in to the Today desktop app first)'
    }
  }
  const prev = await readAccount(accountId)
  const usedIdentities = new Set<string>()
  for (const otherId of await storedAccountIds()) {
    if (otherId === accountId) continue
    const other = await readAccount(otherId)
    if (other) usedIdentities.add(storedCredentialIdentity(other))
  }

  let chosen: { creds: TodayCredentialsFile; apiBaseUrl: string; authBaseUrl: string } | undefined
  let duplicate = false
  let invalidApi = false
  let invalidAuth = false
  for (const file of files) {
    const creds = readCredentialsFile(file)
    if (!creds?.accessToken) continue
    const apiBaseUrl = validateTodayBaseUrl(creds.apiBaseUrl, DEFAULT_API_BASE)
    if (!apiBaseUrl) {
      invalidApi = true
      continue
    }
    const authBaseUrl = validateTodayBaseUrl(creds.authBaseUrl, DEFAULT_AUTH_BASE)
    if (!authBaseUrl) {
      invalidAuth = true
      continue
    }
    const identity = credentialIdentity(creds)
    if (usedIdentities.has(identity)) {
      duplicate = true
      continue
    }
    // Re-importing the credential already bound to this BotArk account is always allowed.
    if (prev && storedCredentialIdentity(prev) === identity) {
      chosen = { creds, apiBaseUrl, authBaseUrl }
      break
    }
    if (!chosen) chosen = { creds, apiBaseUrl, authBaseUrl }
  }
  if (!chosen) {
    if (duplicate) {
      return {
        accountId,
        signedIn: false,
        detail: 'This Today account is already imported into another BotArk account'
      }
    }
    if (invalidApi) return { accountId, signedIn: false, detail: 'Invalid Today API base URL' }
    if (invalidAuth) return { accountId, signedIn: false, detail: 'Invalid Today auth base URL' }
    return {
      accountId,
      signedIn: false,
      detail: 'No Today credential found (sign in to the Today desktop app first)'
    }
  }
  const { creds, apiBaseUrl, authBaseUrl } = chosen
  const keepThread = prev && storedCredentialIdentity(prev) === credentialIdentity(creds) ? prev.threadId : undefined
  await writeAccount({
    accountId,
    accessToken: creds.accessToken!,
    accessTokenExpiresAt: creds.accessTokenExpiresAt,
    refreshCredential: creds.refreshCredential,
    apiBaseUrl,
    authBaseUrl,
    oauthClientId: creds.oauthClientId,
    audience: creds.audience,
    displayName: creds.user?.preferredName || creds.user?.email || 'Today',
    handle: creds.user?.email || creds.user?.identifier,
    userId: creds.user?.id,
    threadId: keepThread,
    updatedAt: Date.now()
  })
  return todayAuthStatus(accountId)
}

export async function todayClearAuth(accountId: string): Promise<TodayAuthStatus> {
  if (accountId === '*') {
    for (const key of listVaultKeys(VAULT_PREFIX)) await deleteVaultSecret(key)
    return { accountId: '*', signedIn: false }
  }
  await deleteVaultSecret(vaultKey(accountId))
  return { accountId, signedIn: false }
}

export async function todayListAccounts(): Promise<TodayAuthStatus[]> {
  const ids = await storedAccountIds()
  return Promise.all(ids.map((id) => todayAuthStatus(id)))
}

/** Directories the Today desktop app may have written its credentials into. */
function credentialDirs(): string[] {
  const envDir = process.env.TODAY_CONFIG_DIR
  const home = homedir()
  const candidates = [
    envDir,
    join(home, '.config', 'today'),
    join(home, 'Library', 'Application Support', 'today'),
    process.env.APPDATA ? join(process.env.APPDATA, 'today') : undefined
  ]
  return candidates.filter((dir): dir is string => Boolean(dir))
}

function listCredentialFiles(): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  const add = (file: string) => {
    if (seen.has(file) || !existsSync(file)) return
    seen.add(file)
    files.push(file)
  }
  const explicit = process.env.TODAY_CREDENTIALS_FILE
  if (explicit) add(explicit)
  for (const dir of credentialDirs()) {
    try {
      const names = readdirSync(dir)
        .filter((name) => /^credentials\..+\.json$/.test(name))
        .sort()
        .map((name) => join(dir, name))
      for (const file of names) add(file)
    } catch {
      /* directory missing */
    }
  }
  return files
}

function readCredentialsFile(file: string): TodayCredentialsFile | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return undefined
    const creds = raw as TodayCredentialsFile
    if (!creds.accessToken) return undefined
    return creds
  } catch {
    return undefined
  }
}

/** Stable identity for one Today credential so the same account is never imported twice. */
function credentialIdentity(creds: TodayCredentialsFile): string {
  const userId = creds.user?.id?.trim()
  if (userId) return `user:${userId}`
  return `token:${createHash('sha256').update(creds.accessToken ?? '').digest('hex')}`
}

function storedCredentialIdentity(account: StoredTodayAccount): string {
  const userId = account.userId?.trim()
  if (userId) return `user:${userId}`
  return `token:${createHash('sha256').update(account.accessToken ?? '').digest('hex')}`
}

/**
 * Exchange the stored refresh credential for a fresh access token.
 * Mirrors the Today desktop OAuth client: POST {authBaseUrl}/api/auth/oauth2/token
 * form-encoded { grant_type: refresh_token, client_id, refresh_token, resource }.
 */
async function refreshTodayToken(account: StoredTodayAccount): Promise<boolean> {
  const refreshToken = account.refreshCredential
  if (!refreshToken || !account.authBaseUrl) return false
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: account.oauthClientId || 'today-cli-ticket-prod-v1',
        refresh_token: refreshToken
      })
      if (account.audience) form.set('resource', account.audience)
      const res = await todayFetchWithProxy(
        account.accountId,
        `${account.authBaseUrl.replace(/\/$/, '')}/api/auth/oauth2/token`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        }
      )
      const raw = await res.text()
      if (!res.ok) {
        lastError = new Error(`token refresh ${res.status}`)
        continue
      }
      const data = safeParse(raw) as
        | { access_token?: string; refresh_token?: string; expires_in?: number }
        | undefined
      if (!data?.access_token) {
        lastError = new Error('token refresh returned no access_token')
        continue
      }
      const current = (await readAccount(account.accountId)) ?? account
      const next: StoredTodayAccount = {
        ...current,
        accessToken: data.access_token,
        refreshCredential: data.refresh_token || current.refreshCredential,
        updatedAt: Date.now()
      }
      if (typeof data.expires_in === 'number' && data.expires_in > 0) {
        next.accessTokenExpiresAt = Date.now() + data.expires_in * 1000
      } else {
        try {
          const payload = JSON.parse(
            Buffer.from(data.access_token.split('.')[1] ?? '', 'base64url').toString('utf8')
          ) as { exp?: number }
          if (payload.exp) next.accessTokenExpiresAt = payload.exp * 1000
        } catch {
          /* keep old expiry */
        }
      }
      await writeAccount(next)
      account.accessToken = next.accessToken
      account.refreshCredential = next.refreshCredential
      account.accessTokenExpiresAt = next.accessTokenExpiresAt
      return true
    } catch (error) {
      lastError = error
    }
  }
  if (lastError) console.error('[today] token refresh failed', lastError)
  return false
}

async function todayFetch(
  account: StoredTodayAccount,
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal } = {}
): Promise<{ status: number; text: string }> {
  if (account.accessTokenExpiresAt && Date.now() > account.accessTokenExpiresAt - 60_000) {
    await refreshTodayToken(account)
  }
  const buildHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${account.accessToken}`,
      Accept: 'application/json'
    }
    const body = init.body === undefined ? undefined : JSON.stringify(init.body)
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    return headers
  }
  const doRequest = async (headers: Record<string, string>) => {
    const body = init.body === undefined ? undefined : JSON.stringify(init.body)
    const requestInit: RequestInit = {
      method: init.method ?? 'GET',
      headers,
      body,
      redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }
    const url = `${account.apiBaseUrl}${path}`
    const res = await todayFetchWithProxy(account.accountId, url, requestInit)
    return { status: res.status, text: await res.text() }
  }
  let result = await doRequest(buildHeaders())
  if (result.status === 401 && (await refreshTodayToken(account))) {
    result = await doRequest(buildHeaders())
  }
  return result
}

/** POST /v1/messages — send a message and return the thread to poll. */
export async function todaySendMessage(
  accountId: string,
  text: string,
  threadId?: string
): Promise<TodaySendResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Today account is not connected' }
  const clientMessageId = randomUUID()
  const body: Record<string, unknown> = { message: text, clientMessageId }
  if (threadId) body.threadId = threadId
  try {
    const { status, text: raw } = await todayFetch(account, '/v1/messages', { method: 'POST', body })
    if (status < 200 || status >= 300) {
      return { ok: false, status, message: extractError(raw, status) }
    }
    const data = safeParse(raw) as { threadId?: string; messageId?: string } | undefined
    const nextThreadId = data?.threadId
    if (!nextThreadId) return { ok: false, status, message: 'Today response did not include a threadId' }
    const fresh = (await readAccount(accountId)) ?? account
    await writeAccount({ ...fresh, threadId: nextThreadId, updatedAt: Date.now() })
    return {
      ok: true,
      threadId: nextThreadId,
      messageId: data?.messageId ?? clientMessageId,
      clientMessageId
    }
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

/** GET /v1/messages?threadId= — fetch canonical messages for a thread. */
export async function todayListMessages(
  accountId: string,
  threadId: string
): Promise<TodayMessagesResult> {
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Today account is not connected' }
  try {
    const { status, text } = await todayFetch(
      account,
      `/v1/messages?threadId=${encodeURIComponent(threadId)}&limit=50`
    )
    if (status < 200 || status >= 300) {
      return { ok: false, status, message: extractError(text, status) }
    }
    const data = safeParse(text) as { data?: unknown[] } | undefined
    const list = Array.isArray(data?.data) ? data!.data : []
    const messages: TodayMessageView[] = list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        id: String(item.id ?? ''),
        role: String(item.role ?? ''),
        content: typeof item.content === 'string' ? item.content : '',
        isFinal: item.isFinal !== false,
        clientMessageId: typeof item.clientMessageId === 'string' ? item.clientMessageId : undefined,
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : undefined
      }))
      .filter((m) => m.id)
    return { ok: true, messages }
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

const TODAY_RPC_PATHS: Record<Exclude<TodayRpcRequest['op'], 'call'>, string> = {
  status: '/v1/pricing/status',
  agent: '/v1/agents/default',
  user: '/v1/users/me',
  connectors: '/v1/connectors',
  tasks: '/v2/tasks',
  recommendations: '/v1/tasks/recommendations',
  memories: '/v1/memories/overview',
  automations: '/v1/automations',
  skills: '/v1/skills',
  plans: '/v1/pricing/plans',
  billing: '/v1/pricing/billing'
}

/** Today endpoints (credits, connectors, agent profile, tasks, …) plus a raw call op. */
export async function todayRpc(
  accountId: string,
  op: TodayRpcRequest['op'],
  request?: TodayRpcRequest
): Promise<TodayRpcResult> {
  if (op === 'call') {
    const rawPath = request?.path ?? ''
    if (!/^\/(v1|v2|v3)\/[A-Za-z0-9_\-./{}:%]*$/.test(rawPath) || rawPath.includes('..')) {
      return { ok: false, status: 400, message: 'Invalid Today API path' }
    }
    const account = await readAccount(accountId)
    if (!account) return { ok: false, status: 401, message: 'Today account is not connected' }
    const qs = request?.query
      ? new URLSearchParams(
          Object.entries(request.query).filter(([, v]) => typeof v === 'string' && v.length > 0)
        ).toString()
      : ''
    const path = qs ? `${rawPath}?${qs}` : rawPath
    const method = request?.method ?? (request?.body !== undefined ? 'POST' : 'GET')
    try {
      const { status, text } = await todayFetch(account, path, { method, body: request?.body })
      if (status < 200 || status >= 300) return { ok: false, status, message: extractError(text, status) }
      const parsed = safeParse(text)
      return { ok: true, data: parsed ?? text }
    } catch (error) {
      return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
    }
  }
  const path = TODAY_RPC_PATHS[op]
  if (!path) return { ok: false, status: 400, message: 'Unknown Today RPC op' }
  const account = await readAccount(accountId)
  if (!account) return { ok: false, status: 401, message: 'Today account is not connected' }
  try {
    const { status, text } = await todayFetch(account, path)
    if (status < 200 || status >= 300) return { ok: false, status, message: extractError(text, status) }
    const parsed = safeParse(text)
    return { ok: true, data: parsed ?? text }
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function extractError(raw: string, status: number): string {
  const parsed = safeParse(raw)
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { message?: string; error?: string | { message?: string } }
    if (typeof obj.message === 'string' && obj.message) return obj.message
    if (typeof obj.error === 'string' && obj.error) return obj.error
    if (obj.error && typeof obj.error === 'object' && obj.error.message) return obj.error.message
  }
  return raw.trim().slice(0, 300) || nativeDisplayCopy('Today API 错误（{0}）', 'Today API error ({0})', [status])
}

const OAUTH_CLIENT_ID = 'Bh2VwEojzfuJw4kBGuLQf3wxGEoupUnx'
const OAUTH_REDIRECT_URI = 'today-connector://auth/callback'
const OAUTH_SCHEME = 'today-connector'
const OAUTH_SCOPE = 'openid profile email offline_access'
const OAUTH_AUDIENCE = 'https://api.today.ai'
const OAUTH_DESKTOP_FILE = 'botark-today-oauth.desktop'
const OAUTH_HANDLER = `x-scheme-handler/${OAUTH_SCHEME}`
let activeLogin: { accountId: string; cancel: () => void } | null = null

/** Cancel an in-flight Today OAuth login (closes listener, restores handler). */
export function todayCancelLogin(accountId?: string): void {
  if (!activeLogin) return
  if (accountId && accountId !== '*' && activeLogin.accountId !== accountId) return
  activeLogin.cancel()
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function xdgMimeQuery(): string {
  try {
    return execFileSync('xdg-mime', ['query', 'default', OAUTH_HANDLER], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function xdgMimeDefault(desktopFile: string): void {
  try {
    execFileSync('xdg-mime', ['default', desktopFile, OAUTH_HANDLER], { stdio: 'ignore' })
  } catch {
    /* xdg-mime unavailable */
  }
}

/**
 * Standalone Today OAuth login via the system browser (PKCE, S256).
 * Google rejects sign-in inside embedded Electron webviews, so we open the
 * authorize URL in the user's real browser, temporarily register a tiny
 * today-connector:// handler that forwards the callback URL to a loopback
 * HTTP listener, exchange the code for tokens, then clean up the temporary
 * registration (restoring the previous xdg-mime handler on Linux, and only
 * unregistering our own temporary default on macOS/Windows).
 */
export async function todayOpenLogin(accountId: string): Promise<TodayAuthStatus> {
  // A new login replaces any previous listener so the protocol handler cannot be left behind.
  todayCancelLogin()
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(16))
  const authorize = new URL('/api/auth/oauth2/authorize', DEFAULT_AUTH_BASE)
  authorize.searchParams.set('client_id', OAUTH_CLIENT_ID)
  authorize.searchParams.set('redirect_uri', OAUTH_REDIRECT_URI)
  authorize.searchParams.set('response_type', 'code')
  authorize.searchParams.set('scope', OAUTH_SCOPE)
  authorize.searchParams.set('state', state)
  authorize.searchParams.set('code_challenge', challenge)
  authorize.searchParams.set('code_challenge_method', 'S256')
  authorize.searchParams.set('resource', OAUTH_AUDIENCE)
  authorize.searchParams.set('idp_hint', 'google')
  authorize.searchParams.set('prompt', 'login')

  return new Promise<TodayAuthStatus>((resolve) => {
    let settled = false
    let server: ReturnType<typeof createServer> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let prevHandler = ''
    let desktopPath = ''
    let registeredProtocol = false
    let cleanupRef: (() => void) | null = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      try {
        server?.close()
      } catch {
        /* ignore */
      }
      try {
        if (desktopPath) unlinkSync(desktopPath)
      } catch {
        /* ignore */
      }
      if (prevHandler && prevHandler !== OAUTH_DESKTOP_FILE) xdgMimeDefault(prevHandler)
      if (registeredProtocol) {
        try {
          app.removeAsDefaultProtocolClient?.(OAUTH_SCHEME)
        } catch {
          /* ignore */
        }
        registeredProtocol = false
      }
    }
    const finish = (status: TodayAuthStatus) => {
      if (settled) return
      settled = true
      if (activeLogin?.accountId === accountId) activeLogin = null
      if (cleanupRef) cleanupRef()
      else cleanup()
      resolve(status)
    }
    activeLogin = { accountId, cancel: () => finish({ accountId, signedIn: false, detail: 'Today login cancelled' }) }

    const handleCallbackUrl = async (rawUrl: string): Promise<void> => {
      if (!rawUrl.startsWith(OAUTH_REDIRECT_URI)) return
      try {
        const u = new URL(rawUrl)
        const code = u.searchParams.get('code')
        const gotState = u.searchParams.get('state')
        if (!code || gotState !== state) {
          finish({ accountId, signedIn: false, detail: 'Today OAuth callback was rejected' })
          return
        }
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: OAUTH_CLIENT_ID,
          code,
          redirect_uri: OAUTH_REDIRECT_URI,
          code_verifier: verifier,
          resource: OAUTH_AUDIENCE
        })
        const res = await todayFetchWithProxy(accountId, `${DEFAULT_AUTH_BASE}/api/auth/oauth2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        const raw = await res.text()
        if (!res.ok) {
          finish({
            accountId,
            signedIn: false,
            detail: nativeDisplayCopy('Today OAuth 令牌交换失败（{0}）', 'Today OAuth token exchange failed ({0})', [res.status])
          })
          return
        }
        const tok = JSON.parse(raw) as { access_token?: string; refresh_token?: string; expires_in?: number }
        if (!tok.access_token) {
          finish({ accountId, signedIn: false, detail: 'Today OAuth token exchange returned no token' })
          return
        }
        let displayName = 'Today'
        let handle: string | undefined
        let userId: string | undefined
        try {
          const meRes = await todayFetchWithProxy(accountId, `${DEFAULT_API_BASE}/v1/users/me`, {
            headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          })
          if (meRes.ok) {
            const me = (await meRes.json()) as { id?: string; preferredName?: string; account?: { email?: string } }
            userId = me.id
            displayName = me.preferredName || me.account?.email || 'Today'
            handle = me.account?.email
          }
        } catch {
          /* profile fetch is best effort */
        }
        await writeAccount({
          accountId,
          accessToken: tok.access_token,
          accessTokenExpiresAt: typeof tok.expires_in === 'number' ? Date.now() + tok.expires_in * 1000 : undefined,
          refreshCredential: tok.refresh_token,
          apiBaseUrl: DEFAULT_API_BASE,
          authBaseUrl: DEFAULT_AUTH_BASE,
          oauthClientId: OAUTH_CLIENT_ID,
          audience: OAUTH_AUDIENCE,
          displayName,
          handle,
          userId,
          updatedAt: Date.now()
        })
        finish({ accountId, signedIn: true, displayName, handle })
      } catch (error) {
        finish({ accountId, signedIn: false, detail: error instanceof Error ? error.message : String(error) })
      }
    }

    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname !== '/cb') {
        res.writeHead(404).end()
        return
      }
      const raw = u.searchParams.get('u') ?? ''
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      const message = nativeDisplayCopy('正在返回 BotArk…可以关闭此标签页。', 'Returning to BotArk… you can close this tab.')
      res.end(`<!doctype html><meta charset="utf-8"><title>BotArk</title><p>${message.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch] ?? ch)}</p>`)
      void handleCallbackUrl(raw)
    })
    server.on('error', () => finish({ accountId, signedIn: false, detail: 'Could not start the local OAuth callback listener' }))
    server.listen(0, '127.0.0.1', () => {
      const addr = server?.address()
      if (!addr || typeof addr !== 'object') {
        finish({ accountId, signedIn: false, detail: 'Could not start the local OAuth callback listener' })
        return
      }
      try {
        if (process.platform === 'linux') {
          const dir = `${app.getPath('home')}/.local/share/applications`
          mkdirSync(dir, { recursive: true })
          desktopPath = `${dir}/${OAUTH_DESKTOP_FILE}`
          const execLine = `curl -s -G --data-urlencode "u=%u" "http://127.0.0.1:${addr.port}/cb"`
          writeFileSync(
            desktopPath,
            `[Desktop Entry]\nType=Application\nName=BotArk Today OAuth\nExec=${execLine}\nMimeType=${OAUTH_HANDLER};\nNoDisplay=true\nTerminal=false\n`,
            'utf8'
          )
          prevHandler = xdgMimeQuery()
          xdgMimeDefault(OAUTH_DESKTOP_FILE)
        } else {
          // macOS/Windows: use the OS protocol registration + Electron deep-link events.
          // electron-builder declares today-connector in packaged builds. If this app is
          // already the default handler we leave it registered; otherwise we register only
          // for this attempt and remove our own registration on cleanup (Electron refuses
          // to remove a handler owned by another executable, and exposes no API to read or
          // restore a previous third-party default).
          const wasDefault = Boolean(app.isDefaultProtocolClient?.(OAUTH_SCHEME))
          const registered = process.defaultApp && process.argv[1]
            ? app.setAsDefaultProtocolClient(OAUTH_SCHEME, process.execPath, [process.argv[1]])
            : app.setAsDefaultProtocolClient(OAUTH_SCHEME)
          registeredProtocol = !wasDefault && Boolean(registered)
          const onOpenUrl = (_e: Electron.Event, url: string) => void handleCallbackUrl(url)
          const onSecond = (_e: Electron.Event, argv: string[]) => {
            const hit = argv.find((a) => a.startsWith(OAUTH_REDIRECT_URI))
            if (hit) void handleCallbackUrl(hit)
          }
          app.on('open-url', onOpenUrl)
          app.on('second-instance', onSecond)
          const prevCleanup = cleanup
          cleanupRef = () => {
            app.removeListener('open-url', onOpenUrl)
            app.removeListener('second-instance', onSecond)
            prevCleanup()
          }
        }
      } catch (error) {
        finish({ accountId, signedIn: false, detail: error instanceof Error ? error.message : String(error) })
        return
      }
      void shell.openExternal(authorize.toString()).catch(() => {
        finish({ accountId, signedIn: false, detail: 'Could not open the system browser for Today login' })
      })
      timer = setTimeout(() => finish({ accountId, signedIn: false, detail: 'Today login timed out' }), 300_000)
    })
  })
}
