import { useRef, useState } from 'react'
import type { PeerDmOutbox, PeerSyncBridge } from '@shared/peerSync'
import { useT } from '@/lib/i18n'

/** Slots left in one peer's outgoing queue, and the DMs that can still be taken back. */
export function PeerDmQueue({ peerId, outbox, cancel }: {
  peerId: string
  outbox: PeerDmOutbox
  cancel: PeerSyncBridge['cancelDm']
}) {
  const tr = useT()
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const { remaining, limit, pending } = outbox
  const remove = async (item: PeerDmOutbox['pending'][number]) => {
    if (!cancel || lock.current) return
    lock.current = true
    setBusy(true)
    setError(undefined)
    try {
      if (!await cancel(peerId, item.id, item.retry)) setError('Delivery status changed, so the message was not cancelled.')
    } catch {
      setError('Could not cancel the message. Try again.')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const space = tr('Outgoing queue: {n} of {max} slots left', { n: remaining, max: limit })
  return (
    <div className="px-4 py-2 text-[12px] text-ink-secondary">
      {pending.length > 0 && cancel ? (
        <details>
          <summary className="cursor-pointer font-medium">{space}</summary>
          <ul className="mt-1 max-h-36 overflow-y-auto">
            {pending.map((item) => (
              <li key={item.id} className="flex items-center gap-3 border-t border-line py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ink">{item.preview}</p>
                  {item.retry && <p>{tr('This message may already have been delivered.')}</p>}
                </div>
                <button type="button" className="shrink-0 underline disabled:opacity-50" disabled={busy} onClick={() => void remove(item)}>
                  {item.retry ? tr('Stop retrying') : tr('Cancel send')}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : <p>{space}</p>}
      {remaining === 0 && <p role="status" className="text-status-error">{tr('The queue is full. Your draft is kept.')}</p>}
      {error && <p role="alert" className="text-status-error">{tr(error)}</p>}
    </div>
  )
}
