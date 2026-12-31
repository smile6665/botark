import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { type ReactNode, Fragment, createElement, memo, useEffect, useMemo, useRef, useState } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { Check, Copy, Download, Image as ImageIcon, X, ZoomIn } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'

/**
 * Full-featured native Markdown renderer for Muse / Grok Bot replies & reports:
 * - Headings (# .. ######)
 * - GFM Tables (| col | col |)
 * - Blockquotes (> quote)
 * - Horizontal rules (--- / ***)
 * - Unordered, ordered, and task lists (- [x] / - [ ])
 * - Fenced code blocks with language header + one-click Copy button
 * - Inline: **bold**, *italic*, ~~strikethrough~~, `code`, [label](url), ![alt](img), bare https:// URLs
 */

function InlineMarkdownImage({ src, alt }: { src: string; alt: string }) {
  useDesktopLocale()
  const [zoomed, setZoomed] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!zoomed) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setZoomed(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomed])

  const filename =
    alt.trim() ||
    (src.startsWith('data:') ? 'image.png' : src.split(/[?#]/, 1)[0]?.split('/').pop() || 'image.png')

  const saveImage = () => {
    const a = document.createElement('a')
    a.href = src
    a.download = filename
    if (/^https?:\/\//i.test(src)) {
      a.target = '_blank'
      a.rel = 'noreferrer'
    }
    a.click()
  }

  if (failed) {
    return (
      <span className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] text-ink-secondary">
        <ImageIcon className="size-3.5 text-ink-muted" aria-hidden />
        <a href={src} target="_blank" rel="noreferrer" className="max-w-60 truncate underline">
          {alt || filename}
        </a>
      </span>
    )
  }

  return (
    <>
      <span className="group/mdimg relative my-1.5 inline-block max-w-full overflow-hidden rounded-xl border border-line bg-sunken/30 align-top">
        <button
          type="button"
          onClick={() => setZoomed(true)}
          className="block cursor-zoom-in"
          aria-label={t('Click to zoom in')}
          title={t('Click to zoom in')}
        >
          <img
            src={src}
            alt={alt}
            onError={() => setFailed(true)}
            className="max-h-72 max-w-full object-contain"
          />
        </button>
        <span className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity group-hover/mdimg:opacity-100 focus-within:opacity-100">
          <IconButton
            tone="overlay"
            label={t('Zoom In')}
            onClick={() => setZoomed(true)}
            className="pointer-events-auto"
          >
            <ZoomIn />
          </IconButton>
          <IconButton
            tone="overlay"
            label={t('Save Picture')}
            onClick={saveImage}
            className="pointer-events-auto"
          >
            <Download />
          </IconButton>
        </span>
      </span>
      {zoomed && (
        <span
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-6 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          onClick={() => setZoomed(false)}
        >
          <span
            className="mb-3 flex w-full max-w-4xl items-center justify-between gap-3 text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="truncate text-[13px] font-medium text-white/90">{filename}</span>
            <span className="flex shrink-0 items-center gap-2">
              <IconButton tone="overlay" label={t('Save Picture')} onClick={saveImage}>
                <Download />
              </IconButton>
              <IconButton tone="overlay" label={t('Close Preview')} onClick={() => setZoomed(false)}>
                <X />
              </IconButton>
            </span>
          </span>
          <img
            src={src}
            alt={alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[82vh] max-w-[90vw] rounded-xl object-contain shadow-2xl"
          />
        </span>
      )}
    </>
  )
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  useDesktopLocale()
  const [copied, setCopied] = useState(false)

  const onCopy = () => {
    void navigator.clipboard.writeText(code).then(
      () => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
      },
      () => {}
    )
  }

  return (
    <div className="cc-code-block my-2 overflow-hidden rounded-xl border border-line bg-sunken/80">
      <div className="flex items-center justify-between border-b border-line/60 px-3 py-1 text-[11px] text-ink-muted">
        <span className="font-mono lowercase">{lang || 'code'}</span>
        <IconButton
          label={copied ? t('Copied') : t('Copy')}
          onClick={onCopy}
          className="-my-1"
        >
          {copied ? <Check className="text-status-online" /> : <Copy />}
        </IconButton>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12.5px] leading-[1.55] text-ink">
        <code>{code}</code>
      </pre>
    </div>
  )
}

type InlineLink = { end: number; bracket: number; closeLabel: number; image: boolean }

