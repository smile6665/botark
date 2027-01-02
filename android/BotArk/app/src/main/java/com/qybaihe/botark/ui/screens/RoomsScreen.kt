package com.qybaihe.botark.ui.screens

import com.qybaihe.botark.tr
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.CallSplit
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AlternateEmail
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.EmojiEvents
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.People
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.RoomCreateRequestTracker
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomMember
import com.qybaihe.botark.model.SyncedRoomMemory
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.SyncedRoomPromptBudget
import com.qybaihe.botark.model.SyncedRoomReference
import com.qybaihe.botark.model.SyncedRoomTask
import com.qybaihe.botark.model.SyncedRoomTaskCounts
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.filterPromptTemplates
import com.qybaihe.botark.model.parseSlashQuery
import com.qybaihe.botark.service.TranscriptShare
import com.qybaihe.botark.ui.components.LiveRunsSection
import com.qybaihe.botark.ui.components.PendingTemplateFill
import com.qybaihe.botark.ui.components.PromptTemplateFillDialog
import com.qybaihe.botark.ui.components.PromptTemplateSlashPopup
import com.qybaihe.botark.ui.components.TranscriptExportMenu
import com.qybaihe.botark.ui.components.buildTemplateInsertion
import com.qybaihe.botark.ui.components.renderMarkdown
import com.qybaihe.botark.ui.components.PlatformBadgePill
import com.qybaihe.botark.ui.components.PlatformIcon
import com.qybaihe.botark.ui.components.decodeBase64Image
import com.qybaihe.botark.ui.components.resolveTemplateVariables
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import com.qybaihe.botark.ui.theme.LivingPulseDot
import com.qybaihe.botark.ui.theme.brandColor
import com.qybaihe.botark.viewmodel.BotArkUiState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

object RoomMentionAutocomplete {
    fun activeQuery(text: String): String? {
        val lastAt = text.indexOfLast { it == '@' || it == '＠' }
        if (lastAt < 0) return null
        if (lastAt > 0 && !text[lastAt - 1].isWhitespace()) return null
        val query = text.substring(lastAt + 1)
        if (query.any { it.isWhitespace() || it == '@' || it == '＠' }) return null
        return query
    }

    fun matchingMembers(query: String?, members: List<SyncedRoomMember>): List<SyncedRoomMember> {
        if (query == null) return emptyList()
        if (query.isEmpty()) return members
        val needle = query.lowercase()
        return members.filter { it.name.lowercase().contains(needle) }
    }

    fun insertMention(member: SyncedRoomMember, text: String): String {
        val query = activeQuery(text)
        val lastAt = text.indexOfLast { it == '@' || it == '＠' }
        if (query != null && lastAt >= 0) {
            return text.substring(0, lastAt) + "@${member.name} "
        }
        val separator = if (text.isEmpty() || text.endsWith(" ") || text.endsWith("\n")) "" else " "
        return text + separator + "@${member.name} "
    }
}

@Composable
fun RoomsScreen(
    state: BotArkUiState,
    onOpenRoom: (String) -> Unit,
    onOpenScanner: () -> Unit,
    onReconnect: () -> Unit,
    onOpenCreateRoom: () -> Unit,
    onOpenBot: (String) -> Unit = {},
    onStopLiveRun: (String) -> Unit = {}
) {
    val palette = ArkColors.current
    val rooms = remember(state.snapshot.rooms) {
        state.snapshot.rooms.sortedWith(
            compareByDescending<SyncedRoom> { it.pinned == true }.thenByDescending { it.updatedAtMs }
        )
    }

    Box(modifier = Modifier.fillMaxSize().background(palette.canvas)) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(210.dp)
                .background(
                    Brush.linearGradient(
                        listOf(
                            palette.prismViolet.copy(alpha = 0.06f),
                            palette.prismBlue.copy(alpha = 0.03f),
                            Color.Transparent
                        )
                    )
                )
        )

        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 10.dp)
            ) {
                Text(
                    text = tr("协作群"),
                    fontSize = 21.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    color = palette.textPrimary
                )
                Spacer(Modifier.width(8.dp))
                LivingPulseDot(
                    color = if (state.connectionState.isBridgeConnected) palette.emerald else if (state.connectionState.isDesktopReachable) palette.amber else Color.Gray,
                    size = 6.dp,
                    animated = state.connectionState.isDesktopReachable
                )
                Spacer(Modifier.weight(1f))
                if (state.canCreateRooms) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.hairline, CircleShape)
                            .clickable { onOpenCreateRoom() }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = tr("新建协作群"),
                            tint = palette.textPrimary,
                            modifier = Modifier.size(17.dp)
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                }
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(palette.ink)
                        .clickable { onOpenScanner() }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.QrCodeScanner,
                        contentDescription = tr("扫码配对"),
                        tint = palette.onInk,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }

            if (rooms.isEmpty()) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 32.dp)
                        .padding(top = if (state.liveRuns.isEmpty()) 64.dp else 8.dp, bottom = 96.dp)
                ) {
                    if (state.liveRuns.isNotEmpty()) {
                        LiveRunsSection(
                            state = state,
                            onOpenBot = onOpenBot,
                            onOpenRoom = onOpenRoom,
                            onStopRun = onStopLiveRun,
                            modifier = Modifier.padding(bottom = 28.dp)
                        )
                    }
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(72.dp)
                            .clip(CircleShape)
                            .background(palette.prismViolet.copy(alpha = 0.10f))
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Groups,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(30.dp)
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = tr("在手机上接续电脑端协作群"),
                        fontSize = 18.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Bold,
                        color = palette.textPrimary
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = tr("在电脑端 BotArk 创建协作群或开启「管理员调度」，扫码配对后即可在这里查看成员、任务进度并接续讨论。"),
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary
                    )
                    if (state.canCreateRooms) {
                        Spacer(Modifier.height(14.dp))
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.ink)
                                .clickable { onOpenCreateRoom() }
                                .padding(horizontal = 18.dp, vertical = 10.dp)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Add,
                                contentDescription = null,
                                tint = palette.onInk,
                                modifier = Modifier.size(15.dp)
                            )
                            Text(
                                text = tr("新建协作群"),
                                fontSize = 13.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.SemiBold,
                                color = palette.onInk
                            )
                        }
                    }
                    if (!state.connectionState.isBridgeConnected && state.pairedDesktop != null) {
                        Spacer(Modifier.height(14.dp))
                        Text(
                            text = tr("重新连接电脑端"),
                            fontSize = 13.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.onInk,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.ink)
                                .clickable { onReconnect() }
                                .padding(horizontal = 18.dp, vertical = 10.dp)
                        )
                    }
                }
            } else {
                LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 18.dp)
                ) {
                    if (state.liveRuns.isNotEmpty()) {
                        item(key = "live_runs") {
                            LiveRunsSection(
                                state = state,
                                onOpenBot = onOpenBot,
                                onOpenRoom = onOpenRoom,
                                onStopRun = onStopLiveRun,
                                modifier = Modifier.padding(bottom = 4.dp)
                            )
                        }
                    }
                    items(rooms, key = { it.id }) { room ->
                        RoomListCard(room = room, onClick = { onOpenRoom(room.id) })
                    }
                    item { Spacer(Modifier.height(88.dp)) }
                }
            }
        }
    }
}

