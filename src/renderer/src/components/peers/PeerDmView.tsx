import { Fragment, memo, useEffect, useMemo, useState } from 'react'
import type { PeerSyncPeerView, PeerTranscriptEntry } from '@shared/peerSync'
import { JumpToLatest, ReadUpToHere } from '@/components/chat/JumpToLatest'
import { MessageTime } from '@/components/chat/MessageTime'
import { firstUnreadId, useTranscriptFollow } from '@/components/chat/useTranscriptFollow'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerDmDrafts } from './peerDmDrafts'
import { PeerDmQueue } from './PeerDmQueue'
import { peerConversation, usePeerMessageFocus } from './peerFocus'
import { usePeerRoomPrefs } from './peerRoomPrefs'
import { markPeerDmReadIfViewing } from './peerRoomRead'
import { useWindowControlsEnd } from '@/components/layout/windowControls'

/** Human DM. Remote text is shown as a message, not routed through a bot or a collaboration room. */
export function PeerDmView({ peerId }: { peerId: string }) {
  const tr = useT()
  const state = usePeerSyncState()
  const peer = state?.peers.find((item) => item.peerId === peerId)
  if (!peer) {
    return <div className="grid h-full place-items-center text-[13px] text-ink-muted">{tr('This peer is no longer available')}</div>
  }
  // Mounted only after PeerSync state hydrates, so the read marker sees the real transcript.
  return <PeerDmConversation key={peer.peerId} peer={peer} />
}

const NO_MESSAGES: readonly PeerTranscriptEntry[] = []

const PeerDmRow = memo(function PeerDmRow({ id, body, at, mine, showMarker }: {
  id: string
  body: string
  at: number
  mine: boolean
  showMarker: boolean
}) {
  return (
    <Fragment>
      {showMarker && <ReadUpToHere />}
      <div data-peer-message-id={id} tabIndex={-1} className={cn('flex flex-col gap-0.5', mine ? 'items-end' : 'items-start')}>
        <div className={cn('max-w-[70%] rounded-2xl px-3 py-2 text-[13px] break-words', mine ? 'bg-accent-600 text-white' : 'bg-surface text-ink')}>
          {body}
        </div>
        <MessageTime at={at} />
      </div>
    </Fragment>
  )
})

function PeerDmConversation({ peer }: { peer: PeerSyncPeerView }) {
  const tr = useT()
  const windowControlsEnd = useWindowControlsEnd()
  const peerId = peer.peerId
  const state = usePeerSyncState()
  const messages = state?.transcripts[peerId] ?? NO_MESSAGES
  const draft = usePeerDmDrafts((drafts) => drafts.drafts[peerId])
  const body = draft?.text ?? ''
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()
  const conversation = peerConversation.dm(peerId)
  const followItems = useMemo(
    () => messages.map((message) => ({ id: message.id, counts: message.direction === 'in' })),
    [messages]
  )
  const list = useTranscriptFollow<HTMLDivElement>({
    items: followItems,
    lastIsMine: messages.at(-1)?.direction === 'out',
    // Read once, before this visit marks the messages as read.
    initialMarker: () => firstUnreadId(messages, usePeerRoomPrefs.getState().lastRead[conversation])
  })
  usePeerMessageFocus(conversation, list.ref, list.following)
  const lastAt = messages.at(-1)?.at
  useEffect(() => {
    if (lastAt === undefined) return
    const markVisible = () => markPeerDmReadIfViewing(peerId, lastAt)
    markVisible()
    document.addEventListener('visibilitychange', markVisible)
    window.addEventListener('focus', markVisible)
    return () => {
      document.removeEventListener('visibilitychange', markVisible)
      window.removeEventListener('focus', markVisible)
    }
  }, [peerId, lastAt])
  const open = peer.status === 'paired' && peer.remoteAccepted
  const sync = getBridge()?.peerSync
  const outbox = peer.dmOutbox
  const full = outbox?.remaining === 0
  const fullNotice = tr('The queue is full. Your draft is kept.')
  const send = async () => {
    if (!sync || !open || sending || full || !draft || body.trim() === '') return
    setSending(true)
    setError(undefined)
    try {
      await sync.send(peerId, body.trim())
      usePeerDmDrafts.getState().clearSent(peerId, draft)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message.includes('PeerSync outbox is full') ? fullNotice : message)
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="flex h-full min-h-0 flex-col bg-main">
      <header className={cn('drag-region flex min-h-[52px] items-center justify-between border-b border-line px-4 py-3', windowControlsEnd && 'window-controls-end')}>
        <div>
          <h1 className="text-[15px] font-semibold text-ink">{peer.label || tr('Peer')}</h1>
          <p className="text-[12px] text-ink-secondary">
            {peer.sas ? `${tr('SAS')} ${peer.sas}` : tr('Waiting for the safety number')}
            {peer.connected ? ` · ${tr('Connected')}` : ''}
          </p>
        </div>
        <PeerActions peer={peer} />
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={list.ref} onScroll={list.onScroll} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3">
          {messages.map((message) => (
            <PeerDmRow
              key={message.id}
              id={message.id}
              body={message.body}
              at={message.at}
              mine={message.direction === 'out'}
              showMarker={list.markerId === message.id}
            />
          ))}
        </div>
        {list.away && <JumpToLatest unseen={list.unseen} onClick={list.jumpToLatest} />}
      </div>
      {!open && (
        <p className="px-4 pb-2 text-[12px] text-ink-secondary">{tr('DMs stay blocked until both owners Accept')}</p>
      )}
      {open && outbox && (!peer.connected || full || outbox.pending.length > 0) && (
        <PeerDmQueue peerId={peerId} outbox={outbox} cancel={sync?.cancelDm} />
      )}
      <form
        className="flex gap-2 border-t border-line px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <input
          value={body}
          onChange={(event) => usePeerDmDrafts.getState().setDraft(peerId, event.target.value)}
          disabled={!open}
          placeholder={tr('Message')}
          className="h-10 min-w-0 flex-1 rounded-full border border-line bg-surface px-4 text-[14px] text-ink disabled:opacity-50"
        />
        <Button type="submit" variant="primary" disabled={!open || sending || full || body.trim() === ''}>{tr('Send')}</Button>
      </form>
      {error && !(full && error === fullNotice) && <p role="alert" className="px-4 pb-3 text-[12px] text-status-error">{error}</p>}
    </div>
  )
}

function PeerActions({ peer }: { peer: PeerSyncPeerView }) {
  const tr = useT()
  const sync = getBridge()?.peerSync
  if (!sync) return null
  return (
    <div className="no-drag flex gap-2">
      {peer.status === 'pending' && (
        <>
          <Button size="sm" variant="primary" onClick={() => void sync.accept(peer.peerId)}>{tr('Accept')}</Button>
          <Button size="sm" onClick={() => void sync.decline(peer.peerId)}>{tr('Decline')}</Button>
        </>
      )}
      {peer.status !== 'revoked' && (
        <Button size="sm" variant="danger" onClick={() => void sync.revoke(peer.peerId)}>{tr('Revoke')}</Button>
      )}
    </div>
  )
}
