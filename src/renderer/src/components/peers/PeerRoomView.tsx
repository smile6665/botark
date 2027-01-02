import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Archive, ArchiveRestore, ArrowUp, ChevronRight, Volume2, VolumeX } from 'lucide-react'
import type { PeerRoomMessageView, PeerRoomView as PeerRoom } from '@shared/peerSync'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { JumpToLatest, ReadUpToHere } from '@/components/chat/JumpToLatest'
import { MessageTime } from '@/components/chat/MessageTime'
import { TranscriptExportMenu } from '@/components/chat/TranscriptExportMenu'
import { usePromptSlashMenu } from '@/components/chat/PromptSlashMenu'
import { firstUnreadId, useTranscriptFollow } from '@/components/chat/useTranscriptFollow'
import { ArkDrawerToggleSvg, ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { buildPeerRoomTranscript } from '@/lib/conversationExport'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useLocale, useT } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { resizeComposerTextarea } from '@/lib/composerAutosize'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerSelection } from '@/services/peerSelection'
import { peerConversation, usePeerMessageFocus } from './peerFocus'
import { usePeerRoomPrefs } from './peerRoomPrefs'
import { markPeerRoomReadIfViewing } from './peerRoomRead'
import { useBotStore } from '@/store/botStore'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { PeerShareProjectFiles } from '@/projects/PeerShareProjectFiles'

/** Human PeerSync room. Remote text stays in this view and never enters a collaboration room. */
export function PeerRoomView({ roomId }: { roomId?: string }) {
  const tr = useT()
  useDesktopLocale()
  const state = usePeerSyncState()
  const selectRoom = usePeerSelection((s) => s.selectRoom)
  const room = roomId ? state?.rooms.find((item) => item.roomId === roomId) : undefined
  if (!roomId) return <CreateRoom onCreated={selectRoom} />
  if (!room) {
    return <div className="grid h-full place-items-center text-[13px] text-ink-muted">{tr('This room is no longer available')}</div>
  }
  return <RoomConversation key={room.roomId} room={room} />
}

function CreateRoom({ onCreated }: { onCreated: (roomId: string) => void }) {
  const tr = useT()
  const [title, setTitle] = useState('')
  const [error, setError] = useState<string>()
  const sync = getBridge()?.peerSync
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader>
        <span />
      </PaneHeader>
      <div className="flex min-h-0 flex-1 overflow-y-auto px-6 pb-8">
        <form
          className="m-auto flex w-full max-w-[560px] animate-veil-in flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!sync || title.trim() === '') return
            void sync.createRoom(title.trim()).then((created) => {
              onCreated(created.roomId)
            }).catch((err: unknown) => {
              setError(err instanceof Error ? err.message : String(err))
            })
          }}
        >
          <div className="flex flex-col items-center gap-3 pt-1 text-center">
            <span className="grid size-12 place-items-center rounded-2xl bg-hover text-ink-muted">
              <ArkRelayOrbSvg className="size-6" />
            </span>
            <div>
              <h1 className="text-[18px] leading-6 font-semibold tracking-tight text-ink">{tr('New room')}</h1>
              <p className="mt-1 text-[13px] text-ink-muted">{tr('Human messages only')}</p>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <label className="px-0.5 text-[12px] text-ink-muted" htmlFor="peer-room-title">
              {tr('Room title')}
            </label>
            <input
              id="peer-room-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={tr('Room title')}
              maxLength={80}
              autoFocus
              className="h-10 rounded-xl border border-line bg-surface px-3.5 text-[14px] text-ink shadow-soft outline-none placeholder:text-ink-muted focus:border-accent-300 focus:ring-3 focus:ring-accent-100"
            />
          </div>
          <div className="flex justify-center pt-1">
            <Button type="submit" variant="primary" size="lg" disabled={!sync || title.trim() === ''} className="min-w-44">
              {tr('Create room')}
            </Button>
          </div>
          {error && <p role="alert" className="text-center text-[12.5px] text-status-error">{error}</p>}
        </form>
      </div>
    </div>
  )
}

const NO_MESSAGES: readonly PeerRoomMessageView[] = []

