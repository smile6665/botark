import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesApprovalView } from '@shared/ipc'
import {
  applyMobileSnapshotPatch,
  diffMobileSnapshots,
  MOBILE_ALL_PLATFORM_IDS,
  mobilePlatformsForCapabilities,
  stripDecisionsFromMobileSnapshot,
  stripOrcaFromMobileSnapshot,
  stripRoomMemoryFromMobileSnapshot,
  stripUnsupportedPlatformsFromMobileSnapshot,
  type MobilePlatformId,
  type MobileSyncedAccount,
  type MobileSyncedRoom,
  type MobileSyncedRoomMessage,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch
} from '@shared/mobileSync'
import type { CollabRoom } from '@/rooms/model'
import { advanceRoomMemory } from '@/rooms/roomMemory'
import { clearRoomTranscript, updateRoomMemoryNotes, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import {
  createMobileSnapshotBuilder,
  isDesktopOnlyMobilePlatform,
  mapRoomReferencesForMobile,
  resolveMediaForMobile
} from './mobileSnapshotBuilder'

const MOBILE_PLATFORMS = new Set<string>(MOBILE_ALL_PLATFORM_IDS)
const IMAGE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

/** Unoptimized reference mapping preserved from the original full-rebuild snapshot builder. */
function buildReferenceSnapshot(approvals: Record<string, HermesApprovalView[]>): MobileWorkspaceSnapshot {
  const s = useBotStore.getState()
  const accounts: Record<string, MobileSyncedAccount> = {}
  for (const [id, acc] of Object.entries(s.accounts)) {
    if (isDesktopOnlyMobilePlatform(acc.platformId)) continue
    accounts[id] = {
      id: acc.id,
      platformId: acc.platformId,
      displayName: acc.displayName,
      handle: acc.handle,
      status: acc.status,
      statusDetail: acc.statusDetail
    }
  }
  const desktopOnlyBots = new Set(s.bots.filter((b) => isDesktopOnlyMobilePlatform(b.platformId)).map((b) => b.id))
  const bots = s.bots.filter((b) => !isDesktopOnlyMobilePlatform(b.platformId)).map((b) => {
    const botMsgs = s.messages[b.id] ?? []
    const lastMsgAt = botMsgs.length ? botMsgs[botMsgs.length - 1]!.createdAt : b.createdAt
    return {
      id: b.id,
      platformId: b.platformId as MobilePlatformId,
      name: b.name,
      avatar: b.avatar,
      avatarShape: b.avatarShape,
      avatarColor: b.avatarColor,
      emoji: b.emoji,
      groupId: b.groupId,
      pinned: b.pinned,
      activeAccountId: b.activeAccountId,
      activeSessionId: b.activeSessionId,
      lastActivityAt: lastMsgAt
    }
  })
  const messages: MobileWorkspaceSnapshot['messages'] = {}
  for (const [botId, list] of Object.entries(s.messages)) {
    if (desktopOnlyBots.has(botId)) continue
    messages[botId] = list.slice(-60).map((m) => ({
      id: m.id,
      botId: m.botId,
      accountId: m.accountId,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
      delivery: m.delivery,
      error: m.error,
      tools: m.tools,
      media: resolveMediaForMobile(m.accountId, m.media, m.attachments)
    }))
  }

  const roomState = useRooms.getState()
  const roomsById = new Map(roomState.rooms.map((r) => [r.id, r]))
  const onlineBotIds = new Set(
    s.bots
      .filter((bot) => {
        const status = s.accounts[bot.activeAccountId]?.status
        return status === 'online' || status === 'attention' || status === 'busy'
      })
      .map((bot) => bot.id)
  )
  const mapRoomMsg = (message: CollabRoom['messages'][number]): MobileSyncedRoomMessage => {
    const media = message.media?.length
      ? resolveMediaForMobile(message.mediaSource?.accountId ?? '', message.media, undefined)
      : undefined
    const references = mapRoomReferencesForMobile(message.references)
    return {
      id: message.id,
      author: message.author,
      ...(message.authorBotId ? { authorBotId: message.authorBotId } : {}),
      text: message.text,
      ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
      ...(message.notice ? { notice: true } : {}),
      ...(message.final ? { final: true } : {}),
      ...(message.handoffBotIds?.length ? { handoffBotIds: message.handoffBotIds } : {}),
      ...(media ? { media } : {}),
      ...(references ? { references } : {})
    }
  }
  const rooms: MobileSyncedRoom[] = roomState.rooms.map((room) => {
    const speaker = roomState.speakers[room.id]
    const error = roomState.errors[room.id]
    const turnProgress = roomState.turnProgress[room.id]
    const liveReply = roomState.liveReplies[room.id]
    const taskSnapshot = deriveRoomTasks(room, { speaker, error, onlineBotIds })
    const lastMessage = room.messages.at(-1)
    const parentTitle = room.branchOrigin
      ? (roomsById.get(room.branchOrigin.parentRoomId)?.title || room.branchOrigin.parentRoomTitle || undefined)
      : undefined
    return {
      id: room.id,
      title: room.title,
      ...(room.pinned ? { pinned: true } : {}),
      mode: room.mode,
      ...(room.coordinatorId ? { coordinatorId: room.coordinatorId } : {}),
      goal: taskSnapshot.goal,
      isFinal: taskSnapshot.isFinal,
      running: Boolean(speaker || liveReply || turnProgress),
      ...(speaker ? { speaker } : {}),
      ...(turnProgress ? { turn: turnProgress.turn } : {}),
      turnLimit: turnProgress?.limit ?? room.limit,
      ...(error ? { error } : {}),
      taskCounts: taskSnapshot.counts,
      members: taskSnapshot.members.map((member) => {
        const platformId = room.members.find((m) => m.botId === member.botId)?.platform ??
          s.bots.find((b) => b.id === member.botId)?.platformId ??
          'meta-muse'
        const mobilePlatform = MOBILE_PLATFORMS.has(platformId) ? (platformId as MobilePlatformId) : undefined
        return {
          botId: member.botId,
          name: member.name,
          ...(mobilePlatform ? { platformId: mobilePlatform } : {}),
          role: member.role,
          state: member.state,
          ...(member.detail ? { detail: member.detail } : {})
        }
      }),
      tasks: taskSnapshot.tasks.slice(-40),
      messages: room.messages.slice(-60).map(mapRoomMsg),
      ...(liveReply ? { liveReply: mapRoomMsg(liveReply) } : {}),
      ...(room.memory ? {
        memory: {
          coveredCount: room.memory.coveredCount,
          foldedCount: room.memory.foldedCount,
          decisions: room.memory.decisions.map((d) => `[${d.author}] ${d.text}`),
          artifacts: room.memory.artifacts.map((a) => a.ref),
          ...(room.memory.notes ? { notes: room.memory.notes } : {}),
          updatedAtMs: room.memory.updatedAt
        }
      } : {}),
      ...(room.promptBudget ? { promptBudget: { ...room.promptBudget, preset: room.promptBudget.preset ?? 'default' } } : {}),
      ...(room.branchOrigin ? {
        branchOrigin: {
          parentRoomId: room.branchOrigin.parentRoomId,
          parentMessageId: room.branchOrigin.parentMessageId,
          ...(parentTitle ? { parentRoomTitle: parentTitle } : {}),
          branchedAt: room.branchOrigin.branchedAt
        }
      } : {}),
      updatedAtMs: lastMessage?.createdAt ?? room.createdAt ?? 0
    }
  })

  return {
    version: 1,
    updatedAtMs: Date.now(),
    hostName: 'BotArk Desktop',
    selectedBotId: s.selectedBotId && desktopOnlyBots.has(s.selectedBotId) ? null : s.selectedBotId,
    groups: s.groups.map((g) => ({ id: g.id, name: g.name, collapsed: Boolean(s.collapsedGroups[g.id]) })),
    bots,
    accounts,
    messages,
    approvals: Object.fromEntries(Object.entries(approvals).filter(([accountId]) => Object.hasOwn(accounts, accountId))),
    rooms
  }
}

function seedWorkspace() {
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = []
  const messages: Record<string, ChatMessage[]> = {}
  for (let i = 0; i < 6; i++) {
    const botId = `bot_${i}`
    const accountId = `acc_${i}`
    accounts[accountId] = {
      id: accountId,
      platformId: i % 2 === 0 ? 'meta-muse' : 'hermes',
      displayName: `Bot ${i}`,
      handle: `b${i}`,
      status: i === 0 ? 'busy' : 'online'
    }
    bots.push({
      id: botId,
      name: `Bot ${i}`,
      emoji: '🤖',
      description: '',
      platformId: accounts[accountId]!.platformId,
      groupId: 'grp',
      accountIds: [accountId],
      activeAccountId: accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    })
    messages[botId] = Array.from({ length: 70 }, (_, k): ChatMessage => ({
      id: `m_${i}_${k}`,
      botId,
      accountId,
      role: k % 2 === 0 ? 'user' : 'bot',
      text: `Message ${k} from ${botId}`,
      createdAt: 100 + k,
      ...(k === 68 && i === 2
        ? { attachments: [{ id: `att_${i}`, name: 'pic.png', mimeType: 'image/png', size: 68, dataBase64: IMAGE_B64 }] }
        : {})
    }))
  }
  const rooms: CollabRoom[] = Array.from({ length: 3 }, (_, r) => ({
    id: `room_${r}`,
    title: `Room ${r}`,
    mode: 'auto',
    limit: 8,
    brief: `Brief ${r}`,
    coordinatorId: 'bot_0',
    createdAt: 10,
    members: [
      { botId: 'bot_0', accountId: 'acc_0', platform: 'meta-muse', name: 'Bot 0', cursor: 0 },
      { botId: 'bot_1', accountId: 'acc_1', platform: 'hermes', name: 'Bot 1', cursor: 0 }
    ],
    messages: [
      { id: `rm_${r}_0`, author: 'User', text: `@Bot 0 plan room ${r}`, createdAt: 20 },
      { id: `rm_${r}_1`, author: 'Bot 0', authorBotId: 'bot_0', text: '@Bot 1 please review', createdAt: 30 },
      { id: `rm_${r}_2`, author: 'Bot 1', authorBotId: 'bot_1', text: 'Reviewed', createdAt: 40 }
    ]
  }))
  useBotStore.setState({ accounts, bots, messages, groups: [{ id: 'grp', name: 'Group' }], collapsedGroups: {}, selectedBotId: 'bot_0' })
  useRooms.setState({ rooms, speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
}

describe('createMobileSnapshotBuilder', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_760_000_000_000)
    seedWorkspace()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('matches the full-rebuild reference across 200 streaming deltas and preserves structural sharing + patch parity', () => {
    const build = createMobileSnapshotBuilder()
    let approvals: Record<string, HermesApprovalView[]> = {}
    let previous = build(undefined, approvals)
    let patched = previous
    let revision = 1
    expect(previous).toEqual(buildReferenceSnapshot(approvals))

    for (let step = 1; step <= 200; step++) {
      vi.advanceTimersByTime(50)
      const botText = `Streaming bot answer ${'#'.repeat(step)}`
      useBotStore.getState().applyMessageDelta('live_msg', 'bot_0', 'acc_0', botText)
      useRooms.setState((s) => ({
        speakers: { ...s.speakers, room_0: 'Bot 0' },
        turnProgress: { ...s.turnProgress, room_0: { turn: 1, limit: 8 } },
        liveReplies: {
          ...s.liveReplies,
          room_0: { id: 'live_room', author: 'Bot 0', authorBotId: 'bot_0', text: `Room draft ${step}` }
        }
      }))
      if (step === 50) approvals = { acc_1: [{ id: 'ap1', status: 'pending', title: 'Approve' }] }
      if (step === 100) useBotStore.getState().toggleGroup('grp')
      if (step === 150) {
        useRooms.setState((s) => ({
          rooms: s.rooms.map((r) => r.id === 'room_0'
            ? { ...r, messages: [...r.messages, { id: 'done_msg', author: 'Bot 0', authorBotId: 'bot_0', text: '[FINAL]\nDone', final: true, createdAt: 999 }], finalId: 'done_msg' }
            : r),
          speakers: {},
          liveReplies: {},
          turnProgress: {}
        }))
      }

      const next = build(undefined, approvals)
      expect(next).toEqual(buildReferenceSnapshot(approvals))

      // Unchanged sections share references with the previous snapshot.
      expect(next.messages.bot_1).toBe(previous.messages.bot_1)
      expect(next.messages.bot_2).toBe(previous.messages.bot_2)
      expect(next.rooms?.[1]).toBe(previous.rooms?.[1])
      expect(next.rooms?.[2]).toBe(previous.rooms?.[2])
      expect(next.accounts).toBe(previous.accounts)

      const patch = diffMobileSnapshots(previous, next, 'epoch', revision, revision + 1)
      expect(patch).not.toBeNull()
      const wirePatch = JSON.parse(JSON.stringify(patch)) as MobileWorkspaceSnapshotPatch
      patched = applyMobileSnapshotPatch(patched, wirePatch)
      expect(patched).toEqual(next)

      if (step < 50) expect(patch?.approvals).toBeUndefined()
      if (step < 100) expect(patch?.groups).toBeUndefined()
      if (step < 150) {
        expect(patch?.rooms?.upsert).toHaveLength(1)
        expect(patch?.rooms?.upsert[0]?.id).toBe('room_0')
        expect('messages' in patch!.rooms!.upsert[0]!).toBe(false)
      }

      previous = next
      revision++
    }
  })

  it('revalidates unresolved Muse media once background preview resolves into a data URL', async () => {
    let resolvePreview!: (value: { mimeType: string; dataBase64: string; byteLength: number }) => void
    const previewWorkspaceFile = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolvePreview = resolve })
    )
    vi.stubGlobal('window', { electron: { muse: { previewWorkspaceFile } } })
    useBotStore.setState((s) => ({
      messages: {
        ...s.messages,
        bot_0: [
          {
            id: 'muse_img',
            botId: 'bot_0',
            accountId: 'acc_0',
            role: 'bot',
            text: 'Here is the chart',
            createdAt: 500,
            media: [{ kind: 'image', path: 'workspace/chart.png', name: 'chart.png' }]
          }
        ]
      }
    }))
    const build = createMobileSnapshotBuilder()
    const onResolved = vi.fn()
    const first = build(onResolved, {})
    expect(first.messages.bot_0?.[0]?.media?.[0]?.path).toBe('workspace/chart.png')

    resolvePreview({ mimeType: 'image/png', dataBase64: IMAGE_B64, byteLength: 68 })
    await vi.advanceTimersByTimeAsync(0)
    expect(onResolved).toHaveBeenCalledOnce()

    const second = build(onResolved, {})
    expect(second.messages.bot_0?.[0]?.media?.[0]?.path).toBe(`data:image/png;base64,${IMAGE_B64}`)
    expect(second).toEqual(buildReferenceSnapshot({}))
    const patch = diffMobileSnapshots(first, second, 'epoch', 1, 2)
    expect(applyMobileSnapshotPatch(first, patch!)).toEqual(second)
  })

  it('syncs orca and all five extended platforms, leaving per-client stripping to the server', () => {
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_orca: { id: 'acc_orca', platformId: 'orca', displayName: 'Orcy', handle: 'Orcy @ local', status: 'online' },
        acc_gem: { id: 'acc_gem', platformId: 'gemini', displayName: 'Gem', handle: '@gem', status: 'online' },
        acc_gw: { id: 'acc_gw', platformId: 'gemini-web', displayName: 'GW', handle: '@gw', status: 'online' },
        acc_qwen: { id: 'acc_qwen', platformId: 'qwen', displayName: 'Qwen', handle: '@qwen', status: 'online' },
        acc_doubao: { id: 'acc_doubao', platformId: 'doubao', displayName: 'Doubao', handle: '@doubao', status: 'online' },
        acc_today: { id: 'acc_today', platformId: 'today', displayName: 'Today', handle: '@today', status: 'online' }
      },
      bots: [
        ...s.bots,
        ...([
          ['bot_orca', 'acc_orca', 'orca', 'Orcy'],
          ['bot_gem', 'acc_gem', 'gemini', 'Gem'],
          ['bot_gw', 'acc_gw', 'gemini-web', 'GW'],
          ['bot_qwen', 'acc_qwen', 'qwen', 'Qwen'],
          ['bot_doubao', 'acc_doubao', 'doubao', 'Doubao'],
          ['bot_today', 'acc_today', 'today', 'Today']
        ] as const).map(([id, accountId, platformId, name]) => ({
          id, name, emoji: '', description: '', platformId, groupId: 'grp',
          accountIds: [accountId], activeAccountId: accountId, memory: [], notes: '', createdAt: 1, unread: 0
        }))
      ],
      messages: {
        ...s.messages,
        bot_orca: [{ id: 'om1', botId: 'bot_orca', accountId: 'acc_orca', role: 'bot', text: 'From Orca', createdAt: 600 }],
        bot_gem: [{ id: 'gm1', botId: 'bot_gem', accountId: 'acc_gem', role: 'bot', text: 'From Gemini', createdAt: 600 }],
        bot_qwen: [{ id: 'qm1', botId: 'bot_qwen', accountId: 'acc_qwen', role: 'bot', text: 'From Qwen', createdAt: 600 }]
      },
      selectedBotId: 'bot_qwen'
    }))
    useRooms.setState((s) => ({
      rooms: s.rooms.map((room, index) =>
        index === 0
          ? {
              ...room,
              members: [
                ...room.members,
                { botId: 'bot_orca', accountId: 'acc_orca', platform: 'orca' as const, name: 'Orcy', cursor: 0 },
                { botId: 'bot_gem', accountId: 'acc_gem', platform: 'gemini' as const, name: 'Gem', cursor: 0 },
                { botId: 'bot_qwen', accountId: 'acc_qwen', platform: 'qwen' as const, name: 'Qwen', cursor: 0 }
              ]
            }
          : room
      )
    }))

    const snapshot = createMobileSnapshotBuilder()(undefined, {})
    expect(snapshot).toEqual(buildReferenceSnapshot({}))
    expect(snapshot.bots.map((bot) => bot.platformId)).toEqual(expect.arrayContaining([
      'orca', 'gemini', 'gemini-web', 'qwen', 'doubao', 'today'
    ]))
    expect(snapshot.accounts['acc_orca']).toMatchObject({ platformId: 'orca', status: 'online' })
    expect(snapshot.accounts['acc_gem']).toMatchObject({ platformId: 'gemini' })
    expect(snapshot.messages['bot_orca']?.[0]?.text).toBe('From Orca')
    expect(snapshot.messages['bot_gem']?.[0]?.text).toBe('From Gemini')
    expect(snapshot.selectedBotId).toBe('bot_qwen')
    const members = snapshot.rooms?.[0]?.members ?? []
    expect(members.find((member) => member.botId === 'bot_orca')?.platformId).toBe('orca')
    expect(members.find((member) => member.botId === 'bot_gem')?.platformId).toBe('gemini')
    expect(members.find((member) => member.botId === 'bot_qwen')?.platformId).toBe('qwen')

    // A client with orca-platform-v1 but without extended-platforms-v1 keeps Orca only.
    const orcaOnly = stripUnsupportedPlatformsFromMobileSnapshot(
      snapshot,
      mobilePlatformsForCapabilities({ supportsOrcaPlatform: true })
    )
    expect(orcaOnly.bots.some((b) => b.platformId === 'orca')).toBe(true)
    expect(orcaOnly.bots.some((b) => ['qwen', 'doubao', 'today', 'gemini', 'gemini-web'].includes(b.platformId))).toBe(false)
    expect(orcaOnly.selectedBotId).toBeNull()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_gem')?.platformId).toBeUndefined()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_qwen')?.platformId).toBeUndefined()
    expect(orcaOnly.rooms?.[0]?.members.find((m) => m.botId === 'bot_orca')?.platformId).toBe('orca')
  })

  it('keeps Fo bots, accounts, and messages out of mobile snapshots (closed-enum gating)', () => {
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        acc_fo: { id: 'acc_fo', platformId: 'fo', displayName: 'Fo', handle: 'Fo · Wajo', status: 'online' }
      },
      bots: [
        ...s.bots,
        {
          id: 'bot_fo', name: 'Fo', emoji: '', description: '', platformId: 'fo' as const, groupId: 'grp',
          accountIds: ['acc_fo'], activeAccountId: 'acc_fo', memory: [], notes: '', createdAt: 1, unread: 0
        }
      ],
      messages: {
        ...s.messages,
        bot_fo: [{ id: 'fm1', botId: 'bot_fo', accountId: 'acc_fo', role: 'bot', text: 'From Fo', createdAt: 700 }]
      },
      selectedBotId: 'bot_fo'
    }))

    const snapshot = createMobileSnapshotBuilder()(undefined, {
      acc_fo: [{ id: 'ap_fo', status: 'pending', title: 'Should not sync' }]
    })
    expect(snapshot).toEqual(buildReferenceSnapshot({
      acc_fo: [{ id: 'ap_fo', status: 'pending', title: 'Should not sync' }]
    }))
    expect(snapshot.bots.some((b) => b.id === 'bot_fo')).toBe(false)
    expect(snapshot.accounts['acc_fo']).toBeUndefined()
    expect(snapshot.messages['bot_fo']).toBeUndefined()
    expect(snapshot.approvals?.['acc_fo']).toBeUndefined()
    expect(snapshot.selectedBotId).toBeNull()
    // Even a fully-capable client never receives the `fo` platform id.
    const fullCaps = mobilePlatformsForCapabilities({ supportsOrcaPlatform: true, supportsExtendedPlatforms: true })
    expect(fullCaps.has('fo' as MobilePlatformId)).toBe(false)
    expect(JSON.stringify(snapshot)).not.toContain('"platformId":"fo"')
  })

  it('syncs bounded per-room memory across snapshot patches, legacy strips, and transcript resets', () => {
    const build = createMobileSnapshotBuilder()
    const initial = build(undefined, {})
    expect(initial.rooms?.[0]?.memory).toBeUndefined()

    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0'
        ? advanceRoomMemory({
            ...r,
            messages: [
              ...r.messages,
              { id: 'mem_1', author: 'Bot 0', authorBotId: 'bot_0', text: '[DECISION] Keep schema v1.\nArtifact: `docs/schema-v1.md`', createdAt: 50 }
            ]
          }, { now: 60 })
        : r)
    }))
    updateRoomMemoryNotes('room_0', 'Preserve mobile compatibility')
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0' ? { ...r, promptBudget: { preset: 'compact', maxChars: 4_000 } } : r)
    }))
    const withMemory = build(undefined, {})
    const syncedMemory = withMemory.rooms?.[0]?.memory
    expect(syncedMemory).toEqual({
      coveredCount: 4,
      foldedCount: 4,
      decisions: ['[Bot 0] Keep schema v1.'],
      artifacts: ['docs/schema-v1.md'],
      notes: 'Preserve mobile compatibility',
      updatedAtMs: 1_760_000_000_000
    })
    // Compact wire form omits verbose digest / archivedDecisions.
    expect(syncedMemory && 'digest' in syncedMemory).toBe(false)
    expect(syncedMemory && 'archivedDecisions' in syncedMemory).toBe(false)
    expect(withMemory.rooms?.[0]?.promptBudget).toEqual({ preset: 'compact', maxChars: 4_000 })
    expect(withMemory).toEqual(buildReferenceSnapshot({}))

    const patch1 = diffMobileSnapshots(initial, withMemory, 'epoch', 1, 2)
    expect(patch1?.rooms?.upsert[0]).toMatchObject({ id: 'room_0', memory: syncedMemory })
    expect(applyMobileSnapshotPatch(initial, patch1!)).toEqual(withMemory)

    // Legacy clients without room-memory-v1 get rooms with both memory and promptBudget omitted.
    const legacyStripped = stripRoomMemoryFromMobileSnapshot(
      stripDecisionsFromMobileSnapshot(stripOrcaFromMobileSnapshot(withMemory))
    )
    expect(legacyStripped.rooms?.[0]?.memory).toBeUndefined()
    expect(legacyStripped.rooms?.[0]?.promptBudget).toBeUndefined()
    expect(legacyStripped.rooms?.[0] && 'memory' in legacyStripped.rooms[0]).toBe(false)
    expect(legacyStripped.rooms?.[0] && 'promptBudget' in legacyStripped.rooms[0]).toBe(false)
    expect(legacyStripped.rooms?.[1]).toBe(withMemory.rooms?.[1])

    // Streaming-only update reuses the exact mapped room object and memory reference.
    useRooms.setState((s) => ({ speakers: { ...s.speakers, room_0: 'Bot 1' } }))
    const streamed = build(undefined, {})
    expect(streamed.rooms?.[0]?.memory).toBe(syncedMemory)
    expect(streamed.rooms?.[1]).toBe(withMemory.rooms?.[1])

    // Memory-only notes edits reuse derived tasks, members, and message tails instead of re-running deriveRoomTasks.
    const beforeNotes = streamed.rooms?.[0]
    updateRoomMemoryNotes('room_0', 'Updated pinned note only')
    const afterNotes = build(undefined, {})
    expect(afterNotes.rooms?.[0]?.members).toBe(beforeNotes?.members)
    expect(afterNotes.rooms?.[0]?.tasks).toBe(beforeNotes?.tasks)
    expect(afterNotes.rooms?.[0]?.messages).toBe(beforeNotes?.messages)
    expect(afterNotes.rooms?.[0]?.memory?.notes).toBe('Updated pinned note only')

    // Clearing the transcript removes memory; patch falls back to a full room upsert so phone state clears too.
    clearRoomTranscript('room_0')
    const cleared = build(undefined, {})
    expect(cleared.rooms?.[0]?.memory).toBeUndefined()
    expect(cleared).toEqual(buildReferenceSnapshot({}))
    const patch2 = diffMobileSnapshots(afterNotes, cleared, 'epoch', 3, 4)
    expect(patch2?.rooms?.upsert[0]).toMatchObject({ id: 'room_0', title: 'Room 0' })
    expect(applyMobileSnapshotPatch(afterNotes, patch2!)).toEqual(cleared)
  })

  it('mirrors room message references bounded to 12 items and 2,000 chars each', () => {
    const longText = `${'x'.repeat(1_999)}🚀tail`
    const references = [
      { label: 'spec.md', text: longText },
      { label: 'blank.txt', text: '   ' },
      ...Array.from({ length: 15 }, (_, i) => ({ label: `note-${i}.txt`, text: `body ${i}` }))
    ]
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0'
        ? {
            ...r,
            messages: [
              { id: 'rm_ref', author: 'User', text: 'Review these', createdAt: 25, references },
              ...r.messages.slice(1)
            ]
          }
        : r)
    }))
    const build = createMobileSnapshotBuilder()
    const snap = build(undefined, {})
    const mapped = snap.rooms?.[0]?.messages[0]?.references
    expect(mapped).toHaveLength(12)
    expect(mapped?.[0]?.label).toBe('spec.md')
    // 2,000 UTF-16 code units without splitting the surrogate pair at the boundary.
    expect(mapped?.[0]?.text).toBe('x'.repeat(1_999))
    expect(mapped?.some((ref) => ref.label === 'blank.txt')).toBe(false)
    expect(mapped?.at(-1)?.label).toBe('note-10.txt')
    expect(snap).toEqual(buildReferenceSnapshot({}))
    expect(mapRoomReferencesForMobile([])).toBeUndefined()
    expect(mapRoomReferencesForMobile(undefined)).toBeUndefined()
  })

  it('maps branchOrigin with the live parent title, updates on parent rename, and falls back after parent deletion', () => {
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_1'
        ? {
            ...r,
            branchOrigin: {
              parentRoomId: 'room_0',
              parentMessageId: 'rm_0_1',
              branchedAtMessageCount: 2,
              branchedAt: 1234,
              parentRoomTitle: 'Stale title'
            }
          }
        : r)
    }))
    const build = createMobileSnapshotBuilder()
    const first = build(undefined, {})
    expect(first.rooms?.[1]?.branchOrigin).toEqual({
      parentRoomId: 'room_0',
      parentMessageId: 'rm_0_1',
      parentRoomTitle: 'Room 0',
      branchedAt: 1234
    })
    expect(first).toEqual(buildReferenceSnapshot({}))
    // Unrelated update reuses the exact branchOrigin and room object references.
    useBotStore.getState().toggleGroup('grp')
    const unchanged = build(undefined, {})
    expect(unchanged.rooms?.[1]).toBe(first.rooms?.[1])
    expect(unchanged.rooms?.[1]?.branchOrigin).toBe(first.rooms?.[1]?.branchOrigin)

    // Renaming the parent updates only branchOrigin on the branch and diffs cleanly.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) => r.id === 'room_0' ? { ...r, title: 'Room 0 Renamed' } : r)
    }))
    const renamed = build(undefined, {})
    expect(renamed.rooms?.[1]?.branchOrigin?.parentRoomTitle).toBe('Room 0 Renamed')
    const patch = diffMobileSnapshots(first, renamed, 'epoch', 1, 2)
    expect(patch?.rooms?.upsert.find((u) => u.id === 'room_1')).toEqual({
      id: 'room_1',
      branchOrigin: renamed.rooms?.[1]?.branchOrigin
    })
    expect(applyMobileSnapshotPatch(first, patch!)).toEqual(renamed)

    // Deleting the parent falls back to the title captured at branch time.
    useRooms.setState((s) => ({ rooms: s.rooms.filter((r) => r.id !== 'room_0') }))
    const orphaned = build(undefined, {})
    expect(orphaned.rooms?.[0]?.branchOrigin?.parentRoomTitle).toBe('Stale title')
    expect(orphaned).toEqual(buildReferenceSnapshot({}))
  })
})
