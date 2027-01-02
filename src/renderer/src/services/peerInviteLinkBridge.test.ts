import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerInviteLinkEvent } from '@shared/peerSync'
import { PeerSyncIdentity } from '../../../main/peersync/identity'
import { createInvite } from '../../../main/peersync/invite'
import { usePeerSelection } from './peerSelection'
import { startPeerInviteLinkBridge } from './peerInviteLinkBridge'

const NOW = 1_800_000_000_000

function makeInvite(now = NOW, ttlMs = 300_000): PeerInviteLinkEvent {
  const id = PeerSyncIdentity.generate({ createdAt: now - 60_000 })
  try {
    const { token, invite } = createInvite({
      staticPublicKey: id.publicKey(),
      signingPublicKey: id.signingPublicKey(),
      nonce: new Uint8Array(32).fill(9),
      label: 'Ada',
      endpoints: ['192.168.1.20:38471'],
      now,
      ttlMs
    })
    return { token, peerId: id.peerId, label: 'Ada', expiresAt: invite.expiresAt }
  } finally {
    id.destroy()
  }
}

describe('startPeerInviteLinkBridge', () => {
  let listener: ((invite: unknown) => void) | null
  const unsubscribe = vi.fn()

  function installBridge(withMethod = true): void {
    const peerSync = withMethod
      ? {
          onInviteLink: (fn: (invite: unknown) => void) => {
            listener = fn
            return unsubscribe
          }
        }
      : {}
    Object.assign(globalThis, { window: { electron: { peerSync } } })
  }

  beforeEach(() => {
    listener = null
    unsubscribe.mockClear()
    usePeerSelection.getState().clear()
  })

  afterEach(() => {
    usePeerSelection.getState().clear()
    Reflect.deleteProperty(globalThis, 'window')
  })

  it('opens the pairing dialog pre-filled with a valid invite and never pairs on its own', () => {
    const pair = vi.fn()
    Object.assign(globalThis, {
      window: {
        electron: {
          peerSync: {
            pair,
            onInviteLink: (fn: (invite: unknown) => void) => {
              listener = fn
              return unsubscribe
            }
          }
        }
      }
    })
    const stop = startPeerInviteLinkBridge(() => NOW)
    const invite = makeInvite()
    listener!(invite)
    expect(usePeerSelection.getState().pairingOpen).toBe(true)
    expect(usePeerSelection.getState().pairingInvite).toEqual(invite)
    expect(pair).not.toHaveBeenCalled()
    stop()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('drops expired, malformed, or tampered payloads', () => {
    installBridge()
    startPeerInviteLinkBridge(() => NOW)
    const expired = makeInvite(NOW - 400_000, 300_000)
    const valid = makeInvite()
    listener!(expired)
    listener!(null)
    listener!('botark://peer-invite?v=1')
    listener!({ ...valid, peerId: 'not-a-peer-id' })
    listener!({ ...valid, expiresAt: 'soon' })
    listener!({ ...valid, label: 42 })
    listener!({ ...valid, token: `https://evil.example/?x=${valid.token}` })
    expect(usePeerSelection.getState().pairingOpen).toBe(false)
    expect(usePeerSelection.getState().pairingInvite).toBeNull()
  })

  it('is a safe no-op when the bridge or method is unavailable (web build)', () => {
    Reflect.deleteProperty(globalThis, 'window')
    expect(() => startPeerInviteLinkBridge(() => NOW)()).not.toThrow()
    installBridge(false)
    expect(() => startPeerInviteLinkBridge(() => NOW)()).not.toThrow()
  })

  it('clears the pending deep-link invite when the dialog closes', () => {
    installBridge()
    startPeerInviteLinkBridge(() => NOW)
    listener!(makeInvite())
    expect(usePeerSelection.getState().pairingInvite).not.toBeNull()
    usePeerSelection.getState().setPairingOpen(false)
    expect(usePeerSelection.getState().pairingOpen).toBe(false)
    expect(usePeerSelection.getState().pairingInvite).toBeNull()
  })
})