const PeerRoomRow = memo(function PeerRoomRow({ id, body, at, mine, authorLabel, initial, showMarker }: {
  id: string
  body: string
  at: number
  mine: boolean
  authorLabel: string
  initial: string
  showMarker: boolean
}) {
  return (
    <Fragment>
      {showMarker && <ReadUpToHere />}
      <div
        data-peer-message-id={id}
        tabIndex={-1}
        className={cn(
          'flex w-full animate-veil-in',
          mine ? 'flex-col items-end gap-1' : 'items-start gap-3'
        )}
      >
        {mine ? (
          <>
            <div className="max-w-[76%] rounded-[20px] bg-bubble-user px-4 py-2.5 text-[14px] leading-[22px] whitespace-pre-wrap break-words text-main">
              {body}
            </div>
            <MessageTime at={at} />
          </>
        ) : (
          <>
            <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-hover text-[11px] font-semibold text-ink-secondary uppercase ring-1 ring-line">
              {initial}
            </span>
            <div className="min-w-0 max-w-[76%]">
              <div className="mb-1 flex items-baseline gap-2">
                <p className="min-w-0 truncate text-[12.5px] font-semibold tracking-tight text-ink">
                  {authorLabel}
                </p>
                <MessageTime at={at} />
              </div>
              <div className="rounded-2xl bg-bubble px-4 py-3 text-[14px] leading-[22px] whitespace-pre-wrap break-words text-ink">
                {body}
              </div>
            </div>
          </>
        )}
      </div>
    </Fragment>
  )
})

