import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { roomDisplayTitle } from './roomTitle'
import { useEffect, useMemo, useState } from 'react'
import { getPlatform } from '@adapters/platforms'
import { adapterRegistry } from '@adapters/registry'
import { ArrowRightLeft, ArrowUpRight, Pencil, RotateCcw, Trash2, UserMinus, X } from 'lucide-react'
import { Section } from '@/components/info/Section'
import { PaneHeader } from '@/components/layout/PaneHeader'
import {
  ArkExportDocSvg,
  ArkPromptSparkSvg,
  ArkRelayOrbSvg,
  ArkSlackWeaveSvg,
  ArkWorkspaceVaultSvg
} from '@/components/ui/ArkGlyphs'
import { AgentAvatar } from '@/avatars/AgentAvatar'
import { roomMemberAvatarState } from '@/avatars/avatarState'
import { Button } from '@/components/ui/Button'
import { StatusDot } from '@/components/ui/Status'
import { NumberStepper, SwitchPill } from '@/components/ui/Controls'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import { roomRecipient, type CollabRoom } from './model'
import {
  MAX_MAX_RELAY_HOPS,
  MAX_MAX_REVISITS_PER_MEMBER,
  MIN_MAX_RELAY_HOPS,
  MIN_MAX_REVISITS_PER_MEMBER,
  resolveRoomRelayCaps
} from './roomRelayCaps'
import {
  MAX_STALL_ESCALATE_AFTER,
  MAX_STALL_REMIND_AFTER,
  MIN_STALL_ESCALATE_AFTER,
  MIN_STALL_REMIND_AFTER,
  resolveRoomStallConfig,
  stallEscalationTarget
} from './roomStallReminder'
import { RoomAvatarCluster } from './RoomAvatarCluster'
import { collectOnlineBotIds, memberLiveStatusText } from './RoomGoalStrip'
import { RoomAvatarEditorDialog } from './RoomAvatarEditorDialog'
import { RoomMemorySection } from './RoomMemorySection'
import { exportRoomMarkdownFile } from './roomExport'
export { exportRoomMarkdownFile }
import {
  clearRoomTranscript,
  deleteRoom,
  moveMemberToRoom,
  removeMember,
  renameRoom,
  resetRoomAppearance,
  roomProjectTarget,
  roomSlackDestination,
  setRoomAvatar,
  setRoomCharacter,
  updateRoomConfig,
  useRooms
} from './roomStore'
import { encodeRoomMemberDrag, ROOM_MEMBER_DRAG_MIME } from './roomDnd'
import { SlackPanel } from './SlackPanel'
import { WorkspaceTools } from './WorkspaceTools'
import { ProjectAttachPanel } from '@/projects/ProjectAttachPanel'
import { projectAccessFor } from '@/projects/projectsClient'

type RoomTab = 'overview' | 'workspace' | 'slack'

