/**
 * Direct LAN / Tailscale human DM.
 * Noise_IKpsk2 carries the invite. Noise_IK with a pinned static key carries reconnects.
 * DMs stay blocked until both owners Accept. A local revoke tombstone blocks reconnects.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { CipherState, CipherStateOptions } from '../crypto/noise/index'
import type { PeerBotApprovalView, PeerInbound, PeerSyncStateView } from '@shared/peerSync'
import { resolveDialTarget } from './dial'
import { RelayClient, RelayPeerSocket } from './relay/client'
import { RelayConfigStore, type RelayStateView } from './relay-config'
import { normalizeRelayUrl } from './relay/url'
import { PEER_SOCKET_OPEN, type PeerSocket } from './socket'
import { MOBILE_SYNC_PORT, assertDialableAddress, parsePeerEndpoint } from './endpoints'
import {
  ListenPortStore,
  formatPeerEndpoint,
  peerSyncListenPorts,
  peerSyncRecoveryPorts
} from './listen-port'
import { acceptRemoteTrigger, ISOLATED_DISPATCH_TIMEOUT_MS, runIsolatedDispatch } from './bot-runner'
import { createIsolatedModel, DEFAULT_ISOLATED_PLATFORM, isolatedAdapterReason } from './isolated-adapters'
import { BotCertStore } from './bot-cert-store'
import { BotGuardrails } from './bot-guardrails'
import { decodeFrame, decodeHeader, encodeFrame, encodeUtf8, hasLoneSurrogate, isBotFrame, type PeerFrame } from './envelope'
import { OutboundApprovalGate, releaseApprovedReply, type ApprovalBinding } from './outbound-approval'
import { PeerSyncError, isPeerSyncError } from './errors'
import { PeerFiles } from './files'
import { HandshakeAdmission, InviteStrikes } from './strike'
import {
  beginPairingResponder,
  beginReconnectResponder,
  buildPairingMsg1,
  buildReconnectMsg1,
  finishPairingInitiator,
  finishPairingResponder,
  finishReconnectInitiator,
  finishReconnectResponder,
  openFrame,
  sealFrame,
  type OpenSession
} from './handshake'
import { discoverPeerSyncHosts } from './hosts'
import { PeerSyncIdentity } from './identity'
import { createInvite, decodeInvite } from './invite'
import { inviteIdFromNonce, bytesToBase64Url, decodeBase64Url, safeEqualBytes } from './keys'
import { RoomHub } from './room-hub'
import {
  CONNECT_TIMEOUT_MS,
  HANDSHAKE_TIMEOUT_MS,
  IP_ATTEMPT_LIMIT,
  IP_ATTEMPT_WINDOW_MS,
  IP_UPGRADE_LIMIT,
  MAX_CONCURRENT_HANDSHAKES,
  OUTBOX_BUFFER_CAP,
  OUTBOX_PER_PEER,
  ROSTER_OUTBOX_PER_PEER,
  PEER_SYNC_MAX_PAYLOAD,
  PEER_SYNC_PATH,
  PEER_SYNC_PORT,
  PEER_SYNC_RECOVERY_BACKOFF_BASE_MS,
  PEER_SYNC_RECOVERY_BACKOFF_MAX_MS,
  PEER_SYNC_RECOVERY_BATCH,
  PEER_SYNC_RECOVERY_TIMEOUT_MS,
  outboxMaySend
} from './limits'
import { PeerStore } from './peer-store'
import { initiatedBySmaller, keepExistingSocket } from './tiebreak'

export interface UpgradeObservation {
  url: string
  raw: string
}

export interface PeerSyncServiceOptions {
  directory: string
  identity: PeerSyncIdentity
  store?: PeerStore
  /** Addresses to bind. Production discovers LAN / Tailscale and never passes loopback. */
  bindHosts?: readonly string[]
  /** Hosts placed in invites. Defaults to the bound hosts, excluding loopback. */
  advertiseHosts?: readonly string[]
  port?: number
  allowLoopback?: boolean
  resolveHost?: (host: string) => Promise<readonly string[]>
  now?: () => number
  transportNonce?: CipherStateOptions
  onState?: (state: PeerSyncStateView) => void
  onInbound?: (message: PeerInbound) => void
  /** Local Decision Inbox card. Must not throw into the dispatch path. */
  onBotApproval?: (approval: PeerBotApprovalView) => void
  /** Test hook. Production uses one isolated adapter completion. */
  completeIsolated?: (accountId: string, prompt: string, signal: AbortSignal) => Promise<string>
  /** Isolated bot dispatch timeout. Production defaults to two minutes. */
  isolatedDispatchTimeoutMs?: number
  /** Test hook. Production reads `socket.bufferedAmount`. */
  bufferedAmount?: () => number
  /** TCP and WebSocket handshake limit. Aborted by `stop()`. */
  connectTimeoutMs?: number
  /** Lets tests write an authenticated frame on an existing Noise link. */
  allowTestFrames?: boolean
  /** Test hook. Production leaves this unset. */
  onRelaySend?: () => void
  /** Debounce before an inbound DM is durable and acked. */
  flushDelayMs?: number
  /** Test override. Production loads `relay.json`. */
  relayUrl?: string
  relayEnabled?: boolean
}

interface ActiveInvite {
  token: string
  nonce: Uint8Array
  inviteId: string
  expiresAt: number
  strikes: InviteStrikes
}

interface Link {
  socket: PeerSocket
  send: CipherState
  recv: CipherState
  peerId: string
  localInitiated: boolean
  sas: string
  via: 'direct' | 'relay'
}

const REDIAL_MAX_MS = 2_000
const DIRECT_UPGRADE_MAX_MS = 5 * 60_000

/**
 * A disconnected peer is retried quickly. A peer that already works over the
 * relay only needs an occasional direct probe, so that delay doubles to five minutes.
 */
export function redialDelayMs(attempt: number, overRelay: boolean): number {
  if (overRelay && attempt > 0) return Math.min(DIRECT_UPGRADE_MAX_MS, 1_000 * 2 ** attempt)
  return Math.min(REDIAL_MAX_MS, 40 + attempt * 80)
}

/**
 * Wait before the next fallback-port sweep for one peer. The saved endpoint is still
 * retried at the redial pace. Only the sweep backs off, so co-located listeners
 * see about one stray probe a minute from a peer that stays offline.
 */
export function recoverySweepDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(PEER_SYNC_RECOVERY_BACKOFF_MAX_MS, PEER_SYNC_RECOVERY_BACKOFF_BASE_MS * 2 ** attempt)
  return base + Math.floor(base * 0.25 * random())
}

/** Queue changes within this window reach the renderer as one state update. */
const PUBLISH_COALESCE_MS = 50

export class PeerSyncService {
  private readonly files: PeerFiles
  private readonly store: PeerStore
  private readonly listenPorts: ListenPortStore
  private readonly now: () => number
  /** Every direct upgrade: per-IP rate plus the concurrent handshake cap. */
  private readonly admission: HandshakeAdmission
  /** Pairing attempts only, so reconnect traffic cannot lock a new peer out of an invite. */
  private readonly pairAdmission: HandshakeAdmission
  private readonly links = new Map<string, Link>()
  private readonly pendingAccept = new Set<string>()
  private readonly dialing = new Set<string>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private publishTimer: ReturnType<typeof setTimeout> | null = null
  /** At most one pending redial per peer. */
  private readonly redialTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Fallback-port sweeps already made for an unreachable peer, on the monotonic clock. */
  private readonly recoverySweeps = new Map<string, { attempt: number; nextAt: number }>()
  private readonly backpressureTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Sockets still inside pairing or reconnect, inbound and outbound. */
  private readonly handshakes = new Set<PeerSocket>()
  private readonly relayStore: RelayConfigStore
  private relay: RelayClient | null = null
  private relayStatus: RelayStateView['status'] = 'off'
  private relayError: string | null = null
  private readonly peerRelayHints = new Map<string, string>()
  private readonly relayInbound = new Map<string, PeerSocket>()
  /** Inbound acks held until the transcript and seen.json flush. */
  private readonly pendingAcks: Array<{ peerId: string; id: string }> = []
  /** Room message acks held until the room transcript flush. */
  private readonly pendingRoomAcks: Array<{ peerId: string; id: string }> = []
  private readonly rooms: RoomHub
  private readonly certs: BotCertStore
  private readonly guardrails: BotGuardrails
  private readonly approvals: OutboundApprovalGate
  private readonly inflightDispatch = new Set<string>()
  private dispatchAbort = new AbortController()
  /** Serializes start and stop so an older stop cannot clear a newer listener. */
  private gate: Promise<unknown> = Promise.resolve()
  /** Serializes relay start/stop so a reconnect cannot leave two clients. */
  private relayGate: Promise<unknown> = Promise.resolve()
  private generation = 0
  private dialAbort = new AbortController()
  private http: HttpServer[] = []
  private wss: WebSocketServer | null = null
  private invite: ActiveInvite | null = null
  private running = false
  private port: number | null = null
  private hosts: string[] = []
  /** Assigned before the server is constructed so the limit is in place before any byte is buffered. */
  readonly maxPayload = PEER_SYNC_MAX_PAYLOAD
  readonly upgradeLog: UpgradeObservation[] = []

  /** In-flight handshake slots. A stopped listener reports zero. */
  get handshakeSlots(): number {
    return this.admission.inFlight
  }

