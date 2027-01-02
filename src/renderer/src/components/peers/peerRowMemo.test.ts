import { allNodes, type TestNode } from './fakeDom.testkit'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerSyncPeerView, PeerSyncStateView, PeerTranscriptEntry } from '@shared/peerSync'
import * as format from '@/lib/format'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePrefsStore } from '@/store/prefsStore'
import { usePeerDmDrafts } from './peerDmDrafts'
import { PeerDmView } from './PeerDmView'
import { PeerRoomView } from './PeerRoomView'

const PEER_ID = 'p'.repeat(43)
const ROOM_ID = 'room_memo_1'
const BASE_AT = 1_760_000_000_000

function dmEntry(index: number): PeerTranscriptEntry {
  return {
    id: `dm_${index}`,
    from: index % 2 === 0 ? PEER_ID : 'self',
    body: `DM body ${index}`,
    at: BASE_AT - index * 60_000,
    direction: index % 2 === 0 ? 'in' : 'out'
  }
}

function dmState(count: number): PeerSyncStateView {
  const peer = {
    peerId: PEER_ID,
    label: 'Alice',
    status: 'paired',
    remoteAccepted: true,
    connected: true,
    endpoints: [],
    caps: [],
    sas: '123456'
  } as unknown as PeerSyncPeerView
  return {
    peerId: 'self',
    running: true,
    disabledReason: null,
    port: 8765,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [peer],
    transcripts: { [PEER_ID]: Array.from({ length: count }, (_, i) => dmEntry(i)) },
    rooms: [],
    roomTranscripts: {},
    localBots: [],
    pendingBots: [],
    botApprovals: [],
    relay: { enabled: false, url: null, status: 'off', error: null }
  } as unknown as PeerSyncStateView
}

function roomState(count: number): PeerSyncStateView {
  const room = {
    roomId: ROOM_ID,
    title: 'Memo Room',
    members: [
      { peerId: PEER_ID, label: 'Alice', role: 'admin' },
      { peerId: 'q'.repeat(43), label: '', role: 'member' }
    ],
    bots: [],
    left: false,
    adminRevoked: false,
    conflict: false,
    archived: false,
    muted: false
  }
  return {
    ...dmState(0),
    peers: [],
    rooms: [room],
    roomTranscripts: {
      [ROOM_ID]: Array.from({ length: count }, (_, i) => ({
        id: `rm_${i}`,
        from: i % 2 === 0 ? PEER_ID : 'q'.repeat(43),
        body: `Room body ${i}`,
        at: BASE_AT - i * 60_000,
        direction: i % 4 === 0 ? ('out' as const) : ('in' as const)
      }))
    }
  } as unknown as PeerSyncStateView
}

/** Structured-clone stand-in for an IPC publish: every object identity is fresh. */
function cloneState(state: PeerSyncStateView): PeerSyncStateView {
  return structuredClone(state)
}

function transcriptSnapshot(container: TestNode): Array<{ id: string; time: string; title: string; text: string }> {
  return allNodes(container)
    .filter((node) => node.attributes['data-peer-message-id'] !== undefined)
    .map((row) => {
      const time = allNodes(row).find((node) => node.attributes['data-message-time'] !== undefined)
      return {
        id: row.attributes['data-peer-message-id']!,
        time: time?.attributes.dateTime ?? '',
        title: time?.attributes.title ?? '',
        text: row.textContent
      }
    })
}

