import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  FO_ERROR_KEY_REJECTED,
  FO_ERROR_RATE_LIMITED,
  FO_ERROR_REQUEST_FAILED,
  FO_ERROR_UNAVAILABLE
} from '@shared/fo'

const vault = new Map<string, string>()

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))
vi.mock('../securityVault', () => ({
  getVaultSecret: async (key: string) => vault.get(key) ?? null,
  setVaultSecret: async (key: string, value: string) => {
    vault.set(key, value)
  },
  deleteVaultSecret: async (key: string) => {
    vault.delete(key)
  },
  listVaultKeys: (prefix: string) => [...vault.keys()].filter((key) => key.startsWith(prefix))
}))
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('../proxyTransport', () => ({ proxyFetch: vi.fn() }))

import {
  __foEpochFloorCountForTests,
  __setFoToolCallerForTests,
  errorStatus,
  extractToolPayload,
  foAsk,
  foAuthStatus,
  foClearAuth,
  foConfigure,
  foForgetConversation,
  foReply,
  parseFoTurn,
  validateFoApiKey
} from './foClient'

function toolResult(payload: unknown): unknown {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function storedRaw(accountId: string): Record<string, unknown> | null {
  const raw = vault.get(`internal.fo.${accountId}`)
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null
}

beforeEach(() => {
  vault.clear()
  __setFoToolCallerForTests(null)
})

describe('validateFoApiKey', () => {
  it('accepts wak_ keys and rejects others', () => {
    expect(validateFoApiKey(' wak_test123 ')).toBe('wak_test123')
    expect(validateFoApiKey('sk-test')).toBeNull()
    expect(validateFoApiKey('wak_bad key\r\nX-Injected: 1')).toBeNull()
    expect(validateFoApiKey('')).toBeNull()
    expect(validateFoApiKey(undefined)).toBeNull()
  })
})

describe('payload parsing', () => {
  it('extracts JSON text content and structuredContent', () => {
    expect(extractToolPayload(toolResult({ status: 'complete' }))).toEqual({ status: 'complete' })
    expect(extractToolPayload({ structuredContent: { a: 1 } })).toEqual({ a: 1 })
    expect(extractToolPayload({ content: [{ type: 'text', text: 'plain reply' }] })).toEqual({
      response: 'plain reply'
    })
  })

  it('parses turn status, conversation id and reply aliases', () => {
    expect(parseFoTurn({ status: 'working', conversation_id: 'c1', progress: 'Calling…' })).toEqual({
      status: 'working',
      conversationId: 'c1',
      reply: 'Calling…'
    })
    expect(parseFoTurn({ status: 'complete', conversationId: 'c2', response: 'Done' }).status).toBe('complete')
    expect(parseFoTurn({ status: 'failed', message: 'Nope' }).status).toBe('failed')
    expect(parseFoTurn({ response: 'Hi' }).status).toBe('complete')
  })

  it.each(['running', 'queued', 'processing', 'waiting_approval', 'in-progress', 'mystery_state'])(
    'keeps polling on non-terminal or unknown status %s instead of completing (M5)',
    (status) => {
      expect(parseFoTurn({ status, conversationId: 'c1', progress: 'Working on it' })).toEqual({
        status: 'working',
        conversationId: 'c1',
        reply: 'Working on it'
      })
    }
  )

  it('fails closed on explicit error payloads and empty status-less payloads (M5)', () => {
    expect(parseFoTurn({ error: 'rate_limit_exceeded', message: 'Slow down' }).status).toBe('failed')
    expect(parseFoTurn({ error: { code: 'plan_required' }, message: 'Upgrade' }).status).toBe('failed')
    expect(parseFoTurn({ ok: false, message: 'Rejected' }).status).toBe('failed')
    expect(parseFoTurn({}).status).toBe('failed')
    // Null/absent error fields on a normal terminal payload stay complete.
    expect(parseFoTurn({ status: 'complete', error: null, response: 'Done' }).status).toBe('complete')
    expect(parseFoTurn({ status: 'completed', response: 'Done' }).status).toBe('complete')
  })

  it('treats boolean error: true as an explicit failure even without a status', () => {
    expect(parseFoTurn({ error: true, message: 'Plan upgrade required' })).toEqual({
      status: 'failed',
      reply: 'Plan upgrade required'
    })
    expect(parseFoTurn({ error: true, status: 'complete', response: 'Done' }).status).toBe('failed')
    // error: false is not an error.
    expect(parseFoTurn({ error: false, response: 'Done' }).status).toBe('complete')
    expect(parseFoTurn({ status: 'complete', error: false, response: 'Done' }).status).toBe('complete')
  })
})

describe('errorStatus (B3)', () => {
  it('reads StreamableHTTPError.code even when the message omits the status', () => {
    const unauthorized = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code: 401 })
    const forbidden = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code: '403' })
    const rateLimited = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code: 429 })
    const unavailable = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code: 503 })
    expect(errorStatus(unauthorized)).toBe(401)
    expect(errorStatus(forbidden)).toBe(403)
    expect(errorStatus(rateLimited)).toBe(429)
    expect(errorStatus(unavailable)).toBe(503)
  })

  it('ignores JSON-RPC McpError codes and falls back to message parsing', () => {
    expect(errorStatus(Object.assign(new Error('MCP error -32603: Internal error'), { code: -32603 }))).toBe(0)
    expect(errorStatus(new Error('HTTP 401 Unauthorized'))).toBe(401)
    expect(errorStatus(new Error('HTTP 403 Forbidden'))).toBe(403)
    expect(errorStatus(new Error('HTTP 502 Bad Gateway'))).toBe(502)
    expect(errorStatus(new Error('429 Too Many Requests'))).toBe(429)
    expect(errorStatus(new Error('socket hang up'))).toBe(0)
  })
})

