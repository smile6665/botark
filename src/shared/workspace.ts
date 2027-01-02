export interface WorkspaceTool {
  name: string
  description?: string
  inputSchema: { type: 'object'; [key: string]: unknown }
}

export type McpTransportType = 'stdio' | 'streamable-http' | 'sse'
export type McpConfigScope = 'global' | 'scope'
export type McpServerSource = 'manual' | 'import' | 'detected' | 'hermes'

/** Thrown when the user declines an MCP approval dialog. Kept byte-stable for IPC callers. */
export const MCP_USER_CANCELED_MESSAGE = '用户已取消本次操作'

export interface McpServerConfigInput {
  name: string
  transport?: McpTransportType | 'auto'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
  targetScope?: McpConfigScope
  keepExistingSecrets?: boolean
}

export interface WorkspaceServerView {
  name: string
  running: boolean
  enabled?: boolean
  /** Explicit user consent to start this server on launch (never inferred from imported configs). */
  autoStart?: boolean
  needsConfig?: boolean
  transport?: McpTransportType | 'auto'
  resolvedTransport?: McpTransportType
  command?: string
  args?: string[]
  url?: string
  cwd?: string
  envKeys?: string[]
  headerKeys?: string[]
  toolCount?: number
  lastError?: string
  source?: McpServerSource
  scope?: McpConfigScope
}

export interface DetectedMcpConfig {
  path: string
  label: string
  origin: 'workspace' | 'user'
  serverCount: number
  serverNames: string[]
  newServerNames: string[]
  parseError?: string
}

export interface WorkspaceOptimizeReport {
  completedAtMs: number
  directory?: string
  trusted: boolean
  scannedFiles: number
  detectedFiles?: string[]
  importedServers: string[]
  skippedExisting: string[]
  skippedShadowed?: string[]
  malformedFiles?: Array<{ path: string; error: string }>
  startedServers: string[]
  failedServers: Array<{ name: string; error: string }>
  totalTools: number
  ready: boolean
  hermes?: {
    homeFound: boolean
    envFound: boolean
    configYamlPath?: string
    configuredAccounts: number
    loopbackState: 'active' | 'stale' | 'unconfigured'
  }
  summary: string
}

export type WorkspaceApprovalKind = 'start' | 'mcp' | 'file'

export interface WorkspaceApprovalView {
  id: string
  kind: WorkspaceApprovalKind
  ownerScope?: McpConfigScope
  serverName?: string
  tool?: string
  recipient?: string
  path?: string
}

/** Operation classes a directory auto-approval rule can grant. Read never implies write. */
export type WorkspaceRuleOpGroup = 'read' | 'write'

/** Whether a rule lives only until the app quits or is remembered on disk. */
export type WorkspaceRulePersistence = 'session' | 'remembered'

export interface WorkspaceApprovalRuleView {
  id: string
  /** Workspace-relative directory (`"."` is the bound workspace root). */
  directory: string
  ops: WorkspaceRuleOpGroup[]
  persistence: WorkspaceRulePersistence
  createdAtMs: number
}

/** One tool call that ran without a prompt because an auto-approval rule matched it. */
export interface WorkspaceApprovalAuditView {
  id: string
  timestampMs: number
  ruleId: string
  tool: string
  /** Workspace-relative path that was accessed. */
  path: string
  recipient: string
  outcome: 'ok' | 'error'
}

/** Sent from main to the primary window when the user picks "Set rule for this directory…". */
export interface WorkspaceRulePromptPayload {
  promptId: string
  scopeId: string
  workspaceRoot: string
  tool: string
  requestedPath: string
  /** Workspace-relative folder of the requested path (`"."` for the workspace root). */
  suggestedDir: string
  /** `suggestedDir` and each parent up to `"."`, nearest first. */
  ancestorDirs: string[]
  recipient: string
}

