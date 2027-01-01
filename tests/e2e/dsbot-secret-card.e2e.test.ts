import { createServer, type Server } from 'node:http'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

import { DS_BOT_CHANNELS, type DsBotMainEvent, type DsBotRpcRequest, type DsBotSecretWriteRequest } from '@shared/ipc'
import {
  parsePairingUri,
  type MobileDecisionDecideCommand,
  type MobileDecisionDecideResult,
  type MobileRelayCommand,
  type MobileSyncedDecision,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch
} from '@shared/mobileSync'
import { registerDsBotSecretsTestReset, stopDsBotLiveConnection } from '@main/dsbot/dsBotClient'
import { registerDsBotIpc } from '@main/dsbot/dsBotIpc'
import { clearDsBotAccount, getDsBotAccountRevision, saveDsBotAccount } from '@main/dsbot/dsBotStore'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import { planDsBotSecretPlacements } from '@/components/dsbot/dsBotSecretPlacement'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { resetDsBotSecretsStoreForTests, useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import type { Bot } from '@/types'
import { listDsBotSecretDecisions } from '@/workspace/dsBotSecretDecisionSource'

const DESKTOP_SECRET = 'E2E-Desktop-NAS-Password!42'
const PHONE_SECRET = 'E2E-Phone-OneTime-Token!99'
const PEM_SECRET = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n'

interface HostRequest {
  id: string
  botId: string
  callId?: string
  sessionId: string
  name: string
  purpose?: string
  kind: 'fill' | 'allow'
  delivery?: 'vault' | 'ref' | 'file'
  status: 'pending' | 'saved' | 'allowed' | 'canceled'
  scope?: 'all' | string[]
  askedAt: number
  settledAt?: number
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })
}

function allUserDataText(): string {
  const walk = (dir: string): string[] => {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (/\.(json|jsonl|txt|log)$/i.test(entry.name)) out.push(readFileSync(full, 'utf8'))
    }
    return out
  }
  return walk(electronHarness.userDataDir).join('\n')
}

