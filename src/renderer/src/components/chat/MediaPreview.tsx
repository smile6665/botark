import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Copy, Download, FileText, Film, Image as ImageIcon, Maximize2, Music, X, ZoomIn, ZoomOut } from 'lucide-react'
import { isSameMediaPart, mediaPartIdentity, preferredMediaPath } from '@shared/mediaIdentity'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { ChatMediaPart, ChatMessage } from '@/types'
import type { NativeDocumentTarget } from './NativeDocumentDialog'
import { forgetUpload, loadUpload, peekUpload } from './museUploadPreview'
import { MuseVoiceBar } from './MuseVoiceBar'

type MediaScope = Pick<NativeDocumentTarget, 'agentId' | 'sessionId'>

function isHttp(path: string): boolean {
  return /^https?:\/\//i.test(path)
}

function looksLikeImage(part: ChatMediaPart): boolean {
  if (part.kind === 'image') return true
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('image/')) return true
  if (/^data:image\//i.test(part.path || '')) return true
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

export function looksLikeAudio(part: ChatMediaPart): boolean {
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  if (/^data:audio\//i.test(part.path || '')) return true
  return /\.(mp3|m4a|aac|wav|ogg|oga|flac)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

function looksLikeVideo(part: ChatMediaPart): boolean {
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('video/')) return true
  if (/^data:video\//i.test(part.path || '')) return true
  return /\.(mp4|m4v|webm|mov|mkv|avi)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

function isHarkMedia(accountId: string | undefined, path: string): boolean {
  return (
    (Boolean(accountId) && useBotStore.getState().accounts[accountId!]?.platformId === 'hark') ||
    /^(harkatt|harkfile):\/\//i.test(path) ||
    /hark\.com|hark\.ai/i.test(path)
  )
}

function isMuseMedia(accountId: string | undefined, path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || /^data:/i.test(trimmed)) return false
  const owner = accountId ? useBotStore.getState().accounts[accountId]?.platformId : undefined
  if (owner) return owner === 'meta-muse'
  return /^\/?(?:fs\/raw\/)?workspace\//i.test(trimmed) ||
    /^muse-artifact:\/\//i.test(trimmed) ||
    /^https?:\/\/(?:[^/]*\.)?muse\.ai\//i.test(trimmed)
}

function isDotMedia(accountId: string | undefined, path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || /^data:/i.test(trimmed)) return false
  if (/^(CalpicoFile_|file_|libfile_|sediment:\/\/|dotfile:\/\/|dotatt:\/\/)/i.test(trimmed)) return true
  if (/^https?:\/\/(?:[^/]*\.)?chatgpt\.com\/backend-api\//i.test(trimmed)) return true
  if (accountId && useBotStore.getState().accounts[accountId]?.platformId === 'dot') return true
  return false
}

function isGrokMedia(accountId: string | undefined, path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || /^data:/i.test(trimmed)) return false
  if (/^(grokatt|grokstore):\/\//i.test(trimmed)) return true
  if (accountId && useBotStore.getState().accounts[accountId]?.platformId === 'grok') return true
  return false
}

function isCueMedia(accountId: string | undefined, path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || /^data:/i.test(trimmed)) return false
  if (/^https?:\/\/(?:[^/]*\.)?(?:cue\.im|manus\.im|manus\.ai|manuscdn\.com)\//i.test(trimmed)) {
    return true
  }
  if (accountId && useBotStore.getState().accounts[accountId]?.platformId === 'cue') return true
  return false
}

function isMuseAuthHttpUrl(path: string): boolean {
  return /^https?:\/\/(?:[^/]*\.)?muse\.ai\//i.test(path.trim())
}

export function isGeminiWebMediaHost(path: string): boolean {
  try {
    const url = new URL(path.trim())
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return ['googleusercontent.com', 'ggpht.com', 'gstatic.com', 'storage.googleapis.com']
      .some((domain) => host === domain || host.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

function isGeminiWebMedia(accountId: string | undefined, path: string): boolean {
  const trimmed = path.trim()
  if (!trimmed || /^data:/i.test(trimmed)) return false
  if (isGeminiWebMediaHost(trimmed)) return true
  if (accountId && useBotStore.getState().accounts[accountId]?.platformId === 'gemini-web') return true
  return false
}

export function needsAuthProxyHttpUrl(path: string): boolean {
  const trimmed = path.trim()
  return (
    /^https?:\/\/(?:[^/]*\.)?muse\.ai\//i.test(trimmed) ||
    /^https?:\/\/app\.hark\.com\/api\//i.test(trimmed) ||
    /^https?:\/\/(?:[^/]*\.)?chatgpt\.com\/backend-api\//i.test(trimmed) ||
    /^https?:\/\/(?:[^/]*\.)?(?:cue\.im|api\.manus\.im|api\.manus\.ai)\//i.test(trimmed) ||
    isGeminiWebMediaHost(trimmed)
  )
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const bytes = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  return bytes
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/json': '.json',
  'application/pdf': '.pdf',
  'application/zip': '.zip'
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const MAX_STEM_UTF8_BYTES = 200
const MAX_FILENAME_UTF8_BYTES = 255

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const char of value) {
    const cp = char.codePointAt(0)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
  }
  return bytes
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  let bytes = 0
  let out = ''
  for (const char of value) {
    const cp = char.codePointAt(0)!
    const next = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + next > maxBytes) break
    out += char
    bytes += next
  }
  return out
}

function mediaPathBasename(path: string): string | undefined {
  if (!path || isHttp(path) || /^data:/i.test(path)) return undefined
  return path.split(/[?#]/, 1)[0]!.split('/').pop() || undefined
}

export function sanitizeMediaFilename(filename?: string, mimeType?: string, fallback = 'media'): string {
  const raw = (filename || '').trim()
  const baseOnly = raw.split(/[/\\]/).pop() || fallback
  let candidate = baseOnly
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (!candidate) candidate = fallback
  if (WINDOWS_RESERVED_NAME.test(candidate)) candidate = `_${candidate}`
  let dotIdx = candidate.lastIndexOf('.')
  let hasExt = dotIdx > 0 && dotIdx < candidate.length - 1 && candidate.length - dotIdx <= 11
  if (!hasExt) {
    const mime = (mimeType || '').split(';', 1)[0]!.trim().toLowerCase()
    const ext = MIME_EXTENSIONS[mime]
    if (ext) {
      candidate = `${candidate}${ext}`
      dotIdx = candidate.lastIndexOf('.')
      hasExt = true
    }
  }
  if (utf8ByteLength(candidate) > MAX_FILENAME_UTF8_BYTES || utf8ByteLength(hasExt ? candidate.slice(0, dotIdx) : candidate) > MAX_STEM_UTF8_BYTES) {
    const ext = hasExt ? candidate.slice(dotIdx) : ''
    const stem = hasExt ? candidate.slice(0, dotIdx) : candidate
    const stemBudget = Math.max(1, Math.min(MAX_STEM_UTF8_BYTES, MAX_FILENAME_UTF8_BYTES - utf8ByteLength(ext)))
    const trimmedStem = truncateUtf8Bytes(stem, stemBudget).replace(/[.\s]+$/g, '') || fallback
    candidate = `${trimmedStem}${ext}`
  }
  return candidate
}

const textEncoder = new TextEncoder()

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)
}

function decodePercentOctets(payload: string): Uint8Array<ArrayBuffer> {
  if (!payload.includes('%')) return textEncoder.encode(payload)
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let total = 0
  let rawStart = 0
  let i = 0
  while (i < payload.length) {
    if (
      payload.charCodeAt(i) === 37 &&
      i + 2 < payload.length &&
      isHexDigit(payload.charCodeAt(i + 1)) &&
      isHexDigit(payload.charCodeAt(i + 2))
    ) {
      if (i > rawStart) {
        const chunk = textEncoder.encode(payload.slice(rawStart, i))
        chunks.push(chunk)
        total += chunk.length
      }
      const octet = new Uint8Array(new ArrayBuffer(1))
      octet[0] = parseInt(payload.slice(i + 1, i + 3), 16)
      chunks.push(octet)
      total += 1
      i += 3
      rawStart = i
    } else {
      i += 1
    }
  }
  if (rawStart < payload.length) {
    const chunk = textEncoder.encode(payload.slice(rawStart))
    chunks.push(chunk)
    total += chunk.length
  }
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function bytesToBinaryString(bytes: Uint8Array<ArrayBuffer>): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return bin
}

function bytesToBase64(bytes: Uint8Array<ArrayBuffer>): string {
  return btoa(bytesToBinaryString(bytes))
}

function parseDataUrl(
  src: string,
  fallbackMime?: string
): { bytes: Uint8Array<ArrayBuffer>; dataBase64: string; mimeType: string } | null {
  if (!/^data:/i.test(src)) return null
  const comma = src.indexOf(',')
  if (comma < 0) return null
  const header = src.slice(5, comma)
  const mimeType = (header.split(';')[0]?.trim() || fallbackMime || 'application/octet-stream').toLowerCase()
  const payload = src.slice(comma + 1)
  if (/;base64(?:;|$)/i.test(header)) {
    const rawBase64 = payload.includes('%') ? bytesToBinaryString(decodePercentOctets(payload)) : payload
    const dataBase64 = rawBase64.replace(/[\t\n\f\r ]+/g, '')
    try {
      return { bytes: base64ToBytes(dataBase64), dataBase64, mimeType }
    } catch {
      return null
    }
  }
  const bytes = decodePercentOctets(payload)
  return { bytes, dataBase64: bytesToBase64(bytes), mimeType }
}

export function saveDataOrUrlToDisk(src: string, filename: string, mimeType?: string): void {
  if (/^data:/i.test(src)) {
    const parsed = parseDataUrl(src, mimeType)
    if (!parsed) return
    const blob = new Blob([parsed.bytes], { type: parsed.mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = sanitizeMediaFilename(filename, parsed.mimeType)
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    return
  }
  const a = document.createElement('a')
  a.href = src
  a.download = sanitizeMediaFilename(filename, mimeType)
  if (isHttp(src)) {
    a.target = '_blank'
    a.rel = 'noreferrer'
  }
  a.click()
}

function sniffImageMimeFromBase64(b64: string): string | undefined {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png'
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('UklGR')) return 'image/webp'
  if (b64.startsWith('R0lGOD')) return 'image/gif'
  if (b64.startsWith('PHN2Zy') || b64.startsWith('PD94bW')) return 'image/svg+xml'
  return undefined
}

function stripInlineCodeSpans(line: string): string {
  if (!line.includes('`')) return line
  const runs: Array<{ start: number; end: number; length: number }> = []
  const indicesByLength = new Map<number, number[]>()
  let pos = 0
  while (pos < line.length) {
    if (line[pos] !== '`') {
      pos += 1
      continue
    }
    let end = pos + 1
    while (line[end] === '`') end += 1
    const length = end - pos
    const list = indicesByLength.get(length)
    if (list) list.push(runs.length)
    else indicesByLength.set(length, [runs.length])
    runs.push({ start: pos, end, length })
    pos = end
  }

  const cursorByLength = new Map<number, number>()
  let result = ''
  let sliceCursor = 0
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i]!
    const list = indicesByLength.get(open.length)!
    let cursor = cursorByLength.get(open.length) ?? 0
    while (cursor < list.length && list[cursor]! <= i) cursor += 1
    cursorByLength.set(open.length, cursor)
    if (cursor >= list.length) continue
    const close = runs[list[cursor]!]!
    result += line.slice(sliceCursor, open.start)
    sliceCursor = close.end
    i = list[cursor]!
  }
  return sliceCursor === 0 ? line : result + line.slice(sliceCursor)
}

function stripMarkdownCode(text: string): string {
  if (!text.includes('`') && !text.includes('~')) return text
  const lines = text.split('\n')
  const kept: string[] = []
  let fence: { char: string; length: number } | null = null
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (fence) {
      const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (closing && closing[1]![0] === fence.char && closing[1]!.length >= fence.length) fence = null
      kept.push('')
      continue
    }
    const opening = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line)
    if (opening && (opening[1]![0] === '~' || !opening[2]!.includes('`'))) {
      fence = { char: opening[1]![0]!, length: opening[1]!.length }
      kept.push('')
      continue
    }
    kept.push(stripInlineCodeSpans(line))
  }
  return kept.join('\n')
}