@Composable
private fun RoomListCard(room: SyncedRoom, onClick: () -> Unit) {
    val palette = ArkColors.current
    Column(
        verticalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .shadow(4.dp, RoundedCornerShape(18.dp), ambientColor = Color.Black.copy(alpha = 0.04f))
            .clip(RoundedCornerShape(18.dp))
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, RoundedCornerShape(18.dp))
            .clickable { onClick() }
            .padding(14.dp)
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(11.dp)) {
            RoomAvatarCluster(members = room.members, size = 32.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (room.pinned == true) {
                        Icon(
                            imageVector = Icons.Rounded.PushPin,
                            contentDescription = null,
                            tint = palette.textTertiary,
                            modifier = Modifier.size(11.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                    }
                    Text(
                        text = room.title,
                        fontSize = 14.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (room.updatedAtMs > 0) {
                        Text(
                            text = formatShortTime(room.updatedAtMs),
                            fontSize = 10.sp,
                            fontFamily = ArkMonoFamily,
                            color = palette.textTertiary
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    RoomModeBadge(room)
                    Text(
                        text = tr("${room.members.size} 位成员"),
                        fontSize = 11.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textTertiary
                    )
                }
            }
        }

        if (room.running && !room.speaker.isNullOrEmpty()) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                LivingPulseDot(color = palette.accent, size = 5.5.dp, animated = true)
                Text(
                    text = if (room.turn != null) tr("${room.speaker} 正在回复 · 第 ${room.turn}/${room.turnLimit} 轮")
                    else tr("${room.speaker} 正在回复…"),
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.accent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        } else {
            val last = room.messages.lastOrNull()
            val preview = when {
                !room.error.isNullOrEmpty() -> tr(room.error!!)
                last != null && last.text.isNotEmpty() -> {
                    val clean = last.text.replace("**", "").replace("`", "").replace("\n", " ")
                    if (last.isUser) clean else "${last.author}: $clean"
                }
                else -> room.goal.ifEmpty { room.title }
            }
            Text(
                text = preview,
                fontSize = 12.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }

        if (room.taskCounts.total > 0) {
            RoomTaskProgressBar(counts = room.taskCounts)
        }
    }
}

@Composable
fun RoomChatScreen(
    state: BotArkUiState,
    roomId: String,
    onBack: () -> Unit,
    onSend: (String, String) -> Unit,
    onStop: (String) -> Unit,
    onOpenRoom: (String) -> Unit = {},
    onSendConclusion: (roomId: String, messageId: String, onSent: () -> Unit) -> Unit = { _, _, _ -> },
    onExportTranscript: (String, String, (Result<TranscriptExportApiResponse>) -> Unit) -> Unit = { _, _, _ -> }
) {
    val palette = ArkColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    val room = state.snapshot.rooms.firstOrNull { it.id == roomId }
    if (room == null) {
        Box(Modifier.fillMaxSize().background(palette.canvas), contentAlignment = Alignment.Center) {
            Text(tr("协作群已移除"), fontSize = 14.sp, color = palette.textSecondary)
        }
        return
    }

    val canSend = state.connectionState.isDesktopReachable
    val branchOrigin = room.branchOrigin
    val parentRoom = branchOrigin?.let { origin ->
        state.snapshot.rooms.firstOrNull { it.id == origin.parentRoomId && it.id != room.id }
    }
    var draft by remember(roomId) { mutableStateOf(TextFieldValue("")) }
    var showInspector by remember(roomId) { mutableStateOf(false) }
    var showTasks by remember(roomId) { mutableStateOf(false) }
    var sentConclusionIds by remember(roomId) { mutableStateOf(setOf<String>()) }
    var pendingTemplateFill by remember(roomId) { mutableStateOf<PendingTemplateFill?>(null) }
    val listState = rememberLazyListState()
    val suggestions = remember(draft.text, room.members) {
        RoomMentionAutocomplete.matchingMembers(RoomMentionAutocomplete.activeQuery(draft.text), room.members)
    }
    val mentionMember: (SyncedRoomMember) -> Unit = { member ->
        val next = RoomMentionAutocomplete.insertMention(member, draft.text)
        draft = TextFieldValue(text = next, selection = TextRange(next.length))
    }

    // IME composition safe: never open or filter the slash popup while a CJK composition is active.
    val slashQuery = remember(draft, canSend) {
        if (!canSend || draft.composition != null || !draft.selection.collapsed) {
            null
        } else {
            parseSlashQuery(draft.text, draft.selection.start)
        }
    }
    val templateMatches = remember(slashQuery, state.promptTemplates) {
        val query = slashQuery ?: return@remember emptyList()
        filterPromptTemplates(state.promptTemplates, query.query, limit = 6)
    }

    val handleExport: (String, Boolean) -> Unit = { format, copyOnly ->
        onExportTranscript(room.id, format) { result ->
            result.onSuccess { export ->
                if (copyOnly) {
                    TranscriptShare.copyToClipboard(context, room.title, export.content)
                    scope.launch {
                        snackbar.showSnackbar(
                            if (export.truncated) tr("已复制 Markdown（内容已截断）") else tr("已复制 Markdown")
                        )
                    }
                } else {
                    scope.launch {
                        val file = withContext(Dispatchers.IO) {
                            runCatching { TranscriptShare.writeExportFile(context, export, room.id) }
                        }
                        file.onSuccess { f ->
                            runCatching { TranscriptShare.shareExportFile(context, f, export.mimeType) }
                                .onFailure { snackbar.showSnackbar(tr("无法打开系统分享面板")) }
                            if (export.truncated) snackbar.showSnackbar(tr("内容较长，已截断导出"))
                        }.onFailure {
                            snackbar.showSnackbar(tr("导出对话失败"))
                        }
                    }
                }
            }.onFailure { err ->
                scope.launch { snackbar.showSnackbar(err.message ?: tr("导出对话失败")) }
            }
        }
    }

    LaunchedEffect(room.messages.size, room.liveReply?.text, room.running) {
        val count = room.messages.size + if (room.liveReply != null || room.running) 1 else 0
        if (count > 0) listState.animateScrollToItem(count - 1)
    }

    Box(modifier = Modifier.fillMaxSize().background(palette.canvas)) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .imePadding()
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 8.dp)
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, CircleShape)
                    .clickable { onBack() }
            ) {
                Icon(Icons.AutoMirrored.Rounded.KeyboardArrowLeft, contentDescription = tr("返回"), tint = palette.textPrimary)
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = room.title,
                    fontSize = 14.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                val subtitle = when {
                    room.running && room.turn != null -> tr("第 ${room.turn}/${room.turnLimit} 轮 · ${room.members.size} 位成员")
                    state.connectionState is BridgeConnectionState.Connected ->
                        tr("${(state.connectionState as BridgeConnectionState.Connected).hostName} · ${room.members.size} 位成员")
                    state.connectionState is BridgeConnectionState.Syncing ->
                        tr("${(state.connectionState as BridgeConnectionState.Syncing).hostName} · 同步中 · ${room.members.size} 位成员")
                    else -> tr("离线 · ${room.members.size} 位成员")
                }
                Text(text = subtitle, fontSize = 10.5.sp, fontFamily = ArkSansFamily, color = palette.textSecondary)
            }
            if (room.running) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(palette.rose)
                        .clickable { onStop(room.id) }
                ) {
                    Icon(Icons.Rounded.Stop, contentDescription = tr("停止协作"), tint = Color.White, modifier = Modifier.size(14.dp))
                }
            }
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, CircleShape)
                    .clickable { showInspector = true }
            ) {
                Icon(Icons.Rounded.People, contentDescription = tr("成员与任务"), tint = palette.textPrimary, modifier = Modifier.size(16.dp))
            }
            TranscriptExportMenu(
                enabled = canSend,
                busy = state.exportingTranscript,
                onExport = { format -> handleExport(format, false) },
                onCopyMarkdown = { handleExport("md", true) }
            )
        }

        if (branchOrigin != null) {
            val parentTitle = parentRoom?.title ?: branchOrigin.parentRoomTitle?.takeIf { it.isNotBlank() }
            val bannerLabel = if (parentTitle != null) tr("分支自 $parentTitle") else tr("分支自原协作群")
            val canJump = parentRoom != null
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(bottom = 6.dp)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.prismViolet.copy(alpha = 0.08f))
                    .border(0.8.dp, palette.prismViolet.copy(alpha = 0.22f), RoundedCornerShape(12.dp))
                    .then(if (canJump) Modifier.clickable { onOpenRoom(parentRoom!!.id) } else Modifier)
                    .padding(horizontal = 11.dp, vertical = 8.dp)
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.CallSplit,
                    contentDescription = null,
                    tint = palette.prismViolet,
                    modifier = Modifier.size(14.dp)
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(
                        text = bannerLabel,
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (!canJump) {
                        Text(
                            text = tr("原协作群已不在列表中"),
                            fontSize = 10.5.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textTertiary,
                            maxLines = 1
                        )
                    }
                }
                if (canJump) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                        contentDescription = null,
                        tint = palette.prismViolet,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
        }

        if (room.goal.isNotEmpty() || room.taskCounts.total > 0) {
            Column(
                verticalArrangement = Arrangement.spacedBy(7.dp),
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(bottom = 6.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                    .clickable { showTasks = !showTasks }
                    .padding(11.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(
                        imageVector = if (room.isFinal) Icons.Rounded.CheckCircle else Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = if (room.isFinal) palette.emerald else palette.accent,
                        modifier = Modifier.size(14.dp)
                    )
                    Text(
                        text = room.goal.ifEmpty { room.title },
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textPrimary,
                        maxLines = if (showTasks) 4 else 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    if (room.taskCounts.total > 0) {
                        Text(
                            text = "${room.taskCounts.done}/${room.taskCounts.total}",
                            fontSize = 10.5.sp,
                            fontFamily = ArkMonoFamily,
                            color = palette.textSecondary
                        )
                    }
                    Icon(
                        imageVector = if (showTasks) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = palette.textTertiary,
                        modifier = Modifier.size(16.dp)
                    )
                }
                if (room.taskCounts.total > 0) {
                    RoomTaskProgressBar(counts = room.taskCounts)
                }
                if (showTasks && room.tasks.isNotEmpty()) {
                    HorizontalDivider(color = palette.hairline)
                    room.tasks.takeLast(8).forEach { task -> RoomTaskRow(task = task) }
                }
            }
        }

        if (!room.error.isNullOrEmpty()) {
            Text(
                text = tr(room.error!!),
                fontSize = 11.sp,
                fontFamily = ArkSansFamily,
                color = palette.rose,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp)
            )
        }

        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 14.dp, vertical = 2.dp)
        ) {
            room.members.forEach { member ->
                RoomMemberChip(
                    member = member,
                    onClick = if (canSend) ({ mentionMember(member) }) else null
                )
            }
        }

        LazyColumn(
            state = listState,
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .padding(horizontal = 14.dp)
        ) {
            if (room.messages.isEmpty()) {
                item {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.fillMaxWidth().padding(top = 48.dp)
                    ) {
                        RoomAvatarCluster(members = room.members, size = 42.dp)
                        Spacer(Modifier.height(8.dp))
                        Text(room.title, fontSize = 15.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
                        Text(
                            text = if (room.mode == "manual") tr("当前为手动模式，请在下方 @ 指定成员来分派任务。")
                            else tr("发送任务目标，开始多智能体协作。"),
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                }
            }
            items(room.messages, key = { it.id }) { msg ->
                val canSendConclusion = branchOrigin != null && canSend && parentRoom != null && msg.isAssistantReply
                RoomMessageRow(
                    message = msg,
                    members = room.members,
                    onSendConclusion = if (canSendConclusion) {
                        {
                            onSendConclusion(room.id, msg.id) {
                                sentConclusionIds = sentConclusionIds + msg.id
                            }
                        }
                    } else {
                        null
                    },
                    conclusionSent = msg.id in sentConclusionIds
                )
            }
            val live = room.liveReply
            if (live != null && live.text.isNotEmpty()) {
                item(key = "live-reply") {
                    RoomMessageRow(message = live, members = room.members)
                }
            } else if (room.running) {
                item(key = "room-typing") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = palette.accent)
                        Text(
                            text = if (!room.speaker.isNullOrEmpty()) tr("${room.speaker} 正在思考…") else tr("正在协调…"),
                            fontSize = 12.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary
                        )
                    }
                }
            }
            item { Spacer(Modifier.height(6.dp)) }
        }

        if (canSend && suggestions.isNotEmpty()) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 4.dp)
            ) {
                suggestions.forEach { member ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.surface)
                            .border(0.8.dp, palette.accent.copy(alpha = 0.35f), CircleShape)
                            .clickable { mentionMember(member) }
                            .padding(horizontal = 10.dp, vertical = 6.dp)
                    ) {
                        RoomMemberAvatar(member = member, size = 18.dp)
                        Text(member.name, fontSize = 12.sp, fontFamily = ArkSansFamily, color = palette.textPrimary)
                        if (member.isCoordinator) {
                            Text(tr("管理员"), fontSize = 9.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.prismViolet)
                        }
                    }
                }
            }
        }

        if (slashQuery != null && templateMatches.isNotEmpty()) {
            val slash = slashQuery
            PromptTemplateSlashPopup(
                templates = templateMatches,
                onPick = { template ->
                    val variables = resolveTemplateVariables(template)
                    if (variables.isEmpty()) {
                        val insertion = buildTemplateInsertion(
                            context, template, slash, draft.text, emptyMap(), room.title
                        )
                        draft = TextFieldValue(text = insertion.text, selection = TextRange(insertion.caret))
                    } else {
                        pendingTemplateFill = PendingTemplateFill(
                            template = template,
                            slash = slash,
                            baseText = draft.text,
                            variables = variables
                        )
                    }
                },
                modifier = Modifier
                    .padding(horizontal = 14.dp)
                    .padding(top = 4.dp)
            )
        }

        Row(
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .padding(horizontal = 14.dp)
                .padding(top = 6.dp, bottom = 10.dp)
                .clip(RoundedCornerShape(24.dp))
                .background(palette.surface)
                .border(0.9.dp, palette.hairline, RoundedCornerShape(24.dp))
                .padding(horizontal = 6.dp, vertical = 5.dp)
        ) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .clickable(enabled = canSend) {
                        val current = draft.text
                        val prefix = if (current.isEmpty() || current.endsWith(" ") || current.endsWith("\n")) "" else " "
                        val next = current + "$prefix@"
                        draft = TextFieldValue(text = next, selection = TextRange(next.length))
                    }
            ) {
                Icon(
                    imageVector = Icons.Rounded.AlternateEmail,
                    contentDescription = tr("提及成员"),
                    tint = if (canSend) palette.textPrimary else palette.textTertiary,
                    modifier = Modifier.size(16.dp)
                )
            }
            BasicTextField(
                value = draft,
                onValueChange = { draft = it },
                enabled = canSend,
                textStyle = TextStyle(
                    fontSize = 14.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textPrimary
                ),
                cursorBrush = SolidColor(palette.accent),
                maxLines = 5,
                decorationBox = { inner ->
                    Box(modifier = Modifier.padding(vertical = 8.dp)) {
                        if (draft.text.isEmpty()) {
                            Text(
                                text = if (canSend) tr("发送消息，@ 指定智能体…") else tr("离线 · 只读"),
                                fontSize = 14.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textTertiary
                            )
                        }
                        inner()
                    }
                },
                modifier = Modifier.weight(1f)
            )
            val ready = canSend && draft.text.isNotBlank()
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .background(if (ready) palette.ink else palette.subtleFill)
                    .clickable(enabled = ready) {
                        val text = draft.text.trim()
                        if (text.isNotEmpty()) {
                            draft = TextFieldValue("")
                            onSend(room.id, text)
                        }
                    }
            ) {
                Icon(
                    imageVector = Icons.Rounded.ArrowUpward,
                    contentDescription = tr("发送"),
                    tint = if (ready) palette.onInk else palette.textSecondary,
                    modifier = Modifier.size(16.dp)
                )
            }
        }
    }

    SnackbarHost(
        hostState = snackbar,
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 72.dp)
    )
    }

    pendingTemplateFill?.let { fill ->
        PromptTemplateFillDialog(
            template = fill.template,
            variables = fill.variables,
            onDismiss = { pendingTemplateFill = null },
            onInsert = { values ->
                pendingTemplateFill = null
                if (draft.text == fill.baseText) {
                    val insertion = buildTemplateInsertion(
                        context, fill.template, fill.slash, fill.baseText, values, room.title
                    )
                    draft = TextFieldValue(text = insertion.text, selection = TextRange(insertion.caret))
                }
            }
        )
    }

    if (showInspector) {
        Dialog(onDismissRequest = { showInspector = false }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .clip(RoundedCornerShape(20.dp))
                    .background(palette.surface)
                    .padding(16.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(room.title, fontSize = 16.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.Bold, color = palette.textPrimary)
                Text(tr("成员（点击 @ 提及）"), fontSize = 12.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                room.members.forEach { member ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .clickable {
                                showInspector = false
                                mentionMember(member)
                            }
                            .padding(vertical = 4.dp)
                    ) {
                        RoomMemberAvatar(member = member, size = 32.dp)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(member.name, fontSize = 13.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
                            Text(
                                text = member.detail?.let { tr(it) } ?: roomMemberStateLabel(member.state),
                                fontSize = 11.5.sp,
                                fontFamily = ArkSansFamily,
                                color = palette.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (member.isCoordinator) {
                            Text(tr("管理员"), fontSize = 10.sp, fontFamily = ArkSansFamily, color = palette.prismViolet)
                        }
                    }
                }
                if (room.tasks.isNotEmpty()) {
                    HorizontalDivider(color = palette.hairline)
                    Text(tr("任务进度"), fontSize = 12.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                    room.tasks.forEach { task -> RoomTaskRow(task = task) }
                }
                val memory = room.memory
                if (memory != null && !memory.isEmpty) {
                    HorizontalDivider(color = palette.hairline)
                    RoomMemorySection(memory = memory)
                }
                room.promptBudget?.let { budget ->
                    HorizontalDivider(color = palette.hairline)
                    RoomPromptBudgetSection(budget = budget)
                }
            }
        }
    }
}

@Composable
private fun RoomMemorySection(memory: SyncedRoomMemory) {
    val palette = ArkColors.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = tr("群记忆"),
                fontSize = 12.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textSecondary,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = tr("只读"),
                fontSize = 9.5.sp,
                fontFamily = ArkSansFamily,
                color = palette.textTertiary,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 6.dp, vertical = 1.5.dp)
            )
        }
        if (memory.foldedCount > 0) {
            Text(
                text = tr("已折叠 ${memory.foldedCount} 条消息"),
                fontSize = 10.5.sp,
                fontFamily = ArkMonoFamily,
                color = palette.textTertiary
            )
        }
        RoomMemoryList(tr("关键决策"), memory.decisions + memory.archivedDecisions.orEmpty())
        RoomMemoryList(tr("产出物"), memory.artifacts)
        RoomMemoryList(tr("摘要"), memory.digest)
        memory.notes?.trim()?.takeIf { it.isNotEmpty() }?.let { notes ->
            RoomMemoryList(tr("备注"), listOf(notes))
        }
    }
}