/** Scan at a candidate opener. Null means the rest of the text has no links. */
export function createInlineLinkScanner(text: string) {
  let closeLabel = -1
  let closeUrl = -1
  let nextBracket = text.indexOf('[')
  let exhausted = false

  return (from: number): InlineLink | null | undefined => {
    if (exhausted) return null
    if (nextBracket !== -1 && nextBracket < from) nextBracket = text.indexOf('[', from)
    const bracket = nextBracket
    if (bracket === -1) return null
    const image = bracket === from + 1 && text[from] === '!'
    if (bracket !== from && !image) return
    if (closeLabel < bracket) closeLabel = text.indexOf(']', bracket + 1)
    if (closeLabel === -1) {
      exhausted = true
      return null
    }
    const urlStart = closeLabel + 2
    if (text[closeLabel + 1] === '(' && (image || closeLabel > bracket + 1)) {
      if (closeUrl < urlStart) closeUrl = text.indexOf(')', urlStart)
      if (closeUrl === -1) {
        exhausted = true
        return null
      }
      if (closeUrl > urlStart) return { end: closeUrl + 1, bracket, closeLabel, image }
    }
    nextBracket = text.indexOf('[', closeLabel + 1)
  }
}

interface HandlerUsage {
  used: boolean
}

const MATH_HTML_CACHE_LIMIT = 512
const mathHtmlCache = new Map<string, string>()

/** Render LaTeX with KaTeX (`throwOnError: false`); returns null so callers can fall back to source text. */
export function renderKatexHtml(tex: string, displayMode: boolean): string | null {
  const key = `${displayMode ? 'B' : 'I'}:${tex}`
  const cached = mathHtmlCache.get(key)
  if (cached !== undefined) {
    mathHtmlCache.delete(key)
    mathHtmlCache.set(key, cached)
    return cached
  }
  let html: string | null = null
  try {
    html = katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      output: 'html',
      maxExpand: 1000
    })
  } catch {
    html = null
  }
  if (html !== null) {
    mathHtmlCache.set(key, html)
    if (mathHtmlCache.size > MATH_HTML_CACHE_LIMIT) {
      mathHtmlCache.delete(mathHtmlCache.keys().next().value!)
    }
  }
  return html
}

function isEscapedAt(text: string, index: number, floor: number): boolean {
  let slashes = 0
  for (let k = index - 1; k >= floor && text[k] === '\\'; k--) slashes++
  return slashes % 2 === 1
}

function findDoubleDollarClose(text: string, from: number): number {
  let cursor = from
  while (cursor < text.length) {
    const found = text.indexOf('$$', cursor)
    if (found === -1) return -1
    if (!isEscapedAt(text, found, from)) return found
    cursor = found + 2
  }
  return -1
}

function findInlineMathClose(text: string, from: number, singleDollar: boolean): number {
  if (!singleDollar) return findDoubleDollarClose(text, from)
  let cursor = from
  while (cursor < text.length) {
    const found = text.indexOf('$', cursor)
    if (found === -1) return -1
    if (isEscapedAt(text, found, from)) {
      cursor = found + 1
      continue
    }
    // A single-$ span cannot contain bare interior dollars or close after whitespace / before a digit (currency guard).
    if (found === from || /\s/.test(text[found - 1]!) || /[0-9]/.test(text[found + 1] ?? '')) return -1
    if (text.slice(from, found).includes('\n\n')) return -1
    return found
  }
  return -1
}

function findBracketMathClose(text: string, from: number, closer: '\\)' | '\\]'): number {
  let cursor = from
  while (cursor < text.length) {
    const found = text.indexOf(closer, cursor)
    if (found === -1) return -1
    if (!isEscapedAt(text, found, from)) return found
    cursor = found + closer.length
  }
  return -1
}

