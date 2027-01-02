/**
 * Group-room policy on top of the existing 1:1 sessions.
 * Transcripts store `displayRemoteRoomText` for the UI. `ingestRemoteRoomText`
 * is the quoted bot-facing form for a later runner and is not written here.
 * Nothing in this module calls collaboration-room code.
 */
import { randomBytes, type KeyObject } from 'node:crypto'
import { acceptInboundBot, certArrival, certUsable, verifyBotCert, type BotCert } from './bot-cert'
import { MAX_REMOTE_CERTS_PER_OWNER } from './bot-cert-store'
import { BOT_HOP_LIMIT } from './bot-guardrails'
import { hasLoneSurrogate, isBotFrame, MAX_REVOKED_CERT_IDS, type PeerFrame } from './envelope'
import type { PeerRoomMessageView, PeerRoomView } from '@shared/peerSync'
import { PeerSyncError } from './errors'
import { VIEW_MAX, RoomStore, type StoredEpoch, type StoredRoom, type StoredRoomMessage } from './room-store'
import {
  ROOM_PARTICIPANT_CAP,
  ZERO_PREV_HASH,
  adminOf,
  assertPinnedMemberKeys,
  assertPrevHash,
  assertRosterShape,
  assertRosterSuccession,
  compareRoomOrder,
  hashRoster,
  lamportAllowed,
  normalizeRoomTitle,
  participantCount,
  signBotRoomMessage,
  signRoomLeave,
  signRoomMessage,
  revokedList,
  signRoster,
  unionRevoked,
  verifyRoomLeave,
  verifyRoomMessage,
  verifyRosterSignature,
  type RoomMember,
  type RoomMessageBody,
  type RoomRoster
} from './room'
import { displayRemoteRoomText } from './taint'

export interface RoomIo {
  selfId: string
  signPub: string
  signingKey: () => KeyObject
  now: () => number
  pinnedSignPub: (peerId: string) => string | null
  isRevoked: (peerId: string) => boolean
  /** Paired, accepted, and not the local profile. */
  isDeliverable: (peerId: string) => boolean
  supportsRooms: (peerId: string) => boolean
  /** False for a peer that did not advertise `bot.v1`. Bot frames are not queued for them. */
  supportsBots: (peerId: string) => boolean
  lookupCert: (certId: string) => { cert: BotCert; sig: string } | null
  listCerts: () => readonly { cert: BotCert; sig: string }[]
  /** `keep` marks certificates that must not be evicted to make room. */
  saveCert: (cert: BotCert, sig: string, ownerSignPub: string, keep: (certId: string) => boolean) => void
  label: (peerId: string) => string | null
  enqueue: (peerId: string, frame: PeerFrame) => void
  /** Roster epochs for one room that are still queued for a peer. */
  queuedRosterEpochs?: (peerId: string, roomId: string) => ReadonlySet<number>
  /**
   * Queue a roster frame ahead of any queued frame for the same room at a
   * later epoch, so a resync never lands behind a message that needs it.
   */
  enqueueRosterInOrder?: (peerId: string, frame: PeerFrame) => void
  /**
   * Monotonic revision of peer labels, revocation, acceptance, and room caps.
   * When omitted, room member/link metadata is rebuilt on every snapshot.
   */
  directoryRevision?: () => number
}

export interface RoomIngest {
  /**
   * `applied` was stored or already handled. `permanent` will never become
   * valid, so the sender must stop retrying. `retry` is a transient local
   * failure and is the only result that leaves the outbox copy in place.
   */
  disposition: 'applied' | 'permanent' | 'retry'
}

const APPLIED: RoomIngest = { disposition: 'applied' }
const PERMANENT: RoomIngest = { disposition: 'permanent' }
const RETRY: RoomIngest = { disposition: 'retry' }
/** Newest room text one bot prompt may carry. */
const PROMPT_BYTES = 64 * 1024

export interface RoomHubOptions {
  flushDelayMs?: number
  onDurable?: () => void
}

interface CachedRoomSnapshot {
  directoryRevision: number
  epoch: StoredEpoch
  joinedEpoch: number
  muted: boolean
  archived: boolean
  left: boolean
  conflict: StoredRoom['conflict']
  messagesArray: StoredRoomMessage[]
  messagesLength: number
  firstMessage: StoredRoomMessage | undefined
  lastMessage: StoredRoomMessage | undefined
  view: PeerRoomView
  transcript: PeerRoomMessageView[]
}

/** Stored messages are never edited after append, so their IPC views are immutable. */
const messageViews = new WeakMap<StoredRoomMessage, PeerRoomMessageView>()

export class RoomHub {
  private readonly store: RoomStore
  private readonly needsResync = new Set<string>()
  private readonly roomCache = new Map<string, CachedRoomSnapshot>()

  constructor(directory: string, private readonly io: RoomIo, options?: RoomHubOptions) {
    this.store = new RoomStore(directory, options)
  }

  flush(): void {
    this.store.flush()
  }

  /** True until a debounced transcript flush has written this id. */
  messagePending(id: string): boolean {
    return this.store.isPending(id)
  }

  snapshot(): { rooms: PeerRoomView[]; transcripts: Record<string, PeerRoomMessageView[]> } {
    const rooms: PeerRoomView[] = []
    const transcripts: Record<string, PeerRoomMessageView[]> = {}
    const directoryRevision = this.io.directoryRevision?.() ?? -1
    const stored = this.store.list()
    for (const room of stored) {
      const cached = this.snapshotRoom(room, directoryRevision)
      rooms.push(cached.view)
      transcripts[room.roomId] = cached.transcript
    }
    if (this.roomCache.size > stored.length) {
      for (const roomId of this.roomCache.keys()) {
        if (!this.store.get(roomId)) this.roomCache.delete(roomId)
      }
    }
    rooms.sort((a, b) => compareText(a.title, b.title) || compareText(a.roomId, b.roomId))
    return { rooms, transcripts }
  }

  has(roomId: string): boolean {
    return this.store.get(roomId) !== null
  }

  /** Single-room view without sorting or copying other rooms' transcripts. */
  roomView(roomId: string): PeerRoomView | null {
    const room = this.store.get(roomId)
    if (!room) return null
    return this.snapshotRoom(room, this.io.directoryRevision?.() ?? -1).view
  }

  private snapshotRoom(room: StoredRoom, directoryRevision: number): CachedRoomSnapshot {
    const current = currentEpoch(room)
    const messagesLength = room.messages.length
    const firstMessage = messagesLength > 0 ? room.messages[0] : undefined
    const lastMessage = messagesLength > 0 ? room.messages[messagesLength - 1] : undefined
    const cached = this.roomCache.get(room.roomId)
    const sameTranscript = cached !== undefined
      && cached.messagesArray === room.messages
      && cached.messagesLength === messagesLength
      && cached.firstMessage === firstMessage
      && cached.lastMessage === lastMessage
    const sameMetadata = cached !== undefined
      && directoryRevision >= 0
      && cached.directoryRevision === directoryRevision
      && cached.epoch === current
      && cached.joinedEpoch === room.joinedEpoch
      && cached.muted === room.muted
      && cached.archived === room.archived
      && cached.left === room.left
      && cached.conflict === room.conflict
    if (cached && sameTranscript && sameMetadata) return cached
    const transcript = sameTranscript ? cached.transcript : transcriptWindow(room.messages)
    const view = sameMetadata ? cached.view : this.buildRoomView(room, current)
    const next: CachedRoomSnapshot = {
      directoryRevision,
      epoch: current,
      joinedEpoch: room.joinedEpoch,
      muted: room.muted,
      archived: room.archived,
      left: room.left,
      conflict: room.conflict,
      messagesArray: room.messages,
      messagesLength,
      firstMessage,
      lastMessage,
      view,
      transcript
    }
    this.roomCache.set(room.roomId, next)
    return next
  }

