/**
 * Pure, browser-safe attachment validation and Google Scotty resumable-upload helpers
 * for Gemini Web (`https://gemini.google.com/`).
 *
 * Contains zero Node, DOM, or Electron imports so both the main-process client and
 * the renderer adapter / composer draft policy share identical limits and validation
 * without pulling `node:crypto` into the renderer bundle.
 */

import { sniffMediaMimeFromBytes } from '../mediaMime'

export const GEMINI_WEB_UPLOAD_ORIGIN = 'https://content-push.googleapis.com'
export const GEMINI_WEB_UPLOAD_PATH = '/upload/'
export const GEMINI_WEB_UPLOAD_PUSH_ID = 'feeds/mcudyrk2a4khkz'
export const GEMINI_WEB_UPLOAD_TENANT_ID = 'bard-storage'
export const GEMINI_WEB_MAX_ATTACHMENTS = 10
export const GEMINI_WEB_MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const GEMINI_WEB_SUPPORTED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type GeminiWebSupportedImageMime = typeof GEMINI_WEB_SUPPORTED_IMAGE_MIMES[number]

const GEMINI_WEB_REFERER_ORIGIN = 'https://gemini.google.com'
const UPLOAD_MEDIA_URL_HOSTS = ['googleusercontent.com', 'ggpht.com', 'gstatic.com', 'storage.googleapis.com'] as const
const XSSI_PREFIX = ")]}'"

export interface GeminiWebOutgoingAttachment {
  name: string
  mimeType: string
  size: number
  dataBase64?: string
}

export interface GeminiWebAttachmentRef {
  fileId: string
  name: string
  mimeType: GeminiWebSupportedImageMime
}

export type GeminiWebAttachmentValidationErrorCode =
  | 'UNSUPPORTED_TYPE'
  | 'TOO_LARGE'
  | 'TOO_MANY_ATTACHMENTS'
  | 'EMPTY_ATTACHMENT'
  | 'MISSING_DATA'

export interface GeminiWebAttachmentValidationFailure {
  code: GeminiWebAttachmentValidationErrorCode
  status: number
  message: string
}

function matchesHostSuffix(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

export function normalizeGeminiWebImageMime(mimeType: string | undefined): GeminiWebSupportedImageMime | null {
  const normalized = mimeType?.split(';')[0]?.trim().toLowerCase()
  return normalized && (GEMINI_WEB_SUPPORTED_IMAGE_MIMES as readonly string[]).includes(normalized)
    ? normalized as GeminiWebSupportedImageMime
    : null
}

export function buildGeminiWebUploadStartUrl(authUser?: string): string {
  const url = new URL(GEMINI_WEB_UPLOAD_ORIGIN + GEMINI_WEB_UPLOAD_PATH)
  if (authUser && authUser !== '0') url.searchParams.set('authuser', authUser)
  return url.href
}

export function isAllowedGeminiWebUploadUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const url = new URL(rawUrl.trim())
    if (url.protocol !== 'https:' || url.username || url.password) return false
    if (url.port && url.port !== '443') return false
    return matchesHostSuffix(url.hostname.toLowerCase(), 'content-push.googleapis.com')
  } catch {
    return false
  }
}

export function buildGeminiWebUploadHeaders(opts: {
  userAgent: string
  authorization: string
  command: 'start' | 'upload, finalize'
  mimeType: GeminiWebSupportedImageMime
  contentLength: number
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: '*/*',
    Authorization: opts.authorization,
    Origin: GEMINI_WEB_REFERER_ORIGIN,
    Referer: `${GEMINI_WEB_REFERER_ORIGIN}/`,
    'User-Agent': opts.userAgent,
    'push-id': GEMINI_WEB_UPLOAD_PUSH_ID,
    'x-goog-upload-command': opts.command,
    'x-goog-upload-protocol': 'resumable',
    'x-tenant-id': GEMINI_WEB_UPLOAD_TENANT_ID
  }
  if (opts.command === 'start') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    headers['x-goog-upload-header-content-length'] = String(opts.contentLength)
    headers['x-goog-upload-header-content-type'] = opts.mimeType
  } else {
    headers['Content-Type'] = opts.mimeType
    headers['x-goog-upload-offset'] = '0'
  }
  return headers
}

const MAX_UPLOAD_RESPONSE_CHARS = 64 * 1024
const MAX_UPLOAD_TOKEN_CHARS = 2048

function isAllowedUploadedMediaUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const host = url.hostname.toLowerCase()
    return UPLOAD_MEDIA_URL_HOSTS.some((domain) => matchesHostSuffix(host, domain))
  } catch {
    return false
  }
}

export type GeminiWebUploadTokenKind = 'contrib-path' | 'media-url' | 'relative-path' | 'other'

export function classifyGeminiWebUploadTokenKind(fileId: string): GeminiWebUploadTokenKind {
  if (fileId.startsWith('//')) return 'other'
  if (fileId.startsWith('/contrib')) return 'contrib-path'
  if (/^https:\/\//i.test(fileId)) return 'media-url'
  if (fileId.startsWith('/')) return 'relative-path'
  return 'other'
}

function isValidGeminiWebUploadToken(token: string): boolean {
  if (!token || token.length > MAX_UPLOAD_TOKEN_CHARS) return false
  if (/[\u0000-\u001f\u007f<>\\]/.test(token)) return false
  if (/^https?:\/\//i.test(token)) return isAllowedUploadedMediaUrl(token)
  if (token.startsWith('//')) return false
  if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(token)) return false
  return token.startsWith('/') && /^\/[\w/.:=+%~-]+$/.test(token)
}

/**
 * Scotty (`content-push.googleapis.com/upload/`) finalize responses normally carry the
 * bare file token (e.g. `/contrib/gemini/...` or an `lh3.googleusercontent.com` URL),
 * occasionally XSSI-prefixed or JSON-wrapped. Rejects HTML error pages and non-media hosts.
 */
export function parseGeminiWebUploadResponse(rawBody: string, uploadStatusHeader?: string | null): string | null {
  if (uploadStatusHeader && uploadStatusHeader.trim().toLowerCase() !== 'final') return null
  if (!rawBody || rawBody.length > MAX_UPLOAD_RESPONSE_CHARS) return null
  let text = rawBody.trim()
  if (text.startsWith(XSSI_PREFIX)) text = text.slice(XSSI_PREFIX.length).trim()
  if (!text) return null
  const candidates: string[] = []
  if (text.startsWith('[') || text.startsWith('{') || text.startsWith('"')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    const walk = (node: unknown, depth: number) => {
      if (depth > 6 || node === null || node === undefined) return
      if (typeof node === 'string') {
        if (node.trim()) candidates.push(node.trim())
        return
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1)
        return
      }
      if (typeof node === 'object') {
        const record = node as Record<string, unknown>
        if (record.error !== undefined && record.error !== null && record.error !== false) {
          return
        }
        for (const key of ['fileId', 'file_id', 'id', 'token', 'url', 'mediaKey']) {
          const value = record[key]
          if (typeof value === 'string' && value.trim()) candidates.push(value.trim())
        }
        for (const value of Object.values(record)) walk(value, depth + 1)
      }
    }
    walk(parsed, 0)
  } else {
    candidates.push(text)
  }
  return candidates.find(isValidGeminiWebUploadToken) ?? null
}

