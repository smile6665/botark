import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { asObj, str } from '@shared/parse'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { RefreshButton } from '@/components/muse/RefreshButton'
import {
  can,
  canPeerChangeTrust,
  DEFAULT_TRUST_PRESETS,
  describePeerActionError,
  isTrustPresetAclError,
  parseActivities,
  parseContacts,
  parseGrants,
  parseInbox,
  parseInvites,
  parseRequests,
  parseRules,
  parseStatus,
  trustChangeUnavailableHint,
  trustPresetLabel,
  type PeerContact,
  type PeerErrorContext,
  type PeerInbox,
  type PeerInvite,
  type PeerRule
} from '@/components/muse/peersModel'
import { getBridge } from '@/lib/bridge'
import { isOnlineAccountStatus } from '@/lib/sidebarCompat'
import { useBotStore } from '@/store/botStore'
import { t } from '@/lib/i18n'

async function readPeers(accountId: string) {
  const muse = getBridge()?.muse
  if (!muse?.rpc) return null
  const st = parseStatus(await muse.rpc({ accountId, method: 'peers.status', params: {} }))
  if (!st.supported) return null
  const ops = st.allowedOperations
  const [contacts, invites, inbox, requests, activities, grants] = await Promise.all([
    can(ops, 'list_contacts') ? muse.rpc({ accountId, method: 'peers.list', params: {} }).then(parseContacts).catch(() => []) : [],
    can(ops, 'list_invitations') ? muse.rpc({ accountId, method: 'peers.invites.list', params: {} }).then(parseInvites).catch(() => []) : [],
    can(ops, 'list_invitations') || can(ops, 'accept_invitation')
      ? muse.rpc({ accountId, method: 'peers.inbox.list', params: {} }).then(parseInbox).catch(() => []) : [],
    can(ops, 'list_requests') ? muse.rpc({ accountId, method: 'peers.requests.list', params: {} }).then(parseRequests).catch(() => []) : [],
    muse.rpc({ accountId, method: 'peers.activity.list', params: { limit: 20 } }).then(parseActivities).catch(() => []),
    muse.rpc({ accountId, method: 'grants.list', params: {} }).then(parseGrants).catch(() => [])
  ])
  return { st, contacts, invites, inbox, requests, activities, grants }
}

const peerReads = new Map<string, ReturnType<typeof readPeers>>()

function loadPeers(accountId: string, fresh: boolean) {
  const existing = peerReads.get(accountId)
  if (existing && !fresh) return existing
  const request = readPeers(accountId).finally(() => {
    if (peerReads.get(accountId) === request) peerReads.delete(accountId)
  })
  peerReads.set(accountId, request)
  return request
}

export function PeersSection({ accountId }: { accountId: string }) {
  return <AccountPeersSection key={accountId} accountId={accountId} />
}