  private buildRoomView(room: StoredRoom, current: StoredEpoch): PeerRoomView {
    const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
    const admin = adminOf(current.roster)
    return {
      roomId: room.roomId,
      title: current.roster.title,
      epoch: current.epoch,
      joinedEpoch: room.joinedEpoch,
      role: self?.role ?? 'member',
      muted: room.muted,
      archived: room.archived,
      left: room.left || !self,
      adminRevoked: this.io.isRevoked(admin.peerId),
      conflict: room.conflict ? { epoch: room.conflict.epoch } : null,
      members: current.roster.members.map((member) => ({
        peerId: member.peerId,
        role: member.role,
        joinedEpoch: member.joinedEpoch,
        label: this.io.label(member.peerId),
        linked: member.peerId === this.io.selfId || this.canDeliver(member.peerId)
      })),
      bots: current.roster.bots.map((bot) => ({
        botRef: bot.botRef,
        ownerPeerId: bot.ownerPeerId,
        displayName: bot.displayName,
        certId: bot.certId
      }))
    }
  }

  create(title: string): string {
    const roster: RoomRoster = {
      roomId: newId(),
      title: normalizeRoomTitle(title),
      epoch: 1,
      prevHash: ZERO_PREV_HASH,
      members: [{
        peerId: this.io.selfId,
        role: 'admin',
        joinedEpoch: 1,
        signPub: this.io.signPub
      }],
      bots: []
    }
    assertPrevHash(roster, null)
    const sig = signRoster(this.io.signingKey(), roster)
    const epoch = sealEpoch(roster, sig, this.io.selfId, this.io.signPub)
    this.store.save({
      roomId: roster.roomId,
      anchorEpoch: 1,
      joinedEpoch: 1,
      lamport: 0,
      botHop: 0,
      muted: false,
      archived: false,
      left: false,
      conflict: null,
      rosterAck: {},
      epochs: [epoch],
      messages: []
    })
    return roster.roomId
  }

  addMember(roomId: string, peerId: string): void {
    const room = this.requireAdmin(roomId)
    this.requireMutable(room)
    const current = currentEpoch(room).roster
    if (current.members.some((member) => member.peerId === peerId)) {
      throw new PeerSyncError('room-invalid', 'That desktop is already in the room')
    }
    if (this.io.isRevoked(peerId) || !this.io.isDeliverable(peerId) || !this.io.supportsRooms(peerId)) {
      throw new PeerSyncError('room-forbidden', 'That desktop cannot be added to the room')
    }
    const signPub = this.io.pinnedSignPub(peerId)
    if (!signPub) throw new PeerSyncError('room-forbidden', 'That desktop has no pinned signing key')
    if (participantCount(current) + 1 > ROOM_PARTICIPANT_CAP) {
      throw new PeerSyncError('room-full', 'Room roster is over the participant cap')
    }
    const next = this.succeed(current, {
      ...current,
      title: current.title,
      members: [...current.members, { peerId, role: 'member', joinedEpoch: current.epoch + 1, signPub }],
      bots: current.bots
    })
    this.fanoutRoster(next, [peerId])
    this.sendCerts(this.requireRoom(roomId), peerId)
  }

  rename(roomId: string, title: string): void {
    const room = this.requireAdmin(roomId)
    this.requireMutable(room)
    const current = currentEpoch(room).roster
    const next = this.succeed(current, { ...current, title: normalizeRoomTitle(title) })
    this.fanoutRoster(next)
  }

  leave(roomId: string): void {
    const room = this.requireRoom(roomId)
    if (room.conflict) {
      // A quarantined room cannot publish a roster, but the local user can still walk away.
      room.left = true
      this.store.save(room)
      return
    }
    const current = currentEpoch(room).roster
    const self = current.members.find((member) => member.peerId === this.io.selfId)
    if (!self || room.left) {
      room.left = true
      this.store.save(room)
      return
    }
    if (self.role !== 'admin') {
      room.left = true
      this.store.save(room)
      const admin = adminOf(current)
      const id = newId()
      const leave = { roomId, epoch: current.epoch, from: this.io.selfId, id }
      const frame: PeerFrame = {
        v: 1,
        type: 'room.leave',
        ...leave,
        sig: signRoomLeave(this.io.signingKey(), leave)
      }
      // Best-effort. A paired admin who is offline keeps the frame in the outbox
      // until the Noise session returns. A full outbox does not undo the local leave.
      if (!this.io.isRevoked(admin.peerId)) this.tryEnqueue(admin.peerId, frame)
      return
    }
    const remaining = current.members.filter((member) => member.peerId !== this.io.selfId)
    if (remaining.length === 0) {
      room.left = true
      this.store.save(room)
      return
    }
    // Reachable members first, then the smallest peer id. The same inputs always
    // elect the same successor. Members this desktop cannot reach are warned in the UI.
    const successor = chooseSuccessor(remaining, (peerId) => this.canDeliver(peerId))
    const next = this.succeed(current, {
      ...current,
      members: remaining.map((member) => member.peerId === successor.peerId ? { ...member, role: 'admin' } : member),
      bots: current.bots.filter((bot) => bot.ownerPeerId !== this.io.selfId)
    })
    // Set only after the handoff roster is sealed, so a failed succession leaves the room as it was.
    room.left = true
    this.store.save(room)
    this.fanoutRoster(next)
  }

  setMuted(roomId: string, muted: boolean): void {
    const room = this.requireRoom(roomId)
    room.muted = muted
    this.store.save(room)
  }

  setArchived(roomId: string, archived: boolean): void {
    const room = this.requireRoom(roomId)
    room.archived = archived
    this.store.save(room)
  }

