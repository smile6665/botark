import { createServer, type Socket } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { decodeInvite } from './invite'
import { discoverPeerSyncHosts } from './hosts'
import { PeerSyncIdentity, type IdentitySecretBox } from './identity'
import { formatPeerEndpoint, LISTEN_PORT_FILE_NAME } from './listen-port'
import { HANDSHAKE_TIMEOUT_MS, IP_ATTEMPT_LIMIT, PEER_SYNC_PATH, PEER_SYNC_PORT, PEER_SYNC_RECOVERY_TIMEOUT_MS } from './limits'
import { openSocket, PeerSyncService } from './service'

const dirs: string[] = []
const running: PeerSyncService[] = []
const cleanups: Array<() => Promise<void>> = []
const lanHost = discoverPeerSyncHosts()[0]
const host = lanHost ?? '127.0.0.1'
const allowLoopback = lanHost === undefined

afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop().catch(() => undefined)))
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function memoryBox(): IdentitySecretBox {
  return {
    encrypt: (plaintext) => new Uint8Array(Buffer.concat([Buffer.from([7]), plaintext])),
    decrypt: (ciphertext) => new Uint8Array(ciphertext.subarray(1))
  }
}

interface Node {
  service: PeerSyncService
  identity: PeerSyncIdentity
  dir: string
}

function boot(dir = mkdtempSync(join(tmpdir(), 'peersync-same-')), connectTimeoutMs?: number): Node {
  if (!dirs.includes(dir)) dirs.push(dir)
  const identity = PeerSyncIdentity.open(dir, memoryBox())
  const service = new PeerSyncService({
    directory: dir,
    identity,
    bindHosts: [host],
    advertiseHosts: [host],
    port: PEER_SYNC_PORT,
    allowLoopback,
    connectTimeoutMs,
    resolveHost: async (name) => (name === host ? [host] : [])
  })
  running.push(service)
  return { service, identity, dir }
}

async function pairAndAccept(alice: PeerSyncService, bob: PeerSyncService): Promise<{ alicePeer: string; bobPeer: string }> {
  const invite = alice.rotateInvite()
  const decoded = decodeInvite(invite.inviteToken!)
  expect(decoded.endpoints).toEqual([`${host}:${alice.getState().port}`])
  expect(decoded.endpoints.some((endpoint) => endpoint.endsWith(':19472'))).toBe(false)
  await bob.pair(invite.inviteToken!)
  const bobPeer = alice.getState().peers[0]!
  const alicePeer = bob.getState().peers[0]!
  expect(alicePeer.sas).toMatch(/^\d{6}$/)
  expect(alicePeer.sas).toBe(bobPeer.sas)
  alice.accept(bobPeer.peerId)
  bob.accept(alicePeer.peerId)
  await waitFor(() => {
    const left = alice.getState().peers[0]
    const right = bob.getState().peers[0]
    return left?.status === 'paired' && left.remoteAccepted && right?.status === 'paired' && right.remoteAccepted
  })
  return { alicePeer: alicePeer.peerId, bobPeer: bobPeer.peerId }
}

