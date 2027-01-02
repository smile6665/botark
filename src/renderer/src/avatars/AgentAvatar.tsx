import { lazy, memo, Suspense } from 'react'
import type { ActionId, StateId } from '@meowsora/bloub-react'
import type { PlatformId } from '@adapters/types'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { usePrefsStore } from '@/store/prefsStore'
import type { FocalAvatarPriority } from './avatarBudget'
import { avatarStateCopyKey } from './avatarState'
import type { BloubAvatarStageProps } from './BloubAvatarStage'

const LazyBloubAvatarStage = lazy(() =>
  import('./BloubAvatarStage').then((module) => ({ default: module.BloubAvatarStage }))
)

export interface AgentAvatarProps {
  /** Stable bot or room-member id used to derive the Bloub persona. */
  botId: string
  /** Display name used for the non-decorative `aria-label`. */
  name?: string
  platformId?: PlatformId | undefined
  /** User-uploaded photo; wins over the generated character, matching `BotAvatar`. */
  avatar?: string | undefined
  /** Bloub continuous behavior (`STATES` id). Defaults to `idle`. */
  state?: StateId
  /** One-shot Bloub gesture (`ACTIONS` id) fired when `gestureToken` changes. */
  gesture?: ActionId | undefined
  gestureToken?: string | number | undefined
  /** Square size in CSS pixels. */
  size?: number
  /** Request one of the bounded WebGL `<BloubBot>` slots while visible. */
  focal?: boolean
  focalPriority?: FocalAvatarPriority
  /** Set false for historical/static rows so they never animate. */
  animate?: boolean
  /**
   * Decorative avatars (the default) are hidden from assistive tech because an
   * adjacent text name/status already describes the agent. Set false to expose
   * a localized `role="img"` label with the agent's name and state.
   */
  decorative?: boolean
  /** Hide the corner platform badge (e.g. when the caller already shows one). */
  showPlatformBadge?: boolean
  /** Ring color behind the corner badge; match the surface behind the avatar. */
  ringClassName?: string
  className?: string
}

function monogramFor(name: string | undefined, botId: string): string {
  const source = (name ?? botId).trim()
  return (source[0] ?? '?').toUpperCase()
}

/** Static, animation-free fallback: existing platform icon tile (or a monogram). */
export function StaticPlatformAvatar({
  botId,
  name,
  platformId,
  size = 36
}: Pick<AgentAvatarProps, 'botId' | 'name' | 'platformId' | 'size'>) {
  const icon = platformIcon(platformId)
  if (icon) {
    return (
      <img
        src={icon}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-avatar-renderer="static"
        style={{ width: size, height: size }}
        className="block shrink-0 rounded-full bg-sunken object-cover ring-1 ring-line select-none"
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      data-avatar-renderer="static"
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.42)) }}
      className="grid shrink-0 place-items-center rounded-full bg-sunken font-semibold text-ink-secondary ring-1 ring-line select-none"
    >
      {monogramFor(name, botId)}
    </span>
  )
}

function PlatformCornerBadge({
  platformId,
  size,
  ringClassName
}: {
  platformId: PlatformId | undefined
  size: number
  ringClassName: string
}) {
  const icon = platformIcon(platformId)
  if (!icon) return null
  const badgeSize = Math.max(11, Math.min(20, Math.round(size * 0.42)))
  return (
    <img
      src={icon}
      alt=""
      aria-hidden="true"
      draggable={false}
      data-avatar-platform={platformId}
      style={{ width: badgeSize, height: badgeSize }}
      className={cn(
        'pointer-events-none absolute -right-0.5 -bottom-0.5 rounded-full bg-surface object-cover ring-[1.5px] select-none',
        ringClassName
      )}
    />
  )
}

/**
 * Bloub-backed agent avatar with platform badge. Loads the WebGL/engine module
 * lazily so the startup bundle stays flat, and falls back cleanly to the
 * existing static platform icon when animated avatars are turned off.
 */
export const AgentAvatar = memo(function AgentAvatar({
  botId,
  name,
  platformId,
  avatar,
  state = 'idle',
  gesture,
  gestureToken,
  size = 36,
  focal = false,
  focalPriority,
  animate = true,
  decorative = true,
  showPlatformBadge = true,
  ringClassName = 'ring-surface',
  className
}: AgentAvatarProps) {
  const t = useT()
  const animatedAvatars = usePrefsStore((s) => s.animatedAvatars)

  const staticFallback = <StaticPlatformAvatar botId={botId} name={name} platformId={platformId} size={size} />

  let content
  if (avatar) {
    content = (
      <img
        src={avatar}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-avatar-renderer="photo"
        style={{ width: size, height: size }}
        className="block shrink-0 rounded-full object-cover ring-1 ring-line select-none"
      />
    )
  } else if (!animatedAvatars) {
    content = staticFallback
  } else {
    const stageProps: BloubAvatarStageProps = {
      botId,
      state,
      gesture,
      gestureToken,
      size,
      focal,
      ...(focalPriority ? { focalPriority } : {}),
      animate
    }
    content = (
      <Suspense fallback={staticFallback}>
        <LazyBloubAvatarStage {...stageProps} />
      </Suspense>
    )
  }

  const a11yProps = decorative
    ? ({ 'aria-hidden': true } as const)
    : ({
        role: 'img',
        'aria-label': t('avatar.label', { name: name ?? botId, state: t(avatarStateCopyKey(state)) })
      } as const)

  return (
    <span
      {...a11yProps}
      data-agent-avatar={botId}
      style={{ width: size, height: size }}
      className={cn('relative inline-flex shrink-0 items-center justify-center leading-none select-none', className)}
    >
      {content}
      {showPlatformBadge && <PlatformCornerBadge platformId={platformId} size={size} ringClassName={ringClassName} />}
    </span>
  )
})
