import type { ButtonHTMLAttributes, Ref } from 'react'
import { cn } from '@/lib/cn'

export type IconButtonTone = 'default' | 'primary' | 'danger' | 'overlay'

const TONES: Record<IconButtonTone, string> = {
  default: 'text-ink-secondary hover:bg-hover hover:text-ink',
  primary: 'bg-accent-600 text-white hover:bg-accent-700',
  danger: 'text-ink-secondary hover:bg-status-error/10 hover:text-status-error',
  /** Light-on-dark controls floating over media lightboxes. */
  overlay: 'bg-white/15 text-white backdrop-blur-sm hover:bg-white/25 hover:text-white'
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Accessible label; also used as the native tooltip. */
  label: string
  /** Optional shortcut appended to the tooltip, e.g. "⌘K". */
  shortcut?: string
  active?: boolean
  size?: 'sm' | 'md'
  /** Visual treatment; `default` is the quiet ghost icon button. */
  tone?: IconButtonTone
  /** 36px circle with a hairline border (sidebar header actions). */
  round?: boolean
  ref?: Ref<HTMLButtonElement>
}

export function IconButton({
  label,
  shortcut,
  active = false,
  size = 'md',
  tone = 'default',
  round = false,
  className,
  children,
  type = 'button',
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-pressed={active || undefined}
      className={cn(
        'no-drag press-icon inline-flex shrink-0 items-center justify-center rounded-full',
        'disabled:pointer-events-none disabled:opacity-35',
        TONES[tone],
        round
          ? 'size-9 border border-line bg-main text-ink [&_svg]:size-[18px]'
          : size === 'sm'
            ? 'size-7 [&_svg]:size-4'
            : 'size-8 [&_svg]:size-[18px]',
        active && tone === 'default' && 'bg-active text-ink hover:bg-active',
        className
      )}
      {...props}
    >
      {children}
    </button>
  )
}
