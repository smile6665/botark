// Keep recent upload previews in memory only. Bound both entry count and base64 size.
const previews = new Map<string, string>()
const pending = new Map<string, Promise<string>>()
const limit = 32 * 1024 * 1024
let size = 0

export function peekUpload(key: string): string | undefined {
  return previews.get(key)
}

export function forgetUpload(key: string): void {
  size -= previews.get(key)?.length ?? 0
  previews.delete(key)
}

export function loadUpload(key: string, fetchSrc: () => Promise<string>): Promise<string> {
  const cached = previews.get(key)
  if (cached) return Promise.resolve(cached)
  const current = pending.get(key)
  if (current) return current
  const request = fetchSrc().then(src => {
    if (src && src.length <= limit) {
      while (previews.size >= 64 || size + src.length > limit) {
        forgetUpload(previews.keys().next().value!)
      }
      previews.set(key, src)
      size += src.length
    }
    return src
  }).finally(() => pending.delete(key))
  pending.set(key, request)
  return request
}
