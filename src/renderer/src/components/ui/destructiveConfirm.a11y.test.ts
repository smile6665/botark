import { allNodes, type TestNode } from '@/components/peers/fakeDom.testkit'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialEntryView, CredentialVaultStateView } from '@shared/credentialVault'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchMcpRequest,
  type DispatchMcpStateView
} from '@shared/dispatchMcp'
import type { MiniAppView } from '@shared/miniApps'
import type { MobileSyncStateView } from '@shared/mobileSync'
import { MobileSyncSettingsPanel } from '@/components/mobile-sync/MobileSyncSettingsPanel'
import { GoalsSection } from '@/components/muse/GoalsSection'
import { PeersSection } from '@/components/muse/PeersSection'
import { GrokAutomationsSection, GrokMemoriesAndSkillsSection } from '@/components/grok/GrokInfoSections'
import { CredentialVaultSettingsPanel } from '@/components/settings/CredentialVaultSettingsPanel'
import { DispatchMcpSettingsPanel } from '@/components/settings/DispatchMcpSettingsPanel'
import { translate } from '@/lib/i18n'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { BotAccount } from '@/types'

function findButtonByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.attributes['aria-label'] === label)
}

function findButtonByText(root: TestNode, text: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === text)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}): Promise<void> {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, { bubbles: true, ...init }))
    await Promise.resolve()
  })
}

function makeAccount(id: string, platformId: BotAccount['platformId']): BotAccount {
  return { id, platformId, status: 'online', handle: `@${id}`, displayName: id }
}

// `useGlide` (inside SegmentedControl) queries the DOM for the selected item;
// returning null makes it skip measuring in the minimal fake DOM.
;(globalThis.HTMLElement as unknown as { prototype: Record<string, unknown> }).prototype['querySelector'] = () => null

/**
 * Shared arm -> assert no delete -> blur disarms -> arm -> confirm flow used by
 * every destructive row action converted to an icon-only trigger.
 */
async function expectTwoStepConfirm(options: {
  container: TestNode
  triggerLabel: string
  confirmLabel: string
  destructiveCalls: () => number
}): Promise<void> {
  const { container, triggerLabel, confirmLabel, destructiveCalls } = options

  const trigger = findButtonByLabel(container, triggerLabel)
  expect(trigger, `icon-only trigger "${triggerLabel}"`).toBeDefined()
  expect(trigger!.attributes['title']).toBe(triggerLabel)
  expect(findButtonByText(container, confirmLabel)).toBeUndefined()

  // First click only arms the confirmation; nothing is deleted.
  await fire(trigger!, 'click')
  expect(destructiveCalls()).toBe(0)
  const armed = findButtonByText(container, confirmLabel)
  expect(armed, `visible "${confirmLabel}" after first click`).toBeDefined()
  expect(armed!.textContent.trim().length).toBeGreaterThan(0)

  // Blurring the armed button disarms it without deleting.
  await fire(armed!, 'focusout')
  expect(destructiveCalls()).toBe(0)
  expect(findButtonByText(container, confirmLabel)).toBeUndefined()
  expect(findButtonByLabel(container, triggerLabel)).toBeDefined()

  // Re-arm and confirm: exactly one destructive call.
  await fire(findButtonByLabel(container, triggerLabel)!, 'click')
  expect(destructiveCalls()).toBe(0)
  await fire(findButtonByText(container, confirmLabel)!, 'click')
  expect(destructiveCalls()).toBe(1)
}

