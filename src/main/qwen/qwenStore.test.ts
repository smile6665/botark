import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VAULT_CHANNELS } from '@shared/ipc'
import { registerVaultIpc } from '../securityVault'
import * as store from './qwenStore'

let dir: string
let available = true
const handlers = new Map<string, (...args: unknown[]) => unknown>()
const encrypt = vi.fn((s: string) => Buffer.from(s).map((v) => v ^ 0x45))
vi.mock('electron', () => ({
  app: { getPath: () => dir }, ipcMain: { handle: (key: string, fn: (...args: unknown[]) => unknown) => handlers.set(key, fn) },
  safeStorage: {
    isEncryptionAvailable: () => available, encryptString: (value: string) => encrypt(value),
    decryptString: (bytes: Buffer) => bytes.map((b) => b ^ 0x45).toString()
  }
}))
vi.mock('../webContentsViewManager', () => ({}))
vi.mock('../muse/accountProxy', () => ({}))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qwen-test-')); available = true })
afterEach(() => { store.closeHistory(); rmSync(dir, { recursive: true, force: true }) })

describe('Qwen account storage', () => {
  it('uses private encrypted vault entries and returns only public config', async () => {
    const config = await store.configure('account', { apiKey: 'private-api-key' })
    expect(config).toMatchObject({ model: 'qwen-plus', region: 'cn' })
    expect(config).not.toHaveProperty('apiKey')
    expect(encrypt).toHaveBeenCalled()
    expect(readFileSync(join(dir, 'bothub-vault.json'), 'utf8')).not.toContain('private-api-key')
    const mainFrame = { id: 'main' }
    const webContents = { mainFrame, isDestroyed: () => false }
    registerVaultIpc(() => ({ isDestroyed: () => false, webContents }) as never)
    await expect(handlers.get(VAULT_CHANNELS.getSecret)!({ sender: webContents, senderFrame: mainFrame }, 'internal.qwen.account')).rejects.toThrow('Private')
    expect(store.listAccounts()).toEqual(['account'])
    await store.clearAuth('*')
    expect(store.listAccounts()).toEqual([])
  })

  it('rejects custom base URLs, unsafe models, and a region change without a new key', async () => {
    expect(() => store.resolveDraft(null, { apiKey: 'key', region: 'cn', ...({ baseUrl: 'https://evil.test' } as object) })).toThrow(/custom API address/)
    expect(() => store.resolveDraft(null, { apiKey: 'key', model: '../foo' })).toThrow()
    await store.configure('account', { apiKey: 'private-api-key', region: 'cn' })
    await expect(store.configure('account', { region: 'intl' })).rejects.toThrow(/API Key/)
  })
})