@Composable
private fun RoomMemoryList(label: String, items: List<String>) {
    if (items.isEmpty()) return
    val palette = ArkColors.current
    Text(label, fontSize = 11.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
    items.forEach { item ->
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.Top) {
            Box(
                modifier = Modifier
                    .padding(top = 5.dp)
                    .size(4.dp)
                    .clip(CircleShape)
                    .background(palette.textTertiary)
            )
            Text(
                text = item,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                modifier = Modifier.weight(1f)
            )
        }
    }
}

@Composable
private fun RoomPromptBudgetSection(budget: SyncedRoomPromptBudget) {
    val palette = ArkColors.current
    val presetLabel = when (budget.preset) {
        "compact" -> tr("紧凑")
        "large" -> tr("大")
        "custom" -> tr("自定义")
        else -> tr("默认")
    }
    val rows = buildList {
        add(tr("预设") to presetLabel)
        budget.maxChars?.let { add(tr("最大字符数") to it.toString()) }
        budget.memoryMaxChars?.let { add(tr("记忆上限") to it.toString()) }
        budget.recentWindow?.let { add(tr("最近消息窗口") to it.toString()) }
        budget.maxMessageChars?.let { add(tr("单条消息上限") to it.toString()) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        Text(
            text = tr("提示词预算"),
            fontSize = 12.sp,
            fontFamily = ArkSansFamily,
            fontWeight = FontWeight.SemiBold,
            color = palette.textSecondary
        )
        rows.forEach { (key, value) ->
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(key, fontSize = 11.5.sp, fontFamily = ArkSansFamily, color = palette.textSecondary, modifier = Modifier.weight(1f))
                Text(value, fontSize = 11.sp, fontFamily = ArkMonoFamily, color = palette.textPrimary)
            }
        }
    }
}

