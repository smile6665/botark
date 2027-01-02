import { ArrowDown } from 'lucide-react'
import { cn } from '@/lib/cn'
import { plural, useT } from '@/lib/i18n'

/** Floating way back to the newest message, with how many arrived meanwhile. Shared by every transcript. */
export function JumpToLatest({ unseen, onClick }: { unseen: number; onClick: () => void }) {
  const t = useT()
  const unseenLabel = plural(t, unseen, 'New message', '{n} new messages')
  return (
    <button
      type="button"
      data-jump-to-latest
      onClick={onClick}
      aria-label={unseen > 0 ? unseenLabel : t('Jump to latest')}
      title={unseen > 0 ? unseenLabel : t('Jump to latest')}
      className={cn(
        'press absolute bottom-3 left-1/2 z-10 flex h-8 -translate-x-1/2 animate-pop-lift items-center gap-1.5 rounded-full shadow-float',
        unseen > 0
          ? 'bg-accent-600 px-3 text-[13px] text-white hover:bg-accent-700'
          : 'w-8 justify-center border-[0.5px] border-line-strong bg-main text-ink-secondary hover:text-ink'
      )}
    >
      <ArrowDown className="size-4" aria-hidden />
      {unseen > 0 && <span className="tabular-nums">{unseenLabel}</span>}
    </button>
  )
}

/** Drawn above the first message the reader has not seen. */
export function ReadUpToHere() {
  const t = useT()
  return (
    <div role="separator" data-read-marker className="mx-auto flex w-full max-w-[780px] items-center gap-3 py-1 text-[11.5px] text-accent-600">
      <span aria-hidden className="h-px flex-1 bg-accent-600/30" />
      {t('You read up to here')}
      <span aria-hidden className="h-px flex-1 bg-accent-600/30" />
    </div>
  )
}