describe('DS Bot request_secret secure card + mobile sync (e2e)', () => {
  let dsServer: Server
  let dsPort = 0
  let mobileServer: MobileSyncServer | undefined
  let stopBridge: (() => void) | undefined
  const sockets: WebSocket[] = []
  let latestFeedWriter: ((chunk: string) => void) | undefined
  let hostRequests: HostRequest[] = []
  let hostSecrets: Array<Record<string, unknown>> = []
  const hostCalls: Array<{ endpoint: string; payload: Record<string, unknown> }> = []
  let queueMobileMessageSpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    dsServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/bot/feed') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`event: hello\ndata: ${JSON.stringify({ revision: 1 })}\n\n`)
        latestFeedWriter = (chunk: string) => {
          if (!res.writableEnded) res.write(chunk)
        }
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/bot') {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(c as Buffer)
        const { endpoint, payload } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          endpoint: string
          payload: Record<string, unknown>
        }
        hostCalls.push({ endpoint, payload })
        let value: unknown = true
        if (endpoint === 'state') {
          const byBot: Record<string, unknown[]> = {}
          for (const r of hostRequests) {
            const { botId, ...rest } = r
            ;(byBot[botId] ??= []).push(rest)
          }
          value = {
            revision: 5,
            bots: [{ id: 'chief', name: 'Chief', sessionId: 'sess_chief' }],
            rooms: [],
            prefs: { secretShellMode: 'env' },
            secretStore: { mode: 'plaintext', locked: false },
            secrets: hostSecrets,
            secretRequests: byBot
          }
        } else if (endpoint === 'chat') {
          value = {
            items: [{ seq: 1, kind: 'bot', text: '我发个安全卡片，你在里面填密码就行，我这边看不到明文', time: 1_000 }]
          }
        } else if (endpoint === 'secret-set' || endpoint === 'secret-allow' || endpoint === 'secret-cancel') {
          const found = hostRequests.find((r) => r.id === payload.requestId)
          if (!found || found.status !== 'pending') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'bot/error', message: 'This request was already answered' } }))
            return
          }
          found.status = endpoint === 'secret-cancel' ? 'canceled' : endpoint === 'secret-allow' ? 'allowed' : 'saved'
          found.settledAt = Date.now()
          if (endpoint === 'secret-set' && (found.delivery ?? 'vault') === 'vault') {
            found.scope = payload.scope === 'bot' ? [found.botId] : 'all'
            hostSecrets = [{ name: found.name, purpose: found.purpose ?? '', scope: found.scope, value: payload.value }]
          }
          value = { name: found.name, status: found.status }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, value }))
        return
      }
      res.writeHead(404).end()
    })
    dsPort = await listen(dsServer)
    electronHarness.ensureUserDataDir()
    await saveDsBotAccount({
      accountId: 'acc_ds',
      mode: 'channel',
      expectedRevision: getDsBotAccountRevision('acc_ds'),
      baseUrl: `http://127.0.0.1:${dsPort}`,
      secret: 'dsh_session=e2e'
    })
    registerDsBotIpc(() => electronHarness.ensurePrimaryWindow() as unknown as Electron.BrowserWindow)
  })

  beforeEach(() => {
    hostCalls.length = 0
    hostSecrets = []
    latestFeedWriter = undefined
    hostRequests = [
      {
        id: 'req_e2e_vault',
        botId: 'chief',
        callId: 'call_e2e_1',
        sessionId: 'sess_chief',
        name: 'NAS_PASSWORD',
        purpose: 'Unlock NAS share',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending',
        askedAt: 2_000
      }
    ]
    resetDsBotSecretsStoreForTests()
    const bot: Bot = {
      id: 'bot_ds_chief',
      name: 'Chief',
      emoji: '🐋',
      description: '',
      platformId: 'ds-bot',
      groupId: 'g1',
      accountIds: ['acc_ds'],
      activeAccountId: 'acc_ds',
      selectedAgentId: 'bot:chief',
      activeSessionId: 'sess_chief',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    useBotStore.setState({
      groups: [{ id: 'g1', name: 'Workspace' }],
      bots: [bot],
      accounts: {
        acc_ds: { id: 'acc_ds', platformId: 'ds-bot', displayName: 'NAS DS Bot', handle: 'nas.local', status: 'online' }
      },
      messages: {
        bot_ds_chief: [
          {
            id: 'm1',
            botId: 'bot_ds_chief',
            accountId: 'acc_ds',
            role: 'bot',
            text: '我发个安全卡片，你在里面填密码就行，我这边看不到明文',
            createdAt: 1_000
          }
        ]
      },
      selectedBotId: 'bot_ds_chief'
    })
    queueMobileMessageSpy = vi.spyOn(useBotStore.getState(), 'queueMobileMessage')
  })

  afterEach(async () => {
    stopBridge?.()
    stopBridge = undefined
    for (const ws of sockets.splice(0)) ws.terminate()
    if (mobileServer) {
      await mobileServer.stop()
      mobileServer = undefined
    }
    stopDsBotLiveConnection('*')
    registerDsBotSecretsTestReset()
    await flushWorkspacePersistence()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await clearDsBotAccount('*')
    dsServer.close()
    electronHarness.cleanup()
  })

  it('syncs request_secret to desktop + phone, keeps secrets write-only, and settles native-client updates automatically', async () => {
    const logSpy = vi.spyOn(console, 'log')
    const warnSpy = vi.spyOn(console, 'warn')
    const errorSpy = vi.spyOn(console, 'error')
    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
      clear: () => storage.clear()
    })

    let stateListener: ((st: ReturnType<MobileSyncServer['getState']>) => void) | undefined
    let decideListener: ((cmd: MobileDecisionDecideCommand) => Promise<MobileDecisionDecideResult> | MobileDecisionDecideResult) | undefined
    let commandListener: ((cmd: MobileRelayCommand) => void) | undefined

    mobileServer = new MobileSyncServer({
      defaultPort: 0,
      storePath: join(electronHarness.userDataDir, 'mobile-sync-devices.json'),
      onCommand: (cmd) => commandListener?.(cmd),
      onDecideDecision: async (cmd) =>
        (await decideListener?.(cmd)) ?? { ok: false, status: 503, code: 'unavailable', message: 'no renderer' },
      refreshSnapshot: async () => {
        stateListener?.({ ...mobileServer!.getState(), snapshotRequestId: 'refresh' })
      },
      onStateChange: (st) => stateListener?.(st)
    })

    const dsBotListeners = new Set<(ev: DsBotMainEvent) => void>()
    electronHarness.onChannelEvent(DS_BOT_CHANNELS.event, (ev) => {
      const event = ev as DsBotMainEvent
      for (const listener of dsBotListeners) listener(event)
      if (event.type === 'secrets') {
        useDsBotSecretsStore.getState().applySnapshot(event.snapshot)
      }
    })

    vi.stubGlobal('window', {
      electron: {
        dsBot: {
          rpc: (req: DsBotRpcRequest) => electronHarness.invokeIpc(DS_BOT_CHANNELS.rpc, req),
          secretWrite: (req: DsBotSecretWriteRequest) => electronHarness.invokeIpc(DS_BOT_CHANNELS.secretWrite, req),
          onEvent: (listener: (ev: DsBotMainEvent) => void) => {
            dsBotListeners.add(listener)
            return () => dsBotListeners.delete(listener)
          }
        },
        mobileSync: {
          getState: async () => mobileServer!.getState(),
          pushSnapshot: (update: MobileWorkspaceSnapshot & { syncEpoch?: string; syncRevision?: number; snapshotRequestId?: string; publishSnapshot?: boolean }) => {
            const { snapshotRequestId, publishSnapshot, syncEpoch, syncRevision, ...workspace } = update
            mobileServer!.updateSnapshot(workspace, snapshotRequestId ? Boolean(publishSnapshot) : true, {
              epoch: syncEpoch,
              revision: syncRevision
            })
          },
          pushSnapshotPatch: (patch: MobileWorkspaceSnapshotPatch) => mobileServer!.applySnapshotPatch(patch),
          pushEvent: (ev: Parameters<MobileSyncServer['broadcastLiveEvent']>[0]) => mobileServer!.broadcastLiveEvent(ev),
          onStateChanged: (cb: typeof stateListener) => {
            stateListener = cb
            return () => {
              stateListener = undefined
            }
          },
          onCommand: (cb: typeof commandListener) => {
            commandListener = cb
            return () => {
              commandListener = undefined
            }
          },
          onSendCommand: () => () => undefined,
          onDecideDecisionCommand: (cb: typeof decideListener) => {
            decideListener = cb
            return () => {
              decideListener = undefined
            }
          }
        }
      }
    })

    stopBridge = startMobileSyncBridge()
    const started = await mobileServer.start()
    const pair = parsePairingUri(started.pairUri!)!
    const base = `http://127.0.0.1:${started.port}`

    // 1. Connect DS Bot feed and push a revision (bot called request_secret).
    const prevWriter = latestFeedWriter
    await useDsBotSecretsStore.getState().refresh('acc_ds')
    await vi.waitFor(() => expect(latestFeedWriter).not.toBe(prevWriter))

    // 2. Desktop inline placement + Decision Inbox see the pending card.
    let decisions = await listDsBotSecretDecisions()
    expect(decisions.map((d) => d.id)).toEqual(['ds-bot-secret:acc_ds:req_e2e_vault'])
    const bot = useBotStore.getState().bots[0]!
    const view = useDsBotSecretsStore.getState().byAccount['acc_ds']!
    const placement = planDsBotSecretPlacements(bot, useBotStore.getState().messages[bot.id]!, view.requests)
    expect(placement.tail.map((r) => r.id)).toEqual(['req_e2e_vault'])

    // 3. Pair phone with secret-input-v1 and verify metadata-only decision sync.
    const pairRes = await fetch(`${base}/api/mobile/v1/pair?caps=orca-platform-v1,decisions-v1,secret-input-v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairToken: pair.token, deviceName: 'E2E iPhone' })
    })
    expect(pairRes.status).toBe(200)
    const paired = (await pairRes.json()) as { deviceToken: string; snapshot: MobileWorkspaceSnapshot; capabilities?: string[] }
    expect(paired.capabilities).toContain('secret-input-v1')
    await vi.waitFor(() => {
      expect(paired.snapshot.decisions?.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_vault' && d.secretInput?.name === 'NAS_PASSWORD')).toBe(true)
    })
    const ws = new WebSocket(
      `ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(paired.deviceToken)}&caps=decisions-v1,secret-input-v1`
    )
    sockets.push(ws)
    const wsFrames: string[] = []
    const liveDecisionLists: MobileSyncedDecision[][] = []
    let initialWsDecisions: MobileSyncedDecision[] = []
    ws.on('message', (raw) => {
      const text = String(raw)
      wsFrames.push(text)
      const env = JSON.parse(text) as {
        type: string
        decisions?: MobileSyncedDecision[]
        snapshot?: MobileWorkspaceSnapshot
      }
      if (env.type === 'snapshot' && env.snapshot?.decisions) initialWsDecisions = env.snapshot.decisions
      if (env.type === 'decisions' && env.decisions) liveDecisionLists.push(env.decisions)
    })
    await vi.waitFor(() => {
      expect(
        initialWsDecisions.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_vault' && d.secretInput?.name === 'NAS_PASSWORD')
      ).toBe(true)
    })

    // 4. User fills the card on Windows desktop via write-only IPC.
    const fillRes = await useDsBotSecretsStore.getState().fill('acc_ds', 'req_e2e_vault', DESKTOP_SECRET, 'bot')
    expect(fillRes.ok).toBe(true)
    expect(hostCalls.find((c) => c.endpoint === 'secret-set')?.payload).toEqual({
      requestId: 'req_e2e_vault',
      value: DESKTOP_SECRET,
      scope: 'bot'
    })
    expect(useDsBotSecretsStore.getState().byAccount['acc_ds']!.requests[0]!.status).toBe('saved')
    await vi.waitFor(() => {
      expect(liveDecisionLists.at(-1)?.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_vault')).toBe(false)
    })

    // 5. Phone handles a second one-time ref request via masked mobile input.
    hostRequests.push({
      id: 'req_e2e_ref',
      botId: 'chief',
      sessionId: 'sess_chief',
      name: 'ONE_TIME_TOKEN',
      purpose: 'Save capability',
      kind: 'fill',
      delivery: 'ref',
      status: 'pending',
      askedAt: 3_000
    })
    latestFeedWriter!(`event: revision\ndata: ${JSON.stringify({ revision: 6 })}\n\n`)
    await vi.waitFor(() => {
      expect(liveDecisionLists.at(-1)?.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_ref')).toBe(true)
    })

    const phoneSubmit = await fetch(`${base}/api/mobile/v1/decisions/${encodeURIComponent('ds-bot-secret:acc_ds:req_e2e_ref')}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.deviceToken}` },
      body: JSON.stringify({ optionId: 'fill', secretValue: PHONE_SECRET, clientRequestId: 'e2e_phone_fill_1' })
    })
    expect(phoneSubmit.status).toBe(200)
    expect(hostCalls.filter((c) => c.endpoint === 'secret-set').at(-1)?.payload).toEqual({
      requestId: 'req_e2e_ref',
      value: PHONE_SECRET
    })
    expect(queueMobileMessageSpy).not.toHaveBeenCalled()

    // 6. External settlement in DS Bot native client syncs automatically to desktop + phone.
    hostRequests.push({
      id: 'req_e2e_external',
      botId: 'chief',
      sessionId: 'sess_chief',
      name: 'CANCEL_EXTERNALLY',
      purpose: 'Test native client sync',
      kind: 'fill',
      delivery: 'vault',
      status: 'pending',
      askedAt: 4_000
    })
    latestFeedWriter!(`event: revision\ndata: ${JSON.stringify({ revision: 7 })}\n\n`)
    await vi.waitFor(() => {
      expect(useDsBotSecretsStore.getState().byAccount['acc_ds']!.requests.find((r) => r.id === 'req_e2e_external')?.status).toBe('pending')
    })
    hostRequests.find((r) => r.id === 'req_e2e_external')!.status = 'canceled'
    latestFeedWriter!(`event: revision\ndata: ${JSON.stringify({ revision: 8 })}\n\n`)
    await vi.waitFor(() => {
      expect(useDsBotSecretsStore.getState().byAccount['acc_ds']!.requests.find((r) => r.id === 'req_e2e_external')?.status).toBe('canceled')
    })
    decisions = await listDsBotSecretDecisions()
    expect(decisions.some((d) => d.approvalId === 'req_e2e_external')).toBe(false)
    await vi.waitFor(() => {
      expect(liveDecisionLists.at(-1)?.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_external')).toBe(false)
    })

    // 6.5. Legacy phone without secret-input-v1 cannot submit fill/secretValue, and cancel+secretValue never fills.
    hostRequests.push({
      id: 'req_e2e_pem',
      botId: 'chief',
      sessionId: 'sess_chief',
      name: 'SSH_KEY',
      purpose: 'Temp file delivery',
      kind: 'fill',
      delivery: 'file',
      status: 'pending',
      askedAt: 4_500
    })
    latestFeedWriter!(`event: revision\ndata: ${JSON.stringify({ revision: 9 })}\n\n`)
    await vi.waitFor(() => {
      expect(liveDecisionLists.at(-1)?.some((d) => d.id === 'ds-bot-secret:acc_ds:req_e2e_pem')).toBe(true)
    })

    const legacyPairRes = await fetch(`${base}/api/mobile/v1/pair?caps=orca-platform-v1,decisions-v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairToken: mobileServer.getState().pairUri ? parsePairingUri(mobileServer.getState().pairUri!)!.token : '', deviceName: 'Old Phone' })
    })
    const legacyPaired = (await legacyPairRes.json()) as { deviceToken: string }
    const legacyAttempt = await fetch(`${base}/api/mobile/v1/decisions/${encodeURIComponent('ds-bot-secret:acc_ds:req_e2e_pem')}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${legacyPaired.deviceToken}` },
      body: JSON.stringify({ optionId: 'fill', secretValue: PHONE_SECRET, clientRequestId: 'legacy_fill_1' })
    })
    expect(legacyAttempt.status).toBe(400)

    const confusedCancel = await fetch(`${base}/api/mobile/v1/decisions/${encodeURIComponent('ds-bot-secret:acc_ds:req_e2e_pem')}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${paired.deviceToken}` },
      body: JSON.stringify({ optionId: 'cancel', secretValue: PHONE_SECRET, clientRequestId: 'confused_cancel_1' })
    })
    expect(confusedCancel.status).toBe(400)
    expect(hostRequests.find((r) => r.id === 'req_e2e_pem')?.status).toBe('pending')

    // Multiline PEM delivered via file mode keeps exact newlines and trailing newline.
    const pemRes = await useDsBotSecretsStore.getState().fill('acc_ds', 'req_e2e_pem', PEM_SECRET)
    expect(pemRes.ok).toBe(true)
    expect(hostCalls.filter((c) => c.endpoint === 'secret-set').at(-1)?.payload).toEqual({
      requestId: 'req_e2e_pem',
      value: PEM_SECRET
    })

    // 7. Security audit: neither secret ever entered transcripts, persisted stores, snapshots, WS frames, or logs.
    await flushWorkspacePersistence()
    const persistedWorkspace = storage.get('bothub-workspace-v1') ?? ''
    const userData = allUserDataText()
    const wsText = wsFrames.join('\n')
    const logText = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls].flat().join(' ')
    const chatTranscript = JSON.stringify(useBotStore.getState().messages)
    for (const secret of [DESKTOP_SECRET, PHONE_SECRET, PEM_SECRET]) {
      expect(chatTranscript).not.toContain(secret)
      expect(persistedWorkspace).not.toContain(secret)
      expect(userData).not.toContain(secret)
      expect(wsText).not.toContain(secret)
      expect(logText).not.toContain(secret)
      expect(JSON.stringify(useDsBotSecretsStore.getState())).not.toContain(secret)
    }
  })
})
