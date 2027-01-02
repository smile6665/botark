import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { createServer, type Server as HttpServer } from 'node:http'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { parseDocument } from 'yaml'
import {
  MCP_USER_CANCELED_MESSAGE,
  WORKSPACE_CHANNEL,
  WORKSPACE_RULE_PROMPT_CHANNEL,
  WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL,
  type DetectedMcpConfig,
  type McpConfigScope,
  type McpServerConfigInput,
  type McpServerSource,
  type McpTransportType,
  type WorkspaceApprovalView,
  type WorkspaceOptimizeReport,
  type WorkspaceRequest,
  type WorkspaceRuleOpGroup,
  type WorkspaceRulePersistence,
  type WorkspaceRulePromptPayload,
  type WorkspaceRulePromptResponse,
  type WorkspaceServerView,
  type WorkspaceTool,
  type WorkspaceView
} from '@shared/workspace'
import { workspaceApprovalCopy } from '@shared/workspaceApprovalCopy'
import { createMutex } from '@shared/proxyPool'
import {
  getCredentialWorkspaceTools,
  runCredentialWorkspaceTool
} from '../credentials/credentialIpc'
import * as hermesStore from '../hermes/hermesStore'
import { proxyFetch } from '../proxyTransport'
import { writeJsonAtomic } from '../jsonFile'
import {
  allocateToolPrefix,
  findClaudeProjectEntries,
  normalizeServerInput,
  MAX_MCP_CONFIG_BYTES,
  parseHermesYamlMcpServers,
  parseMcpConfigObject,
  parseMcpConfigText,
  readMcpConfigFile,
  type ParsedMcpServer
} from './configParser'
import { sharedMcpJsonSchemaValidator } from './mcpValidator'
import {
  getMcpRegistryPath,
  isPersistedDirectoryTrusted,
  loadMcpRegistry,
  removePersistedScope,
  removePersistedServer,
  savePersistedServer,
  savePersistedServersBatch,
  saveScopeDirectory,
  setPersistedServerAutoStart
} from './mcpStore'
import { fileTools, projectFile, workspaceFile } from './workspaceFiles'
import {
  WORKSPACE_APPROVAL_AUDIT_FILE,
  WORKSPACE_RULES_FILE,
  WorkspaceApprovalAuditLog,
  WorkspaceApprovalRuleStore,
  workspaceToolOpGroup,
  type WorkspaceApprovalRule
} from './workspaceApprovalRules'
import { isKnownPeerRoom } from '../peersync/peerRoomProbe'
import { isKnownSlackRoom, onSlackRoomBound } from '../slack/slackRoomProbe'
import { getProjectStore } from '../projects/projectIpc'
import { setProjectToolReachProbe } from '../projects/projectReach'
import {
  isProjectTool,
  projectBotForScope,
  projectFileTools,
  projectTargetForScope,
  projectToolBase,
  type Project
} from '@shared/projects'

function ruleCopy(en: string, values?: unknown[]): string {
  const copy = workspaceApprovalCopy(en)
  return nativeDisplayCopy(copy.zh, copy.en, values)
}

/**
 * The project a Hermes 1:1 chat may reach without a workspace folder: only
 * 1:1 scopes, only an attached (or default) project its bot may use.
 */
function hermesProjectFor(scopeId: string): Project | undefined {
  return projectBotForScope(scopeId) ? scopeProject(scopeId) : undefined
}

setProjectToolReachProbe((scope) => Boolean(scopes.get(scope)?.endpoint?.configPath))

/**
 * Whether the room behind a scope mirrors to an outside audience: either a
 * persisted Slack binding (`slack-rooms.json`, survives restarts) or a room the
 * renderer last reported as external. Never throws.
 */
function knownExternalRoom(scopeId: string): boolean {
  if (isKnownSlackRoom(scopeId)) return true
  try {
    return getProjectStore().isExternalScope(scopeId)
  } catch {
    return false
  }
}

/**
 * Auto-approval rules exist only for local collaboration rooms: never the
 * global scope, never 1:1 chats, never PeerSync rooms, and never rooms mirrored
 * to an outside audience (Slack or an explicit `external` caller).
 */
function approvalRulesEligible(scopeId: string, external = false): boolean {
  if (external || scopeId === GLOBAL_SCOPE) return false
  if (projectTargetForScope(scopeId)?.kind !== 'room') return false
  if (isKnownPeerRoom(scopeId)) return false
  return !knownExternalRoom(scopeId)
}

const approvalRules = new WorkspaceApprovalRuleStore({
  filePath: () => join(dirname(getMcpRegistryPath()), WORKSPACE_RULES_FILE)
})
const approvalAudit = new WorkspaceApprovalAuditLog({
  filePath: () => join(dirname(getMcpRegistryPath()), WORKSPACE_APPROVAL_AUDIT_FILE)
})

const RULE_PROMPT_TIMEOUT_MS = 5 * 60_000
interface PendingRulePrompt {
  scopeId: string
  timer: ReturnType<typeof setTimeout>
  resolve: (response: WorkspaceRulePromptResponse) => void
}
const pendingRulePrompts = new Map<string, PendingRulePrompt>()

function cancelRulePrompts(scopeId?: string): void {
  for (const [promptId, pending] of pendingRulePrompts) {
    if (scopeId !== undefined && pending.scopeId !== scopeId) continue
    clearTimeout(pending.timer)
    pendingRulePrompts.delete(promptId)
    pending.resolve({ promptId, decision: 'cancel' })
  }
}

/** Ask the primary window to collect a rule definition; `undefined` when no renderer can receive it. */
function requestRulePrompt(
  win: BrowserWindow,
  payload: Omit<WorkspaceRulePromptPayload, 'promptId'>
): Promise<WorkspaceRulePromptResponse> | undefined {
  const send = win.webContents?.send
  if (typeof send !== 'function') return undefined
  const promptId = randomUUID()
  return new Promise<WorkspaceRulePromptResponse>((resolve) => {
    const timer = setTimeout(() => {
      pendingRulePrompts.delete(promptId)
      resolve({ promptId, decision: 'cancel' })
    }, RULE_PROMPT_TIMEOUT_MS)
    timer.unref?.()
    pendingRulePrompts.set(promptId, { scopeId: payload.scopeId, timer, resolve })
    try {
      const message: WorkspaceRulePromptPayload = { ...payload, promptId }
      send.call(win.webContents, WORKSPACE_RULE_PROMPT_CHANNEL, message)
    } catch {
      clearTimeout(timer)
      pendingRulePrompts.delete(promptId)
      resolve({ promptId, decision: 'cancel' })
    }
  })
}

/**
 * The project attached to (or defaulted for) a hub scope, if the calling bot
 * may use it; never throws. `anyBot` skips the bot list (owner views only).
 */
function scopeProject(
  scopeId: string,
  options: { external?: boolean; botId?: string; anyBot?: boolean } = {}
): Project | undefined {
  if (scopeId === GLOBAL_SCOPE) return undefined
  try {
    return getProjectStore().forScope(scopeId, { external: options.external, checkBot: !options.anyBot, botId: options.botId })
  } catch {
    return undefined
  }
}

const GLOBAL_SCOPE = '__global__'
const CONNECT_TIMEOUT_MS = process.env['VITEST'] ? 2_500 : 12_000
const LIST_TOOLS_TIMEOUT_MS = process.env['VITEST'] ? 4_000 : 15_000
const STDERR_RING_LIMIT = 4096
const GLOBAL_LAUNCH_DIRECTORY = homedir()
const HTTP_SESSION_CLOSE_TIMEOUT_MS = 1_500

type ClientTransport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport

interface WorkspaceEndpoint {
  server: HttpServer
  url: string
  token: string
  configPath?: string
  /** Serves only the scope's project tools: a Hermes 1:1 chat with no workspace folder. */
  projectOnly?: boolean
}

interface External {
  config: ParsedMcpServer
  source: McpServerSource
  envKeys: string[]
  headerKeys: string[]
  client?: Client
  transport?: ClientTransport
  launchDirectory?: string
  replacement?: Promise<void>
  resolvedTransport?: McpTransportType
  tools: WorkspaceTool[]
  lastError?: string
  generation: number
  closing?: Promise<void>
}

interface Binding {
  root?: string
  /** `dev:ino:birthtimeMs` of the bound folder, so a deleted-and-recreated path is a new binding. */
  rootIdentity?: string
  trusted: boolean
  revision: number
  servers: Map<string, External>
  endpoint?: WorkspaceEndpoint
  lastReport?: WorkspaceOptimizeReport
}

const globalServers = new Map<string, External>()
const scopes = new Map<string, Binding>()
const inFlightConnects = new Map<External, AbortController>()
const withStateLock = createMutex()
let hydrated = false
let persistedCount = 0
let registryGeneration = 0
const disposedScopes = new Set<string>()

function getOrCreateBinding(scopeId: string): Binding {
  let b = scopes.get(scopeId)
  if (!b) {
    b = { trusted: false, revision: 0, servers: new Map() }
    scopes.set(scopeId, b)
  }
  return b
}

function createExternal(
  config: ParsedMcpServer,
  source: McpServerSource,
  envKeys?: string[],
  headerKeys?: string[],
  lastError?: string
): External {
  return {
    config,
    source,
    envKeys: envKeys ?? (config.env ? Object.keys(config.env) : []),
    headerKeys: headerKeys ?? (config.headers ? Object.keys(config.headers) : []),
    tools: [],
    lastError,
    generation: 0
  }
}

function trackReplacement(ext: External, closing: Promise<void>): void {
  ext.replacement = closing
  void closing.then(() => {
    if (ext.replacement === closing) ext.replacement = undefined
  })
}

async function ensureHydrated(): Promise<void> {
  if (hydrated) return
  await withStateLock(async () => {
    if (hydrated) return
    const generation = registryGeneration
    const reg = await loadMcpRegistry()
    if (generation !== registryGeneration) throw new Error('工作区已关闭')
    persistedCount = reg.persistedCount
    for (const [name, item] of reg.globalServers) {
      if (!globalServers.has(name)) {
        globalServers.set(
          name,
          createExternal(item.config, item.source, item.envKeys, item.headerKeys, item.decryptError)
        )
      }
    }
    for (const [scopeId, stored] of reg.scopes) {
      const binding = getOrCreateBinding(scopeId)
      if (!binding.root && stored.directory) {
        binding.root = stored.directory
        binding.trusted = stored.trusted
      }
      for (const [name, item] of stored.servers) {
        if (!binding.servers.has(name)) {
          binding.servers.set(
            name,
            createExternal(item.config, item.source, item.envKeys, item.headerKeys, item.decryptError)
          )
        }
      }
    }
    hydrated = true
  })
}

interface EffectiveEntry {
  name: string
  prefix: string
  ext: External
  ownerScope: McpConfigScope
}

function effectiveEntries(scopeId: string, binding?: Binding): EffectiveEntry[] {
  const usedPrefixes = new Set<string>()
  const entries: EffectiveEntry[] = []

  if (scopeId === GLOBAL_SCOPE) {
    for (const [name, ext] of globalServers) {
      entries.push({
        name,
        prefix: allocateToolPrefix(name, usedPrefixes),
        ext,
        ownerScope: 'global'
      })
    }
    return entries
  }

  for (const [name, ext] of globalServers) {
    if (binding?.servers.has(name)) continue
    entries.push({
      name,
      prefix: allocateToolPrefix(name, usedPrefixes),
      ext,
      ownerScope: 'global'
    })
  }
  if (binding) {
    for (const [name, ext] of binding.servers) {
      entries.push({
        name,
        prefix: allocateToolPrefix(name, usedPrefixes),
        ext,
        ownerScope: 'scope'
      })
    }
  }
  return entries
}

