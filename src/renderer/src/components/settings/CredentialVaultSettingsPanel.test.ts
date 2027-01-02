import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CREDENTIAL_PASSWORD_MASK,
  type CredentialEntryView,
  type CredentialVaultBridge,
  type CredentialVaultRequest,
  type CredentialVaultStateView
} from '@shared/credentialVault'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { CredentialVaultSettingsPanel } from './CredentialVaultSettingsPanel'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
    }
    preventDefault() { this.defaultPrevented = true }
    stopPropagation() { this.propagationStopped = true }
  }
  class FakeNode {
    nodeType: number
    nodeName: string
    tagName: string
    namespaceURI = 'http://www.w3.org/1999/xhtml'
    ownerDocument: FakeNode
    parentNode: FakeNode | null = null
    childNodes: FakeNode[] = []
    nodeValue = ''
    attributes: Record<string, string> = {}
    listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    disabled = false
    checked = false
    type = 'text'
    private currentValue = ''
    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }
    get value(): string { return this.currentValue }
    set value(next: string) { this.currentValue = String(next) }
    get children(): FakeNode[] { return this.childNodes.filter((child) => child.nodeType === 1) }
    get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
    querySelector(_selector: string): FakeNode | null { return null }
    querySelectorAll(_selector: string): FakeNode[] { return [] }
    getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }
    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
    }
    set textContent(next: string) {
      for (const child of this.childNodes) child.parentNode = null
      this.childNodes = []
      if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
    }
    appendChild(child: FakeNode): FakeNode { return this.insertBefore(child, null) }
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child)
      const index = ref ? this.childNodes.indexOf(ref) : -1
      this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
      child.parentNode = this
      return child
    }
    removeChild(child: FakeNode): FakeNode {
      const index = this.childNodes.indexOf(child)
      if (index >= 0) this.childNodes.splice(index, 1)
      child.parentNode = null
      return child
    }
    setAttribute(name: string, value: unknown) {
      this.attributes[name] = String(value)
      if (name === 'disabled') this.disabled = true
      if (name === 'type') this.type = String(value)
    }
    removeAttribute(name: string) {
      delete this.attributes[name]
      if (name === 'disabled') this.disabled = false
    }
    addEventListener(type: string, listener: (event: FakeEvent) => void) {
      ;(this.listeners[type] ??= []).push(listener)
    }
    removeEventListener(type: string, listener: (event: FakeEvent) => void) {
      this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
    }
    dispatchEvent(event: FakeEvent): boolean {
      event.target = this
      const path: FakeNode[] = []
      let cursor: FakeNode | null = this
      while (cursor) {
        path.push(cursor)
        cursor = cursor.parentNode
      }
      for (const node of path) {
        event.currentTarget = node
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }
    focus() {}
    blur() {}
    click() { this.dispatchEvent(new FakeEvent('click')) }
    createElement(tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createElementNS(_ns: string, tag: string): FakeNode { return new FakeNode(1, tag.toUpperCase(), this.ownerDocument) }
    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }
  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined, onchange: undefined })
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  win.localStorage = localStorage
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })
})

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  disabled: boolean
  type: string
  value: string
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.attributes['aria-label'] === label)
    ?? allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === label)
    ?? allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.includes(label))
}

function findInput(root: TestNode, attr: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'INPUT' && node.attributes[attr] === 'true')
}

function baseView(overrides: Partial<CredentialVaultStateView> = {}): CredentialVaultStateView {
  return {
    lockState: 'unconfigured',
    keychainAvailable: true,
    keychainUnlockEnabled: false,
    idleTimeoutMs: 900_000,
    localConfigured: false,
    localEntryCount: 0,
    bitwarden: { configured: false, serverUrl: 'https://vault.bitwarden.com', email: '' },
    kdbx: { configured: false, hasKeyFile: false, writesEnabled: false },
    entries: [],
    bitwardenEntryCount: 0,
    kdbxEntryCount: 0,
    auditLog: [],
    ...overrides
  }
}

