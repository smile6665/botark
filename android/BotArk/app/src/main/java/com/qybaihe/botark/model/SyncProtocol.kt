package com.qybaihe.botark.model

import com.qybaihe.botark.tr
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.net.URI
import java.net.URLDecoder
import java.util.UUID

@Serializable
enum class PlatformId(
    val wireId: String,
    val displayName: String,
    val shortLabel: String
) {
    @SerialName("meta-muse")
    META_MUSE("meta-muse", "Meta Muse", "Muse"),

    @SerialName("grok")
    GROK("grok", "Grok Bot", "Grok"),

    @SerialName("dot")
    DOT("dot", "ChatGPT Dot", "Dot"),

    @SerialName("hark")
    HARK("hark", "Hark", "Hark"),

    @SerialName("hermes")
    HERMES("hermes", "Hermes", "Hermes"),

    @SerialName("antigravity")
    ANTIGRAVITY("antigravity", "Antigravity", "Antigravity"),

    @SerialName("cue")
    CUE("cue", "Cue (Manus)", "Cue"),

    @SerialName("orca")
    ORCA("orca", "Orca", "Orca"),

    /** DeepSeek Harness (`ds-bot`), emitted by BotArk Desktop mobile snapshots (no standalone web login). */
    @SerialName("ds-bot")
    DS_BOT("ds-bot", "Deepseek Harness", "DSH"),

    /** Today (`today`), emitted by BotArk Desktop v0.23+ mobile snapshots. */
    @SerialName("today")
    TODAY("today", "Today", "Today"),

    /**
     * Gemini / Gemini Web (`gemini`, `gemini-web`): desktop snapshots omit these
     * from companion sync today, but standalone web login and forward-compatible
     * snapshot decoding still need the wire IDs.
     */
    @SerialName("gemini")
    GEMINI("gemini", "Gemini", "Gemini"),

    @SerialName("gemini-web")
    GEMINI_WEB("gemini-web", "Gemini Web", "Gemini"),

    /** Qwen (`qwen`), emitted by BotArk Desktop when the client advertises `extended-platforms-v1`. */
    @SerialName("qwen")
    QWEN("qwen", "Qwen", "Qwen"),

    /** Doubao (`doubao`), emitted by BotArk Desktop when the client advertises `extended-platforms-v1`. */
    @SerialName("doubao")
    DOUBAO("doubao", "Doubao", "Doubao");

    // Mirrors desktop `newSession` relay handling (src/renderer/src/services/mobileSyncBridge.ts)
    // and iOS `supportsQuickNewSession`.
    val supportsQuickNewSession: Boolean
        get() = this == META_MUSE || this == GROK || this == HERMES || this == ANTIGRAVITY ||
            this == QWEN || this == DOUBAO || this == GEMINI || this == GEMINI_WEB

    // Mirrors desktop supportsCollabRooms (src/renderer/src/rooms/model.ts):
    // Today is 1-1 only and cannot join collaboration rooms; Orca, qwen,
    // doubao, gemini, and gemini-web can.
    val supportsCollabRooms: Boolean
        get() = this != TODAY

    val defaultHomeUrl: String
        get() = when (this) {
            ANTIGRAVITY -> "https://antigravity.google.com"
            META_MUSE -> "https://muse.ai"
            GROK -> "https://grok.com"
            DOT -> "https://chatgpt.com/dots"
            HARK -> "https://app.hark.com"
            CUE -> "https://cue.im"
            HERMES -> ""
            ORCA -> "https://orca.dev/docs/bots"
            DS_BOT -> ""
            TODAY -> "https://today.ai"
            GEMINI, GEMINI_WEB -> "https://gemini.google.com"
            QWEN -> "https://chat.qwen.ai"
            DOUBAO -> "https://www.doubao.com"
        }

    val standaloneSubtitle: String
        get() = when (this) {
            ANTIGRAVITY -> tr("Google 云端 Agent")
            META_MUSE -> tr("Meta 个人智能体")
            GROK -> "xAI Grok"
            DOT -> "OpenAI Dot"
            HARK -> tr("Hark 个人助手")
            CUE -> tr("Manus Cue 个人智能体")
            HERMES -> tr("开源 SSE 网关")
            ORCA -> tr("本机 / 配对主机 Orca Bot")
            DS_BOT -> tr("Deepseek Harness")
            TODAY -> "Today"
            GEMINI -> "Google Gemini"
            GEMINI_WEB -> "Gemini Web"
            QWEN -> "Alibaba Qwen"
            DOUBAO -> "ByteDance Doubao"
        }

    val standaloneTag: String
        get() = when (this) {
            HERMES -> tr("原生直连")
            // Orca is configured on the desktop and only synced to the phone.
            ORCA -> tr("桌面同步")
            else -> tr("独立登录")
        }

    companion object {
        // Standalone add-bot picker only: ORCA is deliberately excluded because
        // Orca accounts are configured on the desktop; the phone displays and
        // chats with synced Orca bots through the desktop bridge.
        val pickerOrder: List<PlatformId> = listOf(
            ANTIGRAVITY, META_MUSE, GROK, DOT, HARK, CUE, HERMES
        )
    }
}

