import type { ReactNode } from 'react'
import { useTransitionPresence } from '@/hooks/useTransitionPresence'
import { cn } from '@/lib/cn'

/** Animate intrinsic height without measuring rows or keeping hidden controls mounted. */
export function Collapse({
  open,
  children,
  constrainHeight = false
}: {
  open: boolean
  children: ReactNode
  /** Allow an open region inside a flex column to shrink to remaining space instead of expanding it. */
  constrainHeight?: boolean
}) {
  const { ref, present } = useTransitionPresence(open)
  return (
    <div
      ref={ref}
      inert={!open}
      className={cn(
        'grid transition-[grid-template-rows,opacity] ease-flow motion-reduce:transition-none',
        constrainHeight ? 'min-h-0 shrink' : 'shrink-0',
        open ? 'grid-rows-[1fr] opacity-100 duration-200' : 'grid-rows-[0fr] opacity-0 duration-150'
      )}
    >
      <div className={cn('min-h-0 min-w-0 overflow-clip', constrainHeight && 'flex flex-col')}>{present && children}</div>
    </div>
  )
}
