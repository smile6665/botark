import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const MAIN_DIR = join(process.cwd(), 'src', 'main')

/** Repo-relative POSIX path on every OS (`relative()` yields backslashes on Windows). */
function repoPath(file: string): string {
  return relative(process.cwd(), file).split(sep).join('/')
}

/**
 * Markers that prove an IPC registration validates its sender before doing work.
 * Every entry corresponds to a helper that checks `event.sender === win.webContents`
 * and `event.senderFrame === win.webContents.mainFrame` (or, for `updateWindow.ts`,
 * the update popup's own main frame).
 */
const GUARD_MARKERS: readonly RegExp[] = [
  /\bassertPrimaryWindowSender\s*\(/,
  /\bisPrimaryWindowSender\s*\(/,
  /\bassertAttachedWindowSender\s*\(/,
  /\bisAttachedWindowSender\s*\(/,
  /\bmanagerFor\s*\(\s*event\s*\)/,
  /\bassertMainFrameSender\s*\(/,
  /\bassertPeerSyncDesktopWindow\s*\(/,
  /\bassertDesktopSender\s*\(/,
  /\bassertPrimarySender\s*\(/,
  /\bassertPrimaryWindow\s*\(/,
  /\bassertTrayDesktopSender\s*\(/,
  /\bisTrayDesktopSender\s*\(/,
  /\bisPeerInviteDeepLinkSender\s*\(/,
  /\bisPrimaryMainFrameSender\s*\(/,
  /\bisMainFrameSender\s*\(/,
  /\bassertUpdateWindowSender\s*\(/,
  /\bguard\s*\(\s*event\s*\)/,
  /\bthrow\s+new\s+Error\s*\(\s*['"`]Desktop window required['"`]\s*\)/,
  /event\.senderFrame\s*!==\s*\w+\.mainFrame/
]

/** The only module permitted to guard against a non-primary window (the update popup itself). */
const SECONDARY_WINDOW_EXCEPTION_FILES = new Set(['src/main/updateWindow.ts'])

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full))
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

const REGEX_PRECEDING_CHARS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_PRECEDING_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await'])

function isRegexStartIn(chars: readonly string[], slashIndex: number): boolean {
  let j = slashIndex - 1
  while (j >= 0 && /\s/.test(chars[j]!)) j--
  if (j < 0) return true
  const prev = chars[j]!
  if (REGEX_PRECEDING_CHARS.has(prev)) return true
  if (/[A-Za-z_$]/.test(prev)) {
    let start = j
    while (start > 0 && /[\w$]/.test(chars[start - 1]!)) start--
    return REGEX_PRECEDING_WORDS.has(chars.slice(start, j + 1).join(''))
  }
  return false
}

/**
 * Scan source once, returning `stripped` (comments blanked with spaces, newlines and offsets
 * preserved so line numbers stay exact) plus `codeMask` where `1` marks real code positions
 * (outside comments, strings, templates, and regex literals) and `0` marks non-code.
 */
function scanSource(source: string): { stripped: string; codeMask: Uint8Array } {
  const chars = source.split('')
  const codeMask = new Uint8Array(chars.length).fill(1)
  let i = 0
  const maskRange = (from: number, to: number): void => {
    for (let k = from; k < to && k < codeMask.length; k++) codeMask[k] = 0
  }
  while (i < chars.length) {
    const ch = chars[i]
    const next = chars[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      const start = i
      i++
      while (i < chars.length) {
        if (chars[i] === '\\') {
          i += 2
          continue
        }
        if (chars[i] === quote) {
          i++
          break
        }
        i++
      }
      maskRange(start, i)
      continue
    }
    if (ch === '/' && next === '/') {
      const start = i
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' '
        i++
      }
      maskRange(start, i)
      continue
    }
    if (ch === '/' && next === '*') {
      const start = i
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      while (i < chars.length) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          chars[i] = ' '
          chars[i + 1] = ' '
          i += 2
          break
        }
        if (chars[i] !== '\n') chars[i] = ' '
        i++
      }
      maskRange(start, i)
      continue
    }
    if (ch === '/' && isRegexStartIn(chars, i)) {
      const start = i
      i++
      let inClass = false
      while (i < chars.length) {
        const c = chars[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          i++
          break
        } else if (c === '\n') {
          break
        }
        i++
      }
      maskRange(start, i)
      continue
    }
    i++
  }
  return { stripped: chars.join(''), codeMask }
}

/** Return the index just past the matching `)` for the `(` at `openIndex`, skipping strings and regexes. */
function findMatchingParen(source: string, openIndex: number): number {
  const chars = source.split('')
  let depth = 0
  let i = openIndex
  while (i < source.length) {
    const ch = source[i]
    if (ch === '/' && isRegexStartIn(chars, i)) {
      i++
      let inClass = false
      while (i < source.length) {
        const c = source[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          i++
          break
        } else if (c === '\n') {
          break
        }
        i++
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  throw new Error(`Unbalanced parentheses starting at index ${openIndex}`)
}

/** Extract the body of a same-file `const <name> = (...) => { ... }` or `function <name>(...) { ... }`. */
function resolveIdentifierBody(source: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`\\b(?:(?:const|let|var)\\s+)?${escaped}\\s*(?::[^=;]+)?=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=>\\s*\\{`),
    new RegExp(`\\bfunction\\s+${escaped}\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{`)
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(source)
    if (!match) continue
    const braceStart = match.index + match[0].length - 1
    let depth = 0
    for (let i = braceStart; i < source.length; i++) {
      if (source[i] === '{') depth++
      else if (source[i] === '}') {
        depth--
        if (depth === 0) return source.slice(braceStart, i + 1)
      }
    }
  }
  return null
}

type RegistrationKind =
  | 'handle'
  | 'handleOnce'
  | 'on'
  | 'once'
  | 'addListener'
  | 'prependListener'
  | 'prependOnceListener'

interface Registration {
  file: string
  line: number
  kind: RegistrationKind
  callText: string
  guarded: boolean
}

const REGISTRATION_PATTERN = /\bipcMain\.(handle|handleOnce|on|once|addListener|prependListener|prependOnceListener)\s*\(/g

function findRegistrations(file: string, rawSource: string): Registration[] {
  const results: Registration[] = []
  const { stripped: source, codeMask } = scanSource(rawSource)
  const pattern = new RegExp(REGISTRATION_PATTERN.source, 'g')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    // Ignore matches inside comments, string/template literals, or regex literals.
    if (codeMask[match.index] !== 1) continue
    const openIndex = match.index + match[0].length - 1
    const end = findMatchingParen(source, openIndex)
    const callText = source.slice(match.index, end)
    const line = source.slice(0, match.index).split('\n').length

    let guarded = GUARD_MARKERS.some((marker) => marker.test(callText))
    if (!guarded) {
      // `ipcMain.on(CHANNEL, namedListener)` — resolve the listener definition in the same file.
      const argsText = source.slice(openIndex + 1, end - 1)
      const comma = argsText.indexOf(',')
      const secondArg = comma === -1 ? '' : argsText.slice(comma + 1).trim()
      if (/^[A-Za-z_$][\w$]*$/.test(secondArg)) {
        const body = resolveIdentifierBody(source, secondArg)
        if (body && GUARD_MARKERS.some((marker) => marker.test(body))) guarded = true
      }
    }
    results.push({ file, line, kind: match[1] as RegistrationKind, callText, guarded })
  }
  return results
}

describe('structural guard: every main-process IPC registration validates its sender', () => {
  const files = listSourceFiles(MAIN_DIR)
  const allRegistrations = files.flatMap((file) =>
    findRegistrations(repoPath(file), readFileSync(file, 'utf8'))
  )

  it('finds IPC registrations across the main process (sanity check that the scanner works)', () => {
    expect(allRegistrations.length).toBeGreaterThan(150)
    expect(new Set(allRegistrations.map((r) => r.file)).size).toBeGreaterThanOrEqual(38)
  })

  it('has zero unguarded ipcMain registrations across handle/handleOnce/on/once/addListener/prepend*', () => {
    const unguarded = allRegistrations
      .filter((r) => !r.guarded)
      .map((r) => `${r.file}:${r.line} ipcMain.${r.kind}(${r.callText.slice(0, 120).replace(/\s+/g, ' ')}...)`)
    expect(unguarded, `Unguarded IPC registrations found:\n${unguarded.join('\n')}`).toEqual([])
  })

  it('restricts secondary-window guards to the update popup module only', () => {
    const secondary = files
      .map((file) => repoPath(file))
      .filter((file) => readFileSync(join(process.cwd(), file), 'utf8').includes('assertUpdateWindowSender'))
    expect(secondary.sort()).toEqual([...SECONDARY_WINDOW_EXCEPTION_FILES].sort())
  })

  it('flags synthetic unguarded handlers (inline, _event-ignoring, and named listeners) and accepts guarded ones', () => {
    const sample = `
      ipcMain.handle('evil:inline', async () => doSecretThing())
      ipcMain.handle('evil:ignored', async (_event, key) => readSecret(key))
      const onEvil = (event: IpcMainEvent, payload: unknown) => { apply(payload) }
      ipcMain.on('evil:named', onEvil)
      ipcMain.handle('good:shared', async (event, key) => {
        assertPrimaryWindowSender(event, getWindow)
        return readSecret(key)
      })
      const onGood = (event: IpcMainEvent) => { if (!isPrimaryWindowSender(event, getWindow)) return }
      ipcMain.on('good:named', onGood)
    `
    const found = findRegistrations('sample.ts', sample)
    expect(found.map((r) => r.guarded)).toEqual([false, false, false, true, true])
  })

  it('nit 1: does not exempt handlers that only mention "Desktop window required" in comments, strings, or non-throw expressions', () => {
    const sample = [
      `ipcMain.handle('mut:line-comment', async (_e) => {`,
      `  // TODO: throw new Error('Desktop window required')`,
      `  return readSecret()`,
      `})`,
      `ipcMain.handle('mut:block-comment', async (_e) => {`,
      `  /* Desktop window required */`,
      `  return readSecret()`,
      `})`,
      `ipcMain.handle('mut:string', async (_e) => {`,
      `  const label = 'Desktop window required'`,
      `  return readSecret(label)`,
      `})`,
      `ipcMain.handle('mut:template', async (_e) => {`,
      `  return readSecret(\`Desktop window required\`)`,
      `})`,
      `ipcMain.handle('mut:return-error', async (_e) => {`,
      `  return { ok: false, message: new Error('Desktop window required').message }`,
      `})`,
      `const onMut = (_e: IpcMainEvent) => { /* Desktop window required */ apply() }`,
      `ipcMain.on('mut:named', onMut)`,
      `ipcMain.handle('real:throw', (event) => {`,
      `  if (!ok(event)) throw new Error('Desktop window required')`,
      `  return readSecret()`,
      `})`
    ].join('\n')
    const found = findRegistrations('mutation.ts', sample)
    expect(found.map((r) => [r.callText.match(/'([^']+)'/)?.[1], r.guarded])).toEqual([
      ['mut:line-comment', false],
      ['mut:block-comment', false],
      ['mut:string', false],
      ['mut:template', false],
      ['mut:return-error', false],
      ['mut:named', false],
      ['real:throw', true]
    ])
  })

  it('nit 2: scans handleOnce, once, addListener, prependListener, and prependOnceListener registrations', () => {
    const sample = [
      `ipcMain.handleOnce('once:bad', async () => doSecretThing())`,
      `ipcMain.once('evt:bad', (_e, p) => apply(p))`,
      `ipcMain.addListener('evt:add', (_e, p) => apply(p))`,
      `ipcMain.prependListener('evt:prepend', (_e, p) => apply(p))`,
      `ipcMain.prependOnceListener('evt:prepend-once', (_e, p) => apply(p))`,
      `ipcMain.handleOnce('once:good', async (event) => {`,
      `  assertPrimaryWindowSender(event, getWindow)`,
      `  return doSecretThing()`,
      `})`,
      `ipcMain.once('evt:good', (event) => { if (!isPrimaryWindowSender(event, getWindow)) return })`
    ].join('\n')
    const found = findRegistrations('apis.ts', sample)
    expect(found.map((r) => [r.kind, r.guarded])).toEqual([
      ['handleOnce', false],
      ['once', false],
      ['addListener', false],
      ['prependListener', false],
      ['prependOnceListener', false],
      ['handleOnce', true],
      ['once', true]
    ])
  })

  it('nit 3: ignores commented-out registrations while preserving line numbers and string/regex contents', () => {
    const sample = [
      `// ipcMain.handle('commented:line', async () => doSecretThing())`,
      `/*`,
      `  ipcMain.on('commented:block', (_e, p) => apply(p))`,
      `*/`,
      `const doc = "ipcMain.handle('in:string', () => {})"`,
      `const re = /^https?:\\/\\// // trailing comment with ipcMain.once('x', fn)`,
      `ipcMain.handle('real:after-comments', async (event) => {`,
      `  // assertPrimaryWindowSender(event, getWindow) -- commented out, must NOT count`,
      `  return re.test(doc)`,
      `})`
    ].join('\n')
    const found = findRegistrations('comments.ts', sample)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ kind: 'handle', line: 7, guarded: false })
  })
})