@Serializable
enum class ConnectionStatus {
    @SerialName("online") ONLINE,
    @SerialName("busy") BUSY,
    @SerialName("attention") ATTENTION,
    @SerialName("offline") OFFLINE,
    @SerialName("error") ERROR;

    val isLive: Boolean
        get() = this == ONLINE || this == BUSY || this == ATTENTION
}

@Serializable
data class SyncedGroup(
    val id: String,
    val name: String,
    val collapsed: Boolean = false
)

@Serializable
data class SyncedAccount(
    val id: String,
    val platformId: PlatformId,
    val displayName: String = "",
    val handle: String = "",
    val status: ConnectionStatus = ConnectionStatus.OFFLINE,
    val statusDetail: String? = null
)

@Serializable
data class SyncedBot(
    val id: String,
    val platformId: PlatformId,
    val name: String,
    val avatar: String? = null,
    val avatarShape: String? = null,
    val avatarColor: String? = null,
    val emoji: String? = null,
    val groupId: String = "default",
    val pinned: Boolean? = null,
    val activeAccountId: String,
    val activeSessionId: String? = null,
    val standaloneUrl: String? = null,
    val lastActivityAt: Double = 0.0
) {
    val isStandaloneWeb: Boolean
        get() = !standaloneUrl.isNullOrBlank()
}

@Serializable
data class SyncedToolCall(
    val id: String,
    val name: String,
    val toolType: String? = null,
    val status: String,
    val summary: String? = null
)

@Serializable
data class SyncedMediaPart(
    val kind: String,
    val path: String,
    val name: String? = null,
    val mimeType: String? = null
)

@Serializable
data class MobileOutboundAttachment(
    val name: String,
    val mimeType: String,
    val dataUrl: String,
    val size: Long? = null
)

@Serializable
data class SyncedMessage(
    val id: String,
    val botId: String,
    val accountId: String = "",
    val role: String,
    val text: String = "",
    val createdAt: Double = 0.0,
    val delivery: String? = null,
    val error: String? = null,
    val tools: List<SyncedToolCall>? = null,
    val media: List<SyncedMediaPart>? = null,
    @Transient val isLocalRelayMessage: Boolean = false
) {
    val isUser: Boolean get() = role == "user"
}

@Serializable
data class SyncedApprovalOptionDetail(
    val kind: String,
    val label: String? = null,
    val labelKind: String? = null,
    val scope: String? = null,
    val opensUrl: String? = null
)

@Serializable
data class SyncedApproval(
    val id: String,
    val status: String = "pending",
    val title: String,
    val detail: String? = null,
    val approvalType: String? = null,
    val host: String? = null,
    val decisionOptions: List<String>? = null,
    val reason: String? = null,
    val hasExplicitTitle: Boolean? = null,
    val decisionOptionDetails: List<SyncedApprovalOptionDetail>? = null,
    val createdAt: Double? = null,
    val expiresAt: Double? = null
)

@Serializable
data class SyncedDecisionOption(
    val id: String,
    val label: String,
    val style: String? = null,
    val decision: String? = null,
    val scope: String? = null,
    val opensUrl: String? = null,
    val labelVariant: String? = null,
    val serviceName: String? = null
) {
    val displayLabel: String
        get() {
            val kind = decision ?: id
            val normalized = label.trim()
            return tr(when (kind) {
                "approve" -> when (normalized.lowercase()) {
                    "", "approve", "allow once" -> "批准"
                    else -> label
                }
                "reject" -> when (normalized.lowercase()) {
                    "", "reject", "deny" -> "拒绝"
                    else -> label
                }
                "allow_once" -> if (normalized != "Allow once" && normalized != "Approve") label else "允许一次"
                "allow_session" -> if (label != "Allow for this task") label else "本次任务允许"
                "allow_always" -> when {
                    labelVariant == "uploads" || label == "Always allow uploads to this site" -> "始终允许上传到此网站"
                    labelVariant == "site" || (scope == "destination_domain" && label == "Always allow this site") -> "始终允许此网站"
                    labelVariant == "item" || (scope == "entity" && label == "Always allow for this item") -> "始终允许此项目"
                    labelVariant == "connector_service" && !serviceName.isNullOrBlank() -> "始终允许所有 $serviceName 操作"
                    labelVariant == "connector_all" || (scope == "connector_all_actions" && label == "Always allow all connector actions") -> "始终允许所有连接器操作"
                    labelVariant == "always" -> "始终允许"
                    label != "Always allow" -> label
                    else -> "始终允许"
                }
                "deny" -> if (normalized != "Deny" && normalized != "Reject") label else "拒绝"
                "deny_always" -> if (label != "Always deny") label else "始终拒绝"
                "confirm" -> if (label != "Confirm") label else "确认"
                "cancel" -> if (label != "Cancel") label else "取消"
                else -> label
            })
        }
}