function RoomConversation({ room }: { room: PeerRoom }) {
  const tr = useT()
  useDesktopLocale()
  const locale = useLocale()
  const state = usePeerSyncState()
  const messages = state?.roomTranscripts[room.roomId] ?? NO_MESSAGES
  const [body, setBody] = useState('')
  const [error, setError] = useState<string>()
  const last = messages.at(-1)
  const followItems = useMemo(
    () => messages.map((message) => ({ id: message.id, counts: message.direction === 'in' || message.botName !== undefined })),
    [messages]
  )
  const list = useTranscriptFollow<HTMLDivElement>({
    items: followItems,
    // A reply from one of the owner's bots was not just typed, so it must not pull the view down.
    lastIsMine: last?.direction === 'out' && last.botName === undefined,
    // Read once, before this visit marks the messages as read.
    initialMarker: () => firstUnreadId(messages, usePeerRoomPrefs.getState().lastRead[room.roomId])
  })
  usePeerMessageFocus(peerConversation.room(room.roomId), list.ref, list.following)
  const sync = getBridge()?.peerSync
  const infoOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const appearance = usePeerRoomPrefs((s) => s.appearance[room.roomId])
  const open = !room.left && !room.adminRevoked && !room.conflict
  const names = useMemo(
    () => new Map(room.members.map((member) => [member.peerId, member.label || member.peerId.slice(0, 8)])),
    [room.members]
  )
  const lastAt = messages.at(-1)?.at
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const MAX_COMPOSER_HEIGHT = 200

  const resize = useCallback(() => {
    resizeComposerTextarea(textareaRef.current, MAX_COMPOSER_HEIGHT)
  }, [])

  useLayoutEffect(() => {
    resize()
  }, [body, resize])

  // Same "/" prompt-template menu as chats and collaboration rooms; the room id scopes the draft.
  const prompts = usePromptSlashMenu(textareaRef, body, setBody, resize, room.title || room.roomId, !open, room.roomId)

  useEffect(() => {
    const markVisible = () => markPeerRoomReadIfViewing(room.roomId, lastAt ?? Date.now())
    markVisible()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', markVisible)
    if (typeof window !== 'undefined') window.addEventListener('focus', markVisible)
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', markVisible)
      if (typeof window !== 'undefined') window.removeEventListener('focus', markVisible)
    }
  }, [room.roomId, messages.length, lastAt])

  const pseudoMembers = useMemo(
    () =>
      room.members.map((member) => ({
        botId: `peer:${member.peerId}`,
        accountId: '',
        platform: 'hermes' as const,
        name: member.label || member.peerId.slice(0, 8),
        cursor: 0
      })),
    [room.members]
  )
  const statusLine = room.conflict
    ? tr('Roster conflict')
    : room.left
      ? tr('You left this room')
      : room.adminRevoked
        ? tr('The room admin was revoked')
        : room.archived
          ? tr('Archived')
          : room.muted
            ? tr('Muted')
            : tr(room.bots.length > 0 ? 'Human messages and bots' : 'Human messages only')

  const submit = () => {
    if (!sync || !open || body.trim() === '') return
    void sync.sendRoom(room.roomId, body.trim()).then(() => {
      setBody('')
      setError(undefined)
    }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err))
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (prompts.handleKey(event)) return
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <PaneHeader className="gap-3 pr-3">
        <div className="no-drag flex min-w-0 flex-1 items-center gap-2" />
        <button
          type="button"
          data-capsule
          data-peer-room-header-capsule
          onClick={toggleInfoPanel}
          aria-expanded={infoOpen}
          aria-label={`${room.title} · ${statusLine}`}
          className={cn(
            'no-drag group press flex h-10 max-w-[min(420px,50%)] min-w-0 items-center gap-2 rounded-full pr-3.5 pl-2',
            'border-[0.5px] border-line-strong bg-main shadow-float hover:bg-surface'
          )}
        >
          <RoomAvatarCluster
            members={pseudoMembers}
            size="xs"
            ringClassName="ring-main"
            seed={`peer-room:${room.roomId}`}
            avatar={appearance?.avatar}
            avatarShape={appearance?.avatarShape}
            avatarColor={appearance?.avatarColor}
          />
          <span className="flex min-w-0 flex-col items-start">
            <h1 className="max-w-full min-w-0 truncate text-[14px] leading-[18px] font-medium text-ink">{room.title}</h1>
            <span className="mt-[-2px] max-w-full truncate text-[10.5px] leading-[13px] text-ink-muted" data-capsule-status>
              {statusLine}
            </span>
          </span>
          <ChevronRight
            aria-hidden
            className={cn(
              '-ml-2 size-4 w-0 shrink-0 -translate-x-1.5 text-ink-muted opacity-0 blur-[3px]',
              'transition-[width,margin,opacity,filter,translate] duration-[290ms] ease-spring-tap',
              'group-hover:ml-0 group-hover:w-4 group-hover:translate-x-0 group-hover:opacity-100 group-hover:blur-none',
              'group-focus-visible:ml-0 group-focus-visible:w-4 group-focus-visible:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:blur-none'
            )}
          />
        </button>
        <div className="no-drag flex min-w-0 flex-1 items-center justify-end gap-1">
          {messages.length > 0 && (
            <TranscriptExportMenu getDocument={() => buildPeerRoomTranscript(room, messages, locale)} />
          )}
          {sync && (
            <>
              <IconButton
                label={room.muted ? tr('Unmute room') : tr('Mute room')}
                active={room.muted}
                onClick={() => void sync.setRoomMuted(room.roomId, !room.muted)}
              >
                {room.muted ? <Volume2 aria-hidden /> : <VolumeX aria-hidden />}
              </IconButton>
              <IconButton
                label={room.archived ? tr('Unarchive room') : tr('Archive room')}
                active={room.archived}
                onClick={() => void sync.setRoomArchived(room.roomId, !room.archived)}
              >
                {room.archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
              </IconButton>
            </>
          )}
          <IconButton
            label={infoOpen ? desktopCopy('收起详情', 'Collapse Details') : desktopCopy('打开详情', 'Open Details')}
            shortcut={shortcutLabel('I')}
            active={infoOpen}
            onClick={toggleInfoPanel}
          >
            <ArkDrawerToggleSvg active={infoOpen} />
          </IconButton>
        </div>
      </PaneHeader>

      {room.conflict && (
        <div role="alert" className="mx-4 mt-2 rounded-xl bg-status-error/10 px-3 py-2 text-[12px] text-status-error">
          <p className="font-medium">{tr('Roster conflict')}</p>
          <p className="mt-0.5 text-[11.5px]">{tr('Two different rosters were signed for this epoch. The first roster is kept.')}</p>
        </div>
      )}
      {room.left && <p className="mx-6 mt-2 text-[12px] text-ink-secondary">{tr('You left this room')}</p>}
      {room.adminRevoked && <p className="mx-6 mt-2 text-[12px] text-ink-secondary">{tr('The room admin was revoked')}</p>}
      <DecisionInbox roomId={room.roomId} />

      {messages.length === 0 ? (
        <div className="flex min-h-0 flex-1 animate-veil-in flex-col items-center justify-center gap-4 px-8 pb-6 text-center">
          <div className="flex flex-col items-center gap-3">
            <RoomAvatarCluster
              members={pseudoMembers}
              size="lg"
              ringClassName="ring-main"
              seed={`peer-room:${room.roomId}`}
              avatar={appearance?.avatar}
              avatarShape={appearance?.avatarShape}
              avatarColor={appearance?.avatarColor}
            />
            <h2 className="text-[17px] leading-6 font-medium tracking-tight text-ink">{room.title}</h2>
          </div>
          <p className="max-w-md text-[13px] leading-5 text-ink-muted">
            {tr(room.bots.length > 0 ? 'Human messages and bots' : 'Human messages only')} · {room.members.length}{desktopCopy(' 位成员', ' Members')}
          </p>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={list.ref} onScroll={list.onScroll} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <div className="mx-auto flex max-w-[780px] flex-col gap-5">
              {messages.map((message) => {
                const senderName = names.get(message.from)
                return (
                  <PeerRoomRow
                    key={message.id}
                    id={message.id}
                    body={message.body}
                    at={message.at}
                    mine={message.direction === 'out'}
                    authorLabel={message.botName ?? senderName ?? message.from.slice(0, 8)}
                    initial={(senderName ?? message.from).slice(0, 1)}
                    showMarker={list.markerId === message.id}
                  />
                )
              })}
            </div>
          </div>
          {list.away && <JumpToLatest unseen={list.unseen} onClick={list.jumpToLatest} />}
        </div>
      )}

      <div className="shrink-0 px-6 pt-2 pb-5">
        <div className="relative mx-auto max-w-[820px] px-2">
          {prompts.menu}
          <div
            className={cn(
              'border border-line-strong bg-surface p-[7px] shadow-card transition-[border-color,box-shadow] duration-200',
              'rounded-[22px] focus-within:border-ink/20',
              !open && 'opacity-60'
            )}
          >
            <div className="flex items-end gap-0.5">
              {prompts.button}
              <PeerShareProjectFiles
                disabled={!open}
                onInsert={(text) => {
                  setBody((current) => [current, text].filter(Boolean).join('\n\n'))
                  requestAnimationFrame(() => textareaRef.current?.focus())
                }}
              />
              <textarea
                {...prompts.textareaProps}
                ref={textareaRef}
                value={body}
                rows={1}
                onChange={(event) => {
                  prompts.sync(event.currentTarget)
                  setBody(event.target.value)
                }}
                onKeyDown={onKeyDown}
                disabled={!open}
                placeholder={tr('Message')}
                aria-label={desktopCopy('发消息到 {0}', 'Message {0}', [room.title])}
                className="block max-h-[200px] min-h-8 flex-1 resize-none bg-transparent px-1.5 py-[5px] text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-muted disabled:cursor-not-allowed"
              />
              <button
                type="button"
                onClick={submit}
                disabled={!open || !sync || body.trim() === ''}
                aria-label={tr('Send')}
                title={tr('Send')}
                className={cn(
                  'press-icon grid size-8 shrink-0 place-items-center rounded-full transition-colors',
                  open && sync && body.trim()
                    ? 'bg-accent-600 text-white hover:bg-accent-700'
                    : 'bg-hover text-ink-faint'
                )}
              >
                <ArrowUp className="size-4" strokeWidth={2.25} />
              </button>
            </div>
          </div>
          {error && <p role="alert" className="mt-2 px-2 text-[12px] text-status-error">{error}</p>}
        </div>
      </div>
    </div>
  )
}