  constructor(private readonly options: PeerSyncServiceOptions) {
    this.now = options.now ?? Date.now
    this.store = options.store ?? new PeerStore(options.directory, { now: this.now })
    this.listenPorts = new ListenPortStore(options.directory)
    this.files = new PeerFiles(options.directory, {
      onDurable: () => this.deliverPendingAcks(),
      flushDelayMs: options.flushDelayMs
    })
    this.admission = new HandshakeAdmission(this.now, IP_UPGRADE_LIMIT, IP_ATTEMPT_WINDOW_MS, MAX_CONCURRENT_HANDSHAKES)
    this.pairAdmission = new HandshakeAdmission(this.now, IP_ATTEMPT_LIMIT, IP_ATTEMPT_WINDOW_MS)
    this.relayStore = new RelayConfigStore(options.directory)
    if (options.relayUrl !== undefined || options.relayEnabled !== undefined) {
      this.relayStore.save(options.relayEnabled === true, options.relayUrl ?? null)
    }
    this.certs = new BotCertStore(options.directory, { now: this.now, flushDelayMs: options.flushDelayMs })
    this.guardrails = new BotGuardrails(options.directory, { now: this.now, flushDelayMs: options.flushDelayMs })
    this.approvals = new OutboundApprovalGate(this.now)
    this.rooms = new RoomHub(options.directory, {
      selfId: options.identity.peerId,
      signPub: bytesToBase64Url(options.identity.signingPublicKey()),
      signingKey: () => options.identity.signingKeyObject(),
      now: this.now,
      pinnedSignPub: (peerId) => {
        const peer = this.store.getPeer(peerId)
        if (!peer || peer.status === 'revoked') return null
        return peer.signingPublicKey
      },
      isRevoked: (peerId) => this.store.getPeer(peerId)?.status === 'revoked',
      isDeliverable: (peerId) => this.dmOpen(peerId),
      supportsRooms: (peerId) => this.files.caps(peerId)?.includes('room.v1') === true,
      supportsBots: (peerId) => this.files.caps(peerId)?.includes('bot.v1') === true,
      lookupCert: (certId) => this.certs.getPublic(certId),
      listCerts: () => this.certs.listPublic(),
      saveCert: (cert, sig, ownerSignPub, keep) => this.certs.saveRemote(cert, sig, ownerSignPub, keep),
      label: (peerId) => {
        const label = this.store.getPeer(peerId)?.label
        return label ? label : null
      },
      enqueue: (peerId, frame) => {
        if (!('id' in frame) || typeof frame.id !== 'string') {
          throw new PeerSyncError('room-invalid', 'Room frame is missing an id')
        }
        const body = Buffer.from(encodeFrame(frame)).toString('utf8')
        const roster = frame.type === 'room.roster'
        this.files.enqueue({
          id: frame.id,
          peerId,
          body,
          createdAt: this.now(),
          channel: roster ? 'room-roster' : 'room'
        }, roster ? ROSTER_OUTBOX_PER_PEER : OUTBOX_PER_PEER)
        this.flush(peerId)
      },
      queuedRosterEpochs: (peerId, roomId) => this.files.queuedRosterEpochs(peerId, roomId),
      directoryRevision: () => this.store.revision + this.files.sessionRevision,
      enqueueRosterInOrder: (peerId, frame) => {
        if (frame.type !== 'room.roster') throw new PeerSyncError('room-invalid', 'Only roster frames can be slotted')
        const body = Buffer.from(encodeFrame(frame)).toString('utf8')
        this.files.enqueueRosterInOrder({ id: frame.id, peerId, body, createdAt: this.now(), channel: 'room-roster' })
        this.flush(peerId)
      }
    }, {
      flushDelayMs: options.flushDelayMs ?? 50,
      onDurable: () => this.deliverPendingRoomAcks()
    })
  }

  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId)
  }

  getState(): PeerSyncStateView {
    const transcripts: Record<string, ReturnType<PeerFiles['transcript']>> = {}
    const peers = this.store.listPeers().map((peer) => {
      transcripts[peer.peerId] = this.files.transcript(peer.peerId)
      return {
        peerId: peer.peerId,
        label: peer.label,
        status: peer.status,
        dmOutbox: this.files.dmOutbox(peer.peerId),
        sas: this.files.sas(peer.peerId),
        remoteAccepted: this.files.remoteAccepted(peer.peerId),
        connected: this.links.has(peer.peerId),
        endpoints: peer.endpoints,
        caps: this.files.caps(peer.peerId) ?? []
      }
    })
    const rooms = this.rooms.snapshot()
    return {
      peerId: this.options.identity.peerId,
      running: this.running,
      disabledReason: null,
      port: this.port,
      hosts: [...this.hosts],
      inviteToken: this.invite?.token ?? null,
      inviteExpiresAt: this.invite?.expiresAt ?? null,
      peers,
      transcripts,
      rooms: rooms.rooms,
      roomTranscripts: rooms.transcripts,
      localBots: this.certs.listLocal().map((bot) => ({
        certId: bot.cert.certId,
        roomId: bot.cert.roomId,
        botRef: bot.botRef,
        displayName: bot.cert.displayName
      })),
      pendingBots: this.certs.listPublic().filter((bot) => {
        const room = rooms.rooms.find((item) => item.roomId === bot.cert.roomId)
        return Boolean(room && this.rooms.certAdmissible(bot.cert) && !room.bots.some((listed) => listed.certId === bot.cert.certId))
      }).map((bot) => ({
        certId: bot.cert.certId,
        roomId: bot.cert.roomId,
        ownerPeerId: bot.cert.ownerPeerId,
        displayName: bot.cert.displayName
      })),
      botApprovals: this.approvals.list(),
      relay: this.relayView()
    }
  }

  private relayView(): RelayStateView {
    const config = this.relayStore.get()
    return {
      enabled: config.enabled,
      url: config.url,
      status: config.enabled ? this.relayStatus : 'off',
      error: config.enabled ? this.relayError : null
    }
  }

  setRelay(enabled: boolean, url: string | null): PeerSyncStateView {
    this.relayStore.save(enabled, url)
    if (this.running) void this.enqueueRelay(() => this.syncRelay()).catch(() => undefined)
    return this.publish()
  }

  clearRelay(): PeerSyncStateView {
    this.relayStore.clear()
    if (this.running) void this.enqueueRelay(() => this.syncRelay()).catch(() => undefined)
    return this.publish()
  }

  async start(): Promise<PeerSyncStateView> {
    return this.enqueue(() => this.openListener())
  }

  async stop(): Promise<PeerSyncStateView> {
    return this.enqueue(() => this.shutdown())
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.gate.then(task, task)
    this.gate = run.then(() => undefined, () => undefined)
    return run
  }

  private enqueueRelay<T>(task: () => Promise<T>): Promise<T> {
    const run = this.relayGate.then(task, task)
    this.relayGate = run.then(() => undefined, () => undefined)
    return run
  }

  private async openListener(): Promise<PeerSyncStateView> {
    if (this.running) return this.publish()
    const generation = ++this.generation
    const requested = this.options.port ?? PEER_SYNC_PORT
    if (requested === MOBILE_SYNC_PORT) {
      throw new PeerSyncError('dial', 'PeerSync cannot bind the mobile sync port')
    }
    const hosts = [...(this.options.bindHosts ?? discoverPeerSyncHosts())]
    for (const host of hosts) assertDialableAddress(host, { allowLoopback: this.options.allowLoopback === true })
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxPayload,
      perMessageDeflate: false,
      skipUTF8Validation: true
    })
    let port = requested
    let boundHosts: string[] = []
    try {
      const opened = await this.bindListenPort(hosts, requested)
      port = opened.port
      boundHosts = opened.hosts
    } catch (error) {
      await this.closeListeners()
      if (this.generation === generation) {
        this.running = false
        this.port = null
        this.hosts = []
      }
      throw error
    }
    if (this.generation !== generation) {
      await this.closeListeners()
      return this.getState()
    }
    this.port = port
    this.hosts = boundHosts
    // Port 0 asks the OS for a throwaway port, which is not worth remembering.
    if (requested !== 0) this.listenPorts.save(port)
    this.running = true
    this.dispatchAbort = new AbortController()
    await this.enqueueRelay(() => this.syncRelay())
    for (const peer of this.store.listPeers()) {
      if (peer.status === 'revoked') continue
      if (this.options.identity.peerId < peer.peerId) {
        void this.dialPeer(peer.peerId).catch(() => this.scheduleRedial(peer.peerId))
      }
    }
    return this.publish()
  }

  private async shutdown(): Promise<PeerSyncStateView> {
    const generation = ++this.generation
    this.running = false
    this.dispatchAbort.abort()
    this.inflightDispatch.clear()
    await this.enqueueRelay(() => this.stopRelay())
    this.dialAbort.abort()
    this.dialAbort = new AbortController()
    this.admission.reset()
    this.pairAdmission.reset()
    this.dropInvite()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.publishTimer = null
    this.redialTimers.clear()
    this.recoverySweeps.clear()
    this.backpressureTimers.clear()
    for (const ws of this.handshakes) terminateQuietly(ws)
    this.handshakes.clear()
    this.relayInbound.clear()
    try {
      // Links are still open, so a clean shutdown can ack what this flush just made durable.
      this.rooms.flush()
      this.guardrails.flush()
      this.certs.flush()
      this.files.flush()
    } finally {
      for (const link of this.links.values()) this.closeLink(link)
      this.links.clear()
      this.files.clearInflight()
      this.pendingAcks.length = 0
      this.pendingRoomAcks.length = 0
      if (this.wss) {
        for (const client of this.wss.clients) terminateQuietly(client)
      }
      await this.closeListeners()
    }
    if (this.generation !== generation) return this.getState()
    this.port = null
    this.hosts = []
    return this.publish()
  }

  rotateInvite(): PeerSyncStateView {
    this.assertRunning()
    this.dropInvite()
    const endpoints = this.endpointHints()
    const created = createInvite({
      staticPublicKey: this.options.identity.publicKey(),
      signingPublicKey: this.options.identity.signingPublicKey(),
      endpoints,
      now: this.now()
    })
    this.invite = {
      token: created.token,
      nonce: created.invite.nonce,
      inviteId: inviteIdFromNonce(created.invite.nonce),
      expiresAt: created.invite.expiresAt,
      strikes: new InviteStrikes()
    }
    return this.publish()
  }

  async pair(token: string): Promise<PeerSyncStateView> {
    this.assertRunning()
    if (this.relayStore.get().enabled && !this.relayReady()) await this.syncRelay()
    const invite = decodeInvite(token, { now: this.now() })
    if (invite.peerId === this.options.identity.peerId) {
      throw new PeerSyncError('handshake', 'Refusing to pair this desktop with itself')
    }
    const revoked = this.store.getPeer(invite.peerId)
    if (revoked?.status === 'revoked') throw new PeerSyncError('peer-revoked', 'Refusing to dial a revoked peer')
    if (invite.endpoints.length === 0 && !this.relayReady()) {
      throw new PeerSyncError('dial', 'Invite has no dialable endpoint')
    }
    let last: unknown
    for (const endpoint of invite.endpoints) {
      try {
        const target = await resolveDialTarget(endpoint, {
          resolveHost: this.options.resolveHost,
          allowLoopback: this.options.allowLoopback === true
        })
        this.assertCleanUrl(target.url, invite.nonce)
        await this.dialPairing(target.url, invite.staticPublicKey, invite.signingPublicKey, invite.nonce, inviteIdFromNonce(invite.nonce), token)
        return this.publish()
      } catch (error) {
        last = error
      }
    }
    if (this.relayReady()) {
      try {
        await this.dialPairingViaRelay(invite.peerId, invite.staticPublicKey, invite.signingPublicKey, invite.nonce, inviteIdFromNonce(invite.nonce), token)
        return this.publish()
      } catch (error) {
        last = error
      }
    }
    throw last instanceof Error ? last : new PeerSyncError('dial', 'Could not dial the invite')
  }

  accept(peerId: string): PeerSyncStateView {
    const peer = this.store.getPeer(peerId)
    if (!peer) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    const staticKey = decodeBase64Url(peer.staticPublicKey, 32)
    const signPub = decodeBase64Url(peer.signingPublicKey, 32)
    if (!staticKey || !signPub) throw new PeerSyncError('store-corrupt', 'Stored peer public key is not canonical')
    this.store.markVerified(peerId, staticKey, signPub, this.now())
    this.pendingAccept.add(peerId)
    this.flush(peerId)
    return this.publish()
  }

  decline(peerId: string): PeerSyncStateView {
    const peer = this.store.getPeer(peerId)
    if (!peer) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    if (peer.status === 'pending') this.store.removePeer(peerId)
    this.forgetPeerQueue(peerId)
    const link = this.links.get(peerId)
    if (link) this.dropLink(peerId, link.socket)
    return this.publish()
  }

  revoke(peerId: string): PeerSyncStateView {
    const peer = this.store.getPeer(peerId)
    if (!peer) throw new PeerSyncError('peer-not-found', 'Peer was not found')
    this.store.revokePeer(peerId, this.now())
    this.forgetPeerQueue(peerId)
    this.recoverySweeps.delete(peerId)
    const link = this.links.get(peerId)
    if (link) {
      try {
        this.writeFrame(link, { v: 1, type: 'pair.revoke' })
      } catch {
        /* closing anyway */
      }
      this.dropLink(peerId, link.socket)
    }
    this.rooms.onPeerRevoked(peerId)
    return this.publish()
  }

  createRoom(title: string): { roomId: string } {
    const roomId = this.rooms.create(title)
    this.publish()
    return { roomId }
  }

  addRoomMember(roomId: string, peerId: string): PeerSyncStateView {
    this.rooms.addMember(roomId, peerId)
    return this.publish()
  }

  renameRoom(roomId: string, title: string): PeerSyncStateView {
    this.rooms.rename(roomId, title)
    return this.publish()
  }

  leaveRoom(roomId: string): PeerSyncStateView {
    this.rooms.leave(roomId)
    return this.publish()
  }

  setRoomMuted(roomId: string, muted: boolean): PeerSyncStateView {
    this.rooms.setMuted(roomId, muted)
    return this.publish()
  }

  setRoomArchived(roomId: string, archived: boolean): PeerSyncStateView {
    this.rooms.setArchived(roomId, archived)
    return this.publish()
  }

  sendRoom(roomId: string, body: string): { id: string } {
    const id = this.rooms.send(roomId, body)
    this.publish()
    return { id }
  }

  attachBot(roomId: string, displayName: string, accountId: string, platformId: string = DEFAULT_ISOLATED_PLATFORM): { certId: string; botRef: string; admitted: boolean } {
    const view = this.rooms.roomView(roomId)
    if (!view || view.left || view.conflict) throw new PeerSyncError('room-forbidden', 'That room cannot take a bot')
    this.rooms.assertBotSlot(roomId, this.options.identity.peerId)
    const issued = this.certs.issue({
      roomId,
      ownerPeerId: this.options.identity.peerId,
      ownerKey: this.options.identity.signingKeyObject(),
      displayName,
      accountId,
      platformId,
      now: this.now()
    })
    this.rooms.publishCert(issued.cert, issued.sig)
    let admitted = false
    if (view.role === 'admin') {
      this.rooms.admitBot(roomId, issued.botRef, issued.cert.certId)
      admitted = true
    }
    this.publish()
    return { certId: issued.cert.certId, botRef: issued.botRef, admitted }
  }

  admitBot(roomId: string, certId: string): PeerSyncStateView {
    const local = this.certs.getLocal(certId)
    const botRef = local?.botRef ?? randomBytes(16).toString('base64url')
    this.rooms.admitBot(roomId, botRef, certId)
    return this.publish()
  }

  /**
   * Local owner only. A remote mention does not reach this method.
   * The model call is one isolated adapter turn. The reply waits for approval.
   */
  async dispatchBot(roomId: string, certId: string): Promise<{ approvalId: string }> {
    if (acceptRemoteTrigger('') !== false) throw new PeerSyncError('room-forbidden', 'Remote text cannot start a bot run')
    const local = this.certs.getLocal(certId)
    if (!local || local.cert.roomId !== roomId || local.cert.ownerPeerId !== this.options.identity.peerId) {
      throw new PeerSyncError('room-forbidden', 'That bot is not on this desktop')
    }
    const unsupported = isolatedAdapterReason(local.platformId)
    if (unsupported) throw new PeerSyncError('unsupported', unsupported)
    const view = this.rooms.roomView(roomId)
    if (!view || view.left || view.conflict) throw new PeerSyncError('room-forbidden', 'That room cannot dispatch')
    if (!view.bots.some((bot) => bot.certId === certId)) throw new PeerSyncError('room-forbidden', 'Bot is not on the roster')
    const inflightKey = `${roomId}\0${certId}`
    if (this.inflightDispatch.has(inflightKey)) throw new PeerSyncError('room-forbidden', 'That bot is already running')
    const started = this.rooms.botDispatchState(roomId, certId)
    this.guardrails.assert(roomId, certId, started.hop, 0)
    this.inflightDispatch.add(inflightKey)
    const signal = this.dispatchAbort.signal
    try {
      const text = await runIsolatedDispatch({
        roomId,
        messages: this.rooms.promptMessages(roomId),
        timeoutMs: this.options.isolatedDispatchTimeoutMs ?? ISOLATED_DISPATCH_TIMEOUT_MS,
        signal,
        model: { complete: (prompt, runSignal) => this.completeIsolated(local.platformId, local.accountId, prompt, runSignal) }
      })
      if (signal.aborted) throw new PeerSyncError('room-forbidden', 'Bot dispatch was cancelled')
      const ready = this.rooms.botDispatchState(roomId, certId)
      const bytes = Buffer.byteLength(text, 'utf8')
      this.guardrails.assert(roomId, certId, ready.hop, bytes)
      const approval = this.approvals.create({
        roomId,
        rosterEpoch: ready.epoch,
        certId,
        displayName: local.cert.displayName,
        body: text,
        hop: ready.hop
      })
      try {
        this.options.onBotApproval?.(approval)
      } catch {
        /* A notification failure must not drop the local approval. */
      }
      this.publish()
      return { approvalId: approval.approvalId }
    } catch (error) {
      this.publish()
      throw error instanceof Error ? error : new PeerSyncError('room-forbidden', 'Bot dispatch failed')
    } finally {
      this.inflightDispatch.delete(inflightKey)
    }
  }

  approveBot(binding: ApprovalBinding): { id: string } {
    // Several replies may be waiting, and people may have spoken since. Count
    // hops now, and refuse before the single-use approval is spent.
    const hop = this.rooms.nextBotHop(binding.roomId)
    this.guardrails.assert(binding.roomId, binding.certId, hop, Buffer.byteLength(binding.body, 'utf8'))
    const id = releaseApprovedReply(
      this.approvals,
      binding,
      (approved) => {
        try {
          this.guardrails.assert(approved.roomId, approved.certId, hop, Buffer.byteLength(approved.body, 'utf8'))
          return true
        } catch {
          return false
        }
      },
      (approved) => {
        const local = this.certs.getLocal(approved.certId)
        const botKey = this.certs.signingKey(approved.certId)
        if (!local || !botKey) throw new PeerSyncError('room-forbidden', 'Bot certificate is unknown')
        return this.rooms.publishBotReply({
          roomId: approved.roomId,
          body: approved.body,
          hop,
          cert: local.cert,
          certSig: local.sig,
          botKey,
          approvalEpoch: approved.rosterEpoch
        })
      }
    )
    if (id === null) throw new PeerSyncError('room-forbidden', 'Bot reply was not approved')
    this.guardrails.commit(binding.roomId, binding.certId, Buffer.byteLength(binding.body, 'utf8'))
    this.publish()
    return { id }
  }

  denyBot(approvalId: string): PeerSyncStateView {
    this.approvals.deny(approvalId)
    return this.publish()
  }

  recallBot(roomId: string, certId: string): PeerSyncStateView {
    this.rooms.recallBot(roomId, certId)
    return this.publish()
  }

  revokeBotCert(roomId: string, certId: string): PeerSyncStateView {
    this.rooms.revokeBotCert(roomId, certId)
    return this.publish()
  }

  private completeIsolated(platformId: string, accountId: string, prompt: string, signal: AbortSignal): Promise<string> {
    if (this.options.completeIsolated) return this.options.completeIsolated(accountId, prompt, signal)
    return createIsolatedModel(platformId, accountId).complete(prompt, signal)
  }

  cancelDm(peerId: string, id: string, retry: boolean): boolean {
    if (!this.files.cancelDm(peerId, id, retry)) return false
    this.publish()
    return true
  }

  send(peerId: string, body: string): { id: string } {
    if (typeof body !== 'string' || body.length === 0 || body.length > 16000 || hasLoneSurrogate(body)) {
      throw new PeerSyncError('handshake', 'DM body is invalid')
    }
    if (!this.dmOpen(peerId)) {
      throw new PeerSyncError('dm-blocked', 'DMs stay blocked until both owners Accept')
    }
    const id = randomBytes(16).toString('base64url')
    const at = this.now()
    this.files.enqueue({ id, peerId, body, createdAt: at }, OUTBOX_PER_PEER)
    this.files.appendTranscript(peerId, { id, from: this.options.identity.peerId, body, at, direction: 'out' })
    this.flush(peerId)
    this.publish()
    return { id }
  }

  flush(peerId?: string): void {
    const ids = peerId ? [peerId] : [...this.links.keys()]
    for (const id of ids) {
      this.clearBackpressure(id)
      this.pump(id)
    }
  }

  /** Encrypt a frame on the live Noise link. Tests use this to reproduce a peer's ack. */
  sendTestFrame(peerId: string, frame: PeerFrame): void {
    if (!this.options.allowTestFrames) throw new PeerSyncError('handshake', 'Test frames are disabled')
    const link = this.links.get(peerId)
    if (!link) throw new PeerSyncError('peer-not-found', 'Peer is not connected')
    this.writeFrame(link, frame)
  }

  private async dialPairing(
    url: string,
    responderStatic: Uint8Array,
    responderSignPub: Uint8Array,
    nonce: Uint8Array,
    inviteId: string,
    token: string
  ): Promise<void> {
    const generation = this.generation
    const signal = this.dialAbort.signal
    const ws = await openSocket(url, { signal, timeoutMs: this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS })
    if (!this.stillRunning(generation)) {
      terminateQuietly(ws)
      throw new PeerSyncError('dial', 'Dial aborted')
    }
    const releaseHandshake = this.holdHandshake(ws)
    const frames = new FrameQueue(ws)
    try {
      const built = buildPairingMsg1({
        identity: this.options.identity,
        responderStatic,
        psk: nonce,
        inviteId,
        token: nonce,
        localEndpoints: this.endpointHints(),
        transportNonce: this.options.transportNonce
      })
      sendBinary(ws, encodeUtf8({ v: 1, type: 'pair' }))
      sendBinary(ws, built.message)
      const reply = await frames.next(HANDSHAKE_TIMEOUT_MS)
      const open = finishPairingInitiator(built.session, reply, { responderStatic, responderSignPub })
      const trailing = frames.drain()
      if (!this.stillRunning(generation)) {
        open.send.destroy()
        open.recv.destroy()
        terminateQuietly(ws)
        throw new PeerSyncError('dial', 'Dial aborted')
      }
      try {
        this.store.pairFromInvite(token, { now: this.now() })
      } catch (error) {
        if (!isPeerSyncError(error, 'peer-exists')) throw error
      }
      this.remember(open)
      this.adopt(ws, open, true, generation, trailing, 'direct')
    } catch (error) {
      frames.close()
      ws.close()
      throw error
    } finally {
      releaseHandshake()
    }
  }

  private async dialPairingViaRelay(
    peerId: string,
    responderStatic: Uint8Array,
    responderSignPub: Uint8Array,
    nonce: Uint8Array,
    inviteId: string,
    token: string
  ): Promise<void> {
    const socket = this.requireRelay().openPeerSocket(peerId)
    await this.dialPairingOnSocket(socket, responderStatic, responderSignPub, nonce, inviteId, token, 'relay')
  }

  private async dialPairingOnSocket(
    ws: PeerSocket,
    responderStatic: Uint8Array,
    responderSignPub: Uint8Array,
    nonce: Uint8Array,
    inviteId: string,
    token: string,
    via: 'direct' | 'relay'
  ): Promise<void> {
    const generation = this.generation
    const releaseHandshake = this.holdHandshake(ws)
    const frames = new FrameQueue(ws)
    try {
      const built = buildPairingMsg1({
        identity: this.options.identity,
        responderStatic,
        psk: nonce,
        inviteId,
        token: nonce,
        localEndpoints: this.endpointHints(),
        transportNonce: this.options.transportNonce
      })
      sendBinary(ws, encodeUtf8({ v: 1, type: 'pair' }))
      sendBinary(ws, built.message)
      const reply = await frames.next(HANDSHAKE_TIMEOUT_MS)
      const open = finishPairingInitiator(built.session, reply, { responderStatic, responderSignPub })
      const trailing = frames.drain()
      if (!this.stillRunning(generation)) {
        open.send.destroy()
        open.recv.destroy()
        terminateQuietly(ws)
        throw new PeerSyncError('dial', 'Dial aborted')
      }
      try {
        this.store.pairFromInvite(token, { now: this.now() })
      } catch (error) {
        if (!isPeerSyncError(error, 'peer-exists')) throw error
      }
      this.remember(open)
      this.adopt(ws, open, true, generation, trailing, via)
    } catch (error) {
      frames.close()
      ws.close()
      throw error
    } finally {
      releaseHandshake()
    }
  }

  private async dialPeerViaRelay(peerId: string, staticKey: Uint8Array, signPub: Uint8Array): Promise<void> {
    const socket = this.requireRelay().openPeerSocket(peerId)
    const generation = this.generation
    const releaseHandshake = this.holdHandshake(socket)
    const frames = new FrameQueue(socket)
    try {
      const built = buildReconnectMsg1({
        identity: this.options.identity,
        remoteStatic: staticKey,
        remotePeerId: peerId,
        localEndpoints: this.endpointHints(),
        transportNonce: this.options.transportNonce
      })
      sendBinary(socket, encodeUtf8({ v: 1, type: 'reconnect' }))
      sendBinary(socket, built.message)
      const reply = await frames.next(HANDSHAKE_TIMEOUT_MS)
      const open = finishReconnectInitiator(built.session, reply, {
        remoteStatic: staticKey,
        remoteSignPub: signPub,
        remotePeerId: peerId
      })
      const trailing = frames.drain()
      if (!this.stillRunning(generation)) {
        open.send.destroy()
        open.recv.destroy()
        terminateQuietly(socket)
        throw new PeerSyncError('dial', 'Dial aborted')
      }
      this.remember(open)
      this.adopt(socket, open, true, generation, trailing, 'relay')
    } catch (error) {
      frames.close()
      socket.close()
      throw error
    } finally {
      releaseHandshake()
    }
  }

  private async dialPeer(peerId: string): Promise<void> {
    if (this.dialing.has(peerId)) return
    const current = this.links.get(peerId)
    if (current?.via === 'direct') return
    const peer = this.store.getPeer(peerId)
    if (!peer || peer.status === 'revoked') return
    if (peer.endpoints.length === 0 && !this.relayReady() && !this.peerRelayHints.has(peerId)) return
    const staticKey = decodeBase64Url(peer.staticPublicKey, 32)
    const signPub = decodeBase64Url(peer.signingPublicKey, 32)
    if (!staticKey || !signPub) return
    this.dialing.add(peerId)
    try {
      let last: unknown
      const unanswered: string[] = []
      for (const endpoint of peer.endpoints) {
        try {
          await this.tryReconnect(peerId, endpoint, staticKey, signPub, this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS)
          return
        } catch (error) {
          last = error
          if (shouldProbeFallbackPorts(error)) unanswered.push(endpoint)
        }
      }
      if (unanswered.length > 0 && this.claimRecoverySweep(peerId)) {
        if (await this.sweepFallbackPorts(peerId, unanswered, staticKey, signPub)) return
      }
      if (this.links.get(peerId)?.via === 'relay') return
      if ((this.relayReady() || this.peerRelayHints.has(peerId)) && this.relayInitiator(peerId)) {
        try {
          await this.dialPeerViaRelay(peerId, staticKey, signPub)
          return
        } catch (error) {
          last = error
        }
      }
      if (last) throw last
    } finally {
      this.dialing.delete(peerId)
    }
  }

  /** True when this peer's backoff allows another fallback-port sweep, which it then counts. */
  private claimRecoverySweep(peerId: string): boolean {
    const now = performance.now()
    const previous = this.recoverySweeps.get(peerId)
    if (previous && now < previous.nextAt) return false
    const attempt = previous?.attempt ?? 0
    this.recoverySweeps.set(peerId, { attempt: attempt + 1, nextAt: now + recoverySweepDelayMs(attempt) })
    return true
  }

  /**
   * Look for a peer that moved to another port on the same host. Ports are probed in
   * small batches so a host that drops packets costs a few timeouts, not one per port.
   * Only the pinned peer can finish the handshake, so one port per host can win.
   */
  private async sweepFallbackPorts(
    peerId: string,
    unanswered: readonly string[],
    staticKey: Uint8Array,
    signPub: Uint8Array
  ): Promise<boolean> {
    const generation = this.generation
    const stored = this.store.getPeer(peerId)?.endpoints ?? unanswered
    for (const ports of recoveryEndpointsByHost(unanswered, [...stored, ...this.occupiedEndpoints(peerId)])) {
      for (let start = 0; start < ports.length; start += PEER_SYNC_RECOVERY_BATCH) {
        if (!this.stillRunning(generation) || this.links.get(peerId)?.via === 'direct') return true
        const results = await Promise.allSettled(ports.slice(start, start + PEER_SYNC_RECOVERY_BATCH).map(
          (endpoint) => this.tryReconnect(peerId, endpoint, staticKey, signPub, PEER_SYNC_RECOVERY_TIMEOUT_MS, PEER_SYNC_RECOVERY_TIMEOUT_MS)
        ))
        if (results.some((result) => result.status === 'fulfilled')) return true
      }
    }
    return false
  }

  /** Endpoints that cannot belong to `peerId`: other peers with a live direct link. */
  private occupiedEndpoints(peerId: string): string[] {
    return [...this.links.values()]
      .filter((link) => link.via === 'direct' && link.peerId !== peerId)
      .flatMap((link) => [...(this.store.getPeer(link.peerId)?.endpoints ?? [])])
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = req.url ?? ''
    const raw = `${req.method ?? ''} ${url} ${JSON.stringify(req.rawHeaders ?? [])}`
    this.upgradeLog.push({ url, raw })
    if (this.upgradeLog.length > 20) this.upgradeLog.shift()
    if (!this.wss || url !== PEER_SYNC_PATH) {
      socket.destroy()
      return
    }
    if (!upgradeHeadersAllow(req)) {
      socket.destroy()
      return
    }
    const ip = remoteAddress(req.socket.remoteAddress)
    const release = this.admission.tryAdmit(ip)
    if (!release) {
      socket.destroy()
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      release()
    }
    socket.once('close', finish)
    socket.once('error', finish)
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      socket.off('close', finish)
      socket.off('error', finish)
      const frames = new FrameQueue(ws)
      void this.handshake(ws, frames, 'direct', ip).finally(finish).catch(() => undefined)
    })
  }

  private async handshake(ws: PeerSocket, frames: FrameQueue, via: 'direct' | 'relay', ip?: string): Promise<void> {
    const releaseHandshake = this.holdHandshake(ws)
    try {
      const headerBytes = await frames.next(HANDSHAKE_TIMEOUT_MS)
      const header = decodeHeader(headerBytes)
      if (header === 'pair' && ip !== undefined && !this.pairAdmission.tryCharge(ip)) {
        throw new PeerSyncError('rate-limited', 'Too many pairing attempts from this address')
      }
      const msg1 = await frames.next(HANDSHAKE_TIMEOUT_MS)
      if (header === 'pair') await this.acceptPairing(ws, msg1, frames, via)
      else await this.acceptReconnect(ws, msg1, frames, via)
    } catch {
      frames.close()
      if (ws.readyState === PEER_SOCKET_OPEN) ws.close()
    } finally {
      releaseHandshake()
    }
  }

  private async acceptPairing(ws: PeerSocket, msg1: Uint8Array, frames: FrameQueue, via: 'direct' | 'relay'): Promise<void> {
    const invite = this.invite
    if (!invite || invite.expiresAt <= this.now()) {
      frames.close()
      ws.close()
      return
    }
    let opened: ReturnType<typeof beginPairingResponder>
    try {
      opened = beginPairingResponder(msg1, {
        identity: this.options.identity,
        psk: invite.nonce,
        inviteId: invite.inviteId,
        transportNonce: this.options.transportNonce
      })
    } catch (error) {
      if (error instanceof PeerSyncError) {
        if (invite.strikes.noteBadToken()) this.dropInvite()
      } else {
        invite.strikes.noteUnauthenticated()
      }
      throw error
    }
    const presented = opened.body.token
    if (!presented || !safeEqualBytes(presented, invite.nonce)) {
      opened.session.destroy()
      if (invite.strikes.noteBadToken()) this.dropInvite()
      throw new PeerSyncError('handshake', 'Invite token was rejected')
    }
    let finished: ReturnType<typeof finishPairingResponder>
    try {
      finished = finishPairingResponder(opened, {
        identity: this.options.identity,
        localEndpoints: this.endpointHints()
      })
    } catch (error) {
      opened.session.destroy()
      throw error
    }
    if (finished.session.peerId === this.options.identity.peerId) {
      finished.session.send.destroy()
      finished.session.recv.destroy()
      throw new PeerSyncError('handshake', 'Refusing to pair this desktop with itself')
    }
    const existing = this.store.getPeer(finished.session.peerId)
    if (existing?.status === 'revoked') {
      finished.session.send.destroy()
      finished.session.recv.destroy()
      throw new PeerSyncError('peer-revoked', 'Revoked peer cannot reconnect')
    }
    if (!existing) {
      this.store.addPeer({
        staticPublicKey: finished.session.remoteStatic,
        signingPublicKey: finished.session.remoteSignPub,
        endpoints: finished.session.remoteEndpoints,
        status: 'pending',
        now: this.now()
      })
    }
    this.dropInvite()
    sendBinary(ws, finished.reply)
    this.remember(finished.session)
    this.adopt(ws, finished.session, false, this.generation, frames.drain(), via)
  }

  private async acceptReconnect(ws: PeerSocket, msg1: Uint8Array, frames: FrameQueue, via: 'direct' | 'relay'): Promise<void> {
    const localStatic = this.options.identity.toStaticKey()
    let rejected: unknown
    try {
    for (const peer of this.store.listPeers()) {
      const staticKey = decodeBase64Url(peer.staticPublicKey, 32)
      const signPub = decodeBase64Url(peer.signingPublicKey, 32)
      if (!staticKey || !signPub) continue
      try {
        const opened = beginReconnectResponder(msg1, {
          identity: this.options.identity,
          staticKey: localStatic,
          expectedRemoteStatic: staticKey,
          remotePeerId: peer.peerId,
          transportNonce: this.options.transportNonce
        })
        if (peer.status === 'revoked') {
          opened.session.destroy()
          throw new PeerSyncError('peer-revoked', 'Revoked peer cannot reconnect')
        }
        if (!safeEqualBytes(opened.body.signPub, signPub)) {
          opened.session.destroy()
          throw new PeerSyncError('peer-pinned', 'Reconnect signing key does not match the pin')
        }
        const finished = finishReconnectResponder(opened.session, opened.body, {
          identity: this.options.identity,
          localEndpoints: this.endpointHints()
        })
        sendBinary(ws, finished.reply)
        this.remember(finished.open)
        this.adopt(ws, finished.open, false, this.generation, frames.drain(), via)
        return
      } catch (error) {
        rejected = error
        if (isPeerSyncError(error, 'peer-revoked')) throw error
      }
    }
    throw rejected instanceof Error ? rejected : new PeerSyncError('handshake', 'Reconnect was rejected')
    } finally {
      if (localStatic.privateKey instanceof Uint8Array) localStatic.privateKey.fill(0)
    }
  }

  private remember(open: OpenSession): void {
    this.files.setSas(open.peerId, open.sas)
    const peer = this.store.getPeer(open.peerId)
    if (!peer || peer.status !== 'paired' || open.remoteEndpoints.length === 0) return
    try {
      this.store.updateEndpoints(open.peerId, open.remoteEndpoints, this.now())
    } catch {
      /* keep the previous hints if the handshake advertised an unusable address */
    }
  }

  private adopt(
    ws: PeerSocket,
    open: OpenSession,
    localInitiated: boolean,
    generation = this.generation,
    trailingFrames: readonly Uint8Array[] = [],
    via: 'direct' | 'relay' = 'direct'
  ): void {
    if (!this.running || generation !== this.generation || ws.readyState !== PEER_SOCKET_OPEN) {
      open.send.destroy()
      open.recv.destroy()
      terminateQuietly(ws)
      return
    }
    const link: Link = {
      socket: ws,
      send: open.send,
      recv: open.recv,
      peerId: open.peerId,
      localInitiated,
      sas: open.sas,
      via
    }
    const existing = this.links.get(open.peerId)
    if (existing && existing.socket !== ws) {
      if (existing.via === 'direct' && via === 'relay') {
        this.closeLink(link)
        return
      }
      if (!(existing.via === 'relay' && via === 'direct')) {
        const keepOld = keepExistingSocket(
          initiatedBySmaller(this.options.identity.peerId, open.peerId, existing.localInitiated),
          initiatedBySmaller(this.options.identity.peerId, open.peerId, localInitiated)
        )
        if (keepOld) {
          this.closeLink(link)
          return
        }
      }
      this.dropLink(open.peerId, existing.socket)
    }
    this.links.set(open.peerId, link)
    if (via === 'direct') this.recoverySweeps.delete(open.peerId)
    this.files.setCaps(open.peerId, open.caps)
    this.rooms.resync(open.peerId)
    this.maybeSendRelayHint(link)
    const onLinkLost = () => {
      if (this.links.get(open.peerId)?.socket === ws) {
        this.clearBackpressure(open.peerId)
        this.links.delete(open.peerId)
        this.files.clearInflight(open.peerId)
        this.closeLink(link)
        this.scheduleRedial(open.peerId)
        this.publish()
      }
    }
    ws.on('message', (data, isBinary) => this.onMessage(link, data, isBinary))
    // After FrameQueue detaches, a frame/socket error would otherwise throw out of EventEmitter.
    ws.on('error', () => {
      onLinkLost()
      terminateQuietly(ws)
    })
    ws.on('close', () => {
      onLinkLost()
      this.publish()
    })
    for (const frame of trailingFrames) {
      if (this.links.get(open.peerId) !== link || ws.readyState !== PEER_SOCKET_OPEN) break
      this.onMessage(link, frame, true)
    }
    if (this.links.get(open.peerId) !== link || ws.readyState !== PEER_SOCKET_OPEN) {
      this.publish()
      return
    }
    this.flush(open.peerId)
    if (via === 'relay') this.scheduleRedial(open.peerId)
    this.publish()
  }

  private onMessage(link: Link, data: RawData | Uint8Array, isBinary: boolean): void {
    if (!isBinary) {
      this.dropLink(link.peerId, link.socket)
      return
    }
    let plain: Uint8Array
    try {
      plain = openFrame(link.recv, toBytes(data))
    } catch {
      this.dropLink(link.peerId, link.socket)
      return
    }
    let frame: PeerFrame
    try {
      frame = decodeFrame(plain)
    } catch (error) {
      if (isPeerSyncError(error, 'unsupported')) {
        try {
          this.writeFrame(link, { v: 1, type: 'error', message: 'unsupported message type' })
        } catch {
          /* ignore */
        }
      }
      return
    }
    if (frame.type === 'ack') {
      const removed = this.files.acknowledge(link.peerId, frame.id)
      // The freed slot has to reach the window, or a full queue keeps Send disabled.
      if (removed && removed.channel !== 'room-roster') this.publishSoon()
      if (removed?.channel === 'room-roster') {
        try {
          const parsed = decodeFrame(Buffer.from(removed.body, 'utf8'))
          if (parsed.type === 'room.roster') this.rooms.noteRosterAck(link.peerId, parsed.roomId, parsed.epoch)
        } catch {
          /* A bad outbox row is already gone. */
        }
        // A roster slot just freed up, so a resync that hit the cap can finish now.
        this.rooms.retryResync(link.peerId)
      }
      this.maybeRehandshake(link)
      this.pump(link.peerId)
      return
    }
    if (frame.type === 'pair.accept') {
      this.files.setRemoteAccepted(link.peerId, true)
      this.maybeRehandshake(link)
      this.flush(link.peerId)
      this.publish()
      return
    }
    if (frame.type === 'pair.revoke') {
      const current = this.store.getPeer(link.peerId)
      if (current && current.status !== 'revoked') this.store.revokePeer(link.peerId, this.now())
      this.forgetPeerQueue(link.peerId)
      this.dropLink(link.peerId, link.socket)
      this.rooms.onPeerRevoked(link.peerId)
      this.publish()
      return
    }
    if (frame.type === 'error') return
    if (frame.type === 'relay.hint') {
      this.acceptRelayHint(link.peerId, frame.url)
      return
    }
    if (frame.type === 'room.msg' || frame.type === 'room.roster' || frame.type === 'room.leave' || frame.type === 'bot.cert') {
      if (!this.dmOpen(link.peerId)) {
        this.sendAck(link, frame.id)
        return
      }
      try {
        const outcome = this.rooms.ingest(link.peerId, frame)
        if (outcome.disposition === 'retry') {
          this.publish()
          return
        }
        if (outcome.disposition === 'applied' && this.rooms.messagePending(frame.id)) {
          this.pendingRoomAcks.push({ peerId: link.peerId, id: frame.id })
        } else {
          this.sendAck(link, frame.id)
        }
      } catch {
        /* A room frame must not take down the process. A retry stays in the sender outbox. */
      }
      this.publish()
      return
    }
    if (frame.from !== link.peerId) return
    if (!this.dmOpen(link.peerId)) return
    const inserted = this.files.appendTranscript(link.peerId, {
      id: frame.id,
      from: frame.from,
      body: frame.body,
      at: this.now(),
      direction: 'in'
    })
    if (inserted) {
      this.pendingAcks.push({ peerId: link.peerId, id: frame.id })
      this.options.onInbound?.({ peerId: link.peerId, id: frame.id, from: frame.from, body: frame.body, at: this.now() })
    } else if (this.files.durability(link.peerId, frame.id) === 'durable') {
      this.sendAck(link, frame.id)
    }
    this.publish()
  }

  /** Ack only while the link is still open. A closed link leaves the sender to retry. */
  private sendAck(link: Link, id: string): void {
    if (link.socket.readyState !== PEER_SOCKET_OPEN) return
    try {
      this.writeFrame(link, { v: 1, type: 'ack', id })
      this.maybeRehandshake(link)
    } catch {
      /* the sender keeps the outbox copy */
    }
  }

  private deliverPendingRoomAcks(): void {
    const batch = this.pendingRoomAcks.splice(0)
    for (const ack of batch) {
      const link = this.links.get(ack.peerId)
      if (!link) continue
      this.sendAck(link, ack.id)
    }
  }

  private deliverPendingAcks(): void {
    const batch = this.pendingAcks.splice(0)
    for (const ack of batch) {
      const link = this.links.get(ack.peerId)
      if (!link) continue
      this.sendAck(link, ack.id)
    }
  }

  private pump(peerId: string): void {
    const link = this.links.get(peerId)
    if (!link || link.socket.readyState !== PEER_SOCKET_OPEN) return
    const sentAccept = this.pushControl(peerId)
    if (link.send.needsRehandshake) {
      // A `pair.accept` that itself crosses the ceiling stays on this open socket.
      // Closing now drops the frame, and queueing another dial loops when the
      // ceiling is 1. The next send takes the rehandshake path. A normal ceiling
      // is 2^16 nonces higher, so this branch does not run for an ordinary accept.
      if (!sentAccept) this.maybeRehandshake(link)
      return
    }
    if (!this.dmOpen(peerId)) return
    if (link.via === 'relay' && this.files.hasInflight(peerId)) return
    const buffered = this.options.bufferedAmount?.() ?? link.socket.bufferedAmount
    if (!outboxMaySend(buffered, OUTBOX_BUFFER_CAP)) {
      this.schedule(peerId)
      return
    }
    const next = this.files.nextOutbox(peerId)
    if (!next) return
    if (next.channel === 'room' || next.channel === 'room-roster') {
      const caps = this.files.caps(peerId)
      if (!caps) {
        this.scheduleRetry(peerId, next.id)
        return
      }
      if (!caps.includes('room.v1')) {
        this.files.acknowledge(peerId, next.id)
        if (next.channel === 'room') this.publishSoon()
        this.pump(peerId)
        return
      }
      let roomFrame: PeerFrame
      try {
        roomFrame = decodeFrame(Buffer.from(next.body, 'utf8'))
      } catch {
        this.files.acknowledge(peerId, next.id)
        if (next.channel === 'room') this.publishSoon()
        this.pump(peerId)
        return
      }
      const bots = caps.includes('bot.v1')
      // A room.v1 peer cannot parse a roster with revocations and never acks it.
      // Dropping it leaves `rosterAck` alone, so a resync sends it after an upgrade.
      const unreadable = !bots && (isBotFrame(roomFrame) || (roomFrame.type === 'room.roster' && roomFrame.revokedCertIds !== undefined))
      if (unreadable || !this.rooms.botFrameLive(roomFrame)) {
        this.files.acknowledge(peerId, next.id)
        if (next.channel === 'room') this.publishSoon()
        this.pump(peerId)
        return
      }
      this.writeFrame(link, roomFrame)
      this.files.markInflight(peerId, next.id)
      this.scheduleRetry(peerId, next.id)
      return
    }
    const firstAttempt = next.attempted !== true
    try {
      if (!this.files.beginDm(next)) return
    } catch {
      // The DM stays queued. Never write to the socket until the attempt is durable.
      this.scheduleRetry(peerId, next.id)
      return
    }
    // Retries repeat every 200 ms on a silent link, so only the first attempt is published.
    if (firstAttempt) this.publishSoon()
    this.scheduleRetry(peerId, next.id)
    this.writeFrame(link, { v: 1, type: 'dm', id: next.id, from: this.options.identity.peerId, body: next.body })
  }

  /** A DM dropped before both sides are open, or a lost ack, has to leave the outbox. */
  private scheduleRetry(peerId: string, id: string): void {
    const link = this.links.get(peerId)
    const delay = link?.via === 'relay' ? 1000 : 200
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.files.hasQueued(peerId, id)) return
      this.files.deferInflight(peerId, id)
      this.pump(peerId)
    }, delay)
    this.timers.add(timer)
  }

  private schedule(peerId: string): void {
    if (this.backpressureTimers.has(peerId)) return
    const timer = setTimeout(() => {
      this.backpressureTimers.delete(peerId)
      this.timers.delete(timer)
      this.pump(peerId)
    }, 30)
    this.backpressureTimers.set(peerId, timer)
    this.timers.add(timer)
  }

  private clearBackpressure(peerId: string): void {
    const timer = this.backpressureTimers.get(peerId)
    if (!timer) return
    clearTimeout(timer)
    this.backpressureTimers.delete(peerId)
    this.timers.delete(timer)
  }

  private pushControl(peerId: string): boolean {
    if (!this.pendingAccept.has(peerId)) return false
    const link = this.links.get(peerId)
    if (!link || link.socket.readyState !== PEER_SOCKET_OPEN) return false
    const buffered = this.options.bufferedAmount?.() ?? link.socket.bufferedAmount
    if (!outboxMaySend(buffered, OUTBOX_BUFFER_CAP)) return false
    this.writeFrame(link, { v: 1, type: 'pair.accept' })
    this.pendingAccept.delete(peerId)
    return true
  }

  private writeFrame(link: Link, frame: PeerFrame): void {
    sendBinary(link.socket, sealFrame(link.send, encodeFrame(frame)))
    if (link.via === 'relay') this.options.onRelaySend?.()
  }

  private dmOpen(peerId: string): boolean {
    const peer = this.store.getPeer(peerId)
    return peer?.status === 'paired' && this.files.remoteAccepted(peerId)
  }

  private dropLink(peerId: string, ws: PeerSocket, silent = false): void {
    this.clearBackpressure(peerId)
    const link = this.links.get(peerId)
    if (link && link.socket === ws) {
      this.links.delete(peerId)
      this.files.clearInflight(peerId)
      this.closeLink(link, silent)
    } else if (ws.readyState === PEER_SOCKET_OPEN) {
      this.closeSocket(ws, silent)
    }
    this.publish()
  }

  private closeLink(link: Link, silent = false): void {
    link.send.destroy()
    link.recv.destroy()
    if (link.socket.readyState === PEER_SOCKET_OPEN) this.closeSocket(link.socket, silent)
  }

  private closeSocket(socket: PeerSocket, silent: boolean): void {
    if (silent && socket instanceof RelayPeerSocket) socket.fail(false)
    else socket.close()
  }

  private dropInvite(): void {
    if (!this.invite) return
    this.invite.nonce.fill(0)
    this.invite = null
  }

  private endpointHints(): string[] {
    if (!this.port) return []
    const hosts = this.options.advertiseHosts ?? this.hosts.filter((host) => host !== '127.0.0.1' && host !== '::1')
    return hosts.map((host) => (host.includes(':') ? `[${host}]:${this.port}` : `${host}:${this.port}`))
  }

  private assertRunning(): void {
    if (!this.running) throw new PeerSyncError('handshake', 'PeerSync is not running')
  }

  private assertCleanUrl(url: string, nonce: Uint8Array): void {
    const secret = Buffer.from(nonce).toString('base64url')
    if (url.includes('?') || url.includes(secret) || url.includes('/api/mobile/')) {
      throw new PeerSyncError('dial', 'Refusing to put the invite token on the WebSocket URL')
    }
  }

  private maybeRehandshake(link: Link): void {
    if (!link.send.needsRehandshake) return
    const peerId = link.peerId
    this.dropLink(peerId, link.socket)
    void this.dialPeer(peerId).then(() => this.flush(peerId)).catch(() => undefined)
  }

  private forgetPeerQueue(peerId: string): void {
    this.pendingAccept.delete(peerId)
    this.clearBackpressure(peerId)
    this.files.dropPeer(peerId)
  }

  private holdHandshake(ws: PeerSocket): () => void {
    this.handshakes.add(ws)
    let released = false
    return () => {
      if (released) return
      released = true
      this.handshakes.delete(ws)
    }
  }

  private stillRunning(generation: number): boolean {
    return this.running && generation === this.generation
  }

  private relayReady(): boolean {
    return this.relay?.ready === true
  }

  private requireRelay(): RelayClient {
    if (!this.relay?.ready) throw new PeerSyncError('dial', 'Relay is not connected')
    return this.relay
  }

  private async syncRelay(): Promise<void> {
    await this.stopRelay()
    const config = this.relayStore.get()
    if (!this.running || !config.enabled || !config.url) {
      this.relayStatus = 'off'
      this.relayError = null
      return
    }
    this.relayStatus = 'connecting'
    this.relayError = null
    const client = new RelayClient({
      url: config.url,
      identity: this.options.identity,
      now: this.now,
      allowLoopback: true,
      resolveHost: this.options.resolveHost,
      connectTimeoutMs: this.options.connectTimeoutMs,
      onStatus: (status, error) => {
        this.relayStatus = status
        this.relayError = error
        this.publish()
        if (status === 'registered') this.redialRelayPeers()
      },
      onFrame: (from, payload) => this.onRelayFrame(from, payload),
      onPeerClose: (from) => this.onRelayPeerClose(from)
    })
    this.relay = client
    try {
      await client.start()
    } catch (error) {
      this.relayStatus = 'error'
      this.relayError = error instanceof Error ? error.message : 'Relay connection failed'
    }
  }

  private async stopRelay(): Promise<void> {
    const client = this.relay
    this.relay = null
    this.relayInbound.clear()
    if (client) await client.stop()
    this.relayStatus = 'off'
    this.relayError = null
  }

  private relayInitiator(peerId: string): boolean {
    return this.options.identity.peerId < peerId
  }

  private scheduleRedial(peerId: string, attempt = 0): void {
    if (!this.running) return
    const pending = this.redialTimers.get(peerId)
    if (pending) {
      clearTimeout(pending)
      this.timers.delete(pending)
    }
    const delay = redialDelayMs(attempt, this.links.get(peerId)?.via === 'relay') + Math.floor(Math.random() * 60)
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (this.redialTimers.get(peerId) === timer) this.redialTimers.delete(peerId)
      if (!this.running || this.links.get(peerId)?.via === 'direct') return
      const peer = this.store.getPeer(peerId)
      if (!peer || peer.status === 'revoked') return
      if (!this.relayInitiator(peerId) && this.relayReady() && peer.endpoints.length === 0) {
        this.scheduleRedial(peerId, attempt + 1)
        return
      }
      // A link adopted or dropped during the dial has already scheduled its own retry.
      const again = () => {
        if (this.running && this.links.get(peerId)?.via !== 'direct' && !this.redialTimers.has(peerId)) {
          this.scheduleRedial(peerId, attempt + 1)
        }
      }
      void this.dialPeer(peerId).then(() => {
        this.flush(peerId)
        again()
      }).catch(again)
    }, delay)
    this.timers.add(timer)
    this.redialTimers.set(peerId, timer)
  }

  private redialRelayPeers(): void {
    if (!this.running) return
    for (const peer of this.store.listPeers()) {
      if (peer.status === 'revoked' || this.links.has(peer.peerId)) continue
      if (this.options.identity.peerId < peer.peerId) {
        void this.dialPeer(peer.peerId).catch(() => this.scheduleRedial(peer.peerId))
      }
    }
  }

  private onRelayFrame(from: string, payload: Uint8Array): void {
    if (!this.running || !this.relay) return
    const live = this.links.get(from)
    if (live?.via === 'direct') return
    if (live) return
    if (this.relayInbound.has(from)) return
    if (this.dialing.has(from) && this.relayInitiator(from)) return
    const socket = this.relay.openPeerSocket(from)
    this.relayInbound.set(from, socket)
    const frames = new FrameQueue(socket)
    socket.deliver(payload)
    void this.handshake(socket, frames, 'relay').catch(() => undefined).finally(() => {
      if (this.relayInbound.get(from) === socket) this.relayInbound.delete(from)
    })
  }

  private onRelayPeerClose(from: string): void {
    const inbound = this.relayInbound.get(from)
    if (inbound) {
      this.relayInbound.delete(from)
      this.closeSocket(inbound, true)
    }
    const live = this.links.get(from)
    if (live?.via === 'relay') {
      this.dropLink(from, live.socket, true)
    }
    // The responder never dials. If the initiator still thinks the link is up,
    // one close wakes it so the elected dialer can reconnect.
    if (!this.relayInitiator(from)) this.relay?.sendClose(from)
    this.scheduleRedial(from)
  }

  /** Test-only: deliver a remote relay close as if the peer reset the virtual socket. */
  injectRelayPeerClose(from: string): void {
    if (!this.options.allowTestFrames) throw new PeerSyncError('handshake', 'Test frames are disabled')
    this.relay?.remoteClose(from)
  }

  private maybeSendRelayHint(link: Link): void {
    const url = this.relayStore.get().url
    if (!url || !this.relayStore.get().enabled) return
    if (this.files.caps(link.peerId)?.includes('relay.v1') !== true) return
    try {
      this.writeFrame(link, { v: 1, type: 'relay.hint', url })
    } catch {
      /* the next reconnect can send the hint again */
    }
  }

  private acceptRelayHint(peerId: string, url: string): void {
    try {
      this.peerRelayHints.set(peerId, normalizeRelayUrl(url).href)
    } catch {
      /* ignore a hint that fails URL hygiene */
    }
  }

  /**
   * Bind every host on one port. Later hosts share the port the first success received.
   * A host that fails is skipped. Fallback to another port runs only when every bind
   * failed with EADDRINUSE, or when the port was only a saved hint. Port 0 stays a
   * single OS-assigned attempt.
   */
  private async bindListenPort(hosts: readonly string[], requested: number): Promise<{ port: number; hosts: string[] }> {
    const candidates = peerSyncListenPorts(requested, requested === 0 ? null : this.listenPorts.load())
    let lastError: unknown = null
    for (const candidate of candidates) {
      await this.closeHttpServers()
      const boundHosts: string[] = []
      let port = candidate
      let firstBindError: unknown = null
      let onlyAddrInUse = hosts.length > 0
      for (const host of hosts) {
        const server = createServer((_req, res) => {
          res.writeHead(404)
          res.end()
        })
        server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
        const targetPort = boundHosts.length > 0 ? port : candidate
        try {
          port = await listen(server, targetPort, host)
          this.http.push(server)
          boundHosts.push(host)
        } catch (error) {
          server.removeAllListeners()
          server.close()
          if (firstBindError === null) firstBindError = error
          if (!isAddrInUse(error)) onlyAddrInUse = false
          console.warn(`[peersync] skipping bind ${host}:${targetPort}`, error instanceof Error ? error.message : error)
        }
      }
      if (boundHosts.length > 0) return { port, hosts: boundHosts }
      lastError = firstBindError
      const savedHint = candidate !== requested && candidate === candidates[0]
      if ((!onlyAddrInUse && !savedHint) || candidate === 0) {
        if (firstBindError !== null) throw firstBindError
        throw new PeerSyncError('dial', 'PeerSync found no LAN or Tailscale address to bind')
      }
    }
    if (lastError !== null) throw lastError
    throw new PeerSyncError('dial', 'PeerSync found no LAN or Tailscale address to bind')
  }

  private async tryReconnect(
    peerId: string,
    endpoint: string,
    staticKey: Uint8Array,
    signPub: Uint8Array,
    timeoutMs: number,
    replyTimeoutMs = HANDSHAKE_TIMEOUT_MS
  ): Promise<void> {
    const target = await resolveDialTarget(endpoint, {
      resolveHost: this.options.resolveHost,
      allowLoopback: this.options.allowLoopback === true
    })
    if (target.port === this.port && this.hosts.includes(target.address)) throw new OwnListenerError()
    const generation = this.generation
    const signal = this.dialAbort.signal
    const ws = await openSocket(target.url, { signal, timeoutMs })
    if (!this.stillRunning(generation)) {
      terminateQuietly(ws)
      throw new PeerSyncError('dial', 'Dial aborted')
    }
    const releaseHandshake = this.holdHandshake(ws)
    const frames = new FrameQueue(ws)
    try {
      const built = buildReconnectMsg1({
        identity: this.options.identity,
        remoteStatic: staticKey,
        remotePeerId: peerId,
        localEndpoints: this.endpointHints(),
        transportNonce: this.options.transportNonce
      })
      sendBinary(ws, encodeUtf8({ v: 1, type: 'reconnect' }))
      sendBinary(ws, built.message)
      const reply = await frames.next(replyTimeoutMs)
      const open = finishReconnectInitiator(built.session, reply, {
        remoteStatic: staticKey,
        remoteSignPub: signPub,
        remotePeerId: peerId
      })
      const trailing = frames.drain()
      if (!this.stillRunning(generation)) {
        open.send.destroy()
        open.recv.destroy()
        terminateQuietly(ws)
        throw new PeerSyncError('dial', 'Dial aborted')
      }
      this.remember(open)
      this.adopt(ws, open, true, generation, trailing, 'direct')
    } catch (error) {
      frames.close()
      ws.close()
      throw error
    } finally {
      releaseHandshake()
    }
  }

  private async closeHttpServers(): Promise<void> {
    await Promise.all(this.http.splice(0).map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve())
    })))
  }

  private async closeListeners(): Promise<void> {
    const sockets = this.wss
    this.wss = null
    await this.closeHttpServers()
    if (sockets) await new Promise<void>((resolve) => sockets.close(() => resolve()))
  }

  /** One update for a burst of acks, instead of a full snapshot per frame. */
  private publishSoon(): void {
    if (this.publishTimer) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      this.publishTimer = null
      this.publish()
    }, PUBLISH_COALESCE_MS)
    this.publishTimer = timer
    this.timers.add(timer)
  }

  private publish(): PeerSyncStateView {
    const state = this.getState()
    this.options.onState?.(state)
    return state
  }
}

