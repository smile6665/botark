import '../../src/renderer/src/components/peers/fakeDom.testkit'
import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { PeerSyncPeerView, PeerSyncStateView } from '@shared/peerSync'
import { PeerDmView } from '@/components/peers/PeerDmView'
import { PeerRoomView } from '@/components/peers/PeerRoomView'
import { usePeerDmDrafts } from '@/components/peers/peerDmDrafts'
import { usePeerSyncState } from '@/services/peerSyncBridge'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')
const PEER_ID = 'p'.repeat(43)
const ROOM_ID = 'room_bench_view'
const MESSAGE_COUNT = 200
const RENDERS = 200
const BASE_AT = 1_760_000_000_000

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function baseState(): PeerSyncStateView {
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
  const room = {
    roomId: ROOM_ID,
    title: 'Bench Room',
    members: Array.from({ length: 6 }, (_, i) => ({
      peerId: `peer${i}`.padEnd(43, 'x'),
      label: `Peer ${i}`,
      role: i === 0 ? 'admin' : 'member'
    })),
    bots: [],
    left: false,
    adminRevoked: false,
    conflict: false,
    archived: false,
    muted: false
  }
  return {
    peerId: 'self',
    running: true,
    disabledReason: null,
    port: 8765,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [peer],
    transcripts: {
      [PEER_ID]: Array.from({ length: MESSAGE_COUNT }, (_, i) => ({
        id: `dm_${i}`,
        from: i % 2 === 0 ? PEER_ID : 'self',
        body: `Message ${i} with a realistic amount of human chat text to render in the transcript.`,
        at: BASE_AT - i * 3_600_000,
        direction: i % 2 === 0 ? ('in' as const) : ('out' as const)
      }))
    },
    rooms: [room],
    roomTranscripts: {
      [ROOM_ID]: Array.from({ length: MESSAGE_COUNT }, (_, i) => ({
        id: `rm_${i}`,
        from: `peer${i % 6}`.padEnd(43, 'x'),
        body: `Room message ${i} with a realistic amount of human chat text to render in the transcript.`,
        at: BASE_AT - i * 3_600_000,
        direction: i % 3 === 0 ? ('out' as const) : ('in' as const)
      }))
    },
    localBots: [],
    pendingBots: [],
    botApprovals: [],
    relay: { enabled: false, url: null, status: 'off', error: null }
  } as unknown as PeerSyncStateView
}

function mount(element: React.ReactElement) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  flushSync(() => { root.render(element) })
  return () => {
    flushSync(() => { root.unmount() })
    document.body.removeChild(host)
  }
}

afterEach(() => {
  usePeerDmDrafts.setState({ drafts: {} })
  usePeerSyncState.setState({ state: null })
})

const WARMUP = 20

it('bench: re-renders PeerDmView (200-message transcript) across 200 composer keystrokes', () => {
  usePeerSyncState.setState({ state: baseState() })
  const unmount = mount(<PeerDmView peerId={PEER_ID} />)
  for (let key = 0; key < WARMUP; key++) {
    flushSync(() => { usePeerDmDrafts.getState().setDraft(PEER_ID, `warm ${key}`) })
  }
  let errors = 0
  const start = performance.now()
  for (let key = 0; key < RENDERS; key++) {
    try {
      flushSync(() => { usePeerDmDrafts.getState().setDraft(PEER_ID, `typing ${key}`) })
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  unmount()
  expect(errors).toBe(0)
  record('peer_dm_view_200msg_200keystrokes_ms', elapsed, RENDERS * MESSAGE_COUNT, errors, { messages: MESSAGE_COUNT, keystrokes: RENDERS })
})

it('bench: re-renders PeerDmView (200-message transcript) across 200 structured-cloned state publishes', () => {
  const state = baseState()
  usePeerSyncState.setState({ state })
  const unmount = mount(<PeerDmView peerId={PEER_ID} />)
  for (let i = 0; i < WARMUP; i++) {
    const next = { ...structuredClone(state), port: 8000 + i }
    flushSync(() => { usePeerSyncState.setState({ state: next }) })
  }
  let errors = 0
  const start = performance.now()
  for (let i = 0; i < RENDERS; i++) {
    try {
      const next = { ...structuredClone(state), port: 9000 + i }
      flushSync(() => { usePeerSyncState.setState({ state: next }) })
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  unmount()
  expect(errors).toBe(0)
  record('peer_dm_view_200msg_200publishes_ms', elapsed, RENDERS * MESSAGE_COUNT, errors, { messages: MESSAGE_COUNT, publishes: RENDERS })
})

it('bench: re-renders PeerRoomView (200-message transcript) across 200 structured-cloned state publishes', () => {
  const state = baseState()
  usePeerSyncState.setState({ state })
  const unmount = mount(<PeerRoomView roomId={ROOM_ID} />)
  for (let i = 0; i < WARMUP; i++) {
    const next = { ...structuredClone(state), port: 8000 + i }
    flushSync(() => { usePeerSyncState.setState({ state: next }) })
  }
  let errors = 0
  const start = performance.now()
  for (let i = 0; i < RENDERS; i++) {
    try {
      const next = { ...structuredClone(state), port: 9000 + i }
      flushSync(() => { usePeerSyncState.setState({ state: next }) })
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  unmount()
  expect(errors).toBe(0)
  record('peer_room_view_200msg_200publishes_ms', elapsed, RENDERS * MESSAGE_COUNT, errors, { messages: MESSAGE_COUNT, publishes: RENDERS })
})
