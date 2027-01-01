import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PeerTranscriptEntry } from '@shared/peerSync'
import { PeerFiles } from './files'
import { OUTBOX_PER_PEER } from './limits'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'peersync-files-'))
  dirs.push(dir)
  return dir
}

const PEER_A = 'a'.repeat(43)
const PEER_B = 'b'.repeat(43)
const SEEN_PER_PEER = 4096
const TRANSCRIPT_MAX = 2000

/** Reference model using the original linear-array semantics. */
class ReferenceFiles {
  readonly seen = new Map<string, string[]>()
  readonly transcripts = new Map<string, PeerTranscriptEntry[]>()

  append(peerId: string, entry: PeerTranscriptEntry): boolean {
    const messages = this.transcripts.get(peerId) ?? []
    if (messages.some((message) => message.id === entry.id)) return false
    const list = this.seen.get(peerId) ?? []
    if (entry.direction === 'in' && list.includes(entry.id)) return false
    if (entry.direction === 'in') {
      if (!list.includes(entry.id)) {
        list.push(entry.id)
        if (list.length > SEEN_PER_PEER) list.splice(0, list.length - SEEN_PER_PEER)
        this.seen.set(peerId, list)
      }
    }
    messages.push(entry)
    if (messages.length > TRANSCRIPT_MAX) messages.splice(0, messages.length - TRANSCRIPT_MAX)
    this.transcripts.set(peerId, messages)
    return true
  }

  cancel(peerId: string, id: string): void {
    const messages = this.transcripts.get(peerId)
    const index = messages?.findIndex((message) => message.direction === 'out' && message.id === id) ?? -1
    if (messages && index >= 0) messages.splice(index, 1)
  }

  seenText(): string {
    const peers: Record<string, string[]> = {}
    for (const [peerId, ids] of this.seen) peers[peerId] = [...ids]
    return JSON.stringify({ version: 2, peers }, null, 2)
  }

  transcriptText(peerId: string): string {
    return JSON.stringify({ version: 1, peerId, messages: this.transcripts.get(peerId) ?? [] }, null, 2)
  }
}

function entry(id: string, peerId: string, direction: 'in' | 'out', at: number, body = `body ${id}`): PeerTranscriptEntry {
  return { id, from: direction === 'in' ? peerId : 'self', body, at, direction }
}

