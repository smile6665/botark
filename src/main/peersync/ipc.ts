/**
 * Desktop IPC for human PeerSync DMs.
 * The sender must be a desktop window's main frame, same check as `registerWorkspaceIpc`.
 */
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { assertPrimaryWindowSender } from '../ipcSenderGuard'
import { PEER_SYNC_CHANNELS, type PeerInbound, type PeerSyncStateView } from '@shared/peerSync'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { isPeerSyncError } from './errors'
import { PeerSyncIdentity, safeStorageIdentityBox } from './identity'
import { hasPersistedPeerRoom, setPeerRoomProbe } from './peerRoomProbe'
import { PeerSyncService } from './service'

// When PeerSync has not started (or is disabled/stopped), fall back to the
// persisted room store so a peer room never looks like a local room.
setPeerRoomProbe((roomId) =>
  service ? service.hasRoom(roomId) : hasPersistedPeerRoom(app.getPath('userData'), roomId)
)

let registered = false
let service: PeerSyncService | null = null
let disabledReason: string | null = null
let opening: Promise<PeerSyncService> | null = null

export function assertPeerSyncDesktopWindow(
  event: IpcMainInvokeEvent,
  getWindow: () => BrowserWindow | null
): void {
  assertPrimaryWindowSender(event, getWindow)
}

function idleState(): PeerSyncStateView {
  return {
    peerId: null,
    running: false,
    disabledReason,
    port: null,
    hosts: [],
    inviteToken: null,
    inviteExpiresAt: null,
    peers: [],
    transcripts: {},
    rooms: [],
    roomTranscripts: {},
    localBots: [],
    pendingBots: [],
    botApprovals: [],
    relay: { enabled: false, url: null, status: 'off', error: null }
  }
}

function publish(state: PeerSyncStateView): void {
  const next = { ...state, disabledReason }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(PEER_SYNC_CHANNELS.stateChanged, next)
    } catch {
      /* The renderer can disappear while a peer changes. */
    }
  }
}

function publishInbound(message: PeerInbound): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    try {
      win.webContents.send(PEER_SYNC_CHANNELS.inbound, message)
    } catch {
      /* ignore */
    }
  }
}

async function openService(): Promise<PeerSyncService> {
  if (service) return service
  if (disabledReason) throw new Error(disabledReason)
  if (!opening) {
    opening = (async () => {
      const directory = join(app.getPath('userData'), 'peer-sync')
      const box = await safeStorageIdentityBox()
      const identity = PeerSyncIdentity.open(directory, box)
      const created = new PeerSyncService({
        directory,
        identity,
        onState: publish,
        onInbound: publishInbound,
        onBotApproval: (approval) => {
          void import('../notifications/notificationsIpc').then((mod) => mod.tryNotify({
            key: `approval:${approval.approvalId}`,
            category: 'approvals',
            kind: 'approval',
            title: nativeDisplayCopy('决策收件箱', 'Decision inbox'),
            body: `${approval.displayName}: ${approval.body}`.slice(0, 180),
            roomId: approval.roomId,
            decisionId: approval.approvalId
          })).catch(() => undefined)
        }
      })
      service = created
      return created
    })().catch((error: unknown) => {
      disabledReason = error instanceof Error ? error.message : 'OS keychain encryption is unavailable. PeerSync stays disabled.'
      opening = null
      throw error
    })
  }
  return opening
}