describe('two PeerSync profiles on one address', () => {
  it('starts both listeners, pairs on the advertised port, and exchanges DMs and a shared room', async () => {
    const alice = boot()
    const bob = boot()
    const aliceState = await alice.service.start()
    const bobState = await bob.service.start()
    expect(aliceState.running).toBe(true)
    expect(bobState.running).toBe(true)
    expect(aliceState.port).toBe(PEER_SYNC_PORT)
    expect(bobState.port).not.toBe(aliceState.port)
    expect(bobState.port).not.toBe(19472)
    expect(aliceState.hosts).toEqual([host])
    expect(bobState.hosts).toEqual([host])

    const ids = await pairAndAccept(alice.service, bob.service)
    const fromAlice = alice.service.send(ids.bobPeer, 'hello from alice')
    const fromBob = bob.service.send(ids.alicePeer, 'hello from bob')
    await waitFor(() => bob.service.getState().transcripts[ids.alicePeer]?.some((message) => message.id === fromAlice.id) === true)
    await waitFor(() => alice.service.getState().transcripts[ids.bobPeer]?.some((message) => message.id === fromBob.id) === true)

    const roomId = alice.service.createRoom('Same machine').roomId
    alice.service.addRoomMember(roomId, ids.bobPeer)
    await waitFor(() => bob.service.getState().rooms.some((room) => room.roomId === roomId))
    const roomMessage = alice.service.sendRoom(roomId, 'room from alice').id
    await waitFor(() => bob.service.getState().roomTranscripts[roomId]?.some((message) => message.id === roomMessage) === true)
    const reply = bob.service.sendRoom(roomId, 'room from bob').id
    await waitFor(() => alice.service.getState().roomTranscripts[roomId]?.some((message) => message.id === reply) === true)
  }, 20_000)

  it('reconnects after both profiles restart in the original order and in the opposite order', async () => {
    const alice = boot()
    const bob = boot()
    await alice.service.start()
    await bob.service.start()
    const ids = await pairAndAccept(alice.service, bob.service)
    const alicePort = alice.service.getState().port
    const bobPort = bob.service.getState().port
    await alice.service.stop()
    await bob.service.stop()

    const aliceAgain = boot(alice.dir)
    const bobAgain = boot(bob.dir)
    await aliceAgain.service.start()
    await bobAgain.service.start()
    expect(aliceAgain.service.getState().port).toBe(alicePort)
    expect(bobAgain.service.getState().port).toBe(bobPort)
    await waitFor(() => aliceAgain.service.getState().peers.some((peer) => peer.connected) && bobAgain.service.getState().peers.some((peer) => peer.connected))
    const first = aliceAgain.service.send(ids.bobPeer, 'after same order')
    await waitFor(() => bobAgain.service.getState().transcripts[ids.alicePeer]?.some((message) => message.id === first.id) === true)
    await aliceAgain.service.stop()
    await bobAgain.service.stop()

    const bobLast = boot(bob.dir)
    const aliceLast = boot(alice.dir)
    await bobLast.service.start()
    await aliceLast.service.start()
    expect(aliceLast.service.getState().port).toBe(alicePort)
    expect(bobLast.service.getState().port).toBe(bobPort)
    await waitFor(() => aliceLast.service.getState().peers.some((peer) => peer.connected) && bobLast.service.getState().peers.some((peer) => peer.connected))
    const second = bobLast.service.send(ids.alicePeer, 'after reverse order')
    await waitFor(() => aliceLast.service.getState().transcripts[ids.bobPeer]?.some((message) => message.id === second.id) === true)
  }, 20_000)

  it('refuses to pair a profile with its own invite', async () => {
    const alice = boot()
    await alice.service.start()
    const token = alice.service.rotateInvite().inviteToken!
    await expect(alice.service.pair(token)).rejects.toThrow(/itself/)
    expect(alice.service.getState().peers).toEqual([])
    expect(alice.service.getState().inviteToken).toBe(token)
  })

  it('still fails start when the bind error is not address-in-use', async () => {
    const missing = '10.255.255.254'
    if (discoverPeerSyncHosts().includes(missing)) return
    const dir = mkdtempSync(join(tmpdir(), 'peersync-bind-fail-'))
    dirs.push(dir)
    const service = new PeerSyncService({
      directory: dir,
      identity: PeerSyncIdentity.open(dir, memoryBox()),
      bindHosts: [missing],
      port: PEER_SYNC_PORT
    })
    running.push(service)
    await expect(service.start()).rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
    expect(service.getState()).toMatchObject({ running: false, port: null, hosts: [] })
  })

  it('does not treat a non-PeerSync listener on the preferred port as success without fallback', async () => {
    const blocker = createServer()
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject)
      blocker.listen(PEER_SYNC_PORT, host, () => resolve())
    })
    try {
      const alice = boot()
      const state = await alice.service.start()
      expect(state.running).toBe(true)
      expect(state.port).not.toBe(PEER_SYNC_PORT)
      expect(state.port).not.toBe(19472)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('starts on the preferred port when listen.json holds a privileged port', async () => {
    const alice = boot()
    savePort(alice.dir, 443)
    expect((await alice.service.start()).port).toBe(PEER_SYNC_PORT)
  })
})

