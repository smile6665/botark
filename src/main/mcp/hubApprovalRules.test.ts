import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import {
  MCP_USER_CANCELED_MESSAGE,
  WORKSPACE_CHANNEL,
  WORKSPACE_RULE_PROMPT_CHANNEL,
  WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL,
  type WorkspaceRequest,
  type WorkspaceRulePromptPayload,
  type WorkspaceView
} from '@shared/workspace'

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  confirm: vi.fn(),
  send: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userDataDir: ''
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, fn)
    }
  },
  dialog: { showOpenDialog: mocks.open, showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, isReady: () => false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').slice(4)
  }
}))

vi.mock('../hermes/hermesStore', () => ({
  getHermesAccount: () => ({ baseUrl: 'http://localhost:8080' }),
  listHermesAccountRecords: () => [],
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', host: '127.0.0.1', port: 8642, hasApiKey: false })
}))

import { registerWorkspaceIpc, stopWorkspaces } from './hub'
import { getMcpRegistryPath } from './mcpStore'
import { WORKSPACE_RULES_FILE } from './workspaceApprovalRules'
import { setProjectStoreForTests } from '../projects/projectIpc'
import { ProjectStore } from '../projects/projectStore'
import { hasPersistedPeerRoom, setPeerRoomProbe } from '../peersync/peerRoomProbe'
import { notifySlackRoomBound, setSlackRoomProbe } from '../slack/slackRoomProbe'
// Importing `slackIpc` registers the real persisted Slack-room probe backed by `slack-rooms.json`.
import '../slack/slackIpc'

const sender = { mainFrame: { id: 1 }, send: mocks.send }
let base: string
let root: string
let outside: string
let store: ProjectStore

const rulesFile = () => join(dirname(getMcpRegistryPath()), WORKSPACE_RULES_FILE)
const slackRoomsFile = () => join(mocks.userDataDir, 'slack-rooms.json')

function invokeWith(event: unknown, scope: string, req: WorkspaceRequest | { op: 'dispose' }): Promise<WorkspaceView> {
  return mocks.handlers.get(WORKSPACE_CHANNEL)!(event, scope, req) as Promise<WorkspaceView>
}

const request = (scope: string, req: WorkspaceRequest | { op: 'dispose' }): Promise<WorkspaceView> =>
  invokeWith({ sender, senderFrame: sender.mainFrame }, scope, req)

const runTool = (
  scope: string,
  tool: string,
  args: Record<string, unknown>,
  caller?: { botId?: string; accountId?: string; external?: boolean }
): Promise<string> =>
  mocks.handlers.get(WORKSPACE_CHANNEL)!(
    { sender, senderFrame: sender.mainFrame },
    scope,
    { op: 'run', tool, args, recipient: 'Room · Bot', ...(caller ? { caller } : {}) }
  ) as Promise<string>

const respondPrompt = (event: unknown, payload: unknown): Promise<{ ok: true }> =>
  mocks.handlers.get(WORKSPACE_RULE_PROMPT_RESPOND_CHANNEL)!(event, payload) as Promise<{ ok: true }>

async function readRulesDisk(): Promise<{ version: number; rules: Array<{ scopeId: string }> } | undefined> {
  if (!existsSync(rulesFile())) return undefined
  return JSON.parse(await readFile(rulesFile(), 'utf8')) as { version: number; rules: Array<{ scopeId: string }> }
}

