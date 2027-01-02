import { allNodes, type TestNode } from './fakeDom.testkit'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerSyncStateView } from '@shared/peerSync'
import { usePeerSelection } from '@/services/peerSelection'
import { usePrefsStore } from '@/store/prefsStore'
import { PeerDmView } from './PeerDmView'
import { usePeerRoomPrefs } from './peerRoomPrefs'
import { PeerRoomView } from './PeerRoomView'

const mock = vi.hoisted(() => ({ state: null as PeerSyncStateView | null }))
vi.mock('@/services/peerSyncBridge', () => ({ usePeerSyncState: () => mock.state }))
vi.mock('@/components/chat/TranscriptExportMenu', () => ({ TranscriptExportMenu: () => null }))
vi.mock('@/components/chat/PromptSlashMenu', () => ({ usePromptSlashMenu: () => ({ menu: null, button: null, textareaProps: {}, sync: () => undefined }) }))
vi.mock('@/projects/PeerShareProjectFiles', () => ({ PeerShareProjectFiles: () => null }))
vi.mock('@/rooms/RoomAvatarCluster', () => ({ RoomAvatarCluster: () => null }))

const AT = 1_700_000_000_000
type Row = { id: string; direction: 'in' | 'out'; at: number }
const stateOf = (rows: Row[]) => {
  const messages = rows.map((row) => ({ ...row, from: row.direction === 'in' ? 'peer-1' : 'me', body: `body ${row.id}` }))
  return {
    peerId: 'me',
    peers: [{ peerId: 'peer-1', label: 'Ada', status: 'paired', connected: true, sas: null, remoteAccepted: true, endpoints: [], caps: [] }],
    transcripts: { 'peer-1': messages },
    rooms: [{
      roomId: 'room-1', title: 'Room', epoch: 1, joinedEpoch: 1, role: 'admin', muted: false, archived: false, left: false, adminRevoked: false, conflict: null, bots: [],
      members: [{ peerId: 'peer-1', role: 'member', joinedEpoch: 1, label: 'Ada', linked: true }]
    }],
    roomTranscripts: { 'room-1': messages },
    localBots: [], pendingBots: [], botApprovals: []
  } as unknown as PeerSyncStateView
}

describe.each([
  ['DM', 'dm:peer-1', () => createElement(PeerDmView, { peerId: 'peer-1' })],
  ['room', 'room-1', () => createElement(PeerRoomView, { roomId: 'room-1' })]
] as Array<[string, string, () => ReactElement]>)('PeerSync %s transcript', (kind, readKey, view) => {
  const locale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  const show = async (rows: Row[]) => {
    mock.state = stateOf(rows)
    await act(async () => { root.render(view()) })
  }
  const withAttribute = (name: string) => allNodes(container).filter((node) => name in (node.attributes ?? {}))

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('getComputedStyle', () => ({}))
    usePrefsStore.setState({ locale: 'en' })
    usePeerRoomPrefs.setState({ lastRead: {} })
    if (kind === 'DM') usePeerSelection.getState().selectPeer('peer-1')
    else usePeerSelection.getState().selectRoom('room-1')
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })
  afterEach(async () => {
    await act(async () => { root.unmount() })
    usePeerSelection.getState().clear()
    usePrefsStore.setState({ locale })
    vi.unstubAllGlobals()
  })

  it('shows a time on sent and received messages', async () => {
    await show([{ id: 'a', direction: 'in', at: AT }, { id: 'b', direction: 'out', at: AT + 60_000 }])
    expect(withAttribute('data-message-time').map((node) => node.attributes.datetime ?? node.attributes.dateTime))
      .toEqual([new Date(AT).toISOString(), new Date(AT + 60_000).toISOString()])
  })

  it('marks where reading stopped and then remembers this visit', async () => {
    usePeerRoomPrefs.setState({ lastRead: { [readKey]: AT } })
    await show([{ id: 'a', direction: 'in', at: AT }, { id: 'b', direction: 'in', at: AT + 1 }])
    expect(withAttribute('data-read-marker')).toHaveLength(1)
    expect(usePeerRoomPrefs.getState().lastRead[readKey]).toBe(AT + 1)
  })

  it('still marks where reading stopped when state hydrates after mount', async () => {
    usePeerRoomPrefs.setState({ lastRead: { [readKey]: AT } })
    mock.state = null
    await act(async () => { root.render(view()) })
    await show([{ id: 'a', direction: 'in', at: AT }, { id: 'b', direction: 'in', at: AT + 1 }])
    expect(withAttribute('data-read-marker')).toHaveLength(1)
  })

  it('offers a way back while the reader is further up', async () => {
    const first: Row = { id: 'a', direction: 'in', at: AT }
    await show([first])
    expect(withAttribute('data-jump-to-latest')).toHaveLength(0)
    const row = withAttribute('data-peer-message-id')[0] as TestNode & { parentNode: TestNode & { parentNode: TestNode } }
    const list = (kind === 'DM' ? row.parentNode : row.parentNode.parentNode) as TestNode & Record<string, unknown>
    const scrollTo = vi.fn()
    Object.assign(list, { scrollHeight: 1000, scrollTop: 100, clientHeight: 400, scrollTo })
    await act(async () => { list.dispatchEvent(new Event('scroll', { bubbles: false })) })
    const later: Row[] = [first, { id: 'b', direction: 'in', at: AT + 1 }, { id: 'c', direction: 'in', at: AT + 2 }]
    await show(later)
    expect(list.scrollTop).toBe(100)
    const button = withAttribute('data-jump-to-latest')[0]!
    expect(button.textContent).toBe('2 new messages')
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1000 }))
    // Sending a message always returns to the end.
    await show([...later, { id: 'mine', direction: 'out', at: AT + 3 }])
    expect(list.scrollTop).toBe(1000)
    expect(withAttribute('data-jump-to-latest')).toHaveLength(0)
  })
})