function renderMathNode(tex: string, rawSource: string, displayMode: boolean, key: string, inlineContext: boolean): ReactNode {
  const html = renderKatexHtml(tex, displayMode)
  if (html === null) return rawSource
  if (!displayMode) {
    return (
      <span
        key={key}
        className="inline-block max-w-full align-middle text-ink"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }
  if (inlineContext) {
    return (
      <span
        key={key}
        className="my-2 block overflow-x-auto py-1 text-ink"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }
  return (
    <div
      key={key}
      className="my-2.5 overflow-x-auto py-1 text-ink"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

/** Detect display-math delimiters (`$$` / `\[`) left open at the end of a line outside inline code. */
function unclosedDisplayMathOnLine(line: string): '$$' | '\\]' | null {
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\' && line[i + 1] === '$') {
      i += 2
      continue
    }
    if (ch === '`') {
      const close = line.indexOf('`', i + 1)
      if (close === -1) return null
      i = close + 1
      continue
    }
    if (ch === '\\' && line[i + 1] === '[') {
      const close = findBracketMathClose(line, i + 2, '\\]')
      if (close === -1) return '\\]'
      i = close + 2
      continue
    }
    if (ch === '$' && line[i + 1] === '$' && !isEscapedAt(line, i, 0)) {
      const close = findInlineMathClose(line, i + 2, false)
      if (close === -1) return '$$'
      i = close + 2
      continue
    }
    if (ch === '$' && line[i + 1] && !/\s/.test(line[i + 1]!) && !isEscapedAt(line, i, 0)) {
      const close = findInlineMathClose(line, i + 1, true)
      if (close !== -1) {
        i = close + 1
        continue
      }
    }
    i += 1
  }
  return null
}

function renderInline(
  text: string,
  keyPrefix: string,
  onFileLinkClick?: (path: string, label: string) => void,
  suppressWorkspaceImages?: boolean,
  onLinkClick?: (href: string, label: string) => boolean,
  handlers?: HandlerUsage,
  inLinkLabel = false
): ReactNode[] {
  const nodes: ReactNode[] = []
  const scanLink = createInlineLinkScanner(text)
  const bareUrl = /https?:\/\/[^\s<>)]+/y
  const candidates = /[*!\[`~h$\\]/g
  const afterUnmatchedBrackets = /[*`~h$\\]/g
  let nextStar = -1
  let nextTilde = -1
  let nextBacktick = -1
  let nextNewline = -1
  let last = 0
  let i = 0

  let match: RegExpExecArray | null
  let tokenStart = candidates
  while ((match = tokenStart.exec(text))) {
    const start = match.index
    let end = start
    let link: InlineLink | undefined
    let math: { tex: string; displayMode: boolean } | undefined
    switch (match[0]) {
      case '$': {
        const double = text[start + 1] === '$'
        const content = start + (double ? 2 : 1)
        if (!double && (!text[content] || /\s/.test(text[content]!))) continue
        const close = findInlineMathClose(text, content, !double)
        if (close > content) {
          end = close + (double ? 2 : 1)
          math = { tex: text.slice(content, close), displayMode: double }
        }
        break
      }
      case '\\': {
        const next = text[start + 1]
        if (next === '$') {
          end = start + 2
          break
        }
        if (next === '(' || next === '[') {
          const closer = next === '(' ? '\\)' : '\\]'
          const close = findBracketMathClose(text, start + 2, closer)
          if (close > start + 2 && text.slice(start + 2, close).trim()) {
            end = close + 2
            math = { tex: text.slice(start + 2, close), displayMode: next === '[' }
          }
        }
        break
      }
      case '[':
      case '!': {
        if (inLinkLabel || (match[0] === '!' && text[start + 1] !== '[')) continue
        const candidate = scanLink(start)
        link = candidate ?? undefined
        if (link) end = link.end
        if (candidate === null) {
          tokenStart = afterUnmatchedBrackets
          tokenStart.lastIndex = start + 1
        }
        break
      }
      case '*': {
        const bold = text[start + 1] === '*'
        const content = start + (bold ? 2 : 1)
        if (nextStar < content) nextStar = text.indexOf('*', content)
        if (nextStar <= content) continue
        if (bold) {
          if (text[nextStar + 1] === '*') end = nextStar + 2
        } else {
          if (nextNewline < content) {
            const index = text.indexOf('\n', content)
            nextNewline = index === -1 ? text.length : index
          }
          if (nextStar < nextNewline) end = nextStar + 1
        }
        break
      }
      case '~': {
        if (text[start + 1] !== '~') continue
        const content = start + 2
        if (nextTilde < content) nextTilde = text.indexOf('~', content)
        if (nextTilde > content && text[nextTilde + 1] === '~') end = nextTilde + 2
        break
      }
      case '`':
        if (nextBacktick < start + 1) nextBacktick = text.indexOf('`', start + 1)
        if (nextBacktick > start + 1) end = nextBacktick + 1
        break
      case 'h':
        if (!inLinkLabel) {
          bareUrl.lastIndex = start
          if (bareUrl.test(text)) end = bareUrl.lastIndex
        }
        break
    }
    if (end === start) continue
    const token = link ? '' : text.slice(start, end)
    const label = link ? text.slice(link.bracket + 1, link.closeLabel) : ''
    const href = link ? text.slice(link.closeLabel + 2, link.end - 1).trim() : ''
    if (start > last) {
      nodes.push(text.slice(last, start))
    }
    if (math) {
      nodes.push(renderMathNode(math.tex, text.slice(start, end), math.displayMode, `${keyPrefix}-math-${i}`, true))
    } else if (token === '\\$') {
      nodes.push('$')
    } else if (link?.image) {
      const alt = label
      const url = href
      if (/^data:video\//i.test(url) || (/^https?:\/\//i.test(url) && /\.(mp4|m4v|webm|mov|mkv)(?:[?#].*)?$/i.test(url))) {
        nodes.push(
          <video
            key={`${keyPrefix}-vid-${i}`}
            controls
            playsInline
            preload="metadata"
            src={url}
            className="my-1.5 max-h-72 w-full max-w-md rounded-lg border border-line bg-black"
          />
        )
      } else if (/^data:audio\//i.test(url) || (/^https?:\/\//i.test(url) && /\.(mp3|m4a|aac|wav|ogg|oga|flac)(?:[?#].*)?$/i.test(url))) {
        nodes.push(
          <audio
            key={`${keyPrefix}-aud-${i}`}
            controls
            preload="metadata"
            src={url}
            className="my-1.5 w-full max-w-md"
          />
        )
      } else if (/^https?:\/\/|^data:image\//i.test(url)) {
        nodes.push(<InlineMarkdownImage key={`${keyPrefix}-img-${i}`} src={url} alt={alt} />)
      } else if (/^\/?(?:fs\/raw\/)?workspace\//i.test(url) || /\.(png|jpe?g|gif|webp|svg)(?:[?#].*)?$/i.test(url)) {
        if (!suppressWorkspaceImages) {
          const cleanPath = url.replace(/^\/?fs\/raw\//i, '').replace(/^\/+/, '')
          const label = alt || cleanPath.split('/').pop() || cleanPath
          if (handlers) handlers.used = true
          if (onFileLinkClick) {
            nodes.push(
              <button
                key={`${keyPrefix}-wimg-${i}`}
                type="button"
                onClick={() => onFileLinkClick(cleanPath, label)}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-accent-50/80 px-2 py-0.5 font-mono text-[12px] font-medium text-accent-600 transition-colors hover:bg-accent-100"
              >
                🖼️ {label}
              </button>
            )
          } else {
            nodes.push(label)
          }
        }
      } else {
        nodes.push(text.slice(start, end))
      }
    } else if (link) {
      const renderLabel = (suffix: string) =>
        renderInline(label, `${keyPrefix}-${suffix}-${i}`, undefined, suppressWorkspaceImages, undefined, undefined, true)
      if (/^https?:\/\//i.test(href)) {
        if (handlers) handlers.used = true
        nodes.push(
          <a
            key={`${keyPrefix}-a-${i}`}
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (onLinkClick?.(href, label)) {
                e.preventDefault()
              }
            }}
            className="font-medium text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600"
          >
            {renderLabel('a')}
          </a>
        )
      } else if (
        href.startsWith('workspace/') ||
        /^(sediment|dotfile|dotatt|harkatt|harkfile|grokatt|grokstore|grokdoc):\/\//i.test(href) ||
        /\.(md|markdown|txt|json|csv|html|htm|pdf|png|jpe?g|gif|webp|svg|py|ts|tsx|js|sh|sql|yaml|yml)$/i.test(href)
      ) {
        if (handlers) handlers.used = true
        if (onFileLinkClick) {
          nodes.push(
            <button
              key={`${keyPrefix}-f-${i}`}
              type="button"
              onClick={() => onFileLinkClick(href.replace(/^\/+/, ''), label)}
              className="inline-flex items-center gap-1 rounded-md border border-line bg-accent-50/80 px-2 py-0.5 font-mono text-[12px] font-medium text-accent-600 transition-colors hover:bg-accent-100"
            >
              📄 {renderLabel('f')}
            </button>
          )
        } else if (onLinkClick) {
          nodes.push(
            <button
              key={`${keyPrefix}-act-${i}`}
              type="button"
              onClick={() => onLinkClick(href, label)}
              className="font-medium text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600"
            >
              {renderLabel('act')}
            </button>
          )
        } else {
          nodes.push(renderLabel('l'))
        }
      } else if (href.startsWith('#hark:') || href.startsWith('hark:')) {
        nodes.push(
          <span
            key={`${keyPrefix}-hk-${i}`}
            className="inline-flex items-center gap-1 rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[12px] font-medium text-accent-600"
          >
            ⚡ {renderLabel('hk')}
          </span>
        )
      } else if (href) {
        if (handlers) handlers.used = true
        if (onLinkClick) {
          nodes.push(
            <button
              key={`${keyPrefix}-act-${i}`}
              type="button"
              onClick={() => onLinkClick(href, label)}
              className="font-medium text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600"
            >
              {renderLabel('act')}
            </button>
          )
        } else {
          nodes.push(renderLabel('l'))
        }
      } else {
        nodes.push(renderLabel('l'))
      }
    } else if (token.startsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${i}`} className="font-semibold text-ink">
          {renderInline(token.slice(2, -2), `${keyPrefix}-b-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, handlers, inLinkLabel)}
        </strong>
      )
    } else if (token.startsWith('~~')) {
      nodes.push(
        <del key={`${keyPrefix}-s-${i}`} className="text-ink-muted line-through">
          {renderInline(token.slice(2, -2), `${keyPrefix}-s-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, handlers, inLinkLabel)}
        </del>
      )
    } else if (token.startsWith('`')) {
      const inner = token.slice(1, -1)
      if (!inLinkLabel && (inner.startsWith('workspace/') || /^[\w./-]+\.(md|markdown|html|json|csv|txt|py|ts|tsx|js)$/i.test(inner))) {
        if (handlers) handlers.used = true
        if (onFileLinkClick) {
          nodes.push(
            <button
              key={`${keyPrefix}-fc-${i}`}
              type="button"
              onClick={() => onFileLinkClick(inner.replace(/^\/+/, ''), inner)}
              title={desktopCopy("点击原生打开预览", "Click to open a raw preview")}
              className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[0.9em] text-accent-600 underline decoration-dotted underline-offset-2 hover:bg-hover"
            >
              {inner}
            </button>
          )
        } else {
          nodes.push(
            <code key={`${keyPrefix}-c-${i}`} className="rounded bg-sunken px-1 py-0.5 font-mono text-[0.9em]">
              {inner}
            </code>
          )
        }
      } else {
        nodes.push(
          <code key={`${keyPrefix}-c-${i}`} className="rounded bg-sunken px-1 py-0.5 font-mono text-[0.9em]">
            {inner}
          </code>
        )
      }
    } else if (token.startsWith('*')) {
      nodes.push(
        <em key={`${keyPrefix}-i-${i}`} className="italic">
          {renderInline(token.slice(1, -1), `${keyPrefix}-i-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, handlers, inLinkLabel)}
        </em>
      )
    } else if (/^https?:\/\//i.test(token)) {
      if (handlers) handlers.used = true
      nodes.push(
        <a
          key={`${keyPrefix}-u-${i}`}
          href={token}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => {
            if (onLinkClick?.(token, token)) {
              e.preventDefault()
            }
          }}
          className="break-all text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600"
        >
          {token}
        </a>
      )
    } else {
      nodes.push(token)
    }
    last = end
    tokenStart.lastIndex = end
    i += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function isTableRow(line: string): boolean {
  const t = line.trim()
  return t.startsWith('|') && t.endsWith('|') && t.length > 2
}

function isTableDivider(line: string): boolean {
  const t = line.trim()
  return /^\|[\s:|-]+\|$/.test(t) && t.includes('-')
}

function splitTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

function renderBlocks(
  text: string,
  onFileLinkClick?: (path: string, label: string) => void,
  suppressWorkspaceImages?: boolean,
  onLinkClick?: (href: string, label: string) => boolean,
  handlers?: HandlerUsage
): ReactNode[] {
  const inline = (s: string, key: string) =>
    renderInline(s, key, onFileLinkClick, suppressWorkspaceImages, onLinkClick, handlers)
  const cleaned = removeHatchWidgets(text).replace(/\r\n/g, '\n')
  const lines = cleaned.split('\n')
  const blocks: ReactNode[] = []
  let i = 0
  let block = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // Fenced code block
    if (line.trimStart().startsWith('```')) {
      const lang = line.trimStart().slice(3).trim()
      const code: string[] = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').trimStart().startsWith('```')) {
        code.push(lines[i] ?? '')
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push(<CodeBlock key={`code-${block++}`} lang={lang} code={code.join('\n')} />)
      continue
    }

    // Standalone display math block ($$...$$ or \[...\], single- or multi-line)
    const trimmedMathLine = line.trim()
    if (trimmedMathLine.startsWith('$$') || trimmedMathLine.startsWith('\\[')) {
      const opener = trimmedMathLine.startsWith('$$') ? '$$' : '\\['
      const closer = opener === '$$' ? '$$' : '\\]'
      const openIdx = line.indexOf(opener)
      const sameLineClose = opener === '$$'
        ? findDoubleDollarClose(trimmedMathLine, 2)
        : findBracketMathClose(trimmedMathLine, 2, '\\]')
      if (sameLineClose > 2 && !trimmedMathLine.slice(sameLineClose + closer.length).trim()) {
        const tex = trimmedMathLine.slice(2, sameLineClose).trim()
        if (tex) {
          blocks.push(renderMathNode(tex, trimmedMathLine, true, `math-${block++}`, false))
          i += 1
          continue
        }
      } else if (sameLineClose === -1) {
        const rawLines = [line]
        const texLines = [line.slice(openIdx + opener.length)]
        let closed = false
        let remainder = ''
        i += 1
        while (i < lines.length) {
          const cur = lines[i] ?? ''
          rawLines.push(cur)
          const closeIdx = closer === '$$' ? findDoubleDollarClose(cur, 0) : findBracketMathClose(cur, 0, '\\]')
          if (closeIdx >= 0) {
            texLines.push(cur.slice(0, closeIdx))
            remainder = cur.slice(closeIdx + closer.length).trim()
            closed = true
            i += 1
            break
          }
          texLines.push(cur)
          i += 1
        }
        const tex = texLines.join('\n').trim()
        if (closed && tex) {
          blocks.push(renderMathNode(tex, rawLines.join('\n'), true, `math-${block++}`, false))
          if (remainder) {
            blocks.push(...renderBlocks(remainder, onFileLinkClick, suppressWorkspaceImages, onLinkClick, handlers))
          }
        } else {
          blocks.push(
            <p key={`p-${block++}`} className="my-1 whitespace-pre-wrap leading-[1.6] first:mt-0 last:mb-0">
              {rawLines.join('\n')}
            </p>
          )
        }
        continue
      }
    }

    // Horizontal rule
    if (/^\s*(?:---|___|\*\*\*)\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${block++}`} className="my-2.5 border-t border-line" />)
      i += 1
      continue
    }

    // Heading (# .. ######)
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1]!.length
      const cls =
        level === 1
          ? 'mt-3 mb-1.5 text-[16px] leading-6 font-semibold text-ink'
          : level === 2
            ? 'mt-2.5 mb-1 text-[15px] leading-5 font-semibold text-ink'
            : level === 3
              ? 'mt-2 mb-1 text-[14px] leading-5 font-semibold text-ink'
              : 'mt-1.5 mb-0.5 text-[13.5px] font-semibold text-ink'
      blocks.push(
        <div key={`h-${block++}`} className={cls}>
          {inline(heading[2]!, `h${block}`)}
        </div>
      )
      i += 1
      continue
    }

    // GFM Table
    if (isTableRow(line) && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? '')) {
      const headers = splitTableCells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        rows.push(splitTableCells(lines[i] ?? ''))
        i += 1
      }
      blocks.push(
        <div key={`tbl-${block++}`} className="my-2 overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-line bg-sunken/60">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-3 py-1.5 font-semibold text-ink">
                    {inline(h, `th-${block}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r, ri) => (
                <tr key={ri} className="hover:bg-hover/40">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-3 py-1.5 text-ink-secondary">
                      {inline(r[ci] ?? '', `td-${block}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        qLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
        i += 1
      }
      blocks.push(
        <blockquote
          key={`q-${block++}`}
          className="my-1.5 border-l-[3px] border-line-strong pl-3 text-ink-secondary italic"
        >
          {inline(qLines.join('\n'), `q${block}`)}
        </blockquote>
      )
      continue
    }

    // Unordered / Task list run
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: ReactNode[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i] ?? '')) {
        const rawItem = (lines[i] ?? '').replace(/^\s*[-*•]\s+/, '')
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(rawItem)
        if (taskMatch) {
          const checked = taskMatch[1]!.toLowerCase() === 'x'
          items.push(
            <li key={`li-${block}-${items.length}`} className="flex items-start gap-2 leading-[1.55] list-none -ml-4">
              <input
                type="checkbox"
                checked={checked}
                readOnly
                className="mt-1 size-3.5 shrink-0 rounded border-line accent-accent-600"
              />
              <span className={cn(checked && 'text-ink-muted line-through')}>
                {inline(taskMatch[2]!, `li${block}-${items.length}`)}
              </span>
            </li>
          )
        } else {
          items.push(
            <li key={`li-${block}-${items.length}`} className="leading-[1.55]">
              {inline(rawItem, `li${block}-${items.length}`)}
            </li>
          )
        }
        i += 1
      }
      blocks.push(
        <ul key={`ul-${block++}`} className="my-1.5 list-disc space-y-1 pl-5">
          {items}
        </ul>
      )
      continue
    }

    // Ordered list run
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ReactNode[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const itemText = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '')
        items.push(
          <li key={`oli-${block}-${items.length}`} className="leading-[1.55]">
            {inline(itemText, `oli${block}-${items.length}`)}
          </li>
        )
        i += 1
      }
      blocks.push(
        <ol key={`ol-${block++}`} className="my-1.5 list-decimal space-y-1 pl-5">
          {items}
        </ol>
      )
      continue
    }

    // Blank line
    if (!line.trim()) {
      i += 1
      continue
    }

    // Paragraph: merge consecutive plain lines
    const para: string[] = [line]
    i += 1
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^(#{1,6})\s+/.test(lines[i] ?? '') &&
      !/^\s*[-*•]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? '') &&
      !/^\s*>\s?/.test(lines[i] ?? '') &&
      !/^\s*(?:---|___|\*\*\*)\s*$/.test(lines[i] ?? '') &&
      !isTableRow(lines[i] ?? '') &&
      !(lines[i] ?? '').trimStart().startsWith('```')
    ) {
      para.push(lines[i] ?? '')
      i += 1
    }
    blocks.push(
      <p key={`p-${block++}`} className="my-1 whitespace-pre-wrap leading-[1.6] first:mt-0 last:mb-0">
        {inline(para.join('\n'), `p${block}`)}
      </p>
    )
  }

  return blocks
}

