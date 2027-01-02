import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Diamond, Loader2, MessageSquare, MoreHorizontal, Pencil, Pin, PinOff, RefreshCw, Trash2 } from 'lucide-react'
import type {
  GeminiWebConversationSummary,
  GeminiWebUserProfile
} from '../../../../main/gemini-web/geminiWebProtocol'
import { EmptyLine, Section } from '@/components/info/Section'
import { ArkComposeNewSvg, ArkPromptSparkSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import './GeminiWebConversations.css'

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

function sortGeminiWebHistory(items: GeminiWebConversationSummary[]): GeminiWebConversationSummary[] {
  return [...items].sort((a, b) => {
    const pinnedDelta = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    if (pinnedDelta !== 0) return pinnedDelta
    return b.updatedAtMs - a.updatedAtMs
  })
}

function ConversationGroupLabel({ children }: { children: string }) {
  return (
    <div className="px-2 pb-1 pt-1.5 text-[10.5px] font-semibold tracking-[0.08em] text-ink-muted uppercase">
      {children}
    </div>
  )
}

type ConversationBadgeKind = 'pinned' | 'gem' | 'active' | 'recent'

function conversationBadgeKind(conv: GeminiWebConversationSummary, active: boolean): ConversationBadgeKind {
  if (conv.pinned) return 'pinned'
  if (conv.gemId) return 'gem'
  if (active) return 'active'
  return 'recent'
}

function ConversationIconBadge({ kind }: { kind: ConversationBadgeKind }) {
  const label = kind === 'pinned'
    ? desktopCopy('已置顶', 'Pinned')
    : kind === 'gem'
      ? 'Gem'
      : desktopCopy('会话', 'Conversation')
  return (
    <span className="gw-history-badge" data-kind={kind} aria-label={label}>
      {kind === 'pinned' ? (
        <Pin aria-hidden strokeWidth={1.75} />
      ) : kind === 'gem' ? (
        <Diamond aria-hidden strokeWidth={1.75} />
      ) : (
        <MessageSquare aria-hidden strokeWidth={1.75} />
      )}
    </span>
  )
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
        <IconButton
          label={t('Refresh')}
          onClick={() => void refresh()}
          disabled={loading}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
        </IconButton>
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
  const [pendingDelete, setPendingDelete] = useState<GeminiWebConversationSummary | null>(null)
  const [deleting, setDeleting] = useState(false)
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
    for (const c of incoming) {
      const prev = byId.get(c.conversationId)
      byId.set(c.conversationId, prev ? { ...prev, ...c, pinned: Boolean(prev.pinned || c.pinned) || undefined } : c)
    }
    return sortGeminiWebHistory([...byId.values()])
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
        setItems(sortGeminiWebHistory(incoming))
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
    setPendingDelete(null)
    setDeleting(false)
    setRenaming(null)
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
    const next = (!activeSessionId || !/^c_[\w-]+$/.test(activeSessionId) || items.some((c) => c.conversationId === activeSessionId))
      ? items
      : [
          { conversationId: activeSessionId, title: desktopCopy('新对话', 'New conversation'), updatedAtMs: Date.now() },
          ...items
        ]
    return sortGeminiWebHistory(next)
  }, [items, activeSessionId])

  const pinnedItems = useMemo(() => displayItems.filter((c) => c.pinned), [displayItems])
  const recentItems = useMemo(() => displayItems.filter((c) => !c.pinned), [displayItems])

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return
    const conversationId = pendingDelete.conversationId
    setDeleting(true)
    setBusyId(conversationId)
    try {
      await deleteGeminiWebSession(botId, conversationId)
      setItems((prev) => prev.filter((c) => c.conversationId !== conversationId))
      setPendingDelete(null)
    } catch (e) {
      setError(cleanSidebarError(e) ?? null)
    } finally {
      setBusyId(null)
      setDeleting(false)
    }
  }

  const togglePin = async (conv: GeminiWebConversationSummary) => {
    const b = gwBridge()
    if (!b?.rpc) return
    const nextPinned = !conv.pinned
    setBusyId(conv.conversationId)
    try {
      const res = await b.rpc({
        accountId,
        action: 'pinConversation',
        conversationId: conv.conversationId,
        pinned: nextPinned,
        title: conv.title
      })
      if (!res.ok) {
        setError(cleanSidebarError(res.message) ?? null)
        return
      }
      setItems((prev) => sortGeminiWebHistory(prev.map((c) => (
        c.conversationId === conv.conversationId ? { ...c, pinned: nextPinned || undefined } : c
      ))))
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

  const renderConversation = (conv: GeminiWebConversationSummary) => {
    const active = conv.conversationId === activeSessionId
    if (renaming?.id === conv.conversationId) {
      return (
        <form
          key={conv.conversationId}
          className="flex items-center gap-1 rounded-lg bg-sunken px-2 py-1.5"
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
            className="h-7 min-w-0 flex-1 rounded-md border border-line bg-main px-2 text-[12px] text-ink outline-none focus:border-accent-600"
          />
          <Button size="sm" type="submit" disabled={busyId === conv.conversationId || !renaming.title.trim()}>{t('Save')}</Button>
        </form>
      )
    }
    return (
      <div
        key={conv.conversationId}
        data-active={active || undefined}
        className={cn(
          'gw-history-row group relative flex items-center gap-1 rounded-lg px-1.5 py-1 transition-colors',
          active
            ? 'text-ink'
            : 'text-ink-secondary hover:bg-hover/80 hover:text-ink'
        )}
      >
        {active && <span aria-hidden className="gw-history-active-bar absolute inset-y-1.5 left-0 w-0.5 rounded-full" />}
        <button
          type="button"
          onClick={() => void switchGeminiWebSession(botId, conv.conversationId)}
          aria-current={active || undefined}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-0.5 text-left"
        >
          <ConversationIconBadge kind={conversationBadgeKind(conv, active)} />
          <div className="min-w-0 flex-1">
            <div className={cn('truncate text-[12.5px] leading-4', active ? 'font-semibold text-ink' : 'font-medium')}>
              {conv.title}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-ink-muted">
              {conv.pinned && <span>{desktopCopy('置顶', 'Pinned')}</span>}
              {conv.gemId && <span className="truncate">Gem · {conv.gemId.replace(/^gem_/, '')}</span>}
              {conv.updatedAtMs > 0 && <span>{relativeTime(conv.updatedAtMs)}</span>}
            </div>
          </div>
        </button>
        <Menu>
          <MenuTrigger
            aria-label={desktopCopy('更多操作，{0}', 'More actions for {0}', [conv.title])}
            disabled={busyId === conv.conversationId}
            className="press-icon grid size-7 shrink-0 place-items-center rounded-full text-ink-muted opacity-0 transition-opacity hover:bg-hover hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:bg-hover data-[state=open]:opacity-100"
          >
            {busyId === conv.conversationId ? <Loader2 className="size-3.5 animate-spin" /> : <MoreHorizontal className="size-3.5" />}
          </MenuTrigger>
          <MenuContent side="left" align="start" collisionPadding={8} className="min-w-40">
            <MenuItem onSelect={() => void togglePin(conv)}>
              {conv.pinned ? <PinOff /> : <Pin />}
              {conv.pinned ? desktopCopy('取消置顶', 'Unpin') : desktopCopy('置顶', 'Pin')}
            </MenuItem>
            <MenuItem onSelect={() => setRenaming({ id: conv.conversationId, title: conv.title })}>
              <Pencil />
              {t('Rename')}
            </MenuItem>
            <MenuItem danger onSelect={() => setPendingDelete(conv)}>
              <Trash2 />
              {desktopCopy('删除', 'Delete')}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    )
  }

  return (
    <>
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
            <IconButton
              label={t('Refresh')}
              onClick={() => void refresh()}
              disabled={loading}
            >
              <RefreshCw className={cn(loading && 'animate-spin')} />
            </IconButton>
          </div>
        }
      >
        {error && <p className="mb-2 text-[11.5px] text-status-error">{desktopNotice(error)}</p>}
        {displayItems.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 px-2 py-5 text-center">
            {loading ? (
              <Loader2 className="size-4 animate-spin text-ink-muted" />
            ) : (
              <MessageSquare className="size-4 text-ink-faint" />
            )}
            <EmptyLine>
              {loading
                ? desktopCopy("正在拉取 Gemini 会话…", "Loading Gemini Web conversations…")
                : desktopCopy("暂无云端会话", "No cloud conversations yet")}
            </EmptyLine>
          </div>
        ) : (
          <div className="max-h-80 space-y-0.5 overflow-y-auto overscroll-contain pr-0.5">
            {pinnedItems.length > 0 && (
              <div>
                <ConversationGroupLabel>{desktopCopy('置顶', 'Pinned')}</ConversationGroupLabel>
                {pinnedItems.map(renderConversation)}
              </div>
            )}
            {recentItems.length > 0 && (
              <div>
                {pinnedItems.length > 0 && (
                  <ConversationGroupLabel>{desktopCopy('最近', 'Recent')}</ConversationGroupLabel>
                )}
                {recentItems.map(renderConversation)}
              </div>
            )}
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
      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null)
        }}
        title={desktopCopy('删除会话', 'Delete conversation')}
        description={desktopCopy(
          '此会话将从 Gemini 网页版历史中移除，且无法恢复。',
          'This conversation will be removed from your Gemini Web history and cannot be restored.'
        )}
        showDescription
        className="max-w-[380px]"
        footer={
          <>
            <Button variant="secondary" size="sm" disabled={deleting} onClick={() => setPendingDelete(null)}>
              {t('Cancel')}
            </Button>
            <Button
              variant="danger-confirm"
              size="sm"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  {desktopCopy('正在删除…', 'Deleting…')}
                </>
              ) : (
                desktopCopy('删除', 'Delete')
              )}
            </Button>
          </>
        }
      >
        {pendingDelete && (
          <div className="rounded-xl border border-line bg-surface px-3 py-2.5">
            <div className="truncate text-[13px] font-medium text-ink">{pendingDelete.title}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-muted">
              {pendingDelete.pinned ? desktopCopy('已置顶会话', 'Pinned conversation') : desktopCopy('云端会话', 'Cloud conversation')}
              {pendingDelete.updatedAtMs > 0 ? ` · ${relativeTime(pendingDelete.updatedAtMs)}` : ''}
            </div>
          </div>
        )}
      </Dialog>
    </>
  )
}
