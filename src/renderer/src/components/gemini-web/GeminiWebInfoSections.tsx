import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Loader2, MessageSquare, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import type {
  GeminiWebConversationSummary,
  GeminiWebUserProfile
} from '../../../../main/gemini-web/geminiWebProtocol'
import { EmptyLine, Section } from '@/components/info/Section'
import { ArkComposeNewSvg, ArkPromptSparkSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'

function gwBridge() {
  return typeof window !== 'undefined' ? window.electron?.geminiWeb : undefined
}

function relativeTime(ms?: number): string {
  if (!ms) return ''
  const diff = Math.max(0, Date.now() - ms)
  if (diff < 60_000) return desktopCopy("刚刚", "Just now")
  if (diff < 3_600_000) return desktopCopy("{0} 分钟前", "{0} min ago", [Math.floor(diff / 60_000)])
  if (diff < 86_400_000) return desktopCopy("{0} 小时前", "{0} hr ago", [Math.floor(diff / 3_600_000)])
  return desktopCopy("{0} 天前", "{0} days ago", [Math.floor(diff / 86_400_000)])
}

function normalizeGemId(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const fromUrl = /gemini\.google\.com\/(?:u\/\d+\/)?gem\/([\w-]+)/i.exec(trimmed)?.[1]
  const id = (fromUrl ?? trimmed).replace(/^gem_/, '')
  return id && /^[\w-]{1,120}$/.test(id) ? id : undefined
}

export function GeminiWebAccountSection({ accountId }: { accountId: string }) {
  useDesktopLocale()
  const [profile, setProfile] = useState<GeminiWebUserProfile | null>(null)
  const [gemId, setGemId] = useState<string | undefined>()
  const [gemDraft, setGemDraft] = useState('')
  const [gemError, setGemError] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const b = gwBridge()
    if (!b?.rpc) return
    setLoading(true)
    setError(null)
    try {
      const res = await b.rpc({ accountId, action: 'profile' })
      if (res.ok && res.data && typeof res.data === 'object') {
        const d = res.data as { profile?: GeminiWebUserProfile | null; gemId?: string }
        setProfile(d.profile ?? null)
        setGemId(d.gemId)
        setGemDraft(d.gemId ?? '')
      } else if (!res.ok) {
        setError(cleanSidebarError(res.message) ?? null)
      }
    } catch (e) {
      setError(cleanSidebarError(e) ?? null)
    } finally {
      setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const saveGem = async (raw: string) => {
    const b = gwBridge()
    if (!b?.rpc) return
    const parsed = normalizeGemId(raw)
    if (raw.trim() && !parsed) {
      setGemError(desktopCopy("请输入有效的 Gem ID 或 https://gemini.google.com/gem/... 链接", "Enter a valid Gem ID or https://gemini.google.com/gem/... URL"))
      return
    }
    setGemError('')
    setGemId(parsed)
    setGemDraft(parsed ?? '')
    await b.rpc({ accountId, action: 'setPrefs', gemId: parsed ?? '', gemName: parsed ? `Gem ${parsed}` : '' })
  }

  return (
    <Section
      title={desktopCopy("Gemini 网页版账号", "Gemini Web Account")}
      action={
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="press-icon inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          <RefreshCw className={cn('size-3', loading && 'animate-spin')} />
          {t('Refresh')}
        </button>
      }
    >
      <div className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-line bg-surface px-2.5 py-2">
        <div className="min-w-0">
          <div className="truncate text-[12px] font-medium text-ink">
            {profile?.email || desktopCopy("Google 账号（独立分区）", "Google account (isolated partition)")}
          </div>
          <div className="text-[11px] text-ink-muted">gemini.google.com · {desktopCopy("网页版（非 API Key）", "Web session (not API Key)")}</div>
        </div>
        {profile?.planDisplayName && (
          <span className="shrink-0 rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-600">
            {profile.planDisplayName}
          </span>
        )}
      </div>

      {error && <p className="mb-2 text-[11.5px] text-status-error">{desktopNotice(error)}</p>}

      <div className="rounded-lg border border-line bg-surface px-2.5 py-2">
        <label className="block text-[11.5px] font-medium text-ink">
          {desktopCopy("Gem / 自定义应用（可选）", "Gem / custom app (optional)")}
        </label>
        <p className="mt-0.5 text-[10.5px] text-ink-muted">
          {desktopCopy("留空使用默认 Gemini；粘贴 gemini.google.com/gem/... 链接可向指定 Gem 发送消息。", "Leave blank for default Gemini, or paste a gemini.google.com/gem/... link to message a specific Gem.")}
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <input
            value={gemDraft}
            onChange={(event) => setGemDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void saveGem(gemDraft)
            }}
            placeholder={desktopCopy("Gem ID 或链接", "Gem ID or URL")}
            spellCheck={false}
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-main px-2 text-[11.5px] text-ink outline-none focus:border-accent-600"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={(gemId ?? '') === gemDraft.trim() && !gemError}
            onClick={() => void saveGem(gemDraft)}
          >
            {t('Save')}
          </Button>
        </div>
        {gemError && <p className="mt-1 text-[11px] text-status-error">{gemError}</p>}
        {gemId && (
          <div className="mt-1 flex items-center gap-1 text-[10.5px] text-accent-600">
            <Check className="size-3" />
            <ArkPromptSparkSvg className="size-3" />
            <span className="truncate">Gem: {gemId}</span>
          </div>
        )}
      </div>
    </Section>
  )
}

export function GeminiWebConversationsSection({
  botId,
  accountId,
  activeSessionId
}: {
  botId: string
  accountId: string
  activeSessionId?: string
}) {
  useDesktopLocale()
  const switchGeminiWebSession = useBotStore((s) => s.switchGeminiWebSession)
  const startNewGeminiWebSession = useBotStore((s) => s.startNewGeminiWebSession)
  const deleteGeminiWebSession = useBotStore((s) => s.deleteGeminiWebSession)
  const [items, setItems] = useState<GeminiWebConversationSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [nextPageHandle, setNextPageHandle] = useState<string | undefined>(undefined)
  const [hasMore, setHasMore] = useState(false)
  const [listSource, setListSource] = useState<'rpc' | 'bootstrap'>('rpc')
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refreshSeqRef = useRef(0)
  const loadingMoreHandleRef = useRef<string | null>(null)
  const activeAccountRef = useRef(accountId)
  activeAccountRef.current = accountId

  const mergeConversations = (
    existing: GeminiWebConversationSummary[],
    incoming: GeminiWebConversationSummary[]
  ): GeminiWebConversationSummary[] => {
    const byId = new Map<string, GeminiWebConversationSummary>()
    for (const c of existing) byId.set(c.conversationId, c)
    for (const c of incoming) byId.set(c.conversationId, c)
    return [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  }

  const refresh = useCallback(async () => {
    const b = gwBridge()
    if (!b?.rpc) return
    const reqAccountId = accountId
    const reqSeq = ++refreshSeqRef.current
    loadingMoreHandleRef.current = null
    setLoading(true)
    setLoadingMore(false)
    setError(null)
    setLoadMoreError(null)
    try {
      const res = await b.rpc({ accountId: reqAccountId, action: 'listConversationPage', pageSize: 30 })
      if (reqSeq !== refreshSeqRef.current || activeAccountRef.current !== reqAccountId) return
      if (res.ok && res.data && typeof res.data === 'object' && 'items' in res.data) {
        const page = res.data as {
          items: GeminiWebConversationSummary[]
          nextPageHandle?: string
          source?: 'rpc' | 'bootstrap'
          hasMore?: boolean
        }
        const incoming = Array.isArray(page.items) ? page.items : []
        setItems(incoming)
        setNextPageHandle(page.nextPageHandle)
        setHasMore(Boolean(page.hasMore && page.nextPageHandle))
        setListSource(page.source === 'bootstrap' ? 'bootstrap' : 'rpc')
      } else if (!res.ok) {
        setError(cleanSidebarError(res.message) ?? null)
      }
    } finally {
      if (reqSeq === refreshSeqRef.current && activeAccountRef.current === reqAccountId) {
        setLoading(false)
      }
    }
  }, [accountId])

  const loadMore = useCallback(async () => {
    const b = gwBridge()
    if (!b?.rpc || !nextPageHandle || loadingMoreHandleRef.current === nextPageHandle) return
    const reqAccountId = accountId
    const reqSeq = refreshSeqRef.current
    const handle = nextPageHandle
    loadingMoreHandleRef.current = handle
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      const res = await b.rpc({ accountId: reqAccountId, action: 'listConversationPage', pageSize: 30, pageHandle: handle })
      if (reqSeq !== refreshSeqRef.current || activeAccountRef.current !== reqAccountId) return
      if (res.ok && res.data && typeof res.data === 'object' && 'items' in res.data) {
        const page = res.data as {
          items: GeminiWebConversationSummary[]
          nextPageHandle?: string
          hasMore?: boolean
        }
        const incoming = Array.isArray(page.items) ? page.items : []
        setItems((prev) => {
          const merged = mergeConversations(prev, incoming)
          if (merged.length === prev.length) {
            setHasMore(false)
            setNextPageHandle(undefined)
            return prev
          }
          setNextPageHandle(page.nextPageHandle)
          setHasMore(Boolean(page.hasMore && page.nextPageHandle))
          return merged
        })
      } else if (!res.ok) {
        setLoadMoreError(cleanSidebarError(res.message) ?? desktopCopy('加载更多失败', 'Failed to load more'))
      }
    } finally {
      if (loadingMoreHandleRef.current === handle) loadingMoreHandleRef.current = null
      if (reqSeq === refreshSeqRef.current && activeAccountRef.current === reqAccountId) {
        setLoadingMore(false)
      }
    }
  }, [accountId, nextPageHandle])

  useEffect(() => {
    setItems([])
    setNextPageHandle(undefined)
    setHasMore(false)
    setLoadingMore(false)
    setLoadMoreError(null)
    setError(null)
    loadingMoreHandleRef.current = null
    void refresh()
    return () => {
      refreshSeqRef.current += 1
      loadingMoreHandleRef.current = null
    }
  }, [refresh])

  // Do NOT reset loaded pages back to page 1 when selecting an already-visible conversation.
  // Only pin a truly new c_* session id not present in the loaded list.
  const displayItems = useMemo(() => {
    if (!activeSessionId || !/^c_[\w-]+$/.test(activeSessionId)) return items
    if (items.some((c) => c.conversationId === activeSessionId)) return items
    return [
      { conversationId: activeSessionId, title: desktopCopy('新对话', 'New conversation'), updatedAtMs: Date.now() },
      ...items
    ]
  }, [items, activeSessionId])

  const remove = async (conversationId: string) => {
    if (!window.confirm(t('Delete this conversation?'))) return
    setBusyId(conversationId)
    try {
      await deleteGeminiWebSession(botId, conversationId)
      setItems((prev) => prev.filter((c) => c.conversationId !== conversationId))
    } catch (e) {
      setError(cleanSidebarError(e) ?? null)
    } finally {
      setBusyId(null)
    }
  }

  const submitRename = async () => {
    const b = gwBridge()
    if (!b?.rpc || !renaming || !renaming.title.trim()) return
    const target = renaming
    setBusyId(target.id)
    try {
      const res = await b.rpc({ accountId, action: 'renameConversation', conversationId: target.id, title: target.title.trim() })
      if (!res.ok) {
        setError(cleanSidebarError(res.message) ?? null)
        return
      }
      setItems((prev) => prev.map((c) => c.conversationId === target.id ? { ...c, title: target.title.trim() } : c))
      setRenaming(null)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Section
      title={desktopCopy("Gemini 云端会话", "Gemini Web conversations")}
      count={displayItems.length}
      action={
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => startNewGeminiWebSession(botId)}
            className="press-icon inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <ArkComposeNewSvg className="size-3" />{desktopCopy("新建", "New")}
          </button>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="press-icon inline-flex items-center rounded-md p-1 text-ink-muted hover:bg-hover hover:text-ink"
            aria-label={t('Refresh')}
          >
            <RefreshCw className={cn('size-3', loading && 'animate-spin')} />
          </button>
        </div>
      }
    >
      {error && <p className="mb-2 text-[11.5px] text-status-error">{desktopNotice(error)}</p>}
      {displayItems.length === 0 ? (
        <EmptyLine>{loading ? desktopCopy("正在拉取 Gemini 会话…", "Loading Gemini Web conversations…") : desktopCopy("暂无云端会话", "No cloud conversations yet")}</EmptyLine>
      ) : (
        <div className="max-h-64 space-y-0.5 overflow-y-auto pr-0.5">
          {displayItems.map((conv) => {
            const active = conv.conversationId === activeSessionId
            if (renaming?.id === conv.conversationId) {
              return (
                <form
                  key={conv.conversationId}
                  className="flex items-center gap-1 rounded-xl px-2 py-1.5"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void submitRename()
                  }}
                >
                  <input
                    autoFocus
                    value={renaming.title}
                    onChange={(event) => setRenaming({ id: conv.conversationId, title: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') setRenaming(null)
                    }}
                    aria-label={t('Conversation title')}
                    className="h-7 min-w-0 flex-1 rounded-md border border-line bg-surface px-2 text-[12px] text-ink outline-none focus:border-accent-600"
                  />
                  <Button size="sm" type="submit" disabled={busyId === conv.conversationId || !renaming.title.trim()}>{t('Save')}</Button>
                </form>
              )
            }
            return (
              <div
                key={conv.conversationId}
                className={cn(
                  'group flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 transition-colors',
                  active
                    ? 'bg-surface text-ink shadow-xs ring-1 ring-line/70'
                    : 'text-ink-secondary hover:bg-hover/70 hover:text-ink'
                )}
              >
                <button
                  type="button"
                  onClick={() => void switchGeminiWebSession(botId, conv.conversationId)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <MessageSquare className={cn('size-3.5 shrink-0', active ? 'text-accent-600' : 'text-ink-muted')} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-medium">{conv.title}</div>
                    <div className="flex items-center gap-1.5 text-[10.5px] text-ink-muted">
                      {conv.gemId && <span className="truncate">Gem · {conv.gemId}</span>}
                      {conv.updatedAtMs > 0 && <span>{relativeTime(conv.updatedAtMs)}</span>}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setRenaming({ id: conv.conversationId, title: conv.title })}
                  aria-label={t('Rename')}
                  className="press-icon rounded p-1 text-ink-muted opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover:opacity-100"
                >
                  <Pencil className="size-3" />
                </button>
                <button
                  type="button"
                  onClick={() => void remove(conv.conversationId)}
                  disabled={busyId === conv.conversationId}
                  aria-label={desktopCopy("删除会话", "Delete session")}
                  className="press-icon rounded p-1 text-ink-muted opacity-0 transition-opacity hover:bg-status-error/10 hover:text-status-error group-hover:opacity-100"
                >
                  {busyId === conv.conversationId ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                </button>
              </div>
            )
          })}
          {listSource === 'bootstrap' && items.length > 0 && (
            <p className="px-2 pt-1.5 text-[10.5px] text-ink-muted">
              {desktopCopy('最近 {0} 条（当前为首页快照）', 'Latest {0} (home snapshot)', [items.length])}
            </p>
          )}
          {loadMoreError && (
            <p className="px-2 pt-1 text-[11px] text-status-error">{desktopNotice(loadMoreError)}</p>
          )}
          {hasMore && (
            <div className="pt-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-center text-[11.5px]"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="mr-1.5 size-3 animate-spin" />
                    {desktopCopy('正在加载…', 'Loading…')}
                  </>
                ) : (
                  loadMoreError ? desktopCopy('重试加载更多', 'Retry loading more') : desktopCopy('加载更多', 'Load more')
                )}
              </Button>
            </div>
          )}
        </div>
      )}
    </Section>
  )
}
