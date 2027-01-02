import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import {
  MAX_ATTACHMENT_FILE_BYTES,
  MAX_ROOM_REFERENCES,
  prepareTextAttachments,
  type AttachmentSkipReason
} from './roomAttachments'
import { roomDisplayTitle } from './roomTitle'
import { usePromptSlashMenu } from '@/components/chat/PromptSlashMenu'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { getPlatform } from '@adapters/platforms'
import {
  ArrowUp,
  ArrowUpLeft,
  Bell,
  BellRing,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  Square,
  X
} from 'lucide-react'
import { TranscriptSearchBar, TranscriptSearchButton } from '@/components/chat/TranscriptSearchBar'
import { RoomOutboxPanel } from '@/components/outbox/OutboxPanel'
import { revealTranscriptRow } from '@/lib/transcriptFocus'
import { resizeComposerTextarea } from '@/lib/composerAutosize'
import { focusRoomMessage, ROOM_FOCUS_EVENT, takeRoomMessageFocus } from './roomFocus'
import { JumpToLatest } from '@/components/chat/JumpToLatest'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { StreamingReplyText } from '@/components/chat/StreamingReplyText'
import { MessageTime } from '@/components/chat/MessageTime'
import { useTranscriptFollow } from '@/components/chat/useTranscriptFollow'
import { MediaPreview } from '@/components/chat/MediaPreview'
import { NativeDocumentDialog, type NativeDocumentTarget } from '@/components/chat/NativeDocumentDialog'
import { PaneHeader } from '@/components/layout/PaneHeader'
import {
  ArkComposeNewSvg,
  ArkConsensusSealSvg,
  ArkDrawerToggleSvg,
  ArkExportDocSvg,
  ArkHandoffCurveSvg,
  ArkMcpNodeSvg,
  ArkMentionLoopSvg,
  ArkPromptSparkSvg,
  ArkRelayOrbSvg,
  ArkSlackWeaveSvg
} from '@/components/ui/ArkGlyphs'
import { AgentAvatar } from '@/avatars/AgentAvatar'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { NumberStepper } from '@/components/ui/Controls'
import { TextInput } from '@/components/ui/Field'
import { GrokBotMark } from '@/components/ui/GrokBotMark'
import { IconButton } from '@/components/ui/IconButton'
import { MENU_SURFACE } from '@/components/ui/Menu'
import { TranscriptExportMenu } from '@/components/chat/TranscriptExportMenu'
import { buildRoomTranscript } from '@/lib/conversationExport'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import { useLocale, useT } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { selectIsWatched, useWatchStore } from '@/store/watchStore'
import { toggleRoomWatch } from '@/services/turnWatch'
import {
  isHumanRoomMessage,
  mentionStartPattern,
  normalizeMentionName,
  roomRecipient,
  splitMentionSegments,
  stripFinalPrefix,
  supportsCollabRooms,
  visibleRoomMessages,
  type CollabRoom,
  type RoomMember,
  type RoomMessage,
  type RoomReference
} from './model'
import { RoomAvatarCluster } from './RoomAvatarCluster'
import { BranchSourceBadge, RoomBranchBanner, SendConclusionDialog } from './RoomBranchControls'
import { canBranchRoom } from './roomBranch'
import { RoomGoalStrip } from './RoomGoalStrip'
import { exportRoomMarkdownFile, NEW_ROOM_ID } from './roomExport'
import { resolveRoomRelayCaps, type RoomRelayPauseReason } from './roomRelayCaps'
import {
  addRoom,
  branchRoom,
  continueRoom,
  markRoomReadIfViewing,
  retryRoomBrief,
  roomSlackDestination,
  stopRoom,
  submitBrief,
  togglePinRoom,
  useRooms
} from './roomStore'
import { WorkspaceTools } from './WorkspaceTools'

export { NEW_ROOM_ID } from './roomExport'

const ROOM_SCENARIOS = [
  {
    id: 'review',
    label: '方案评审',
    prompt: '请相互审阅方案，指出潜在边界问题与分歧，并推选一位成员综合输出最终定稿。'
  },
  {
    id: 'research',
    label: '联合调研',
    prompt: '请自主分工调研关键维度，交叉核实各自结论与依据，最后整合成结构化调研报告。'
  },
  {
    id: 'code-audit',
    label: '代码审查',
    prompt: '请先给出清晰技术方案，再由同伴从安全、边界条件和可维护性挑刺修订，最后输出定稿。'
  },
  {
    id: 'coauthor',
    label: '共同起草',
    prompt: '请协商分工、相互评审修订各自的草稿，达成一致后由执笔者输出最终交付版本。'
  }
] as const

const ROOM_SCENARIOS_JA: Record<string, { label: string; prompt: string }> = {
  review: {
    label: '案の相互レビュー',
    prompt: '案を相互にレビューし、境界の潜在的な問題点と意見の相違を指摘し、メンバー1人を選んで最終版を統合出力してください。'
  },
  research: {
    label: '共同リサーチ',
    prompt: '重要な観点を自主的に分担して調査し、各自の結論と根拠を相互検証したうえで、構造化された調査レポートにまとめてください。'
  },
  'code-audit': {
    label: 'コードレビュー',
    prompt: 'まず明確な技術案を出し、仲間がセキュリティ・境界条件・保守性の観点で突っ込み修正し、最終版を出力してください。'
  },
  coauthor: {
    label: '共同執筆',
    prompt: '分担を相談し、互いの下書きをレビュー修正し、合意後に執筆担当が最終納品版を出力してください。'
  }
}

/* -------------------------------------------------------------------------- */
/* Create Room Studio (Minimalist Grok Sand Stage)                            */
/* -------------------------------------------------------------------------- */

