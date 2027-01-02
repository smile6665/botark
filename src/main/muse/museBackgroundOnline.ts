/**
 * Muse「后台保持在线」per-account switch (default off).
 *
 * Off: the account connects only while it is used (opened, sending, a room or BotArk schedule turn) and closes
 * after MUSE_IDLE_MS without use. No gateway, no VM wake, no quota polling while idle, like the Hark bot.
 * On: the old behaviour (gateway kept up, approvals and replies pushed in real time).
 */
import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../jsonFile'

export const MUSE_IDLE_MS = 10 * 60_000

const FILE = 'muse-background-online.json'

function filePath(): string {
  return join(app.getPath('userData'), FILE)
}

export function loadBackgroundOnline(): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(filePath(), 'utf8')) as { accounts?: unknown }
    return new Set(Array.isArray(raw.accounts) ? raw.accounts.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export function saveBackgroundOnline(accounts: ReadonlySet<string>): void {
  try {
    writeJsonAtomic(filePath(), { accounts: [...accounts].sort() })
  } catch (error) {
    console.warn('[muse] save background-online failed', error instanceof Error ? error.message : error)
  }
}

/** Should this account hold a gateway right now? Pure so it can be tested without Electron. */
export function museWanted(input: {
  backgroundOnline: boolean
  turnActive: boolean
  lastUseAt: number | undefined
  now: number
  idleMs?: number
}): boolean {
  if (input.backgroundOnline || input.turnActive) return true
  return input.lastUseAt !== undefined && input.now - input.lastUseAt < (input.idleMs ?? MUSE_IDLE_MS)
}
