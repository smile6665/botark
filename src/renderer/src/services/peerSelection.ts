import { create } from 'zustand'
import type { PeerInviteLinkEvent } from '@shared/peerSync'

/**
 * Selected human peer or PeerSync group room.
 * This is not `selectedBotId`, which routes to a bot or a collaboration room.
 */
export const usePeerSelection = create<{
  selectedPeerId: string | null
  selectedRoomId: string | null
  creatingRoom: boolean
  pairingOpen: boolean
  /** Validated `botark://peer-invite` deep link waiting for review in the pairing dialog. */
  pairingInvite: PeerInviteLinkEvent | null
  selectPeer: (peerId: string | null) => void
  selectRoom: (roomId: string | null) => void
  setCreatingRoom: (open: boolean) => void
  setPairingOpen: (open: boolean) => void
  openPairingWithInvite: (invite: PeerInviteLinkEvent) => void
  clearPairingInvite: () => void
  clear: () => void
}>((set) => ({
  selectedPeerId: null,
  selectedRoomId: null,
  creatingRoom: false,
  pairingOpen: false,
  pairingInvite: null,
  selectPeer: (peerId) => set({
    selectedPeerId: peerId,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false,
    pairingInvite: null
  }),
  selectRoom: (roomId) => set({
    selectedRoomId: roomId,
    selectedPeerId: null,
    creatingRoom: false,
    pairingOpen: false,
    pairingInvite: null
  }),
  setCreatingRoom: (open) => set({
    creatingRoom: open,
    selectedPeerId: null,
    selectedRoomId: null,
    pairingOpen: false,
    pairingInvite: null
  }),
  setPairingOpen: (open) => set((state) => ({
    pairingOpen: open,
    pairingInvite: open ? state.pairingInvite : null
  })),
  openPairingWithInvite: (invite) => set({ pairingOpen: true, pairingInvite: invite }),
  clearPairingInvite: () => set({ pairingInvite: null }),
  clear: () => set({
    selectedPeerId: null,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false,
    pairingInvite: null
  })
}))
