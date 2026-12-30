import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Loader2 } from 'lucide-react'
import type { GeminiWebModelOption } from '../../../../main/gemini-web/geminiWebProtocol'
import { cn } from '@/lib/cn'

function gwBridge() {
  return typeof window !== 'undefined' ? window.electron?.geminiWeb : undefined
}

function foldLabel(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim()
}

export function GeminiWebModelChip({
  accountId,
  activeSessionId
}: {
  accountId: string
  activeSessionId?: string
}) {
  useDesktopLocale()
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [models, setModels] = useState<GeminiWebModelOption[]>([])
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [selectedLabel, setSelectedLabel] = useState<string | undefined>(undefined)
  const [reportedModel, setReportedModel] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const reqSeqRef = useRef(0)

  const loadPrefs = useCallback(async () => {
    const b = gwBridge()
    if (!b?.rpc || !accountId) return
    const res = await b.rpc({ accountId, action: 'profile' }).catch(() => null)
    if (res?.ok && res.data && typeof res.data === 'object') {
      const data = res.data as { modelId?: string; modelLabel?: string }
      setSelectedId(data.modelId || undefined)
      setSelectedLabel(data.modelLabel || undefined)
    }
  }, [accountId])

  const loadModels = useCallback(async (forceRefresh = false) => {
    const b = gwBridge()
    if (!b?.rpc || !accountId) return
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await b.rpc({ accountId, action: 'listModels', forceRefresh })
      if (seq !== reqSeqRef.current) return
      if (res.ok && Array.isArray(res.data)) {
        setModels(res.data as GeminiWebModelOption[])
      } else if (!res.ok) {
        setError(res.message)
      }
    } catch (e) {
      if (seq === reqSeqRef.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    setSelectedId(undefined)
    setSelectedLabel(undefined)
    setReportedModel(undefined)
    setModels([])
    setError(null)
    void loadPrefs()
    // Warm otAQ7b so web-default sends know the account tier and bypass BotGuard stalls.
    void loadModels(false)
  }, [accountId, loadPrefs, loadModels])

  useEffect(() => {
    setReportedModel(undefined)
  }, [activeSessionId])

  useEffect(() => {
    const b = gwBridge()
    if (!b?.onEvent || !accountId) return
    return b.onEvent((event) => {
      if (event.accountId !== accountId) return
      if (event.type === 'login' && event.signedIn) {
        void loadModels(false)
        return
      }
      if (event.type !== 'stream' || !event.reportedModel) return
      // Scope reported model strictly to the currently viewed session when known.
      if (activeSessionId && event.sessionId && event.sessionId !== activeSessionId) return
      setReportedModel(event.reportedModel)
    })
  }, [accountId, activeSessionId, loadModels])

  useEffect(() => {
    if (!open) return
    void loadModels(false)
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open, loadModels])

  const selectModel = async (opt?: GeminiWebModelOption) => {
    const b = gwBridge()
    if (!b?.rpc) return
    const res = await b.rpc({
      accountId,
      action: 'setPrefs',
      modelId: opt?.id ?? '',
      modelLabel: opt?.label ?? ''
    })
    if (res.ok) {
      setSelectedId(opt?.id)
      setSelectedLabel(opt?.label)
      // Separate "next-send selection" from the previous turn's reported model.
      setReportedModel(undefined)
      setOpen(false)
    } else {
      setError(res.message)
    }
  }

  const downgraded = Boolean(
    selectedLabel &&
    reportedModel &&
    foldLabel(reportedModel) !== foldLabel(selectedLabel) &&
    !foldLabel(reportedModel).startsWith(`${foldLabel(selectedLabel)} `)
  )

  const summaryText = selectedLabel
    ? reportedModel
      ? downgraded
        ? desktopCopy('{0} · 实际 {1}', '{0} · got {1}', [selectedLabel, reportedModel])
        : reportedModel
      : selectedLabel
    : reportedModel
      ? desktopCopy('网页默认 · {0}', 'Web default · {0}', [reportedModel])
      : desktopCopy('网页默认 · 实际模型未确认', 'Web default · model unconfirmed')

  return (
    <div ref={containerRef} className="relative no-drag">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'inline-flex h-7 max-w-[230px] items-center gap-1 rounded-full border border-line bg-surface px-2.5 text-[11px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink',
          downgraded && 'border-status-error/40 text-status-error'
        )}
        title={summaryText}
      >
        <span className="truncate">{summaryText}</span>
        <ChevronDown className="size-3 shrink-0 opacity-70" />
      </button>

      {open && (
        <div className="absolute left-0 top-8 z-50 w-60 rounded-xl border border-line-strong bg-main p-1.5 shadow-float">
          <button
            type="button"
            onClick={() => void selectModel(undefined)}
            className={cn(
              'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-hover',
              !selectedId ? 'bg-surface font-medium text-ink' : 'text-ink-secondary'
            )}
          >
            <span className="truncate">{desktopCopy('网页默认（不指定模型头）', 'Web default')}</span>
            {!selectedId && <Check className="size-3.5 shrink-0 text-accent-600" />}
          </button>

          <div className="my-1 border-t border-line" />

          {loading ? (
            <div className="flex items-center gap-1.5 px-2 py-2 text-[11.5px] text-ink-muted">
              <Loader2 className="size-3 animate-spin" />
              {desktopCopy('正在读取账号可用模型…', 'Loading available models…')}
            </div>
          ) : models.length > 0 ? (
            <div className="max-h-56 space-y-0.5 overflow-y-auto">
              {models.map((m) => {
                const active = selectedId === m.id
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void selectModel(m)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-hover',
                      active ? 'bg-surface font-medium text-ink' : 'text-ink-secondary'
                    )}
                  >
                    <div className="min-w-0">
                      <div className="truncate">{m.label}</div>
                      {m.description && <div className="truncate text-[10.5px] text-ink-muted">{m.description}</div>}
                    </div>
                    {active && <Check className="size-3.5 shrink-0 text-accent-600" />}
                  </button>
                )
              })}
            </div>
          ) : (
            <p className="px-2 py-1.5 text-[11px] text-ink-muted">
              {error || desktopCopy('暂无法获取模型列表，继续使用网页默认模式。', 'Model list unavailable; using web default.')}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
