/**
 * Muse 后台流量计数（排查多账号挂机时的后台流量）。
 *
 * 只记数字，不记内容：网关按 RPC 方法名累计收到的字节和次数，HTTP 按「主机 + 路径（去掉查询串、长 id 折叠）」
 * 累计请求次数和响应字节（有 Content-Length 才记字节）。每 10 分钟往主进程日志写一行汇总，然后清零。
 */

export interface TrafficBucket {
  count: number
  bytes: number
}

type Sink = (line: string) => void

const REPORT_INTERVAL_MS = 10 * 60_000
const TOP_N = 6

const gateway = new Map<string, TrafficBucket>()
const http = new Map<string, TrafficBucket>()
const perAccount = new Map<string, number>()
let sink: Sink | null = null
let timer: ReturnType<typeof setInterval> | null = null
let windowStartedAt = Date.now()

function bump(map: Map<string, TrafficBucket>, key: string, bytes: number, count: number): void {
  const b = map.get(key) ?? { count: 0, bytes: 0 }
  b.count += count
  b.bytes += bytes
  map.set(key, b)
}

function bumpAccount(accountId: string | undefined, bytes: number): void {
  if (!accountId || bytes <= 0) return
  perAccount.set(accountId, (perAccount.get(accountId) ?? 0) + bytes)
}

/** Gateway: one frame of `bytes` arrived for a stream opened by `method` (count=1 once per request). */
export function recordGatewayBytes(accountId: string | undefined, method: string, bytes: number, newRequest = false): void {
  bump(gateway, `gw:${method}`, bytes, newRequest ? 1 : 0)
  bumpAccount(accountId, bytes)
}

/** Collapse ids so one endpoint is one row: /api/x/3f9a…/y → /api/x/:id/y. */
export function httpKey(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname
      .split('/')
      .map((seg) => (seg.length >= 16 || /^\d{3,}$/.test(seg) || /^[0-9a-f-]{12,}$/i.test(seg) ? ':id' : seg))
      .join('/')
    const host = u.hostname.replace(/^[a-z0-9-]{8,64}\.metaaivm\.com$/i, 'vm.metaaivm.com')
    return `${host}${path.length > 60 ? `${path.slice(0, 60)}…` : path}`
  } catch {
    return 'invalid-url'
  }
}

export function recordHttp(accountId: string | undefined, url: string, bytes: number): void {
  bump(http, httpKey(url), Math.max(0, bytes), 1)
  bumpAccount(accountId, Math.max(0, bytes))
}

/** Content-Length of a fetch Response, or 0 when the server streamed it. */
export function responseBytes(res: { headers: { get(name: string): string | null } }): number {
  const n = Number(res.headers.get('content-length') ?? '')
  return Number.isFinite(n) && n > 0 ? n : 0
}

const mb = (n: number) => (n / 1024 / 1024).toFixed(1)

function top(map: Map<string, TrafficBucket>): string {
  return [...map.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes || b[1].count - a[1].count)
    .slice(0, TOP_N)
    .map(([k, v]) => `${k}=${mb(v.bytes)}MB/${v.count}`)
    .join(' ')
}

/** One summary line for the window so far, or null when nothing happened. */
export function summarizeTraffic(now = Date.now()): string | null {
  if (gateway.size === 0 && http.size === 0) return null
  const sum = (m: Map<string, TrafficBucket>) => [...m.values()].reduce((a, b) => a + b.bytes, 0)
  const reqs = (m: Map<string, TrafficBucket>) => [...m.values()].reduce((a, b) => a + b.count, 0)
  const mins = Math.max(1, Math.round((now - windowStartedAt) / 60_000))
  return (
    `muse-traffic ${mins}min accounts=${perAccount.size} gw=${mb(sum(gateway))}MB/${reqs(gateway)}req ` +
    `http=${mb(sum(http))}MB/${reqs(http)}req | gw ${top(gateway)} | http ${top(http)}`
  )
}

export function resetTraffic(now = Date.now()): void {
  gateway.clear()
  http.clear()
  perAccount.clear()
  windowStartedAt = now
}

export function snapshotTraffic(): { gateway: Record<string, TrafficBucket>; http: Record<string, TrafficBucket> } {
  return { gateway: Object.fromEntries(gateway), http: Object.fromEntries(http) }
}

/** Start the 10-minute traffic report (idempotent). */
export function startTrafficReport(write: Sink): void {
  sink = write
  if (timer) return
  windowStartedAt = Date.now()
  timer = setInterval(() => {
    const line = summarizeTraffic()
    if (line) sink?.(line)
    resetTraffic()
  }, REPORT_INTERVAL_MS)
  timer.unref?.()
}
