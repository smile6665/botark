import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PeerSyncIdentity } from './identity'
import { INVITE_TTL_MS, InviteReplayGuard, createInvite } from './invite'
import { bytesToBase64Url } from './keys'
import { PEER_STORE_FILE_NAME, PEER_STORE_MAX, PeerStore, type PeerRecord } from './peer-store'

const dirs: string[] = []
const T = 1_760_000_000_000

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-store-'))
  dirs.push(dir)
  return dir
}

function keys(): { staticPublicKey: Uint8Array; signingPublicKey: Uint8Array } {
  const id = PeerSyncIdentity.generate()
  const pair = { staticPublicKey: id.publicKey(), signingPublicKey: id.signingPublicKey() }
  id.destroy()
  return pair
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PeerStore', () => {
  it('stores an invite as pending until markVerified', () => {
    const dir = tempDir()
    const alice = keys()
    const store = new PeerStore(dir)
    const { token, invite } = createInvite({
      ...alice,
      label: 'Ada',
      endpoints: ['10.0.0.8:4000'],
      now: T
    })
    const record = store.pairFromInvite(token, { now: T })
    expect(record).toMatchObject({
      peerId: invite.peerId,
      staticPublicKey: bytesToBase64Url(alice.staticPublicKey),
      signingPublicKey: bytesToBase64Url(alice.signingPublicKey),
      label: 'Ada',
      endpoints: ['10.0.0.8:4000'],
      status: 'pending'
    })
    expect(store.listVerifiedPeers()).toEqual([])
    const other = keys()
    expect(() => store.markVerified(record.peerId, alice.staticPublicKey, other.signingPublicKey)).toThrow(
      expect.objectContaining({ code: 'peer-pinned' })
    )
    const verified = store.markVerified(record.peerId, alice.staticPublicKey, alice.signingPublicKey)
    expect(verified.status).toBe('paired')
    expect(store.listVerifiedPeers().map((peer) => peer.peerId)).toEqual([record.peerId])

    const again = createInvite({ ...alice, now: T })
    const replay = new InviteReplayGuard({ directory: tempDir() })
    expect(() => store.pairFromInvite(again.token, { replay, now: T })).toThrow(expect.objectContaining({ code: 'peer-exists' }))
    expect(replay.wasConsumed(again.invite.nonce, T)).toBe(false)
    expect(store.getPeer(record.peerId)?.status).toBe('paired')

    const reloaded = new PeerStore(dir)
    expect(reloaded.getPeer(record.peerId)).toEqual(store.getPeer(record.peerId))
    expect(reloaded.getPeerByPublicKey(alice.staticPublicKey)?.peerId).toBe(record.peerId)
  })

  it('rejects a key change unless allowKeyChange is set, and keeps revocation tombstones', () => {
    const dir = tempDir()
    const alice = keys()
    const bob = keys()
    const store = new PeerStore(dir)
    const id = store.addPeer({ ...alice, label: 'Ada', endpoints: ['10.1.1.1:9'], now: T }).peerId
    expect(() => store.addPeer({ ...bob, label: 'Ada', now: T + 1 })).toThrow(expect.objectContaining({ code: 'peer-key-changed' }))
    expect(() => store.addPeer({ ...bob, endpoints: ['10.1.1.1:9'], now: T + 1 })).toThrow(
      expect.objectContaining({ code: 'peer-key-changed' })
    )
    expect(store.revokePeer(id, T + 2).status).toBe('revoked')
    expect(() => store.addPeer({ ...bob, label: 'Ada', now: T + 3 })).toThrow(expect.objectContaining({ code: 'peer-key-changed' }))
    expect(() => store.markVerified(id, alice.staticPublicKey, alice.signingPublicKey)).toThrow(
      expect.objectContaining({ code: 'peer-revoked' })
    )
    expect(() => store.removePeer(id)).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    expect(store.getPeer(id)?.status).toBe('revoked')
    const added = store.addPeer({ ...bob, label: 'Ada', allowKeyChange: true, now: T + 4 })
    expect(added.peerId).not.toBe(id)
    expect(store.listPeers()).toHaveLength(2)
    store.removePeer(id, { confirmEraseTombstone: true })
    expect(store.getPeer(id)).toBeNull()
    expect(new PeerStore(dir).getPeer(added.peerId)?.status).toBe('paired')
  })

  it('blocks re-pair of a revoked peer unless restoreRevoked is set', () => {
    const dir = tempDir()
    const alice = keys()
    const store = new PeerStore(dir)
    const id = store.addPeer({ ...alice, label: 'Alice', now: T }).peerId
    expect(store.revokePeer(id, T + 10).status).toBe('revoked')
    expect(() => store.addPeer({ ...alice, now: T + 11 })).toThrow(expect.objectContaining({ code: 'peer-revoked' }))
    const restored = store.addPeer({ ...alice, label: 'Alice again', restoreRevoked: true, now: T + 20 })
    expect(restored).toMatchObject({
      peerId: id,
      staticPublicKey: bytesToBase64Url(alice.staticPublicKey),
      signingPublicKey: bytesToBase64Url(alice.signingPublicKey),
      status: 'paired',
      createdAt: T
    })
    expect(new PeerStore(dir).getPeer(id)?.status).toBe('paired')
  })

  it('clamps updatedAt when the clock rolls back and still reloads', () => {
    const dir = tempDir()
    const alice = keys()
    const store = new PeerStore(dir)
    const id = store.addPeer({ ...alice, endpoints: ['10.0.0.8:9'], now: T }).peerId
    expect(store.updateEndpoints(id, ['10.1.1.1:9'], T - 5_000).updatedAt).toBe(T)
    expect(store.revokePeer(id, T - 10_000).updatedAt).toBe(T)
    expect(store.addPeer({ ...alice, restoreRevoked: true, now: T - 20_000 }).updatedAt).toBe(T)
    const reloaded = new PeerStore(dir)
    expect(reloaded.getPeer(id)?.status).toBe('paired')
    expect(reloaded.getPeer(id)?.updatedAt).toBe(T)
  })

  it('does not burn an invite when the store is full', () => {
    const dir = tempDir()
    const store = new PeerStore(dir)
    for (let i = 0; i < PEER_STORE_MAX; i += 1) store.addPeer({ ...keys(), now: T })
    const alice = keys()
    const { token, invite } = createInvite({ ...alice, now: T })
    const replay = new InviteReplayGuard({ directory: tempDir() })
    expect(() => store.pairFromInvite(token, { replay, now: T })).toThrow(expect.objectContaining({ code: 'store-full' }))
    expect(replay.wasConsumed(invite.nonce, T)).toBe(false)
    store.removePeer(store.listPeers()[0]!.peerId)
    expect(store.pairFromInvite(token, { replay, now: T })).toMatchObject({ peerId: invite.peerId, status: 'pending' })
    expect(replay.wasConsumed(invite.nonce, T)).toBe(true)
  })

  it('checks invite expiry against the store clock', () => {
    const dir = tempDir()
    const { token } = createInvite({ ...keys(), now: T })
    const store = new PeerStore(dir, { now: () => T + INVITE_TTL_MS })
    expect(() => store.pairFromInvite(token)).toThrow(expect.objectContaining({ code: 'invite-expired' }))
    expect(store.listPeers()).toEqual([])
  })

  it('refuses a corrupt store and leaves the file untouched', () => {
    const dir = tempDir()
    const store = new PeerStore(dir)
    store.addPeer({ ...keys(), label: 'Ada', now: T })
    store.addPeer({ ...keys(), label: 'Bob', now: T + 1 })
    const path = join(dir, PEER_STORE_FILE_NAME)
    const file = JSON.parse(readFileSync(path, 'utf8')) as { peers: Array<{ staticPublicKey: string; label: string }> }
    file.peers[0]!.staticPublicKey = 'not-a-key'
    const tampered = JSON.stringify(file)
    writeFileSync(path, tampered)
    expect(() => new PeerStore(dir)).toThrow(expect.objectContaining({ code: 'store-corrupt' }))
    expect(readFileSync(path, 'utf8')).toBe(tampered)
    expect(tampered).toContain('Bob')

    const garbage = tempDir()
    const garbagePath = join(garbage, PEER_STORE_FILE_NAME)
    writeFileSync(garbagePath, '{')
    expect(() => new PeerStore(garbage)).toThrow(expect.objectContaining({ code: 'store-corrupt' }))
    expect(readFileSync(garbagePath, 'utf8')).toBe('{')
  })

  it('does not clobber a peer file written by another instance', () => {
    const dir = tempDir()
    const alice = keys()
    const bob = keys()
    const cara = keys()
    const first = new PeerStore(dir)
    const stale = new PeerStore(dir)
    first.addPeer({ ...alice, label: 'Ada', now: T })
    expect(() => stale.addPeer({ ...bob, label: 'Bob', now: T + 1 })).toThrow(
      expect.objectContaining({ code: 'store-conflict' })
    )
    expect(stale.listPeers()).toEqual([])
    const readPersistedPeers = (): PeerRecord[] =>
      (JSON.parse(readFileSync(join(dir, PEER_STORE_FILE_NAME), 'utf8')) as { peers: PeerRecord[] }).peers
    const afterConflict = readPersistedPeers()
    expect(afterConflict.map((peer) => peer.label)).toEqual(['Ada'])
    expect(afterConflict.some((peer) => peer.label === 'Bob')).toBe(false)
    expect(afterConflict.some((peer) => peer.staticPublicKey === bytesToBase64Url(bob.staticPublicKey))).toBe(false)
    expect(first.addPeer({ ...cara, label: 'Cara', now: T + 2 }).label).toBe('Cara')
    const loaded = new PeerStore(dir)
    const other = new PeerStore(dir)
    loaded.addPeer({ ...bob, label: 'Bea', now: T + 3 })
    expect(() => other.addPeer({ ...bob, label: 'Bea again', now: T + 4 })).toThrow(
      expect.objectContaining({ code: 'store-conflict' })
    )
    expect(() => first.addPeer({ ...bob, label: 'Late', now: T + 5 })).toThrow(
      expect.objectContaining({ code: 'store-conflict' })
    )
    const finalPeers = readPersistedPeers()
    expect(finalPeers.map((peer) => peer.label).sort()).toEqual(['Ada', 'Bea', 'Cara'])
    expect(finalPeers.some((peer) => peer.label === 'Late')).toBe(false)
    expect(finalPeers.some((peer) => peer.label === 'Bea again')).toBe(false)
    expect(new PeerStore(dir).listPeers().map((peer) => peer.label).sort()).toEqual(['Ada', 'Bea', 'Cara'])
  })
})