describe('PeerSync transcript row memoization', () => {
  const locale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    document.body.removeChild(container as unknown as Node)
    usePeerDmDrafts.setState({ drafts: {} })
    usePeerSyncState.setState({ state: null })
    usePrefsStore.setState({ locale })
    vi.restoreAllMocks()
    delete (window as unknown as { electron?: unknown }).electron
  })

  it('keeps PeerDmView output identical across composer keystrokes and unrelated publishes without reformatting old rows', async () => {
    const fullSpy = vi.spyOn(format, 'formatMessageTimeFull')
    const shortSpy = vi.spyOn(format, 'formatMessageTime')
    const initial = dmState(200)
    usePeerSyncState.setState({ state: initial })
    await act(async () => { root.render(createElement(PeerDmView, { peerId: PEER_ID })) })

    const before = transcriptSnapshot(container)
    expect(before).toHaveLength(200)
    expect(before[0]!.time).toBe(new Date(BASE_AT).toISOString())
    expect(before.every((row) => row.time.endsWith('Z') && row.title !== '')).toBe(true)
    expect(fullSpy).toHaveBeenCalledTimes(200)
    expect(shortSpy).toHaveBeenCalledTimes(200)

    for (let key = 0; key < 20; key++) {
      await act(async () => { usePeerDmDrafts.getState().setDraft(PEER_ID, `draft ${key}`) })
    }
    expect(transcriptSnapshot(container)).toEqual(before)
    expect(fullSpy).toHaveBeenCalledTimes(200)
    expect(shortSpy).toHaveBeenCalledTimes(200)

    // An IPC publish for unrelated state delivers fresh object identities for every row.
    await act(async () => { usePeerSyncState.setState({ state: { ...cloneState(initial), port: 9001 } }) })
    expect(transcriptSnapshot(container)).toEqual(before)
    expect(fullSpy).toHaveBeenCalledTimes(200)

    // Appending one inbound DM formats only the new row.
    const appended = cloneState(initial)
    ;(appended.transcripts as Record<string, PeerTranscriptEntry[]>)[PEER_ID]!.push(dmEntry(200))
    await act(async () => { usePeerSyncState.setState({ state: appended }) })
    const after = transcriptSnapshot(container)
    expect(after).toHaveLength(201)
    expect(after.slice(0, 200)).toEqual(before)
    expect(after[200]!.id).toBe('dm_200')
    expect(fullSpy).toHaveBeenCalledTimes(201)
    expect(shortSpy).toHaveBeenCalledTimes(201)
  })

  it('keeps PeerRoomView output identical across unrelated publishes without reformatting old rows', async () => {
    const fullSpy = vi.spyOn(format, 'formatMessageTimeFull')
    const initial = roomState(200)
    usePeerSyncState.setState({ state: initial })
    await act(async () => { root.render(createElement(PeerRoomView, { roomId: ROOM_ID })) })

    const before = transcriptSnapshot(container)
    expect(before).toHaveLength(200)
    expect(before[0]!.time).toBe(new Date(BASE_AT).toISOString())
    expect(before.every((row) => row.time.endsWith('Z') && row.title !== '')).toBe(true)
    expect(fullSpy).toHaveBeenCalledTimes(200)
    // Inbound rows show the member label (or the peer-id prefix when unlabeled).
    expect(container.textContent).toContain('Alice')
    expect(container.textContent).toContain('qqqqqqqq')

    await act(async () => { usePeerSyncState.setState({ state: { ...cloneState(initial), port: 9002 } }) })
    expect(transcriptSnapshot(container)).toEqual(before)
    expect(fullSpy).toHaveBeenCalledTimes(200)

    const appended = cloneState(initial)
    ;(appended.roomTranscripts as Record<string, unknown[]>)[ROOM_ID]!.push({
      id: 'rm_200',
      from: PEER_ID,
      body: 'Room body 200',
      at: BASE_AT + 60_000,
      direction: 'in'
    })
    await act(async () => { usePeerSyncState.setState({ state: appended }) })
    const after = transcriptSnapshot(container)
    expect(after).toHaveLength(201)
    expect(after.slice(0, 200)).toEqual(before)
    expect(after[200]).toMatchObject({ id: 'rm_200' })
    expect(after[200]!.text).toContain('Room body 200')
    expect(fullSpy).toHaveBeenCalledTimes(201)
  })
})
