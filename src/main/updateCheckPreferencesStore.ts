import { chmodSync } from 'node:fs'
import {
  DEFAULT_UPDATE_CHECK_PREFERENCES,
  parseUpdateCheckPreferences,
  type UpdateCheckPreferences
} from '@shared/updatePrompt'
import { JsonStoreReadError, readJsonFile, writeJsonAtomic } from './jsonFile'

/**
 * Persists the automatic update-check preference (`autoCheckForUpdates`, default `true`)
 * as an atomic 0600 JSON file. Corrupt or unknown payloads are moved aside by
 * `readJsonFile` and fall back to `true`; a transient read error (`JsonStoreReadError`)
 * yields `true` without caching or overwriting the existing file until a write occurs.
 */
export class UpdateCheckPreferencesStore {
  private cache: UpdateCheckPreferences | undefined

  constructor(readonly filePath: string) {}

  get(): UpdateCheckPreferences {
    if (this.cache) return { ...this.cache }
    let raw: unknown
    try {
      raw = readJsonFile<unknown>(this.filePath, undefined, (value) => parseUpdateCheckPreferences(value) !== null)
    } catch (error) {
      if (!(error instanceof JsonStoreReadError)) throw error
      return { ...DEFAULT_UPDATE_CHECK_PREFERENCES }
    }
    if (raw !== undefined && process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    this.cache = parseUpdateCheckPreferences(raw) ?? { ...DEFAULT_UPDATE_CHECK_PREFERENCES }
    return { ...this.cache }
  }

  getAutoCheckForUpdates(): boolean {
    return this.get().autoCheckForUpdates
  }

  setAutoCheckForUpdates(enabled: boolean): UpdateCheckPreferences {
    if (typeof enabled !== 'boolean') throw new Error('autoCheckForUpdates must be a boolean')
    const next: UpdateCheckPreferences = { autoCheckForUpdates: enabled }
    writeJsonAtomic(this.filePath, { version: 1, ...next }, 0o600)
    this.cache = next
    return { ...next }
  }
}
