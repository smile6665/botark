import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VAULT_CHANNELS } from '@shared/ipc'
import { registerVaultIpc } from '../securityVault'
import { DOUBAO_MODEL } from '@shared/doubao'
import * as store from './doubaoStore'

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
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'doubao-test-')); available = true })
afterEach(() => { store.closeHistory(); rmSync(dir, { recursive: true, force: true }) })

describe('Doubao account storage', () => {
  it('uses private encrypted vault entries and returns only public config', async () => {
    const config = await store.configure('account', { apiKey: 'private-api-key' })
    expect(config).toMatchObject({ model: DOUBAO_MODEL })
    expect(config).not.toHaveProperty('apiKey')
    expect(encrypt).toHaveBeenCalled()
    expect(readFileSync(join(dir, 'bothub-vault.json'), 'utf8')).not.toContain('private-api-key')
    const mainFrame = { id: 'main' }
    const webContents = { mainFrame, isDestroyed: () => false }
    registerVaultIpc(() => ({ isDestroyed: () => false, webContents }) as never)
    await expect(handlers.get(VAULT_CHANNELS.getSecret)!({ sender: webContents, senderFrame: mainFrame }, 'internal.doubao.account')).rejects.toThrow('Private')
    expect(store.listAccounts()).toEqual(['account'])
    await store.clearAuth('*')
    expect(store.listAccounts()).toEqual([])
  })

  it('rejects custom base URLs, unknown models, and a missing key', async () => {
    expect(() => store.resolveDraft(null, { apiKey: 'key', ...({ baseUrl: 'https://evil.test' } as object) })).toThrow(/custom API address/)
    expect(() => store.resolveDraft(null, { apiKey: 'key', model: '../foo' })).toThrow()
    expect(() => store.resolveDraft(null, { apiKey: 'key', model: 'someone-elses-model' })).toThrow()
    expect(() => store.resolveDraft(null, {})).toThrow(/API Key/)
  })
})