function terminateQuietly(ws: PeerSocket): void {
  ws.on('error', () => undefined)
  try {
    ws.terminate()
  } catch {
    /* The socket may not be open yet. */
  }
}

function sendBinary(ws: PeerSocket, bytes: Uint8Array): void {
  ws.send(Buffer.from(bytes), { binary: true })
}

/** Buffers frames from the moment it is attached, including ones delivered synchronously. */
export class FrameQueue {
  private readonly pending: Uint8Array[] = []
  private readonly waiters: Array<{
    deliver: (bytes: Uint8Array) => void
    reject: (error: Error) => void
  }> = []
  private failure: Error | null = null
  private readonly onMessage = (data: RawData | Uint8Array, isBinary: boolean) => {
    if (!isBinary) {
      this.fail(new PeerSyncError('handshake', 'binary frames only'))
      this.ws.close()
      return
    }
    this.push(toBytes(data))
  }
  private readonly onClose = () => {
    this.fail(new PeerSyncError('handshake', 'Socket closed during handshake'))
  }
  private readonly onError = (error: Error) => {
    this.fail(error)
  }

  constructor(private readonly ws: PeerSocket) {
    ws.on('message', this.onMessage)
    ws.on('close', this.onClose)
    ws.on('error', this.onError)
  }

  next(timeoutMs: number): Promise<Uint8Array> {
    const queued = this.pending.shift()
    if (queued) return Promise.resolve(queued)
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      const waiter = {
        deliver: (bytes: Uint8Array) => {
          clearTimeout(timer)
          resolve(bytes)
        },
        reject: (error: Error) => {
          clearTimeout(timer)
          reject(error)
        }
      }
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new PeerSyncError('handshake', 'Handshake timed out'))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  close(): void {
    this.detach()
  }

