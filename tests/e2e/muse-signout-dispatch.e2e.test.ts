import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import { attachMuseSessionManager, disposeAllMuseManagers, registerMuseIpc } from '@main/muse/museIpc'
import { WebContentsViewManager } from '@main/webContentsViewManager'
import { DISPATCH_MCP_CHANNEL, type DispatchMcpRequest, type DispatchMcpStateView } from '@shared/dispatchMcp'
import { MUSE_CHANNELS } from '@shared/ipc'

function dispatchIpc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

describe('E2E: Muse sign-out strips Dispatch targets (fresh + continuable) without touching other platforms (#376 NIT 2)', () => {
  let win: ReturnType<typeof electronHarness.ensurePrimaryWindow>

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    win = electronHarness.ensurePrimaryWindow()
    registerMuseIpc()
    attachMuseSessionManager(
      win as unknown as Electron.BrowserWindow,
      new WebContentsViewManager(win as unknown as Electron.BrowserWindow)
    )
    setDispatchTunnelEnabled(false)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)
  })

  afterEach(async () => {
    await stopDispatchConnector()
    disposeAllMuseManagers()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('strips all Muse bot and continuable-session targets from the allowlist and token scopes on signOut and cancelLogin, preserving Grok targets', async () => {
    const muse1Fresh = { kind: 'bot' as const, platformId: 'meta-muse' as const, accountId: 'muse_1' }
    const muse1Session = { kind: 'session' as const, platformId: 'meta-muse' as const, accountId: 'muse_1', sessionId: 'sess_a' }
    const muse2Session = { kind: 'session' as const, platformId: 'meta-muse' as const, accountId: 'muse_2', sessionId: 'sess_b' }
    const grokTarget = { accountId: 'acc-1', agentId: 'agent-1' }

    await dispatchIpc({ op: 'setAllowlist', targets: [muse1Fresh, muse1Session, muse2Session, grokTarget] })
    const issued = await dispatchIpc({
      op: 'issueToken',
      label: 'Muse scoped',
      targets: [muse1Fresh, muse1Session, muse2Session]
    })
    const started = await dispatchIpc({ op: 'start' })
    expect(started.runtime.running).toBe(true)

    // Signing out muse_1 (the path used by botStore sign-out / account removal / factory reset)
    // stops the connector and strips both its fresh and continuable targets everywhere.
    await electronHarness.invokeIpc(MUSE_CHANNELS.signOut, 'muse_1')
    const afterSignOut = await dispatchIpc({ op: 'getState' })
    expect(afterSignOut.runtime.running).toBe(false)
    expect(afterSignOut.config.allowedTargets).toEqual([muse2Session, grokTarget])
    expect(afterSignOut.config.tokens.find((t) => t.id === issued.issuedToken?.id)?.allowedTargets).toEqual([muse2Session])
    expect(afterSignOut.config.tokens.find((t) => t.id === 'default')?.allowedTargets).toEqual([muse2Session, grokTarget])

    // cancelLogin also wipes the partition, so it strips muse_2's continuable target while Grok stays intact.
    await electronHarness.invokeIpc(MUSE_CHANNELS.cancelLogin, 'muse_2')
    const afterCancel = await dispatchIpc({ op: 'getState' })
    expect(afterCancel.config.allowedTargets).toEqual([grokTarget])
    expect(afterCancel.config.tokens.find((t) => t.id === issued.issuedToken?.id)?.allowedTargets).toEqual([])
    expect(afterCancel.config.tokens.find((t) => t.id === 'default')?.allowedTargets).toEqual([grokTarget])
  })
})
