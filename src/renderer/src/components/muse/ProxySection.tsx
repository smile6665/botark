import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Activity, CheckCircle2, Loader2, ShieldCheck, XCircle } from 'lucide-react'
import type { MihomoNodeItem, MihomoStatusView, MuseProxyConfigInput, MuseProxyMode, MuseProxyTestResult, MuseProxyView } from '@shared/ipc'
import { redactProxyCredentials, type PlatformConnectivityResult } from '@shared/platformConnectivity'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { Select } from '@/components/ui/Select'
import { RefreshButton } from '@/components/muse/RefreshButton'
import { getBridge } from '@/lib/bridge'
import { formatConnectivitySummary } from '@/lib/connectivityCopy'
import { t, useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

const MODES: Array<{ value: MuseProxyMode; label: () => string }> = [
  { value: 'direct', label: () => t('Direct (no proxy)') },
  { value: 'http', label: () => t('HTTP proxy') },
  { value: 'https', label: () => t('HTTPS proxy') },
  { value: 'socks5', label: () => t('SOCKS5') },
  { value: 'socks5h', label: () => t('SOCKS5H (remote DNS)') }
]

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isValidPort(raw: string | undefined): boolean {
  if (!raw || !/^\d+$/.test(raw)) return false
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function validateProxyDraft(input: MuseProxyConfigInput): string | undefined {
  if (input.mode === 'direct') return undefined
  const rawHost = input.host?.trim() ?? ''
  const port = input.port ?? (input.mode === 'https' ? 443 : input.mode === 'http' ? 80 : undefined)
  const portError = t('Proxy host and port (1–65535) are required')
  if (!rawHost) return portError
  // Reject unparsed proxy URLs or `host:port` strings (e.g. `http://127.0.0.1:70000`)
  // instead of letting a defaulted port 80/443 carry them to main's generic host error.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) || rawHost.includes('@') || (rawHost.includes(':') && !/^\[[^\]]+\]$/.test(rawHost))) {
    if (!parseInlineProxyInput(rawHost, input.mode)) {
      const authority = rawHost.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@]*@/, '')
      return /:\d*(?:[/?#]|$)/.test(authority) ? portError : t('Invalid proxy host')
    }
  }
  if (/[\s/@\\?#]/.test(rawHost)) return t('Invalid proxy host')
  if (!Number.isInteger(port) || (port ?? 0) < 1 || (port ?? 0) > 65535) {
    return portError
  }
  return undefined
}

/**
 * Smart parser when a user pastes a complete proxy URL (`https://user:pass@host:port`,
 * `socks5://host:port`, or `host:port:user:pass`) into the Host input box.
 */
export function parseInlineProxyInput(
  raw: string,
  fallbackMode: Exclude<MuseProxyMode, 'direct'> = 'http'
): {
  mode: Exclude<MuseProxyMode, 'direct'>
  host: string
  port?: string
  username?: string
  password?: string
} | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const schemeMatch = /^(https?|socks5h?|socks):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1]!.toLowerCase()
    const mode: Exclude<MuseProxyMode, 'direct'> =
      rawScheme === 'https'
        ? 'https'
        : rawScheme === 'http'
          ? 'http'
          : rawScheme === 'socks5h'
            ? 'socks5h'
            : 'socks5'
    const rest = schemeMatch[2]!.replace(/[/?#].*$/, '')
    const atIdx = rest.lastIndexOf('@')
    const hostPort = atIdx >= 0 ? rest.slice(atIdx + 1) : rest
    const authPart = atIdx >= 0 ? rest.slice(0, atIdx) : ''
    if (!hostPort) return null

    let host = hostPort
    let port: string | undefined
    let extraUser: string | undefined
    let extraPass: string | undefined

    if (hostPort.startsWith('[')) {
      const closeIdx = hostPort.indexOf(']')
      if (closeIdx <= 1) return null
      host = hostPort.slice(0, closeIdx + 1)
      const tail = hostPort.slice(closeIdx + 1)
      if (tail.startsWith(':')) {
        const parts = tail.slice(1).split(':')
        if (parts[0] !== undefined) {
          if (!isValidPort(parts[0])) return null
          port = parts[0]
        }
        if (parts.length > 1) extraUser = parts[1]
        if (parts.length > 2) extraPass = parts.slice(2).join(':')
      } else if (tail) {
        return null
      }
    } else {
      const parts = hostPort.split(':')
      host = parts[0]!.trim()
      if (parts.length >= 2 && parts[1] !== undefined) {
        if (!isValidPort(parts[1])) return null
        port = parts[1]
        if (parts.length > 2) extraUser = parts[2]
        if (parts.length > 3) extraPass = parts.slice(3).join(':')
      }
    }

    if (!port && mode === 'https') port = '443'
    if (!port && mode === 'http') port = '80'

    let username: string | undefined
    let password: string | undefined
    if (authPart) {
      const cIdx = authPart.indexOf(':')
      username = cIdx >= 0 ? safeDecode(authPart.slice(0, cIdx)) : safeDecode(authPart)
      password = cIdx >= 0 ? safeDecode(authPart.slice(cIdx + 1)) : undefined
    } else if (extraUser) {
      username = safeDecode(extraUser)
      password = extraPass ? safeDecode(extraPass) : undefined
    }

    if (!host) return null
    return { mode, host, port, username, password }
  }

  // `host:port:user:pass` or `user:pass@host:port` pasted into Host field
  if (trimmed.includes('@')) {
    const atIdx = trimmed.lastIndexOf('@')
    const authPart = trimmed.slice(0, atIdx)
    const hostPort = trimmed.slice(atIdx + 1)
    const colonIdx = hostPort.lastIndexOf(':')
    if (colonIdx <= 0) return null
    const h = hostPort.slice(0, colonIdx).trim()
    const p = hostPort.slice(colonIdx + 1).trim()
    if (!h || !isValidPort(p)) return null
    const cIdx = authPart.indexOf(':')
    return {
      mode: fallbackMode,
      host: h,
      port: p,
      username: cIdx >= 0 ? safeDecode(authPart.slice(0, cIdx)) : safeDecode(authPart),
      password: cIdx >= 0 ? safeDecode(authPart.slice(cIdx + 1)) : undefined
    }
  }

  if (!trimmed.startsWith('[')) {
    const parts = trimmed.split(':')
    if (parts.length >= 2 && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
      if (!parts[0]!.trim() || !isValidPort(parts[1])) return null
      return {
        mode: fallbackMode,
        host: parts[0]!.trim(),
        port: parts[1]!.trim(),
        username: parts[2]?.trim() || undefined,
        password: parts.length > 3 ? parts.slice(3).join(':') : undefined
      }
    }
  }

  return null
}

/**
 * Per-account isolated egress proxy across all 6 platforms (partition + WSS/RPC transport).
 * Password stored via OS Keychain (`safeStorage`) with fail-closed leak protection.
 */
export function ProxySection({ accountId }: { accountId: string }) {
  return <AccountProxySection key={accountId} accountId={accountId} />
}

function AccountProxySection({ accountId }: { accountId: string }) {
  useDesktopLocale()
  const tr = useT()
  const platformId = useBotStore((s) => s.accounts[accountId]?.platformId)
  const [view, setView] = useState<MuseProxyView | null>(null)
  const [mode, setMode] = useState<MuseProxyMode>('direct')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<MuseProxyTestResult | null>(null)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<PlatformConnectivityResult | null>(null)
  const [error, setError] = useState<string>()
  const [hint, setHint] = useState<string>()
  const [mihomoStatus, setMihomoStatus] = useState<MihomoStatusView | null>(null)
  const [mihomoNodes, setMihomoNodes] = useState<MihomoNodeItem[]>([])
  const [switchingNode, setSwitchingNode] = useState(false)
  const accounts = useBotStore((s) => s.accounts)
  const refreshRequest = useRef(0)
  const mutationRequest = useRef(0)
  const probeRequest = useRef(0)
  const mutating = useRef(false)
  const mounted = useRef(false)

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const refresh = useCallback(async () => {
    if (!mounted.current || mutating.current) return
    const muse = getBridge()?.muse
    if (!muse?.getProxy) {
      setView(null)
      return
    }
    const version = ++refreshRequest.current
    const current = () => mounted.current && refreshRequest.current === version && !mutating.current
    probeRequest.current++
    setProbing(false)
    setProbeResult(null)
    setLoading(true)
    setError(undefined)
    setTestResult(null)
    try {
      const next = await muse.getProxy(accountId)
      if (!current()) return
      setView(next)
      setMode(next.mode)
      setHost(next.host || '')
      setPort(next.port != null ? String(next.port) : '')
      setUsername(next.username || '')
      setPassword('')
      if (muse.mihomoStatus) {
        const ms = await muse.mihomoStatus().catch(() => null)
        if (!current()) return
        setMihomoStatus(ms)
        if (ms?.running && muse.mihomoListNodes) {
          const list = await muse.mihomoListNodes().catch(() => [])
          if (current()) setMihomoNodes(list)
        } else {
          setMihomoNodes([])
        }
      }
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mounted.current && refreshRequest.current === version) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    void refresh()
    return () => {
      refreshRequest.current++
      mutationRequest.current++
      probeRequest.current++
      mutating.current = false
    }
  }, [refresh])

  const handleHostChange = (rawValue: string) => {
    setTestResult(null)
    const fallback: Exclude<MuseProxyMode, 'direct'> = mode === 'direct' ? 'http' : mode
    if (rawValue.includes('://') || rawValue.includes('@') || (rawValue.split(':').length >= 2 && /:\d+/.test(rawValue))) {
      const parsed = parseInlineProxyInput(rawValue, fallback)
      if (parsed) {
        setMode(parsed.mode)
        setHost(parsed.host)
        if (parsed.port) setPort(parsed.port)
        if (parsed.username !== undefined) setUsername(parsed.username)
        if (parsed.password !== undefined) setPassword(parsed.password)
        return
      }
    }
    setHost(rawValue)
  }

  const buildDraftInput = (): MuseProxyConfigInput => ({
    mode,
    host: host.trim() || undefined,
    port: port.trim() ? Number(port) : mode === 'https' ? 443 : mode === 'http' ? 80 : undefined,
    username: username.trim() || undefined,
    password: password || undefined
  })

  const runConnectivityProbe = async () => {
    const muse = getBridge()?.muse
    if (!muse?.testPlatformConnectivity || !platformId || probing || saving || testing) return
    const version = ++probeRequest.current
    const current = () => mounted.current && probeRequest.current === version
    setProbing(true)
    setProbeResult(null)
    try {
      const res = await muse.testPlatformConnectivity(accountId, platformId)
      if (current()) setProbeResult(res)
    } catch (err) {
      if (current()) {
        setProbeResult({
          ok: false,
          platformId,
          egress: 'direct',
          reason: 'network',
          detail: redactProxyCredentials(err instanceof Error ? err.message : String(err)),
          checkedAt: Date.now()
        })
      }
    } finally {
      if (mounted.current) setProbing(false)
    }
  }

  const runTest = async () => {
    const muse = getBridge()?.muse
    if (!muse?.testProxy || testing || saving || probing) return
    const draft = buildDraftInput()
    const validationError = validateProxyDraft(draft)
    if (validationError) {
      setError(validationError)
      setTestResult(null)
      return
    }
    const version = ++mutationRequest.current
    const current = () => mounted.current && mutationRequest.current === version
    mutating.current = true
    setTesting(true)
    setError(undefined)
    setTestResult(null)
    try {
      const res = await muse.testProxy(accountId, draft)
      if (current()) setTestResult(res)
    } catch (err) {
      if (current()) {
        setTestResult({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          checkedAt: Date.now()
        })
      }
    } finally {
      if (current()) mutating.current = false
      if (mounted.current) setTesting(false)
    }
  }

  const save = async () => {
    const muse = getBridge()?.muse
    if (!muse?.setProxy || saving || testing || probing) return
    const draft = buildDraftInput()
    const validationError = validateProxyDraft(draft)
    if (validationError) {
      setError(validationError)
      setHint(undefined)
      return
    }
    const version = ++mutationRequest.current
    const current = () => mounted.current && mutationRequest.current === version
    mutating.current = true
    setSaving(true)
    setError(undefined)
    setHint(undefined)
    try {
      const next = await muse.setProxy(accountId, draft)
      if (!current()) return
      setView(next)
      setMode(next.mode)
      setHost(next.host || '')
      setPort(next.port != null ? String(next.port) : '')
      setUsername(next.username || '')
      setPassword('')
      if (muse.mihomoStatus) {
        const ms = await muse.mihomoStatus().catch(() => null)
        if (!current()) return
        setMihomoStatus(ms)
        if (ms?.running && muse.mihomoListNodes) {
          const list = await muse.mihomoListNodes().catch(() => [])
          if (current()) setMihomoNodes(list)
        } else {
          setMihomoNodes([])
        }
      }
      setHint(
        platformId === 'meta-muse'
          ? t('Proxy saved — reconnect Muse to apply WSS fully')
          : desktopCopy("独立代理已加密生效（钥匙串锁定异常时自动阻断直连防泄漏）", "Dedicated proxy is active. If saved credentials can’t be unlocked, direct connections are blocked.")
      )
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) mutating.current = false
      if (mounted.current) setSaving(false)
    }
  }

  const selectNode = async (nodeName: string) => {
    const muse = getBridge()?.muse
    if (!muse?.mihomoSelectNode || !nodeName || switchingNode || saving || testing) return
    const version = ++mutationRequest.current
    const current = () => mounted.current && mutationRequest.current === version
    mutating.current = true
    setSwitchingNode(true)
    setError(undefined)
    setHint(undefined)
    setTestResult(null)
    try {
      const res = await muse.mihomoSelectNode(accountId, nodeName)
      if (!current()) return
      setMihomoStatus(res.status)
      setView(res.proxy)
      setMode(res.proxy.mode)
      setHost(res.proxy.host || '')
      setPort(res.proxy.port != null ? String(res.proxy.port) : '')
      setUsername(res.proxy.username || '')
      setPassword('')
      if (muse.mihomoListNodes) {
        const list = await muse.mihomoListNodes().catch(() => mihomoNodes)
        if (current()) setMihomoNodes(list)
      }
      setHint(
        desktopCopy(
          '已切换到节点 {0}（127.0.0.1:{1}），正在重连',
          'Switched to node {0} (127.0.0.1:{1}), reconnecting',
          [nodeName, res.proxy.port ?? '']
        )
      )
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (current()) mutating.current = false
      if (mounted.current) setSwitchingNode(false)
    }
  }

  const activeBinding = mihomoStatus?.bindings.find((b) => b.accountId === accountId)

  if (!getBridge()?.muse?.getProxy) {
    return (
      <Section title={t('Account proxy')}>
        <EmptyLine>{t('Proxy settings require the Electron app')}</EmptyLine>
      </Section>
    )
  }

  return (
    <Section
      title={t('Account proxy')}
      action={<RefreshButton loading={loading} disabled={saving || testing || probing} onClick={() => void refresh()} />}
    >
      {error && <p className="pb-1 text-[12px] text-status-error">{desktopNotice(error)}</p>}
      {hint && <p className="pb-1 text-[12px] text-ink-secondary">{desktopNotice(hint)}</p>}
      <p className="mb-2 flex items-center gap-1 text-[11px] text-ink-muted">
        <ShieldCheck className="size-3 shrink-0 text-status-online-ink" aria-hidden />
        <span>{desktopCopy("钥匙串加密存储 · 不可读时自动阻断直连", "Encrypted in Keychain. Direct connections are blocked if credentials can’t be read.")}</span>
      </p>
      <div className="flex flex-col gap-2">
        {mihomoStatus?.running && (mihomoNodes.length > 0 || activeBinding?.status === 'missing') && (
          <div className="flex flex-col gap-1 text-[12px]">
            <span className="font-medium text-ink">
              {desktopCopy('机场节点（Mihomo）', 'Airport node (Mihomo)')}
              {activeBinding?.status === 'missing' && (
                <span className="ml-1.5 text-[11px] font-normal text-status-error">
                  {desktopCopy('· 原节点已失效（已阻断）', '· Node missing (blocked)')}
                </span>
              )}
            </span>
            {mihomoNodes.length > 0 ? (
              <Select
                size="sm"
                variant="field"
                value={activeBinding?.nodeName || ''}
                placeholder={desktopCopy('选择一个节点…', 'Select a node…')}
                disabled={switchingNode || saving || testing}
                onValueChange={(nextNode) => void selectNode(nextNode)}
                options={mihomoNodes.map((n) => {
                  const others = (n.assignedAccountIds ?? []).filter((id) => id !== accountId)
                  return {
                    value: n.name,
                    label: n.name,
                    description:
                      others.length > 0
                        ? desktopCopy('已被使用：{0}', 'In use by: {0}', [
                            others.map((id) => accounts[id]?.displayName || id).join(', ')
                          ])
                        : undefined
                  }
                })}
              />
            ) : (
              <p className="rounded-lg border border-status-error/30 bg-status-error/10 px-2.5 py-1.5 text-[11.5px] text-status-error">
                {desktopCopy(
                  '当前订阅没有可用节点，已保持阻断（REJECT）。请刷新订阅或更换订阅。',
                  'No usable nodes in current subscription; traffic remains blocked (REJECT). Refresh or change subscription.'
                )}
              </p>
            )}
          </div>
        )}
        <div className="flex flex-col gap-1 text-[12px]">
          <span className="font-medium text-ink">{t('Mode')}</span>
          <Select
            size="sm"
            value={mode}
            onValueChange={(next) => {
              setMode(next)
              setTestResult(null)
              if (next === 'https' && !port.trim()) setPort('443')
            }}
            options={MODES.map((m) => ({ value: m.value, label: m.label() }))}
          />
        </div>
        {mode !== 'direct' && (
          <>
            <div className="grid grid-cols-[1fr_84px] gap-1.5">
              <label className="flex flex-col gap-1 text-[12px]">
                <span className="font-medium text-ink">{t('Host')}</span>
                <TextInput
                  value={host}
                  onChange={(e) => handleHostChange(e.target.value)}
                  placeholder={mode === 'https' ? desktopCopy("proxy.example.com 或粘贴完整代理链接", "Proxy.example.com or paste full proxy link") : desktopCopy("127.0.0.1 或粘贴完整代理链接", "127.0.0.1 or paste the full proxy link")}
                />
              </label>
              <label className="flex flex-col gap-1 text-[12px]">
                <span className="font-medium text-ink">{t('Port')}</span>
                <TextInput
                  value={port}
                  onChange={(e) => {
                    setPort(e.target.value)
                    setTestResult(null)
                  }}
                  placeholder={mode === 'https' ? '443' : '7890'}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-[12px]">
              <span className="font-medium text-ink">{t('Username (optional)')}</span>
              <TextInput
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value)
                  setTestResult(null)
                }}
                autoComplete="off"
              />
            </label>
            <label className="flex flex-col gap-1 text-[12px]">
              <span className="font-medium text-ink">
                {t('Password')}
                {view?.hasPassword ? ` · ${t('stored')}` : ''}
              </span>
              <TextInput
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  setTestResult(null)
                }}
                placeholder={view?.hasPassword ? t('Leave blank to keep') : ''}
                autoComplete="new-password"
              />
            </label>
          </>
        )}
        {testResult && (
          <div
            className={
              testResult.ok
                ? 'flex items-center gap-1.5 rounded-lg border border-status-online/30 bg-status-online/10 px-2.5 py-1.5 text-[11.5px] text-status-online-ink'
                : 'flex items-start gap-1.5 rounded-lg border border-status-error/30 bg-status-error/10 px-2.5 py-1.5 text-[11.5px] text-status-error'
            }
          >
            {testResult.ok ? (
              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            ) : (
              <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 break-words">
              {testResult.ok
                ? [
                    mode === 'direct' ? desktopCopy("直连可用", "Direct connection available") : desktopCopy("代理可用", "Proxy Available"),
                    typeof testResult.latencyMs === 'number' ? `${testResult.latencyMs} ms` : null,
                    testResult.country,
                    testResult.exitIp
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : desktopCopy("不可用：{0}", "Unavailable: {0}", [testResult.error || desktopCopy("连接失败", "Connection failed")])}
            </span>
          </div>
        )}
        {probeResult && (
          <div
            data-testid="platform-connectivity-result"
            className={
              probeResult.ok
                ? 'flex items-center gap-1.5 rounded-lg border border-status-online/30 bg-status-online/10 px-2.5 py-1.5 text-[11.5px] text-status-online-ink'
                : 'flex items-start gap-1.5 rounded-lg border border-status-error/30 bg-status-error/10 px-2.5 py-1.5 text-[11.5px] text-status-error'
            }
          >
            {probeResult.ok ? (
              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            ) : (
              <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 break-words">{formatConnectivitySummary(probeResult, tr)}</span>
          </div>
        )}
        <div className="flex items-center gap-1.5">
          {getBridge()?.muse?.testProxy && (
            <Button
              size="sm"
              variant="ghost"
              disabled={testing || saving || probing}
              onClick={() => void runTest()}
              className="flex-1"
            >
              {testing ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <Activity className="size-3.5" aria-hidden />
              )}
              {testing ? desktopCopy("检测中…", "Testing…") : desktopCopy("测试延迟", "Test delay")}
            </Button>
          )}
          {getBridge()?.muse?.testPlatformConnectivity && platformId && (
            <Button
              size="sm"
              variant="ghost"
              disabled={probing || saving || testing}
              onClick={() => void runConnectivityProbe()}
              className="flex-1"
            >
              {probing ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              ) : (
                <Activity className="size-3.5" aria-hidden />
              )}
              {probing ? tr('connectivity.testing') : tr('connectivity.test')}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={saving || testing || probing}
            onClick={() => void save()}
            className="flex-1"
          >
            {t('Save proxy')}
          </Button>
        </div>
      </div>
    </Section>
  )
}
