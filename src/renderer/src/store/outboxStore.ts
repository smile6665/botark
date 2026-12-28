import { create } from 'zustand'
import {
  outboxQueueKey,
  sanitizeOutboxStateView,
  validateOutboxEnqueueDraft,
  type OutboxAttachment,
  type OutboxEnqueueDraft,
  type OutboxItem,
  type OutboxPauseReason,
  type OutboxQueue,
  type OutboxReleaseOutcome,
  type OutboxRequest,
  type OutboxStateView
} from '@shared/outbox'
import { getBridge } from '@/lib/bridge'

export const EMPTY_OUTBOX_ITEMS: readonly OutboxItem[] = Object.freeze([])
export const EMPTY_ROOM_OUTBOX_QUEUES: readonly OutboxQueue[] = Object.freeze([])

type QueuesMap = Record<string, OutboxQueue>

export interface OutboxStoreState {
  available: boolean
  hydrated: boolean
  queues: QueuesMap
  /** Ephemeral ids explicitly requested via Send now (bypasses busy gate once). */
  forceSendIds: ReadonlySet<string>
  error: string | null
  applyState: (view: OutboxStateView) => void
  refresh: () => Promise<void>
  enqueue: (draft: OutboxEnqueueDraft, meta?: { draftEpoch?: number }) => Promise<OutboxItem | null>
  update: (id: string, text: string, attachments?: OutboxAttachment[]) => Promise<void>
  remove: (id: string) => Promise<void>
  move: (id: string, direction: 'up' | 'down') => Promise<void>
  sendNow: (id: string) => Promise<void>
  isForceSend: (id: string) => boolean
  rebindDraftSession: (botId: string, accountId: string, expectedEpoch: number, sessionId: string) => Promise<void>
  getDraftEpoch: (id: string) => number | undefined
  resetDraftTrackingForTests: () => void
  claim: (id: string) => Promise<OutboxItem | null>
  ack: (id: string) => Promise<void>
  release: (id: string, outcome: OutboxReleaseOutcome, opts?: { error?: string; reason?: OutboxPauseReason }) => Promise<void>
  pause: (key: string, reason: OutboxPauseReason, detail?: string) => Promise<void>
  resume: (key: string) => Promise<void>
  pauseRoom: (roomId: string, reason: OutboxPauseReason, detail?: string) => Promise<void>
  clearRoom: (roomId: string) => Promise<void>
  clearForceSend: (id: string) => void
}

const roomQueuesCache = new WeakMap<QueuesMap, Map<string, readonly OutboxQueue[]>>()
const draftEpochByItemId = new Map<string, number>()

