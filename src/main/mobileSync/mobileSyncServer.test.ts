import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  buildPairingUri,
  parsePairingUri,
  sanitizeMobileSyncJson,
  type MobileRelayCommand,
  type MobileRoomCreateCommand,
  type MobileRoomCreateResult,
  type MobileRoomSendCommand,
  type MobileSendCommand,
  type MobileSendResult,
  type MobileSyncStateView,
  type MobileWorkspaceSnapshot
} from '@shared/mobileSync'
import {
  decryptAesGcmCombined,
  encryptAesGcmCombined,
  fingerprintFromKey,
  generateAes256KeyBase64Url
} from './mobileSyncCrypto'
import { MobileSyncServer } from './mobileSyncServer'

describe('mobileSyncCrypto & Pairing URI', () => {
  it('round-trips AES-256-GCM combined base64 matching Apple CryptoKit SealedBox(combined:)', () => {
    const key = generateAes256KeyBase64Url()
    const payload = JSON.stringify({ hello: 'BotArk iOS', apiKey: 'sk-hermes-123' })
    const encrypted = encryptAesGcmCombined(payload, key)
    expect(decryptAesGcmCombined(encrypted, key)).toBe(payload)
  })

  it('produces deterministic known test vector verifiable in Swift CryptoKit', () => {
    const fixedKey = Buffer.alloc(32, 0x42).toString('base64url')
    const fixedIv = Buffer.alloc(12, 0x11)
    const encrypted = encryptAesGcmCombined('BotArk-Zero-Server-2026', fixedKey, fixedIv)
    expect(decryptAesGcmCombined(encrypted, fixedKey)).toBe('BotArk-Zero-Server-2026')
    expect(Buffer.from(encrypted, 'base64').length).toBe(12 + Buffer.byteLength('BotArk-Zero-Server-2026') + 16)
  })

  it('builds and parses botark://pair URIs cleanly', () => {
    const key = generateAes256KeyBase64Url()
    const uri = buildPairingUri({
      version: 1,
      hosts: ['192.168.1.25', '100.64.0.12'],
      port: 19472,
      token: 'tok_abc',
      key,
      name: 'MacBook-Pro',
      fp: fingerprintFromKey(key)
    })
    const parsed = parsePairingUri(uri)
    expect(parsed).toMatchObject({
      version: 1,
      hosts: ['192.168.1.25', '100.64.0.12'],
      port: 19472,
      token: 'tok_abc',
      key,
      name: 'MacBook-Pro'
    })
    expect(parsePairingUri('https://evil.example/pair')).toBeNull()
  })

  it('sanitizes only unescaped lone-surrogate JSON escapes', () => {
    const source = {
      plain: 'hello',
      lone: '\uD800x\uDC00',
      upper: '\uDFFF',
      pair: '\uD800\uDC00\uD83D\uDE00',
      literal: '\\ud800',
      literalWithLone: '\\\\\uD800'
    }
    const raw = JSON.stringify(source)
    const sanitized = sanitizeMobileSyncJson(raw)
    expect(sanitizeMobileSyncJson('{"plain":"hello"}')).toBe('{"plain":"hello"}')
    expect(JSON.parse(sanitized)).toEqual({
      plain: 'hello',
      lone: '\uFFFDx\uFFFD',
      upper: '\uFFFD',
      pair: '\uD800\uDC00\uD83D\uDE00',
      literal: '\\ud800',
      literalWithLone: '\\\\\uFFFD'
    })
    expect(sanitized).not.toContain('\\uDFFF')
  })
})

