import { BotAvatar } from '@/components/ui/Avatar'
import type { Bot } from '@/types'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { t } from '@/lib/i18n'

export function TypingIndicator({ bot }: { bot: Bot }) {
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const isClaude = usePrefsStore((s) => s.uiStyle === 'claude-code')
  const phrase = activity
    ? `${activity.emoji ? activity.emoji + ' ' : ''}${activity.text || (activity.busy ? t('Working…') : '')}`.trim()
    : ''

  if (isClaude) {
    return (
      <div className="flex animate-fade-in items-start gap-3" role="status" aria-label={`${bot.name} is working`}>
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-line bg-surface p-0.5">
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            isWorking
            size="xs"
          />
        </span>
        <div className="cc-panel flex h-8 items-center gap-2 rounded-xl border px-3 font-mono text-[12px] text-ink-secondary">
          <span className="cc-thinking-dot size-2 shrink-0 rounded-full bg-accent-600" aria-hidden />
          <span className="shimmer-text">{phrase || t('Working…')}</span>
          <span className="cc-cursor" aria-hidden />
        </div>
      </div>
    )
  }

  return (
    <div className="flex animate-fade-in items-center gap-2.5" role="status" aria-label={`${bot.name} is working`}>
      <BotAvatar
        emoji={bot.emoji}
        seed={bot.id}
        avatar={bot.avatar}
        avatarShape={bot.avatarShape}
        avatarColor={bot.avatarColor}
        platformId={bot.platformId}
        isWorking
        size="sm"
      />
      <div className="flex h-9 items-center gap-2 rounded-2xl rounded-tl-md bg-bubble px-3.5">
        {phrase ? (
          <span className="text-[13px] font-medium shimmer-text">{phrase}</span>
        ) : (
          <div className="flex items-center gap-1">
            {[0, 150, 300].map((delay) => (
              <span
                key={delay}
                className="size-1.5 animate-typing rounded-full bg-ink-muted"
                style={{ animationDelay: `${delay}ms` }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
