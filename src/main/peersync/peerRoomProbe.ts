/**
 * Whether a hub scope id is a PeerSync room (an external audience that must
 * never use local workspace auto-approval rules). The PeerSync IPC module
 * registers the probe so the workspace hub does not import PeerSync's graph.
 *
 * Fails closed: if the probe throws, the room is treated as a PeerSync room.
 */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

const PEER_ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

let probe: (roomId: string) => boolean = () => false

/** Replace the probe; returns a function that restores the previous one. */
export function setPeerRoomProbe(next: (roomId: string) => boolean): () => void {
  const previous = probe
  probe = next
  return () => {
    probe = previous
  }
}

/**
 * Read-only lookup of a persisted PeerSync room (`userData/peer-sync/rooms/<id>.json`)
 * for when the PeerSync service is not running. Never quarantines or mutates the
 * store; returns `false` only when the room file definitively does not exist.
 */
export function hasPersistedPeerRoom(userDataDir: string, roomId: string): boolean {
  if (!PEER_ROOM_ID_RE.test(roomId)) return false
  try {
    return lstatSync(join(userDataDir, 'peer-sync', 'rooms', `${roomId}.json`)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

export function isKnownPeerRoom(roomId: string): boolean {
  try {
    return probe(roomId)
  } catch {
    return true
  }
}