  send(roomId: string, body: string): string {
    if (typeof body !== 'string' || body.length === 0 || body.length > 16000 || hasLoneSurrogate(body)) {
      throw new PeerSyncError('room-invalid', 'Room body is invalid')
    }
    const room = this.requireRoom(roomId)
    this.requireMutable(room)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const current = currentEpoch(room)
    const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self) throw new PeerSyncError('room-forbidden', 'You are not in this room')
    if (this.io.isRevoked(adminOf(current.roster).peerId) && self.role !== 'admin') {
      throw new PeerSyncError('room-forbidden', 'The room admin was revoked')
    }
    const id = newId()
    if (!lamportAllowed(room.lamport, room.lamport + 1)) {
      throw new PeerSyncError('room-invalid', 'Room clock cannot advance')
    }
    const lamport = room.lamport + 1
    const message = {
      roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      id,
      body
    }
    const sig = signRoomMessage(this.io.signingKey(), message)
    room.lamport = lamport
    room.botHop = 0
    room.messages.push({
      id,
      roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      body,
      at: this.io.now(),
      direction: 'out'
    })
    this.store.noteMessage(room, id)
    this.fanoutAuthored({ v: 1, type: 'room.msg', ...message, sig })
    return id
  }

  onPeerRevoked(peerId: string): void {
    for (const listed of this.store.list()) {
      const room = this.store.get(listed.roomId)
      if (!room || room.left || room.conflict) continue
      const current = currentEpoch(room).roster
      const self = current.members.find((member) => member.peerId === this.io.selfId)
      if (!self || self.role !== 'admin') continue
      if (!current.members.some((member) => member.peerId === peerId)) continue
      const next = this.succeed(current, {
        ...current,
        members: current.members.filter((member) => member.peerId !== peerId),
        bots: current.bots.filter((bot) => bot.ownerPeerId !== peerId)
      })
      this.fanoutRoster(next, [peerId])
    }
  }

  /**
   * Apply one room frame that arrived on `linkPeerId`'s Noise session.
   * The session authenticates the hop, never the author.
   */
  ingest(linkPeerId: string, frame: PeerFrame): RoomIngest {
    if (!this.io.isDeliverable(linkPeerId)) return PERMANENT
    if (frame.type === 'room.roster') return this.ingestRoster(linkPeerId, frame)
    if (frame.type === 'room.msg') return this.ingestMessage(linkPeerId, frame)
    if (frame.type === 'room.leave') return this.ingestLeave(linkPeerId, frame)
    if (frame.type === 'bot.cert') return this.ingestCert(linkPeerId, frame)
    return PERMANENT
  }

  private ingestRoster(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.roster' }>): RoomIngest {
    if (frame.directTo !== undefined) return PERMANENT
    if (this.io.isRevoked(linkPeerId)) return PERMANENT
    const roster = rosterOf(frame)
    const room = this.store.get(roster.roomId)
    if (!room) return this.join(linkPeerId, frame, roster)
    const current = currentEpoch(room)
    if (room.conflict) {
      if (roster.epoch === current.epoch && hashRoster(roster) === current.hash) return APPLIED
      return PERMANENT
    }
    if (roster.epoch < current.epoch) return PERMANENT
    if (roster.epoch === current.epoch) return this.equivocate(room, linkPeerId, frame, roster, current)
    if (roster.epoch > 1 && roster.prevHash === ZERO_PREV_HASH) return PERMANENT
    if (roster.epoch > current.epoch + 1) {
      if (room.left && this.reanchorOk(room, linkPeerId, roster, frame.sig)) return this.reanchor(room, frame, roster)
      const admin = oneAdmin(current.roster)
      if (admin && linkPeerId === admin.peerId) {
        return verifyRosterSignature(admin.signPub, roster, frame.sig) ? RETRY : PERMANENT
      }
      // A new admin's roster can overtake the handoff that names them. An ack
      // here would tell them it was delivered, and it would never be sent again.
      return this.maybeSuccessor(linkPeerId, roster, frame.sig) ? RETRY : PERMANENT
    }
    return this.acceptNext(room, linkPeerId, frame, roster, current.roster)
  }

  private join(
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster
  ): RoomIngest {
    const admin = oneAdmin(roster)
    if (!admin || linkPeerId !== admin.peerId) return PERMANENT
    const pinned = this.io.pinnedSignPub(admin.peerId)
    if (!pinned || pinned !== admin.signPub) return PERMANENT
    if (!verifyRosterSignature(admin.signPub, roster, frame.sig)) return PERMANENT
    if (roster.epoch === 1) {
      if (roster.prevHash !== ZERO_PREV_HASH) return PERMANENT
    } else if (roster.prevHash === ZERO_PREV_HASH) {
      // A checkpoint after epoch 1 must name a real parent. The zero hash would
      // claim the chain starts here, which an invite is not allowed to do.
      return PERMANENT
    }
    const self = roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self) return PERMANENT
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    if (!rosterShapeOk(roster)) return PERMANENT
    const epoch = sealEpoch(roster, frame.sig, admin.peerId, admin.signPub)
    // anchorEpoch is the trust-on-invite checkpoint: the first roster this
    // desktop accepted from the pinned admin, without the earlier chain.
    this.store.save({
      roomId: roster.roomId,
      anchorEpoch: roster.epoch,
      joinedEpoch: self.joinedEpoch,
      lamport: 0,
      botHop: 0,
      muted: false,
      archived: false,
      left: false,
      conflict: null,
      rosterAck: {},
      epochs: [epoch],
      messages: []
    }, frame.id)
    return APPLIED
  }

  private acceptNext(
    room: StoredRoom,
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster,
    parent: RoomRoster
  ): RoomIngest {
    if (room.conflict) return PERMANENT
    const signer = oneAdmin(parent)
    if (!signer) return PERMANENT
    // The old admin may go offline right after a handoff, so the new admin may
    // carry it. The parent admin's signature below is still what authorizes it.
    if (linkPeerId !== signer.peerId && oneAdmin(roster)?.peerId !== linkPeerId) return PERMANENT
    if (this.io.isRevoked(signer.peerId)) return PERMANENT
    if (!verifyRosterSignature(signer.signPub, roster, frame.sig)) return PERMANENT
    if (!successionOk(parent, roster)) return PERMANENT
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    room.epochs.push(sealEpoch(roster, frame.sig, signer.peerId, signer.signPub))
    const self = roster.members.find((member) => member.peerId === this.io.selfId)
    if (self) {
      room.left = false
      room.joinedEpoch = self.joinedEpoch
    } else {
      room.left = true
    }
    this.store.save(room, frame.id)
    if (self?.role === 'admin' && signer.peerId !== this.io.selfId) this.fanoutRoster(roster)
    return APPLIED
  }

  /** `linkPeerId` signed this roster and names itself admin. Not yet proof that it is one. */
  private maybeSuccessor(linkPeerId: string, roster: RoomRoster, signature: string): boolean {
    if (oneAdmin(roster)?.peerId !== linkPeerId) return false
    const pinned = this.io.pinnedSignPub(linkPeerId)
    return pinned !== null && verifyRosterSignature(pinned, roster, signature)
  }

  private equivocate(
    room: StoredRoom,
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster,
    kept: StoredEpoch
  ): RoomIngest {
    const hash = hashRoster(roster)
    if (hash === kept.hash) return APPLIED
    if (linkPeerId !== kept.signerPeerId) return PERMANENT
    if (!verifyRosterSignature(kept.signerSignPub, roster, frame.sig)) return PERMANENT
    if (roster.prevHash !== kept.prevHash || roster.roomId !== kept.roster.roomId) return PERMANENT
    const parent = room.epochs.find((epoch) => epoch.epoch === kept.epoch - 1)
    if (parent) {
      if (!successionOk(parent.roster, roster)) return PERMANENT
    } else if (roster.epoch === 1 && roster.prevHash !== ZERO_PREV_HASH) {
      return PERMANENT
    }
    if (!pinsMatch(roster, this.io.pinnedSignPub)) return PERMANENT
    if (participantCount(roster) > ROOM_PARTICIPANT_CAP) return PERMANENT
    if (!oneAdmin(roster)) return PERMANENT
    if (!rosterShapeOk(roster)) return PERMANENT
    if (!room.conflict) {
      room.conflict = { epoch: kept.epoch, keptHash: kept.hash, otherHash: hash, at: this.io.now() }
      this.store.save(room, frame.id)
    }
    return APPLIED
  }

  private reanchor(
    room: StoredRoom,
    frame: Extract<PeerFrame, { type: 'room.roster' }>,
    roster: RoomRoster
  ): RoomIngest {
    if (room.conflict) return PERMANENT
    const admin = oneAdmin(roster)!
    const self = roster.members.find((member) => member.peerId === this.io.selfId)!
    room.epochs.push(sealEpoch(roster, frame.sig, admin.peerId, admin.signPub))
    room.anchorEpoch = roster.epoch
    room.joinedEpoch = self.joinedEpoch
    room.left = false
    this.store.save(room, frame.id)
    return APPLIED
  }

  private reanchorOk(room: StoredRoom, linkPeerId: string, roster: RoomRoster, signature: string): boolean {
    const admin = oneAdmin(roster)
    const self = roster.members.find((member) => member.peerId === this.io.selfId)
    if (!admin || !self || linkPeerId !== admin.peerId) return false
    if (self.joinedEpoch !== roster.epoch) return false
    if (roster.epoch > 1 && roster.prevHash === ZERO_PREV_HASH) return false
    const pinned = this.io.pinnedSignPub(admin.peerId)
    if (!pinned || pinned !== admin.signPub) return false
    if (!verifyRosterSignature(admin.signPub, roster, signature)) return false
    const known = currentEpoch(room).roster.revokedCertIds
    const offered = revokedList(roster.revokedCertIds)
    const kept = unionRevoked(known, roster.revokedCertIds)
    if (kept.length !== offered.length || kept.some((certId, index) => certId !== offered[index])) return false
    return pinsMatch(roster, this.io.pinnedSignPub) && rosterShapeOk(roster) && participantCount(roster) <= ROOM_PARTICIPANT_CAP
  }

  private ingestMessage(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.msg' }>): RoomIngest {
    const room = this.store.get(frame.roomId)
    if (!room) return PERMANENT
    if (room.conflict || room.left) return PERMANENT
    if (this.store.hasSeen(frame.id) || room.messages.some((message) => message.id === frame.id)) return APPLIED
    const latest = currentEpoch(room)
    const admin = oneAdmin(latest.roster)
    if (!admin || !hopAllows(linkPeerId, this.io.selfId, admin.peerId, frame.from, frame.directTo)) return PERMANENT
    if (this.io.isRevoked(linkPeerId) || this.io.isRevoked(frame.from)) return PERMANENT
    if (frame.certId !== undefined || frame.hop !== undefined) return this.ingestBotMessage(linkPeerId, frame, room, latest)
    const author = latest.roster.members.find((member) => member.peerId === frame.from)
    if (!author) return PERMANENT
    const cutoff = Math.max(room.joinedEpoch, room.anchorEpoch, author.joinedEpoch)
    if (frame.epoch < cutoff || frame.epoch > latest.epoch) return PERMANENT
    if (!this.lamportOk(room, linkPeerId, admin.peerId, frame.lamport)) return PERMANENT
    const pinned = this.io.pinnedSignPub(frame.from)
    if (pinned && pinned !== author.signPub) return PERMANENT
    const key = pinned ?? author.signPub
    const signed = {
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      id: frame.id,
      body: frame.body,
      ...(frame.certId !== undefined ? { certId: frame.certId } : {})
    }
    if (!verifyRoomMessage(key, signed, frame.sig)) return PERMANENT
    room.messages.push({
      id: frame.id,
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      body: displayRemoteRoomText(frame.body),
      at: this.io.now(),
      direction: 'in'
    })
    if (frame.lamport > room.lamport) room.lamport = frame.lamport
    room.botHop = 0
    this.store.noteMessage(room, frame.id)
    if (admin.peerId === this.io.selfId && frame.directTo === undefined && frame.from !== this.io.selfId) {
      this.fanoutForward(frame)
    }
    return APPLIED
  }

  /**
   * Bot-authored messages are not a dispatch. Nothing here calls the runner.
   * A missing certificate is retried; a bad signature or a revoked cert is not.
   */
  private ingestBotMessage(
    linkPeerId: string,
    frame: Extract<PeerFrame, { type: 'room.msg' }>,
    room: StoredRoom,
    latest: StoredEpoch
  ): RoomIngest {
    if (frame.certId === undefined || frame.hop === undefined) return PERMANENT
    const epoch = room.epochs.find((item) => item.epoch === frame.epoch)
    if (!epoch || frame.epoch > latest.epoch) return PERMANENT
    const admin = oneAdmin(latest.roster)
    if (!admin) return PERMANENT
    const author = epoch.roster.members.find((member) => member.peerId === frame.from)
    if (!author) return PERMANENT
    // An older epoch may still list an owner who has since left.
    if (!latest.roster.members.some((member) => member.peerId === frame.from)) return PERMANENT
    const cutoff = Math.max(room.joinedEpoch, room.anchorEpoch, author.joinedEpoch)
    if (frame.epoch < cutoff) return PERMANENT
    if (!this.lamportOk(room, linkPeerId, admin.peerId, frame.lamport)) return PERMANENT
    const pinned = this.io.pinnedSignPub(frame.from)
    if (pinned && pinned !== author.signPub) return PERMANENT
    const known = this.io.lookupCert(frame.certId)
    const message: RoomMessageBody = {
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      id: frame.id,
      body: frame.body,
      certId: frame.certId,
      hop: frame.hop
    }
    const verdict = acceptInboundBot({
      quarantined: room.conflict !== null,
      ownerRevoked: this.io.isRevoked(frame.from),
      latestRevoked: latest.roster.revokedCertIds ?? [],
      epochRevoked: epoch.roster.revokedCertIds ?? [],
      epochBots: epoch.roster.bots,
      epochMembers: epoch.roster.members,
      from: frame.from,
      certId: frame.certId,
      hop: frame.hop,
      hopLimit: BOT_HOP_LIMIT,
      cert: known?.cert ?? null,
      certSig: known?.sig ?? '',
      ownerSignPub: pinned ?? author.signPub,
      message,
      messageSig: frame.sig,
      now: this.io.now()
    })
    if (verdict === 'retry') return RETRY
    if (verdict !== 'ok') return PERMANENT
    const bot = epoch.roster.bots.find((item) => item.certId === frame.certId)
    room.messages.push({
      id: frame.id,
      roomId: frame.roomId,
      epoch: frame.epoch,
      lamport: frame.lamport,
      from: frame.from,
      body: displayRemoteRoomText(frame.body),
      at: this.io.now(),
      direction: 'in',
      certId: frame.certId,
      hop: frame.hop,
      ...(bot ? { botName: bot.displayName } : {})
    })
    if (frame.lamport > room.lamport) room.lamport = frame.lamport
    if (frame.hop > (room.botHop ?? 0)) room.botHop = frame.hop
    this.store.noteMessage(room, frame.id)
    if (admin.peerId === this.io.selfId && frame.directTo === undefined && frame.from !== this.io.selfId) {
      this.fanoutForward(frame)
    }
    return APPLIED
  }

  private ingestCert(linkPeerId: string, frame: Extract<PeerFrame, { type: 'bot.cert' }>): RoomIngest {
    if (this.io.isRevoked(linkPeerId) || this.io.isRevoked(frame.ownerPeerId)) return PERMANENT
    const cert: BotCert = {
      certId: frame.certId,
      roomId: frame.roomId,
      ownerPeerId: frame.ownerPeerId,
      botPubKey: frame.botPubKey,
      displayName: frame.displayName,
      label: frame.label,
      iat: frame.iat,
      exp: frame.exp
    }
    const arrival = certArrival(cert, this.io.now())
    if (arrival === 'reject') return PERMANENT
    if (arrival === 'retry') return RETRY
    const room = this.store.get(cert.roomId)
    if (!room || room.conflict || room.left) return PERMANENT
    if (currentEpoch(room).roster.revokedCertIds?.includes(cert.certId)) return PERMANENT
    const ownerSignPub = this.ownerSignPub(frame.ownerPeerId, room)
    if (!ownerSignPub) return RETRY
    if (!verifyBotCert(ownerSignPub, cert, frame.sig)) return PERMANENT
    if (frame.directTo !== undefined) {
      if (frame.directTo !== this.io.selfId) return PERMANENT
      const admin = oneAdmin(currentEpoch(room).roster)
      if (!admin || linkPeerId !== admin.peerId || this.io.isRevoked(admin.peerId)) return PERMANENT
    } else if (linkPeerId !== frame.ownerPeerId) {
      return PERMANENT
    }
    const roster = currentEpoch(room).roster
    if (!roster.members.some((member) => member.peerId === frame.ownerPeerId)) {
      // The roster that admits this owner may still be in flight. Do not store the cert yet.
      // An owner this room already saw leave is not on the way in.
      const departed = room.epochs.some((epoch) => epoch.roster.members.some((member) => member.peerId === frame.ownerPeerId))
      return departed ? PERMANENT : RETRY
    }
    try {
      this.io.saveCert(cert, frame.sig, ownerSignPub, rosteredCerts(roster))
    } catch {
      return PERMANENT
    }
    if (frame.directTo === undefined && frame.ownerPeerId !== this.io.selfId) {
      const admin = oneAdmin(roster)
      if (admin?.peerId === this.io.selfId) this.fanoutCert(cert, frame.sig)
    }
    return APPLIED
  }

  private ingestLeave(linkPeerId: string, frame: Extract<PeerFrame, { type: 'room.leave' }>): RoomIngest {
    if (frame.from !== linkPeerId) return PERMANENT
    const room = this.store.get(frame.roomId)
    if (!room || room.left || room.conflict) return PERMANENT
    const current = currentEpoch(room)
    if (frame.epoch !== current.epoch) return PERMANENT
    const author = current.roster.members.find((member) => member.peerId === frame.from)
    if (!author || author.role === 'admin') return PERMANENT
    const pinned = this.io.pinnedSignPub(frame.from)
    if (pinned && pinned !== author.signPub) return PERMANENT
    const key = pinned ?? author.signPub
    if (!verifyRoomLeave(key, { roomId: frame.roomId, epoch: frame.epoch, from: frame.from, id: frame.id }, frame.sig)) {
      return PERMANENT
    }
    const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self || self.role !== 'admin') return APPLIED
    const next = this.succeed(current.roster, {
      ...current.roster,
      members: current.roster.members.filter((member) => member.peerId !== frame.from),
      bots: current.roster.bots.filter((bot) => bot.ownerPeerId !== frame.from)
    })
    this.fanoutRoster(next, [frame.from])
    return APPLIED
  }

  private succeed(parent: RoomRoster, draft: RoomRoster): RoomRoster {
    const next: RoomRoster = {
      roomId: parent.roomId,
      title: draft.title,
      epoch: parent.epoch + 1,
      prevHash: hashRoster(parent),
      members: draft.members.map((member) => ({ ...member })),
      bots: draft.bots.map((bot) => ({ ...bot })),
      ...(unionRevoked(parent.revokedCertIds, draft.revokedCertIds).length > 0
        ? { revokedCertIds: unionRevoked(parent.revokedCertIds, draft.revokedCertIds) }
        : {})
    }
    assertRosterSuccession(parent, next)
    assertPinnedMemberKeys(next, this.io.pinnedSignPub)
    const sig = signRoster(this.io.signingKey(), next)
    const room = this.requireRoom(parent.roomId)
    room.epochs.push(sealEpoch(next, sig, this.io.selfId, this.io.signPub))
    this.store.save(room)
    return next
  }

  /**
   * `catchUp` peers receive epochs from their own `joinedEpoch` through the
   * latest, never the history they are guaranteed to reject. A failed roster
   * enqueue is remembered and retried by `resync`. Chat frames may skip a
   * saturated peer; roster frames are not treated as delivered when that happens.
   */
  private fanoutRoster(roster: RoomRoster, catchUp: readonly string[] = []): void {
    const room = this.requireRoom(roster.roomId)
    const catchUpIds = new Set(catchUp)
    const targets = new Set<string>([...catchUp, ...roster.members.map((member) => member.peerId)])
    for (const peerId of targets) {
      if (!this.canDeliver(peerId)) continue
      const member = roster.members.find((item) => item.peerId === peerId)
      const start = member?.joinedEpoch ?? roster.epoch
      const epochs = (catchUpIds.has(peerId) ? room.epochs : room.epochs.filter((epoch) => epoch.epoch === roster.epoch))
        .filter((epoch) => epoch.epoch >= start && epoch.epoch <= roster.epoch)
      for (const epoch of epochs) {
        if (!this.tryEnqueue(peerId, rosterWire(epoch), true)) this.needsResync.add(peerId)
      }
    }
  }

  /** Highest ACKed roster epoch for one member. Called when the outbox ack arrives. */
  noteRosterAck(peerId: string, roomId: string, epoch: number): void {
    const room = this.store.get(roomId)
    if (!room || !Number.isSafeInteger(epoch) || epoch < 1) return
    const previous = room.rosterAck[peerId] ?? 0
    if (epoch <= previous) return
    room.rosterAck[peerId] = epoch
    this.store.save(room)
  }

  /**
   * Queue every roster epoch a member has neither ACKed nor still has queued,
   * starting at their joinedEpoch. Frames already queued keep their place, and
   * a missing epoch is slotted ahead of later frames for the same room, so a
   * message never overtakes the roster that admits its epoch.
   */
  resync(peerId: string): void {
    if (!this.canDeliver(peerId)) return
    let failed = false
    for (const room of this.store.list()) {
      if (room.conflict) continue
      const current = currentEpoch(room)
      const self = current.roster.members.find((member) => member.peerId === this.io.selfId)
      const member = current.roster.members.find((item) => item.peerId === peerId)
      if (!self || !member || room.left) continue
      if (self.role !== 'admin') {
        // The admin may not have taken bot frames when this owner first attached.
        if (member.role === 'admin') this.sendCerts(room, peerId)
        continue
      }
      const acked = room.rosterAck[peerId] ?? member.joinedEpoch - 1
      const start = Math.max(acked + 1, member.joinedEpoch)
      const queued = this.io.queuedRosterEpochs?.(peerId, room.roomId) ?? new Set<number>()
      for (const epoch of room.epochs) {
        if (epoch.epoch < start || epoch.epoch > current.epoch || queued.has(epoch.epoch)) continue
        if (!this.enqueueRosterInOrder(peerId, rosterWire(epoch))) failed = true
      }
      this.sendCerts(room, peerId)
    }
    if (failed) this.needsResync.add(peerId)
    else this.needsResync.delete(peerId)
  }

  /**
   * Certificates one peer needs for this room: all usable ones from the admin,
   * and only its own from any other owner.
   */
  private sendCerts(room: StoredRoom, peerId: string): void {
    if (!this.canDeliver(peerId) || !this.io.supportsBots(peerId)) return
    const relays = oneAdmin(currentEpoch(room).roster)?.peerId === this.io.selfId
    for (const known of this.io.listCerts()) {
      const owner = known.cert.ownerPeerId
      if (owner === peerId || (owner !== this.io.selfId && !relays)) continue
      if (known.cert.roomId !== room.roomId || !this.certAdmissible(known.cert)) continue
      this.tryEnqueue(peerId, certWire(known.cert, known.sig, owner === this.io.selfId ? undefined : peerId))
    }
  }

  /** Unexpired, not revoked, and owned by someone still in the room. */
  certAdmissible(cert: BotCert): boolean {
    const room = this.store.get(cert.roomId)
    if (!room || room.left || room.conflict || this.io.now() >= cert.exp) return false
    const roster = currentEpoch(room).roster
    return !roster.revokedCertIds?.includes(cert.certId)
      && roster.members.some((member) => member.peerId === cert.ownerPeerId)
  }

  /**
   * False once a queued bot frame can never be accepted. A receiver that lacks
   * the certificate cannot tell, so it would ask for a retry forever.
   */
  botFrameLive(frame: PeerFrame): boolean {
    if (!isBotFrame(frame) || (frame.type !== 'bot.cert' && frame.type !== 'room.msg') || frame.certId === undefined) return true
    const known = this.io.lookupCert(frame.certId)
    return known !== null && this.certAdmissible(known.cert)
  }

  /** Every member has to be able to store an admitted bot's certificate. */
  assertBotSlot(roomId: string, ownerPeerId: string): void {
    const bots = currentEpoch(this.requireRoom(roomId)).roster.bots
    if (bots.filter((bot) => bot.ownerPeerId === ownerPeerId).length >= MAX_REMOTE_CERTS_PER_OWNER) {
      throw new PeerSyncError('room-full', `One owner can have at most ${MAX_REMOTE_CERTS_PER_OWNER} bots in a room`)
    }
  }

  /** Retry a resync that could not queue every epoch, once outbox space frees up. */
  retryResync(peerId: string): void {
    if (this.needsResync.has(peerId)) this.resync(peerId)
  }

  private enqueueRosterInOrder(peerId: string, frame: PeerFrame): boolean {
    try {
      if (this.io.enqueueRosterInOrder) this.io.enqueueRosterInOrder(peerId, frame)
      else this.io.enqueue(peerId, frame)
      return true
    } catch {
      return false
    }
  }

  /**
   * A member who has received nothing since its trust checkpoint has no clock
   * to measure skew against, so it adopts the admin's relayed clock, which the
   * admin already bounded. Everyone else is held to `LAMPORT_SKEW`.
   */
  private lamportOk(room: StoredRoom, linkPeerId: string, adminPeerId: string, lamport: number): boolean {
    const since = Math.max(room.anchorEpoch, room.joinedEpoch)
    const unanchored = adminPeerId !== this.io.selfId
      && linkPeerId === adminPeerId
      && !room.messages.some((message) => message.direction === 'in' && message.epoch >= since)
    return unanchored ? lamportAllowed(Math.max(room.lamport, lamport), lamport) : lamportAllowed(room.lamport, lamport)
  }

  private fanoutAuthored(frame: Extract<PeerFrame, { type: 'room.msg' }>): void {
    const room = this.store.get(frame.roomId)
    if (!room) return
    const roster = room.epochs.find((item) => item.epoch === frame.epoch)?.roster
    if (!roster) return
    const admin = oneAdmin(roster)
    if (!admin) return
    const bot = isBotFrame(frame)
    if (admin.peerId !== this.io.selfId) {
      if (this.canDeliver(admin.peerId) && (!bot || this.io.supportsBots(admin.peerId))) {
        this.tryEnqueue(admin.peerId, { ...frame })
      }
      return
    }
    for (const member of roster.members) {
      if (member.joinedEpoch > frame.epoch) continue
      if (!this.canDeliver(member.peerId)) continue
      if (bot && !this.io.supportsBots(member.peerId)) continue
      this.tryEnqueue(member.peerId, { ...frame })
    }
  }

  private fanoutForward(frame: Extract<PeerFrame, { type: 'room.msg' }>): void {
    const room = this.store.get(frame.roomId)
    if (!room) return
    const roster = currentEpoch(room).roster
    for (const member of roster.members) {
      if (member.peerId === frame.from || member.peerId === this.io.selfId) continue
      if (member.joinedEpoch > frame.epoch) continue
      if (!this.canDeliver(member.peerId)) continue
      if (isBotFrame(frame) && !this.io.supportsBots(member.peerId)) continue
      this.tryEnqueue(member.peerId, { ...frame, directTo: member.peerId })
    }
  }

  /**
   * Chat frames skip a saturated peer. Roster frames report failure so the
   * caller can resync instead of treating the roster as delivered.
   */
  private tryEnqueue(peerId: string, frame: PeerFrame, roster = false): boolean {
    try {
      this.io.enqueue(peerId, frame)
      return true
    } catch {
      return roster ? false : true
    }
  }

  private canDeliver(peerId: string): boolean {
    return peerId !== this.io.selfId
      && !this.io.isRevoked(peerId)
      && this.io.isDeliverable(peerId)
      && this.io.supportsRooms(peerId)
  }

  publishCert(cert: BotCert, sig: string): void {
    const room = this.requireRoom(cert.roomId)
    this.requireMutable(room)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    if (cert.ownerPeerId !== this.io.selfId) {
      throw new PeerSyncError('room-forbidden', 'Only the bot owner can publish the certificate')
    }
    if (!certUsable(cert, this.io.now())) throw new PeerSyncError('room-forbidden', 'Bot certificate is expired')
    if (!verifyBotCert(this.io.signPub, cert, sig)) {
      throw new PeerSyncError('room-signature', 'Bot certificate signature is invalid')
    }
    this.io.saveCert(cert, sig, this.io.signPub, rosteredCerts(currentEpoch(room).roster))
    this.fanoutCert(cert, sig)
  }

  admitBot(roomId: string, botRef: string, certId: string): void {
    const room = this.requireAdmin(roomId)
    const known = this.io.lookupCert(certId)
    if (!known || known.cert.roomId !== roomId) throw new PeerSyncError('room-forbidden', 'Bot certificate is unknown')
    const current = currentEpoch(room).roster
    if (current.bots.some((bot) => bot.certId === certId)) return
    const owner = current.members.find((member) => member.peerId === known.cert.ownerPeerId)
    if (!owner || this.io.isRevoked(owner.peerId)) throw new PeerSyncError('room-forbidden', 'Bot owner is not in the room')
    if ((current.revokedCertIds ?? []).includes(certId)) throw new PeerSyncError('room-forbidden', 'Bot certificate is revoked')
    if (!certUsable(known.cert, this.io.now())) throw new PeerSyncError('room-forbidden', 'Bot certificate is expired')
    const pinned = this.io.pinnedSignPub(owner.peerId)
    if (pinned && pinned !== owner.signPub) throw new PeerSyncError('peer-pinned', 'Bot owner signing key does not match')
    if (!verifyBotCert(pinned ?? owner.signPub, known.cert, known.sig)) {
      throw new PeerSyncError('room-signature', 'Bot certificate signature is invalid')
    }
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(botRef)) throw new PeerSyncError('room-invalid', 'Bot ref is invalid')
    this.assertBotSlot(roomId, owner.peerId)
    const next = this.succeed(current, {
      ...current,
      bots: [...current.bots, {
        botRef,
        ownerPeerId: known.cert.ownerPeerId,
        displayName: known.cert.displayName,
        certId
      }]
    })
    this.fanoutRoster(next)
    this.fanoutCert(known.cert, known.sig)
  }

  recallBot(roomId: string, certId: string): void {
    const room = this.requireAdmin(roomId)
    const current = currentEpoch(room).roster
    if (!current.bots.some((bot) => bot.certId === certId)) {
      throw new PeerSyncError('room-invalid', 'Bot is not on the roster')
    }
    const next = this.succeed(current, {
      ...current,
      bots: current.bots.filter((bot) => bot.certId !== certId)
    })
    this.fanoutRoster(next)
  }

  revokeBotCert(roomId: string, certId: string): void {
    const room = this.requireAdmin(roomId)
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(certId)) throw new PeerSyncError('room-invalid', 'Room cert id is invalid')
    const current = currentEpoch(room).roster
    const revokedCertIds = unionRevoked(current.revokedCertIds, [certId])
    if (revokedCertIds.length > MAX_REVOKED_CERT_IDS) {
      throw new PeerSyncError('room-invalid', 'Room revoked certs are over the limit')
    }
    const next = this.succeed(current, {
      ...current,
      bots: current.bots.filter((bot) => bot.certId !== certId),
      revokedCertIds
    })
    this.fanoutRoster(next)
  }

  /**
   * Bot replies since the last human message, plus one. Survives transcript
   * eviction. A human message only resets the count; it never starts a run.
   */
  nextBotHop(roomId: string): number {
    const room = this.requireRoom(roomId)
    return (room.botHop ?? 0) + 1
  }

  /** Re-check dispatch eligibility after the isolated model call returns. */
  botDispatchState(roomId: string, certId: string): { epoch: number; hop: number } {
    const room = this.requireRoom(roomId)
    this.requireMutable(room)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const current = currentEpoch(room)
    if ((current.roster.revokedCertIds ?? []).includes(certId)) {
      throw new PeerSyncError('room-forbidden', 'Bot certificate is revoked')
    }
    const listed = current.roster.bots.find((bot) => bot.certId === certId && bot.ownerPeerId === this.io.selfId)
    if (!listed) throw new PeerSyncError('room-forbidden', 'Bot is not on the roster')
    const known = this.io.lookupCert(certId)
    if (!known || !certUsable(known.cert, this.io.now())) {
      throw new PeerSyncError('room-forbidden', 'Bot certificate is expired')
    }
    return { epoch: current.epoch, hop: (room.botHop ?? 0) + 1 }
  }

  /** Newest visible messages for this room only, oldest first, within `PROMPT_BYTES`. */
  promptMessages(roomId: string): { roomId: string; from: string; body: string }[] {
    const room = this.requireRoom(roomId)
    const ordered = this.snapshotRoom(room, this.io.directoryRevision?.() ?? -1).transcript
    const kept: { roomId: string; from: string; body: string }[] = []
    let bytes = 0
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const message = ordered[index]!
      bytes += Buffer.byteLength(message.body, 'utf8')
      if (bytes > PROMPT_BYTES) break
      kept.push({ roomId: room.roomId, from: message.from, body: message.body })
    }
    return kept.reverse()
  }

  /**
   * Sign and fan out one already-approved reply.
   * Re-checks quarantine, roster membership, revocation, expiry, and hop
   * before any frame is queued.
   */
  publishBotReply(input: {
    roomId: string
    body: string
    hop: number
    cert: BotCert
    certSig: string
    botKey: KeyObject
    approvalEpoch: number
  }): string {
    if (typeof input.body !== 'string' || input.body.length === 0 || input.body.length > 16000 || hasLoneSurrogate(input.body)) {
      throw new PeerSyncError('room-invalid', 'Room body is invalid')
    }
    if (Buffer.byteLength(input.body, 'utf8') > 4 * 1024) {
      throw new PeerSyncError('room-forbidden', 'Bot reply is over the byte budget')
    }
    const room = this.requireRoom(input.roomId)
    this.requireMutable(room)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const current = currentEpoch(room)
    if (current.epoch !== input.approvalEpoch) throw new PeerSyncError('room-epoch', 'Room epoch changed before the reply was sent')
    if (input.cert.roomId !== input.roomId || input.cert.ownerPeerId !== this.io.selfId) {
      throw new PeerSyncError('room-forbidden', 'Bot certificate does not belong to this room')
    }
    if (!certUsable(input.cert, this.io.now())) throw new PeerSyncError('room-forbidden', 'Bot certificate is expired')
    if ((current.roster.revokedCertIds ?? []).includes(input.cert.certId)) {
      throw new PeerSyncError('room-forbidden', 'Bot certificate is revoked')
    }
    const listed = current.roster.bots.find((bot) => bot.certId === input.cert.certId)
    if (!listed || listed.ownerPeerId !== this.io.selfId || listed.displayName !== input.cert.displayName) {
      throw new PeerSyncError('room-forbidden', 'Bot is not on the roster')
    }
    if (!verifyBotCert(this.io.signPub, input.cert, input.certSig)) {
      throw new PeerSyncError('room-signature', 'Bot certificate signature is invalid')
    }
    if (!Number.isSafeInteger(input.hop) || input.hop < 1 || input.hop > BOT_HOP_LIMIT) {
      throw new PeerSyncError('room-forbidden', 'Bot hop is over the limit')
    }
    if (!lamportAllowed(room.lamport, room.lamport + 1)) throw new PeerSyncError('room-invalid', 'Room clock cannot advance')
    const lamport = room.lamport + 1
    const id = newId()
    const message: RoomMessageBody = {
      roomId: input.roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      id,
      body: input.body,
      certId: input.cert.certId,
      hop: input.hop
    }
    const sig = signBotRoomMessage(input.botKey, message)
    room.lamport = lamport
    if (input.hop > (room.botHop ?? 0)) room.botHop = input.hop
    room.messages.push({
      id,
      roomId: input.roomId,
      epoch: current.epoch,
      lamport,
      from: this.io.selfId,
      body: input.body,
      at: this.io.now(),
      direction: 'out',
      certId: input.cert.certId,
      hop: input.hop,
      botName: input.cert.displayName
    })
    this.store.noteMessage(room, id)
    this.fanoutAuthored({ v: 1, type: 'room.msg', ...message, sig })
    return id
  }

  private fanoutCert(cert: BotCert, sig: string): void {
    const room = this.store.get(cert.roomId)
    if (!room || room.conflict) return
    const roster = currentEpoch(room).roster
    const admin = oneAdmin(roster)
    if (!admin) return
    const wire = certWire(cert, sig)
    if (this.io.selfId !== admin.peerId) {
      if (this.canDeliver(admin.peerId) && this.io.supportsBots(admin.peerId)) this.tryEnqueue(admin.peerId, wire)
      return
    }
    for (const member of roster.members) {
      if (member.peerId === this.io.selfId) continue
      if (member.peerId === cert.ownerPeerId && cert.ownerPeerId !== this.io.selfId) continue
      if (!this.canDeliver(member.peerId) || !this.io.supportsBots(member.peerId)) continue
      const directTo = cert.ownerPeerId === this.io.selfId ? undefined : member.peerId
      this.tryEnqueue(member.peerId, certWire(cert, sig, directTo))
    }
  }

  private ownerSignPub(ownerPeerId: string, room: StoredRoom | null): string | null {
    const pinned = this.io.pinnedSignPub(ownerPeerId)
    if (pinned) return pinned
    if (!room) return null
    for (const epoch of room.epochs) {
      const member = epoch.roster.members.find((item) => item.peerId === ownerPeerId)
      if (member) return member.signPub
    }
    return null
  }

  private requireRoom(roomId: string): StoredRoom {
    const room = this.store.get(roomId)
    if (!room) throw new PeerSyncError('room-invalid', 'Room was not found')
    return room
  }

  private requireMutable(room: StoredRoom): void {
    if (room.conflict) throw new PeerSyncError('room-conflict', 'This room is quarantined after a roster conflict')
  }

  private requireAdmin(roomId: string): StoredRoom {
    const room = this.requireRoom(roomId)
    this.requireMutable(room)
    if (room.left) throw new PeerSyncError('room-forbidden', 'You left this room')
    const self = currentEpoch(room).roster.members.find((member) => member.peerId === this.io.selfId)
    if (!self || self.role !== 'admin') throw new PeerSyncError('room-forbidden', 'Only the room admin can do that')
    return room
  }
}