/** Metadata only — describes a DS Bot `request_secret` card; never carries a value. */
@Serializable
data class SyncedDecisionSecretInput(
    val requestId: String,
    val name: String,
    val kind: String,
    val delivery: String,
    val botName: String,
    val purpose: String? = null,
    val minLength: Int = 4,
    val allowsScope: Boolean = false,
    val locked: Boolean? = null,
    val readOnly: Boolean? = null
) {
    /** Locked vaults still allow Cancel; only fill/allow/replace require an unlocked writable store. */
    val canFillOrAllow: Boolean
        get() = locked != true && readOnly != true

    val canCancel: Boolean
        get() = readOnly != true
}

/** Mini App install/update approval metadata attached to a `Mini App` decision. */
@Serializable
data class SyncedMiniAppDecision(
    val appId: String = "",
    val name: String = "",
    val description: String = "",
    val digest: String = "",
    val isUpdate: Boolean = false,
    val permissions: List<String> = emptyList(),
    val codePreview: String? = null
) {
    /** Bounded preview so a misbehaving host can never blow up the card. */
    val boundedCodePreview: String?
        get() = codePreview?.take(MAX_CODE_PREVIEW_CHARS)?.takeIf { it.isNotBlank() }

    val shortDigest: String
        get() = if (digest.length <= SHORT_DIGEST_CHARS) digest else digest.take(SHORT_DIGEST_CHARS) + "…"

    companion object {
        const val MAX_CODE_PREVIEW_CHARS = 4096
        const val SHORT_DIGEST_CHARS = 12
    }
}

@Serializable
data class SyncedDecision(
    val id: String,
    val source: String,
    val botId: String? = null,
    val roomId: String? = null,
    val accountId: String = "",
    /** Raw platform wire ID kept as String so internal/future sources never fail decoding. */
    val platformId: String,
    val approvalId: String? = null,
    val title: String,
    val detail: String? = null,
    val createdAt: Double = 0.0,
    val expiresAt: Double? = null,
    val status: String = "pending",
    val resolvedOptionId: String? = null,
    val options: List<SyncedDecisionOption> = emptyList(),
    val secretInput: SyncedDecisionSecretInput? = null,
    /** Human-readable caller label (e.g. MCP client name or vault requester). */
    val callerLabel: String? = null,
    /** Human-readable source ("Dispatch MCP" | "Password Vault" | "Mini App" | "Peer Sync"). */
    val sourceName: String? = null,
    val miniApp: SyncedMiniAppDecision? = null
) {
    val platform: PlatformId?
        get() = PlatformId.entries.firstOrNull { it.wireId == platformId }

    val sourceBadge: String
        get() {
            sourceName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            return when (source) {
                "hermes" -> "Hermes"
                "muse-sentinel" -> "Muse Sentinel"
                "ds-bot-secret" -> "DS Bot"
                else -> "BotArk"
            }
        }

    fun isPending(nowMs: Double = System.currentTimeMillis().toDouble()): Boolean {
        if (status != "pending") return false
        val exp = expiresAt
        return exp == null || exp <= 0.0 || exp > nowMs
    }
}

/**
 * Which leading icon a decision card renders. Internal sources (Mini App,
 * Peer Sync, Dispatch MCP) carry a placeholder `platformId: "grok"` on the wire
 * when no bot matched, so the platform mark is used only when a bot/account
 * actually matched.
 */
enum class DecisionIconKind { PLATFORM, MINI_APP, VAULT_KEY, HUB, SHIELD }

fun SyncedDecision.iconKind(hasMatchedAccount: Boolean): DecisionIconKind {
    val source = sourceName?.trim().orEmpty()
    return when {
        miniApp != null || source.equals("Mini App", ignoreCase = true) -> DecisionIconKind.MINI_APP
        source.equals("Password Vault", ignoreCase = true) || this.source == "ds-bot-secret" ->
            DecisionIconKind.VAULT_KEY
        source.equals("Dispatch MCP", ignoreCase = true) || source.equals("Peer Sync", ignoreCase = true) ->
            DecisionIconKind.HUB
        this.source == "internal" && !hasMatchedAccount -> DecisionIconKind.SHIELD
        platform != null -> DecisionIconKind.PLATFORM
        else -> DecisionIconKind.SHIELD
    }
}

sealed interface DecisionCardFeedback {
    data class Resolved(val optionLabel: String) : DecisionCardFeedback
    data object AlreadyResolved : DecisionCardFeedback
    data object Expired : DecisionCardFeedback
    data class Failed(val message: String) : DecisionCardFeedback
}

@Serializable
data class SyncedRoomMember(
    val botId: String,
    val name: String,
    /** Raw platform wire ID kept as String so unknown platforms never break snapshot decoding. */
    val platformId: String? = null,
    val role: String = "member",
    val state: String = "idle",
    val detail: String? = null
) {
    val platform: PlatformId?
        get() = platformId?.let { id -> PlatformId.entries.firstOrNull { it.wireId == id } }
    val isCoordinator: Boolean get() = role == "coordinator"
}

