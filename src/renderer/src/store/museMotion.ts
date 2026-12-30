import { create } from 'zustand'
import type { MuseIdentityView } from '@shared/ipc'

type Entry = { poster: string; clips: MuseIdentityView['motion']; accountId: string }
export const useMuseMotion = create<{ entries: Map<string, Entry> }>(() => ({ entries: new Map() }))

// Session-only. Never put video bytes into the persisted bot store or sync payload.
export function rememberMotion(id: string, accountId: string, identity: MuseIdentityView) {
  const poster = identity.avatarDataUrl
  if (!poster) return
  useMuseMotion.setState(({ entries }) => {
    const next = new Map(entries)
    next.delete(id)
    next.set(id, { poster, accountId, clips: identity.motion })
    while (next.size > 6) next.delete(next.keys().next().value!)
    return { entries: next }
  })
}

/** Drop cached clips when a bot or account is removed or signed out. */
export function evictMotion(filter: { botId?: string; accountId?: string }) {
  const { botId, accountId } = filter
  if (!botId && !accountId) return
  const { entries } = useMuseMotion.getState()
  let next: Map<string, Entry> | undefined
  for (const [id, entry] of entries) {
    if ((botId && id !== botId) || (accountId && entry.accountId !== accountId)) continue
    next ??= new Map(entries)
    next.delete(id)
  }
  if (next) useMuseMotion.setState({ entries: next })
}

export function clearMotion() {
  if (useMuseMotion.getState().entries.size) useMuseMotion.setState({ entries: new Map() })
}