@Composable
private fun RoomModeBadge(room: SyncedRoom) {
    val palette = ArkColors.current
    val label = if (room.coordinatorId != null) tr("管理员调度") else if (room.mode == "manual") tr("手动 @") else tr("自动接力")
    val color = if (room.coordinatorId != null) palette.prismViolet else palette.textSecondary
    Text(
        text = label,
        fontSize = 10.sp,
        fontFamily = ArkSansFamily,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier
            .clip(CircleShape)
            .background(color.copy(alpha = 0.10f))
            .padding(horizontal = 6.5.dp, vertical = 2.dp)
    )
}

@Composable
private fun RoomAvatarCluster(members: List<SyncedRoomMember>, size: Dp) {
    val palette = ArkColors.current
    val shown = members.take(3)
    val step = size * 0.55f
    val width = if (shown.size <= 1) size else size + step * (shown.size - 1)
    Box(modifier = Modifier.width(width).height(size)) {
        if (shown.isEmpty()) {
            Box(
                contentAlignment = Alignment.Center,
                modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.32f)).background(palette.subtleFill)
            ) {
                Icon(Icons.Rounded.Groups, contentDescription = null, tint = palette.textSecondary, modifier = Modifier.size(size * 0.55f))
            }
        } else {
            shown.forEachIndexed { idx, member ->
                Box(modifier = Modifier.offset(x = step * idx)) {
                    RoomMemberAvatar(member = member, size = size, borderColor = palette.surface)
                }
            }
        }
    }
}

