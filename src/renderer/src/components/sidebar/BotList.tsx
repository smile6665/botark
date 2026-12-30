import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useMemo, useRef, useState, type DragEvent } from 'react'
import { ChevronRight, MoreHorizontal, Pencil, Plus, Trash2, UsersRound } from 'lucide-react'
import { ArkProjectStackSvg, ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { Collapse } from '@/components/ui/Collapse'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import { useOverlayLock } from '@/lib/overlay'
import { moveBetweenBotRows } from '@/lib/rowNavigation'
import { getBotStatus, lastMessage } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { applyDropOutOfRoom, BOT_DRAG_MIME, isRoomMemberDrag, showRoomDndNotice } from '@/rooms/roomDnd'
import { PeerRoomSidebarItem } from '@/rooms/PeerRoomSidebarItem'
import { RoomSidebarItem } from '@/rooms/RoomSidebarList'
import { useRooms } from '@/rooms/roomStore'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import type { Bot, BotGroup } from '@/types'
import { BotListItem } from './BotListItem'
import { ConfigureSectionsDialog } from './ConfigureSectionsDialog'
import { t } from '@/lib/i18n'

/** Private drag type for reordering sidebar sections (ignored by room/bot DnD). */
const GROUP_DRAG_MIME = 'application/x-botark-group'

function SectionHeader({
  group,
  botCount,
  collapsed,
  onToggle,
  onGroupDragStart,
  onGroupDragEnd
}: {
  group: BotGroup
  botCount: number
  collapsed: boolean
  onToggle: () => void
  onGroupDragStart: (event: DragEvent<HTMLButtonElement>) => void
  onGroupDragEnd: () => void
}) {
  const renameGroup = useBotStore((s) => s.renameGroup)
  const removeGroup = useBotStore((s) => s.removeGroup)
  const groups = useBotStore((s) => s.groups)
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // Hold the overlay lock across the menu → inline rename handoff so the native
  // web view doesn't re-attach (and steal focus from the input) mid-rename.
  useOverlayLock(menuOpen || renaming)
  const only = groups.length <= 1
  const listId = `group-${group.id}`

  const handleRenameDone = () => {
    setRenaming(false)
    requestAnimationFrame(() => toggleRef.current?.focus())
  }

  return (
    <div
      data-section-header
      className="group/section relative flex h-7 items-center gap-0.5"
    >
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-center px-1.5">
          <InlineEdit
            value={group.name}
            label={t('Section name')}
            maxLength={40}
            className="h-7 w-full text-[12px] font-medium"
            onCommit={(name) => renameGroup(group.id, name)}
            onDone={handleRenameDone}
          />
        </div>
      ) : (
        <button
          ref={toggleRef}
          type="button"
          title={t('Drag to reorder')}
          draggable={!menuOpen}
          onDragStart={onGroupDragStart}
          onDragEnd={onGroupDragEnd}
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-controls={listId}
          className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <span id={`${listId}-label`} className="truncate text-[12px] font-medium tracking-tight">
            {group.name === 'Workspace' ? t('Workspace') : group.name || t('Unallocated')}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
            {collapsed && botCount > 0 && (
              <span className="text-[11px] tabular-nums opacity-70">{botCount}</span>
            )}
            <ChevronRight
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 transition-[rotate,opacity] duration-200 ease-flow',
                !collapsed ? 'rotate-90 opacity-0 group-hover/section:opacity-80' : 'opacity-70'
              )}
            />
          </span>
        </button>
      )}

      {!renaming && (
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            aria-label={`Section actions for ${group.name}`}
            className={cn(
              'press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted',
              'opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
              'hover:bg-hover hover:text-ink data-[state=open]:bg-hover'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </MenuTrigger>
          <MenuContent align="start" side="bottom" className="min-w-44">
            <MenuItem
              onSelect={() => {
                setMenuOpen(false)
                setRenaming(true)
              }}
            >
              <Pencil aria-hidden /> {t('Rename')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              danger
              disabled={only}
              onSelect={() => {
                if (!only) removeGroup(group.id)
              }}
            >
              <Trash2 aria-hidden /> {only ? t('Keep one section') : t('Delete section')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  )
}

const BotRow = memo(function BotRow({ bot, layout }: { bot: Bot; layout: 'collapsed' | 'pinned' | 'expanded' }) {
  const status = useBotStore((s) => getBotStatus(bot, s.accounts))
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const last = useBotStore((s) => layout === 'expanded' && !typing && !activity?.busy
    ? lastMessage(s.messages[bot.id]) : undefined)
  const selected = useBotStore((s) => s.selectedBotId === bot.id && !s.settingsOpen && !s.canvasOpen && !s.liveRunsOpen)
  const selectBot = useBotStore((s) => s.selectBot)
  return (
    <BotListItem bot={bot} layout={layout} status={status} last={last} typing={typing}
      activity={activity} selected={selected} onSelect={selectBot} />
  )
})

function openNewGroupChat() {
  const state = useBotStore.getState()
  if (state.settingsOpen) state.setSettingsOpen(false)
  state.selectBot(NEW_ROOM_ID)
}

function openNewPeerRoom() {
  useBotStore.setState({
    selectedBotId: null,
    infoPanelOpen: false,
    settingsOpen: false,
    canvasOpen: false,
    liveRunsOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  usePeerSelection.getState().setCreatingRoom(true)
}

export function BotList() {
  useDesktopLocale()
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const collapsed = useBotStore((s) => s.collapsedGroups)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const toggleGroup = useBotStore((s) => s.toggleGroup)
  const addGroup = useBotStore((s) => s.addGroup)
  const reorderBot = useBotStore((s) => s.reorderBot)
  const reorderGroup = useBotStore((s) => s.reorderGroup)
  const localRooms = useRooms((s) => s.rooms)
  const peerState = usePeerSyncState()
  const peerRooms = peerState?.rooms ?? []
  const peerPinned = usePeerRoomPrefs((s) => s.pinned)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<string | null>(null)
  const [groupDragId, setGroupDragId] = useState<string | null>(null)
  const [groupDrop, setGroupDrop] = useState<{ beforeId: string | null } | null>(null)
  const [memberOver, setMemberOver] = useState(false)
  const pinnedBots = useMemo(() => bots.filter((b) => b.pinned), [bots])
  const pinnedRooms = useMemo(() => localRooms.filter((room) => room.pinned === true), [localRooms])
  const visiblePeerRooms = useMemo(() => peerRooms.filter((room) => !room.archived), [peerRooms])
  const archivedPeerRooms = useMemo(() => peerRooms.filter((room) => room.archived), [peerRooms])
  const pinnedPeerRooms = useMemo(
    () => peerRooms.filter((room) => peerPinned[room.roomId] === true),
    [peerRooms, peerPinned]
  )
  const [configureOpen, setConfigureOpen] = useState(false)

  // `beforeId === null` means "drop at the end". Ignore no-op slots and
  // unknown ids so the indicator never shows where nothing would move.
  const setGroupDropTarget = (beforeId: string | null) => {
    if (!groupDragId) return
    const from = groups.findIndex((g) => g.id === groupDragId)
    if (from < 0) return
    if (beforeId !== null) {
      if (beforeId === groupDragId || !groups.some((g) => g.id === beforeId)) return
    }
    const nextId = groups[from + 1]?.id ?? null
    if (beforeId === groupDragId || beforeId === nextId) {
      setGroupDrop((prev) => (prev === null ? prev : null))
      return
    }
    setGroupDrop((prev) => (prev?.beforeId === beforeId ? prev : { beforeId }))
  }

  const finishGroupDrag = () => {
    if (groupDragId && groupDrop) reorderGroup(groupDragId, groupDrop.beforeId)
    setGroupDragId(null)
    setGroupDrop(null)
  }

  // Always-on Grok-like section chrome. Group chats and group rooms live in the
  // first "Workspace" section with regular bots instead of separate bottom sections.
  const sections = useMemo(
    () =>
      groups.map((group, index) => ({
        group,
        bots: bots.filter((b) => b.groupId === group.id && !b.pinned),
        localRooms: index === 0 ? localRooms.filter((room) => room.pinned !== true) : [],
        peerRooms: index === 0
          ? visiblePeerRooms.filter((room) => peerPinned[room.roomId] !== true)
          : [],
        archivedPeerRooms: index === 0
          ? archivedPeerRooms.filter((room) => peerPinned[room.roomId] !== true)
          : []
      })),
    [bots, groups, localRooms, visiblePeerRooms, archivedPeerRooms, peerPinned]
  )
  const pinnedCount = pinnedBots.length + pinnedRooms.length + pinnedPeerRooms.length

  // Compact Rail Mode (Grok Bot `isCollapsed`)
  if (sidebarCollapsed) {
    const hasUnpinned = sections.some(
      (s) => s.bots.length + s.localRooms.length + s.peerRooms.length + s.archivedPeerRooms.length > 0
    )
    return (
      <div className="flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto" onKeyDown={moveBetweenBotRows}>
        <div className="flex flex-col items-center gap-1.5 py-1">
          {pinnedBots.map((bot) => (
            <BotRow key={bot.id} bot={bot} layout="collapsed" />
          ))}
          {pinnedRooms.map((room) => (
            <RoomSidebarItem key={`room:${room.id}`} room={room} layout="collapsed" />
          ))}
          {pinnedPeerRooms.map((room) => (
            <PeerRoomSidebarItem
              key={`peer:${room.roomId}`}
              room={room}
              transcript={peerState?.roomTranscripts[room.roomId]}
              layout="collapsed"
            />
          ))}
          {pinnedCount > 0 && hasUnpinned && (
            <div className="my-1 h-px w-6 rounded-full bg-ink/10" aria-hidden />
          )}
          {sections
            .filter((s) => !collapsed[s.group.id])
            .map((s, idx) => {
              const total = s.bots.length + s.localRooms.length + s.peerRooms.length + s.archivedPeerRooms.length
              if (total === 0) return null
              return (
                <div key={s.group.id} className="flex flex-col items-center gap-1">
                  {idx > 0 && total > 0 && (
                    <div className="my-0.5 h-px w-5 rounded-full bg-ink/10" aria-hidden />
                  )}
                  {s.bots.map((bot) => (
                    <BotRow key={bot.id} bot={bot} layout="collapsed" />
                  ))}
                  {s.localRooms.map((room) => (
                    <RoomSidebarItem key={`room:${room.id}`} room={room} layout="collapsed" />
                  ))}
                  {s.peerRooms.map((room) => (
                    <PeerRoomSidebarItem
                      key={`peer:${room.roomId}`}
                      room={room}
                      transcript={peerState?.roomTranscripts[room.roomId]}
                      layout="collapsed"
                    />
                  ))}
                  {s.archivedPeerRooms.map((room) => (
                    <PeerRoomSidebarItem
                      key={`peer-archived:${room.roomId}`}
                      room={room}
                      transcript={peerState?.roomTranscripts[room.roomId]}
                      layout="collapsed"
                    />
                  ))}
                </div>
              )
            })}
          <div className="mt-1 flex flex-col items-center gap-1 border-t border-ink/[0.06] pt-1.5">
            <button
              type="button"
              title={t('New group chat')}
              aria-label={t('New group chat')}
              onClick={openNewGroupChat}
              className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <ArkRelayOrbSvg className="size-3.5" />
            </button>
            <button
              type="button"
              title={t('New room')}
              aria-label={t('New room')}
              onClick={openNewPeerRoom}
              className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <UsersRound className="size-4" />
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'relative flex min-h-24 flex-1 flex-col rounded-xl transition-colors',
        memberOver && 'bg-status-error/[0.06] ring-1 ring-status-error/40'
      )}
      onDragOver={(e) => {
        if (!isRoomMemberDrag(e.dataTransfer.types)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (!memberOver) setMemberOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMemberOver(false)
      }}
      onDrop={(e) => {
        if (!isRoomMemberDrag(e.dataTransfer.types)) return
        e.preventDefault()
        setMemberOver(false)
        showRoomDndNotice(applyDropOutOfRoom(e.dataTransfer))
      }}
    >
      {memberOver && (
        <div className="pointer-events-none absolute inset-x-2 top-1 z-10 rounded-lg bg-status-error/90 px-2 py-1 text-center text-[11.5px] font-medium text-white shadow">{desktopCopy("松开即可将该 Bot 移出群聊", "Drop here to remove this bot from the group chat")}</div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto" onKeyDown={moveBetweenBotRows}>
        <div className="flex min-h-full flex-col gap-2.5 px-0 pt-1.5">
          {/* Grok Bot Pinned Tiles Grid (`sand-pinned-grid`) */}
          {pinnedCount > 0 && (
            <section aria-label={t('Pinned')} className="px-0.5 pb-1">
              <div
                className={cn(
                  'grid gap-1.5',
                  pinnedCount <= 2 ? 'grid-cols-2' : 'grid-cols-3'
                )}
              >
                {pinnedBots.map((bot) => (
                  <div
                    key={bot.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'copy'
                      e.dataTransfer.setData('text/plain', bot.id)
                      e.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
                    }}
                  >
                    <BotRow bot={bot} layout="pinned" />
                  </div>
                ))}
                {pinnedRooms.map((room) => (
                  <RoomSidebarItem key={`room:${room.id}`} room={room} layout="pinned" />
                ))}
                {pinnedPeerRooms.map((room) => (
                  <PeerRoomSidebarItem
                    key={`peer:${room.roomId}`}
                    room={room}
                    transcript={peerState?.roomTranscripts[room.roomId]}
                    layout="pinned"
                  />
                ))}
              </div>
            </section>
          )}

          {sections.map(({ group, bots: groupBots, localRooms: groupRooms, peerRooms: groupPeerRooms, archivedPeerRooms: groupArchivedPeerRooms }) => {
            const isCollapsed = collapsed[group.id] === true
            const listId = `group-${group.id}`
            const isGroupDragging = groupDragId === group.id
            const showTopDrop = groupDragId !== null && !isGroupDragging && groupDrop?.beforeId === group.id
            const itemCount = groupBots.length + groupRooms.length + groupPeerRooms.length + groupArchivedPeerRooms.length
            return (
              <section
                key={group.id}
                aria-labelledby={`${listId}-label`}
                className={cn(
                  'relative',
                  isGroupDragging && 'opacity-40',
                  showTopDrop &&
                    'before:absolute before:inset-x-2 before:-top-[5px] before:z-10 before:h-0.5 before:rounded-full before:bg-accent-500'
                )}
                onDragOver={(e) => {
                  if (groupDragId) {
                    if (isGroupDragging) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    const rect = e.currentTarget.getBoundingClientRect()
                    const after = e.clientY > rect.top + rect.height / 2
                    const target = groups.findIndex((g) => g.id === group.id)
                    const nextId = groups[target + 1]?.id ?? null
                    setGroupDropTarget(after ? nextId : group.id)
                    return
                  }
                  if (dragId) e.preventDefault()
                }}
                onDrop={(e) => {
                  if (groupDragId) {
                    e.preventDefault()
                    finishGroupDrag()
                    return
                  }
                  if (!dragId || e.defaultPrevented) return
                  e.preventDefault()
                  reorderBot(dragId, group.id, null)
                  setDragId(null)
                  setDropAt(null)
                }}
              >
                <SectionHeader
                  group={group}
                  botCount={itemCount}
                  collapsed={isCollapsed}
                  onToggle={() => toggleGroup(group.id)}
                  onGroupDragStart={(e) => {
                    setGroupDragId(group.id)
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData(GROUP_DRAG_MIME, group.id)
                  }}
                  onGroupDragEnd={() => {
                    setGroupDragId(null)
                    setGroupDrop(null)
                  }}
                />
                <Collapse open={!isCollapsed && itemCount > 0}>
                  <ul id={listId} className="mt-0.5 flex flex-col gap-0.5">
                    {groupBots.map((bot) => (
                      <li
                        key={bot.id}
                        draggable
                        onDragStart={(e) => {
                          setDragId(bot.id)
                          e.dataTransfer.effectAllowed = 'copyMove'
                          e.dataTransfer.setData('text/plain', bot.id)
                          e.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
                        }}
                        onDragEnd={() => {
                          setDragId(null)
                          setDropAt(null)
                        }}
                        onDragOver={(e) => {
                          if (!dragId) return
                          e.preventDefault()
                          setDropAt(bot.id)
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (dragId) reorderBot(dragId, group.id, bot.id)
                          setDragId(null)
                          setDropAt(null)
                        }}
                        className={cn(
                          'relative',
                          dragId === bot.id && 'opacity-40',
                          dropAt === bot.id &&
                            dragId !== bot.id &&
                            'before:absolute before:inset-x-2 before:-top-px before:h-0.5 before:rounded-full before:bg-accent-500'
                        )}
                      >
                        <BotRow bot={bot} layout="expanded" />
                      </li>
                    ))}
                    {groupRooms.map((room) => (
                      <li key={`room:${room.id}`}>
                        <RoomSidebarItem room={room} layout="expanded" />
                      </li>
                    ))}
                    {groupPeerRooms.map((room) => (
                      <li key={`peer:${room.roomId}`}>
                        <PeerRoomSidebarItem
                          room={room}
                          transcript={peerState?.roomTranscripts[room.roomId]}
                          layout="expanded"
                        />
                      </li>
                    ))}
                    {groupArchivedPeerRooms.length > 0 && (
                      <>
                        <li
                          aria-hidden
                          className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium tracking-wide text-ink-muted uppercase"
                        >
                          {t('Archived')}
                        </li>
                        {groupArchivedPeerRooms.map((room) => (
                          <li key={`peer-archived:${room.roomId}`}>
                            <PeerRoomSidebarItem
                              room={room}
                              transcript={peerState?.roomTranscripts[room.roomId]}
                              layout="expanded"
                            />
                          </li>
                        ))}
                      </>
                    )}
                  </ul>
                </Collapse>
              </section>
            )
          })}

          {/* Trailing drop zone: move a section to the end of the list. */}
          <div
            className="relative min-h-3 flex-1"
            onDragOver={(e) => {
              if (!groupDragId) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setGroupDropTarget(null)
            }}
            onDrop={(e) => {
              if (!groupDragId) return
              e.preventDefault()
              finishGroupDrag()
            }}
          >
            {groupDragId && groupDrop?.beforeId === null && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-2 -top-[5px] h-0.5 rounded-full bg-accent-500"
              />
            )}
          </div>
        </div>
      </div>

      <div className="mt-auto flex shrink-0 items-center justify-between gap-1 border-t border-ink/[0.05] px-1 pt-1.5 pb-0.5">
        <div className="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => addGroup()}
            className="press inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <Plus className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('New section')}</span>
          </button>
          <button
            type="button"
            onClick={openNewGroupChat}
            title={t('New group chat')}
            aria-label={t('New group chat')}
            className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <ArkRelayOrbSvg className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={openNewPeerRoom}
            title={t('New room')}
            aria-label={t('New room')}
            className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <UsersRound className="size-3.5" />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setConfigureOpen(true)}
          title={t('Configure sections')}
          aria-label={t('Configure sections')}
          className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <ArkProjectStackSvg className="size-3.5" />
        </button>
      </div>

      <ConfigureSectionsDialog open={configureOpen} onOpenChange={setConfigureOpen} />
    </div>
  )
}