@Serializable
data class SyncedRoomReference(
    val label: String = "",
    val text: String = ""
)

@Serializable
data class SyncedRoomMessage(
    val id: String,
    val author: String,
    val authorBotId: String? = null,
    val text: String = "",
    val createdAt: Double? = null,
    val notice: Boolean? = null,
    val final: Boolean? = null,
    val handoffBotIds: List<String>? = null,
    val media: List<SyncedMediaPart>? = null,
    val references: List<SyncedRoomReference>? = null,
    val delivery: String? = null,
    val error: String? = null,
    @Transient val isLocalRelayMessage: Boolean = false
) {
    val isUser: Boolean
        get() = authorBotId == null && (author == "User" || author.startsWith("Slack "))

    /** Assistant replies in a branched room can be sent back to the parent as a conclusion. */
    val isAssistantReply: Boolean
        get() = !isUser && notice != true && author != "Tool" && text.isNotBlank() && !isToolRequestText(text)

    companion object {
        // Mirrors desktop `isToolRequest` (src/renderer/src/rooms/toolRequests.ts).
        private val TOOL_REQUEST_REGEX = Regex("^\\s*\\[TOOL\\]", RegexOption.IGNORE_CASE)
        fun isToolRequestText(text: String): Boolean = TOOL_REQUEST_REGEX.containsMatchIn(text)
    }
}

@Serializable
data class SyncedRoomTask(
    val id: String,
    val assigneeBotId: String,
    val assigneeName: String,
    val prompt: String,
    val assignedBy: String,
    val state: String,
    val updatedAt: Double? = null
)

@Serializable
data class SyncedRoomTaskCounts(
    val open: Int = 0,
    val working: Int = 0,
    val done: Int = 0,
    val failed: Int = 0,
    val total: Int = 0
)

/** Provenance of a room branched from a parent room message (desktop #272). */
@Serializable
data class SyncedRoomBranchOrigin(
    val parentRoomId: String = "",
    val parentMessageId: String = "",
    val parentRoomTitle: String? = null,
    val branchedAt: Long = 0L
)

/** Mirrors `MobileSyncedRoomMemory` in src/shared/mobileSync.ts, with defensive defaults. */
@Serializable
data class SyncedRoomMemory(
    val coveredCount: Int = 0,
    val foldedCount: Int = 0,
    val decisions: List<String> = emptyList(),
    val artifacts: List<String> = emptyList(),
    val digest: List<String> = emptyList(),
    val archivedDecisions: List<String>? = null,
    val notes: String? = null,
    val updatedAtMs: Double = 0.0
) {
    val isEmpty: Boolean
        get() = decisions.isEmpty() && artifacts.isEmpty() && digest.isEmpty() &&
            archivedDecisions.isNullOrEmpty() && notes.isNullOrBlank()
}

/** Mirrors `MobileSyncedRoomPromptBudget` in src/shared/mobileSync.ts. */
@Serializable
data class SyncedRoomPromptBudget(
    val preset: String = "default",
    val maxChars: Int? = null,
    val memoryMaxChars: Int? = null,
    val recentWindow: Int? = null,
    val maxMessageChars: Int? = null
)

@Serializable
data class SyncedRoom(
    val id: String,
    val title: String,
    val pinned: Boolean? = null,
    val mode: String = "auto",
    val coordinatorId: String? = null,
    val goal: String = "",
    val isFinal: Boolean = false,
    val running: Boolean = false,
    val speaker: String? = null,
    val turn: Int? = null,
    val turnLimit: Int = 6,
    val error: String? = null,
    val taskCounts: SyncedRoomTaskCounts = SyncedRoomTaskCounts(),
    val members: List<SyncedRoomMember> = emptyList(),
    val tasks: List<SyncedRoomTask> = emptyList(),
    val messages: List<SyncedRoomMessage> = emptyList(),
    val liveReply: SyncedRoomMessage? = null,
    val memory: SyncedRoomMemory? = null,
    val promptBudget: SyncedRoomPromptBudget? = null,
    val branchOrigin: SyncedRoomBranchOrigin? = null,
    val updatedAtMs: Double = 0.0
)

/** Live bot/room run row mirrored from the desktop Active Runs Registry (`live-runs-v1`). */
@Serializable
data class SyncedLiveRun(
    val runId: String,
    val kind: String,
    val botId: String? = null,
    val botName: String,
    val platformId: PlatformId? = null,
    val roomId: String? = null,
    val roomTitle: String? = null,
    val phase: String,
    val startedAt: Long,
    val lastActivityAt: Long,
    val stuck: Boolean = false,
    val lastSummary: String? = null,
) {
    val isRoom: Boolean get() = kind == "room"

    val displayName: String
        get() = if (isRoom) roomTitle?.trim()?.takeIf { it.isNotEmpty() } ?: botName else botName
}

@Serializable
data class StopLiveRunApiResponse(
    val ok: Boolean = false,
    val stopped: Boolean = false,
    val code: String? = null,
    val message: String? = null
)

