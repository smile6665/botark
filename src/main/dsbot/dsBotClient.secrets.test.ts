import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tempDir = mkdtempSync(join(tmpdir(), 'botark-dsbot-secrets-test-'))
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
const capturedEvents: Array<{ channel: string; payload: unknown }> = []

vi.mock('electron', () => {
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      mainFrame: { id: 'main' },
      send: vi.fn((channel: string, payload: unknown) => {
        capturedEvents.push({ channel, payload })
      })
    }
  }
  return {
    app: { getPath: () => tempDir, isReady: () => false },
    BrowserWindow: {
      getAllWindows: () => [win],
      fromWebContents: (sender: unknown) => (sender === win.webContents ? win : null)
    },
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, fn)
      }
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext: string) => Buffer.from(`enc:${plaintext}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const s = buf.toString('utf8')
        if (!s.startsWith('enc:')) throw new Error('corrupt')
        return s.slice(4)
      }
    }
  }
})

import type {
  DsBotMainEvent,
  DsBotSecretWriteRequest,
  DsBotSecretWriteResponse
} from '@shared/ipc'
import { DS_BOT_CHANNELS } from '@shared/ipc'
import {
  getDsBotHistory,
  getDsBotSecrets,
  registerDsBotSecretsTestReset,
  startDsBotChannelFeed,
  stopDsBotLiveConnection,
  writeDsBotSecret
} from './dsBotClient'
import { registerDsBotIpc } from './dsBotIpc'
import { clearDsBotAccount, getDsBotAccountRevision, saveDsBotAccount } from './dsBotStore'

const CANARY = 'NAS-Plaintext-Canary-9f8e7d6c!'

interface MockRequest {
  id: string
  botId: string
  callId?: string
  sessionId: string
  roomId?: string
  name: string
  purpose?: string
  kind: 'fill' | 'allow'
  delivery?: 'vault' | 'ref' | 'file'
  status: 'pending' | 'saved' | 'allowed' | 'canceled'
  scope?: 'all' | string[]
  askedAt?: number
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

function allPersistedFilesText(): string {
  return readdirSync(tempDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readFileSync(join(tempDir, f), 'utf8'))
    .join('\n')
}

describe('DS Bot secret-request main-process bridge', () => {
  let serverA: Server
  let serverB: Server
  let portA = 0
  let portB = 0
  const sseWriters = new Set<(chunk: string) => void>()
  let latestSseWriter: ((chunk: string) => void) | undefined
  const callsA: Array<{ endpoint: string; payload: Record<string, unknown> }> = []
  let requestsA: MockRequest[] = []
  let savedSecretsA: Array<Record<string, unknown>> = []
  let nextErrorMessage: string | undefined
  let hostReadOnly = false

  const makeHandler = (label: string, calls?: typeof callsA) => async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/bot/feed') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`event: hello\ndata: ${JSON.stringify({ revision: 1 })}\n\n`)
      const writer = (chunk: string) => {
        if (!res.writableEnded) res.write(chunk)
      }
      sseWriters.add(writer)
      latestSseWriter = writer
      req.on('close', () => sseWriters.delete(writer))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/bot') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const { endpoint, payload } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        endpoint: string
        payload: Record<string, unknown>
      }
      if (label === 'A') {
        calls?.push({ endpoint, payload })
        if (endpoint === 'state') {
          const byBot: Record<string, MockRequest[]> = {}
          for (const r of requestsA) {
            const { botId, ...rest } = r
            ;(byBot[botId] ??= []).push(rest as MockRequest)
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            value: {
              revision: 2,
              bots: [{ id: 'chief', name: 'Chief', sessionId: 'sess_chief' }],
              rooms: [{ id: 'room-1', name: 'Ops', members: ['chief'] }],
              prefs: { secretShellMode: 'env' },
              secretStore: { mode: 'plaintext', locked: false },
              ...(hostReadOnly ? { readOnly: 'Another window holds the write lock' } : {}),
              secrets: savedSecretsA,
              secretRequests: byBot
            }
          }))
          return
        }
        if (endpoint === 'chat') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            value: { items: [{ seq: 1, kind: 'bot', text: 'Please fill the card.', time: 1000 }] }
          }))
          return
        }
        if (endpoint === 'secret-set' || endpoint === 'secret-allow' || endpoint === 'secret-cancel') {
          if (nextErrorMessage) {
            const msg = nextErrorMessage
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'bot/error', message: msg } }))
            return
          }
          const found = requestsA.find((r) => r.id === payload.requestId)
          if (!found || found.status !== 'pending') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'bot/error', message: 'This request was already answered' } }))
            return
          }
          if (endpoint === 'secret-cancel') {
            found.status = 'canceled'
          } else if (endpoint === 'secret-allow') {
            found.status = 'allowed'
            found.scope = 'all'
          } else {
            found.status = 'saved'
            found.scope = payload.scope === 'bot' ? [found.botId] : 'all'
            if ((found.delivery ?? 'vault') === 'vault') {
              savedSecretsA = [
                {
                  name: found.name,
                  purpose: found.purpose ?? '',
                  scope: found.scope,
                  // Even if a buggy host returns value, BotArk must strip it.
                  value: payload.value
                }
              ]
            }
          }
          found.settledAt = Date.now()
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, value: { name: found.name, status: found.status } }))
          return
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        value: {
          bots: [{ id: 'other-bot', name: 'Other' }],
          secretRequests: { 'other-bot': [{ id: 'req-other', sessionId: 's', name: 'OTHER_KEY', kind: 'fill', status: 'pending' }] },
          secrets: []
        }
      }))
      return
    }
    res.writeHead(404).end()
  }

  beforeAll(async () => {
    serverA = createServer(makeHandler('A', callsA))
    serverB = createServer(makeHandler('B'))
    portA = await listen(serverA)
    portB = await listen(serverB)
    await saveDsBotAccount({
      accountId: 'acc-a',
      mode: 'channel',
      expectedRevision: getDsBotAccountRevision('acc-a'),
      baseUrl: `http://127.0.0.1:${portA}`,
      secret: 'cookie_a=1'
    })
    await saveDsBotAccount({
      accountId: 'acc-b',
      mode: 'channel',
      expectedRevision: getDsBotAccountRevision('acc-b'),
      baseUrl: `http://127.0.0.1:${portB}`,
      secret: 'cookie_b=1'
    })
    await saveDsBotAccount({
      accountId: 'acc-mcp',
      mode: 'mcp',
      expectedRevision: getDsBotAccountRevision('acc-mcp'),
      baseUrl: `http://127.0.0.1:${portA}/mcp`,
      secret: 'dsb_tok'
    })
    const { BrowserWindow } = await import('electron')
    registerDsBotIpc(() => BrowserWindow.getAllWindows()[0] ?? null)
  })

  beforeEach(() => {
    callsA.length = 0
    capturedEvents.length = 0
    nextErrorMessage = undefined
    hostReadOnly = false
    savedSecretsA = []
    requestsA = [
      {
        id: 'req-vault',
        botId: 'chief',
        callId: 'call-vault',
        sessionId: 'sess_chief',
        name: 'NAS_PASSWORD',
        purpose: 'Unlock NAS share',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending',
        askedAt: 1000
      }
    ]
  })

  afterEach(() => {
    stopDsBotLiveConnection('*')
    registerDsBotSecretsTestReset()
  })

  afterAll(async () => {
    stopDsBotLiveConnection('*')
    await clearDsBotAccount('*')
    serverA.close()
    serverB.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  async function invokeSecretWrite(req: DsBotSecretWriteRequest): Promise<DsBotSecretWriteResponse> {
    const handler = ipcHandlers.get(DS_BOT_CHANNELS.secretWrite)!
    const { BrowserWindow } = await import('electron')
    const win = BrowserWindow.getAllWindows()[0]!
    return handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, req) as Promise<DsBotSecretWriteResponse>
  }

  it('fetches metadata-only secretRequests per account and reports MCP as unsupported', async () => {
    const view = await getDsBotSecrets('acc-a')
    expect(view.supported).toBe(true)
    expect(view.requests).toHaveLength(1)
    expect(view.requests[0]).toMatchObject({ id: 'req-vault', botId: 'chief', botName: 'Chief', name: 'NAS_PASSWORD' })
    const mcp = await getDsBotSecrets('acc-mcp')
    expect(mcp.supported).toBe(false)
  })

  it('fills vault secrets with scope all vs bot, ref without scope, and file preserving exact bytes', async () => {
    const vaultBot = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: CANARY, scope: 'bot' })
    expect(vaultBot.ok).toBe(true)
    expect(callsA.find((c) => c.endpoint === 'secret-set')?.payload).toEqual({
      requestId: 'req-vault',
      value: CANARY,
      scope: 'bot'
    })
    expect(JSON.stringify(vaultBot)).not.toContain(CANARY)

    requestsA = [
      { id: 'req-ref', botId: 'chief', sessionId: 'sess_chief', name: 'ONE_TIME', kind: 'fill', delivery: 'ref', status: 'pending' },
      { id: 'req-file', botId: 'chief', sessionId: 'sess_chief', name: 'SSH_KEY', kind: 'fill', delivery: 'file', status: 'pending' }
    ]
    const refRes = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-ref', value: CANARY, scope: 'all' })
    expect(refRes.ok).toBe(true)
    const refCall = callsA.filter((c) => c.endpoint === 'secret-set').at(-1)!
    expect(refCall.payload).toEqual({ requestId: 'req-ref', value: CANARY })
    expect(refCall.payload).not.toHaveProperty('scope')

    const exactFileValue = `  -----BEGIN KEY-----\n${CANARY}\n-----END KEY-----\n`
    const fileRes = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-file', value: exactFileValue })
    expect(fileRes.ok).toBe(true)
    expect(callsA.filter((c) => c.endpoint === 'secret-set').at(-1)?.payload).toEqual({
      requestId: 'req-file',
      value: exactFileValue
    })
  })

  it('supports 1Password references, allow, and cancel', async () => {
    const refRes = await writeDsBotSecret({
      accountId: 'acc-a',
      op: 'fillReference',
      requestId: 'req-vault',
      reference: 'op://Personal/NAS/password',
      scope: 'all'
    })
    expect(refRes.ok).toBe(true)
    expect(callsA.find((c) => c.endpoint === 'secret-set')?.payload).toEqual({
      requestId: 'req-vault',
      reference: 'op://Personal/NAS/password',
      scope: 'all'
    })

    savedSecretsA = [{ name: 'SAVED_TOKEN', scope: ['other'], purpose: 'Existing' }]
    requestsA = [
      { id: 'req-allow', botId: 'chief', sessionId: 'sess_chief', name: 'SAVED_TOKEN', kind: 'allow', status: 'pending' },
      { id: 'req-cancel', botId: 'chief', sessionId: 'sess_chief', name: 'CANCEL_ME', kind: 'fill', status: 'pending' }
    ]
    const allowRes = await writeDsBotSecret({ accountId: 'acc-a', op: 'allow', requestId: 'req-allow' })
    expect(allowRes.ok).toBe(true)
    expect(allowRes.ok && allowRes.status).toBe('allowed')
    expect(callsA.find((c) => c.endpoint === 'secret-allow')?.payload).toEqual({ requestId: 'req-allow' })

    const cancelRes = await writeDsBotSecret({ accountId: 'acc-a', op: 'cancel', requestId: 'req-cancel' })
    expect(cancelRes.ok).toBe(true)
    expect(cancelRes.ok && cancelRes.status).toBe('canceled')
  })

  it('rejects short/invalid values and already-settled/expired/unknown requests before sending any secret', async () => {
    const short = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: 'abc' })
    expect(short).toMatchObject({ ok: false, code: 'invalid_value' })

    requestsA[0]!.status = 'saved'
    const settled = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: CANARY })
    expect(settled).toMatchObject({ ok: false, code: 'already_settled' })

    requestsA[0]!.status = 'pending'
    const unknown = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-missing', value: CANARY })
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_request' })

    expect(callsA.some((c) => c.endpoint === 'secret-set')).toBe(false)
  })

  it('enforces cross-account isolation: account B cannot settle account A request IDs', async () => {
    const res = await writeDsBotSecret({ accountId: 'acc-b', op: 'fill', requestId: 'req-vault', value: CANARY })
    expect(res).toMatchObject({ ok: false, code: 'unknown_request' })
  })

  it('sanitizes upstream errors so submitted values never echo back or persist', async () => {
    nextErrorMessage = `Failed to save key: rejected value "${CANARY.trim()}"`
    const res = await invokeSecretWrite({ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: CANARY })
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain(CANARY)
    expect(JSON.stringify(res)).not.toContain(CANARY.trim())
    expect(res.ok === false && res.message).toContain('[secret]')

    const snapshot = await getDsBotSecrets('acc-a')
    const history = await getDsBotHistory('acc-a', 'bot:chief')
    expect(JSON.stringify(snapshot)).not.toContain(CANARY)
    expect(JSON.stringify(history)).not.toContain(CANARY)
    expect(allPersistedFilesText()).not.toContain(CANARY)
  })

  it('guards secretWrite IPC to the main desktop frame only', async () => {
    const handler = ipcHandlers.get(DS_BOT_CHANNELS.secretWrite)!
    const { BrowserWindow } = await import('electron')
    const win = BrowserWindow.getAllWindows()[0]!
    await expect(
      handler({ sender: win.webContents, senderFrame: { id: 'subframe' } }, { accountId: 'acc-a', op: 'cancel', requestId: 'req-vault' })
    ).rejects.toThrow('Desktop window required')
    await expect(
      handler({ sender: {}, senderFrame: win.webContents.mainFrame }, { accountId: 'acc-a', op: 'cancel', requestId: 'req-vault' })
    ).rejects.toThrow('Desktop window required')
  })

  it('guards every dsBot channel to the primary window main frame with zero upstream calls', async () => {
    const { BrowserWindow } = await import('electron')
    const win = BrowserWindow.getAllWindows()[0]!
    const invalidEvents = [
      { sender: win.webContents, senderFrame: { id: 'subframe' } },
      { sender: { id: 99, mainFrame: win.webContents.mainFrame }, senderFrame: win.webContents.mainFrame },
      { sender: win.webContents, senderFrame: null },
      { sender: win.webContents },
      undefined
    ]
    const calls: Array<[string, unknown[]]> = [
      [DS_BOT_CHANNELS.detectLocal, []],
      [DS_BOT_CHANNELS.configure, [{ accountId: 'acc-a', mode: 'channel', endpointUrl: 'http://127.0.0.1:1' }]],
      [DS_BOT_CHANNELS.authStatus, ['acc-a']],
      [DS_BOT_CHANNELS.listAccounts, []],
      [DS_BOT_CHANNELS.clearAuth, ['acc-a']],
      [DS_BOT_CHANNELS.rpc, [{ accountId: 'acc-a', op: 'listBots' }]],
      [DS_BOT_CHANNELS.secretWrite, [{ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: CANARY }]]
    ]
    for (const event of invalidEvents) {
      for (const [channel, args] of calls) {
        const handler = ipcHandlers.get(channel)!
        await expect(Promise.resolve().then(() => handler(event, ...args)), channel).rejects.toThrow(
          'Desktop window required'
        )
      }
    }
    expect(callsA).toHaveLength(0)
    expect(capturedEvents).toHaveLength(0)
  })

  it('broadcasts updated secrets snapshot on SSE revision when settled externally in DS Bot native client', async () => {
    const prevWriter = latestSseWriter
    startDsBotChannelFeed('acc-a')
    await vi.waitFor(() => expect(latestSseWriter).not.toBe(prevWriter))

    // User cancels the card inside DS Bot's native UI, which bumps state revision.
    requestsA[0]!.status = 'canceled'
    requestsA[0]!.settledAt = 2000
    latestSseWriter!(`event: revision\ndata: ${JSON.stringify({ revision: 3 })}\n\n`)

    await vi.waitFor(() => {
      const ipcEvents = capturedEvents
        .filter((e) => e.channel === DS_BOT_CHANNELS.event)
        .map((e) => e.payload as DsBotMainEvent)
      expect(ipcEvents.map((e) => e.type)).toContain('roster_changed')
      const secretEvent = ipcEvents.find((e) => e.type === 'secrets' && e.accountId === 'acc-a')
      expect(secretEvent && secretEvent.type === 'secrets' && secretEvent.snapshot.requests[0]?.status).toBe('canceled')
    })
  })

  it('enforces readOnly fail-closed before transmitting fill, fillReference, or allow payloads', async () => {
    hostReadOnly = true
    savedSecretsA = [{ name: 'NAS_PASSWORD', scope: ['other'] }]
    const fill = await writeDsBotSecret({ accountId: 'acc-a', op: 'fill', requestId: 'req-vault', value: CANARY })
    expect(fill).toMatchObject({ ok: false, code: 'unavailable' })
    expect(JSON.stringify(fill)).not.toContain(CANARY)

    const fillRef = await writeDsBotSecret({
      accountId: 'acc-a',
      op: 'fillReference',
      requestId: 'req-vault',
      reference: 'op://vault/item/field'
    })
    expect(fillRef).toMatchObject({ ok: false, code: 'unavailable' })

    const allow = await writeDsBotSecret({ accountId: 'acc-a', op: 'allow', requestId: 'req-vault' })
    expect(allow).toMatchObject({ ok: false, code: 'unavailable' })

    expect(callsA.some((c) => c.endpoint === 'secret-set' || c.endpoint === 'secret-allow' || c.endpoint === 'secret-cancel')).toBe(false)
  })
})
