import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildGeminiWebAttachmentTuple,
  buildGeminiWebSapisidHeader,
  buildStreamGenerateBody,
  GEMINI_WEB_ORIGIN
} from './geminiWebProtocol'
import {
  buildGeminiWebUploadHeaders,
  buildGeminiWebUploadStartUrl,
  GEMINI_WEB_MAX_ATTACHMENTS,
  GEMINI_WEB_MAX_IMAGE_BYTES,
  GEMINI_WEB_UPLOAD_ORIGIN,
  isAllowedGeminiWebUploadUrl,
  normalizeGeminiWebImageMime,
  parseGeminiWebUploadResponse,
  validateGeminiWebAttachments
} from './geminiWebAttachments'
import { buildStreamGeneratePayload } from './geminiWebProtocol'

describe('geminiWebAttachments renderer bundle hygiene', () => {
  it('stays free of Node, Electron, and googleFirstPartyAuth imports so the renderer bundle never pulls node:crypto', () => {
    const source = readFileSync(new URL('./geminiWebAttachments.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/from\s+['"](?:node:|electron|\.\/geminiWebProtocol|\.\.\/googleFirstPartyAuth)/)
  })
})

describe('Gemini Web attachment upload protocol', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const gifBytes = new TextEncoder().encode('GIF89a-payload')
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 9, 9])

  it('builds resumable upload start URLs with multi-account authuser and restricts upload URLs to content-push.googleapis.com', () => {
    expect(buildGeminiWebUploadStartUrl()).toBe(`${GEMINI_WEB_UPLOAD_ORIGIN}/upload/`)
    expect(buildGeminiWebUploadStartUrl('0')).toBe(`${GEMINI_WEB_UPLOAD_ORIGIN}/upload/`)
    expect(buildGeminiWebUploadStartUrl('2')).toBe(`${GEMINI_WEB_UPLOAD_ORIGIN}/upload/?authuser=2`)

    expect(isAllowedGeminiWebUploadUrl('https://content-push.googleapis.com/upload/?upload_id=abc&upload_protocol=resumable')).toBe(true)
    expect(isAllowedGeminiWebUploadUrl('https://content-push.googleapis.com:443/upload/?upload_id=abc')).toBe(true)
    expect(isAllowedGeminiWebUploadUrl('https://shard.content-push.googleapis.com/upload/?upload_id=abc')).toBe(true)
    for (const bad of [
      'http://content-push.googleapis.com/upload/',
      'https://evil.com/upload/',
      'https://content-push.googleapis.com.evil.com/upload/',
      'https://googleapis.com/upload/',
      'https://user:pass@content-push.googleapis.com/upload/',
      'https://content-push.googleapis.com:8443/upload/?upload_id=abc',
      'https://content-push.googleapis.com:80/upload/?upload_id=abc',
      'javascript:alert(1)',
      ''
    ]) {
      expect(isAllowedGeminiWebUploadUrl(bad)).toBe(false)
    }
  })

  it('builds Scotty start and upload, finalize headers signed for gemini.google.com', () => {
    const authorization = buildGeminiWebSapisidHeader([{ name: 'SAPISID', value: 'secret-sapisid' }], 1_700_000_000)!
    expect(authorization).toMatch(/^SAPISIDHASH 1700000000_[0-9a-f]{40}$/)

    const startHeaders = buildGeminiWebUploadHeaders({
      userAgent: 'Mozilla/5.0 Chrome/140.0.0.0',
      authorization,
      command: 'start',
      mimeType: 'image/png',
      contentLength: 1234
    })
    expect(startHeaders).toMatchObject({
      Authorization: authorization,
      Origin: GEMINI_WEB_ORIGIN,
      Referer: `${GEMINI_WEB_ORIGIN}/`,
      'push-id': 'feeds/mcudyrk2a4khkz',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': '1234',
      'x-goog-upload-header-content-type': 'image/png',
      'x-goog-upload-protocol': 'resumable',
      'x-tenant-id': 'bard-storage'
    })

    const finalHeaders = buildGeminiWebUploadHeaders({
      userAgent: 'Mozilla/5.0 Chrome/140.0.0.0',
      authorization,
      command: 'upload, finalize',
      mimeType: 'image/webp',
      contentLength: 1234
    })
    expect(finalHeaders).toMatchObject({
      'Content-Type': 'image/webp',
      'push-id': 'feeds/mcudyrk2a4khkz',
      'x-goog-upload-command': 'upload, finalize',
      'x-goog-upload-offset': '0',
      'x-tenant-id': 'bard-storage'
    })
    expect(finalHeaders['x-goog-upload-header-content-length']).toBeUndefined()
  })

  it('parses bare, URL, and XSSI/JSON upload tokens while rejecting HTML errors, non-final states, and disallowed hosts', () => {
    expect(parseGeminiWebUploadResponse('/contrib/gemini/abc_123==\n', 'final')).toBe('/contrib/gemini/abc_123==')
    expect(parseGeminiWebUploadResponse('https://lh3.googleusercontent.com/aida/xyz=png', 'final')).toBe('https://lh3.googleusercontent.com/aida/xyz=png')
    expect(parseGeminiWebUploadResponse(')]}\'\n[["/file-d/token-1"]]', 'final')).toBe('/file-d/token-1')
    expect(parseGeminiWebUploadResponse('{"fileId":"/contrib/gemini/json-token"}', null)).toBe('/contrib/gemini/json-token')

    expect(parseGeminiWebUploadResponse('/contrib/gemini/unfinished', 'active')).toBeNull()
    expect(parseGeminiWebUploadResponse('', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('<html><body>Bad request</body></html>', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('https://evil.com/steal-token', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('{"error":{"code":500}}', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('{"error":"invalid_argument"}', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('{"error":"/rpc/invalid_argument"}', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('{"error":{"code":400,"message":"bad request","path":"/v1/upload"}}', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('{"error":"invalid_argument","detail":"/bad_request"}', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('//evil.com/steal-token', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('/contrib/../../etc/passwd', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('/contrib/%2e%2e/secret', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('bad_request', 'final')).toBeNull()
    expect(parseGeminiWebUploadResponse('x'.repeat(65 * 1024), 'final')).toBeNull()
  })

  it('does not classify protocol-relative URLs as relative-path tokens', async () => {
    const { classifyGeminiWebUploadTokenKind } = await import('./geminiWebAttachments')
    expect(classifyGeminiWebUploadTokenKind('//evil.com/steal-token')).toBe('other')
    expect(classifyGeminiWebUploadTokenKind('/contrib_service/ttl_1d/tok')).toBe('contrib-path')
    expect(classifyGeminiWebUploadTokenKind('https://lh3.googleusercontent.com/x')).toBe('media-url')
    expect(classifyGeminiWebUploadTokenKind('/file-d/token-1')).toBe('relative-path')
  })

  it('validates supported image types, magic bytes, count, and size limits before upload', () => {
    expect(normalizeGeminiWebImageMime('image/png; charset=binary')).toBe('image/png')
    expect(normalizeGeminiWebImageMime('application/pdf')).toBeNull()

    const ok = validateGeminiWebAttachments([
      { name: 'a.png', mimeType: 'image/png', size: pngBytes.length, dataBase64: 'ignored-when-bytes-supplied' },
      { name: 'b.jpg', mimeType: 'application/octet-stream', size: jpegBytes.length },
      { name: 'c.gif', mimeType: 'image/gif', size: gifBytes.length },
      { name: 'd.webp', mimeType: 'image/webp', size: webpBytes.length }
    ], [pngBytes, jpegBytes, gifBytes, webpBytes])
    expect(ok).toMatchObject({
      ok: true,
      items: [
        { name: 'a.png', mimeType: 'image/png', size: pngBytes.length },
        { name: 'b.jpg', mimeType: 'image/jpeg', size: jpegBytes.length },
        { name: 'c.gif', mimeType: 'image/gif', size: gifBytes.length },
        { name: 'd.webp', mimeType: 'image/webp', size: webpBytes.length }
      ]
    })

    const pdfDisguised = new TextEncoder().encode('%PDF-1.7\n...')
    expect(validateGeminiWebAttachments(
      [{ name: 'fake.png', mimeType: 'image/png', size: pdfDisguised.length, dataBase64: 'AA==' }],
      [pdfDisguised]
    )).toMatchObject({ ok: false, failure: { code: 'UNSUPPORTED_TYPE', status: 415 } })

    expect(validateGeminiWebAttachments([
      { name: 'doc.pdf', mimeType: 'application/pdf', size: 10, dataBase64: 'AA==' }
    ])).toMatchObject({ ok: false, failure: { code: 'UNSUPPORTED_TYPE', status: 415 } })

    expect(validateGeminiWebAttachments([
      { name: 'notes.txt', mimeType: 'text/plain', size: 10, dataBase64: 'AA==' }
    ])).toMatchObject({ ok: false, failure: { code: 'UNSUPPORTED_TYPE' } })

    expect(validateGeminiWebAttachments([
      { name: 'big.png', mimeType: 'image/png', size: GEMINI_WEB_MAX_IMAGE_BYTES + 1, dataBase64: 'AA==' }
    ])).toMatchObject({ ok: false, failure: { code: 'TOO_LARGE', status: 413 } })

    expect(validateGeminiWebAttachments([
      { name: 'big-b64.png', mimeType: 'image/png', size: 1, dataBase64: 'A'.repeat(Math.ceil(GEMINI_WEB_MAX_IMAGE_BYTES / 3) * 4 + 16) }
    ])).toMatchObject({ ok: false, failure: { code: 'TOO_LARGE', status: 413 } })

    expect(validateGeminiWebAttachments(
      [{ name: 'stream-big.png', mimeType: 'image/png', size: 1, dataBase64: 'AA==' }],
      [new Uint8Array(GEMINI_WEB_MAX_IMAGE_BYTES + 1)]
    )).toMatchObject({ ok: false, failure: { code: 'TOO_LARGE', status: 413 } })

    expect(validateGeminiWebAttachments(
      Array.from({ length: GEMINI_WEB_MAX_ATTACHMENTS + 1 }, (_, i) => ({
        name: `${i}.png`, mimeType: 'image/png', size: 4, dataBase64: 'AA=='
      }))
    )).toMatchObject({ ok: false, failure: { code: 'TOO_MANY_ATTACHMENTS', status: 400 } })

    expect(validateGeminiWebAttachments([
      { name: 'empty.png', mimeType: 'image/png', size: 0, dataBase64: '' }
    ])).toMatchObject({ ok: false, failure: { code: 'EMPTY_ATTACHMENT', status: 400 } })

    expect(validateGeminiWebAttachments([
      { name: 'lost.png', mimeType: 'image/png', size: 12 }
    ])).toMatchObject({ ok: false, failure: { code: 'MISSING_DATA', status: 400 } })
  })

  it('accepts MIME line-wrapped base64 for images within the 20 MiB limit', () => {
    const payload = new Uint8Array(GEMINI_WEB_MAX_IMAGE_BYTES)
    payload.set(pngBytes, 0)
    for (let i = pngBytes.length; i < payload.length; i++) payload[i] = i % 251
    const rawBase64 = Buffer.from(payload).toString('base64')
    const lines: string[] = []
    for (let i = 0; i < rawBase64.length; i += 76) lines.push(rawBase64.slice(i, i + 76))
    const wrapped = lines.join('\r\n') + '\r\n'
    expect(wrapped.length).toBeGreaterThan(Math.ceil(GEMINI_WEB_MAX_IMAGE_BYTES / 3) * 4 + 8)

    const metadataOnly = validateGeminiWebAttachments([
      { name: 'wrapped.png', mimeType: 'image/png', size: payload.byteLength, dataBase64: wrapped }
    ])
    expect(metadataOnly).toMatchObject({ ok: true, items: [{ name: 'wrapped.png', size: payload.byteLength }] })

    const withBytes = validateGeminiWebAttachments([
      { name: 'wrapped.png', mimeType: 'image/png', size: payload.byteLength, dataBase64: wrapped }
    ], [payload])
    expect(withBytes).toMatchObject({ ok: true, items: [{ name: 'wrapped.png', size: payload.byteLength, mimeType: 'image/png' }] })
  })

  it('rejects unrecognized bytes even when the claimed MIME type is a supported image', () => {
    for (const fake of [
      new TextEncoder().encode('png-bytes-not-a-real-header'),
      new TextEncoder().encode('{"json": "disguised as jpeg"}'),
      new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b])
    ]) {
      const result = validateGeminiWebAttachments([
        { name: 'fake.png', mimeType: 'image/png', size: fake.byteLength, dataBase64: Buffer.from(fake).toString('base64') }
      ], [fake])
      expect(result).toMatchObject({ ok: false, failure: { code: 'UNSUPPORTED_TYPE', status: 415 } })
    }
  })

  it('encodes uploaded attachment references into StreamGenerate inner[0][3] without altering text-only payloads', () => {
    expect(buildGeminiWebAttachmentTuple(undefined)).toBeNull()
    expect(buildGeminiWebAttachmentTuple([])).toBeNull()
    expect(buildStreamGeneratePayload({ text: 'Plain' })[0]).toEqual(['Plain', 0, null, null, null, null, 0])

    const refs = [
      { fileId: '/contrib/gemini/upload-1', name: 'one.png', mimeType: 'image/png' as const },
      { fileId: 'https://lh3.googleusercontent.com/upload-2', name: 'two', mimeType: 'image/webp' as const },
      { fileId: '/contrib_service/ttl_1d/upload-3', name: 'three\r\n.jpeg', mimeType: 'image/jpeg' as const }
    ]
    const expectedTuples = [
      [['/contrib/gemini/upload-1', 1, null, 'image/png'], 'one.png', null, null, null, null, null, null, [0]],
      [['https://lh3.googleusercontent.com/upload-2', 1, null, 'image/webp'], 'two.webp', null, null, null, null, null, null, [0]],
      [['/contrib_service/ttl_1d/upload-3', 1, null, 'image/jpeg'], 'three .jpeg', null, null, null, null, null, null, [0]]
    ]
    const payload = buildStreamGeneratePayload({ text: 'Compare these', attachments: refs, conversationId: 'c_1' })
    expect(payload[0]).toEqual([
      'Compare these',
      0,
      null,
      expectedTuples,
      null,
      null,
      0
    ])
    const body = buildStreamGenerateBody(payload, 'at-tok')
    const params = new URLSearchParams(body)
    expect(params.get('at')).toBe('at-tok')
    const inner = JSON.parse(JSON.parse(params.get('f.req')!)[1])
    expect(inner[0][3]).toEqual(expectedTuples)
  })
})
