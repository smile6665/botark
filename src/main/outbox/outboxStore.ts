import { chmodSync } from 'node:fs'
import {
  OUTBOX_MAX_ITEMS,
  OUTBOX_MAX_PER_TARGET,
  normalizeOutboxDocument,
  outboxQueueKey,
  type OutboxAttachment,
  type OutboxDocument,
  type OutboxEnqueueDraft,
  type OutboxItem,
  type OutboxPauseReason,
  type OutboxQueue,
  type OutboxReleaseOutcome,
  type OutboxStateView
} from '@shared/outbox'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'

export interface OutboxStoreOptions {
  filePath: string
  now?: () => number
}

function cloneItem(item: OutboxItem): OutboxItem {
  return {
    ...item,
    target: { ...item.target },
    ...(item.attachments ? { attachments: item.attachments.map((entry) => ({ ...entry })) } : {})
  }
}

function cloneQueue(queue: OutboxQueue): OutboxQueue {
  return {
    ...queue,
    target: { ...queue.target },
    items: queue.items.map(cloneItem),
    ...(queue.paused ? { paused: { ...queue.paused } } : {})
  }
}

export class OutboxStore {
  private readonly filePath: string
  private readonly now: () => number
  private doc: OutboxDocument
  private snapshotCache: OutboxStateView | null = null

  constructor(options: OutboxStoreOptions) {
    this.filePath = options.filePath
    this.now = options.now ?? Date.now
    this.doc = this.load()
  }

