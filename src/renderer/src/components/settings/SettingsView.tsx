import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useMemo, useRef, useState } from 'react'
import { Activity, ArrowLeft, Cable, CalendarClock, KeyRound, LayoutDashboard, Server, Settings, Smartphone, Users, type LucideIcon } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { MobileSyncSettingsPanel } from '@/components/mobile-sync/MobileSyncSettingsPanel'
import { PeerSyncSettingsPanel } from '@/components/peers/PeerSyncSettingsPanel'
import { ArkMobileLinkSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { useBotStore, type BotHubState } from '@/store/botStore'
import type { BotAccount } from '@/types'
import { CredentialVaultSettingsPanel } from './CredentialVaultSettingsPanel'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'
import { GeneralSettingsSection } from './GeneralSettingsSection'
import { McpSettingsSection } from './McpSettingsSection'
import { BotConnectionsSection } from './BotConnectionsSection'
import { OverviewSection } from './OverviewSection'
import { SchedulesSettingsSection } from './SchedulesSettingsSection'
import { indexBotsByAccount, useDotStoredMeta } from './PlatformAccountsSection'
import { ProxyPoolSection, useProxyPool } from './ProxyPoolSection'
import { isBotConnectionsTab } from './settingsTabs'

export type SettingsTab = BotHubState['settingsTab']

export interface SettingsActivity {
  busy: boolean
  setBusy: (busy: boolean) => void
  setHint: (hint: string | undefined) => void
  setError: (error: string | undefined) => void
}

interface SettingsNavItem {
  id: SettingsTab
  label: string
  icon: LucideIcon
  platformId?: PlatformId
  count?: number
}

export function SettingsView() {
  useDesktopLocale()
  const tr = useT()
  const settingsTab = useBotStore((s) => s.settingsTab)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const connectAccount = useBotStore((s) => s.connectAccount)

  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()
  const [navigationRevision, setNavigationRevision] = useState(0)
  const [credentialRevision, setCredentialRevision] = useState(0)
  const cleaning = useRef(false)
  const activity = { busy, setBusy, setHint, setError }

  const allAccounts = useMemo(() => Object.values(accounts), [accounts])
  const accountsByPlatform = useMemo(() => {
    const indexed = new Map<PlatformId, BotAccount[]>()
    for (const account of allAccounts) {
      const platformAccounts = indexed.get(account.platformId)
      if (platformAccounts) platformAccounts.push(account)
      else indexed.set(account.platformId, [account])
    }
    return indexed
  }, [allAccounts])
  const botsByAccountId = useMemo(() => indexBotsByAccount(bots), [bots])
  const accountCount = (platform: PlatformId) => accountsByPlatform.get(platform)?.length ?? 0
  const museAccountCount = accountCount('meta-muse')
  const proxyPool = useProxyPool(settingsTab, museAccountCount, cleaning, activity)
  const dot = useDotStoredMeta(settingsTab, accountCount('dot'), cleaning)

  const openTab = (tab: SettingsTab) => {
    setSettingsOpen(true, tab)
    setHint(undefined)
    setError(undefined)
    setNavigationRevision((revision) => revision + 1)
  }

  const handleReconnectAll = async (onlyOffline = false) => {
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    try {
      const targets = allAccounts.filter((a) => (onlyOffline ? a.status === 'offline' || a.status === 'error' : true))
      await Promise.all(targets.map((a) => connectAccount(a.id).catch(() => undefined)))
      await dot.refresh()
      setHint(tr('Checked connections and synced sessions for {count} accounts', { count: targets.length }))
    } finally {
      setBusy(false)
    }
  }

  const nav: SettingsNavItem[] = [
    { id: 'overview', label: tr('Overview'), icon: LayoutDashboard, count: bots.length },
    { id: 'bot-connections', label: tr('Bot Connections'), icon: Users, count: allAccounts.length },
    { id: 'mcp-hub', label: tr('MCP & Workspace'), icon: Server },
    { id: 'dispatch-mcp', label: tr('Dot MCP Connector'), icon: Cable },
    { id: 'credential-vault', label: tr('Password Vault'), icon: KeyRound },
    { id: 'mobile-sync', label: tr('Mobile Sync'), icon: Smartphone },
    { id: 'peer-sync', label: tr('Peer Sync'), icon: Users },
    { id: 'schedules', label: tr('Schedules'), icon: CalendarClock },
    { id: 'proxy-pool', label: tr('Proxy pool'), icon: Server, count: proxyPool.pool.length },
    { id: 'general', label: tr('General & Security'), icon: Settings }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main">
      <PaneHeader className="justify-between px-4">
        <div className="flex items-center gap-2.5">
          <IconButton label={tr('Back')} onClick={() => setSettingsOpen(false)}>
            <ArrowLeft />
          </IconButton>
          <h1 className="text-[15px] font-semibold tracking-tight text-ink">{tr('Settings & Accounts')}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || allAccounts.length === 0}
            onClick={() => void handleReconnectAll(false)}
          >
            <Activity className={cn('size-3.5', busy && 'animate-spin')} /> {tr('Check account connections')}
          </Button>
        </div>
      </PaneHeader>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left Settings Sub-navigation */}
        <aside className="flex w-[208px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line px-2.5 py-3">
          {nav.map((item) => {
            const Icon = item.icon
            const pIcon = platformIcon(item.platformId)
            const active = settingsTab === item.id || (item.id === 'bot-connections' && isBotConnectionsTab(settingsTab))
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => openTab(item.id)}
                className={cn(
                  'press flex h-9 w-full items-center gap-2.5 rounded-xl px-3 text-left text-[13px] font-medium transition-colors',
                  active ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                {pIcon ? (
                  <img
                    src={pIcon}
                    alt=""
                    aria-hidden
                    draggable={false}
                    className="size-4 shrink-0 rounded-[4px] object-cover ring-1 ring-line"
                  />
                ) : item.id === 'mobile-sync' ? (
                  <ArkMobileLinkSvg className="size-4 shrink-0" />
                ) : (
                  <Icon className="size-4 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.count !== undefined && item.count > 0 && (
                  <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[11px] text-ink-muted tabular-nums">
                    {item.count}
                  </span>
                )}
              </button>
            )
          })}
        </aside>

        {/* Right Content Area */}
        <div className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
          <div className="mx-auto max-w-[820px]">
            {error && (
              <div role="alert" className="mb-4 whitespace-pre-line rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[13px] text-status-error">
                {desktopNotice(error)}
              </div>
            )}
            {hint && (
              <div className="mb-4 rounded-xl border border-accent-600/20 bg-accent-50 px-3.5 py-2.5 text-[13px] text-ink">
                {desktopNotice(hint)}
              </div>
            )}

            <OverviewSection
              active={settingsTab === 'overview'}
              accountsByPlatform={accountsByPlatform}
              poolCount={proxyPool.pool.length}
              busy={busy}
              onReconnectOffline={() => void handleReconnectAll(true)}
            />
            <BotConnectionsSection
              active={isBotConnectionsTab(settingsTab)}
              tab={settingsTab}
              accountsByPlatform={accountsByPlatform}
              botsByAccountId={botsByAccountId}
              activity={activity}
              credentialRevision={credentialRevision}
              proxyPool={proxyPool}
              dot={dot}
              onSelectTab={openTab}
            />
            {settingsTab === 'dispatch-mcp' && <DispatchMcpSettingsPanel />}
            {settingsTab === 'credential-vault' && <CredentialVaultSettingsPanel />}
            {settingsTab === 'mobile-sync' && <MobileSyncSettingsPanel />}
            {settingsTab === 'peer-sync' && <PeerSyncSettingsPanel />}
            {settingsTab === 'schedules' && <SchedulesSettingsSection />}
            <ProxyPoolSection
              active={settingsTab === 'proxy-pool'}
              credentialRevision={credentialRevision}
              museAccountCount={museAccountCount}
              botsByAccountId={botsByAccountId}
              activity={activity}
              proxyPool={proxyPool}
            />
            <GeneralSettingsSection
              active={settingsTab === 'general'}
              navigationRevision={navigationRevision}
              activity={activity}
              cleaning={cleaning}
              onCleanupStart={() => {
                proxyPool.invalidate()
                dot.invalidate()
              }}
              onCleanupSuccess={() => {
                proxyPool.clear()
                dot.clear()
                setCredentialRevision((revision) => revision + 1)
              }}
              onCleanupFinish={() => {
                void proxyPool.refresh()
                void dot.refresh()
              }}
            />
            {settingsTab === 'mcp-hub' && (
              <div className="flex flex-col gap-5 animate-veil-in">
                <McpSettingsSection />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