function resolveTargetOwner(
  scopeId: string,
  requestedTarget?: McpConfigScope
): McpConfigScope {
  if (scopeId === GLOBAL_SCOPE) return 'global'
  return requestedTarget === 'global' ? 'global' : 'scope'
}

function findServerEntry(
  scopeId: string,
  name: string,
  requestedTarget?: McpConfigScope
): { ext: External; ownerScope: McpConfigScope; map: Map<string, External> } | undefined {
  if (scopeId === GLOBAL_SCOPE || requestedTarget === 'global') {
    const ext = globalServers.get(name)
    return ext ? { ext, ownerScope: 'global', map: globalServers } : undefined
  }
  const binding = scopes.get(scopeId)
  if (requestedTarget === 'scope') {
    const ext = binding?.servers.get(name)
    return ext && binding ? { ext, ownerScope: 'scope', map: binding.servers } : undefined
  }
  const scoped = binding?.servers.get(name)
  if (scoped && binding) return { ext: scoped, ownerScope: 'scope', map: binding.servers }
  const global = globalServers.get(name)
  return global ? { ext: global, ownerScope: 'global', map: globalServers } : undefined
}

function toServerView(entry: EffectiveEntry): WorkspaceServerView {
  const { name, ext, ownerScope } = entry
  return {
    name,
    running: !!ext.client,
    enabled: ext.config.enabled,
    autoStart: ext.config.autoStart === true,
    ...(ext.config.needsConfig ? { needsConfig: true } : {}),
    transport: ext.config.transport,
    ...(ext.resolvedTransport ? { resolvedTransport: ext.resolvedTransport } : {}),
    ...(ext.config.command !== undefined ? { command: ext.config.command } : {}),
    ...(ext.config.args !== undefined ? { args: ext.config.args } : {}),
    ...(ext.config.url !== undefined ? { url: ext.config.url } : {}),
    ...((ext.launchDirectory ?? ext.config.cwd) ? { cwd: ext.launchDirectory ?? ext.config.cwd } : {}),
    ...(ext.envKeys.length ? { envKeys: [...ext.envKeys] } : {}),
    ...(ext.headerKeys.length ? { headerKeys: [...ext.headerKeys] } : {}),
    toolCount: ext.tools.length,
    ...(ext.lastError ? { lastError: ext.lastError } : {}),
    source: ext.source,
    scope: ownerScope
  }
}

function view(
  scopeId: string,
  binding?: Binding,
  extras?: Partial<Pick<WorkspaceView, 'detectedConfigs' | 'lastReport' | 'canceled' | 'importedCount'>>,
  /**
   * The bot the tool list is for (its `botId` may be unknown, which fails a
   * project's bot list). Without it, a room listing is the owner's panel and
   * ignores the bot list; 1:1 scopes always use their own bot.
   */
  forBot?: { botId?: string }
): WorkspaceView {
  const entries = effectiveEntries(scopeId, binding)
  const externalTools = Array.from(advertisedTools(entries).values(), ({ tool }) => tool)
  const credentialTools = getCredentialWorkspaceTools()
  const projectTools = projectToolsFor(scopeId, forBot)
  const tools = binding?.root
    ? [...fileTools, ...projectTools, ...credentialTools, ...externalTools]
    : [...projectTools, ...credentialTools, ...externalTools]
  const rulesAvailable = approvalRulesEligible(scopeId)
  return {
    ...(binding?.root ? { directory: binding.root, trusted: binding.trusted } : {}),
    persistedCount,
    servers: entries.map(toServerView),
    tools,
    rememberedApprovals: rememberedApprovalsForScope(scopeId),
    approvalRules: rulesAvailable ? approvalRules.listForBinding(scopeId, binding?.root) : [],
    autoApprovalAudit: approvalAudit.listForScope(scopeId),
    approvalRulesAvailable: rulesAvailable,
    ...(extras?.detectedConfigs !== undefined ? { detectedConfigs: extras.detectedConfigs } : {}),
    ...(extras?.lastReport !== undefined || binding?.lastReport !== undefined
      ? { lastReport: extras?.lastReport ?? binding?.lastReport }
      : {}),
    ...(extras?.canceled !== undefined ? { canceled: extras.canceled } : {}),
    ...(extras?.importedCount !== undefined ? { importedCount: extras.importedCount } : {}),
    ...(binding?.endpoint?.configPath ? { hermesConnected: true } : {}),
    ...(binding?.endpoint?.configPath && binding.endpoint.projectOnly ? { hermesProjectOnly: true } : {})
  }
}

/** Project tools a bot on this scope may use (see {@link view} for `forBot`). */
function projectToolsFor(scopeId: string, forBot?: { botId?: string }): WorkspaceTool[] {
  const anyBot = !forBot && !projectBotForScope(scopeId)
  return scopeProject(scopeId, { botId: forBot?.botId, anyBot }) ? projectFileTools : []
}

function advertisedTools(entries: EffectiveEntry[]) {
  const aliases = new Map<string, { tool: WorkspaceTool; entry: EffectiveEntry; remoteName: string }>()
  for (const entry of entries) {
    for (const tool of entry.ext.tools) {
      const base = `${entry.prefix}__${tool.name}`
      let name = base
      for (let suffix = 2; aliases.has(name); suffix++) name = `${base}_${suffix}`
      aliases.set(name, { tool: { ...tool, name }, entry, remoteName: tool.name })
    }
  }
  return aliases
}

function isUserCanceledError(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)).includes(MCP_USER_CANCELED_MESSAGE)
}

async function persistServerAutoStart(
  ownerScope: McpConfigScope,
  scopeId: string,
  name: string,
  ext: External,
  autoStart: boolean
): Promise<void> {
  const current = ownerScope === 'global' ? globalServers.get(name) : scopes.get(scopeId)?.servers.get(name)
  if (current !== ext) return
  ext.config.autoStart = autoStart
  persistedCount = await setPersistedServerAutoStart({
    targetScope: ownerScope,
    scopeId,
    serverName: name,
    autoStart
  })
}

async function markStartedServersAutoStart(
  scopeId: string,
  candidates: Array<{ name: string; ext: External; ownerScope: McpConfigScope }>,
  startedServers: string[]
): Promise<void> {
  const started = new Set(startedServers)
  for (const candidate of candidates) {
    if (!started.has(candidate.name)) continue
    await persistServerAutoStart(candidate.ownerScope, scopeId, candidate.name, candidate.ext, true)
  }
}

const TOOL_APPROVALS_FILE = 'mcp-tool-approvals.json'
let toolApprovalsCache: Set<string> | null = null

type ApprovalKind = 'start' | 'mcp' | 'file'
type ApprovalDecision = 'once' | 'always' | 'already'

interface ParsedApprovalKey {
  kind: ApprovalKind
  scopeId: string
  ownerScope?: McpConfigScope
  serverName?: string
  tool?: string
  recipient?: string
  path?: string
}

function encodeApprovalPart(value: string): string {
  return encodeURIComponent(value)
}

function canonicalApprovalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalApprovalValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalApprovalValue(item)])
    )
  }
  return value
}

function approvalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalApprovalValue(value))).digest('hex')
}

function canonicalServerConfig(ext: External, cwd?: string): Record<string, unknown> {
  const config = ext.config
  let url = config.url
  if (url) {
    try {
      url = new URL(url).href
    } catch {
      /* keep the raw value if the URL is malformed */
    }
  }
  return {
    transport: config.transport,
    command: config.command,
    args: config.args ?? [],
    cwd: cwd ?? config.cwd ?? null,
    url: url ?? null,
    env: config.env ?? {},
    headers: config.headers ?? {}
  }
}

