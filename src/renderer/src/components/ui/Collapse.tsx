import type { ReactNode } from 'react'
import { useTransitionPresence } from '@/hooks/useTransitionPresence'
import { cn } from '@/lib/cn'

/** Animate intrinsic height without measuring rows or keeping hidden controls mounted. */
export function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  const { ref, present } = useTransitionPresence(open)
  return (
    <div
      ref={ref}
      inert={!open}
      className={cn(
        'grid shrink-0 transition-[grid-template-rows,opacity] ease-flow motion-reduce:transition-none',
        open ? 'grid-rows-[1fr] opacity-100 duration-200' : 'grid-rows-[0fr] opacity-0 duration-150'
      )}
    >
      <div className="min-h-0 min-w-0 overflow-clip">{present && children}</div>
    </div>
  )
}
