import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPATCH_CATEGORY_POLICIES,
  type DispatchAuditEntry,
  type DispatchMcpBridge,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchTunnelMode
} from '@shared/dispatchMcp'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { normalizeCloudflareAccessConfig } from '../../../../main/mcp/cloudflareAccess'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'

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
    getBoundingClientRect(): { x: number; y: number; top: number; left: number; right: number; bottom: number; width: number; height: number; toJSON: () => Record<string, never> } {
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
      while (cursor) { path.push(cursor); cursor = cursor.parentNode }
      for (const node of path) {
        event.currentTarget = node
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }
    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) { if (cursor === this) return true; cursor = cursor.parentNode }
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
  checked: boolean
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findButton(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.trim() === label)
    ?? allNodes(root).find((node) => node.nodeName === 'BUTTON' && node.textContent.includes(label))
}

function makeState(overrides: Partial<DispatchMcpStateView['config']> = {}, auditLog: DispatchAuditEntry[] = []): DispatchMcpStateView {
  return {
    config: {
      allowedTargets: [{ accountId: 'acc_grok_1', agentId: 'agent_1' }],
      confirmEachTask: true,
      categoryPolicies: { ...DEFAULT_DISPATCH_CATEGORY_POLICIES },
      hasToken: true,
      tokens: [],
      tunnelMode: 'off',
      publicTunnelOptIn: false,
      namedTunnel: { publicUrl: '', hasToken: false, persistent: true },
      cloudflareAccess: { enabled: false, teamDomain: '', audience: '' },
      ...overrides
    },
    runtime: { running: false },
    auditLog
  }
}