function removeHatchWidgets(text: string): string {
  const prefix = '[[hatch_widget:'
  const pieces: string[] = []
  let consumed = 0
  let from = 0
  let close = -1
  for (let start = text.indexOf(prefix); start !== -1; start = text.indexOf(prefix, from)) {
    const content = start + prefix.length
    if (close < content) close = text.indexOf(']', content)
    if (close === -1) break
    if (close > content && text[close + 1] === ']') {
      pieces.push(text.slice(consumed, start))
      consumed = close + 2
      from = consumed
    } else {
      from = close + 1
    }
  }
  if (consumed === 0) return text
  pieces.push(text.slice(consumed))
  return pieces.join('')
}

interface MarkdownBlockOptions {
  locale: string
  onFileLinkClick?: (path: string, label: string) => void
  suppressWorkspaceImages?: boolean
  onLinkClick?: (href: string, label: string) => boolean
}

const BLOCK_CACHE_GENERATION_LIMIT = 2048
const BLOCK_CACHE_FLAG_BUCKETS = 32
interface BlockCacheBucket {
  current: Map<string, ReactNode[]>
  previous: Map<string, ReactNode[]>
}
const blockCacheByFlags = new Map<string, BlockCacheBucket>()
const handlerIds = new WeakMap<Function, number>()
let nextHandlerId = 1