describe('CredentialVaultSettingsPanel', () => {
  const originalLocale = usePrefsStore.getState().locale
  const originalBots = useBotStore.getState().bots
  const originalAccounts = useBotStore.getState().accounts
  let container: TestNode
  let root: Root
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    useBotStore.setState({
      bots: [
        {
          id: 'bot_1',
          name: 'Research Bot',
          emoji: '',
          description: '',
          platformId: 'hermes',
          groupId: 'g1',
          accountIds: ['acc_1'],
          activeAccountId: 'acc_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        } satisfies Bot
      ],
      accounts: {
        acc_1: { id: 'acc_1', platformId: 'hermes', status: 'online', handle: 'local', displayName: 'Local' } satisfies BotAccount
      },
      settingsOpen: true,
      settingsTab: 'credential-vault'
    })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    consoleError.mockRestore()
    Reflect.deleteProperty(window, 'electron')
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
  })

  async function mount(request: CredentialVaultBridge['request']) {
    Object.assign(window, { electron: { credentialVault: { request } } })
    await act(async () => {
      root.render(createElement(CredentialVaultSettingsPanel))
      await Promise.resolve()
    })
  }

  async function click(node: TestNode) {
    await act(async () => {
      node.dispatchEvent(new Event('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  async function typeInto(node: TestNode, value: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set
      setter?.call(node, value)
      node.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
  }

  it('sets up the vault, saves an entry write-only, clears secret inputs, and never renders plaintext passwords', async () => {
    const requests: CredentialVaultRequest[] = []
    let entries: CredentialEntryView[] = []
    let lockState: CredentialVaultStateView['lockState'] = 'unconfigured'
    let localConfigured = false

    const request = vi.fn<CredentialVaultBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'setupLocal') {
        localConfigured = true
        lockState = 'unlocked'
      }
      if (req.op === 'upsertLocalEntry') {
        entries = [
          {
            id: 'local:1',
            provider: 'local',
            name: req.entry.name,
            username: req.entry.username,
            domains: req.entry.domains,
            matchMode: req.entry.matchMode,
            hasPassword: true,
            hasTotp: false,
            scope: req.entry.scope,
            readOnly: false,
            updatedAtMs: 1
          }
        ]
      }
      if (req.op === 'lock') {
        lockState = 'locked'
        entries = []
      }
      return baseView({
        lockState,
        ...(lockState === 'unlocked' ? { activeProvider: 'local' as const } : {}),
        localConfigured,
        localEntryCount: entries.length,
        entries,
        operationResult: { ok: true }
      })
    })
    await mount(request)

    await typeInto(findInput(container, 'data-vault-master-input')!, 'MasterPassphrase!42')
    await typeInto(findInput(container, 'data-vault-confirm-input')!, 'MasterPassphrase!42')
    await click(findButton(container, 'Create & unlock vault')!)

    expect(requests).toContainEqual({
      op: 'setupLocal',
      masterPassword: 'MasterPassphrase!42',
      idleTimeoutMinutes: 15,
      enableKeychainUnlock: false
    })
    expect(findInput(container, 'data-vault-master-input')).toBeUndefined()

    await click(findButton(container, 'Add login entry')!)
    await typeInto(findInput(container, 'data-entry-name-input')!, 'Acme Portal')
    await typeInto(findInput(container, 'data-entry-password-input')!, 'UiPlaintextSecret!999')
    await typeInto(findInput(container, 'data-entry-domains-input')!, 'login.example.com')
    await click(findButton(container, 'Save entry')!)

    expect(container.textContent).toContain('Acme Portal')
    expect(container.textContent).toContain(CREDENTIAL_PASSWORD_MASK)
    expect(container.textContent).not.toContain('UiPlaintextSecret!999')
    expect(container.textContent).not.toContain('MasterPassphrase!42')
    expect(findInput(container, 'data-entry-password-input')).toBeUndefined()

    await click(findButton(container, 'Lock now')!)
    expect(container.textContent).not.toContain('Acme Portal')
    expect(container.textContent).toContain('Unlock local vault')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('renders cleanly without React #185 across all six locales', async () => {
    const locales: Locale[] = ['zh', 'en', 'ja', 'es', 'ko', 'ca']
    const request = vi.fn<CredentialVaultBridge['request']>(async () =>
      baseView({
        lockState: 'unlocked',
        activeProvider: 'local',
        localConfigured: true,
        localEntryCount: 1,
        expiresAtMs: Date.now() + 600_000,
        entries: [
          {
            id: 'local:1',
            provider: 'local',
            name: 'Portal',
            username: 'alice@example.com',
            domains: ['example.com'],
            matchMode: 'exact',
            hasPassword: true,
            hasTotp: false,
            scope: { botIds: ['bot_1'], accountIds: [], roomIds: [] },
            readOnly: false,
            updatedAtMs: 1
          }
        ]
      })
    )
    await mount(request)
    for (const locale of locales) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        await Promise.resolve()
      })
      expect(container.textContent).toContain('Portal')
    }
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('preserves existing accountIds when editing entry scopes in Settings', async () => {
    const requests: CredentialVaultRequest[] = []
    const entry: CredentialEntryView = {
      id: 'local:scoped',
      provider: 'local',
      name: 'Scoped Portal',
      username: 'alice@example.com',
      domains: ['example.com'],
      matchMode: 'exact',
      hasPassword: true,
      hasTotp: false,
      scope: { botIds: ['bot_1'], accountIds: ['acc_1'], roomIds: [] },
      readOnly: false,
      updatedAtMs: 1
    }
    const request = vi.fn<CredentialVaultBridge['request']>(async (req) => {
      requests.push(req)
      return baseView({
        lockState: 'unlocked',
        activeProvider: 'local',
        localConfigured: true,
        localEntryCount: 1,
        entries: [entry],
        operationResult: { ok: true }
      })
    })
    await mount(request)
    await click(findButton(container, 'Edit scopes')!)
    await click(findButton(container, 'Save entry')!)
    const upsert = requests.find((r): r is Extract<CredentialVaultRequest, { op: 'upsertLocalEntry' }> => r.op === 'upsertLocalEntry')
    expect(upsert?.entry.scope).toEqual({ botIds: ['bot_1'], accountIds: ['acc_1'], roomIds: [] })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('selects and unlocks a KeePass .kdbx database read-only, edits scopes, and never renders Phase 1 limitations or plaintext', async () => {
    const requests: CredentialVaultRequest[] = []
    let kdbx: CredentialVaultStateView['kdbx'] = { configured: false, hasKeyFile: false, writesEnabled: false }
    let lockState: CredentialVaultStateView['lockState'] = 'unconfigured'
    let entries: CredentialEntryView[] = []

    const request = vi.fn<CredentialVaultBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'selectKdbxFile') {
        kdbx = { configured: true, fileName: 'Team.kdbx', hasKeyFile: false, writesEnabled: false }
        lockState = 'locked'
      } else if (req.op === 'selectKdbxKeyFile') {
        kdbx = { ...kdbx, configured: true, hasKeyFile: true, keyFileName: 'Team.keyx' }
      } else if (req.op === 'setKdbxWritesEnabled') {
        kdbx = { ...kdbx, writesEnabled: req.enabled }
      } else if (req.op === 'unlockKdbx') {
        lockState = 'unlocked'
        entries = [
          {
            id: 'kdbx:1111',
            provider: 'kdbx',
            name: 'KeePass SSO',
            username: 'sso@example.com',
            domains: ['sso.example.com'],
            matchMode: 'exact',
            hasPassword: true,
            hasTotp: true,
            scope: { botIds: ['bot_1'], accountIds: [], roomIds: [] },
            readOnly: true,
            updatedAtMs: 1
          }
        ]
      } else if (req.op === 'clearKdbx' || req.op === 'lock') {
        lockState = req.op === 'clearKdbx' ? 'unconfigured' : 'locked'
        if (req.op === 'clearKdbx') kdbx = { configured: false, hasKeyFile: false, writesEnabled: false }
        entries = []
      }
      return baseView({
        lockState,
        ...(lockState === 'unlocked' ? { activeProvider: 'kdbx' as const } : {}),
        kdbx,
        entries,
        kdbxEntryCount: entries.length,
        operationResult: { ok: true }
      })
    })
    await mount(request)

    expect(container.textContent).not.toContain('Phase 1')
    expect(container.textContent).not.toContain('Phase 2')
    expect(container.textContent).toContain('Supports PBKDF2-SHA256 and Argon2id KDF accounts.')

    await click(findButton(container, 'Choose .kdbx file…')!)
    expect(requests).toContainEqual({ op: 'selectKdbxFile' })
    await click(findButton(container, 'Key file…')!)
    expect(requests).toContainEqual({ op: 'selectKdbxKeyFile' })
    expect(container.textContent).toContain('Team.kdbx')
    expect(container.textContent).toContain('Team.keyx')

    await typeInto(findInput(container, 'data-kdbx-master-input')!, 'KdbxUiMaster!456')
    await click(findButton(container, 'Unlock KeePass')!)
    expect(requests).toContainEqual({ op: 'unlockKdbx', masterPassword: 'KdbxUiMaster!456' })
    expect(container.textContent).toContain('KeePass SSO')
    expect(container.textContent).not.toContain('KdbxUiMaster!456')

    await click(findButton(container, 'Edit scopes')!)
    await click(findButton(container, 'Save entry')!)
    const scopeUpdate = requests.find(
      (r): r is Extract<CredentialVaultRequest, { op: 'updateEntryScope' }> => r.op === 'updateEntryScope'
    )
    expect(scopeUpdate?.update).toMatchObject({ entryId: 'kdbx:1111', provider: 'kdbx' })

    for (const locale of ['zh', 'en', 'ja', 'es', 'ko', 'ca'] as Locale[]) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        await Promise.resolve()
      })
      expect(container.textContent).toContain('KeePass SSO')
    }
    await act(async () => {
      usePrefsStore.setState({ locale: 'en' })
      await Promise.resolve()
    })

    await click(findButton(container, 'Disconnect')!)
    expect(requests).toContainEqual({ op: 'clearKdbx' })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps KeePass writes opt-in: toggle disabled while locked, sends setKdbxWritesEnabled once unlocked, and renders write audit labels in all locales', async () => {
    const requests: CredentialVaultRequest[] = []
    let kdbx: CredentialVaultStateView['kdbx'] = { configured: true, fileName: 'Team.kdbx', hasKeyFile: false, writesEnabled: false }
    let lockState: CredentialVaultStateView['lockState'] = 'locked'
    const auditLog: CredentialVaultStateView['auditLog'] = [
      { id: 'a1', timestampMs: 1, action: 'kdbx_write', provider: 'kdbx', entryName: 'SaaS', kdbxGroupPath: 'Root', kdbxMode: 'create', decision: 'verified' },
      { id: 'a2', timestampMs: 2, action: 'kdbx_write', provider: 'kdbx', entryName: 'SaaS', kdbxMode: 'update', decision: 'conflict' },
      { id: 'a3', timestampMs: 3, action: 'kdbx_write', provider: 'kdbx', entryName: 'SaaS', kdbxMode: 'update', decision: 'rolled_back' }
    ]
    const request = vi.fn<CredentialVaultBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'unlockKdbx') lockState = 'unlocked'
      if (req.op === 'setKdbxWritesEnabled') kdbx = { ...kdbx, writesEnabled: req.enabled }
      if (req.op === 'lock') lockState = 'locked'
      return baseView({
        lockState,
        ...(lockState === 'unlocked' ? { activeProvider: 'kdbx' as const } : {}),
        kdbx,
        auditLog,
        operationResult: { ok: true }
      })
    })
    await mount(request)

    expect(container.textContent).toContain('Allow approved writes to this database')
    expect(container.textContent).toContain('KeePass .kdbx (read-only)')
    expect(container.textContent).toContain('your .kdbx file is never modified.')
    const lockedToggle = findInput(container, 'data-kdbx-writes-toggle')!
    expect(lockedToggle.disabled).toBe(true)
    expect(container.textContent).toContain('Unlock this KeePass database to change write access.')

    await typeInto(findInput(container, 'data-kdbx-master-input')!, 'KdbxUiMaster!456')
    await click(findButton(container, 'Unlock KeePass')!)
    const unlockedToggle = findInput(container, 'data-kdbx-writes-toggle')!
    expect(unlockedToggle.disabled).toBe(false)

    await act(async () => {
      ;(unlockedToggle as unknown as { checked: boolean }).checked = true
      unlockedToggle.dispatchEvent(new Event('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(requests).toContainEqual({ op: 'setKdbxWritesEnabled', enabled: true })
    expect(container.textContent).not.toContain('KeePass .kdbx (read-only)')
    expect(container.textContent).not.toContain('your .kdbx file is never modified.')
    expect(container.textContent).toContain('Approved writes are enabled for this database')
    expect(container.textContent).not.toContain('KdbxUiMaster!456')

    expect(container.textContent).toContain('KeePass write')
    expect(container.textContent).toContain('Verified')
    expect(container.textContent).toContain('Conflict')
    expect(container.textContent).toContain('Rolled back')

    for (const locale of ['zh', 'en', 'ja', 'es', 'ko', 'ca'] as Locale[]) {
      await act(async () => {
        usePrefsStore.setState({ locale })
        await Promise.resolve()
      })
      expect(container.textContent).toContain('Team.kdbx')
      expect(container.textContent).not.toContain('KdbxUiMaster!456')
    }
    expect(consoleError).not.toHaveBeenCalled()
  })
})