export function RoomInspectorPanel({ room }: { room: CollabRoom }) {
  useDesktopLocale()
  const t = useT()
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectBot = useBotStore((s) => s.selectBot)
  const speaker = useRooms((s) => s.speakers[room.id])
  // Select the boolean directly: `liveReplies[room.id]` is replaced on every streamed token,
  // and subscribing to the object would re-render the whole inspector per token.
  const speakerHasLiveReply = useRooms((s) =>
    Boolean(s.speakers[room.id] && s.liveReplies[room.id]?.author === s.speakers[room.id])
  )
  const relayPause = useRooms((s) => s.roundLimitPauses[room.id])
  const audience = useRooms((s) => s.externalAudiences[room.id])
  const binding = useRooms((s) => s.slackDestinations[room.slackParent ?? room.id])
  const slackDestination = roomSlackDestination(room)
  const allRooms = useRooms((s) => s.rooms)
  const relayCaps = resolveRoomRelayCaps(room)
  const relayHops = room.relayChain?.hops ?? 0
  const stallConfig = resolveRoomStallConfig(room)
  const stallTurns = room.stallState?.turns ?? 0
  const stallPaused = relayPause?.reason === 'stall-escalated'
  const onStallRemindChange = (next: number) => {
    // Stepping below the minimum toggles between Off (0) and the minimum threshold (2).
    const stallRemindAfter =
      next <= 0 ? 0 : next < MIN_STALL_REMIND_AFTER ? (stallConfig.enabled ? 0 : MIN_STALL_REMIND_AFTER) : next
    updateRoomConfig(room.id, { stallRemindAfter })
  }
  const [tab, setTab] = useState<RoomTab>('overview')
  const [editing, setEditing] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [movingBotId, setMovingBotId] = useState<string | null>(null)
  const [targetRoomId, setTargetRoomId] = useState('')
  const [memberFeedback, setMemberFeedback] = useState<{
    kind: 'error' | 'success'
    text: string
  } | null>(null)

  useEffect(() => {
    setEditing(false)
    setConfirmDelete(false)
    setMovingBotId(null)
    setTargetRoomId('')
    setMemberFeedback(null)
  }, [room.id])

  const otherRooms = allRooms.filter((r) => r.id !== room.id && !r.coordinatorId)
  const hermesAccount = room.members.find((m) => m.platform === 'hermes')?.accountId
  const onlineBotIds = useMemo(() => collectOnlineBotIds(accounts, bots), [accounts, bots])
  const taskSnapshot = useMemo(
    () => deriveRoomTasks(room, { speaker, onlineBotIds }),
    [room, speaker, onlineBotIds]
  )
  const memberStatusByBot = useMemo(
    () => new Map(taskSnapshot.members.map((m) => [m.botId, m])),
    [taskSnapshot]
  )
  const roomPaused = Boolean(relayPause) && !speaker

  return (
    <>
      <PaneHeader className="pr-3">
        <IconButton
          label={desktopCopy("关闭", "Close")}
          shortcut={shortcutLabel('I')}
          className="no-drag ml-auto"
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className="min-h-0 flex-1 overflow-y-auto pb-5">
        {/* Quiet Room Hero */}
        <div className="flex items-center gap-3 px-4 pb-3">
          <button
            type="button"
            onClick={() => setAvatarEditorOpen(true)}
            aria-label={desktopCopy("群组外观", "Room appearance")}
            title={desktopCopy("群组外观", "Room appearance")}
            className="press-icon shrink-0 rounded-full"
          >
            <RoomAvatarCluster
              members={room.members}
              speakingName={speaker}
              size="md"
              ringClassName="ring-main"
              seed={room.id}
              avatar={room.avatar}
              avatarShape={room.avatarShape}
              avatarColor={room.avatarColor}
            />
          </button>
          <RoomAvatarEditorDialog
            open={avatarEditorOpen}
            onOpenChange={setAvatarEditorOpen}
            seed={room.id}
            value={{ avatar: room.avatar, avatarShape: room.avatarShape, avatarColor: room.avatarColor }}
            onChange={(next) => {
              if (!next.avatar && !next.avatarShape && !next.avatarColor) {
                resetRoomAppearance(room.id)
                return
              }
              if (next.avatar) setRoomAvatar(room.id, next.avatar)
              else {
                setRoomAvatar(room.id, undefined)
                setRoomCharacter(room.id, { shape: next.avatarShape, color: next.avatarColor })
              }
            }}
          />
          <div className="min-w-0 flex-1">
            {editing ? (
              <InlineEdit
                value={room.title}
                label={desktopCopy("群聊名称", "Group chat name")}
                className="h-7 text-[15px] font-semibold"
                onCommit={(next) => renameRoom(room.id, next)}
                onDone={() => setEditing(false)}
              />
            ) : (
              <p className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">
                {roomDisplayTitle(room)}
              </p>
            )}
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-secondary">
              <span
                aria-hidden
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  speaker ? 'animate-pulse bg-accent-600' : room.finalId ? 'bg-status-online' : 'bg-ink-muted/40'
                )}
              />
              <span className="shrink-0">
                {speaker
                  ? `@${speaker} ${desktopCopy("正在回复…", "Replying…")}`
                  : room.finalId
                    ? desktopCopy("已定稿", "Finalized")
                    : desktopCopy("协作群聊", "Group chat")}
              </span>
              <span className="truncate text-ink-muted">· {room.members.length}{desktopCopy(" 位成员", " Members")}</span>
            </p>
          </div>
          <IconButton label={desktopCopy("重命名", "Rename")} className="shrink-0" onClick={() => setEditing(true)}>
            <Pencil />
          </IconButton>
        </div>

        {/* Gliding Tabs */}
        <div className="px-4 pb-1">
          <SegmentedControl<RoomTab>
            value={tab}
            onValueChange={setTab}
            fullWidth
            size="sm"
            aria-label={desktopCopy("协作设置", "Collaboration Settings")}
            options={[
              { value: 'overview', label: desktopCopy("编排", "Coordination"), icon: <ArkRelayOrbSvg /> },
              { value: 'workspace', label: desktopCopy("工作区", "Workspace"), icon: <ArkWorkspaceVaultSvg /> },
              ...(room.coordinatorId ? [] : [{ value: 'slack' as const, label: 'Slack', icon: <ArkSlackWeaveSvg /> }])
            ]}
          />
        </div>

        <div key={`${room.id}:${tab}`} className="animate-veil-in">
          {tab === 'overview' && (
            <>
              <Section title={desktopCopy("调度", "Coordination")}>
                <div className="flex flex-col gap-2.5 text-[12px]">
                  {room.coordinatorId ? <p>{desktopCopy("管理员可向已添加的 Bot 分派任务，回复在此汇总。", "The coordinator can delegate to added bots. Their replies appear here.")}</p> : <SegmentedControl<CollabRoom['mode']>
                    value={room.mode}
                    onValueChange={(mode) => updateRoomConfig(room.id, { mode })}
                    fullWidth
                    size="xs"
                    options={[
                      { value: 'auto', label: desktopCopy("自主接力", "Automatic handoff"), icon: <ArkPromptSparkSvg /> },
                      { value: 'manual', label: desktopCopy("手动 @", "Manual @mentions") }
                    ]}
                  />}

                  <div className="flex items-center justify-between">
                    <span className="text-[12px] text-ink-secondary">{desktopCopy("单轮上限", "Per-turn limit")}</span>
                    <NumberStepper
                      value={room.limit}
                      onChange={(limit) => updateRoomConfig(room.id, { limit })}
                      min={1}
                      max={24}
                      suffix={desktopCopy("轮", " rounds")}
                      aria-label={desktopCopy("单轮上限", "Per-turn limit")}
                    />
                  </div>

                  {room.mode === 'auto' && (
                    <div
                      data-testid="room-relay-caps"
                      className="flex flex-col gap-2 rounded-lg border border-line bg-surface/60 p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] font-medium text-ink-secondary">
                          {t('Relay loop prevention')}
                        </span>
                        {(relayHops > 0 || relayPause) && (
                          <span
                            data-testid="room-inspector-relay-hops"
                            className="text-[10.5px] text-ink-muted tabular-nums"
                          >
                            {t('Relay {hops}/{max}', { hops: relayHops, max: relayCaps.maxRelayHops })}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] leading-[15px] text-ink-muted">
                        {t('Pause autonomous handoffs before bots get stuck in a loop.')}
                      </p>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-ink-secondary">{t('Max relay hops')}</span>
                        <NumberStepper
                          value={relayCaps.maxRelayHops}
                          onChange={(maxRelayHops) => updateRoomConfig(room.id, { maxRelayHops })}
                          min={MIN_MAX_RELAY_HOPS}
                          max={MAX_MAX_RELAY_HOPS}
                          aria-label={t('Max relay hops')}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-ink-secondary">{t('Max turns per member')}</span>
                        <NumberStepper
                          value={relayCaps.maxRevisitsPerMember}
                          onChange={(maxRevisitsPerMember) => updateRoomConfig(room.id, { maxRevisitsPerMember })}
                          min={MIN_MAX_REVISITS_PER_MEMBER}
                          max={MAX_MAX_REVISITS_PER_MEMBER}
                          aria-label={t('Max turns per member')}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-ink-secondary">{t('Allow relay return')}</span>
                        <SwitchPill
                          size="sm"
                          checked={relayCaps.allowRelayReturn}
                          onCheckedChange={(allowRelayReturn) => updateRoomConfig(room.id, { allowRelayReturn })}
                          aria-label={t('Allow relay return')}
                        />
                      </div>
                    </div>
                  )}

                  {room.mode === 'auto' && (
                    <div
                      data-testid="room-stall-settings"
                      className="flex flex-col gap-2 rounded-lg border border-line bg-surface/60 p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] font-medium text-ink-secondary">
                          {t('Stall reminder')}
                        </span>
                        {stallConfig.enabled && (stallTurns > 0 || stallPaused) && (() => {
                          const stallTarget = stallEscalationTarget(room.stallState, stallConfig)
                          return (
                            <span
                              data-testid="room-inspector-stall-turns"
                              className="text-[10.5px] text-ink-muted tabular-nums"
                            >
                              {t('Idle turns {count}/{max}', {
                                count: Math.min(stallTurns, stallTarget),
                                max: stallTarget
                              })}
                            </span>
                          )
                        })()}
                      </div>
                      <p className="text-[11px] leading-[15px] text-ink-muted">
                        {t('Nudge autonomous rooms that stop making progress, then pause for your review.')}
                      </p>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-ink-secondary">{t('Remind after idle turns')}</span>
                        <NumberStepper
                          value={stallConfig.remindAfter}
                          onChange={onStallRemindChange}
                          min={0}
                          max={MAX_STALL_REMIND_AFTER}
                          suffix={stallConfig.enabled ? undefined : t('Off')}
                          aria-label={t('Remind after idle turns')}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-ink-secondary">{t('Pause after extra idle turns')}</span>
                        <NumberStepper
                          value={stallConfig.escalateAfter}
                          onChange={(stallEscalateAfter) => updateRoomConfig(room.id, { stallEscalateAfter })}
                          min={MIN_STALL_ESCALATE_AFTER}
                          max={MAX_STALL_ESCALATE_AFTER}
                          disabled={!stallConfig.enabled}
                          aria-label={t('Pause after extra idle turns')}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </Section>

              <Section title={desktopCopy("成员", "Members")} count={room.members.length} flush>
                {memberFeedback && (
                  <p
                    role={memberFeedback.kind === 'error' ? 'alert' : 'status'}
                    className={cn(
                      'mx-4 mb-2 rounded-lg px-2.5 py-1.5 text-[11.5px]',
                      memberFeedback.kind === 'error'
                        ? 'bg-status-error/10 text-status-error'
                        : 'bg-status-online/10 text-status-online-ink'
                    )}
                  >
                    {memberFeedback.text}
                  </p>
                )}
                <ul className="flex flex-col gap-0.5 px-2">
                  {room.members.map((m) => {
                    const bot = bots.find((b) => b.id === m.botId)
                    const acc = accounts[m.accountId]
                    const adapterStatus = adapterRegistry.get(m.platform)?.getStatus(m.accountId)
                    const status =
                      acc?.status && acc.status !== 'offline'
                        ? acc.status
                        : adapterStatus && adapterStatus !== 'offline'
                          ? adapterStatus
                          : (acc?.status ?? 'offline')
                    const isSpeaking = speaker === m.name
                    const platform = getPlatform(m.platform)
                    const memberTaskStatus = memberStatusByBot.get(m.botId)
                    const liveStatusText = memberTaskStatus ? memberLiveStatusText(memberTaskStatus) : undefined
                    const isMoving = movingBotId === m.botId
                    const isQueuedNext =
                      memberTaskStatus?.state === 'waiting' ||
                      Boolean(relayPause?.pending.some((pending) => pending.botId === m.botId))
                    const avatarState = roomMemberAvatarState({
                      isSpeaker: isSpeaking,
                      hasLiveReply: speakerHasLiveReply,
                      isQueuedNext,
                      roomPaused
                    })
                    const cannotRemove = Boolean(room.coordinatorId) || room.members.length <= 1
                    const eligibleTargets = otherRooms.filter(
                      (r) =>
                        r.members.length < 6 &&
                        !r.members.some(
                          (tm) =>
                            tm.botId === m.botId ||
                            tm.name.toLowerCase() === m.name.toLowerCase()
                        )
                    )
                    return (
                      <li
                        key={m.botId}
                        draggable={!cannotRemove && !isMoving}
                        title={cannotRemove ? undefined : desktopCopy("拖到 Bot 列表可移出，拖到其他群聊可转移", "Drag to the bot list to remove this member, or to another group chat to move them.")}
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = 'move'
                          e.dataTransfer.setData(ROOM_MEMBER_DRAG_MIME, encodeRoomMemberDrag(room.id, m.botId))
                          e.dataTransfer.setData('text/plain', m.name)
                        }}
                        className={cn(
                          'group flex cursor-grab flex-col gap-2 rounded-xl px-2 py-1.5 transition-colors active:cursor-grabbing',
                          isSpeaking ? 'bg-accent-50/70' : 'hover:bg-hover'
                        )}
                      >
                        <div className="flex items-center gap-2.5">
                          <span
                            className="relative inline-flex shrink-0"
                            data-member-avatar-state={avatarState}
                          >
                            <AgentAvatar
                              botId={m.botId}
                              name={m.name}
                              avatar={bot?.avatar}
                              platformId={m.platform}
                              state={avatarState}
                              animate={avatarState !== 'idle' && avatarState !== 'sleep'}
                              size={24}
                              ringClassName="ring-main"
                            />
                            {status !== 'online' && (
                              <StatusDot
                                status={status}
                                className={cn(
                                  'absolute -top-0.5 -left-0.5 size-2 ring-[1.5px] ring-main',
                                  status === 'busy' && 'animate-pulse'
                                )}
                              />
                            )}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-[13px] font-medium text-ink">{m.name}</p>
                              {memberTaskStatus?.role === 'coordinator' && (
                                <span className="shrink-0 rounded-full bg-accent-50 px-1.5 py-0.5 text-[10px] font-medium text-accent-600">
                                  {desktopCopy("管理员", "Coordinator")}
                                </span>
                              )}
                            </div>
                            <p className="truncate text-[11px] text-ink-muted">
                              {platform.name}
                              {acc?.handle && acc.handle !== m.name ? ` · ${acc.handle}` : ''}
                            </p>
                            {liveStatusText && (
                              <p
                                title={memberTaskStatus?.detail}
                                className={cn(
                                  'truncate text-[11px]',
                                  memberTaskStatus?.state === 'working'
                                    ? 'shimmer-text font-medium'
                                    : memberTaskStatus?.state === 'failed'
                                      ? 'text-status-error'
                                      : memberTaskStatus?.state === 'done'
                                        ? 'text-status-online-ink'
                                        : 'text-ink-secondary'
                                )}
                              >
                                {liveStatusText}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                            {bot && (
                              <button
                                type="button"
                                title={desktopCopy("打开 {0}", "Open {0}", [(m.name)])}
                                aria-label={desktopCopy("打开 {0}", "Open {0}", [(m.name)])}
                                onClick={() => selectBot(bot.id)}
                                className="press-icon grid size-6 place-items-center rounded-full text-ink-muted hover:bg-active hover:text-ink"
                              >
                                <ArrowUpRight className="size-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              title={
                                cannotRemove
                                  ? desktopCopy("群聊至少保留一位成员", "A group chat must keep at least one member.")
                                  : desktopCopy("将 {0} 移动到其他群组", "Move {0} to another group", [(m.name)])
                              }
                              aria-label={desktopCopy("移动 {0}", "Move {0}", [(m.name)])}
                              disabled={cannotRemove}
                              onClick={() => {
                                setMemberFeedback(null)
                                if (isMoving) {
                                  setMovingBotId(null)
                                  setTargetRoomId('')
                                  return
                                }
                                setMovingBotId(m.botId)
                                setTargetRoomId(eligibleTargets[0]?.id ?? '')
                              }}
                              className={cn(
                                'press-icon grid size-6 place-items-center rounded-full hover:bg-active hover:text-ink',
                                isMoving ? 'bg-active text-ink' : 'text-ink-muted',
                                cannotRemove && 'opacity-50'
                              )}
                            >
                              <ArrowRightLeft className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title={room.coordinatorId ? desktopCopy("管理员调度自动同步 Bot 列表", "Bots are synced automatically in coordinator-managed chats.") : cannotRemove ? desktopCopy("群聊至少保留一位成员", "A group chat must keep at least one member.") : desktopCopy("移出 {0}", "Remove {0}", [(m.name)])}
                              aria-label={desktopCopy("移出 {0}", "Remove {0}", [(m.name)])}
                              disabled={cannotRemove}
                              onClick={() => {
                                const res = removeMember(room.id, m.botId)
                                if (!res.ok) {
                                  setMemberFeedback({
                                    kind: 'error',
                                    text: res.error ?? desktopCopy("无法移出成员", "Couldn’t remove the member.")
                                  })
                                } else {
                                  if (isMoving) {
                                    setMovingBotId(null)
                                    setTargetRoomId('')
                                  }
                                  setMemberFeedback({
                                    kind: 'success',
                                    text: desktopCopy("已将 {0} 移出当前群聊", "Removed {0} from the current group chat.", [(m.name)])
                                  })
                                }
                              }}
                              className={cn(
                                'press-icon grid size-6 place-items-center rounded-full text-ink-muted hover:bg-status-error/15 hover:text-status-error',
                                cannotRemove && 'opacity-50'
                              )}
                            >
                              <UserMinus className="size-3.5" />
                            </button>
                          </div>
                        </div>

                        {isMoving && (
                          <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface p-2 text-[11.5px]">
                            {otherRooms.length === 0 ? (
                              <span className="text-ink-muted">{desktopCopy("暂无其他群聊可转移", "No other group chats are available.")}</span>
                            ) : (
                              <>
                                <select
                                  aria-label={desktopCopy("选择 {0} 的目标群聊", "Choose the destination group chat for {0}", [(m.name)])}
                                  value={targetRoomId}
                                  onChange={(e) => setTargetRoomId(e.target.value)}
                                  className="h-7 w-full rounded-md border border-line bg-main px-2 text-[11.5px] text-ink outline-none focus:border-ink/30"
                                >
                                  {otherRooms.map((r) => {
                                    const full = r.members.length >= 6
                                    const dup = r.members.some(
                                      (tm) =>
                                        tm.botId === m.botId ||
                                        tm.name.toLowerCase() === m.name.toLowerCase()
                                    )
                                    const reason = full ? desktopCopy("已满 6 人", "Full (6 members)") : dup ? desktopCopy("已存在", "Exists") : ''
                                    return (
                                      <option key={r.id} value={r.id} disabled={Boolean(reason)}>
                                        {r.title}
                                        {reason ? `（${reason}）` : ''}
                                      </option>
                                    )
                                  })}
                                </select>
                                <div className="flex items-center justify-end gap-1.5">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => {
                                      setMovingBotId(null)
                                      setTargetRoomId('')
                                    }}
                                    className="h-6 px-2 text-[11px]"
                                  >{desktopCopy("取消", "Cancel")}</Button>
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={!targetRoomId}
                                    onClick={() => {
                                      const target = otherRooms.find((r) => r.id === targetRoomId)
                                      const res = moveMemberToRoom(room.id, m.botId, targetRoomId)
                                      if (!res.ok) {
                                        setMemberFeedback({
                                          kind: 'error',
                                          text: res.error ?? desktopCopy("转移成员失败", "Couldn’t move the member.")
                                        })
                                      } else {
                                        setMovingBotId(null)
                                        setTargetRoomId('')
                                        setMemberFeedback({
                                          kind: 'success',
                                          text: `已将 ${m.name} 转移到「${target?.title ?? desktopCopy("目标群聊", "Destination group chat")}」`
                                        })
                                      }
                                    }}
                                    className="h-6 px-2.5 text-[11px]"
                                  >{desktopCopy("确认转移", "Confirm move")}</Button>
                                </div>
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </Section>

              <RoomMemorySection room={room} />

              <Section title={desktopCopy("操作", "Actions")}>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={room.messages.length === 0}
                    onClick={() => exportRoomMarkdownFile(room)}
                  >
                    <ArkExportDocSvg className="size-3.5" aria-hidden />
                    {t('Export')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={room.messages.length === 0}
                    onClick={() => clearRoomTranscript(room.id)}
                    title={desktopCopy("清空对话", "Clear conversation")}
                  >
                    <RotateCcw className="size-3.5" />{desktopCopy("清空", "Clear")}</Button>
                  {confirmDelete ? (
                    <Button
                      size="sm"
                      variant="danger-confirm"
                      onClick={() => {
                        setConfirmDelete(false)
                        deleteRoom(room.id)
                      }}
                      onBlur={() => setConfirmDelete(false)}
                    >
                      <Trash2 className="size-3.5" />
                      {desktopCopy("确认", "Confirm")}
                    </Button>
                  ) : (
                    <IconButton
                      tone="danger"
                      label={t('Delete')}
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 />
                    </IconButton>
                  )}
                </div>
              </Section>
            </>
          )}

          {tab === 'workspace' && (
            <ProjectAttachPanel
              className="mb-4"
              target={roomProjectTarget(room, binding)}
              access={[...new Set(room.members.map((m) => projectAccessFor(m.platform, 'room')))]}
              onAttach={(reference) =>
                window.dispatchEvent(
                  new CustomEvent('botark:room-append-draft', {
                    detail: { roomId: room.id, reference }
                  })
                )
              }
            />
          )}
          {tab === 'workspace' && (
            <WorkspaceTools
              scope={room.id}
              recipient={roomRecipient(room, slackDestination ? `Slack ${slackDestination.channel}` : audience)}
              hermesAccount={hermesAccount}
              variant="inspector"
              external={Boolean(room.slackChannel || slackDestination || audience)}
              append={(reference) =>
                window.dispatchEvent(
                  new CustomEvent('botark:room-append-draft', {
                    detail: { roomId: room.id, reference }
                  })
                )
              }
            />
          )}

          {tab === 'slack' && !room.coordinatorId &&
            (room.slackParent ? (
              <Section title={desktopCopy("Slack 线程", "Slack Thread")}>
                <p className="font-mono text-[11.5px] text-ink-secondary">
                  {room.slackChannel} · {room.slackThread}
                </p>
              </Section>
            ) : (
              <SlackPanel id={room.id} variant="inspector" />
            ))}
        </div>
      </div>
    </>
  )
}