function handlerId(fn?: Function): number {
  if (!fn) return 0
  let id = handlerIds.get(fn)
  if (!id) {
    id = nextHandlerId++
    handlerIds.set(fn, id)
  }
  return id
}

function touchBlockBucket(flags: string, bucket: BlockCacheBucket): void {
  blockCacheByFlags.delete(flags)
  blockCacheByFlags.set(flags, bucket)
}

function lookupBlock(flags: string, slice: string): ReactNode[] | undefined {
  const bucket = blockCacheByFlags.get(flags)
  if (!bucket) return undefined
  const hit = bucket.current.get(slice) ?? bucket.previous.get(slice)
  if (!hit) return undefined
  touchBlockBucket(flags, bucket)
  if (!bucket.current.has(slice)) bucket.current.set(slice, hit)
  return hit
}

function storeBlock(flags: string, slice: string, nodes: ReactNode[]): void {
  let bucket = blockCacheByFlags.get(flags)
  if (!bucket) {
    bucket = { current: new Map(), previous: new Map() }
    blockCacheByFlags.set(flags, bucket)
    if (blockCacheByFlags.size > BLOCK_CACHE_FLAG_BUCKETS) {
      blockCacheByFlags.delete(blockCacheByFlags.keys().next().value!)
    }
  } else {
    touchBlockBucket(flags, bucket)
  }
  if (bucket.current.size >= BLOCK_CACHE_GENERATION_LIMIT) {
    bucket.previous = bucket.current
    bucket.current = new Map()
  }
  bucket.current.set(slice, nodes)
}

