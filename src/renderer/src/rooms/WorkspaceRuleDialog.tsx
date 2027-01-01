import { useEffect, useState } from 'react'
import { AlertTriangle, FolderOpen, Loader2, ShieldCheck } from 'lucide-react'
import type {
  WorkspaceRuleOpGroup,
  WorkspaceRulePersistence,
  WorkspaceRulePromptPayload
} from '@shared/workspace'
import { workspaceApprovalCopy } from '@shared/workspaceApprovalCopy'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Field, TextInput } from '@/components/ui/Field'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopNotice, desktopPair, useDesktopLocale } from '@/lib/desktopCopy'
import { publishWorkspaceState } from './workspaceSync'

export function ruleText(en: string, values?: readonly unknown[]): string {
  const copy = workspaceApprovalCopy(en)
  return desktopPair(copy.zh, copy.en, values)
}

export function formatRuleDirectory(directory: string): string {
  if (directory === '.') return ruleText('Whole workspace')
  return directory.endsWith('/') ? directory : `${directory}/`
}

export interface WorkspaceRuleSubmitValue {
  relativeDir: string
  ops: WorkspaceRuleOpGroup[]
  persistence: WorkspaceRulePersistence
}

export interface WorkspaceRuleDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceRoot?: string
  initialDir: string
  ancestorDirs?: readonly string[]
  initialOps?: readonly WorkspaceRuleOpGroup[]
  requestSummary?: string
  busy?: boolean
  error?: string
  onSubmit: (value: WorkspaceRuleSubmitValue) => Promise<void> | void
}

export function WorkspaceRuleDialog({
  open,
  onOpenChange,
  workspaceRoot,
  initialDir,
  ancestorDirs,
  initialOps,
  requestSummary,
  busy = false,
  error,
  onSubmit
}: WorkspaceRuleDialogProps) {
  useDesktopLocale()
  const L = desktopPair
  const [dir, setDir] = useState(initialDir)
  const [allowRead, setAllowRead] = useState(true)
  const [allowWrite, setAllowWrite] = useState(false)
  const [persistence, setPersistence] = useState<WorkspaceRulePersistence>('session')
  const [localError, setLocalError] = useState('')

  useEffect(() => {
    if (!open) return
    setDir(initialDir || '.')
    setAllowRead(initialOps ? initialOps.includes('read') : true)
    setAllowWrite(initialOps ? initialOps.includes('write') : false)
    setPersistence('session')
    setLocalError('')
  }, [open, initialDir, initialOps])

  const choices = Array.from(new Set([initialDir || '.', ...(ancestorDirs ?? []), '.']))

  const submit = async () => {
    const ops: WorkspaceRuleOpGroup[] = []
    if (allowRead) ops.push('read')
    if (allowWrite) ops.push('write')
    if (!ops.length) {
      setLocalError(ruleText('Select at least one operation'))
      return
    }
    setLocalError('')
    await onSubmit({ relativeDir: dir.trim() || '.', ops, persistence })
  }

  const shownError = localError || error

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
      title={ruleText('Set auto-approval rule')}
      description={ruleText('Choose which folder and operations this room may use without asking each time.')}
      showDescription
      className="w-[min(92vw,480px)]"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {L('取消', 'Cancel')}
          </Button>
          <Button variant="primary" size="sm" disabled={busy || (!allowRead && !allowWrite)} onClick={() => void submit()}>
            {busy && <Loader2 className="animate-spin" />}
            {ruleText('Save rule')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5">
        {requestSummary && (
          <p className="truncate rounded-lg bg-sunken/60 px-2.5 py-1.5 font-mono text-[11.5px] text-ink-secondary" title={requestSummary}>
            {requestSummary}
          </p>
        )}

        <Field
          label={ruleText('Folder (relative to workspace)')}
          hint={ruleText('Use "." for the whole workspace. Symlinks can never escape this folder.')}
        >
          <TextInput
            aria-label={ruleText('Folder (relative to workspace)')}
            value={dir}
            onChange={(e) => setDir(e.target.value)}
            placeholder="docs"
            className="h-8 font-mono text-[12px]"
          />
        </Field>

        {choices.length > 1 && (
          <div className="flex flex-wrap gap-1.5">
            {choices.map((choice) => (
              <button
                key={choice}
                type="button"
                onClick={() => setDir(choice)}
                className={cn(
                  'press inline-flex h-6 items-center gap-1 rounded-full border px-2 font-mono text-[11px] transition-colors',
                  dir === choice
                    ? 'border-accent-300 bg-accent-50 text-accent-700'
                    : 'border-line bg-surface text-ink-secondary hover:bg-hover'
                )}
              >
                <FolderOpen className="size-3" />
                {formatRuleDirectory(choice)}
              </button>
            ))}
          </div>
        )}

        {workspaceRoot && (
          <p className="truncate font-mono text-[10.5px] text-ink-muted" title={workspaceRoot}>
            {workspaceRoot}
          </p>
        )}

        <div className="flex flex-col gap-2">
          <span className="text-[12px] font-medium text-ink">{ruleText('Allowed operations')}</span>
          <label className="flex items-start gap-2.5 rounded-xl border border-line bg-surface px-3 py-2.5">
            <input
              type="checkbox"
              checked={allowRead}
              onChange={(e) => setAllowRead(e.target.checked)}
              className="mt-0.5 size-3.5 accent-accent-600"
            />
            <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-ink">
              <ShieldCheck className="size-3.5 shrink-0 text-status-online" />
              {ruleText('Read-only (read / list / search)')}
            </span>
          </label>

          <div className="flex flex-col gap-1.5 rounded-xl border border-status-attention/40 bg-status-attention/8 px-3 py-2.5">
            <label className="flex items-start gap-2.5">
              <input
                type="checkbox"
                checked={allowWrite}
                onChange={(e) => setAllowWrite(e.target.checked)}
                className="mt-0.5 size-3.5 accent-status-attention"
              />
              <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink">
                <AlertTriangle className="size-3.5 shrink-0 text-status-attention-ink" />
                {ruleText('Write access (write / patch)')}
              </span>
            </label>
            <p className="pl-6 text-[11px] leading-4 text-ink-secondary">
              {ruleText(
                'Separate opt-in: bots in this room could create and modify files here without asking. Never covers paths outside the workspace, shell tools, or credential tools.'
              )}
            </p>
          </div>
        </div>

        <Field
          label={ruleText('Duration')}
          hint={
            persistence === 'session'
              ? ruleText('Session rules stay in memory and are never written to disk.')
              : ruleText('Remembered rules are stored on this computer until revoked or the workspace changes.')
          }
        >
          <SegmentedControl<WorkspaceRulePersistence>
            value={persistence}
            onValueChange={setPersistence}
            size="sm"
            fullWidth
            aria-label={ruleText('Duration')}
            options={[
              { value: 'session', label: ruleText('This session only') },
              { value: 'remembered', label: ruleText('Remember') }
            ]}
          />
        </Field>

        {shownError && (
          <p role="alert" className="rounded-lg bg-status-error/10 px-2.5 py-1.5 text-[12px] text-status-error-ink">
            {desktopNotice(shownError)}
          </p>
        )}
      </div>
    </Dialog>
  )
}

