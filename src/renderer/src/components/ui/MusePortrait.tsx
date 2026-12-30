import { useEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '@/avatars/avatarEnvironment'
import { useMuseMotion } from '@/store/museMotion'
import { useBotStore } from '@/store/botStore'

type FailedClips = {
  idleClip: string | undefined
  workingClip: string | undefined
  urls: ReadonlySet<string>
}

export function MusePortrait({ id, poster, working, className }: {
  id: string; poster: string; working?: boolean; className: string
}) {
  const entry = useMuseMotion(s => s.entries.get(id))
  const enabled = useBotStore(s => s.bots.some(b => b.id === id && b.avatarMode === 'muse' && b.activeAccountId === entry?.accountId))
  const clips = enabled && entry?.poster === poster ? entry.clips : undefined
  const reducedMotion = usePrefersReducedMotion()
  const idleClip = clips?.idle
  const workingClip = clips?.working
  const [failedState, setFailedState] = useState<FailedClips>(() => ({
    idleClip,
    workingClip,
    urls: new Set()
  }))
  let failed = failedState.urls
  if (failedState.idleClip !== idleClip || failedState.workingClip !== workingClip) {
    failed = new Set()
    setFailedState({ idleClip, workingClip, urls: failed })
  }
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
    let visible = true
    const update = () => {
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
    update()
    return () => {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', update)
      video.pause()
    }
  }, [src])
  if (!src) return <img src={poster} alt="" aria-hidden draggable={false} className={className} />
  return <video ref={ref} muted loop playsInline disablePictureInPicture aria-hidden
    poster={poster} src={src} onError={() => {
      setFailedState(prev => {
        if (prev.urls.has(src) || (src !== prev.workingClip && src !== prev.idleClip)) return prev
        const urls = new Set(prev.urls)
        urls.add(src)
        return { ...prev, urls }
      })
    }} className={className} />
}