const CompletedMarkdownBlocks = memo(function CompletedMarkdownBlocks({ children }: { children?: ReactNode }) {
  return createElement(Fragment, null, children)
})

interface MarkdownStreamCursor {
  flags: string
  text: string
  completedPrefix: string
  scanOffset: number
  elements: ReactNode[]
  completedElement?: ReactNode
}

const STREAM_CURSOR_LIMIT = 8
const streamCursors: MarkdownStreamCursor[] = []

function takeStreamCursor(text: string, flags: string): MarkdownStreamCursor | undefined {
  for (let i = streamCursors.length - 1; i >= 0; i--) {
    const cursor = streamCursors[i]!
    if (cursor.flags === flags && cursor.scanOffset <= text.length && text.startsWith(cursor.completedPrefix)) {
      streamCursors.splice(i, 1)
      streamCursors.push(cursor)
      return cursor
    }
  }
  return undefined
}

function saveStreamCursor(cursor: MarkdownStreamCursor): void {
  const existing = streamCursors.indexOf(cursor)
  if (existing >= 0) streamCursors.splice(existing, 1)
  streamCursors.push(cursor)
  if (streamCursors.length > STREAM_CURSOR_LIMIT) streamCursors.shift()
}

/**
 * Blocks separated by a blank line outside a fenced code block never change
 * when more text is appended. Streaming appends resume scanning from the last
 * completed block boundary instead of re-splitting the whole transcript.
 */
