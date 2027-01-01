import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { CalendarClock, ChevronDown, ChevronUp, History, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { computeNextRunAt, isValidTimeZone, validateScheduleSpec } from '@shared/scheduleTime'
import {
  SCHEDULE_MAX_GRACE_MINUTES,
  SCHEDULE_NAME_MAX,
  SCHEDULE_PROMPT_MAX,
  type MissedRunPolicy,
  type ScheduleDraft,
  type ScheduleItem,
  type ScheduleRunEntry,
  type ScheduleSpec,
  type ScheduleTarget
} from '@shared/schedules'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { desktopNotice } from '@/lib/desktopCopy'
import { useLocale, useT, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Locale } from '@/store/prefsStore'
import { EMPTY_SCHEDULE_RUNS, selectSchedulesList, useSchedulesStore } from '@/store/schedulesStore'
import {
  COMMON_TIMEZONES,
  formatRunStatusLabel,
  formatScheduleSpec,
  formatScheduleTimestamp,
  isoToZonedInput,
  resolveScheduleTargetLabel,
  systemTimeZone,
  zonedInputToIso
} from '../schedules/scheduleFormat'

const FIELD =
  'mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-[13px] text-ink outline-none focus:border-accent-600'

interface EditorState {
  id?: string
  name: string
  targetKey: string
  prompt: string
  kind: ScheduleSpec['kind']
  onceLocal: string
  intervalEvery: number
  intervalUnit: 'minutes' | 'hours'
  time: string
  dayOfWeek: number
  cron: string
  timezone: string
  missedRunPolicy: MissedRunPolicy
  graceMinutes: number
  enabled: boolean
}

function editorStateFrom(item: ScheduleItem | null): EditorState {
  const tz = item?.timezone ?? systemTimeZone()
  const defaultOnce = new Date(Date.now() + 30 * 60_000)
  defaultOnce.setSeconds(0, 0)
  return {
    ...(item ? { id: item.id } : {}),
    name: item?.name ?? '',
    targetKey: item ? `${item.target.kind}:${item.target.id}` : '',
    prompt: item?.prompt ?? '',
    kind: item?.schedule.kind ?? 'daily',
    onceLocal:
      item?.schedule.kind === 'once' ? isoToZonedInput(item.schedule.at, tz) : isoToZonedInput(defaultOnce.toISOString(), tz),
    intervalEvery: item?.schedule.kind === 'interval' ? item.schedule.every : 30,
    intervalUnit: item?.schedule.kind === 'interval' ? item.schedule.unit : 'minutes',
    time:
      item?.schedule.kind === 'daily' || item?.schedule.kind === 'weekdays' || item?.schedule.kind === 'weekly'
        ? item.schedule.time
        : '09:00',
    dayOfWeek: item?.schedule.kind === 'weekly' ? item.schedule.dayOfWeek : 1,
    cron: item?.schedule.kind === 'cron' ? item.schedule.expression : '*/30 * * * *',
    timezone: tz,
    missedRunPolicy: item?.missedRunPolicy ?? 'skip',
    graceMinutes: item?.graceMinutes ?? 15,
    enabled: item?.enabled ?? true
  }
}

export function ScheduleEditorForm({
  initial,
  onClose
}: {
  initial: ScheduleItem | null
  onClose: () => void
}) {
  const tr = useT()
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const [form, setForm] = useState<EditorState>(() => editorStateFrom(initial))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const fallbackTargetKey = bots[0] ? `bot:${bots[0].id}` : rooms[0] ? `room:${rooms[0].id}` : ''
  const targetKey = form.targetKey || fallbackTargetKey

  const tzValid = isValidTimeZone(form.timezone)
  const spec: ScheduleSpec = useMemo(() => {
    switch (form.kind) {
      case 'once':
        return { kind: 'once', at: zonedInputToIso(form.onceLocal, form.timezone) }
      case 'interval':
        return { kind: 'interval', every: form.intervalEvery, unit: form.intervalUnit }
      case 'daily':
        return { kind: 'daily', time: form.time }
      case 'weekdays':
        return { kind: 'weekdays', time: form.time }
      case 'weekly':
        return { kind: 'weekly', time: form.time, dayOfWeek: form.dayOfWeek }
      case 'cron':
        return { kind: 'cron', expression: form.cron }
    }
  }, [form.kind, form.onceLocal, form.timezone, form.intervalEvery, form.intervalUnit, form.time, form.dayOfWeek, form.cron])

  const specValidation = tzValid ? validateScheduleSpec(spec) : ({ ok: false, error: tr('Timezone must be a valid IANA zone') } as const)
  const previewNext = specValidation.ok ? computeNextRunAt(specValidation.value, form.timezone, Date.now()) : null
  const hasTarget = /^(bot|room):.+/.test(targetKey)
  const graceValid =
    Number.isInteger(form.graceMinutes) && form.graceMinutes >= 0 && form.graceMinutes <= SCHEDULE_MAX_GRACE_MINUTES
  const canSave =
    Boolean(form.name.trim()) &&
    Boolean(form.prompt.trim()) &&
    hasTarget &&
    specValidation.ok &&
    graceValid
  const validationError = !tzValid
    ? tr('Timezone must be a valid IANA zone')
    : !specValidation.ok && (form.kind === 'once' ? Boolean(form.onceLocal) : true)
      ? specValidation.error
      : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!canSave) {
      if (!specValidation.ok) setError(specValidation.error)
      else if (!hasTarget) setError(tr('Select a bot or room'))
      return
    }
    const colon = targetKey.indexOf(':')
    if (colon <= 0) {
      setError(tr('Select a bot or room'))
      return
    }
    const kind = targetKey.slice(0, colon)
    if (kind !== 'bot' && kind !== 'room') {
      setError(tr('Select a bot or room'))
      return
    }
    const draft: ScheduleDraft = {
      name: form.name,
      target: { kind, id: targetKey.slice(colon + 1) },
      prompt: form.prompt,
      schedule: specValidation.value,
      timezone: form.timezone,
      enabled: form.enabled,
      missedRunPolicy: form.missedRunPolicy,
      graceMinutes: form.graceMinutes
    }
    setSaving(true)
    try {
      if (form.id) await useSchedulesStore.getState().update(form.id, draft)
      else await useSchedulesStore.getState().create(draft)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
      <form className="flex flex-col gap-3.5" onSubmit={(e) => void submit(e)}>
        <label className="block text-[12px] font-medium text-ink-secondary">
          {tr('Schedule name')}
          <input
            className={FIELD}
            required
            maxLength={SCHEDULE_NAME_MAX}
            placeholder={tr('e.g. Morning standup summary')}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>

        <label className="block text-[12px] font-medium text-ink-secondary">
          {tr('Target')}
          <select
            className={FIELD}
            required
            value={targetKey}
            onChange={(e) => setForm({ ...form, targetKey: e.target.value })}
          >
            {!targetKey && <option value="">{tr('Select a bot or room')}</option>}
            {bots.length > 0 && (
              <optgroup label={tr('Bots')}>
                {bots.map((bot) => (
                  <option key={bot.id} value={`bot:${bot.id}`}>
                    {bot.name}
                  </option>
                ))}
              </optgroup>
            )}
            {rooms.length > 0 && (
              <optgroup label={tr('Rooms')}>
                {rooms.map((room) => (
                  <option key={room.id} value={`room:${room.id}`}>
                    {room.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>

        <label className="block text-[12px] font-medium text-ink-secondary">
          {tr('Prompt')}
          <textarea
            className={cn(FIELD, 'min-h-24 resize-y')}
            required
            maxLength={SCHEDULE_PROMPT_MAX}
            placeholder={tr('Prompt to send when this schedule runs')}
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Frequency')}
            <select
              className={FIELD}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value as ScheduleSpec['kind'] })}
            >
              <option value="once">{tr('Once')}</option>
              <option value="interval">{tr('Interval')}</option>
              <option value="daily">{tr('Daily')}</option>
              <option value="weekdays">{tr('Weekdays (Mon–Fri)')}</option>
              <option value="weekly">{tr('Weekly')}</option>
              <option value="cron">{tr('Cron')}</option>
            </select>
          </label>

          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Timezone')}
            <input
              className={FIELD}
              list="botark-schedule-timezones"
              required
              value={form.timezone}
              onChange={(e) => setForm({ ...form, timezone: e.target.value })}
            />
            <datalist id="botark-schedule-timezones">
              {[...new Set([systemTimeZone(), ...COMMON_TIMEZONES])].map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
          </label>
        </div>

        {form.kind === 'once' && (
          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Run at')}
            <input
              type="datetime-local"
              className={FIELD}
              required
              value={form.onceLocal}
              onChange={(e) => setForm({ ...form, onceLocal: e.target.value })}
            />
          </label>
        )}

        {form.kind === 'interval' && (
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-[12px] font-medium text-ink-secondary">
              {tr('Every')}
              <input
                type="number"
                min={1}
                max={form.intervalUnit === 'hours' ? 8760 : 525600}
                className={FIELD}
                value={form.intervalEvery}
                onChange={(e) => setForm({ ...form, intervalEvery: Number(e.target.value) })}
              />
            </label>
            <label className="block text-[12px] font-medium text-ink-secondary">
              {tr('Interval')}
              <select
                className={FIELD}
                value={form.intervalUnit}
                onChange={(e) => setForm({ ...form, intervalUnit: e.target.value as 'minutes' | 'hours' })}
              >
                <option value="minutes">{tr('Minutes')}</option>
                <option value="hours">{tr('Hours')}</option>
              </select>
            </label>
          </div>
        )}

        {(form.kind === 'daily' || form.kind === 'weekdays' || form.kind === 'weekly') && (
          <div className="grid grid-cols-2 gap-3">
            {form.kind === 'weekly' && (
              <label className="block text-[12px] font-medium text-ink-secondary">
                {tr('Day of week')}
                <select
                  className={FIELD}
                  value={form.dayOfWeek}
                  onChange={(e) => setForm({ ...form, dayOfWeek: Number(e.target.value) })}
                >
                  {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((day, idx) => (
                    <option key={day} value={idx}>
                      {tr(day)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block text-[12px] font-medium text-ink-secondary">
              {tr('Time')}
              <input
                type="time"
                className={FIELD}
                required
                value={form.time}
                onChange={(e) => setForm({ ...form, time: e.target.value })}
              />
            </label>
          </div>
        )}

        {form.kind === 'cron' && (
          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Cron expression')}
            <input
              className={cn(FIELD, 'font-mono')}
              required
              placeholder="*/30 * * * *"
              value={form.cron}
              onChange={(e) => setForm({ ...form, cron: e.target.value })}
            />
          </label>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Missed-run policy')}
            <select
              className={FIELD}
              value={form.missedRunPolicy}
              onChange={(e) => setForm({ ...form, missedRunPolicy: e.target.value as MissedRunPolicy })}
            >
              <option value="skip">{tr('Skip missed runs')}</option>
              <option value="catch-up">{tr('Catch up once within grace')}</option>
            </select>
          </label>
          <label className="block text-[12px] font-medium text-ink-secondary">
            {tr('Grace period (minutes)')}
            <input
              type="number"
              min={0}
              max={SCHEDULE_MAX_GRACE_MINUTES}
              className={FIELD}
              value={form.graceMinutes}
              onChange={(e) => setForm({ ...form, graceMinutes: Number(e.target.value) })}
            />
          </label>
        </div>

        <div className="flex items-center justify-between rounded-xl bg-sunken/60 px-3 py-2.5">
          <div className="text-[12px] text-ink-secondary">
            <span className="font-medium text-ink">{tr('Next run')}: </span>
            {specValidation.ok ? previewNext ?? tr('No upcoming run') : specValidation.error}
          </div>
          <SwitchPill
            size="sm"
            checked={form.enabled}
            aria-label={tr('Enabled')}
            onCheckedChange={(enabled) => setForm({ ...form, enabled })}
          />
        </div>

        {validationError && (
          <p role="alert" className="text-[12px] text-status-error-ink">
            {validationError}
          </p>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-status-error-ink">
            {desktopNotice(error)}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            {tr('Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={saving || !canSave}>
            {tr('Save schedule')}
          </Button>
        </div>
      </form>
  )
}

export function ScheduleEditorDialog({
  initial,
  open,
  onClose
}: {
  initial: ScheduleItem | null
  open: boolean
  onClose: () => void
}) {
  const tr = useT()
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      title={initial ? tr('Edit schedule') : tr('New schedule')}
    >
      <ScheduleEditorForm initial={initial} onClose={onClose} />
    </Dialog>
  )
}

export interface SchedulesSectionViewProps {
  available: boolean
  schedules: readonly ScheduleItem[]
  history: Record<string, ScheduleRunEntry[]>
  busyIds: Record<string, boolean>
  expandedIds: Record<string, boolean>
  confirmDeleteId?: string | null
  error?: string | null
  resolveTargetLabel: (target: ScheduleTarget) => string
  onToggleEnabled: (id: string, enabled: boolean) => void
  onRunNow: (id: string) => void
  onEdit: (item: ScheduleItem) => void
  onDelete: (id: string) => void
  onToggleHistory: (id: string) => void
  onCreate: () => void
  tr: TFn
  locale: Locale
}

export function SchedulesSectionView({
  available,
  schedules,
  history,
  busyIds,
  expandedIds,
  confirmDeleteId,
  error,
  resolveTargetLabel,
  onToggleEnabled,
  onRunNow,
  onEdit,
  onDelete,
  onToggleHistory,
  onCreate,
  tr,
  locale
}: SchedulesSectionViewProps) {
  return (
    <div className="flex flex-col gap-4 animate-veil-in">
      <section className="rounded-2xl border border-line bg-surface p-4 shadow-soft">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-accent-600/10 text-accent-700">
              <CalendarClock className="size-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold text-ink">{tr('Schedules')}</h2>
              <p className="mt-0.5 max-w-[540px] text-[12px] leading-[18px] text-ink-muted">
                {tr(
                  'Run prompts or room briefs automatically while BotArk is open. No background daemon runs when BotArk is closed.'
                )}
              </p>
            </div>
          </div>
          <Button size="sm" variant="primary" disabled={!available} onClick={onCreate}>
            <Plus className="size-3.5" aria-hidden />
            {tr('New schedule')}
          </Button>
        </div>
        {!available && (
          <p className="mt-3 text-[12px] text-ink-muted">{tr('Schedules are available in the desktop app.')}</p>
        )}
        {error && (
          <p role="alert" className="mt-3 text-[12px] text-status-error-ink">
            {desktopNotice(error)}
          </p>
        )}
      </section>

      {available && schedules.length === 0 ? (
        <section className="flex flex-col items-center rounded-2xl border border-dashed border-line bg-surface/60 px-6 py-12 text-center">
          <CalendarClock className="size-6 text-ink-faint" aria-hidden />
          <p className="mt-2.5 text-[14px] font-medium text-ink">{tr('No schedules yet')}</p>
          <p className="mt-1 text-[12.5px] text-ink-muted">
            {tr('Create a scheduled prompt for any bot or collaboration room.')}
          </p>
          <Button size="sm" variant="secondary" className="mt-4" onClick={onCreate}>
            <Plus className="size-3.5" aria-hidden />
            {tr('New schedule')}
          </Button>
        </section>
      ) : (
        <div className="flex flex-col gap-3">
          {schedules.map((item) => {
            const busy = Boolean(busyIds[item.id])
            const expanded = Boolean(expandedIds[item.id])
            const runs = Object.hasOwn(history, item.id) ? (history[item.id] ?? EMPTY_SCHEDULE_RUNS) : EMPTY_SCHEDULE_RUNS
            const confirming = confirmDeleteId === item.id
            return (
              <section key={item.id} className="rounded-2xl border border-line bg-surface shadow-soft">
                <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[14px] font-semibold text-ink">{item.name}</h3>
                      <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                        {resolveTargetLabel(item.target)}
                      </span>
                      {!item.enabled && (
                        <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-ink-muted">{tr('Paused')}</span>
                      )}
                    </div>
                    <p className="mt-1 text-[12.5px] text-ink-secondary">
                      {formatScheduleSpec(item.schedule, item.timezone, tr, locale)}
                    </p>
                    <p className="mt-0.5 text-[12px] text-ink-muted">
                      {item.enabled && item.nextRunAt
                        ? tr('Next run: {time}', { time: formatScheduleTimestamp(item.nextRunAt, locale, item.timezone) })
                        : tr('No upcoming run')}
                    </p>
                    <p className="mt-1.5 line-clamp-2 text-[12px] whitespace-pre-wrap text-ink-muted">{item.prompt}</p>
                  </div>
                  <SwitchPill
                    size="sm"
                    checked={item.enabled}
                    disabled={busy || !available}
                    aria-label={`${tr('Enabled')}: ${item.name}`}
                    onCheckedChange={(checked) => onToggleEnabled(item.id, checked)}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
                  <Button size="sm" variant="secondary" disabled={busy || !available} onClick={() => onRunNow(item.id)}>
                    <Play className="size-3.5" aria-hidden />
                    {tr('Run now')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={!available} onClick={() => onToggleHistory(item.id)}>
                    <History className="size-3.5" aria-hidden />
                    {tr('Run history')}
                    {expanded ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
                  </Button>
                  <div className="ml-auto flex items-center gap-1">
                    <IconButton
                      label={tr('Edit')}
                      disabled={busy || !available}
                      onClick={() => onEdit(item)}
                    >
                      <Pencil />
                    </IconButton>
                    {confirming ? (
                      <Button
                        size="sm"
                        variant="danger-confirm"
                        disabled={busy || !available}
                        onClick={() => onDelete(item.id)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                        {tr('Confirm delete')}
                      </Button>
                    ) : (
                      <IconButton
                        tone="danger"
                        label={tr('Delete')}
                        disabled={busy || !available}
                        onClick={() => onDelete(item.id)}
                      >
                        <Trash2 />
                      </IconButton>
                    )}
                  </div>
                </div>

                {expanded && (
                  <div className="border-t border-line bg-sunken/30 px-4 py-3">
                    {runs.length === 0 ? (
                      <p className="text-[12px] text-ink-muted">{tr('No runs yet')}</p>
                    ) : (
                      <ul className="flex flex-col gap-2">
                        {[...runs].reverse().map((run) => (
                          <li key={run.runId} className="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
                            <div className="flex min-w-0 items-baseline gap-2">
                              <span
                                className={cn(
                                  'rounded-full px-2 py-0.5 text-[11px] font-medium',
                                  run.status === 'ok' && 'bg-status-online/12 text-status-online-ink',
                                  run.status === 'error' && 'bg-status-error/10 text-status-error-ink',
                                  run.status === 'skipped' && 'bg-status-attention/12 text-status-attention-ink'
                                )}
                              >
                                {formatRunStatusLabel(run, tr)}
                              </span>
                              {run.detail && <span className="truncate text-ink-muted">{desktopNotice(run.detail)}</span>}
                            </div>
                            <span className="shrink-0 text-ink-faint tabular-nums">
                              {formatScheduleTimestamp(run.firedAt, locale, item.timezone)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function SchedulesSettingsSection() {
  const tr = useT()
  const locale = useLocale()
  const available = useSchedulesStore((s) => s.available)
  const schedules = useSchedulesStore(selectSchedulesList)
  const history = useSchedulesStore((s) => s.history)
  const busyIds = useSchedulesStore((s) => s.busyIds)
  const storeError = useSchedulesStore((s) => s.error)
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)

  const [editor, setEditor] = useState<{ open: boolean; item: ScheduleItem | null; key: number }>({
    open: false,
    item: null,
    key: 0
  })
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    void useSchedulesStore.getState().refresh()
  }, [])

  const resolveLabel = useCallback(
    (target: ScheduleTarget) => resolveScheduleTargetLabel(target, bots, rooms, tr),
    [bots, rooms, tr]
  )

  return (
    <>
      <SchedulesSectionView
        available={available}
        schedules={schedules}
        history={history}
        busyIds={busyIds}
        expandedIds={expandedIds}
        confirmDeleteId={confirmDeleteId}
        error={storeError}
        resolveTargetLabel={resolveLabel}
        onToggleEnabled={(id, enabled) => {
          void useSchedulesStore.getState().setEnabled(id, enabled).catch(() => undefined)
        }}
        onRunNow={(id) => {
          void useSchedulesStore.getState().runNow(id).catch(() => undefined)
        }}
        onEdit={(item) => setEditor((prev) => ({ open: true, item, key: prev.key + 1 }))}
        onDelete={(id) => {
          if (confirmDeleteId !== id) {
            setConfirmDeleteId(id)
            return
          }
          setConfirmDeleteId(null)
          void useSchedulesStore.getState().remove(id).catch(() => undefined)
        }}
        onToggleHistory={(id) => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))}
        onCreate={() => setEditor((prev) => ({ open: true, item: null, key: prev.key + 1 }))}
        tr={tr}
        locale={locale}
      />
      {editor.open && (
        <ScheduleEditorDialog
          key={editor.key}
          initial={editor.item}
          open={editor.open}
          onClose={() => setEditor((prev) => ({ ...prev, open: false }))}
        />
      )}
    </>
  )
}