function parseApprovalKey(key: string): ParsedApprovalKey | undefined {
  const parts = key.split(':')
  if (parts[1] !== 'v2') return undefined
  try {
    if (parts[0] === 'start' && parts.length === 6) {
      const ownerScope = decodeURIComponent(parts[2]!)
      if (ownerScope !== 'global' && ownerScope !== 'scope') return undefined
      return {
        kind: 'start',
        ownerScope,
        serverName: decodeURIComponent(parts[3]!),
        scopeId: decodeURIComponent(parts[4]!)
      }
    }
    if (parts[0] === 'mcp' && parts.length === 8) {
      const ownerScope = decodeURIComponent(parts[2]!)
      if (ownerScope !== 'global' && ownerScope !== 'scope') return undefined
      return {
        kind: 'mcp',
        ownerScope,
        serverName: decodeURIComponent(parts[3]!),
        scopeId: decodeURIComponent(parts[4]!),
        tool: decodeURIComponent(parts[5]!),
        recipient: decodeURIComponent(parts[6]!)
      }
    }
    if (parts[0] === 'file' && parts.length === 6) {
      return {
        kind: 'file',
        scopeId: decodeURIComponent(parts[2]!),
        tool: decodeURIComponent(parts[3]!),
        path: decodeURIComponent(parts[4]!)
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function startApprovalKey(
  scopeId: string,
  ownerScope: McpConfigScope,
  name: string,
  ext: External,
  cwd?: string
): string {
  const digest = approvalHash({
    version: 2,
    kind: 'start',
    scopeId,
    ownerScope,
    serverName: name,
    server: canonicalServerConfig(ext, cwd)
  })
  return [
    'start',
    'v2',
    encodeApprovalPart(ownerScope),
    encodeApprovalPart(name),
    encodeApprovalPart(scopeId),
    digest
  ].join(':')
}

function toolApprovalKey(
  scopeId: string,
  entry: EffectiveEntry,
  tool: string,
  remoteName: string,
  recipient: string,
  args: Record<string, unknown>,
  cwd?: string
): string {
  const digest = approvalHash({
    version: 2,
    kind: 'mcp-tool',
    scopeId,
    ownerScope: entry.ownerScope,
    serverName: entry.name,
    server: canonicalServerConfig(entry.ext, cwd),
    tool,
    remoteName,
    recipient,
    args
  })
  return [
    'mcp',
    'v2',
    encodeApprovalPart(entry.ownerScope),
    encodeApprovalPart(entry.name),
    encodeApprovalPart(scopeId),
    encodeApprovalPart(tool),
    encodeApprovalPart(recipient),
    digest
  ].join(':')
}

async function fileApprovalKey(
  scopeId: string,
  root: string,
  tool: string,
  args: Record<string, unknown>
): Promise<string | undefined> {
  if (tool !== 'read' && tool !== 'list' && tool !== 'search') return undefined
  const rawPath = typeof args['path'] === 'string' ? args['path'] : ''
  const lexical = resolve(root, rawPath)
  if (!withinRoot(root, lexical)) return undefined
  let canonical: string
  try {
    canonical = await realpath(lexical)
  } catch {
    return undefined
  }
  if (!withinRoot(root, canonical)) return undefined
  const query = tool === 'search' && typeof args['query'] === 'string' ? args['query'] : undefined
  const digest = approvalHash({
    version: 2,
    kind: 'file',
    scopeId,
    root,
    tool,
    path: canonical,
    ...(query !== undefined ? { query } : {})
  })
  const rel = relative(root, canonical) || '.'
  const display = query !== undefined ? `${rel}?q=${query}` : rel
  return ['file', 'v2', encodeApprovalPart(scopeId), encodeApprovalPart(tool), encodeApprovalPart(display), digest].join(':')
}

function toolApprovalsPath(): string {
  return join(dirname(getMcpRegistryPath()), TOOL_APPROVALS_FILE)
}

function loadToolApprovals(): Set<string> {
  if (toolApprovalsCache) return toolApprovalsCache
  const set = new Set<string>()
  try {
    const raw: unknown = JSON.parse(readFileSync(toolApprovalsPath(), 'utf8'))
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string' && parseApprovalKey(item)) set.add(item)
      }
    }
  } catch {
    /* missing or invalid store starts empty */
  }
  toolApprovalsCache = set
  return set
}

function persistToolApprovals(set: Set<string>): void {
  try {
    writeJsonAtomic(toolApprovalsPath(), [...set], 0o600)
  } catch {
    /* best effort */
  }
}

function rememberToolApprovals(keys: readonly string[]): void {
  const set = loadToolApprovals()
  let changed = false
  for (const key of keys) {
    if (!set.has(key)) {
      set.add(key)
      changed = true
    }
  }
  if (changed) persistToolApprovals(set)
}

function removeToolApprovals(
  predicate: (key: string, info: ParsedApprovalKey) => boolean
): void {
  const set = loadToolApprovals()
  let changed = false
  for (const key of [...set]) {
    const info = parseApprovalKey(key)
    if (info && predicate(key, info)) {
      set.delete(key)
      changed = true
    }
  }
  if (changed) persistToolApprovals(set)
}

function invalidateServerApprovals(ownerScope: McpConfigScope, name: string): void {
  removeToolApprovals(
    (_key, info) =>
      (info.kind === 'start' || info.kind === 'mcp') &&
      info.ownerScope === ownerScope &&
      info.serverName === name
  )
}

function invalidateScopeApprovals(scopeId: string): void {
  removeToolApprovals((_key, info) => info.scopeId === scopeId)
  approvalRules.clearScope(scopeId)
  cancelRulePrompts(scopeId)
}

// Binding a room to Slack revokes every remembered approval and directory rule it held.
onSlackRoomBound((roomId) => invalidateScopeApprovals(roomId))

function clearAllApprovals(): void {
  const set = loadToolApprovals()
  if (set.size) {
    set.clear()
    persistToolApprovals(set)
  }
  approvalRules.clearAll()
  approvalAudit.clear()
  cancelRulePrompts()
}

function rememberedApprovalsForScope(scopeId: string): WorkspaceApprovalView[] {
  const views: WorkspaceApprovalView[] = []
  for (const key of loadToolApprovals()) {
    const info = parseApprovalKey(key)
    if (!info || info.scopeId !== scopeId) continue
    const entry: WorkspaceApprovalView = { id: key, kind: info.kind }
    if (info.ownerScope) entry.ownerScope = info.ownerScope
    if (info.serverName) entry.serverName = info.serverName
    if (info.tool) entry.tool = info.tool
    if (info.recipient) entry.recipient = info.recipient
    if (info.path) entry.path = info.path
    views.push(entry)
  }
  return views
}

async function approve(
  win: BrowserWindow,
  message: string,
  detail: string,
  rememberKeys?: readonly string[]
): Promise<ApprovalDecision> {
  const keys = rememberKeys ? Array.from(new Set(rememberKeys)) : []
  if (keys.length && keys.every((key) => loadToolApprovals().has(key))) return 'already'
  const buttons = [nativeDisplayCopy("取消", "Cancel"), nativeDisplayCopy("允许一次", "Allow once")]
  if (keys.length) buttons.push(nativeDisplayCopy("总是允许（不再询问）", "Always allow (don't ask again)"))
  const choice = await dialog.showMessageBox(win, { type: 'question', message, detail, buttons, defaultId: 0, cancelId: 0, noLink: true })
  if (choice.response === 1) return 'once'
  if (choice.response === 2 && keys.length) return 'always'
  throw new Error(MCP_USER_CANCELED_MESSAGE)
}

function rememberFileLabel(tool: string): string {
  if (tool === 'read') return ruleCopy('Always allow reading this file')
  if (tool === 'list') return ruleCopy('Always allow listing this folder')
  return ruleCopy('Always allow this exact search')
}

/** The requested path's folder and every parent up to the workspace root, nearest first. */
function ruleFolderChoices(rawPath: string, tool: string): { suggestedDir: string; ancestorDirs: string[] } {
  const slashed = (rawPath || '.').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  const segments = slashed.split('/').filter((segment) => segment && segment !== '.' && segment !== '..')
  const dirSegments = tool === 'list' || tool === 'search' ? segments : segments.slice(0, -1)
  const ancestorDirs: string[] = []
  for (let i = dirSegments.length; i >= 0; i--) {
    ancestorDirs.push(i ? dirSegments.slice(0, i).join('/') : '.')
  }
  return { suggestedDir: ancestorDirs[0] ?? '.', ancestorDirs }
}

/**
 * Create a directory rule after explicit user action. Any rule that includes
 * `write` requires a separate, clearly-worded native warning confirmation, so a
 * renderer can never enable automatic writes on its own.
 */
async function createApprovalRule(
  win: BrowserWindow,
  scopeId: string,
  input: {
    relativeDir: string
    ops: readonly WorkspaceRuleOpGroup[]
    persistence: WorkspaceRulePersistence
    external?: boolean
  }
): Promise<WorkspaceApprovalRule> {
  if (!approvalRulesEligible(scopeId, input.external === true)) {
    throw new Error('自动审批规则仅适用于本地协作群')
  }
  const binding = scopes.get(scopeId)
  if (!binding?.root) throw new Error('请先绑定工作区目录')
  const workspaceRoot = binding.root
  const ops = Array.from(new Set(input.ops))
  if (!ops.length || !ops.every((op) => op === 'read' || op === 'write')) {
    throw new Error('请至少选择一种操作')
  }
  if (input.persistence !== 'session' && input.persistence !== 'remembered') {
    throw new Error('未知的规则生效时长')
  }
  if (typeof input.relativeDir !== 'string' || input.relativeDir.length > 1024) {
    throw new Error('请选择工作区内的目录')
  }
  if (ops.includes('write')) {
    const displayDir = input.relativeDir.trim() || '.'
    const choice = await dialog.showMessageBox(win, {
      type: 'warning',
      message: ruleCopy('Allow automatic writes in this folder?'),
      detail: ruleCopy(
        'Folder: {0}\nWorkspace: {1}\n\nBots in this room will be able to create and modify files (write / patch) in this folder and its subfolders without asking each time. This never covers paths outside the workspace, shell tools, or credential tools, and symlinks cannot escape the folder.',
        [displayDir, workspaceRoot]
      ),
      buttons: [nativeDisplayCopy('取消', 'Cancel'), ruleCopy('Allow automatic writes')],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (choice.response !== 1) throw new Error(MCP_USER_CANCELED_MESSAGE)
    // The room or its binding may have changed while the warning was open.
    if (
      disposedScopes.has(scopeId) ||
      !approvalRulesEligible(scopeId, input.external === true) ||
      scopes.get(scopeId)?.root !== workspaceRoot
    ) {
      throw new Error('目录授权已变更')
    }
  }
  const revision = binding.revision
  return approvalRules.create(
    {
      scopeId,
      workspaceRoot,
      relativeDir: input.relativeDir,
      ops,
      persistence: input.persistence
    },
    () => {
      if (
        disposedScopes.has(scopeId) ||
        scopes.get(scopeId) !== binding ||
        binding.revision !== revision ||
        binding.root !== workspaceRoot ||
        !approvalRulesEligible(scopeId, input.external === true)
      ) {
        throw new Error('目录授权已变更')
      }
    }
  )
}

type FileApprovalOutcome =
  | { kind: 'once' }
  | { kind: 'remember-file'; key: string }
  | { kind: 'rule'; rule: WorkspaceApprovalRule }

async function approveWorkspaceFile(
  win: BrowserWindow,
  opts: {
    scopeId: string
    boundRoot: string
    tool: string
    args: Record<string, unknown>
    recipient: string
    allowRules: boolean
    assertScope: () => void
  }
): Promise<FileApprovalOutcome> {
  const { scopeId, boundRoot, tool, args, recipient, assertScope } = opts
  const rawPath = typeof args['path'] === 'string' ? args['path'] : ''
  let offerRule = opts.allowRules
  for (;;) {
    const rememberKey = await fileApprovalKey(scopeId, boundRoot, tool, args)
    assertScope()
    if (rememberKey && loadToolApprovals().has(rememberKey)) return { kind: 'once' }
    const buttons = [nativeDisplayCopy('取消', 'Cancel'), nativeDisplayCopy('允许一次', 'Allow once')]
    if (rememberKey) buttons.push(rememberFileLabel(tool))
    const ruleButtonIndex = offerRule ? buttons.length : -1
    if (offerRule) buttons.push(ruleCopy('Set rule for this directory…'))
    const choice = await dialog.showMessageBox(win, {
      type: 'question',
      message: nativeDisplayCopy('{0} 请求使用 {1}', '{0} is requesting permission to use {1}', [recipient, tool]),
      detail: nativeDisplayCopy('目录：{0}\n参数：{1}', 'Directory: {0}\nArguments: {1}', [boundRoot, JSON.stringify(args, null, 2)]),
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    assertScope()
    if (choice.response === 1) return { kind: 'once' }
    if (choice.response === 2 && rememberKey) return { kind: 'remember-file', key: rememberKey }
    if (ruleButtonIndex >= 0 && choice.response === ruleButtonIndex) {
      const { suggestedDir, ancestorDirs } = ruleFolderChoices(rawPath, tool)
      const pending = requestRulePrompt(win, {
        scopeId,
        workspaceRoot: boundRoot,
        tool,
        requestedPath: rawPath || '.',
        suggestedDir,
        ancestorDirs,
        recipient
      })
      if (!pending) {
        offerRule = false
        continue
      }
      const response = await pending
      assertScope()
      if (response.decision === 'save') {
        try {
          const rule = await createApprovalRule(win, scopeId, {
            relativeDir: response.relativeDir,
            ops: response.ops,
            persistence: response.persistence
          })
          assertScope()
          const opGroup = workspaceToolOpGroup(tool)
          if (opGroup && rule.ops.includes(opGroup)) {
            const covers = await approvalRules.match({ scopeId, workspaceRoot: boundRoot, opGroup, rawPath })
            assertScope()
            if (covers) return { kind: 'rule', rule: covers }
          }
        } catch (error) {
          if (!isUserCanceledError(error)) throw error
        }
      }
      // Cancelled or the saved rule does not cover this call: ask again (default deny).
      continue
    }
    throw new Error(MCP_USER_CANCELED_MESSAGE)
  }
}

const rootChangeListeners = new Set<(scopeId: string) => void>()

export function onWorkspaceRootChanged(listener: (scopeId: string) => void): () => void {
  rootChangeListeners.add(listener)
  return () => {
    rootChangeListeners.delete(listener)
  }
}

function notifyWorkspaceRootChanged(scopeId: string): void {
  for (const listener of rootChangeListeners) {
    try {
      listener(scopeId)
    } catch {
      /* ignore listener errors */
    }
  }
}

/**
 * The workspace root bound to a scope, if any. The workspace portal uses it
 * to serve the same directory the `[TOOL]` protocol would reach.
 */
export function workspaceRootFor(scopeId: string): string | undefined {
  const binding = scopes.get((scopeId || '').trim() || GLOBAL_SCOPE)
  return binding?.root
}

/**
 * Same as {@link workspaceRootFor} but waits for the persisted scope state to
 * be loaded first, so a caller that runs right after startup still sees the
 * directory the user bound earlier.
 */
export async function resolveWorkspaceRootFor(scopeId: string): Promise<string | undefined> {
  await ensureHydrated()
  return workspaceRootFor(scopeId)
}

async function invoke(
  win: BrowserWindow,
  scopeId: string,
  tool: string,
  args: Record<string, unknown>,
  recipient: string,
  caller?: { botId?: string; accountId?: string; external?: boolean }
): Promise<string | CallToolResult> {
  await ensureHydrated()
  if (disposedScopes.has(scopeId)) throw new Error('工作区已关闭')
  if (isProjectTool(tool)) {
    return invokeProjectTool(win, scopeId, tool, args, recipient, caller?.external === true, caller?.botId)
  }
  const credentialResult = await runCredentialWorkspaceTool(scopeId, tool, args, caller, recipient)
  if (credentialResult !== undefined) return credentialResult
  const binding = scopes.get(scopeId)
  const bindingRevision = binding?.revision
  const registryRevision = registryGeneration
  const assertScope = () => {
    if (registryGeneration !== registryRevision || disposedScopes.has(scopeId) || scopes.get(scopeId) !== binding ||
      binding?.revision !== bindingRevision) throw new Error('目录授权已变更')
  }
  if (fileTools.some((fileTool) => fileTool.name === tool)) {
    if (!binding?.root) throw new Error('请选择工作区')
    const boundRoot = binding.root
    const external = caller?.external === true || knownExternalRoom(scopeId)
    const rawPath = typeof args['path'] === 'string' ? args['path'] : ''
    const opGroup = workspaceToolOpGroup(tool)
    const rulesAllowed = approvalRulesEligible(scopeId, external)

    const runUnderRule = async (rule: WorkspaceApprovalRule): Promise<string> => {
      const assertRuleAndScope = () => {
        assertScope()
        if (!approvalRules.getActive(scopeId, rule.id, boundRoot)) throw new Error('目录授权已变更')
      }
      assertRuleAndScope()
      try {
        const output = await workspaceFile(boundRoot, tool, args, assertRuleAndScope)
        approvalAudit.record({ scopeId, ruleId: rule.id, tool, path: rawPath || '.', recipient, outcome: 'ok' })
        return output
      } catch (error) {
        approvalAudit.record({ scopeId, ruleId: rule.id, tool, path: rawPath || '.', recipient, outcome: 'error' })
        throw error
      }
    }

    if (opGroup && rulesAllowed) {
      const matched = await approvalRules.match({ scopeId, workspaceRoot: boundRoot, opGroup, rawPath })
      assertScope()
      if (matched) return runUnderRule(matched)
    }

    const decision = await approveWorkspaceFile(win, {
      scopeId,
      boundRoot,
      tool,
      args,
      recipient,
      allowRules: rulesAllowed,
      assertScope
    })
    assertScope()
    if (decision.kind === 'remember-file') rememberToolApprovals([decision.key])
    if (decision.kind === 'rule') return runUnderRule(decision.rule)
    return workspaceFile(boundRoot, tool, args, assertScope)
  }

  const target = advertisedTools(effectiveEntries(scopeId, binding)).get(tool)
  if (!target) throw new Error('工具不可用')
  const { entry, remoteName } = target
  const clientAtStart = entry.ext.client
  if (!clientAtStart) throw new Error('MCP 服务已停止')
  const approvalKey = toolApprovalKey(
    scopeId,
    entry,
    tool,
    remoteName,
    recipient,
    args,
    entry.ext.launchDirectory ?? entry.ext.config.cwd
  )

  const decision = await approve(
    win,
    nativeDisplayCopy('{0} 请求使用 {1}', '{0} is requesting permission to use {1}', [recipient, tool]),
    [
      nativeDisplayCopy('服务：{0}', 'Server: {0}', [entry.name]),
      ...(entry.ext.launchDirectory ? [nativeDisplayCopy('目录：{0}', 'Directory: {0}', [entry.ext.launchDirectory])] : []),
      nativeDisplayCopy('参数：{0}', 'Arguments: {0}', [JSON.stringify(args, null, 2)])
    ].join('\n'),
    [approvalKey]
  )
  assertScope()
  const latest = advertisedTools(effectiveEntries(scopeId, binding)).get(tool)
  if (latest?.entry.ext !== entry.ext || latest.remoteName !== remoteName || entry.ext.client !== clientAtStart) {
    throw new Error('MCP 服务已停止或配置已变更')
  }
  if (decision === 'always') rememberToolApprovals([approvalKey])

  return await clientAtStart.callTool({ name: remoteName, arguments: args }) as CallToolResult
}

/**
 * Project tools. The owner added the folders and attached the project, so
 * list/read/search run without a card — except when the room mirrors to an
 * outside audience. Writes always show the existing approval card and are
 * never remembered.
 */
async function invokeProjectTool(
  win: BrowserWindow,
  scopeId: string,
  tool: string,
  args: Record<string, unknown>,
  recipient: string,
  external: boolean,
  botId: string | undefined
): Promise<string> {
  // 1:1 chat scopes name their bot; rooms rely on the caller. An unknown bot fails a bot list.
  // Callers that cannot say (Hermes over MCP) still get a room's known outside audience.
  external ||= knownExternalRoom(scopeId)
  const options = { external, botId: projectBotForScope(scopeId) ?? botId }
  const project = scopeProject(scopeId, options)
  if (!project) throw new Error('No project is attached to this chat')
  const base = projectToolBase(tool)
  const sources = project.sources
  const assertProject = () => {
    const current = scopeProject(scopeId, options)
    if (!current || current.id !== project.id || current.sources !== sources) throw new Error('Project changed during the request')
    if (disposedScopes.has(scopeId)) throw new Error('工作区已关闭')
  }
  // Only these read the project. Anything else (write, patch, or any later edit or delete) asks.
  const readOnly = base === 'list' || base === 'read' || base === 'search'
  if (!readOnly || external) {
    await approve(
      win,
      nativeDisplayCopy('{0} 请求使用 {1}', '{0} is requesting permission to use {1}', [recipient, tool]),
      nativeDisplayCopy('项目：{0}\n参数：{1}', 'Project: {0}\nArguments: {1}', [project.name, JSON.stringify(args, null, 2)])
    )
    assertProject()
  }
  return projectFile(sources, base, args, assertProject)
}

function toolResultText(result: string | CallToolResult): string {
  if (typeof result === 'string') return result
  const text = JSON.stringify(result.structuredContent !== undefined || result.isError !== undefined ? result : result.content)
  return text.length > 96000 ? text.slice(0, 96000) + '\n… (result truncated)' : text
}

class StderrRingBuffer {
  private buf = ''
  append(chunk: Buffer | string) {
    const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (!s) return
    this.buf += s
    if (this.buf.length > STDERR_RING_LIMIT) {
      this.buf = this.buf.slice(this.buf.length - STDERR_RING_LIMIT)
    }
  }
  text(): string {
    return this.buf.trim()
  }
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function createFetchForUrl(rawUrl: string): typeof fetch {
  if (isLoopbackUrl(rawUrl)) return fetch
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    return proxyFetch(undefined, target, init)
  }) as typeof fetch
}

function shouldFallbackToSse(err: unknown): boolean {
  if (err instanceof StreamableHTTPError) {
    if (err.code === 401 || err.code === 403) return false
    return err.code === 400 || err.code === 404 || err.code === 405 || err.code === 406 || err.code === 501 || err.code === -1
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (/\b(401|403|unauthorized|forbidden)\b/i.test(msg)) return false
  return /\b(400|404|405|406|501)\b|content-type|text\/event-stream|invalid content type/i.test(msg)
}

function formatMcpError(err: unknown, stderrText?: string): string {
  const base = err instanceof Error ? err.message : String(err)
  const tail = stderrText?.trim()
  if (!tail) return base
  if (base.includes(tail)) return base
  return `${base}\n[stderr] ${tail}`
}

async function safeCloseClient(client: Client | undefined, transport?: ClientTransport): Promise<void> {
  if (!client) return
  if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        transport.terminateSession(),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, HTTP_SESSION_CLOSE_TIMEOUT_MS) })
      ])
    } catch {
      // Closing the transport below also aborts a stalled DELETE.
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    await client.close()
  } catch {
    /* preserve primary error */
  }
}

