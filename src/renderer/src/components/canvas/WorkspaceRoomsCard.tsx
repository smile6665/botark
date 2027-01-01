import { useMemo, type ReactNode } from 'react'
import { Archive, UsersRound } from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { IconButton } from '@/components/ui/IconButton'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/cn'
import { formatShortTime } from '@/components/sidebar/BotListItem'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import { useBotStore } from '@/store/botStore'
import { lastMessage } from '@/lib/selectors'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { roomDisplayTitle } from '@/rooms/roomTitle'
import { useRooms } from '@/rooms/roomStore'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { isHumanRoomMessage, roomMediaPreview, stripFinalPrefix, type CollabRoom } from '@/rooms/model'
import type { PeerRoomView } from '@shared/peerSync'
import type { Bot } from '@/types'
import { openCanvasSource } from './canvasNavigation'

interface RoomCardBase {
  key: string
  title: string
  preview?: string
  working?: boolean
  timeLabel?: string
  unread?: number
  chips: string[]
  archived?: boolean
  avatar: ReactNode
  onOpen: () => void
}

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

function openPeerRoom(roomId: string, lastAt?: number) {
  useBotStore.setState({
    selectedBotId: null,
    settingsOpen: false,
    canvasOpen: false,
    liveRunsOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  usePeerSelection.getState().selectRoom(roomId)
  usePeerRoomPrefs.getState().markRead(roomId, lastAt ?? Date.now())
}

function RoomCard({ card }: { card: RoomCardBase }) {
  return (
    <button
      type="button"
      data-workspace-room={card.key}
      onClick={card.onOpen}
      className={cn(
        'press group flex min-w-0 items-start gap-2.5 rounded-2xl border border-line bg-surface p-3.5 text-left shadow-soft transition-colors hover:border-line-strong hover:bg-hover/30',
        card.archived && 'opacity-75'
      )}
    >
      <div className="shrink-0 pt-0.5">{card.avatar}</div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-[14px] leading-5 font-medium text-ink">{card.title}</p>
          {card.timeLabel && (
            <span className="shrink-0 text-[11px] leading-4 text-ink-faint tabular-nums">{card.timeLabel}</span>
          )}
        </div>
        <p
          className={cn(
            'mt-0.5 truncate text-[12.5px] leading-[17px]',
            card.working ? 'shimmer-text font-medium text-ink-secondary' : 'text-ink-secondary'
          )}
        >
          {card.preview || desktopCopy('打开群组', 'Open group')}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {card.chips.map((chip) => (
            <span
              key={chip}
              className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
            >
              {chip}
            </span>
          ))}
          {card.unread ? (
            <span className="ml-auto grid h-[18px] min-w-[18px] place-items-center rounded-full bg-accent-600 px-1.5 text-[11px] font-medium text-white tabular-nums">
              {card.unread > 99 ? '99+' : card.unread}
            </span>
          ) : null}
        </div>
      </div>
    </button>
  )
}

function groupBotChip(bot: Bot): string[] {
  if (bot.isGroup) return [desktopCopy('平台群聊', 'Platform group')]
  return [desktopCopy('群聊', 'Group chat')]
}

/**
 * Workbench overview card for group rooms/chats: local collaboration rooms,
 * PeerSync human rooms, and platform group chats all share the same Grok Bot
 * card treatment as Needs you / Working now.
 */
export function WorkspaceRoomsCard() {
  useDesktopLocale()
  const t = useT()
  const bots = useBotStore((s) => s.bots)
  const messages = useBotStore((s) => s.messages)
  const localRooms = useRooms((s) => s.rooms)
  const speakers = useRooms((s) => s.speakers)
  const peerState = usePeerSyncState()
  const peerRooms = peerState?.rooms ?? []
  const transcripts = peerState?.roomTranscripts ?? {}
  const peerAppearance = usePeerRoomPrefs((s) => s.appearance)
  const peerLastRead = usePeerRoomPrefs((s) => s.lastRead)
  const selectBot = useBotStore((s) => s.selectBot)

  const cards = useMemo<RoomCardBase[]>(() => {
    const out: RoomCardBase[] = []

    for (const room of localRooms as CollabRoom[]) {
      const speaker = speakers[room.id]
      const last = room.messages.at(-1)
      const lastText = last ? stripFinalPrefix(last.text).replace(/\s+/g, ' ').trim() : ''
      const body =
        lastText ||
        (last?.references?.length ? `📎 ${last.references[0]!.label}` : '') ||
        (last?.media?.length ? roomMediaPreview(last.media) : '')
      const preview = speaker
        ? `@${speaker}…`
        : last && body
          ? (isHumanRoomMessage(last) ? t('You: {text}', { text: body }) : body)
          : desktopCopy('{0} 位成员', '{0} Members', [room.members.length])
      const chips = [desktopCopy('{0} 位成员', '{0} Members', [room.members.length])]
      const decisions = room.memory?.decisions?.length ?? 0
      if (decisions > 0) {
        chips.push(desktopCopy('{0} 项决策', '{0} decisions', [decisions]))
      }
      if (room.finalId) chips.push(t('Finalized'))
      out.push({
        key: `local:${room.id}`,
        title: roomDisplayTitle(room),
        preview,
        working: Boolean(speaker),
        timeLabel: !speaker && last?.createdAt ? formatShortTime(last.createdAt) : undefined,
        unread: room.unread,
        chips,
        avatar: (
          <RoomAvatarCluster
            members={room.members}
            speakingName={speaker}
            size="md"
            ringClassName="ring-surface"
            seed={room.id}
            avatar={room.avatar}
            avatarShape={room.avatarShape}
            avatarColor={room.avatarColor}
          />
        ),
        onOpen: () => openCanvasSource({ roomId: room.id })
      })
    }

    for (const room of peerRooms as PeerRoomView[]) {
      const transcript = transcripts[room.roomId] ?? []
      const last = transcript.at(-1)
      const lastRead = peerLastRead[room.roomId] ?? 0
      const unread = transcript.filter((message) => message.direction === 'in' && message.at > lastRead).length
      const preview = last
        ? (last.direction === 'out' ? t('You: {text}', { text: last.body }) : last.body)
        : desktopCopy('{0} 位成员', '{0} Members', [room.members.length])
      const chips = [desktopCopy('{0} 位成员', '{0} Members', [room.members.length])]
      if (room.conflict) chips.push(t('Roster conflict'))
      if (room.muted) chips.push(t('Muted'))
      if (room.archived) chips.push(t('Archived'))
      const pseudoMembers = room.members.map((member) => ({
        botId: `peer:${member.peerId}`,
        accountId: '',
        platform: 'hermes' as const,
        name: member.label || member.peerId.slice(0, 8),
        cursor: 0
      }))
      out.push({
        key: `peer:${room.roomId}`,
        title: room.title,
        preview,
        timeLabel: last?.at ? formatShortTime(last.at) : undefined,
        unread,
        chips,
        archived: room.archived || room.left,
        avatar: (
          <RoomAvatarCluster
            members={pseudoMembers}
            size="md"
            ringClassName="ring-surface"
            seed={`peer-room:${room.roomId}`}
            avatar={peerAppearance[room.roomId]?.avatar}
            avatarShape={peerAppearance[room.roomId]?.avatarShape}
            avatarColor={peerAppearance[room.roomId]?.avatarColor}
          />
        ),
        onOpen: () => openPeerRoom(room.roomId, last?.at)
      })
    }

    for (const bot of bots.filter(isGroupChatBot)) {
      const last = lastMessage(messages[bot.id])
      const chips = groupBotChip(bot)
      out.push({
        key: `bot:${bot.id}`,
        title: bot.name,
        preview: last?.text.replace(/\s+/g, ' ').trim() || desktopCopy('打开群聊', 'Open group chat'),
        timeLabel: last?.createdAt ? formatShortTime(last.createdAt) : undefined,
        unread: bot.unread,
        chips,
        avatar: (
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            size="md"
            ringClassName="ring-surface"
          />
        ),
        onOpen: () => selectBot(bot.id)
      })
    }

    return out
  }, [bots, localRooms, messages, peerAppearance, peerLastRead, peerRooms, selectBot, speakers, t, transcripts])

  const activeCount = cards.filter((card) => !card.archived).length

  return (
    <section aria-label={t('Group rooms')} data-testid="workspace-rooms">
      <div className="flex flex-wrap items-center gap-2 px-0.5">
        <UsersRound className="size-4 text-ink-secondary" aria-hidden />
        <h3 className="text-[13.5px] font-semibold text-ink">{t('Group rooms')}</h3>
        <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
          {activeCount}
        </span>
        <div className="ml-auto flex items-center gap-0.5">
          <IconButton label={t('New group chat')} onClick={openNewGroupChat}>
            <ArkRelayOrbSvg />
          </IconButton>
          <IconButton label={t('New room')} onClick={openNewPeerRoom}>
            <UsersRound />
          </IconButton>
        </div>
      </div>
      {cards.length === 0 ? (
        <div className="mt-2.5 flex items-center gap-3 rounded-2xl border border-dashed border-line bg-surface/60 px-3.5 py-5 text-ink-muted">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-sunken">
            <Archive className="size-4" aria-hidden />
          </span>
          <p className="text-[12.5px] leading-5">
            {desktopCopy(
              '还没有群组房间。和 Bot 组建群聊，或新建一个跨桌面群组房间。',
              'No group rooms yet. Start a group chat with your bots or create a room across desktops.'
            )}
          </p>
        </div>
      ) : (
        <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {cards.map((card) => (
            <RoomCard key={card.key} card={card} />
          ))}
        </div>
      )}
    </section>
  )
}
