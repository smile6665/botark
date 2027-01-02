import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'
import { CA } from '@shared/i18n.ca'
import { ES } from '@shared/i18n.es'
import { JA } from '@shared/i18n.ja'
import { KO } from '@shared/i18n.ko'
import { ZH } from '../../renderer/src/lib/i18n.zh'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  runGrokRpc: vi.fn(),
  startQuick: vi.fn(),
  startNamed: vi.fn(),
  stopTunnel: vi.fn()
}))

vi.mock('./cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: mocks.startQuick,
  startCloudflaredNamedTunnel: mocks.startNamed,
  stopCloudflaredTunnel: mocks.stopTunnel
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: mocks.handle },
  dialog: { showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false, isPackaged: false },
  session: { fromPartition: () => ({ setProxy: vi.fn(async () => undefined) }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'keychain',
    encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8').slice(4), shouldReEncrypt: false })
  }
}))

vi.mock('../webContentsViewManager', () => ({
  partitionForAccount: (id: string) => `persist:bothub-account-${id}`
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import { setNativeDisplayLocale } from '../nativeDisplayCopy'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from './dispatchIpc'

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }
let registeredHandler: ((event: unknown, request: DispatchMcpRequest) => Promise<unknown>) | undefined

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  registeredHandler ??= mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!registeredHandler) throw new Error('IPC handler not registered')
  return registeredHandler({ sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

function makeTunnelToken(): string {
  return Buffer.from(
    JSON.stringify({
      a: '0123456789abcdef0123456789abcdef',
      t: '11111111-2222-4333-8444-555555555555',
      s: Buffer.alloc(32, 9).toString('base64')
    }),
    'utf8'
  ).toString('base64')
}

type DialogOptions = {
  type?: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
}

const KEYS = {
  optInTitle: 'Expose the dispatch connector via a public Cloudflare tunnel?',
  optInIntro:
    'Anyone who has the temporary URL (https://<random>.trycloudflare.com/mcp) can reach this MCP endpoint from the public internet.\n\n',
  optInBearer:
    '• Every request still requires your random 256-bit Bearer token (only its hash is stored on disk), and only your allowlisted bots, rooms, and category approval policies apply.\n',
  optInClose:
    '• The tunnel closes automatically after {0} minutes of inactivity, or immediately when you click Stop connector, switch tunnel mode Off, or quit BotArk.\n',
  optInRevoke:
    '• Switching tunnel mode Off revokes this opt-in; enabling the connector alone never opens a public tunnel.',
  exposeBtn: 'Expose via public Cloudflare tunnel',
  startTitle: 'Enable the BotArk dispatch connector for ChatGPT / Dot?',
  quickIntro:
    'This publishes a dedicated MCP connector through a temporary public HTTPS tunnel (trycloudflare.com) reachable from the public internet so you can delegate tasks from a ChatGPT / Dot private chat to your {0} allowed BotArk targets (bots and rooms).\n\n',
  namedIntro:
    'This publishes a dedicated MCP connector at {0}/mcp through your own named Cloudflare Tunnel, reachable from the public internet, so you can delegate tasks from a ChatGPT / Dot private chat to your {1} allowed BotArk targets (bots and rooms).\n\n',
  scopeBullets:
    '• Only the targets you checked in Settings are reachable; bot tasks run in a fresh, isolated session unless you explicitly allowlisted a continuable Meta Muse conversation.\n• Every request requires a random 256-bit Bearer token (only its hash is stored on disk).\n',
  idleClosing:
    '• Closes automatically after {0} minutes of inactivity, when you click Stop, or when BotArk quits.',
  persistentClosing:
    '• Runs persistently (no idle auto-shutdown); closes immediately when you click Stop, switch tunnel Off, remove an account, or quit BotArk.',
  accessNote:
    '\n• Cloudflare Access JWT verification is enforced at the origin; direct requests bypassing Access are rejected (403).',
  cancel: 'Cancel',
  enableBtn: 'Enable connector'
} as const

const ZH_NATIVE: Record<string, string> = {
  [KEYS.optInTitle]: '通过公网 Cloudflare 隧道暴露调度连接器？',
  [KEYS.optInIntro]:
    '开启后，任何知道该临时 URL（https://<随机子域>.trycloudflare.com/mcp）的人都可从公共互联网访问此 MCP 端点。\n\n',
  [KEYS.optInBearer]:
    '• 每个请求仍必须携带随机 256 位 Bearer Token（本地仅存哈希），且仅可访问你允许的智能体与群聊并遵守类别审批策略。\n',
  [KEYS.optInClose]: '• 空闲 {0} 分钟后，或点击停止连接器、切换为关闭、退出 BotArk 时自动关闭。\n',
  [KEYS.optInRevoke]: '• 切换为“关闭”会撤销此授权；仅开启连接器本身绝不会自动打开公网隧道。',
  [KEYS.exposeBtn]: '通过公网 Cloudflare 隧道暴露',
  [KEYS.startTitle]: '为 ChatGPT / Dot 开启 BotArk 跨平台调度连接器？',
  [KEYS.quickIntro]:
    '开启后将通过临时公网 HTTPS 隧道（trycloudflare.com）发布一个可从公共互联网访问的专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {0} 个 BotArk 委派目标（智能体与群聊）。\n\n',
  [KEYS.namedIntro]:
    '开启后将通过你自己的 Cloudflare 命名隧道在 {0}/mcp 发布可从公共互联网访问的专用 MCP 连接器，供你在 ChatGPT / Dot 私聊中把任务委派给已授权的 {1} 个 BotArk 委派目标（智能体与群聊）。\n\n',
  [KEYS.scopeBullets]:
    '• 仅允许访问你在设置中勾选的目标；除非你明确勾选了可续接的 Meta Muse 会话，否则智能体任务都在全新独立会话中运行\n• 每个请求都必须携带随机 256 位 Bearer Token（本地仅存哈希）\n',
  [KEYS.idleClosing]: '• 空闲 {0} 分钟后或点击停止、退出 BotArk 时自动关闭',
  [KEYS.persistentClosing]: '• 持续运行（无空闲自动关闭）；点击停止、切换为关闭、删除账号或退出应用时立即关闭',
  [KEYS.accessNote]: '\n• 已在源站启用 Cloudflare Access JWT 校验，绕过 Access 的直连请求将被拒绝（403）',
  [KEYS.cancel]: '取消',
  [KEYS.enableBtn]: '开启连接器'
}

const NON_EN_LOCALES = [
  { locale: 'zh' as const, dict: ZH, native: ZH_NATIVE },
  { locale: 'ja' as const, dict: JA },
  { locale: 'ko' as const, dict: KO },
  { locale: 'es' as const, dict: ES },
  { locale: 'ca' as const, dict: CA }
]

const ENGLISH_FALLBACK_MARKERS = [
  'Expose the dispatch connector',
  'Anyone who has the temporary URL',
  'Every request still requires your random',
  'The tunnel closes automatically after',
  'Switching tunnel mode Off revokes',
  'Expose via public Cloudflare tunnel',
  'Enable the BotArk dispatch connector',
  'This publishes a dedicated MCP connector',
  'Only the targets you checked in Settings',
  'Every request requires a random 256-bit Bearer token',
  'Closes automatically after',
  'Runs persistently',
  'Cloudflare Access JWT verification is enforced',
  'Enable connector'
]

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\d+)\}/g, (part, key: string) => (Object.hasOwn(values, key) ? String(values[Number(key)]) : part))
}

