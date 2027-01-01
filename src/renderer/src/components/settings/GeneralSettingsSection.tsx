import { LEGACY_PROMPT_BACKUP_KEY, LEGACY_PROMPT_STORAGE_KEY, usePromptStore } from '@/store/promptStore'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Download, FolderPlus, Pencil, RefreshCw, ShieldAlert, Sparkles, Trash2 } from 'lucide-react'
import { listGrokAuthAccountIds } from '@adapters/grokbot/tokenStore'
import { adapterRegistry } from '@adapters/registry'
import { SecurityVaultCenter } from '@/components/info/SecurityVaultCard'
import { NotificationSettingsCard } from '@/components/settings/NotificationSettingsCard'
import { TraySettingsCard } from '@/components/settings/TraySettingsCard'
import { SidebarSettingsCard } from '@/components/settings/SidebarSettingsCard'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT, t } from '@/lib/i18n'
import { useProjects } from '@/projects/projectsClient'
import { clearVaultCredentials } from '@/lib/vaultClient'
import { clearRoomPersistence, stopRoom, useRooms } from '@/rooms/roomStore'
import { clearWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale, type MotionPref, type ThemePref } from '@/store/prefsStore'
import { errorMessage, PLATFORM_LABELS } from './PlatformAccountsSection'
import type { SettingsActivity } from './SettingsView'

const PURGED_VAULT_STORES = new Set([
  'proxy',
  'proxy-pool',
  'grok-tokens',
  'dot-tokens',
  'cue-tokens',
  'hermes-accounts',
  'dsbot-accounts',
  'secrets-vault',
  'credential-vault',
  'credential-bitwarden',
  'credential-policies',
  'credential-audit',
  'mini-apps'
])

