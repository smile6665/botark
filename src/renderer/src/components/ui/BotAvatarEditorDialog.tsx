import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useLayoutEffect, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import { MusePortrait } from './MusePortrait'
import { rememberMotion, useMuseMotion } from '@/store/museMotion'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import {
  BOT_COLORS,
  BOT_SHAPES,
  GrokBotMark,
  getBotColorHex,
  resolveBotColor,
  resolveBotShape,
  type BotColorId,
  type BotShape
} from '@/components/ui/GrokBotMark'
import { avatarFromFile } from '@/lib/avatarImage'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { useT } from '@/lib/i18n'

interface BotAvatarEditorDialogProps {
  bot: Bot
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Mirrors Grok Bot's `AgentAvatarEditor` (`Bot | Photo` tabs):
 * - Bot tab: live interactive GrokBotMark preview + 26 shapes grid (5 per row) + 11 colors row
 * - Photo tab: upload custom image or switch back to animated Bot
 */
export function BotAvatarEditorDialog({ bot, open, onOpenChange }: BotAvatarEditorDialogProps) {
  useDesktopLocale()
  const t = useT()
  const setBotAvatar = useBotStore((s) => s.setBotAvatar)
  const setBotCharacter = useBotStore((s) => s.setBotCharacter)
  const renameBot = useBotStore((s) => s.renameBot)
  const [tab, setTab] = useState<'bot' | 'upload'>(bot.avatar ? 'upload' : 'bot')
  const entry = useMuseMotion(s => s.entries.get(bot.id))
  const motion = entry && entry.poster === bot.avatar && entry.accountId === bot.activeAccountId ? entry.clips : undefined
  const [poke, setPoke] = useState(0)
  const [syncingMuse, setSyncingMuse] = useState(false)
  const [museSyncHint, setMuseSyncHint] = useState<string>()
  const [avatarError, setAvatarError] = useState<string>()
  const fileRef = useRef<HTMLInputElement>(null)
  const selectionId = useRef(0)
  const canSyncMuseIdentity = bot.platformId === 'meta-muse' && Boolean(getBridge()?.muse?.syncIdentity)

  useLayoutEffect(() => {
    setAvatarError(undefined)
    setMuseSyncHint(undefined)
    setSyncingMuse(false)
    return () => { selectionId.current++ }
  }, [open, bot.id, bot.activeAccountId])

  const invalidateSelection = () => {
    selectionId.current++
    setAvatarError(undefined)
    setMuseSyncHint(undefined)
    setSyncingMuse(false)
  }

  const changeOpen = (next: boolean) => {
    if (!next) invalidateSelection()
    onOpenChange(next)
  }

  const pickFile = async (file: File) => {
    if (!open) return
    invalidateSelection()
    const selection = selectionId.current
    try {
      const avatar = await avatarFromFile(file)
      if (selectionId.current !== selection) return
      setBotAvatar(bot.id, avatar)
      changeOpen(false)
    } catch (error) {
      if (selectionId.current === selection) {
        setAvatarError(t('Could not read image: {reason}', {
          reason: error instanceof Error ? error.message : String(error)
        }))
      }
    }
  }

  const handleImportMuseAvatar = async () => {
    const muse = getBridge()?.muse
    if (!open || !muse?.syncIdentity || !bot.activeAccountId) return
    invalidateSelection()
    const selection = selectionId.current
    setSyncingMuse(true)
    try {
      const identity = await muse.syncIdentity(bot.activeAccountId)
      if (selectionId.current !== selection) return
      if (identity.avatarDataUrl) {
        rememberMotion(bot.id, bot.activeAccountId, identity)
        setBotAvatar(bot.id, identity.avatarDataUrl, 'muse')
        setTab('upload')
      }
      if (identity.displayName && /^(?:Meta Muse|Muse)(?:\s+\d+)?$/i.test(bot.name.trim())) {
        renameBot(bot.id, `Muse · ${identity.displayName}`, { lock: false })
      }
      if (identity.avatarDataUrl) {
        setMuseSyncHint(desktopCopy("已导入 Muse 虚拟形象{0}", "Imported Muse avatar{0}", [(identity.displayName ? `（${identity.displayName}）` : '')]))
      } else if (identity.avatarIssue) {
        const hints = {
          denied: desktopCopy("Muse 拒绝读取形象，请检查 Gadget 身份读取权限", "Muse denied avatar access. Check Gadget identity permissions."),
          identity: desktopCopy("读取 Muse Gadget 身份失败", "Could not read the Muse Gadget identity."),
          download: desktopCopy("已找到 Muse 形象，但图片下载失败", "Found the Muse avatar but could not download it."),
          size: desktopCopy("Muse 形象超过 512 KiB，未能获取小图", "The Muse avatar exceeds 512 KiB and no smaller image was available."),
          format: desktopCopy("Muse 返回的图片为空或格式不支持", "The Muse image was empty or unsupported."),
          url: desktopCopy("无法识别 Muse 形象图片地址", "Unrecognized Muse avatar URL.")
        }
        setMuseSyncHint(hints[identity.avatarIssue])
      } else if (identity.displayName) {
        setMuseSyncHint(desktopCopy("已同步 Muse 角色名「{0}」，但 Muse 未返回可导入的形象图片", "Synced the Muse name “{0}”, but Muse did not return an importable avatar image.", [(identity.displayName)]))
      } else {
        setMuseSyncHint(desktopCopy("Muse 暂未返回可导入的形象图片", "Muse did not return an importable avatar image."))
      }
    } catch {
      if (selectionId.current === selection) setMuseSyncHint(desktopCopy("无法读取 Muse 虚拟形象，请确认账号在线后重试", "Couldn’t load the Muse avatar. Make sure the account is online and try again."))
    } finally {
      if (selectionId.current === selection) setSyncingMuse(false)
    }
  }

  const currentShape = resolveBotShape(bot.id, bot.avatarShape)
  const currentColor = resolveBotColor(bot.id, bot.avatarColor)
  const isDark = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'

  const selectShape = (shape: BotShape) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    setBotCharacter(bot.id, { shape, color: bot.avatarColor ?? currentColor })
    setPoke((n) => n + 1)
  }