describe('Dispatch public-tunnel security dialogs i18n', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-dialog-i18n-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.startQuick.mockReset()
    mocks.startNamed.mockReset()
    mocks.stopTunnel.mockReset()
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockResolvedValue({ ok: true, data: { agents: [] } })
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(true)
    setNativeDisplayLocale('en')
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    setNativeDisplayLocale('en')
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    await rm(tempDir, { recursive: true, force: true })
  })

  it('passes fully translated, NFC-clean strings to dialog.showMessageBox in every non-English locale', async () => {
    await ipc({ op: 'setAllowlist', targets: [{ accountId: 'acc-1', agentId: 'agent-1' }] })
    await ipc({
      op: 'setNamedTunnelConfig',
      publicUrl: 'https://mcp.example.com',
      tunnelToken: makeTunnelToken(),
      persistent: true
    })
    await ipc({
      op: 'setCloudflareAccess',
      enabled: true,
      teamDomain: 'myteam.cloudflareaccess.com',
      audience: 'aud-tag-123'
    })

    for (const entry of NON_EN_LOCALES) {
      const lookup = (key: string): string => {
        const value = entry.native ? entry.native[key] : entry.dict[key]
        expect(value, `${entry.locale} missing dialog key ${JSON.stringify(key)}`).toEqual(expect.any(String))
        expect(value!, `${entry.locale} left English fallback for ${JSON.stringify(key)}`).not.toBe(key)
        expect(value!.normalize('NFC'), `${entry.locale} not NFC for ${JSON.stringify(key)}`).toBe(value)
        expect(value!.includes('\uFFFD'), `${entry.locale} U+FFFD in ${JSON.stringify(key)}`).toBe(false)
        expect(hasLoneSurrogate(value!), `${entry.locale} lone surrogate in ${JSON.stringify(key)}`).toBe(false)
        if (!entry.native) {
          // Renderer dictionary must agree with the native dialog lookup for non-zh locales.
          expect(entry.dict[key]).toBe(value)
        }
        return value!
      }

      setNativeDisplayLocale(entry.locale)
      await ipc({ op: 'setTunnelMode', mode: 'off' })

      // 1. Explicit opt-in risk dialog (`setTunnelMode('quick')`).
      mocks.confirm.mockClear()
      await ipc({ op: 'setTunnelMode', mode: 'quick' })
      expect(mocks.confirm).toHaveBeenCalledTimes(1)
      const optIn = mocks.confirm.mock.calls[0]![1] as DialogOptions
      expect(optIn.message).toBe(lookup(KEYS.optInTitle))
      expect(optIn.detail).toBe(
        lookup(KEYS.optInIntro) +
          lookup(KEYS.optInBearer) +
          fill(lookup(KEYS.optInClose), { 0: 15 }) +
          lookup(KEYS.optInRevoke)
      )
      expect(optIn.buttons).toEqual([lookup(KEYS.cancel), lookup(KEYS.exposeBtn)])

      // 2. Start confirmation for quick tunnel (non-persistent idle-close branch).
      mocks.startQuick.mockResolvedValueOnce({
        publicUrl: 'https://i18n-quick.trycloudflare.com',
        proc: { kill: vi.fn(), once: vi.fn(), exitCode: null }
      })
      mocks.confirm.mockClear()
      await ipc({ op: 'start' })
      expect(mocks.confirm).toHaveBeenCalledTimes(1)
      const quickStart = mocks.confirm.mock.calls[0]![1] as DialogOptions
      expect(quickStart.message).toBe(lookup(KEYS.startTitle))
      expect(quickStart.detail).toBe(
        fill(lookup(KEYS.quickIntro), { 0: 1 }) +
          lookup(KEYS.scopeBullets) +
          fill(lookup(KEYS.idleClosing), { 0: 15 }) +
          lookup(KEYS.accessNote)
      )
      expect(quickStart.buttons).toEqual([lookup(KEYS.cancel), lookup(KEYS.enableBtn)])
      await ipc({ op: 'stop' })

      // 3. Start confirmation for persistent named tunnel + Cloudflare Access.
      await ipc({ op: 'setTunnelMode', mode: 'named' })
      mocks.startNamed.mockResolvedValueOnce({
        publicUrl: 'https://mcp.example.com',
        proc: { kill: vi.fn(), once: vi.fn(), exitCode: null }
      })
      mocks.confirm.mockClear()
      await ipc({ op: 'start' })
      expect(mocks.confirm).toHaveBeenCalledTimes(1)
      const namedStart = mocks.confirm.mock.calls[0]![1] as DialogOptions
      expect(namedStart.message).toBe(lookup(KEYS.startTitle))
      expect(namedStart.detail).toBe(
        fill(lookup(KEYS.namedIntro), { 0: 'https://mcp.example.com', 1: 1 }) +
          lookup(KEYS.scopeBullets) +
          lookup(KEYS.persistentClosing) +
          lookup(KEYS.accessNote)
      )
      expect(namedStart.buttons).toEqual([lookup(KEYS.cancel), lookup(KEYS.enableBtn)])
      await ipc({ op: 'stop' })

      for (const dialog of [optIn, quickStart, namedStart]) {
        const rendered = [dialog.message, dialog.detail, ...dialog.buttons].join('\n')
        expect(rendered.normalize('NFC'), `${entry.locale} rendered dialog not NFC`).toBe(rendered)
        expect(rendered.includes('\uFFFD'), `${entry.locale} rendered dialog has U+FFFD`).toBe(false)
        expect(hasLoneSurrogate(rendered), `${entry.locale} rendered dialog has lone surrogate`).toBe(false)
        for (const marker of ENGLISH_FALLBACK_MARKERS) {
          expect(rendered, `${entry.locale} dialog leaked English "${marker}"`).not.toContain(marker)
        }
      }
    }
  })
})
