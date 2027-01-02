import { createServer, type Server } from 'node:http'
import { connect as connectTcp } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeFrame, decodeHeader, encodeFrame } from './envelope'
import { PeerFiles } from './files'
import {
  beginReconnectResponder,
  buildReconnectMsg1,
  finishReconnectInitiator,
  finishReconnectResponder,
  openFrame,
  sealFrame
} from './handshake'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { createInvite } from './invite'
import { OUTBOX_PER_PEER } from './limits'
import { HandshakeAdmission } from './strike'
import { FrameQueue, openSocket, PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []
const extras: Server[] = []

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  await Promise.all(extras.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function box(): IdentitySecretBox {
  return {
    encrypt(plaintext) {
      return new Uint8Array(Buffer.concat([Buffer.from([1]), plaintext]))
    },
    decrypt(ciphertext) {
      return new Uint8Array(ciphertext.subarray(1))
    }
  }
}

function boot(name: string, port: number, extra?: {
  bufferedAmount?: () => number
  allowTestFrames?: boolean
  connectTimeoutMs?: number
  flushDelayMs?: number
  transportNonce?: { rehandshakeAt?: number }
}): {
  service: PeerSyncService
  identity: PeerSyncIdentity
  dir: string
} {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-review-'))
  dirs.push(dir)
  const identity = PeerSyncIdentity.open(dir, box())
  const service = new PeerSyncService({
    directory: dir,
    identity,
    bindHosts: ['127.0.0.1'],
    advertiseHosts: [name],
    port,
    allowLoopback: true,
    resolveHost: async (host) => (host.endsWith('.local') ? ['127.0.0.1'] : ['8.8.8.8']),
    bufferedAmount: extra?.bufferedAmount,
    allowTestFrames: extra?.allowTestFrames,
    connectTimeoutMs: extra?.connectTimeoutMs,
    flushDelayMs: extra?.flushDelayMs,
    transportNonce: extra?.transportNonce
  })
  running.push(service)
  return { service, identity, dir }
}

async function listen(server: Server, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

function malformedUpgrade(port: number): Promise<void> {
  return new Promise((resolve) => {
    const socket = connectTcp(port, '127.0.0.1', () => {
      socket.write(
        'GET /peer-sync/v1 HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: not-a-valid-key!!\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n'
      )
    })
    const done = () => {
      socket.destroy()
      resolve()
    }
    socket.on('data', done)
    socket.on('close', done)
    socket.on('error', done)
    socket.setTimeout(1000, done)
  })
}

describe('review regressions', () => {
  it('does not leak handshake slots on malformed upgrades and clears them on stop', async () => {
    const alice = boot('a.local', 0)
    await alice.service.start()
    const port = alice.service.getState().port!
    for (let attempt = 0; attempt < 6; attempt += 1) await malformedUpgrade(port)
    expect(alice.service.handshakeSlots).toBe(0)
    const bob = boot('b.local', 0)
    await bob.service.start()
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    expect(bob.service.getState().peers).toHaveLength(1)
    await alice.service.stop()
    expect(alice.service.handshakeSlots).toBe(0)
    await alice.service.start()
    expect(alice.service.handshakeSlots).toBe(0)
    const carol = boot('c.local', 0)
    await carol.service.start()
    await carol.service.pair(alice.service.rotateInvite().inviteToken!)
    expect(carol.service.getState().peers).toHaveLength(1)
  })

  it('ignores an ack that names another peer\'s queued message', async () => {
    let blocked = true
    const alice = boot('a.local', 0, { bufferedAmount: () => (blocked ? 999999 : 0), allowTestFrames: true })
    const bob = boot('b.local', 0, { allowTestFrames: true })
    const carol = boot('c.local', 0, { allowTestFrames: true })
    await alice.service.start()
    await bob.service.start()
    await carol.service.start()
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    await carol.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('b.local')))!.peerId
    const carolId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('c.local')))!.peerId
    const aliceForBob = bob.service.getState().peers[0]!.peerId
    const aliceForCarol = carol.service.getState().peers[0]!.peerId
    alice.service.accept(bobId)
    alice.service.accept(carolId)
    bob.service.accept(aliceForBob)
    carol.service.accept(aliceForCarol)
    await waitFor(() => alice.service.getState().peers.every((peer) => peer.remoteAccepted && peer.connected))
    const sent = alice.service.send(bobId, 'for bob only')
    expect(JSON.parse((await import('node:fs')).readFileSync(join(alice.dir, 'outbox.json'), 'utf8')).items).toEqual([
      expect.objectContaining({ id: sent.id, peerId: bobId })
    ])
    carol.service.sendTestFrame(aliceForCarol, { v: 1, type: 'ack', id: sent.id })
    await delay(80)
    const queued = JSON.parse((await import('node:fs')).readFileSync(join(alice.dir, 'outbox.json'), 'utf8')).items as Array<{ id: string }>
    expect(queued.map((item) => item.id)).toContain(sent.id)
  })

  it('frees the outbox for other peers when a peer is revoked', async () => {
    const alice = boot('a.local', 0, { bufferedAmount: () => 999999, allowTestFrames: true })
    const bob = boot('b.local', 0, { allowTestFrames: true })
    const carol = boot('c.local', 0)
    await alice.service.start()
    await bob.service.start()
    await carol.service.start()
    await bob.service.pair(alice.service.rotateInvite().inviteToken!)
    await carol.service.pair(alice.service.rotateInvite().inviteToken!)
    const bobId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('b.local')))!.peerId
    const carolId = alice.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('c.local')))!.peerId
    const aliceForBob = bob.service.getState().peers[0]!.peerId
    const aliceForCarol = carol.service.getState().peers[0]!.peerId
    alice.service.accept(bobId)
    alice.service.accept(carolId)
    bob.service.accept(aliceForBob)
    carol.service.accept(aliceForCarol)
    await waitFor(() => alice.service.getState().peers.every((peer) => peer.status === 'paired' && peer.remoteAccepted))
    for (let index = 0; index < OUTBOX_PER_PEER; index += 1) alice.service.send(bobId, `queued ${index}`)
    expect(alice.service.send(carolId, 'not starved').id).toBeTruthy()
    alice.service.revoke(bobId)
    const afterRevoke = JSON.parse((await import('node:fs')).readFileSync(join(alice.dir, 'outbox.json'), 'utf8')).items as Array<{ peerId: string }>
    expect(afterRevoke.some((item) => item.peerId === bobId)).toBe(false)
    expect(alice.service.send(carolId, 'after local revoke').id).toBeTruthy()

    const alice2 = boot('a.local', 0, { bufferedAmount: () => 999999, allowTestFrames: true })
    const bob2 = boot('b.local', 0, { allowTestFrames: true })
    const carol2 = boot('c.local', 0)
    await alice2.service.start()
    await bob2.service.start()
    await carol2.service.start()
    await bob2.service.pair(alice2.service.rotateInvite().inviteToken!)
    await carol2.service.pair(alice2.service.rotateInvite().inviteToken!)
    const bob2Id = alice2.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('b.local')))!.peerId
    const carol2Id = alice2.service.getState().peers.find((peer) => peer.endpoints.some((endpoint) => endpoint.startsWith('c.local')))!.peerId
    alice2.service.accept(bob2Id)
    alice2.service.accept(carol2Id)
    bob2.service.accept(bob2.service.getState().peers[0]!.peerId)
    carol2.service.accept(carol2.service.getState().peers[0]!.peerId)
    await waitFor(() => alice2.service.getState().peers.every((peer) => peer.remoteAccepted))
    for (let index = 0; index < OUTBOX_PER_PEER; index += 1) alice2.service.send(bob2Id, `remote ${index}`)
    bob2.service.sendTestFrame(bob2.service.getState().peers[0]!.peerId, { v: 1, type: 'pair.revoke' })
    await waitFor(() => alice2.service.getState().peers.find((peer) => peer.peerId === bob2Id)?.status === 'revoked')
    expect(alice2.service.send(carol2Id, 'after remote revoke').id).toBeTruthy()
    const alicePort = alice2.service.getState().port!
    const carolPort = carol2.service.getState().port!
    await alice2.service.stop()
    await carol2.service.stop()
    const aliceSmaller = alice2.identity.peerId < carol2.identity.peerId
    const restarted = new PeerSyncService({
      directory: alice2.dir,
      identity: alice2.identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['a.local'],
      port: alicePort,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1'],
      bufferedAmount: () => 0
    })
    const carolAgain = new PeerSyncService({
      directory: carol2.dir,
      identity: carol2.identity,
      bindHosts: ['127.0.0.1'],
      advertiseHosts: ['c.local'],
      port: carolPort,
      allowLoopback: true,
      resolveHost: async () => ['127.0.0.1']
    })
    running.push(restarted, carolAgain)
    if (aliceSmaller) {
      await startRetry(carolAgain)
      await startRetry(restarted)
    } else {
      await startRetry(restarted)
      await startRetry(carolAgain)
    }
    await waitFor(() => restarted.getState().peers.some((peer) => peer.peerId === carol2Id && peer.connected && peer.remoteAccepted))
    expect(restarted.send(carol2Id, 'after restart').id).toBeTruthy()
  })

  it('does not deliver a replayed id twice, even after the seen list drops it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-seen-'))
    dirs.push(dir)
    const peer = 'a'.repeat(43)
    const other = 'b'.repeat(43)
    const files = new PeerFiles(dir)
    const original = { id: 'original1', from: peer, body: 'once', at: 1, direction: 'in' as const }
    const inbound: string[] = []
    const deliver = (entry: typeof original) => {
      if (files.appendTranscript(peer, entry)) inbound.push(entry.id)
    }
    deliver(original)
    deliver(original)
    expect(inbound).toEqual(['original1'])
    expect(files.transcript(peer)).toHaveLength(1)
    for (let index = 0; index < 64; index += 1) {
      files.appendTranscript(other, { id: `other${index}xxxx`, from: other, body: 'x', at: index + 2, direction: 'in' })
    }
    deliver(original)
    expect(inbound).toEqual(['original1'])
    expect(files.transcript(peer)).toHaveLength(1)
    files.flush()
    const { rmSync: removeSeen } = await import('node:fs')
    removeSeen(join(dir, 'seen.json'))
    const reloaded = new PeerFiles(dir)
    expect(reloaded.appendTranscript(peer, original)).toBe(false)
    expect(reloaded.transcript(peer)).toHaveLength(1)
  })

  it('aborts an in-flight dial on stop, times out a stalled connect, and cleans up failed binds', async () => {
    const hung = createServer()
    extras.push(hung)
    const hungPort = await listen(hung, 0, '127.0.0.1')
    const alice = boot('a.local', 0, { connectTimeoutMs: 5000 })
    await alice.service.start()
    const invite = createInvite({
      staticPublicKey: alice.identity.publicKey(),
      signingPublicKey: alice.identity.signingPublicKey(),
      endpoints: [`a.local:${hungPort}`]
    })
    const pending = alice.service.pair(invite.token)
    const rejected = pending.then(() => false).catch(() => true)
    await delay(30)
    await alice.service.stop()
    expect(await rejected).toBe(true)
    expect(alice.service.getState().running).toBe(false)
    await alice.service.start()
    expect(alice.service.getState().running).toBe(true)

    // Structural guard: openSocket arms its dial timer with the caller's 250 ms
    // timeoutMs (not a multi-second default), so no wall-clock stopwatch is needed.
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    let dialDelays: Array<number | undefined>
    try {
      await expect(openSocket(`ws://127.0.0.1:${hungPort}/peer-sync/v1`, { timeoutMs: 250 })).rejects.toThrow(/timed out/)
      dialDelays = timerSpy.mock.calls.map((call) => call[1])
    } finally {
      timerSpy.mockRestore()
    }
    expect(dialDelays).toContain(250)
    const controller = new AbortController()
    const aborted = openSocket(`ws://127.0.0.1:${hungPort}/peer-sync/v1`, { timeoutMs: 5000, signal: controller.signal })
    controller.abort()
    await expect(aborted).rejects.toThrow(/aborted/)

    const partialDir = mkdtempSync(join(tmpdir(), 'peersync-bind-'))
    dirs.push(partialDir)
    const partialIdentity = PeerSyncIdentity.open(partialDir, box())
    const partial = new PeerSyncService({
      directory: partialDir,
      identity: partialIdentity,
      bindHosts: ['127.0.0.1', '127.0.0.1'],
      port: 0,
      allowLoopback: true
    })
    running.push(partial)
    const partialState = await partial.start()
    expect(partialState.running).toBe(true)
    expect(partialState.hosts).toEqual(['127.0.0.1'])
    await partial.stop()
    const allFailed = new PeerSyncService({
      directory: partialDir,
      identity: partialIdentity,
      bindHosts: ['127.0.0.1', '127.0.0.1'],
      port: hungPort,
      allowLoopback: true
    })
    running.push(allFailed)
    // Every bind of the requested port is EADDRINUSE, so PeerSync now starts on a free fallback port.
    const fallback = await allFailed.start()
    expect(fallback.running).toBe(true)
    expect(fallback.port).not.toBe(hungPort)
    expect(fallback.port).toBeGreaterThan(0)
    expect(fallback.hosts).toEqual(['127.0.0.1'])
    await allFailed.stop()
    const again = new PeerSyncService({
      directory: partialDir,
      identity: partialIdentity,
      bindHosts: ['127.0.0.1'],
      port: 0,
      allowLoopback: true
    })
    running.push(again)
    await again.start()
    expect(again.getState().running).toBe(true)
    expect(again.getState().port).toBeGreaterThan(0)
  })
})

