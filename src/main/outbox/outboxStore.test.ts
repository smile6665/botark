import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { outboxQueueKey, type OutboxEnqueueDraft } from '@shared/outbox'
import { OutboxStore } from './outboxStore'

const NOW = Date.parse('2026-06-15T08:00:00.000Z')
const target = { kind: 'bot' as const, botId: 'bot-1', accountId: 'acc-1', sessionId: 'sess-1' }

function draft(id: string, text: string, overrides: Partial<OutboxEnqueueDraft> = {}): OutboxEnqueueDraft {
  return { id, target, text, ...overrides }
}

describe('OutboxStore', () => {
  let dir: string
  let filePath: string
  let now: number

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-outbox-store-'))
    filePath = join(dir, 'outbox.json')
    now = NOW
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps an unconfirmed item paused across reload and normal resume', () => {
    const store = new OutboxStore({ filePath })
    const key = outboxQueueKey(target)
    store.enqueue(draft('out_1', 'test'))
    store.claim('out_1')
    store.release('out_1', { outcome: 'failed', reason: 'delivery-unconfirmed' })
    const restored = new OutboxStore({ filePath })
    restored.resume(key)
    expect(restored.claim('out_1')).toBeNull()
    expect(restored.getQueue(key)?.items[0]?.deliveryUnconfirmed).toBe(true)
    restored.sendNow('out_1')
    expect(restored.claim('out_1')?.status).toBe('sending')
  })

  it('persists atomically with 0600 permissions and reloads queued follow-ups with attachments', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    const created = store.enqueue(
      draft('out_1', 'Summarize this', {
        attachments: [{ id: 'a1', name: 'spec.md', size: 12, mimeType: 'text/markdown', dataBase64: 'aGVsbG8=' }]
      })
    )
    expect(created.status).toBe('queued')
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number; queues: unknown[] }
    expect(onDisk.version).toBe(1)
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])

    const reloaded = new OutboxStore({ filePath, now: () => now })
    expect(reloaded.snapshot().queues[0]?.items[0]).toEqual(created)
  })

  it('hardens loose permissions on load and moves corrupt JSON aside', () => {
    writeFileSync(filePath, JSON.stringify({ version: 1, queues: [] }), { mode: 0o644 })
    new OutboxStore({ filePath, now: () => now })
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    writeFileSync(filePath, '{broken')
    const corrupt = new OutboxStore({ filePath, now: () => now })
    expect(corrupt.snapshot().queues).toEqual([])
    expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(true)
  })

  it('dedupes enqueue by client idempotency key and rejects conflicting reuse', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    const first = store.enqueue(draft('out_same', 'Hello'))
    const second = store.enqueue(draft('out_same', 'Hello'))
    expect(second).toEqual(first)
    expect(store.snapshot().queues[0]?.items).toHaveLength(1)
    expect(() => store.enqueue(draft('out_same', 'Different text'))).toThrow(/already exists/i)
  })

  it('supports edit, delete, and move up/down within a target queue', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    store.enqueue(draft('out_1', 'First'))
    store.enqueue(draft('out_2', 'Second'))
    store.enqueue(draft('out_3', 'Third'))
    const key = outboxQueueKey(target)

    now += 1000
    const edited = store.update('out_2', 'Second (edited)')
    expect(edited.text).toBe('Second (edited)')
    expect(edited.updatedAt).toBe(new Date(now).toISOString())

    store.move('out_3', 'up')
    expect(store.getQueue(key)?.items.map((i) => i.id)).toEqual(['out_1', 'out_3', 'out_2'])
    store.move('out_1', 'down')
    expect(store.getQueue(key)?.items.map((i) => i.id)).toEqual(['out_3', 'out_1', 'out_2'])

    expect(store.delete('out_1')).toBe(true)
    expect(store.getQueue(key)?.items.map((i) => i.id)).toEqual(['out_3', 'out_2'])
  })

  it('claims only an unpaused head item, persists sending before ACK, and releases outcomes safely', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    store.enqueue(draft('out_1', 'First'))
    store.enqueue(draft('out_2', 'Second'))
    const key = outboxQueueKey(target)

    expect(store.claim('out_2')).toBeNull()
    const claimed = store.claim('out_1')
    expect(claimed?.status).toBe('sending')
    expect(store.claim('out_1')).toBeNull()
    expect(() => store.update('out_1', 'nope')).toThrow(/sending/i)

    store.ack('out_1')
    expect(store.findItem('out_1')?.item.acknowledged).toBe(true)
    store.release('out_1', { outcome: 'delivered' })
    expect(store.getQueue(key)?.items.map((i) => i.id)).toEqual(['out_2'])

    store.claim('out_2')
    store.release('out_2', { outcome: 'requeue' })
    expect(store.getQueue(key)?.paused).toBeUndefined()
    expect(store.findItem('out_2')?.item.status).toBe('queued')

    store.claim('out_2')
    store.release('out_2', { outcome: 'failed', error: 'HTTP 401 Unauthorized', reason: 'auth' })
    expect(store.findItem('out_2')?.item.status).toBe('error')
    expect(store.findItem('out_2')?.item.lastError).toBe('HTTP 401 Unauthorized')
    expect(store.getQueue(key)?.paused?.reason).toBe('auth')
    expect(store.claim('out_2')).toBeNull()

    store.resume(key)
    expect(store.getQueue(key)?.paused).toBeUndefined()
    expect(store.findItem('out_2')?.item.status).toBe('queued')
  })

  it('pauses on explicit stop and supports Send now to promote and unpause an item', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    store.enqueue(draft('out_1', 'First'))
    store.enqueue(draft('out_2', 'Urgent'))
    const key = outboxQueueKey(target)

    store.pause(key, 'stopped')
    expect(store.claim('out_1')).toBeNull()
    expect(store.findItem('out_1')?.item.status).toBe('paused')

    store.sendNow('out_2')
    expect(store.getQueue(key)?.paused).toBeUndefined()
    expect(store.getQueue(key)?.items.map((i) => i.id)).toEqual(['out_2', 'out_1'])
    expect(store.claim('out_2')?.status).toBe('sending')
  })

  it('recovers sending items on renderer reload without double-sending accepted sends', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    store.enqueue(draft('out_unacked', 'Maybe sent'))
    store.enqueue(
      draft('out_queued', 'Other bot', { target: { kind: 'bot', botId: 'bot-2', accountId: 'acc-2' } })
    )
    store.enqueue(
      draft('out_acked', 'Accepted', { target: { kind: 'bot', botId: 'bot-3', accountId: 'acc-3' } })
    )

    store.claim('out_unacked')
    store.claim('out_acked')
    store.ack('out_acked')

    store.rendererUnavailable()

    expect(store.findItem('out_acked')).toBeUndefined()
    expect(store.findItem('out_unacked')?.item.status).toBe('paused')
    expect(store.getQueue(outboxQueueKey(target))?.paused?.reason).toBe('interrupted')
    expect(store.getQueue('bot:bot-2:acc-2')?.paused).toBeUndefined()
    expect(store.findItem('out_queued')?.item.status).toBe('queued')
  })

  it('pauses or clears all room-member queues for a stopped room', () => {
    const store = new OutboxStore({ filePath, now: () => now })
    store.enqueue(draft('r_1', '@A turn', { target: { kind: 'room-member', roomId: 'room-1', memberBotId: 'bot-a' } }))
    store.enqueue(draft('r_2', '@B turn', { target: { kind: 'room-member', roomId: 'room-1', memberBotId: 'bot-b' } }))
    store.enqueue(draft('b_1', '1:1 follow-up'))

    store.pauseRoom('room-1', 'room-stopped')
    expect(store.getQueue('room:room-1:bot-a')?.paused?.reason).toBe('room-stopped')
    expect(store.getQueue('room:room-1:bot-b')?.paused?.reason).toBe('room-stopped')
    expect(store.getQueue(outboxQueueKey(target))?.paused).toBeUndefined()

    store.clearRoom('room-1')
    expect(store.getQueue('room:room-1:bot-a')).toBeUndefined()
    expect(store.getQueue('room:room-1:bot-b')).toBeUndefined()
    expect(store.getQueue(outboxQueueKey(target))?.items).toHaveLength(1)
  })
})