beforeEach(async () => {
  mocks.open.mockReset()
  mocks.confirm.mockReset()
  mocks.send.mockReset()
  mocks.handlers.clear()
  base = await realpath(await mkdtemp(join(tmpdir(), 'hub-rules-')))
  root = join(base, 'workspace')
  outside = join(base, 'outside')
  mocks.userDataDir = join(base, 'userdata')
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(root, 'docs-secret'), { recursive: true })
  await mkdir(join(root, 'results'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(mocks.userDataDir, { recursive: true })
  await writeFile(join(root, 'docs', 'a.md'), 'A')
  await writeFile(join(root, 'docs', 'b.md'), 'B')
  await writeFile(join(root, 'docs-secret', 'c.md'), 'C')
  await writeFile(join(outside, 'secret.txt'), 'SECRET')
  await symlink(join(outside, 'secret.txt'), join(root, 'docs', 'leak.md'))
  mocks.open.mockResolvedValue({ canceled: false, filePaths: [root] })
  mocks.confirm.mockResolvedValue({ response: 1 })
  store = new ProjectStore(join(base, 'projects.json'), base)
  setProjectStoreForTests(store)
  setPeerRoomProbe(() => false)
  registerWorkspaceIpc(() => ({ webContents: sender } as unknown as BrowserWindow))
  await request('room', { op: 'bind', directory: root })
})

afterEach(async () => {
  await stopWorkspaces()
  setProjectStoreForTests(undefined)
  setPeerRoomProbe(() => false)
  await rm(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined)
})
describe('room workspace auto-approval rules', () => {
  it('defaults to per-request prompts with explicit per-file remember labels and a rule entry', async () => {
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual([
      'Cancel',
      'Allow once',
      'Always allow reading this file',
      'Set rule for this directory…'
    ])
    // A second file still prompts: per-file remember never implies a folder.
    expect(await runTool('room', 'read', { path: 'docs/b.md' })).toBe('B')
    expect(mocks.confirm).toHaveBeenCalledTimes(2)

    await runTool('room', 'list', { path: 'docs' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual([
      'Cancel',
      'Allow once',
      'Always allow listing this folder',
      'Set rule for this directory…'
    ])
    await runTool('room', 'search', { path: 'docs', query: 'a' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual([
      'Cancel',
      'Allow once',
      'Always allow this exact search',
      'Set rule for this directory…'
    ])
    await runTool('room', 'write', { path: 'results/x.csv', text: '1' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual(['Cancel', 'Allow once', 'Set rule for this directory…'])
    await runTool('room', 'patch', { path: 'results/x.csv', before: '1', after: '2' })
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual(['Cancel', 'Allow once', 'Set rule for this directory…'])
  })

  it('auto-approves reads under a read rule, never writes or sibling/symlink escapes, and audits each match', async () => {
    const view = await request('room', {
      op: 'setApprovalRule',
      relativeDir: 'docs',
      ops: ['read'],
      persistence: 'session'
    })
    expect(view.approvalRules).toHaveLength(1)
    const rule = view.approvalRules![0]!
    expect(rule).toMatchObject({ directory: 'docs', ops: ['read'], persistence: 'session' })

    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(await runTool('room', 'read', { path: 'docs/b.md' })).toBe('B')
    expect(await runTool('room', 'list', { path: 'docs' })).toContain('a.md')
    expect(await runTool('room', 'search', { path: 'docs', query: 'b' })).toContain('b.md')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Sibling prefix collision and symlink escape still prompt.
    expect(await runTool('room', 'read', { path: 'docs-secret/c.md' })).toBe('C')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(runTool('room', 'read', { path: 'docs/leak.md' })).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(2)

    // A read rule never authorizes write or patch.
    await runTool('room', 'write', { path: 'docs/a.md', text: 'A2' })
    expect(mocks.confirm).toHaveBeenCalledTimes(3)
    await runTool('room', 'patch', { path: 'docs/a.md', before: 'A2', after: 'A3' })
    expect(mocks.confirm).toHaveBeenCalledTimes(4)

    const status = await request('room', { op: 'status' })
    const audited = status.autoApprovalAudit ?? []
    expect(audited).toHaveLength(4)
    expect(audited.every((entry) => entry.ruleId === rule.id && entry.outcome === 'ok')).toBe(true)
    expect(audited.map((entry) => `${entry.tool}:${entry.path}`)).toEqual([
      'search:docs',
      'list:docs',
      'read:docs/b.md',
      'read:docs/a.md'
    ])
  })

  it('requires a separate, explicit warning confirmation before any write rule is created', async () => {
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(
      request('room', { op: 'setApprovalRule', relativeDir: 'results', ops: ['write'], persistence: 'session' })
    ).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.lastCall?.[1]).toMatchObject({
      type: 'warning',
      message: 'Allow automatic writes in this folder?',
      defaultId: 0,
      cancelId: 0
    })
    expect((await request('room', { op: 'status' })).approvalRules).toEqual([])

    // Without a rule, writes still prompt every time.
    mocks.confirm.mockClear()
    await runTool('room', 'write', { path: 'results/out.csv', text: 'v1' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // Explicit opt-in creates the rule; writes under results/ now skip prompts.
    const created = await request('room', {
      op: 'setApprovalRule',
      relativeDir: 'results',
      ops: ['write'],
      persistence: 'session'
    })
    expect(created.approvalRules?.[0]).toMatchObject({ directory: 'results', ops: ['write'] })
    mocks.confirm.mockClear()
    await runTool('room', 'write', { path: 'results/out.csv', text: 'v2' })
    await runTool('room', 'patch', { path: 'results/out.csv', before: 'v2', after: 'v3' })
    expect(await readFile(join(root, 'results', 'out.csv'), 'utf8')).toBe('v3')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Writes elsewhere, and reads under results/, still prompt.
    await runTool('room', 'write', { path: 'docs/a.md', text: 'nope' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    await runTool('room', 'read', { path: 'results/out.csv' })
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
  })

  it('runs the "Set rule for this directory…" prompt flow through the primary window', async () => {
    // Click the 4th button ("Set rule for this directory…") on the read dialog.
    mocks.confirm.mockResolvedValueOnce({ response: 3 })
    const pending = runTool('room', 'read', { path: 'docs/a.md' })
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1))
    const [channel, payload] = mocks.send.mock.calls[0] as [string, WorkspaceRulePromptPayload]
    expect(channel).toBe(WORKSPACE_RULE_PROMPT_CHANNEL)
    expect(payload).toMatchObject({
      scopeId: 'room',
      workspaceRoot: root,
      tool: 'read',
      requestedPath: 'docs/a.md',
      suggestedDir: 'docs',
      ancestorDirs: ['docs', '.']
    })

    await respondPrompt(
      { sender, senderFrame: sender.mainFrame },
      { promptId: payload.promptId, decision: 'save', relativeDir: 'docs', ops: ['read'], persistence: 'session' }
    )
    expect(await pending).toBe('A')
    // No second native dialog: the new rule covered the call and audited it.
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    const status = await request('room', { op: 'status' })
    expect(status.approvalRules).toHaveLength(1)
    expect(status.autoApprovalAudit?.[0]).toMatchObject({ ruleId: status.approvalRules![0]!.id, tool: 'read' })

    // Cancelling the rule dialog returns to the approval prompt (default deny).
    mocks.confirm.mockClear()
    mocks.send.mockClear()
    // For `write` there is no per-file remember button, so "Set rule for this directory…" is index 2.
    mocks.confirm.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 0 })
    const cancelled = runTool('room', 'write', { path: 'docs/a.md', text: 'X' })
    const cancelledOutcome = cancelled.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1))
    expect(mocks.confirm.mock.calls[0]?.[1].buttons[2]).toBe('Set rule for this directory…')
    const [, second] = mocks.send.mock.calls[0] as [string, WorkspaceRulePromptPayload]
    await respondPrompt({ sender, senderFrame: sender.mainFrame }, { promptId: second.promptId, decision: 'cancel' })
    expect(await cancelledOutcome).toBe(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    expect(await readFile(join(root, 'docs', 'a.md'), 'utf8')).toBe('A')
  })

  it('invalidates session and remembered rules immediately on unbind, rebind, and workspace change', async () => {
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    expect((await readRulesDisk())?.rules).toHaveLength(1)
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Unbind clears both in-memory and on-disk rules immediately.
    const unbound = await request('room', { op: 'unbind' })
    expect(unbound.approvalRules).toEqual([])
    expect((await readRulesDisk())?.rules).toEqual([])

    // Rebinding the exact same folder does not resurrect old rules.
    const rebound = await request('room', { op: 'bind', directory: root })
    expect(rebound.approvalRules).toEqual([])
    await runTool('room', 'read', { path: 'docs/a.md' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // Changing to a different folder also wipes rules.
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    const other = join(base, 'workspace-2')
    await mkdir(join(other, 'docs'), { recursive: true })
    await writeFile(join(other, 'docs', 'a.md'), 'A2')
    const changed = await request('room', { op: 'bind', directory: other })
    expect(changed.approvalRules).toEqual([])
    expect((await readRulesDisk())?.rules).toEqual([])
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A2')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('never auto-approves external audiences, PeerSync rooms, 1:1 chats, or the global scope', async () => {
    // 1. Explicit external caller (Slack-mirrored turn): rules cannot be created or used.
    await expect(
      request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session', external: true })
    ).rejects.toThrow(/本地协作群/)
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' }, { external: true })).toBe('A')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.lastCall?.[1].buttons).not.toContain('Set rule for this directory…')

    // 2. Room known to mirror to an outside audience (via ProjectStore): refused even without caller.external.
    await store.brief({ kind: 'room', id: 'slack_room', external: true }, 'tools')
    await request('slack_room', { op: 'bind', directory: root })
    await expect(
      request('slack_room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    ).rejects.toThrow(/本地协作群/)
    expect((await request('slack_room', { op: 'status' })).approvalRulesAvailable).toBe(false)
    mocks.confirm.mockClear()
    await runTool('slack_room', 'read', { path: 'docs/a.md' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)

    // 3. PeerSync room id.
    setPeerRoomProbe((id) => id === 'peer_room_1')
    await request('peer_room_1', { op: 'bind', directory: root })
    await expect(
      request('peer_room_1', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    ).rejects.toThrow(/本地协作群/)
    expect((await request('peer_room_1', { op: 'status' })).approvalRulesAvailable).toBe(false)
    setPeerRoomProbe(() => false)

    // 4. 1:1 chat scope and global scope never hold room rules.
    await request('bot_1:acc_1', { op: 'bind', directory: root })
    await expect(
      request('bot_1:acc_1', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    ).rejects.toThrow(/本地协作群/)
    expect((await request('bot_1:acc_1', { op: 'status' })).approvalRulesAvailable).toBe(false)
    expect((await request('__global__', { op: 'status' })).approvalRulesAvailable).toBe(false)
  })

  it('keeps session rules off disk, persists remembered rules at 0600 across restarts, and clears on factory reset', async () => {
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    expect(existsSync(rulesFile())).toBe(false)

    // Restart: session-only rule is gone.
    await stopWorkspaces()
    expect((await request('room', { op: 'status' })).approvalRules).toEqual([])
    expect(existsSync(rulesFile())).toBe(false)

    // Remembered rule survives a restart at mode 0600.
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    if (process.platform !== 'win32') {
      expect((await stat(rulesFile())).mode & 0o777).toBe(0o600)
    }
    await stopWorkspaces()
    const reloaded = await request('room', { op: 'status' })
    expect(reloaded.approvalRules).toHaveLength(1)
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Factory reset (`clearApprovals { all: true }`) wipes remembered rules from memory and disk.
    const cleared = await request('__global__', { op: 'clearApprovals', all: true })
    expect(cleared.approvalRules).toEqual([])
    expect((await request('room', { op: 'status' })).approvalRules).toEqual([])
    expect((await readRulesDisk())?.rules).toEqual([])
    await runTool('room', 'read', { path: 'docs/a.md' })
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('applies revocation on the very next tool call and never auto-approves project tools', async () => {
    const project = store.create('Specs')
    await store.addSource(project.id, join(root, 'docs'), 'folder')
    store.attach({ kind: 'room', id: 'room' }, project.id)

    const created = await request('room', {
      op: 'setApprovalRule',
      relativeDir: '.',
      ops: ['read', 'write'],
      persistence: 'session'
    })
    const ruleId = created.approvalRules![0]!.id
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // A root read+write workspace rule never covers project tools.
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(runTool('room', 'project_write', { path: 'docs/a.md', text: 'X' })).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.lastCall?.[1].buttons).toEqual(['Cancel', 'Allow once'])

    // Revoking takes effect immediately for the next call (no stale cache).
    const revoked = await request('room', { op: 'revokeApprovalRule', ruleId })
    expect(revoked.approvalRules).toEqual([])
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('rejects subframes, undefined frames, and non-primary senders on every new IPC entry point', async () => {
    const badEvents = [
      { sender, senderFrame: { id: 999 } },
      { sender, senderFrame: undefined },
      { sender: { mainFrame: sender.mainFrame }, senderFrame: sender.mainFrame }
    ]
    for (const event of badEvents) {
      await expect(
        invokeWith(event, 'room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
      ).rejects.toThrow('Desktop window required')
      await expect(invokeWith(event, 'room', { op: 'revokeApprovalRule', ruleId: 'x' })).rejects.toThrow(
        'Desktop window required'
      )
      await expect(respondPrompt(event, { promptId: 'p', decision: 'cancel' })).rejects.toThrow(
        'Desktop window required'
      )
    }
    // Primary-window validation passes, then unknown prompt ids are refused.
    await expect(
      respondPrompt({ sender, senderFrame: sender.mainFrame }, { promptId: 'missing', decision: 'cancel' })
    ).rejects.toThrow(/已失效/)
  })

  it('keeps a Slack-bound room external across a restart using persisted slack-rooms.json', async () => {
    // Bind a workspace and persist a remembered root read+write rule while the room still looks local.
    await request('room_slack', { op: 'bind', directory: root })
    mocks.confirm.mockResolvedValue({ response: 1 })
    const created = await request('room_slack', {
      op: 'setApprovalRule',
      relativeDir: '.',
      ops: ['read', 'write'],
      persistence: 'remembered'
    })
    expect(created.approvalRules).toHaveLength(1)
    mocks.confirm.mockClear()
    expect(await runTool('room_slack', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // The room is bound to Slack on disk, then the app restarts (in-memory state is lost).
    await writeFile(
      slackRoomsFile(),
      JSON.stringify({ teamId: 'T1', bindings: [{ roomId: 'room_slack', channel: 'C1', bindingGeneration: 1 }] }),
      { mode: 0o600 }
    )
    await stopWorkspaces()

    // No caller hint and no project brief: persisted slack-rooms.json alone must keep it external.
    const status = await request('room_slack', { op: 'status' })
    expect(status.approvalRulesAvailable).toBe(false)
    expect(status.approvalRules).toEqual([])
    await expect(
      request('room_slack', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
    ).rejects.toThrow(/本地协作群/)

    mocks.confirm.mockClear()
    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(runTool('room_slack', 'read', { path: 'docs/a.md' })).rejects.toThrow(MCP_USER_CANCELED_MESSAGE)
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.confirm.mock.lastCall?.[1].buttons).not.toContain('Set rule for this directory…')

    mocks.confirm.mockResolvedValueOnce({ response: 0 })
    await expect(runTool('room_slack', 'write', { path: 'results/out.csv', text: 'x' })).rejects.toThrow(
      MCP_USER_CANCELED_MESSAGE
    )
    expect(mocks.confirm).toHaveBeenCalledTimes(2)
    expect(existsSync(join(root, 'results', 'out.csv'))).toBe(false)

    // Slack thread-fork scopes under a bound parent are external too.
    expect((await request('room_slack/slack/C1/1.0', { op: 'status' })).approvalRulesAvailable).toBe(false)
  })

  it('revokes existing approvals and rules as soon as a room is bound to Slack', async () => {
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    expect((await request('room', { op: 'status' })).approvalRules).toHaveLength(1)

    notifySlackRoomBound('room')
    expect((await request('room', { op: 'status' })).approvalRules).toEqual([])
    expect((await readRulesDisk())?.rules).toEqual([])
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })

  it('excludes persisted PeerSync rooms even when the PeerSync service is not running, and fails closed on probe errors', async () => {
    const peerRoomId = 'peer_room_persisted_1'
    await mkdir(join(mocks.userDataDir, 'peer-sync', 'rooms'), { recursive: true })
    await writeFile(join(mocks.userDataDir, 'peer-sync', 'rooms', `${peerRoomId}.json`), '{}', { mode: 0o600 })

    // Same lookup `peersync/ipc` registers when `service === null`.
    const restorePeer = setPeerRoomProbe((id) => hasPersistedPeerRoom(mocks.userDataDir, id))
    try {
      expect(hasPersistedPeerRoom(mocks.userDataDir, peerRoomId)).toBe(true)
      expect(hasPersistedPeerRoom(mocks.userDataDir, 'local_room_1')).toBe(false)
      await request(peerRoomId, { op: 'bind', directory: root })
      expect((await request(peerRoomId, { op: 'status' })).approvalRulesAvailable).toBe(false)
      await expect(
        request(peerRoomId, { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
      ).rejects.toThrow(/本地协作群/)

      // Probe errors fail closed (treated as external) for both PeerSync and Slack.
      const restoreThrowing = setPeerRoomProbe(() => {
        throw new Error('peer store unreadable')
      })
      try {
        expect((await request('room', { op: 'status' })).approvalRulesAvailable).toBe(false)
        await expect(
          request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
        ).rejects.toThrow(/本地协作群/)
      } finally {
        restoreThrowing()
      }
    } finally {
      restorePeer()
    }

    const restoreSlack = setSlackRoomProbe(() => {
      throw new Error('slack prefs unreadable')
    })
    try {
      expect((await request('room', { op: 'status' })).approvalRulesAvailable).toBe(false)
      await expect(
        request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'session' })
      ).rejects.toThrow(/本地协作群/)
    } finally {
      restoreSlack()
    }
  })

  it('invalidates remembered rules when the same path is rebound after being deleted and recreated', async () => {
    await request('room', { op: 'setApprovalRule', relativeDir: 'docs', ops: ['read'], persistence: 'remembered' })
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('A')
    expect(mocks.confirm).not.toHaveBeenCalled()

    // Re-binding the untouched folder keeps consent.
    await request('room', { op: 'bind', directory: root })
    expect((await request('room', { op: 'status' })).approvalRules).toHaveLength(1)

    // Delete and recreate the exact same path: a different directory now lives there.
    // Some filesystems reuse the inode immediately; wait so birthtimeMs can change.
    await rm(root, { recursive: true, force: true })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await mkdir(join(root, 'docs'), { recursive: true })
    await writeFile(join(root, 'docs', 'a.md'), 'RECREATED')
    const rebound = await request('room', { op: 'bind', directory: root })
    expect(rebound.approvalRules).toEqual([])
    expect((await readRulesDisk())?.rules).toEqual([])
    mocks.confirm.mockClear()
    expect(await runTool('room', 'read', { path: 'docs/a.md' })).toBe('RECREATED')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
  })
})