/** Composer prompt template served by `GET /api/mobile/v1/prompt-templates`. */
@Serializable
data class SyncedPromptTemplate(
    val id: String,
    val title: String,
    val description: String? = null,
    val trigger: String? = null,
    val category: String? = null,
    val body: String,
    val variables: List<String> = emptyList(),
    val updatedAt: Long = 0L
)

@Serializable
data class PromptTemplatesApiResponse(
    val ok: Boolean = false,
    val templates: List<SyncedPromptTemplate> = emptyList(),
    val code: String? = null,
    val message: String? = null
)

/** Transcript export payload served by `GET /api/mobile/v1/{bots|rooms}/:id/export`. */
@Serializable
data class TranscriptExportApiResponse(
    val ok: Boolean = false,
    val format: String = "",
    val filename: String = "",
    val mimeType: String = "",
    val content: String = "",
    val truncated: Boolean = false,
    val code: String? = null,
    val message: String? = null
)

@Serializable
data class WorkspaceSnapshot(
    val version: Int = 1,
    val updatedAtMs: Double = 0.0,
    val hostName: String = "",
    val selectedBotId: String? = null,
    val groups: List<SyncedGroup> = emptyList(),
    val bots: List<SyncedBot> = emptyList(),
    val accounts: Map<String, SyncedAccount> = emptyMap(),
    val messages: Map<String, List<SyncedMessage>> = emptyMap(),
    val approvals: Map<String, List<SyncedApproval>> = emptyMap(),
    val rooms: List<SyncedRoom> = emptyList(),
    val decisions: List<SyncedDecision>? = null,
    val activeRuns: List<SyncedLiveRun>? = null
) {
    companion object {
        val EMPTY = WorkspaceSnapshot()
    }

    internal fun carryingLocalRelayMessages(current: WorkspaceSnapshot): WorkspaceSnapshot {
        val previousBots = current.bots.associateBy { it.id }
        val merged = messages.toMutableMap()
        for (bot in bots) {
            val previous = previousBots[bot.id] ?: continue
            if (previous.activeAccountId != bot.activeAccountId || previous.activeSessionId != bot.activeSessionId) continue
            val received = messages[bot.id].orEmpty()
            val receivedIds = received.mapTo(hashSetOf()) { it.id }
            val pending = current.messages[bot.id].orEmpty().filter { it.isLocalRelayMessage && it.id !in receivedIds }
            if (pending.isNotEmpty()) merged[bot.id] = received + pending
        }
        val previousRooms = current.rooms.associateBy { it.id }
        val mergedRooms = rooms.map { room ->
            val prev = previousRooms[room.id] ?: return@map room
            val receivedIds = room.messages.mapTo(hashSetOf()) { it.id }
            val pending = prev.messages.filter { it.isLocalRelayMessage && it.id !in receivedIds }
            if (pending.isEmpty()) room else room.copy(messages = room.messages + pending)
        }
        return copy(messages = merged, rooms = mergedRooms)
    }

    internal fun withoutLocalRelayMessages() =
        copy(
            messages = messages.mapValues { (_, list) -> list.filterNot { it.isLocalRelayMessage } },
            rooms = rooms.map { room -> room.copy(messages = room.messages.filterNot { it.isLocalRelayMessage }) }
        )
}

@Serializable
data class DirectHermesCredential(
    val accountId: String,
    val botId: String? = null,
    val botName: String? = null,
    val baseUrl: String,
    val apiKey: String? = null,
    val model: String? = null,
    val displayName: String? = null
)

const val MOBILE_CAP_ORCA_PLATFORM = "orca-platform-v1"
const val MOBILE_CAP_ROOM_CREATE = "room-create-v1"
const val MOBILE_CAP_DECISIONS = "decisions-v1"
const val MOBILE_CAP_SECRET_INPUT = "secret-input-v1"
const val MOBILE_CAP_EXTENDED_PLATFORMS = "extended-platforms-v1"
const val MOBILE_CAP_ROOM_MEMORY = "room-memory-v1"
const val MOBILE_CAP_SNAPSHOT_PATCH = "snapshot-patch-v1"
const val MOBILE_CAP_LIVE_RUNS = "live-runs-v1"

/** Every capability this Android build advertises (HTTP `caps` query and WS `hello`). */
val MOBILE_CLIENT_CAPABILITIES: List<String> = listOf(
    MOBILE_CAP_ORCA_PLATFORM,
    MOBILE_CAP_ROOM_CREATE,
    MOBILE_CAP_DECISIONS,
    MOBILE_CAP_SECRET_INPUT,
    MOBILE_CAP_EXTENDED_PLATFORMS,
    MOBILE_CAP_ROOM_MEMORY,
    MOBILE_CAP_SNAPSHOT_PATCH,
    MOBILE_CAP_LIVE_RUNS
)

