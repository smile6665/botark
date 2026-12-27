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
    if (!name || (name !== 'label' && name !== 'query') || seen.has(name)) return null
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

/** True when targetIdx lies inside a fenced code block (``` or ~~~), blockquote line, or inline code span. */
function isProtectedAt(text: string, targetIdx: number): boolean {
  let inFence: '`' | '~' | null = null
  let fenceLen = 0
  let lineStart = 0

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
        let j = lineStart
        let inInlineTicks = 0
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

/**
 * Finds the start index of an unclosed trailing `<FollowUp` or `<ElicitationsGroup`
 * fragment (respecting quoted attributes that contain `<` or `>`).
 */
function findTrailingUnclosedTag(text: string): number {
  const floor = Math.max(0, text.length - MAX_TAIL_SCAN_CHARS)
  const tail = text.slice(floor)

  // First check unclosed <ElicitationsGroup ... (no matching </ElicitationsGroup> after it)
  const closeGroup = '</ElicitationsGroup>'
  const lastGroupOpen = tail.lastIndexOf('<ElicitationsGroup')
  if (lastGroupOpen >= 0) {
    const afterOpen = tail[lastGroupOpen + '<ElicitationsGroup'.length]
    if (afterOpen === undefined || /[\s/>]/.test(afterOpen)) {
      const closeAfter = tail.indexOf(closeGroup, lastGroupOpen)
      if (closeAfter < 0) return floor + lastGroupOpen
    }
  }

  // Scan quote-aware from the start of the tail for unclosed <FollowUp or partial known tag prefix
  let quote: '"' | "'" | null = null
  let openTagStart = -1
  let openTagName = ''
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i]!
    if (openTagStart >= 0) {
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        openTagStart = -1
        openTagName = ''
      }
      continue
    }
    if (ch === '<') {
      let matchedKnown = false
      for (const tag of KNOWN_OPEN_TAGS) {
        const prefix = `<${tag}`
        if (tail.startsWith(prefix, i)) {
          const next = tail[i + prefix.length]
          if (next === undefined || /[\s/>]/.test(next)) {
            openTagStart = i
            openTagName = tag
            i += prefix.length - 1
            matchedKnown = true
            break
          }
        }
      }
      if (!matchedKnown) {
        const rest = tail.slice(i)
        if (rest.length <= 24 && KNOWN_OPEN_TAGS.some((tag) => `<${tag}`.startsWith(rest))) {
          return floor + i
        }
      }
    }
  }

  if (openTagStart >= 0 && openTagName === 'FollowUp') {
    return floor + openTagStart
  }
  return -1
}

/**
 * Matches a single complete trailing `<FollowUp .../>` or `<ElicitationsGroup>...</ElicitationsGroup>`
 * strictly within `text.slice(0, end)`. Uses `openIdx` (exclusive upper bound) on the next pass.
 */
function matchSingleTrailingBlock(
  text: string,
  end: number
): { start: number; items: GeminiWebFollowUpItem[] } | null {
  let cursorEnd = end
  while (cursorEnd > 0 && /\s/.test(text[cursorEnd - 1]!)) cursorEnd -= 1
  if (cursorEnd === 0 || text[cursorEnd - 1] !== '>') return null

  const bounded = text.slice(0, cursorEnd)
  const scanFloor = Math.max(0, cursorEnd - MAX_TAIL_SCAN_CHARS)

  // Check </ElicitationsGroup>
  const closeGroup = '</ElicitationsGroup>'
  if (bounded.endsWith(closeGroup)) {
    const openIdx = bounded.lastIndexOf('<ElicitationsGroup', cursorEnd - closeGroup.length - 1)
    if (openIdx >= scanFloor) {
      const afterName = bounded[openIdx + '<ElicitationsGroup'.length]
      if (afterName && /[\s>]/.test(afterName)) {
        const openClose = findTagClose(bounded, openIdx + '<ElicitationsGroup'.length)
        if (openClose >= 0 && openClose < cursorEnd - closeGroup.length && !isProtectedAt(bounded, openIdx)) {
          const body = bounded.slice(openClose + 1, cursorEnd - closeGroup.length)
          const items = parseElicitationsBlock(body)
          if (items) return { start: openIdx, items }
        }
      }
    }
  }

  // Check self-closing <FollowUp .../> using exclusive search bound so adjacent tags never collide
  let searchFrom = cursorEnd - 1
  while (searchFrom >= scanFloor) {
    const openIdx = bounded.lastIndexOf('<FollowUp', searchFrom)
    if (openIdx < scanFloor) break
    const afterName = bounded[openIdx + '<FollowUp'.length]
    if (afterName && /\s/.test(afterName)) {
      const tagClose = findTagClose(bounded, openIdx + '<FollowUp'.length)
      if (tagClose === cursorEnd - 1 && !isProtectedAt(bounded, openIdx)) {
        const inner = bounded.slice(openIdx + '<FollowUp'.length, tagClose).trimEnd()
        if (inner.endsWith('/')) {
          const item = parseFollowUpAttrs(inner.slice(0, -1))
          if (item) return { start: openIdx, items: [item] }
        }
      }
    }
    searchFrom = openIdx - 1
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

  // Hold back any unclosed trailing tag FIRST so preceding completed tags stay hidden while streaming.
  let scanEnd = raw.length
  if (phase === 'streaming') {
    const holdbackIdx = findTrailingUnclosedTag(raw)
    if (holdbackIdx >= 0 && !isProtectedAt(raw, holdbackIdx)) {
      scanEnd = holdbackIdx
    }
  }

  const collectedReversed: GeminiWebFollowUpItem[][] = []
  let end = scanEnd
  for (let pass = 0; pass < 16; pass += 1) {
    const matched = matchSingleTrailingBlock(raw, end)
    if (!matched) break
    collectedReversed.push(matched.items)
    end = matched.start
  }

  const visible = end === raw.length ? raw : raw.slice(0, end).replace(/[ \t\r\n]+$/, '')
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
