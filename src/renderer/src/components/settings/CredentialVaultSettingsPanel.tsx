import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CloudDownload, Eye, FileKey, FolderOpen, Globe, KeyRound, Lock, Pencil, Plus, RefreshCw, ScrollText, ShieldCheck, Trash2, Unlock } from 'lucide-react'
import {
  CREDENTIAL_PASSWORD_MASK,
  CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES,
  CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES,
  type CredentialAuditDecision,
  type CredentialAuditEntry,
  type CredentialDomainMatchMode,
  type CredentialEntryView,
  type CredentialVaultRequest,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT, type TFn } from '@/lib/i18n'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'

const IDLE_TIMEOUT_OPTIONS = [1, 5, 15, 30, 60, CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES] as const

function auditDecisionLabel(decision: CredentialAuditDecision, tr: TFn): string {
  switch (decision) {
    case 'ok':
      return tr('OK')
    case 'approved':
      return tr('Approved')
    case 'denied':
      return tr('Denied')
    case 'timeout':
      return tr('Timed out')
    case 'locked':
      return tr('Locked')
    case 'out_of_scope':
      return tr('Out of scope')
    case 'domain_mismatch':
      return tr('Domain mismatch')
    case 'conflict':
      return tr('Conflict')
    case 'verified':
      return tr('Verified')
    case 'rolled_back':
      return tr('Rolled back')
    case 'failed':
      return tr('Failed')
  }
}

function auditDecisionClass(decision: CredentialAuditDecision): string {
  if (decision === 'ok' || decision === 'approved' || decision === 'verified') {
    return 'bg-status-online/12 text-status-online-ink'
  }
  if (
    decision === 'timeout' ||
    decision === 'out_of_scope' ||
    decision === 'domain_mismatch' ||
    decision === 'locked' ||
    decision === 'conflict' ||
    decision === 'rolled_back'
  ) {
    return 'bg-status-attention/12 text-status-attention-ink'
  }
  return 'bg-status-error/10 text-status-error'
}

function auditActionLabel(action: CredentialAuditEntry['action'], tr: TFn): string {
  switch (action) {
    case 'unlock':
      return tr('Unlock')
    case 'lock':
      return tr('Lock')
    case 'autofill':
      return tr('Autofill')
    case 'entry_upsert':
      return tr('Entry saved')
    case 'entry_delete':
      return tr('Entry deleted')
    case 'scope_update':
      return tr('Scope updated')
    case 'provider_configure':
      return tr('Connected')
    case 'kdbx_write':
      return tr('KeePass write')
  }
}

function formatAuditTime(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleString()
  } catch {
    return String(timestampMs)
  }
}

