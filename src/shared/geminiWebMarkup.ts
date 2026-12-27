export interface GeminiWebFollowUpItem {
  label: string
  query: string
}

export interface GeminiWebFollowUpsWidget {
  kind: 'gemini_web_follow_ups'
  widgetId: string
  items: GeminiWebFollowUpItem[]
}

export interface SplitGeminiWebFollowUpsResult {
  text: string
  followUps: GeminiWebFollowUpItem[]
}

const MAX_TAIL_SCAN_CHARS = 8192
const MAX_ATTR_LEN = 2000

const KNOWN_OPEN_TAGS = ['FollowUp', 'ElicitationsGroup'] as const

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function parseFollowUpAttrs(attrText: string): GeminiWebFollowUpItem | null {
  if (!attrText || attrText.length > MAX_ATTR_LEN * 2 + 128) return null
  const seen = new Map<string, string>()
  let i = 0
  const n = attrText.length
  while (i < n) {
    while (i < n && /\s/.test(attrText[i]!)) i += 1
    if (i >= n) break
    const nameStart = i
    while (i < n && /[A-Za-z_][\w-]*/.test(attrText[i]!)) i += 1
    const name = attrText.slice(nameStart, i)
    if (!name || (name !== 'label' && name !== 'query')) return null
    if (seen.has(name)) return null
    while (i < n && /\s/.test(attrText[i]!)) i += 1
    if (attrText[i] !== '=') return null
    i += 1
    while (i < n && /\s/.test(attrText[i]!)) i += 1
    const quote = attrText[i]
    if (quote !== '"' && quote !== "'") return null
    i += 1
    const valStart = i
    while (i < n && attrText[i] !== quote) i += 1
    if (i >= n) return null
    const val = decodeHtmlAttr(attrText.slice(valStart, i)).trim()
    i += 1
    if (!val || val.length > MAX_ATTR_LEN) return null
    seen.set(name, val)
  }
  const label = seen.get('label')
  const query = seen.get('query')
  if (!label || !query || seen.size !== 2) return null
  return { label, query }
}

function parseElicitationsBlock(body: string): GeminiWebFollowUpItem[] | null {
  const items: GeminiWebFollowUpItem[] = []
  let i = 0
  const n = body.length
  while (i < n) {
    while (i < n && /\s/.test(body[i]!)) i += 1
    if (i >= n) break
    if (!body.startsWith('<Elicitation', i)) return null
    const afterName = body[i + '<Elicitation'.length]
    if (!afterName || !/\s/.test(afterName)) return null
    const closeIdx = findTagClose(body, i + '<Elicitation'.length)
    if (closeIdx < 0) return null
    const rawInside = body.slice(i + '<Elicitation'.length, closeIdx).trimEnd()
    if (!rawInside.endsWith('/')) return null
    const parsed = parseFollowUpAttrs(rawInside.slice(0, -1))
    if (!parsed) return null
    items.push(parsed)
    i = closeIdx + 1
  }
  return items.length > 0 ? items : null
}

