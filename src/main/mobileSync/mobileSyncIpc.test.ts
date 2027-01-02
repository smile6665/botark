import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter, once } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { MOBILE_SYNC_CHANNELS, parsePairingUri, type MobileSyncStateView, type MobileWorkspaceSnapshot } from '@shared/mobileSync'
import { isLoopbackOrTailscaleAddress } from './mobileSyncBindPolicy'
import { decryptAesGcmCombined } from './mobileSyncCrypto'

const fixture = vi.hoisted(() => ({
  directory: '',
  windows: [] as unknown[],
  primaryWindow: null as unknown,
  on: new Map<string, (...args: unknown[]) => unknown>(),
  handle: new Map<string, (...args: unknown[]) => unknown>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => fixture.directory, getVersion: () => '1.0.0' },
  BrowserWindow: { fromWebContents: () => undefined, getAllWindows: () => fixture.windows },
  dialog: { showSaveDialog: async () => ({ filePath: join(fixture.directory, 'workspace.botark-sync') }) },
  ipcMain: {
    on: (name: string, handler: (...args: unknown[]) => unknown) => fixture.on.set(name, handler),
    handle: (name: string, handler: (...args: unknown[]) => unknown) => fixture.handle.set(name, handler)
  }
}))
vi.mock('../hermes/hermesStore', () => ({
  listHermesAccountRecords: () => [],
  getHermesAccount: () => undefined
}))

let stopServer: () => Promise<void>

beforeEach(async () => {
  vi.resetModules()
  fixture.on.clear()
  fixture.handle.clear()
  fixture.windows = []
  fixture.directory = mkdtempSync(join(tmpdir(), 'botark-export-test-'))
  fixture.primaryWindow = { isDestroyed: () => false, webContents: new Renderer() }
  const ipc = await import('./mobileSyncIpc')
  stopServer = ipc.stopMobileSyncServer
  ipc.registerMobileSyncIpc(() => fixture.primaryWindow as never)
})

afterEach(async () => {
  await stopServer()
  rmSync(fixture.directory, { recursive: true, force: true })
})

class Renderer extends EventEmitter {
  readonly isDestroyed = () => false
  readonly mainFrame = { id: 'main' }

  send(channel: string, ...args: unknown[]) {
    this.emit(channel, ...args)
  }

  pushSnapshot(snapshotRequestId: string, selectedBotId: string) {
    fixture.on.get(MOBILE_SYNC_CHANNELS.pushSnapshot)!(mainFrameEvent(this), {
      ...snapshot, selectedBotId, snapshotRequestId, publishSnapshot: false
    })
  }
}

function attachPrimary(renderer: Renderer) {
  const win = { isDestroyed: () => false, webContents: renderer }
  fixture.primaryWindow = win
  fixture.windows = [win]
  return win
}

function mainFrameEvent(renderer: Renderer) {
  return { sender: renderer, senderFrame: renderer.mainFrame }
}

const snapshot: MobileWorkspaceSnapshot = {
  version: 1, updatedAtMs: 1, hostName: 'Fixture', selectedBotId: null,
  groups: [{ id: 'group', name: 'Fixture group', collapsed: true }],
  bots: [], accounts: {}, messages: {}, approvals: {}
}

it('requests an up-to-date export from its renderer while the LAN server is stopped', async () => {
  const sender = new Renderer()
  attachPrimary(sender)
  const refresh = vi.fn((state: MobileSyncStateView) => {
    expect(state.running).toBe(false)
    if (state.snapshotRequestId) sender.pushSnapshot(state.snapshotRequestId, 'exported-bot')
  })
  sender.on(MOBILE_SYNC_CHANNELS.stateChanged, refresh)
  const exported = await fixture.handle.get(MOBILE_SYNC_CHANNELS.exportOfflineBundle)!(mainFrameEvent(sender)) as {
    filePath: string; transferKey: string
  }
  const envelope = JSON.parse(readFileSync(exported.filePath, 'utf8')) as { payload: string }
  const bundle = JSON.parse(decryptAesGcmCombined(envelope.payload, exported.transferKey))
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(bundle.snapshot).toMatchObject({ groups: snapshot.groups, selectedBotId: 'exported-bot' })
})

