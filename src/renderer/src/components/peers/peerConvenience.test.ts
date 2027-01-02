import { allNodes, type TestNode } from './fakeDom.testkit'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PeerSyncPeerView, PeerSyncStateView } from '@shared/peerSync'
import { translate } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'
import { usePeerDmDrafts } from './peerDmDrafts'
import { PeerDmView } from './PeerDmView'

const mock = vi.hoisted(() => ({ state: null as PeerSyncStateView | null }))
vi.mock('@/services/peerSyncBridge', () => ({ usePeerSyncState: () => mock.state }))

const FULL = 'The queue is full. Your draft is kept.'
const peer = (over: Partial<PeerSyncPeerView> = {}): PeerSyncPeerView => ({
  peerId: 'peer-1', label: 'Ada', status: 'paired', connected: true, sas: null, remoteAccepted: true, endpoints: [], caps: ['dm.v1'], ...over
})
const draftOf = (peerId: string) => usePeerDmDrafts.getState().drafts[peerId]

describe('PeerSync DM outbox', () => {
  const locale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const mount = async (peerId: string, peers: PeerSyncPeerView[], sync: object) => {
    mock.state = { peers, transcripts: {} } as unknown as PeerSyncStateView
    ;(window as unknown as { electron?: unknown }).electron = { peerSync: sync }
    await act(async () => { root.render(createElement(PeerDmView, { key: peerId, peerId })) })
  }
  const fire = async (name: string, type: string, text?: string) => {
    const node = allNodes(container).find((item) => item.nodeName === name && (!text || item.textContent.includes(text)))!
    await act(async () => { node.dispatchEvent(new Event(type, { bubbles: true })) })
    await settle()
  }

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })
  afterEach(async () => {
    await act(async () => { root.unmount() })
    usePeerDmDrafts.setState({ drafts: {} })
    usePrefsStore.setState({ locale })
    delete (window as unknown as { electron?: unknown }).electron
  })

  it('shows remaining capacity and cancels only the selected pending DM', async () => {
    const cancelDm = vi.fn().mockResolvedValue(true)
    const dmOutbox = { remaining: 30, limit: 32, pending: [{ id: 'one', preview: 'hello', retry: false }, { id: 'two', preview: 'sent before', retry: true }] }
    await mount('peer-1', [peer({ connected: false, dmOutbox })], { cancelDm })
    expect(container.textContent).toContain('30 of 32 slots left')
    expect(container.textContent).toContain('may already have been delivered')
    await fire('BUTTON', 'click', 'Cancel send')
    expect(cancelDm).toHaveBeenCalledExactlyOnceWith('peer-1', 'one', false)
    await fire('BUTTON', 'click', 'Stop retrying')
    expect(cancelDm).toHaveBeenLastCalledWith('peer-1', 'two', true)
  })

  it('says when a DM was sent before it could be cancelled', async () => {
    const cancelDm = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('disk'))
    const dmOutbox = { remaining: 31, limit: 32, pending: [{ id: 'one', preview: 'hello', retry: false }] }
    await mount('peer-1', [peer({ connected: false, dmOutbox })], { cancelDm })
    await fire('BUTTON', 'click', 'Cancel send')
    expect(container.textContent).toContain('Delivery status changed')
    await fire('BUTTON', 'click', 'Cancel send')
    expect(container.textContent).toContain('Could not cancel the message')
  })

  it('stays out of the way while a connected peer is only waiting for an ack', async () => {
    await mount('peer-1', [peer({ dmOutbox: { remaining: 31, limit: 32, pending: [] } })], {})
    expect(container.textContent).not.toContain('slots left')
  })

  it.each(['en', 'zh', 'ja', 'es', 'ko', 'ca'] as const)('keeps the draft when the queue is already full (%s)', async (language) => {
    usePrefsStore.setState({ locale: language })
    usePeerDmDrafts.getState().setDraft('peer-1', 'unsent')
    const before = draftOf('peer-1')
    const send = vi.fn()
    await mount('peer-1', [peer({ dmOutbox: { remaining: 0, limit: 32, pending: [] } })], { send })
    expect(container.textContent).toContain(translate(language, 'Outgoing queue: {n} of {max} slots left', { n: 0, max: 32 }))
    expect(container.textContent).toContain(translate(language, FULL))
    await fire('FORM', 'submit')
    expect(send).not.toHaveBeenCalled()
    expect(draftOf('peer-1')).toBe(before)
  })

  it('keeps a rejected draft, and newer text when the rejection arrives after switching chats', async () => {
    const { setDraft } = usePeerDmDrafts.getState()
    setDraft('peer-1', 'original')
    setDraft('peer-2', 'unrelated')
    let reject!: (error: Error) => void
    const send = vi.fn().mockRejectedValueOnce(new Error('Error invoking remote method: PeerSync outbox is full'))
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const peers = [peer(), peer({ peerId: 'peer-2', label: 'Lin' })]
    await mount('peer-1', peers, { send })
    await fire('FORM', 'submit')
    expect(container.textContent).toContain(FULL)
    expect(container.textContent).not.toContain('remote method')
    expect(draftOf('peer-1')?.text).toBe('original')
    await fire('FORM', 'submit')
    expect(send).toHaveBeenCalledTimes(2)
    await mount('peer-2', peers, { send })
    await act(async () => {
      setDraft('peer-1', 'newer')
      reject(new Error('PeerSync outbox is full'))
    })
    expect(draftOf('peer-1')?.text).toBe('newer')
    expect(draftOf('peer-2')?.text).toBe('unrelated')
    expect(container.textContent).not.toContain(FULL)
  })

  it('clears a sent draft but not text typed while it was sending', async () => {
    const { setDraft } = usePeerDmDrafts.getState()
    let resolve!: () => void
    const send = vi.fn().mockImplementation(() => new Promise<void>((done) => { resolve = done }))
    setDraft('peer-1', ' first ')
    await mount('peer-1', [peer()], { send })
    await fire('FORM', 'submit')
    expect(send).toHaveBeenCalledWith('peer-1', 'first')
    await act(async () => { resolve() })
    expect(draftOf('peer-1')).toBeUndefined()
    await act(async () => { setDraft('peer-1', 'second') })
    await fire('FORM', 'submit')
    await act(async () => {
      setDraft('peer-1', 'third')
      resolve()
    })
    expect(draftOf('peer-1')?.text).toBe('third')
  })
})
