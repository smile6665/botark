import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { closeProxyDispatchers, proxyFetch } from '../proxyTransport'
import {
  createCursorChecksum,
  GrokConnectClient,
  GrokConnectError,
  GROK_BOT_ATTACHMENT_UPLOAD_MODE,
  GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL,
  GROK_SAND_CLIENT_VERSION,
  GROK_SERVICES,
  GROK_USER_MESSAGE_INITIATOR,
  normalizePresignedUploadHeaders,
  parseAttachmentUploadMode,
  parseAttachmentUploadRefusal,
  sandUserAgent,
  sanitizeUploadTransportError,
  sendableDeviceTimeZone
} from './connectClient'

function encodeConnectFrame(flag: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.alloc(5)
  header[0] = flag
  header.writeUInt32BE(body.length, 1)
  return Buffer.concat([header, body])
}

describe('GrokConnectClient (Sand 0.79.3 wire protocol)', () => {
  it('builds authentic Sand/0.79.3 User-Agent without fake Chrome/Electron suffixes', () => {
    const ua = sandUserAgent('darwin', '0.79.3')
    expect(ua).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Sand/0.79.3 Safari/537.36'
    )
    expect(ua).not.toContain('Chrome/')
    expect(ua).not.toContain('Electron/')
  })

  it('generates valid x-cursor-checksum prefixed with obfuscated 6-byte timestamp', () => {
    const machineId = '8b1d4567-e89b-12d3-a456-426614174000'
    const checksum = createCursorChecksum(machineId, 1_762_000_000_000)
    expect(checksum.endsWith(machineId)).toBe(true)
    expect(checksum.slice(0, checksum.length - machineId.length)).toHaveLength(8)
  })

  it('sends Sand 0.79.3 headers, x-sand-box-namespace: prod, and valid SendGrokBotUserMessage enum', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ dispatched: true, delivery: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const client = new GrokConnectClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      auth: {
        accessToken: 'tok_redacted_test',
        machineId: 'machine-uuid-1',
        teamId: 'team-42'
      }
    })

    const res = await client.sendUserMessage({
      agentId: 'agent-1',
      messageId: 'msg-1',
      text: 'Hello Grok',
      sentAtMs: 1_762_000_000_000,
      attachmentPaths: ['att://alias-1']
    })

    expect(res['dispatched']).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(
      'https://api2.cursor.sh/aiserver.v1.GrokBotService/SendGrokBotUserMessage'
    )

    const headers = calls[0]!.init.headers as Record<string, string>
    expect(headers['authorization']).toBe('Bearer tok_redacted_test')
    expect(headers['x-cursor-client-type']).toBe('sand')
    expect(headers['x-cursor-client-version']).toBe(GROK_SAND_CLIENT_VERSION)
    expect(headers['x-sand-box-namespace']).toBe('prod')
    expect(headers['x-cursor-team-id']).toBe('team-42')
    expect(headers['x-cursor-client-source']).toBe('sand-desktop')
    expect(headers['x-cursor-client-app']).toBeUndefined()
    expect(headers['x-amzn-trace-id']).toBeUndefined()
    expect(headers['x-cursor-client-arch']).toBeUndefined()
    expect(headers['x-cursor-client-device-type']).toBeUndefined()
    expect(headers['accept']).toBeUndefined()
    expect(headers['accept-language']).toBeUndefined()
    expect(headers['sec-fetch-site']).toBeUndefined()

    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(body['initiator']).toBe(GROK_USER_MESSAGE_INITIATOR.USER)
    expect(body['initiator']).not.toBe('composer')
    expect(body['attachment_paths']).toEqual(['att://alias-1'])
    expect(body['renders_mcp_elicitation_forms']).toBe(true)
    expect(body).not.toHaveProperty('rendered_card_kinds')
  })

  describe('sendableDeviceTimeZone', () => {
    it('returns undefined for empty, invalid, and UTC zones', () => {
      expect(sendableDeviceTimeZone()).toBeUndefined()
      expect(sendableDeviceTimeZone('')).toBeUndefined()
      expect(sendableDeviceTimeZone('UTC')).toBeUndefined()
      expect(sendableDeviceTimeZone('Etc/UTC')).toBeUndefined()
      expect(sendableDeviceTimeZone('Not/AZone')).toBeUndefined()
    })

    it('returns the zone for a valid non-UTC zone', () => {
      expect(sendableDeviceTimeZone('America/New_York')).toBe('America/New_York')
      expect(sendableDeviceTimeZone('Asia/Shanghai')).toBe('Asia/Shanghai')
    })
  })

  it('sends x-cursor-timezone only on SendGrokBotUserMessage for a non-UTC zone', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(JSON.stringify({ dispatched: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const client = new GrokConnectClient({
      fetchImpl: mockFetch as unknown as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-uuid-1' },
      timeZone: 'America/New_York'
    })

    await client.sendUserMessage({ agentId: 'agent-1', messageId: 'msg-1', text: 'hi' })
    await client.listAgents()

    const sendCall = calls.find((c) => c.url.endsWith('/SendGrokBotUserMessage'))
    const listCall = calls.find((c) => c.url.endsWith('/ListGrokBotAgents'))
    expect(sendCall).toBeDefined()
    expect(listCall).toBeDefined()
    expect((sendCall!.init.headers as Record<string, string>)['x-cursor-timezone']).toBe('America/New_York')
    expect((listCall!.init.headers as Record<string, string>)['x-cursor-timezone']).toBeUndefined()
  })

  it('routes SandBoxService and AgentStoreService calls to their respective service paths', async () => {
    const urls: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request) => {
        urls.push(String(input))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await client.unary('GetSandBoxRunState', {}, 'sandbox')
    await client.unary(
      'ReadAgentStoreFile',
      { store_id: 's1', relative_path: 'doc.md' },
      'agentstore'
    )

    expect(urls).toEqual([
      `https://api2.cursor.sh/${GROK_SERVICES.sandbox}/GetSandBoxRunState`,
      `https://api2.cursor.sh/${GROK_SERVICES.agentstore}/ReadAgentStoreFile`
    ])
  })

  it('completes 3-step SINGLE_PUT attachment upload and returns attachment alias', async () => {
    const methods: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        methods.push(method)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: {
                url: 'https://storage.cursor.sh/put-part-1',
                headers: { 'x-amz-acl': 'private' }
              }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage.cursor.sh/put-part-1') {
          return new Response('', { status: 200, headers: { etag: '"etag-part-1"' } })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              alias: 'store://agent-1/uploads/diagram.png',
              fileName: 'diagram.png',
              sizeBytes: 4,
              contentType: 'image/png'
            }),
            { status: 200 }
          )
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const out = await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'diagram.png',
      mimeType: 'image/png',
      bytes: Buffer.from([137, 80, 78, 71])
    })

    expect(out.alias).toBe('store://agent-1/uploads/diagram.png')
    expect(methods).toEqual(['POST', 'PUT', 'POST'])
  })

  it('streams Connect length-prefixed frames in watchTranscripts until end-of-stream', async () => {
    const f1 = encodeConnectFrame(0x00, {
      agentState: { agentId: 'agent-1', isRunning: true }
    })
    const f2 = encodeConnectFrame(0x00, {
      rows: {
        agentId: 'agent-1',
        entries: [{ seq: '5', entryKind: 'send-message', entryId: 'tbs0' }]
      }
    })
    const endFrame = encodeConnectFrame(0x02, {})
    const wire = Buffer.concat([f1, f2, endFrame])

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(wire.subarray(0, 11))
        controller.enqueue(wire.subarray(11))
        controller.close()
      }
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      expect(request.headers.get('content-type')).toBe('application/connect+json')
      const requestBytes = Buffer.from(await request.arrayBuffer())
      expect(requestBytes).toEqual(encodeConnectFrame(0, {
        cursors: [{ agent_id: 'agent-1', after_updated_seq: '4' }],
        include_unlisted_agents: true,
        inline_body_max_bytes: 262_144
      }))
      return new Response(stream, { status: 200 })
    })
    const client = new GrokConnectClient({
      fetchImpl,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const seen: Array<Record<string, unknown>> = []
    for await (const frame of client.watchTranscripts({
      cursors: [{ agent_id: 'agent-1', after_updated_seq: '4' }]
    })) {
      seen.push(frame)
    }

    expect(seen).toHaveLength(2)
    expect(seen[0]).toEqual({ agentState: { agentId: 'agent-1', isRunning: true } })
    expect((seen[1]!['rows'] as Record<string, unknown>)['agentId']).toBe('agent-1')
  })

  it.each(['break', 'trailer', 'abort'])('cancels the unread body before unlocking the reader on %s', async (mode) => {
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === 'break') controller.enqueue(encodeConnectFrame(0, { ping: {} }))
        if (mode === 'trailer') controller.enqueue(encodeConnectFrame(2, {}))
      },
      cancel
    })
    const client = new GrokConnectClient({ auth: { accessToken: 'fixture' }, fetchImpl: async () => new Response(stream) })
    const controller = new AbortController()
    const frames = client.watchTranscripts({ cursors: [] }, controller.signal)
    if (mode === 'abort') {
      const pending = frames.next()
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(stream.locked).toBe(true))
      controller.abort()
      await rejected
    } else if (mode === 'break') {
      for await (const _frame of frames) break
    } else {
      await expect(frames.next()).resolves.toMatchObject({ done: true })
    }
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('rejects an oversized frame length from the 5-byte header alone and cancels the stream', async () => {
    const header = Buffer.alloc(5)
    header[0] = 0x00
    header.writeUInt32BE(0xffff_ffff, 1)
    let fallbackClose: ReturnType<typeof setTimeout> | undefined
    const cancel = vi.fn(() => {
      if (fallbackClose) clearTimeout(fallbackClose)
    })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header)
        fallbackClose = setTimeout(() => controller.close(), 50)
      },
      cancel
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })

    const frames = client.watchTranscripts({ cursors: [] })
    await expect(frames.next()).rejects.toBeInstanceOf(GrokConnectError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('decodes a 2 MiB JSON frame delivered in 1 KiB chunks with a single concat (linear copy)', async () => {
    const text = 'x'.repeat(2 * 1024 * 1024)
    const expected = { agentId: 'agent-large', text }
    const wire = encodeConnectFrame(0x00, expected)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < wire.length; offset += 1024) {
          controller.enqueue(wire.subarray(offset, offset + 1024))
        }
        controller.enqueue(encodeConnectFrame(0x02, {}))
        controller.close()
      }
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })

    // Structural guard: chunks accumulate in an array and are concatenated once per
    // completed frame, never re-concatenated on every 1 KiB chunk (which copies ~2 GiB).
    const concatSpy = vi.spyOn(Buffer, 'concat')
    const seen: Array<Record<string, unknown>> = []
    let concatCalls: number
    let totalConcatBytes: number
    try {
      for await (const frame of client.watchTranscripts({ cursors: [] })) {
        seen.push(frame)
      }
      concatCalls = concatSpy.mock.calls.length
      totalConcatBytes = concatSpy.mock.results.reduce(
        (sum, res) => sum + (res.type === 'return' ? res.value.byteLength : 0),
        0
      )
    } finally {
      concatSpy.mockRestore()
    }

    expect(seen).toEqual([expected])
    expect(concatCalls).toBeLessThanOrEqual(2)
    expect(totalConcatBytes).toBeLessThanOrEqual(wire.byteLength + 1024)
  })

  it('surfaces Retry-After and Connect RetryInfo on rate-limited stream calls and trailers', async () => {
    const rateLimited = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(
        JSON.stringify({
          code: 'resource_exhausted',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7.5s' }]
        }),
        { status: 429, headers: { 'retry-after': '4', 'content-type': 'application/json' } }
      )
    })
    const httpErr = await rateLimited.watchTranscripts({ cursors: [] }).next().catch((error: unknown) => error)
    expect(httpErr).toBeInstanceOf(GrokConnectError)
    expect((httpErr as GrokConnectError).retryAfterMs).toBe(4000)

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodeConnectFrame(0x02, {
          error: {
            code: 'resource_exhausted',
            message: 'quota',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '9s' }]
          }
        }))
        controller.close()
      }
    })
    const streamClient = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })
    const streamErr = await (async () => {
      try {
        for await (const _frame of streamClient.watchTranscripts({ cursors: [] })) { /* drain */ }
        return undefined
      } catch (error) {
        return error
      }
    })()
    expect(streamErr).toBeInstanceOf(GrokConnectError)
    expect((streamErr as GrokConnectError).retryAfterMs).toBe(9000)
  })

  it.each([
    ['unauthenticated', 401],
    ['permission_denied', 403],
    ['resource_exhausted', 429]
  ])('maps Connect stream trailer code %s to HTTP %s so auth retry and rate-limit checks apply', async (code, status) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodeConnectFrame(0x00, { ping: {} }))
        controller.enqueue(encodeConnectFrame(0x02, { error: { code, message: `${code} from trailer` } }))
        controller.close()
      }
    })
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: async () => new Response(stream)
    })
    const err = await (async () => {
      try {
        for await (const _frame of client.watchTranscripts({ cursors: [] })) { /* drain */ }
        return undefined
      } catch (error) {
        return error
      }
    })()
    expect(err).toBeInstanceOf(GrokConnectError)
    expect(err).toMatchObject({ status, code })
  })
})