describe('PeerFiles incremental persistence', () => {
  it('writes byte-for-byte identical seen.json and transcript files across appends, evictions, and 80 flushes', () => {
    const dir = tempDir()
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const ref = new ReferenceFiles()
    const peers = [PEER_A, PEER_B]
    let clock = 1

    const appendBoth = (peerId: string, row: PeerTranscriptEntry) => {
      expect(files.appendTranscript(peerId, row)).toBe(ref.append(peerId, row))
    }
    const expectOnDiskMatches = () => {
      files.flush()
      expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(ref.seenText())
      for (const peerId of peers) {
        expect(readFileSync(join(dir, 'transcripts', `${peerId}.json`), 'utf8')).toBe(ref.transcriptText(peerId))
      }
    }

    // Empty flush writes nothing; first inbound burst crosses the seen FIFO cap on PEER_A.
    for (let i = 0; i < SEEN_PER_PEER + 300; i++) {
      appendBoth(PEER_A, entry(`in_a_${i}`, PEER_A, 'in', clock++))
    }
    for (let i = 0; i < 40; i++) {
      appendBoth(PEER_B, entry(`in_b_${i}`, PEER_B, 'in', clock++))
    }
    expectOnDiskMatches()

    // 80 more debounced flushes crosses JSON_MAX_DEPTH (64) and the 1,024-fragment compaction,
    // mixing inbound/outbound rows, duplicates, and transcript eviction past TRANSCRIPT_MAX.
    for (let round = 0; round < 80; round++) {
      for (let i = 0; i < 30; i++) {
        appendBoth(PEER_A, entry(`mix_a_${round}_${i}`, PEER_A, i % 2 === 0 ? 'in' : 'out', clock++))
      }
      appendBoth(PEER_B, entry(`mix_b_${round}`, PEER_B, round % 3 === 0 ? 'in' : 'out', clock++))
      // Replaying the inbound row just written in this round must be rejected identically.
      appendBoth(PEER_A, entry(`mix_a_${round}_0`, PEER_A, 'in', clock++))
      expectOnDiskMatches()
    }

    // Total inbound on PEER_A = 4,396 + 1,200 = 5,596, so the 4,096-id FIFO starts at in_a_1500.
    expect(files.hasSeen(PEER_A, 'in_a_0')).toBe(false)
    expect(files.hasSeen(PEER_A, 'in_a_299')).toBe(false)
    expect(files.hasSeen(PEER_A, 'in_a_1499')).toBe(false)
    expect(files.hasSeen(PEER_A, 'in_a_1500')).toBe(true)
    expect(files.durability(PEER_A, 'in_a_1500')).toBe('durable')
    expect(files.durability(PEER_A, 'in_a_1499')).toBe('absent')
    expect(files.durability(PEER_A, 'never-sent')).toBe('absent')

    // Reloading from disk reproduces the exact same view and replay answers.
    const reopened = new PeerFiles(dir, { flushDelayMs: 60_000 })
    expect(reopened.transcript(PEER_A)).toEqual(files.transcript(PEER_A))
    expect(reopened.transcript(PEER_B)).toEqual(files.transcript(PEER_B))
    expect(reopened.hasSeen(PEER_A, 'in_a_1500')).toBe(true)
    expect(reopened.hasSeen(PEER_A, 'in_a_1499')).toBe(false)
    expect(reopened.appendTranscript(PEER_A, entry('in_a_1500', PEER_A, 'in', clock++))).toBe(false)
  })

  it('keeps seen.json byte-identical when a queued DM is cancelled and its transcript row is removed', () => {
    const dir = tempDir()
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const ref = new ReferenceFiles()
    let clock = 1
    for (let i = 0; i < 5; i++) {
      const row = entry(`dm_${i}`, PEER_A, i % 2 === 0 ? 'in' : 'out', clock++)
      expect(files.appendTranscript(PEER_A, row)).toBe(ref.append(PEER_A, row))
    }
    files.flush()

    // Queue an outbound DM, append its transcript row, then cancel it before any attempt.
    const queuedId = 'queued_dm_1'
    files.enqueue({ id: queuedId, peerId: PEER_A, body: 'cancel me', createdAt: clock++ }, OUTBOX_PER_PEER)
    const queuedRow = entry(queuedId, PEER_A, 'out', clock++, 'cancel me')
    expect(files.appendTranscript(PEER_A, queuedRow)).toBe(ref.append(PEER_A, queuedRow))
    files.flush()
    expect(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')).toBe(ref.transcriptText(PEER_A))
    expect(files.durability(PEER_A, queuedId)).toBe('durable')

    expect(files.cancelDm(PEER_A, queuedId, false)).toBe(true)
    ref.cancel(PEER_A, queuedId)
    expect(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')).toBe(ref.transcriptText(PEER_A))
    expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(ref.seenText())
    expect(files.hasSeen(PEER_A, queuedId)).toBe(false)
    expect(files.durability(PEER_A, queuedId)).toBe('absent')

    // A following append reuses the cached prefix and stays byte-identical.
    const next = entry('after_cancel', PEER_A, 'in', clock++)
    expect(files.appendTranscript(PEER_A, next)).toBe(ref.append(PEER_A, next))
    files.flush()
    expect(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')).toBe(ref.transcriptText(PEER_A))
    expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(ref.seenText())
  })

  it('matches array eviction semantics for a loaded seen.json holding duplicates and more than the cap', () => {
    const dir = tempDir()
    const seeded = ['dup', 'x', 'dup', ...Array.from({ length: SEEN_PER_PEER + 10 }, (_, i) => `seed_${i}`)]
    writeFileSync(join(dir, 'seen.json'), JSON.stringify({ version: 2, peers: { [PEER_A]: seeded } }), { mode: 0o600 })
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const refList = [...seeded]

    for (let i = 0; i < 5; i++) {
      const id = `fresh_${i}`
      expect(files.appendTranscript(PEER_A, entry(id, PEER_A, 'in', i + 1))).toBe(true)
      if (!refList.includes(id)) {
        refList.push(id)
        if (refList.length > SEEN_PER_PEER) refList.splice(0, refList.length - SEEN_PER_PEER)
      }
      files.flush()
      expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(
        JSON.stringify({ version: 2, peers: { [PEER_A]: refList } }, null, 2)
      )
    }
    for (const id of refList) expect(files.hasSeen(PEER_A, id)).toBe(true)
    expect(files.hasSeen(PEER_A, 'dup')).toBe(false)
    expect(files.hasSeen(PEER_A, 'seed_0')).toBe(false)
  })

  it('keeps replay lookups exact when a loaded transcript holds duplicate ids and then evicts', () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'transcripts'), { recursive: true })
    const loaded: PeerTranscriptEntry[] = [
      entry('same_id', PEER_A, 'out', 1),
      ...Array.from({ length: TRANSCRIPT_MAX - 2 }, (_, i) => entry(`row_${i}`, PEER_A, 'out', i + 2)),
      entry('same_id', PEER_A, 'out', TRANSCRIPT_MAX + 1)
    ]
    writeFileSync(
      join(dir, 'transcripts', `${PEER_A}.json`),
      JSON.stringify({ version: 1, peerId: PEER_A, messages: loaded }, null, 2),
      { mode: 0o600 }
    )
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    expect(files.hasSeen(PEER_A, 'same_id')).toBe(true)
    expect(files.appendTranscript(PEER_A, entry('same_id', PEER_A, 'out', 99))).toBe(false)

    // First append evicts only the leading `same_id`; the trailing copy still counts as seen.
    expect(files.appendTranscript(PEER_A, entry('push_1', PEER_A, 'out', 100))).toBe(true)
    expect(files.hasSeen(PEER_A, 'same_id')).toBe(true)
    expect(files.hasSeen(PEER_A, 'row_0')).toBe(true)

    // Second append evicts `row_0`; `same_id` still remains at the tail.
    expect(files.appendTranscript(PEER_A, entry('push_2', PEER_A, 'out', 101))).toBe(true)
    expect(files.hasSeen(PEER_A, 'row_0')).toBe(false)
    expect(files.hasSeen(PEER_A, 'same_id')).toBe(true)
    files.flush()
    const onDisk = JSON.parse(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')) as { messages: PeerTranscriptEntry[] }
    expect(onDisk.messages).toHaveLength(TRANSCRIPT_MAX)
    expect(onDisk.messages.at(-1)?.id).toBe('push_2')
  })

  it('persists in-place edits to a live transcript row across append, flush, and reopen', () => {
    const dir = tempDir()
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    for (let i = 0; i < 5; i++) {
      expect(files.appendTranscript(PEER_A, entry(`row_${i}`, PEER_A, i % 2 === 0 ? 'in' : 'out', i + 1))).toBe(true)
    }
    files.flush()

    // `transcript()` hands out live row references; editing one in place must reach disk.
    const live = files.transcript(PEER_A)
    const edited = live.find((message) => message.id === 'row_2')!
    edited.body = 'edited in place'
    edited.at = 999
    const first = live.find((message) => message.id === 'row_0')!
    ;(first as unknown as Record<string, unknown>).tag = 'added-later'

    expect(files.appendTranscript(PEER_A, entry('row_5', PEER_A, 'in', 6))).toBe(true)
    files.flush()

    const expected = [0, 1, 2, 3, 4].map((i) => {
      const row = entry(`row_${i}`, PEER_A, i % 2 === 0 ? 'in' : 'out', i + 1)
      if (i === 2) return { ...row, body: 'edited in place', at: 999 }
      if (i === 0) return Object.assign(row, { tag: 'added-later' })
      return row
    })
    expected.push(entry('row_5', PEER_A, 'in', 6))
    expect(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')).toBe(
      JSON.stringify({ version: 1, peerId: PEER_A, messages: expected }, null, 2)
    )

    const reopened = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const rows = reopened.transcript(PEER_A)
    expect(rows.find((message) => message.id === 'row_2')).toMatchObject({ body: 'edited in place', at: 999 })
    // readTranscript normalizes loaded rows to the five canonical fields, so check the extra key on disk.
    const parsed = JSON.parse(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')) as { messages: Array<Record<string, unknown>> }
    expect(parsed.messages.find((message) => message.id === 'row_0')).toMatchObject({ tag: 'added-later' })

    // A further append after the edit stays byte-identical (the refreshed fragment is reused).
    expect(files.appendTranscript(PEER_A, entry('row_6', PEER_A, 'out', 7))).toBe(true)
    files.flush()
    expect(readFileSync(join(dir, 'transcripts', `${PEER_A}.json`), 'utf8')).toBe(
      JSON.stringify({ version: 1, peerId: PEER_A, messages: [...expected, entry('row_6', PEER_A, 'out', 7)] }, null, 2)
    )
  })

  it('keeps canonical rows cached when one row is non-canonical and stays byte-identical', () => {
    const dir = tempDir()
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    const seeded = Array.from({ length: 40 }, (_, i) => entry(`plain_${i}`, PEER_B, 'in', i + 1))
    for (const row of seeded) expect(files.appendTranscript(PEER_B, row)).toBe(true)
    files.flush()

    // A `toJSON` row receives its array index as the key, exactly like JSON.stringify(messages).
    const withToJson = Object.assign(entry('custom_1', PEER_B, 'in', 100), {
      toJSON(key: string) {
        return { id: 'custom_1', key }
      }
    })
    expect(files.appendTranscript(PEER_B, withToJson)).toBe(true)
    files.flush()
    expect(readFileSync(join(dir, 'transcripts', `${PEER_B}.json`), 'utf8')).toBe(
      JSON.stringify({ version: 1, peerId: PEER_B, messages: [...seeded, withToJson] }, null, 2)
    )

    // Appending another canonical row must not re-serialize the 40 already-cached rows.
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const tail = entry('plain_tail', PEER_B, 'out', 101)
    expect(files.appendTranscript(PEER_B, tail)).toBe(true)
    files.flush()
    const reserialized = seeded.filter((row) => stringifySpy.mock.calls.some(([value]) => value === row))
    stringifySpy.mockRestore()
    expect(reserialized).toEqual([])

    expect(readFileSync(join(dir, 'transcripts', `${PEER_B}.json`), 'utf8')).toBe(
      JSON.stringify({ version: 1, peerId: PEER_B, messages: [...seeded, withToJson, tail] }, null, 2)
    )

    // A `toJSON` returning undefined serializes as null inside the array, matching JSON.stringify.
    const undefinedRow = Object.assign(entry('custom_2', PEER_B, 'in', 102), { toJSON: () => undefined })
    expect(files.appendTranscript(PEER_B, undefinedRow)).toBe(true)
    files.flush()
    expect(readFileSync(join(dir, 'transcripts', `${PEER_B}.json`), 'utf8')).toBe(
      JSON.stringify({ version: 1, peerId: PEER_B, messages: [...seeded, withToJson, tail, undefinedRow] }, null, 2)
    )
  })

  it('recognises legacy v1 seen ids and preserves them across a v2 flush', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'seen.json'), JSON.stringify({ version: 1, ids: ['legacy_1', 'legacy_2'] }), { mode: 0o600 })
    const files = new PeerFiles(dir, { flushDelayMs: 60_000 })
    expect(files.hasSeen(PEER_A, 'legacy_1')).toBe(true)
    expect(files.durability(PEER_A, 'legacy_2')).toBe('durable')
    expect(files.appendTranscript(PEER_A, entry('legacy_1', PEER_A, 'in', 1))).toBe(false)
    expect(files.appendTranscript(PEER_A, entry('modern_1', PEER_A, 'in', 2))).toBe(true)
    files.flush()
    expect(readFileSync(join(dir, 'seen.json'), 'utf8')).toBe(
      JSON.stringify({ version: 2, peers: { [PEER_A]: ['modern_1'] } }, null, 2)
    )
    expect(files.hasSeen(PEER_B, 'legacy_2')).toBe(true)
  })
})