@Serializable
data class CreateRoomRequest(
    val memberIds: List<String>,
    val clientRequestId: String,
    val mode: String,
    val turnLimit: Int,
    val title: String? = null,
    val goal: String? = null
) {
    companion object {
        const val MODE_AUTO = "auto"
        const val MODE_MANUAL = "manual"
        const val MIN_MEMBERS = 2
        // Matches desktop MOBILE_ROOM_MAX_MEMBERS (src/shared/mobileSync.ts).
        const val MAX_MEMBERS = 6
        const val MIN_TURN_LIMIT = 1
        const val MAX_TURN_LIMIT = 24
        const val DEFAULT_TURN_LIMIT = 8
        const val TITLE_MAX_CHARS = 120
        const val GOAL_MAX_CHARS = 8000
    }
}

class RoomCreateRequestTracker {
    private data class FormSignature(
        val title: String,
        val goal: String,
        val memberIds: List<String>,
        val mode: String,
        val turnLimit: Int
    )

    private val idsBySignature = mutableMapOf<FormSignature, String>()

    fun clientRequestId(
        title: String,
        goal: String,
        memberIds: List<String>,
        mode: String,
        turnLimit: Int
    ): String {
        val signature = FormSignature(
            title = title.trim(),
            goal = goal.trim(),
            memberIds = memberIds.toList(),
            mode = mode,
            turnLimit = turnLimit
        )
        return idsBySignature.getOrPut(signature) { newClientRequestId() }
    }

    companion object {
        fun newClientRequestId(): String =
            "and_roomcreate_${UUID.randomUUID().toString().replace("-", "")}"
    }
}

@Serializable
data class CreateRoomApiResponse(
    val ok: Boolean = false,
    val roomId: String? = null,
    val room: SyncedRoom? = null,
    val code: String? = null,
    val message: String? = null
)

@Serializable
data class DecideDecisionRequest(
    val optionId: String,
    val clientRequestId: String,
    /** Write-only DS Bot secret value; never persisted on device. */
    val secretValue: String? = null,
    val secretScope: String? = null
)

@Serializable
data class DecideDecisionApiResponse(
    val ok: Boolean = false,
    val decisionId: String? = null,
    val optionId: String? = null,
    val status: String? = null,
    val alreadyResolved: Boolean? = null,
    val code: String? = null,
    val message: String? = null
)

class DecisionRequestTracker {
    private val idsByTarget = mutableMapOf<String, String>()

    fun clientRequestId(decisionId: String, optionId: String): String {
        val key = "$decisionId\u001F$optionId"
        return idsByTarget.getOrPut(key) { newClientRequestId() }
    }

    fun clear(decisionId: String) {
        val prefix = "$decisionId\u001F"
        idsByTarget.keys.removeAll { it.startsWith(prefix) }
    }

    companion object {
        fun newClientRequestId(): String =
            "and_decide_${UUID.randomUUID().toString().replace("-", "")}"
    }
}

data class SnapshotFetchResult(
    val snapshot: WorkspaceSnapshot,
    val capabilities: List<String>,
    val snapshotRevision: Long? = null,
    val snapshotEpoch: String? = null
)

/**
 * Sentinel default for [WorkspaceSnapshotPatch.selectedBotId]: kotlinx.serialization
 * maps both an absent key and an explicit JSON `null` to Kotlin `null` for nullable
 * properties, so a non-null sentinel distinguishes "omitted" (keep base selection)
 * from `"selectedBotId": null` (clear selection). An object is never valid on the wire.
 */
private val UNSET_SELECTED_BOT: JsonElement = JsonObject(emptyMap())

/**
 * Dirty-section delta mirroring `MobileWorkspaceSnapshotPatch` in
 * src/shared/mobileSync.ts. `selectedBotId` uses [UNSET_SELECTED_BOT] so an
 * explicit `null` (clear selection) is distinguishable from an omitted key.
 */
@Serializable
data class WorkspaceSnapshotPatch(
    val epoch: String = "",
    val baseRevision: Long = 0L,
    val revision: Long = 0L,
    val updatedAtMs: Double = 0.0,
    val selectedBotId: JsonElement = UNSET_SELECTED_BOT,
    val groups: List<SyncedGroup>? = null,
    val bots: List<SyncedBot>? = null,
    val accounts: Map<String, SyncedAccount>? = null,
    val approvals: Map<String, List<SyncedApproval>>? = null,
    val messages: WorkspaceMessagesPatch? = null,
    val rooms: WorkspaceRoomsPatch? = null,
    val decisions: List<SyncedDecision>? = null,
    val activeRuns: List<SyncedLiveRun>? = null
)

@Serializable
data class WorkspaceMessagesPatch(
    val upsert: Map<String, List<SyncedMessage>> = emptyMap(),
    val remove: List<String> = emptyList()
)

/**
 * Each `upsert` entry is either a full [SyncedRoom] or a partial `{id, ...changed}`
 * delta (see `MobileSyncedRoomPatch`); kept as raw [JsonObject] so partial deltas
 * merge onto the existing room instead of resetting omitted fields to defaults.
 */
