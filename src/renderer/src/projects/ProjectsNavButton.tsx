import { memo, useEffect, useState } from 'react'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { isElectron } from '@/lib/bridge'
import { ProjectsDialog } from './ProjectsDialog'
import { useProjects } from './projectsClient'

/** Sidebar item "Projects" (프로젝트). Opens the project manager. */
export const ProjectsNavButton = memo(function ProjectsNavButton({ compact = false }: { compact?: boolean }) {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const count = useProjects((s) => s.state.projects.length)
  const refresh = useProjects((s) => s.refresh)
  useEffect(() => {
    if (isElectron) void refresh()
  }, [refresh])
  if (!isElectron) return null
  const label = tr('Projects')
  const dialog = <ProjectsDialog open={open} onOpenChange={setOpen} />

  if (compact) {
    return (
      <>
        <button
          type="button"
          title={label}
          aria-label={label}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          className={cn(
            'no-drag press relative mb-1.5 grid size-10 shrink-0 place-items-center rounded-full transition-colors',
            open ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
          )}
        >
          <ArkProjectStackSvg className="size-[18px]" aria-hidden />
        </button>
        {dialog}
      </>
    )
  }

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={cn(
          'no-drag press mb-1.5 flex h-9 w-full shrink-0 items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-medium transition-colors',
          open ? 'bg-active text-ink' : 'text-ink hover:bg-hover'
        )}
      >
        <ArkProjectStackSvg className="size-4 shrink-0 text-ink-secondary" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count > 0 && <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">{count}</span>}
      </button>
      {dialog}
    </>
  )
})