@Composable
private fun RoomMemberAvatar(member: SyncedRoomMember, size: Dp, borderColor: Color? = null) {
    val palette = ArkColors.current
    val shape = RoundedCornerShape(size * 0.32f)
    val platform = member.platform
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(
                if (platform != null) {
                    Brush.linearGradient(listOf(platform.brandColor().copy(alpha = 0.16f), platform.brandColor().copy(alpha = 0.05f)))
                } else {
                    Brush.linearGradient(listOf(palette.subtleFill, palette.subtleFill))
                }
            )
            .border(if (borderColor != null) 1.6.dp else 0.8.dp, borderColor ?: palette.hairline, shape)
    ) {
        if (platform != null) {
            PlatformIcon(platform = platform, size = size * 0.62f)
        } else {
            Text(
                text = member.name.take(1),
                fontSize = (size.value * 0.44f).sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textSecondary
            )
        }
    }
}

@Composable
private fun RoomMemberChip(member: SyncedRoomMember, onClick: (() -> Unit)?) {
    val palette = ArkColors.current
    val stateColor = when (member.state) {
        "working" -> palette.accent
        "waiting" -> palette.amber
        "done" -> palette.emerald
        "failed" -> palette.rose
        else -> palette.textTertiary
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        modifier = Modifier
            .clip(CircleShape)
            .background(palette.surface)
            .border(0.8.dp, palette.hairline, CircleShape)
            .then(if (onClick != null) Modifier.clickable { onClick() } else Modifier)
            .padding(horizontal = 9.dp, vertical = 5.dp)
    ) {
        Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(stateColor))
        Text(member.name, fontSize = 11.5.sp, fontFamily = ArkSansFamily, color = palette.textPrimary, maxLines = 1)
        if (member.isCoordinator) {
            Icon(Icons.Rounded.EmojiEvents, contentDescription = tr("管理员"), tint = palette.amber, modifier = Modifier.size(11.dp))
        }
    }
}