async function purgeCredentials() {
  const state = useBotStore.getState()
  const bridge = getBridge()
  const accounts = Object.values(state.accounts)
  const failures: string[] = []
  const attempt = async (step: string, action: () => unknown | Promise<unknown>) => {
    try {
      await action()
      return true
    } catch (error) {
      failures.push(`${step} — ${errorMessage(error)}`)
      return false
    }
  }

  // Stop room turns before clearing their accounts and persisted transcript.
  const rooms = useRooms.getState().rooms
  await Promise.all(rooms.map((room) => attempt(room.title, () => stopRoom(room.id))))
  await attempt(t('Collaboration rooms'), () => {
    useRooms.setState({ rooms: [], speakers: {}, turnProgress: {}, errors: {}, externalAudiences: {} })
    clearRoomPersistence()
    if (localStorage.getItem('botark-collaboration-rooms') !== null) {
      throw new Error(t('Could not remove the saved collaboration rooms'))
    }
  })
  useBotStore.setState((current) => ({
    activeDocument: null,
    webSessionOpen: false,
    webSessionByBot: {},
    webSessionTargetUrl: null,
    ...(rooms.some((room) => room.id === current.selectedBotId) ? { selectedBotId: null } : {})
  }))

  const partitionIds = new Set(accounts.map((account) => account.id))
  const proxyIds = new Set(partitionIds)
  const muse = bridge?.muse
  if (muse?.listProxyPool) {
    await attempt(t('Proxy pool'), async () => {
      for (const item of await muse.listProxyPool()) {
        if (item.assignedAccountId) {
          proxyIds.add(item.assignedAccountId)
          partitionIds.add(item.assignedAccountId)
        }
      }
    })
  }

  const authBridges = {
    grok: bridge?.grok,
    dot: bridge?.dot,
    hark: bridge?.hark,
    gemini: bridge?.gemini,
    qwen: bridge?.qwen,
    doubao: bridge?.doubao,
    'gemini-web': bridge?.geminiWeb,
    hermes: bridge?.hermes,
    antigravity: bridge?.antigravity,
    cue: bridge?.cue,
    'ds-bot': bridge?.dsBot,
    orca: bridge?.orca,
    today: bridge?.today,
    fo: bridge?.fo
  }
  const grokSessionIds = listGrokAuthAccountIds()
  for (const id of grokSessionIds) {
    partitionIds.add(id)
    proxyIds.add(id)
  }

  // The store drains account connections and invalidates their pending work.
  // Verify the cleanup through the bridge because the store only reports
  // per-account failures via UI state.
  await Promise.all(accounts.map(({ id, platformId }) =>
    attempt(`${PLATFORM_LABELS[platformId]} (${id})`, () => state.signOutAccount(id))
  ))
  const grokAdapter = adapterRegistry.get('grok') as { clearAuth?: (accountId: string) => void } | undefined
  await Promise.all(grokSessionIds.map((id) =>
    attempt(`Grok Bot (${id})`, () => grokAdapter?.clearAuth?.(id))
  ))

  const signedOutIds = new Set<string>()
  await Promise.all(accounts.map(async (account) => {
    const { id, platformId } = account
    const label = `${PLATFORM_LABELS[platformId]} (${id})`
    const cleared = await attempt(label, async () => {
      if (!bridge) return
      if (platformId === 'meta-muse' && muse?.signOut) {
        await muse.signOut(id)
        partitionIds.delete(id)
        return
      }
      const auth = platformId === 'meta-muse' ? undefined : authBridges[platformId]
      if (!auth?.clearAuth) throw new Error(t('Desktop credential cleanup is unavailable'))
      const status = await auth.clearAuth(id)
      if (status?.signedIn) throw new Error(t('The account is still signed in'))
    })
    if (platformId === 'hermes' || platformId === 'ds-bot' || platformId === 'orca') partitionIds.delete(id)
    if (cleared) signedOutIds.add(id)
  }))

  if (bridge) {
    await Promise.all([...partitionIds].map((id) => attempt(t('Browser session for {account}', { account: id }), async () => {
      if (!bridge.webViews?.clearPartition) throw new Error(t('Desktop credential cleanup is unavailable'))
      await bridge.webViews.clearPartition(id)
    })))
    // Include retained pool assignments and platform records outside the current Bot list.
    await Promise.all((['dot', 'grok', 'cue', 'gemini', 'qwen', 'doubao', 'gemini-web', 'hermes', 'ds-bot', 'orca', 'today', 'fo'] as const).map(async (platform) => {
      const auth = authBridges[platform]
      if (!auth?.clearAuth) return
      await attempt(PLATFORM_LABELS[platform], async () => {
        if ((await auth.clearAuth('*')).signedIn) throw new Error(t('The account is still signed in'))
      })
    }))
    if (muse?.setProxy) {
      await Promise.all([...proxyIds].map((id) => attempt(t('Proxy for {account}', { account: id }), async () => {
        const proxy = await muse.setProxy(id, { mode: 'direct' })
        if (proxy.mode !== 'direct' || proxy.hasPassword) throw new Error(t('Proxy credentials are still present'))
      })))
    }
    await attempt(t('Proxy pool'), async () => {
      if (!muse?.clearProxyPool) throw new Error(t('Desktop credential cleanup is unavailable'))
      if ((await muse.clearProxyPool()).length) throw new Error(t('Proxy credentials are still present'))
    })
  }

  await attempt(t('Password Vault'), async () => {
    const credentialVault = bridge?.credentialVault
    if (!credentialVault) return
    const result = await credentialVault.request({ op: 'purge' })
    if (!result.operationResult?.ok) {
      throw new Error(result.operationResult?.message || t('Could not clear the security vault'))
    }
    if (result.lockState !== 'unconfigured' || result.entries.length > 0 || result.bitwarden.configured) {
      throw new Error(t('Could not clear the security vault'))
    }
  })
  await attempt(t('Mini apps'), async () => {
    const dispatchMcp = bridge?.dispatchMcp
    if (!dispatchMcp) return
    const result = await dispatchMcp.request({ op: 'purgeMiniApps' })
    if ((result.miniApps?.length ?? 0) > 0) {
      throw new Error(t('Could not clear registered mini apps'))
    }
  })
  await attempt(t('Projects'), useProjects.getState().wipeAll)
  await attempt(t('Security vault'), clearVaultCredentials)
  const vault = bridge?.vault
  if (vault?.status) {
    await attempt(t('Security vault'), async () => {
      const { stores } = await vault.status()
      for (const store of stores) {
        const uncleared = store.id === 'projects'
          ? store.exists
          : PURGED_VAULT_STORES.has(store.id) && (store.entryCount > 0 || (store.exists && store.modeOctal === null))
        if (uncleared) {
          failures.push(t('Could not verify that {file} is empty', { file: store.fileName }))
        }
      }
    })
  }
  if (signedOutIds.size) {
    useBotStore.setState((current) => {
      const accounts = { ...current.accounts }
      for (const id of signedOutIds) {
        const account = accounts[id]
        if (account) accounts[id] = { ...account, status: 'offline', statusDetail: 'Signed out', unread: 0 }
      }
      return { accounts }
    })
  }
  if (failures.length) throw new Error(t('Cleanup completed with errors') + '\n' + failures.join('\n'))
}