function AccountPeersSection({ accountId }: { accountId: string }) {
  useDesktopLocale()
  const connected = useBotStore((s) => isOnlineAccountStatus(s.accounts[accountId]?.status))
  const allAccounts = useBotStore((s) => s.accounts)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<{ raw: unknown; context: PeerErrorContext }>()
  const [hint, setHint] = useState<string>()
  const [unavailable, setUnavailable] = useState(false)
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof readPeers>>>(null)
  const { st: peersStatus, contacts = [], invites = [], inbox = [], requests = [], activities = [], grants = [] } = snapshot ?? {}
  const [selectedPeerForRules, setSelectedPeerForRules] = useState<string | null>(null)
  const [peerRules, setPeerRules] = useState<PeerRule[]>([])
  const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string | null>(null)
  const [newRuleText, setNewRuleText] = useState('')
  const [fragment, setFragment] = useState('')
  const [targetAccountId, setTargetAccountId] = useState('')
  const [busy, setBusy] = useState<string>()
  const [sasCode, setSasCode] = useState<string>()
  const [confirmDisconnect, setConfirmDisconnect] = useState<string>()
  const [trustDenied, setTrustDenied] = useState(false)
  const [trustBusy, setTrustBusy] = useState<ReadonlySet<string>>(new Set())
  const trustBusyRef = useRef<Set<string>>(new Set())

  const otherMuseAccounts = Object.values(allAccounts).filter(
    (a) => a.platformId === 'meta-muse' && a.id !== accountId && a.status !== 'offline'
  )

  const request = useRef(0)
  const rulesRequest = useRef(0)
  const selectedRules = useRef<string | null>(null)
  const mounted = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async (fresh = false) => {
    if (!mounted.current) return
    const version = ++request.current
    const current = () => mounted.current && version === request.current
    setLoading(true)
    setError(undefined)
    setTrustDenied(false)
    try {
      const result = await loadPeers(accountId, fresh)
      if (!current()) return
      setSnapshot(result)
      setUnavailable(!result)
    } catch (err) {
      if (!current()) return
      setSnapshot(null)
      setError({ raw: err, context: 'refresh' })
      setUnavailable(true)
    } finally {
      if (current()) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    if (connected) void refresh()
    else {
      setSnapshot(null)
      setLoading(false)
    }
    return () => { request.current++ }
  }, [connected, refresh])

  const run = async (key: string, fn: () => Promise<void>) => {
    const isTrust = key.startsWith('trust:')
    setBusy(key)
    setError(undefined)
    setHint(undefined)
    try {
      await fn()
      if (mounted.current) await refresh(true)
    } catch (err) {
      if (!mounted.current) return
      if (isTrust && isTrustPresetAclError(err)) setTrustDenied(true)
      setError({ raw: err, context: isTrust ? 'trust' : 'action' })
    } finally {
      if (mounted.current) setBusy(undefined)
    }
  }

  const createInvite = () =>
    void run('create', async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      const raw = await muse.rpc({ accountId, method: 'peers.invites.create', params: {} })
      const o = asObj(raw) || {}
      if (!mounted.current) return
      const frag = str(o['fragment'])
      const inviteId = str(o['invite_id_b64'] || o['invite_id'] || o['inviteId'])
      setHint(
        frag
          ? t('Invite created — copy fragment below')
          : inviteId
            ? `${t('Invite created')}: ${inviteId}`
            : t('Invite created')
      )
      if (frag) {
        try {
          await navigator.clipboard.writeText(frag)
          setHint(t('Invite fragment copied'))
        } catch {
          /* ignore */
        }
      }
    })

  /** Cross-account helper: create invite on current account and deliver to another local BotHub Muse account's inbox. */
  const deliverInviteToOtherAccount = (inv: PeerInvite, targetId: string) =>
    void run(`deliver:${inv.inviteId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc || !targetId) return
      if (!inv.inviteB64) throw new Error('Invite has no invite_b64 payload for inbox delivery')
      await muse.rpc({
        accountId: targetId,
        method: 'peers.inbox.deliver',
        params: {
          delivery_id: inv.inviteId,
          invite_b64: inv.inviteB64,
          sender_display_name: allAccounts[accountId]?.displayName || accountId,
          expires_at: inv.expiresAtMs ?? Date.now() + 86_400_000
        }
      })
      setHint(desktopCopy("已投递到目标账号收件箱 — 请切换到该账号点击接受", "Sent to the target inbox. Switch accounts to accept it."))
    })

  const revokeInvite = (inviteId: string) =>
    void run(`revoke:${inviteId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({ accountId, method: 'peers.invites.revoke', params: { invite_id: inviteId } })
      setHint(t('Invite revoked'))
    })

  const openAndAccept = () =>
    void run('accept', async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      const frag = fragment.trim()
      if (!frag) throw new Error(t('Paste an invite fragment first'))
      await muse.rpc({ accountId, method: 'peers.invites.open', params: { fragment: frag } })
      await muse.rpc({ accountId, method: 'peers.invites.accept', params: { fragment: frag } })
      setFragment('')
      setHint(t('Invite accepted — confirm SAS if prompted'))
    })

  const declineInbox = (deliveryId: string) =>
    void run(`decline:${deliveryId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({ accountId, method: 'peers.inbox.decline', params: { delivery_id: deliveryId } })
      setHint(t('Inbox invite declined'))
    })

  const acceptInbox = (item: PeerInbox) =>
    void run(`accept-inbox:${item.deliveryId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({
        accountId,
        method: 'peers.invites.accept',
        params: item.inviteB64
          ? { invite_b64: item.inviteB64, delivery_id: item.deliveryId }
          : { delivery_id: item.deliveryId }
      })
      setHint(t('Invite accepted — confirm SAS if prompted'))
    })

  const readSas = (relationshipGenerationId: string) =>
    void run(`sas:${relationshipGenerationId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      const raw = await muse.rpc({
        accountId,
        method: 'peers.requests.sas',
        params: { relationship_generation_id: relationshipGenerationId }
      })
      const o = asObj(raw) || {}
      const code = str(o['sas'] || o['code'] || o['safety_code'] || o['safetyCode'] || JSON.stringify(raw).slice(0, 120))
      setSasCode(code)
      setHint(t('Compare this safety code with your peer, then confirm'))
    })

  const confirmSas = (relationshipGenerationId: string) =>
    void run(`sas-confirm:${relationshipGenerationId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({
        accountId,
        method: 'peers.requests.sas.confirm',
        params: { relationship_generation_id: relationshipGenerationId }
      })
      setSasCode(undefined)
      setHint(t('Safety code confirmed'))
    })

  const updateTrustPreset = (peer: PeerContact, preset: string) => {
    if (!canUpdatePeerTrust(peer) || preset === peer.trustPreset) return
    if (trustBusyRef.current.has(peer.museId)) return
    trustBusyRef.current.add(peer.museId)
    setTrustBusy(new Set(trustBusyRef.current))
    void run(`trust:${peer.museId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({
        accountId,
        method: 'peers.update',
        params: { muse_id: peer.museId, trust_preset: preset }
      })
      setHint(t('Trust preset updated'))
    }).finally(() => {
      trustBusyRef.current.delete(peer.museId)
      if (mounted.current) setTrustBusy(new Set(trustBusyRef.current))
    })
  }

  const resetPeerConversation = (peer: PeerContact) =>
    void run(`reset-conv:${peer.museId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({
        accountId,
        method: 'peers.reset_conversation',
        params: { muse_id: peer.museId }
      })
      setHint(t('Peer conversation reset'))
    })

  const refreshPeerRules = async (museId: string) => {
    const muse = getBridge()?.muse
    if (!mounted.current || selectedRules.current !== museId || !muse?.rpc) return
    const version = ++rulesRequest.current
    const raw = await muse.rpc({ accountId, method: 'peers.rules.list', params: { muse_id: museId } }).catch(() => null)
    if (mounted.current && version === rulesRequest.current && selectedRules.current === museId) setPeerRules(parseRules(raw))
  }

  const loadPeerRules = (museId: string) => {
    const next = selectedRules.current === museId ? null : museId
    selectedRules.current = next
    setSelectedPeerForRules(next)
    setPeerRules([])
    rulesRequest.current++
    if (next) void refreshPeerRules(next)
  }

  const addPeerRule = (museId: string) =>
    void run(`rule-add:${museId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc || !newRuleText.trim()) return
      await muse.rpc({
        accountId,
        method: 'peers.rules.set',
        params: { muse_id: museId, instruction: newRuleText.trim(), rule: newRuleText.trim() }
      })
      setNewRuleText('')
      await refreshPeerRules(museId)
    })

  const deletePeerRule = (museId: string, ruleId: string) =>
    void run(`rule-del:${ruleId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({
        accountId,
        method: 'peers.rules.delete',
        params: { muse_id: museId, rule_id: ruleId }
      })
      await refreshPeerRules(museId)
    })

  const dismissActivity = (activityId: string) =>
    void run(`dismiss:${activityId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      await muse.rpc({ accountId, method: 'peers.activity.dismiss', params: { activity_id: activityId } })
    })

  const disconnect = (peer: PeerContact) => {
    if (confirmDisconnect !== peer.museId) {
      setConfirmDisconnect(peer.museId)
      return
    }
    void run(`disc:${peer.museId}`, async () => {
      const muse = getBridge()?.muse
      if (!muse?.rpc) return
      if (!peer.relationshipGenerationId) throw new Error(t('Missing relationship ids for disconnect'))
      await muse.rpc({
        accountId,
        method: 'peers.disconnect',
        params: {
          muse_id: peer.museId,
          relationship_generation_id: peer.relationshipGenerationId,
          relationship_revision: peer.relationshipRevision ?? 1,
          relationship_started_at_ms: peer.relationshipStartedAtMs ?? Date.now(),
          request_expires_at_ms: peer.requestExpiresAtMs ?? Date.now() + 60_000
        }
      })
      setConfirmDisconnect(undefined)
      setHint(t('Peer disconnected'))
    })
  }

  const ops = peersStatus?.allowedOperations || []
  const presets = peersStatus?.trustPresets || DEFAULT_TRUST_PRESETS
  const canChangeTrust = !trustDenied && can(ops, 'change_trust_preset')
  const canUpdatePeerTrust = (peer: PeerContact) => !trustDenied && canPeerChangeTrust(peer, ops)
  const showTrustUnavailableHint =
    !canChangeTrust || contacts.some((peer) => !canUpdatePeerTrust(peer))
  const errorMessage = error ? describePeerActionError(error.raw, error.context) : undefined

  return (
    <Section
      title={t('Trusted Network')}
      count={contacts.length || undefined}
      action={<RefreshButton loading={loading} onClick={() => void refresh()} />}
    >
      {errorMessage && <p className="pb-1 text-[12px] text-status-error">{desktopNotice(errorMessage)}</p>}
      {hint && <p className="pb-1 text-[12px] text-ink-secondary">{desktopNotice(hint)}</p>}
      {sasCode && (
        <p className="mb-2 rounded-lg bg-sunken px-2.5 py-2 font-mono text-[13px] text-ink">{sasCode}</p>
      )}
      {unavailable ? (
        <EmptyLine>{t('Trusted Network unavailable')}</EmptyLine>
      ) : (
        <div className="flex flex-col gap-3">
          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
              {t('Contacts')}
            </p>
            {showTrustUnavailableHint && (
              <p className="mb-1.5 text-[11px] text-ink-muted">{trustChangeUnavailableHint()}</p>
            )}
            {contacts.length === 0 ? (
              <EmptyLine>{t('No Trusted Network contacts')}</EmptyLine>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {contacts.map((p) => (
                  <li key={p.museId} className="rounded-lg bg-surface px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0">
                        <span className="block truncate text-[13px] font-medium text-ink">{p.displayName}</span>
                        <span className="block truncate text-[11px] text-ink-muted">
                          {p.museId}
                          {p.trustPreset ? ` · ${trustPresetLabel(p.trustPreset)}` : ''}
                        </span>
                      </span>
                      <Select
                        size="xs"
                        variant="pill"
                        aria-label="Trust preset"
                        disabled={!canUpdatePeerTrust(p) || trustBusy.has(p.museId)}
                        value={p.trustPreset ?? ''}
                        placeholder={p.trustPreset ? trustPresetLabel(p.trustPreset) : desktopCopy('信任…', 'trust…')}
                        onValueChange={(next) => {
                          if (next && next !== p.trustPreset) updateTrustPreset(p, next)
                        }}
                        className="w-28 shrink-0"
                        options={presets.map((pr) => ({ value: pr, label: trustPresetLabel(pr) }))}
                      />
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <Button size="sm" variant="ghost" onClick={() => void loadPeerRules(p.museId)}>
                        {selectedPeerForRules === p.museId ? desktopCopy("收起规则", "Hide rules") : desktopCopy("规则", "Rule")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(busy)}
                        onClick={() => resetPeerConversation(p)}
                      >{desktopCopy("重置对话", "Reset conversation")}</Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy?.startsWith('disc:') || !can(ops, 'disconnect')}
                        onClick={() => disconnect(p)}
                      >
                        {confirmDisconnect === p.museId ? t('Confirm remove') : t('Remove')}
                      </Button>
                    </div>
                    {selectedPeerForRules === p.museId && (
                      <div className="mt-2 border-t border-line pt-2 text-[11px]">
                        <div className="mb-1.5 flex gap-1">
                          <TextInput
                            value={newRuleText}
                            onChange={(e) => setNewRuleText(e.target.value)}
                            placeholder={desktopCopy("添加针对该联系人的指令规则…", "Add instructions for this contact…")}
                            aria-label="Peer rule"
                            className="h-6 flex-1 text-[11px]"
                          />
                          <Button size="sm" onClick={() => addPeerRule(p.museId)}>{desktopCopy("添加", "Add")}</Button>
                        </div>
                        {peerRules.length === 0 ? (
                          <p className="text-ink-muted">{desktopCopy("暂无特定规则", "No rules for this contact")}</p>
                        ) : (
                          <ul className="flex flex-col gap-1">
                            {peerRules.map((r) => (
                              <li key={r.id} className="flex items-center justify-between gap-2 rounded bg-hover px-2 py-1">
                                <span className="truncate text-ink">{r.ruleText}</span>
                                {confirmDeleteRuleId === r.id ? (
                                  <Button
                                    size="sm"
                                    variant="danger-confirm"
                                    onBlur={() => setConfirmDeleteRuleId(null)}
                                    onClick={() => {
                                      setConfirmDeleteRuleId(null)
                                      deletePeerRule(p.museId, r.id)
                                    }}
                                    className="h-7 px-2 text-[11px]"
                                  >
                                    {t('Confirm delete')}
                                  </Button>
                                ) : (
                                  <IconButton
                                    tone="danger"
                                    label={t('Delete')}
                                    onClick={() => setConfirmDeleteRuleId(r.id)}
                                  >
                                    <Trash2 />
                                  </IconButton>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
              {t('Outbound invites')}
            </p>
            <div className="mb-2 flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={Boolean(busy) || !can(ops, 'create_invitation')}
                onClick={createInvite}
              >
                {t('Create invite')}
              </Button>
            </div>
            {invites.length === 0 ? (
              <EmptyLine>{t('No outbound invites')}</EmptyLine>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {invites.map((inv) => (
                  <li key={inv.inviteId} className="flex flex-col gap-1.5 rounded-lg bg-surface px-2.5 py-2 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-mono text-ink">{inv.fragment || inv.inviteId}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy === `revoke:${inv.inviteId}`}
                        onClick={() => revokeInvite(inv.inviteId)}
                      >
                        {t('Revoke')}
                      </Button>
                    </div>
                    {inv.inviteB64 && otherMuseAccounts.length > 0 && (
                      <div className="flex items-center gap-1.5 border-t border-line pt-1.5">
                        <Select
                          size="xs"
                          value={targetAccountId}
                          placeholder={desktopCopy("选择本机其它 Muse 账号投递…", "Send to another local Muse account…")}
                          onValueChange={(next) => setTargetAccountId(next)}
                          className="flex-1"
                          options={otherMuseAccounts.map((acc) => ({
                            value: acc.id,
                            label: `${acc.displayName} (${acc.handle})`
                          }))}
                        />
                        <Button
                          size="sm"
                          disabled={!targetAccountId || Boolean(busy)}
                          onClick={() => deliverInviteToOtherAccount(inv, targetAccountId)}
                        >{desktopCopy("投递收件箱", "Send to inbox")}</Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
              {t('Accept invite')}
            </p>
            <div className="flex gap-2">
              <TextInput
                value={fragment}
                onChange={(e) => setFragment(e.target.value)}
                placeholder={t('Invite fragment')}
                aria-label={t('Invite fragment')}
                disabled={Boolean(busy)}
              />
              <Button
                size="sm"
                variant="primary"
                disabled={Boolean(busy) || fragment.trim().length < 4 || !can(ops, 'accept_invitation')}
                onClick={openAndAccept}
              >
                {t('Accept')}
              </Button>
            </div>
            <p className="mt-1 text-[11px] text-ink-muted">{t('Never auto-accepts — requires your click')}</p>
          </div>

          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
              {t('Inbox')}
            </p>
            {inbox.length === 0 ? (
              <EmptyLine>{t('Inbox empty')}</EmptyLine>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {inbox.map((item) => (
                  <li key={item.deliveryId} className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-2">
                    <span className="min-w-0 truncate text-[12px] text-ink">
                      {item.senderDisplayName || item.deliveryId}
                    </span>
                    <span className="flex shrink-0 gap-1">
                      <Button size="sm" disabled={Boolean(busy)} onClick={() => acceptInbox(item)}>
                        {t('Accept')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={Boolean(busy)}
                        onClick={() => declineInbox(item.deliveryId)}
                      >
                        {t('Decline')}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
              {t('Pairing requests')}
            </p>
            {requests.length === 0 ? (
              <EmptyLine>{t('No pairing requests')}</EmptyLine>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {requests.map((req) => (
                  <li key={req.relationshipGenerationId} className="rounded-lg bg-surface px-2.5 py-2">
                    <p className="truncate text-[12px] font-medium text-ink">
                      {req.displayName || req.relationshipGenerationId}
                    </p>
                    <p className="text-[11px] text-ink-muted">
                      {[req.direction, req.status].filter(Boolean).join(' · ')}
                    </p>
                    <div className="mt-1.5 flex gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={Boolean(busy) || !can(ops, 'read_safety_code')}
                        onClick={() => readSas(req.relationshipGenerationId)}
                      >
                        {t('Show SAS')}
                      </Button>
                      <Button
                        size="sm"
                        disabled={Boolean(busy) || !can(ops, 'confirm_safety_code')}
                        onClick={() => confirmSas(req.relationshipGenerationId)}
                      >
                        {t('Confirm SAS')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {grants.length > 0 && (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
                Issued Access Grants
              </p>
              <ul className="flex flex-col gap-1">
                {grants.map((g) => (
                  <li key={g.id} className="truncate rounded-lg bg-surface px-2.5 py-1.5 text-[12px] text-ink">
                    {g.label}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {activities.length > 0 && (
            <div>
              <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-ink-muted uppercase">
                Peer Activity
              </p>
              <ul className="flex flex-col gap-1">
                {activities.map((a) => (
                  <li key={a.id} className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5 text-[12px]">
                    <span className="min-w-0 truncate text-ink">{a.text}</span>
                    <Button size="sm" variant="ghost" onClick={() => dismissActivity(a.id)}>
                      Dismiss
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Section>
  )
}
