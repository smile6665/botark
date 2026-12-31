import { desktopCopy, desktopNotice } from '@/lib/desktopCopy'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Archive, ArchiveRestore, Check, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, Trash2, X } from "lucide-react"
import { IconButton } from "@/components/ui/IconButton"
import { Collapse } from "@/components/ui/Collapse"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/Menu"
import type { MuseChatSessionView, MuseSessionMutation } from "@shared/ipc"
import { EmptyLine, Section } from "@/components/info/Section"
import { Button } from "@/components/ui/Button"
import { TextInput } from "@/components/ui/Field"
import { RefreshButton } from "@/components/muse/RefreshButton"
import { getBridge } from "@/lib/bridge"
import { usePrefsStore } from "@/store/prefsStore"
import { cleanSidebarError, isOnlineAccountStatus } from "@/lib/sidebarCompat"
import { useBotStore } from "@/store/botStore"
import "./SessionsSection.css"

const SESSIONS_HEIGHT_KEY = 'bothub.muse.sessionsHeight'
export const SESSIONS_HEIGHT_MIN = 120
export const SESSIONS_HEIGHT_MAX = 900

function clampSessionsHeight(height: number): number {
  return Math.round(Math.min(SESSIONS_HEIGHT_MAX, Math.max(SESSIONS_HEIGHT_MIN, height)))
}

function readSessionsHeight(): number | null {
  try {
    const raw = localStorage.getItem(SESSIONS_HEIGHT_KEY)
    if (!raw) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSessionsHeight(parsed) : null
  } catch {
    return null
  }
}

function writeSessionsHeight(height: number | null) {
  try {
    if (height === null) localStorage.removeItem(SESSIONS_HEIGHT_KEY)
    else localStorage.setItem(SESSIONS_HEIGHT_KEY, String(clampSessionsHeight(height)))
  } catch {
    /* storage unavailable: state stays in memory */
  }
}