describe('foConfigure / foAsk / foReply', () => {
  it('verifies the key before storing it and keeps it out of the status', async () => {
    const calls: string[] = []
    __setFoToolCallerForTests(async (_accountId, apiKey, tool) => {
      calls.push(tool)
      expect(apiKey).toBe('wak_test123')
      return toolResult({ conversations: [] })
    })
    const status = await foConfigure('acc-1', 'wak_test123')
    expect(status.signedIn).toBe(true)
    expect(JSON.stringify(status)).not.toContain('wak_test123')
    expect(calls).toEqual(['list_fo_conversations'])
    expect((await foAuthStatus('acc-1')).signedIn).toBe(true)
  })

  it('does not store a rejected key', async () => {
    __setFoToolCallerForTests(async () => {
      throw Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code: 401 })
    })
    const status = await foConfigure('acc-1', 'wak_bad')
    expect(status).toEqual({ accountId: 'acc-1', signedIn: false, detail: FO_ERROR_KEY_REJECTED })
    expect((await foAuthStatus('acc-1')).signedIn).toBe(false)
  })

  it.each([
    [401, FO_ERROR_KEY_REJECTED],
    [403, FO_ERROR_KEY_REJECTED],
    [429, FO_ERROR_RATE_LIMITED],
    [503, FO_ERROR_UNAVAILABLE]
  ])('classifies StreamableHTTPError code %s on ask (B3)', async (code, message) => {
    __setFoToolCallerForTests(async (_id, _key, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      throw Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint'), { code })
    })
    await foConfigure('acc-1', 'wak_test123')
    expect(await foAsk('acc-1', 'Hi')).toEqual({ ok: false, status: code, message })
  })

  it.each([400, 404, 422])(
    'maps HTTP %s to a generic localized Fo error without echoing the raw response body',
    async (code) => {
      const rawBody = '{"error":"internal_trace_id=abc123","detail":"wak_secret leaked in body"}'
      __setFoToolCallerForTests(async (id, _key, tool) => {
        if (tool === 'list_fo_conversations' && id !== 'acc-2') return toolResult({ conversations: [] })
        throw Object.assign(
          new Error(`Streamable HTTP error: Error POSTing to endpoint: ${rawBody}`),
          { code }
        )
      })
      await foConfigure('acc-1', 'wak_test123')
      const asked = await foAsk('acc-1', 'Hi')
      const replied = await foReply('acc-1')
      for (const res of [asked, replied]) {
        expect(res).toEqual({ ok: false, status: code, message: FO_ERROR_REQUEST_FAILED })
        expect(JSON.stringify(res)).not.toContain('internal_trace_id')
        expect(JSON.stringify(res)).not.toContain('wak_secret')
        expect(JSON.stringify(res)).not.toContain('Streamable HTTP error')
      }
      // foConfigure surfaces the same sanitized key when verification hits a 4xx.
      expect(await foConfigure('acc-2', 'wak_test123')).toEqual({
        accountId: 'acc-2',
        signedIn: false,
        detail: FO_ERROR_REQUEST_FAILED
      })
    }
  )

  it('does not save a key when the MCP tool rejects verification', async () => {
    __setFoToolCallerForTests(async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Task rejected' }]
    }))
    expect(await foConfigure('acc-1', 'wak_test123')).toMatchObject({
      signedIn: false,
      detail: 'Fo reported an MCP tool error'
    })
    expect((await foAuthStatus('acc-1')).signedIn).toBe(false)
  })

  it('does not treat a tool rejection as a reply or store its conversation', async () => {
    __setFoToolCallerForTests(async (_id, _key, tool) =>
      tool === 'list_fo_conversations'
        ? toolResult({ conversations: [] })
        : { isError: true, structuredContent: { conversationId: 'rejected', response: 'Task rejected' } }
    )
    await foConfigure('acc-1', 'wak_test123')
    expect(await foAsk('acc-1', 'Hello')).toMatchObject({ ok: false })
    expect(await foReply('acc-1')).toMatchObject({ ok: false })
    expect((await foAuthStatus('acc-1')).conversationId).toBeUndefined()
  })

  it('treats a 200 OK explicit error payload as failed and does not store its conversation (M5)', async () => {
    __setFoToolCallerForTests(async (_id, _key, tool) =>
      tool === 'list_fo_conversations'
        ? toolResult({ conversations: [] })
        : toolResult({ error: 'rate_limit_exceeded', message: 'Too many tasks', conversationId: 'c-err' })
    )
    await foConfigure('acc-1', 'wak_test123')
    expect(await foAsk('acc-1', 'Hello')).toEqual({
      ok: true,
      status: 'failed',
      conversationId: 'c-err',
      reply: 'Too many tasks'
    })
    expect((await foAuthStatus('acc-1')).conversationId).toBeUndefined()
  })

  it('asks, remembers the conversation, and polls instead of re-asking', async () => {
    const seen: Array<{ tool: string; args: Record<string, unknown> }> = []
    __setFoToolCallerForTests(async (_accountId, _apiKey, tool, args) => {
      seen.push({ tool, args })
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'ask_fo') return toolResult({ status: 'working', conversationId: 'c9', progress: 'On it' })
      if (tool === 'get_fo_reply') return toolResult({ status: 'complete', conversationId: 'c9', response: 'Booked' })
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_test123')
    const asked = await foAsk('acc-1', 'Book a dentist')
    expect(asked).toEqual({ ok: true, status: 'working', conversationId: 'c9', reply: 'On it' })
    const reply = await foReply('acc-1', { waitSeconds: 99 })
    expect(reply).toEqual({ ok: true, status: 'complete', conversationId: 'c9', reply: 'Booked' })
    // Polling reuses the remembered conversation and clamps the wait to 40s.
    expect(seen.at(-1)).toEqual({ tool: 'get_fo_reply', args: { conversationId: 'c9', waitSeconds: 40 } })
    // A follow-up ask continues the same conversation.
    await foAsk('acc-1', 'Thanks')
    expect(seen.at(-1)?.args).toEqual({ message: 'Thanks', conversationId: 'c9' })
  })

  it('fails closed for unconfigured accounts', async () => {
    expect(await foAsk('nope', 'Hi')).toEqual({
      ok: false,
      status: 401,
      message: 'Fo account not configured'
    })
    expect(await foReply('nope')).toEqual({
      ok: false,
      status: 401,
      message: 'Fo account not configured'
    })
  })

  it('clears the remembered conversation when rekeying to a different Wajo key (B4)', async () => {
    __setFoToolCallerForTests(async (_id, _key, tool) =>
      tool === 'list_fo_conversations'
        ? toolResult({ conversations: [] })
        : toolResult({ status: 'complete', conversationId: 'c-old', response: 'Done' })
    )
    await foConfigure('acc-1', 'wak_first')
    await foAsk('acc-1', 'Hi')
    expect((await foAuthStatus('acc-1')).conversationId).toBe('c-old')
    // Saving the same key keeps the thread.
    expect((await foConfigure('acc-1', 'wak_first')).conversationId).toBe('c-old')
    // Switching to a different Wajo account's key drops the old thread.
    const rotated = await foConfigure('acc-1', 'wak_second')
    expect(rotated.signedIn).toBe(true)
    expect(rotated.conversationId).toBeUndefined()
    expect(storedRaw('acc-1')).not.toHaveProperty('conversationId')
  })

  it('forgets the conversation without removing the stored key (M6)', async () => {
    __setFoToolCallerForTests(async (_id, _key, tool) =>
      tool === 'list_fo_conversations'
        ? toolResult({ conversations: [] })
        : toolResult({ status: 'complete', conversationId: 'c1', response: 'Done' })
    )
    await foConfigure('acc-1', 'wak_first')
    await foAsk('acc-1', 'Hi')
    const status = await foForgetConversation('acc-1')
    expect(status).toMatchObject({ signedIn: true })
    expect(status.conversationId).toBeUndefined()
    expect(storedRaw('acc-1')?.apiKey).toBe('wak_first')
  })

  it('does not overwrite a rotated API key when an in-flight turn finishes (B2)', async () => {
    const inFlightAsk = deferred<unknown>()
    __setFoToolCallerForTests(async (_id, _key, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'ask_fo') return inFlightAsk.promise
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_old')
    const turn = foAsk('acc-1', 'Book a table')
    await Promise.resolve()
    // User rotates to a different Wajo account's key while ask_fo is still running.
    await foConfigure('acc-1', 'wak_new')
    inFlightAsk.resolve(toolResult({ status: 'complete', conversationId: 'c-stale', response: 'Booked' }))
    expect(await turn).toMatchObject({ ok: true, conversationId: 'c-stale' })
    const stored = storedRaw('acc-1')
    expect(stored?.apiKey).toBe('wak_new')
    expect(stored).not.toHaveProperty('conversationId')
  })

  it('does not resurrect cleared credentials when an in-flight turn finishes (B2)', async () => {
    const inFlightReply = deferred<unknown>()
    __setFoToolCallerForTests(async (_id, _key, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'get_fo_reply') return inFlightReply.promise
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_old')
    const turn = foReply('acc-1', { conversationId: 'c1' })
    await Promise.resolve()
    await foClearAuth('acc-1')
    inFlightReply.resolve(toolResult({ status: 'complete', conversationId: 'c1', response: 'Late' }))
    expect(await turn).toMatchObject({ ok: true })
    expect(vault.has('internal.fo.acc-1')).toBe(false)
    expect((await foAuthStatus('acc-1')).signedIn).toBe(false)
  })

  it.each(['ask', 'reply'] as const)(
    'does not re-persist a conversation when forgetConversation runs while %s is in flight',
    async (stage) => {
      const inFlight = deferred<unknown>()
      __setFoToolCallerForTests(async (_id, _key, tool) => {
        if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
        if (tool === 'ask_fo') {
          return stage === 'ask'
            ? inFlight.promise
            : toolResult({ status: 'working', conversationId: 'c-old', progress: 'On it' })
        }
        if (tool === 'get_fo_reply') return inFlight.promise
        throw new Error(`unexpected tool ${tool}`)
      })
      await foConfigure('acc-1', 'wak_same')
      if (stage === 'reply') {
        await foAsk('acc-1', 'Book a table')
        expect((await foAuthStatus('acc-1')).conversationId).toBe('c-old')
      }
      const turn = stage === 'ask' ? foAsk('acc-1', 'Book a table') : foReply('acc-1')
      await Promise.resolve()
      // User clicks "New conversation" while the turn is still running (same API key).
      const forgotten = await foForgetConversation('acc-1')
      expect(forgotten.conversationId).toBeUndefined()
      inFlight.resolve(toolResult({ status: 'complete', conversationId: 'c-old', response: 'Booked' }))
      expect(await turn).toMatchObject({ ok: true, conversationId: 'c-old' })
      expect(storedRaw('acc-1')?.apiKey).toBe('wak_same')
      expect(storedRaw('acc-1')).not.toHaveProperty('conversationId')
      expect((await foAuthStatus('acc-1')).conversationId).toBeUndefined()
    }
  )

  it('does not re-persist a conversation after clear + re-configure with the same key while a turn is in flight', async () => {
    const inFlight = deferred<unknown>()
    __setFoToolCallerForTests(async (_id, _key, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'ask_fo') return inFlight.promise
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_same')
    const turn = foAsk('acc-1', 'Book a table')
    await Promise.resolve()
    await foClearAuth('acc-1')
    await foConfigure('acc-1', 'wak_same')
    inFlight.resolve(toolResult({ status: 'complete', conversationId: 'c-stale', response: 'Booked' }))
    expect(await turn).toMatchObject({ ok: true })
    expect(storedRaw('acc-1')?.apiKey).toBe('wak_same')
    expect(storedRaw('acc-1')).not.toHaveProperty('conversationId')
  })

  it('persists conversations again for turns started after forgetConversation', async () => {
    const inFlight = deferred<unknown>()
    let blockNext = true
    __setFoToolCallerForTests(async (_id, _key, tool) => {
      if (tool === 'list_fo_conversations') return toolResult({ conversations: [] })
      if (tool === 'ask_fo') {
        if (blockNext) {
          blockNext = false
          return inFlight.promise
        }
        return toolResult({ status: 'complete', conversationId: 'c-fresh', response: 'Fresh' })
      }
      throw new Error(`unexpected tool ${tool}`)
    })
    await foConfigure('acc-1', 'wak_same')
    const stale = foAsk('acc-1', 'Old task')
    await Promise.resolve()
    await foForgetConversation('acc-1')
    // A new turn started after "New conversation" persists normally.
    await foAsk('acc-1', 'New task', { newConversation: true })
    expect((await foAuthStatus('acc-1')).conversationId).toBe('c-fresh')
    // The older turn finishing later must not overwrite the fresh thread.
    inFlight.resolve(toolResult({ status: 'complete', conversationId: 'c-stale', response: 'Late' }))
    await stale
    expect((await foAuthStatus('acc-1')).conversationId).toBe('c-fresh')
  })

  it('does not grow epochFloors when clearing or forgetting never-configured accounts', async () => {
    __setFoToolCallerForTests(async () => toolResult({ conversations: [] }))
    const baseline = __foEpochFloorCountForTests()
    for (let i = 0; i < 500; i++) {
      await foClearAuth(`ghost-${i}`)
      await foForgetConversation(`ghost-${i}`)
    }
    await foClearAuth('*')
    expect(__foEpochFloorCountForTests()).toBe(baseline)

    // A real account records exactly one floor when cleared, and repeated clears
    // of that now-empty id do not add more.
    await foConfigure('acc-real', 'wak_real')
    await foClearAuth('acc-real')
    expect(__foEpochFloorCountForTests()).toBe(baseline + 1)
    await foClearAuth('acc-real')
    await foClearAuth('acc-real')
    expect(__foEpochFloorCountForTests()).toBe(baseline + 1)
  })
})
