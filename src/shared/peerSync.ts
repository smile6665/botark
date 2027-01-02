export const PEER_SYNC_CHANNELS = {
  getState: 'bothub:peer-sync:get-state',
  start: 'bothub:peer-sync:start',
  stop: 'bothub:peer-sync:stop',
  rotateInvite: 'bothub:peer-sync:rotate-invite',
  pair: 'bothub:peer-sync:pair',
  accept: 'bothub:peer-sync:accept',
  decline: 'bothub:peer-sync:decline',
  revoke: 'bothub:peer-sync:revoke',
  cancelDm: 'bothub:peer-sync:cancel-dm',
  send: 'bothub:peer-sync:send',
  createRoom: 'bothub:peer-sync:create-room',
  addRoomMember: 'bothub:peer-sync:add-room-member',
  renameRoom: 'bothub:peer-sync:rename-room',
  leaveRoom: 'bothub:peer-sync:leave-room',
  sendRoom: 'bothub:peer-sync:send-room',
  setRoomMuted: 'bothub:peer-sync:set-room-muted',
  setRoomArchived: 'bothub:peer-sync:set-room-archived',
  attachBot: 'bothub:peer-sync:attach-bot',
  admitBot: 'bothub:peer-sync:admit-bot',
  dispatchBot: 'bothub:peer-sync:dispatch-bot',
  approveBot: 'bothub:peer-sync:approve-bot',
  denyBot: 'bothub:peer-sync:deny-bot',
  recallBot: 'bothub:peer-sync:recall-bot',
  revokeBotCert: 'bothub:peer-sync:revoke-bot-cert',
  listIsolatedBots: 'bothub:peer-sync:list-isolated-bots',
  setRelay: 'bothub:peer-sync:set-relay',
  clearRelay: 'bothub:peer-sync:clear-relay',
  stateChanged: 'bothub:peer-sync:state-changed',
  inbound: 'bothub:peer-sync:inbound',
  inviteLink: 'bothub:peer-sync:invite-link',
  inviteLinkReady: 'bothub:peer-sync:invite-link-ready'
} as const

export interface PeerTranscriptEntry {
  id: string
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
}

export interface PeerDmOutbox {
  /** Slots left for this peer. Queued room messages use the same slots. */
  remaining: number
  limit: number
  /** Queued DMs that can still be cancelled. `retry` means a send was already attempted. */
  pending: readonly { id: string; preview: string; retry: boolean }[]
}

export interface PeerSyncPeerView {
  dmOutbox?: PeerDmOutbox
  peerId: string
  label: string
  status: 'pending' | 'paired' | 'revoked'
  sas: string | null
  remoteAccepted: boolean
  connected: boolean
  endpoints: readonly string[]
  /** Capabilities negotiated on the last handshake. Empty until then. */
  caps: readonly string[]
}

export interface PeerRoomMemberView {
  peerId: string
  role: 'admin' | 'member'
  joinedEpoch: number
  label: string | null
  /** This desktop can deliver a room frame to that member on a paired session. */
  linked: boolean
}

/** Schema-ready bot row. No account id, session id, or Hermes key. */
export interface PeerRoomBotView {
  botRef: string
  ownerPeerId: string
  displayName: string
  certId: string
}

export interface PeerRoomMessageView {
  id: string
  roomId: string
  epoch: number
  lamport: number
  from: string
  body: string
  at: number
  direction: 'in' | 'out'
  certId?: string
  botName?: string
}

export interface PeerLocalBotView {
  certId: string
  roomId: string
  botRef: string
  displayName: string
}

export interface PeerPendingBotView {
  certId: string
  roomId: string
  ownerPeerId: string
  displayName: string
}

/** Local Decision Inbox card. The body is the exact text an approval may send. */
export interface PeerBotApprovalView {
  approvalId: string
  nonce: string
  roomId: string
  rosterEpoch: number
  certId: string
  displayName: string
  body: string
  expiresAt: number
}

export interface PeerRoomView {
  roomId: string
  title: string
  epoch: number
  joinedEpoch: number
  role: 'admin' | 'member'
  muted: boolean
  archived: boolean
  left: boolean
  adminRevoked: boolean
  conflict: { epoch: number } | null
  members: readonly PeerRoomMemberView[]
  bots: readonly PeerRoomBotView[]
}

