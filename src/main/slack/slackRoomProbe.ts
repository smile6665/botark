/**
 * Whether a hub scope id is bound (or mirrored) to Slack, backed by the
 * persisted `slack-rooms.json` bindings so a restart never makes a Slack room
 * look local. The Slack IPC module registers the probe, and the workspace hub
 * registers a listener so binding a room to Slack revokes its approvals.
 *
 * Fails closed: if the probe throws, the room is treated as Slack-bound.
 */
let probe: (roomId: string) => boolean = () => false
const boundListeners = new Set<(roomId: string) => void>()

/** Replace the probe; returns a function that restores the previous one. */
export function setSlackRoomProbe(next: (roomId: string) => boolean): () => void {
  const previous = probe
  probe = next
  return () => {
    probe = previous
  }
}

export function isKnownSlackRoom(roomId: string): boolean {
  try {
    return probe(roomId)
  } catch {
    return true
  }
}

export function onSlackRoomBound(listener: (roomId: string) => void): () => void {
  boundListeners.add(listener)
  return () => {
    boundListeners.delete(listener)
  }
}

export function notifySlackRoomBound(roomId: string): void {
  for (const listener of boundListeners) {
    try {
      listener(roomId)
    } catch {
      /* listeners must not break Slack binding */
    }
  }
}
