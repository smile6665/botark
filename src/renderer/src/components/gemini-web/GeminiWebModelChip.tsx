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
  const [prefsLoaded, setPrefsLoaded] = useState(false)
  const [reportedModel, setReportedModel] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const reqSeqRef = useRef(0)
  const prefsSeqRef = useRef(0)
  const selectionSeqRef = useRef(0)
  const userPickedRef = useRef(false)
  const autoSelectedRef = useRef<string | null>(null)

  const loadPrefs = useCallback(async () => {
    const b = gwBridge()
    if (!b?.rpc || !accountId) return
    const seq = ++prefsSeqRef.current
    try {
      const res = await b.rpc({ accountId, action: 'profile' }).catch(() => null)
      if (seq !== prefsSeqRef.current) return
      if (res?.ok && res.data && typeof res.data === 'object') {
        const data = res.data as { modelId?: string; modelLabel?: string }
        setSelectedId(data.modelId || undefined)
        setSelectedLabel(data.modelLabel || undefined)
        setPrefsLoaded(true)
      }
    } catch {
      /* Keep prefsLoaded false so a transient read error never overwrites a saved model. */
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
    userPickedRef.current = false
    autoSelectedRef.current = null
    setSelectedId(undefined)
    setSelectedLabel(undefined)
    setPrefsLoaded(false)
    setReportedModel(undefined)
    setModels([])
    setError(null)
    void loadPrefs()
    // Warm otAQ7b so sends know the account tier and bypass BotGuard stalls.
    void loadModels(false)
    return () => {
      reqSeqRef.current += 1
      prefsSeqRef.current += 1
      selectionSeqRef.current += 1
    }
  }, [accountId, loadPrefs, loadModels])

  useEffect(() => {
    if (!prefsLoaded || models.length === 0 || userPickedRef.current) return
    if (selectedId && models.some((m) => m.id === selectedId)) return
    const first = models[0]!
    const autoKey = `${accountId}:${first.id}`
    if (autoSelectedRef.current === autoKey) return
    autoSelectedRef.current = autoKey
    const b = gwBridge()
    if (!b?.rpc) return
    const seq = ++selectionSeqRef.current
    void b.rpc({
      accountId,
      action: 'setPrefs',
      modelId: first.id,
      modelLabel: first.label
    }).then((res) => {
      if (seq !== selectionSeqRef.current) return
      if (res.ok) {
        setSelectedId(first.id)
        setSelectedLabel(first.label)
        setError(null)
      } else {
        if (autoSelectedRef.current === autoKey) autoSelectedRef.current = null
        setError(res.message)
      }
    }).catch((e) => {
      if (seq === selectionSeqRef.current) {
        if (autoSelectedRef.current === autoKey) autoSelectedRef.current = null
        setError(e instanceof Error ? e.message : String(e))
      }
    })
  }, [accountId, prefsLoaded, models, selectedId])

  useEffect(() => {
    setReportedModel(undefined)
  }, [activeSessionId])

  useEffect(() => {
    const b = gwBridge()
    if (!b?.onEvent || !accountId) return
    return b.onEvent((event) => {
      if (event.accountId !== accountId) return
      if (event.type === 'login' && event.signedIn) {
        void loadPrefs()
        void loadModels(false)
        return
      }
      if (event.type !== 'stream' || !event.reportedModel) return
      // Scope reported model strictly to the currently viewed session when known.
      if (activeSessionId && event.sessionId && event.sessionId !== activeSessionId) return
      setReportedModel(event.reportedModel)
    })
  }, [accountId, activeSessionId, loadModels, loadPrefs])

  useEffect(() => {
    if (!open) return
    void loadModels(false)
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open, loadModels])

  const selectModel = async (opt: GeminiWebModelOption) => {
    const b = gwBridge()
    if (!b?.rpc) return
    userPickedRef.current = true
    const seq = ++selectionSeqRef.current
    const res = await b.rpc({
      accountId,
      action: 'setPrefs',
      modelId: opt.id,
      modelLabel: opt.label
    })
    if (seq !== selectionSeqRef.current) return
    if (res.ok) {
      setSelectedId(opt.id)
      setSelectedLabel(opt.label)
      setError(null)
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
      ?? (loading
        ? desktopCopy('加载模型…', 'Loading models…')
        : desktopCopy('选择模型', 'Select model'))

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
          {error && models.length > 0 && (
            <p role="alert" className="mb-1 rounded-lg bg-status-error/10 px-2 py-1 text-[11px] text-status-error">
              {error}
            </p>
          )}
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
              {error || desktopCopy('暂无法获取模型列表。', 'Model list unavailable.')}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