function launchDirectory(ownerScope: McpConfigScope, ext: External, binding?: Binding): string | undefined {
  if (!ext.config.command) return undefined
  const root = ownerScope === 'scope' ? binding?.root ?? GLOBAL_LAUNCH_DIRECTORY : GLOBAL_LAUNCH_DIRECTORY
  return resolve(root, ext.config.cwd || '.')
}

function describeServerTarget(config: ParsedMcpServer, cwd?: string): string {
  if (config.command) {
    return nativeDisplayCopy(
      '以当前用户身份运行本地程序：{0} {1}\n目录：{2}\n该程序可以访问当前用户可访问的文件。',
      'Run a local program as the current user: {0} {1}\nDirectory: {2}\nThis program can access any file the current user can access.',
      [config.command, JSON.stringify(config.args ?? []), cwd]
    )
  }
  return nativeDisplayCopy('连接 {0}', 'Connect to {0}', [new URL(config.url!).origin])
}

async function connectWithTimeout(
  client: Client,
  transport: ClientTransport,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('MCP 连接已取消')
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('MCP 连接超时或已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    client
      .connect(transport, { signal, timeout: CONNECT_TIMEOUT_MS })
      .then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
  })
}

async function startExternal(
  ownerScope: McpConfigScope,
  scopeId: string,
  name: string,
  ext: External,
  win: BrowserWindow,
  approval?: () => Promise<ApprovalDecision>
): Promise<void> {
  const binding = scopes.get(scopeId)
  const scopeRevision = binding?.revision
  const isRegistered = () => ownerScope === 'global'
    ? globalServers.get(name) === ext
    : binding !== undefined && scopes.get(scopeId) === binding && binding.revision === scopeRevision &&
      binding.servers.get(name) === ext
  if (disposedScopes.has(scopeId) || !isRegistered()) throw new Error('MCP 服务已停止或配置已变更')
  if (ext.client) return
  if (ext.config.needsConfig) {
    const errMsg = `MCP 服务「${name}」存在未填写的环境变量或密钥，请先编辑配置`
    ext.lastError = errMsg
    throw new Error(errMsg)
  }

  if (inFlightConnects.has(ext)) {
    throw new Error(`MCP 服务「${name}」正在启动中，请稍候`)
  }

  const gen = ++ext.generation
  const ac = new AbortController()
  const cwd = launchDirectory(ownerScope, ext, binding)
  const startKey = startApprovalKey(scopeId, ownerScope, name, ext, cwd)
  inFlightConnects.set(ext, ac)
  const assertStarting = () => {
    ac.signal.throwIfAborted()
    if (ext.generation !== gen || !isRegistered() || disposedScopes.has(scopeId)) {
      throw new Error('服务启动已被中止')
    }
  }

  try {
    if (ext.replacement) await ext.replacement
    if (ext.closing) await ext.closing
    assertStarting()
    const decision = approval
      ? await approval()
      : await approve(
          win,
          nativeDisplayCopy('启动 MCP 服务 {0}', 'Start MCP server {0}', [name]),
          describeServerTarget(ext.config, cwd),
          [startKey]
        )
    assertStarting()
    if (decision === 'always') rememberToolApprovals([startKey])

    const timeoutTimer = setTimeout(() => {
      ac.abort(new Error(`MCP 连接超时（${CONNECT_TIMEOUT_MS / 1000}s）`))
    }, CONNECT_TIMEOUT_MS)

    const stderrRing = new StderrRingBuffer()
    let client = new Client({ name: 'BotArk', version: '1' })
    let transport: ClientTransport | undefined
    let usedTransport: McpTransportType = 'stdio'
    let transportClosed = false
    const watchClose = (target: Client) => {
      target.onclose = () => {
        transportClosed = true
        if (ext.client === target) {
          ext.client = undefined
          ext.transport = undefined
          ext.tools = []
          ext.resolvedTransport = undefined
          const tail = stderrRing.text()
          if (tail && !ext.lastError) ext.lastError = `[stderr] ${tail}`
        }
      }
    }
    watchClose(client)

    try {
      if (ext.config.command) {
        usedTransport = 'stdio'
        transport = new StdioClientTransport({
          command: ext.config.command,
          args: ext.config.args,
          cwd,
          env: ext.config.env
            ? { ...getDefaultEnvironment(), ...ext.config.env }
            : getDefaultEnvironment(),
          stderr: 'pipe'
        })
        transport.stderr?.on('data', (chunk: Buffer | string) => stderrRing.append(chunk))
        await connectWithTimeout(client, transport, ac.signal)
      } else if (ext.config.url) {
        const targetUrl = ext.config.url
        const customFetch = createFetchForUrl(targetUrl)
        const requestInit = ext.config.headers ? { headers: ext.config.headers } : undefined

        if (ext.config.transport === 'sse') {
          usedTransport = 'sse'
          transport = new SSEClientTransport(new URL(targetUrl), {
            requestInit,
            fetch: customFetch
          })
          await connectWithTimeout(client, transport, ac.signal)
        } else if (ext.config.transport === 'streamable-http') {
          usedTransport = 'streamable-http'
          transport = new StreamableHTTPClientTransport(new URL(targetUrl), {
            requestInit,
            fetch: customFetch
          })
          await connectWithTimeout(client, transport, ac.signal)
        } else {
          usedTransport = 'streamable-http'
          transport = new StreamableHTTPClientTransport(new URL(targetUrl), {
            requestInit,
            fetch: customFetch
          })
          try {
            await connectWithTimeout(client, transport, ac.signal)
          } catch (firstErr) {
            if (ac.signal.aborted || !shouldFallbackToSse(firstErr)) {
              throw firstErr
            }
            await safeCloseClient(client, transport)
            assertStarting()
            client = new Client({ name: 'BotArk', version: '1' })
            transportClosed = false
            watchClose(client)
            usedTransport = 'sse'
            transport = new SSEClientTransport(new URL(targetUrl), {
              requestInit,
              fetch: customFetch
            })
            await connectWithTimeout(client, transport, ac.signal)
          }
        }
      } else {
        throw new Error(`无效的 MCP 配置（${name}）：缺少 command 或 url`)
      }

      clearTimeout(timeoutTimer)
      assertStarting()

      const tools: WorkspaceTool[] = []
      const caps = client.getServerCapabilities()
      if (caps?.tools) {
        let cursor: string | undefined
        const cursors = new Set<string>()
        do {
          const page = await client.listTools(
            { cursor },
            { signal: ac.signal, timeout: LIST_TOOLS_TIMEOUT_MS }
          )
          assertStarting()
          tools.push(...page.tools)
          cursor = page.nextCursor
          if (cursor && cursors.has(cursor)) throw new Error('MCP 工具列表重复返回相同游标')
          if (cursor) cursors.add(cursor)
        } while (cursor)
      }

      assertStarting()
      if (transportClosed) throw new Error('MCP 服务在启动时关闭')

      ext.client = client
      ext.transport = transport
      ext.launchDirectory = cwd
      ext.tools = tools
      ext.resolvedTransport = usedTransport
      ext.lastError = undefined

      client.onerror = (err) => {
        if (ext.client === client) {
          ext.lastError = formatMcpError(err, stderrRing.text())
        }
      }
    } catch (err) {
      await safeCloseClient(client, transport)
      const formatted = formatMcpError(err, stderrRing.text())
      if (ext.generation === gen && isRegistered()) ext.lastError = formatted
      throw new Error(formatted)
    } finally {
      clearTimeout(timeoutTimer)
    }
  } finally {
    if (inFlightConnects.get(ext) === ac) {
      inFlightConnects.delete(ext)
    }
  }
}