@Composable
private fun RoomTaskProgressBar(counts: SyncedRoomTaskCounts) {
    val palette = ArkColors.current
    val total = counts.total.coerceAtLeast(1)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            modifier = Modifier
                .weight(1f)
                .height(4.dp)
                .clip(CircleShape)
                .background(palette.subtleFill)
        ) {
            if (counts.done > 0) {
                Box(modifier = Modifier.weight(counts.done.toFloat() / total).height(4.dp).background(palette.emerald))
            }
            if (counts.working > 0) {
                Box(modifier = Modifier.weight(counts.working.toFloat() / total).height(4.dp).background(palette.accent))
            }
            if (counts.failed > 0) {
                Box(modifier = Modifier.weight(counts.failed.toFloat() / total).height(4.dp).background(palette.rose))
            }
            val remaining = (total - counts.done - counts.working - counts.failed).coerceAtLeast(0)
            if (remaining > 0) {
                Spacer(modifier = Modifier.weight(remaining.toFloat() / total))
            }
        }
        Text(
            text = tr("${counts.open} 进行中 · ${counts.done} 已完成"),
            fontSize = 9.5.sp,
            fontFamily = ArkMonoFamily,
            color = palette.textTertiary
        )
    }
}

@Composable
private fun RoomTaskRow(task: SyncedRoomTask) {
    val palette = ArkColors.current
    val color = when (task.state) {
        "working" -> palette.accent
        "done" -> palette.emerald
        "failed" -> palette.rose
        else -> palette.textSecondary
    }
    Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.Top) {
        Icon(
            imageVector = if (task.state == "done") Icons.Rounded.CheckCircle else Icons.Rounded.Schedule,
            contentDescription = null,
            tint = color,
            modifier = Modifier.size(13.dp).padding(top = 2.dp)
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(task.assigneeName, fontSize = 11.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textPrimary)
            Text(task.prompt, fontSize = 11.sp, fontFamily = ArkSansFamily, color = palette.textSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun RoomMessageRow(
    message: SyncedRoomMessage,
    members: List<SyncedRoomMember>,
    onSendConclusion: (() -> Unit)? = null,
    conclusionSent: Boolean = false
) {
    val palette = ArkColors.current
    if (message.notice == true) {
        Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Text(
                text = message.text,
                fontSize = 11.sp,
                fontFamily = ArkSansFamily,
                color = palette.textSecondary,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.subtleFill)
                    .padding(horizontal = 12.dp, vertical = 5.dp)
            )
        }
        return
    }

    val authorMember = members.firstOrNull { it.botId == message.authorBotId }
    val shape = RoundedCornerShape(
        topStart = 16.dp,
        topEnd = 16.dp,
        bottomStart = if (message.isUser) 16.dp else 5.dp,
        bottomEnd = if (message.isUser) 5.dp else 16.dp
    )
    val cleanText = message.text.replace(Regex("^\\s*\\[FINAL\\]\\s*", RegexOption.IGNORE_CASE), "")

    Row(
        horizontalArrangement = if (message.isUser) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.Top,
        modifier = Modifier.fillMaxWidth()
    ) {
        if (!message.isUser) {
            if (authorMember != null) {
                RoomMemberAvatar(member = authorMember, size = 28.dp)
            } else {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier.size(28.dp).clip(RoundedCornerShape(9.dp)).background(palette.subtleFill)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Build,
                        contentDescription = null,
                        tint = palette.textSecondary,
                        modifier = Modifier.size(13.dp)
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
        }
        Column(
            horizontalAlignment = if (message.isUser) Alignment.End else Alignment.Start,
            verticalArrangement = Arrangement.spacedBy(5.dp),
            modifier = Modifier.widthIn(max = 300.dp)
        ) {
            if (!message.isUser) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(message.author, fontSize = 11.5.sp, fontFamily = ArkSansFamily, fontWeight = FontWeight.SemiBold, color = palette.textSecondary)
                    authorMember?.platform?.let { PlatformBadgePill(platform = it) }
                    if (message.final == true) {
                        Text(
                            text = tr("最终结论"),
                            fontSize = 9.5.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.emerald,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(palette.emerald.copy(alpha = 0.12f))
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    }
                }
            }
            message.media?.forEach { part ->
                val img = decodeBase64Image(part.path)
                if (img != null) {
                    androidx.compose.foundation.Image(
                        bitmap = img,
                        contentDescription = part.name,
                        modifier = Modifier
                            .widthIn(max = 220.dp)
                            .heightIn(max = 220.dp)
                            .clip(RoundedCornerShape(12.dp))
                    )
                } else if (!part.name.isNullOrEmpty()) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.AttachFile,
                            contentDescription = null,
                            tint = palette.textSecondary,
                            modifier = Modifier.size(12.dp)
                        )
                        Text(part.name, fontSize = 11.sp, fontFamily = ArkSansFamily, color = palette.textSecondary)
                    }
                }
            }
            if (cleanText.isNotEmpty()) {
                Text(
                    text = remember(cleanText) { renderMarkdown(cleanText) },
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                    fontFamily = ArkSansFamily,
                    color = if (message.isUser) palette.onInk else palette.textPrimary,
                    modifier = Modifier
                        .clip(shape)
                        .background(if (message.isUser) palette.ink else palette.surface)
                        .border(
                            0.9.dp,
                            if (message.final == true) palette.emerald.copy(alpha = 0.45f)
                            else if (message.isUser) Color.Transparent else palette.hairline,
                            shape
                        )
                        .padding(horizontal = 12.dp, vertical = 9.dp)
                )
            }
            if (!message.error.isNullOrEmpty()) {
                Text(tr(message.error!!), fontSize = 11.sp, fontFamily = ArkSansFamily, color = palette.rose)
            } else if (message.isUser && message.delivery == "sending") {
                Text(tr("发送中"), fontSize = 10.sp, fontFamily = ArkMonoFamily, color = palette.textTertiary)
            }
            if (!message.references.isNullOrEmpty()) {
                RoomMessageReferences(references = message.references!!)
            }
            if (onSendConclusion != null || conclusionSent) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(if (conclusionSent) palette.emerald.copy(alpha = 0.12f) else palette.subtleFill)
                        .then(if (onSendConclusion != null && !conclusionSent) Modifier.clickable { onSendConclusion() } else Modifier)
                        .padding(horizontal = 9.dp, vertical = 4.dp)
                ) {
                    Icon(
                        imageVector = if (conclusionSent) Icons.Rounded.Check else Icons.AutoMirrored.Rounded.Reply,
                        contentDescription = null,
                        tint = if (conclusionSent) palette.emerald else palette.textSecondary,
                        modifier = Modifier.size(12.dp)
                    )
                    Text(
                        text = if (conclusionSent) tr("已发送到主群") else tr("发送结论到主群"),
                        fontSize = 10.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = if (conclusionSent) palette.emerald else palette.textSecondary
                    )
                }
            }
        }
    }
}

