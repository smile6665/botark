import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { adapterRegistry } from '@adapters/registry'
import type { MuseApproval, MuseApprovalOption, PlatformId, Unsubscribe } from '@adapters/types'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import {
  approvalTargetKey,
  flattenApprovals,
  selectApprovalCapableAccounts,
  upsertAccountApprovals,
  type ApprovalAccountTarget,
  type WorkspaceApprovalEntry
} from './canvasView'

// 5 秒 → 30 秒。审批有活动事件即时推送，这里只是兜底；8 个账号每 5 秒拉一次太费流量。
const MUSE_POLL_INTERVAL_MS = 30_000

export interface UseWorkspaceApprovalsResult {
  approvals: WorkspaceApprovalEntry[]
  decide: (accountId: string, platformId: PlatformId, approvalId: string, option: MuseApprovalOption) => Promise<void>
  busyKey?: string
  error?: string
}

function errorText(error: unknown): string | undefined {
  return cleanSidebarError(error) ?? (error instanceof Error ? error.message : String(error))
}

export function useWorkspaceApprovals(enabled: boolean): UseWorkspaceApprovalsResult {
  const accounts = useBotStore((s) => s.accounts)
  const bots = useBotStore((s) => s.bots)
  const [byAccount, setByAccount] = useState<Record<string, MuseApproval[]>>({})
  const [busyKey, setBusyKey] = useState<string>()
  const [pullError, setPullError] = useState<string>()
  const [decideError, setDecideError] = useState<string>()
  const inFlight = useRef(new Set<string>())

  const rawTargets = useMemo(
    () => selectApprovalCapableAccounts(accounts, bots, (platformId) => Boolean(adapterRegistry.get(platformId)?.listApprovals)),
    [accounts, bots]
  )
  const targetsKey = approvalTargetKey(rawTargets)
  const targetsRef = useRef(rawTargets)

  useEffect(() => {
    targetsRef.current = rawTargets
  }, [rawTargets])

  useEffect(() => {
    if (!enabled) {
      setByAccount((prev) => (Object.keys(prev).length > 0 ? {} : prev))
      setPullError(undefined)
      return
    }

    const activeTargets = targetsRef.current
    const activeAccountIds = new Set(activeTargets.map((target) => target.accountId))
    setByAccount((prev) => {
      const kept = Object.entries(prev).filter(([accountId]) => activeAccountIds.has(accountId))
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept)
    })

    if (activeTargets.length === 0) {
      setPullError(undefined)
      return
    }

    let cancelled = false
    const applyApprovals = (accountId: string, pending: readonly MuseApproval[]) => {
      if (cancelled) return
      setByAccount((prev) => upsertAccountApprovals(prev, accountId, pending))
    }

    const refreshTarget = async (target: ApprovalAccountTarget, reportError: boolean) => {
      const adapter = adapterRegistry.get(target.platformId)
      if (!adapter?.listApprovals) return
      try {
        const pending = await adapter.listApprovals(target.accountId)
        applyApprovals(target.accountId, pending)
        if (!cancelled && reportError) setPullError(undefined)
      } catch (error) {
        if (!cancelled && reportError) setPullError(errorText(error))
      }
    }

    for (const target of activeTargets) {
      void refreshTarget(target, true)
    }

    const subscribedPlatforms = new Set<PlatformId>()
    const unsubscribes: Unsubscribe[] = []
    for (const target of activeTargets) {
      if (subscribedPlatforms.has(target.platformId)) continue
      subscribedPlatforms.add(target.platformId)
      const adapter = adapterRegistry.get(target.platformId)
      if (!adapter) continue
      unsubscribes.push(
        adapter.subscribe((event) => {
          if (event.type !== 'approvals') return
          if (!targetsRef.current.some((candidate) => candidate.accountId === event.accountId)) return
          applyApprovals(event.accountId, event.pending)
        })
      )
    }

    const pollMuse = () => {
      if (!enabled || (typeof document !== 'undefined' && document.hidden)) return
      for (const target of targetsRef.current) {
        if (target.platformId === 'meta-muse') void refreshTarget(target, false)
      }
    }
    const interval = setInterval(pollMuse, MUSE_POLL_INTERVAL_MS)
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) pollMuse()
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return () => {
      cancelled = true
      clearInterval(interval)
      for (const unsubscribe of unsubscribes) unsubscribe()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [enabled, targetsKey])

  const decide = useCallback(
    async (accountId: string, platformId: PlatformId, approvalId: string, option: MuseApprovalOption) => {
      const key = `${accountId}:${approvalId}`
      if (inFlight.current.has(key)) return
      const adapter = adapterRegistry.get(platformId)
      if (!adapter?.decideApproval) return
      inFlight.current.add(key)
      setBusyKey(key)
      setDecideError(undefined)
      try {
        await adapter.decideApproval(accountId, approvalId, option.kind, {
          ...(option.scope ? { scope: option.scope } : {}),
          ...(option.opensUrl ? { opensUrl: option.opensUrl } : {})
        })
        const refreshed = await adapter.listApprovals?.(accountId)
        setByAccount((prev) =>
          upsertAccountApprovals(
            prev,
            accountId,
            refreshed ?? (prev[accountId] ?? []).filter((approval) => approval.id !== approvalId)
          )
        )
      } catch (error) {
        setDecideError(errorText(error))
      } finally {
        inFlight.current.delete(key)
        setBusyKey((current) => (current === key ? undefined : current))
      }
    },
    []
  )

  const approvals = useMemo(
    () => (enabled ? flattenApprovals(byAccount, rawTargets) : []),
    [enabled, byAccount, rawTargets]
  )

  return {
    approvals,
    decide,
    ...(busyKey ? { busyKey } : {}),
    ...(decideError ?? pullError ? { error: decideError ?? pullError } : {})
  }
}