export function CredentialVaultSettingsPanel() {
  const tr = useT()
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const [state, setState] = useState<CredentialVaultStateView | null>(null)
  const [auditLog, setAuditLog] = useState<CredentialAuditEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [hint, setHint] = useState<string>()
  const [clockNow, setClockNow] = useState(() => Date.now())
  const mounted = useRef(false)
  const inFlight = useRef(false)

  const [masterPassword, setMasterPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [setupKeychain, setSetupKeychain] = useState(false)
  const [idleMinutes, setIdleMinutes] = useState(15)

  const [showBwForm, setShowBwForm] = useState(false)
  const [bwServerUrl, setBwServerUrl] = useState('https://vault.bitwarden.com')
  const [bwEmail, setBwEmail] = useState('')
  const [bwClientId, setBwClientId] = useState('')
  const [bwClientSecret, setBwClientSecret] = useState('')
  const [bwMasterPassword, setBwMasterPassword] = useState('')
  const [kdbxMasterPassword, setKdbxMasterPassword] = useState('')

  const [showEntryForm, setShowEntryForm] = useState(false)
  const [editingEntry, setEditingEntry] = useState<CredentialEntryView | null>(null)
  const [entryName, setEntryName] = useState('')
  const [entryUsername, setEntryUsername] = useState('')
  const [entryPassword, setEntryPassword] = useState('')
  const [entryDomains, setEntryDomains] = useState('')
  const [entryMatchMode, setEntryMatchMode] = useState<CredentialDomainMatchMode>('exact')
  const [entryLoginUrl, setEntryLoginUrl] = useState('')
  const [entryBotIds, setEntryBotIds] = useState<string[]>([])
  const [entryRoomId, setEntryRoomId] = useState('')

  const [autofillEntry, setAutofillEntry] = useState<CredentialEntryView | null>(null)
  const [autofillBotId, setAutofillBotId] = useState('')
  const [autofillUrl, setAutofillUrl] = useState('')
  const [autofillSubmit, setAutofillSubmit] = useState(false)
  const [confirmDeleteEntryId, setConfirmDeleteEntryId] = useState<string | null>(null)

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const applyView = useCallback((view: CredentialVaultStateView) => {
    if (!mounted.current) return
    setState(view)
    if (view.auditLog) setAuditLog(view.auditLog)
    setIdleMinutes((prev) => {
      const next = Math.round(view.idleTimeoutMs / 60_000)
      return next >= CREDENTIAL_VAULT_MIN_IDLE_TIMEOUT_MINUTES && next <= CREDENTIAL_VAULT_MAX_IDLE_TIMEOUT_MINUTES
        ? next
        : prev
    })
  }, [])

  const send = useCallback(
    async (request: CredentialVaultRequest): Promise<CredentialVaultStateView | undefined> => {
      const bridge = getBridge()?.credentialVault
      if (!bridge) {
        if (mounted.current) setError(tr('Update checks require the desktop app'))
        return undefined
      }
      try {
        const view = await bridge.request(request)
        applyView(view)
        return view
      } catch (err) {
        if (mounted.current) setError(err instanceof Error ? err.message : String(err))
        return undefined
      }
    },
    [applyView, tr]
  )

  useEffect(() => {
    void send({ op: 'getState' })
    void send({ op: 'listAuditLog' })
    const unsubscribe = getBridge()?.credentialVault?.onDecisionsChanged?.(() => {
      void send({ op: 'getState' })
    })
    return () => unsubscribe?.()
  }, [send])

  const unlocked = state?.lockState === 'unlocked'
  useEffect(() => {
    if (!unlocked) return
    const timer = setInterval(() => {
      if (mounted.current) setClockNow(Date.now())
    }, 30_000)
    return () => clearInterval(timer)
  }, [unlocked])

  const runAction = useCallback(
    async (request: CredentialVaultRequest, after?: () => void): Promise<CredentialVaultStateView | undefined> => {
      if (inFlight.current) return undefined
      inFlight.current = true
      setBusy(true)
      setError(undefined)
      setHint(undefined)
      try {
        const view = await send(request)
        const opError = view?.operationResult && !view.operationResult.ok ? view.operationResult.message : undefined
        if (opError) {
          if (mounted.current) setError(opError)
          return view
        }
        after?.()
        if (view?.lockState === 'unlocked' || view?.lockState === 'locked') {
          const refreshedAudit = await getBridge()?.credentialVault?.request({ op: 'listAuditLog' })
          if (refreshedAudit) applyView(refreshedAudit)
        }
        return view
      } finally {
        inFlight.current = false
        if (mounted.current) setBusy(false)
      }
    },
    [applyView, send]
  )

  const remainingMinutes = useMemo(() => {
    if (!state?.expiresAtMs) return undefined
    return Math.max(0, Math.ceil((state.expiresAtMs - clockNow) / 60_000))
  }, [state?.expiresAtMs, clockNow])

  const resetEntryForm = () => {
    setShowEntryForm(false)
    setEditingEntry(null)
    setEntryName('')
    setEntryUsername('')
    setEntryPassword('')
    setEntryDomains('')
    setEntryMatchMode('exact')
    setEntryLoginUrl('')
    setEntryBotIds([])
    setEntryRoomId('')
  }

  const openNewEntryForm = () => {
    resetEntryForm()
    setEntryBotIds(bots[0] ? [bots[0].id] : [])
    setShowEntryForm(true)
  }

  const openEditEntryForm = (entry: CredentialEntryView) => {
    setShowEntryForm(true)
    setEditingEntry(entry)
    setEntryName(entry.name)
    setEntryUsername(entry.username)
    setEntryPassword('')
    setEntryDomains(entry.domains.join(', '))
    setEntryMatchMode(entry.matchMode)
    setEntryLoginUrl(entry.loginUrl ?? '')
    setEntryBotIds([...entry.scope.botIds])
    setEntryRoomId(entry.scope.roomIds[0] ?? '')
  }

  const toggleEntryBot = (botId: string) => {
    setEntryBotIds((prev) => (prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId]))
  }

  const handleSetupLocal = async () => {
    if (masterPassword !== confirmPassword) {
      setError(tr('Master passwords do not match.'))
      return
    }
    const pwd = masterPassword
    await runAction(
      {
        op: 'setupLocal',
        masterPassword: pwd,
        idleTimeoutMinutes: idleMinutes,
        enableKeychainUnlock: setupKeychain
      },
      resetEntryForm
    ).finally(() => {
      setMasterPassword('')
      setConfirmPassword('')
    })
  }

  const handleUnlockLocal = async (useKeychain = false) => {
    const pwd = masterPassword
    await runAction({
      op: 'unlockLocal',
      ...(useKeychain ? { useKeychain: true } : { masterPassword: pwd })
    }).finally(() => {
      setMasterPassword('')
    })
  }

  const handleConfigureBitwarden = async () => {
    const secret = bwClientSecret
    await runAction(
      {
        op: 'configureBitwarden',
        serverUrl: bwServerUrl,
        email: bwEmail,
        clientId: bwClientId,
        clientSecret: secret
      },
      () => setShowBwForm(false)
    ).finally(() => {
      setBwClientSecret('')
    })
  }

  const handleUnlockBitwarden = async () => {
    const pwd = bwMasterPassword
    await runAction({ op: 'unlockBitwarden', masterPassword: pwd }).finally(() => {
      setBwMasterPassword('')
    })
  }

  const handleUnlockKdbx = async () => {
    const pwd = kdbxMasterPassword
    await runAction({ op: 'unlockKdbx', ...(pwd ? { masterPassword: pwd } : {}) }).finally(() => {
      setKdbxMasterPassword('')
    })
  }

  const handleSaveEntry = async () => {
    if (entryBotIds.length === 0) {
      setError(tr('Select at least one allowed bot.'))
      return
    }
    const domains = entryDomains.split(/[,\n]+/).map((d) => d.trim()).filter(Boolean)
    const scope = {
      botIds: entryBotIds,
      accountIds: editingEntry ? [...editingEntry.scope.accountIds] : [],
      roomIds: entryRoomId.trim() ? [entryRoomId.trim()] : []
    }
    const pwd = entryPassword
    if (editingEntry && editingEntry.provider !== 'local') {
      await runAction(
        {
          op: 'updateEntryScope',
          update: {
            entryId: editingEntry.id,
            provider: editingEntry.provider,
            scope,
            domains,
            matchMode: entryMatchMode
          }
        },
        resetEntryForm
      )
      return
    }
    await runAction(
      {
        op: 'upsertLocalEntry',
        entry: {
          ...(editingEntry ? { entryId: editingEntry.id } : {}),
          name: entryName,
          username: entryUsername,
          ...(pwd ? { password: pwd } : {}),
          domains,
          matchMode: entryMatchMode,
          ...(entryLoginUrl.trim() ? { loginUrl: entryLoginUrl.trim() } : {}),
          scope
        }
      },
      resetEntryForm
    ).finally(() => {
      setEntryPassword('')
    })
  }

  const openAutofillForm = (entry: CredentialEntryView) => {
    const preferredBot =
      bots.find((b) => entry.scope.botIds.includes(b.id) && b.activeAccountId) ??
      bots.find((b) => b.activeAccountId)
    setAutofillEntry(entry)
    setAutofillBotId(preferredBot?.id ?? '')
    setAutofillUrl(entry.loginUrl ?? (entry.domains[0] ? `https://${entry.domains[0]}/` : ''))
    setAutofillSubmit(false)
  }

  const handleRequestAutofill = async () => {
    if (!autofillEntry || !autofillBotId) return
    const bot = bots.find((b) => b.id === autofillBotId)
    if (!bot?.activeAccountId) return
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    try {
      const view = await send({
        op: 'requestAutofill',
        request: {
          entryId: autofillEntry.id,
          url: autofillUrl,
          botId: bot.id,
          accountId: bot.activeAccountId,
          callerLabel: tr('Password Vault'),
          submit: autofillSubmit
        }
      })
      const result = view?.autofillResult
      if (!result) return
      if (result.ok) {
        setHint(tr('Autofill approved and filled into the isolated web session.'))
        setAutofillEntry(null)
      } else {
        setError(result.message ?? result.code ?? tr('Failed'))
      }
      const auditView = await getBridge()?.credentialVault?.request({ op: 'listAuditLog' })
      if (auditView) applyView(auditView)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const inputClass =
    'h-8 w-full rounded-lg border border-line bg-canvas px-2.5 text-[13px] text-ink outline-none focus:border-accent-600 disabled:opacity-50'

  return (
    <div className="flex flex-col gap-5 animate-veil-in" data-testid="credential-vault-panel">
      <div>
        <h2 className="text-[17px] font-semibold tracking-tight text-ink">{tr('Password Vault')}</h2>
        <p className="mt-1 text-[13px] text-ink-secondary">
          {tr('Manage website logins in an encrypted local vault, sync Bitwarden / Vaultwarden, or unlock a KeePass .kdbx file read-only. Agents request autofill by entry and domain; you approve each fill in Decision Inbox, and passwords never enter chats, prompts, or logs.')}
        </p>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[13px] text-status-error">
          {error}
        </div>
      )}
      {hint && (
        <div role="status" className="rounded-xl border border-status-online/25 bg-status-online/8 px-3.5 py-2.5 text-[13px] text-status-online-ink">
          {hint}
        </div>
      )}

      {/* Vault lifecycle & lock status */}
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line bg-sunken/30 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 place-items-center rounded-xl bg-accent-50 text-accent-600">
              <KeyRound className="size-4" />
            </span>
            <div>
              <p className="text-[14px] font-semibold text-ink">
                {state?.activeProvider === 'bitwarden'
                  ? 'Bitwarden / Vaultwarden'
                  : state?.activeProvider === 'kdbx'
                    ? tr('KeePass (.kdbx)')
                    : tr('Built-in encrypted vault')}
              </p>
              <p className="text-[12px] text-ink-muted">
                {unlocked
                  ? remainingMinutes !== undefined
                    ? `${tr('Unlocked')} · ${tr('Auto-lock after inactivity')}: ${tr('{minutes} min', { minutes: remainingMinutes })}`
                    : tr('Unlocked')
                  : state?.lockState === 'locked'
                    ? tr('Locked')
                    : tr('Not set up')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {unlocked && (
              <>
                <SegmentedControl
                  size="sm"
                  aria-label={tr('Auto-lock after inactivity')}
                  value={String(idleMinutes)}
                  onValueChange={(next) => {
                    const minutes = Number(next)
                    setIdleMinutes(minutes)
                    void runAction({ op: 'setIdleTimeout', idleTimeoutMinutes: minutes })
                  }}
                  options={IDLE_TIMEOUT_OPTIONS.map((m) => ({
                    value: String(m),
                    label: tr('{minutes} min', { minutes: m })
                  }))}
                />
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runAction({ op: 'lock' })}>
                  <Lock className="size-3.5" /> {tr('Lock now')}
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Built-in local vault setup / unlock / keychain toggle */}
        {state?.activeProvider !== 'bitwarden' && state?.activeProvider !== 'kdbx' && (
          <div className="border-b border-line px-4 py-3.5">
            <p className="text-[13.5px] font-medium text-ink">{tr('Built-in encrypted vault')}</p>
            <p className="mt-0.5 text-[12px] text-ink-muted">
              {tr('Protected by your master password (PBKDF2-SHA256 + AES-256-GCM). Optional OS keychain unlock uses your system secure storage.')}
            </p>

            {!state?.localConfigured && (
              <div className="mt-3 flex flex-col gap-2.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    type="password"
                    autoComplete="new-password"
                    data-vault-master-input="true"
                    value={masterPassword}
                    onChange={(e) => setMasterPassword(e.target.value)}
                    placeholder={tr('Master password')}
                    disabled={busy}
                    className={inputClass}
                  />
                  <input
                    type="password"
                    autoComplete="new-password"
                    data-vault-confirm-input="true"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder={tr('Confirm master password')}
                    disabled={busy}
                    className={inputClass}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex items-center gap-2 text-[12.5px] text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={setupKeychain}
                      disabled={!state?.keychainAvailable || busy}
                      onChange={(e) => setSetupKeychain(e.target.checked)}
                    />
                    {state?.keychainAvailable ? tr('Allow unlock with OS keychain') : tr('OS keychain unavailable')}
                  </label>
                  <Button size="sm" variant="primary" disabled={busy || masterPassword.length < 8} onClick={() => void handleSetupLocal()}>
                    <Unlock className="size-3.5" /> {tr('Create & unlock vault')}
                  </Button>
                </div>
              </div>
            )}

            {state?.localConfigured && !unlocked && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="current-password"
                  data-vault-master-input="true"
                  value={masterPassword}
                  onChange={(e) => setMasterPassword(e.target.value)}
                  placeholder={tr('Enter master password')}
                  disabled={busy}
                  className={cn(inputClass, 'max-w-xs flex-1')}
                />
                <Button size="sm" variant="primary" disabled={busy || !masterPassword} onClick={() => void handleUnlockLocal(false)}>
                  <Unlock className="size-3.5" /> {tr('Unlock local vault')}
                </Button>
                {state.keychainUnlockEnabled && (
                  <Button size="sm" variant="secondary" disabled={busy || !state.keychainAvailable} onClick={() => void handleUnlockLocal(true)}>
                    <ShieldCheck className="size-3.5" /> {tr('Unlock with OS keychain')}
                  </Button>
                )}
              </div>
            )}

            {unlocked && state?.activeProvider === 'local' && (
              <div className="mt-3 flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-[12.5px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={state.keychainUnlockEnabled}
                    disabled={!state.keychainAvailable || busy}
                    onChange={(e) => void runAction({ op: 'setKeychainUnlock', enabled: e.target.checked })}
                  />
                  {state.keychainAvailable ? tr('Allow unlock with OS keychain') : tr('OS keychain unavailable')}
                </label>
              </div>
            )}
          </div>
        )}

        {/* Bitwarden / Vaultwarden read-only provider */}
        {state?.activeProvider !== 'local' && state?.activeProvider !== 'kdbx' && (
          <div className="border-b border-line px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[13.5px] font-medium text-ink">{tr('Bitwarden / Vaultwarden (read-only)')}</p>
                <p className="mt-0.5 text-[12px] text-ink-muted">
                  {tr('Sync personal login items over HTTPS using a personal API key. Supports PBKDF2-SHA256 and Argon2id KDF accounts.')}
                </p>
              </div>
              {!state?.bitwarden.configured && !showBwForm && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setBwServerUrl(state?.bitwarden.serverUrl || 'https://vault.bitwarden.com')
                    setShowBwForm(true)
                  }}
                >
                  <CloudDownload className="size-3.5" /> {tr('Connect')}
                </Button>
              )}
            </div>

            {!state?.bitwarden.configured && showBwForm && (
              <div className="mt-3 flex flex-col gap-2.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    type="url"
                    value={bwServerUrl}
                    onChange={(e) => setBwServerUrl(e.target.value)}
                    placeholder={tr('Server URL')}
                    aria-label={tr('Server URL')}
                    disabled={busy}
                    className={inputClass}
                  />
                  <input
                    type="email"
                    value={bwEmail}
                    onChange={(e) => setBwEmail(e.target.value)}
                    placeholder={tr('Account email')}
                    aria-label={tr('Account email')}
                    disabled={busy}
                    className={inputClass}
                  />
                  <input
                    type="text"
                    value={bwClientId}
                    onChange={(e) => setBwClientId(e.target.value)}
                    placeholder={tr('API client_id')}
                    aria-label={tr('API client_id')}
                    disabled={busy}
                    className={inputClass}
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    data-bw-secret-input="true"
                    value={bwClientSecret}
                    onChange={(e) => setBwClientSecret(e.target.value)}
                    placeholder={tr('API client_secret')}
                    aria-label={tr('API client_secret')}
                    disabled={busy}
                    className={inputClass}
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setShowBwForm(false)}>{tr('Cancel')}</Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || !bwServerUrl.trim() || !bwEmail.trim() || !bwClientId.trim() || !bwClientSecret}
                    onClick={() => void handleConfigureBitwarden()}
                  >
                    {tr('Save connection')}
                  </Button>
                </div>
              </div>
            )}

            {state?.bitwarden.configured && !unlocked && (
              <div className="mt-3 flex flex-col gap-2.5">
                <p className="text-[12px] text-ink-secondary">
                  {state.bitwarden.serverUrl} · {state.bitwarden.email} {state.bitwarden.clientIdMasked ? `(${state.bitwarden.clientIdMasked})` : ''}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="password"
                    autoComplete="current-password"
                    data-bw-master-input="true"
                    value={bwMasterPassword}
                    onChange={(e) => setBwMasterPassword(e.target.value)}
                    placeholder={tr('Master password')}
                    disabled={busy}
                    className={cn(inputClass, 'max-w-xs flex-1')}
                  />
                  <Button size="sm" variant="primary" disabled={busy || !bwMasterPassword} onClick={() => void handleUnlockBitwarden()}>
                    <CloudDownload className="size-3.5" /> {tr('Unlock & sync Bitwarden')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({ op: 'clearBitwarden' })}>
                    {tr('Disconnect')}
                  </Button>
                </div>
              </div>
            )}

            {unlocked && state?.activeProvider === 'bitwarden' && (
              <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-ink-secondary">
                <span>{state.bitwarden.serverUrl} · {state.bitwarden.email}</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({ op: 'clearBitwarden' })}>
                  {tr('Disconnect')}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* KeePass .kdbx (KDBX4) read-only provider */}
        {state?.activeProvider !== 'local' && state?.activeProvider !== 'bitwarden' && (
          <div className="px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[13.5px] font-medium text-ink">
                  {state?.kdbx.writesEnabled ? tr('KeePass (.kdbx)') : tr('KeePass .kdbx (read-only)')}
                </p>
                <p className="mt-0.5 text-[12px] text-ink-muted">
                  {state?.kdbx.writesEnabled
                    ? tr('Open a local KDBX4 database (AES-KDF or Argon2d/Argon2id; AES-256 or ChaCha20). Approved writes are enabled for this database; every write requires your approval and creates a backup first.')
                    : tr('Open a local KDBX4 database (AES-KDF or Argon2d/Argon2id; AES-256 or ChaCha20). Unlocked in memory only; your .kdbx file is never modified.')}
                </p>
              </div>
              {!state?.kdbx.configured && (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runAction({ op: 'selectKdbxFile' })}>
                  <FolderOpen className="size-3.5" /> {tr('Choose .kdbx file…')}
                </Button>
              )}
            </div>

            {state?.kdbx.configured && (
              <div className="mt-3 rounded-xl border border-line bg-canvas/60 px-3 py-2.5">
                <label className="flex items-start gap-2 text-[12.5px] text-ink">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    data-kdbx-writes-toggle="true"
                    checked={state.kdbx.writesEnabled === true}
                    disabled={busy || (!state.kdbx.writesEnabled && !(unlocked && state.activeProvider === 'kdbx'))}
                    onChange={(e) => void runAction({ op: 'setKdbxWritesEnabled', enabled: e.target.checked })}
                  />
                  <span>
                    <span className="font-medium">{tr('Allow approved writes to this database')}</span>
                    <span className="mt-0.5 block text-[11.5px] text-ink-muted">
                      {!unlocked && !state.kdbx.writesEnabled
                        ? tr('Unlock this KeePass database to change write access.')
                        : tr('Off by default. When on, bots can request to add or update entries; you approve every write in Decision Inbox. BotArk backs up the file and verifies each write before saving.')}
                    </span>
                  </span>
                </label>
              </div>
            )}

            {state?.kdbx.configured && !unlocked && (
              <div className="mt-3 flex flex-col gap-2.5">
                <p className="text-[12px] text-ink-secondary">
                  {state.kdbx.fileName} · {state.kdbx.hasKeyFile ? `${tr('Key file')}: ${state.kdbx.keyFileName}` : tr('No key file')}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="password"
                    autoComplete="current-password"
                    data-kdbx-master-input="true"
                    value={kdbxMasterPassword}
                    onChange={(e) => setKdbxMasterPassword(e.target.value)}
                    placeholder={state.kdbx.hasKeyFile ? tr('Master password (optional with key file)') : tr('Master password')}
                    disabled={busy}
                    className={cn(inputClass, 'max-w-xs flex-1')}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || (!kdbxMasterPassword && !state.kdbx.hasKeyFile)}
                    onClick={() => void handleUnlockKdbx()}
                  >
                    <Unlock className="size-3.5" /> {tr('Unlock KeePass')}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runAction({ op: 'selectKdbxKeyFile' })}>
                    <FileKey className="size-3.5" /> {tr('Key file…')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({ op: 'selectKdbxFile' })}>
                    {tr('Change file…')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({ op: 'clearKdbx' })}>
                    {tr('Disconnect')}
                  </Button>
                </div>
              </div>
            )}

            {unlocked && state?.activeProvider === 'kdbx' && (
              <div className="mt-2 flex items-center justify-between gap-2 text-[12px] text-ink-secondary">
                <span>{state.kdbx.fileName}</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void runAction({ op: 'clearKdbx' })}>
                  {tr('Disconnect')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Entries & scope management */}
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/30 px-4 py-3">
          <p className="text-[14px] font-semibold text-ink">
            {tr('Saved entries ({count})', { count: state?.entries.length ?? 0 })}
          </p>
          {unlocked && state?.activeProvider === 'local' && !showEntryForm && (
            <Button size="sm" variant="secondary" onClick={openNewEntryForm}>
              <Plus className="size-3.5" /> {tr('Add login entry')}
            </Button>
          )}
        </div>

        {!unlocked ? (
          <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
            {tr('Unlock the vault to view entry metadata and manage bot/domain scopes.')}
          </p>
        ) : (
          <>
            {showEntryForm && (
              <div className="flex flex-col gap-3 border-b border-line bg-canvas/50 px-4 py-3.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <input
                    type="text"
                    data-entry-name-input="true"
                    value={entryName}
                    onChange={(e) => setEntryName(e.target.value)}
                    placeholder={tr('Entry name')}
                    aria-label={tr('Entry name')}
                    disabled={busy || Boolean(editingEntry && editingEntry.provider !== 'local')}
                    className={inputClass}
                  />
                  <input
                    type="text"
                    value={entryUsername}
                    onChange={(e) => setEntryUsername(e.target.value)}
                    placeholder={tr('Username or email')}
                    aria-label={tr('Username or email')}
                    disabled={busy || Boolean(editingEntry && editingEntry.provider !== 'local')}
                    className={inputClass}
                  />
                </div>
                {(!editingEntry || editingEntry.provider === 'local') && (
                  <input
                    type="password"
                    autoComplete="new-password"
                    data-entry-password-input="true"
                    value={entryPassword}
                    onChange={(e) => setEntryPassword(e.target.value)}
                    placeholder={editingEntry ? tr('Leave blank to keep current password') : tr('Password')}
                    aria-label={tr('Password')}
                    disabled={busy}
                    className={inputClass}
                  />
                )}
                <input
                  type="text"
                  data-entry-domains-input="true"
                  value={entryDomains}
                  onChange={(e) => setEntryDomains(e.target.value)}
                  placeholder={tr('Allowed domains (comma-separated hostnames, no *)')}
                  aria-label={tr('Allowed domains (comma-separated hostnames, no *)')}
                  disabled={busy}
                  className={inputClass}
                />
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <SegmentedControl
                    size="sm"
                    aria-label={tr('Domain matching')}
                    value={entryMatchMode}
                    onValueChange={setEntryMatchMode}
                    options={[
                      { value: 'exact', label: tr('Exact host only') },
                      { value: 'etld1', label: tr('Domain & subdomains (eTLD+1)') }
                    ]}
                  />
                  <input
                    type="url"
                    value={entryLoginUrl}
                    onChange={(e) => setEntryLoginUrl(e.target.value)}
                    placeholder={tr('Login URL (optional)')}
                    aria-label={tr('Login URL (optional)')}
                    disabled={busy || Boolean(editingEntry && editingEntry.provider !== 'local')}
                    className={inputClass}
                  />
                </div>
                <div>
                  <p className="text-[12.5px] font-medium text-ink">{tr('Allowed bots')}</p>
                  <p className="text-[11.5px] text-ink-muted">{tr('Select at least one bot to allow agent autofill requests.')}</p>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {bots.map((bot) => (
                      <label key={bot.id} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] text-ink">
                        <input
                          type="checkbox"
                          checked={entryBotIds.includes(bot.id)}
                          onChange={() => toggleEntryBot(bot.id)}
                          disabled={busy}
                        />
                        {bot.name}
                      </label>
                    ))}
                  </div>
                </div>
                {rooms.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
                      <input
                        type="radio"
                        name="vault-entry-room"
                        checked={entryRoomId === ''}
                        onChange={() => setEntryRoomId('')}
                      />
                      {tr('All bots with approval')}
                    </label>
                    {rooms.map((room) => (
                      <label key={room.id} className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
                        <input
                          type="radio"
                          name="vault-entry-room"
                          checked={entryRoomId === room.id}
                          onChange={() => setEntryRoomId(room.id)}
                        />
                        {tr('Restrict to room (optional)')}: {room.title}
                      </label>
                    ))}
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={resetEntryForm}>{tr('Cancel')}</Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || !entryName.trim() || (!editingEntry && !entryPassword)}
                    onClick={() => void handleSaveEntry()}
                  >
                    {tr('Save entry')}
                  </Button>
                </div>
              </div>
            )}

            {state?.entries.length === 0 && !showEntryForm ? (
              <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
                {tr('No entries yet. Add a login, sync from Bitwarden, or unlock a KeePass .kdbx file.')}
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {state?.entries.map((entry) => (
                  <li key={entry.id} className="flex flex-col gap-2 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[13.5px] font-medium text-ink">{entry.name}</p>
                        <p className="truncate text-[12px] text-ink-muted">
                          {entry.username || '—'} · {tr('Password: {masked}', { masked: CREDENTIAL_PASSWORD_MASK })}
                        </p>
                        <p className="mt-0.5 text-[11.5px] text-ink-secondary">
                          {entry.domains.join(', ')} · {tr(entry.matchMode === 'etld1' ? 'Domain & subdomains (eTLD+1)' : 'Exact host only')}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => openAutofillForm(entry)}>
                          <Eye className="size-3.5" /> {tr('Fill in web session')}
                        </Button>
                        <IconButton
                          label={tr('Edit scopes')}
                          disabled={busy}
                          onClick={() => openEditEntryForm(entry)}
                        >
                          <Pencil />
                        </IconButton>
                        {!entry.readOnly && (
                          confirmDeleteEntryId === entry.id ? (
                            <Button
                              size="sm"
                              variant="danger-confirm"
                              disabled={busy}
                              onBlur={() => setConfirmDeleteEntryId(null)}
                              onClick={() => {
                                setConfirmDeleteEntryId(null)
                                void runAction({ op: 'deleteLocalEntry', entryId: entry.id })
                              }}
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                              {tr('Confirm delete')}
                            </Button>
                          ) : (
                            <IconButton
                              tone="danger"
                              label={tr('Delete')}
                              disabled={busy}
                              onClick={() => setConfirmDeleteEntryId(entry.id)}
                            >
                              <Trash2 />
                            </IconButton>
                          )
                        )}
                      </div>
                    </div>

                    {autofillEntry?.id === entry.id && (
                      <div className="mt-1 flex flex-col gap-2 rounded-xl border border-line bg-canvas p-3">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <SegmentedControl
                            size="sm"
                            value={autofillBotId}
                            onValueChange={setAutofillBotId}
                            options={bots
                              .filter((b) => entry.scope.botIds.includes(b.id) && b.activeAccountId)
                              .map((b) => ({ value: b.id, label: b.name }))}
                          />
                          <input
                            type="url"
                            value={autofillUrl}
                            onChange={(e) => setAutofillUrl(e.target.value)}
                            aria-label={tr('Login URL (optional)')}
                            className={inputClass}
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                            <input
                              type="checkbox"
                              checked={autofillSubmit}
                              onChange={(e) => setAutofillSubmit(e.target.checked)}
                            />
                            {tr('Submit form after filling')}
                          </label>
                          <div className="flex gap-2">
                            <Button size="sm" variant="ghost" onClick={() => setAutofillEntry(null)}>{tr('Cancel')}</Button>
                            <Button size="sm" variant="primary" disabled={busy || !autofillBotId || !autofillUrl.trim()} onClick={() => void handleRequestAutofill()}>
                              <Globe className="size-3.5" /> {tr('Request autofill approval')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {/* Usage audit log */}
      <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/30 px-4 py-3">
          <div className="flex items-center gap-2">
            <ScrollText className="size-4 text-ink-secondary" />
            <div>
              <p className="text-[14px] font-semibold text-ink">{tr('Recent vault activity')}</p>
              <p className="text-[11.5px] text-ink-muted">{tr('Passwords never appear here.')}</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <IconButton label={tr('Refresh')} disabled={busy} onClick={() => void send({ op: 'listAuditLog' })}>
              <RefreshCw />
            </IconButton>
            <Button size="sm" variant="ghost" disabled={busy || auditLog.length === 0} onClick={() => void runAction({ op: 'clearAuditLog' })}>
              {tr('Clear')}
            </Button>
          </div>
        </div>
        {auditLog.length === 0 ? (
          <p className="px-4 py-6 text-center text-[13px] text-ink-muted">{tr('No vault activity recorded yet.')}</p>
        ) : (
          <ul className="divide-y divide-line">
            {auditLog.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12.5px]">
                <div className="min-w-0">
                  <span className="font-medium text-ink">{auditActionLabel(entry.action, tr)}</span>
                  {entry.entryName && <span className="ml-1.5 text-ink-secondary">{entry.entryName}</span>}
                  {entry.kdbxGroupPath && <span className="ml-1.5 text-[11.5px] text-ink-muted">{entry.kdbxGroupPath}</span>}
                  {entry.targetOrigin && <span className="ml-1.5 font-mono text-[11.5px] text-ink-muted">{entry.targetOrigin}</span>}
                  {entry.errorCode && <span className="ml-1.5 text-[11px] text-ink-muted">({entry.errorCode})</span>}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', auditDecisionClass(entry.decision))}>
                    {auditDecisionLabel(entry.decision, tr)}
                  </span>
                  <span className="text-[11px] text-ink-faint tabular-nums">{formatAuditTime(entry.timestampMs)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