async function stopExternal(ext: External): Promise<void> {
  ext.generation++
  inFlightConnects.get(ext)?.abort(new Error('服务已停止'))
  inFlightConnects.delete(ext)
  const client = ext.client
  const transport = ext.transport
  ext.client = undefined
  ext.transport = undefined
  ext.tools = []
  ext.resolvedTransport = undefined
  if (!client) return ext.closing ?? ext.replacement
  const closing = safeCloseClient(client, transport)
  ext.closing = closing
  try {
    await closing
  } finally {
    if (ext.closing === closing) ext.closing = undefined
  }
}

function readHermesConfigForCleanup(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = fstatSync(fd)
    const { size } = info
    if (size > MAX_MCP_CONFIG_BYTES || !info.isFile()) throw new Error('Invalid Hermes config')
    const data = Buffer.allocUnsafe(size + 1)
    let offset = 0
    while (offset < data.length) {
      const bytes = readSync(fd, data, offset, data.length - offset, offset)
      if (!bytes) break
      offset += bytes
    }
    if (offset > size) throw new Error('Hermes config changed while reading')
    return data.toString('utf8', 0, offset)
  } finally {
    closeSync(fd)
  }
}

function writeHermesConfig(path: string, contents: string): void {
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, contents, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}

function closeEndpoint(endpoint: WorkspaceEndpoint): void {
  endpoint.server.close()
  endpoint.server.closeAllConnections()
  if (!endpoint.configPath) return
  try {
    const key = ['mcp_servers', 'botark_workspace']
    const doc = parseDocument(readHermesConfigForCleanup(endpoint.configPath))
    if (doc.errors.length || doc.getIn([...key, 'url']) !== endpoint.url ||
      doc.getIn([...key, 'headers', 'Authorization']) !== 'Bearer ' + endpoint.token) return
    doc.deleteIn(key)
    writeHermesConfig(endpoint.configPath, doc.toString())
  } catch {
    // The caller may have moved, removed, or replaced the YAML file.
  }
}

async function disposeBinding(binding: Binding): Promise<void> {
  binding.revision++
  if (binding.endpoint) closeEndpoint(binding.endpoint)
  binding.endpoint = undefined
  await Promise.all(Array.from(binding.servers.values(), stopExternal))
}

async function startEndpoint(scopeId: string, win: BrowserWindow, projectOnly = false): Promise<WorkspaceEndpoint> {
  const token = randomBytes(32).toString('base64url')
  // Hermes cannot say which bot it is. A 1:1 scope names it; a room endpoint lists project
  // tools as an unknown bot, which a project's bot list refuses (calls check the same way).
  const caller = { botId: projectBotForScope(scopeId) }
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.headers.authorization !== 'Bearer ' + token || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    const server = new Server(
      { name: 'botark-workspace', version: '1' },
      { capabilities: { tools: {} }, jsonSchemaValidator: sharedMcpJsonSchemaValidator() }
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: projectOnly ? projectToolsFor(scopeId, caller) : view(scopeId, scopes.get(scopeId), undefined, caller).tools
    }))
    server.setRequestHandler(CallToolRequestSchema, async (call) => {
      try {
        // A project-only endpoint never reaches workspace files, credentials, or other MCP servers.
        if (projectOnly && !isProjectTool(call.params.name)) throw new Error('Only project tools are available here')
        const result = await invoke(win, scopeId, call.params.name, call.params.arguments ?? {}, 'Hermes')
        return typeof result === 'string' ? { content: [{ type: 'text', text: result }] } : result
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: String(e) }] }
      }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject)
      http.listen(0, '127.0.0.1', resolve)
    })
  } catch (error) {
    http.close()
    throw error
  }
  const address = http.address()
  if (!address || typeof address === 'string') {
    http.close()
    throw new Error('MCP listener unavailable')
  }
  return { server: http, token, url: `http://127.0.0.1:${address.port}/mcp` }
}

function getHermesHome(): string {
  return process.env['HERMES_HOME']?.trim() || join(homedir(), '.hermes')
}

async function connectHermes(
  win: BrowserWindow,
  scopeId: string,
  binding: Binding,
  accountId: string,
  configPath?: string
): Promise<boolean> {
  const root = binding.root
  const revision = binding.revision
  // Without a workspace folder, a 1:1 chat with an attached project gets a project-only endpoint.
  const project = root ? undefined : hermesProjectFor(scopeId)
  const projectOnly = !root
  const assertBinding = () => {
    if (scopes.get(scopeId) !== binding || binding.revision !== revision) throw new Error('目录授权已变更')
    if (projectOnly && (binding.root || hermesProjectFor(scopeId)?.id !== project?.id)) throw new Error('Project changed during the request')
  }
  if (!root && !project) throw new Error('请先选择工作区目录')
  const account = hermesStore.getHermesAccount(accountId)
  if (!account || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(account.baseUrl).hostname)) {
    throw new Error('Loopback MCP 需要同机 Hermes 网关')
  }
  let targetPath = configPath?.trim()
  if (!targetPath) {
    const defaultYaml = join(getHermesHome(), 'config.yaml')
    const pick = await dialog.showOpenDialog(win, {
      title: nativeDisplayCopy("选择此 Hermes 实例的 config.yaml", "Choose the config.yaml for this Hermes instance"),
      defaultPath: existsSync(defaultYaml) ? defaultYaml : undefined,
      properties: ['openFile'],
      filters: [{ name: 'Hermes YAML', extensions: ['yaml', 'yml'] }]
    })
    if (pick.canceled) return false
    targetPath = pick.filePaths[0]!
  }
  const path = await realpath(targetPath)
  const original = await readMcpConfigFile(path)
  const config = parseDocument(original)
  if (config.errors.length) throw new Error('配置文件不是有效 YAML')
  if (root) {
    await approve(
      win,
      nativeDisplayCopy('将本地工作区接入 Hermes', 'Connect the local workspace to Hermes'),
      nativeDisplayCopy('{0}\nmcp_servers.botark_workspace 将指向 {1}。重新加载 Hermes 配置后生效。',
        '{0}\nmcp_servers.botark_workspace will point to {1}. Reload the Hermes configuration to apply this change.', [path, root])
    )
  } else {
    await approve(
      win,
      nativeDisplayCopy('将项目文件接入 Hermes', 'Connect project files to Hermes'),
      nativeDisplayCopy(
        '{0}\nmcp_servers.botark_workspace 将只提供项目“{1}”中添加的文件夹和文件。读取无需确认，写入每次都会询问；密钥类文件始终被拒绝。重新加载 Hermes 配置后生效。',
        '{0}\nmcp_servers.botark_workspace will serve only the folders and files added to the project "{1}". Reads need no approval, every write asks, and secret files are always refused. Reload the Hermes configuration to apply this change.',
        [path, project!.name]
      )
    )
  }
  await withStateLock(async () => {
    assertBinding()
    const previous = binding.endpoint
    const endpoint = previous?.configPath === path && Boolean(previous.projectOnly) === projectOnly
      ? previous
      : await startEndpoint(scopeId, win, projectOnly)
    endpoint.projectOnly = projectOnly || undefined
    try {
      assertBinding()
      if (readHermesConfigForCleanup(path) !== original) throw new Error('Hermes 配置已变更，请重试')
      config.setIn(['mcp_servers', 'botark_workspace'], {
        url: endpoint.url,
        headers: { Authorization: 'Bearer ' + endpoint.token }
      })
      writeHermesConfig(path, config.toString())
      endpoint.configPath = path
      binding.endpoint = endpoint
      if (previous && previous !== endpoint) closeEndpoint(previous)
    } catch (error) {
      if (endpoint !== previous) closeEndpoint(endpoint)
      throw error
    }
  })
  return true
}

function withinRoot(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
}

function collectSkipLoopbackUrls(binding?: Binding): Set<string> {
  const urls = new Set<string>()
  if (binding?.endpoint?.url) urls.add(binding.endpoint.url)
  for (const b of scopes.values()) {
    if (b.endpoint?.url) urls.add(b.endpoint.url)
  }
  return urls
}