@Composable
private fun RoomMessageReferences(references: List<SyncedRoomReference>) {
    val palette = ArkColors.current
    var expanded by remember(references) { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier
                .clip(CircleShape)
                .background(palette.surface)
                .border(0.8.dp, palette.hairline, CircleShape)
                .clickable { expanded = !expanded }
                .padding(horizontal = 9.dp, vertical = 4.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Link,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(12.dp)
            )
            Text(
                text = tr("引用（${references.size}）"),
                fontSize = 10.5.sp,
                fontFamily = ArkSansFamily,
                fontWeight = FontWeight.SemiBold,
                color = palette.textPrimary
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = if (expanded) tr("关闭") else tr("引用"),
                tint = palette.textTertiary,
                modifier = Modifier.size(13.dp)
            )
        }
        if (expanded) {
            references.forEach { ref ->
                Column(
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.surface)
                        .border(0.8.dp, palette.hairline, RoundedCornerShape(10.dp))
                        .padding(horizontal = 9.dp, vertical = 7.dp)
                ) {
                    if (ref.label.isNotBlank()) {
                        Text(
                            text = ref.label,
                            fontSize = 11.sp,
                            fontFamily = ArkSansFamily,
                            fontWeight = FontWeight.SemiBold,
                            color = palette.accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    if (ref.text.isNotBlank()) {
                        Text(
                            text = ref.text,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                            fontFamily = ArkSansFamily,
                            color = palette.textSecondary,
                            maxLines = 6,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }
    }
}

private fun roomMemberStateLabel(state: String): String = when (state) {
    "working" -> tr("执行中")
    "waiting" -> tr("排队中")
    "done" -> tr("已完成")
    "failed" -> tr("失败")
    else -> tr("待命")
}

private fun formatShortTime(ms: Double): String {
    val date = Date(ms.toLong())
    val pattern = if (Calendar.getInstance().timeInMillis - ms.toLong() < 24 * 3600 * 1000 &&
        Calendar.getInstance().get(Calendar.DAY_OF_YEAR) == Calendar.getInstance().apply { time = date }.get(Calendar.DAY_OF_YEAR)
    ) "HH:mm" else "MM/dd"
    return SimpleDateFormat(pattern, Locale.getDefault()).format(date)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CreateRoomSheet(
    state: BotArkUiState,
    onCreate: (
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int,
        clientRequestId: String,
        onSuccess: (String) -> Unit,
        onError: (String) -> Unit
    ) -> Unit,
    onDismiss: () -> Unit
) {
    val palette = ArkColors.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val eligibleBots = state.eligibleRoomBots
    val creating = state.creatingRoom

    var title by remember { mutableStateOf("") }
    var goal by remember { mutableStateOf("") }
    var selectedIds by remember { mutableStateOf<List<String>>(emptyList()) }
    var mode by remember { mutableStateOf(CreateRoomRequest.MODE_AUTO) }
    var turnLimit by remember { mutableStateOf(CreateRoomRequest.DEFAULT_TURN_LIMIT) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val requestTracker = remember { RoomCreateRequestTracker() }

    LaunchedEffect(eligibleBots.map { it.id }) {
        val available = eligibleBots.mapTo(hashSetOf()) { it.id }
        selectedIds = selectedIds.filter { it in available }
    }

    val selectedNames = selectedIds.mapNotNull { id -> eligibleBots.firstOrNull { it.id == id }?.name }
    val titlePlaceholder = if (selectedNames.size >= 2) {
        tr("群聊名称（默认：${selectedNames.joinToString(" · ")}）")
    } else {
        tr("群聊名称（选填）")
    }
    val canSubmit = !creating && selectedIds.size >= CreateRoomRequest.MIN_MEMBERS

    ModalBottomSheet(
        onDismissRequest = { if (!creating) onDismiss() },
        sheetState = sheetState,
        containerColor = palette.canvas
    ) {
        Column(
            verticalArrangement = Arrangement.spacedBy(14.dp),
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp)
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = tr("新建协作群"),
                    fontSize = 20.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.4).sp,
                    color = palette.textPrimary
                )
                Text(
                    text = tr("在已配对的电脑端创建协作群，立即接续多智能体讨论。"),
                    fontSize = 12.5.sp,
                    fontFamily = ArkSansFamily,
                    color = palette.textSecondary
                )
            }

            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                enabled = !creating,
                singleLine = true,
                placeholder = { Text(titlePlaceholder, fontFamily = ArkSansFamily, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                shape = RoundedCornerShape(13.dp),
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = goal,
                onValueChange = { goal = it },
                enabled = !creating,
                minLines = 2,
                maxLines = 4,
                placeholder = { Text(tr("任务目标或首条消息（选填，填写后立即开始协作）"), fontFamily = ArkSansFamily) },
                shape = RoundedCornerShape(13.dp),
                modifier = Modifier.fillMaxWidth()
            )

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = tr("选择 ${CreateRoomRequest.MIN_MEMBERS}–${CreateRoomRequest.MAX_MEMBERS} 位成员"),
                        fontSize = 12.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textSecondary
                    )
                    Spacer(Modifier.weight(1f))
                    Text(
                        text = "${selectedIds.size} / ${CreateRoomRequest.MAX_MEMBERS}",
                        fontSize = 11.5.sp,
                        fontFamily = ArkMonoFamily,
                        color = palette.textSecondary
                    )
                }

                if (eligibleBots.isEmpty()) {
                    Text(
                        text = tr("暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Today Bot 暂不支持协作群聊）。"),
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                        fontFamily = ArkSansFamily,
                        color = palette.textSecondary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(palette.surface)
                            .padding(14.dp)
                    )
                } else {
                    eligibleBots.forEach { bot ->
                        val orderIndex = selectedIds.indexOf(bot.id)
                        val checked = orderIndex >= 0
                        val maxReached = !checked && selectedIds.size >= CreateRoomRequest.MAX_MEMBERS
                        val account = state.snapshot.accounts[bot.activeAccountId]
                        val subtitle = buildList {
                            add(bot.platformId.shortLabel)
                            if (!account?.handle.isNullOrEmpty()) add(account!!.handle)
                            add(connectionStatusLabel(state.status(bot)))
                        }.joinToString(" · ")

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(palette.surface)
                                .border(
                                    0.9.dp,
                                    if (checked) palette.accent.copy(alpha = 0.55f) else palette.hairline,
                                    RoundedCornerShape(14.dp)
                                )
                                .clickable(enabled = !creating && !maxReached) {
                                    errorMessage = null
                                    selectedIds = if (checked) {
                                        selectedIds.filterNot { it == bot.id }
                                    } else {
                                        selectedIds + bot.id
                                    }
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp)
                        ) {
                            Box(
                                contentAlignment = Alignment.Center,
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(bot.platformId.brandColor().copy(alpha = 0.12f))
                            ) {
                                PlatformIcon(platform = bot.platformId, size = 22.dp)
                            }
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = bot.name,
                                    fontSize = 13.5.sp,
                                    fontFamily = ArkSansFamily,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (maxReached) palette.textSecondary else palette.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = subtitle,
                                    fontSize = 11.sp,
                                    fontFamily = ArkSansFamily,
                                    color = palette.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (checked) {
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .size(22.dp)
                                        .clip(CircleShape)
                                        .background(palette.ink)
                                ) {
                                    Text(
                                        text = "${orderIndex + 1}",
                                        fontSize = 11.sp,
                                        fontFamily = ArkSansFamily,
                                        fontWeight = FontWeight.SemiBold,
                                        color = palette.onInk
                                    )
                                }
                            } else {
                                Box(
                                    modifier = Modifier
                                        .size(20.dp)
                                        .border(1.2.dp, palette.hairline, CircleShape)
                                )
                            }
                        }
                    }
                }
            }

            Column(
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.surface)
                    .border(0.8.dp, palette.hairline, RoundedCornerShape(14.dp))
                    .padding(14.dp)
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                    listOf(
                        CreateRoomRequest.MODE_AUTO to tr("自动接力"),
                        CreateRoomRequest.MODE_MANUAL to tr("手动 @")
                    ).forEach { (value, label) ->
                        val selected = mode == value
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (selected) palette.ink else palette.subtleFill)
                                .clickable(enabled = !creating) { mode = value }
                                .padding(vertical = 9.dp)
                        ) {
                            Text(
                                text = label,
                                fontSize = 12.5.sp,
                                fontFamily = ArkSansFamily,
                                fontWeight = FontWeight.Medium,
                                color = if (selected) palette.onInk else palette.textPrimary
                            )
                        }
                    }
                }

                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = tr("轮数上限：$turnLimit 轮"),
                        fontSize = 13.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.Medium,
                        color = palette.textPrimary
                    )
                    Spacer(Modifier.weight(1f))
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(palette.subtleFill)
                            .clickable(enabled = !creating && turnLimit > CreateRoomRequest.MIN_TURN_LIMIT) {
                                turnLimit = (turnLimit - 1).coerceAtLeast(CreateRoomRequest.MIN_TURN_LIMIT)
                            }
                    ) {
                        Text("−", fontSize = 16.sp, fontFamily = ArkSansFamily, color = palette.textPrimary)
                    }
                    Spacer(Modifier.width(10.dp))
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(palette.subtleFill)
                            .clickable(enabled = !creating && turnLimit < CreateRoomRequest.MAX_TURN_LIMIT) {
                                turnLimit = (turnLimit + 1).coerceAtMost(CreateRoomRequest.MAX_TURN_LIMIT)
                            }
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = tr("增加轮数"),
                            tint = palette.textPrimary,
                            modifier = Modifier.size(15.dp)
                        )
                    }
                }
            }

            errorMessage?.takeIf { it.isNotEmpty() }?.let { message ->
                Text(
                    text = message,
                    fontSize = 12.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.Medium,
                    color = palette.rose
                )
            }

            Row(
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp)
                    .clip(CircleShape)
                    .background(if (canSubmit) palette.ink else palette.subtleFill)
                    .clickable(enabled = canSubmit) {
                        errorMessage = null
                        val clientRequestId = requestTracker.clientRequestId(
                            title = title,
                            goal = goal,
                            memberIds = selectedIds,
                            mode = mode,
                            turnLimit = turnLimit
                        )
                        onCreate(
                            title,
                            goal,
                            selectedIds,
                            mode,
                            turnLimit,
                            clientRequestId,
                            { _ -> },
                            { message -> errorMessage = message }
                        )
                    }
            ) {
                if (creating) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = if (canSubmit) palette.onInk else palette.textSecondary
                    )
                } else {
                    Icon(
                        imageVector = Icons.Rounded.Groups,
                        contentDescription = null,
                        tint = if (canSubmit) palette.onInk else palette.textSecondary,
                        modifier = Modifier.size(16.dp)
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    text = if (creating) tr("创建中…") else tr("创建协作群"),
                    fontSize = 14.5.sp,
                    fontFamily = ArkSansFamily,
                    fontWeight = FontWeight.SemiBold,
                    color = if (canSubmit) palette.onInk else palette.textSecondary
                )
            }
        }
    }
}

private fun connectionStatusLabel(status: ConnectionStatus): String = when (status) {
    ConnectionStatus.ONLINE -> tr("在线")
    ConnectionStatus.BUSY -> tr("运行中")
    ConnectionStatus.ATTENTION -> tr("待审批")
    ConnectionStatus.OFFLINE -> tr("离线")
    ConnectionStatus.ERROR -> tr("异常")
}
