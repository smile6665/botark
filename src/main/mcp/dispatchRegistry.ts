import { randomUUID } from 'node:crypto'
import { canonicalDispatchTargetId, isDispatchBotTarget, type DispatchAgentTarget } from '@shared/dispatchMcp'

export type DispatchTaskStatus = 'running' | 'completed' | 'failed'

export interface DispatchTaskRecord {
  taskId: string
  /** Canonical allowlist target id (`acc:agent`, `bot:<platform>:<acc>`, `room:<roomId>`, or `session:meta-muse:<acc>:<sid>`). */
  targetId: string
  accountId?: string
  agentId?: string
  /** Owning token id; tasks are only visible to the token that created them. */
  tokenId?: string
  status: DispatchTaskStatus
  createdAtMs: number
  updatedAtMs: number
  expiresAtMs: number
  result?: string
  error?: string
  /** Machine-readable failure code (e.g. `session_busy`, `session_not_found`). */
  errorCode?: string
}

export interface DispatchTaskView {
  task_id: string
  status: DispatchTaskStatus
  result?: string
  error?: string
  error_code?: string
}

export const DISPATCH_TASK_TTL_MS = 60 * 60 * 1000
export const DISPATCH_TASK_MAX_ENTRIES = 100

function isTerminal(status: DispatchTaskStatus): boolean {
  return status === 'completed' || status === 'failed'
}

/**
 * Bounded, in-memory registry for delegated tasks. Entries expire after `ttlMs`
 * (default 1 hour); when full, expired entries are pruned first, then the oldest
 * terminal entry, and finally the oldest running entry.
 */
export class DispatchTaskRegistry {
  private readonly entries = new Map<string, DispatchTaskRecord>()

  constructor(
    private readonly opts: {
      ttlMs?: number
      maxEntries?: number
      now?: () => number
    } = {}
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  prune(): void {
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs <= now) this.entries.delete(id)
    }
  }

  create(
    target: DispatchAgentTarget,
    taskId: string = randomUUID(),
    tokenId?: string
  ): DispatchTaskRecord {
    this.prune()
    const max = this.opts.maxEntries ?? DISPATCH_TASK_MAX_ENTRIES
    if (max < 1) throw new Error('Task registry capacity must be positive')
    while (this.entries.size >= max) {
      const oldestTerminal = [...this.entries.values()].find((entry) => isTerminal(entry.status))
      const oldest = oldestTerminal ?? this.entries.values().next().value
      if (!oldest) break
      this.entries.delete(oldest.taskId)
    }
    const now = this.now()
    const accountId = target.kind === 'room' ? undefined : target.accountId
    const agentId = isDispatchBotTarget(target) ? target.agentId : undefined
    const record: DispatchTaskRecord = {
      taskId,
      targetId: canonicalDispatchTargetId(target),
      ...(accountId ? { accountId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(tokenId ? { tokenId } : {}),
      status: 'running',
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: now + (this.opts.ttlMs ?? DISPATCH_TASK_TTL_MS)
    }
    this.entries.set(taskId, record)
    return record
  }

  get(taskId: string): DispatchTaskRecord | undefined {
    const entry = this.entries.get(taskId)
    if (!entry) return undefined
    if (entry.expiresAtMs <= this.now()) {
      this.entries.delete(taskId)
      return undefined
    }
    return entry
  }

  complete(taskId: string, result: string): DispatchTaskRecord | undefined {
    const entry = this.get(taskId)
    if (!entry) return undefined
    entry.status = 'completed'
    entry.result = result.length > 200_000 ? `${result.slice(0, 200_000)}\n… (truncated)` : result
    entry.updatedAtMs = this.now()
    return entry
  }

  fail(taskId: string, error: string, errorCode?: string): DispatchTaskRecord | undefined {
    const entry = this.get(taskId)
    if (!entry) return undefined
    entry.status = 'failed'
    entry.error = error
    if (errorCode) entry.errorCode = errorCode.slice(0, 80)
    entry.updatedAtMs = this.now()
    return entry
  }

  view(taskId: string): DispatchTaskView | undefined {
    const entry = this.get(taskId)
    if (!entry) return undefined
    return {
      task_id: entry.taskId,
      status: entry.status,
      ...(entry.result !== undefined ? { result: entry.result } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.errorCode !== undefined ? { error_code: entry.errorCode } : {})
    }
  }

  get size(): number {
    this.prune()
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}