function SessionRow({ item, active, busy, onOpen, onMutate, dateFormat }: {
  item: MuseChatSessionView
  active: boolean
  busy: boolean
  onOpen?: () => void
  onMutate: (mutation: MuseSessionMutation) => Promise<boolean>
  dateFormat: Intl.DateTimeFormat
}) {
  const [draft, setDraft] = useState<string>()
  const [confirm, setConfirm] = useState<"archive" | "delete">()
  const { id: sessionId, title, updatedAtMs } = item
  const save = async () => {
    if (!draft?.trim() || busy) return
    if (await onMutate({ op: "rename", sessionId, title: draft.trim() })) setDraft(undefined)
  }
  const ask = (event: Event, op: "archive" | "delete") => {
    if (confirm === op) void onMutate({ op, sessionId })
    else {
      event.preventDefault()
      setConfirm(op)
    }
  }

  if (draft !== undefined) {
    return (
      <li className="flex h-9 animate-fade-in items-center gap-1 px-1 pointer-coarse:h-11">
        <TextInput
          autoFocus
          value={draft}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === "Enter") void save()
            if (e.key === "Escape" && !busy) setDraft(undefined)
          }}
          disabled={busy}
          aria-label={desktopCopy("会话标题", "Session Title")}
          className="h-7 min-w-0 flex-1 px-2 text-[13px]"
        />
        <IconButton size="sm" label={desktopCopy("保存", "Save")} disabled={!draft.trim() || busy} onClick={() => void save()}><Check /></IconButton>
        <IconButton size="sm" label={desktopCopy("取消", "Cancel")} disabled={busy} onClick={() => setDraft(undefined)}><X /></IconButton>
      </li>
    )
  }

  return (
    <li className="muse-session relative flex h-9 items-center rounded-lg transition-colors pointer-coarse:h-11" aria-busy={busy || undefined}>
      <button
        type="button"
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pr-2 pl-2.5 text-left text-[14px] text-ink focus-visible:outline-offset-[-2px]"
        title={title}
        aria-current={active || undefined}
        disabled={!onOpen || busy}
        onClick={onOpen}
      >
        {item.pinned && <Pin aria-label={desktopCopy("置顶", "Pinned")} className="size-3.5 shrink-0 fill-current text-ink-secondary" />}
        {item.archived && <Archive aria-label={desktopCopy("已归档", "Archived")} className="size-3.5 shrink-0 text-ink-secondary" />}
        <span className="min-w-0 truncate">{title}</span>
        {active && <span aria-hidden className="ml-auto size-2 shrink-0 animate-fade-in rounded-full bg-accent-600 pointer-fine:mr-1" />}
      </button>
      <div className="muse-session-tools pointer-events-none flex shrink-0 items-center pr-1">
        {updatedAtMs != null && updatedAtMs > 0 && Number.isFinite(new Date(updatedAtMs).getTime()) && (
          <span aria-hidden className="hidden text-[12px] text-ink-secondary pointer-fine:block">
            {dateFormat.format(updatedAtMs)}
          </span>
        )}
        <Menu onOpenChange={(open) => { if (!open) setConfirm(undefined) }}>
          <MenuTrigger
            aria-label={desktopCopy("更多操作，{0}", "More actions for {0}", [title])}
            disabled={busy}
            className="press-icon pointer-events-auto grid size-8 shrink-0 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink focus-visible:outline-offset-[-2px] data-[state=open]:bg-hover pointer-coarse:size-10"
          >
            <MoreHorizontal className="size-4" />
          </MenuTrigger>
          <MenuContent side="right" align="start" collisionPadding={8} className="min-w-44">
            <MenuItem onSelect={() => void onMutate({ op: item.pinned ? "unpin" : "pin", sessionId })}>
              {item.pinned ? <PinOff /> : <Pin />}
              {item.pinned ? desktopCopy("取消置顶", "Unpin") : desktopCopy("置顶", "Pin")}
            </MenuItem>
            <MenuItem onSelect={() => setDraft(item.title)}>
              <Pencil />
              {desktopCopy("重命名", "Rename")}
            </MenuItem>
            {item.archived ? (
              <MenuItem onSelect={() => void onMutate({ op: "unarchive", sessionId })}>
                <ArchiveRestore />
                {desktopCopy("取消归档", "Unarchive")}
              </MenuItem>
            ) : (
              <MenuItem onSelect={(event) => ask(event, "archive")}>
                <Archive />
                {confirm === "archive" ? desktopCopy("确认归档", "Confirm archive") : desktopCopy("归档", "Archive")}
              </MenuItem>
            )}
            <MenuItem danger onSelect={(event) => ask(event, "delete")}>
              <Trash2 />
              {confirm === "delete" ? desktopCopy("确认删除", "Confirm deletion") : desktopCopy("删除", "Delete")}
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </li>
  )
}

export function SessionsSection({ accountId }: { accountId: string }) {
  return <AccountSessionsSection key={accountId} accountId={accountId} />
}