async function startRetry(service: PeerSyncService): Promise<void> {
  let last: unknown
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await service.start()
      return
    } catch (error) {
      last = error
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      await delay(30 * (attempt + 1))
    }
  }
  throw last
}

describe('envelope hardening', () => {
  it('rejects empty bodies, lone surrogates, and unknown handshake headers', () => {
    expect(() => decodeFrame(encodeFrame({ v: 1, type: 'dm', id: 'abcdefgh', from: 'peer-from-value', body: '' }))).toThrow(/body/)
    const lone = JSON.stringify({ v: 1, type: 'dm', id: 'abcdefgh', from: 'peer-from-value', body: '\ud800' })
    expect(() => decodeFrame(new TextEncoder().encode(lone))).toThrow(/body/)
    expect(() => decodeHeader(new TextEncoder().encode(JSON.stringify({ v: 1, type: 'pair', extra: true })))).toThrow(/header/)
    expect(() => decodeHeader(new TextEncoder().encode(JSON.stringify({ v: 2, type: 'pair' })))).toThrow(/version/)
    expect(decodeHeader(new TextEncoder().encode(JSON.stringify({ v: 1, type: 'reconnect' })))).toBe('reconnect')
  })
})

describe('round-two review', () => {
  it('acks an inbound DM only after the transcript and seen ids are flushed', async () => {
    const alice = boot('a.local', 0, { flushDelayMs: 1500 })
    const bob = boot('b.local', 0)
    const bobId = await pairAndAccept(alice, bob)
    const sent = bob.service.send(bob.service.getState().peers[0]!.peerId, 'keep me')
    await waitFor(() => (alice.service.getState().transcripts[bobId] ?? []).some((message) => message.id === sent.id))
    const seenPath = join(alice.dir, 'seen.json')
    const transcriptPath = join(alice.dir, 'transcripts', `${bobId}.json`)
    expect(existsSync(seenPath) && readFileSync(seenPath, 'utf8').includes(sent.id)).toBe(false)
    expect(existsSync(transcriptPath) && readFileSync(transcriptPath, 'utf8').includes(sent.id)).toBe(false)
    expect(JSON.parse(readFileSync(join(bob.dir, 'outbox.json'), 'utf8')).items).toEqual([
      expect.objectContaining({ id: sent.id })
    ])
    await waitFor(() => {
      try {
        return readFileSync(seenPath, 'utf8').includes(sent.id) && readFileSync(transcriptPath, 'utf8').includes(sent.id)
      } catch {
        return false
      }
    })
    await waitFor(() => {
      const items = JSON.parse(readFileSync(join(bob.dir, 'outbox.json'), 'utf8')).items as Array<{ id: string }>
      return !items.some((item) => item.id === sent.id)
    })
  })

  it('does not persist seen ids ahead of a transcript when the process dies before flush', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-crash-'))
    dirs.push(dir)
    const peer = 'c'.repeat(43)
    const entry = { id: 'crash-id-1', from: peer, body: 'lost if acked', at: 1, direction: 'in' as const }
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    expect(files.appendTranscript(peer, entry)).toBe(true)
    expect(files.appendTranscript(peer, entry)).toBe(false)
    expect(files.durability(peer, entry.id)).toBe('pending')
    files.discardUnflushed()
    expect(existsSync(join(dir, 'seen.json'))).toBe(false)
    expect(existsSync(join(dir, 'transcripts', `${peer}.json`))).toBe(false)
    const restarted = new PeerFiles(dir)
    expect(restarted.transcript(peer)).toEqual([])
    expect(restarted.appendTranscript(peer, entry)).toBe(true)
    expect(restarted.durability(peer, entry.id)).toBe('pending')
    restarted.flush()
    expect(restarted.durability(peer, entry.id)).toBe('durable')
    expect(restarted.appendTranscript(peer, entry)).toBe(false)
    const seen = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8')) as { peers: Record<string, string[]> }
    const transcript = JSON.parse(readFileSync(join(dir, 'transcripts', `${peer}.json`), 'utf8')) as { messages: Array<{ id: string }> }
    expect(seen.peers[peer]).toContain(entry.id)
    expect(transcript.messages.map((message) => message.id)).toEqual([entry.id])
  })

  it('stops stalled handshakes quickly and does not let stop clobber a newer start', async () => {
    const alice = boot('a.local', 0)
    const bob = boot('b.local', 0)
    await alice.service.start()
    await bob.service.start()
    const inbound = new WebSocket(`ws://127.0.0.1:${alice.service.getState().port}/peer-sync/v1`)
    await new Promise<void>((resolve, reject) => {
      inbound.once('open', () => resolve())
      inbound.once('error', reject)
    })
    const stall = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    extras.push(stall as unknown as Server)
    await new Promise<void>((resolve) => stall.once('listening', () => resolve()))
    const address = stall.address()
    if (!address || typeof address === 'string') throw new Error('stall server has no port')
    const connected = new Promise<void>((resolve) => stall.once('connection', () => resolve()))
    const invite = createInvite({
      staticPublicKey: alice.identity.publicKey(),
      signingPublicKey: alice.identity.signingPublicKey(),
      endpoints: [`stall.local:${address.port}`]
    })
    const pairing = bob.service.pair(invite.token)
    const rejected = pairing.then(() => false).catch(() => true)
    await connected
    // stop() must abort the stalled handshake outright (waiting for the 10 s
    // HANDSHAKE_TIMEOUT_MS would exceed this test's own timeout) and close sockets.
    const inboundClosed = new Promise<void>((resolve) => {
      if (inbound.readyState === WebSocket.CLOSED) resolve()
      else inbound.once('close', () => resolve())
    })
    await Promise.all([alice.service.stop(), bob.service.stop()])
    expect(await rejected).toBe(true)
    await inboundClosed
    inbound.terminate()

    const restart = boot('a.local', 0)
    await restart.service.start()
    const stopping = restart.service.stop()
    const starting = restart.service.start()
    await stopping
    await starting
    const state = restart.service.getState()
    expect(state.running).toBe(true)
    expect(state.port).toBeGreaterThan(0)
    expect(state.hosts).toEqual(['127.0.0.1'])
    expect(restart.service.rotateInvite().inviteToken).toBeTruthy()
  })

  it('rejects an outbound lone surrogate before it reaches the outbox', async () => {
    const alice = boot('a.local', 0)
    const bob = boot('b.local', 0)
    const bobId = await pairAndAccept(alice, bob)
    expect(() => alice.service.send(bobId, 'bad \ud800')).toThrow(/body is invalid/)
    const outboxPath = join(alice.dir, 'outbox.json')
    const items = existsSync(outboxPath)
      ? (JSON.parse(readFileSync(outboxPath, 'utf8')) as { items: unknown[] }).items
      : []
    expect(items).toEqual([])
    expect(alice.service.getState().transcripts[bobId] ?? []).toEqual([])
  })

  it('does not let outbound sends evict inbound replay ids', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peersync-fifo-'))
    dirs.push(dir)
    const peer = 'd'.repeat(43)
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const first = 'in00000000'
    for (let index = 0; index < 4096; index += 1) {
      files.appendTranscript(peer, {
        id: `in${String(index).padStart(8, '0')}`,
        from: peer,
        body: 'in',
        at: index,
        direction: 'in'
      })
    }
    files.flush()
    expect(files.hasSeen(peer, first)).toBe(true)
    for (let index = 0; index < 5000; index += 1) {
      files.appendTranscript(peer, {
        id: `out${String(index).padStart(8, '0')}`,
        from: peer,
        body: 'out',
        at: 10_000 + index,
        direction: 'out'
      })
    }
    files.flush()
    expect(files.hasSeen(peer, first)).toBe(true)
    files.appendTranscript(peer, { id: 'in00004096', from: peer, body: 'in', at: 20_000, direction: 'in' })
    expect(files.hasSeen(peer, first)).toBe(false)
    expect(files.hasSeen(peer, 'in00000001')).toBe(true)
    files.discardUnflushed()
  })

  it('delivers the responder outbox DM when msg2 and nonce 0 share one read', async () => {
    for (let iteration = 0; iteration < 8; iteration += 1) await deliverQueuedReconnect()
  }, 20_000)

  it('drains a DM coalesced with msg2 and decrypts it at nonce 0', async () => {
    const initiatorDir = mkdtempSync(join(tmpdir(), 'peersync-init-'))
    const responderDir = mkdtempSync(join(tmpdir(), 'peersync-resp-'))
    dirs.push(initiatorDir, responderDir)
    const initiator = PeerSyncIdentity.open(initiatorDir, box())
    const responder = PeerSyncIdentity.open(responderDir, box())
    const built = buildReconnectMsg1({
      identity: initiator,
      remoteStatic: responder.publicKey(),
      remotePeerId: responder.peerId,
      localEndpoints: ['a.local:1']
    })
    const opened = beginReconnectResponder(built.message, {
      identity: responder,
      expectedRemoteStatic: initiator.publicKey(),
      remotePeerId: initiator.peerId
    })
    const finished = finishReconnectResponder(opened.session, opened.body, {
      identity: responder,
      localEndpoints: ['b.local:1']
    })
    const dm = sealFrame(finished.open.send, encodeFrame({
      v: 1,
      type: 'dm',
      id: 'noncezero',
      from: responder.peerId,
      body: 'nonce-zero'
    }))
    const socket = new FakeSocket()
    const frames = new FrameQueue(socket as unknown as WebSocket)
    const waiting = frames.next(1000)
    socket.emit('message', Buffer.from(finished.reply), true)
    socket.emit('message', Buffer.from(dm), true)
    const trailing = frames.drain()
    socket.emit('message', Buffer.from([9]), true)
    const reply = await waiting
    expect(trailing).toHaveLength(1)
    expect(socket.listenerCount('message')).toBe(0)
    const open = finishReconnectInitiator(built.session, reply, {
      remoteStatic: responder.publicKey(),
      remoteSignPub: responder.signingPublicKey(),
      remotePeerId: responder.peerId
    })
    try {
      expect(decodeFrame(openFrame(open.recv, trailing[0]!))).toMatchObject({ type: 'dm', body: 'nonce-zero' })
      expect(open.recv.nonce).toBe(1)
    } finally {
      open.send.destroy()
      open.recv.destroy()
      finished.open.send.destroy()
      finished.open.recv.destroy()
    }
  })

  it('still delivers pair.accept when the transport ceiling is the first frame', async () => {
    const alice = boot('a.local', 0, { transportNonce: { rehandshakeAt: 1 } })
    const bob = boot('b.local', 0, { transportNonce: { rehandshakeAt: 1 } })
    const bobId = await pairAndAccept(alice, bob)
    const aliceId = bob.service.getState().peers[0]!.peerId
    expect(alice.service.getState().peers.find((peer) => peer.peerId === bobId)?.remoteAccepted).toBe(true)
    expect(bob.service.getState().peers.find((peer) => peer.peerId === aliceId)?.remoteAccepted).toBe(true)
  })
})

