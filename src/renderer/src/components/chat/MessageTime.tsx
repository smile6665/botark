import { memo } from 'react'
import { formatMessageTime, formatMessageTimeFull } from '@/lib/format'
import { useLocale } from '@/lib/i18n'

/** When a message was sent. Older messages without a time, or with an unusable one, show nothing. */
export const MessageTime = memo(function MessageTime({ at }: { at: number | undefined }) {
  const locale = useLocale()
  if (!at) return null
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return null
  return (
    <time
      data-message-time
      dateTime={date.toISOString()}
      title={formatMessageTimeFull(at, locale)}
      className="shrink-0 text-[11px] text-ink-muted tabular-nums"
    >
      {formatMessageTime(at, locale)}
    </time>
  )
})
