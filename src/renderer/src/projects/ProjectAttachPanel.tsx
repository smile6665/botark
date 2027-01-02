import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ChevronLeft, File, Folder, Loader2 } from 'lucide-react'
import {
  projectAllowsBot,
  projectTargetKey,
  resolveProjectFor,
  type ProjectFileEntry,
  type ProjectTarget,
  type ProjectToolAccess
} from '@shared/projects'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { ProjectSafetyNote } from './ProjectsDialog'
import { attachmentValue, listProjectFiles, readProjectFile, useProjects } from './projectsClient'

const DEFAULT_VALUE = '__default__'
const NONE_VALUE = '__none__'

/** Browse a project's files; picking a file hands its text to `onPick`. Secret files are refused by the main process. */
export function ProjectFilePicker({
  projectId,
  onPick,
  pickLabel
}: {
  projectId: string
  onPick: (entry: { path: string; text: string }) => void
  pickLabel?: string
}) {
  const tr = useT()
  const [path, setPath] = useState('.')
  const [entries, setEntries] = useState<ProjectFileEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    let live = true
    setBusy(true)
    setError(undefined)
    listProjectFiles(projectId, path)
      .then((list) => { if (live) setEntries(list) })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (live) setBusy(false) })
    return () => { live = false }
  }, [projectId, path])

  const open = async (entry: ProjectFileEntry) => {
    if (entry.directory) return setPath(entry.path)
    setBusy(true)
    setError(undefined)
    try {
      onPick({ path: entry.path, text: await readProjectFile(projectId, entry.path) })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const parent = path === '.' ? undefined : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1 text-[12px] text-ink-secondary">
        {parent !== undefined && (
          <button type="button" className="press grid size-6 place-items-center rounded-md hover:bg-hover" aria-label={tr('Back')} onClick={() => setPath(parent)}>
            <ChevronLeft className="size-3.5" aria-hidden />
          </button>
        )}
        <span className="min-w-0 flex-1 truncate font-mono">{path === '.' ? (pickLabel ?? tr('Attach a project file')) : path}</span>
        {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      </div>
      <ul className="max-h-56 overflow-y-auto">
        {entries.map((entry) => (
          <li key={entry.path}>
            <button
              type="button"
              onClick={() => void open(entry)}
              className="flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left text-[12.5px] hover:bg-hover"
            >
              {entry.directory ? <Folder className="size-3.5 shrink-0 text-ink-secondary" aria-hidden /> : <File className="size-3.5 shrink-0 text-ink-secondary" aria-hidden />}
              <span className="min-w-0 flex-1 truncate">{entry.path.slice(entry.path.lastIndexOf('/') + 1)}</span>
            </button>
          </li>
        ))}
        {!busy && !entries.length && !error && <li className="px-1.5 text-[12px] text-ink-muted">{tr('No files added yet')}</li>}
      </ul>
      {error && <p className="text-caption text-status-error-ink" role="alert">{error}</p>}
    </div>
  )
}

/**
 * Pick which project a room or 1:1 chat uses, explain what the bots can do
 * with it, and let the owner attach a project file by hand.
 */
export function ProjectAttachPanel({
  target,
  access,
  onAttach,
  botId,
  children,
  className
}: {
  target: Extract<ProjectTarget, { kind: 'room' } | { kind: 'chat' }>
  /** One entry per kind of member present; a room can mix both. */
  access: readonly ProjectToolAccess[]
  onAttach?: (reference: { label: string; text: string }) => void
  /** The 1:1 chat's bot, to say when the project does not allow it. */
  botId?: string
  /** Extra controls shown while the bot may use the resolved project. */
  children?: ReactNode
  className?: string
}) {
  const tr = useT()
  const { state, refresh, mutate } = useProjects()
  useEffect(() => { void refresh() }, [refresh])
  const key = projectTargetKey(target)
  const explicit = attachmentValue(state, key)
  const resolved = resolveProjectFor(state, target)
  const defaultName = state.projects.find((p) => p.id === state.defaultProjectId)?.name
  const value = explicit === undefined ? DEFAULT_VALUE : explicit === '' ? NONE_VALUE : explicit

  const change = useCallback((next: string) => {
    const projectId = next === DEFAULT_VALUE ? null : next === NONE_VALUE ? '' : next
    void mutate({ op: 'attach', target, projectId }).catch(() => undefined)
  }, [mutate, target])

  const options = [
    {
      value: DEFAULT_VALUE,
      label: target.kind === 'room' && target.external
        ? tr('Follow the default (none set)')
        : defaultName ? tr('Follow the default ({name})', { name: defaultName }) : tr('Follow the default (none set)')
    },
    { value: NONE_VALUE, label: tr('No project') },
    ...state.projects.map((p) => ({ value: p.id, label: p.name }))
  ]

  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      <div className="flex items-center gap-2">
        <span className="text-ui font-medium">{tr('Project')}</span>
        <div className="min-w-0 flex-1">
          <Select value={value} onValueChange={change} options={options} size="sm" aria-label={tr('Choose a project')} />
        </div>
      </div>
      {resolved && (
        <>
          {botId && !projectAllowsBot(resolved.project, botId) ? (
            <p className="rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[12px] text-status-attention-ink">
              {tr('This bot isn’t allowed to use this project. Change it in Projects.')}
            </p>
          ) : (
            <>
              {access.includes('tools') && (
                <p className="text-[12px] text-ink-secondary">{tr('Bots here can read the project’s files. Writes still need your approval.')}</p>
              )}
              {access.includes('manual') && (
                <p className="rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[12px] text-status-attention-ink">
                  {tr('This bot can’t open project files itself. Attach a file by hand.')}
                </p>
              )}
              {children}
            </>
          )}
          {onAttach && (
            <ProjectFilePicker
              projectId={resolved.project.id}
              onPick={({ path, text }) => onAttach({ label: path, text })}
            />
          )}
        </>
      )}
      <ProjectSafetyNote />
    </div>
  )
}
