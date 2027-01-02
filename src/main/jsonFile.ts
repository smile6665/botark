import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function isTransientRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

/**
 * Write JSON via a temp file + rename so a crash mid-write cannot leave a
 * truncated file behind (which used to read back as `{}` and then be
 * overwritten, losing every entry). Returns the exact text written so callers
 * tracking a file snapshot do not have to serialize the payload twice.
 */
export function writeJsonAtomic(path: string, data: unknown, mode = 0o600): string {
  return writeTextAtomic(path, JSON.stringify(data, null, 2), mode)
}

/** Atomic mode-0600 write for callers that already hold the exact serialized JSON text. */
export function writeTextAtomic(path: string, payload: string, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode, flag: 'wx' })
    // Windows honors only the read-only bit, which writeFileSync already set from mode.
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmp, mode)
      } catch {
        /* unsupported fs */
      }
    }
    try {
      renameSync(tmp, path)
    } catch (error) {
      if (!isTransientRenameError(error)) throw error
      renameSync(tmp, path)
    }
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
  return payload
}

/** Retry transient file locks without blocking the main thread. */
export async function writeJsonAtomicAsync(path: string, data: unknown, mode = 0o600): Promise<void> {
  await writeTextAtomicAsync(path, JSON.stringify(data, null, 2), mode)
}

/**
 * Async temp-file + rename write for already-serialized text. The temp file lives beside
 * the target so the rename stays on one filesystem, and is removed if anything fails.
 */
export async function writeTextAtomicAsync(path: string, payload: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, payload, { encoding: 'utf8', mode, flag: 'wx' })
    await chmod(tmp, mode).catch(() => undefined)
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path)
        return
      } catch (error) {
        if (attempt >= 4 || !isTransientRenameError(error)) throw error
        await delay(50 * (attempt + 1))
      }
    }
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

/** The file exists but could not be read right now (locked, permissions). */
export class JsonStoreReadError extends Error {
  constructor(path: string, cause: unknown) {
    super(`Could not read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'JsonStoreReadError'
  }
}

function readRegularFile(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error('Expected a regular file')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function moveAside(path: string, strict: boolean): void {
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}${strict ? '-' + randomUUID() : ''}`)
  } catch (error) {
    if (strict) throw new JsonStoreReadError(path, error)
  }
}

/**
 * Read JSON. A file that does not parse or has the wrong shape is moved
 * aside (kept for recovery). A file that exists but cannot be read throws
 * JsonStoreReadError: returning the fallback there made the next
 * read-modify-write replace every entry. Strict mode also refuses symlinks
 * and requires the recovery rename to succeed before returning a fallback.
 */
export function readJsonFile<T>(path: string, fallback: T, isValid: (raw: unknown) => boolean, { strict = false } = {}): T {
  let text: string
  try {
    text = strict ? readRegularFile(path) : readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw new JsonStoreReadError(path, err)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    moveAside(path, strict)
    return fallback
  }
  if (isValid(raw)) return raw as T
  moveAside(path, strict)
  return fallback
}
