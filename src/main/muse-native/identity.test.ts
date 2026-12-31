import { describe, expect, it, vi } from 'vitest'
import { MUSE_METHODS } from './methods'
import { SERVICE } from './transport'
import { extractMuseIdentityFields, fetchMuseIdentitySnapshot, parseIdentityMarkdown } from './identity'

describe('Muse virtual avatar & identity extraction', () => {
  it('extracts persona name, muse_id, and avatar hashes from identity + peers.status payloads', () => {
    const fields = extractMuseIdentityFields([
      { identity: { agent_name: 'Juno', emoji: '🌙' } },
      { status: { self: { muse_id: 'muse_123', avatar_sha256: 'deadbeef' } } }
    ])
    expect(fields).toEqual({
      displayName: 'Juno',
      emoji: '🌙',
      museId: 'muse_123',
      avatarSha256: 'deadbeef',
      photoSha256: undefined,
      avatarRef: undefined,
      avatarColor: undefined
    })
  })

  it('routes both Gadget endpoints to the SDK Gadget service', () => {
    for (const method of ['gadget.identity', 'gadget.identity.avatar']) {
      expect(SERVICE[MUSE_METHODS[method]!.service ?? 'daemon']).toBe(6)
    }
  })

  it('distinguishes a denied identity request from an absent avatar', async () => {
    const gateway = {
      request: async (method: string) => {
        if (method === 'gadget.identity') throw Object.assign(new Error(), { status: 403 })
        return {}
      }
    }
    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    expect(identity.avatarIssue).toBe('denied')
  })

  it('retries a truncated still with a smaller WebP rendition', async () => {
    const requestBinary = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockResolvedValueOnce({ body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), contentType: 'image/png' })
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { avatar: { image: { light: '/api/gadget/identity/avatar' } } } : {},
      requestBinary
    }
    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    expect(requestBinary.mock.calls[1]?.[1]).toMatchObject({ size: '512', format: 'webp' })
    expect(identity.avatarDataUrl).toBeTruthy()
    expect(identity.avatarIssue).toBeUndefined()
  })

  it.each([401, 403])('reports denied instead of size when the 512px WebP retry fails with HTTP %i', async (status) => {
    const requestBinary = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { status }))
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { avatar: { image: { light: '/api/gadget/identity/avatar' } } } : {},
      requestBinary
    }
    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    const avatarCalls = requestBinary.mock.calls.filter((call) => call[0] === 'gadget.identity.avatar')
    expect(avatarCalls).toHaveLength(2)
    expect(avatarCalls[1]?.[1]).toMatchObject({ size: '512', format: 'webp' })
    expect(identity.avatarDataUrl).toBeUndefined()
    expect(identity.avatarIssue).toBe('denied')
  })

  it('keeps denied when a later appearance fails with a size or generic download error', async () => {
    const requestBinary = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
      .mockResolvedValueOnce({ truncated: true })
      .mockRejectedValueOnce(new Error('socket closed'))
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { avatar: { image: { light: '/api/gadget/identity/avatar', dark: '/api/gadget/identity/avatar' } } } : {},
      requestBinary
    }
    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    const avatarCalls = requestBinary.mock.calls.filter((call) => call[0] === 'gadget.identity.avatar')
    expect(avatarCalls).toHaveLength(4)
    expect(identity.avatarIssue).toBe('denied')
  })

  it('still reports download when the WebP retry fails without an auth status', async () => {
    const requestBinary = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockRejectedValueOnce(new Error('timeout'))
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { avatar: { image: { light: '/api/gadget/identity/avatar' } } } : {},
      requestBinary
    }
    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    expect(identity.avatarIssue).toBe('download')
  })

  it('downloads the Muse Gadget still through its authenticated Noise endpoint', async () => {
    const binaryCalls: Array<{ method: string; params: Record<string, unknown> }> = []
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { ok: true, result: { display_name: 'Muse self', avatar: { image: { light: '/api/gadget/identity/avatar?variant=base&media=image&appearance=light', dark: '/api/gadget/identity/avatar?variant=base&media=image&appearance=dark' } } } }
        : { ok: true, result: {} },
      requestBinary: async (method: string, params: Record<string, unknown>) => {
        binaryCalls.push({ method, params })
        return { body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), contentType: 'image/png' }
      }
    }

    const identity = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)

    expect(identity.avatarDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(binaryCalls).toEqual([{
      method: 'gadget.identity.avatar',
      params: { variant: 'base', appearance: 'light', size: '', format: '' }
    }])
  })

  it.each([40, 64, 65])('uses the same Gadget variant limit for stills and clips (%i chars)', async (length) => {
    const variant = 'a'.repeat(length)
    const path = '/api/gadget/identity/avatar?variant=' + variant
    const requestBinary = vi.fn(async (method: string) => {
      if (method === 'gadget.identity.video') return { body: Buffer.from('0000ftypisom0000') }
      if (method === 'gadget.identity.avatar') return { body: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), contentType: 'image/png' }
      throw new Error('No fallback image')
    })
    const gateway = {
      request: async (method: string) => method === 'gadget.identity' ? { avatar: {
        image: { light: path + '&media=image' }, video_variants: { idle: { light: path + '&media=video' } }
      } } : {},
      requestBinary
    }
    const result = await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    if (length > 64) {
      expect(result.avatarIssue).toBe('url')
      expect(result.motion).toBeUndefined()
    } else {
      expect(result.avatarDataUrl).toMatch(/^data:image\/png;base64,/)
      expect(result.motion?.idle).toMatch(/^data:video\/mp4;base64,/)
    }
  })

  it('does not request a non-canonical URL as a Muse Gadget avatar', async () => {
    const binary = vi.fn()
    const gateway = {
      request: async (method: string) => method === 'gadget.identity'
        ? { ok: true, result: { avatar: { image: { light: 'https://example.invalid/avatar.png' } } } }
        : { ok: true, result: {} },
      requestBinary: binary
    }

    await fetchMuseIdentitySnapshot(gateway as never, vi.fn() as never)
    expect(binary).not.toHaveBeenCalledWith('gadget.identity.avatar', expect.anything(), expect.anything(), expect.anything())
  })

  it('parses IDENTITY.md fallback fields cleanly', () => {
    const md = `# IDENTITY.md
- **Name:** Kai
- **Emoji:** ⚡
- **Avatar:** avatars/kai.webp
`
    expect(parseIdentityMarkdown(md)).toEqual({
      displayName: 'Kai',
      emoji: '⚡',
      avatarRef: 'avatars/kai.webp'
    })
  })
})
