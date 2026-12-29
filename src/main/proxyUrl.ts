/** Pure helpers for user-entered proxy URLs (no Electron/undici imports: testable). */

export type ProxyKind = 'http' | 'https' | 'socks'

/** `host:port` → `http://host:port`; preserves `https://` & explicit default ports; returns null for anything unusable. */
export function normalizeProxyUrl(raw: string | undefined | null): string | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
  const withScheme = hasExplicitScheme ? text : `http://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  const kind = proxyKindOf(url.protocol)
  if (!url.hostname || !kind || (url.password && !url.username)) return null

  const afterScheme = withScheme.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '')
  const hostPort = afterScheme.includes('@') ? afterScheme.slice(afterScheme.lastIndexOf('@') + 1) : afterScheme
  const explicitPortMatch = /:(\d+)$/.exec(hostPort)

  if (!hasExplicitScheme && !explicitPortMatch) return null
  if (kind === 'socks' && !url.port && !explicitPortMatch) return null
  if (kind === 'http' && !url.port && !explicitPortMatch) return null

  const rawPort = url.port || explicitPortMatch?.[1] || (kind === 'https' ? '443' : '')
  const portNum = Number(rawPort)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null

  const auth =
    url.username && url.password
      ? `${url.username}:${url.password}@`
      : url.username
        ? `${url.username}@`
        : ''
  return `${url.protocol}//${auth}${url.hostname}:${portNum}`
}

function proxyKindOf(protocol: string): ProxyKind | null {
  switch (protocol) {
    case 'http:':
      return 'http'
    case 'https:':
      return 'https'
    case 'socks:':
    case 'socks5:':
    case 'socks5h:':
      return 'socks'
    default:
      return null
  }
}

export function proxyKind(normalizedUrl: string): ProxyKind | null {
  try {
    return proxyKindOf(new URL(normalizedUrl).protocol)
  } catch {
    return null
  }
}

/** undici only knows socks5://; the proxy resolves names either way. */
export function undiciProxyUrl(normalizedUrl: string): string {
  return normalizedUrl.replace(/^socks5h:\/\//i, 'socks5://').replace(/^socks:\/\//i, 'socks5://')
}

/** URL hostnames keep the IPv6 brackets that TCP sockets do not accept. */
export function unbracketProxyHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** For saving user input: empty → undefined, invalid → throw (never store junk that later goes direct). */
export function requireValidProxyUrl(raw: string | undefined | null): string | undefined {
  if (!(raw ?? '').trim()) return undefined
  const url = normalizeProxyUrl(raw)
  if (!url) throw new Error('代理地址无效：需要 http://、https:// 或 socks5:// 加 主机:端口')
  return url
}

/** For socks-proxy-agent: socks5h so hostnames resolve on the proxy (no local DNS leak). */
export function remoteDnsProxyUrl(normalizedUrl: string): string {
  return normalizedUrl.replace(/^socks5?:\/\//i, 'socks5h://')
}

/**
 * Normalize a hostname or IP literal (including IPv4-mapped IPv6 like `[::ffff:127.0.0.1]`,
 * decimal/short IPv4 like `127.1`, `localhost.`, zone IDs, and wildcard `0.0.0.0`/`::`)
 * and return true when it resolves/maps to the local loopback interface.
 */
export function isLoopbackHost(rawHost: string | undefined): boolean {
  if (!rawHost) return false
  let host = rawHost.trim().toLowerCase()
  if (!host) return false
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const zoneIdx = host.indexOf('%')
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx)
  let normalized: string
  try {
    const u = new URL(`http://${host.includes(':') ? `[${host}]` : host}/`)
    normalized = u.hostname.toLowerCase()
    if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1)
  } catch {
    return false
  }
  const cleanName = normalized.replace(/\.+$/, '')
  if (cleanName === 'localhost' || cleanName.endsWith('.localhost')) return true
  if (normalized === '::1' || normalized === '::' || normalized === '0.0.0.0') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(normalized)) return true
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16)
    const firstOctet = (hi >> 8) & 0xff
    if (firstOctet === 127 || hi === 0) return true
  }
  const mappedDot = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(normalized)
  if (mappedDot) {
    const ip = mappedDot[1]!
    if (ip.startsWith('127.') || ip === '0.0.0.0') return true
  }
  return false
}

/** True only for the canonical loopback hosts written by managed Mihomo bindings. */
export function isCanonicalManagedLoopback(rawHost: string | undefined): boolean {
  if (!rawHost) return false
  const clean = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1'
}