export type WorkspaceRulePromptResponse =
  | { promptId: string; decision: 'cancel' }
  | {
      promptId: string
      decision: 'save'
      relativeDir: string
      ops: WorkspaceRuleOpGroup[]
      persistence: WorkspaceRulePersistence
    }

export type WorkspaceRequest =
  | { op: 'unbind' | 'dispose' }
  /** `botId`: list tools as that bot may use them (a project can limit which bots use it). */
  | { op: 'status'; botId?: string }
  | { op: 'clearApprovals'; all?: boolean }
  | {
      op: 'setApprovalRule'
      relativeDir: string
      ops: WorkspaceRuleOpGroup[]
      persistence: WorkspaceRulePersistence
      /** Set when the caller knows the room mirrors to an outside audience; such rooms cannot hold rules. */
      external?: boolean
    }
  | { op: 'revokeApprovalRule'; ruleId: string }
  | { op: 'bind'; directory?: string }
  | { op: 'import'; targetScope?: McpConfigScope; autoStart?: boolean }
  | { op: 'upsert' | 'update'; previousName?: string; server: McpServerConfigInput; autoStart?: boolean }
  | { op: 'remove'; server: string; targetScope?: McpConfigScope }
  | { op: 'importJson'; rawJson: string; targetScope?: McpConfigScope; autoStart?: boolean }
  | { op: 'start' | 'stop' | 'restart'; server: string; targetScope?: McpConfigScope }
  | { op: 'detectConfigs'; includeUserConfigs?: boolean }
  | {
      op: 'optimizeReady'
      directory?: string
      autoStart?: boolean
      includeUserConfigs?: boolean
      selectedPaths?: string[]
      bindIfMissing?: boolean
    }
  | {
      op: 'run'
      tool: string
      args: Record<string, unknown>
      recipient: string
      /** `external`: the room mirrors to an outside audience, so project reads also need approval. */
      caller?: { botId?: string; accountId?: string; external?: boolean }
    }
  /**
   * Point Hermes at this scope's MCP endpoint. Needs a workspace folder, except
   * in a 1:1 chat with an attached project: then the endpoint serves only that
   * project's tools.
   */
  | { op: 'hermes'; accountId: string; configPath?: string }

export interface WorkspaceView {
  directory?: string
  trusted?: boolean
  persistedCount?: number
  servers: WorkspaceServerView[]
  tools: WorkspaceTool[]
  rememberedApprovals?: WorkspaceApprovalView[]
  /** Active auto-approval rules for this room's current workspace binding (empty when unbound). */
  approvalRules?: WorkspaceApprovalRuleView[]
  /** Recent tool calls auto-approved by a rule in this scope, newest first. */
  autoApprovalAudit?: WorkspaceApprovalAuditView[]
  /** Whether this scope is a local collaboration room whose workspace may hold auto-approval rules. */
  approvalRulesAvailable?: boolean
  detectedConfigs?: DetectedMcpConfig[]
  lastReport?: WorkspaceOptimizeReport
  canceled?: boolean
  importedCount?: number
  /** Hermes has been pointed at this scope's MCP endpoint. */
  hermesConnected?: boolean
  /** …and that endpoint serves the attached project's tools only (no workspace folder). */
  hermesProjectOnly?: boolean
}

export interface WorkspaceBridge {
  manage(scope: string, request: Exclude<WorkspaceRequest, { op: 'run' }>): Promise<WorkspaceView>
  run(
    scope: string,
    tool: string,
    args: Record<string, unknown>,
    recipient: string,
    caller?: { botId?: string; accountId?: string; external?: boolean }
  ): Promise<string>
  respondRulePrompt?(response: WorkspaceRulePromptResponse): Promise<{ ok: true }>
  onRulePrompt?(listener: (payload: WorkspaceRulePromptPayload) => void): () => void
}

export const WORKSPACE_CHANNEL = 'botark:workspace'
export const WORKSPACE_RULE_PROMPT_CHANNEL = 'botark:workspace:rule-prompt'
export const WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL = 'botark:workspace:rule-prompt:respond'