describe('multipart attachment upload concurrency', () => {
  it('uploads multipart parts with bounded concurrency instead of sequentially', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const putOrder: string[] = []
    const bytes = Buffer.alloc(6 * 1024 * 1024, 7)
    const client = new GrokConnectClient({
      auth: { accessToken: 'fixture' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({ mode: 3, uploadToken: 'up_multi', partSizeBytes: 1024 * 1024 })
        }
        if (url.endsWith('/PresignGrokBotAttachmentUploadParts')) {
          const body = JSON.parse(String(init?.body)) as { parts: Array<{ part_number: number }> }
          return Response.json({
            parts: body.parts.map((p) => ({
              partNumber: p.part_number,
              offsetBytes: (p.part_number - 1) * 1024 * 1024,
              sizeBytes: 1024 * 1024,
              target: { url: `https://storage.cursor.sh/part-${p.part_number}` }
            }))
          })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return Response.json({ alias: 'store://agent-1/big.bin', fileName: 'big.bin', sizeBytes: bytes.length })
        }
        if (init?.method === 'PUT') {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 25))
          putOrder.push(url)
          inFlight--
          return new Response('', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })

    const out = await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'big.bin',
      mimeType: 'application/octet-stream',
      bytes
    })
    expect(out.alias).toBe('store://agent-1/big.bin')
    expect(putOrder).toHaveLength(6)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(3)
  })
})


