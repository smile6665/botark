import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { MuseMainEvent, MuseQuotaSnapshot } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import { memoizeWorkspaceSelector } from '@/workspace/canvasModel'
import {
  collectQuotaOverview,
  QUOTA_SUPPORTED_PLATFORMS,
  type AccountQuotaSummary,
  type AntigravityModelQuota,
  type AntigravityQuotaData,
  type DotRateLimitsData,
  type QuotaSourceData
} from '@/workspace/quotaOverview'

export interface QuotaSnapshotState {
  muse: Record<string, MuseQuotaSnapshot | null | undefined>
  antigravity: Record<string, AntigravityQuotaData | null | undefined>
  dot: Record<string, DotRateLimitsData | null | undefined>
  loading: Record<string, boolean | undefined>
  loadedAt: Record<string, number | undefined>
  attemptedAt: Record<string, number | undefined>
  failures: Record<string, number | undefined>
  loadAccount: (account: BotAccount, opts?: { force?: boolean }) => Promise<void>
  refreshAccounts: (accounts: readonly BotAccount[]) => Promise<void>
  applyMuseEvent: (event: MuseMainEvent) => void
  prune: (activeAccountIds: ReadonlySet<string>) => void
  reset: () => void
}

const AUTO_REFRESH_TTL_MS = 60_000
const AUTO_MIN_ATTEMPT_INTERVAL_MS = 5_000
const AUTO_FAILURE_BACKOFF_BASE_MS = 60_000
const AUTO_FAILURE_BACKOFF_MAX_MS = 5 * 60_000
const inFlight = new Map<string, Promise<void>>()

function setLoading(accountId: string, loading: boolean) {
  useQuotaSnapshotStore.setState((s) => ({ loading: { ...s.loading, [accountId]: loading } }))
}

async function fetchAccountQuota(account: BotAccount, force: boolean): Promise<boolean> {
  const bridge = getBridge()
  const accountId = account.id
  if (!bridge || !QUOTA_SUPPORTED_PLATFORMS.has(account.platformId)) return false
  const online = isOnlineAccountStatus(account.status)
  if (!online && !(account.platformId === 'meta-muse' && !force)) return false

  try {
    if (account.platformId === 'meta-muse') {
      const muse = bridge.muse
      if (force && !muse?.refreshQuota) return false
      if (!force && !muse?.getQuota) return false
      const snap = force
        ? await muse.refreshQuota!(accountId)
        : ((await muse.getQuota!(accountId)) ?? null)
      if (snap !== undefined) {
        useQuotaSnapshotStore.setState((s) => ({
          muse: { ...s.muse, [accountId]: snap }
        }))
        return true
      }
      return false
    }
    if (account.platformId === 'antigravity') {
      if (!bridge.antigravity?.rpc) return false
      const res = await bridge.antigravity.rpc({ accountId, action: 'models' })
      if (res?.ok && res.data && typeof res.data === 'object') {
        const data = res.data as { models?: AntigravityModelQuota[]; selectedModelEnum?: number }
        useQuotaSnapshotStore.setState((s) => ({
          antigravity: {
            ...s.antigravity,
            [accountId]: {
              models: Array.isArray(data.models) ? data.models : [],
              ...(typeof data.selectedModelEnum === 'number' ? { selectedModelEnum: data.selectedModelEnum } : {})
            }
          }
        }))
        return true
      }
      return false
    }
    if (account.platformId === 'dot') {
      if (!bridge.dot?.rpc) return false
      const res = await bridge.dot.rpc({ accountId, op: 'rateLimits' })
      if (res?.ok && res.data && typeof res.data === 'object') {
        useQuotaSnapshotStore.setState((s) => ({
          dot: { ...s.dot, [accountId]: res.data as DotRateLimitsData }
        }))
        return true
      }
    }
  } catch {
    // Quota stays unknown on transport failure; never guess remaining usage.
  }
  return false
}

