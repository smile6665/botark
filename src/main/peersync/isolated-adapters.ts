/**
 * PeerSync isolated dispatch is opt-in per adapter.
 * A platform is eligible only when it can run one history-free, tool-free,
 * file-free, ephemeral completion. Every other adapter is rejected with a
 * reason. There is no fallback onto a stateful or tool-enabled session.
 */
import { PLATFORMS } from '../../adapters/platforms'
import type { PlatformId } from '../../adapters/types'
import type { IsolatedModel } from './bot-runner'
import { PeerSyncError } from './errors'

export const DEFAULT_ISOLATED_PLATFORM: PlatformId = 'gemini'
export const ISOLATED_PLATFORMS = ['gemini', 'qwen', 'doubao'] as const
export type IsolatedPlatformId = typeof ISOLATED_PLATFORMS[number]

const UNSUPPORTED_REASONS: Record<Exclude<PlatformId, IsolatedPlatformId>, string> = {
  antigravity: 'Antigravity runs a cloud agent with tools, capsules, and approvals.',
  cue: 'Cue is a Manus agent with tools, media, approvals, and unsolicited streams.',
  dot: 'Dot and native Codex sessions keep tools and persistent rooms or threads.',
  'ds-bot': 'DS Bot is a multi-protocol agent with tools, approvals, and a live feed.',
  'gemini-web': 'Gemini Web reuses Google account threads and web tools. It has no history-free isolated call.',
  fo: 'Fo runs stateful Wajo MCP conversations that can place calls, send email, and make purchases.',
  grok: 'Grok Bot is a remote agent harness with tools, approvals, and a background transcript watch.',
  hark: 'Hark reuses a project conversation and returns tool calls.',
  hermes: 'Hermes is a gateway agent with sessions, tools, and command approvals.',
  'meta-muse': 'Meta Muse keeps web sessions, workspace files, connectors, and egress approvals.',
  orca: 'Orca drives a local CLI agent with a persistent chat session and host execution.',
  today: 'Today keeps a sticky personal thread and polls for unsolicited assistant messages.'
}

export interface IsolatedAdapterAccount {
  id: string
  label: string
}

export interface IsolatedAdapterSupport {
  platformId: PlatformId
  name: string
  supported: boolean
  reason: string | null
}

export interface IsolatedBotCatalog {
  supported: Array<{
    platformId: PlatformId
    name: string
    accounts: IsolatedAdapterAccount[]
  }>
  unsupported: Array<{
    platformId: PlatformId
    name: string
    reason: string
  }>
}

export function isPlatformId(value: string): value is PlatformId {
  return PLATFORMS.some((platform) => platform.id === value)
}

export function isIsolatedPlatform(platformId: string): platformId is IsolatedPlatformId {
  return (ISOLATED_PLATFORMS as readonly string[]).includes(platformId)
}

export function isolatedAdapterReason(platformId: string): string | null {
  if (isIsolatedPlatform(platformId)) return null
  if (!isPlatformId(platformId)) return 'That adapter is not registered for isolated PeerSync dispatch'
  return UNSUPPORTED_REASONS[platformId as Exclude<PlatformId, IsolatedPlatformId>]
}

export function listIsolatedAdapterSupport(): IsolatedAdapterSupport[] {
  return PLATFORMS.map((platform) => {
    const reason = isolatedAdapterReason(platform.id)
    return {
      platformId: platform.id,
      name: platform.name,
      supported: reason === null,
      reason
    }
  })
}

export function assertIsolatedAdapter(platformId: string): asserts platformId is IsolatedPlatformId {
  const reason = isolatedAdapterReason(platformId)
  if (reason) throw new PeerSyncError('unsupported', reason)
}

/**
 * Build a one-shot IsolatedModel. Unsupported adapters throw. The factory
 * never opens a PlatformAdapter session and never falls back to another adapter.
 */
export function createIsolatedModel(
  platformId: string,
  accountId: string
): IsolatedModel {
  assertIsolatedAdapter(platformId)
  if (typeof accountId !== 'string' || !/^[\w-]{1,100}$/.test(accountId)) {
    throw new PeerSyncError('room-invalid', 'Isolated bot account id is invalid')
  }
  if (platformId === 'qwen') {
    return {
      complete: (prompt, signal) => import('../qwen/qwenClient').then((mod) => mod.isolatedQwenComplete(accountId, prompt, signal))
    }
  }
  if (platformId === 'doubao') {
    return {
      complete: (prompt, signal) => import('../doubao/doubaoClient').then((mod) => mod.isolatedDoubaoComplete(accountId, prompt, signal))
    }
  }
  return {
    complete: (prompt, signal) => import('../gemini/geminiClient').then((mod) => mod.isolatedGeminiComplete(accountId, prompt, signal))
  }
}

export async function listIsolatedBotCatalog(
  listAccounts: {
    gemini?: () => Promise<readonly string[]>
    qwen?: () => Promise<readonly string[]>
    doubao?: () => Promise<readonly string[]>
  } = {}
): Promise<IsolatedBotCatalog> {
  const supported: IsolatedBotCatalog['supported'] = []
  const unsupported: IsolatedBotCatalog['unsupported'] = []
  for (const item of listIsolatedAdapterSupport()) {
    if (!item.supported) {
      unsupported.push({ platformId: item.platformId, name: item.name, reason: item.reason ?? 'Unsupported' })
      continue
    }
    const loader = item.platformId === 'qwen'
      ? (listAccounts.qwen ?? defaultQwenAccounts)
      : item.platformId === 'doubao'
        ? (listAccounts.doubao ?? defaultDoubaoAccounts)
        : (listAccounts.gemini ?? defaultGeminiAccounts)
    const accounts = await loader().catch(() => [])
    supported.push({
      platformId: item.platformId,
      name: item.name,
      accounts: accounts.map((id) => ({ id, label: id }))
    })
  }
  return { supported, unsupported }
}

async function defaultGeminiAccounts(): Promise<readonly string[]> {
  const store = await import('../gemini/geminiStore')
  return store.listAccounts()
}

async function defaultQwenAccounts(): Promise<readonly string[]> {
  const store = await import('../qwen/qwenStore')
  return store.listAccounts()
}

async function defaultDoubaoAccounts(): Promise<readonly string[]> {
  const store = await import('../doubao/doubaoStore')
  return store.listAccounts()
}