/** Find '>' outside single/double quoted attribute values. */
function findTagClose(source: string, start: number): number {
  let quote: '"' | "'" | null = null
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

/** Compute whether an index lies inside a fenced code block (``` or ~~~) or blockquote line. */
function isProtectedAt(text: string, targetIdx: number): boolean {
  let inFence: '`' | '~' | null = null
  let fenceLen = 0
  let lineStart = 0
  let inInlineTicks = 0

  while (lineStart <= targetIdx && lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? text.length : nl
    const line = text.slice(lineStart, lineEnd)
    const trimmed = line.trimStart()

    if (inFence) {
      if (trimmed.startsWith(inFence.repeat(fenceLen))) {
        const rest = trimmed.slice(fenceLen)
        if (/^[`~]*\s*$/.test(rest)) inFence = null
      }
      if (targetIdx >= lineStart && targetIdx <= lineEnd) return true
    } else {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
      if (fenceMatch) {
        inFence = fenceMatch[1]![0] as '`' | '~'
        fenceLen = fenceMatch[1]!.length
        if (targetIdx >= lineStart && targetIdx <= lineEnd) return true
      } else if (targetIdx >= lineStart && targetIdx <= lineEnd) {
        if (/^\s*>/.test(line)) return true
        // Count unescaped backtick runs before targetIdx on this line
        let j = lineStart
        inInlineTicks = 0
        while (j < targetIdx) {
          if (text[j] === '`') {
            let run = 0
            while (j < targetIdx && text[j] === '`') {
              run += 1
              j += 1
            }
            if (inInlineTicks === 0) inInlineTicks = run
            else if (inInlineTicks === run) inInlineTicks = 0
          } else {
            j += 1
          }
        }
        return inInlineTicks > 0
      }
    }

    if (nl === -1) break
    lineStart = nl + 1
  }
  return Boolean(inFence)
}

function matchStreamingTagHoldback(tail: string): number {
  const ltIdx = tail.lastIndexOf('<')
  if (ltIdx < 0) return -1
  const frag = tail.slice(ltIdx)
  if (frag.length > MAX_TAIL_SCAN_CHARS) return -1
  // Single '<' or partial prefix of FollowUp / ElicitationsGroup
  if (frag === '<') return ltIdx
  for (const tag of KNOWN_OPEN_TAGS) {
    const openPrefix = `<${tag}`
    if (openPrefix.startsWith(frag)) return ltIdx
    if (frag.startsWith(openPrefix)) {
      const next = frag[openPrefix.length]
      if (next === undefined || /\s/.test(next) || next === '/' || next === '>') {
        if (tag === 'FollowUp') {
          if (findTagClose(frag, openPrefix.length) < 0) return ltIdx
        } else {
          // ElicitationsGroup waits for closing </ElicitationsGroup>
          if (!frag.includes('</ElicitationsGroup>')) return ltIdx
        }
      }
    }
  }
  return -1
}

function matchSingleTrailingBlock(
  text: string,
  end: number
): { start: number; items: GeminiWebFollowUpItem[] } | null {
  let cursorEnd = end
  while (cursorEnd > 0 && /\s/.test(text[cursorEnd - 1]!)) cursorEnd -= 1
  if (cursorEnd === 0 || text[cursorEnd - 1] !== '>') return null

  const scanFloor = Math.max(0, cursorEnd - MAX_TAIL_SCAN_CHARS)

  // Check </ElicitationsGroup>
  const closeGroup = '</ElicitationsGroup>'
  if (cursorEnd >= closeGroup.length && text.slice(cursorEnd - closeGroup.length, cursorEnd) === closeGroup) {
    const openIdx = text.lastIndexOf('<ElicitationsGroup', cursorEnd - closeGroup.length)
    if (openIdx >= scanFloor) {
      const openClose = findTagClose(text, openIdx + '<ElicitationsGroup'.length)
      if (openClose >= 0 && openClose < cursorEnd - closeGroup.length) {
        if (isProtectedAt(text, openIdx)) return null
        const body = text.slice(openClose + 1, cursorEnd - closeGroup.length)
        const items = parseElicitationsBlock(body)
        if (items) return { start: openIdx, items }
      }
    }
  }

  // Check self-closing <FollowUp .../>
  const openIdx = text.lastIndexOf('<FollowUp', cursorEnd)
  if (openIdx >= scanFloor) {
    const afterName = text[openIdx + '<FollowUp'.length]
    if (afterName && /\s/.test(afterName)) {
      const tagClose = findTagClose(text, openIdx + '<FollowUp'.length)
      if (tagClose === cursorEnd - 1 && !isProtectedAt(text, openIdx)) {
        const inner = text.slice(openIdx + '<FollowUp'.length, tagClose).trimEnd()
        if (inner.endsWith('/')) {
          const item = parseFollowUpAttrs(inner.slice(0, -1))
          if (item) return { start: openIdx, items: [item] }
        }
      }
    }
  }

  return null
}

/**
 * Separates trailing Gemini Web `<FollowUp label="..." query="..."/>` and
 * `<ElicitationsGroup>` tags from visible reply text without mutating code blocks,
 * inline code, blockquotes, or unrelated markup.
 */
export function splitGeminiWebFollowUps(
  raw: string,
  phase: 'streaming' | 'final'
): SplitGeminiWebFollowUpsResult {
  if (!raw) return { text: '', followUps: [] }

  const collectedReversed: GeminiWebFollowUpItem[][] = []
  let end = raw.length

  for (let pass = 0; pass < 16; pass += 1) {
    const matched = matchSingleTrailingBlock(raw, end)
    if (!matched) break
    collectedReversed.push(matched.items)
    end = matched.start
  }

  let visible = end === raw.length ? raw : raw.slice(0, end).replace(/[ \t\r\n]+$/, '')
  if (phase === 'streaming') {
    const tailFloor = Math.max(0, visible.length - MAX_TAIL_SCAN_CHARS)
    const holdbackRel = matchStreamingTagHoldback(visible.slice(tailFloor))
    if (holdbackRel >= 0) {
      const holdbackAbs = tailFloor + holdbackRel
      if (!isProtectedAt(visible, holdbackAbs)) {
        visible = visible.slice(0, holdbackAbs).replace(/[ \t\r\n]+$/, '')
      }
    }
  }

  const followUps: GeminiWebFollowUpItem[] = []
  for (let i = collectedReversed.length - 1; i >= 0; i -= 1) {
    followUps.push(...collectedReversed[i]!)
  }
  return { text: visible, followUps }
}

export function withGeminiWebFollowUpsWidget<T extends { kind: string }>(
  widgetId: string,
  existing: T[] | undefined,
  followUps: GeminiWebFollowUpItem[]
): Array<T | GeminiWebFollowUpsWidget> | undefined {
  const withoutOld = (existing ?? []).filter((w) => w.kind !== 'gemini_web_follow_ups')
  if (followUps.length === 0) return withoutOld.length > 0 ? withoutOld : undefined
  return [...withoutOld, { kind: 'gemini_web_follow_ups', widgetId, items: followUps }]
}