function chooseSuccessor(members: RoomMember[], canDeliver: (peerId: string) => boolean): RoomMember {
  const reachable = members.filter((member) => canDeliver(member.peerId))
  const pool = reachable.length > 0 ? reachable : members
  return pool.slice().sort((a, b) => compareText(a.peerId, b.peerId))[0]!
}

function rosterWire(epoch: StoredEpoch): PeerFrame {
  return {
    v: 1,
    type: 'room.roster',
    id: newId(),
    roomId: epoch.roster.roomId,
    title: epoch.roster.title,
    epoch: epoch.roster.epoch,
    prevHash: epoch.roster.prevHash,
    members: epoch.roster.members.map((member) => ({ ...member })),
    bots: epoch.roster.bots.map((bot) => ({ ...bot })),
    sig: epoch.sig,
    ...(epoch.roster.revokedCertIds && epoch.roster.revokedCertIds.length > 0
      ? { revokedCertIds: [...epoch.roster.revokedCertIds] }
      : {})
  }
}

function certWire(cert: BotCert, sig: string, directTo?: string): PeerFrame {
  return {
    v: 1,
    type: 'bot.cert',
    // Stable, so a reconnect does not queue the same certificate twice.
    id: cert.certId,
    certId: cert.certId,
    roomId: cert.roomId,
    ownerPeerId: cert.ownerPeerId,
    botPubKey: cert.botPubKey,
    displayName: cert.displayName,
    label: cert.label,
    iat: cert.iat,
    exp: cert.exp,
    sig,
    ...(directTo ? { directTo } : {})
  }
}