function autoRetryDelayMs(state: QuotaSnapshotState, accountId: string, now: number): number {
  const loadedAt = state.loadedAt[accountId]
  const attemptedAt = state.attemptedAt[accountId]
  if (loadedAt !== undefined && (attemptedAt === undefined || loadedAt >= attemptedAt)) {
    if (now - loadedAt < AUTO_REFRESH_TTL_MS) return AUTO_REFRESH_TTL_MS - (now - loadedAt)
    if (attemptedAt === undefined) return 0
  }
  if (attemptedAt === undefined) return 0
  if (now - attemptedAt < AUTO_MIN_ATTEMPT_INTERVAL_MS) return AUTO_MIN_ATTEMPT_INTERVAL_MS - (now - attemptedAt)
  const failures = Math.max(1, state.failures[accountId] ?? 1)
  const backoff = Math.min(AUTO_FAILURE_BACKOFF_MAX_MS, AUTO_FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 4))
  return now - attemptedAt < backoff ? backoff - (now - attemptedAt) : 0
}

export const useQuotaSnapshotStore = create<QuotaSnapshotState>()((set, get) => ({
  muse: {},
  antigravity: {},
  dot: {},
  loading: {},
  loadedAt: {},
  attemptedAt: {},
  failures: {},

  loadAccount: (account, opts) => {
    const force = opts?.force === true
    if (!QUOTA_SUPPORTED_PLATFORMS.has(account.platformId)) return Promise.resolve()
    if (!getBridge()) return Promise.resolve()
    if (!force && account.pending) return Promise.resolve()
    if (!force && autoRetryDelayMs(get(), account.id, Date.now()) > 0) return Promise.resolve()

    const key = `${account.id}:${force ? 'force' : 'auto'}`
    const pending = inFlight.get(`${account.id}:force`) ?? inFlight.get(key)
    if (pending) return pending

    set((s) => ({ attemptedAt: { ...s.attemptedAt, [account.id]: Date.now() } }))
    const job = (async () => {
      setLoading(account.id, true)
      try {
        const ok = await fetchAccountQuota(account, force)
        const finishedAt = Date.now()
        set((s) => ({
          ...(ok ? { loadedAt: { ...s.loadedAt, [account.id]: finishedAt } } : {}),
          failures: { ...s.failures, [account.id]: ok ? 0 : (s.failures[account.id] ?? 0) + 1 }
        }))
      } finally {
        setLoading(account.id, false)
        inFlight.delete(key)
      }
    })()
    inFlight.set(key, job)
    return job
  },

  refreshAccounts: async (accounts) => {
    const targets = accounts.filter(
      (account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId) && isOnlineAccountStatus(account.status)
    )
    await Promise.all(targets.map((account) => get().loadAccount(account, { force: true })))
  },

  applyMuseEvent: (event) => {
    if (event.type !== 'quota') return
    const now = Date.now()
    set((s) => ({
      muse: { ...s.muse, [event.accountId]: event.snapshot },
      loadedAt: { ...s.loadedAt, [event.accountId]: now },
      attemptedAt: { ...s.attemptedAt, [event.accountId]: now },
      failures: { ...s.failures, [event.accountId]: 0 }
    }))
  },

  prune: (activeAccountIds) => {
    set((s) => {
      const pick = <T,>(record: Record<string, T>) =>
        Object.fromEntries(Object.entries(record).filter(([id]) => activeAccountIds.has(id)))
      return {
        muse: pick(s.muse),
        antigravity: pick(s.antigravity),
        dot: pick(s.dot),
        loading: pick(s.loading),
        loadedAt: pick(s.loadedAt),
        attemptedAt: pick(s.attemptedAt),
        failures: pick(s.failures)
      }
    })
  },

  reset: () => {
    inFlight.clear()
    set({ muse: {}, antigravity: {}, dot: {}, loading: {}, loadedAt: {}, attemptedAt: {}, failures: {} })
  }
}))