interface ScannedConfigResult {
  detected: DetectedMcpConfig[]
  parsedByPath: Map<string, ParsedMcpServer[]>
}

async function scanConfigCandidates(
  root: string | undefined,
  existingNames: Set<string>,
  includeUserConfigs: boolean,
  skipLoopbackUrls: Set<string>
): Promise<ScannedConfigResult> {
  const detected: DetectedMcpConfig[] = []
  const parsedByPath = new Map<string, ParsedMcpServer[]>()
  const seenRealPaths = new Set<string>()

  if (root) {
    const workspaceCandidates = [
      { rel: '.mcp.json', label: '.mcp.json' },
      { rel: 'mcp.json', label: 'mcp.json' },
      { rel: join('.cursor', 'mcp.json'), label: '.cursor/mcp.json' },
      { rel: join('.vscode', 'mcp.json'), label: '.vscode/mcp.json' }
    ]
    for (const item of workspaceCandidates) {
      const fullPath = join(root, item.rel)
      if (!existsSync(fullPath)) continue
      try {
        const real = await realpath(fullPath)
        if (!withinRoot(root, real)) {
          detected.push({
            path: fullPath,
            label: item.label,
            origin: 'workspace',
            serverCount: 0,
            serverNames: [],
            newServerNames: [],
            parseError: '配置文件路径越界，已跳过'
          })
          continue
        }
        if (seenRealPaths.has(real)) continue
        seenRealPaths.add(real)
        const raw = await readMcpConfigFile(real)
        const servers = parseMcpConfigText(raw, {
          workspaceRoot: root,
          skipLoopbackUrls
        })
        const serverNames = servers.map((s) => s.name)
        const newServerNames = serverNames.filter((n) => !existingNames.has(n))
        parsedByPath.set(real, servers)
        detected.push({
          path: real,
          label: item.label,
          origin: 'workspace',
          serverCount: servers.length,
          serverNames,
          newServerNames
        })
      } catch (err) {
        detected.push({
          path: fullPath,
          label: item.label,
          origin: 'workspace',
          serverCount: 0,
          serverNames: [],
          newServerNames: [],
          parseError: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  if (includeUserConfigs) {
    const hermesYamlPath = join(getHermesHome(), 'config.yaml')
    if (existsSync(hermesYamlPath)) {
      try {
        const real = await realpath(hermesYamlPath)
        if (!seenRealPaths.has(real)) {
          seenRealPaths.add(real)
          const raw = await readMcpConfigFile(real)
          const servers = parseHermesYamlMcpServers(raw, {
            workspaceRoot: root,
            skipLoopbackUrls
          })
          if (servers.length > 0) {
            const serverNames = servers.map((s) => s.name)
            parsedByPath.set(real, servers)
            detected.push({
              path: real,
              label: '~/.hermes/config.yaml',
              origin: 'user',
              serverCount: servers.length,
              serverNames,
              newServerNames: serverNames.filter((n) => !existingNames.has(n))
            })
          }
        }
      } catch (err) {
        detected.push({
          path: hermesYamlPath,
          label: '~/.hermes/config.yaml',
          origin: 'user',
          serverCount: 0,
          serverNames: [],
          newServerNames: [],
          parseError: err instanceof Error ? err.message : String(err)
        })
      }
    }

    const claudeDesktopPath =
      process.platform === 'win32'
        ? join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
        : process.platform === 'darwin'
          ? join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : join(homedir(), '.config', 'Claude', 'claude_desktop_config.json')

    const userJsonCandidates = [
      { path: join(homedir(), '.cursor', 'mcp.json'), label: '~/.cursor/mcp.json' },
      { path: claudeDesktopPath, label: 'Claude Desktop' }
    ]

    for (const item of userJsonCandidates) {
      if (!existsSync(item.path)) continue
      try {
        const real = await realpath(item.path)
        if (seenRealPaths.has(real)) continue
        seenRealPaths.add(real)
        const raw = await readMcpConfigFile(real)
        const servers = parseMcpConfigText(raw, {
          workspaceRoot: root,
          skipLoopbackUrls
        })
        const serverNames = servers.map((s) => s.name)
        parsedByPath.set(real, servers)
        detected.push({
          path: real,
          label: item.label,
          origin: 'user',
          serverCount: servers.length,
          serverNames,
          newServerNames: serverNames.filter((n) => !existingNames.has(n))
        })
      } catch (err) {
        detected.push({
          path: item.path,
          label: item.label,
          origin: 'user',
          serverCount: 0,
          serverNames: [],
          newServerNames: [],
          parseError: err instanceof Error ? err.message : String(err)
        })
      }
    }

    const claudeJsonPath = join(homedir(), '.claude.json')
    if (existsSync(claudeJsonPath)) {
      try {
        const real = await realpath(claudeJsonPath)
        if (!seenRealPaths.has(real)) {
          seenRealPaths.add(real)
          const raw = JSON.parse(await readMcpConfigFile(real)) as Record<string, unknown>
          const collected: ParsedMcpServer[] = []
          const seenNames = new Set<string>()
          const projects =
            raw && typeof raw === 'object' && raw['projects'] && typeof raw['projects'] === 'object'
              ? (raw['projects'] as Record<string, unknown>)
              : undefined
          const projectEntries = root && projects ? findClaudeProjectEntries(projects, root) : []
          for (const projectEntry of projectEntries) {
            if (!projectEntry) continue
            try {
              for (const s of parseMcpConfigObject(projectEntry, { workspaceRoot: root, skipLoopbackUrls })) {
                if (!seenNames.has(s.name)) {
                  seenNames.add(s.name)
                  collected.push(s)
                }
              }
            } catch {
              /* ignore project entry without mcpServers */
            }
          }
          if (raw?.['mcpServers']) {
            try {
              for (const s of parseMcpConfigObject({ mcpServers: raw['mcpServers'] }, { workspaceRoot: root, skipLoopbackUrls })) {
                if (!seenNames.has(s.name)) {
                  seenNames.add(s.name)
                  collected.push(s)
                }
              }
            } catch {
              /* ignore empty */
            }
          }
          if (collected.length > 0) {
            const serverNames = collected.map((s) => s.name)
            parsedByPath.set(real, collected)
            detected.push({
              path: real,
              label: '~/.claude.json',
              origin: 'user',
              serverCount: collected.length,
              serverNames,
              newServerNames: serverNames.filter((n) => !existingNames.has(n))
            })
          }
        }
      } catch (err) {
        detected.push({
          path: claudeJsonPath,
          label: '~/.claude.json',
          origin: 'user',
          serverCount: 0,
          serverNames: [],
          newServerNames: [],
          parseError: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  return { detected, parsedByPath }
}

async function inspectHermesReadiness(binding?: Binding): Promise<WorkspaceOptimizeReport['hermes']> {
  const hermesHome = getHermesHome()
  const homeFound = existsSync(hermesHome)
  const envFound = existsSync(join(hermesHome, '.env'))
  const configYamlPath = join(hermesHome, 'config.yaml')
  const hasConfigYaml = existsSync(configYamlPath)
  let configuredAccounts = 0
  try {
    if (typeof hermesStore.listHermesAccountRecords === 'function') {
      configuredAccounts = hermesStore.listHermesAccountRecords().length
    }
  } catch {
    configuredAccounts = 0
  }
  if (typeof hermesStore.readLocalHermesEnv === 'function') {
    try {
      hermesStore.readLocalHermesEnv()
    } catch {
      /* ignore */
    }
  }

  let loopbackState: 'active' | 'stale' | 'unconfigured' = 'unconfigured'
  if (hasConfigYaml) {
    try {
      const doc = parseDocument(await readMcpConfigFile(await realpath(configYamlPath)))
      const urlVal = doc.getIn(['mcp_servers', 'botark_workspace', 'url'])
      if (typeof urlVal === 'string' && urlVal.trim()) {
        loopbackState = binding?.endpoint?.url === urlVal.trim() ? 'active' : 'stale'
      }
    } catch {
      /* ignore malformed yaml */
    }
  }

  return {
    homeFound,
    envFound,
    ...(hasConfigYaml ? { configYamlPath } : {}),
    configuredAccounts,
    loopbackState
  }
}

async function bindDirectory(
  scopeId: string,
  win: BrowserWindow,
  requestedDir?: string,
  optimizedAtMs?: number,
  explicitBind = false
): Promise<{ canceled: boolean; binding: Binding }> {
  const assertCurrent = captureScope(scopeId)
  let rawDir = requestedDir?.trim()
  if (!rawDir) {
    const pick = await dialog.showOpenDialog(win, {
      title: nativeDisplayCopy("授权工作区目录", "Grant access to a workspace folder"),
      properties: ['openDirectory']
    })
    if (pick.canceled || !pick.filePaths[0]) {
      assertCurrent()
      return { canceled: true, binding: getOrCreateBinding(scopeId) }
    }
    rawDir = pick.filePaths[0]
  }
  const realRoot = await realpath(rawDir)
  const info = await stat(realRoot)
  if (!info.isDirectory()) {
    throw new Error(`所选路径不是有效目录：${rawDir}`)
  }
  const rootIdentity = `${info.dev}:${info.ino}:${Math.trunc(info.birthtimeMs || 0)}`

  const { binding, restarting, stopped, revision, rootChanged } = await withStateLock(async () => {
    assertCurrent()
    const binding = getOrCreateBinding(scopeId)
    await saveScopeDirectory({ scopeId, directory: realRoot, optimizedAtMs })
    assertCurrent()
    const changing = binding.root !== realRoot
    // Re-binding the same path after it was deleted and recreated is a new folder.
    // On an explicit bind an unknown prior identity (e.g. rehydrated after restart) also resets consent.
    const replaced = !changing && Boolean(binding.root) && (explicitBind
      ? binding.rootIdentity !== rootIdentity
      : binding.rootIdentity !== undefined && binding.rootIdentity !== rootIdentity)
    const rootChanged = Boolean(binding.root && (changing || replaced))
    if (changing || replaced) invalidateScopeApprovals(scopeId)
    const restarting = changing ? scopedRestarts(binding) : []
    const stopped = changing ? disposeBinding(binding) : Promise.resolve()
    binding.root = realRoot
    binding.rootIdentity = rootIdentity
    binding.trusted = true
    if (changing) binding.lastReport = undefined
    return { binding, restarting, stopped, revision: binding.revision, rootChanged }
  })
  if (rootChanged) notifyWorkspaceRootChanged(scopeId)
  await stopped
  if (scopes.get(scopeId) === binding && binding.revision === revision) {
    await batchStartServers(scopeId, binding, win, restarting)
  }

  return { canceled: false, binding }
}

function captureScope(scopeId: string): () => void {
  const registryRevision = registryGeneration
  const binding = scopes.get(scopeId)
  const revision = binding?.revision
  return () => {
    if (registryRevision !== registryGeneration || disposedScopes.has(scopeId) ||
      (binding && (scopes.get(scopeId) !== binding || binding.revision !== revision))) {
      throw new Error('目录授权已变更')
    }
  }
}

function scopedRestarts(binding: Binding) {
  return Array.from(binding.servers, ([name, ext]) => ({ name, ext, ownerScope: 'scope' as const }))
    .filter(({ ext }) => ext.client && ext.config.enabled)
}

async function batchStartServers(
  scopeId: string,
  binding: Binding | undefined,
  win: BrowserWindow,
  candidates: Array<{ name: string; ext: External; ownerScope: McpConfigScope }>
): Promise<{ startedServers: string[]; failedServers: Array<{ name: string; error: string }> }> {
  const startedServers: string[] = []
  const failedServers: Array<{ name: string; error: string }> = []
  if (!candidates.length) return { startedServers, failedServers }

  const detail = candidates
    .map((c) => nativeDisplayCopy('• {0}：{1}', '• {0}: {1}', [c.name, describeServerTarget(c.ext.config, launchDirectory(c.ownerScope, c.ext, binding))]))
    .join('\n')
  const approvalKeys = candidates.map((c) =>
    startApprovalKey(scopeId, c.ownerScope, c.name, c.ext, launchDirectory(c.ownerScope, c.ext, binding))
  )
  let approval: Promise<ApprovalDecision> | undefined
  // Queue the shared dialog after every startup has registered its own controller.
  const confirm = (): Promise<ApprovalDecision> => approval ??= Promise.resolve().then(() =>
    approve(win, nativeDisplayCopy('启动 {0} 个 MCP 服务', 'Start MCP servers ({0})', [candidates.length]), detail, approvalKeys))

  const results = await Promise.allSettled(
    candidates.map(async (c) => {
      await startExternal(c.ownerScope, scopeId, c.name, c.ext, win, confirm)
      return c.name
    })
  )

  for (let i = 0; i < results.length; i++) {
    const res = results[i]!
    const item = candidates[i]!
    if (res.status === 'fulfilled') {
      startedServers.push(item.name)
    } else {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason)
      failedServers.push({ name: item.name, error: msg })
    }
  }
  return { startedServers, failedServers }
}

function mergeSecretsOnEdit(
  parsed: ParsedMcpServer,
  prev: External | undefined,
  keepExistingSecrets: boolean
): ParsedMcpServer {
  if (!keepExistingSecrets || !prev) return parsed
  const env =
    parsed.env !== undefined
      ? prev.config.env
        ? { ...prev.config.env, ...parsed.env }
        : parsed.env
      : prev.config.env
  const headers =
    parsed.headers !== undefined
      ? prev.config.headers
        ? { ...prev.config.headers, ...parsed.headers }
        : parsed.headers
      : prev.config.headers
  return {
    ...parsed,
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {})
  }
}

async function importServers(
  scopeId: string,
  ownerScope: McpConfigScope,
  parsed: ParsedMcpServer[],
  assertCurrent: () => void
) {
  const closing: Promise<void>[] = []
  const imported = await withStateLock(async () => {
    assertCurrent()
    persistedCount = await savePersistedServersBatch({
      targetScope: ownerScope, scopeId,
      servers: parsed.map((server) => ({ server, source: 'import' }))
    })
    for (const server of parsed) invalidateServerApprovals(ownerScope, server.name)
    assertCurrent()
    const map = ownerScope === 'global' ? globalServers : getOrCreateBinding(scopeId).servers
    return parsed.map((server) => {
      const previous = map.get(server.name)
      const ext = createExternal(server, 'import')
      if (previous) {
        const stopped = stopExternal(previous)
        trackReplacement(ext, stopped)
        closing.push(stopped)
      }
      map.set(server.name, ext)
      return { name: server.name, ext, ownerScope }
    })
  })
  await Promise.all(closing)
  return imported
}

export function registerWorkspaceIpc(owner: () => BrowserWindow | null) {
  const assertPrimaryWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    const win = owner()
    if (!win || event.sender !== win.webContents || !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error('Desktop window required')
    }
    return win
  }

  ipcMain.handle(WORKSPACE_CHANNEL, async (event, scope: string, request: WorkspaceRequest | { op: 'dispose' }) => {
    const win = assertPrimaryWindow(event)
    const scopeId = (scope || '').trim() || GLOBAL_SCOPE
    await ensureHydrated()

    if (request.op === 'dispose') {
      if (scopeId === GLOBAL_SCOPE) throw new Error('无法删除全局 MCP 工作区')
      const cleanup = await withStateLock(async () => {
        persistedCount = await removePersistedScope(scopeId)
        disposedScopes.add(scopeId)
        invalidateScopeApprovals(scopeId)
        const binding = scopes.get(scopeId)
        scopes.delete(scopeId)
        return { stopped: binding ? disposeBinding(binding) : undefined }
      })
      notifyWorkspaceRootChanged(scopeId)
      await cleanup.stopped
      return view(scopeId)
    }
    if (disposedScopes.has(scopeId)) {
      if (request.op === 'status') return view(scopeId)
      throw new Error('工作区已关闭')
    }
    const assertCurrent = captureScope(scopeId)
    if (request.op === 'run') {
      const caller =
        request.caller && typeof request.caller === 'object'
          ? {
              ...(typeof request.caller.botId === 'string' ? { botId: request.caller.botId.slice(0, 160) } : {}),
              ...(typeof request.caller.accountId === 'string' ? { accountId: request.caller.accountId.slice(0, 160) } : {}),
              ...(request.caller.external === true ? { external: true } : {})
            }
          : undefined
      return toolResultText(await invoke(win, scopeId, request.tool, request.args, request.recipient, caller))
    }
    if (request.op === 'clearApprovals') {
      if (request.all) clearAllApprovals()
      else invalidateScopeApprovals(scopeId)
      return view(scopeId, scopes.get(scopeId))
    }
    if (request.op === 'setApprovalRule') {
      const rawOps: unknown = request.ops
      const ops = Array.isArray(rawOps)
        ? rawOps.filter((op): op is WorkspaceRuleOpGroup => op === 'read' || op === 'write')
        : []
      await createApprovalRule(win, scopeId, {
        relativeDir: typeof request.relativeDir === 'string' ? request.relativeDir : '',
        ops,
        persistence: request.persistence,
        external: request.external === true
      })
      return view(scopeId, scopes.get(scopeId))
    }
    if (request.op === 'revokeApprovalRule') {
      if (typeof request.ruleId !== 'string' || !request.ruleId) throw new Error('未知的自动审批规则')
      approvalRules.revoke(scopeId, request.ruleId)
      return view(scopeId, scopes.get(scopeId))
    }

    switch (request.op) {
      case 'status': {
        const binding = scopes.get(scopeId)
        if (binding?.root && !binding.trusted) {
          const trusted = await isPersistedDirectoryTrusted(binding.root)
          assertCurrent()
          binding.trusted = trusted
        }
        const forBot = typeof request.botId === 'string' && request.botId ? { botId: request.botId.slice(0, 160) } : undefined
        return view(scopeId, binding, undefined, forBot)
      }

      case 'bind': {
        const res = await bindDirectory(scopeId, win, request.directory, undefined, true)
        if (res.canceled) {
          return view(scopeId, scopes.get(scopeId), { canceled: true })
        }
        const assertBound = captureScope(scopeId)
        const existingNames = new Set(effectiveEntries(scopeId, res.binding).map((e) => e.name))
        const scanned = await scanConfigCandidates(
          res.binding.root,
          existingNames,
          false,
          collectSkipLoopbackUrls(res.binding)
        )
        assertBound()
        return view(scopeId, res.binding, {
          canceled: false,
          detectedConfigs: scanned.detected
        })
      }

      case 'unbind': {
        const binding = scopes.get(scopeId)
        if (binding?.root) {
          const { restarting, stopped, revision } = await withStateLock(async () => {
            assertCurrent()
            await saveScopeDirectory({ scopeId, directory: undefined })
            assertCurrent()
            invalidateScopeApprovals(scopeId)
            const restarting = scopedRestarts(binding)
            const stopped = disposeBinding(binding)
            binding.root = undefined
            binding.rootIdentity = undefined
            binding.trusted = false
            binding.lastReport = undefined
            return { restarting, stopped, revision: binding.revision }
          })
          notifyWorkspaceRootChanged(scopeId)
          await stopped
          if (scopes.get(scopeId) === binding && binding.revision === revision) {
            await batchStartServers(scopeId, binding, win, restarting)
          }
        }
        return view(scopeId, binding)
      }

      case 'hermes': {
        let binding = scopes.get(scopeId)
        if (!binding?.root) {
          if (!hermesProjectFor(scopeId)) throw new Error('请先选择工作区目录')
          binding = await withStateLock(async () => {
            assertCurrent()
            return getOrCreateBinding(scopeId)
          })
        }
        const applied = await connectHermes(win, scopeId, binding, request.accountId, request.configPath)
        return view(scopeId, binding, { canceled: !applied })
      }

      case 'import': {
        const pick = await dialog.showOpenDialog(win, {
          title: nativeDisplayCopy("导入 mcpServers JSON", "Import mcpServers JSON"),
          properties: ['openFile'],
          filters: [{ name: 'JSON', extensions: ['json', 'jsonc'] }]
        })
        if (pick.canceled || !pick.filePaths[0]) {
          return view(scopeId, scopes.get(scopeId), { canceled: true, importedCount: 0 })
        }
        const rawText = await readMcpConfigFile(await realpath(pick.filePaths[0]))
        assertCurrent()
        const ownerScope = resolveTargetOwner(scopeId, request.targetScope)
        const parsedServers = parseMcpConfigText(rawText, {
          workspaceRoot: ownerScope === 'scope' ? scopes.get(scopeId)?.root : undefined
        })
        const imported = await importServers(scopeId, ownerScope, parsedServers, assertCurrent)

        if (request.autoStart) {
          assertCurrent()
          const startable = imported.filter(({ ext }) => ext.config.enabled && !ext.config.needsConfig)
          const startRes = await batchStartServers(scopeId, scopes.get(scopeId), win, startable)
          await markStartedServersAutoStart(scopeId, startable, startRes.startedServers)
        }

        return view(scopeId, scopes.get(scopeId), {
          canceled: false,
          importedCount: parsedServers.length
        })
      }

      case 'importJson': {
        const reqAny = request as unknown as { rawJson?: unknown; text?: unknown; json?: unknown }
        const rawJsonText =
          typeof reqAny.rawJson === 'string'
            ? reqAny.rawJson
            : typeof reqAny.text === 'string'
              ? reqAny.text
              : typeof reqAny.json === 'string'
                ? reqAny.json
                : ''
        const ownerScope = resolveTargetOwner(scopeId, request.targetScope)
        const parsedServers = parseMcpConfigText(rawJsonText, {
          workspaceRoot: ownerScope === 'scope' ? scopes.get(scopeId)?.root : undefined
        })
        const imported = await importServers(scopeId, ownerScope, parsedServers, assertCurrent)

        if (request.autoStart) {
          assertCurrent()
          const startable = imported.filter(({ ext }) => ext.config.enabled && !ext.config.needsConfig)
          const startRes = await batchStartServers(scopeId, scopes.get(scopeId), win, startable)
          await markStartedServersAutoStart(scopeId, startable, startRes.startedServers)
        }

        return view(scopeId, scopes.get(scopeId), {
          canceled: false,
          importedCount: parsedServers.length
        })
      }

      case 'upsert':
      case 'update': {
        const rawServerInput: McpServerConfigInput =
          request.server ??
          ({
            ...(((request as unknown as { config?: Record<string, unknown> }).config ?? {}) as Partial<McpServerConfigInput>),
            name: String((request as unknown as { name?: unknown }).name ?? '')
          } as McpServerConfigInput)
        const ownerScope = resolveTargetOwner(scopeId, rawServerInput.targetScope)
        const lookupName =
          request.op === 'update' && request.previousName
            ? request.previousName.trim()
            : rawServerInput.name.trim()
        const keepSecrets =
          rawServerInput.keepExistingSecrets ??
          (request.op === 'update' &&
            rawServerInput.env === undefined &&
            rawServerInput.headers === undefined)
        const { merged, ext, closing } = await withStateLock(async () => {
          assertCurrent()
          const binding = scopes.get(scopeId)
          const existing = ownerScope === 'global' ? globalServers : binding?.servers
          const prev = existing?.get(lookupName) ?? existing?.get(rawServerInput.name.trim())
          const normalized = normalizeServerInput(rawServerInput, ownerScope === 'scope' ? binding?.root : undefined)
          const merged = {
            ...mergeSecretsOnEdit(normalized, prev, keepSecrets),
            // Saving config is not consent to start: only an actual successful
            // explicit start (below) turns autoStart back on.
            autoStart: false
          }
          const source = prev?.source ?? 'manual'
          persistedCount = await savePersistedServer({
            targetScope: ownerScope,
            scopeId,
            server: merged,
            source,
            previousName: request.op === 'update' ? lookupName : undefined
          })
          invalidateServerApprovals(ownerScope, lookupName)
          invalidateServerApprovals(ownerScope, merged.name)
          assertCurrent()
          const targetMap = ownerScope === 'global' ? globalServers : getOrCreateBinding(scopeId).servers
          const replacing = new Set([targetMap.get(lookupName), targetMap.get(merged.name)])
          const closing = Array.from(replacing).flatMap((current) => current ? [stopExternal(current)] : [])
          if (lookupName !== merged.name) targetMap.delete(lookupName)
          const ext = createExternal(merged, source)
          if (closing.length) trackReplacement(ext, Promise.all(closing).then(() => undefined))
          targetMap.set(merged.name, ext)
          return { merged, ext, closing }
        })
        await Promise.all(closing)

        if (request.autoStart && merged.enabled && !merged.needsConfig) {
          assertCurrent()
          await startExternal(ownerScope, scopeId, merged.name, ext, win)
          await persistServerAutoStart(ownerScope, scopeId, merged.name, ext, true)
        }

        return view(scopeId, scopes.get(scopeId))
      }

      case 'remove': {
        const { closing } = await withStateLock(async () => {
          assertCurrent()
          const found = findServerEntry(scopeId, request.server, request.targetScope)
          if (!found) throw new Error(`未知服务：${request.server}`)
          persistedCount = await removePersistedServer({
            targetScope: found.ownerScope,
            scopeId,
            serverName: request.server
          })
          invalidateServerApprovals(found.ownerScope, request.server)
          assertCurrent()
          found.map.delete(request.server)
          return { closing: stopExternal(found.ext) }
        })
        await closing
        return view(scopeId, scopes.get(scopeId))
      }

      case 'start': {
        const found = findServerEntry(scopeId, request.server, request.targetScope)
        if (!found) throw new Error(`未知服务：${request.server}`)
        try {
          await startExternal(found.ownerScope, scopeId, request.server, found.ext, win)
        } catch (err) {
          if (isUserCanceledError(err)) {
            // A declined consent dialog is an explicit "do not auto-start":
            // remember it so a reload/relaunch cannot prompt again.
            await persistServerAutoStart(found.ownerScope, scopeId, request.server, found.ext, false).catch(
              () => undefined
            )
          }
          throw err
        }
        await persistServerAutoStart(found.ownerScope, scopeId, request.server, found.ext, true)
        return view(scopeId, scopes.get(scopeId))
      }

      case 'stop': {
        const found = findServerEntry(scopeId, request.server, request.targetScope)
        if (!found) throw new Error(`未知服务：${request.server}`)
        await stopExternal(found.ext)
        await persistServerAutoStart(found.ownerScope, scopeId, request.server, found.ext, false)
        return view(scopeId, scopes.get(scopeId))
      }

      case 'restart': {
        const found = findServerEntry(scopeId, request.server, request.targetScope)
        if (!found) throw new Error(`未知服务：${request.server}`)
        await stopExternal(found.ext)
        await persistServerAutoStart(found.ownerScope, scopeId, request.server, found.ext, false)
        assertCurrent()
        await startExternal(found.ownerScope, scopeId, request.server, found.ext, win)
        await persistServerAutoStart(found.ownerScope, scopeId, request.server, found.ext, true)
        return view(scopeId, scopes.get(scopeId))
      }

      case 'detectConfigs': {
        const binding = scopes.get(scopeId)
        const existingNames = new Set(effectiveEntries(scopeId, binding).map((e) => e.name))
        const scanned = await scanConfigCandidates(
          binding?.root,
          existingNames,
          Boolean(request.includeUserConfigs),
          collectSkipLoopbackUrls(binding)
        )
        assertCurrent()
        return view(scopeId, binding, { detectedConfigs: scanned.detected })
      }

      case 'optimizeReady': {
        let binding = scopes.get(scopeId)
        const now = Date.now()

        if ((!binding?.root || request.directory) && (request.directory || request.bindIfMissing !== false)) {
          const bindRes = await bindDirectory(scopeId, win, request.directory, now)
          if (bindRes.canceled && !binding?.root) {
            return view(scopeId, scopes.get(scopeId), { canceled: true })
          }
          binding = bindRes.binding
        } else if (binding?.root) {
          const realRoot = await realpath(binding.root)
          const info = await stat(realRoot)
          if (!info.isDirectory()) throw new Error(`工作区目录不可用：${binding.root}`)
          assertCurrent()
          binding = (await bindDirectory(scopeId, win, realRoot, now)).binding
        }

        const assertScannedScope = captureScope(scopeId)
        const existingNames = new Set(effectiveEntries(scopeId, binding).map((e) => e.name))
        const scanned = await scanConfigCandidates(
          binding?.root,
          existingNames,
          Boolean(request.includeUserConfigs),
          collectSkipLoopbackUrls(binding)
        )

        const selectedSet = request.selectedPaths?.length ? new Set(request.selectedPaths) : null
        const importedServers: string[] = []
        const skippedExisting: string[] = []
        const skippedShadowed: string[] = []
        const malformedFiles: Array<{ path: string; error: string }> = []
        const toSave: Array<{ server: ParsedMcpServer; source: McpServerSource }> = []

        const ownerScope: McpConfigScope = scopeId === GLOBAL_SCOPE ? 'global' : 'scope'
        await withStateLock(async () => {
          assertScannedScope()
          const latestNames = new Set(effectiveEntries(scopeId, scopes.get(scopeId)).map((entry) => entry.name))
          const claimedInScan = new Set<string>()
          for (const cfg of scanned.detected) {
            if (cfg.parseError) {
              malformedFiles.push({ path: cfg.label, error: cfg.parseError })
              continue
            }
            if (selectedSet && !selectedSet.has(cfg.path)) continue
            for (const srv of scanned.parsedByPath.get(cfg.path) ?? []) {
              if (latestNames.has(srv.name)) {
                skippedExisting.push(srv.name)
                continue
              }
              if (claimedInScan.has(srv.name)) {
                skippedShadowed.push(srv.name)
                continue
              }
              claimedInScan.add(srv.name)
              toSave.push({ server: srv, source: 'detected' })
            }
          }
          if (!toSave.length) return
          persistedCount = await savePersistedServersBatch({
            targetScope: ownerScope,
            scopeId,
            servers: toSave
          })
          for (const { server } of toSave) invalidateServerApprovals(ownerScope, server.name)
          assertScannedScope()
          binding = scopes.get(scopeId)
          if (ownerScope === 'scope') binding = getOrCreateBinding(scopeId)
          const targetMap = ownerScope === 'global' ? globalServers : binding!.servers
          for (const { server, source } of toSave) {
            targetMap.set(server.name, createExternal(server, source))
            importedServers.push(server.name)
          }
        })

        let startedServers: string[] = []
        let failedServers: Array<{ name: string; error: string }> = []
        if (request.autoStart !== false) {
          assertScannedScope()
          binding = scopes.get(scopeId)
          const startCandidates = effectiveEntries(scopeId, binding)
            .filter(
              (entry) =>
                entry.ext.config.enabled &&
                !entry.ext.config.needsConfig &&
                !entry.ext.client &&
                !inFlightConnects.has(entry.ext)
            )
            .map((entry) => ({
              name: entry.name,
              ext: entry.ext,
              ownerScope: entry.ownerScope
            }))
          const startRes = await batchStartServers(scopeId, binding, win, startCandidates)
          startedServers = startRes.startedServers
          failedServers = startRes.failedServers
          await markStartedServersAutoStart(scopeId, startCandidates, startedServers)
        }

        const hermes = await inspectHermesReadiness(binding)
        assertScannedScope()
        const currentView = view(scopeId, binding)
        const trusted = binding?.root ? binding.trusted : true
        const ready = Boolean(trusted) && failedServers.length === 0
        const summary = [
          binding?.root ? `工作区已信任` : `MCP 全局就绪`,
          importedServers.length ? `新导入 ${importedServers.length} 个服务` : undefined,
          startedServers.length ? `已启动 ${startedServers.length} 个服务` : undefined,
          failedServers.length ? `${failedServers.length} 个启动失败` : undefined,
          `可用工具 ${currentView.tools.length} 个`
        ]
          .filter(Boolean)
          .join(' · ')

        const report: WorkspaceOptimizeReport = {
          completedAtMs: now,
          ...(binding?.root ? { directory: binding.root } : {}),
          trusted,
          scannedFiles: scanned.detected.length,
          detectedFiles: scanned.detected.map((d) => d.label),
          importedServers,
          skippedExisting,
          ...(skippedShadowed.length ? { skippedShadowed } : {}),
          ...(malformedFiles.length ? { malformedFiles } : {}),
          startedServers,
          failedServers,
          totalTools: currentView.tools.length,
          ready,
          hermes,
          summary
        }

        if (binding) binding.lastReport = report
        return view(scopeId, binding, {
          detectedConfigs: scanned.detected,
          lastReport: report,
          importedCount: importedServers.length
        })
      }
    }
  })

  // Registered after WORKSPACE_CHANNEL; answers a pending "Set rule for this directory…" prompt.
  ipcMain.handle(WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL, async (event, raw: unknown) => {
    assertPrimaryWindow(event)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('无效的规则设置响应')
    const response = raw as Record<string, unknown>
    const promptId = response['promptId']
    if (typeof promptId !== 'string' || !promptId) throw new Error('无效的规则设置响应')
    const pending = pendingRulePrompts.get(promptId)
    if (!pending) throw new Error('规则设置请求已失效')

    let validated: WorkspaceRulePromptResponse
    if (response['decision'] === 'cancel') {
      validated = { promptId, decision: 'cancel' }
    } else if (response['decision'] === 'save') {
      const relativeDir = response['relativeDir']
      const rawOps = response['ops']
      const ops = Array.isArray(rawOps)
        ? Array.from(new Set(rawOps.filter((op): op is WorkspaceRuleOpGroup => op === 'read' || op === 'write')))
        : []
      const persistence = response['persistence']
      if (typeof relativeDir !== 'string' || relativeDir.length > 1024 || !ops.length) {
        throw new Error('无效的规则设置响应')
      }
      if (persistence !== 'session' && persistence !== 'remembered') {
        throw new Error('无效的规则设置响应')
      }
      validated = { promptId, decision: 'save', relativeDir, ops, persistence }
    } else {
      throw new Error('无效的规则设置响应')
    }

    clearTimeout(pending.timer)
    pendingRulePrompts.delete(promptId)
    pending.resolve(validated)
    return { ok: true as const }
  })
}

export async function stopWorkspaces(): Promise<void> {
  registryGeneration++
  toolApprovalsCache = null
  cancelRulePrompts()
  approvalRules.resetMemory()
  approvalAudit.resetMemory()
  const cleanup = [
    ...Array.from(scopes.values(), disposeBinding),
    ...Array.from(globalServers.values(), stopExternal)
  ]
  scopes.clear()
  globalServers.clear()
  disposedScopes.clear()
  hydrated = false
  persistedCount = 0
  await Promise.all(cleanup)
}