it('uses one renderer response for simultaneous socket and HTTP snapshot requests', async () => {
  const renderer = new Renderer()
  attachPrimary(renderer)
  let refresh!: (id: string) => void
  renderer.on(MOBILE_SYNC_CHANNELS.stateChanged, (state: MobileSyncStateView) => {
    if (state.snapshotRequestId) refresh(state.snapshotRequestId)
  })
  refresh = (id) => renderer.pushSnapshot(id, 'paired-bot')
  const state = await fixture.handle.get(MOBILE_SYNC_CHANNELS.start)!(mainFrameEvent(renderer)) as MobileSyncStateView
  const base = `http://127.0.0.1:${state.port}/api/mobile/v1`
  const paired = await fetch(`${base}/pair`, {
    method: 'POST', body: JSON.stringify({ pairToken: parsePairingUri(state.pairUri!)?.token })
  }).then((res) => res.json() as Promise<{ snapshot: MobileWorkspaceSnapshot; deviceToken: string }>)
  expect(paired.snapshot.selectedBotId).toBe('paired-bot')

  const allRequests = vi.fn()
  let acknowledgeRequest!: (id: string) => void
  const request = new Promise<string>((resolve) => { acknowledgeRequest = resolve })
  refresh = (id) => { allRequests(id); acknowledgeRequest(id) }
  let snapshotLookupReached = 0
  const getWindows = vi.spyOn((await import('electron')).BrowserWindow, 'getAllWindows').mockImplementation(() => {
    snapshotLookupReached++
    return fixture.windows as ReturnType<typeof import('electron').BrowserWindow.getAllWindows>
  })
  const socket = new WebSocket(`${base.replace('http:', 'ws:')}/ws?token=${paired.deviceToken}`)
  try {
    const firstFrame = once(socket, 'message')
    const id = await request
    const beforeLookup = snapshotLookupReached
    const http = fetch(`${base}/snapshot`, { headers: { Authorization: `Bearer ${paired.deviceToken}` } })
    await vi.waitFor(() => expect(snapshotLookupReached).toBeGreaterThan(beforeLookup))
    new Renderer().pushSnapshot(id, 'wrong-renderer')
    renderer.pushSnapshot(id, 'shared-bot')
    const [wsResponse, httpResponse] = await Promise.all([firstFrame, http])
    expect(JSON.parse(String(wsResponse[0])).snapshot.selectedBotId).toBe('shared-bot')
    const payload = await httpResponse.json() as { snapshot: MobileWorkspaceSnapshot }
    expect(payload.snapshot.selectedBotId).toBe('shared-bot')
    expect(allRequests).toHaveBeenCalledTimes(1)
  } finally {
    getWindows.mockRestore()
    socket.terminate()
  }
})

it('relays mobile room creation to the renderer window and returns structured results', async () => {
  const state = await fixture.handle.get(MOBILE_SYNC_CHANNELS.start)!(mainFrameEvent((fixture.primaryWindow as { webContents: Renderer }).webContents)) as MobileSyncStateView
  const base = `http://127.0.0.1:${state.port}/api/mobile/v1`
  const paired = await fetch(`${base}/pair`, {
    method: 'POST', body: JSON.stringify({ pairToken: parsePairingUri(state.pairUri!)?.token })
  }).then((res) => res.json() as Promise<{ deviceId: string; deviceToken: string }>)
  const create = () => fetch(`${base}/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paired.deviceToken}` },
    body: JSON.stringify({ title: 'From phone', memberIds: ['bot_1', 'bot_2'], clientRequestId: 'req_ipc_1' })
  })

  expect((await create()).status).toBe(503)

  const renderer = new Renderer()
  attachPrimary(renderer)
  renderer.on(MOBILE_SYNC_CHANNELS.createRoomCommand, (requestId: string, command: unknown) => {
    expect(command).toEqual({
      deviceId: paired.deviceId,
      title: 'From phone',
      memberIds: ['bot_1', 'bot_2'],
      clientRequestId: 'req_ipc_1'
    })
    fixture.on.get(MOBILE_SYNC_CHANNELS.createRoomCommandResult)!(mainFrameEvent(new Renderer()), requestId, {
      ok: false, status: 400, code: 'invalid_request', message: 'wrong renderer'
    })
    fixture.on.get(MOBILE_SYNC_CHANNELS.createRoomCommandResult)!(mainFrameEvent(renderer), requestId, {
      ok: true, roomId: 'room_ipc_1'
    })
  })
  const created = await create()
  expect(created.status).toBe(201)
  expect(await created.json()).toEqual({ ok: true, roomId: 'room_ipc_1' })
})

