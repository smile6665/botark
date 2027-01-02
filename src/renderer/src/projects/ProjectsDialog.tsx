import { useEffect, useState } from 'react'
import { File, Folder, Plus, ShieldCheck, Trash2, X } from 'lucide-react'
import type { Project } from '@shared/projects'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { Field, TextInput } from '@/components/ui/Field'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { useBotStore } from '@/store/botStore'
import { useProjects } from './projectsClient'

const TEXTAREA =
  'w-full resize-y rounded-lg border border-line-strong bg-surface px-3 py-2 text-ui text-ink shadow-soft outline-none placeholder:text-ink-muted focus:border-accent-300 focus:ring-3 focus:ring-accent-100'

/** Plain statement of what leaves the machine. Shown wherever projects are managed or attached. */
export function ProjectSafetyNote({ className }: { className?: string }) {
  const tr = useT()
  return (
    <p className={cn('flex gap-1.5 text-[12px] leading-[17px] text-ink-secondary', className)}>
      <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden />
      <span>
        {tr('Files stay on this computer. Bots get a short brief: the name, instructions, and a file list. When a cloud bot reads a file, its content is sent to that bot’s provider.')}{' '}
        {tr('.env files, private keys, wallet backups, and credentials are refused.')}
      </span>
    </p>
  )
}

/**
 * Which of the owner's bots may use a project. "All my bots" keeps no list, so
 * bots added later can use it too; picking bots stores an explicit list.
 */
function ProjectBotsSection({ project }: { project: Project }) {
  const tr = useT()
  const mutate = useProjects((s) => s.mutate)
  const allBots = useBotStore((s) => s.bots)
  const bots = allBots.filter((bot) => !isGroupChatBot(bot))
  const all = !project.allowedBotIds
  const allowed = new Set(project.allowedBotIds ?? bots.map((bot) => bot.id))
  const setBots = (botIds: string[] | null) =>
    void mutate({ op: 'setBots', id: project.id, botIds }).catch(() => undefined)
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-ui font-medium">{tr('Bots that can use this project')}</h3>
          <p className="text-[12px] text-ink-secondary">
            {tr('Other bots get no brief and can’t open this project’s files.')}
          </p>
        </div>
        <span className="text-[12px] text-ink-secondary">{tr('All my bots')}</span>
        <SwitchPill
          size="sm"
          checked={all}
          aria-label={tr('All my bots')}
          onCheckedChange={(on) => setBots(on ? null : bots.map((bot) => bot.id))}
        />
      </div>
      {!all && (
        <ul className="flex max-h-40 flex-col overflow-y-auto">
          {bots.map((bot) => (
            <li key={bot.id}>
              <label className="flex h-7 cursor-pointer items-center gap-2 rounded-md px-1.5 text-[12.5px] hover:bg-hover">
                <input
                  type="checkbox"
                  checked={allowed.has(bot.id)}
                  onChange={() => {
                    const next = new Set(allowed)
                    if (next.has(bot.id)) next.delete(bot.id)
                    else next.add(bot.id)
                    setBots([...next])
                  }}
                  className="size-3.5 shrink-0 accent-accent-600"
                />
                <span className="min-w-0 flex-1 truncate">{bot.name}</span>
              </label>
            </li>
          ))}
          {!bots.length && <li className="px-1.5 text-[12px] text-ink-muted">{tr('No bots yet')}</li>}
        </ul>
      )}
    </section>
  )
}

