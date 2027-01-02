import { argon2Sync, createCipheriv, createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokRpc', () => ({
  runGrokRpc: vi.fn(async (req: { op: string }) => {
    if (req.op === 'listAgents') return { ok: true, data: { agents: [{ agentId: 'agent-1', name: 'Agent One' }] } }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  CREDENTIAL_PASSWORD_MASK,
  CREDENTIAL_VAULT_CHANNEL,
  CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL,
  type CredentialOpenWebSessionEvent,
  type CredentialVaultRequest,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'
import { VAULT_CHANNELS, WEB_VIEW_CHANNELS } from '@shared/ipc'
import { WORKSPACE_CHANNEL, type WorkspaceRequest, type WorkspaceView } from '@shared/workspace'
import {
  registerCredentialVaultIpc,
  resetCredentialVaultForTests,
  disposeCredentialBroker
} from '@main/credentials/credentialIpc'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { registerWorkspaceIpc, stopWorkspaces } from '@main/mcp/hub'
import { buildKdbx4Fixture } from '@main/credentials/kdbxTestFixture'
import { parseKdbx4Database } from '@main/credentials/kdbxProvider'
import { listKdbxBackups } from '@main/credentials/kdbxWriter'
import { zeroizeEntries } from '@main/credentials/localVaultProvider'
import { registerVaultIpc } from '@main/securityVault'
import { attachWebViewManager, registerWebViewIpc } from '@main/webViewIpc'
import { webViewId } from '@main/webContentsViewManager'

const E2E_SECRET = 'E2E-Never-Leak-Password!789'
const E2E_BW_SECRET = 'E2E-Bitwarden-Secret!456'

function vaultIpc(request: CredentialVaultRequest): Promise<CredentialVaultStateView> {
  return electronHarness.invokeIpc(CREDENTIAL_VAULT_CHANNEL, request)
}

function workspaceIpc(scope: string, request: WorkspaceRequest): Promise<WorkspaceView | string> {
  return electronHarness.invokeIpc(WORKSPACE_CHANNEL, scope, request)
}

function dispatchIpc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

function encryptCipherString(plaintext: Buffer, encKey: Buffer, macKey: Buffer): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', encKey, iv)
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const mac = createHmac('sha256', macKey).update(Buffer.concat([iv, ct])).digest()
  return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`
}

function specStretchBlock(prk: Buffer, info: string): Buffer {
  return createHmac('sha256', prk).update(Buffer.from(info, 'utf8')).update(Buffer.from([0x01])).digest()
}

function buildBitwardenSyncFixture(email: string, masterPassword: string, kdfType: 0 | 1 = 0) {
  const masterKey =
    kdfType === 1
      ? argon2Sync('argon2id', {
          message: Buffer.from(masterPassword, 'utf8'),
          nonce: createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest(),
          parallelism: 2,
          tagLength: 32,
          memory: 16 * 1024,
          passes: 3
        })
      : pbkdf2Sync(masterPassword, email.toLowerCase(), 5_000, 32, 'sha256')
  const stretchedEnc = specStretchBlock(masterKey, 'enc')
  const stretchedMac = specStretchBlock(masterKey, 'mac')
  const userKey = randomBytes(64)
  const userEnc = userKey.subarray(0, 32)
  const userMac = userKey.subarray(32, 64)
  const enc = (s: string) => encryptCipherString(Buffer.from(s, 'utf8'), userEnc, userMac)
  return {
    profile: {
      email,
      kdfType,
      kdfIterations: kdfType === 1 ? 3 : 5_000,
      ...(kdfType === 1 ? { kdfMemory: 16, kdfParallelism: 2 } : {}),
      key: encryptCipherString(userKey, stretchedEnc, stretchedMac)
    },
    ciphers: [
      {
        id: 'bw-cipher-1',
        type: 1,
        name: enc('Vendor SSO'),
        login: {
          username: enc('alice@example.com'),
          password: enc(E2E_BW_SECRET),
          uris: [{ uri: enc('https://sso.vendor.example/login') }]
        }
      }
    ]
  }
}

describe('E2E: Unified Credential Vault broker, Decision Inbox approval & non-plaintext autofill (#234)', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>
  let bwServer: Server | undefined
  let bwServerUrl = ''
  let syncPayload: ReturnType<typeof buildBitwardenSyncFixture>

  beforeEach(async () => {
    electronHarness.reset({ preserveIpcHandlers: true })
    win = electronHarness.ensurePrimaryWindow()
    resetCredentialVaultForTests({ pbkdf2Iterations: 2_000, approvalTimeoutMs: 5_000 })
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)

    registerVaultIpc(() => win as unknown as Electron.BrowserWindow)
    registerWebViewIpc()
    attachWebViewManager(win as unknown as Electron.BrowserWindow)
    registerCredentialVaultIpc(() => win as unknown as Electron.BrowserWindow)
    registerWorkspaceIpc(() => win as unknown as Electron.BrowserWindow)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)

    syncPayload = buildBitwardenSyncFixture('alice@example.com', 'bw-master-passphrase')
    bwServer = createServer((req, res) => {
      if (req.url === '/identity/connect/token' && req.method === 'POST') {
        let body = ''
        req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'bw-e2e-token', token_type: 'Bearer', expires_in: 3600 }))
        })
        return
      }
      if (req.url === '/api/sync' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(syncPayload))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => bwServer!.listen(0, '127.0.0.1', resolve))
    const addr = bwServer.address()
    if (!addr || typeof addr === 'string') throw new Error('No Bitwarden mock port')
    bwServerUrl = `http://127.0.0.1:${addr.port}`
  })

  afterEach(async () => {
    disposeCredentialBroker()
    resetCredentialVaultForTests()
    await stopWorkspaces()
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    if (bwServer) await new Promise<void>((resolve) => bwServer!.close(() => resolve()))
    bwServer = undefined
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('runs the full local-vault -> room [TOOL] -> Decision Inbox -> isolated WebContentsView autofill slice without exposing plaintext', async () => {
    const setup = await vaultIpc({ op: 'setupLocal', masterPassword: 'e2e-master-passphrase', idleTimeoutMinutes: 5 })
    expect(setup.operationResult).toEqual({ ok: true })
    expect(setup.lockState).toBe('unlocked')

    // Renderer cannot read private internal.* keys through the legacy safeStorage IPC bridge.
    await expect(
      electronHarness.invokeIpc(VAULT_CHANNELS.getSecret, 'internal.credentials.local-dek')
    ).rejects.toThrow(/Private vault key/)

    const saved = await vaultIpc({
      op: 'upsertLocalEntry',
      entry: {
        name: 'Acme Login',
        username: 'alice@example.com',
        password: E2E_SECRET,
        domains: ['login.example.com'],
        matchMode: 'exact',
        loginUrl: 'https://login.example.com/signin',
        scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: ['room-1'] }
      }
    })
    expect(saved.operationResult).toEqual({ ok: true })
    expect(saved.entries).toHaveLength(1)
    expect(JSON.stringify(saved)).not.toContain(E2E_SECRET)
    expect(JSON.stringify(saved)).not.toContain('e2e-master-passphrase')
    const entryId = saved.entries[0]!.id

    // Workspace advertises the non-plaintext vault tools only once entries exist.
    const status = (await workspaceIpc('room-1', { op: 'status' })) as WorkspaceView
    expect(status.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['vault_list_entries', 'vault_autofill']))

    const listedRaw = (await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_list_entries',
      args: {},
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string
    const listed = JSON.parse(listedRaw)
    expect(listed.locked).toBe(false)
    expect(listed.entries).toHaveLength(1)
    expect(listedRaw).not.toContain(E2E_SECRET)

    // Domain spoofing & subdomain mismatch are rejected before any approval prompt.
    const spoofed = JSON.parse((await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com.evil.com/signin' },
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(spoofed).toMatchObject({ ok: false, code: 'domain_not_allowed' })

    const subdomain = JSON.parse((await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://sub.login.example.com/signin' },
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(subdomain).toMatchObject({ ok: false, code: 'domain_not_allowed' })

    // Bot/room scope enforcement.
    const wrongBot = JSON.parse((await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com/signin' },
      recipient: 'Room 1',
      caller: { botId: 'bot-2', accountId: 'acc-1' }
    })) as string)
    expect(wrongBot).toMatchObject({ ok: false, code: 'scope_denied' })

    const wrongRoom = JSON.parse((await workspaceIpc('room-2', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com/signin' },
      recipient: 'Room 2',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(wrongRoom).toMatchObject({ ok: false, code: 'scope_denied' })

    // Real managed WebContentsView on the allowed HTTPS origin.
    const viewInfo = await electronHarness.invokeIpc<{ viewId: string }>(WEB_VIEW_CHANNELS.create, {
      botId: 'bot-1',
      accountId: 'acc-1',
      url: 'https://login.example.com/signin',
      label: 'Acme'
    })
    expect(viewInfo.viewId).toBe(webViewId('bot-1', 'acc-1'))

    // Find the MockWebContents for the isolated bot account session and simulate DOM fill.
    let filledDom: { username: string; password: string; submitted: boolean } | undefined
    const { MockBrowserWindow } = await import('./harness/electronMock')
    const viewWc = MockBrowserWindow.allWindows
      .map((w) => w.webContents)
      .find((wc) => wc.getURL() === 'https://login.example.com/signin')!
    expect(viewWc).toBeTruthy()
    viewWc.jsResponder = (script: string, currentUrl: string) => {
      const parsed = new URL(currentUrl)
      const cfgMatch = /const CFG = (\{.*\});/.exec(script)!
      const cfg = JSON.parse(cfgMatch[1]!)
      if (parsed.protocol !== cfg.expectedProtocol || parsed.hostname !== cfg.expectedHostname) {
        return { ok: false, error: 'origin_mismatch' }
      }
      filledDom = { username: cfg.username, password: cfg.password, submitted: cfg.submit }
      return { ok: true, filled: ['username', 'password'], submitted: cfg.submit }
    }

    const openSessionEvents: CredentialOpenWebSessionEvent[] = []
    electronHarness.onChannelEvent(CREDENTIAL_VAULT_OPEN_WEB_SESSION_CHANNEL, (payload: CredentialOpenWebSessionEvent) => {
      openSessionEvents.push(payload)
    })

    const pendingRun = workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com/signin' },
      recipient: 'Room · Acme Research',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })

    let pendingCards: CredentialVaultStateView['decisions'] = []
    await vi.waitFor(async () => {
      pendingCards = (await vaultIpc({ op: 'listPendingDecisions' })).decisions
      expect(pendingCards).toHaveLength(1)
    })
    expect(pendingCards![0]).toMatchObject({
      botId: 'bot-1',
      accountId: 'acc-1',
      roomId: 'room-1',
      entryName: 'Acme Login',
      username: 'alice@example.com',
      passwordMasked: CREDENTIAL_PASSWORD_MASK,
      targetOrigin: 'https://login.example.com',
      targetDomain: 'login.example.com'
    })
    expect(JSON.stringify(pendingCards)).not.toContain(E2E_SECRET)

    await vaultIpc({ op: 'decideApproval', decisionId: pendingCards![0]!.id, optionId: 'allow_once' })
    const toolOutput = (await pendingRun) as string
    const parsedOutput = JSON.parse(toolOutput)
    expect(parsedOutput).toMatchObject({
      ok: true,
      targetOrigin: 'https://login.example.com',
      filled: ['username', 'password'],
      submitted: false
    })
    expect(toolOutput).not.toContain(E2E_SECRET)
    expect(filledDom).toEqual({ username: 'alice@example.com', password: E2E_SECRET, submitted: false })
    expect(openSessionEvents).toEqual([{ botId: 'bot-1', url: 'https://login.example.com/signin' }])

    // Audit log is bounded, redacted, origin-only, and 0600 on disk.
    const audit = (await vaultIpc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.action === 'autofill' && e.decision === 'approved')).toBe(true)
    expect(audit.some((e) => e.decision === 'domain_mismatch')).toBe(true)
    expect(audit.some((e) => e.decision === 'out_of_scope')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(E2E_SECRET)
    const userData = electronHarness.ensureUserDataDir()
    const auditFile = join(userData, 'botark-credential-audit.json')
    if (process.platform !== 'win32') expect((await stat(auditFile)).mode & 0o777).toBe(0o600)
    expect(await readFile(auditFile, 'utf8')).not.toContain(E2E_SECRET)
    expect(await readFile(join(userData, 'botark-credential-vault.json'), 'utf8')).not.toContain(E2E_SECRET)

    // Explicit lock blocks further requests and clears entry metadata.
    const locked = await vaultIpc({ op: 'lock' })
    expect(locked.lockState).toBe('locked')
    expect(locked.entries).toEqual([])
    const lockedAttempt = await vaultIpc({
      op: 'requestAutofill',
      request: { entryId, url: 'https://login.example.com/signin', botId: 'bot-1', accountId: 'acc-1', roomId: 'room-1' }
    })
    expect(lockedAttempt.autofillResult).toMatchObject({ ok: false, code: 'vault_locked' })
  })

  it('auto-denies on approval timeout and keeps external dispatch MCP credentials hard-denied', async () => {
    resetCredentialVaultForTests({ pbkdf2Iterations: 2_000, approvalTimeoutMs: 40 })
    registerCredentialVaultIpc(() => win as unknown as Electron.BrowserWindow)
    await vaultIpc({ op: 'setupLocal', masterPassword: 'e2e-master-passphrase' })
    const saved = await vaultIpc({
      op: 'upsertLocalEntry',
      entry: {
        name: 'Timeout Portal',
        username: 'bob@example.com',
        password: E2E_SECRET,
        domains: ['example.com'],
        matchMode: 'etld1',
        scope: { botIds: ['bot-1'], accountIds: [], roomIds: [] }
      }
    })
    const timedOut = await vaultIpc({
      op: 'requestAutofill',
      request: {
        entryId: saved.entries[0]!.id,
        url: 'https://app.example.com/login',
        botId: 'bot-1',
        accountId: 'acc-1'
      }
    })
    expect(timedOut.autofillResult).toMatchObject({ ok: false, code: 'approval_timeout' })

    // External MCP dispatch connector: no vault tools exposed, credentials remain hard-denied (#219/#231).
    await dispatchIpc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await dispatchIpc({ op: 'start' })
    const mcpClient = new Client({ name: 'external-ai', version: '1' })
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(started.runtime.mcpUrl!), {
        requestInit: { headers: { Authorization: `Bearer ${started.token!}` } }
      })
    )
    try {
      const tools = await mcpClient.listTools()
      expect(tools.tools.map((t) => t.name)).toEqual([
        'list_agents',
        'delegate_task',
        'get_task_result',
        'get_status',
        'submit_mini_app',
        'list_mini_apps',
        'call_mini_app',
        'list_rooms',
        'get_room_messages',
        'list_active_runs',
        'stop_run'
      ])
      const denied = await mcpClient.callTool({
        name: 'get_password',
        arguments: { entry_id: saved.entries[0]!.id }
      })
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied)).toContain('policy_denied')
      expect(JSON.stringify(denied)).toContain('always blocked')
      expect(JSON.stringify(denied)).not.toContain(E2E_SECRET)
      const dispatchAudit = (await dispatchIpc({ op: 'listAuditLog' })).auditLog ?? []
      expect(dispatchAudit.some((e) => e.category === 'credentials' && e.errorCategory === 'hard_denied')).toBe(true)
    } finally {
      await mcpClient.close()
    }
  })

  it('syncs Bitwarden / Vaultwarden read-only, persists local scope overlays, and fills without leaking secrets', async () => {
    const configured = await vaultIpc({
      op: 'configureBitwarden',
      serverUrl: bwServerUrl,
      email: 'alice@example.com',
      clientId: 'user.e2e-client',
      clientSecret: 'bw-client-secret-never-on-disk'
    })
    expect(configured.operationResult).toEqual({ ok: true })

    const unlocked = await vaultIpc({ op: 'unlockBitwarden', masterPassword: 'bw-master-passphrase' })
    expect(unlocked.operationResult).toEqual({ ok: true })
    expect(unlocked.activeProvider).toBe('bitwarden')
    expect(unlocked.entries).toHaveLength(1)
    expect(unlocked.entries[0]).toMatchObject({
      id: 'bitwarden:bw-cipher-1',
      name: 'Vendor SSO',
      username: 'alice@example.com',
      domains: ['sso.vendor.example'],
      readOnly: true,
      scope: { botIds: [], accountIds: [], roomIds: [] }
    })
    expect(JSON.stringify(unlocked)).not.toContain(E2E_BW_SECRET)

    const entryId = unlocked.entries[0]!.id
    const scoped = await vaultIpc({
      op: 'updateEntryScope',
      update: {
        entryId,
        provider: 'bitwarden',
        scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: [] },
        domains: ['vendor.example'],
        matchMode: 'etld1'
      }
    })
    expect(scoped.operationResult).toEqual({ ok: true })

    // Lock and re-sync: local scope overlay survives while secrets stay memory-only.
    await vaultIpc({ op: 'lock' })
    const reUnlocked = await vaultIpc({ op: 'unlockBitwarden', masterPassword: 'bw-master-passphrase' })
    expect(reUnlocked.entries[0]!.scope.botIds).toEqual(['bot-1'])
    expect(reUnlocked.entries[0]!.domains).toEqual(['vendor.example'])

    const userData = electronHarness.ensureUserDataDir()
    const bwConfigRaw = await readFile(join(userData, 'botark-credential-bitwarden.json'), 'utf8')
    expect(bwConfigRaw).not.toContain('bw-client-secret-never-on-disk')
    expect(bwConfigRaw).not.toContain(E2E_BW_SECRET)
  })

  it('unlocks Bitwarden Argon2id (kdf=1) accounts over IPC and rejects wrong passwords fail-closed', async () => {
    syncPayload = buildBitwardenSyncFixture('Alice@Example.com', 'bw-argon2-master', 1)
    await vaultIpc({
      op: 'configureBitwarden',
      serverUrl: bwServerUrl,
      email: 'alice@example.com',
      clientId: 'user.e2e-argon2',
      clientSecret: 'bw-argon2-client-secret'
    })

    const wrong = await vaultIpc({ op: 'unlockBitwarden', masterPassword: 'wrong-master' })
    expect(wrong.operationResult).toMatchObject({ ok: false, code: 'invalid_master_password' })

    const unlocked = await vaultIpc({ op: 'unlockBitwarden', masterPassword: 'bw-argon2-master' })
    expect(unlocked.operationResult).toEqual({ ok: true })
    expect(unlocked.activeProvider).toBe('bitwarden')
    expect(unlocked.entries).toHaveLength(1)
    expect(unlocked.entries[0]).toMatchObject({ name: 'Vendor SSO', domains: ['sso.vendor.example'], readOnly: true })
    expect(JSON.stringify(unlocked)).not.toContain(E2E_BW_SECRET)
  })

  it('opens KeePass KDBX4 via native file picker, enforces room/domain scope, and fills via Decision Inbox without leaking plaintext', async () => {
    const kdbxMaster = 'E2E-KeePass-Master!42'
    const kdbxSecret = 'E2E-KeePass-Secret!654'
    const keySecret = Buffer.from('aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899', 'hex')
    const { bytes, keyFileBytes } = buildKdbx4Fixture({
      kdf: 'argon2id',
      cipher: 'chacha20',
      innerStream: 'chacha20',
      password: kdbxMaster,
      keyFileSecret: keySecret,
      keyFileFormat: 'xml2',
      entries: [
        {
          uuid: '33333333-4444-4555-8666-777777777777',
          title: 'KeePass Portal',
          username: 'keepass.user@example.com',
          password: kdbxSecret,
          url: 'https://login.example.com/signin'
        }
      ]
    })
    const userData = electronHarness.ensureUserDataDir()
    const dbPath = join(userData, 'E2E-Team.kdbx')
    const keyPath = join(userData, 'E2E-Team.keyx')
    await writeFile(dbPath, bytes)
    await writeFile(keyPath, keyFileBytes!)

    // Canceling the native picker leaves vault unconfigured.
    electronHarness.showOpenDialogMock.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    const canceled = await vaultIpc({ op: 'selectKdbxFile' })
    expect(canceled.kdbx.configured).toBe(false)

    electronHarness.showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [dbPath] })
    const picked = await vaultIpc({ op: 'selectKdbxFile' })
    expect(picked.operationResult).toEqual({ ok: true })
    expect(picked.kdbx).toEqual({ configured: true, fileName: 'E2E-Team.kdbx', hasKeyFile: false, writesEnabled: false })

    electronHarness.showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [keyPath] })
    const keyed = await vaultIpc({ op: 'selectKdbxKeyFile' })
    expect(keyed.operationResult).toEqual({ ok: true })
    expect(keyed.kdbx).toMatchObject({ configured: true, hasKeyFile: true, keyFileName: 'E2E-Team.keyx' })
    // Renderer never receives full local paths or file contents.
    expect(JSON.stringify(keyed)).not.toContain(userData)

    const wrong = await vaultIpc({ op: 'unlockKdbx', masterPassword: 'wrong-kdbx-pass' })
    expect(wrong.operationResult).toMatchObject({ ok: false, code: 'invalid_master_password' })

    const unlocked = await vaultIpc({ op: 'unlockKdbx', masterPassword: kdbxMaster })
    expect(unlocked.operationResult).toEqual({ ok: true })
    expect(unlocked.activeProvider).toBe('kdbx')
    const entryId = 'kdbx:33333333-4444-4555-8666-777777777777'
    expect(unlocked.entries).toHaveLength(1)
    expect(unlocked.entries[0]).toMatchObject({
      id: entryId,
      provider: 'kdbx',
      name: 'KeePass Portal',
      username: 'keepass.user@example.com',
      domains: ['login.example.com'],
      readOnly: true
    })
    expect(JSON.stringify(unlocked)).not.toContain(kdbxSecret)

    await vaultIpc({
      op: 'updateEntryScope',
      update: {
        entryId,
        provider: 'kdbx',
        scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: ['room-1'] },
        domains: ['login.example.com'],
        matchMode: 'exact'
      }
    })

    const status = (await workspaceIpc('room-1', { op: 'status' })) as WorkspaceView
    expect(status.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['vault_list_entries', 'vault_autofill']))

    const wrongRoom = JSON.parse((await workspaceIpc('room-2', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com/signin' },
      recipient: 'Room 2',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(wrongRoom).toMatchObject({ ok: false, code: 'scope_denied' })

    const spoofed = JSON.parse((await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com.evil.test/signin' },
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(spoofed).toMatchObject({ ok: false, code: 'domain_not_allowed' })

    await electronHarness.invokeIpc<{ viewId: string }>(WEB_VIEW_CHANNELS.create, {
      botId: 'bot-1',
      accountId: 'acc-1',
      url: 'https://login.example.com/signin',
      label: 'KeePass Portal'
    })
    let filledDom: { username: string; password: string } | undefined
    const { MockBrowserWindow } = await import('./harness/electronMock')
    const viewWc = MockBrowserWindow.allWindows
      .map((w) => w.webContents)
      .find((wc) => wc.getURL() === 'https://login.example.com/signin')!
    viewWc.jsResponder = (script: string) => {
      const cfg = JSON.parse(/const CFG = (\{.*\});/.exec(script)![1]!)
      filledDom = { username: cfg.username, password: cfg.password }
      return { ok: true, filled: ['username', 'password'], submitted: false }
    }

    const pendingRun = workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_autofill',
      args: { entry_id: entryId, url: 'https://login.example.com/signin' },
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })
    let pendingCards: CredentialVaultStateView['decisions'] = []
    await vi.waitFor(async () => {
      pendingCards = (await vaultIpc({ op: 'listPendingDecisions' })).decisions
      expect(pendingCards).toHaveLength(1)
    })
    expect(JSON.stringify(pendingCards)).not.toContain(kdbxSecret)
    await vaultIpc({ op: 'decideApproval', decisionId: pendingCards![0]!.id, optionId: 'allow_once' })
    const toolOutput = (await pendingRun) as string
    expect(JSON.parse(toolOutput)).toMatchObject({ ok: true, filled: ['username', 'password'] })
    expect(toolOutput).not.toContain(kdbxSecret)
    expect(filledDom).toEqual({ username: 'keepass.user@example.com', password: kdbxSecret })

    const audit = (await vaultIpc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.some((e) => e.provider === 'kdbx' && e.decision === 'approved')).toBe(true)
    expect(JSON.stringify(audit)).not.toContain(kdbxSecret)
    expect(await readFile(join(userData, 'botark-credential-kdbx.json'), 'utf8')).not.toContain(kdbxSecret)
    expect(await readFile(dbPath)).toEqual(bytes)
  })

  it('performs opt-in, per-write-approved KeePass .kdbx writes via room [TOOL] with backup, verification, IPC guard, and zero plaintext leakage (#326)', async () => {
    const kdbxMaster = 'E2E-Write-Master!42'
    const originalSecret = 'E2E-Original-Entry!111'
    const canary = 'E2E-CANARY-WRITE-SECRET!zzz999'
    const rotated = 'E2E-CANARY-ROTATED-SECRET!yyy888'
    const { bytes } = buildKdbx4Fixture({
      kdf: 'argon2id',
      cipher: 'aes256',
      innerStream: 'chacha20',
      password: kdbxMaster,
      entries: [
        {
          uuid: '55555555-6666-4777-8888-999999999999',
          title: 'Existing Login',
          username: 'existing@example.com',
          password: originalSecret,
          url: 'https://existing.example.com/login'
        }
      ]
    })
    const userData = electronHarness.ensureUserDataDir()
    const dbPath = join(userData, 'E2E-Write.kdbx')
    await writeFile(dbPath, bytes)

    await vaultIpc({ op: 'configureKdbx', databasePath: dbPath })
    const unlocked = await vaultIpc({ op: 'unlockKdbx', masterPassword: kdbxMaster })
    expect(unlocked.operationResult).toEqual({ ok: true })
    expect(unlocked.kdbx.writesEnabled).toBe(false)

    // Read-only by default: the write tool is not advertised and direct calls are refused.
    const beforeEnable = (await workspaceIpc('room-1', { op: 'status' })) as WorkspaceView
    expect(beforeEnable.tools.map((t) => t.name)).toContain('vault_autofill')
    expect(beforeEnable.tools.map((t) => t.name)).not.toContain('vault_store_credential')
    const refused = JSON.parse((await workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_store_credential',
      args: { mode: 'create', title: 'Nope', password: canary },
      recipient: 'Room 1',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })) as string)
    expect(refused).toMatchObject({ ok: false, code: 'kdbx_write_disabled' })
    expect(JSON.stringify(refused)).not.toContain(canary)

    // IPC sender validation: non-primary webContents and sub-frames are rejected.
    const handler = electronHarness.ipcHandlers.get(CREDENTIAL_VAULT_CHANNEL)!
    const otherWin = electronHarness.ensurePrimaryWindow()
    await expect(
      handler({ sender: {}, senderFrame: otherWin.webContents.mainFrame }, { op: 'setKdbxWritesEnabled', enabled: true })
    ).rejects.toThrow(/Desktop window required/)
    await expect(
      handler({ sender: otherWin.webContents, senderFrame: { id: -1 } }, { op: 'setKdbxWritesEnabled', enabled: true })
    ).rejects.toThrow(/Desktop window required/)
    expect((await vaultIpc({ op: 'getState' })).kdbx.writesEnabled).toBe(false)

    // Explicit opt-in (persisted 0600, no secrets on disk).
    const enabled = await vaultIpc({ op: 'setKdbxWritesEnabled', enabled: true })
    expect(enabled.operationResult).toEqual({ ok: true })
    expect(enabled.kdbx.writesEnabled).toBe(true)
    const kdbxConfigPath = join(userData, 'botark-credential-kdbx.json')
    if (process.platform !== 'win32') expect((await stat(kdbxConfigPath)).mode & 0o777).toBe(0o600)
    const kdbxConfigRaw = await readFile(kdbxConfigPath, 'utf8')
    expect(kdbxConfigRaw).toContain('"allowWrites": true')
    expect(kdbxConfigRaw).not.toContain(kdbxMaster)

    const afterEnable = (await workspaceIpc('room-1', { op: 'status' })) as WorkspaceView
    expect(afterEnable.tools.map((t) => t.name)).toContain('vault_store_credential')

    // Room [TOOL] create -> Decision Inbox card -> approve -> verified atomic write.
    const pendingCreate = workspaceIpc('room-1', {
      op: 'run',
      tool: 'vault_store_credential',
      args: {
        mode: 'create',
        title: 'Agent Registered',
        username: 'bot@example.com',
        url: 'https://app.example.com/login',
        password: canary
      },
      recipient: 'Room · Signup',
      caller: { botId: 'bot-1', accountId: 'acc-1' }
    })
    let pendingCards: CredentialVaultStateView['decisions'] = []
    await vi.waitFor(async () => {
      pendingCards = (await vaultIpc({ op: 'listPendingDecisions' })).decisions
      expect(pendingCards).toHaveLength(1)
    })
    expect(pendingCards![0]).toMatchObject({
      kind: 'kdbx_write',
      botId: 'bot-1',
      roomId: 'room-1',
      entryName: 'Agent Registered',
      username: 'bot@example.com',
      passwordMasked: CREDENTIAL_PASSWORD_MASK,
      kdbxWrite: {
        mode: 'create',
        databaseFileName: 'E2E-Write.kdbx',
        changedFields: ['Title', 'UserName', 'Password', 'URL'],
        passwordChanged: true
      }
    })
    const cardJson = JSON.stringify(pendingCards)
    expect(cardJson).not.toContain(canary)
    expect(cardJson).not.toContain(kdbxMaster)
    expect(cardJson).not.toContain(userData)
    // File is untouched until the human approves.
    expect(await readFile(dbPath)).toEqual(bytes)

    await vaultIpc({ op: 'decideApproval', decisionId: pendingCards![0]!.id, optionId: 'allow_once' })
    const createOut = (await pendingCreate) as string
    const createResult = JSON.parse(createOut)
    expect(createResult).toMatchObject({ ok: true, mode: 'create' })
    expect(createResult.entryId).toMatch(/^kdbx:/)
    expect(createOut).not.toContain(canary)
    expect(createOut).not.toContain(userData)

    // Independent decrypt confirms the new entry landed and the existing entry is intact.
    const afterCreateEntries = await parseKdbx4Database(await readFile(dbPath), { masterPassword: kdbxMaster })
    expect(afterCreateEntries).toHaveLength(2)
    expect(afterCreateEntries.find((e) => e.name === 'Existing Login')?.password.toString('utf8')).toBe(originalSecret)
    expect(afterCreateEntries.find((e) => e.name === 'Agent Registered')?.password.toString('utf8')).toBe(canary)
    zeroizeEntries(afterCreateEntries)

    // Automatic 0600 backup holds the exact pre-write original.
    const backups = listKdbxBackups(dbPath)
    expect(backups).toHaveLength(1)
    expect(await readFile(backups[0]!)).toEqual(bytes)
    if (process.platform !== 'win32') expect((await stat(backups[0]!)).mode & 0o777).toBe(0o600)

    // Update via IPC after granting entry scope; verify password rotation on disk.
    await vaultIpc({
      op: 'updateEntryScope',
      update: {
        entryId: createResult.entryId,
        provider: 'kdbx',
        scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: ['room-1'] }
      }
    })
    const pendingUpdate = vaultIpc({
      op: 'requestKdbxWrite',
      request: {
        mode: 'update',
        entryId: createResult.entryId,
        password: rotated,
        botId: 'bot-1',
        accountId: 'acc-1',
        roomId: 'room-1'
      }
    })
    await vi.waitFor(async () => {
      expect((await vaultIpc({ op: 'listPendingDecisions' })).decisions).toHaveLength(1)
    })
    const updateCard = (await vaultIpc({ op: 'listPendingDecisions' })).decisions![0]!
    expect(updateCard.kdbxWrite).toMatchObject({ mode: 'update', changedFields: ['Password'] })
    expect(JSON.stringify(updateCard)).not.toContain(rotated)
    await vaultIpc({ op: 'decideApproval', decisionId: updateCard.id, optionId: 'allow_once' })
    const updateView = await pendingUpdate
    expect(updateView.kdbxWriteResult).toMatchObject({ ok: true, mode: 'update', entryId: createResult.entryId })
    expect(JSON.stringify(updateView)).not.toContain(rotated)
    const afterUpdateEntries = await parseKdbx4Database(await readFile(dbPath), { masterPassword: kdbxMaster })
    expect(afterUpdateEntries.find((e) => e.id === createResult.entryId)?.password.toString('utf8')).toBe(rotated)
    zeroizeEntries(afterUpdateEntries)

    // Audit trail & disk artifacts never contain secrets or master password.
    const audit = (await vaultIpc({ op: 'listAuditLog' })).auditLog ?? []
    expect(audit.filter((e) => e.action === 'kdbx_write' && e.decision === 'verified')).toHaveLength(2)
    for (const text of [JSON.stringify(audit), await readFile(join(userData, 'botark-credential-audit.json'), 'utf8'), await readFile(kdbxConfigPath, 'utf8')]) {
      expect(text).not.toContain(canary)
      expect(text).not.toContain(rotated)
      expect(text).not.toContain(kdbxMaster)
    }

    // External Dispatch MCP never lists the write tool and hard-denies credential-category calls.
    await dispatchIpc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    const started = await dispatchIpc({ op: 'start' })
    const mcpClient = new Client({ name: 'external-ai', version: '1' })
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(started.runtime.mcpUrl!), {
        requestInit: { headers: { Authorization: `Bearer ${started.token!}` } }
      })
    )
    try {
      const tools = await mcpClient.listTools()
      expect(tools.tools.map((t) => t.name)).not.toContain('vault_store_credential')
      const denied = await mcpClient.callTool({
        name: 'vault_store_credential',
        arguments: { mode: 'create', title: 'External', password: canary }
      })
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied)).toContain('policy_denied')
      expect(JSON.stringify(denied)).toContain('always blocked')
      expect(JSON.stringify(denied)).not.toContain(canary)
    } finally {
      await mcpClient.close()
    }

    // Purge clears the write-enable flag while leaving the user's .kdbx file intact.
    const purged = await vaultIpc({ op: 'purge' })
    expect(purged.kdbx.writesEnabled).toBe(false)
    await expect(stat(kdbxConfigPath)).rejects.toThrow()
    expect((await stat(dbPath)).isFile()).toBe(true)
  })

  it('purges all vault data, policies, audit logs, and OS keychain secrets via IPC', async () => {
    await vaultIpc({ op: 'setupLocal', masterPassword: 'e2e-master-passphrase', enableKeychainUnlock: true })
    await vaultIpc({
      op: 'upsertLocalEntry',
      entry: {
        name: 'Purge Me',
        username: 'alice@example.com',
        password: E2E_SECRET,
        domains: ['example.com'],
        matchMode: 'exact',
        scope: { botIds: ['bot-1'], accountIds: ['acc-1'], roomIds: [] }
      }
    })
    await vaultIpc({
      op: 'configureBitwarden',
      serverUrl: bwServerUrl,
      email: 'alice@example.com',
      clientId: 'user.e2e',
      clientSecret: 'bw-purge-secret'
    })
    const userData = electronHarness.ensureUserDataDir()
    const purgeKdbxPath = join(userData, 'PurgeMe.kdbx')
    await writeFile(purgeKdbxPath, buildKdbx4Fixture().bytes)
    electronHarness.showOpenDialogMock.mockResolvedValueOnce({ canceled: false, filePaths: [purgeKdbxPath] })
    expect((await vaultIpc({ op: 'selectKdbxFile' })).kdbx.configured).toBe(true)
    expect(await readFile(join(userData, 'bothub-vault.json'), 'utf8')).toContain('internal.credentials.local-dek')
    expect(await readFile(join(userData, 'bothub-vault.json'), 'utf8')).toContain('internal.credentials.bitwarden.client-secret')

    const purged = await vaultIpc({ op: 'purge' })
    expect(purged.operationResult).toEqual({ ok: true })
    expect(purged.lockState).toBe('unconfigured')
    expect(purged.localConfigured).toBe(false)
    expect(purged.bitwarden.configured).toBe(false)
    expect(purged.kdbx.configured).toBe(false)
    expect(purged.entries).toEqual([])
    await expect(stat(join(userData, 'botark-credential-kdbx.json'))).rejects.toThrow()
    expect((await stat(purgeKdbxPath)).isFile()).toBe(true)
    expect((await vaultIpc({ op: 'listAuditLog' })).auditLog).toEqual([])
    expect((await vaultIpc({ op: 'listPendingDecisions' })).decisions).toEqual([])

    const keychainDisk = await readFile(join(userData, 'bothub-vault.json'), 'utf8')
    expect(keychainDisk).not.toContain('internal.credentials.')
    expect(await readFile(join(userData, 'botark-credential-policies.json'), 'utf8')).not.toContain('bot-1')
    expect(await readFile(join(userData, 'botark-credential-audit.json'), 'utf8')).not.toContain('Purge Me')
    const ws = (await workspaceIpc('room-1', { op: 'status' })) as WorkspaceView
    expect(ws.tools.map((t) => t.name)).not.toContain('vault_autofill')
  })
})
