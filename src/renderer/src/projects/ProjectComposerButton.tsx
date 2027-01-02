import { useCallback, useEffect, useState } from 'react'
import { projectAllowsBot, resolveProjectFor } from '@shared/projects'
import type { WorkspaceView } from '@shared/workspace'
import type { Bot } from '@/types'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { getBridge, isElectron } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { ProjectAttachPanel } from './ProjectAttachPanel'
import { projectAccessFor, useProjects } from './projectsClient'

/**
 * Hermes reads project files through BotArk's MCP endpoint for this chat. With
 * no workspace folder, connecting serves only the attached project's tools.
 */
function HermesProjectConnect({
  scope,
  accountId,
  connected,
  onChange
}: {
  scope: string
  accountId: string
  connected: boolean
  onChange: (view: WorkspaceView) => void
}) {
  const tr = useT()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const hub = getBridge()?.workspace
  if (!hub) return null
  if (connected) {
    return <p className="text-[12px] text-ink-secondary">{tr('Hermes is connected to this chat’s project files.')}</p>
  }
  const connect = async () => {
    setBusy(true)
    setError(undefined)
    try {
      onChange(await hub.manage(scope, { op: 'hermes', accountId }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-hover/60 px-2.5 py-2">
      <p className="text-[12px] text-ink-secondary">
        {tr('Connect Hermes so it can read this project’s files itself, without a workspace folder. It reaches only the project’s added folders and files. Reload Hermes after connecting.')}
      </p>
      <div>
        <Button size="sm" disabled={busy} onClick={() => void connect()}>
          {tr('Connect Hermes to project files')}
        </Button>
      </div>
      {error && <p className="text-caption text-status-error-ink" role="alert">{error}</p>}
    </div>
  )
}

/** Composer control for a 1:1 chat: choose the chat's project and attach project files by hand. */
export function ProjectComposerButton({
  bot,
  onAttach
}: {
  bot: Pick<Bot, 'id' | 'name' | 'platformId' | 'isGroup' | 'selectedAgentId' | 'activeAccountId'>
  onAttach: (reference: { label: string; text: string }) => void
}) {
  const tr = useT()
  const [open, setOpen] = useState(false)
  const [hermesView, setHermesView] = useState<WorkspaceView | undefined>()
  const state = useProjects((s) => s.state)
  const refresh = useProjects((s) => s.refresh)
  const hermes = bot.platformId === 'hermes'
  const scope = bot.id + ':' + bot.activeAccountId
  useEffect(() => {
    if (isElectron) void refresh()
  }, [refresh])
  const loadHermes = useCallback(() => {
    const hub = getBridge()?.workspace
    if (!hub) return
    void hub.manage(scope, { op: 'status' }).then(setHermesView).catch(() => undefined)
  }, [scope])
  useEffect(() => {
    if (open && hermes) loadHermes()
  }, [open, hermes, loadHermes])
  if (!isElectron || isGroupChatBot(bot)) return null
  const target = { kind: 'chat' as const, botId: bot.id }
  const found = resolveProjectFor(state, target)
  const resolved = found && projectAllowsBot(found.project, bot.id) ? found : undefined
  const label = resolved ? `${tr('Project')}: ${resolved.project.name}` : tr('Project')
  // Hermes has the project tools only once it is connected to this chat's endpoint.
  const access = hermes ? (hermesView?.hermesConnected ? 'tools' : 'manual') : projectAccessFor(bot.platformId, 'chat')
  return (
    <>
      <span className="relative">
        <IconButton label={label} active={open} onClick={() => setOpen(true)}>
          <ArkProjectStackSvg />
        </IconButton>
        {resolved && (
          <span aria-hidden className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-accent-600" />
        )}
      </span>
      <Dialog open={open} onOpenChange={setOpen} title={`${tr('Project')} · ${bot.name}`}>
        <ProjectAttachPanel
          target={target}
          access={[access]}
          botId={bot.id}
          onAttach={(reference) => {
            onAttach(reference)
            setOpen(false)
          }}
        >
          {hermes && (
            <HermesProjectConnect
              scope={scope}
              accountId={bot.activeAccountId}
              connected={Boolean(hermesView?.hermesConnected)}
              onChange={(view) => { if (!view.canceled) setHermesView(view) }}
            />
          )}
        </ProjectAttachPanel>
      </Dialog>
    </>
  )
}