  /** Detach the socket and return every frame still buffered, oldest first. */
  drain(): Uint8Array[] {
    this.detach()
    const frames = this.pending.splice(0)
    const ended = new PeerSyncError('handshake', 'Handshake ended')
    for (const waiter of this.waiters.splice(0)) waiter.reject(ended)
    return frames
  }

  private detach(): void {
    this.ws.off('message', this.onMessage)
    this.ws.off('close', this.onClose)
    this.ws.off('error', this.onError)
  }

  private push(bytes: Uint8Array): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter.deliver(bytes)
    else this.pending.push(bytes)
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }
}

/** Nothing answered. A firewall that drops packets looks like this instead of a refused port. */
class DialTimeoutError extends PeerSyncError {
  constructor() {
    super('dial', 'Dial timed out')
  }
}

/** The endpoint is this desktop's own listener, so the peer has to be somewhere else. */
class OwnListenerError extends PeerSyncError {
  constructor() {
    super('dial', 'Endpoint is this desktop\'s own listener')
  }
}

export function openSocket(
  url: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<WebSocket> {
  const timeoutMs = options?.timeoutMs ?? CONNECT_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new PeerSyncError('dial', 'Dial aborted'))
      return
    }
    const ws = new WebSocket(url, {
      maxPayload: PEER_SYNC_MAX_PAYLOAD,
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs
    })
    const timer = setTimeout(() => {
      cleanup()
      terminateQuietly(ws)
      reject(new DialTimeoutError())
    }, timeoutMs)
    const onAbort = () => {
      cleanup()
      terminateQuietly(ws)
      reject(new PeerSyncError('dial', 'Dial aborted'))
    }
    const onOpen = () => {
      cleanup()
      resolve(ws)
    }
    const onError = (error: Error) => {
      cleanup()
      // `ws` runs its own timer for the same limit, and either one can fire first.
      reject(error.message === 'Opening handshake has timed out' ? new DialTimeoutError() : error)
    }
    function cleanup(): void {
      clearTimeout(timer)
      options?.signal?.removeEventListener('abort', onAbort)
      ws.off('open', onOpen)
      ws.off('error', onError)
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    ws.on('open', onOpen)
    ws.on('error', onError)
  })
}

