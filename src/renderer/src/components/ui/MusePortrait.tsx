import { useEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '@/store/prefsStore'
import { useMuseMotion } from '@/store/museMotion'
import { useBotStore } from '@/store/botStore'

export function MusePortrait({ id, poster, working, className }: {
  id: string; poster: string; working?: boolean; className: string
}) {
  const entry = useMuseMotion(s => s.entries.get(id))
  const enabled = useBotStore(s => s.bots.some(b => b.id === id && b.avatarMode === 'muse' && b.activeAccountId === entry?.accountId))
  if (!enabled || entry?.poster !== poster || !entry.clips) {
    return <img src={poster} alt="" aria-hidden draggable={false} className={className} />
  }
  return <PortraitPlayback key={entry.playbackId} poster={poster} className={className}
    idleClip={entry.clips.idle} workingClip={entry.clips.working} working={working} />
}

function PortraitPlayback({ poster, className, idleClip, workingClip, working }: {
  poster: string; className: string; idleClip?: string; workingClip?: string; working?: boolean
}) {
  const reducedMotion = usePrefersReducedMotion()
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const candidates = reducedMotion
    ? []
    : working && workingClip
      ? [workingClip, idleClip]
      : [idleClip]
  const src = candidates.find((clip): clip is string => clip !== undefined && !failed.has(clip))
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const video = ref.current
    if (!video || !src) return
    let visible = typeof IntersectionObserver !== 'function'
    const update = () => {
      if (ref.current !== video) return
      if (document.hidden || !visible) video.pause()
      else void video.play().catch(() => {})
    }
    const observer = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(([item]) => {
          visible = !!item?.isIntersecting
          update()
        })
      : undefined
    observer?.observe(video)
    document.addEventListener('visibilitychange', update)
    if (!observer) update()
    return () => {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', update)
      video.pause()
    }
  }, [src])
  if (!src) return <img src={poster} alt="" aria-hidden draggable={false} className={className} />
  return <video key={src === idleClip ? 'idle' : 'working'} ref={ref} muted loop playsInline disablePictureInPicture aria-hidden
    poster={poster} src={src} onError={() => {
      setFailed(prev => prev.has(src) ? prev : new Set(prev).add(src))
    }} className={className} />
}