describe('Grok attachment upload mode and refusal (0.78.5)', () => {
  it('parses numeric and JSON-name upload modes', () => {
    expect(parseAttachmentUploadMode(0)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.UNSPECIFIED)
    expect(parseAttachmentUploadMode(1)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX)
    expect(parseAttachmentUploadMode(2)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT)
    expect(parseAttachmentUploadMode(3)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART)
    expect(parseAttachmentUploadMode(4)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.REFUSED)
    expect(parseAttachmentUploadMode('GROK_BOT_ATTACHMENT_UPLOAD_MODE_SINGLE_PUT')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT
    )
    expect(parseAttachmentUploadMode('MULTIPART')).toBe(GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART)
  })

  it('rejects unknown or out-of-range upload modes', () => {
    expect(parseAttachmentUploadMode(5)).toBeUndefined()
    expect(parseAttachmentUploadMode(-1)).toBeUndefined()
    expect(parseAttachmentUploadMode(1.5)).toBeUndefined()
    expect(parseAttachmentUploadMode('GROK_BOT_ATTACHMENT_UPLOAD_MODE_UNKNOWN')).toBeUndefined()
    expect(parseAttachmentUploadMode(null)).toBeUndefined()
  })

  it('parses numeric and JSON-name refusals', () => {
    expect(parseAttachmentUploadRefusal(0)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSPECIFIED)
    expect(parseAttachmentUploadRefusal(1)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.TOO_LARGE)
    expect(parseAttachmentUploadRefusal(8)).toBe(GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.UNSUPPORTED_TYPE)
    expect(parseAttachmentUploadRefusal('GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TARGET_CHANGED')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.TARGET_CHANGED
    )
    expect(parseAttachmentUploadRefusal('SIZE_MISMATCH')).toBe(
      GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL.SIZE_MISMATCH
    )
    expect(parseAttachmentUploadRefusal(9)).toBeUndefined()
  })
})


describe('Grok attachment upload refusal branch (0.78.5 enum)', () => {
  it('rejects when Begin returns a refused mode by JSON enum name', async () => {
    const client = new GrokConnectClient({
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            mode: 'GROK_BOT_ATTACHMENT_UPLOAD_MODE_REFUSED',
            refusal: 'GROK_BOT_ATTACHMENT_UPLOAD_REFUSAL_TOO_LARGE'
          }),
          { status: 200 }
        )) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'big.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/refused/)
  })

  it('treats an unparseable future refusal code as refused (fail safe)', async () => {
    const client = new GrokConnectClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ mode: 0, refusal: 99 }), { status: 200 })) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'big.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/refused/)
  })
})


describe('Grok attachment upload abort (0.78.5)', () => {
  it('calls AbortGrokBotAttachmentUpload when the caller cancels mid-upload', async () => {
    const aborted: Array<{ url: string; body: Record<string, unknown> }> = []
    const controller = new AbortController()
    let putStarted = false

    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: { url: 'https://storage/put-1', headers: {} }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage/put-1') {
          putStarted = true
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true
            })
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          aborted.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
          return new Response('{}', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    const upload = client.uploadAttachment(
      {
        agentId: 'agent-1',
        fileName: 'a.png',
        bytes: Buffer.from([1, 2, 3])
      },
      controller.signal
    )

    await vi.waitFor(() => expect(putStarted).toBe(true))
    controller.abort()

    await expect(upload).rejects.toThrow()
    await vi.waitFor(() => expect(aborted).toHaveLength(1))
    expect(aborted[0]!.url).toContain('/AbortGrokBotAttachmentUpload')
    expect(aborted[0]!.body).toEqual({ upload_token: 'up_tok_1' })
  })

  it('calls AbortGrokBotAttachmentUpload when a part PUT fails', async () => {
    const aborted: string[] = []
    const client = new GrokConnectClient({
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return new Response(
            JSON.stringify({
              mode: 2,
              uploadToken: 'up_tok_1',
              put: { url: 'https://storage/put-1', headers: {} }
            }),
            { status: 200 }
          )
        }
        if (url === 'https://storage/put-1') {
          return new Response('', { status: 500 })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          aborted.push(url)
          return new Response('{}', { status: 200 })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch,
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' }
    })

    await expect(
      client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'a.png',
        bytes: Buffer.from([1, 2, 3])
      })
    ).rejects.toThrow(/PUT failed/)

    await vi.waitFor(() => expect(aborted).toHaveLength(1))
    expect(aborted[0]).toContain('/AbortGrokBotAttachmentUpload')
  })
})

// Headers proven rejected by Electron 45.7.0 (Chromium 156) `net.fetch` and/or undici `proxyFetch`.
const FORBIDDEN_UPLOAD_HEADERS: Record<string, string> = {
  'Transfer-Encoding': 'chunked',
  Connection: 'keep-alive',
  'Keep-Alive': 'timeout=5',
  Upgrade: 'websocket',
  TE: 'trailers',
  Trailer: 'Expires',
  Expect: '100-continue',
  'Set-Cookie': 'session=should-not-send',
  Referer: 'https://app.cursor.sh/chat',
  Origin: 'https://app.cursor.sh',
  'Proxy-Connection': 'keep-alive',
  'Proxy-Authorization': 'Basic dGVzdDp0ZXN0',
  'Proxy-Authenticate': 'Basic realm="proxy"',
  'Sec-Fetch-Mode': 'cors'
}

const TRANSPORT_MANAGED_HEADER_RE =
  /^(?:content-length|host|transfer-encoding|connection|keep-alive|upgrade|te|trailer|expect|set-cookie|referer|origin|proxy-.+|sec-fetch-.+)$/i

function expectNormalizedPutHeaders(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    expect(name).not.toMatch(TRANSPORT_MANAGED_HEADER_RE)
  }
}

