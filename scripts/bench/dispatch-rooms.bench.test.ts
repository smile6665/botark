import { performance } from 'node:perf_hooks'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { buildRoomMessagesPage, DISPATCH_ROOM_SCAN_LIMIT } from '@main/mcp/dispatchRooms'
import { listAllowedDispatchTargets, listAllDispatchTargetOptions } from '@main/mcp/dispatchTargets'
import type { DispatchAgentTarget, DispatchRoomMessageSnapshot, DispatchRoomSnapshot } from '@shared/dispatchMcp'

const RESULTS_FILE = process.env.BOTARK_BENCH_RESULTS || resolve('.cache/bench/results.jsonl')

function record(metric: string, valueMs: number, work: number, errors: number, extra?: Record<string, unknown>) {
  mkdirSync(dirname(RESULTS_FILE), { recursive: true })
  appendFileSync(RESULTS_FILE, JSON.stringify({ metric, valueMs, work, errors, ...extra }) + '\n')
}

function buildReply(i: number): string {
  return [
    `## Room update ${i}: retry backoff and connection pool`,
    'We traced the retry loop and found that on HTTP 502 responses the backoff timer was not reset before the connection pool was rebuilt. @Beta please review whether moving the reset into the socket close callback covers concurrent cancellation.',
    `- Observed RTT for session_${i} jumped from 42ms to 310ms during proxy handshake.`,
    `- Benchmark notes: see \`scripts/bench/retry.bench.test.ts\` and https://example.com/specs/retry-${i}.`,
    '',
    ...Array.from(
      { length: 5 },
      (_, k) =>
        `Note ${k}: iteration ${i}.${k} drained ${120 + k} queued tasks while keeping memory flat at ${64 + k} MiB across all 16 peers.`
    )
  ].join('\n')
}

function buildScanWindow(): DispatchRoomMessageSnapshot[] {
  return Array.from({ length: DISPATCH_ROOM_SCAN_LIMIT }, (_, i) => ({
    id: `msg_${i}`,
    author: `Bot ${i % 6}`,
    authorBotId: `bot_${i % 6}`,
    role: i % 7 === 0 ? 'member' : 'assistant',
    createdAt: 1_700_000_000_000 + i * 1_000,
    text: i % 19 === 0 ? `[TOOL]{"name":"read_file","args":{"i":${i}}}` : buildReply(i)
  }))
}

function buildCatalog() {
  const grokAgents = Array.from({ length: 120 }, (_, i) => ({
    accountId: `acc_${i % 12}`,
    agentId: `agent_${i}`,
    id: `acc_${i % 12}:agent_${i}`,
    name: `Grok Agent ${i}`,
    description: `Handles research and coding tasks #${i}`,
    accountLabel: `Account ${i % 12}`
  }))
  const statelessAccounts = Array.from({ length: 80 }, (_, i) => `api_acc_${i}`)
  const museAccounts = Array.from({ length: 60 }, (_, i) => ({ accountId: `muse_${i}`, label: `Muse ${i}` }))
  const rooms: DispatchRoomSnapshot[] = Array.from({ length: 120 }, (_, r) => ({
    roomId: `room_${r}`,
    name: `Room ${r}`,
    mode: r % 2 === 0 ? 'auto' : 'manual',
    messageCount: 40 + r,
    lastActivityAt: 1_700_000_000_000 + r * 1_000,
    members: Array.from({ length: 6 }, (_, m) => ({
      botId: `bot_${r}_${m}`,
      name: `Member ${m}`,
      platformId: m % 3 === 0 ? 'grok' : m % 3 === 1 ? 'gemini' : 'meta-muse',
      online: true,
      accountId: m % 3 === 0 ? `acc_${(r + m) % 12}` : m % 3 === 1 ? `api_acc_${(r + m) % 80}` : `muse_${(r + m) % 60}`,
      ...(m % 3 === 0 ? { agentId: `agent_${(r * 6 + m) % 120}` } : {})
    }))
  }))
  const allowlist: DispatchAgentTarget[] = [
    ...grokAgents.slice(0, 30).map((a) => ({ accountId: a.accountId, agentId: a.agentId })),
    ...statelessAccounts.slice(0, 25).map((accountId) => ({ kind: 'bot' as const, platformId: 'gemini' as const, accountId })),
    ...museAccounts.slice(0, 20).map((a) => ({ kind: 'bot' as const, platformId: 'meta-muse' as const, accountId: a.accountId })),
    ...rooms.slice(0, 40).map((r) => ({ kind: 'room' as const, roomId: r.roomId }))
  ]
  const deps = {
    listGrokAgents: async () => grokAgents,
    listStatelessAccounts: async () => statelessAccounts,
    listMuseAccounts: async () => museAccounts,
    listRooms: async () => rooms
  }
  return { allowlist, deps }
}

it('bench: builds 20-message Dispatch room pages from 400-message scan windows (20 pages)', () => {
  const messages = buildScanWindow()
  const snapshot = { roomId: 'room_0', hasMore: false, messages }
  for (let i = 0; i < 3; i++) buildRoomMessagesPage(snapshot, { limit: 20 })
  let total = 0
  let work = 0
  const start = performance.now()
  for (let i = 0; i < 20; i++) {
    const page = buildRoomMessagesPage(snapshot, { limit: 20 })
    total += page.messages.length
    if (page.hasMore) work++
  }
  const ms = performance.now() - start
  expect(total).toBe(400)
  expect(work).toBe(20)
  record(
    'dispatch_room_page_400scan_limit20_x20_ms',
    ms,
    messages.reduce((sum, m) => sum + m.text.length, 0) * 20,
    0,
    { scan: DISPATCH_ROOM_SCAN_LIMIT, limit: 20, pages: 20 }
  )
})

it('bench: resolves allowed Dispatch targets across a 115-target multi-platform allowlist (60 calls)', async () => {
  const { allowlist, deps } = buildCatalog()
  const expected = (await listAllowedDispatchTargets(allowlist, deps)).length
  expect(expected).toBeGreaterThan(0)
  let count = 0
  const start = performance.now()
  for (let i = 0; i < 60; i++) {
    count += (await listAllowedDispatchTargets(allowlist, deps)).length
  }
  const ms = performance.now() - start
  expect(count).toBe(expected * 60)
  record('dispatch_allowed_targets_115_x60_ms', ms, allowlist.length * 60, 0, { targets: allowlist.length, calls: 60 })
})

it('bench: builds the full Dispatch target catalog (120 bots + 240 API + 60 Muse + 120 rooms, 30 calls)', async () => {
  const { deps } = buildCatalog()
  const expected = (await listAllDispatchTargetOptions(deps)).length
  expect(expected).toBe(120 + 240 + 60 + 120)
  let count = 0
  const start = performance.now()
  for (let i = 0; i < 30; i++) {
    count += (await listAllDispatchTargetOptions(deps)).length
  }
  const ms = performance.now() - start
  expect(count).toBe(expected * 30)
  record('dispatch_catalog_full_540targets_x30_ms', ms, expected * 30, 0, { targets: expected, calls: 30 })
})
