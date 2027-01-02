import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface PeerRoomAppearance {
  avatar?: string
  avatarShape?: string
  avatarColor?: string
}

interface PeerRoomPrefsState {
  /** Local-only pin state for remote PeerSync group rooms. */
  pinned: Record<string, boolean>
  /** Last read inbound transcript timestamp per room id, or per `dm:<peerId>` for a person. */
  lastRead: Record<string, number>
  appearance: Record<string, PeerRoomAppearance | undefined>
  togglePinned: (roomId: string) => void
  markRead: (roomId: string, at?: number) => void
  setAppearance: (roomId: string, appearance: PeerRoomAppearance | undefined) => void
}

export const usePeerRoomPrefs = create<PeerRoomPrefsState>()(
  persist(
    (set) => ({
      pinned: {},
      lastRead: {},
      appearance: {},
      togglePinned: (roomId) =>
        set((state) => {
          const pinned = { ...state.pinned }
          if (pinned[roomId]) delete pinned[roomId]
          else pinned[roomId] = true
          return { pinned }
        }),
      markRead: (roomId, at) =>
        set((state) => {
          const next = at ?? Date.now()
          if ((state.lastRead[roomId] ?? 0) >= next) return state
          return { lastRead: { ...state.lastRead, [roomId]: next } }
        }),
      setAppearance: (roomId, appearance) =>
        set((state) => {
          const next = { ...state.appearance }
          if (appearance && (appearance.avatar || appearance.avatarShape || appearance.avatarColor)) {
            next[roomId] = appearance
          } else {
            delete next[roomId]
          }
          return { appearance: next }
        })
    }),
    { name: 'botark-peer-room-prefs' }
  )
)