@Serializable
data class WorkspaceRoomsPatch(
    val upsert: List<JsonObject> = emptyList(),
    val remove: List<String> = emptyList()
)

internal val snapshotPatchJson = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    encodeDefaults = true
    explicitNulls = false
}

private val FULL_ROOM_REQUIRED_KEYS = listOf(
    "title", "mode", "goal", "isFinal", "running", "turnLimit",
    "taskCounts", "members", "tasks", "messages", "updatedAtMs"
)

/** Mirrors `isFullSyncedRoom` in src/shared/mobileSync.ts. */
internal fun isFullSyncedRoomObject(obj: JsonObject): Boolean =
    FULL_ROOM_REQUIRED_KEYS.all { key ->
        val value = obj[key]
        value != null && value !is JsonNull
    }

/**
 * Applies a dirty-section delta immutably, mirroring `applyMobileSnapshotPatch`
 * in src/shared/mobileSync.ts. Untouched sections keep their references.
 */
fun applySnapshotPatch(
    base: WorkspaceSnapshot,
    patch: WorkspaceSnapshotPatch,
    json: Json = snapshotPatchJson
): WorkspaceSnapshot {
    var messages = base.messages
    if (patch.messages != null) {
        val next = base.messages.toMutableMap()
        for (botId in patch.messages.remove) next.remove(botId)
        for ((botId, list) in patch.messages.upsert) next[botId] = list
        messages = next
    }

    var rooms = base.rooms
    if (patch.rooms != null) {
        val removed = patch.rooms.remove.toHashSet()
        val upsertById = LinkedHashMap<String, JsonObject>()
        for (entry in patch.rooms.upsert) {
            val id = (entry["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: continue
            upsertById[id] = entry
        }
        val seen = HashSet<String>()
        val merged = ArrayList<SyncedRoom>(base.rooms.size + upsertById.size)
        for (room in base.rooms) {
            if (room.id in removed) continue
            seen.add(room.id)
            val delta = upsertById[room.id]
            if (delta == null) {
                merged.add(room)
            } else {
                merged.add(mergeRoomDelta(room, delta, json) ?: room)
            }
        }
        for ((id, delta) in upsertById) {
            if (id !in seen && id !in removed && isFullSyncedRoomObject(delta)) {
                runCatching { json.decodeFromJsonElement(SyncedRoom.serializer(), delta) }
                    .getOrNull()
                    ?.let { merged.add(it) }
            }
        }
        rooms = merged
    }

    val selectedBotId = when (val sel = patch.selectedBotId) {
        UNSET_SELECTED_BOT -> base.selectedBotId
        is JsonNull -> null
        is JsonPrimitive -> sel.contentOrNull
        else -> base.selectedBotId
    }

    return base.copy(
        updatedAtMs = patch.updatedAtMs,
        selectedBotId = selectedBotId,
        groups = patch.groups ?: base.groups,
        bots = patch.bots ?: base.bots,
        accounts = patch.accounts ?: base.accounts,
        messages = messages,
        approvals = patch.approvals ?: base.approvals,
        rooms = rooms,
        decisions = patch.decisions ?: base.decisions,
        activeRuns = patch.activeRuns ?: base.activeRuns
    )
}

private fun mergeRoomDelta(base: SyncedRoom, delta: JsonObject, json: Json): SyncedRoom? {
    if (isFullSyncedRoomObject(delta)) {
        return runCatching { json.decodeFromJsonElement(SyncedRoom.serializer(), delta) }.getOrNull()
    }
    val baseObj = runCatching { json.encodeToJsonElement(SyncedRoom.serializer(), base) as JsonObject }
        .getOrNull() ?: return null
    val merged = baseObj.toMutableMap()
    for ((key, value) in delta) {
        if (value is JsonNull) merged.remove(key) else merged[key] = value
    }
    return runCatching { json.decodeFromJsonElement(SyncedRoom.serializer(), JsonObject(merged)) }.getOrNull()
}

sealed interface SnapshotPatchOutcome {
    data class Applied(val snapshot: WorkspaceSnapshot) : SnapshotPatchOutcome
    /** Continuity broken (unknown base, revision gap, or epoch change): caller must fetch a full snapshot. */
    data object NeedsFullSnapshot : SnapshotPatchOutcome
}

/**
 * Tracks the desktop `(epoch, revision)` cursor for `snapshot-patch-v1`.
 * A full WS `snapshot` frame supplies `snapshotRevision` (and `snapshotEpoch`
 * on newer desktops). When the full frame omits the epoch, the first continuous
 * patch adopts its epoch so a later desktop restart (new epoch) is still caught.
 */
class SnapshotPatchTracker {
    var revision: Long? = null
        private set
    var epoch: String? = null
        private set

    fun onFullSnapshot(revision: Long?, epoch: String? = null) {
        this.revision = revision
        this.epoch = epoch?.takeIf { it.isNotBlank() }
    }

    fun reset() {
        revision = null
        epoch = null
    }

    fun apply(base: WorkspaceSnapshot, patch: WorkspaceSnapshotPatch): SnapshotPatchOutcome {
        val current = revision
        val knownEpoch = epoch
        val continuous = current != null &&
            patch.epoch.isNotBlank() &&
            patch.revision > patch.baseRevision &&
            patch.baseRevision == current &&
            (knownEpoch == null || knownEpoch == patch.epoch)
        if (!continuous) {
            // Drop the cursor so a stale revision is never reused; the caller re-anchors on the full snapshot.
            reset()
            return SnapshotPatchOutcome.NeedsFullSnapshot
        }
        val next = applySnapshotPatch(base, patch)
        revision = patch.revision
        epoch = patch.epoch
        return SnapshotPatchOutcome.Applied(next)
    }
}

@Serializable
data class PairedDesktopInfo(
    val deviceId: String,
    val deviceToken: String,
    val hostName: String,
    val activeHost: String,
    val candidateHosts: List<String>,
    val port: Int,
    val fingerprint: String,
    val pairedAtMs: Double,
    val serverCapabilities: List<String>? = null
)

data class PairingPayload(
    val version: Int,
    val hosts: List<String>,
    val port: Int,
    val token: String,
    val key: String,
    val name: String,
    val fp: String
) {
    companion object {
        fun parse(raw: String): PairingPayload? {
            val trimmed = raw.trim()
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            if (!uri.scheme.equals("botark", ignoreCase = true)) return null
            if (!uri.host.equals("pair", ignoreCase = true)) return null
            val rawQuery = uri.rawQuery ?: return null
            val params = mutableMapOf<String, String>()
            for (pair in rawQuery.split("&")) {
                val idx = pair.indexOf('=')
                if (idx <= 0) continue
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                params[k] = v
            }
            val hosts = (params["hosts"] ?: "")
                .split(",")
                .map { it.trim() }
                .filter { it.isNotEmpty() }
            val port = params["port"]?.toIntOrNull() ?: return null
            if (hosts.isEmpty() || port !in 1..65535) return null
            val token = params["token"]?.takeIf { it.isNotEmpty() } ?: return null
            val key = params["key"]?.takeIf { it.isNotEmpty() } ?: return null
            val version = params["v"]?.toIntOrNull() ?: 1
            val name = params["name"]?.takeIf { it.isNotEmpty() } ?: "BotArk Desktop"
            val fp = params["fp"] ?: ""
            return PairingPayload(version, hosts, port, token, key, name, fp)
        }
    }
}

@Serializable
data class PairApiResponse(
    val ok: Boolean = false,
    val message: String? = null,
    val deviceId: String? = null,
    val deviceToken: String? = null,
    val hostName: String? = null,
    val fp: String? = null,
    val snapshot: WorkspaceSnapshot? = null,
    val directCredentialsEnc: String? = null,
    val capabilities: List<String>? = null
)

@Serializable
data class OfflineSyncOuterBundle(
    val format: String = "",
    val cipher: String = "",
    val hostName: String? = null,
    val fingerprint: String? = null,
    val exportedAtMs: Double? = null,
    val payload: String = ""
)

@Serializable
data class OfflineSyncInnerPayload(
    val version: Int = 1,
    val exportedAtMs: Double = 0.0,
    val hostName: String = "",
    val snapshot: WorkspaceSnapshot = WorkspaceSnapshot.EMPTY,
    val directCredentials: List<DirectHermesCredential>? = null
)

@Serializable
data class MobileWsEnvelope(
    val type: String = "",
    val snapshot: WorkspaceSnapshot? = null,
    val snapshotRevision: Long? = null,
    val snapshotEpoch: String? = null,
    val patch: WorkspaceSnapshotPatch? = null,
    val botId: String? = null,
    val accountId: String? = null,
    val messageId: String? = null,
    val text: String? = null,
    val tools: List<SyncedToolCall>? = null,
    val media: List<SyncedMediaPart>? = null,
    val message: SyncedMessage? = null,
    val isTyping: Boolean? = null,
    val status: ConnectionStatus? = null,
    val detail: String? = null,
    val pending: List<SyncedApproval>? = null,
    val decisions: List<SyncedDecision>? = null,
    val capabilities: List<String>? = null
)

data class PendingApprovalItem(
    val accountId: String,
    val botName: String,
    val platformId: PlatformId,
    val approval: SyncedApproval
) {
    val id: String get() = "$accountId::${approval.id}"
}

sealed interface BridgeConnectionState {
    data object Unpaired : BridgeConnectionState
    data object Connecting : BridgeConnectionState
    /** HTTP snapshot succeeded, but the live WebSocket handshake is still pending or reconnecting. */
    data class Syncing(val hostName: String, val activeHost: String) : BridgeConnectionState
    data class Connected(val hostName: String, val activeHost: String) : BridgeConnectionState
    data class Offline(val hostName: String) : BridgeConnectionState

    val isBridgeConnected: Boolean
        get() = this is Connected

    val isDesktopReachable: Boolean
        get() = this is Connected || this is Syncing
}