  const selectColor = (color: BotColorId) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    setBotCharacter(bot.id, { shape: bot.avatarShape ?? currentShape, color })
    setPoke((n) => n + 1)
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen} title={t('Bot appearance')} className="max-w-[360px]">
      <div className="mb-3 flex rounded-lg bg-hover p-0.5 text-[12px]" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'bot'}
          onClick={() => {
            invalidateSelection()
            setTab('bot')
          }}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'bot' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          Bot
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'upload'}
          onClick={() => setTab('upload')}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'upload' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t('Photo')}
        </button>
      </div>

      {canSyncMuseIdentity && (
        <div className="mb-3 flex flex-col items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={syncingMuse}
            onClick={() => void handleImportMuseAvatar()}
            className="w-full justify-center"
          >
            <Sparkles className="size-3.5 text-accent-600" aria-hidden />
            {syncingMuse ? desktopCopy("正在同步 Muse 虚拟形象…", "Syncing Muse avatar…") : desktopCopy("一键导入 Muse 虚拟形象", "Import Muse avatar")}
          </Button>
          {museSyncHint && <p className="text-center text-[11.5px] text-ink-secondary">{museSyncHint}</p>}
        </div>
      )}

      {tab === 'bot' ? (
        <div className="flex flex-col items-center gap-3">
          {/* Live Interactive Character Stage */}
          <div
            onClick={() => setPoke((n) => n + 1)}
            title="Click to poke!"
            className="flex size-24 cursor-pointer items-center justify-center rounded-2xl bg-hover/60 transition-transform active:scale-95"
          >
            <GrokBotMark
              seed={bot.id}
              shape={currentShape}
              color={currentColor}
              sizePx={72}
              followPointer
              pokeSignal={poke}
            />
          </div>

          {/* 26 Shapes Grid (5 columns like Grok Bot) */}
          <div
            aria-label="Bot shapes"
            className="grid max-h-[210px] w-full grid-cols-5 gap-1.5 overflow-y-auto rounded-xl bg-hover/40 p-2"
          >
            {BOT_SHAPES.map((s) => {
              const selected = !bot.avatar && currentShape === s
              return (
                <button
                  key={s}
                  type="button"
                  title={s}
                  aria-pressed={selected}
                  onClick={() => selectShape(s)}
                  className={cn(
                    'press-icon flex size-12 items-center justify-center rounded-xl transition-all',
                    selected ? 'bg-surface ring-2 ring-ink shadow-soft' : 'hover:bg-surface/70'
                  )}
                >
                  <GrokBotMark seed={bot.id} shape={s} color={currentColor} sizePx={36} isPaused />
                </button>
              )
            })}
          </div>

          {/* 11 Colors Palette */}
          <div aria-label="Bot colors" className="flex flex-wrap items-center justify-center gap-1.5 py-1">
            {BOT_COLORS.map((c) => {
              const selected = !bot.avatar && currentColor === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  title={c.label}
                  aria-pressed={selected}
                  onClick={() => selectColor(c.id)}
                  className={cn(
                    'press-icon grid size-6 place-items-center rounded-full transition-transform',
                    selected && 'scale-110 ring-2 ring-ink ring-offset-2 ring-offset-surface'
                  )}
                >
                  <span className="size-4.5 rounded-full" style={{ backgroundColor: getBotColorHex(c.id, isDark) }} />
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 py-4">
          {bot.avatar ? (
            <MusePortrait id={bot.id} poster={bot.avatar} className="size-24 rounded-full object-cover ring-1 ring-line" />
          ) : (
            <div className="flex size-24 items-center justify-center rounded-full bg-hover">
              <GrokBotMark seed={bot.id} shape={currentShape} color={currentColor} sizePx={64} />
            </div>
          )}
          {bot.avatar && (bot.avatarMode === 'muse' || bot.avatarMode === 'still') && (
            <div className="flex items-center gap-2 text-xs">
              <span>{motion?.idle
                ? motion.working ? desktopCopy('待机和工作动画', 'Idle and working clips') : desktopCopy('待机动画', 'Idle clip')
                : motion?.working ? desktopCopy('仅工作时播放', 'Working clip only') : desktopCopy('暂无可用动画，显示静态头像', 'No clip available. Showing photo.')}</span>
              {(motion || bot.avatarMode === 'still') && (
                <Button variant="secondary" size="sm" onClick={() =>
                  setBotAvatar(bot.id, bot.avatar, bot.avatarMode === 'muse' ? 'still' : 'muse')
                }>
                  {bot.avatarMode === 'muse' ? desktopCopy('暂停动画', 'Pause animation') : desktopCopy('播放动画', 'Play animation')}
                </Button>
              )}
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void pickFile(file)
            }}
          />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={() => fileRef.current?.click()}>
              {bot.avatar ? t('Change photo') : t('Add a photo')}
            </Button>
            {bot.avatar && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  invalidateSelection()
                  setBotAvatar(bot.id, undefined)
                  setTab('bot')
                }}
              >
                {t('Use animated Bot')}
              </Button>
            )}
          </div>
        </div>
      )}
      {avatarError && <p className="mt-2 text-center text-[12px] text-status-error" role="alert">{avatarError}</p>}
    </Dialog>
  )
}