function DecisionInbox({ roomId }: { roomId: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const approvals = (state?.botApprovals ?? []).filter((item) => item.roomId === roomId)
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (approvals.length === 0) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [approvals.length])
  if (approvals.length === 0) return null
  const sync = getBridge()?.peerSync
  return (
    <div className="space-y-2 border-b border-line bg-surface/60 px-4 py-3">
      {approvals.map((approval) => {
        const seconds = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000))
        return (
          <article key={approval.approvalId} className="rounded-xl border border-line bg-main p-3">
            <h2 className="text-[12px] font-semibold text-ink">{tr('Decision inbox')}</h2>
            <p className="mt-1 text-[12px] text-ink-secondary">{approval.displayName}</p>
            <p className="mt-2 whitespace-pre-wrap break-words text-[13px] text-ink">{approval.body}</p>
            <p className="mt-2 text-[11px] text-ink-muted">{tr('Expires in {seconds}s', { seconds })}</p>
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={busy !== null}
                onClick={() => {
                  if (!sync || busy) return
                  setBusy(approval.approvalId)
                  void sync.approveBot(approval.approvalId, approval.nonce, approval.roomId, approval.rosterEpoch, approval.certId, approval.body).then(() => {
                    setError(undefined)
                  }).catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : String(err))
                  }).finally(() => setBusy(null))
                }}
              >
                {tr('Approve reply')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busy !== null}
                onClick={() => {
                  if (!sync || busy) return
                  setBusy(approval.approvalId)
                  void sync.denyBot(approval.approvalId).then(() => {
                    setError(undefined)
                  }).catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : String(err))
                  }).finally(() => setBusy(null))
                }}
              >
                {tr('Deny reply')}
              </Button>
            </div>
            {error && <p className="mt-2 text-[12px] text-status-error">{error}</p>}
          </article>
        )
      })}
    </div>
  )
}

