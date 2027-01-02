import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export interface FollowItem {
  id: string
  /** Whether this message counts as new to the reader (someone else wrote it). */
  counts: boolean
}

/** Closer than this to the end counts as reading the newest message. */
const NEAR_END_PX = 100

/**
 * What arrived after `lastId`. Compares ids, not lengths: a full transcript drops
 * its oldest message for each new one, and its length never changes.
 */
export function arrivedAfter(items: readonly FollowItem[], lastId: string | undefined): FollowItem[] {
  if (lastId === undefined) return []
  const at = items.findLastIndex((item) => item.id === lastId)
  // The last known message is gone (deleted, or another history was loaded): nothing can be called new.
  return at < 0 ? [] : items.slice(at + 1)
}

/** The first unread message from someone else, given when the reader last looked. */
export function firstUnreadId(messages: ReadonlyArray<{ id: string; at: number; direction: 'in' | 'out' }>, lastRead: number | undefined): string | undefined {
  if (!lastRead) return undefined
  return messages.find((message) => message.direction === 'in' && message.at > lastRead)?.id
}

export interface TranscriptFollow<T extends HTMLElement> {
  ref: RefObject<T | null>
  /** False while the reader is further up. Set it to false to keep a jump in place. */
  following: RefObject<boolean>
  onScroll: () => void
  /** The reader is far enough up to need a way back. */
  away: boolean
  /** Messages from others that arrived meanwhile. */
  unseen: number
  /** First message below the "You read up to here" line. */
  markerId: string | undefined
  jumpToLatest: () => void
}

/**
 * Keeps a transcript at its newest message, unless the reader scrolled up. Then
 * it stays put, counts what arrives, and remembers where reading stopped.
 */
export function useTranscriptFollow<T extends HTMLElement>({ items, lastIsMine, tail, initialMarker }: {
  items: readonly FollowItem[]
  lastIsMine: boolean
  /** Changes while the last message grows (a streamed reply), to stay at the end. */
  tail?: unknown
  initialMarker?: () => string | undefined
}): TranscriptFollow<T> {
  const ref = useRef<T>(null)
  const following = useRef(true)
  const lastId = useRef<string | undefined>(items.at(-1)?.id)
  const unseenCount = useRef(0)
  const [away, setAway] = useState(false)
  const [unseen, setUnseenState] = useState(0)
  const [markerId, setMarkerId] = useState(initialMarker)
  const newestId = items.at(-1)?.id

  const setUnseen = useCallback((count: number) => {
    unseenCount.current = count
    setUnseenState(count)
  }, [])

  useEffect(() => {
    const arrived = arrivedAfter(items, lastId.current)
    lastId.current = newestId
    if (arrived.length === 0) return
    if (lastIsMine) {
      following.current = true
      setMarkerId(undefined)
      setUnseen(0)
      setAway(false)
      return
    }
    const counted = arrived.filter((item) => item.counts)
    if (counted.length === 0) return
    const windowAway = typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus()
    if (!following.current) {
      if (unseenCount.current === 0) setMarkerId(counted[0]!.id)
      setUnseen(unseenCount.current + counted.length)
    } else if (windowAway) {
      setMarkerId((current) => current ?? counted[0]!.id)
    }
    // `items` is rebuilt on every render; only a new last message matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestId, lastIsMine, setUnseen])

  useEffect(() => {
    const node = ref.current
    if (!node) return
    if (following.current) node.scrollTop = node.scrollHeight
    if (typeof ResizeObserver === 'undefined') return
    // Late-loading images and window resizes grow the transcript without firing
    // a scroll event; keep the end pinned while the reader is following.
    const observer = new ResizeObserver(() => {
      if (following.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    for (const child of Array.from(node.children ?? [])) observer.observe(child)
    return () => observer.disconnect()
  }, [newestId, tail])

  const onScroll = useCallback(() => {
    const node = ref.current
    if (!node) return
    const nearEnd = node.scrollHeight - node.scrollTop - node.clientHeight < NEAR_END_PX
    following.current = nearEnd
    setAway(!nearEnd)
    if (nearEnd && unseenCount.current > 0) setUnseen(0)
  }, [setUnseen])

  const jumpToLatest = useCallback(() => {
    const node = ref.current
    if (!node) return
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    node.scrollTo({ top: node.scrollHeight, behavior: reducedMotion ? 'instant' : 'smooth' })
    setUnseen(0)
  }, [setUnseen])

  return { ref, following, onScroll, away, unseen, markerId, jumpToLatest }
}