  private load(): OutboxDocument {
    const raw = readJsonFile<unknown>(
      this.filePath,
      null,
      (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
    )
    if (raw !== null && process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    return normalizeOutboxDocument(raw, { nowMs: this.now(), recoverInflight: true })
  }

  private persist(): void {
    writeJsonAtomic(this.filePath, this.doc, 0o600)
    this.snapshotCache = null
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private totalItems(): number {
    return this.doc.queues.reduce((sum, queue) => sum + queue.items.length, 0)
  }

  snapshot(): OutboxStateView {
    if (this.snapshotCache) return this.snapshotCache
    this.snapshotCache = { queues: this.doc.queues.map(cloneQueue) }
    return this.snapshotCache
  }

  getQueue(key: string): OutboxQueue | undefined {
    const queue = this.doc.queues.find((candidate) => candidate.key === key)
    return queue ? cloneQueue(queue) : undefined
  }

  findItem(id: string): { queue: OutboxQueue; item: OutboxItem; index: number } | undefined {
    for (const queue of this.doc.queues) {
      const index = queue.items.findIndex((item) => item.id === id)
      if (index >= 0) return { queue: cloneQueue(queue), item: cloneItem(queue.items[index]!), index }
    }
    return undefined
  }

  private findMutable(id: string): { queue: OutboxQueue; item: OutboxItem; index: number } | undefined {
    for (const queue of this.doc.queues) {
      const index = queue.items.findIndex((item) => item.id === id)
      if (index >= 0) return { queue, item: queue.items[index]!, index }
    }
    return undefined
  }

  private pruneQueue(key: string): void {
    const index = this.doc.queues.findIndex((queue) => queue.key === key)
    if (index >= 0 && this.doc.queues[index]!.items.length === 0) this.doc.queues.splice(index, 1)
  }

  enqueue(draft: OutboxEnqueueDraft): OutboxItem {
    const existing = this.findMutable(draft.id)
    if (existing) {
      if (existing.item.text !== draft.text || outboxQueueKey(existing.item.target) !== outboxQueueKey(draft.target)) {
        throw new Error('Outbox item id already exists with different content')
      }
      return cloneItem(existing.item)
    }
    if (this.totalItems() >= OUTBOX_MAX_ITEMS) {
      throw new Error(`Maximum of ${OUTBOX_MAX_ITEMS} queued follow-ups reached`)
    }
    const key = outboxQueueKey(draft.target)
    let queue = this.doc.queues.find((candidate) => candidate.key === key)
    if (queue && queue.items.length >= OUTBOX_MAX_PER_TARGET) {
      throw new Error(`Maximum of ${OUTBOX_MAX_PER_TARGET} queued follow-ups per target reached`)
    }
    const nowIso = this.nowIso()
    if (!queue) {
      queue = {
        key,
        target: { ...draft.target },
        items: [],
        ...(draft.paused ? { paused: { reason: 'manual', at: nowIso } } : {})
      }
      this.doc.queues.push(queue)
    }
    const { paused: _paused, ...fields } = draft
    const item: OutboxItem = {
      ...fields,
      target: { ...draft.target },
      ...(draft.attachments ? { attachments: draft.attachments.map((entry) => ({ ...entry })) } : {}),
      status: queue.items.length === 0 && queue.paused ? 'paused' : 'queued',
      createdAt: nowIso,
      updatedAt: nowIso
    }
    queue.items.push(item)
    this.persist()
    return cloneItem(item)
  }

  update(id: string, text: string, attachments?: OutboxAttachment[]): OutboxItem {
    const found = this.findMutable(id)
    if (!found) throw new Error('Queued follow-up not found')
    if (found.item.status === 'sending') throw new Error('Cannot edit a follow-up while it is sending')
    const next: OutboxItem = {
      ...found.item,
      text,
      ...(attachments !== undefined
        ? { attachments: attachments.length ? attachments.map((entry) => ({ ...entry })) : undefined }
        : {}),
      status: found.item.status === 'error' ? 'paused' : found.item.status,
      lastError: undefined,
      updatedAt: this.nowIso()
    }
    found.queue.items[found.index] = next
    this.persist()
    return cloneItem(next)
  }

  delete(id: string): boolean {
    const found = this.findMutable(id)
    if (!found) return false
    if (found.item.status === 'sending') throw new Error('Cannot delete a follow-up while it is sending')
    found.queue.items.splice(found.index, 1)
    this.pruneQueue(found.queue.key)
    this.persist()
    return true
  }

  move(id: string, direction: 'up' | 'down'): OutboxQueue {
    const found = this.findMutable(id)
    if (!found) throw new Error('Queued follow-up not found')
    if (found.item.status === 'sending') throw new Error('Cannot reorder a follow-up while it is sending')
    const targetIndex = direction === 'up' ? found.index - 1 : found.index + 1
    if (targetIndex >= 0 && targetIndex < found.queue.items.length) {
      const neighbour = found.queue.items[targetIndex]!
      if (neighbour.status !== 'sending') {
        found.queue.items[found.index] = neighbour
        found.queue.items[targetIndex] = { ...found.item, updatedAt: this.nowIso() }
        this.persist()
      }
    }
    return cloneQueue(found.queue)
  }

  sendNow(id: string): OutboxItem {
    const found = this.findMutable(id)
    if (!found) throw new Error('Queued follow-up not found')
    if (found.item.status === 'sending') return cloneItem(found.item)
    found.queue.items.splice(found.index, 1)
    const next: OutboxItem = {
      ...found.item,
      status: 'queued',
      lastError: undefined,
      updatedAt: this.nowIso()
    }
    found.queue.items.unshift(next)
    found.queue.paused = undefined
    this.persist()
    return cloneItem(next)
  }

  rebindSession(key: string, ids: readonly string[], sessionId: string): void {
    const queue = this.doc.queues.find((candidate) => candidate.key === key && candidate.target.kind === 'bot')
    if (!queue) return
    const idSet = new Set(ids)
    const nowIso = this.nowIso()
    let changed = false
    queue.items = queue.items.map((item) => {
      if (item.status === 'sending' || item.target.kind !== 'bot' || item.target.sessionId || !idSet.has(item.id)) {
        return item
      }
      changed = true
      return { ...item, target: { ...item.target, sessionId }, updatedAt: nowIso }
    })
    if (changed) this.persist()
  }

  claim(id: string): OutboxItem | null {
    const found = this.findMutable(id)
    if (!found || found.index !== 0 || found.queue.paused || found.item.status !== 'queued') return null
    const next: OutboxItem = {
      ...found.item,
      status: 'sending',
      acknowledged: undefined,
      lastError: undefined,
      updatedAt: this.nowIso()
    }
    found.queue.items[0] = next
    this.persist()
    return cloneItem(next)
  }

  ack(id: string): OutboxItem | null {
    const found = this.findMutable(id)
    if (!found || found.item.status !== 'sending' || found.item.acknowledged) return found ? cloneItem(found.item) : null
    const next: OutboxItem = { ...found.item, acknowledged: true, updatedAt: this.nowIso() }
    found.queue.items[found.index] = next
    this.persist()
    return cloneItem(next)
  }

  release(id: string, input: { outcome: OutboxReleaseOutcome; error?: string; reason?: OutboxPauseReason }): void {
    const found = this.findMutable(id)
    if (!found) return
    const { queue, item, index } = found
    if (item.status !== 'sending' && input.outcome !== 'failed' && input.outcome !== 'stopped') return
    if (input.outcome === 'delivered' || item.acknowledged) {
      queue.items.splice(index, 1)
      this.pruneQueue(queue.key)
      this.persist()
      return
    }
    const nowIso = this.nowIso()
    if (input.outcome === 'requeue') {
      queue.items[index] = { ...item, status: 'queued', acknowledged: undefined, lastError: undefined, updatedAt: nowIso }
      this.persist()
      return
    }
    const reason: OutboxPauseReason = input.reason ?? (input.outcome === 'stopped' ? 'stopped' : 'adapter-error')
    queue.items[index] = {
      ...item,
      status: input.outcome === 'stopped' ? 'paused' : 'error',
      ...(reason === 'delivery-unconfirmed' ? { deliveryUnconfirmed: true } : {}),
      acknowledged: undefined,
      ...(input.error ? { lastError: input.error } : {}),
      updatedAt: nowIso
    }
    queue.paused = { reason, ...(input.error ? { detail: input.error } : {}), at: nowIso }
    this.persist()
  }

  pause(key: string, reason: OutboxPauseReason, detail?: string): void {
    const queue = this.doc.queues.find((candidate) => candidate.key === key)
    if (!queue) return
    this.pauseMutable(queue, reason, detail)
    this.persist()
  }

  private pauseMutable(queue: OutboxQueue, reason: OutboxPauseReason, detail?: string): void {
    const nowIso = this.nowIso()
    queue.paused = { reason, ...(detail ? { detail } : {}), at: nowIso }
    const head = queue.items[0]
    if (head && head.status !== 'sending') {
      queue.items[0] = {
        ...head,
        status: (reason === 'auth' || reason === 'adapter-error') && detail ? 'error' : head.status === 'error' ? 'error' : 'paused',
        ...(detail ? { lastError: detail } : {}),
        updatedAt: nowIso
      }
    }
  }

  resume(key: string): void {
    const queue = this.doc.queues.find((candidate) => candidate.key === key)
    if (!queue || !queue.paused || queue.items[0]?.deliveryUnconfirmed) return
    queue.paused = undefined
    const head = queue.items[0]
    if (head && (head.status === 'paused' || head.status === 'error')) {
      queue.items[0] = { ...head, status: 'queued', lastError: undefined, updatedAt: this.nowIso() }
    }
    this.persist()
  }

  pauseRoom(roomId: string, reason: OutboxPauseReason, detail?: string): void {
    let changed = false
    for (const queue of this.doc.queues) {
      if (queue.target.kind !== 'room-member' || queue.target.roomId !== roomId) continue
      this.pauseMutable(queue, reason, detail)
      changed = true
    }
    if (changed) this.persist()
  }

  clearRoom(roomId: string): void {
    let changed = false
    for (let i = this.doc.queues.length - 1; i >= 0; i--) {
      const queue = this.doc.queues[i]!
      if (queue.target.kind !== 'room-member' || queue.target.roomId !== roomId) continue
      const kept = queue.items.filter((item) => item.status === 'sending')
      if (kept.length !== queue.items.length) changed = true
      if (kept.length === 0) this.doc.queues.splice(i, 1)
      else queue.items = kept
    }
    if (changed) this.persist()
  }

  /**
   * Renderer started reloading or crashed: an ACKed item was already accepted
   * by the adapter and must never be re-sent; an unACKed in-flight item has
   * unknown delivery and recovers to `paused` (never auto-fired blindly).
   */
  rendererUnavailable(): void {
    let changed = false
    const nowIso = this.nowIso()
    for (const queue of this.doc.queues) {
      for (let i = queue.items.length - 1; i >= 0; i--) {
        const item = queue.items[i]!
        if (item.status !== 'sending') continue
        changed = true
        if (item.acknowledged) {
          queue.items.splice(i, 1)
        } else {
          queue.items[i] = {
            ...item,
            status: 'paused',
            acknowledged: undefined,
            lastError: 'Sending was interrupted before delivery was confirmed',
            updatedAt: nowIso
          }
          queue.paused = { reason: 'interrupted', at: nowIso }
        }
      }
    }
    for (let i = this.doc.queues.length - 1; i >= 0; i--) {
      if (this.doc.queues[i]!.items.length === 0) this.doc.queues.splice(i, 1)
    }
    if (changed) this.persist()
  }
}
