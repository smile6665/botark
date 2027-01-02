import { useEffect, useState } from 'react'
import { Check, File, Folder } from 'lucide-react'
import type { ProjectFileEntry } from '@shared/projects'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { isElectron } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { ProjectSafetyNote } from './ProjectsDialog'
import { listProjectFiles, sharePeerProjectFiles, useProjects } from './projectsClient'

/**
 * PeerSync rooms include other people, so they never get a project. The
 * owner can tick specific files here; only their text is put into the
 * message draft, and nothing is sent until the owner presses Send.
 */
export function PeerShareProjectFiles({ disabled, onInsert }: { disabled?: boolean; onInsert: (text: string) => void }) {
  const tr = useT()
  const { state, refresh } = useProjects()
  const [open, setOpen] = useState(false)
  const [projectId, setProjectId] = useState<string>('')
  const [path, setPath] = useState('.')
  const [entries, setEntries] = useState<ProjectFileEntry[]>([])
  const [chosen, setChosen] = useState<string[]>([])
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])
  const activeId = projectId || state.projects[0]?.id || ''
  useEffect(() => {
    if (!open || !activeId) return
    let live = true
    listProjectFiles(activeId, path)
      .then((list) => { if (live) setEntries(list) })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)) })
    return () => { live = false }
  }, [open, activeId, path])

  if (!isElectron) return null

  const toggle = (p: string) => setChosen((list) => (list.includes(p) ? list.filter((x) => x !== p) : [...list, p]))
  const insert = async () => {
    setError(undefined)
    try {
      onInsert(await sharePeerProjectFiles(activeId, chosen))
      setChosen([])
      setOpen(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const parent = path === '.' ? undefined : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'

  return (
    <>
      <IconButton label={tr('Share project files')} disabled={disabled} onClick={() => setOpen(true)}>
        <ArkProjectStackSvg />
      </IconButton>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={tr('Share project files')}
        footer={
          <Button variant="primary" disabled={!chosen.length} onClick={() => void insert()}>
            {tr('Insert into message')}
          </Button>
        }
      >
        <p className="mb-3 text-[12.5px] text-ink-secondary">
          {tr('People in this room never see your projects. Only the files you choose are added to your message.')}
        </p>
        {state.projects.length ? (
          <div className="flex flex-col gap-2">
            <Select
              value={activeId}
              onValueChange={(id) => { setProjectId(id); setPath('.'); setChosen([]) }}
              options={state.projects.map((p) => ({ value: p.id, label: p.name }))}
              size="sm"
              aria-label={tr('Choose a project')}
            />
            {parent !== undefined && (
              <button type="button" className="self-start text-[12px] text-ink-secondary hover:text-ink" onClick={() => setPath(parent)}>
                ← {tr('Back')}
              </button>
            )}
            <ul className="max-h-64 overflow-y-auto">
              {entries.map((entry) => {
                const picked = chosen.includes(entry.path)
                return (
                  <li key={entry.path}>
                    <button
                      type="button"
                      aria-pressed={entry.directory ? undefined : picked}
                      onClick={() => (entry.directory ? setPath(entry.path) : toggle(entry.path))}
                      className={cn('flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left text-[12.5px] hover:bg-hover', picked && 'bg-active')}
                    >
                      {entry.directory ? <Folder className="size-3.5 shrink-0 text-ink-secondary" aria-hidden /> : <File className="size-3.5 shrink-0 text-ink-secondary" aria-hidden />}
                      <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                      {picked && <Check className="size-3.5 shrink-0 text-accent-600" aria-hidden />}
                    </button>
                  </li>
                )
              })}
              {!entries.length && <li className="px-1.5 text-[12px] text-ink-muted">{tr('No files added yet')}</li>}
            </ul>
          </div>
        ) : (
          <p className="text-[13px] text-ink-secondary">
            {tr('No projects yet. A project gathers local folders and files that your rooms and chats can share.')}
          </p>
        )}
        {error && <p className="mt-2 text-caption text-status-error-ink" role="alert">{error}</p>}
        <ProjectSafetyNote className="mt-3" />
      </Dialog>
    </>
  )
}
