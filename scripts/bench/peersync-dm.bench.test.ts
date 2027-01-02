import { performance } from 'node:perf_hooks'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { PeerFiles } from '@main/peersync/files'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')
const PEER_COUNT = 16
const SEEN_PER_PEER = 4_000
const TRANSCRIPT_ROWS = 2_000
const BODY = 'PeerSync DM body with enough text to model a real human message in a conversation. '

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

const peerIds = Array.from({ length: PEER_COUNT }, (_, index) => `peer${String(index).padStart(2, '0')}`.padEnd(43, 'x'))
const scratchDirs: string[] = []
let seedDir: string

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function openSeededFiles(): PeerFiles {
  const dir = makeDir('peersync-bench-dm-')
  cpSync(seedDir, dir, { recursive: true })
  return new PeerFiles(dir, { flushDelayMs: 60_000 })
}

beforeAll(() => {
  seedDir = makeDir('peersync-bench-dm-seed-')
  mkdirSync(join(seedDir, 'transcripts'), { recursive: true })
  const peers: Record<string, string[]> = {}
  for (const peerId of peerIds) {
    peers[peerId] = Array.from({ length: SEEN_PER_PEER }, (_, i) => `in_${peerId.slice(0, 6)}_${i}`)
    const messages = Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => ({
      id: i % 2 === 0 ? `in_${peerId.slice(0, 6)}_${SEEN_PER_PEER - TRANSCRIPT_ROWS / 2 + i / 2}` : `out_${peerId.slice(0, 6)}_${i}`,
      from: i % 2 === 0 ? peerId : 'self',
      body: `DM ${i}: ${BODY}`,
      at: 1_700_000_000_000 + i,
      direction: i % 2 === 0 ? ('in' as const) : ('out' as const)
    }))
    writeFileSync(join(seedDir, 'transcripts', `${peerId}.json`), JSON.stringify({ version: 1, peerId, messages }, null, 2))
  }
  writeFileSync(join(seedDir, 'seen.json'), JSON.stringify({ version: 2, peers }, null, 2))
}, 60_000)

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('bench: ingests 2,000 new inbound DMs across 16 peers at steady-state seen/transcript depth', () => {
  const files = openSeededFiles()
  let errors = 0
  let inserted = 0
  const total = 2_000
  for (let i = 0; i < 200; i++) {
    const peerId = peerIds[i % PEER_COUNT]!
    files.appendTranscript(peerId, { id: `warm_${i}`, from: peerId, body: BODY, at: 1_700_100_000_000 + i, direction: 'in' })
  }
  const start = performance.now()
  for (let i = 0; i < total; i++) {
    const peerId = peerIds[i % PEER_COUNT]!
    try {
      if (files.appendTranscript(peerId, { id: `new_${i}`, from: peerId, body: BODY, at: 1_700_100_100_000 + i, direction: 'in' })) {
        inserted++
      }
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  files.discardUnflushed()
  expect(errors).toBe(0)
  expect(inserted).toBe(total)
  record('peersync_dm_ingest_16peers_2000dms_ms', elapsed, total, errors, { peers: PEER_COUNT, dms: total })
})

it('bench: classifies 2,000 redelivered inbound DMs (appendTranscript + durability) across 16 peers', () => {
  const files = openSeededFiles()
  let errors = 0
  let durable = 0
  const total = 2_000
  const probe = (i: number) => {
    const peerId = peerIds[i % PEER_COUNT]!
    const id = `in_${peerId.slice(0, 6)}_${1_000 + (i % 2_000)}`
    const inserted = files.appendTranscript(peerId, { id, from: peerId, body: BODY, at: 1, direction: 'in' })
    return !inserted && files.durability(peerId, id) === 'durable'
  }
  for (let i = 0; i < 200; i++) probe(i)
  const start = performance.now()
  for (let i = 0; i < total; i++) {
    try {
      if (probe(i)) durable++
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  files.discardUnflushed()
  expect(errors).toBe(0)
  expect(durable).toBe(total)
  record('peersync_dm_replay_16peers_2000dups_ms', elapsed, total, errors, { peers: PEER_COUNT, dups: total })
})

it('bench: runs 40 debounced flushes with one new inbound DM each across 16 peers', () => {
  const files = openSeededFiles()
  let errors = 0
  const batches = 40
  for (let b = 0; b < 5; b++) {
    const peerId = peerIds[b % PEER_COUNT]!
    files.appendTranscript(peerId, { id: `warm_flush_${b}`, from: peerId, body: BODY, at: 1_700_199_000_000 + b, direction: 'in' })
    files.flush()
  }
  const start = performance.now()
  for (let b = 0; b < batches; b++) {
    const peerId = peerIds[b % PEER_COUNT]!
    try {
      files.appendTranscript(peerId, { id: `flush_${b}`, from: peerId, body: BODY, at: 1_700_200_000_000 + b, direction: 'in' })
      files.flush()
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  expect(errors).toBe(0)
  expect(files.durability(peerIds[0]!, 'flush_0')).toBe('durable')
  record('peersync_dm_flush_16peers_40batches_ms', elapsed, batches, errors, { peers: PEER_COUNT, batches })
})

it('bench: answers 4,000 hasSeen replay probes across 16 peers', () => {
  const files = openSeededFiles()
  let errors = 0
  let seen = 0
  const probes = 4_000
  for (let i = 0; i < 400; i++) {
    const peerId = peerIds[i % PEER_COUNT]!
    files.hasSeen(peerId, `in_${peerId.slice(0, 6)}_${i % SEEN_PER_PEER}`)
  }
  const start = performance.now()
  for (let i = 0; i < probes; i++) {
    const peerId = peerIds[i % PEER_COUNT]!
    try {
      if (files.hasSeen(peerId, `in_${peerId.slice(0, 6)}_${i % SEEN_PER_PEER}`)) seen++
    } catch {
      errors++
    }
  }
  const elapsed = performance.now() - start
  files.discardUnflushed()
  expect(errors).toBe(0)
  expect(seen).toBe(probes)
  record('peersync_dm_hasseen_16peers_4000probes_ms', elapsed, probes, errors, { peers: PEER_COUNT, probes })
})

it('bench: reports steady-state seen.json and transcript sizes for byte-format parity', () => {
  const files = openSeededFiles()
  files.appendTranscript(peerIds[0]!, { id: 'size_probe', from: peerIds[0]!, body: BODY, at: 1_700_300_000_000, direction: 'in' })
  files.flush()
  const dir = scratchDirs[scratchDirs.length - 1]!
  const seenBytes = statSync(join(dir, 'seen.json')).size
  const transcriptBytes = statSync(join(dir, 'transcripts', `${peerIds[0]!}.json`)).size
  expect(seenBytes).toBeGreaterThan(0)
  expect(transcriptBytes).toBeGreaterThan(0)
  record('peersync_dm_seen_file_bytes', seenBytes, 1, 0, { seenBytes })
  record('peersync_dm_transcript_file_bytes', transcriptBytes, 1, 0, { transcriptBytes })
})