export function renderMarkdownBlocks(text: string, options: MarkdownBlockOptions): ReactNode[] {
  const suppress = options.suppressWorkspaceImages ? 1 : 0
  const neutralFlags = `${options.locale}|neutral|${suppress}`
  const flags = `${options.locale}|${handlerId(options.onFileLinkClick)}|${suppress}|${handlerId(options.onLinkClick)}`
  const hasCr = text.includes('\r')
  const hasHatch = text.includes('[[hatch_widget:')
  const raw = hasHatch ? removeHatchWidgets(text) : text
  const cleaned = hasCr ? raw.replace(/\r\n/g, '\n') : raw
  const cursor = !hasCr && !hasHatch ? takeStreamCursor(cleaned, flags) : undefined
  const baseOffset = cursor?.scanOffset ?? 0
  const prevElements = cursor?.elements ?? []
  const tail = baseOffset > 0 ? cleaned.slice(baseOffset) : cleaned
  const lines = tail.split('\n')
  let blockStart = 0
  let lineOffset = 0
  let lastCompletedEnd = 0
  let hasContent = false
  let inFence = false
  let mathCloser: '$$' | '\\]' | null = null
  let elements = prevElements

  const parse = (slice: string, handlers?: HandlerUsage) =>
    renderBlocks(slice, options.onFileLinkClick, options.suppressWorkspaceImages, options.onLinkClick, handlers)

  const blockNodes = (slice: string): ReactNode[] => {
    let nodes = lookupBlock(flags, slice)
    if (!nodes && flags !== neutralFlags) nodes = lookupBlock(neutralFlags, slice)
    if (nodes) return nodes
    const handlers: HandlerUsage = { used: false }
    nodes = parse(slice, handlers)
    storeBlock(handlers.used ? flags : neutralFlags, slice, nodes)
    return nodes
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const nextOffset = lineOffset + line.length + 1
    if (mathCloser) {
      const closeIdx = mathCloser === '$$' ? findDoubleDollarClose(line, 0) : findBracketMathClose(line, 0, '\\]')
      if (closeIdx >= 0) mathCloser = null
    } else if (line.trimStart().startsWith('```')) {
      inFence = !inFence
    } else if (!inFence) {
      mathCloser = unclosedDisplayMathOnLine(line)
    }
    if (!inFence && !mathCloser && !line.trim()) {
      if (hasContent) {
        const slice = tail.slice(blockStart, lineOffset)
        const nodes = blockNodes(slice)
        if (elements === prevElements) elements = prevElements.slice()
        elements.push(createElement(CompletedMarkdownBlocks, { key: elements.length, children: nodes }))
        blockStart = nextOffset
        lastCompletedEnd = nextOffset
        hasContent = false
      }
    } else if (line.trim()) {
      hasContent = true
    }
    lineOffset = nextOffset
  }

  let completedElement = cursor?.completedElement
  if (elements.length > 0 && (elements !== prevElements || !completedElement)) {
    completedElement = createElement(CompletedMarkdownBlocks, { key: 'done', children: elements })
  }

  if (!hasCr && !hasHatch) {
    const nextOffset = baseOffset + lastCompletedEnd
    const nextCursor: MarkdownStreamCursor = cursor ?? { flags, text: cleaned, completedPrefix: '', scanOffset: 0, elements: [] }
    nextCursor.text = cleaned
    nextCursor.elements = elements
    nextCursor.completedElement = completedElement
    if (nextOffset > nextCursor.scanOffset) {
      nextCursor.scanOffset = nextOffset
      nextCursor.completedPrefix = cleaned.slice(0, nextOffset)
    }
    saveStreamCursor(nextCursor)
  }

  const hasTrailing = blockStart < tail.length || elements.length === 0 || lastCompletedEnd < tail.length
  if (!hasTrailing) {
    return [completedElement!]
  }
  const trailing = createElement(CompletedMarkdownBlocks, { key: 'tail', children: parse(tail.slice(blockStart)) })
  return completedElement ? [completedElement, trailing] : [trailing]
}

