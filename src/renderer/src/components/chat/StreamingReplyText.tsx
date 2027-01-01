import { memo, useEffect, useRef, useState } from 'react'
import { revealStreamingText } from '@/lib/streamingReveal'
import { prefersReducedMotion, usePrefsStore } from '@/store/prefsStore'
import { MarkdownText } from './MarkdownText'

interface StreamingReplyTextProps {
  text: string
  streaming?: boolean
  className?: string
  suppressWorkspaceImages?: boolean
  onFileLinkClick?: (path: string, label: string) => void
  onLinkClick?: (href: string, label: string) => boolean
}

function scheduleFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback)
  return setTimeout(() => callback(Date.now()), 16) as unknown as number
}

function cancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle)
}

function useStreamingReveal(target: string, active: boolean): string {
  const motion = usePrefsStore((s) => s.motion)
  const reduced = motion === 'reduced' || (typeof window !== 'undefined' && prefersReducedMotion())
  const [shown, setShown] = useState(target)
  const shownRef = useRef(shown)
  const targetRef = useRef(target)
  shownRef.current = shown
  targetRef.current = target

  useEffect(() => {
    if (!active || reduced) {
      shownRef.current = target
      setShown(target)
      return
    }

    let frame = 0
    const tick = () => {
      const current = shownRef.current
      const nextTarget = targetRef.current
      if (current === nextTarget) return
      const next = revealStreamingText(current, nextTarget)
      shownRef.current = next
      setShown(next)
      if (next !== nextTarget) frame = scheduleFrame(tick)
    }
    if (shownRef.current !== target) frame = scheduleFrame(tick)
    return () => cancelFrame(frame)
  }, [active, motion, reduced, target])

  if (!active || reduced) return target
  return shown
}

export const StreamingReplyText = memo(function StreamingReplyText({
  text,
  streaming = false,
  className,
  suppressWorkspaceImages,
  onFileLinkClick,
  onLinkClick
}: StreamingReplyTextProps) {
  const shown = useStreamingReveal(text, streaming)
  return (
    <>
      <MarkdownText
        text={shown}
        className={className}
        suppressWorkspaceImages={suppressWorkspaceImages}
        onFileLinkClick={onFileLinkClick}
        onLinkClick={onLinkClick}
      />
      {streaming && shown ? <span className="stream-caret" aria-hidden /> : null}
    </>
  )
})