function sealEpoch(roster: RoomRoster, sig: string, signerPeerId: string, signerSignPub: string): StoredEpoch {
  return {
    epoch: roster.epoch,
    prevHash: roster.prevHash,
    hash: hashRoster(roster),
    sig,
    signerPeerId,
    signerSignPub,
    roster
  }
}

function currentEpoch(room: StoredRoom): StoredEpoch {
  return room.epochs[room.epochs.length - 1]!
}

/**
 * Newest `VIEW_MAX` messages in `(lamport, from, id)` order. Steady-state
 * appends are already ordered, so a linear boundary check avoids copying and
 * sorting the full 2,000-message transcript; out-of-order arrival falls back
 * to the exact full sort.
 */
function transcriptWindow(messages: readonly StoredRoomMessage[]): PeerRoomMessageView[] {
  const length = messages.length
  if (length === 0) return []
  const start = Math.max(0, length - VIEW_MAX)
  const firstTail = messages[start]!
  let ordered = true
  for (let index = 0; index < start && ordered; index += 1) {
    if (compareRoomOrder(messages[index]!, firstTail) > 0) ordered = false
  }
  for (let index = start + 1; index < length && ordered; index += 1) {
    if (compareRoomOrder(messages[index - 1]!, messages[index]!) > 0) ordered = false
  }
  if (ordered) {
    const views: PeerRoomMessageView[] = new Array(length - start)
    for (let index = start; index < length; index += 1) views[index - start] = messageView(messages[index]!)
    return views
  }
  return [...messages].sort(compareRoomOrder).slice(-VIEW_MAX).map(messageView)
}