export const MarkdownText = memo(function MarkdownText({
  text,
  className,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick
}: {
  text: string
  className?: string
  onFileLinkClick?: (path: string, label: string) => void
  suppressWorkspaceImages?: boolean
  onLinkClick?: (href: string, label: string) => boolean
}) {
  const locale = usePrefsStore((s) => s.locale)
  const handlersRef = useRef({ onFileLinkClick, onLinkClick })
  handlersRef.current = { onFileLinkClick, onLinkClick }
  const [dispatchers] = useState(() => ({
    fileLink: (path: string, label: string) => handlersRef.current.onFileLinkClick?.(path, label),
    link: (href: string, label: string) => handlersRef.current.onLinkClick?.(href, label) ?? false
  }))
  const hasFileLink = Boolean(onFileLinkClick)
  const hasLink = Boolean(onLinkClick)
  const plain = !/[*_`#\-|>~[\]$\\]|\n\d+\.|https?:\/\//.test(text) && !text.includes('```')
  const nodes = useMemo(
    () => plain ? null : renderMarkdownBlocks(text, {
      locale,
      onFileLinkClick: hasFileLink ? dispatchers.fileLink : undefined,
      suppressWorkspaceImages,
      onLinkClick: hasLink ? dispatchers.link : undefined
    }),
    [plain, text, locale, hasFileLink, hasLink, suppressWorkspaceImages, dispatchers]
  )
  if (plain) {
    return <span className={cn('whitespace-pre-wrap break-words', className)}>{text}</span>
  }
  return (
    <div className={cn('break-words [&_p+p]:mt-2', className)}>
      {nodes}
    </div>
  )
})