describe('DispatchMcpSettingsPanel named tunnel & Cloudflare Access UI (#245)', () => {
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
          id: 'bot_grok_1',
          name: 'Research Grok',
          emoji: '',
          description: '',
          platformId: 'grok',
          groupId: 'g1',
          accountIds: ['acc_grok_1'],
          activeAccountId: 'acc_grok_1',
          selectedAgentId: 'agent_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        } satisfies Bot
      ],
      accounts: {
        acc_grok_1: { id: 'acc_grok_1', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok User' } satisfies BotAccount
      },
      settingsOpen: true,
      settingsTab: 'dispatch-mcp'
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
    useBotStore.setState({ bots: originalBots, accounts: originalAccounts })
  })

  async function setInput(node: TestNode, value: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set
      setter?.call(node, value)
      node.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  async function click(node: TestNode) {
    await act(async () => {
      node.dispatchEvent(new Event('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it('selects Named domain, saves hostname + vault token, exposes configured MCP URL, and saves Cloudflare Access settings', async () => {
    const requests: DispatchMcpRequest[] = []
    let mode: DispatchTunnelMode = 'off'
    let publicUrl = ''
    let hasToken = false
    let access = { enabled: false, teamDomain: '', audience: '' }
    let runtimeError: string | undefined
    const audit: DispatchAuditEntry[] = [
      {
        id: 'aud_cf',
        timestampMs: 1_800_000_000_000,
        tokenId: 'tok_1',
        tokenLabel: 'ChatGPT Connector',
        accessIdentity: 'alice@example.com',
        clientAddress: '127.0.0.1',
        tool: 'list_agents',
        category: 'read',
        decision: 'allow',
        outcome: 'ok'
      }
    ]
    const snapshot = (): DispatchMcpStateView => ({
      ...makeState(
        {
          tunnelMode: mode,
          namedTunnel: { publicUrl, hasToken, persistent: true },
          cloudflareAccess: access
        },
        audit
      ),
      runtime: {
        running: false,
        tunnelMode: mode,
        ...(publicUrl ? { configuredMcpUrl: `${publicUrl}/mcp` } : {}),
        ...(runtimeError ? { error: runtimeError } : {})
      }
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      runtimeError = undefined
      if (req.op === 'setTunnelMode') mode = req.mode
      if (req.op === 'setNamedTunnelConfig') {
        publicUrl = req.publicUrl.replace(/\/$/, '')
        if (req.tunnelToken) hasToken = true
      }
      if (req.op === 'setCloudflareAccess') {
        try {
          access = normalizeCloudflareAccessConfig({
            enabled: req.enabled,
            teamDomain: req.teamDomain,
            audience: req.audience
          })
        } catch (err) {
          runtimeError = err instanceof Error ? err.message : String(err)
        }
      }
      return snapshot()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(container.textContent).toContain('Public tunnel & Cloudflare Access')
    expect(container.textContent).toContain('alice@example.com')

    const modeGroup = allNodes(container).find((n) => n.attributes['role'] === 'tablist' && n.attributes['aria-label'] === 'Tunnel mode')!
    const namedTab = allNodes(modeGroup).find((n) => n.nodeName === 'BUTTON' && n.attributes['data-tab'] === 'named')!
    await click(namedTab)
    expect(requests).toContainEqual({ op: 'setTunnelMode', mode: 'named' })

    const urlInput = allNodes(container).find((n) => n.attributes['data-named-url-input'] === 'true')!
    const tokenInput = allNodes(container).find((n) => n.attributes['data-named-token-input'] === 'true')!
    await setInput(urlInput, 'https://mcp.example.com')
    await setInput(tokenInput, 'secret-tunnel-token-fixture')
    await click(findButton(container, 'Save tunnel settings')!)
    expect(requests).toContainEqual({
      op: 'setNamedTunnelConfig',
      publicUrl: 'https://mcp.example.com',
      tunnelToken: 'secret-tunnel-token-fixture'
    })

    const readonlyUrl = allNodes(container).find((n) => n.nodeName === 'INPUT' && n.value === 'https://mcp.example.com/mcp')
    expect(readonlyUrl).toBeDefined()

    // Fresh setup: clicking On must reveal the form first without sending empty credentials.
    expect(allNodes(container).some((n) => n.attributes['data-access-team-input'] === 'true')).toBe(false)
    const accessGroup = allNodes(container).find((n) => n.attributes['role'] === 'tablist' && n.attributes['aria-label'] === 'Cloudflare Access verification')!
    const onTab = allNodes(accessGroup).find((n) => n.nodeName === 'BUTTON' && n.attributes['data-tab'] === 'on')!
    await click(onTab)
    expect(requests.filter((r) => r.op === 'setCloudflareAccess')).toEqual([])

    const teamInput = allNodes(container).find((n) => n.attributes['data-access-team-input'] === 'true')!
    const audInput = allNodes(container).find((n) => n.attributes['data-access-aud-input'] === 'true')!
    expect(teamInput).toBeDefined()
    expect(audInput).toBeDefined()

    // Invalid SSRF domain surfaces real validation error and keeps the form open.
    await setInput(teamInput, 'http://169.254.169.254/latest')
    await setInput(audInput, 'aud-tag-123')
    await click(findButton(container, 'Save Access settings')!)
    expect(container.textContent).toContain('HTTPS')
    expect(access.enabled).toBe(false)
    expect(allNodes(container).some((n) => n.attributes['data-access-team-input'] === 'true')).toBe(true)

    await setInput(teamInput, 'myteam.cloudflareaccess.com')
    await click(findButton(container, 'Save Access settings')!)
    expect(requests).toContainEqual({
      op: 'setCloudflareAccess',
      enabled: true,
      teamDomain: 'myteam.cloudflareaccess.com',
      audience: 'aud-tag-123'
    })
    expect(access).toEqual({ enabled: true, teamDomain: 'myteam.cloudflareaccess.com', audience: 'aud-tag-123' })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('selects Tailscale, renders detection states, opts into tailscale serve, and copies the tailnet MCP URL', async () => {
    const requests: DispatchMcpRequest[] = []
    const clipboardWrites: string[] = []
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async (text: string) => {
          clipboardWrites.push(text)
        })
      }
    })

    let mode: DispatchTunnelMode = 'off'
    let tailscaleConfig = { serveHttps: false, httpsPort: 443 }
    let tailscaleStatus: DispatchMcpStateView['tailscaleStatus'] = {
      cliInstalled: false,
      backendState: 'not_installed',
      canBind: false,
      serveAvailable: false
    }
    const configuredUrl = () =>
      tailscaleConfig.serveHttps && tailscaleStatus?.dnsName
        ? tailscaleConfig.httpsPort === 443
          ? `https://${tailscaleStatus.dnsName}/mcp`
          : `https://${tailscaleStatus.dnsName}:${tailscaleConfig.httpsPort}/mcp`
        : undefined

    const snapshot = (): DispatchMcpStateView => ({
      ...makeState({ tunnelMode: mode, tailscale: tailscaleConfig }),
      runtime: {
        running: false,
        tunnelMode: mode,
        ...(mode === 'tailscale' && configuredUrl() ? { configuredMcpUrl: configuredUrl() } : {})
      },
      tailscaleStatus
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'setTunnelMode') mode = req.mode
      if (req.op === 'refreshTailscaleStatus') {
        if (!tailscaleStatus?.cliInstalled) {
          tailscaleStatus = {
            cliInstalled: true,
            backendState: 'needs_login',
            rawBackendState: 'NeedsLogin',
            canBind: false,
            serveAvailable: false
          }
        } else {
          tailscaleStatus = {
            cliInstalled: true,
            backendState: 'running',
            rawBackendState: 'Running',
            tailscaleIpv4: '100.101.102.103',
            dnsName: 'my-mac.tail1234.ts.net',
            canBind: true,
            serveAvailable: true
          }
        }
      }
      if (req.op === 'setTailscaleConfig') {
        tailscaleConfig = {
          serveHttps: req.serveHttps ?? tailscaleConfig.serveHttps,
          httpsPort: req.httpsPort ?? tailscaleConfig.httpsPort
        }
      }
      return snapshot()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const modeGroup = allNodes(container).find((n) => n.attributes['role'] === 'tablist' && n.attributes['aria-label'] === 'Tunnel mode')!
    const tailscaleTab = allNodes(modeGroup).find((n) => n.nodeName === 'BUTTON' && n.attributes['data-tab'] === 'tailscale')!
    await click(tailscaleTab)
    expect(requests).toContainEqual({ op: 'setTunnelMode', mode: 'tailscale' })
    expect(container.textContent).toContain('Tailscale not detected')
    expect(allNodes(container).find((n) => n.attributes['data-tailscale-serve-toggle'] === 'true')?.disabled).toBe(true)

    // First refresh -> installed but not signed in.
    await click(allNodes(container).find((n) => n.attributes['data-tailscale-refresh'] === 'true')!)
    expect(requests).toContainEqual({ op: 'refreshTailscaleStatus' })
    expect(container.textContent).toContain('Tailscale is installed but not signed in')

    // Second refresh -> connected with tailnet IP + MagicDNS name.
    await click(allNodes(container).find((n) => n.attributes['data-tailscale-refresh'] === 'true')!)
    expect(container.textContent).toContain('Connected to Tailscale · 100.101.102.103')
    expect(container.textContent).toContain('my-mac.tail1234.ts.net')

    // Opt in to tailscale serve HTTPS.
    const serveToggle = allNodes(container).find((n) => n.attributes['data-tailscale-serve-toggle'] === 'true')!
    expect(serveToggle.disabled).toBe(false)
    await act(async () => {
      serveToggle.checked = true
      serveToggle.dispatchEvent(new Event('click', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(requests).toContainEqual({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 443 })

    const portInput = allNodes(container).find((n) => n.attributes['data-tailscale-port-input'] === 'true')!
    expect(portInput).toBeDefined()
    await setInput(portInput, '8443')
    await click(allNodes(container).find((n) => n.attributes['data-tailscale-save'] === 'true')!)
    expect(requests).toContainEqual({ op: 'setTailscaleConfig', serveHttps: true, httpsPort: 8443 })

    const urlInput = allNodes(container).find((n) => n.attributes['data-tailscale-url-input'] === 'true')!
    expect(urlInput.value).toBe('https://my-mac.tail1234.ts.net:8443/mcp')
    await click(allNodes(container).find((n) => n.attributes['data-tailscale-copy-url'] === 'true')!)
    expect(clipboardWrites).toContain('https://my-mac.tail1234.ts.net:8443/mcp')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('G3: labels interface-only 100.64.0.0/10 fallback as unverified when Tailscale CLI is missing', async () => {
    const tailscaleStatus: DispatchMcpStateView['tailscaleStatus'] = {
      cliInstalled: false,
      backendState: 'running',
      tailscaleIpv4: '100.101.102.103',
      canBind: true,
      serveAvailable: false
    }
    const request = vi.fn<DispatchMcpBridge['request']>(async () => ({
      ...makeState({ tunnelMode: 'tailscale', tailscale: { serveHttps: false, httpsPort: 443 } }),
      runtime: { running: false, tunnelMode: 'tailscale' },
      tailscaleStatus
    }))
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const statusEl = allNodes(container).find((n) => n.attributes['data-tailscale-status'] === 'unverified')
    expect(statusEl).toBeDefined()
    expect(container.textContent).toContain('100.64.0.0/10 interface detected (Tailscale CLI not found — unverified)')
    expect(container.textContent).not.toContain('Connected to Tailscale')
    expect(container.textContent).toContain('Binds only the detected 100.64.0.0/10 IP (100.101.102.103)')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('defaults to local-only, exposes an explicit public tunnel opt-in button, and surfaces a dismissible legacy migration notice', async () => {
    const requests: DispatchMcpRequest[] = []
    let mode: DispatchTunnelMode = 'off'
    let publicTunnelOptIn = false
    let legacyQuickTunnelNotice = true
    const snapshot = (): DispatchMcpStateView => ({
      ...makeState({
        tunnelMode: mode,
        publicTunnelOptIn,
        ...(legacyQuickTunnelNotice ? { legacyQuickTunnelNotice: true } : {})
      }),
      runtime: { running: false, tunnelMode: mode }
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'setTunnelMode') {
        mode = req.mode
        publicTunnelOptIn = req.mode === 'quick'
        legacyQuickTunnelNotice = false
      }
      if (req.op === 'dismissLegacyTunnelNotice') {
        legacyQuickTunnelNotice = false
      }
      return snapshot()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // Local-only by default with a clear legacy migration notice and explicit opt-in control.
    expect(container.textContent).toContain('Tunnel is off. Enabling the connector listens on 127.0.0.1 only')
    const notice = allNodes(container).find((n) => n.attributes['data-legacy-tunnel-notice'] === 'true')
    expect(notice).toBeDefined()
    expect(notice!.textContent).toContain('Public Cloudflare quick tunnels are now opt-in')
    const exposeBtn = allNodes(container).find((n) => n.attributes['data-expose-public-tunnel'] === 'true')
    expect(exposeBtn).toBeDefined()
    expect(exposeBtn!.textContent).toContain('Expose via public Cloudflare tunnel')

    // Dismissing the legacy notice persists via IPC without changing tunnel mode.
    const dismissNotice = allNodes(notice!).find(
      (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Dismiss'
    )
    expect(dismissNotice).toBeDefined()
    expect(dismissNotice!.attributes['title']).toBe('Dismiss')
    await click(dismissNotice!)
    expect(requests).toContainEqual({ op: 'dismissLegacyTunnelNotice' })
    expect(requests.some((r) => r.op === 'setTunnelMode')).toBe(false)
    expect(allNodes(container).some((n) => n.attributes['data-legacy-tunnel-notice'] === 'true')).toBe(false)
    expect(allNodes(container).some((n) => n.attributes['data-expose-public-tunnel'] === 'true')).toBe(true)

    // Clicking the explicit opt-in control requests quick tunnel mode (main process shows risk confirmation).
    await click(allNodes(container).find((n) => n.attributes['data-expose-public-tunnel'] === 'true')!)
    expect(requests).toContainEqual({ op: 'setTunnelMode', mode: 'quick' })
    expect(allNodes(container).some((n) => n.attributes['data-expose-public-tunnel'] === 'true')).toBe(false)
    expect(container.textContent).toContain('Public internet URL (https://….trycloudflare.com) protected by your Bearer token')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps the dismissed legacy migration notice hidden after Settings is closed and reopened', async () => {
    const requests: DispatchMcpRequest[] = []
    let legacyQuickTunnelNotice = true
    const snapshot = (): DispatchMcpStateView => ({
      ...makeState({
        tunnelMode: 'off',
        publicTunnelOptIn: false,
        ...(legacyQuickTunnelNotice ? { legacyQuickTunnelNotice: true } : {})
      }),
      runtime: { running: false, tunnelMode: 'off' }
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'dismissLegacyTunnelNotice') legacyQuickTunnelNotice = false
      return snapshot()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const notice = allNodes(container).find((n) => n.attributes['data-legacy-tunnel-notice'] === 'true')!
    expect(notice).toBeDefined()
    await click(allNodes(notice).find((n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === 'Dismiss')!)
    expect(requests).toContainEqual({ op: 'dismissLegacyTunnelNotice' })
    expect(requests.some((r) => r.op === 'setTunnelMode' || r.op === 'start')).toBe(false)
    expect(allNodes(container).some((n) => n.attributes['data-legacy-tunnel-notice'] === 'true')).toBe(false)

    // Full unmount + fresh mount simulates closing and reopening Settings.
    await act(async () => { root.unmount() })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(allNodes(container).some((n) => n.attributes['data-legacy-tunnel-notice'] === 'true')).toBe(false)
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('keeps Cloudflare Access visible and disableable when tunnel mode is off after legacy migration', async () => {
    const requests: DispatchMcpRequest[] = []
    let access = { enabled: true, teamDomain: 'legacyteam.cloudflareaccess.com', audience: 'legacy-aud-123' }
    const snapshot = (): DispatchMcpStateView => ({
      ...makeState({
        tunnelMode: 'off',
        publicTunnelOptIn: false,
        legacyQuickTunnelNotice: true,
        cloudflareAccess: access
      }),
      runtime: { running: false, tunnelMode: 'off' }
    })
    const request = vi.fn<DispatchMcpBridge['request']>(async (req) => {
      requests.push(req)
      if (req.op === 'setCloudflareAccess') {
        access = req.enabled
          ? normalizeCloudflareAccessConfig({ enabled: true, teamDomain: req.teamDomain, audience: req.audience })
          : { ...access, enabled: false }
      }
      return snapshot()
    })
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    const accessTablist = () =>
      allNodes(container).find(
        (n) => n.attributes['role'] === 'tablist' && n.attributes['aria-label'] === 'Cloudflare Access verification'
      )

    // Migrated legacy user (quick -> off) with Access still enabled must see the section and its Off control.
    expect(container.textContent).toContain('Tunnel is off.')
    expect(accessTablist()).toBeDefined()
    expect(allNodes(container).find((n) => n.attributes['data-access-team-input'] === 'true')?.value).toBe(
      'legacyteam.cloudflareaccess.com'
    )

    const offTab = allNodes(accessTablist()!).find((n) => n.nodeName === 'BUTTON' && n.attributes['data-tab'] === 'off')!
    await click(offTab)
    expect(requests).toContainEqual({
      op: 'setCloudflareAccess',
      enabled: false,
      teamDomain: 'legacyteam.cloudflareaccess.com',
      audience: 'legacy-aud-123'
    })
    expect(requests.some((r) => r.op === 'setTunnelMode')).toBe(false)
    expect(access.enabled).toBe(false)
    expect(accessTablist()).toBeUndefined()
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('hides Cloudflare Access when tunnel mode is off and Access is disabled', async () => {
    const request = vi.fn<DispatchMcpBridge['request']>(async () => ({
      ...makeState({ tunnelMode: 'off', cloudflareAccess: { enabled: false, teamDomain: '', audience: '' } }),
      runtime: { running: false, tunnelMode: 'off' }
    }))
    Object.assign(window, { electron: { dispatchMcp: { request } } })
    await act(async () => {
      root.render(createElement(DispatchMcpSettingsPanel))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(
      allNodes(container).some(
        (n) => n.attributes['role'] === 'tablist' && n.attributes['aria-label'] === 'Cloudflare Access verification'
      )
    ).toBe(false)
    expect(consoleError).not.toHaveBeenCalled()
  })
})