class FakeSocket {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()

  on(event: string, listener: (...args: unknown[]) => void): void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(listener)
    this.listeners.set(event, set)
  }

  off(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(listener)
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args)
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0
  }

  close(): void {}
}

async function deliverQueuedReconnect(): Promise<void> {
  let blockLeft = false
  let blockRight = false
  const left = boot('a.local', 0, { bufferedAmount: () => (blockLeft ? 999999 : 0) })
  const right = boot('b.local', 0, { bufferedAmount: () => (blockRight ? 999999 : 0) })
  await pairAndAccept(left, right)
  const sender = left.identity.peerId > right.identity.peerId ? left : right
  const receiver = sender === left ? right : left
  if (sender === left) blockLeft = true
  else blockRight = true
  const sent = sender.service.send(sender.service.getState().peers[0]!.peerId, 'queued across reconnect')
  expect(receiver.service.getState().transcripts[sender.identity.peerId] ?? []).toEqual([])
  const senderPort = sender.service.getState().port!
  const receiverPort = receiver.service.getState().port!
  const senderName = sender === left ? 'a.local' : 'b.local'
  const receiverName = sender === left ? 'b.local' : 'a.local'
  await sender.service.stop()
  await receiver.service.stop()
  const restart = (side: typeof sender, name: string, port: number) => new PeerSyncService({
    directory: side.dir,
    identity: side.identity,
    bindHosts: ['127.0.0.1'],
    advertiseHosts: [name],
    port,
    allowLoopback: true,
    resolveHost: async (host) => (host.endsWith('.local') ? ['127.0.0.1'] : ['8.8.8.8'])
  })
  const senderAgain = restart(sender, senderName, senderPort)
  const receiverAgain = restart(receiver, receiverName, receiverPort)
  running.push(senderAgain, receiverAgain)
  await startRetry(senderAgain)
  await startRetry(receiverAgain)
  await waitFor(() => (receiverAgain.getState().transcripts[sender.identity.peerId] ?? []).some((message) => message.id === sent.id))
  await waitFor(() => {
    const path = join(sender.dir, 'outbox.json')
    if (!existsSync(path)) return true
    const items = JSON.parse(readFileSync(path, 'utf8')).items as Array<{ id: string }>
    return !items.some((item) => item.id === sent.id)
  })
  expect(senderAgain.getState().peers.some((peer) => peer.connected)).toBe(true)
  expect(receiverAgain.getState().peers.some((peer) => peer.connected)).toBe(true)
}