describe('two-step armed confirm on converted destructive icon buttons', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalAccounts = useBotStore.getState().accounts
  const originalBots = useBotStore.getState().bots
  let container: TestNode
  let root: Root
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useBotStore.setState({ bots: [], accounts: {}, selectedBotId: null })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    consoleError.mockRestore()
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ accounts: originalAccounts, bots: originalBots, selectedBotId: null })
  })

  async function mount(element: ReactElement): Promise<void> {
    await act(async () => {
      root.render(element)
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('CredentialVaultSettingsPanel requires a second click before deleting a credential entry', async () => {
    const entry: CredentialEntryView = {
      id: 'cred_1',
      provider: 'local',
      name: 'Example login',
      username: 'alice',
      domains: ['example.com'],
      matchMode: 'exact',
      hasPassword: true,
      hasTotp: false,
      scope: { botIds: [], accountIds: [], roomIds: [] },
      readOnly: false,
      updatedAtMs: 1
    }
    const view: CredentialVaultStateView = {
      lockState: 'unlocked',
      keychainAvailable: true,
      keychainUnlockEnabled: false,
      idleTimeoutMs: 900_000,
      localConfigured: true,
      localEntryCount: 1,
      bitwarden: { configured: false, serverUrl: 'https://vault.bitwarden.com', email: '' },
      kdbx: { configured: false, hasKeyFile: false, writesEnabled: false },
      entries: [entry],
      bitwardenEntryCount: 0,
      kdbxEntryCount: 0,
      auditLog: []
    }
    const ops: string[] = []
    const request = vi.fn(async (req: { op: string }) => {
      ops.push(req.op)
      return { ...view, operationResult: { ok: true } }
    })
    Object.assign(window, { electron: { credentialVault: { request, onChanged: () => () => {} } } })

    await mount(createElement(CredentialVaultSettingsPanel))
    expect(container.textContent).toContain('Example login')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => ops.filter((op) => op === 'deleteLocalEntry').length
    })
    expect(request).toHaveBeenCalledWith({ op: 'deleteLocalEntry', entryId: 'cred_1' })
  })

  it('MobileSyncSettingsPanel labels device revoke and requires a second click', async () => {
    const syncState: MobileSyncStateView = {
      running: false,
      port: null,
      hosts: [],
      primaryHost: null,
      hostName: 'Desktop',
      fingerprint: 'fp',
      pairUri: null,
      pairExpiresAtMs: null,
      includeDirectCredentials: false,
      bindMode: 'tailscale-localhost',
      tailscaleDetected: false,
      recommendTailscaleBind: false,
      devices: [{ deviceId: 'dev_1', deviceName: 'Pixel', pairedAtMs: 1, lastSeenAtMs: 2, connected: true }]
    }
    const revokeDevice = vi.fn(async () => ({ ...syncState, devices: [] }))
    Object.assign(window, {
      electron: {
        mobileSync: {
          getState: vi.fn(async () => syncState),
          onStateChanged: () => () => {},
          revokeDevice
        }
      }
    })

    await mount(createElement(MobileSyncSettingsPanel))
    expect(container.textContent).toContain('Pixel')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Revoke access',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => revokeDevice.mock.calls.length
    })
    expect(revokeDevice).toHaveBeenCalledWith('dev_1')
  })

  it('GoalsSection requires a second click before deleting a Muse goal', async () => {
    useBotStore.setState({ accounts: { acc_m: makeAccount('acc_m', 'meta-muse') } })
    const deleted: string[] = []
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'goals.list') return { goals: [{ id: 'g_1', title: 'Ship release' }] }
      if (req.method === 'goals.delete') {
        deleted.push(String(req.params?.['id']))
        return {}
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await mount(createElement(GoalsSection, { accountId: 'acc_m' }))
    expect(container.textContent).toContain('Ship release')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => deleted.length
    })
    expect(deleted).toEqual(['g_1'])
  })

  it('PeersSection requires a second click before deleting a Muse peer rule', async () => {
    useBotStore.setState({ accounts: { acc_p: makeAccount('acc_p', 'meta-muse') } })
    const deleted: string[] = []
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'peers.status') return { supported: true, allowed_operations: ['list_contacts'] }
      if (req.method === 'peers.list') return { peers: [{ muse_id: 'muse_1', display_name: 'Alice', trust_preset: 'restricted' }] }
      if (req.method === 'peers.rules.list') return { rules: [{ rule_id: 'rule_1', instruction: 'No deletions' }] }
      if (req.method === 'peers.rules.delete') {
        deleted.push(String(req.params?.['rule_id']))
        return {}
      }
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await mount(createElement(PeersSection, { accountId: 'acc_p' }))
    expect(container.textContent).toContain('Alice')
    await fire(findButtonByText(container, 'Rule')!, 'click')
    expect(container.textContent).toContain('No deletions')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => deleted.length
    })
    expect(deleted).toEqual(['rule_1'])
  })

  it('GrokMemoriesAndSkillsSection requires a second click before removing a remote skill', async () => {
    useBotStore.setState({ accounts: { acc_g: makeAccount('acc_g', 'grok') } })
    const removed: string[] = []
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'ListGrokBotAgentSkills') return { skills: [{ name: 'deploy', description: 'Deploys', body: 'run' }] }
      if (req.method === 'RemoveGrokBotAgentSkill') {
        removed.push(String(req.params?.['name'] ?? req.params?.['skill_name'] ?? ''))
        return {}
      }
      return {}
    })
    Object.assign(window, { electron: { grok: { rpc: async (req: { method: string; params?: Record<string, unknown> }) => ({ ok: true, data: await rpc(req) }) } } })

    await mount(createElement(GrokMemoriesAndSkillsSection, { accountId: 'acc_g', agentId: 'agent_1' }))
    expect(container.textContent).toContain('deploy')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => removed.length
    })
    expect(removed).toHaveLength(1)
  })

  it('GrokAutomationsSection requires a second click before removing a remote automation', async () => {
    useBotStore.setState({ accounts: { acc_g2: makeAccount('acc_g2', 'grok') } })
    const removed: string[] = []
    const rpc = vi.fn(async (req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'ListGrokBotAgentAutomations') {
        return { automations: [{ id: 'auto_1', name: 'Daily digest', schedule: 'Every day', isEnabled: true }] }
      }
      if (req.method === 'DeleteGrokBotAgentAutomation') {
        removed.push(String(req.params?.['automation_id'] ?? req.params?.['id'] ?? ''))
        return {}
      }
      return {}
    })
    Object.assign(window, { electron: { grok: { rpc: async (req: { method: string; params?: Record<string, unknown> }) => ({ ok: true, data: await rpc(req) }) } } })

    await mount(createElement(GrokAutomationsSection, { accountId: 'acc_g2', agentId: 'agent_1' }))
    expect(container.textContent).toContain('Daily digest')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => removed.length
    })
    expect(removed).toHaveLength(1)
  })

  it('DispatchMcpSettingsPanel requires a second click before deleting a mini app', async () => {
    const miniApp: MiniAppView = {
      id: 'word-count',
      name: 'Word Counter',
      description: 'Counts words in text',
      code: 'function run(input) { return { count: input.text.split(/\\s+/).length }; }',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      outputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
      permissions: [],
      digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      status: 'approved',
      authorTokenId: 'tok_claude',
      authorTokenLabel: 'Claude Desktop',
      createdAtMs: 1_800_000_000_000,
      updatedAtMs: 1_800_000_000_000,
      callCount: 7
    }
    const view: DispatchMcpStateView = {
      config: {
        allowedTargets: [],
        confirmEachTask: true,
        categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
        hasToken: false,
        tokens: []
      },
      runtime: { running: false },
      miniApps: [miniApp]
    }
    const ops: DispatchMcpRequest[] = []
    const request = vi.fn(async (req: DispatchMcpRequest) => {
      ops.push(req)
      return view
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })

    await mount(createElement(DispatchMcpSettingsPanel))
    expect(container.textContent).toContain('Word Counter')

    await expectTwoStepConfirm({
      container,
      triggerLabel: 'Delete mini app Word Counter',
      confirmLabel: 'Confirm delete',
      destructiveCalls: () => ops.filter((op) => op.op === 'deleteMiniApp').length
    })
    expect(request).toHaveBeenCalledWith({ op: 'deleteMiniApp', appId: 'word-count' })
  })

  it('DispatchMcpSettingsPanel renders a localized visible confirm label in zh when mini-app delete is armed', async () => {
    usePrefsStore.setState({ locale: 'zh' })
    const miniApp: MiniAppView = {
      id: 'zh-app',
      name: 'Word Counter',
      description: '',
      code: 'function run() { return {}; }',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      permissions: [],
      digest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      status: 'pending',
      authorTokenId: 'tok_claude',
      authorTokenLabel: 'Claude Desktop',
      createdAtMs: 1_800_000_000_000,
      updatedAtMs: 1_800_000_000_000,
      callCount: 0
    }
    const view: DispatchMcpStateView = {
      config: {
        allowedTargets: [],
        confirmEachTask: true,
        categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
        hasToken: false,
        tokens: []
      },
      runtime: { running: false },
      miniApps: [miniApp]
    }
    const ops: DispatchMcpRequest[] = []
    const request = vi.fn(async (req: DispatchMcpRequest) => {
      ops.push(req)
      return view
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })

    await mount(createElement(DispatchMcpSettingsPanel))
    const zhTriggerLabel = translate('zh', 'Delete mini app {name}', { name: 'Word Counter' })
    const trigger = findButtonByLabel(container, zhTriggerLabel)
    expect(trigger).toBeDefined()
    expect(trigger!.attributes['title']).toBe(zhTriggerLabel)
    await fire(trigger!, 'click')
    expect(ops.filter((op) => op.op === 'deleteMiniApp')).toEqual([])
    expect(findButtonByText(container, translate('zh', 'Confirm delete'))).toBeDefined()
  })

  it('renders a localized visible confirm label in zh when armed', async () => {
    usePrefsStore.setState({ locale: 'zh' })
    useBotStore.setState({ accounts: { acc_zh: makeAccount('acc_zh', 'meta-muse') } })
    const deleted: string[] = []
    const rpc = vi.fn(async (req: { method: string }) => {
      if (req.method === 'goals.list') return { goals: [{ id: 'g_zh', title: '目标一' }] }
      if (req.method === 'goals.delete') deleted.push('g_zh')
      return {}
    })
    Object.assign(window, { electron: { muse: { rpc } } })

    await mount(createElement(GoalsSection, { accountId: 'acc_zh' }))
    const trigger = findButtonByLabel(container, translate('zh', 'Delete'))!
    expect(trigger).toBeDefined()
    await fire(trigger, 'click')
    expect(deleted).toEqual([])
    expect(findButtonByText(container, '确认删除')).toBeDefined()
  })
})
