import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Loader2,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Send,
  Trash2,
  X
} from 'lucide-react'
import type { OutboxItem, OutboxQueue } from '@shared/outbox'
import { cn } from '@/lib/cn'
import { useT, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { evaluateBotOutboxTargetMatch } from '@/services/outboxDispatcher'
import { useBotStore } from '@/store/botStore'
import { selectOutboxQueue, selectRoomOutboxQueues, useOutboxStore } from '@/store/outboxStore'
import { outboxPauseReasonLabel, outboxStatusLabel, outboxWaitReasonLabel, type OutboxWaitReason } from './outboxCopy'

export function OutboxQueueCard({
  queue,
  targetLabel,
  waitReason,
  tr
}: {
  queue: OutboxQueue
  targetLabel?: string
  waitReason?: OutboxWaitReason | null
  tr: TFn
}) {
  const update = useOutboxStore((s) => s.update)
  const remove = useOutboxStore((s) => s.remove)
  const move = useOutboxStore((s) => s.move)
  const sendNow = useOutboxStore((s) => s.sendNow)
  const pause = useOutboxStore((s) => s.pause)
  const resume = useOutboxStore((s) => s.resume)
  const [expanded, setExpanded] = useState(true)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement | null>())
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (editingId && !queue.items.some((item) => item.id === editingId)) setEditingId(null)
  }, [editingId, queue.items])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
    } catch {
      /* surfaced via store error */
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (item: OutboxItem) => {
    setEditingId(item.id)
    setDraft(item.text)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }

  const finishEdit = (id: string) => {
    setEditingId(null)
    requestAnimationFrame(() => editButtonRefs.current.get(id)?.focus())
  }

  const saveEdit = async (item: OutboxItem) => {
    const trimmed = draft.trim()
    if (!trimmed && !item.attachments?.length) return
    await run(() => update(item.id, trimmed, item.attachments))
    finishEdit(item.id)
  }

  const onEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, item: OutboxItem) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      finishEdit(item.id)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void saveEdit(item)
    }
  }

  const paused = queue.paused
  const isSending = queue.items[0]?.status === 'sending'
  const hasError = queue.items.some((item) => item.status === 'error')

  return (
    <section
      aria-label={tr('Queued follow-ups')}
      className={cn(
        'rounded-2xl border bg-surface/95 px-3 py-2 shadow-hairline',
        hasError ? 'border-status-error/30' : paused ? 'border-amber-500/30' : 'border-line'
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {isSending ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-accent-600" aria-hidden />
        ) : hasError ? (
          <AlertCircle className="size-3.5 shrink-0 text-status-error" aria-hidden />
        ) : paused ? (
          <Pause className="size-3.5 shrink-0 text-amber-600" aria-hidden />
        ) : (
          <Send className="size-3.5 shrink-0 text-accent-600" aria-hidden />
        )}
        <span className="text-[12.5px] font-medium text-ink">
          {targetLabel ? tr('For {name}', { name: targetLabel }) : tr('Queued follow-ups')}
        </span>
        <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-secondary">
          {tr('{count} queued', { count: queue.items.length })}
        </span>
        <div className="ml-auto flex items-center gap-1">
          {paused ? (
            <button
              type="button"
              disabled={busy || queue.items[0]?.deliveryUnconfirmed}
              onClick={() => void run(() => resume(queue.key))}
              className="press inline-flex items-center gap-1 rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-100 disabled:opacity-50"
            >
              <Play className="size-3" aria-hidden />
              {tr('Resume queue')}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || isSending}
              onClick={() => void run(() => pause(queue.key, 'manual'))}
              className="press inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
            >
              <Pause className="size-3" aria-hidden />
              {tr('Pause queue')}
            </button>
          )}
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? tr('Collapse queue') : tr('Expand queue')}
            onClick={() => setExpanded((prev) => !prev)}
            className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
          >
            {expanded ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
          </button>
        </div>
      </div>

      {paused ? (
        <p role="status" aria-live="polite" className="mt-1.5 text-[12px] text-amber-700 dark:text-amber-400">
          {outboxPauseReasonLabel(paused.reason, tr)}
          {paused.detail ? ` · ${paused.detail}` : ''}
        </p>
      ) : waitReason ? (
        <p role="status" aria-live="polite" className="mt-1.5 text-[12px] text-ink-secondary">
          {outboxWaitReasonLabel(waitReason, tr)}
        </p>
      ) : null}

      {expanded && (
        <ol className="mt-2 flex flex-col gap-1.5">
          {queue.items.map((item, index) => {
            const sending = item.status === 'sending'
            const editing = editingId === item.id
            const canMoveUp = !sending && index > 0 && queue.items[index - 1]?.status !== 'sending'
            const canMoveDown = !sending && index < queue.items.length - 1
            return (
              <li
                key={item.id}
                className="flex flex-col gap-1.5 rounded-xl border border-line/70 bg-sunken/40 px-2.5 py-1.5"
              >
                <div className="flex items-start gap-2">
                  <span
                    className={cn(
                      'mt-0.5 shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                      item.status === 'error'
                        ? 'bg-status-error/10 text-status-error'
                        : item.status === 'paused'
                          ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
                          : item.status === 'sending'
                            ? 'bg-accent-50 text-accent-600'
                            : 'bg-hover text-ink-secondary'
                    )}
                  >
                    {outboxStatusLabel(item.status, tr)}
                  </span>
                  {editing ? (
                    <textarea
                      ref={textareaRef}
                      value={draft}
                      rows={2}
                      aria-label={tr('Edit follow-up')}
                      onChange={(event) => setDraft(event.currentTarget.value)}
                      onKeyDown={(event) => onEditKeyDown(event, item)}
                      className="min-w-0 flex-1 resize-y rounded-lg border border-line-strong bg-surface px-2 py-1 text-[13px] text-ink outline-none focus:border-accent-600"
                    />
                  ) : (
                    <div className="min-w-0 flex-1">
                      <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-ink">{item.text}</p>
                      {item.attachments && item.attachments.length > 0 && (
                        <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-ink-muted">
                          <Paperclip className="size-3" aria-hidden />
                          {item.attachments.map((entry) => entry.name).join(', ')}
                        </span>
                      )}
                      {item.lastError && <p className="mt-0.5 text-[11.5px] text-status-error">{item.lastError}</p>}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-1">
                  {editing ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void saveEdit(item)}
                        className="press rounded-full bg-accent-600 px-2.5 py-0.5 text-[11.5px] font-medium text-white hover:bg-accent-700 disabled:opacity-50"
                      >
                        {tr('Save edit')}
                      </button>
                      <button
                        type="button"
                        onClick={() => finishEdit(item.id)}
                        className="press rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] text-ink-secondary hover:bg-hover"
                      >
                        {tr('Cancel')}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        aria-label={item.deliveryUnconfirmed ? tr('Send again') : tr('Send now')}
                        title={item.deliveryUnconfirmed ? tr('Send again') : tr('Send now')}
                        disabled={busy || sending}
                        onClick={() => void run(() => sendNow(item.id))}
                        className="press-icon inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-50 disabled:opacity-40"
                      >
                        <Send className="size-3" aria-hidden />
                        {item.deliveryUnconfirmed ? tr('Send again') : tr('Send now')}
                      </button>
                      <button
                        type="button"
                        aria-label={tr('Move up')}
                        title={tr('Move up')}
                        disabled={busy || !canMoveUp}
                        onClick={() => void run(() => move(item.id, 'up'))}
                        className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
                      >
                        <ArrowUp className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={tr('Move down')}
                        title={tr('Move down')}
                        disabled={busy || !canMoveDown}
                        onClick={() => void run(() => move(item.id, 'down'))}
                        className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
                      >
                        <ArrowDown className="size-3.5" aria-hidden />
                      </button>
                      <button
                        ref={(el) => {
                          editButtonRefs.current.set(item.id, el)
                        }}
                        type="button"
                        aria-label={tr('Edit follow-up')}
                        title={tr('Edit follow-up')}
                        disabled={busy || sending}
                        onClick={() => startEdit(item)}
                        className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={tr('Delete follow-up')}
                        title={tr('Delete follow-up')}
                        disabled={busy || sending}
                        onClick={() => void run(() => remove(item.id))}
                        className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-status-error/10 hover:text-status-error disabled:opacity-35"
                      >
                        {sending ? <X className="size-3.5" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
                      </button>
                    </>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

export function BotOutboxPanel({ botId, accountId }: { botId: string; accountId: string }) {
  const tr = useT()
  const key = `bot:${botId}:${accountId}`
  const queue = useOutboxStore(selectOutboxQueue(key))
  const bot = useBotStore((s) => s.bots.find((candidate) => candidate.id === botId))
  const epoch = useBotStore((s) =>
    s.conversationEpochs && Object.hasOwn(s.conversationEpochs, botId) ? s.conversationEpochs[botId]! : 0
  )
  if (!queue || queue.items.length === 0) return null
  const head = queue.items[0]!
  const match =
    head.target.kind === 'bot'
      ? evaluateBotOutboxTargetMatch(
          head.target,
          bot,
          epoch,
          useOutboxStore.getState().getDraftEpoch(head.id) ?? head.draftEpoch
        )
      : ({ ok: true } as const)
  return (
    <div className="shrink-0 px-6 pt-2">
      <div className="mx-auto max-w-[860px] px-2">
        <OutboxQueueCard queue={queue} waitReason={match.ok ? null : match.reason} tr={tr} />
      </div>
    </div>
  )
}

export function RoomOutboxPanel({ roomId }: { roomId: string }) {
  const tr = useT()
  const queues = useOutboxStore(selectRoomOutboxQueues(roomId))
  const members = useRooms((s) => s.rooms.find((room) => room.id === roomId)?.members)
  if (queues.length === 0) return null
  return (
    <div className="shrink-0 px-6 pt-2">
      <div className="mx-auto flex max-w-[820px] flex-col gap-2 px-2">
        {queues.map((queue) => {
          const memberBotId = queue.target.kind === 'room-member' ? queue.target.memberBotId : ''
          const name = members?.find((m) => m.botId === memberBotId)?.name ?? memberBotId
          return <OutboxQueueCard key={queue.key} queue={queue} targetLabel={`@${name}`} tr={tr} />
        })}
      </div>
    </div>
  )
}
