import { create } from 'zustand'

/** One edit of a draft. A new object per edit, so an old send cannot clear newer text. */
export interface PeerDmDraft {
  readonly text: string
}

/**
 * Unsent DM text per peer, for this window only. It lives outside the view so
 * a send that is rejected after the owner switched chats does not lose it.
 */
export const usePeerDmDrafts = create<{
  drafts: Readonly<Record<string, PeerDmDraft | undefined>>
  setDraft: (peerId: string, text: string) => void
  /** Clear the draft only while `sent` is still the latest edit. */
  clearSent: (peerId: string, sent: PeerDmDraft) => void
}>((set) => ({
  drafts: {},
  setDraft: (peerId, text) => set((state) => ({ drafts: { ...state.drafts, [peerId]: text ? { text } : undefined } })),
  clearSent: (peerId, sent) => set((state) => (
    state.drafts[peerId] === sent ? { drafts: { ...state.drafts, [peerId]: undefined } } : state
  ))
}))
