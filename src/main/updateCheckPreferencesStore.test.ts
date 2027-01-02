import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UPDATE_CHECK_PREFERENCES_FILE, parseUpdateCheckPreferences } from '@shared/updatePrompt'
import { UpdateCheckPreferencesStore } from './updateCheckPreferencesStore'

describe('parseUpdateCheckPreferences', () => {
  it('accepts a boolean autoCheckForUpdates with or without version 1', () => {
    expect(parseUpdateCheckPreferences({ autoCheckForUpdates: true })).toEqual({ autoCheckForUpdates: true })
    expect(parseUpdateCheckPreferences({ version: 1, autoCheckForUpdates: false })).toEqual({
      autoCheckForUpdates: false
    })
  })

  it.each([
    ['null', null],
    ['array', []],
    ['string', 'false'],
    ['number', 0],
    ['empty object', {}],
    ['non-boolean value', { autoCheckForUpdates: 'false' }],
    ['numeric value', { autoCheckForUpdates: 0 }],
    ['null value', { autoCheckForUpdates: null }],
    ['unknown extra key', { autoCheckForUpdates: false, unexpected: true }],
    ['unsupported version', { version: 2, autoCheckForUpdates: false }]
  ])('rejects %s so callers fall back to true', (_label, raw) => {
    expect(parseUpdateCheckPreferences(raw)).toBeNull()
  })
})

describe('UpdateCheckPreferencesStore', () => {
  let dir: string
  let filePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-update-check-prefs-'))
    filePath = join(dir, UPDATE_CHECK_PREFERENCES_FILE)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('defaults autoCheckForUpdates to true when no file exists', () => {
    const store = new UpdateCheckPreferencesStore(filePath)
    expect(store.get()).toEqual({ autoCheckForUpdates: true })
    expect(store.getAutoCheckForUpdates()).toBe(true)
  })

  it('persists atomically with mode 0600, leaves no temp files, and reloads across instances', () => {
    const store = new UpdateCheckPreferencesStore(filePath)
    expect(store.setAutoCheckForUpdates(false)).toEqual({ autoCheckForUpdates: false })

    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(dir)).toEqual([UPDATE_CHECK_PREFERENCES_FILE])
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ version: 1, autoCheckForUpdates: false })
    expect(new UpdateCheckPreferencesStore(filePath).getAutoCheckForUpdates()).toBe(false)

    store.setAutoCheckForUpdates(true)
    expect(new UpdateCheckPreferencesStore(filePath).getAutoCheckForUpdates()).toBe(true)
  })

  it('recovers from a corrupt JSON file by moving it aside and falling back to true', () => {
    writeFileSync(filePath, '{not valid json', 'utf8')
    expect(new UpdateCheckPreferencesStore(filePath).getAutoCheckForUpdates()).toBe(true)
    const files = readdirSync(dir)
    expect(files.some((name) => name.startsWith(`${UPDATE_CHECK_PREFERENCES_FILE}.corrupt-`))).toBe(true)
    expect(files).not.toContain(UPDATE_CHECK_PREFERENCES_FILE)
  })

  it.each([
    ['unknown key', { autoCheckForUpdates: false, extra: 1 }],
    ['wrong type', { autoCheckForUpdates: 'false' }],
    ['missing field', { other: false }],
    ['array payload', [false]]
  ])('falls back to true for valid JSON with %s and writes a clean file on save', (_label, payload) => {
    writeFileSync(filePath, JSON.stringify(payload), 'utf8')
    const store = new UpdateCheckPreferencesStore(filePath)
    expect(store.getAutoCheckForUpdates()).toBe(true)
    store.setAutoCheckForUpdates(false)
    expect(new UpdateCheckPreferencesStore(filePath).getAutoCheckForUpdates()).toBe(false)
  })

  it('repairs loose permissions to 0600 when loading an existing file', () => {
    if (process.platform === 'win32') return
    writeFileSync(filePath, JSON.stringify({ version: 1, autoCheckForUpdates: false }), { mode: 0o644 })
    chmodSync(filePath, 0o644)
    expect(new UpdateCheckPreferencesStore(filePath).getAutoCheckForUpdates()).toBe(false)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
  })

  it('rejects non-boolean writes', () => {
    const store = new UpdateCheckPreferencesStore(filePath)
    expect(() => store.setAutoCheckForUpdates('false' as never)).toThrow('autoCheckForUpdates must be a boolean')
    expect(readdirSync(dir)).toEqual([])
  })
})