/** Mount once in WorkspaceCanvas: loads cached/fresh quota snapshots and subscribes to Muse quota pushes. */
export function useQuotaSnapshots(accounts: readonly BotAccount[], enabled = true): void {
  const loadAccount = useQuotaSnapshotStore((s) => s.loadAccount)
  const applyMuseEvent = useQuotaSnapshotStore((s) => s.applyMuseEvent)
  const prune = useQuotaSnapshotStore((s) => s.prune)
  const signature = accounts
    .filter((account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId))
    .map((account) => `${account.id}:${account.platformId}:${account.status}:${Boolean(account.pending)}`)
    .sort()
    .join('|')

  useEffect(() => {
    if (!enabled) return
    const bridge = getBridge()
    const unsub = bridge?.muse?.onEvent?.(applyMuseEvent)
    return () => unsub?.()
  }, [enabled, applyMuseEvent])

  useEffect(() => {
    if (!enabled) return
    const supported = accounts.filter((account) => QUOTA_SUPPORTED_PLATFORMS.has(account.platformId))
    prune(new Set(supported.map((account) => account.id)))
    for (const account of supported) {
      if (!account.pending) void loadAccount(account)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, signature, loadAccount, prune])
}

const selectQuotaOverview = memoizeWorkspaceSelector(
  (input: { accounts: Record<string, BotAccount>; data: QuotaSourceData }) =>
    collectQuotaOverview(input.accounts, input.data)
)

function shallowEqualQuota(a: AccountQuotaSummary, b: AccountQuotaSummary): boolean {
  const keys = Object.keys(a) as Array<keyof AccountQuotaSummary>
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.is(a[key], b[key]))
}

const reconcileQuotaList = (() => {
  let prevByAccount = new Map<string, AccountQuotaSummary>()
  let prevList: AccountQuotaSummary[] = []
  return (next: AccountQuotaSummary[]): AccountQuotaSummary[] => {
    let changed = next.length !== prevList.length
    const nextByAccount = new Map<string, AccountQuotaSummary>()
    const merged = next.map((item, index) => {
      const prev = prevByAccount.get(item.accountId)
      const chosen = prev && shallowEqualQuota(prev, item) ? prev : item
      if (chosen !== item || prevList[index] !== chosen) changed = true
      nextByAccount.set(item.accountId, chosen)
      return chosen
    })
    if (!changed) return prevList
    prevByAccount = nextByAccount
    prevList = merged
    return merged
  }
})()

const selectStableQuotaList = memoizeWorkspaceSelector((input: { list: AccountQuotaSummary[] }) =>
  reconcileQuotaList(input.list)
)
const selectQuotaByAccount = memoizeWorkspaceSelector((input: { list: readonly AccountQuotaSummary[] }) => {
  const map: Record<string, AccountQuotaSummary | undefined> = {}
  for (const item of input.list) map[item.accountId] = item
  return map
})

export function useNormalizedQuotas(): {
  list: AccountQuotaSummary[]
  byAccount: Record<string, AccountQuotaSummary | undefined>
} {
  const accounts = useBotStore((s) => s.accounts)
  const muse = useQuotaSnapshotStore((s) => s.muse)
  const antigravity = useQuotaSnapshotStore((s) => s.antigravity)
  const dot = useQuotaSnapshotStore((s) => s.dot)
  const failures = useQuotaSnapshotStore((s) => s.failures)
  const loadedAt = useQuotaSnapshotStore((s) => s.loadedAt)
  const stale = useMemo(() => {
    const map: Record<string, boolean> = {}
    for (const [accountId, failureCount] of Object.entries(failures)) {
      if ((failureCount ?? 0) > 0 && loadedAt[accountId] !== undefined) map[accountId] = true
    }
    return map
  }, [failures, loadedAt])
  const rawList = useMemo(
    () => selectQuotaOverview({ accounts, data: { muse, antigravity, dot, stale } }),
    [accounts, muse, antigravity, dot, stale]
  )
  const list = useMemo(() => selectStableQuotaList({ list: rawList }), [rawList])
  const byAccount = useMemo(() => selectQuotaByAccount({ list }), [list])
  return { list, byAccount }
}
