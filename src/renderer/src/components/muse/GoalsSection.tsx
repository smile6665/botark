import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { asObj } from '@shared/parse'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { IconButton } from '@/components/ui/IconButton'
import { RefreshButton } from '@/components/muse/RefreshButton'
import { getBridge } from '@/lib/bridge'
import { cleanSidebarError, isIncompatibleApiError, isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import { t } from '@/lib/i18n'

type GoalItem = {
  id: string
  title: string
  description?: string
  status?: string
}

function parseGoals(raw: unknown): GoalItem[] {
  const root = asObj(raw) || {}
  const list =
    (Array.isArray(root['goals']) && root['goals']) ||
    (Array.isArray(root['items']) && root['items']) ||
    (Array.isArray(root['results']) && root['results']) ||
    (Array.isArray(raw) ? raw : [])
  const out: GoalItem[] = []
  for (const row of list.slice(0, 30)) {
    const o = asObj(row)
    if (!o) continue
    const id = String(o['id'] ?? o['goal_id'] ?? out.length)
    const title = String(o['title'] ?? o['name'] ?? o['prompt'] ?? o['summary'] ?? id)
    const description = o['description'] ? String(o['description']).slice(0, 200) : undefined
    const status = o['status'] ? String(o['status']) : undefined
    out.push({ id, title, description, status })
  }
  return out
}

export function GoalsSection({
  accountId,
  revealKey,
  onOpenChange
}: {
  accountId: string
  revealKey?: number
  onOpenChange?: (open: boolean) => void
}) {
  return <AccountGoalsSection key={accountId} accountId={accountId} revealKey={revealKey} onOpenChange={onOpenChange} />
}

function AccountGoalsSection({
  accountId,
  revealKey,
  onOpenChange
}: {
  accountId: string
  revealKey?: number
  onOpenChange?: (open: boolean) => void
}) {
  useDesktopLocale()
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const [items, setItems] = useState<GoalItem[]>([])
  const [prompt, setPrompt] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [unavailable, setUnavailable] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const request = useRef(0)
  const mounted = useRef(false)
  const composing = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async () => {
    if (!mounted.current) return
    const muse = getBridge()?.muse
    if (!muse?.rpc) {
      setUnavailable(true)
      return
    }
    const version = ++request.current
    const current = () => mounted.current && request.current === version
    setLoading(true)
    setError(undefined)
    setUnavailable(false)
    try {
      const raw = await muse.rpc({ accountId, method: 'goals.list', params: {} })
      if (!current()) return
      setItems(parseGoals(raw))
    } catch (err) {
      if (!current()) return
      if (isIncompatibleApiError(err)) {
        setUnavailable(true)
      } else {
        setError(cleanSidebarError(err))
      }
      setItems([])
    } finally {
      if (current()) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
    else setLoading(false)
    return () => { request.current++ }
  }, [refresh, connected])

  const submitGoalPrompt = async () => {
    if (busy) return
    const text = prompt.trim()
    if (!text) return
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    setBusy(true)
    setError(undefined)
    try {
      await muse.rpc({ accountId, method: 'goal_prompt', params: { prompt: text, text } })
      if (!mounted.current) return
      setPrompt('')
      await refresh()
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const removeGoal = async (id: string) => {
    if (busy) return
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    setBusy(true)
    setError(undefined)
    try {
      await muse.rpc({ accountId, method: 'goals.delete', params: { id } })
      if (mounted.current) await refresh()
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <Section
      title={t('Goals')}
      count={items.length || undefined}
      revealKey={revealKey}
      onOpenChange={onOpenChange}
      action={<RefreshButton loading={loading} onClick={() => void refresh()} />}
    >
      <div className="flex flex-col gap-2">
        <div className="flex gap-1.5">
          <TextInput
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(e) => {
              if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter') void submitGoalPrompt()
            }}
            placeholder={desktopCopy("添加长期目标…", "Add a long-term goal…")}
            aria-label="Goal prompt"
            className="h-7 flex-1 text-[12px]"
          />
          <Button size="sm" variant="secondary" disabled={busy || !prompt.trim()} onClick={() => void submitGoalPrompt()}>
            {t('Add')}
          </Button>
        </div>
        {error && <p className="text-[12px] text-status-error">{desktopNotice(error)}</p>}
        {error && items.length === 0 ? null : unavailable && items.length === 0 ? (
          <EmptyLine>{desktopCopy("目标功能暂不可用", "Goals aren’t available here.")}</EmptyLine>
        ) : items.length === 0 ? (
          <EmptyLine>
            {connected
              ? desktopCopy("暂无长期目标", "No long-term goals yet")
              : t('Reconnect this account to load {panel}.', { panel: t('Goals') })}
          </EmptyLine>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((g) => (
              <li key={g.id} className="flex items-start justify-between gap-2 py-1.5">
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-medium text-ink">{g.title}</p>
                  {g.description && <p className="mt-0.5 text-[11.5px] text-ink-secondary">{g.description}</p>}
                </div>
                {confirmDeleteId === g.id ? (
                  <Button
                    size="sm"
                    variant="danger-confirm"
                    disabled={busy}
                    onBlur={() => setConfirmDeleteId(null)}
                    onClick={() => {
                      setConfirmDeleteId(null)
                      void removeGoal(g.id)
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                    {t('Confirm delete')}
                  </Button>
                ) : (
                  <IconButton
                    tone="danger"
                    label={t('Delete')}
                    disabled={busy}
                    onClick={() => setConfirmDeleteId(g.id)}
                  >
                    <Trash2 />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Section>
  )
}