/**
 * App-level host for "Set rule for this directory…" picked in the native
 * workspace approval dialog. Prompts are shown one at a time in arrival order.
 */
export function WorkspaceRulePromptHost() {
  const [queue, setQueue] = useState<WorkspaceRulePromptPayload[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const workspace = getBridge()?.workspace
    if (!workspace?.onRulePrompt) return
    return workspace.onRulePrompt((payload) => {
      setQueue((prev) => (prev.some((item) => item.promptId === payload.promptId) ? prev : [...prev, payload]))
    })
  }, [])

  const current = queue[0]
  if (!current) return null

  const finish = () => {
    setError('')
    setQueue((prev) => prev.filter((item) => item.promptId !== current.promptId))
  }

  const cancel = () => {
    const workspace = getBridge()?.workspace
    finish()
    void workspace?.respondRulePrompt?.({ promptId: current.promptId, decision: 'cancel' }).catch(() => undefined)
  }

  const save = async (value: WorkspaceRuleSubmitValue) => {
    const workspace = getBridge()?.workspace
    if (!workspace?.respondRulePrompt) return
    setBusy(true)
    setError('')
    try {
      await workspace.respondRulePrompt({
        promptId: current.promptId,
        decision: 'save',
        relativeDir: value.relativeDir,
        ops: value.ops,
        persistence: value.persistence
      })
      finish()
      // Main finishes validating (and confirming writes) after resolving the prompt; refresh shortly after.
      setTimeout(() => {
        void workspace
          .manage(current.scopeId, { op: 'status' })
          .then((state) => publishWorkspaceState(current.scopeId, state))
          .catch(() => undefined)
      }, 250)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/规则设置请求已失效|no longer pending/i.test(message)) {
        finish()
        return
      }
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  const isWrite = current.tool === 'write' || current.tool === 'patch'

  return (
    <WorkspaceRuleDialog
      open
      onOpenChange={(next) => {
        if (!next) cancel()
      }}
      workspaceRoot={current.workspaceRoot}
      initialDir={current.suggestedDir}
      ancestorDirs={current.ancestorDirs}
      initialOps={isWrite ? ['write'] : ['read']}
      requestSummary={ruleText('Requested: {0} {1}', [current.tool, current.requestedPath])}
      busy={busy}
      error={error}
      onSubmit={save}
    />
  )
}
