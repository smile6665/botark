import { useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { Check, Copy } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { formatInviteCountdown, inviteSecondsLeft } from '@/lib/peerInvite'

interface PeerInviteCardProps {
  token: string
  expiresAt: number
  className?: string
}

/** This desktop's invite: QR, copy button, and time left. An expired invite is hidden, not shown as usable. */
export function PeerInviteCard({ token, expiresAt, className }: PeerInviteCardProps) {
  const tr = useT()
  const [qrResult, setQrResult] = useState<{ token: string; url: string } | null>(null)
  const [clock, setClock] = useState(() => ({ expiresAt, now: Date.now() }))
  const [copyFeedback, setCopyFeedback] = useState<{ token: string; state: 'copied' | 'failed' } | null>(null)
  const copyAttempt = useRef(0)
  const qr = qrResult?.token === token ? qrResult.url : ''
  const secondsLeft = inviteSecondsLeft(expiresAt, clock.expiresAt === expiresAt ? clock.now : Date.now())
  const copyState = copyFeedback?.token === token ? copyFeedback.state : 'idle'

  useEffect(() => {
    let cancelled = false
    copyAttempt.current++
    setCopyFeedback(null)
    void QRCode.toDataURL(token, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 220,
      color: { dark: '#0f172a', light: '#ffffff' }
    }).then((url) => {
      if (!cancelled) setQrResult({ token, url })
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [token])

  useEffect(() => {
    const tick = () => {
      const now = Date.now()
      setClock({ expiresAt, now })
      if (inviteSecondsLeft(expiresAt, now) === 0) clearInterval(timer)
    }
    const timer = setInterval(tick, 1000)
    tick()
    return () => clearInterval(timer)
  }, [expiresAt])

  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = setTimeout(() => setCopyFeedback(null), 1600)
    return () => clearTimeout(timer)
  }, [copyState])

  if (secondsLeft === 0) {
    return <p className={cn('text-[12px] text-ink-secondary', className)}>{tr('This invite expired. Create a new one.')}</p>
  }

  const copy = () => {
    const attempt = ++copyAttempt.current
    const written = navigator.clipboard?.writeText(token) ?? Promise.reject(new Error('Clipboard unavailable'))
    void written.then(
      () => { if (copyAttempt.current === attempt) setCopyFeedback({ token, state: 'copied' }) },
      () => { if (copyAttempt.current === attempt) setCopyFeedback({ token, state: 'failed' }) }
    )
  }

  return (
    <div className={cn('flex w-[220px] flex-col items-center gap-2', className)}>
      {qr && <img src={qr} alt={tr('Peer invite QR')} className="size-[220px] rounded-xl bg-white p-2" />}
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-ink-secondary tabular-nums">
          {tr('Expires in {time}', { time: formatInviteCountdown(secondsLeft) })}
        </span>
        <IconButton
          label={copyState === 'copied' ? tr('Copied') : tr('Copy invite')}
          onClick={copy}
          className="border border-line bg-hover"
        >
          {copyState === 'copied' ? <Check className="text-status-online" /> : <Copy />}
        </IconButton>
      </div>
      {copyState === 'failed' && (
        <p className="text-[12px] text-status-error">{tr('Could not copy the invite')}</p>
      )}
    </div>
  )
}