describe('normalizePresignedUploadHeaders (#374)', () => {
  const url = 'https://storage.cursor.sh/uploads/pic.png?X-Amz-Signature=abc123'
  const body = Buffer.from([137, 80, 78, 71])

  it.each(['Content-Length', 'content-length', 'CONTENT-LENGTH'])(
    'validates and strips %s when it matches the exact body byte length',
    (name) => {
      const out = normalizePresignedUploadHeaders(
        { [name]: String(body.byteLength), 'x-amz-acl': 'private' },
        { url, body }
      )
      expect(out).toEqual({ 'x-amz-acl': 'private' })
    }
  )

  it('accepts zero Content-Length for an empty body and surrounding whitespace', () => {
    expect(
      normalizePresignedUploadHeaders({ 'Content-Length': ' 0 ' }, { url, body: Buffer.alloc(0) })
    ).toEqual({})
  })

  it.each([
    ['too small', '3'],
    ['too large', '5'],
    ['zero for non-empty body', '0'],
    ['negative', '-4'],
    ['fractional', '4.0'],
    ['non-numeric', 'four'],
    ['empty', ''],
    ['duplicate list', '4, 4'],
    ['unsafe integer', '9007199254740993']
  ])('fails closed on %s Content-Length without echoing the header value', (_label, declared) => {
    let caught: unknown
    try {
      normalizePresignedUploadHeaders(
        { 'content-length': declared },
        { url, body, stage: 'single PUT' }
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('Attachment single PUT Content-Length')
    expect(message).toContain('4-byte')
    if (declared.trim().length >= 2) expect(message).not.toContain(declared.trim())
    expect(message).not.toContain('storage.cursor.sh')
    expect(message).not.toContain('X-Amz-Signature')
  })

  it.each([
    ['Host', 'storage.cursor.sh'],
    ['host', 'storage.cursor.sh:443'],
    ['HOST', 'STORAGE.CURSOR.SH']
  ])('validates and strips %s: %s when it matches the upload URL', (name, value) => {
    expect(normalizePresignedUploadHeaders({ [name]: value }, { url, body })).toEqual({})
  })

  it('matches Host with explicit non-default port and IPv6 literals', () => {
    expect(
      normalizePresignedUploadHeaders(
        { Host: '127.0.0.1:8443' },
        { url: 'http://127.0.0.1:8443/put', body }
      )
    ).toEqual({})
    expect(
      normalizePresignedUploadHeaders(
        { Host: '[::1]:8443' },
        { url: 'https://[::1]:8443/put', body }
      )
    ).toEqual({})
  })

  it.each([
    ['different host', 'evil.example.com'],
    ['wrong port', 'storage.cursor.sh:8443'],
    ['http default port on https URL', 'storage.cursor.sh:80'],
    ['malformed', 'storage.cursor.sh:'],
    ['empty', '']
  ])('fails closed on mismatched Host (%s) without echoing the host or URL', (_label, value) => {
    let caught: unknown
    try {
      normalizePresignedUploadHeaders({ host: value }, { url, body, stage: 'agent file PUT' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('Attachment agent file PUT Host')
    if (value) expect(message).not.toContain(value)
    expect(message).not.toContain('storage.cursor.sh')
    expect(message).not.toContain('X-Amz-Signature')
  })

  it('rejects a Host without port when the URL uses a non-default port', () => {
    expect(() =>
      normalizePresignedUploadHeaders(
        { Host: '127.0.0.1' },
        { url: 'http://127.0.0.1:8443/put', body }
      )
    ).toThrow(/Host header does not match/)
  })

  it('rejects non-HTTP(S) or malformed upload URLs without echoing the URL', () => {
    for (const badUrl of ['file:///etc/passwd', 'not a url with secret=abc123']) {
      let caught: unknown
      try {
        normalizePresignedUploadHeaders({}, { url: badUrl, body })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain('not a valid HTTP(S) URL')
      expect((caught as Error).message).not.toContain(badUrl)
    }
  })

  it('strips Chromium/undici-forbidden hop-by-hop headers case-insensitively', () => {
    const mixedCase = Object.fromEntries(
      Object.entries(FORBIDDEN_UPLOAD_HEADERS).map(([k, v], i) => [
        i % 2 === 0 ? k.toLowerCase() : k.toUpperCase(),
        v
      ])
    )
    const out = normalizePresignedUploadHeaders(
      {
        'Content-Length': '4',
        Host: 'storage.cursor.sh',
        ...mixedCase,
        'Proxy-Custom': '1',
        'sec-fetch-site': 'same-origin'
      },
      { url, body }
    )
    expect(out).toEqual({})
  })

  it('strips Set-Cookie, Referer, and Origin case-insensitively while keeping signed headers', () => {
    const out = normalizePresignedUploadHeaders(
      {
        'Set-Cookie': 'sid=secret',
        'set-cookie': 'sid=other',
        REFERER: 'https://app.cursor.sh/',
        referer: 'https://app.cursor.sh/chat',
        Origin: 'https://app.cursor.sh',
        origin: 'null',
        'Content-Type': 'image/png',
        'x-amz-acl': 'private'
      },
      { url, body }
    )
    expect(out).toEqual({ 'Content-Type': 'image/png', 'x-amz-acl': 'private' })
  })

  it('preserves signature-relevant and end-to-end headers verbatim with original casing', () => {
    const preserved: Record<string, string> = {
      'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
      'X-Amz-Acl': 'private',
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'X-Amz-Security-Token': 'session-token-value',
      'Content-Type': 'image/png',
      'x-goog-content-sha256': 'UNSIGNED-PAYLOAD',
      'X-Goog-Meta-Source': 'botark',
      'Content-MD5': '1B2M2Y8AsgTpgAmY7PhCfg==',
      'Cache-Control': 'no-cache',
      'x-ms-blob-type': 'BlockBlob'
    }
    const out = normalizePresignedUploadHeaders(
      {
        'content-length': '4',
        host: 'storage.cursor.sh',
        ...FORBIDDEN_UPLOAD_HEADERS,
        ...preserved
      },
      { url, body }
    )
    expect(out).toEqual(preserved)
    expect(Object.keys(out)).toEqual(Object.keys(preserved))
  })

  it('collapses case-variant duplicate end-to-end headers when their values are identical', () => {
    const out = normalizePresignedUploadHeaders(
      {
        'Content-Type': 'image/png',
        'content-type': 'image/png',
        'CONTENT-TYPE': 'image/png',
        'X-Amz-Acl': 'private',
        'x-amz-acl': 'private'
      },
      { url, body }
    )
    expect(out).toEqual({ 'Content-Type': 'image/png', 'X-Amz-Acl': 'private' })
    expect(Object.keys(out)).toEqual(['Content-Type', 'X-Amz-Acl'])
  })

  it('fails closed on case-variant duplicate end-to-end headers with conflicting values without echoing values', () => {
    let caught: unknown
    try {
      normalizePresignedUploadHeaders(
        {
          'Content-Type': 'image/png',
          'content-type': 'text/plain',
          'X-Amz-Acl': 'private'
        },
        { url, body, stage: 'multipart PUT' }
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toBe('Attachment multipart PUT has conflicting content-type header values')
    expect(message).not.toContain('image/png')
    expect(message).not.toContain('text/plain')
    expect(message).not.toContain('storage.cursor.sh')
    expect(message).not.toContain('X-Amz-Signature')
  })

  it('still validates every Content-Length and Host entry when duplicated with different casing', () => {
    expect(() =>
      normalizePresignedUploadHeaders(
        { 'Content-Length': '4', 'content-length': '5' },
        { url, body }
      )
    ).toThrow(/Content-Length header does not match/)
    expect(() =>
      normalizePresignedUploadHeaders(
        { Host: 'storage.cursor.sh', host: 'evil.example.com' },
        { url, body }
      )
    ).toThrow(/Host header does not match/)
    expect(
      normalizePresignedUploadHeaders(
        {
          'Content-Length': '4',
          'content-length': '4',
          Host: 'storage.cursor.sh',
          host: 'storage.cursor.sh:443'
        },
        { url, body }
      )
    ).toEqual({})
  })
})

describe('presigned attachment upload header normalization (#374)', () => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const putUrl = 'https://storage.cursor.sh/put-single?X-Amz-Signature=sig_single'

  function singlePutClient(putHeaders: Record<string, string>, hooks: {
    onPut?: (init: RequestInit) => void
    onAbort?: () => void
    putError?: unknown
    putStatus?: number
  } = {}) {
    let putCount = 0
    const client = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
            uploadToken: 'up_tok_single',
            put: { url: putUrl, headers: putHeaders }
          })
        }
        if (url === putUrl) {
          putCount++
          hooks.onPut?.(init ?? {})
          if (hooks.putError !== undefined) throw hooks.putError
          return new Response('', { status: hooks.putStatus ?? 200 })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return Response.json({
            alias: 'store://agent-1/pic.png',
            fileName: 'pic.png',
            sizeBytes: pngBytes.byteLength,
            contentType: 'image/png'
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          hooks.onAbort?.()
          return Response.json({})
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    return { client, getPutCount: () => putCount }
  }

  it.each(['Content-Length', 'content-length'])(
    'SINGLE_PUT strips matching %s, Host, and hop-by-hop headers while preserving signed headers',
    async (lengthHeader) => {
      let seenInit: RequestInit | undefined
      const { client } = singlePutClient(
        {
          [lengthHeader]: String(pngBytes.byteLength),
          Host: 'storage.cursor.sh',
          ...FORBIDDEN_UPLOAD_HEADERS,
          'Content-Type': 'image/png',
          'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
          'X-Amz-Acl': 'private'
        },
        { onPut: (init) => { seenInit = init } }
      )

      const out = await client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'pic.png',
        mimeType: 'image/png',
        bytes: pngBytes
      })

      expect(out.alias).toBe('store://agent-1/pic.png')
      const headers = seenInit!.headers as Record<string, string>
      expectNormalizedPutHeaders(headers)
      expect(headers).toEqual({
        'Content-Type': 'image/png',
        'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
        'X-Amz-Acl': 'private'
      })
      expect(Buffer.from(seenInit!.body as Uint8Array).equals(pngBytes)).toBe(true)
    }
  )

  it('SINGLE_PUT still adds fallback content-type when the server omits it', async () => {
    let seenInit: RequestInit | undefined
    const { client } = singlePutClient(
      { 'Content-Length': String(pngBytes.byteLength), 'x-amz-acl': 'private' },
      { onPut: (init) => { seenInit = init } }
    )
    await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'pic.png',
      mimeType: 'image/png',
      bytes: pngBytes
    })
    expect(seenInit!.headers).toEqual({ 'x-amz-acl': 'private', 'content-type': 'image/png' })
  })

  it('SINGLE_PUT collapses identical case-variant duplicate end-to-end headers to a single header', async () => {
    let seenInit: RequestInit | undefined
    const { client } = singlePutClient(
      {
        'Content-Type': 'image/png',
        'content-type': 'image/png',
        'X-Amz-Acl': 'private',
        'x-amz-acl': 'private'
      },
      { onPut: (init) => { seenInit = init } }
    )

    await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'pic.png',
      mimeType: 'image/png',
      bytes: pngBytes
    })

    expect(seenInit!.headers).toEqual({ 'Content-Type': 'image/png', 'X-Amz-Acl': 'private' })
  })

  it.each([
    ['mismatched Content-Length', { 'Content-Length': String(pngBytes.byteLength + 1) }, /single PUT Content-Length/],
    ['mismatched lowercase content-length', { 'content-length': '1' }, /single PUT Content-Length/],
    ['mismatched Host', { Host: 'attacker.example.com' }, /single PUT Host/],
    [
      'conflicting Content-Type case variants',
      { 'Content-Type': 'image/png', 'content-type': 'text/plain' },
      /single PUT has conflicting content-type header values/
    ]
  ])('SINGLE_PUT fails closed on %s before sending any bytes and aborts the upload', async (_label, badHeaders, pattern) => {
    const onAbort = vi.fn()
    const { client, getPutCount } = singlePutClient(
      { ...badHeaders, 'x-amz-checksum-sha256': 'sum=' },
      { onAbort }
    )

    await expect(
      client.uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes: pngBytes })
    ).rejects.toThrow(pattern)
    expect(getPutCount()).toBe(0)
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce())
  })

  it('SINGLE_PUT labels non-OK HTTP status with the single PUT stage', async () => {
    const { client } = singlePutClient({}, { putStatus: 403 })
    await expect(
      client.uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes: pngBytes })
    ).rejects.toThrow('Attachment single PUT failed (403)')
  })

  function multipartClient(
    bytes: Buffer,
    partHeadersFor: (partNumber: number, offset: number, size: number) => Record<string, string>,
    hooks: { onAbort?: () => void } = {}
  ) {
    const partSize = 1024 * 1024
    const puts: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = []
    const client = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART,
            uploadToken: 'up_tok_multi',
            partSizeBytes: partSize
          })
        }
        if (url.endsWith('/PresignGrokBotAttachmentUploadParts')) {
          const reqBody = JSON.parse(String(init?.body)) as {
            parts: Array<{ part_number: number; checksum_sha256: string }>
          }
          return Response.json({
            parts: reqBody.parts.map((p) => {
              const offset = (p.part_number - 1) * partSize
              const size = Math.min(partSize, bytes.byteLength - offset)
              return {
                partNumber: p.part_number,
                offsetBytes: offset,
                sizeBytes: size,
                target: {
                  url: `https://storage.cursor.sh/part-${p.part_number}?X-Amz-Signature=sig_${p.part_number}`,
                  headers: {
                    'x-amz-checksum-sha256': p.checksum_sha256,
                    ...partHeadersFor(p.part_number, offset, size)
                  }
                }
              }
            })
          })
        }
        if (init?.method === 'PUT') {
          puts.push({
            url,
            headers: { ...(init.headers as Record<string, string>) },
            body: Buffer.from(init.body as Uint8Array)
          })
          return new Response('', { status: 200 })
        }
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return Response.json({
            alias: 'store://agent-1/big.bin',
            fileName: 'big.bin',
            sizeBytes: bytes.byteLength
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) {
          hooks.onAbort?.()
          return Response.json({})
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    return { client, puts }
  }

  it('MULTIPART validates Content-Length against each part byte length (not the whole file) and strips it', async () => {
    const partSize = 1024 * 1024
    const bytes = Buffer.alloc(2 * partSize + 7)
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251

    const { client, puts } = multipartClient(bytes, (partNumber, _offset, size) => ({
      [partNumber % 2 === 1 ? 'Content-Length' : 'content-length']: String(size),
      [partNumber === 2 ? 'host' : 'Host']:
        partNumber === 3 ? 'storage.cursor.sh:443' : 'storage.cursor.sh',
      ...FORBIDDEN_UPLOAD_HEADERS,
      'Content-Type': 'application/octet-stream'
    }))

    const out = await client.uploadAttachment({
      agentId: 'agent-1',
      fileName: 'big.bin',
      mimeType: 'application/octet-stream',
      bytes
    })

    expect(out.alias).toBe('store://agent-1/big.bin')
    expect(puts).toHaveLength(3)
    puts.sort((a, b) => a.url.localeCompare(b.url))
    expect(puts.map((p) => p.body.byteLength)).toEqual([partSize, partSize, 7])
    for (const [index, put] of puts.entries()) {
      expectNormalizedPutHeaders(put.headers)
      expect(put.headers['Content-Type']).toBe('application/octet-stream')
      expect(typeof put.headers['x-amz-checksum-sha256']).toBe('string')
      expect(put.body.equals(bytes.subarray(index * partSize, index * partSize + put.body.byteLength))).toBe(true)
    }
    expect(Buffer.concat(puts.map((p) => p.body)).equals(bytes)).toBe(true)
  })

  it('MULTIPART rejects a part whose Content-Length is the whole-file size and sends no bytes', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 7, 3)
    const onAbort = vi.fn()
    const { client, puts } = multipartClient(
      bytes,
      () => ({ 'Content-Length': String(bytes.byteLength) }),
      { onAbort }
    )

    await expect(
      client.uploadAttachment({ agentId: 'agent-1', fileName: 'big.bin', bytes })
    ).rejects.toThrow(/multipart PUT Content-Length/)
    expect(puts).toHaveLength(0)
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce())
  })

  it('MULTIPART rejects a part with mismatched Host before sending any bytes', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 7, 3)
    const onAbort = vi.fn()
    const { client, puts } = multipartClient(
      bytes,
      (_part, _offset, size) => ({
        'content-length': String(size),
        Host: 'evil.example.com'
      }),
      { onAbort }
    )

    await expect(
      client.uploadAttachment({ agentId: 'agent-1', fileName: 'big.bin', bytes })
    ).rejects.toThrow(/multipart PUT Host/)
    expect(puts).toHaveLength(0)
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce())
  })

  it('MULTIPART rejects a part with conflicting case-variant duplicate headers before sending any bytes', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 7, 3)
    const onAbort = vi.fn()
    const { client, puts } = multipartClient(
      bytes,
      () => ({
        'Content-Type': 'application/octet-stream',
        'content-type': 'text/plain'
      }),
      { onAbort }
    )

    await expect(
      client.uploadAttachment({ agentId: 'agent-1', fileName: 'big.bin', bytes })
    ).rejects.toThrow(/multipart PUT has conflicting content-type header values/)
    expect(puts).toHaveLength(0)
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce())
  })

  function agentFileClient(
    putHeaders: Record<string, string>,
    hooks: { onPut?: (init: RequestInit) => void; putStatus?: number } = {}
  ) {
    let putCount = 0
    const boxUrl = 'https://box.cursor.sh/agent-file?X-Amz-Signature=sig_box'
    const client = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({ mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX })
        }
        if (url.endsWith('/BeginGrokBotAgentFileUpload')) {
          return Response.json({
            uploadToken: 'up_tok_box',
            url: boxUrl,
            headers: putHeaders
          })
        }
        if (url === boxUrl) {
          putCount++
          hooks.onPut?.(init ?? {})
          return new Response('', { status: hooks.putStatus ?? 200 })
        }
        if (url.endsWith('/FinishGrokBotAgentFileUpload')) {
          return Response.json({ file: { name: 'pic.png', path: 'files/pic.png' } })
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    return { client, getPutCount: () => putCount }
  }

  it.each(['Content-Length', 'content-length'])(
    'USE_BOX / agent file PUT strips matching %s, Host, and hop-by-hop headers while preserving signed headers',
    async (lengthHeader) => {
      let seenInit: RequestInit | undefined
      const { client } = agentFileClient(
        {
          [lengthHeader]: String(pngBytes.byteLength),
          host: 'box.cursor.sh:443',
          ...FORBIDDEN_UPLOAD_HEADERS,
          'Content-Type': 'image/png',
          'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
          'x-amz-acl': 'private'
        },
        { onPut: (init) => { seenInit = init } }
      )

      const out = await client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'pic.png',
        mimeType: 'image/png',
        bytes: pngBytes
      })

      expect(out).toEqual({
        alias: 'files/pic.png',
        fileName: 'pic.png',
        sizeBytes: pngBytes.byteLength,
        contentType: 'image/png'
      })
      const headers = seenInit!.headers as Record<string, string>
      expectNormalizedPutHeaders(headers)
      expect(headers).toEqual({
        'Content-Type': 'image/png',
        'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
        'x-amz-acl': 'private'
      })
    }
  )

  it.each([
    ['mismatched Content-Length', { 'Content-Length': '999' }, /agent file PUT Content-Length/],
    ['mismatched lowercase content-length', { 'content-length': '0' }, /agent file PUT Content-Length/],
    ['mismatched Host', { host: 'evil.example.com' }, /agent file PUT Host/],
    [
      'conflicting Content-Type case variants',
      { 'Content-Type': 'image/png', 'content-type': 'text/plain' },
      /agent file PUT has conflicting content-type header values/
    ]
  ])('agent file PUT fails closed on %s before sending any bytes', async (_label, badHeaders, pattern) => {
    const { client, getPutCount } = agentFileClient(badHeaders)
    await expect(
      client.uploadAgentFile({
        agentId: 'agent-1',
        fileName: 'pic.png',
        contentType: 'image/png',
        bytes: pngBytes
      })
    ).rejects.toThrow(pattern)
    expect(getPutCount()).toBe(0)
  })

  it('agent file PUT labels non-OK HTTP status with the agent file PUT stage', async () => {
    const { client } = agentFileClient({}, { putStatus: 502 })
    await expect(
      client.uploadAgentFile({ agentId: 'agent-1', fileName: 'pic.png', bytes: pngBytes })
    ).rejects.toThrow('Attachment agent file PUT failed (502)')
  })

  it.each([
    ['single PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT],
    ['multipart PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART],
    ['agent file PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX]
  ] as const)(
    '%s strips Set-Cookie/Referer/Origin and cancels the successful PUT response body even when cancel() rejects',
    async (_stage, mode) => {
      const seenPutHeaders: Array<Record<string, string>> = []
      const cancelSpy = vi.fn(() => Promise.reject(new Error('socket teardown failed')))
      const forbidden = {
        'Set-Cookie': 'sid=secret',
        REFERER: 'https://app.cursor.sh/chat',
        origin: 'https://app.cursor.sh'
      }
      const targetUrl = 'https://storage.cursor.sh/put-target?X-Amz-Signature=sig_ok'
      const client = new GrokConnectClient({
        auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
            if (mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX) return Response.json({ mode })
            if (mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART) {
              return Response.json({ mode, uploadToken: 'tok_m', partSizeBytes: 1024 * 1024 })
            }
            return Response.json({
              mode,
              uploadToken: 'tok_s',
              put: { url: targetUrl, headers: { ...forbidden, 'x-amz-acl': 'private' } }
            })
          }
          if (url.endsWith('/PresignGrokBotAttachmentUploadParts')) {
            return Response.json({
              parts: [
                {
                  partNumber: 1,
                  offsetBytes: 0,
                  sizeBytes: pngBytes.byteLength,
                  target: { url: targetUrl, headers: { ...forbidden, 'x-amz-acl': 'private' } }
                }
              ]
            })
          }
          if (url.endsWith('/BeginGrokBotAgentFileUpload')) {
            return Response.json({
              uploadToken: 'tok_b',
              url: targetUrl,
              headers: { ...forbidden, 'x-amz-acl': 'private' }
            })
          }
          if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
            return Response.json({ alias: 'store://agent-1/pic.png', fileName: 'pic.png', sizeBytes: pngBytes.byteLength })
          }
          if (url.endsWith('/FinishGrokBotAgentFileUpload')) {
            return Response.json({ file: { name: 'pic.png', path: 'files/pic.png' } })
          }
          if (init?.method === 'PUT') {
            seenPutHeaders.push({ ...(init.headers as Record<string, string>) })
            const res = new Response(new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([0x6f, 0x6b]))
              }
            }), { status: 200 })
            Object.defineProperty(res, 'body', { value: { cancel: cancelSpy } })
            return res
          }
          throw new Error(`Unexpected URL ${url}`)
        }) as typeof fetch
      })

      const out = await client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'pic.png',
        mimeType: 'image/png',
        bytes: pngBytes
      })

      expect(out.alias).toBeTruthy()
      expect(seenPutHeaders).toHaveLength(1)
      expectNormalizedPutHeaders(seenPutHeaders[0]!)
      expect(seenPutHeaders[0]!['x-amz-acl']).toBe('private')
      expect(cancelSpy).toHaveBeenCalledOnce()
    }
  )

  it('cancels a real ReadableStream body on a successful PUT and on a non-OK PUT whose cancel() rejects', async () => {
    const okCancel = vi.fn()
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
      cancel: okCancel
    })
    const okClient = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
            uploadToken: 'tok_s',
            put: { url: putUrl, headers: {} }
          })
        }
        if (url === putUrl) return new Response(okStream, { status: 200 })
        if (url.endsWith('/CompleteGrokBotAttachmentUpload')) {
          return Response.json({ alias: 'store://agent-1/pic.png', fileName: 'pic.png', sizeBytes: pngBytes.byteLength })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) return Response.json({})
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    await expect(
      okClient.uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes: pngBytes })
    ).resolves.toMatchObject({ alias: 'store://agent-1/pic.png' })
    expect(okCancel).toHaveBeenCalledOnce()

    const failCancel = vi.fn(() => Promise.reject(new Error('cancel rejected')))
    const failClient = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
            uploadToken: 'tok_s',
            put: { url: putUrl, headers: {} }
          })
        }
        if (url === putUrl) {
          const res = new Response('', { status: 403 })
          Object.defineProperty(res, 'body', { value: { cancel: failCancel } })
          return res
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) return Response.json({})
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    await expect(
      failClient.uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes: pngBytes })
    ).rejects.toThrow('Attachment single PUT failed (403)')
    expect(failCancel).toHaveBeenCalledOnce()
  })
})