it('validates renderer decideDecisionCommandResult shape, codes, and matching IDs before resolving HTTP requests', async () => {
  const state = await fixture.handle.get(MOBILE_SYNC_CHANNELS.start)!(mainFrameEvent((fixture.primaryWindow as { webContents: Renderer }).webContents)) as MobileSyncStateView
  const base = `http://127.0.0.1:${state.port}/api/mobile/v1`
  // Node fetch may hold a stale keep-alive socket to the default port rebound from the prior test.
  const postJson = (url: string, body: unknown, token?: string) => {
    const send = () => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })
    return send().catch(() => send())
  }
  const paired = await postJson(`${base}/pair?caps=decisions-v1`, {
    pairToken: parsePairingUri(state.pairUri!)?.token
  }).then((res) => res.json() as Promise<{ deviceId: string; deviceToken: string }>)

  const renderer = new Renderer()
  attachPrimary(renderer)
  renderer.on(MOBILE_SYNC_CHANNELS.pushSnapshot, (snap: MobileWorkspaceSnapshot) => {
    void snap
  })
  const reply = (mode: 'malformed' | 'mismatched' | 'bad_code' | 'wrong_sender' | 'ok' | 'conflict') => {
    renderer.removeAllListeners(MOBILE_SYNC_CHANNELS.decideDecisionCommand)
    renderer.on(MOBILE_SYNC_CHANNELS.decideDecisionCommand, (requestId: string, cmd: { decisionId: string; optionId: string }) => {
      const send = (sender: Renderer, payload: unknown) =>
        fixture.on.get(MOBILE_SYNC_CHANNELS.decideDecisionCommandResult)!(mainFrameEvent(sender), requestId, payload)
      if (mode === 'malformed') send(renderer, { ok: 'yes' })
      else if (mode === 'mismatched') send(renderer, { ok: true, decisionId: 'other', optionId: cmd.optionId, status: 'resolved' })
      else if (mode === 'bad_code') send(renderer, { ok: false, status: 418, code: 'teapot', message: 'nope' })
      else if (mode === 'wrong_sender') {
        send(new Renderer(), { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' })
        send(renderer, { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' })
      } else if (mode === 'ok') {
        send(renderer, { ok: true, decisionId: cmd.decisionId, optionId: cmd.optionId, status: 'resolved' })
      } else {
        send(renderer, { ok: false, status: 409, code: 'already_resolved', message: 'Already resolved' })
      }
    })
  }

  let requestSeq = 0
  const postDecision = () => {
    requestSeq += 1
    const approvalId = `req_${requestSeq}`
    // Seed the server snapshot through the renderer IPC push so the decision is pending.
    fixture.on.get(MOBILE_SYNC_CHANNELS.pushSnapshot)!(mainFrameEvent(renderer), {
      ...snapshot,
      accounts: { acc_h1: { id: 'acc_h1', platformId: 'hermes', displayName: 'H', handle: 'h', status: 'attention' } },
      approvals: { acc_h1: [{ id: approvalId, status: 'pending', title: 'Run?' }] },
      decisions: [{
        id: `hermes:acc_h1:${approvalId}`, source: 'hermes', accountId: 'acc_h1', platformId: 'hermes',
        approvalId, title: 'Run?', createdAt: 1, status: 'pending',
        options: [{ id: 'allow_once', label: 'Allow once' }]
      }]
    })
    return postJson(
      `${base}/decisions/${encodeURIComponent(`hermes:acc_h1:${approvalId}`)}/decide`,
      { optionId: 'allow_once', clientRequestId: `ipc_decide_${requestSeq}` },
      paired.deviceToken
    )
  }

  for (const mode of ['malformed', 'mismatched', 'bad_code'] as const) {
    reply(mode)
    const res = await postDecision()
    expect(res.status, mode).toBe(503)
    expect(await res.json()).toMatchObject({ ok: false, code: 'unavailable' })
  }

  reply('wrong_sender')
  const okRes = await postDecision()
  expect(okRes.status).toBe(200)
  expect(await okRes.json()).toMatchObject({ ok: true, status: 'resolved' })

  reply('conflict')
  const conflictRes = await postDecision()
  expect(conflictRes.status).toBe(409)
  expect(await conflictRes.json()).toMatchObject({ ok: false, code: 'already_resolved' })
})

it('applies a renderer snapshot that arrives after the refresh timeout instead of dropping it', async () => {
  const sender = new Renderer()
  attachPrimary(sender)
  let onRefresh = (id: string) => sender.pushSnapshot(id, 'initial-bot')
  sender.on(MOBILE_SYNC_CHANNELS.stateChanged, (state: MobileSyncStateView) => {
    if (state.snapshotRequestId) onRefresh(state.snapshotRequestId)
  })
  const exportBundle = fixture.handle.get(MOBILE_SYNC_CHANNELS.exportOfflineBundle)! as (
    event: unknown
  ) => Promise<{ filePath: string; transferKey: string }>
  const readSelectedBot = async (exported: { filePath: string; transferKey: string }) => {
    const envelope = JSON.parse(readFileSync(exported.filePath, 'utf8')) as { payload: string }
    const bundle = JSON.parse(decryptAesGcmCombined(envelope.payload, exported.transferKey)) as {
      snapshot: MobileWorkspaceSnapshot
    }
    return bundle.snapshot.selectedBotId
  }

  expect(await readSelectedBot(await exportBundle(mainFrameEvent(sender)))).toBe('initial-bot')

  let delayedId = ''
  onRefresh = (id) => { delayedId = id }
  vi.useFakeTimers()
  try {
    const timedOut = exportBundle(mainFrameEvent(sender))
    expect(delayedId).toBeTruthy()
    await vi.advanceTimersByTimeAsync(3_100)
    expect(await readSelectedBot(await timedOut)).toBe('initial-bot')
  } finally {
    vi.useRealTimers()
  }

  sender.pushSnapshot(delayedId, 'late-fresh-bot')
  onRefresh = () => undefined
  vi.useFakeTimers()
  try {
    const next = exportBundle(mainFrameEvent(sender))
    await vi.advanceTimersByTimeAsync(3_100)
    expect(await readSelectedBot(await next)).toBe('late-fresh-bot')
  } finally {
    vi.useRealTimers()
  }
})

it('rejects non-primary senders on all handle channels and ignores them on all one-way channels', async () => {
  const primary = (fixture.primaryWindow as { webContents: Renderer }).webContents
  const foreign = new Renderer()
  const invalidEvents: Array<[string, unknown]> = [
    ['foreign renderer', mainFrameEvent(foreign)],
    ['subframe', { sender: primary, senderFrame: { id: 'sub' } }],
    ['null senderFrame', { sender: primary, senderFrame: null }],
    ['missing senderFrame', { sender: primary }],
    ['undefined event', undefined]
  ]
  const handleChannels = [
    MOBILE_SYNC_CHANNELS.getState,
    MOBILE_SYNC_CHANNELS.start,
    MOBILE_SYNC_CHANNELS.stop,
    MOBILE_SYNC_CHANNELS.rotatePairing,
    MOBILE_SYNC_CHANNELS.setBindMode,
    MOBILE_SYNC_CHANNELS.setIncludeDirectCredentials,
    MOBILE_SYNC_CHANNELS.revokeDevice,
    MOBILE_SYNC_CHANNELS.exportOfflineBundle
  ]
  for (const [label, event] of invalidEvents) {
    for (const channel of handleChannels) {
      const handler = fixture.handle.get(channel)!
      await expect(
        Promise.resolve().then(() => handler(event, 'tailscale-localhost')),
        `${label} -> ${channel}`
      ).rejects.toThrow('Desktop window required')
    }
    for (const listener of fixture.on.values()) {
      expect(() => listener(event, 'req-1', { ok: true })).not.toThrow()
    }
  }
  // Server never started and no snapshot was accepted from an invalid sender.
  const state = await (fixture.handle.get(MOBILE_SYNC_CHANNELS.getState)! as (ev: unknown) => MobileSyncStateView)(
    mainFrameEvent(primary)
  )
  expect(state.running).toBe(false)
})

it("upgrades a legacy enabled file to bindMode 'all' with a one-time hint, then persists setBindMode with 0600", async () => {
  const prefsPath = join(fixture.directory, 'mobile-sync-enabled.json')
  writeFileSync(prefsPath, `${JSON.stringify({ enabled: true })}\n`, { mode: 0o600 })

  const primaryEvent = () => mainFrameEvent((fixture.primaryWindow as { webContents: Renderer }).webContents)
  const getState = fixture.handle.get(MOBILE_SYNC_CHANNELS.getState)! as (event: unknown) => MobileSyncStateView
  const initial = getState(primaryEvent())
  expect(initial.bindMode).toBe('all')
  expect(initial.recommendTailscaleBind).toBe(true)

  const setBindMode = fixture.handle.get(MOBILE_SYNC_CHANNELS.setBindMode)! as (
    event: unknown,
    mode: unknown
  ) => MobileSyncStateView
  expect(() => setBindMode(primaryEvent(), 'lan')).toThrow(TypeError)

  const switched = setBindMode(primaryEvent(), 'tailscale-localhost')
  expect(switched.bindMode).toBe('tailscale-localhost')
  expect(switched.recommendTailscaleBind).toBe(false)
  expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({
    enabled: true,
    bindMode: 'tailscale-localhost'
  })
  if (process.platform !== 'win32') {
    expect(statSync(prefsPath).mode & 0o777).toBe(0o600)
  }

  // Starting and stopping keep the persisted bindMode alongside `enabled`.
  const started = await (fixture.handle.get(MOBILE_SYNC_CHANNELS.start)! as (event: unknown) => Promise<MobileSyncStateView>)(primaryEvent())
  expect(started.bindMode).toBe('tailscale-localhost')
  expect(started.hosts.length).toBeGreaterThan(0)
  for (const host of started.hosts) {
    expect(isLoopbackOrTailscaleAddress(host), host).toBe(true)
  }
  await (fixture.handle.get(MOBILE_SYNC_CHANNELS.stop)! as (event: unknown) => Promise<MobileSyncStateView>)(primaryEvent())
  expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({
    enabled: false,
    bindMode: 'tailscale-localhost'
  })
})


it('keeps the legacy upgrade recommendation across Stop/Start and relaunch until setBindMode is called explicitly', async () => {
  const prefsPath = join(fixture.directory, 'mobile-sync-enabled.json')
  writeFileSync(prefsPath, `${JSON.stringify({ enabled: true })}\n`, { mode: 0o600 })

  const relaunch = async () => {
    await stopServer()
    vi.resetModules()
    fixture.on.clear()
    fixture.handle.clear()
    const ipc = await import('./mobileSyncIpc')
    stopServer = ipc.stopMobileSyncServer
    ipc.registerMobileSyncIpc(() => fixture.primaryWindow as never)
    const primaryEvent = () => mainFrameEvent((fixture.primaryWindow as { webContents: Renderer }).webContents)
    return {
      getState: () => (fixture.handle.get(MOBILE_SYNC_CHANNELS.getState)! as (event: unknown) => MobileSyncStateView)(primaryEvent()),
      start: () => (fixture.handle.get(MOBILE_SYNC_CHANNELS.start)! as (event: unknown) => Promise<MobileSyncStateView>)(primaryEvent()),
      stop: () => (fixture.handle.get(MOBILE_SYNC_CHANNELS.stop)! as (event: unknown) => Promise<MobileSyncStateView>)(primaryEvent()),
      setBindMode: (mode: unknown) => (fixture.handle.get(MOBILE_SYNC_CHANNELS.setBindMode)! as (
        event: unknown,
        mode: unknown
      ) => MobileSyncStateView)(primaryEvent(), mode)
    }
  }

  const first = await relaunch()
  expect(first.getState().recommendTailscaleBind).toBe(true)
  await first.stop()
  expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({ enabled: false })

  // Relaunch after Stop: the one-time hint must still be pending.
  const second = await relaunch()
  expect(second.getState()).toMatchObject({ bindMode: 'all', recommendTailscaleBind: true })
  await second.start()
  expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({ enabled: true })

  // Relaunch after Start: still pending.
  const third = await relaunch()
  expect(third.getState()).toMatchObject({ bindMode: 'all', recommendTailscaleBind: true })

  // Explicit choice (even keeping 'all') dismisses the hint permanently.
  third.setBindMode('all')
  expect(JSON.parse(readFileSync(prefsPath, 'utf8'))).toEqual({ enabled: true, bindMode: 'all' })
  const fourth = await relaunch()
  expect(fourth.getState()).toMatchObject({ bindMode: 'all', recommendTailscaleBind: false })
})
