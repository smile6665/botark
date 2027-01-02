import { PROJECT_RESULT_TEXT_MAX, stripProjectBrief } from '@shared/projects'

const REDACTED = '[redacted]'

/**
 * Patterns for secrets a reply might echo. Collected results are shared with
 * every session attached to the project, so anything that looks like a key or
 * a credential is replaced before it is stored.
 */
const SECRET_PATTERNS: RegExp[] = [
  // PEM blocks (private keys, certificates with keys), even when cut off.
  /-----BEGIN [A-Z0-9 ]*(PRIVATE KEY|ENCRYPTED KEY|SECRET)[A-Z ]*-----[\s\S]*?(-----END [A-Z0-9 ]*-----|$)/g,
  // Provider API keys and tokens.
  /\bsk-(ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // Bearer / Basic credentials.
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  // Hex private keys (wallets) and other long hex secrets.
  /\b(0x)?[0-9a-fA-F]{64,}\b/g,
  // Credentials in URLs: scheme://user:password@host
  /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi
]

/** `password = hunter2`, `API_KEY: abc`, `"token": "abc"` — keep the name, drop the value. */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_.-]*?(password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)(?:[_.-][A-Za-z0-9]+)*)(["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s"',;]{4,})/gi

const SEED_HINT = /\b(seed|mnemonic|recovery|secret)\s*(phrase|words)?\b|\bprivate\s*key\b/i
/** Twelve or more short lowercase words in a row: a likely BIP-39 phrase when a seed is mentioned. */
const SEED_RUN = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g

export function redactSecrets(text: string): string {
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, ...groups) => {
      // Keep the URL scheme of an embedded credential so the text still reads.
      const scheme = typeof groups[0] === 'string' && /:\/\/$/.test(groups[0]) ? groups[0] : ''
      return scheme ? `${scheme}${REDACTED}@` : (match.startsWith('0x') ? '0x' : '') + REDACTED
    })
  }
  out = out.replace(SECRET_ASSIGNMENT, (_match, name: string, _kind: string, sep: string) => `${name}${sep}${REDACTED}`)
  if (SEED_HINT.test(out)) out = out.replace(SEED_RUN, REDACTED)
  return out
}

/**
 * A short summary of a finished turn: the reply without any echoed project
 * brief, the [FINAL] marker, or code blocks, on one line, clipped near a
 * sentence end, with secrets removed.
 */
export function summarizeTurnResult(raw: string, max = PROJECT_RESULT_TEXT_MAX): string {
  let text = stripProjectBrief(raw)
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s*\[FINAL\]\s*/i, '')
  text = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。'), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  const end = sentence >= max * 0.5 ? sentence + 1 : cut.lastIndexOf(' ') >= max * 0.6 ? cut.lastIndexOf(' ') : max
  return cut.slice(0, end).trimEnd() + ' …'
}
