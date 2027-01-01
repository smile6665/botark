import { useLayoutEffect, type RefObject } from 'react'
import { revealTranscriptRow } from '@/lib/transcriptFocus'

const PEER_FOCUS_EVENT = 'botark:focus-peer-message'
/** `room:<id>` or `dm:<peerId>`. */
let pending: { conversation: string; messageId: string } | undefined

export const peerConversation = {
  room: (roomId: string) => `room:${roomId}`,
  dm: (peerId: string) => `dm:${peerId}`
}

/** The conversation may still have to mount, so the request waits for it. */
export function focusPeerMessage(conversation: string, messageId: string): void {
  pending = { conversation, messageId }
  window.dispatchEvent(new Event(PEER_FOCUS_EVENT))
}

export function takePeerMessageFocus(conversation: string): string | undefined {
  if (pending?.conversation !== conversation) return undefined
  const { messageId } = pending
  pending = undefined
  return messageId
}

/** Scroll to a message picked in search. `following` is released so the view stays there. */
export function usePeerMessageFocus(conversation: string, list: RefObject<HTMLElement | null>, following: RefObject<boolean>): void {
  useLayoutEffect(() => {
    const receive = () => {
      const messageId = takePeerMessageFocus(conversation)
      if (!messageId) return
      const row = list.current?.querySelector<HTMLElement>(`[data-peer-message-id="${CSS.escape(messageId)}"]`)
      if (!row) return
      following.current = false
      revealTranscriptRow(row)
    }
    receive()
    window.addEventListener(PEER_FOCUS_EVENT, receive)
    return () => window.removeEventListener(PEER_FOCUS_EVENT, receive)
  }, [conversation, list, following])
}