interface GeneralSettingsSectionProps {
  active: boolean
  navigationRevision: number
  activity: SettingsActivity
  cleaning: RefObject<boolean>
  onCleanupStart: () => void
  onCleanupSuccess: () => void
  onCleanupFinish: () => void
}

export function GeneralSettingsSection({
  active, navigationRevision, activity, cleaning, onCleanupStart, onCleanupSuccess, onCleanupFinish
}: GeneralSettingsSectionProps) {
  const tr = useT()
  const { busy, setBusy, setError, setHint } = activity
  const setOnboardingOpen = useBotStore((s) => s.setOnboardingOpen)
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const addGroup = useBotStore((s) => s.addGroup)
  const renameGroup = useBotStore((s) => s.renameGroup)
  const removeGroup = useBotStore((s) => s.removeGroup)

  const theme = usePrefsStore((s) => s.theme)
  const setTheme = usePrefsStore((s) => s.setTheme)
  const motion = usePrefsStore((s) => s.motion)
  const setMotion = usePrefsStore((s) => s.setMotion)
  const locale = usePrefsStore((s) => s.locale)
  const setLocale = usePrefsStore((s) => s.setLocale)
  const animatedAvatars = usePrefsStore((s) => s.animatedAvatars)
  const setAnimatedAvatars = usePrefsStore((s) => s.setAnimatedAvatars)

  const [newGroupName, setNewGroupName] = useState('')
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editingGroupName, setEditingGroupName] = useState('')
  const cancelGroupRename = useRef(false)
  const composingGroupRename = useRef(false)

  const [confirmWipeCreds, setConfirmWipeCreds] = useState(false)
  const [confirmResetAll, setConfirmResetAll] = useState(false)

  const [version, setVersion] = useState('')
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const checking = useRef(false)
  const [autoCheckForUpdates, setAutoCheckForUpdates] = useState(true)
  const [autoCheckReady, setAutoCheckReady] = useState(false)
  const autoCheckSeq = useRef(0)
  const canToggleAutoCheck = Boolean(getBridge()?.updates?.getAutoCheck && getBridge()?.updates?.setAutoCheck)

  useLayoutEffect(() => {
    setConfirmWipeCreds(false)
    setConfirmResetAll(false)
  }, [navigationRevision])

  useEffect(() => {
    const updates = getBridge()?.updates
    if (updates?.version) void updates.version().then(setVersion, () => {})
    if (!updates?.getAutoCheck) return
    let live = true
    void updates.getAutoCheck().then(
      (res) => {
        if (!live) return
        setAutoCheckForUpdates(res.autoCheckForUpdates)
        setAutoCheckReady(true)
      },
      () => {
        if (live) setAutoCheckReady(true)
      }
    )
    return () => { live = false }
  }, [])

  if (!active) return null

  const handleAutoCheckChange = async (enabled: boolean) => {
    const updates = getBridge()?.updates
    setHint(undefined)
    setError(undefined)
    if (!updates?.setAutoCheck) {
      setError(tr('Update checks require the desktop app'))
      return
    }
    const seq = ++autoCheckSeq.current
    const previous = autoCheckForUpdates
    setAutoCheckForUpdates(enabled)
    try {
      const saved = await updates.setAutoCheck(enabled)
      if (seq === autoCheckSeq.current) setAutoCheckForUpdates(saved.autoCheckForUpdates)
    } catch (err) {
      if (seq === autoCheckSeq.current) {
        setAutoCheckForUpdates(previous)
        setError(tr('Could not update automatic update checks: {reason}', { reason: errorMessage(err) }))
      }
    }
  }

  const handleCheckForUpdates = async () => {
    if (checking.current) return
    const updates = getBridge()?.updates
    setHint(undefined)
    setError(undefined)
    if (!updates?.check) {
      setError(tr('Update checks require the desktop app'))
      return
    }
    checking.current = true
    setCheckingUpdate(true)
    try {
      if (!(await updates.check()).ok) throw new Error(tr('Something went wrong.'))
    } catch (err) {
      setError(tr('Could not check for updates: {reason}', { reason: errorMessage(err) }))
    } finally {
      checking.current = false
      setCheckingUpdate(false)
    }
  }

  const handleExportSanitizedConfig = () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      version: version || '0.2.8',
      sanitized: true,
      groups,
      bots: bots.map((b) => ({
        id: b.id,
        name: b.name,
        platformId: b.platformId,
        emoji: b.emoji,
        groupId: b.groupId,
        pinned: Boolean(b.pinned)
      })),
      accounts: Object.values(useBotStore.getState().accounts).map((a) => ({
        id: a.id,
        platformId: a.platformId,
        displayName: a.displayName,
        status: a.status
      }))
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `botark-workspace-sanitized-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    setHint(tr('Exported a workspace file without tokens, cookies, or passwords'))
  }

  const handleWipeAllCredentials = async () => {
    if (!confirmWipeCreds) {
      setConfirmWipeCreds(true)
      return
    }
    setConfirmWipeCreds(false)
    await handleCleanup(false)
  }

  const handleFactoryReset = async () => {
    if (!confirmResetAll) {
      setConfirmResetAll(true)
      return
    }
    setConfirmResetAll(false)
    await handleCleanup(true)
  }

  const handleCleanup = async (factoryReset: boolean) => {
    if (cleaning.current) return
    cleaning.current = true
    setBusy(true)
    setHint(undefined)
    setError(undefined)
    onCleanupStart()
    try {
      await purgeCredentials()
      if (factoryReset) {
        const workspace = useBotStore.getState()
        await workspace.resetWorkspace()
        clearWorkspacePersistence()
        if (localStorage.getItem('bothub-workspace-v1') !== null) {
          throw new Error(tr('Could not remove the saved workspace'))
        }
        await getBridge()?.workspace?.manage('__global__', { op: 'clearApprovals', all: true }).catch(() => undefined)
        await usePromptStore.getState().wipeAll()
        if (
          localStorage.getItem(LEGACY_PROMPT_STORAGE_KEY) !== null ||
          localStorage.getItem(LEGACY_PROMPT_BACKUP_KEY) !== null ||
          usePromptStore.getState().templates.length > 0
        ) {
          throw new Error(tr('Could not remove the saved prompt templates'))
        }
        const vault = getBridge()?.vault
        if (vault?.status) {
          const { stores } = await vault.status()
          const promptStore = stores.find((store) => store.id === 'prompt-templates')
          if (promptStore && (promptStore.entryCount > 0 || (promptStore.exists && promptStore.modeOctal === null))) {
            throw new Error(tr('Could not remove the saved prompt templates'))
          }
        }
      }
      onCleanupSuccess()
      setHint(factoryReset
        ? tr('Workspace, collaboration rooms, and saved credentials cleared')
        : tr('Saved account credentials, browser sessions, proxies, and collaboration rooms cleared'))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      cleaning.current = false
      onCleanupFinish()
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div>
        <h2 className="text-[17px] font-semibold tracking-tight text-ink">{tr('General & Security')}</h2>
        <p className="mt-1 text-[13px] text-ink-secondary">
          {tr('Adjust the appearance, manage sidebar groups, and clear local credentials.')}
        </p>
      </div>

      {/* Appearance & Version */}
      <div className="divide-y divide-line rounded-2xl border border-line bg-surface shadow-soft">
        <div className="flex items-center justify-between px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Appearance')}</p>
            <p className="text-[12px] text-ink-muted">{tr('Grok Bot Sand Light and Sand Dark themes')}</p>
          </div>
          <SegmentedControl<ThemePref>
            size="sm"
            value={theme}
            onValueChange={(id) => setTheme(id)}
            options={[
              { value: 'system', label: tr('Match system') },
              { value: 'light', label: tr('Light') },
              { value: 'dark', label: tr('Dark') }
            ]}
          />
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-ink">{tr('Animated agent avatars')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Show Bloub avatars that react to agent activity. Turn off to use static platform icons.')}
            </p>
          </div>
          <SwitchPill
            checked={animatedAvatars}
            aria-label={tr('Animated agent avatars')}
            onCheckedChange={setAnimatedAvatars}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <p className="text-[14px] font-medium text-ink">{tr('Interface motion')}</p>
          <SegmentedControl<MotionPref>
            aria-label={tr('Interface motion')}
            size="sm"
            value={motion}
            onValueChange={setMotion}
            options={[
              { value: 'system', label: tr('Match system') },
              { value: 'smooth', label: tr('Smooth') },
              { value: 'reduced', label: tr('Reduced') }
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Language')}</p>
            <p className="text-[12px] text-ink-muted">{tr('Choose the display language')}</p>
          </div>
          <SegmentedControl<Locale>
            size="sm"
            value={locale}
            onValueChange={setLocale}
            options={[
              { value: 'zh', label: '简体中文' },
              { value: 'en', label: 'English' },
              { value: 'ja', label: '日本語' },
              { value: 'es', label: 'Español' },
              { value: 'ko', label: '한국어' },
              { value: 'ca', label: 'Català' }
            ]}
          />
        </div>

        <div className="flex items-center justify-between px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Current version')}</p>
            <p className="font-mono text-[12px] text-ink-muted">BotArk {version || '0.11.1'}</p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={checkingUpdate}
            onClick={() => void handleCheckForUpdates()}
          >
            <RefreshCw className={cn('size-3.5', checkingUpdate && 'animate-spin')} />
            {tr('Check for updates')}
          </Button>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-ink">{tr('Automatically check for updates')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Check GitHub Releases shortly after launch and every 4 hours. You can still check manually anytime.')}
            </p>
          </div>
          <SwitchPill
            checked={autoCheckForUpdates}
            disabled={!canToggleAutoCheck || !autoCheckReady}
            aria-label={tr('Automatically check for updates')}
            onCheckedChange={(enabled) => void handleAutoCheckChange(enabled)}
          />
        </div>

        <div className="flex items-center justify-between px-4 py-3.5">
          <p className="text-[14px] font-medium text-ink">{tr('Prompt library')}</p>
          <Button size="sm" variant="secondary" onClick={() => usePromptStore.getState().setLibraryOpen(true)}>
            {tr('Manage prompt templates…')}
          </Button>
        </div>

        <div className="flex items-center justify-between px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('BotArk guide')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Learn how BotArk connects accounts, runs collaboration rooms, and uses MCP tools.')}
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setOnboardingOpen(true)}
          >
            <Sparkles className="size-3.5 text-accent-600" />
            {tr('Open the onboarding guide')}
          </Button>
        </div>
      </div>

      <NotificationSettingsCard />

      <TraySettingsCard />
      <SidebarSettingsCard />

      {/* Sidebar Section / Group Management */}
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
        <div className="flex items-center justify-between border-b border-line bg-sunken/40 px-4 py-2.5">
          <span className="text-[13px] font-medium text-ink">{tr('Sidebar groups ({count})', { count: groups.length })}</span>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              if (!newGroupName.trim()) return
              addGroup(newGroupName.trim())
              setNewGroupName('')
            }}
          >
            <input
              value={newGroupName}
              onChange={(e) => setNewGroupName(e.target.value)}
              placeholder={tr('New group name…')}
              className="h-7 rounded-lg border border-line bg-canvas px-2.5 text-[12px] text-ink outline-none focus:border-accent-600"
            />
            <Button size="sm" variant="secondary" type="submit" disabled={!newGroupName.trim()}>
              <FolderPlus className="size-3.5" /> {tr('Create group')}
            </Button>
          </form>
        </div>
        <ul className="divide-y divide-line">
          {groups.map((g) => {
            const count = bots.filter((b) => b.groupId === g.id).length
            const isEditing = editingGroupId === g.id
            return (
              <li key={g.id} className="flex items-center justify-between px-4 py-2.5 text-[13px]">
                <div className="flex items-center gap-2">
                  {isEditing ? (
                    <input
                      autoFocus
                      value={editingGroupName}
                      onChange={(e) => setEditingGroupName(e.target.value)}
                      onCompositionStart={() => { composingGroupRename.current = true }}
                      onCompositionEnd={() => { composingGroupRename.current = false }}
                      onBlur={() => {
                        if (!cancelGroupRename.current && editingGroupName.trim()) renameGroup(g.id, editingGroupName.trim())
                        setEditingGroupId(null)
                      }}
                      onKeyDown={(e) => {
                        if (composingGroupRename.current || e.nativeEvent.isComposing || e.keyCode === 229) return
                        if (e.key === 'Escape') {
                          e.preventDefault()
                          cancelGroupRename.current = true
                          setEditingGroupId(null)
                          return
                        }
                        if (e.key === 'Enter') {
                          if (editingGroupName.trim()) renameGroup(g.id, editingGroupName.trim())
                          setEditingGroupId(null)
                        }
                      }}
                      className="h-7 rounded border border-accent-600 bg-canvas px-2 text-[13px] text-ink outline-none"
                    />
                  ) : (
                    <span className="font-medium text-ink">{g.name}</span>
                  )}
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] text-ink-muted">
                    {tr('{count} bots', { count })}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <IconButton
                    label={tr('Rename')}
                    onClick={() => {
                      cancelGroupRename.current = false
                      composingGroupRename.current = false
                      setEditingGroupId(g.id)
                      setEditingGroupName(g.name)
                    }}
                  >
                    <Pencil />
                  </IconButton>
                  {groups.length > 1 && (
                    <IconButton
                      tone="danger"
                      label={tr('Delete group and move its bots to the default group')}
                      onClick={() => removeGroup(g.id)}
                    >
                      <Trash2 />
                    </IconButton>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      </div>

      {/* Live OS Keychain & Security Vault Audit */}
      <SecurityVaultCenter />

      {/* Security & Sanitization Center */}
      <div className="overflow-hidden rounded-2xl border border-status-error/25 bg-surface shadow-soft">
        <div className="border-b border-line bg-status-error/5 px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="size-4 text-status-error" />
            <h3 className="text-[14px] font-semibold text-ink">{tr('Credential security')}</h3>
          </div>
          <p className="mt-1 text-[12px] text-ink-secondary">
            {tr('BotArk encrypts OAuth tokens, refresh tokens, and proxy passwords using system secure storage.')}
          </p>
        </div>
        <div className="divide-y divide-line">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Export sanitized workspace metadata')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('The export contains group, bot, and account metadata.')}
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={handleExportSanitizedConfig}>
              <Download className="size-3.5" /> {tr('Export sanitized JSON')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Clear saved credentials')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('Sign out of all accounts and clear saved credentials, browser sessions, proxies, and collaboration rooms.')}
              </p>
            </div>
            <Button
              size="sm"
              variant={confirmWipeCreds ? 'primary' : 'secondary'}
              disabled={busy}
              onClick={() => void handleWipeAllCredentials()}
              className={cn(confirmWipeCreds && 'bg-status-error text-white hover:bg-status-error/90')}
            >
              <Trash2 className="size-3.5" />
              {tr(confirmWipeCreds ? 'Confirm credential cleanup' : 'Clear saved credentials')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-ink">{tr('Factory reset')}</p>
              <p className="text-[12px] text-ink-muted">
                {tr('Delete local bots, accounts, chat history, collaboration rooms, prompt templates, and saved credentials.')}
              </p>
            </div>
            <Button
              size="sm"
              variant={confirmResetAll ? 'primary' : 'secondary'}
              disabled={busy}
              onClick={() => void handleFactoryReset()}
              className={cn(confirmResetAll && 'bg-status-error text-white hover:bg-status-error/90')}
            >
              <Trash2 className="size-3.5" />
              {tr(confirmResetAll ? 'Confirm factory reset' : 'Factory reset')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
