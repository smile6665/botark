import type { PeerInviteLinkEvent } from '@shared/peerSync'
import { getBridge } from '@/lib/bridge'
import { findPeerInvite } from '@/lib/peerInvite'
import { usePeerSelection } from './peerSelection'

function isReviewableInvite(raw: unknown, now: number): raw is PeerInviteLinkEvent {
  if (!raw || typeof raw !== 'object') return false
  const invite = raw as Partial<PeerInviteLinkEvent>
  if (typeof invite.token !== 'string' || typeof invite.peerId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(invite.peerId)) {
    return false
  }
  if (typeof invite.expiresAt !== 'number' || !Number.isSafeInteger(invite.expiresAt)) return false
  if (invite.label !== undefined && typeof invite.label !== 'string') return false
  // Re-check locally so a link queued across a long sleep never pre-fills an expired invite.
  return findPeerInvite(invite.token, now) === invite.token
}

/**
 * Subscribe to validated `botark://peer-invite` deep links from the main process and open the
 * pairing dialog pre-filled for review. Never starts PeerSync, dials, or accepts a peer.
 */
export function startPeerInviteLinkBridge(now: () => number = Date.now): () => void {
  const sync = getBridge()?.peerSync
  if (!sync?.onInviteLink) return () => undefined
  return sync.onInviteLink((invite) => {
    if (!isReviewableInvite(invite, now())) return
    usePeerSelection.getState().openPairingWithInvite(invite)
  })
}