function AccountSessionsSection({ accountId }: { accountId: string }) {
  const [items, setItems] = useState<MuseChatSessionView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [busyId, setBusyId] = useState<string>()
  const locale = usePrefsStore((s) => s.locale)
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }), [locale])
  const [showSearch, setShowSearch] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchHits, setSearchHits] = useState<Array<{ id: string; sessionId?: string; text: string }> | null>(null)
  const [searching, setSearching] = useState(false)
  const [cardHeight, setCardHeight] = useState<number | null>(() => readSessionsHeight())
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const bot = useBotStore((s) => s.bots.find((b) => b.id === s.selectedBotId))
  const switchMuseSession = useBotStore((s) => s.switchMuseSession)
  const startNewMuseSession = useBotStore((s) => s.startNewMuseSession)
  const request = useRef(0)
  const searchRequest = useRef(0)
  const mounted = useRef(false)
  const composing = useRef(false)
  const searchButton = useRef<HTMLButtonElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    if (showSearch) searchInput.current?.focus({ preventScroll: true })
  }, [showSearch])

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async () => {
    if (!mounted.current) return
    const muse = getBridge()?.muse
    if (!muse?.listSessions) return
    const version = ++request.current
    const current = () => mounted.current && request.current === version
    setLoading(true)
    setError(undefined)
    try {
      const next = await muse.listSessions(accountId)
      if (current()) setItems(next)
    } catch (err) {
      if (current()) setError(cleanSidebarError(err))
    } finally {
      if (current()) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
    else setLoading(false)
    return () => { request.current++ }
  }, [refresh, connected])

  useEffect(() => {
    const muse = getBridge()?.muse
    if (!muse?.onEvent) return
    return muse.onEvent((event) => {
      if (event.type === "sessions" && event.accountId === accountId) {
        request.current++
        setItems(event.sessions)
        setLoading(false)
        setError(undefined)
      }
    })
  }, [accountId])

  const handleCardHeightChange = useCallback((next: number | null) => {
    const normalized = next === null ? null : clampSessionsHeight(next)
    setCardHeight(normalized)
    writeSessionsHeight(normalized)
  }, [])

  const visible = useMemo(() => {
    const list = showArchived ? items : items.filter((s) => !s.archived)
    return list
  }, [items, showArchived])

  const canResize = visible.length > 0 || showSearch
  const listMinRows = Math.min(visible.length, 2)
  const effectiveMinHeight = showSearch
    ? searchHits
      ? searchHits.length > 0
        ? visible.length > 0
          ? 152 + listMinRows * 36
          : 148
        : visible.length > 0
          ? 120 + listMinRows * 36
          : 120
      : SESSIONS_HEIGHT_MIN
    : SESSIONS_HEIGHT_MIN
  const effectiveCardHeight = canResize && cardHeight !== null ? Math.max(cardHeight, effectiveMinHeight) : null
  const listMinHeightClassName =
    effectiveCardHeight !== null && showSearch && searchHits
      ? listMinRows >= 2
        ? 'min-h-[80px]'
        : listMinRows === 1
          ? 'min-h-[44px]'
          : undefined
      : undefined

  const openMinHeightClassName = showSearch
    ? searchHits
      ? searchHits.length > 0
        ? 'min-h-[296px]'
        : 'min-h-[188px]'
      : visible.length >= 4
        ? 'min-h-[240px]'
        : visible.length > 0
          ? 'min-h-[132px]'
          : undefined
    : visible.length >= 4
      ? 'min-h-[196px]'
      : undefined

  const mutate = async (mutation: MuseSessionMutation) => {
    const muse = getBridge()?.muse
    if (!muse?.mutateSession) return false
    setBusyId(mutation.sessionId)
    setError(undefined)
    try {
      await muse.mutateSession(accountId, mutation)
      if (!mounted.current) return false
      await refresh()
      return true
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      if (mounted.current) setBusyId(undefined)
    }
  }

  const openSession = (sessionId: string) => {
    if (!bot) return
    setBusyId(sessionId)
    void switchMuseSession(bot.id, sessionId).finally(() => {
      if (mounted.current) setBusyId(undefined)
    })
  }

  const runChatSearch = async () => {
    if (searching) return
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits(null)
      return
    }
    const muse = getBridge()?.muse
    if (!muse?.rpc) return
    const version = ++searchRequest.current
    const current = () => mounted.current && searchRequest.current === version
    setSearching(true)
    setError(undefined)
    try {
      const raw = await muse.rpc({ accountId, method: "chat.search", params: { query: q, limit: 20 } })
      if (!current()) return
      const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
      const list = (o["results"] ?? o["items"] ?? o["messages"] ?? (Array.isArray(raw) ? raw : [])) as unknown
      const hits: Array<{ id: string; sessionId?: string; text: string }> = []
      if (Array.isArray(list)) {
        for (const r of list.slice(0, 20)) {
          if (!r || typeof r !== "object") continue
          const row = r as Record<string, unknown>
          const text = String(row["snippet"] ?? row["text"] ?? row["content"] ?? row["display_text"] ?? "").slice(0, 180)
          if (!text) continue
          hits.push({
            id: String(row["id"] ?? row["message_id"] ?? hits.length),
            sessionId: typeof row["session_id"] === "string" ? (row["session_id"] as string) : undefined,
            text
          })
        }
      }
      setSearchHits(hits)
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) setSearching(false)
    }
  }

  return (
    <Section
      title={desktopCopy("旁聊", "Side chats")}
      flush
      constrainHeight
      openMinHeightClassName={openMinHeightClassName}
      heightResize={
        canResize
          ? {
              value: effectiveCardHeight,
              min: effectiveMinHeight,
              max: SESSIONS_HEIGHT_MAX,
              label: desktopCopy("调整旁聊区域高度", "Resize side chats"),
              title: desktopCopy("拖动调整旁聊区域高度，双击恢复自动高度", "Drag to resize side chats, double-click to reset"),
              onChange: handleCardHeightChange
            }
          : undefined
      }
      action={
        <>
          <IconButton
            ref={searchButton}
            size="sm"
            label={desktopCopy("搜索聊天内容", "Search for chat content")}
            active={showSearch}
            aria-expanded={showSearch}
            onClick={() => setShowSearch(!showSearch)}
          ><Search /></IconButton>
          {items.some((s) => s.archived) && (
            <IconButton
              size="sm"
              label={showArchived ? desktopCopy("隐藏归档", "Hide archived") : desktopCopy("已归档", "Archived")}
              active={showArchived}
              onClick={() => setShowArchived(!showArchived)}
            ><Archive /></IconButton>
          )}
          <RefreshButton loading={loading} onClick={() => void refresh()} />
          {bot && (
            <IconButton
              size="sm"
              className="ml-1.5"
              label={desktopCopy("新建旁聊", "New side chat")}
              disabled={Boolean(busyId)}
              onClick={() => {
                setBusyId("__new__")
                void startNewMuseSession(bot.id).finally(() => {
                  if (!mounted.current) return
                  setBusyId(undefined)
                  void refresh()
                })
              }}
            ><Plus /></IconButton>
          )}
        </>
      }
    >
      {error && <p className="shrink-0 px-2 py-1 text-[12px] text-status-error">{desktopNotice(error)}</p>}
      <Collapse open={showSearch}>
        <div className="flex gap-1.5 p-2">
          <TextInput
            ref={searchInput}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value)
              if (!e.target.value.trim()) setSearchHits(null)
            }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={(e) => {
              if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === "Enter") void runChatSearch()
              if (e.key === "Escape") {
                e.preventDefault()
                setShowSearch(false)
                searchButton.current?.focus({ preventScroll: true })
              }
            }}
            placeholder={desktopCopy("搜索聊天内容…", "Search for chat content…")}
            aria-label={desktopCopy("搜索聊天内容", "Search for chat content")}
            className="h-7 min-w-0 flex-1 text-[12px]"
          />
          <Button size="sm" variant="secondary" disabled={searching} onClick={() => void runChatSearch()}>{desktopCopy("搜索", "Search")}</Button>
        </div>
      </Collapse>
      <Collapse open={showSearch && Boolean(searchHits)} constrainHeight={effectiveCardHeight !== null}>
        {searchHits && (
          <div className="mx-2 mb-2 flex max-h-40 min-h-0 flex-col rounded-lg border border-line bg-surface p-2 text-[12px]">
            <div className="mb-1 flex shrink-0 items-center justify-between">
              <span className="font-medium text-ink-secondary">{desktopCopy("搜索结果 (", "Search results (")}{searchHits.length})</span>
              <button
                type="button"
                onClick={() => setSearchHits(null)}
                className="text-[11px] text-ink-muted hover:text-ink"
              >{desktopCopy("关闭", "Close")}</button>
            </div>
            {searchHits.length === 0 ? (
              <p className="text-ink-muted">{desktopCopy("无匹配聊天记录", "No matching chat messages")}</p>
            ) : (
              <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain">
                {searchHits.map((h) => (
                  <li key={h.id} className="flex shrink-0 items-center justify-between gap-2 rounded bg-hover px-2 py-1">
                    <span className="min-w-0 truncate text-ink">{h.text}</span>
                    {h.sessionId && bot && (
                      <Button
                        size="sm"
                        onClick={() => h.sessionId && openSession(h.sessionId)}
                      >{desktopCopy("打开", "Open")}</Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Collapse>
      {visible.length === 0 ? (
        <div className="shrink-0 px-3 py-2">
          <EmptyLine>{loading ? desktopCopy("加载会话…", "Loading sessions…") : desktopCopy("暂无会话", "No sessions yet")}</EmptyLine>
        </div>
      ) : (
        <ul className={`min-h-0 animate-fade-in overflow-y-auto overscroll-contain p-1 ${effectiveCardHeight !== null ? 'flex-1' : 'flex-initial'} ${listMinHeightClassName ?? ''}`}>
          {visible.map((item) => (
            <SessionRow
              key={item.id}
              item={item}
              active={bot?.activeSessionId === item.id}
              busy={busyId === item.id}
              onOpen={bot ? () => openSession(item.id) : undefined}
              onMutate={mutate}
              dateFormat={dateFormat}
            />
          ))}
        </ul>
      )}
    </Section>
  )
}