function roomQueuesFor(queues: QueuesMap, roomId: string): readonly OutboxQueue[] {
  let byRoom = roomQueuesCache.get(queues)
  if (!byRoom) {
    byRoom = new Map()
    roomQueuesCache.set(queues, byRoom)
  }
  const cached = byRoom.get(roomId)
  if (cached) return cached
  const prefix = `room:${roomId}:`
  const list = Object.values(queues).filter((queue) => queue.key.startsWith(prefix))
  const frozen = list.length > 0 ? Object.freeze(list) : EMPTY_ROOM_OUTBOX_QUEUES
  byRoom.set(roomId, frozen)
  return frozen
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

let requestChain: Promise<unknown> = Promise.resolve()

function applyMemoryRequest(request: OutboxRequest): OutboxStateView {
  const queues = Object.values(useOutboxStore.getState().queues).map((queue) => ({
    ...queue,
    target: { ...queue.target },
    items: queue.items.map((item) => ({ ...item, target: { ...item.target } })),
    ...(queue.paused ? { paused: { ...queue.paused } } : {})
  }))
  const nowIso = new Date().toISOString()
  const find = (id: string) => {
    for (const queue of queues) {
      const index = queue.items.findIndex((item) => item.id === id)
      if (index >= 0) return { queue, item: queue.items[index]!, index }
    }
    return undefined
  }
  const prune = () => {
    for (let i = queues.length - 1; i >= 0; i--) {
      if (queues[i]!.items.length === 0) queues.splice(i, 1)
    }
  }
  switch (request.op) {
    case 'list':
    case 'rendererReady':
      break
    case 'enqueue': {
      const { draft } = request
      if (!find(draft.id)) {
        const key = outboxQueueKey(draft.target)
        let queue = queues.find((candidate) => candidate.key === key)
        if (!queue) {
          queue = {
            key,
            target: draft.target,
            items: [],
            ...(draft.paused ? { paused: { reason: 'manual', at: nowIso } } : {})
          }
          queues.push(queue)
        }
        const { paused: _paused, ...fields } = draft
        queue.items.push({
          ...fields,
          status: queue.items.length === 0 && queue.paused ? 'paused' : 'queued',
          createdAt: nowIso,
          updatedAt: nowIso
        })
      }
      break
    }
    case 'update': {
      const found = find(request.id)
      if (found && found.item.status !== 'sending') {
        found.queue.items[found.index] = {
          ...found.item,
          text: request.text,
          ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
          status: found.item.status === 'error' ? 'paused' : found.item.status,
          lastError: undefined,
          updatedAt: nowIso
        }
      }
      break
    }
    case 'delete': {
      const found = find(request.id)
      if (found && found.item.status !== 'sending') {
        found.queue.items.splice(found.index, 1)
        prune()
      }
      break
    }
    case 'move': {
      const found = find(request.id)
      if (found && found.item.status !== 'sending') {
        const targetIndex = request.direction === 'up' ? found.index - 1 : found.index + 1
        const neighbour = found.queue.items[targetIndex]
        if (neighbour && neighbour.status !== 'sending') {
          found.queue.items[found.index] = neighbour
          found.queue.items[targetIndex] = { ...found.item, updatedAt: nowIso }
        }
      }
      break
    }
    case 'sendNow': {
      const found = find(request.id)
      if (found && found.item.status !== 'sending') {
        found.queue.items.splice(found.index, 1)
        found.queue.items.unshift({ ...found.item, status: 'queued', lastError: undefined, updatedAt: nowIso })
        found.queue.paused = undefined
      }
      break
    }
    case 'rebindSession': {
      const queue = queues.find((candidate) => candidate.key === request.key && candidate.target.kind === 'bot')
      if (queue) {
        const ids = new Set(request.ids)
        queue.items = queue.items.map((item) =>
          item.status !== 'sending' && item.target.kind === 'bot' && !item.target.sessionId && ids.has(item.id)
            ? { ...item, target: { ...item.target, sessionId: request.sessionId }, updatedAt: nowIso }
            : item
        )
      }
      break
    }
    case 'claim': {
      const found = find(request.id)
      if (found && found.index === 0 && !found.queue.paused && found.item.status === 'queued') {
        found.queue.items[0] = { ...found.item, status: 'sending', acknowledged: undefined, updatedAt: nowIso }
      }
      break
    }
    case 'ack': {
      const found = find(request.id)
      if (found && found.item.status === 'sending') {
        found.queue.items[found.index] = { ...found.item, acknowledged: true, updatedAt: nowIso }
      }
      break
    }
    case 'release': {
      const found = find(request.id)
      if (found) {
        if (request.outcome === 'delivered' || found.item.acknowledged) {
          found.queue.items.splice(found.index, 1)
          prune()
        } else if (request.outcome === 'requeue') {
          found.queue.items[found.index] = {
            ...found.item,
            status: 'queued',
            acknowledged: undefined,
            lastError: undefined,
            updatedAt: nowIso
          }
        } else {
          const reason = request.reason ?? (request.outcome === 'stopped' ? 'stopped' : 'adapter-error')
          found.queue.items[found.index] = {
            ...found.item,
            status: request.outcome === 'stopped' ? 'paused' : 'error',
            ...(reason === 'delivery-unconfirmed' ? { deliveryUnconfirmed: true } : {}),
            acknowledged: undefined,
            ...(request.error ? { lastError: request.error } : {}),
            updatedAt: nowIso
          }
          found.queue.paused = { reason, ...(request.error ? { detail: request.error } : {}), at: nowIso }
        }
      }
      break
    }
    case 'pause': {
      const queue = queues.find((candidate) => candidate.key === request.key)
      if (queue) {
        queue.paused = { reason: request.reason, ...(request.detail ? { detail: request.detail } : {}), at: nowIso }
        const head = queue.items[0]
        if (head && head.status !== 'sending') {
          queue.items[0] = {
            ...head,
            status: (request.reason === 'auth' || request.reason === 'adapter-error') && request.detail ? 'error' : 'paused',
            ...(request.detail ? { lastError: request.detail } : {}),
            updatedAt: nowIso
          }
        }
      }
      break
    }
    case 'resume': {
      const queue = queues.find((candidate) => candidate.key === request.key)
      if (queue && !queue.items[0]?.deliveryUnconfirmed) {
        queue.paused = undefined
        const head = queue.items[0]
        if (head && (head.status === 'paused' || head.status === 'error')) {
          queue.items[0] = { ...head, status: 'queued', lastError: undefined, updatedAt: nowIso }
        }
      }
      break
    }
    case 'pauseRoom': {
      for (const queue of queues) {
        if (queue.target.kind !== 'room-member' || queue.target.roomId !== request.roomId) continue
        queue.paused = { reason: request.reason, ...(request.detail ? { detail: request.detail } : {}), at: nowIso }
        const head = queue.items[0]
        if (head && head.status !== 'sending') queue.items[0] = { ...head, status: 'paused', updatedAt: nowIso }
      }
      break
    }
    case 'clearRoom': {
      for (let i = queues.length - 1; i >= 0; i--) {
        const queue = queues[i]!
        if (queue.target.kind !== 'room-member' || queue.target.roomId !== request.roomId) continue
        queue.items = queue.items.filter((item) => item.status === 'sending')
        if (queue.items.length === 0) queues.splice(i, 1)
      }
      break
    }
  }
  return { queues }
}

function dispatchRequest(request: OutboxRequest): Promise<OutboxStateView> {
  const bridge = getBridge()?.outbox
  // Evaluate memory-mode mutations inside the serialized chain so each reads the state committed by the prior mutate.
  const execute = () => (bridge ? bridge.request(request) : applyMemoryRequest(request))
  const run = requestChain.then(execute, execute)
  requestChain = run.catch(() => undefined)
  return run
}

export const useOutboxStore = create<OutboxStoreState>()((set, get) => {
  const mutate = async (request: OutboxRequest): Promise<OutboxStateView> => {
    set({ error: null })
    try {
      const view = await dispatchRequest(request)
      get().applyState(view)
      return view
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      set({ error: message })
      throw error
    }
  }

  return {
    available: Boolean(getBridge()?.outbox),
    hydrated: false,
    queues: Object.create(null) as QueuesMap,
    forceSendIds: new Set<string>(),
    error: null,

    applyState: (view) => {
      const safe = sanitizeOutboxStateView(view)
      if (!safe) return
      const prev = get().queues
      let sameCount = Object.keys(prev).length === safe.queues.length
      const next: QueuesMap = Object.create(null) as QueuesMap
      const liveIds = new Set<string>()
      for (const queue of safe.queues) {
        for (const item of queue.items) {
          liveIds.add(item.id)
          if (item.draftEpoch !== undefined) draftEpochByItemId.set(item.id, item.draftEpoch)
        }
        const existing = Object.hasOwn(prev, queue.key) ? prev[queue.key] : undefined
        if (existing && sameJson(existing, queue)) {
          next[queue.key] = existing
        } else {
          next[queue.key] = queue
          sameCount = false
        }
      }
      for (const id of draftEpochByItemId.keys()) {
        if (!liveIds.has(id)) draftEpochByItemId.delete(id)
      }
      set({
        available: true,
        hydrated: true,
        queues: sameCount ? prev : next
      })
    },

    refresh: async () => {
      try {
        await mutate({ op: 'list' })
      } catch {
        /* recorded in error */
      }
    },

    enqueue: async (raw, meta) => {
      const withEpoch =
        meta?.draftEpoch !== undefined && raw.draftEpoch === undefined
          ? { ...raw, draftEpoch: meta.draftEpoch }
          : raw
      const validated = validateOutboxEnqueueDraft(withEpoch)
      if (!validated.ok) throw new Error(validated.error)
      const before = await mutate({ op: 'enqueue', draft: validated.value })
      if (validated.value.draftEpoch !== undefined) {
        draftEpochByItemId.set(validated.value.id, validated.value.draftEpoch)
      }
      for (const queue of before.queues) {
        const found = queue.items.find((item) => item.id === validated.value.id)
        if (found) return found
      }
      return null
    },

    update: async (id, text, attachments) => {
      await mutate({ op: 'update', id, text, ...(attachments !== undefined ? { attachments } : {}) })
    },

    remove: async (id) => {
      await mutate({ op: 'delete', id })
    },

    move: async (id, direction) => {
      await mutate({ op: 'move', id, direction })
    },

    sendNow: async (id) => {
      set((state) => ({ forceSendIds: new Set(state.forceSendIds).add(id) }))
      try {
        await mutate({ op: 'sendNow', id })
      } catch (error) {
        get().clearForceSend(id)
        throw error
      }
    },

    isForceSend: (id) => get().forceSendIds.has(id),

    getDraftEpoch: (id) => draftEpochByItemId.get(id),

    resetDraftTrackingForTests: () => {
      draftEpochByItemId.clear()
    },

    rebindDraftSession: async (botId, accountId, expectedEpoch, sessionId) => {
      const key = outboxQueueKey({ kind: 'bot', botId, accountId })
      const queue = Object.hasOwn(get().queues, key) ? get().queues[key] : undefined
      if (!queue) return
      const ids = queue.items
        .filter(
          (item) =>
            item.status !== 'sending' &&
            item.target.kind === 'bot' &&
            !item.target.sessionId &&
            (draftEpochByItemId.get(item.id) ?? item.draftEpoch) === expectedEpoch
        )
        .map((item) => item.id)
      if (ids.length === 0) return
      await mutate({ op: 'rebindSession', key, ids, sessionId })
    },

    claim: async (id) => {
      const view = await mutate({ op: 'claim', id })
      for (const queue of view.queues) {
        const item = queue.items.find((candidate) => candidate.id === id)
        if (item) return item.status === 'sending' ? item : null
      }
      return null
    },

    ack: async (id) => {
      await mutate({ op: 'ack', id })
    },

    release: async (id, outcome, opts) => {
      await mutate({
        op: 'release',
        id,
        outcome,
        ...(opts?.error ? { error: opts.error } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {})
      })
    },

    pause: async (key, reason, detail) => {
      await mutate({ op: 'pause', key, reason, ...(detail ? { detail } : {}) })
    },

    resume: async (key) => {
      await mutate({ op: 'resume', key })
    },

    pauseRoom: async (roomId, reason, detail) => {
      await mutate({ op: 'pauseRoom', roomId, reason, ...(detail ? { detail } : {}) })
    },

    clearRoom: async (roomId) => {
      await mutate({ op: 'clearRoom', roomId })
    },

    clearForceSend: (id) =>
      set((state) => {
        if (!state.forceSendIds.has(id)) return state
        const next = new Set(state.forceSendIds)
        next.delete(id)
        return { forceSendIds: next }
      })
  }
})

export const selectOutboxQueue =
  (key: string) =>
  (state: Pick<OutboxStoreState, 'queues'>): OutboxQueue | undefined =>
    Object.hasOwn(state.queues, key) ? state.queues[key] : undefined

export const selectOutboxItems =
  (key: string) =>
  (state: Pick<OutboxStoreState, 'queues'>): readonly OutboxItem[] =>
    Object.hasOwn(state.queues, key) && state.queues[key]!.items.length > 0
      ? state.queues[key]!.items
      : EMPTY_OUTBOX_ITEMS

export const selectRoomOutboxQueues =
  (roomId: string) =>
  (state: Pick<OutboxStoreState, 'queues'>): readonly OutboxQueue[] =>
    roomQueuesFor(state.queues, roomId)
