import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Activity, AlertTriangle, Loader2, Play, RefreshCw, Square } from 'lucide-react'
import type { MihomoNodeItem, MihomoStatusView, MuseProxyTestResult } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { errorMessage } from './PlatformAccountsSection'
import type { SettingsActivity } from './SettingsView'

interface MihomoCardProps {
  credentialRevision: number
  botsByAccountId: ReadonlyMap<string, Bot[]>
  activity: SettingsActivity
  onProxyChanged?: () => void
}

export function MihomoCard({ credentialRevision, botsByAccountId, activity, onProxyChanged }: MihomoCardProps) {
  useDesktopLocale()
  const accounts = useBotStore((s) => s.accounts)
  const { busy, setBusy, setError, setHint } = activity
  const [status, setStatus] = useState<MihomoStatusView | null>(null)
  const [nodes, setNodes] = useState<MihomoNodeItem[]>([])
  const [subscriptionUrl, setSubscriptionUrl] = useState('')
  const [basePort, setBasePort] = useState('18101')
  const [interfaceName, setInterfaceName] = useState('__auto__')
  const [corePath, setCorePath] = useState('')
  const [providerProxy, setProviderProxy] = useState('DIRECT')
  const [providerProxyDirty, setProviderProxyDirty] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [refreshingNodes, setRefreshingNodes] = useState(false)
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeResults, setProbeResults] = useState<Record<string, MuseProxyTestResult>>({})

  const museAccounts = useMemo(
    () => Object.values(accounts).filter((acc) => acc.platformId === 'meta-muse'),
    [accounts]
  )

  const labelForAccount = useCallback(
    (accountId: string) => {
      const bot = botsByAccountId.get(accountId)?.[0]
      return bot?.name || accounts[accountId]?.displayName || accountId
    },
    [accounts, botsByAccountId]
  )

  const loadState = useCallback(async () => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoStatus) return
    try {
      const next = await muse.mihomoStatus()
      setStatus(next)
      setBasePort(String(next.basePort))
      // Keep explicit choice separate from auto-detected NIC so saving never accidentally pins auto mode.
      setInterfaceName(next.interfaceName || '__auto__')
      setProviderProxy(next.providerProxy || 'DIRECT')
      setProviderProxyDirty(false)
      if (next.running && muse.mihomoListNodes) {
        const list = await muse.mihomoListNodes().catch(() => [])
        setNodes(list)
      } else {
        setNodes([])
      }
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [setError])

  useEffect(() => {
    setSubscriptionUrl('')
    setProbeResults({})
    void loadState()
  }, [credentialRevision, loadState])

  if (!getBridge()?.muse?.mihomoStatus) return null

  const bindingByAccount = new Map((status?.bindings ?? []).map((b) => [b.accountId, b]))

  const duplicateExitIps = new Set<string>()
  const seenExitIps = new Map<string, string>()
  for (const [accId, res] of Object.entries(probeResults)) {
    if (!res.ok || !res.exitIp) continue
    if (seenExitIps.has(res.exitIp)) duplicateExitIps.add(res.exitIp)
    else seenExitIps.set(res.exitIp, accId)
  }

  const handleSaveAndStart = async (enabled: boolean) => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoSaveConfig) return
    const parsedPort = Number(basePort.trim())
    if (enabled && (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65000)) {
      setError(desktopCopy('基准端口必须在 1024–65000 之间', 'Base port must be between 1024 and 65000'))
      return
    }
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    try {
      const trimmedPull = providerProxy.trim()
      const pullPatch = !providerProxyDirty
        ? { providerProxyAction: 'keep' as const }
        : !trimmedPull || trimmedPull.toUpperCase() === 'DIRECT'
          ? { providerProxyAction: 'clear' as const }
          : { providerProxyAction: 'set' as const, providerProxy: trimmedPull }
      const next = await muse.mihomoSaveConfig({
        enabled,
        basePort: Number.isInteger(parsedPort) ? parsedPort : undefined,
        interfaceName: interfaceName === '__auto__' ? '' : interfaceName,
        corePath: corePath.trim() ? corePath.trim() : undefined,
        ...pullPatch,
        ...(subscriptionUrl.trim() ? { subscriptionUrl: subscriptionUrl.trim() } : {})
      })
      setStatus(next)
      setSubscriptionUrl('')
      setProviderProxy(next.providerProxy || 'DIRECT')
      setProviderProxyDirty(false)
      setProbeResults({})
      if (next.running && muse.mihomoListNodes) {
        const list = await muse.mihomoListNodes().catch(() => [])
        setNodes(list)
        setHint(
          desktopCopy(
            'Mihomo 已启动，已识别 {0} 个节点（基准端口 {1}）',
            'Mihomo started with {0} nodes (base port {1})',
            [list.length, next.basePort]
          )
        )
      } else {
        setNodes([])
        setHint(desktopCopy('Mihomo 托管已停止', 'Managed Mihomo stopped'))
      }
      onProxyChanged?.()
    } catch (err) {
      setError(errorMessage(err))
      await loadState()
    } finally {
      setBusy(false)
    }
  }

  const handleRefreshSub = async () => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoRefreshSub) return
    setRefreshingNodes(true)
    setError(undefined)
    try {
      const res = await muse.mihomoRefreshSub()
      setStatus(res.status)
      setNodes(res.nodes)
      setProbeResults({})
      if (res.status.missingAccounts.length > 0) {
        setHint(
          desktopCopy(
            '订阅已刷新（{0} 个节点），但 {1} 个账号的原节点已失效并阻断（REJECT），请重新选择节点',
            'Subscription refreshed ({0} nodes); {1} account(s) lost their node and are blocked (REJECT). Re-select nodes.',
            [res.nodes.length, res.status.missingAccounts.length]
          )
        )
      } else {
        setHint(desktopCopy('订阅已刷新，共 {0} 个节点', 'Subscription refreshed ({0} nodes)', [res.nodes.length]))
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRefreshingNodes(false)
    }
  }

  const handleSelectNode = async (accountId: string, nodeName: string) => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoSelectNode || !nodeName) return
    setSwitchingAccountId(accountId)
    setError(undefined)
    setHint(undefined)
    try {
      const res = await muse.mihomoSelectNode(accountId, nodeName)
      setStatus(res.status)
      const list = muse.mihomoListNodes ? await muse.mihomoListNodes().catch(() => nodes) : nodes
      setNodes(list)
      setProbeResults((prev) => {
        if (!(accountId in prev)) return prev
        const copy = { ...prev }
        delete copy[accountId]
        return copy
      })
      setHint(
        desktopCopy(
          '已将「{0}」切换到节点 {1}（127.0.0.1:{2}）',
          'Switched "{0}" to node {1} (127.0.0.1:{2})',
          [labelForAccount(accountId), nodeName, res.proxy.port ?? '']
        )
      )
      onProxyChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSwitchingAccountId(null)
    }
  }

  const handleProbeAll = async (accountIds?: string[]) => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoProbeBindings) return
    setProbing(true)
    setError(undefined)
    try {
      const res = await muse.mihomoProbeBindings(accountIds)
      setProbeResults((prev) => ({ ...prev, ...res }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setProbing(false)
    }
  }

  const ifaceOptions = [
    {
      value: '__auto__',
      label: status?.detectedInterfaceName
        ? desktopCopy('自动探测（当前：{0}）', 'Auto-detect (current: {0})', [status.detectedInterfaceName])
        : desktopCopy('自动探测物理网卡', 'Auto-detect physical NIC')
    },
    ...(status?.availableInterfaces ?? []).map((name) => ({ value: name, label: name }))
  ]

  return (
    <div className="rounded-2xl border border-line bg-surface p-4 shadow-soft">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-[13.5px] font-semibold text-ink">
              {desktopCopy('机场订阅托管（Mihomo）', 'Airport subscription (Mihomo)')}
            </span>
            {status?.running ? (
              <span className="inline-flex items-center rounded-full bg-status-online/10 px-2 py-0.5 text-[11px] font-medium text-status-online-ink">
                {desktopCopy('运行中 · {0} 节点', 'Running · {0} nodes', [nodes.length || status.nodeCount])}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-muted">
                {status?.corePath
                  ? desktopCopy('未启动', 'Stopped')
                  : desktopCopy('未检测到 mihomo.exe', 'mihomo.exe not found')}
              </span>
            )}
          </div>
          <p className="mt-1 text-[12px] text-ink-muted">
            {desktopCopy(
              '自动拉取订阅并绕开 TUN 网卡，为每个 Bot 分配独立本地端口并随时下拉切节点。',
              'Fetches your subscription, bypasses TUN adapters, and gives each bot its own port and selectable node.'
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {status?.running && (
            <>
              <Button size="sm" variant="secondary" disabled={busy || refreshingNodes} onClick={() => void handleRefreshSub()}>
                {refreshingNodes ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                {desktopCopy('刷新订阅', 'Refresh')}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleSaveAndStart(false)}>
                <Square className="size-3.5" />
                {desktopCopy('停止', 'Stop')}
              </Button>
            </>
          )}
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleSaveAndStart(true)}>
            <Play className="size-3.5" />
            {status?.running
              ? desktopCopy('保存并重启', 'Save & restart')
              : desktopCopy('保存并启动', 'Save & start')}
          </Button>
        </div>
      </div>

      {status?.lastError && (
        <p className="mt-2 rounded-lg border border-status-error/30 bg-status-error/10 px-2.5 py-1.5 text-[12px] text-status-error">
          {status.lastError}
        </p>
      )}

      <div className="mt-3 grid gap-2 md:grid-cols-[1fr_110px_180px]">
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="font-medium text-ink">
            {desktopCopy('订阅链接', 'Subscription URL')}
            {status?.hasSubscription ? desktopCopy(' · 已加密保存', ' · encrypted') : ''}
          </span>
          <TextInput
            type="password"
            value={subscriptionUrl}
            onChange={(e) => setSubscriptionUrl(e.target.value)}
            placeholder={
              status?.hasSubscription
                ? desktopCopy('留空保持当前订阅', 'Leave blank to keep saved URL')
                : 'https://...'
            }
            autoComplete="off"
          />
        </label>
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="font-medium text-ink">{desktopCopy('基准端口', 'Base port')}</span>
          <TextInput value={basePort} onChange={(e) => setBasePort(e.target.value)} placeholder="18101" />
        </label>
        <div className="flex flex-col gap-1 text-[12px]">
          <span className="font-medium text-ink">{desktopCopy('物理网卡（绕开 TUN）', 'Physical NIC')}</span>
          <Select
            size="sm"
            variant="field"
            value={interfaceName}
            onValueChange={setInterfaceName}
            options={ifaceOptions}
          />
        </div>
      </div>

      <div className="mt-2 flex items-center justify-between text-[11.5px] text-ink-muted">
        <span className="truncate font-mono">
          {status?.corePath
            ? `${status.corePath}${status.coreVersion ? ` · ${status.coreVersion}` : ''}`
            : desktopCopy('可展开下方手动指定 mihomo.exe 路径', 'Expand below to specify mihomo.exe path')}
        </span>
        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="shrink-0 text-ink-secondary hover:text-ink"
        >
          {showAdvanced ? desktopCopy('收起高级项', 'Hide advanced') : desktopCopy('高级项', 'Advanced')}
        </button>
      </div>

      {showAdvanced && (
        <div className="mt-2 grid gap-2 md:grid-cols-2">
          <label className="flex flex-col gap-1 text-[12px]">
            <span className="font-medium text-ink">{desktopCopy('Mihomo 路径（可选）', 'Mihomo path (optional)')}</span>
            <TextInput
              value={corePath}
              onChange={(e) => setCorePath(e.target.value)}
              placeholder="D:\soft\v2rayN\bin\mihomo\mihomo.exe"
            />
          </label>
          <label className="flex flex-col gap-1 text-[12px]">
            <span className="font-medium text-ink">{desktopCopy('订阅拉取出站', 'Subscription pull proxy')}</span>
            <TextInput
              value={providerProxy}
              onChange={(e) => {
                setProviderProxy(e.target.value)
                setProviderProxyDirty(true)
              }}
              placeholder="DIRECT"
            />
          </label>
        </div>
      )}

      {/* Per-bot node selector table */}
      {status?.running && museAccounts.length > 0 && (
        <div className="mt-4 overflow-hidden rounded-xl border border-line">
          <div className="flex items-center justify-between border-b border-line bg-sunken/40 px-3 py-2 text-[12px] font-medium text-ink-secondary">
            <span>{desktopCopy('Bot 节点分配（每个账号独立选择）', 'Per-bot node selection')}</span>
            {(status.bindings.length > 0) && (
              <Button size="sm" variant="secondary" disabled={probing} onClick={() => void handleProbeAll()}>
                {probing ? <Loader2 className="size-3.5 animate-spin" /> : <Activity className="size-3.5" />}
                {desktopCopy('全部测速', 'Probe all')}
              </Button>
            )}
          </div>
          <ul className="divide-y divide-line">
            {museAccounts.map((acc) => {
              const binding = bindingByAccount.get(acc.id)
              const probe = probeResults[acc.id]
              const isDupIp = Boolean(probe?.ok && probe.exitIp && duplicateExitIps.has(probe.exitIp))
              const isSwitching = switchingAccountId === acc.id
              const options = nodes.map((n) => {
                const otherOwners = (n.assignedAccountIds ?? []).filter((id) => id !== acc.id)
                return {
                  value: n.name,
                  label: n.name,
                  description:
                    otherOwners.length > 0
                      ? desktopCopy('已被使用：{0}', 'In use by: {0}', [otherOwners.map(labelForAccount).join(', ')])
                      : undefined
                }
              })
              return (
                <li key={acc.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[12.5px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-ink">{labelForAccount(acc.id)}</span>
                    {binding && (
                      <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                        :{binding.port}
                      </span>
                    )}
                    {binding?.status === 'missing' && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[11px] font-medium text-status-error">
                        <AlertTriangle className="size-3" />
                        {desktopCopy('节点已失效（已阻断）', 'Node missing (blocked)')}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {probe && (
                      probe.ok ? (
                        <span
                          title={probe.exitIp || ''}
                          className={
                            isDupIp
                              ? 'inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-600 dark:text-amber-400'
                              : 'inline-flex items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 font-mono text-[11px] text-status-online-ink'
                          }
                        >
                          {isDupIp && <AlertTriangle className="size-3" />}
                          {probe.latencyMs ? `${probe.latencyMs} ms` : 'OK'}
                          {probe.country ? ` · ${probe.country}` : ''}
                          {isDupIp ? desktopCopy(' · 重复 IP', ' · dup IP') : ''}
                        </span>
                      ) : (
                        <span
                          title={probe.error || ''}
                          className="rounded-full bg-status-error/10 px-2 py-0.5 text-[11px] text-status-error"
                        >
                          {desktopCopy('不可用', 'Failed')}
                        </span>
                      )
                    )}
                    <Select
                      size="xs"
                      variant="field"
                      value={binding?.nodeName || ''}
                      placeholder={desktopCopy('选择节点…', 'Select node…')}
                      disabled={isSwitching || nodes.length === 0}
                      onValueChange={(nextNode) => void handleSelectNode(acc.id, nextNode)}
                      options={options}
                      className="w-60"
                    />
                    {binding && (
                      <button
                        type="button"
                        disabled={probing}
                        onClick={() => void handleProbeAll([acc.id])}
                        className="rounded p-1 text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
                        title={desktopCopy('测试该账号出口 IP 与延迟', 'Probe exit IP and latency')}
                      >
                        <Activity className="size-3.5" />
                      </button>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