function messageView(message: StoredRoomMessage): PeerRoomMessageView {
  const cached = messageViews.get(message)
  if (cached) return cached
  const view: PeerRoomMessageView = {
    id: message.id,
    roomId: message.roomId,
    epoch: message.epoch,
    lamport: message.lamport,
    from: message.from,
    body: message.body,
    at: message.at,
    direction: message.direction,
    ...(message.certId ? { certId: message.certId } : {}),
    ...(message.botName ? { botName: message.botName } : {})
  }
  messageViews.set(message, view)
  return view
}

function rosterOf(frame: Extract<PeerFrame, { type: 'room.roster' }>): RoomRoster {
  return {
    roomId: frame.roomId,
    title: frame.title,
    epoch: frame.epoch,
    prevHash: frame.prevHash,
    members: frame.members.map((member) => ({ ...member })),
    bots: frame.bots.map((bot) => ({ ...bot })),
    ...(frame.revokedCertIds && frame.revokedCertIds.length > 0 ? { revokedCertIds: [...frame.revokedCertIds] } : {})
  }
}

function oneAdmin(roster: RoomRoster): { peerId: string; signPub: string } | null {
  const admins = roster.members.filter((member) => member.role === 'admin')
  if (admins.length !== 1) return null
  return { peerId: admins[0]!.peerId, signPub: admins[0]!.signPub }
}

function hopAllows(linkPeerId: string, selfId: string, adminPeerId: string, from: string, directTo?: string): boolean {
  if (directTo !== undefined) {
    return directTo === selfId && linkPeerId === adminPeerId && from !== linkPeerId
  }
  return from === linkPeerId
}

function rosteredCerts(roster: RoomRoster): (certId: string) => boolean {
  const listed = new Set(roster.bots.map((bot) => bot.certId))
  return (certId) => listed.has(certId)
}

function rosterShapeOk(roster: RoomRoster): boolean {
  try {
    assertRosterShape(roster)
    return true
  } catch {
    return false
  }
}

function successionOk(parent: RoomRoster, next: RoomRoster): boolean {
  try {
    assertRosterSuccession(parent, next)
    return true
  } catch {
    return false
  }
}

function pinsMatch(roster: RoomRoster, pinnedSignPub: (peerId: string) => string | null): boolean {
  try {
    assertPinnedMemberKeys(roster, pinnedSignPub)
    return true
  } catch {
    return false
  }
}

function newId(): string {
  return randomBytes(16).toString('base64url')
}

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}