describe('upload transport diagnostics & secret redaction (#374)', () => {
  const bytes = Buffer.from([1, 2, 3, 4])
  const presignedUrl =
    'https://bucket.s3.amazonaws.com/uploads/pic.png?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
    '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261230%2Fus-east-1%2Fs3%2Faws4_request' +
    '&X-Amz-Signature=deadbeefcafe1234567890' +
    '&X-Amz-Security-Token=IQoJb3JpZ2luX2VjSECRETTOKEN'
  const secretHeaders: Record<string, string> = {
    'Content-Length': '4',
    'x-amz-checksum-sha256': 'SECRET_CHECKSUM_VALUE_1234567890=',
    'x-amz-security-token': 'SECRET_HEADER_SESSION_TOKEN_9876543210',
    Authorization: 'Bearer SECRET_BEARER_TOKEN_ABCDEF',
    Cookie: 'session=SECRET_COOKIE_VALUE_XYZ'
  }
  const leakyTransportError = new TypeError(
    `Failed to parse URL from ${presignedUrl} ` +
      `(checksum SECRET_CHECKSUM_VALUE_1234567890= token SECRET_HEADER_SESSION_TOKEN_9876543210 ` +
      `Bearer SECRET_BEARER_TOKEN_ABCDEF cookie session=SECRET_COOKIE_VALUE_XYZ ` +
      `X-Amz-Signature=deadbeefcafe1234567890)`
  )

  function assertNoSecrets(message: string): void {
    for (const secret of [
      'bucket.s3.amazonaws.com',
      '/uploads/pic.png',
      'https://',
      'X-Amz-Signature=deadbeef',
      'deadbeefcafe1234567890',
      'AKIAIOSFODNN7EXAMPLE',
      'IQoJb3JpZ2luX2VjSECRETTOKEN',
      'AWS4-HMAC-SHA256',
      'SECRET_CHECKSUM_VALUE_1234567890',
      'SECRET_HEADER_SESSION_TOKEN_9876543210',
      'SECRET_BEARER_TOKEN_ABCDEF',
      'SECRET_COOKIE_VALUE_XYZ'
    ]) {
      expect(message).not.toContain(secret)
    }
  }

  it.each([
    ['single PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT],
    ['multipart PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART],
    ['agent file PUT', GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX]
  ] as const)(
    '%s transport errors include the stage and never leak presigned URLs, signatures, tokens, cookies, or header values',
    async (stage, mode) => {
      const client = new GrokConnectClient({
        auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
            if (mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.USE_BOX) return Response.json({ mode })
            if (mode === GROK_BOT_ATTACHMENT_UPLOAD_MODE.MULTIPART) {
              return Response.json({ mode, uploadToken: 'tok_m', partSizeBytes: 1024 * 1024 })
            }
            return Response.json({
              mode,
              uploadToken: 'tok_s',
              put: { url: presignedUrl, headers: secretHeaders }
            })
          }
          if (url.endsWith('/PresignGrokBotAttachmentUploadParts')) {
            return Response.json({
              parts: [
                {
                  partNumber: 1,
                  offsetBytes: 0,
                  sizeBytes: bytes.byteLength,
                  target: { url: presignedUrl, headers: secretHeaders }
                }
              ]
            })
          }
          if (url.endsWith('/BeginGrokBotAgentFileUpload')) {
            return Response.json({ uploadToken: 'tok_b', url: presignedUrl, headers: secretHeaders })
          }
          if (url.endsWith('/AbortGrokBotAttachmentUpload')) return Response.json({})
          if (init?.method === 'PUT') throw leakyTransportError
          throw new Error(`Unexpected URL ${url}`)
        }) as typeof fetch
      })

      let caught: unknown
      try {
        await client.uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      const message = (caught as Error).message
      expect(message).toContain(`Attachment ${stage} transport error:`)
      assertNoSecrets(message)
    }
  )

  it('includes Chromium net:: and undici cause details in the stage-labeled transport error', () => {
    const chromiumErr = sanitizeUploadTransportError(
      'single PUT',
      new Error('net::ERR_CONNECTION_RESET'),
      { url: presignedUrl }
    )
    expect((chromiumErr as Error).message).toBe(
      'Attachment single PUT transport error: net::ERR_CONNECTION_RESET'
    )

    const undiciErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:8080'), { code: 'ECONNREFUSED' })
    })
    const wrapped = sanitizeUploadTransportError('multipart PUT', undiciErr, { url: presignedUrl })
    expect((wrapped as Error).message).toBe(
      'Attachment multipart PUT transport error: fetch failed: connect ECONNREFUSED 10.0.0.1:8080'
    )
  })

  it('redacts short (1-3 char) sensitive query and header values without mangling ordinary prose', () => {
    const shortUrl = 'https://storage.cursor.sh/put?partNumber=1&key=abc'
    const wrapped = sanitizeUploadTransportError(
      'single PUT',
      new TypeError(
        'fetch failed: HTTP 404 net::ERR_FAILED partNumber=1 key=abc api=a token=xy auth=abc'
      ),
      {
        url: shortUrl,
        headers: {
          'Content-Length': '4',
          'x-api-key': 'a',
          'x-amz-security-token': 'xy',
          Authorization: 'abc'
        }
      }
    ) as Error

    expect(wrapped.message).toBe(
      'Attachment single PUT transport error: fetch failed: HTTP 404 net::ERR_FAILED ' +
        'partNumber=1 key=[redacted] api=[redacted] token=[redacted] auth=[redacted]'
    )

    // `?key=abc` is redacted both when it matches the request query and when it only appears in error text.
    const queryEcho = sanitizeUploadTransportError(
      'multipart PUT',
      new Error('upstream rejected ?key=abc and ?key=z9'),
      { url: 'https://storage.cursor.sh/put?key=abc' }
    ) as Error
    expect(queryEcho.message).toBe(
      'Attachment multipart PUT transport error: upstream rejected [redacted-query] and ?key=[redacted]'
    )
    expect(queryEcho.message).not.toContain('abc')
    expect(queryEcho.message).not.toContain('z9')
  })

  it('SINGLE_PUT transport errors redact ?key=abc and 1-3 char sensitive header values', async () => {
    const shortSecretUrl = 'https://storage.cursor.sh/put?partNumber=1&key=abc'
    const client = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
            uploadToken: 'tok_short',
            put: {
              url: shortSecretUrl,
              headers: {
                'Content-Length': String(bytes.byteLength),
                'x-api-key': 'q7',
                Cookie: 'sid=x'
              }
            }
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) return Response.json({})
        if (init?.method === 'PUT') {
          throw new TypeError(`fetch failed for ${shortSecretUrl} (key=abc api=q7 cookie sid=x) on HTTP 403`)
        }
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })

    const err = await client
      .uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    const message = (err as Error).message
    expect(message).toContain('Attachment single PUT transport error: fetch failed')
    expect(message).toContain('HTTP 403')
    expect(message).not.toContain('abc')
    expect(message).not.toContain('q7')
    expect(message).not.toContain('sid=x')
    expect(message).not.toContain('storage.cursor.sh')
  })

  it('preserves AbortError, TimeoutError, and GrokConnectError classification untouched', async () => {
    const abortErr = new DOMException('This operation was aborted', 'AbortError')
    const timeoutErr = new DOMException('Timed out', 'TimeoutError')
    const connectErr = new GrokConnectError(401, 'unauthenticated', 'unauthenticated')
    for (const original of [abortErr, timeoutErr, connectErr]) {
      expect(sanitizeUploadTransportError('single PUT', original, { url: presignedUrl })).toBe(original)
    }

    const client = new GrokConnectClient({
      auth: { accessToken: 'tok_redacted_test' },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/BeginGrokBotAttachmentUpload')) {
          return Response.json({
            mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
            uploadToken: 'tok_abort',
            put: { url: presignedUrl, headers: { 'Content-Length': '4' } }
          })
        }
        if (url.endsWith('/AbortGrokBotAttachmentUpload')) return Response.json({})
        if (init?.method === 'PUT') throw abortErr
        throw new Error(`Unexpected URL ${url}`)
      }) as typeof fetch
    })
    const err = await client
      .uploadAttachment({ agentId: 'agent-1', fileName: 'pic.png', bytes })
      .catch((e: unknown) => e)
    expect(err).toBe(abortErr)
    expect((err as Error).name).toBe('AbortError')
  })
})