/** Short results collected from finished turns in attached sessions. The owner can delete any entry. */
function ProjectResultsSection({ project }: { project: Project }) {
  const tr = useT()
  const mutate = useProjects((s) => s.mutate)
  const results = project.results ?? []
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-ui font-medium">{tr('Collected results')}</h3>
      <p className="text-[12px] text-ink-secondary">
        {tr('Short summaries of finished turns in rooms and chats that use this project. Other chats see the newest ones in their brief. PeerSync and Slack rooms are never collected.')}
      </p>
      {results.length ? (
        <ul className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
          {results.map((result) => (
            <li key={result.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-hover">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[11.5px] text-ink-muted">
                  {[result.sourceName, result.botName, new Date(result.at).toLocaleString()].filter(Boolean).join(' · ')}
                </span>
                <span className="block text-[12.5px] break-words">{result.text}</span>
              </span>
              <IconButton
                size="sm"
                label={tr('Delete result')}
                onClick={() => void mutate({ op: 'deleteResult', id: project.id, resultId: result.id }).catch(() => undefined)}
              >
                <X />
              </IconButton>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12.5px] text-ink-muted">{tr('No results yet')}</p>
      )}
    </section>
  )
}

function ProjectEditor({ project, isDefault }: { project: Project; isDefault: boolean }) {
  const tr = useT()
  const mutate = useProjects((s) => s.mutate)
  const [name, setName] = useState(project.name)
  const [instructions, setInstructions] = useState(project.instructions)
  const [results, setResults] = useState(project.latestResults ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  useEffect(() => {
    setName(project.name)
    setInstructions(project.instructions)
    setResults(project.latestResults ?? '')
    setConfirmDelete(false)
  }, [project.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = (patch: { name?: string; instructions?: string; latestResults?: string }) =>
    void mutate({ op: 'update', id: project.id, ...patch }).catch(() => undefined)

  return (
    <div className="flex flex-col gap-4">
      <Field label={tr('Project name')} htmlFor="project-name">
        <TextInput
          id="project-name"
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.currentTarget.value)}
          onBlur={() => { if (name.trim() && name.trim() !== project.name) save({ name }) }}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
        />
      </Field>
      <Field label={tr('Instructions')} htmlFor="project-instructions">
        <textarea
          id="project-instructions"
          className={TEXTAREA}
          rows={4}
          value={instructions}
          placeholder={tr('What should bots know about this project?')}
          onChange={(e) => setInstructions(e.currentTarget.value)}
          onBlur={() => { if (instructions !== project.instructions) save({ instructions }) }}
        />
      </Field>
      <Field label={tr('Latest results')} htmlFor="project-results">
        <textarea
          id="project-results"
          className={TEXTAREA}
          rows={2}
          value={results}
          placeholder={tr('A short note bots see with each turn')}
          onChange={(e) => setResults(e.currentTarget.value)}
          onBlur={() => { if (results !== (project.latestResults ?? '')) save({ latestResults: results }) }}
        />
      </Field>
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1">
          <h3 className="flex-1 text-ui font-medium">{tr('Folders and files')}</h3>
          <Button size="sm" onClick={() => void mutate({ op: 'addSource', id: project.id, kind: 'folder' }).catch(() => undefined)}>
            <Folder aria-hidden /> {tr('Add folder')}
          </Button>
          <Button size="sm" onClick={() => void mutate({ op: 'addSource', id: project.id, kind: 'file' }).catch(() => undefined)}>
            <File aria-hidden /> {tr('Add file')}
          </Button>
        </div>
        {project.sources.length ? (
          <ul className="flex flex-col gap-0.5">
            {project.sources.map((source) => (
              <li key={source.id} className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-hover">
                {source.kind === 'folder' ? <Folder className="size-4 shrink-0 text-ink-secondary" aria-hidden /> : <File className="size-4 shrink-0 text-ink-secondary" aria-hidden />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{source.label}</span>
                  <span className="block truncate text-[11.5px] text-ink-muted" title={source.path}>{source.path}</span>
                </span>
                <IconButton
                  size="sm"
                  label={tr('Remove')}
                  onClick={() => void mutate({ op: 'removeSource', id: project.id, sourceId: source.id }).catch(() => undefined)}
                >
                  <X />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12.5px] text-ink-muted">{tr('No files added yet')}</p>
        )}
      </section>
      <ProjectResultsSection project={project} />
      <ProjectBotsSection project={project} />
      <div className="flex items-start gap-3 rounded-xl bg-hover/60 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-ui font-medium">{tr('Default for my chats')}</div>
          <p className="text-[12px] text-ink-secondary">
            {tr('Used by default in rooms and chats without their own project. Not used in PeerSync or Slack rooms.')}
          </p>
        </div>
        <SwitchPill
          checked={isDefault}
          aria-label={tr('Default for my chats')}
          onCheckedChange={(on) => void mutate({ op: 'setDefault', projectId: on ? project.id : null }).catch(() => undefined)}
        />
      </div>
      <div className="flex items-center justify-end gap-2">
        {confirmDelete && <span className="text-[12px] text-ink-secondary">{tr('Delete this project? Its files stay where they are.')}</span>}
        <Button
          size="sm"
          variant={confirmDelete ? 'danger-confirm' : 'danger'}
          onClick={() => {
            if (!confirmDelete) return setConfirmDelete(true)
            void mutate({ op: 'delete', id: project.id }).catch(() => undefined)
          }}
        >
          <Trash2 aria-hidden /> {tr('Delete project')}
        </Button>
      </div>
    </div>
  )
}

export function ProjectsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const tr = useT()
  const { state, error, refresh, mutate } = useProjects()
  const [selected, setSelected] = useState<string | undefined>()
  const [draft, setDraft] = useState('')

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  const project = state.projects.find((p) => p.id === selected) ?? state.projects[0]

  const create = async () => {
    const name = draft.trim()
    if (!name) return
    try {
      const before = new Set(useProjects.getState().state.projects.map((p) => p.id))
      await mutate({ op: 'create', name })
      const created = useProjects.getState().state.projects.find((p) => !before.has(p.id))
      if (created) setSelected(created.id)
      setDraft('')
    } catch { /* error is shown below */ }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={tr('Projects')} className="w-[min(94vw,760px)]">
      <div className="flex min-h-[360px] gap-4">
        <aside className="flex w-[200px] shrink-0 flex-col gap-1">
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault()
              void create()
            }}
          >
            <TextInput
              value={draft}
              maxLength={120}
              placeholder={tr('New project')}
              aria-label={tr('Project name')}
              onChange={(e) => setDraft(e.currentTarget.value)}
            />
            <IconButton label={tr('Create project')} type="submit" disabled={!draft.trim()}>
              <Plus />
            </IconButton>
          </form>
          <ul className="mt-1 flex flex-col gap-0.5">
            {state.projects.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => setSelected(p.id)}
                  aria-current={p.id === project?.id ? 'true' : undefined}
                  className={cn(
                    'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px]',
                    p.id === project?.id ? 'bg-active text-ink' : 'text-ink hover:bg-hover'
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  {state.defaultProjectId === p.id && <span className="size-1.5 shrink-0 rounded-full bg-accent-600" aria-hidden />}
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <div className="max-h-[70vh] min-w-0 flex-1 overflow-y-auto pr-1">
          {project ? (
            <ProjectEditor key={project.id} project={project} isDefault={state.defaultProjectId === project.id} />
          ) : (
            <p className="pt-2 text-[13px] text-ink-secondary">
              {tr('No projects yet. A project gathers local folders and files that your rooms and chats can share.')}
            </p>
          )}
        </div>
      </div>
      {error && <p className="mt-3 text-caption text-status-error-ink" role="alert">{error}</p>}
      <ProjectSafetyNote className="mt-4" />
    </Dialog>
  )
}
