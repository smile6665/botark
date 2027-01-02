import { AgentAvatar } from '@/avatars/AgentAvatar'
import { GrokBotMark } from '@/components/ui/GrokBotMark'
import { cn } from '@/lib/cn'
import { useBotStore } from '@/store/botStore'
import type { RoomMember } from './model'

export type RoomAvatarClusterSize = 'xs' | 'sm' | 'md' | 'lg' | 'row' | 'tile'

export interface RoomAvatarClusterProps {
  members: ReadonlyArray<RoomMember>
  speakingName?: string
  size?: RoomAvatarClusterSize
  ringClassName?: string
  className?: string
  /** Optional room appearance overrides (falls back to the member cluster). */
  seed?: string
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  /**
   * Opt in to letting the speaking member request a WebGL focal slot. Defaults
   * to false so dense lists (sidebar rows, Live Runs room rows, inspector hero,
   * header capsule) stay on the engine SVG renderer and leave the room WebGL
   * slot to RoomView's speaker stage.
   */
  allowWebgl?: boolean
}

/** Pixel size of each member avatar inside a cluster for each cluster size. */
const AVATAR_PX: Record<RoomAvatarClusterSize, number> = {
  xs: 24,
  sm: 24,
  md: 28,
  lg: 36,
  row: 24,
  tile: 36
}

const OVERLAP = {
  xs: '-space-x-2',
  sm: '-space-x-2',
  md: '-space-x-2.5',
  lg: '-space-x-3',
  row: '-space-x-3',
  tile: '-space-x-3'
} as const

/** Cluster sizes that keep a fixed Grok Bot row/tile footprint. */
const COMPACT_CLUSTER = new Set<RoomAvatarClusterSize>(['row', 'tile'])

const SINGLE_IMAGE_SIZE: Record<RoomAvatarClusterSize, string> = {
  xs: 'size-7',
  sm: 'size-7',
  md: 'size-9',
  lg: 'size-16',
  row: 'size-9',
  tile: 'size-[60px]'
}

const MARK_SIZE: Record<RoomAvatarClusterSize, number> = {
  xs: 24,
  sm: 28,
  md: 36,
  lg: 56,
  row: 36,
  tile: 60
}

/**
 * Overlapping `AgentAvatar` cluster representing a multi-agent room, or a single
 * custom character/photo when the room has its own appearance.
 */
export function RoomAvatarCluster({
  members,
  speakingName,
  size = 'sm',
  ringClassName = 'ring-main',
  className,
  seed,
  avatar,
  avatarShape,
  avatarColor,
  allowWebgl = false
}: RoomAvatarClusterProps) {
  const bots = useBotStore((s) => s.bots)
  const list = Array.isArray(members) ? members : []
  const hasCustomAppearance = Boolean(avatar || avatarShape || avatarColor)
  const customSeed = seed ?? list[0]?.botId ?? 'room'

  if (avatar) {
    return (
      <span className={cn('inline-flex shrink-0 items-center justify-center', className)}>
        <img
          src={avatar}
          alt=""
          aria-hidden
          draggable={false}
          className={cn('rounded-full object-cover ring-1 ring-line select-none', SINGLE_IMAGE_SIZE[size])}
        />
      </span>
    )
  }

  if (hasCustomAppearance) {
    return (
      <span className={cn('inline-flex shrink-0 items-center justify-center', className)} aria-hidden>
        <GrokBotMark
          seed={customSeed}
          shape={avatarShape}
          color={avatarColor}
          followPointer={size === 'lg' || size === 'tile'}
          sizePx={MARK_SIZE[size]}
        />
      </span>
    )
  }

  const limit = size === 'lg' ? 6 : COMPACT_CLUSTER.has(size) ? 2 : size === 'xs' ? 2 : 3
  const visible = list.slice(0, limit)
  const overflow = COMPACT_CLUSTER.has(size) ? 0 : list.length - visible.length

  return (
    <span className={cn('inline-flex shrink-0 items-center', OVERLAP[size], className)}>
      {visible.map((m) => {
        const bot = bots.find((b) => b.id === m.botId)
        const isSpeaking = speakingName === m.name
        return (
          <span
            key={m.botId}
            className={cn(
              'relative inline-flex rounded-full ring-2',
              ringClassName,
              isSpeaking && 'z-10'
            )}
          >
            <AgentAvatar
              botId={m.botId}
              name={m.name}
              avatar={bot?.avatar}
              platformId={m.platform}
              state={isSpeaking ? 'speak' : 'idle'}
              focal={allowWebgl && isSpeaking}
              focalPriority="room-cluster"
              animate={isSpeaking}
              size={AVATAR_PX[size]}
              ringClassName={ringClassName}
            />
          </span>
        )
      })}
      {overflow > 0 && (
        <span
          className={cn(
            'relative inline-grid place-items-center rounded-full bg-hover font-semibold text-ink-secondary tabular-nums ring-2',
            ringClassName,
            size === 'lg' ? 'size-9 text-[12px]' : 'size-6 text-[10px]'
          )}
        >
          +{overflow}
        </span>
      )}
    </span>
  )
}