describe('presigned upload over real loopback HTTP transports (#374)', () => {
  interface ReceivedPut {
    url: string
    headers: IncomingHttpHeaders
    body: Buffer
  }

  async function withLoopbackUploadServer(
    run: (ctx: {
      baseUrl: string
      host: string
      puts: ReceivedPut[]
      bytes: Buffer
    }) => Promise<void>
  ): Promise<void> {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const puts: ReceivedPut[] = []
    let host = ''
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        if (req.url === '/aiserver.v1.GrokBotService/BeginGrokBotAttachmentUpload') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              mode: GROK_BOT_ATTACHMENT_UPLOAD_MODE.SINGLE_PUT,
              uploadToken: 'tok_loopback',
              put: {
                url: `http://${host}/put-object?X-Amz-Signature=loopback_sig`,
                headers: {
                  'Content-Length': String(bytes.byteLength),
                  Host: host,
                  ...FORBIDDEN_UPLOAD_HEADERS,
                  // Distinct sentinel so we can tell a forwarded value from the transport's own.
                  'Sec-Fetch-Mode': 'same-origin',
                  'Content-Type': 'image/png',
                  'x-amz-checksum-sha256': '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
                  'X-Amz-Acl': 'private'
                }
              }
            })
          )
          return
        }
        if (req.url === '/aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              alias: 'store://agent-1/pic.png',
              fileName: 'pic.png',
              sizeBytes: bytes.byteLength,
              contentType: 'image/png'
            })
          )
          return
        }
        if (req.method === 'PUT') {
          puts.push({ url: String(req.url), headers: { ...req.headers }, body })
          res.writeHead(200)
          res.end('')
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      await run({ baseUrl: `http://${host}`, host, puts, bytes })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  function expectWirePut(put: ReceivedPut, host: string, bytes: Buffer): void {
    expect(put.body.equals(bytes)).toBe(true)
    // Transport auto-generates the exact Content-Length and Host after normalization.
    expect(put.headers['content-length']).toBe(String(bytes.byteLength))
    expect(put.headers['host']).toBe(host)
    expect(put.headers['x-amz-checksum-sha256']).toBe(
      '47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='
    )
    expect(put.headers['x-amz-acl']).toBe('private')
    expect(put.headers['content-type']).toBe('image/png')
    for (const forbidden of [
      'transfer-encoding',
      'keep-alive',
      'upgrade',
      'te',
      'trailer',
      'expect',
      'set-cookie',
      'referer',
      'origin',
      'proxy-connection',
      'proxy-authorization',
      'proxy-authenticate'
    ]) {
      expect(put.headers[forbidden]).toBeUndefined()
    }
    // Undici/Chromium may emit their own Sec-Fetch-Mode, never the server-supplied sentinel.
    expect(put.headers['sec-fetch-mode']).not.toBe('same-origin')
  }

  it('delivers normalized PUT bytes with auto-generated Content-Length over direct loopback fetch', async () => {
    await withLoopbackUploadServer(async ({ baseUrl, host, puts, bytes }) => {
      const client = new GrokConnectClient({
        baseUrl,
        auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
        fetchImpl: (input, init) => fetch(input, init)
      })
      const out = await client.uploadAttachment({
        agentId: 'agent-1',
        fileName: 'pic.png',
        mimeType: 'image/png',
        bytes
      })
      expect(out.alias).toBe('store://agent-1/pic.png')
      expect(puts).toHaveLength(1)
      expectWirePut(puts[0]!, host, bytes)
    })
  })

  it('delivers normalized PUT bytes through per-account proxyFetch (undici HTTP proxy)', async () => {
    const proxiedUrls: string[] = []
    const proxy = createServer((req, res) => {
      const target = new URL(String(req.url))
      proxiedUrls.push(target.pathname)
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const upstream = new URL(target)
        void fetch(upstream, {
          method: req.method,
          headers: { ...(req.headers as Record<string, string>), host: target.host },
          ...(body.byteLength > 0 ? { body } : {})
        }).then(
          async (upRes) => {
            res.writeHead(upRes.status, { 'content-type': upRes.headers.get('content-type') ?? 'application/octet-stream' })
            res.end(Buffer.from(await upRes.arrayBuffer()))
          },
          () => {
            if (!res.headersSent) res.writeHead(502)
            res.end()
          }
        )
      })
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    try {
      await withLoopbackUploadServer(async ({ baseUrl, host, puts, bytes }) => {
        const client = new GrokConnectClient({
          baseUrl,
          auth: { accessToken: 'tok_redacted_test', machineId: 'machine-1' },
          fetchImpl: (input, init) => proxyFetch(proxyUrl, String(input), init)
        })
        const out = await client.uploadAttachment({
          agentId: 'agent-1',
          fileName: 'pic.png',
          mimeType: 'image/png',
          bytes
        })
        expect(out.alias).toBe('store://agent-1/pic.png')
        expect(proxiedUrls).toContain('/put-object')
        expect(puts).toHaveLength(1)
        expectWirePut(puts[0]!, host, bytes)
      })
    } finally {
      await closeProxyDispatchers()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    }
  })
})