function extractWorkspaceMarkdownImages(text: string): ChatMediaPart[] {
  if (!text || !text.includes('![')) return []
  const prose = stripMarkdownCode(text)
  if (!prose.includes('![')) return []
  const out: ChatMediaPart[] = []
  const seen = new Set<string>()
  const re = /!\[([^\]]*)\]\(([^)]+)\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(prose)) !== null) {
    const alt = m[1]?.trim() || undefined
    const raw = m[2]?.trim() || ''
    if (!raw || /^data:image\//i.test(raw)) continue
    if (/^https?:\/\//i.test(raw) && !isMuseAuthHttpUrl(raw)) continue
    if (
      !/^\/?(?:fs\/raw\/)?workspace\//i.test(raw) &&
      !isMuseAuthHttpUrl(raw) &&
      !/\.(png|jpe?g|gif|webp|svg)(?:[?#].*)?$/i.test(raw)
    ) {
      continue
    }
    const normalized = isMuseAuthHttpUrl(raw)
      ? raw
      : raw.replace(/^\/?fs\/raw\//i, '').replace(/^\/+/, '')
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    const isAudioVideo =
      looksLikeAudio({ kind: 'file', path: normalized }) || looksLikeVideo({ kind: 'file', path: normalized })
    out.push({
      kind: isAudioVideo ? 'file' : 'image',
      path: normalized,
      name: alt || normalized.split('/').pop()?.split('?')[0] || normalized
    })
  }
  return out
}

export function getMessageMedia(
  { role, media, text, attachments }: Pick<ChatMessage, 'role' | 'media' | 'text' | 'attachments'>,
  museUser = false
): ChatMediaPart[] {
  if (role === 'user') {
    if (!museUser || attachments?.some(file => file.mimeType.startsWith('image/') && file.dataBase64)) return []
    return media?.filter(part => part.kind === 'image') ?? []
  }
  const out: ChatMediaPart[] = []
  const candidates = [...(media ?? []), ...extractWorkspaceMarkdownImages(text)]
  for (const part of candidates) {
    const idx = out.findIndex((existing) => isSameMediaPart(existing, part))
    if (idx < 0) {
      out.push(part)
      continue
    }
    const cur = out[idx]!
    const isAudioVideo = looksLikeAudio(cur) || looksLikeVideo(cur)
    out[idx] = {
      ...cur,
      kind: isAudioVideo ? 'file' : cur.kind === 'image' || part.kind === 'image' ? 'image' : cur.kind,
      path: preferredMediaPath(cur.path, part.path || cur.path),
      name: cur.name || part.name,
      imageId: cur.imageId || part.imageId,
      mimeType: cur.mimeType || part.mimeType
    }
  }
  return out
}

/** Layout classes keep image cards shrink-wrapped to the actual image instead of stretching to bubble width (#169). */
export function mediaPreviewLayout(parts: ChatMediaPart[]): {
  allImages: boolean
  listClassName: string
  itemClassName: (part: ChatMediaPart) => string
} {
  const allImages = parts.length >= 2 && parts.every((p) => looksLikeImage(p))
  return {
    allImages,
    listClassName: cn(
      'mb-1.5 w-fit max-w-[78%] gap-1.5',
      allImages ? 'grid grid-cols-2' : 'flex flex-col items-start'
    ),
    itemClassName: (part) =>
      cn(
        'max-w-full overflow-hidden rounded-xl border border-line bg-surface shadow-soft',
        looksLikeImage(part) ? 'w-fit justify-self-start' : 'w-full min-w-[min(100%,260px)]'
      )
  }
}

async function downloadHarkMedia(accountId: string, part: ChatMediaPart) {
  const bridge = getBridge()?.hark
  if (!bridge?.rpc) throw new Error('Hark download unavailable')
  const cleanRef = part.path.trim().replace(/^(harkatt|harkfile):\/\//i, '')
  const result = await bridge.rpc({
    accountId,
    op: 'downloadArtifact',
    url: /^https?:\/\//i.test(cleanRef) ? cleanRef : undefined,
    fileId: !/^https?:\/\//i.test(cleanRef) ? cleanRef : undefined,
    name: part.name
  })
  if (!result.ok) throw new Error(result.message || `Hark download failed (${result.status})`)
  if (!result.data || typeof result.data !== 'object') throw new Error('Hark download returned no data')
  return result.data as { dataBase64: string; mimeType: string; filename?: string }
}

async function downloadDotMedia(accountId: string, part: ChatMediaPart) {
  const bridge = getBridge()?.dot
  if (!bridge?.rpc) throw new Error('Dot download unavailable')
  const rawPath = part.path.trim()
  const isHttpUrl = /^https?:\/\//i.test(rawPath)
  const result = await bridge.rpc({
    accountId,
    op: 'downloadFile',
    url: isHttpUrl ? rawPath : undefined,
    fileId: (!isHttpUrl ? rawPath.replace(/^(sediment|dotfile|dotatt):\/\//i, '') : part.imageId) || undefined,
    name: part.name
  })
  if (!result.ok) throw new Error(result.message || `Dot download failed (${result.status})`)
  if (!result.data || typeof result.data !== 'object') throw new Error('Dot download returned no data')
  const d = result.data as { dataBase64: string; mimeType: string; filename?: string; name?: string }
  return { dataBase64: d.dataBase64, mimeType: d.mimeType, filename: d.filename || d.name }
}

async function downloadGrokMedia(accountId: string, part: ChatMediaPart, scope?: MediaScope) {
  const grok = getBridge()?.grok
  if (!grok?.rpc) throw new Error('Grok download unavailable')
  const storeState = useBotStore.getState()
  const ownerBot =
    storeState.bots.find(
      (b) => b.platformId === 'grok' && b.accountIds.includes(accountId) && b.selectedAgentId
    ) ?? storeState.bots.find((b) => b.accountIds.includes(accountId))
  const dl = await grok.rpc({
    accountId,
    op: 'downloadAttachment',
    agentId: scope?.agentId ?? ownerBot?.selectedAgentId,
    sessionId: scope?.sessionId,
    path: part.path,
    name: part.name
  })
  if (!dl.ok || !dl.data || typeof dl.data !== 'object') {
    throw new Error(dl.ok ? 'Grok download returned no data' : dl.message || 'Grok download failed')
  }
  const d = dl.data as { dataBase64: string; mimeType: string; filename?: string }
  if (!d.dataBase64) throw new Error('Grok download returned empty data')
  return d
}

async function downloadCueMedia(accountId: string, part: ChatMediaPart) {
  const bridge = getBridge()?.cue
  if (!bridge?.rpc) throw new Error('Cue download unavailable')
  const dl = await bridge.rpc({
    accountId,
    op: 'downloadMedia',
    url: part.path,
    name: part.name
  })
  if (!dl.ok || !dl.data || typeof dl.data !== 'object') {
    throw new Error(!dl.ok ? dl.message : 'Cue media download failed')
  }
  const d = dl.data as { dataBase64?: string; mimeType?: string; filename?: string }
  if (!d.dataBase64) throw new Error('Empty Cue media payload')
  return {
    dataBase64: d.dataBase64,
    mimeType: d.mimeType || part.mimeType || 'application/octet-stream',
    filename: d.filename || part.name
  }
}

async function downloadGeminiWebMedia(accountId: string, part: ChatMediaPart) {
  const bridge = getBridge()?.geminiWeb
  if (!bridge?.rpc) throw new Error('Gemini Web media download unavailable')
  const result = await bridge.rpc({
    accountId,
    action: 'fetchMedia',
    url: part.path.trim(),
    name: part.name
  })
  if (!result.ok) throw new Error(result.message || `Gemini Web media download failed (${result.status})`)
  if (!result.data || typeof result.data !== 'object') throw new Error('Gemini Web media returned no data')
  const d = result.data as { dataBase64?: string; mimeType?: string; filename?: string }
  if (!d.dataBase64) throw new Error('Empty Gemini Web media payload')
  return {
    dataBase64: d.dataBase64,
    mimeType: d.mimeType || part.mimeType || 'application/octet-stream',
    filename: d.filename || part.name
  }
}

export async function fetchPlatformMediaBytes(
  accountId: string,
  part: ChatMediaPart,
  scope?: MediaScope
): Promise<{ dataBase64: string; mimeType: string; filename?: string } | null> {
  const rawPath = (part.path || '').trim()
  if (/^data:/i.test(rawPath)) {
    const parsed = parseDataUrl(rawPath, part.mimeType)
    if (!parsed) return null
    return { dataBase64: parsed.dataBase64, mimeType: parsed.mimeType, filename: part.name }
  }
  if (isMuseMedia(accountId, rawPath)) {
    const muse = getBridge()?.muse
    if (muse?.previewWorkspaceFile) {
      const preview = await muse.previewWorkspaceFile(accountId, rawPath, {
        artifactId: part.imageId,
        name: part.name,
        sessionId: scope?.sessionId
      })
      return { dataBase64: preview.dataBase64, mimeType: preview.mimeType, filename: part.name }
    }
  }
  if (isHarkMedia(accountId, rawPath)) {
    return downloadHarkMedia(accountId, part)
  }
  if (isDotMedia(accountId, rawPath)) {
    return downloadDotMedia(accountId, part)
  }
  if (isGrokMedia(accountId, rawPath)) {
    return downloadGrokMedia(accountId, part, scope)
  }
  if (isCueMedia(accountId, rawPath)) {
    return downloadCueMedia(accountId, part)
  }
  if (isGeminiWebMedia(accountId, rawPath)) {
    return downloadGeminiWebMedia(accountId, part)
  }
  return null
}

function ImageLightbox({
  src,
  alt,
  filename,
  mimeType,
  onClose
}: {
  src: string
  alt: string
  filename: string
  mimeType?: string
  onClose: () => void
}) {
  useDesktopLocale()
  const [zoom, setZoom] = useState(1)
  const [copiedImg, setCopiedImg] = useState(false)

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))
      if (e.key === '-') setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))
      if (e.key === '0') setZoom(1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const copyImageToClipboard = async () => {
    try {
      const res = await fetch(src)
      const rawBlob = await res.blob()
      const pngBlob =
        rawBlob.type === 'image/png'
          ? rawBlob
          : await new Promise<Blob>((resolve, reject) => {
              const img = new Image()
              img.crossOrigin = 'anonymous'
              img.onload = () => {
                const canvas = document.createElement('canvas')
                canvas.width = img.naturalWidth
                canvas.height = img.naturalHeight
                const ctx = canvas.getContext('2d')
                ctx?.drawImage(img, 0, 0)
                canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/png')
              }
              img.onerror = reject
              img.src = src
            })
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
      setCopiedImg(true)
      setTimeout(() => setCopiedImg(false), 1600)
    } catch {
      /* ignore if clipboard image API unavailable */
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/82 p-6 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={onClose}
    >
      <div
        className="mb-3 flex w-full max-w-4xl items-center justify-between gap-3 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="truncate text-[13px] font-medium text-white/90">{filename}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
            title={desktopCopy("缩小 (-)", "Zoom out (-)")}
            className="grid size-8 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <ZoomOut className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            title={desktopCopy("重置缩放 (0)", "Reset Zoom")}
            className="rounded-full bg-white/15 px-2.5 py-1 text-[11.5px] font-medium tabular-nums text-white hover:bg-white/25"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
            title={desktopCopy("放大 (+)", "Zoom in (+)")}
            className="grid size-8 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <ZoomIn className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void copyImageToClipboard()}
            className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-white/25"
          >
            {copiedImg ? <Check className="size-3.5 text-status-online" /> : <Copy className="size-3.5" />}
            {copiedImg ? desktopCopy("已复制", "Copied") : desktopCopy("复制图片", "Copy Picture")}
          </button>
          <button
            type="button"
            onClick={() => saveDataOrUrlToDisk(src, filename, mimeType)}
            className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-white/25"
          >
            <Download className="size-3.5" />{desktopCopy(" 保存图片", " Save Picture")}</button>
          <button
            type="button"
            aria-label={desktopCopy("关闭预览", "Close Preview")}
            onClick={onClose}
            className="grid size-8 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
      <div className="flex max-h-[82vh] max-w-[92vw] items-center justify-center overflow-auto" onClick={(e) => e.stopPropagation()}>
        <img
          src={src}
          alt={alt}
          style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: 'center center' } : undefined}
          className="max-h-[80vh] max-w-[88vw] rounded-xl object-contain shadow-2xl transition-transform duration-150"
        />
      </div>
    </div>
  )
}

export function WorkspaceImage({
  part,
  accountId,
  scope
}: {
  part: ChatMediaPart
  accountId?: string
  scope?: MediaScope
}) {
  useDesktopLocale()
  const { path, name, mimeType, imageId, kind: mediaKind } = part
  const agentId = scope?.agentId
  const sessionId = scope?.sessionId
  const uploadKey = accountId && /^workspace\/user\/media_library\/image\//i.test(path) && isMuseMedia(accountId, path)
    ? JSON.stringify([accountId, sessionId, path]) : ''
  const initialDirectSrc =
    /^data:image\//i.test(path) || (isHttp(path) && !needsAuthProxyHttpUrl(path))
      ? path
      : null
  const [src, setSrc] = useState<string | null>(() => initialDirectSrc ?? peekUpload(uploadKey) ?? null)
  const [failed, setFailed] = useState(false)
  const [triedProxy, setTriedProxy] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    const nextDirect =
      /^data:image\//i.test(path) || (isHttp(path) && !needsAuthProxyHttpUrl(path))
        ? path
        : null
    setSrc(nextDirect ?? peekUpload(uploadKey) ?? null)
    setFailed(false)
    setTriedProxy(false)
  }, [path, uploadKey])

  useEffect(() => {
    if (src || failed || !accountId) return
    let cancelled = false
    const media: ChatMediaPart = { path, name, mimeType, imageId, kind: mediaKind }
    const fetchSrc = async () => {
        const fetched = await fetchPlatformMediaBytes(accountId, media, { agentId, sessionId })
        if (!fetched?.dataBase64) return ''
        const mime =
          (fetched.mimeType && fetched.mimeType.toLowerCase().startsWith('image/')
            ? fetched.mimeType
            : undefined) ||
          sniffImageMimeFromBase64(fetched.dataBase64) ||
          (mimeType?.toLowerCase().startsWith('image/') ? mimeType : undefined) ||
          (looksLikeImage(media) ? 'image/png' : '')
        return mime ? `data:${mime};base64,${fetched.dataBase64}` : ''
    }
    void (uploadKey ? loadUpload(uploadKey, fetchSrc) : fetchSrc()).then(url => {
      if (cancelled) return
      if (url) setSrc(url)
      else setFailed(true)
    }).catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => {
      cancelled = true
    }
  }, [accountId, path, name, mimeType, imageId, mediaKind, agentId, sessionId, src, failed, retryNonce, uploadKey])

  const filename = part.name || mediaPathBasename(part.path) || 'image.png'

  if (src) {
    return (
      <>
        <div className="group/img relative w-fit max-w-full bg-sunken/30">
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="block w-fit max-w-full cursor-zoom-in text-left"
            title={desktopCopy("点击放大查看", "Click to zoom in")}
          >
            <img
              src={src}
              alt={part.name || part.path}
              className="block max-h-72 max-w-full object-contain"
              onError={() => {
                if (uploadKey) forgetUpload(uploadKey)
                if (isHttp(src) && !triedProxy && accountId) {
                  setTriedProxy(true)
                  setSrc(null)
                } else {
                  setSrc(null)
                  setFailed(true)
                }
              }}
            />
          </button>
          <div className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity group-hover/img:opacity-100">
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              title={desktopCopy("放大查看", "Zoom In")}
              className="pointer-events-auto grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm hover:bg-black/75"
            >
              <ZoomIn className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => saveDataOrUrlToDisk(src, filename, part.mimeType)}
              title={desktopCopy("保存图片", "Save Picture")}
              className="pointer-events-auto grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm hover:bg-black/75"
            >
              <Download className="size-3.5" />
            </button>
          </div>
        </div>
        {lightboxOpen && (
          <ImageLightbox
            src={src}
            alt={part.name || part.path}
            filename={filename}
            mimeType={part.mimeType}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    )
  }
  if (uploadKey && !failed) return <div className="size-40 bg-sunken/30" aria-label={t('Loading preview…')} />
  return (
    <div className="flex min-w-[220px] items-center gap-2 px-2.5 py-2 text-[12px]">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
        <ImageIcon className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block max-w-56 truncate font-medium text-ink">{part.name || part.path}</span>
        <span className="block truncate text-caption text-ink-muted" title={part.path}>
          {failed ? t('Preview unavailable') : t('Loading preview…')}
        </span>
      </span>
      {failed && accountId && (
        <button
          type="button"
          onClick={() => {
            setFailed(false)
            setTriedProxy(false)
            setRetryNonce((n) => n + 1)
          }}
          className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
        >{desktopCopy("重试", "Try again")}</button>
      )}
    </div>
  )
}

function WorkspaceAV({
  part,
  accountId,
  scope,
  voiceTime,
  kind
}: {
  voiceTime?: number
  part: ChatMediaPart
  accountId?: string
  scope?: MediaScope
  kind: 'audio' | 'video'
}) {
  useDesktopLocale()
  const { path, name, mimeType, imageId, kind: mediaKind } = part
  const agentId = scope?.agentId
  const sessionId = scope?.sessionId
  const directSrc = /^data:(?:audio|video)\//i.test(path) || (isHttp(path) && !needsAuthProxyHttpUrl(path)) ? path : null
  const [retryNonce, setRetryNonce] = useState(0)
  const source = useMemo(() => ({
    accountId, part: { path, name, mimeType, imageId, kind: mediaKind }, kind, scope: { agentId, sessionId }, retryNonce
  }), [accountId, path, name, mimeType, imageId, mediaKind, kind, agentId, sessionId, retryNonce])
  const [proxySrc, setProxySrc] = useState<{ source: typeof source; url: string }>()
  const [failedSource, setFailedSource] = useState<typeof source>()
  const [proxySource, setProxySource] = useState<typeof source>()
  const useProxy = !directSrc || proxySource === source
  const voiceKey = voiceTime !== undefined && kind === 'audio' && accountId && !path.startsWith('data:')
    ? JSON.stringify(['voice', accountId, agentId, sessionId, path]) : ''
  const cachedVoice = useMemo(() => voiceKey ? peekUpload(voiceKey) : undefined, [voiceKey, retryNonce])
  const failed = failedSource === source || (useProxy && !accountId)
  const src = failed ? null : cachedVoice ?? (useProxy
    ? (proxySrc?.source === source ? proxySrc.url : null)
    : directSrc)

  useEffect(() => {
    const { accountId: owner, part: media, kind: mediaType } = source
    if (cachedVoice || !useProxy || !owner) return
    let cancelled = false
    if (voiceKey) {
      void loadUpload(voiceKey, async () => {
        const fetched = await fetchPlatformMediaBytes(owner, media, source.scope)
        if (!fetched?.dataBase64) return ''
        const mt = fetched.mimeType || media.mimeType || ''
        const mime = /^audio\/[\w.+-]+$/i.test(mt) ? mt : 'audio/mpeg'
        return `data:${mime};base64,${fetched.dataBase64}`
      }).then(url => {
        if (cancelled) return
        if (url) setProxySrc({ source, url })
        else setFailedSource(source)
      }).catch(() => { if (!cancelled) setFailedSource(source) })
      return () => { cancelled = true }
    }
    let objectUrl: string | null = null
    void (async () => {
      try {
        const fetched = await fetchPlatformMediaBytes(owner, media, source.scope)
        if (cancelled) return
        if (!fetched?.dataBase64) {
          setFailedSource(source)
          return
        }
        const mt = (fetched.mimeType || media.mimeType || '').toLowerCase()
        const fallbackMime = mediaType === 'audio' ? 'audio/mpeg' : 'video/mp4'
        const effectiveMime = mt.startsWith(`${mediaType}/`) ? mt : fallbackMime
        const blob = new Blob([base64ToBytes(fetched.dataBase64)], { type: effectiveMime })
        objectUrl = URL.createObjectURL(blob)
        setProxySrc({ source, url: objectUrl })
      } catch {
        if (!cancelled) setFailedSource(source)
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [source, useProxy, voiceKey, cachedVoice])

  const filename =
    part.name ||
    mediaPathBasename(part.path) ||
    (kind === 'audio' ? 'audio.mp3' : 'video.mp4')

  const handleMediaError = () => {
    if (voiceKey) forgetUpload(voiceKey)
    if (src && isHttp(src) && !useProxy && accountId) {
      setProxySource(source)
    } else {
      setFailedSource(source)
    }
  }

  if (!src && !failed && voiceTime !== undefined && kind === 'audio') {
    return <span hidden data-voice-arrival="waiting" />
  }
  if (src && voiceTime !== undefined && kind === 'audio') {
    return <MuseVoiceBar key={voiceKey || src} cacheKey={voiceKey} src={src} title={filename} createdAt={voiceTime}
      onError={handleMediaError} download={() => saveDataOrUrlToDisk(src, filename, part.mimeType)} />
  }
  if (src) {
    return (
      <div className="px-2.5 py-2">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-ink">
            {kind === 'video' ? (
              <Film className="size-3.5 shrink-0 text-accent-600" aria-hidden />
            ) : (
              <Music className="size-3.5 shrink-0 text-accent-600" aria-hidden />
            )}
            <span className="max-w-56 truncate">{filename}</span>
          </span>
          <button
            type="button"
            onClick={() => saveDataOrUrlToDisk(src, filename, part.mimeType)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-active hover:text-ink"
            title={desktopCopy("下载保存", "Save download")}
          >
            <Download className="size-3" />{desktopCopy(" 保存", " Save")}</button>
        </div>
        {kind === 'audio' ? (
          <audio controls preload="metadata" src={src} onError={handleMediaError} className="w-full max-w-md" />
        ) : (
          <video
            controls
            playsInline
            preload="metadata"
            src={src}
            onError={handleMediaError}
            className="max-h-72 w-full max-w-md rounded-lg bg-black"
          />
        )}
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2 px-2.5 py-2 text-[12px]">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
        {kind === 'video' ? <Film className="size-4" aria-hidden /> : <Music className="size-4" aria-hidden />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block max-w-56 truncate font-medium text-ink">{filename}</span>
        <span className="block truncate text-caption text-ink-muted" title={part.path}>
          {failed ? t('Preview unavailable') : t('Loading preview…')}
        </span>
      </span>
      {failed && accountId && (
        <button
          type="button"
          onClick={() => setRetryNonce((n) => n + 1)}
          className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
        >{desktopCopy("重试", "Try again")}</button>
      )}
    </div>
  )
}

const TEXT_PREVIEW_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|log|py|ts|tsx|js|jsx|sh|sql|yaml|yml|toml|xml|html?|css)(?:[?#].*)?$/i
const BINARY_FILE_EXT = /\.(zip|tar|gz|7z|rar|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|mp3|wav|mp4|mov|webm|exe|dmg|bin)(?:[?#].*)?$/i

export function shouldAutoPreviewFile(part: ChatMediaPart): boolean {
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('text/') || /json|xml|javascript|yaml/.test(mime)) return true
  const target = `${part.name || ''} ${part.path || ''}`
  if (TEXT_PREVIEW_EXT.test(target)) return true
  if (BINARY_FILE_EXT.test(target)) return false
  return /^muse-artifact:\/\//i.test(part.path || '') && !/\.[a-z0-9]{2,5}$/i.test(part.name || '')
}

export function isMuseArtifactRef(path: string): boolean {
  return /^muse-artifact:\/\//i.test(path.trim())
}

function decodeUtf8Snippet(dataBase64: string, maxChars = 1200): { text: string; truncated: boolean } {
  const bytes = base64ToBytes(dataBase64)
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  const lines = decoded.split(/\r?\n/)
  const head = lines.slice(0, 5).join('\n')
  const truncated = lines.length > 5 || head.length > maxChars
  return { text: head.slice(0, maxChars), truncated }
}

function WorkspaceFileCard({
  part,
  accountId,
  scope,
  downloading,
  onOpen,
  onDownload
}: {
  part: ChatMediaPart
  accountId?: string
  scope?: MediaScope
  downloading: boolean
  onOpen: () => void
  onDownload: () => void
}) {
  useDesktopLocale()
  const { path, name, mimeType, imageId, kind: mediaKind } = part
  const agentId = scope?.agentId
  const sessionId = scope?.sessionId
  const [snippet, setSnippet] = useState<{ text: string; truncated: boolean } | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const autoPreview = shouldAutoPreviewFile(part)

  useEffect(() => {
    setSnippet(null)
    setPreviewError(null)
    if (!autoPreview || !accountId) return
    let cancelled = false
    const media: ChatMediaPart = { path, name, mimeType, imageId, kind: mediaKind }
    void (async () => {
      try {
        const fetched = await fetchPlatformMediaBytes(accountId, media, { agentId, sessionId })
        if (cancelled) return
        if (fetched?.dataBase64) {
          const mime = (fetched.mimeType || mimeType || '').toLowerCase()
          if (!mime || mime.startsWith('text/') || /json|xml|javascript|yaml|markdown|csv/.test(mime) || TEXT_PREVIEW_EXT.test(name || path)) {
            const next = decodeUtf8Snippet(fetched.dataBase64)
            if (next.text.trim()) setSnippet(next)
          }
        }
      } catch (error) {
        if (!cancelled) setPreviewError(error instanceof Error ? error.message : String(error))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [accountId, path, name, mimeType, imageId, mediaKind, agentId, sessionId, autoPreview, retryNonce])

  const isHttpUrl = isHttp(part.path)
  const isArtifactRef = isMuseArtifactRef(part.path)
  const subtitle = isArtifactRef
    ? part.mimeType || desktopCopy("对话产物 · 可预览 / 下载", "Conversation artifact · Preview or download")
    : isHttpUrl
      ? part.mimeType || desktopCopy("可预览 / 下载文件", "Files you can preview or download")
      : part.path

  return (
    <div className="flex w-full flex-col gap-1.5 px-3 py-2 text-left text-[12px]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onOpen}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:opacity-85"
        >
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
            <FileText className="size-4" aria-hidden />
          </span>
          <span className="min-w-0">
            <span className="block max-w-56 truncate font-medium text-ink">
              {part.name || (!isArtifactRef ? part.path : desktopCopy("对话产物", "Conversation artifact"))}
            </span>
            <span className="block truncate text-caption text-ink-muted" title={subtitle}>
              {subtitle}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onOpen}
            className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
          >
            <Maximize2 className="size-3" />{desktopCopy(" 预览", " Preview")}</button>
          <button
            type="button"
            disabled={downloading}
            onClick={onDownload}
            className="inline-flex items-center gap-1 rounded-full bg-accent-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-accent-700 disabled:opacity-50"
          >
            <Download className="size-3" /> {downloading ? desktopCopy("下载中…", "Downloading…") : desktopCopy("下载", "Download")}
          </button>
        </div>
      </div>
      {snippet && (
        <pre
          onClick={onOpen}
          className="max-h-32 cursor-pointer overflow-hidden rounded-lg bg-sunken/60 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-secondary"
        >
          {snippet.text}{snippet.truncated ? '\n…' : ''}
        </pre>
      )}
      {previewError && !snippet && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
          <span className="min-w-0 truncate" title={desktopNotice(previewError)}>
            {desktopNotice(previewError)}
          </span>
          <button
            type="button"
            onClick={() => setRetryNonce((n) => n + 1)}
            className="shrink-0 font-medium text-accent-600 hover:underline"
          >{desktopCopy("重试", "Try again")}</button>
        </div>
      )}
    </div>
  )
}

export const MediaPreview = memo(function MediaPreview({
  parts,
  voiceTime,
  accountId,
  scope,
  onOpenDoc
}: {
  parts: ChatMediaPart[]
  voiceTime?: number
  accountId?: string
  scope?: MediaScope
  onOpenDoc?: (target: NativeDocumentTarget) => void
}) {
  useDesktopLocale()
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null)
  const inFlightDownloadsRef = useRef<Set<string>>(new Set())
  const [downloadError, setDownloadError] = useState<string | null>(null)
  if (!parts.length) return null

  const handleDirectDownload = async (part: ChatMediaPart) => {
    if (!accountId) return
    const key = mediaPartIdentity(part)
    if (inFlightDownloadsRef.current.has(key)) return
    inFlightDownloadsRef.current.add(key)
    setDownloadingKey(key)
    setDownloadError(null)
    try {
      const rawPath = (part.path || '').trim()
      const isHttpUrl = /^https?:\/\//i.test(rawPath)
      const muse = getBridge()?.muse
      if (isMuseMedia(accountId, rawPath) && muse?.downloadWorkspaceFile) {
        await muse.downloadWorkspaceFile(accountId, {
          path: rawPath,
          artifactId: part.imageId,
          name: part.name,
          mimeType: part.mimeType,
          sessionId: scope?.sessionId
        })
        return
      }
      const fetched = await fetchPlatformMediaBytes(accountId, part, scope)

      const dataBase64 = fetched?.dataBase64 || ''
      const mimeType = fetched?.mimeType || part.mimeType || 'application/octet-stream'
      const filename = sanitizeMediaFilename(
        fetched?.filename || part.name || mediaPathBasename(rawPath),
        mimeType,
        'attachment'
      )

      if (dataBase64) {
        const blob = new Blob([base64ToBytes(dataBase64)], { type: mimeType })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 2000)
      } else if (isHttpUrl) {
        window.open(rawPath, '_blank', 'noopener,noreferrer')
      } else {
        throw new Error('Download unavailable')
      }
    } catch (error) {
      setDownloadError(error instanceof Error ? error.message : String(error))
    } finally {
      inFlightDownloadsRef.current.delete(key)
      setDownloadingKey(null)
    }
  }

  const layout = mediaPreviewLayout(parts)

  return (
    <>
      <ul
        className={layout.listClassName}
        aria-label={t('Media')}
      >
      {parts.map((part) => {
        const isHttpUrl = isHttp(part.path)
        const key = mediaPartIdentity(part)
        const openPart = () => {
          if (!accountId || !onOpenDoc) return
          const title = part.name ||
            (!isHttpUrl && !isMuseArtifactRef(part.path) ? part.path.split('/').pop() : undefined) ||
            desktopCopy("对话产物", "Conversation artifact")
          onOpenDoc({
            accountId,
            title,
            path: part.path,
            artifactId: part.imageId,
            mimeType: part.mimeType,
            agentId: scope?.agentId,
            sessionId: scope?.sessionId
          })
        }
        return (
          <li
            key={key}
            className={voiceTime !== undefined && looksLikeAudio(part) ? 'max-w-full' : layout.itemClassName(part)}
          >
            {looksLikeImage(part) ? (
              <WorkspaceImage key={JSON.stringify([accountId, scope?.sessionId])} part={part} accountId={accountId} scope={scope} />
            ) : looksLikeAudio(part) ? (
              <WorkspaceAV part={part} accountId={accountId} scope={scope} kind="audio" voiceTime={voiceTime} />
            ) : looksLikeVideo(part) ? (
              <WorkspaceAV part={part} accountId={accountId} scope={scope} kind="video" />
            ) : (
              <WorkspaceFileCard
                part={part}
                accountId={accountId}
                scope={scope}
                downloading={downloadingKey === key}
                onOpen={openPart}
                onDownload={() => void handleDirectDownload(part)}
              />
            )}
          </li>
        )
      })}
      </ul>
      {downloadError && <p role="alert" className="mb-1.5 max-w-[78%] text-[12px] text-status-error-ink">{desktopNotice(downloadError)}</p>}
    </>
  )
})

export const UserAttachmentItem = memo(function UserAttachmentItem({
  file
}: {
  file: NonNullable<ChatMessage['attachments']>[number]
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [avUrl, setAvUrl] = useState<string | null>(null)
  const isImage = file.mimeType.startsWith('image/') && Boolean(file.dataBase64)
  const isVideo = file.mimeType.startsWith('video/') && Boolean(file.dataBase64)
  const isAudio = file.mimeType.startsWith('audio/') && Boolean(file.dataBase64)

  useEffect(() => {
    if ((!isVideo && !isAudio) || !file.dataBase64) {
      setAvUrl(null)
      return
    }
    const blob = new Blob([base64ToBytes(file.dataBase64)], { type: file.mimeType })
    const url = URL.createObjectURL(blob)
    setAvUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [file.dataBase64, file.mimeType, isVideo, isAudio])

  if (isImage && file.dataBase64) {
    const dataSrc = `data:${file.mimeType};base64,${file.dataBase64}`
    return (
      <>
        <li className="overflow-hidden rounded-xl border border-line bg-surface shadow-soft">
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="block cursor-zoom-in"
            title={file.name}
          >
            <img src={dataSrc} alt={file.name} className="max-h-56 max-w-64 object-contain" />
          </button>
        </li>
        {lightboxOpen && (
          <ImageLightbox
            src={dataSrc}
            alt={file.name}
            filename={file.name}
            mimeType={file.mimeType}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    )
  }

  if ((isVideo || isAudio) && avUrl) {
    return (
      <li className="overflow-hidden rounded-xl border border-line bg-surface px-2.5 py-2 shadow-soft">
        <p className="mb-1 max-w-56 truncate text-[12px] font-medium text-ink">{file.name}</p>
        {isVideo ? (
          <video controls playsInline preload="metadata" src={avUrl} className="max-h-56 w-full max-w-sm rounded-lg bg-black" />
        ) : (
          <audio controls preload="metadata" src={avUrl} className="w-64 max-w-full" />
        )}
      </li>
    )
  }

  return (
    <li className="flex items-center gap-2 rounded-xl border border-line bg-surface py-1.5 pr-3 pl-2 shadow-soft">
      <span className="grid size-7 place-items-center rounded-lg bg-accent-50 text-accent-600">
        {file.mimeType.startsWith('image/') ? (
          <ImageIcon className="size-4" aria-hidden />
        ) : file.mimeType.startsWith('video/') ? (
          <Film className="size-4" aria-hidden />
        ) : file.mimeType.startsWith('audio/') ? (
          <Music className="size-4" aria-hidden />
        ) : (
          <FileText className="size-4" aria-hidden />
        )}
      </span>
      <span className="min-w-0">
        <span className="block max-w-48 truncate text-ui font-medium">{file.name}</span>
        <span className="block text-caption text-ink-muted">{formatBytes(file.size)}</span>
      </span>
    </li>
  )
})