describe('MobileSyncServer zero-server LAN bridge', () => {
  it('pairs via QR token, decrypts direct Hermes creds, streams WS deltas, relays commands, and revokes devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-msync-'))
    const commands: MobileRelayCommand[] = []
    const sends: MobileSendCommand[] = []
    let markEntered!: () => void
    let allowAck!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    const acknowledge = new Promise<void>((resolve) => { allowAck = resolve })
    const srv = new MobileSyncServer({
      storePath: join(dir, 'devices.json'),
      defaultPort: 0,
      hostName: 'Test-Mac',
      getDirectCredentials: () => [
        {
          accountId: 'acc_h1',
          baseUrl: 'http://127.0.0.1:8642',
          apiKey: 'hermes-secret-999',
          model: 'hermes-agent',
          displayName: 'Hermes Local'
        }
      ],
      onCommand: (cmd) => commands.push(cmd),
      onSendMessage: async (cmd) => {
        if (cmd.botId !== 'bot_1') return { ok: false, status: 404, message: 'Bot not found' }
        if (cmd.clientMessageId === 'client-1') {
          markEntered()
          await acknowledge
        }
        sends.push(cmd)
        return { ok: true, messageId: cmd.clientMessageId }
      }
    })

    try {
      const started = await srv.start()
      expect(started.running).toBe(true)
      expect(started.port).toBeGreaterThan(0)
      expect(started.pairUri).toBeTruthy()
      const parsedUri = parsePairingUri(started.pairUri!)!
      const base = `http://127.0.0.1:${started.port}`

      // 1. Ping succeeds unauthenticated
      const ping = await fetch(`${base}/api/mobile/v1/ping`).then((r) => r.json() as Promise<Record<string, unknown>>)
      expect(ping['ok']).toBe(true)
      expect(ping['hostName']).toBe('Test-Mac')

      for (const path of ['/', '/pair']) {
        const response = await fetch(`${base}${path}`)
        const html = await response.text()
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(html).toContain('BotArk Desktop settings')
        expect(html).not.toContain('botark://pair')
        expect(html).not.toContain(parsedUri.token)
        expect(html).not.toContain(parsedUri.key)
      }

      // 2. Push snapshot from Desktop
      srv.updateSnapshot({
        version: 1,
        updatedAtMs: Date.now(),
        hostName: 'Test-Mac',
        selectedBotId: 'bot_1',
        groups: [{ id: 'g1', name: 'Work', collapsed: false }],
        bots: [
          {
            id: 'bot_1',
            platformId: 'hermes',
            name: 'Hermes Local',
            groupId: 'g1',
            activeAccountId: 'acc_h1',
            lastActivityAt: Date.now()
          }
        ],
        accounts: {
          acc_h1: {
            id: 'acc_h1',
            platformId: 'hermes',
            displayName: 'Hermes Local',
            handle: '127.0.0.1:8642',
            status: 'online'
          }
        },
        messages: {
          bot_1: [
            {
              id: 'm1',
              botId: 'bot_1',
              accountId: 'acc_h1',
              role: 'bot',
              text: 'Ready on iPhone!',
              createdAt: Date.now()
            }
          ]
        },
        approvals: {}
      })

      // 3. Wrong pair token returns 401
      const badPair = await fetch(`${base}/api/mobile/v1/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: 'wrong', deviceName: 'iPhone' })
      })
      expect(badPair.status).toBe(401)

      // 4. Valid pair token returns deviceToken, snapshot, and AES-256-GCM encrypted Hermes credentials
      const pairRes = await fetch(`${base}/api/mobile/v1/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: parsedUri.token, deviceName: 'Timo iPhone', deviceModel: 'iPhone 15 Pro' })
      })
      expect(pairRes.status).toBe(200)
      const pairJson = (await pairRes.json()) as {
        ok: boolean
        deviceId: string
        deviceToken: string
        snapshot: { bots: Array<{ id: string }> }
        directCredentialsEnc?: string
      }
      expect(pairJson.ok).toBe(true)
      expect(pairJson.snapshot.bots[0]?.id).toBe('bot_1')
      expect(pairJson.directCredentialsEnc).toBeTruthy()
      const decryptedCreds = JSON.parse(decryptAesGcmCombined(pairJson.directCredentialsEnc!, parsedUri.key)) as Array<{
        apiKey: string
      }>
      expect(decryptedCreds[0]?.apiKey).toBe('hermes-secret-999')

      // 5. Replaying same single-use pair token fails (token auto-rotated!)
      const replay = await fetch(`${base}/api/mobile/v1/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: parsedUri.token, deviceName: 'Attacker' })
      })
      expect(replay.status).toBe(401)

      // 6. Connect authenticated WebSocket and receive initial snapshot + live message_delta
      const ws = new WebSocket(`ws://127.0.0.1:${started.port}/api/mobile/v1/ws?token=${encodeURIComponent(pairJson.deviceToken)}`)
      const received: Array<Record<string, unknown>> = []
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject)
        ws.on('message', (data) => {
          received.push(JSON.parse(String(data)) as Record<string, unknown>)
          if (received.length === 1) {
            srv.broadcastLiveEvent({
              type: 'message_delta',
              botId: 'bot_1',
              accountId: 'acc_h1',
              messageId: 'm_stream_1',
              text: 'Streaming to iPhone…'
            })
          } else if (received.length >= 2) {
            resolve()
          }
        })
      })
      expect(received[0]?.['type']).toBe('snapshot')
      expect(received[1]).toMatchObject({
        type: 'message_delta',
        botId: 'bot_1',
        text: 'Streaming to iPhone…'
      })

      // 7. Both companion apps use the same authenticated command routes.
      const postCommand = (path: string, body?: Record<string, string>) =>
        fetch(`${base}/api/mobile/v1/${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pairJson.deviceToken}`
          },
          body: body && JSON.stringify(body)
        })
      let completed = false
      const sending = postCommand('bots/bot_1/send', { text: ' Hello! ', clientMessageId: 'client-1' })
        .then((response) => { completed = true; return response })
      await entered
      const retry = postCommand('bots/bot_1/send', { text: 'Hello!', clientMessageId: 'client-1' })
      try {
        expect(completed).toBe(false)
        expect((await postCommand('bots/bot_1/send', { text: 'Different', clientMessageId: 'client-1' })).status).toBe(409)
      } finally {
        allowAck()
      }
      const sendResponse = await sending
      expect(sendResponse.status).toBe(200)
      expect(await sendResponse.json()).toMatchObject({ ok: true, messageId: 'client-1' })
      expect(await (await retry).json()).toMatchObject({ ok: true, messageId: 'client-1' })
      expect(sends).toEqual([{ botId: 'bot_1', text: 'Hello!', clientMessageId: 'client-1' }])
      expect((await postCommand('bots/missing/send', { text: 'Hi', clientMessageId: 'client-2' })).status).toBe(404)
      expect((await postCommand('bots/bot_1/send', { text: 'Hi', clientMessageId: 'not valid' })).status).toBe(400)
      expect((await postCommand('bots/bot_1/send', { text: 'Older client' })).status).toBe(200)
      expect(sends[1]?.clientMessageId).toMatch(/^mobile_/)
      expect((await postCommand('bots/bot_1/stop')).status).toBe(200)
      expect((await postCommand('bots/bot_1/new-session')).status).toBe(200)
      expect((await postCommand('approvals/acc_h1/request%2Fone', {
        platformId: 'hermes',
        decision: 'allow_once'
      })).status).toBe(200)
      expect(commands).toEqual([
        { kind: 'stopGeneration', botId: 'bot_1' },
        { kind: 'newSession', botId: 'bot_1' },
        { kind: 'decideApproval', accountId: 'acc_h1', platformId: 'hermes', approvalId: 'request/one', decision: 'allow_once' }
      ])

      // 8. Export offline AirDrop encrypted bundle and verify decryption
      const bundle = srv.createOfflineEncryptedBundle()
      const outer = JSON.parse(bundle.bundleJson) as { format: string; payload: string }
      expect(outer.format).toBe('botark-sync-v1')
      const inner = JSON.parse(decryptAesGcmCombined(outer.payload, bundle.transferKey)) as {
        snapshot: { bots: Array<{ name: string }> }
        directCredentials: Array<{ apiKey: string }>
      }
      expect(inner.snapshot.bots[0]?.name).toBe('Hermes Local')
      expect(inner.directCredentials[0]?.apiKey).toBe('hermes-secret-999')

      // 9. Revoking device immediately invalidates token (401)
      srv.revokeDevice(pairJson.deviceId)
      const afterRevoke = await fetch(`${base}/api/mobile/v1/snapshot`, {
        headers: { Authorization: `Bearer ${pairJson.deviceToken}` }
      })
      expect(afterRevoke.status).toBe(401)
      ws.close()
    } finally {
      await srv.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('relays collaboration room briefs and stop commands only to authenticated paired devices', async () => {
    const commands: MobileRelayCommand[] = []
    const roomSends: MobileRoomSendCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onCommand: (cmd) => commands.push(cmd),
      onSendRoomMessage: async (cmd) => {
        if (cmd.roomId !== 'room_1') return { ok: false, status: 404, message: 'Room not found' }
        roomSends.push(cmd)
        return { ok: true, messageId: cmd.clientMessageId }
      }
    })
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      const post = (path: string, body?: Record<string, string>, token = deviceToken) =>
        fetch(`${base}/api/mobile/v1/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: body && JSON.stringify(body)
        })

      expect((await post('rooms/room_1/send', { text: 'Hi', clientMessageId: 'room-msg-1' }, '')).status).toBe(401)
      expect((await post('rooms/room_1/send', { text: '   ', clientMessageId: 'room-msg-empty' })).status).toBe(400)
      expect((await post('rooms/room_1/send', { text: 'Hi', clientMessageId: 'bad id!' })).status).toBe(400)
      expect((await post('rooms/missing/send', { text: 'Hi', clientMessageId: 'room-msg-404' })).status).toBe(404)

      const sent = await post('rooms/room_1/send', { text: ' @Grok 请审阅方案 ', clientMessageId: 'room-msg-1' })
      expect(sent.status).toBe(200)
      expect(await sent.json()).toMatchObject({ ok: true, messageId: 'room-msg-1' })
      expect(roomSends).toEqual([{ roomId: 'room_1', text: '@Grok 请审阅方案', clientMessageId: 'room-msg-1' }])

      const retry = await post('rooms/room_1/send', { text: '@Grok 请审阅方案', clientMessageId: 'room-msg-1' })
      expect(retry.status).toBe(200)
      expect(roomSends).toHaveLength(1)
      expect((await post('rooms/room_1/send', { text: 'Changed', clientMessageId: 'room-msg-1' })).status).toBe(409)
      expect((await post('bots/room_1/send', { text: '@Grok 请审阅方案', clientMessageId: 'room-msg-1' })).status).toBe(409)

      expect((await post('rooms/room_1/stop', undefined, '')).status).toBe(401)
      expect((await post('rooms/room_1/stop')).status).toBe(200)
      expect(commands).toEqual([{ kind: 'stopRoom', roomId: 'room_1' }])
    } finally {
      await server.stop()
    }
  })

  it('serializes overlapping starts and stops and closes the listener', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    try {
      const startA = server.start()
      const startB = server.start()
      const stop = server.stop()
      const [a, b, stopped] = await Promise.all([startA, startB, stop])
      expect(a.port).toBeGreaterThan(0)
      expect(b.port).toBe(a.port)
      expect(stopped).toMatchObject({ running: false, port: null, pairUri: null })
      await expect(fetch(`http://127.0.0.1:${a.port}/api/mobile/v1/ping`)).rejects.toThrow()
      const stoppingAgain = server.stop()
      const restarted = server.start()
      expect((await stoppingAgain).running).toBe(false)
      expect((await restarted).running).toBe(true)
    } finally {
      await server.stop()
    }
  })

  it('preserves an in-flight send after an HTTP timeout and checks attachment bytes on retry', async () => {
    let acknowledge!: (value: MobileSendResult) => void
    const onSendMessage = vi.fn(() => new Promise<MobileSendResult>((resolve) => { acknowledge = resolve }))
    const server = new MobileSyncServer({ defaultPort: 0, onSendMessage, sendAckTimeoutMs: 40 })
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      const send = (data: string) => fetch(`${base}/api/mobile/v1/bots/bot/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}` },
        body: JSON.stringify({
          text: '', clientMessageId: 'retry-id',
          attachments: [{ name: 'file.txt', mimeType: 'text/plain', dataUrl: `data:text/plain;base64,${data}` }]
        })
      })
      expect((await send('YQ==')).status).toBe(503)
      expect((await send('Yg==')).status).toBe(409)
      acknowledge({ ok: true, messageId: 'retry-id' })
      expect(await (await send('YQ==')).json()).toMatchObject({ ok: true, messageId: 'retry-id' })
      expect(onSendMessage).toHaveBeenCalledTimes(1)
    } finally {
      await server.stop()
    }
  })

  it('joins with one fresh snapshot and drops a socket that stops answering pings', async () => {
    let refresh!: () => void
    const server = new MobileSyncServer({
      defaultPort: 0,
      heartbeatIntervalMs: 100,
      refreshSnapshot: async () => refresh()
    })
    let healthy: WebSocket | undefined
    let stale: WebSocket | undefined
    try {
      refresh = () => undefined
      const { base, deviceToken } = await pairTestDevice(server)
      refresh = () => server.updateSnapshot({
        version: 1, updatedAtMs: 0, hostName: '', selectedBotId: 'current-bot',
        groups: [], bots: [], accounts: {}, messages: {}, approvals: {}
      }, false)
      const url = `${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`
      healthy = new WebSocket(url)
      const healthyMessages = vi.fn()
      healthy.on('message', healthyMessages)
      const [snapshot] = await once(healthy, 'message')
      expect(JSON.parse(String(snapshot))).toMatchObject({ type: 'snapshot', snapshot: { selectedBotId: 'current-bot' } })

      stale = new WebSocket(url, { autoPong: false })
      await once(stale, 'close')
      expect(healthy.readyState).toBe(WebSocket.OPEN)
      expect(healthyMessages).toHaveBeenCalledTimes(1)
    } finally {
      healthy?.terminate()
      stale?.terminate()
      await server.stop()
    }
  })

  it('keeps the socket open through 5 missed pongs and resets the miss counter on any inbound message or pong', async () => {
    const tick = heartbeatTicker()
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`, { autoPong: false })
      sockets.push(ws)
      const pings: string[] = []
      let replyPong = false
      ws.on('ping', (payload) => {
        pings.push(String(payload))
        if (replyPong) ws.pong(payload)
      })
      await once(ws, 'message')
      expect(server.getState().devices[0]?.connected).toBe(true)

      // First ping starts the grace window; the next 5 unanswered intervals are tolerated (~90s total).
      await tick(6)
      expect(pings).toHaveLength(6)
      expect(pings.every((p) => p === 'botark')).toBe(true)
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(server.getState().devices[0]?.connected).toBe(true)

      // An app-level message proves liveness and resets the miss counter (confirmed by the server's pong reply).
      const appPong = once(ws, 'message')
      ws.send(JSON.stringify({ type: 'ping' }))
      expect(JSON.parse(String((await appPong)[0]))).toMatchObject({ type: 'pong' })
      await tick(5)
      expect(pings).toHaveLength(11)
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(server.getState().devices[0]?.connected).toBe(true)

      // Answering with a pong on the 5th missed interval also resets the counter indefinitely.
      replyPong = true
      await tick(12)
      expect(pings).toHaveLength(23)
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(server.getState().devices[0]?.connected).toBe(true)

      // Once traffic stops again, 5 more missed intervals are still tolerated before the 6th drops it.
      replyPong = false
      await tick(6)
      expect(ws.readyState).toBe(WebSocket.OPEN)
      const closed = once(ws, 'close')
      await tick(1)
      await closed
      expect(server.getState().devices[0]?.connected).toBe(false)
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
      vi.useRealTimers()
    }
  })

  it('terminates a silent half-open socket on the 6th consecutive missed interval and cleans up device state', async () => {
    const tick = heartbeatTicker()
    const states: MobileSyncStateView[] = []
    const server = new MobileSyncServer({ defaultPort: 0, onStateChange: (state) => states.push(state) })
    let ws: WebSocket | undefined
    try {
      const { base, deviceToken, deviceId } = await pairTestDevice(server)
      ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`, { autoPong: false })
      const pingSpy = vi.fn()
      ws.on('ping', pingSpy)
      await once(ws, 'message')
      expect(server.getState().devices.find((d) => d.deviceId === deviceId)?.connected).toBe(true)

      await tick(6)
      expect(pingSpy).toHaveBeenCalledTimes(6)
      expect(ws.readyState).toBe(WebSocket.OPEN)
      expect(server.getState().devices.find((d) => d.deviceId === deviceId)?.connected).toBe(true)

      const closed = once(ws, 'close')
      await tick(1)
      await closed
      expect(ws.readyState).toBe(WebSocket.CLOSED)
      expect(server.getState().devices.find((d) => d.deviceId === deviceId)?.connected).toBe(false)
      expect(states.at(-1)?.devices.find((d) => d.deviceId === deviceId)?.connected).toBe(false)

      await tick(10)
      expect(pingSpy).toHaveBeenCalledTimes(6)
    } finally {
      ws?.terminate()
      await server.stop()
      vi.useRealTimers()
    }
  })

  it('stops pinging closed sockets and clears the heartbeat timer on stop', async () => {
    const tick = heartbeatTicker()
    const onStateChange = vi.fn()
    const server = new MobileSyncServer({ defaultPort: 0, onStateChange })
    const sockets: WebSocket[] = []
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      expect(vi.getTimerCount()).toBe(1)
      const url = `${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`

      const first = new WebSocket(url)
      sockets.push(first)
      const firstPing = vi.fn()
      first.on('ping', firstPing)
      await once(first, 'message')
      const disconnected = new Promise<void>((resolve) => {
        const check = (state: MobileSyncStateView) => {
          if (state.devices[0]?.connected === false) resolve()
        }
        onStateChange.mockImplementation(check)
      })
      const firstClosed = once(first, 'close')
      first.close()
      await Promise.all([firstClosed, disconnected])
      await tick(2)
      expect(firstPing).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(1)

      const second = new WebSocket(url, { autoPong: false })
      sockets.push(second)
      const secondPing = vi.fn()
      second.on('ping', secondPing)
      await once(second, 'message')
      await tick(1)
      expect(secondPing).toHaveBeenCalledTimes(1)

      const secondClosed = once(second, 'close')
      await server.stop()
      await secondClosed
      expect(vi.getTimerCount()).toBe(0)
      const stateEmissionsAfterStop = onStateChange.mock.calls.length
      await tick(10)
      expect(secondPing).toHaveBeenCalledTimes(1)
      expect(onStateChange).toHaveBeenCalledTimes(stateEmissionsAfterStop)
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
      vi.useRealTimers()
    }
  })

  it('drops a client whose queued writes exceed the backpressure limit', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    let socket: WebSocket | undefined
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`)
      await once(socket, 'message')
      const queuedBytes = vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get').mockReturnValue(16 * 1024 * 1024)
      const closed = once(socket, 'close')
      try {
        server.broadcastLiveEvent({ type: 'typing', botId: 'bot', isTyping: true })
        await closed
      } finally {
        queuedBytes.mockRestore()
      }
      expect(server.getState().devices[0]?.connected).toBe(false)
    } finally {
      socket?.terminate()
      await server.stop()
    }
  })

  it('serves full snapshots to legacy v1 clients and dirty patches to negotiated clients, resyncing on revision mismatch', async () => {
    let refreshes = 0
    const server = new MobileSyncServer({
      defaultPort: 0,
      refreshSnapshot: async () => { refreshes++ }
    })
    const sockets: WebSocket[] = []
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      const wsBase = `${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}`
      const legacy = new WebSocket(wsBase)
      const patched = new WebSocket(`${wsBase}&caps=snapshot-patch-v1,orca-platform-v1,extended-platforms-v1`)
      const upgraded = new WebSocket(wsBase)
      sockets.push(legacy, patched, upgraded)

      const legacyFrames: Array<Record<string, unknown>> = []
      const patchedFrames: Array<Record<string, any>> = []
      legacy.on('message', (raw) => legacyFrames.push(JSON.parse(String(raw))))
      patched.on('message', (raw) => patchedFrames.push(JSON.parse(String(raw))))
      await Promise.all([once(legacy, 'message'), once(patched, 'message'), once(upgraded, 'message')])

      upgraded.send(JSON.stringify({ type: 'hello', capabilities: ['snapshot-patch-v1', 'orca-platform-v1', 'extended-platforms-v1'] }))
      await once(upgraded, 'message')

      server.updateSnapshot({
        version: 1,
        updatedAtMs: 1,
        hostName: 'Test',
        selectedBotId: 'bot_1',
        groups: [],
        bots: [{ id: 'bot_1', platformId: 'hermes', name: 'Hermes', groupId: 'g', activeAccountId: 'acc_1', lastActivityAt: 1 }],
        accounts: { acc_1: { id: 'acc_1', platformId: 'hermes', displayName: 'H', handle: 'h', status: 'online' } },
        messages: { bot_1: [{ id: 'm1', botId: 'bot_1', accountId: 'acc_1', role: 'bot', text: 'v1', createdAt: 1 }] },
        approvals: {},
        rooms: []
      }, true, { epoch: 'epoch-1', revision: 1 })

      const nextFrames = await Promise.all([once(legacy, 'message'), once(patched, 'message'), once(upgraded, 'message')])
      expect(nextFrames.every((f) => JSON.parse(String(f[0])).type === 'snapshot')).toBe(true)
      const patchBase = patchedFrames.at(-1)!
      expect(patchBase.snapshotRevision).toBe(1)

      server.applySnapshotPatch({
        epoch: 'epoch-1',
        baseRevision: 1,
        revision: 2,
        updatedAtMs: 2,
        messages: {
          upsert: { bot_1: [{ id: 'm1', botId: 'bot_1', accountId: 'acc_1', role: 'bot', text: 'v2 streamed', createdAt: 1 }] },
          remove: []
        }
      })

      const [[legacyRaw], [patchRaw], [upgradedRaw]] = await Promise.all([
        once(legacy, 'message'),
        once(patched, 'message'),
        once(upgraded, 'message')
      ])
      const legacyEvent = JSON.parse(String(legacyRaw))
      const patchEvent = JSON.parse(String(patchRaw))
      const upgradedEvent = JSON.parse(String(upgradedRaw))
      expect(legacyEvent.type).toBe('snapshot')
      expect(legacyEvent.snapshotRevision).toBeUndefined()
      expect(legacyEvent.snapshot.messages.bot_1[0].text).toBe('v2 streamed')
      expect(patchEvent).toMatchObject({ type: 'snapshot_patch', patch: { epoch: 'epoch-1', baseRevision: 1, revision: 2 } })
      expect(upgradedEvent.type).toBe('snapshot_patch')

      const httpSnap = await fetch(`${base}/api/mobile/v1/snapshot`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.json() as Promise<{ ok: boolean; snapshot: { messages: Record<string, Array<{ text: string }>> } }>)
      expect(httpSnap.ok).toBe(true)
      expect(httpSnap.snapshot.messages.bot_1?.[0]?.text).toBe('v2 streamed')

      const refreshesBefore = refreshes
      server.applySnapshotPatch({
        epoch: 'stale-epoch',
        baseRevision: 99,
        revision: 100,
        updatedAtMs: 3,
        selectedBotId: null
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(refreshes).toBe(refreshesBefore + 1)
      const afterMismatch = await fetch(`${base}/api/mobile/v1/snapshot`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.json() as Promise<{ snapshot: { selectedBotId: string | null } }>)
      expect(afterMismatch.snapshot.selectedBotId).toBe('bot_1')
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('gates orca entries behind the orca-platform-v1 capability on pair, HTTP, WS, patches, live events and hello upgrade', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      const { port } = await server.start()
      const base = `http://127.0.0.1:${port}`
      server.updateSnapshot({
        version: 1,
        updatedAtMs: 1,
        hostName: 'Test',
        selectedBotId: 'bot_orca',
        groups: [],
        bots: [
          { id: 'bot_hermes', platformId: 'hermes', name: 'Hermes', groupId: 'g', activeAccountId: 'acc_hermes', lastActivityAt: 1 },
          { id: 'bot_orca', platformId: 'orca', name: 'Orcy', groupId: 'g', activeAccountId: 'acc_orca', lastActivityAt: 2 }
        ],
        accounts: {
          acc_hermes: { id: 'acc_hermes', platformId: 'hermes', displayName: 'H', handle: 'h', status: 'online' },
          acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'Orcy @ local', status: 'online' }
        },
        messages: {
          bot_hermes: [{ id: 'm1', botId: 'bot_hermes', accountId: 'acc_hermes', role: 'bot', text: 'hi', createdAt: 1 }],
          bot_orca: [{ id: 'o1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'orca v1', createdAt: 2 }]
        },
        approvals: {},
        rooms: [{
          id: 'room_1', title: 'Room', mode: 'auto', goal: '', isFinal: false, running: false,
          turnLimit: 8, taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
          members: [
            { botId: 'bot_hermes', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'idle' },
            { botId: 'bot_orca', name: 'Orcy', platformId: 'orca', role: 'member', state: 'idle' }
          ],
          tasks: [], messages: [], updatedAtMs: 1
        }]
      }, true, { epoch: 'epoch-orca', revision: 1 })

      const pair = async (caps?: string) => {
        const token = parsePairingUri(server.getState().pairUri!)?.token
        const response = await fetch(`${base}/api/mobile/v1/pair${caps ? `?caps=${caps}` : ''}`, {
          method: 'POST', body: JSON.stringify({ pairToken: token })
        })
        expect(response.status).toBe(200)
        return await response.json() as {
          deviceToken: string
          snapshot: {
            selectedBotId: string | null
            bots: Array<{ id: string }>
            accounts: Record<string, unknown>
            messages: Record<string, unknown>
            rooms: Array<{ members: Array<{ botId: string; platformId?: string }> }>
          }
        }
      }

      // Pairing without caps (older build): Orca stripped everywhere.
      const legacyPair = await pair()
      expect(legacyPair.snapshot.bots.map((b) => b.id)).toEqual(['bot_hermes'])
      expect(Object.keys(legacyPair.snapshot.accounts)).toEqual(['acc_hermes'])
      expect(Object.keys(legacyPair.snapshot.messages)).toEqual(['bot_hermes'])
      expect(legacyPair.snapshot.selectedBotId).toBeNull()
      expect(legacyPair.snapshot.rooms[0]?.members[1]).toEqual({ botId: 'bot_orca', name: 'Orcy', role: 'member', state: 'idle' })

      // Pairing with caps=orca-platform-v1: Orca included.
      const orcaPair = await pair('orca-platform-v1')
      expect(orcaPair.snapshot.bots.map((b) => b.id)).toEqual(['bot_hermes', 'bot_orca'])
      expect(orcaPair.snapshot.selectedBotId).toBe('bot_orca')
      expect(orcaPair.snapshot.rooms[0]?.members[1]?.platformId).toBe('orca')

      const deviceToken = legacyPair.deviceToken
      const httpSnapshot = async (caps?: string) => {
        const response = await fetch(`${base}/api/mobile/v1/snapshot${caps ? `?caps=${caps}` : ''}`, {
          headers: { Authorization: `Bearer ${deviceToken}` }
        })
        expect(response.status).toBe(200)
        return (await response.json() as { snapshot: { bots: Array<{ id: string }> } }).snapshot
      }
      expect((await httpSnapshot()).bots.map((b) => b.id)).toEqual(['bot_hermes'])
      expect((await httpSnapshot('snapshot-patch-v1')).bots.map((b) => b.id)).toEqual(['bot_hermes'])
      expect((await httpSnapshot('snapshot-patch-v1,orca-platform-v1')).bots.map((b) => b.id))
        .toEqual(['bot_hermes', 'bot_orca'])

      const connect = (caps?: string) => {
        const ws = new WebSocket(
          `${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${deviceToken}${caps ? `&caps=${caps}` : ''}`
        )
        sockets.push(ws)
        const frames: Array<Record<string, any>> = []
        ws.on('message', (raw) => frames.push(JSON.parse(String(raw))))
        return { ws, frames }
      }
      const waitForFrames = async (frames: unknown[], count: number) => {
        const deadline = Date.now() + 2_000
        while (frames.length < count) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} frames, got ${frames.length}`)
          await new Promise((r) => setTimeout(r, 5))
        }
      }
      const legacy = connect()
      const patchOnly = connect('snapshot-patch-v1')
      const orcaPatch = connect('snapshot-patch-v1,orca-platform-v1,extended-platforms-v1')
      const hello = connect()
      const clients = [legacy, patchOnly, orcaPatch, hello]
      await Promise.all(clients.map((c) => waitForFrames(c.frames, 1)))

      const botIds = (frame: Record<string, any>) => frame.snapshot.bots.map((b: { id: string }) => b.id)
      expect(botIds(legacy.frames[0]!)).toEqual(['bot_hermes'])
      expect(legacy.frames[0]!.snapshotRevision).toBeUndefined()
      expect(legacy.frames[0]!.snapshot.selectedBotId).toBeNull()
      // Patch-capable but no Orca cap: full filtered snapshot, still versioned.
      expect(botIds(patchOnly.frames[0]!)).toEqual(['bot_hermes'])
      expect(patchOnly.frames[0]!.snapshotRevision).toBe(1)
      expect(botIds(orcaPatch.frames[0]!)).toEqual(['bot_hermes', 'bot_orca'])
      expect(orcaPatch.frames[0]!.snapshotRevision).toBe(1)
      expect(botIds(hello.frames[0]!)).toEqual(['bot_hermes'])

      // A patch touching Orca messages: only the Orca-capable client gets the
      // patch; everyone else gets a full (filtered where required) snapshot.
      server.applySnapshotPatch({
        epoch: 'epoch-orca',
        baseRevision: 1,
        revision: 2,
        updatedAtMs: 2,
        messages: {
          upsert: { bot_orca: [{ id: 'o1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'orca v2', createdAt: 2 }] },
          remove: []
        }
      })
      await Promise.all(clients.map((c) => waitForFrames(c.frames, 2)))
      expect(legacy.frames[1]!.type).toBe('snapshot')
      expect(botIds(legacy.frames[1]!)).toEqual(['bot_hermes'])
      expect(legacy.frames[1]!.snapshotRevision).toBeUndefined()
      expect(patchOnly.frames[1]!.type).toBe('snapshot')
      expect(botIds(patchOnly.frames[1]!)).toEqual(['bot_hermes'])
      expect(patchOnly.frames[1]!.snapshotRevision).toBe(2)
      expect(orcaPatch.frames[1]).toMatchObject({ type: 'snapshot_patch', patch: { revision: 2 } })
      expect(hello.frames[1]!.type).toBe('snapshot')
      expect(botIds(hello.frames[1]!)).toEqual(['bot_hermes'])

      // Orca live events reach only Orca-capable clients; a Hermes event
      // afterwards acts as a barrier proving the Orca ones were skipped.
      server.broadcastLiveEvent({ type: 'message_delta', botId: 'bot_orca', accountId: 'acc_orca', messageId: 'o2', text: 'streaming' })
      server.broadcastLiveEvent({ type: 'typing', botId: 'bot_orca', isTyping: true })
      server.broadcastLiveEvent({ type: 'status', accountId: 'acc_orca', status: 'busy' })
      server.broadcastLiveEvent({
        type: 'message', botId: 'bot_orca',
        message: { id: 'o3', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'done', createdAt: 3 }
      })
      server.broadcastLiveEvent({ type: 'approvals', accountId: 'acc_orca', pending: [] })
      server.broadcastLiveEvent({ type: 'typing', botId: 'bot_hermes', isTyping: true })
      await Promise.all([
        waitForFrames(legacy.frames, 3),
        waitForFrames(patchOnly.frames, 3),
        waitForFrames(orcaPatch.frames, 8),
        waitForFrames(hello.frames, 3)
      ])
      for (const client of [legacy, patchOnly, hello]) {
        expect(client.frames[2]).toMatchObject({ type: 'typing', botId: 'bot_hermes' })
        // No Orca platform/account entries (a room member may still carry
        // the botId, just without its platformId).
        expect(JSON.stringify(client.frames)).not.toContain('"orca"')
        expect(JSON.stringify(client.frames)).not.toContain('acc_orca')
      }
      expect(orcaPatch.frames.slice(2).map((f) => f.type)).toEqual([
        'message_delta', 'typing', 'status', 'message', 'approvals', 'typing'
      ])

      // Hello upgrade: full snapshot resent with Orca, then Orca events flow.
      hello.ws.send(JSON.stringify({ type: 'hello', capabilities: ['orca-platform-v1'] }))
      await waitForFrames(hello.frames, 4)
      expect(hello.frames[3]!.type).toBe('snapshot')
      expect(botIds(hello.frames[3]!)).toEqual(['bot_hermes', 'bot_orca'])
      expect(hello.frames[3]!.snapshot.selectedBotId).toBe('bot_orca')
      expect(hello.frames[3]!.snapshot.messages.bot_orca[0].text).toBe('orca v2')
      expect(hello.frames[3]!.snapshotRevision).toBeUndefined()
      server.broadcastLiveEvent({ type: 'typing', botId: 'bot_orca', isTyping: false })
      await waitForFrames(hello.frames, 5)
      expect(hello.frames[4]).toMatchObject({ type: 'typing', botId: 'bot_orca', isTyping: false })
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('strips orca bots, accounts, messages, approvals and room platformIds from offline encrypted bundles', () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    server.updateSnapshot({
      version: 1,
      updatedAtMs: 1,
      hostName: 'Test',
      selectedBotId: 'bot_orca',
      groups: [],
      bots: [
        { id: 'bot_hermes', platformId: 'hermes', name: 'Hermes', groupId: 'g', activeAccountId: 'acc_hermes', lastActivityAt: 1 },
        { id: 'bot_orca', platformId: 'orca', name: 'Orcy', groupId: 'g', activeAccountId: 'acc_orca', lastActivityAt: 2 }
      ],
      accounts: {
        acc_hermes: { id: 'acc_hermes', platformId: 'hermes', displayName: 'H', handle: 'h', status: 'online' },
        acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'Orcy @ local', status: 'online' }
      },
      messages: {
        bot_hermes: [{ id: 'm1', botId: 'bot_hermes', accountId: 'acc_hermes', role: 'bot', text: 'hi', createdAt: 1 }],
        bot_orca: [{ id: 'o1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'orca v1', createdAt: 2 }]
      },
      approvals: {
        acc_hermes: [{ id: 'ap_h', status: 'pending', title: 'Hermes approval' }],
        acc_orca: [{ id: 'ap_o', status: 'pending', title: 'Orca approval' }]
      },
      rooms: [{
        id: 'room_1', title: 'Room', mode: 'auto', goal: '', isFinal: false, running: false,
        turnLimit: 8, taskCounts: { open: 0, working: 0, done: 0, failed: 0, total: 0 },
        members: [
          { botId: 'bot_hermes', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'idle' },
          { botId: 'bot_orca', name: 'Orcy', platformId: 'orca', role: 'member', state: 'idle' }
        ],
        tasks: [], messages: [], updatedAtMs: 1
      }]
    }, false)

    const bundle = server.createOfflineEncryptedBundle()
    const outer = JSON.parse(bundle.bundleJson) as { format: string; payload: string }
    expect(outer.format).toBe('botark-sync-v1')
    const inner = JSON.parse(decryptAesGcmCombined(outer.payload, bundle.transferKey)) as {
      snapshot: MobileWorkspaceSnapshot
    }
    const snap = inner.snapshot
    expect(snap.bots.map((b) => b.id)).toEqual(['bot_hermes'])
    expect(snap.selectedBotId).toBeNull()
    expect(Object.keys(snap.accounts)).toEqual(['acc_hermes'])
    expect(Object.keys(snap.messages)).toEqual(['bot_hermes'])
    expect(Object.keys(snap.approvals)).toEqual(['acc_hermes'])
    expect(snap.rooms?.[0]?.members).toEqual([
      { botId: 'bot_hermes', name: 'Hermes', platformId: 'hermes', role: 'coordinator', state: 'idle' },
      { botId: 'bot_orca', name: 'Orcy', role: 'member', state: 'idle' }
    ])
    expect(JSON.stringify(snap)).not.toContain('"orca"')
    expect(JSON.stringify(snap)).not.toContain('acc_orca')
  })

  it('creates collaboration rooms only for authenticated devices with strict validation and idempotent retries', async () => {
    const calls: MobileRoomCreateCommand[] = []
    const createdRoom: NonNullable<MobileWorkspaceSnapshot['rooms']>[number] = {
      id: 'room_created_1',
      title: '发布互审',
      mode: 'manual',
      goal: '请审阅方案',
      isFinal: false,
      running: true,
      turnLimit: 6,
      taskCounts: { open: 1, working: 0, done: 0, failed: 0, total: 1 },
      members: [],
      tasks: [],
      messages: [],
      updatedAtMs: 1
    }
    const onCreateRoom = vi.fn(async (cmd: MobileRoomCreateCommand): Promise<MobileRoomCreateResult> => {
      calls.push(cmd)
      if (cmd.memberIds.includes('bot_orca')) {
        // Orca bots are room-eligible now; 'bot_today' plays the ineligible role.
        return { ok: true, roomId: 'room_created_orca', room: createdRoom }
      }
      if (cmd.memberIds.includes('bot_today')) {
        return { ok: false, status: 400, code: 'ineligible_bot', message: 'Today is not eligible for collaboration rooms' }
      }
      if (cmd.memberIds.includes('bot_missing')) {
        return { ok: false, status: 404, code: 'unknown_bot', message: 'Bot "bot_missing" was not found on the desktop' }
      }
      if (cmd.memberIds.includes('bot_offline')) {
        return { ok: false, status: 409, code: 'bot_offline', message: 'Muse is not connected on the desktop' }
      }
      return { ok: true, roomId: 'room_created_1', room: createdRoom }
    })
    const server = new MobileSyncServer({ defaultPort: 0, onCreateRoom })
    try {
      const { base, deviceToken, deviceId } = await pairTestDevice(server)
      const post = (body: unknown, token = deviceToken) =>
        fetch(`${base}/api/mobile/v1/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: typeof body === 'string' ? body : JSON.stringify(body)
        })

      expect((await post({ memberIds: ['bot_1', 'bot_2'] }, '')).status).toBe(401)
      expect((await post({ memberIds: ['bot_1', 'bot_2'] }, 'wrong-token')).status).toBe(401)

      const invalidCases: Array<[unknown, string]> = [
        ['{not-json', 'invalid_request'],
        [{}, 'invalid_request'],
        [{ memberIds: ['bot_1'] }, 'invalid_member_count'],
        [{ memberIds: ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7'] }, 'invalid_member_count'],
        [{ memberIds: ['bot_1', 'bot_1'] }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], mode: 'coordinator' }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], turnLimit: 0 }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], turnLimit: 25 }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], turnLimit: 2.5 }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], title: 'x'.repeat(121) }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], goal: 'g'.repeat(8_001) }, 'invalid_request'],
        [{ memberIds: ['bot_1', 'bot_2'], clientRequestId: 'bad id' }, 'invalid_request']
      ]
      for (const [payload, code] of invalidCases) {
        const res = await post(payload)
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ ok: false, code })
      }
      expect(calls).toHaveLength(0)

      const ineligible = await post({ memberIds: ['bot_today', 'bot_1'] })
      expect(ineligible.status).toBe(400)
      expect(await ineligible.json()).toMatchObject({ ok: false, code: 'ineligible_bot' })
      expect((await post({ memberIds: ['bot_missing', 'bot_1'] })).status).toBe(404)
      expect((await post({ memberIds: ['bot_offline', 'bot_1'] })).status).toBe(409)

      const payload = {
        title: '  发布互审  ',
        goal: '  请审阅方案  ',
        memberIds: ['bot_grok', 'bot_muse'],
        mode: 'manual',
        turnLimit: 6,
        clientRequestId: 'ios_roomcreate_1'
      }
      const created = await post(payload)
      expect(created.status).toBe(201)
      expect(await created.json()).toEqual({ ok: true, roomId: 'room_created_1', room: createdRoom })
      expect(calls.at(-1)).toEqual({
        deviceId,
        title: '发布互审',
        goal: '请审阅方案',
        memberIds: ['bot_grok', 'bot_muse'],
        mode: 'manual',
        turnLimit: 6,
        clientRequestId: 'ios_roomcreate_1'
      })
      const callCount = calls.length

      const retry = await post(payload)
      expect(retry.status).toBe(201)
      expect(await retry.json()).toEqual({ ok: true, roomId: 'room_created_1' })
      expect(calls).toHaveLength(callCount)

      const conflict = await post({ ...payload, title: 'Changed title' })
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ ok: false, code: 'duplicate_request' })
      expect(calls).toHaveLength(callCount)
    } finally {
      await server.stop()
    }

    const noRenderer = new MobileSyncServer({ defaultPort: 0 })
    try {
      const { base, deviceToken } = await pairTestDevice(noRenderer)
      const unavailable = await fetch(`${base}/api/mobile/v1/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deviceToken}` },
        body: JSON.stringify({ memberIds: ['bot_1', 'bot_2'] })
      })
      expect(unavailable.status).toBe(503)
      expect(await unavailable.json()).toMatchObject({ ok: false, code: 'unavailable' })
    } finally {
      await noRenderer.stop()
    }
  })

  it('advertises room-create-v1 capabilities only to clients that negotiate room-create-v1', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    const sockets: WebSocket[] = []
    try {
      const { port } = await server.start()
      const base = `http://127.0.0.1:${port}`
      server.updateSnapshot({
        version: 1, updatedAtMs: 1, hostName: 'Test', selectedBotId: null,
        groups: [], bots: [], accounts: {}, messages: {}, approvals: {}, rooms: []
      }, true, { epoch: 'epoch-caps', revision: 1 })

      const ping = await fetch(`${base}/api/mobile/v1/ping`).then((r) => r.json() as Promise<Record<string, unknown>>)
      expect(ping['capabilities']).toEqual(['room-create-v1'])

      const pair = async (caps?: string) => {
        const token = parsePairingUri(server.getState().pairUri!)?.token
        const response = await fetch(`${base}/api/mobile/v1/pair${caps ? `?caps=${caps}` : ''}`, {
          method: 'POST', body: JSON.stringify({ pairToken: token })
        })
        expect(response.status).toBe(200)
        return await response.json() as { deviceToken: string; capabilities?: string[] }
      }
      const legacyPair = await pair('orca-platform-v1')
      expect('capabilities' in legacyPair).toBe(false)
      const capablePair = await pair('orca-platform-v1,room-create-v1')
      expect(capablePair.capabilities).toEqual(['room-create-v1'])

      const getSnapshot = async (caps?: string) => {
        const response = await fetch(`${base}/api/mobile/v1/snapshot${caps ? `?caps=${caps}` : ''}`, {
          headers: { Authorization: `Bearer ${legacyPair.deviceToken}` }
        })
        expect(response.status).toBe(200)
        return await response.json() as { capabilities?: string[] }
      }
      expect('capabilities' in await getSnapshot('orca-platform-v1')).toBe(false)
      expect((await getSnapshot('orca-platform-v1,room-create-v1')).capabilities).toEqual(['room-create-v1'])

      const firstFrame = (caps?: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(
          `${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${legacyPair.deviceToken}${caps ? `&caps=${caps}` : ''}`
        )
        sockets.push(ws)
        ws.once('error', reject)
        ws.once('message', (raw) => resolve(JSON.parse(String(raw)) as Record<string, unknown>))
      })
      const legacyWs = await firstFrame('orca-platform-v1')
      expect('capabilities' in legacyWs).toBe(false)
      const capableWs = await firstFrame('orca-platform-v1,room-create-v1')
      expect(capableWs['capabilities']).toEqual(['room-create-v1'])

      const upgradedFrames: Array<Record<string, unknown>> = []
      const upgrading = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${legacyPair.deviceToken}`)
      sockets.push(upgrading)
      upgrading.on('message', (raw) => upgradedFrames.push(JSON.parse(String(raw)) as Record<string, unknown>))
      await vi.waitFor(() => expect(upgradedFrames).toHaveLength(1))
      expect('capabilities' in upgradedFrames[0]!).toBe(false)
      upgrading.send(JSON.stringify({ type: 'hello', capabilities: ['room-create-v1'] }))
      await vi.waitFor(() => expect(upgradedFrames).toHaveLength(2))
      expect(upgradedFrames[1]?.['capabilities']).toEqual(['room-create-v1'])
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('scopes room-create idempotency by authenticated device ID and ignores spoofed device IDs', async () => {
    const calls: MobileRoomCreateCommand[] = []
    const server = new MobileSyncServer({
      defaultPort: 0,
      onCreateRoom: async (cmd) => {
        calls.push(cmd)
        return { ok: true, roomId: `room_${calls.length}` }
      }
    })
    try {
      const first = await pairTestDevice(server)
      const second = await pairTestDevice(server, { deviceName: 'Pixel', deviceModel: 'Android' })
      expect(first.deviceId).not.toBe(second.deviceId)

      const post = (device: { base: string; deviceToken: string }, body: unknown) =>
        fetch(`${device.base}/api/mobile/v1/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${device.deviceToken}` },
          body: JSON.stringify(body)
        })

      const shared = { title: 'Shared ID', memberIds: ['bot_1', 'bot_2'], clientRequestId: 'shared_req_1' }
      const createdFirst = await post(first, { ...shared, deviceId: second.deviceId })
      expect(createdFirst.status).toBe(201)
      expect(await createdFirst.json()).toEqual({ ok: true, roomId: 'room_1' })
      expect(calls[0]).toEqual({ ...shared, deviceId: first.deviceId })

      const createdSecond = await post(second, shared)
      expect(createdSecond.status).toBe(201)
      expect(await createdSecond.json()).toEqual({ ok: true, roomId: 'room_2' })
      expect(calls[1]).toEqual({ ...shared, deviceId: second.deviceId })
      expect(calls).toHaveLength(2)

      const retryFirst = await post(first, shared)
      expect(retryFirst.status).toBe(201)
      expect(await retryFirst.json()).toEqual({ ok: true, roomId: 'room_1' })

      const conflictSecond = await post(second, { ...shared, title: 'Changed' })
      expect(conflictSecond.status).toBe(409)
      expect(await conflictSecond.json()).toMatchObject({ ok: false, code: 'duplicate_request' })
      expect(calls).toHaveLength(2)

      const withoutRequestId = await post(second, { memberIds: ['bot_1', 'bot_2'] })
      expect(withoutRequestId.status).toBe(201)
      expect(calls[2]).toEqual({ memberIds: ['bot_1', 'bot_2'], deviceId: second.deviceId })
    } finally {
      await server.stop()
    }
  })

  it('fans out UTF-8 text frames across mixed-capability sockets while preserving Orca live-event filtering', async () => {
    const server = new MobileSyncServer({ defaultPort: 0, hostName: 'Fanout-Mac' })
    const sockets: WebSocket[] = []
    try {
      const device = await pairTestDevice(server)
      const wsBase = `${device.base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${device.deviceToken}`
      server.updateSnapshot({
        version: 1,
        updatedAtMs: 1,
        hostName: 'Fanout-Mac',
        selectedBotId: 'bot_1',
        groups: [],
        bots: [
          { id: 'bot_1', platformId: 'hermes', name: 'Hermes 🤖', groupId: 'g1', activeAccountId: 'acc_1', lastActivityAt: 1 },
          { id: 'bot_orca', platformId: 'orca', name: 'Orca', groupId: 'g1', activeAccountId: 'acc_orca', lastActivityAt: 1 }
        ],
        accounts: {
          acc_1: { id: 'acc_1', platformId: 'hermes', displayName: 'Hermes', handle: '@h', status: 'busy' },
          acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orca', handle: '@o', status: 'online' }
        },
        messages: {
          bot_1: [{ id: 'm1', botId: 'bot_1', accountId: 'acc_1', role: 'bot', text: 'Hello "世界"', createdAt: 1 }],
          bot_orca: [{ id: 'm2', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'Secret orca', createdAt: 1 }]
        },
        approvals: {}
      }, true, { epoch: 'ep1', revision: 1 })

      const connect = async (caps: string) => {
        const ws = new WebSocket(caps ? `${wsBase}&caps=${caps}` : wsBase)
        sockets.push(ws)
        const frames: Array<{ json: Record<string, unknown>; isBinary: boolean }> = []
        ws.on('message', (raw, isBinary) => {
          frames.push({ json: JSON.parse(String(raw)) as Record<string, unknown>, isBinary })
        })
        await once(ws, 'open')
        await vi.waitFor(() => expect(frames.length).toBe(1))
        return frames
      }

      const legacy = await connect('')
      const patchOnly = await connect('snapshot-patch-v1')
      const modern = await connect('snapshot-patch-v1,orca-platform-v1,extended-platforms-v1,room-create-v1,decisions-v1')

      server.applySnapshotPatch({
        epoch: 'ep1',
        baseRevision: 1,
        revision: 2,
        updatedAtMs: 2,
        messages: {
          upsert: {
            bot_1: [{ id: 'm1', botId: 'bot_1', accountId: 'acc_1', role: 'bot', text: 'Hello "世界" updated', createdAt: 2 }]
          },
          remove: []
        }
      })
      server.broadcastLiveEvent({ type: 'message_delta', botId: 'bot_orca', accountId: 'acc_orca', messageId: 'm2', text: 'orca delta' })
      server.broadcastLiveEvent({ type: 'message_delta', botId: 'bot_1', accountId: 'acc_1', messageId: 'm1', text: 'hermes delta' })

      await vi.waitFor(() => {
        expect(legacy.length).toBe(3)
        expect(patchOnly.length).toBe(3)
        expect(modern.length).toBe(4)
      })
      for (const frames of [legacy, patchOnly, modern]) {
        for (const frame of frames) expect(frame.isBinary).toBe(false)
      }
      expect(legacy[1]?.json['type']).toBe('snapshot')
      expect(JSON.stringify(legacy[1]?.json)).not.toContain('orca')
      expect(patchOnly[1]?.json['type']).toBe('snapshot')
      expect(patchOnly[1]?.json['snapshotRevision']).toBe(2)
      expect(modern[1]?.json['type']).toBe('snapshot_patch')
      expect(modern[2]?.json).toMatchObject({ type: 'message_delta', botId: 'bot_orca', text: 'orca delta' })
      expect(modern[3]?.json).toMatchObject({ type: 'message_delta', botId: 'bot_1', text: 'hermes delta' })
      expect(legacy[2]?.json).toMatchObject({ type: 'message_delta', botId: 'bot_1', text: 'hermes delta' })
    } finally {
      for (const ws of sockets) ws.terminate()
      await server.stop()
    }
  })

  it('replaces lone UTF-16 surrogates in WS and HTTP JSON without corrupting emoji pairs or literal escapes', async () => {
    const server = new MobileSyncServer({ defaultPort: 0, hostName: 'Desk\uD800top' })
    let socket: WebSocket | undefined
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      server.updateSnapshot({
        version: 1,
        updatedAtMs: 1,
        hostName: 'Desk\uD800top',
        selectedBotId: null,
        groups: [],
        bots: [],
        accounts: {},
        messages: {
          bot_1: [{
            id: 'm1',
            botId: 'bot_1',
            accountId: 'acc_1',
            role: 'bot',
            text: 'high\uD800 low\uDC00 pair\uD83D\uDE00 literal \\ud800 slash\\\uD800 end',
            createdAt: 1
          }]
        },
        approvals: {}
      }, false)

      const httpRaw = await fetch(`${base}/api/mobile/v1/snapshot?caps=decisions-v1`, {
        headers: { Authorization: `Bearer ${deviceToken}` }
      }).then((r) => r.text())
      expect(httpRaw).not.toMatch(/(?<!\\)\\u[dD]800/)
      const httpSnap = JSON.parse(httpRaw) as { snapshot: { hostName: string; messages: Record<string, Array<{ text: string }>> } }
      expect(httpSnap.snapshot.hostName).toBe('Desk\uFFFDtop')
      expect(httpSnap.snapshot.messages.bot_1?.[0]?.text).toBe(
        'high\uFFFD low\uFFFD pair\uD83D\uDE00 literal \\ud800 slash\\\uFFFD end'
      )

      const frames: Array<{ raw: string; isBinary: boolean }> = []
      socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${encodeURIComponent(deviceToken)}&caps=decisions-v1`)
      socket.on('message', (data, isBinary) => frames.push({ raw: String(data), isBinary }))
      await vi.waitFor(() => expect(frames.length).toBe(1))
      server.broadcastLiveEvent({
        type: 'message_delta',
        botId: 'bot_1',
        accountId: 'acc_1',
        messageId: 'm2',
        text: 'delta\uDFFF\uD83D\uDE00'
      })
      await vi.waitFor(() => expect(frames.length).toBe(2))

      for (const frame of frames) {
        expect(frame.isBinary).toBe(false)
        expect(Buffer.from(frame.raw, 'utf8').toString('utf8')).toBe(frame.raw)
      }
      expect(JSON.parse(frames[0]!.raw)).toMatchObject({
        type: 'snapshot',
        snapshot: {
          hostName: 'Desk\uFFFDtop',
          messages: { bot_1: [{ text: 'high\uFFFD low\uFFFD pair\uD83D\uDE00 literal \\ud800 slash\\\uFFFD end' }] }
        }
      })
      expect(JSON.parse(frames[1]!.raw)).toMatchObject({
        type: 'message_delta',
        text: 'delta\uFFFD\uD83D\uDE00'
      })
    } finally {
      socket?.terminate()
      await server.stop()
    }
  })

  it('delivers initial snapshots larger than 1 MiB intact as UTF-8 text frames', async () => {
    const server = new MobileSyncServer({ defaultPort: 0 })
    let socket: WebSocket | undefined
    try {
      const { base, deviceToken } = await pairTestDevice(server)
      const largeDataUrl = `data:image/png;base64,${'A'.repeat(1_400_000)}`
      server.updateSnapshot({
        version: 1,
        updatedAtMs: 1,
        hostName: 'Test',
        selectedBotId: null,
        groups: [],
        bots: [],
        accounts: {},
        messages: {
          bot_1: [{
            id: 'm1',
            botId: 'bot_1',
            accountId: 'acc_1',
            role: 'user',
            text: 'photo',
            createdAt: 1,
            media: [{ kind: 'image', path: largeDataUrl, name: 'large.png', mimeType: 'image/png' }]
          }]
        },
        approvals: {}
      }, false)

      const frames: Array<{ raw: Buffer; isBinary: boolean }> = []
      socket = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${encodeURIComponent(deviceToken)}&caps=decisions-v1`)
      socket.on('message', (data, isBinary) => frames.push({ raw: Buffer.from(data as Buffer), isBinary }))
      await vi.waitFor(() => expect(frames.length).toBe(1))

      expect(frames[0]!.isBinary).toBe(false)
      expect(frames[0]!.raw.byteLength).toBeGreaterThan(1024 * 1024)
      const decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frames[0]!.raw)) as {
        type: string
        snapshot: { messages: Record<string, Array<{ media?: Array<{ path: string }> }>> }
      }
      expect(decoded.type).toBe('snapshot')
      expect(decoded.snapshot.messages.bot_1?.[0]?.media?.[0]?.path).toBe(largeDataUrl)
    } finally {
      socket?.terminate()
      await server.stop()
    }
  })
})

function heartbeatTicker(intervalMs = 15_000): (intervals?: number) => Promise<void> {
  const realSetTimeout = setTimeout
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  return async (intervals = 1) => {
    for (let i = 0; i < intervals; i++) {
      await vi.advanceTimersByTimeAsync(intervalMs)
      await new Promise<void>((resolve) => realSetTimeout(resolve, 5))
    }
  }
}

async function pairTestDevice(
  server: MobileSyncServer,
  device: { deviceName?: string; deviceModel?: string } = {}
): Promise<{ base: string; deviceToken: string; deviceId: string }> {
  if (!server.getState().running) await server.start()
  const { port, pairUri } = server.getState()
  const base = `http://127.0.0.1:${port}`
  const response = await fetch(`${base}/api/mobile/v1/pair`, {
    method: 'POST', body: JSON.stringify({ pairToken: parsePairingUri(pairUri!)?.token, ...device })
  })
  expect(response.status).toBe(200)
  const { deviceToken, deviceId } = await response.json() as { deviceToken: string; deviceId: string }
  return { base, deviceToken, deviceId }
}
