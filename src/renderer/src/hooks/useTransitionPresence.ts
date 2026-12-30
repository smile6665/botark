import { useLayoutEffect, useRef, useState } from 'react'

/** Keep the content only through its own exit transition. A quick reopen cancels the unmount. */
export function useTransitionPresence(open: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const [present, setPresent] = useState(open)

  useLayoutEffect(() => {
    if (open) {
      setPresent(true)
      return
    }
    if (!present) return
    const transitions = ref.current?.getAnimations?.()
    if (!transitions?.length) {
      setPresent(false)
      return
    }
    let cancelled = false
    void Promise.allSettled(transitions.map((animation) => animation.finished)).then(() => {
      if (!cancelled) setPresent(false)
    })
    return () => { cancelled = true }
  }, [open, present])

  return { ref, present: open || present }
}