export interface PeerSyncStateView {
  /** This desktop's own PeerSync identity fingerprint, or null when no identity is available. */
  peerId: string | null
  running: boolean
  /** Set when the OS keychain cannot hold the identity. PeerSync stays off. */
  disabledReason: string | null
  port: number | null
  hosts: readonly string[]
  inviteToken: string | null
  inviteExpiresAt: number | null
  peers: readonly PeerSyncPeerView[]
  transcripts: Readonly<Record<string, readonly PeerTranscriptEntry[]>>
  rooms: readonly PeerRoomView[]
  roomTranscripts: Readonly<Record<string, readonly PeerRoomMessageView[]>>
  localBots: readonly PeerLocalBotView[]
  pendingBots: readonly PeerPendingBotView[]
  botApprovals: readonly PeerBotApprovalView[]
  relay: {
    enabled: boolean
    url: string | null
    status: 'off' | 'connecting' | 'registered' | 'error'
    error: string | null
  }
}

export interface PeerInbound {
  peerId: string
  id: string
  from: string
  body: string
  at: number
}

/**
 * A validated `botark://peer-invite` deep link delivered to the renderer for review.
 * Pre-fills the pairing dialog only; it never starts PeerSync, dials, or accepts a peer.
 */
export interface PeerInviteLinkEvent {
  token: string
  peerId: string
  label?: string
  expiresAt: number
}

export interface PeerIsolatedBotCatalog {
  supported: ReadonlyArray<{
    platformId: string
    name: string
    accounts: ReadonlyArray<{ id: string; label: string }>
  }>
  unsupported: ReadonlyArray<{
    platformId: string
    name: string
    reason: string
  }>
}

export interface PeerSyncBridge {
  getState(): Promise<PeerSyncStateView>
  start(): Promise<PeerSyncStateView>
  stop(): Promise<PeerSyncStateView>
  rotateInvite(): Promise<PeerSyncStateView>
  pair(token: string): Promise<PeerSyncStateView>
  accept(peerId: string): Promise<PeerSyncStateView>
  decline(peerId: string): Promise<PeerSyncStateView>
  revoke(peerId: string): Promise<PeerSyncStateView>
  /** Drop a queued DM. Resolves to false when its delivery status changed since `retry` was read. */
  cancelDm?(peerId: string, id: string, retry: boolean): Promise<boolean>
  send(peerId: string, body: string): Promise<{ id: string }>
  createRoom(title: string): Promise<{ roomId: string }>
  addRoomMember(roomId: string, peerId: string): Promise<PeerSyncStateView>
  renameRoom(roomId: string, title: string): Promise<PeerSyncStateView>
  leaveRoom(roomId: string): Promise<PeerSyncStateView>
  sendRoom(roomId: string, body: string): Promise<{ id: string }>
  setRoomMuted(roomId: string, muted: boolean): Promise<PeerSyncStateView>
  setRoomArchived(roomId: string, archived: boolean): Promise<PeerSyncStateView>
  attachBot(roomId: string, displayName: string, accountId: string, platformId?: string): Promise<{ certId: string; botRef: string; admitted: boolean }>
  listIsolatedBots(): Promise<PeerIsolatedBotCatalog>
  admitBot(roomId: string, certId: string): Promise<PeerSyncStateView>
  dispatchBot(roomId: string, certId: string): Promise<{ approvalId: string }>
  approveBot(approvalId: string, nonce: string, roomId: string, rosterEpoch: number, certId: string, body: string): Promise<{ id: string }>
  denyBot(approvalId: string): Promise<PeerSyncStateView>
  recallBot(roomId: string, certId: string): Promise<PeerSyncStateView>
  revokeBotCert(roomId: string, certId: string): Promise<PeerSyncStateView>
  setRelay(enabled: boolean, url: string | null): Promise<PeerSyncStateView>
  clearRelay(): Promise<PeerSyncStateView>
  onStateChanged(listener: (state: PeerSyncStateView) => void): () => void
  onInbound(listener: (message: PeerInbound) => void): () => void
  /** Subscribe to validated `botark://peer-invite` deep links. Signals readiness so queued links flush once. */
  onInviteLink?(listener: (invite: PeerInviteLinkEvent) => void): () => void
}