function base64ByteLength(raw: string): number {
  const clean = raw.replace(/[\r\n\s]/g, '')
  if (!clean) return 0
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

/**
 * Validates outgoing attachments before any network call. Gemini Web MVP supports
 * raster images (`png`, `jpeg`, `webp`, `gif`), up to 10 per turn, 20 MiB each.
 * When decoded bytes are supplied, a positive PNG/JPEG/WebP/GIF magic header is
 * required — unrecognized or non-image bytes are rejected even if renamed `.png`.
 */
export function validateGeminiWebAttachments(
  attachments: ReadonlyArray<GeminiWebOutgoingAttachment>,
  decodedBytes?: ReadonlyArray<Uint8Array>
): { ok: true; items: Array<{ name: string; mimeType: GeminiWebSupportedImageMime; size: number; dataBase64: string }> }
  | { ok: false; failure: GeminiWebAttachmentValidationFailure } {
  if (attachments.length > GEMINI_WEB_MAX_ATTACHMENTS) {
    return {
      ok: false,
      failure: {
        code: 'TOO_MANY_ATTACHMENTS',
        status: 400,
        message: `Gemini 网页版每条消息最多上传 ${GEMINI_WEB_MAX_ATTACHMENTS} 张图片`
      }
    }
  }
  const items: Array<{ name: string; mimeType: GeminiWebSupportedImageMime; size: number; dataBase64: string }> = []
  for (let i = 0; i < attachments.length; i++) {
    const attachment = attachments[i]!
    const name = (attachment.name || 'image').trim() || 'image'
    if (attachment.size === 0) {
      return {
        ok: false,
        failure: { code: 'EMPTY_ATTACHMENT', status: 400, message: `图片附件「${name}」内容为空，无法上传` }
      }
    }
    if (attachment.size > GEMINI_WEB_MAX_IMAGE_BYTES) {
      return {
        ok: false,
        failure: {
          code: 'TOO_LARGE',
          status: 413,
          message: `图片「${name}」超过 Gemini 网页版 ${GEMINI_WEB_MAX_IMAGE_BYTES / (1024 * 1024)} MB 上传上限`
        }
      }
    }
    const bytes = decodedBytes?.[i]
    if (!bytes && typeof attachment.dataBase64 !== 'string') {
      return {
        ok: false,
        failure: { code: 'MISSING_DATA', status: 400, message: `附件「${name}」数据不可用，请重新添加后发送` }
      }
    }
    const cleanBase64 = bytes ? '' : attachment.dataBase64!.replace(/\s+/g, '')
    if (!bytes && cleanBase64.length > Math.ceil(GEMINI_WEB_MAX_IMAGE_BYTES / 3) * 4 + 8) {
      return {
        ok: false,
        failure: {
          code: 'TOO_LARGE',
          status: 413,
          message: `图片「${name}」超过 Gemini 网页版 ${GEMINI_WEB_MAX_IMAGE_BYTES / (1024 * 1024)} MB 上传上限`
        }
      }
    }
    const byteLength = bytes ? bytes.byteLength : base64ByteLength(cleanBase64)
    if (byteLength === 0) {
      return {
        ok: false,
        failure: { code: 'EMPTY_ATTACHMENT', status: 400, message: `图片附件「${name}」内容为空，无法上传` }
      }
    }
    if (byteLength > GEMINI_WEB_MAX_IMAGE_BYTES) {
      return {
        ok: false,
        failure: {
          code: 'TOO_LARGE',
          status: 413,
          message: `图片「${name}」超过 Gemini 网页版 ${GEMINI_WEB_MAX_IMAGE_BYTES / (1024 * 1024)} MB 上传上限`
        }
      }
    }
    const unsupportedFailure = (): { ok: false; failure: GeminiWebAttachmentValidationFailure } => ({
      ok: false,
      failure: {
        code: 'UNSUPPORTED_TYPE',
        status: 415,
        message: `Gemini 网页版目前仅支持发送图片附件（PNG、JPEG、WebP、GIF），暂不支持「${name}」`
      }
    })
    if (bytes) {
      const sniffedImage = normalizeGeminiWebImageMime(sniffMediaMimeFromBytes(bytes))
      if (!sniffedImage) return unsupportedFailure()
      items.push({ name, mimeType: sniffedImage, size: byteLength, dataBase64: attachment.dataBase64 ?? '' })
      continue
    }
    const declared = normalizeGeminiWebImageMime(attachment.mimeType)
    if (!declared) return unsupportedFailure()
    items.push({ name, mimeType: declared, size: byteLength, dataBase64: attachment.dataBase64 ?? '' })
  }
  return { ok: true, items }
}

const GEMINI_WEB_IMAGE_EXTENSIONS: Record<GeminiWebSupportedImageMime, readonly string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif']
}

export function sanitizeGeminiWebAttachmentName(name: string, mimeType: GeminiWebSupportedImageMime): string {
  const cleaned = name.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim() || 'image'
  const lower = cleaned.toLowerCase()
  const allowedExts = GEMINI_WEB_IMAGE_EXTENSIONS[mimeType]
  if (allowedExts.some((ext) => lower.endsWith(ext))) return cleaned
  return `${cleaned}${allowedExts[0]}`
}

export function buildGeminiWebAttachmentTuple(
  refs: ReadonlyArray<Pick<GeminiWebAttachmentRef, 'fileId' | 'name' | 'mimeType'>> | undefined
): unknown[] | null {
  if (!refs?.length) return null
  return refs.map((ref) => [
    [ref.fileId, 1, null, ref.mimeType],
    sanitizeGeminiWebAttachmentName(ref.name, ref.mimeType),
    null,
    null,
    null,
    null,
    null,
    null,
    [0]
  ])
}