async function pairAndAccept(
  alice: { service: PeerSyncService },
  bob: { service: PeerSyncService }
): Promise<string> {
  await alice.service.start()
  await bob.service.start()
  await bob.service.pair(alice.service.rotateInvite().inviteToken!)
  const bobId = alice.service.getState().peers[0]!.peerId
  const aliceId = bob.service.getState().peers[0]!.peerId
  alice.service.accept(bobId)
  bob.service.accept(aliceId)
  await waitFor(() => {
    const left = alice.service.getState().peers.find((peer) => peer.peerId === bobId)
    const right = bob.service.getState().peers.find((peer) => peer.peerId === aliceId)
    return left?.remoteAccepted === true && right?.remoteAccepted === true && left.connected && right.connected
  })
  return bobId
}

describe('admission reset', () => {
  it('forgets idle addresses and ignores releases from the previous epoch', () => {
    const now = { t: 0 }
    const gate = new HandshakeAdmission(() => now.t, 5, 1000, 4)
    const release = gate.tryAdmit('10.0.0.8')
    expect(gate.inFlight).toBe(1)
    gate.reset()
    expect(gate.inFlight).toBe(0)
    release!()
    expect(gate.inFlight).toBe(0)
    now.t = 5000
    gate.tryAdmit('10.1.0.1')
    gate.tryAdmit('10.1.0.2')
    expect(gate.trackedIps).toBe(2)
    now.t = 7000
    gate.tryAdmit('10.1.0.3')
    expect(gate.trackedIps).toBe(1)
  })
})

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 4000) throw new Error('timed out waiting for peer sync')
    await delay(20)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
