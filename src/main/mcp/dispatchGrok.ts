import { randomUUID } from 'node:crypto'
import type { DispatchGrokAgentOption } from '@shared/dispatchMcp'
import { runGrokRpc } from '../grok/grokRpc'
import { extractAccountHandleFromJwt, listGrokAccountIds, loadGrokCredential } from '../grok/grokSandAuth'
import { canonicalDispatchAgentId } from './dispatchServer'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function firstString(rec: Record<string, unknown> | undefined, keys: string[]): string {
  if (!rec) return ''
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export async function listGrokAgentsForAccounts(accountIds: string[] = listGrokAccountIds()): Promise<DispatchGrokAgentOption[]> {
  const options: DispatchGrokAgentOption[] = []
  for (const accountId of accountIds) {
    let accountLabel = accountId
    try {
      const credential = await loadGrokCredential(accountId)
      accountLabel =
        (credential?.tokens.accessToken ? extractAccountHandleFromJwt(credential.tokens.accessToken) : undefined) ||
        credential?.tokens.selectedTeamId ||
        accountId
    } catch {
      /* fall back to accountId label */
    }
    const res = await runGrokRpc({ accountId, op: 'listAgents', includeTeamAgents: true }).catch(() => undefined)
    if (!res?.ok) continue
    const root = asRecord(res.data)
    const rows =
      (Array.isArray(root?.['agents']) && root['agents']) ||
      (Array.isArray(root?.['rows']) && root['rows']) ||
      (Array.isArray(res.data) && res.data) ||
      []
    for (const row of rows as unknown[]) {
      const rec = asRecord(row)
      if (!rec) continue
      const agentId = firstString(rec, ['agentId', 'agent_id', 'legacyAgentId', 'id'])
      if (!agentId) continue
      options.push({
        accountId,
        agentId,
        id: canonicalDispatchAgentId(accountId, agentId),
        name: firstString(rec, ['name', 'title']) || 'Grok Bot',
        description: typeof rec['description'] === 'string' ? rec['description'].slice(0, 500) : '',
        accountLabel
      })
    }
  }
  return options
}

export async function runDelegatedGrokTask(
  target: { accountId: string; agentId: string },
  task: string,
  signal: AbortSignal
): Promise<string> {
  const { accountId, agentId } = target
  signal.throwIfAborted()

  let afterUpdatedSeq: string | undefined
  try {
    const watermarkRes = await runGrokRpc(
      { accountId, op: 'listTranscriptEntries', agentId, sessionId: '', limit: 1, watermarkOnly: true },
      signal
    )
    if (watermarkRes.ok) {
      const seq = firstString(asRecord(watermarkRes.data), ['currentUpdatedSeq', 'current_updated_seq', 'watermark'])
      if (seq) afterUpdatedSeq = seq
    }
  } catch {
    /* watermark is best-effort; afterMessageId still anchors the reply */
  }

  const fresh = await runGrokRpc(
    {
      accountId,
      op: 'call',
      method: 'StartFreshGrokBotConversation',
      params: { agent_id: agentId }
    },
    signal
  )
  if (!fresh.ok) throw new Error(fresh.message || 'Could not start a fresh Grok conversation')
  const sessionId = firstString(asRecord(fresh.data), ['sessionId', 'session_id'])

  const messageId = randomUUID()
  const sent = await runGrokRpc(
    {
      accountId,
      op: 'sendUserMessage',
      agentId,
      sessionId,
      messageId,
      text: task,
      sentAtMs: Date.now()
    },
    signal
  )
  if (!sent.ok) throw new Error(sent.message || 'Grok Bot refused the message')
  signal.throwIfAborted()

  const watched = await runGrokRpc(
    {
      accountId,
      op: 'watchUntilReply',
      agentId,
      sessionId,
      afterMessageId: messageId,
      ...(afterUpdatedSeq ? { afterUpdatedSeq } : {}),
      timeoutMs: 115_000
    },
    signal
  )
  if (!watched.ok) {
    throw new Error(signal.aborted ? 'Timed out waiting for the Grok agent reply.' : watched.message || 'Grok watch failed')
  }
  const data = asRecord(watched.data)
  const turnFailed = asRecord(data?.['turnFailed'])
  if (turnFailed) {
    throw new Error(firstString(turnFailed, ['summary', 'code']) || 'Grok Bot turn failed')
  }
  const messages = Array.isArray(data?.['messages']) ? (data!['messages'] as unknown[]) : []
  const parts = messages
    .map((msg) => (typeof asRecord(msg)?.['text'] === 'string' ? (asRecord(msg)!['text'] as string).trim() : ''))
    .filter(Boolean)
  const text = parts.length ? parts.join('\n\n') : typeof data?.['text'] === 'string' ? data['text'].trim() : ''
  if (!text) throw new Error('The Grok agent did not send a text reply before the timeout.')
  return text
}