export function registerPeerSyncIpc(getWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  ipcMain.handle(PEER_SYNC_CHANNELS.getState, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    try {
      const node = service ?? (disabledReason ? null : await openService().catch(() => null))
      if (!node) return idleState()
      return { ...node.getState(), disabledReason }
    } catch (error) {
      if (disabledReason || isPeerSyncError(error, 'identity-unavailable')) return idleState()
      throw error
    }
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.start, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    return (await openService()).start()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.stop, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (!service) return idleState()
    return service.stop()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.rotateInvite, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    return (await openService()).rotateInvite()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.pair, async (event, token: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof token !== 'string') throw new TypeError('Invite token must be a string')
    return (await openService()).pair(token)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.accept, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).accept(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.decline, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).decline(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.revoke, async (event, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).revoke(peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.cancelDm, async (event, peerId: unknown, id: unknown, retry: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    if (typeof id !== 'string') throw new TypeError('id must be a string')
    if (typeof retry !== 'boolean') throw new TypeError('retry must be a boolean')
    return (await openService()).cancelDm(peerId, id, retry)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.send, async (event, peerId: unknown, body: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    if (typeof body !== 'string') throw new TypeError('body must be a string')
    return (await openService()).send(peerId, body)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.createRoom, async (event, title: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof title !== 'string') throw new TypeError('title must be a string')
    return (await openService()).createRoom(title)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.addRoomMember, async (event, roomId: unknown, peerId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof peerId !== 'string') throw new TypeError('peerId must be a string')
    return (await openService()).addRoomMember(roomId, peerId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.renameRoom, async (event, roomId: unknown, title: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof title !== 'string') throw new TypeError('title must be a string')
    return (await openService()).renameRoom(roomId, title)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.leaveRoom, async (event, roomId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    return (await openService()).leaveRoom(roomId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.sendRoom, async (event, roomId: unknown, body: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof body !== 'string') throw new TypeError('body must be a string')
    return (await openService()).sendRoom(roomId, body)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.setRoomMuted, async (event, roomId: unknown, muted: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof muted !== 'boolean') throw new TypeError('muted must be a boolean')
    return (await openService()).setRoomMuted(roomId, muted)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.setRoomArchived, async (event, roomId: unknown, archived: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof archived !== 'boolean') throw new TypeError('archived must be a boolean')
    return (await openService()).setRoomArchived(roomId, archived)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.attachBot, async (event, roomId: unknown, displayName: unknown, accountId: unknown, platformId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof displayName !== 'string') throw new TypeError('displayName must be a string')
    if (typeof accountId !== 'string') throw new TypeError('accountId must be a string')
    if (platformId !== undefined && typeof platformId !== 'string') throw new TypeError('platformId must be a string')
    return (await openService()).attachBot(roomId, displayName, accountId, platformId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.listIsolatedBots, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    const { listIsolatedBotCatalog } = await import('./isolated-adapters')
    return listIsolatedBotCatalog()
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.admitBot, async (event, roomId: unknown, certId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof certId !== 'string') throw new TypeError('certId must be a string')
    return (await openService()).admitBot(roomId, certId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.dispatchBot, async (event, roomId: unknown, certId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof certId !== 'string') throw new TypeError('certId must be a string')
    return (await openService()).dispatchBot(roomId, certId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.approveBot, async (event, approvalId: unknown, nonce: unknown, roomId: unknown, rosterEpoch: unknown, certId: unknown, body: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof approvalId !== 'string' || typeof nonce !== 'string' || typeof roomId !== 'string' || typeof certId !== 'string' || typeof body !== 'string') {
      throw new TypeError('Bot approval is invalid')
    }
    if (typeof rosterEpoch !== 'number') throw new TypeError('rosterEpoch must be a number')
    return (await openService()).approveBot({ approvalId, nonce, roomId, rosterEpoch, certId, body })
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.denyBot, async (event, approvalId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof approvalId !== 'string') throw new TypeError('approvalId must be a string')
    return (await openService()).denyBot(approvalId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.recallBot, async (event, roomId: unknown, certId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof certId !== 'string') throw new TypeError('certId must be a string')
    return (await openService()).recallBot(roomId, certId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.revokeBotCert, async (event, roomId: unknown, certId: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof roomId !== 'string') throw new TypeError('roomId must be a string')
    if (typeof certId !== 'string') throw new TypeError('certId must be a string')
    return (await openService()).revokeBotCert(roomId, certId)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.setRelay, async (event, enabled: unknown, url: unknown) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    if (url !== null && typeof url !== 'string') throw new TypeError('url must be a string or null')
    if (typeof url === 'string' && url.length > 300) throw new TypeError('url is too long')
    return (await openService()).setRelay(enabled, url)
  })

  ipcMain.handle(PEER_SYNC_CHANNELS.clearRelay, async (event) => {
    assertPeerSyncDesktopWindow(event, getWindow)
    return (await openService()).clearRelay()
  })
}

export async function stopPeerSync(): Promise<void> {
  if (!service) return
  await service.stop()
}