describe('PeerSync recovery after a peer changed ports', () => {
  it('finds a peer behind a stored port that accepts the connection and never answers', async () => {
    const { dialer, target } = await pairedPair()
    const oldPort = target.service.getState().port!
    await dialer.service.stop()
    await target.service.stop()
    await silentTcp(oldPort)
    savePort(target.dir, 38490)
    const moved = boot(target.dir)
    expect((await moved.service.start()).port).toBe(38490)

    const again = boot(dialer.dir, 200)
    await again.service.start()
    await waitFor(() => again.service.getState().peers.some((peer) => peer.connected))
    expect(moved.service.getState().peers.some((peer) => peer.connected)).toBe(true)
  }, 20_000)

  it('gives up on silent listeners after the recovery timeout, not the handshake timeout', async () => {
    const { dialer, target } = await pairedPair()
    await target.service.stop()
    await dialer.service.stop()
    await silentWebSocket(38475)
    await silentWebSocket(38480)
    const again = boot(dialer.dir, 200)
    await again.service.start()
    // Measured on a fresh sweep: the one from start() may already be running.
    await waitFor(() => internals(again.service).dialing.size === 0)
    internals(again.service).recoverySweeps.clear()
    // Structural guard: every timer armed during the recovery dial must use the
    // recovery timeout, never the 10 s handshake timeout.
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    let delays: number[]
    try {
      await expect(internals(again.service).dialPeer(target.identity.peerId)).rejects.toThrow()
      delays = timerSpy.mock.calls.map((call) => call[1]).filter((ms): ms is number => typeof ms === 'number')
    } finally {
      timerSpy.mockRestore()
    }
    // Structural guard: the recovery dial arms the 400 ms recovery timeout and
    // never the 10 s handshake timeout (unrelated housekeeping timers may coexist).
    expect(delays).toContain(PEER_SYNC_RECOVERY_TIMEOUT_MS)
    expect(delays).not.toContain(HANDSHAKE_TIMEOUT_MS)
  }, 20_000)

  it('backs off its sweeps, skips its own listener, and leaves other profiles able to pair', async () => {
    const { dialer, target } = await pairedPair()
    const bystander = boot()
    await bystander.service.start()
    await target.service.stop()
    await dialer.service.stop()

    const again = boot(dialer.dir, 200)
    await again.service.start()
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    // Redials keep running at their usual pace, but only the first sweeps reach other listeners.
    expect(bystander.service.upgradeLog.length).toBeGreaterThan(0)
    expect(bystander.service.upgradeLog.length).toBeLessThanOrEqual(3)
    expect(again.service.upgradeLog).toHaveLength(0)

    const newcomer = boot()
    await newcomer.service.start()
    await pairAndAccept(bystander.service, newcomer.service)
  }, 20_000)

  it('does not count reconnects against the pairing limit, and still limits pairing', async () => {
    const alice = boot()
    const bob = boot()
    await alice.service.start()
    await bob.service.start()
    const attempt = async (type: 'pair' | 'reconnect') => {
      const ws = await openSocket(`ws://${formatPeerEndpoint(host, alice.service.getState().port!)}${PEER_SYNC_PATH}`)
      const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
      ws.send(Buffer.from(JSON.stringify({ v: 1, type })), { binary: true })
      ws.send(Buffer.alloc(96), { binary: true })
      await closed
      await waitFor(() => alice.service.handshakeSlots === 0)
    }
    for (let i = 0; i < IP_ATTEMPT_LIMIT + 5; i += 1) await attempt('reconnect')
    await pairAndAccept(alice.service, bob.service)
    // The pairing above used one attempt.
    for (let i = 1; i < IP_ATTEMPT_LIMIT; i += 1) await attempt('pair')
    const carol = boot()
    await carol.service.start()
    await expect(carol.service.pair(alice.service.rotateInvite().inviteToken!)).rejects.toThrow()
    expect(alice.service.getState().peers).toHaveLength(1)
  }, 20_000)
})

/** Only the smaller peerId dials, so tests name the two sides by role. */
async function pairedPair(): Promise<{ dialer: Node; target: Node }> {
  const alice = boot()
  const bob = boot()
  await alice.service.start()
  await bob.service.start()
  await pairAndAccept(alice.service, bob.service)
  return alice.identity.peerId < bob.identity.peerId
    ? { dialer: alice, target: bob }
    : { dialer: bob, target: alice }
}

function internals(service: PeerSyncService): {
  dialPeer(peerId: string): Promise<void>
  dialing: Set<string>
  recoverySweeps: Map<string, unknown>
} {
  return service as unknown as ReturnType<typeof internals>
}

function savePort(dir: string, port: number): void {
  writeFileSync(join(dir, LISTEN_PORT_FILE_NAME), JSON.stringify({ version: 1, port }))
}

async function silentTcp(port: number): Promise<void> {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(() => resolve())
  }))
}

async function silentWebSocket(port: number): Promise<void> {
  const server = new WebSocketServer({ port, host, path: PEER_SYNC_PATH })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.once('listening', () => resolve())
  })
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const client of server.clients) client.terminate()
    server.close(() => resolve())
  }))
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > 8000) throw new Error('timed out waiting for same-machine peer sync')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