function CreateRoom() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)

  const isReadyStatus = (status?: string) =>
    status === 'online' || status === 'attention' || status === 'busy'
  const onlineBots = useMemo(
    () => bots.filter((b) => supportsCollabRooms(b.platformId) && isReadyStatus(accounts[b.activeAccountId]?.status)),
    [bots, accounts]
  )
  const [ids, setIds] = useState<string[]>(() => onlineBots.slice(0, 3).map((b) => b.id))
  const [title, setTitle] = useState('')
  const [mode, setMode] = useState<CollabRoom['mode']>('auto')
  const [limit, setLimit] = useState(8)
  const [error, setError] = useState('')
  const [pokeMap, setPokeMap] = useState<Record<string, number>>({})

  const selectedBots = useMemo(
    () =>
      ids
        .map((id) => bots.find((b) => b.id === id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [ids, bots]
  )
  const hasDuplicateNames = useMemo(
    () =>
      new Set(selectedBots.map((b) => b.name.trim().toLowerCase())).size !== selectedBots.length,
    [selectedBots]
  )

  const toggleBot = (botId: string) => {
    setError('')
    setPokeMap((prev) => ({ ...prev, [botId]: (prev[botId] ?? 0) + 1 }))
    setIds((prev) => {
      if (prev.includes(botId)) return prev.filter((id) => id !== botId)
      if (prev.length >= 6) return prev
      return [...prev, botId]
    })
  }

  const placeholderTitle =
    selectedBots.length >= 2
      ? desktopCopy("群聊名称（默认：{0}）", "Group chat name (default: {0})", [(selectedBots.map((b) => b.name).join(' · '))])
      : desktopCopy("群聊名称（选填）", "Group chat name (optional)")

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PaneHeader>
        <span />
      </PaneHeader>

      <div className="flex min-h-0 flex-1 overflow-y-auto px-6 pb-8">
        <form
          className="m-auto flex w-full max-w-[560px] animate-veil-in flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault()
            try {
              const created = addRoom(title, ids, mode, limit)
              selectBot(created.id)
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            }
          }}
        >
          {/* Living 3D Character Chorus */}
          <div className="flex flex-col items-center gap-3 pt-1 text-center">
            <div className="flex min-h-[52px] items-center justify-center gap-2">
              {selectedBots.length > 0 ? (
                selectedBots.map((b) => (
                  <span
                    key={b.id}
                    className="inline-flex animate-mark-pop rounded-2xl bg-surface p-1.5 shadow-float ring-1 ring-line"
                  >
                    <GrokBotMark
                      seed={b.id}
                      shape={b.avatarShape}
                      color={b.avatarColor}
                      followPointer
                      sizePx={38}
                    />
                  </span>
                ))
              ) : (
                <span className="grid size-12 place-items-center rounded-2xl bg-hover text-ink-muted">
                  <ArkRelayOrbSvg className="size-6" />
                </span>
              )}
            </div>
            <h1 className="text-[18px] leading-6 font-semibold tracking-tight text-ink">{desktopCopy("新建协作群聊", "New collaboration chat")}</h1>
          </div>

          {/* Clean Single Input */}
          <TextInput
            aria-label={desktopCopy("群聊名称", "Group chat name")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={placeholderTitle}
            className="h-10 rounded-xl px-3.5"
          />

          {/* Sculpted 2-Column Bot Cards */}
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-0.5 text-[12px] text-ink-muted">
              <span>{desktopCopy("选择 2–6 位成员", "Choose 2–6 members")}</span>
              <span className="tabular-nums">{ids.length} / 6</span>
            </div>

            {bots.length === 0 ? (
              <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-line-strong py-8 text-center">
                <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
                  <Plus />{desktopCopy(" 添加 Bot", " Add Bot")}</Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {bots.map((b) => {
                  const acc = accounts[b.activeAccountId]
                  const roomEligible = supportsCollabRooms(b.platformId)
                  const isOnline = roomEligible && isReadyStatus(acc?.status)
                  const orderIndex = ids.indexOf(b.id)
                  const checked = orderIndex >= 0
                  const maxReached = !roomEligible || (!checked && ids.length >= 6)
                  const platform = getPlatform(b.platformId)
                  const connectAndSelect = async () => {
                    if (!roomEligible || !b.activeAccountId || acc?.pending) return
                    await connectAccount(b.activeAccountId)
                    const nextStatus = useBotStore.getState().accounts[b.activeAccountId]?.status
                    if (isReadyStatus(nextStatus)) {
                      setIds((prev) =>
                        prev.includes(b.id) || prev.length >= 6 ? prev : [...prev, b.id]
                      )
                    }
                  }

                  return (
                    <div
                      key={b.id}
                      role={isOnline ? 'checkbox' : undefined}
                      aria-checked={isOnline ? checked : undefined}
                      tabIndex={isOnline && !maxReached ? 0 : -1}
                      onClick={() => {
                        if (isOnline && !maxReached) {
                          toggleBot(b.id)
                        } else if (!isOnline && !maxReached) {
                          void connectAndSelect()
                        }
                      }}
                      onKeyDown={(e) => {
                        if ((e.key === ' ' || e.key === 'Enter') && isOnline && !maxReached) {
                          e.preventDefault()
                          toggleBot(b.id)
                        }
                      }}
                      className={cn(
                        'press flex items-center gap-2.5 rounded-2xl border px-3 py-2.5 text-left transition-all outline-none select-none',
                        checked
                          ? 'border-ink/25 bg-active/70 shadow-hairline'
                          : isOnline && !maxReached
                            ? 'cursor-pointer border-line bg-surface hover:border-line-strong hover:bg-hover/45'
                            : !maxReached
                              ? 'cursor-pointer border-line/60 bg-sunken/35 opacity-75 hover:opacity-95'
                              : 'border-line/60 bg-sunken/35 opacity-55'
                      )}
                    >
                      <BotAvatar
                        emoji={b.emoji}
                        seed={b.id}
                        avatar={b.avatar}
                        avatarShape={b.avatarShape}
                        avatarColor={b.avatarColor}
                        platformId={b.platformId}
                        status={acc?.status ?? 'offline'}
                        pokeSignal={pokeMap[b.id] ?? 0}
                        size="sm"
                      />
                      <div className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium tracking-tight text-ink">
                          {b.name}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-muted">
                          <PlatformGlyph platform={platform} size="sm" className="size-3" />
                          <span className="truncate">
                            {platform.name}
                            {acc?.handle && acc.handle !== b.name ? ` · ${acc.handle}` : ''}
                            {!roomEligible ? ` · ${desktopCopy('暂不支持群聊', '1-1 only')}` : ''}
                          </span>
                        </span>
                      </div>

                      {isOnline ? (
                        checked ? (
                          <span className="grid size-5 shrink-0 place-items-center rounded-full bg-ink text-[10.5px] font-semibold text-canvas tabular-nums animate-mark-pop">
                            {orderIndex + 1}
                          </span>
                        ) : (
                          <span className="size-4.5 shrink-0 rounded-full border border-line-strong" />
                        )
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={Boolean(acc?.pending)}
                          onClick={(e) => {
                            e.stopPropagation()
                            void connectAndSelect()
                          }}
                          className="h-6.5 px-2.5 text-[11px]"
                        >
                          {acc?.pending ? desktopCopy("连接中…", "Connecting…") : desktopCopy("连接", "Connect")}
                        </Button>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
            {hasDuplicateNames && (
              <p className="px-0.5 text-[11.5px] text-ink-muted">{desktopCopy("同名成员将在创建时自动编号或按账号区分", "Members with the same name are distinguished by number or account.")}</p>
            )}
          </div>

          {/* Single-Line Mode & Turn Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3.5 py-2.5">
            <SegmentedControl<CollabRoom['mode']>
              value={mode}
              onValueChange={setMode}
              size="sm"
              aria-label={desktopCopy("发言模式", "Reply mode")}
              options={[
                { value: 'auto', label: desktopCopy("自主接力", "Automatic handoff"), icon: <ArkPromptSparkSvg /> },
                { value: 'manual', label: desktopCopy("手动 @", "Manual @mentions") }
              ]}
            />
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-ink-muted">{desktopCopy("上限", "Upper limit")}</span>
              <NumberStepper
                value={limit}
                onChange={setLimit}
                min={1}
                max={24}
                suffix={desktopCopy("轮", " rounds")}
                aria-label={desktopCopy("轮数上限", "Maximum number of rounds")}
              />
            </div>
          </div>

          {error && (
            <p role="alert" className="text-center text-[12.5px] text-status-error">
              {desktopNotice(error)}
            </p>
          )}

          <div className="flex justify-center pt-1">
            <Button
              type="submit"
              variant="primary"
              size="lg"
              disabled={ids.length < 2}
              className="min-w-44"
            >{desktopCopy("创建群聊", "Create group chat")}</Button>
          </div>
        </form>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Quiet Grok-Style Timeline Messages                                         */
/* -------------------------------------------------------------------------- */

function HighlightMentions({
  text,
  members,
  invert = false
}: {
  text: string
  members: ReadonlyArray<RoomMember>
  invert?: boolean
}) {
  const segments = splitMentionSegments(text, members)
  return (
    <>
      {segments.map((seg, i) =>
        seg.member ? (
          <span
            key={i}
            className={cn(
              'inline-flex items-center rounded-md px-1.5 py-0.2 text-[12.5px] font-semibold',
              invert ? 'bg-canvas/18 text-main' : 'bg-hover text-ink'
            )}
          >
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        )
      )}
    </>
  )
}

/** Typed on this desktop. A Slack participant is human too, but not this reader. */
function isOwnRoomMessage(message: RoomMessage | undefined): boolean {
  return Boolean(message && !message.notice && isHumanRoomMessage(message) && !message.author.startsWith('Slack '))
}

function ToolExecutionCard({ message }: { message: RoomMessage }) {
  const [expanded, setExpanded] = useState(false)
  const lines = message.text.split('\n')
  const summary = lines[0]?.trim().slice(0, 72) || 'workspace'

  return (
    <div className="mx-auto w-full max-w-[780px] pl-11 animate-veil-in">
      <div className="inline-flex max-w-full flex-col overflow-hidden rounded-xl border border-line bg-sunken/45">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 px-3 py-1.5 text-left text-[12px] text-ink-secondary hover:bg-hover/60"
        >
          <ArkMcpNodeSvg className="size-3.5 text-accent-600" />
          <span className="truncate font-mono text-[11.5px]">{summary}</span>
          <ChevronDown
            className={cn(
              'ml-1 size-3.5 shrink-0 text-ink-muted transition-transform duration-150',
              expanded && 'rotate-180'
            )}
          />
        </button>
        {expanded && (
          <pre className="max-h-56 overflow-auto border-t border-line bg-surface/60 px-3.5 py-2.5 font-mono text-[11.5px] leading-[17px] whitespace-pre-wrap text-ink-secondary">
            {message.text}
          </pre>
        )}
      </div>
    </div>
  )
}

function ReferenceList({ references, onRemove }: {
  references: RoomReference[]
  onRemove?: (index: number) => void
}) {
  useDesktopLocale()
  return (
    <ul aria-label={desktopCopy("随附资料", "Attachments")} className="grid gap-1">
      {references.map((ref, index) => (
        <li key={index} className="flex items-start gap-2 rounded-md bg-sunken px-2 py-1 text-xs text-ink-secondary">
          <details className="min-w-0 flex-1">
            <summary className="cursor-pointer break-words">{ref.label}</summary>
            <pre className="my-1 max-h-48 overflow-auto whitespace-pre-wrap break-words">{ref.text}</pre>
          </details>
          {onRemove && (
            <button type="button" aria-label={desktopCopy("移除 {0}", "Remove {0}", [(ref.label)])} onClick={() => onRemove(index)}>
              <X className="size-4" />
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

export const RoomMessageRow = memo(function RoomMessageRow({
  members,
  message,
  finalDeliverable,
  isLive = false,
  onMentionReply,
  onExport,
  onBranch,
  onSendToParent
}: {
  members: RoomMember[]
  message: RoomMessage
  finalDeliverable: boolean
  isLive?: boolean
  onMentionReply: (memberName: string) => void
  onExport: (messageId: string) => void
  onBranch?: (messageId: string) => void
  onSendToParent?: (messageId: string) => void
}) {
  useDesktopLocale()
  const t = useT()
  const member = members.find((m) => message.authorBotId ? m.botId === message.authorBotId : m.name === message.author)
  const authorBotId = message.authorBotId ?? member?.botId
  const bot = useBotStore((s) => authorBotId ? s.bots.find((b) => b.id === authorBotId) : undefined)
  const [copied, setCopied] = useState(false)
  const [document, setDocument] = useState<NativeDocumentTarget | null>(null)

  if (message.notice) {
    return <p className="mx-auto text-xs text-ink-muted">{desktopNotice(message.text)}</p>
  }
  if (message.stallReminder) {
    return (
      <p
        role="status"
        data-testid="room-stall-reminder"
        className="mx-auto max-w-[640px] rounded-full border-[0.5px] border-line bg-surface px-3 py-1 text-center text-[11.5px] leading-[16px] text-ink-secondary"
      >
        {desktopNotice(message.text)}
      </p>
    )
  }
  if (!message.authorBotId && message.author === 'Tool') {
    return <ToolExecutionCard message={message} />
  }

  if (isHumanRoomMessage(message)) {
    const fromSlack = message.author.startsWith('Slack ')
    return (
      <div className="group mx-auto flex w-full max-w-[780px] flex-col items-end gap-1 animate-veil-in">
        {fromSlack && (
          <span className="inline-flex items-center gap-1 px-1 text-[11px] text-ink-muted">
            <ArkSlackWeaveSvg className="size-3" /> {message.author.replace(/^Slack\s+/, '')}
          </span>
        )}
        {message.scheduleId && (
          <span className="inline-flex items-center gap-1 px-1 text-[11px] text-ink-muted" title={message.scheduleId}>
            <CalendarClock className="size-3" aria-hidden /> {t('Scheduled')}
          </span>
        )}
        {message.branchSource && <BranchSourceBadge source={message.branchSource} />}
        <div className="max-w-[76%] rounded-[20px] bg-bubble-user px-4 py-2.5 text-[14px] leading-[22px] whitespace-pre-wrap break-words text-main">
          <HighlightMentions text={message.text} members={members} invert />
        </div>
        {message.references && message.references.length > 0 && (
          <div className="max-w-[76%]">
            <ReferenceList references={message.references} />
          </div>
        )}
        <div className="flex items-center gap-2">
          {onBranch && !isLive && (
            <button
              type="button"
              data-testid="room-branch-from-here"
              onClick={() => onBranch(message.id)}
              className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-muted opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100"
            >
              <GitBranch className="size-3" aria-hidden />
              {t('Branch from here')}
            </button>
          )}
          <MessageTime at={message.createdAt} />
        </div>
      </div>
    )
  }

  const cleanText = finalDeliverable ? stripFinalPrefix(message.text) : message.text
  const source = message.mediaSource
  const onFileLinkClick = source ? (path: string, title: string) => setDocument({
    accountId: source.accountId,
    platformId: source.platform,
    agentId: source.agentId,
    sessionId: source.sessionId,
    path,
    title
  }) : undefined
  const preview = <NativeDocumentDialog target={document} onClose={() => setDocument(null)} />
  const media = source && message.media?.length ? (
    <div className="mt-2">
      <MediaPreview
        parts={message.media}
        accountId={source.accountId}
        scope={source}
        onOpenDoc={(target) => setDocument({ ...target, platformId: source.platform })}
      />
    </div>
  ) : null
  const handoffs = message.handoffBotIds?.flatMap((id) => {
    const target = members.find((m) => m.botId === id)
    return target ? [target.name] : []
  })

  const copyBody = () => {
    void navigator.clipboard.writeText(cleanText)
    setCopied(true)
    setTimeout(() => setCopied(false), 1400)
  }

  if (finalDeliverable) {
    return (
      <article className="mx-auto w-full max-w-[780px] animate-step-in">
        <div className="overflow-hidden rounded-2xl border border-status-online/30 bg-status-online/[0.035] shadow-soft">
          <div className="flex items-center justify-between gap-2 border-b border-status-online/15 px-4 py-2">
            <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
              <ArkConsensusSealSvg className="size-4 text-status-online" />
              <span className="font-semibold text-status-online-ink">{desktopCopy("共识定稿", "Final answer")}</span>
              <span className="truncate text-ink-muted">· {message.author}</span>
              <MessageTime at={message.createdAt} />
            </div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={copyBody}
                title={desktopCopy("复制定稿", "Copy final answer")}
                className="press-icon grid size-7 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
              >
                {copied ? (
                  <Check className="size-3.5 text-status-online" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => onExport(message.id)}
                title={desktopCopy("导出 Markdown", "Export Markdown")}
                className="press-icon grid size-7 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ArkExportDocSvg className="size-3.5" />
              </button>
              {onSendToParent && !isLive && Boolean(cleanText.trim()) && (
                <button
                  type="button"
                  data-testid="room-send-to-parent"
                  onClick={() => onSendToParent(message.id)}
                  title={t('Send conclusion to parent room')}
                  aria-label={t('Send conclusion to parent room')}
                  className="press-icon grid size-7 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <ArrowUpLeft className="size-3.5" />
                </button>
              )}
              {onBranch && !isLive && (
                <button
                  type="button"
                  data-testid="room-branch-from-here"
                  onClick={() => onBranch(message.id)}
                  title={t('Branch from here')}
                  aria-label={t('Branch from here')}
                  className="press-icon grid size-7 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <GitBranch className="size-3.5" />
                </button>
              )}
            </div>
          </div>
          <div className="px-5 py-4 text-[14px] leading-[23px] text-ink">
            {cleanText && (isLive
              ? <StreamingReplyText text={cleanText} streaming onFileLinkClick={onFileLinkClick} />
              : <MarkdownText text={cleanText} onFileLinkClick={onFileLinkClick} />)}
            {media}
            {preview}
          </div>
        </div>
      </article>
    )
  }

  return (
    <article className="group mx-auto flex w-full max-w-[780px] items-start gap-3 animate-veil-in">
      <div className="pt-0.5">
        <AgentAvatar
          botId={member?.botId ?? bot?.id ?? message.author}
          name={message.author}
          avatar={bot?.avatar}
          platformId={member?.platform}
          state={isLive ? 'speak' : 'idle'}
          focal={isLive}
          focalPriority="room-stage"
          animate={isLive}
          size={28}
          ringClassName="ring-main"
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2 text-[12.5px]">
          <span className="font-semibold tracking-tight text-ink">{message.author}</span>
          <MessageTime at={message.createdAt} />
          {Boolean(handoffs?.length) && (
            <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-muted">
              <ArkHandoffCurveSvg className="size-3 text-accent-600" />
              {handoffs?.join(' · ')}
            </span>
          )}
        </div>

        {cleanText && (
          <div className="rounded-2xl bg-bubble px-4 py-3 text-[14px] leading-[22px] text-ink">
            {isLive
              ? <StreamingReplyText text={cleanText} streaming onFileLinkClick={onFileLinkClick} />
              : <MarkdownText text={cleanText} onFileLinkClick={onFileLinkClick} />}
          </div>
        )}
        {media}
        {preview}

        <div className="mt-1 flex items-center gap-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {cleanText && (
            <IconButton
              label={copied ? t('Copied') : t('Copy')}
              onClick={copyBody}
              className="-my-1.5"
            >
              {copied ? <Check className="text-status-online" /> : <Copy />}
            </IconButton>
          )}
          <button
            type="button"
            onClick={() => onMentionReply(member?.name ?? message.author)}
            className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-muted hover:bg-hover hover:text-ink"
          >
            <ArkMentionLoopSvg className="size-3" />{desktopCopy("追问", "Follow up")}</button>
          {onBranch && !isLive && (
            <button
              type="button"
              data-testid="room-branch-from-here"
              onClick={() => onBranch(message.id)}
              className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-muted hover:bg-hover hover:text-ink"
            >
              <GitBranch className="size-3" aria-hidden />
              {t('Branch from here')}
            </button>
          )}
          {onSendToParent && !isLive && Boolean(cleanText.trim()) && (
            <button
              type="button"
              data-testid="room-send-to-parent"
              onClick={() => onSendToParent(message.id)}
              className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-ink-muted hover:bg-hover hover:text-ink"
            >
              <ArrowUpLeft className="size-3" aria-hidden />
              {t('Send to parent')}
            </button>
          )}
        </div>
      </div>
    </article>
  )
})

const RoomTranscript = memo(function RoomTranscript({
  members, messages, finalId, liveMessageId, onMentionReply, onExport, onBranch, onSendToParent
}: {
  members: RoomMember[]
  messages: RoomMessage[]
  finalId?: string
  liveMessageId?: string
  onMentionReply: (name: string) => void
  onExport: (messageId: string) => void
  onBranch?: (messageId: string) => void
  onSendToParent?: (messageId: string) => void
}) {
  return messages.map((message) => (
    <div key={message.id} data-room-message-id={message.id} tabIndex={-1}
      className="flex flex-col rounded-lg focus-visible:outline-2 focus-visible:outline-accent-600">
      <RoomMessageRow
        members={members}
        message={message}
        finalDeliverable={message.final === true || message.id === finalId}
        isLive={message.id === liveMessageId}
        onMentionReply={onMentionReply}
        onExport={onExport}
        onBranch={onBranch}
        onSendToParent={onSendToParent}
      />
    </div>
  ))
})

/* -------------------------------------------------------------------------- */
/* Active Collaboration Room View                                             */
/* -------------------------------------------------------------------------- */

const MAX_COMPOSER_HEIGHT = 200
const trailingMention = new RegExp(`${mentionStartPattern}([^@＠\\r\\n]*)$`, 'u')

export function RoomRoundLimitBanner({ roomId, rounds }: { roomId: string; rounds: number }) {
  const t = useT()
  return (
    <button
      type="button"
      data-testid="room-continue-rounds"
      onClick={() => void continueRoom(roomId)}
      title={t('Resume from where the room paused without changing the brief')}
      className="press rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-100"
    >
      {t('Continue for {count} more rounds', { count: rounds })}
    </button>
  )
}

export function RoomRelayPauseBanner({
  roomId,
  reason,
  maxRelayHops
}: {
  roomId: string
  reason: RoomRelayPauseReason
  maxRelayHops: number
}) {
  const t = useT()
  const label =
    reason === 'max-relay-hops'
      ? t('Continue for {count} more relays', { count: maxRelayHops })
      : reason === 'max-revisits'
        ? t('Continue with a fresh chain')
        : t('Allow hand-back and continue')
  return (
    <button
      type="button"
      data-testid="room-continue-relay"
      onClick={() => void continueRoom(roomId)}
      title={t('Resume from where the room paused without changing the brief')}
      className="press rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-100"
    >
      {label}
    </button>
  )
}

export function RoomStallPauseBanner({ roomId }: { roomId: string }) {
  const t = useT()
  return (
    <button
      type="button"
      data-testid="room-continue-stall"
      onClick={() => void continueRoom(roomId)}
      title={t('Resume from where the room paused without changing the brief')}
      className="press rounded-full border border-accent-600/30 bg-accent-50 px-2.5 py-0.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-100"
    >
      {t('Continue anyway')}
    </button>
  )
}

export function RoomView({ id }: { id: string }) {
  useDesktopLocale()
  const t = useT()
  const locale = useLocale()
  const room = useRooms((s) => s.rooms.find((r) => r.id === id))
  const speaker = useRooms((s) => s.speakers[id])
  const liveReply = useRooms((s) => s.liveReplies[id])
  const progress = useRooms((s) => s.turnProgress[id])
  const error = useRooms((s) => s.errors[id])
  const roundLimitPause = useRooms((s) => s.roundLimitPauses[id])
  const audience = useRooms((s) => s.externalAudiences[id])
  const slackBound = useRooms((s) => Boolean(s.slackDestinations[id]))
  const branchParentExists = useRooms((s) =>
    Boolean(room?.branchOrigin && s.rooms.some((r) => r.id === room.branchOrigin!.parentRoomId))
  )
  const visibleMessages = useMemo(() => visibleRoomMessages(room?.messages ?? []), [room?.messages])

  const bots = useBotStore((s) => s.bots)
  const roomWatched = useWatchStore(selectIsWatched(`room:${id}`))
  const infoOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const selectBot = useBotStore((s) => s.selectBot)

  const [conclusionOpen, setConclusionOpen] = useState(false)
  const [conclusionMessageId, setConclusionMessageId] = useState<string | undefined>(undefined)
  const [sentToParent, setSentToParent] = useState<{ parentRoomId: string; title: string } | null>(null)
  const [text, setText] = useState('')
  const [references, setReferences] = useState<RoomReference[]>([])
  const [readingFiles, setReadingFiles] = useState(false)
  const [attachFeedback, setAttachFeedback] = useState<string[]>([])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const attachmentSkipMessage = (reason: AttachmentSkipReason): string => {
    switch (reason) {
      case 'too-large': return t('File exceeds {limit} MB', { limit: MAX_ATTACHMENT_FILE_BYTES / 1_000_000 })
      case 'empty': return t('Empty file')
      case 'binary': return t('File is not a text file')
      case 'read-failed': return t('Could not read file')
      case 'too-many': return t('Too many files')
    }
  }
  const onPickFiles = async (files: FileList | null): Promise<void> => {
    if (!files || readingFiles) return
    setReadingFiles(true)
    try {
      const { added, skipped } = await prepareTextAttachments(Array.from(files), references.length)
      if (added.length) {
        setReferences((prev) => [...prev, ...added].slice(0, MAX_ROOM_REFERENCES))
        requestAnimationFrame(() => {
          resize()
          textareaRef.current?.focus()
        })
      }
      // Nothing is dropped silently: every skipped file is surfaced by name.
      setAttachFeedback(skipped.map((s) => `${s.name}: ${attachmentSkipMessage(s.reason)}`))
    } finally {
      setReadingFiles(false)
    }
  }
  const [multiline, setMultiline] = useState(false)
  const [mentionCursor, setMentionCursor] = useState(0)
  const follow = useTranscriptFollow<HTMLDivElement>({
    // The streaming reply is left out: it counts once, when it is finished.
    items: visibleMessages.map((message) => ({
      id: message.id,
      counts: !message.notice && !message.stallReminder && !isOwnRoomMessage(message)
    })),
    lastIsMine: isOwnRoomMessage(visibleMessages.at(-1)),
    tail: liveReply ?? speaker
  })
  const { ref: transcriptRef, following: followLatest } = follow
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const resize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    setMultiline(resizeComposerTextarea(el, MAX_COMPOSER_HEIGHT))
  }, [])

  useLayoutEffect(() => {
    resize()
  }, [id, text, resize])

  useEffect(() => {
    setConclusionOpen(false)
    setConclusionMessageId(undefined)
    setSentToParent(null)
  }, [id])

  useLayoutEffect(() => {
    followLatest.current = true
    const receiveFocus = () => {
      const messageId = takeRoomMessageFocus(id)
      if (!messageId) return
      const row = transcriptRef.current?.querySelector<HTMLElement>(`[data-room-message-id="${CSS.escape(messageId)}"]`)
      if (row) {
        followLatest.current = false
        revealTranscriptRow(row)
      }
    }
    receiveFocus()
    window.addEventListener(ROOM_FOCUS_EVENT, receiveFocus)
    return () => window.removeEventListener(ROOM_FOCUS_EVENT, receiveFocus)
  }, [id])

  useEffect(() => {
    const markVisible = () => markRoomReadIfViewing(id)
    markVisible()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', markVisible)
    if (typeof window !== 'undefined') window.addEventListener('focus', markVisible)
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', markVisible)
      if (typeof window !== 'undefined') window.removeEventListener('focus', markVisible)
    }
  }, [id, room?.messages.length])

  useEffect(() => {
    const onAppend = (event: Event) => {
      const detail = (event as CustomEvent<{ roomId: string; reference: RoomReference }>).detail
      if (!detail || detail.roomId !== id) return
      setReferences((prev) => [...prev, detail.reference])
      requestAnimationFrame(() => {
        resize()
        textareaRef.current?.focus()
      })
    }
    window.addEventListener('botark:room-append-draft', onAppend)
    return () => window.removeEventListener('botark:room-append-draft', onAppend)
  }, [id, resize])

  const insertMention = useCallback((memberName: string) => {
    setText((previous) => {
      const start = trailingMention.exec(previous)?.index
      return start !== undefined
        ? `${previous.slice(0, start)}@${memberName} `
        : `${previous}${previous && !/\s$/.test(previous) ? ' ' : ''}@${memberName} `
    })
    setMentionCursor(0)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
  }, [])

  const exportMessage = useCallback((messageId: string) => {
    const current = useRooms.getState().rooms.find((r) => r.id === id)
    if (current) void exportRoomMarkdownFile(current, messageId)
  }, [id])

  const branchable = Boolean(
    room &&
    canBranchRoom(room, {
      slackDestinations: slackBound ? { [id]: true } : undefined,
      externalAudiences: audience ? { [id]: audience } : undefined
    })
  )
  const handleBranch = useCallback(async (messageId: string) => {
    const created = await branchRoom(id, messageId)
    if (created) selectBot(created.id)
  }, [id, selectBot])

  const handleOpenConclusion = useCallback((messageId?: string) => {
    setConclusionMessageId(messageId)
    setConclusionOpen(true)
  }, [])

  const mentionMatch = trailingMention.exec(text)
  const rawQuery = mentionMatch?.[1] ?? ''
  const query = normalizeMentionName(rawQuery)
  const closeAfterExact =
    Boolean(mentionMatch) &&
    /\s$/.test(rawQuery) &&
    room?.members.some((m) => normalizeMentionName(m.name) === query) &&
    !room.members.some((m) => {
      const name = normalizeMentionName(m.name)
      return name.startsWith(`${query} `) || name.startsWith(`${query}·`)
    })
  const mentionCandidates =
    room && mentionMatch && !closeAfterExact
      ? room.members.filter((m) =>
          normalizeMentionName(m.name).includes(query)
        )
      : []

  const recipient = room?.members.find((m) => m.botId === room.coordinatorId)?.name ?? room?.title ?? ''
  const prompts = usePromptSlashMenu(textareaRef, text, setText, resize, recipient, mentionCandidates.length > 0, id)
  if (!room) return <CreateRoom />

  // Sending is gated while attachment files are still being read, so a brief
  // can never go out without a file that then resurrects into the next draft.
  const canSend = !readingFiles && Boolean(text.trim() || references.length)
  const submit = () => {
    if (!canSend) return
    void submitBrief(id, text, { references })
    setText('')
    setReferences([])
    setAttachFeedback([])
    setMentionCursor(0)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (prompts.handleKey(e)) return
    if (mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMentionCursor((c) => (c + 1) % mentionCandidates.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMentionCursor((c) => (c - 1 + mentionCandidates.length) % mentionCandidates.length)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
        e.preventDefault()
        const picked = mentionCandidates[mentionCursor] ?? mentionCandidates[0]
        if (picked) insertMention(picked.name)
        return
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
    }
  }

  const speakingMember = speaker ? room.members.find((m) => m.name === speaker) : undefined
  const speakerReplyVisible = Boolean(speaker && liveReply && liveReply.author === speaker)
  const speakingBot = speakingMember
    ? bots.find((b) => b.id === speakingMember.botId)
    : undefined
  const hermesAccount = room.members.find((m) => m.platform === 'hermes')?.accountId
  const slackDestination = roomSlackDestination(room)
  const slackLabel = (slackDestination?.channel ?? room.slackChannel ?? audience?.replace(/^Slack\s+/, ''))?.trim()
  const roomStatusLine = speaker
    ? `@${speaker} ${desktopCopy("正在回复…", "Replying…")}`
    : room.finalId
      ? desktopCopy("已定稿", "Finalized")
      : desktopCopy("{0} 位成员", "{0} Members", [room.members.length])
  const relayCaps = resolveRoomRelayCaps(room)
  const relayHops = room.relayChain?.hops ?? 0
  const showIdleRelayHops = !speaker && room.mode === 'auto' && relayHops > 0

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Quiet Grok Bot 3-Zone Header */}
      <PaneHeader className="gap-3 pr-3">
        <div className="no-drag flex min-w-0 flex-1 items-center gap-2">
          {speaker && !speakerReplyVisible ? (
            <span
              role="status"
              data-testid="room-relay-status"
              className="hidden min-w-0 truncate text-[12px] shimmer-text sm:inline"
            >
              {progress ? `${progress.turn}/${progress.limit} · ` : ''}
              {room.mode === 'auto' && progress?.relayHop !== undefined && progress.relayHopLimit !== undefined
                ? `${t('Relay {hops}/{max}', { hops: progress.relayHop, max: progress.relayHopLimit })} · `
                : ''}
              @{speaker}{desktopCopy(" 思考中…", " Thinking…")}</span>
          ) : (
            <>
              {showIdleRelayHops && (
                <span
                  data-testid="room-relay-hops"
                  className="hidden shrink-0 items-center rounded-full bg-hover px-2.5 py-1 text-[11.5px] text-ink-secondary tabular-nums sm:inline-flex"
                >
                  {t('Relay {hops}/{max}', { hops: relayHops, max: relayCaps.maxRelayHops })}
                </span>
              )}
              {slackLabel ? (
                <span
                  title={desktopCopy("已映射 Slack {0}", "Linked Slack: {0}", [(slackLabel)])}
                  className="hidden max-w-36 items-center gap-1 truncate rounded-full bg-hover px-2.5 py-1 text-[11.5px] text-ink-secondary lg:inline-flex"
                >
                  <ArkSlackWeaveSvg className="size-3 text-accent-600" />
                  <span className="truncate">{slackLabel}</span>
                </span>
              ) : null}
            </>
          )}
        </div>

        {/* Center Grok Floating Capsule */}
        <button
          type="button"
          data-capsule
          data-room-header-capsule
          onClick={toggleInfoPanel}
          aria-expanded={infoOpen}
          aria-label={`${roomDisplayTitle(room)} · ${roomStatusLine}`}
          title={`${roomDisplayTitle(room)} · ${room.members.map((m) => m.name).join(' · ')}`}
          className={cn(
            'no-drag group press flex h-10 max-w-[min(420px,50%)] min-w-0 items-center gap-2 rounded-full pr-3.5 pl-2',
            'border-[0.5px] border-line-strong bg-main shadow-float hover:bg-surface'
          )}
        >
          <RoomAvatarCluster
            members={room.members}
            speakingName={speaker}
            size="xs"
            ringClassName="ring-main"
            seed={room.id}
            avatar={room.avatar}
            avatarShape={room.avatarShape}
            avatarColor={room.avatarColor}
          />
          <span className="flex min-w-0 flex-col items-start">
            <h1 className="max-w-full min-w-0 truncate text-[14px] leading-[18px] font-medium text-ink">
              {roomDisplayTitle(room)}
            </h1>
            <span
              className={cn(
                '-mt-0.5 max-w-full truncate text-[10.5px] leading-[13px]',
                speaker ? 'shimmer-text font-medium text-ink-secondary' : 'text-ink-muted'
              )}
              data-capsule-status
            >
              {roomStatusLine}
            </span>
          </span>
          <ChevronRight
            aria-hidden
            className={cn(
              '-ml-2 size-4 w-0 shrink-0 -translate-x-1.5 text-ink-muted opacity-0 blur-[3px]',
              'transition-[width,margin,opacity,filter,translate] duration-[290ms] ease-spring-tap',
              'group-hover:ml-0 group-hover:w-4 group-hover:translate-x-0 group-hover:opacity-100 group-hover:blur-none',
              'group-focus-visible:ml-0 group-focus-visible:w-4 group-focus-visible:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:blur-none'
            )}
          />
        </button>

        {/* Quiet Icon-Only Right Actions */}
        <div className="no-drag flex min-w-0 flex-1 items-center justify-end gap-1">
          <IconButton
            label={roomWatched ? t('Watching this turn') : t('Notify when finished')}
            active={roomWatched}
            disabled={!speaker && !roomWatched}
            onClick={() => toggleRoomWatch(room)}
          >
            {roomWatched ? <BellRing aria-hidden /> : <Bell aria-hidden />}
          </IconButton>
          <IconButton label={desktopCopy("新建群聊", "New group chat")} onClick={() => selectBot(NEW_ROOM_ID)}>
            <ArkComposeNewSvg />
          </IconButton>
          <TranscriptSearchButton />
          {room.messages.length > 0 && (
            <TranscriptExportMenu
              getDocument={() => {
                const current = useRooms.getState().rooms.find((item) => item.id === room.id) ?? room
                return buildRoomTranscript(current, locale)
              }}
            />
          )}
          <IconButton
            label={t(room.pinned ? 'Unpin from sidebar' : 'Pin to sidebar')}
            active={room.pinned === true}
            onClick={() => togglePinRoom(room.id)}
          >
            {room.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
          </IconButton>
          <IconButton
            label={infoOpen ? desktopCopy("收起详情", "Collapse Details") : desktopCopy("打开详情", "Open Details")}
            shortcut={shortcutLabel('I')}
            active={infoOpen}
            onClick={toggleInfoPanel}
          >
            <ArkDrawerToggleSvg active={infoOpen} />
          </IconButton>
        </div>
      </PaneHeader>

      {room.branchOrigin && (
        <RoomBranchBanner
          room={room}
          sentTo={sentToParent}
          onOpenSendConclusion={() => handleOpenConclusion()}
        />
      )}
      <TranscriptSearchBar conversationId={id} messages={visibleMessages} focusMessage={focusRoomMessage} />
      <RoomGoalStrip room={room} />
      {error && (
        <div className="mx-auto mt-2 flex max-w-[780px] flex-wrap items-center gap-2 px-4">
          <p role="alert" className="text-[12.5px] text-status-error">
            {desktopNotice(error)}
          </p>
          {!speaker && roundLimitPause ? (
            roundLimitPause.reason === 'stall-escalated' ? (
              <RoomStallPauseBanner roomId={id} />
            ) : roundLimitPause.reason && roundLimitPause.reason !== 'round-limit' ? (
              <RoomRelayPauseBanner
                roomId={id}
                reason={roundLimitPause.reason}
                maxRelayHops={relayCaps.maxRelayHops}
              />
            ) : (
              <RoomRoundLimitBanner roomId={id} rounds={room.limit} />
            )
          ) : !speaker && room.brief.trim() ? (
            <button
              type="button"
              onClick={() => void retryRoomBrief(id)}
              className="press rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              {desktopCopy("重试本轮", "Retry round")}
            </button>
          ) : null}
          {!room.coordinatorId && room.mode === 'manual' &&
            room.members.map((m) => (
              <button
                key={m.botId}
                type="button"
                onClick={() => insertMention(m.name)}
                className="press rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                @{m.name}
              </button>
            ))}
        </div>
      )}

      {/* Main Timeline or Quiet Empty Stage */}
      {visibleMessages.length === 0 && !speaker ? (
        <div className="flex min-h-0 flex-1 animate-veil-in flex-col items-center justify-center gap-5 px-8 pb-6 text-center">
          <div className="flex flex-col items-center gap-3">
            <RoomAvatarCluster
              members={room.members}
              size="lg"
              ringClassName="ring-main"
              seed={room.id}
              avatar={room.avatar}
              avatarShape={room.avatarShape}
              avatarColor={room.avatarColor}
            />
            <h2 className="text-[17px] leading-6 font-medium tracking-tight text-ink">
              {roomDisplayTitle(room)}
            </h2>
          </div>

          <div className="flex max-w-xl flex-wrap justify-center gap-2">
            {ROOM_SCENARIOS.map((sc) => {
              const localized = locale === 'ja' ? ROOM_SCENARIOS_JA[sc.id] : undefined
              const label = localized?.label ?? sc.label
              const prompt = localized?.prompt ?? sc.prompt
              return (
                <Button
                  key={sc.id}
                  size="sm"
                  onClick={() => {
                    const lead = room.members[0]?.name
                    setText(lead ? `@${lead} ${prompt}` : prompt)
                    requestAnimationFrame(() => {
                      textareaRef.current?.focus()
                    })
                  }}
                  className="h-8 text-[13px] font-normal"
                >
                  {label}
                </Button>
              )
            })}
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={transcriptRef} onScroll={follow.onScroll} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="flex flex-col gap-5">
            <RoomTranscript
              members={room.members}
              messages={liveReply ? [...visibleMessages, liveReply] : visibleMessages}
              finalId={room.finalId}
              liveMessageId={liveReply?.id}
              onMentionReply={insertMention}
              onExport={exportMessage}
              onBranch={branchable ? handleBranch : undefined}
              onSendToParent={room.branchOrigin && branchParentExists ? handleOpenConclusion : undefined}
            />

            {speaker && !speakerReplyVisible && (
              <div className="mx-auto flex w-full max-w-[780px] items-center gap-3 animate-veil-in">
                <AgentAvatar
                  botId={speakingMember?.botId ?? speakingBot?.id ?? speaker}
                  name={speaker}
                  avatar={speakingBot?.avatar}
                  platformId={speakingMember?.platform}
                  state="think"
                  focal
                  focalPriority="room-stage"
                  size={28}
                  ringClassName="ring-main"
                />
                <div className="inline-flex items-center gap-2.5 rounded-2xl bg-bubble px-4 py-2.5">
                  <span className="text-[13px] shimmer-text">@{speaker}{desktopCopy(" 正在回复…", " Replying…")}</span>
                  <button
                    type="button"
                    onClick={() => stopRoom(id)}
                    className="press rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary shadow-hairline hover:text-ink"
                  >{desktopCopy("停止", "Stop")}</button>
                </div>
              </div>
            )}
          </div>
        </div>
        {follow.away && <JumpToLatest unseen={follow.unseen} onClick={follow.jumpToLatest} />}
        </div>
      )}

      <RoomOutboxPanel roomId={id} />

      {/* Clean Grok Pill Composer */}
      <div className="shrink-0 px-6 pt-2 pb-5">
        <div className="relative mx-auto max-w-[820px] px-2">
          {prompts.menu}
          {mentionCandidates.length > 0 && (
            <div
              role="listbox"
              aria-label={desktopCopy("提及成员", "Mention members")}
              className={cn(
                'absolute bottom-full left-2 z-30 mb-2 flex w-64 flex-col gap-0.5 p-1.5',
                MENU_SURFACE,
                'animate-pop-lift'
              )}
            >
              {mentionCandidates.map((m, idx) => {
                const bot = bots.find((b) => b.id === m.botId)
                const active = idx === mentionCursor
                return (
                  <button
                    key={m.botId}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => setMentionCursor(idx)}
                    onClick={() => insertMention(m.name)}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors',
                      active ? 'bg-hover text-ink' : 'text-ink-secondary hover:bg-hover'
                    )}
                  >
                    <AgentAvatar
                      botId={m.botId}
                      name={m.name}
                      avatar={bot?.avatar}
                      platformId={m.platform}
                      size={20}
                      animate={false}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">
                      {m.name}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          <div
            className={cn(
              'border border-line-strong bg-surface p-[7px] shadow-card transition-[border-color,box-shadow,border-radius] duration-200',
              multiline ? 'rounded-[18px]' : 'rounded-[22px]',
              'focus-within:border-ink/20'
            )}
          >
            {references.length > 0 && (
              <ReferenceList references={references} onRemove={(index) =>
                setReferences((prev) => prev.filter((_, i) => i !== index))
              } />
            )}
            {attachFeedback.length > 0 && (
              <ul role="alert" className="grid gap-0.5 px-1 pt-1 text-[12px] text-status-error">
                {attachFeedback.map((line, index) => (
                  <li key={index} className="break-words">{line}</li>
                ))}
              </ul>
            )}
            <div className="flex items-end gap-0.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".txt,.md,.markdown,.json,.csv,.tsv,.log,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.yml,.yaml,.toml,text/plain"
                className="hidden"
                onChange={(e) => { void onPickFiles(e.target.files); e.target.value = '' }}
              />
              <IconButton
                label={t('Attach text files')}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="size-4" />
              </IconButton>

              <IconButton
                label={desktopCopy("提及成员 (@)", "Mention members (@)")}
                onClick={() => {
                  setText((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}@`)
                  requestAnimationFrame(() => textareaRef.current?.focus())
                }}
              >
                <ArkMentionLoopSvg />
              </IconButton>

              {prompts.button}
              <WorkspaceTools
                scope={id}
                recipient={roomRecipient(room, slackDestination ? `Slack ${slackDestination.channel}` : audience)}
                hermesAccount={hermesAccount}
                variant="popover"
                external={Boolean(room.slackChannel || slackDestination || audience)}
                append={(reference) => {
                  setReferences((prev) => [...prev, reference])
                  requestAnimationFrame(() => {
                    resize()
                    textareaRef.current?.focus()
                  })
                }}
              />

              <textarea
                {...prompts.textareaProps}
                ref={textareaRef}
                value={text}
                rows={1}
                onChange={(e) => {
                  prompts.sync(e.currentTarget)
                  setText(e.target.value)
                  setMentionCursor(0)
                }}
                onKeyDown={onKeyDown}
                placeholder={
                  !room.coordinatorId && room.mode === 'manual'
                    ? desktopCopy("当前为手动 @ 模式，输入 @ 成员名点名回复…", "Manual mode: @mention a member to get a reply…")
                    : desktopCopy("发消息，或输入 @ 点名接力…", "Send a message or @mention a member…")
                }
                aria-label={desktopCopy("发消息到 {0}", "Message {0}", [(roomDisplayTitle(room))])}
                className="block max-h-[200px] min-h-8 flex-1 resize-none bg-transparent px-1.5 py-[5px] text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-muted"
              />

              {speaker && !canSend ? (
                <button
                  type="button"
                  onClick={() => stopRoom(id)}
                  aria-label={desktopCopy("停止", "Stop")}
                  title={desktopCopy("停止", "Stop")}
                  className="press-icon grid size-8 shrink-0 place-items-center rounded-full bg-ink text-canvas hover:bg-ink/85"
                >
                  <Square className="size-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!canSend}
                  aria-label={desktopCopy("发送", "Send")}
                  title={desktopCopy("发送（Enter）", "Send (Enter)")}
                  className={cn(
                    'press-icon grid size-8 shrink-0 place-items-center rounded-full transition-colors',
                    canSend
                      ? 'bg-accent-600 text-white hover:bg-accent-700'
                      : 'bg-hover text-ink-faint'
                  )}
                >
                  <ArrowUp className="size-4" strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {room.branchOrigin && (
        <SendConclusionDialog
          branch={room}
          open={conclusionOpen}
          initialMessageId={conclusionMessageId}
          onOpenChange={setConclusionOpen}
          onSent={(parentRoomId, title) => setSentToParent({ parentRoomId, title })}
        />
      )}
    </div>
  )
}
