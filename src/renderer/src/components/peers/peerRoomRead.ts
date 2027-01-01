import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { peerConversation } from './peerFocus'
import { usePeerRoomPrefs } from './peerRoomPrefs'

/** False while another surface covers the chat, or the window is hidden or unfocused. */
function peerChatOnScreen(): boolean {
  const botState = useBotStore.getState()
  if (botState.settingsOpen || botState.canvasOpen || botState.liveRunsOpen || botState.webSessionOpen) return false
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
  return true
}

/** True only when this PeerSync room is actually on screen in a visible, focused window. */
export function isViewingPeerRoom(roomId: string): boolean {
  return usePeerSelection.getState().selectedRoomId === roomId && peerChatOnScreen()
}

/** True only when this person's chat is on screen in a visible, focused window. */
export function isViewingPeerDm(peerId: string): boolean {
  return usePeerSelection.getState().selectedPeerId === peerId && peerChatOnScreen()
}

export function markPeerDmReadIfViewing(peerId: string, at: number): void {
  if (isViewingPeerDm(peerId)) usePeerRoomPrefs.getState().markRead(peerConversation.dm(peerId), at)
}

export function markPeerRoomReadIfViewing(roomId: string, at?: number): void {
  if (!isViewingPeerRoom(roomId)) return
  usePeerRoomPrefs.getState().markRead(roomId, at)
}
