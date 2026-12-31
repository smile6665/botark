import type { MuseNativeGateway } from './gateway'
import type { MuseIdentityView } from '@shared/ipc'

const LIMIT = 8 * 1024 * 1024
function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

export const GADGET_AVATAR_VARIANT = /^[a-z0-9_-]{1,64}$/i

// Only reuse query parameters from a Gadget avatar reference. No external fetch.
export function clipParams(raw: unknown, appearance: string) {
  if (typeof raw !== 'string') return
  try {
    const url = new URL(raw, 'https://muse.ai')
    if (url.origin !== 'https://muse.ai' || url.pathname !== '/api/gadget/identity/avatar') return
    const variant = url.searchParams.get('variant')
    if (!variant || !GADGET_AVATAR_VARIANT.test(variant) || url.searchParams.get('media') !== 'video') return
    return { variant, appearance }
  } catch { return }
}

export async function fetchAvatarMotion(gateway: MuseNativeGateway, payload: unknown): Promise<MuseIdentityView['motion']> {
  const root = obj(payload)
  const variants = obj(obj((obj(root?.['result']) ?? root)?.['avatar'])?.['video_variants'])
  if (!variants) return
  async function clip(name: string) {
    const pair = obj(variants?.[name])
    for (const appearance of ['light', 'dark']) {
      const params = clipParams(pair?.[appearance], appearance)
      if (!params) continue
      try {
        const res = await gateway.requestBinary('gadget.identity.video', params, 15_000, LIMIT)
        const bytes = res.body
        if (res.truncated || bytes.length > LIMIT || bytes.length < 16) continue
        if (String.fromCharCode(...bytes.subarray(4, 8)) !== 'ftyp') continue
        return 'data:video/mp4;base64,' + Buffer.from(bytes).toString('base64')
      } catch { /* The still remains available. */ }
    }
    return
  }
  const [idle, working] = await Promise.all([clip('idle'), clip('working')])
  return idle || working ? { idle, working } : undefined
}