const WS_ACCEPT_KEY = /^[+/0-9A-Za-z]{22}==$/

/** Reject upgrades `ws` would refuse before a handshake slot is reserved. */
export function upgradeHeadersAllow(req: IncomingMessage): boolean {
  if (req.method !== 'GET') return false
  const upgrade = req.headers.upgrade
  if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') return false
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !WS_ACCEPT_KEY.test(key)) return false
  const version = req.headers['sec-websocket-version']
  return version === '13' || version === '8'
}

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new PeerSyncError('dial', 'PeerSync listener has no port'))
        return
      }
      resolve(address.port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function remoteAddress(address: string | undefined): string {
  if (!address) return 'unknown'
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
}

function isAddrInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE'
}

function shouldProbeFallbackPorts(error: unknown): boolean {
  if (isAddrInUse(error)) return false
  if (error instanceof DialTimeoutError || error instanceof OwnListenerError) return true
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return true
  const message = error instanceof Error ? error.message : ''
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH/.test(message)) return true
  // The saved port accepted a socket, but the pinned peer was not the listener.
  return error instanceof PeerSyncError && error.code === 'handshake'
}

/** Fallback ports to probe, grouped by host, without the `known` endpoints. */
function recoveryEndpointsByHost(unanswered: readonly string[], known: readonly string[]): string[][] {
  const seen = new Set(known)
  const hosts = new Set<string>()
  for (const endpoint of unanswered) {
    try {
      hosts.add(parsePeerEndpoint(endpoint).host)
    } catch {
      /* a malformed hint has no host to probe */
    }
  }
  return [...hosts].map((host) => peerSyncRecoveryPorts()
    .map((port) => formatPeerEndpoint(host, port))
    .filter((endpoint) => !seen.has(endpoint)))
}

function toBytes(data: RawData | Uint8Array): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (data instanceof Uint8Array) return new Uint8Array(data)
  const chunks = data as Buffer[]
  return new Uint8Array(Buffer.concat(chunks))
}
