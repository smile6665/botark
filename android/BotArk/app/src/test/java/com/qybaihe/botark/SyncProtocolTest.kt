package com.qybaihe.botark

import com.qybaihe.botark.model.BridgeConnectionState
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.CreateRoomApiResponse
import com.qybaihe.botark.model.CreateRoomRequest
import com.qybaihe.botark.model.DecideDecisionApiResponse
import com.qybaihe.botark.model.DecisionIconKind
import com.qybaihe.botark.model.DecisionRequestTracker
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.iconKind
import com.qybaihe.botark.model.MOBILE_CAP_DECISIONS
import com.qybaihe.botark.model.MOBILE_CAP_LIVE_RUNS
import com.qybaihe.botark.model.MOBILE_CAP_ROOM_CREATE
import com.qybaihe.botark.model.MOBILE_CLIENT_CAPABILITIES
import com.qybaihe.botark.model.MobileWsEnvelope
import com.qybaihe.botark.model.PairApiResponse
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.PairingPayload
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.PromptTemplatesApiResponse
import com.qybaihe.botark.model.RoomCreateRequestTracker
import com.qybaihe.botark.model.SnapshotPatchOutcome
import com.qybaihe.botark.model.SnapshotPatchTracker
import com.qybaihe.botark.model.StopLiveRunApiResponse
import com.qybaihe.botark.model.SyncedAccount
import com.qybaihe.botark.model.SyncedApproval
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedDecision
import com.qybaihe.botark.model.SyncedDecisionOption
import com.qybaihe.botark.model.SyncedLiveRun
import com.qybaihe.botark.model.SyncedMessage
import com.qybaihe.botark.model.SyncedMiniAppDecision
import com.qybaihe.botark.model.SyncedRoom
import com.qybaihe.botark.model.SyncedRoomMember
import com.qybaihe.botark.model.SyncedRoomMessage
import com.qybaihe.botark.model.TranscriptExportApiResponse
import com.qybaihe.botark.model.WorkspaceSnapshot
import com.qybaihe.botark.model.WorkspaceSnapshotPatch
import com.qybaihe.botark.model.applySnapshotPatch
import com.qybaihe.botark.model.formatLiveRunElapsed
import com.qybaihe.botark.model.liveRunPhaseLabel
import com.qybaihe.botark.model.liveRunPhaseTone
import com.qybaihe.botark.model.sanitizeExportFilename
import com.qybaihe.botark.model.sanitizeLiveRunSummary
import com.qybaihe.botark.model.snapshotPatchJson
import com.qybaihe.botark.model.sortLiveRuns
import com.qybaihe.botark.service.DirectHermesClient
import com.qybaihe.botark.service.HermesSseParser
import com.qybaihe.botark.service.SyncCrypto
import com.qybaihe.botark.ui.screens.RoomMentionAutocomplete
import com.qybaihe.botark.viewmodel.BotArkUiState
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncProtocolTest {
    @Test
    fun desktopSnapshotReconcilesOptimisticSendById() {
        val bot = SyncedBot("bot", PlatformId.HERMES, "Fixture", activeAccountId = "account", activeSessionId = "session")
        val pending = SyncedMessage("client-id", "bot", role = "user", text = "Draft", delivery = "sending", isLocalRelayMessage = true)
        val desktop = WorkspaceSnapshot(bots = listOf(bot))
        val current = desktop.copy(messages = mapOf("bot" to listOf(pending)))

        val merged = desktop.carryingLocalRelayMessages(current)
        assertEquals(listOf(pending), merged.messages["bot"])
        assertEquals(emptyList<SyncedMessage>(), merged.withoutLocalRelayMessages().messages["bot"])

        val confirmed = pending.copy(isLocalRelayMessage = false, delivery = "failed")
        val desktopWithReceipt = desktop.copy(messages = mapOf("bot" to listOf(confirmed)))
        assertEquals(listOf(confirmed), desktopWithReceipt.carryingLocalRelayMessages(current).messages["bot"])

        val fresh = desktop.copy(bots = listOf(bot.copy(activeSessionId = "new-session")))
        assertNull(fresh.carryingLocalRelayMessages(current).messages["bot"])
    }

    @Test
    fun parseValidPairingUriWithLanAndTailscaleHosts() {
        val uri = "botark://pair?v=1&hosts=192.168.1.24,100.88.12.5&port=19472&token=abc123token&key=QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI&name=MacBook%20Pro&fp=9A12BC34"
        val payload = PairingPayload.parse(uri)
        assertNotNull(payload)
        assertEquals(1, payload!!.version)
        assertEquals(listOf("192.168.1.24", "100.88.12.5"), payload.hosts)
        assertEquals(19472, payload.port)
        assertEquals("abc123token", payload.token)
        assertEquals("MacBook Pro", payload.name)
        assertEquals("9A12BC34", payload.fp)
    }

    @Test
    fun rejectInvalidPairingUris() {
        assertNull(PairingPayload.parse("https://example.com/pair"))
        assertNull(PairingPayload.parse("botark://other?hosts=127.0.0.1&port=19472&token=x&key=y"))
        assertNull(PairingPayload.parse("botark://pair?hosts=&port=19472&token=x&key=y"))
        assertNull(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=99999&token=x&key=y"))
    }

    /**
     * Exact 3-way cross-platform vector: Node.js (`mobileSyncCrypto.ts`) <-> Swift CryptoKit <-> Kotlin JCA AES-256-GCM.
     * Key = 32 x 0x42 (base64url), IV = 12 x 0x11, Plaintext = "BotArk-Zero-Server-2026".
     */
    @Test
    fun crossPlatformNodeAesGcmDecryptionVector() {
        val keyB64Url = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"
        val nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"

        val plain = SyncCrypto.decryptAesGcmCombined(nodeCombined, keyB64Url).toString(Charsets.UTF_8)
        assertEquals("BotArk-Zero-Server-2026", plain)

        val iv = ByteArray(12) { 0x11.toByte() }
        val reEncrypted = SyncCrypto.encryptAesGcmCombined(
            "BotArk-Zero-Server-2026".toByteArray(Charsets.UTF_8),
            keyB64Url,
            iv
        )
        assertEquals(nodeCombined, reEncrypted)
    }

    @Test
    fun aesGcmRejectsWrongKey() {
        val wrongKey = SyncCrypto.encodeBase64Url(ByteArray(32) { 0x99.toByte() })
        val nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"
        assertThrows(Exception::class.java) {
            SyncCrypto.decryptAesGcmCombined(nodeCombined, wrongKey)
        }
    }

    @Test
    fun hermesSseParserHandlesCrlfAndEvents() {
        val parser = HermesSseParser()
        assertNull(parser.feedLine(": keepalive\r"))
        assertNull(parser.feedLine("event: assistant.delta\r"))
        assertNull(parser.feedLine("data: {\"delta\":\"Hello\"}\r"))
        val first = parser.feedLine("\r")
        assertEquals("assistant.delta", first?.event)
        assertEquals("{\"delta\":\"Hello\"}", first?.data)

        assertNull(parser.feedLine("event: approval.request"))
        assertNull(parser.feedLine("data: {\"request_id\":\"req_1\"}"))
        val second = parser.feedLine("")
        assertEquals("approval.request", second?.event)
        assertEquals("{\"request_id\":\"req_1\"}", second?.data)
    }

    @Test
    fun normalizeDirectHermesUrls() {
        assertEquals("http://127.0.0.1:8642", DirectHermesClient.normalizeBaseUrl("127.0.0.1:8642/v1/chat/completions"))
        assertEquals("https://hermes.ts.net:8642", DirectHermesClient.normalizeBaseUrl("https://hermes.ts.net:8642/v1/"))
    }

    @Test
    fun decodesCollaborationRoomsAndToleratesLegacySnapshotsAndUnknownPlatforms() {
        val json = Json { ignoreUnknownKeys = true }
        val legacy = json.decodeFromString<WorkspaceSnapshot>(
            """{"version":1,"updatedAtMs":1,"hostName":"Mac","groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}"""
        )
        assertEquals(emptyList<SyncedRoom>(), legacy.rooms)

        val decoded = json.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "rooms": [{
                "id": "room_1",
                "title": "发布评审",
                "mode": "auto",
                "coordinatorId": "bot_grok",
                "goal": "请审阅发布方案",
                "running": true,
                "speaker": "Grok 研究员",
                "turn": 2,
                "turnLimit": 8,
                "taskCounts": {"open": 1, "working": 1, "done": 1, "failed": 0, "total": 2},
                "members": [
                  {"botId": "bot_grok", "name": "Grok 研究员", "platformId": "grok", "role": "coordinator", "state": "working"},
                  {"botId": "bot_future", "name": "Future 成员", "platformId": "future-platform", "role": "member", "state": "done"}
                ],
                "messages": [{"id": "m1", "author": "User", "text": "@Grok 研究员 请审阅"}]
              }]
            }
            """.trimIndent()
        )
        val room = decoded.rooms.first()
        assertEquals("发布评审", room.title)
        assertEquals(PlatformId.GROK, room.members[0].platform)
        assertNull(room.members[1].platform)
        assertEquals("future-platform", room.members[1].platformId)
        assertEquals(1, room.taskCounts.working)
    }

    @Test
    fun decodesDesktopAndStandalonePlatformWireIds() {
        val json = Json { ignoreUnknownKeys = true }
        val snapshot = json.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "bots": [
                {"id": "b_ds", "platformId": "ds-bot", "name": "DSH", "activeAccountId": "a_ds"},
                {"id": "b_today", "platformId": "today", "name": "Today", "activeAccountId": "a_today"},
                {"id": "b_gem", "platformId": "gemini", "name": "Gemini", "activeAccountId": "a_gem"},
                {"id": "b_gemw", "platformId": "gemini-web", "name": "Gemini Web", "activeAccountId": "a_gemw"}
              ],
              "accounts": {},
              "messages": {},
              "approvals": {}
            }
            """.trimIndent()
        )
        assertEquals(
            listOf(PlatformId.DS_BOT, PlatformId.TODAY, PlatformId.GEMINI, PlatformId.GEMINI_WEB),
            snapshot.bots.map { it.platformId }
        )
        assertEquals("", PlatformId.DS_BOT.defaultHomeUrl)
        assertEquals("https://today.ai", PlatformId.TODAY.defaultHomeUrl)
        assertEquals("https://gemini.google.com", PlatformId.GEMINI_WEB.defaultHomeUrl)
        // These wire IDs come from desktop snapshots or standalone web login, not the add-bot picker.
        assertEquals(
            listOf(PlatformId.ANTIGRAVITY, PlatformId.META_MUSE, PlatformId.GROK, PlatformId.DOT, PlatformId.HARK, PlatformId.CUE, PlatformId.HERMES),
            PlatformId.pickerOrder
        )
    }

    @Test
    fun decodesOrcaBotAccountAndRoomMember() {
        val json = Json { ignoreUnknownKeys = true }
        val decoded = json.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "bots": [{
                "id": "bot_orca",
                "platformId": "orca",
                "name": "Orcy",
                "activeAccountId": "acc_orca",
                "activeSessionId": "home"
              }],
              "accounts": {
                "acc_orca": {
                  "id": "acc_orca",
                  "platformId": "orca",
                  "displayName": "Orcy",
                  "handle": "mini",
                  "status": "online"
                }
              },
              "rooms": [{
                "id": "room_orca",
                "title": "Orca 评审",
                "members": [
                  {"botId": "bot_orca", "name": "Orcy", "platformId": "orca", "role": "member", "state": "idle"}
                ]
              }]
            }
            """.trimIndent()
        )
        assertEquals(PlatformId.ORCA, decoded.bots.first().platformId)
        assertEquals("Orca", decoded.bots.first().platformId.displayName)
        assertEquals(PlatformId.ORCA, decoded.accounts["acc_orca"]?.platformId)
        assertEquals(PlatformId.ORCA, decoded.rooms.first().members.first().platform)
        // Orca is desktop-configured; the phone must not offer standalone creation.
        assertEquals(false, PlatformId.pickerOrder.contains(PlatformId.ORCA))
    }

    @Test
    fun desktopSnapshotReconcilesOptimisticRoomSendById() {
        val pending = SyncedRoomMessage("room-client-1", "User", text = "Draft", delivery = "sending", isLocalRelayMessage = true)
        val current = WorkspaceSnapshot(rooms = listOf(SyncedRoom("room_1", "评审", messages = listOf(pending))))
        val incoming = WorkspaceSnapshot(rooms = listOf(SyncedRoom("room_1", "评审")))
        assertEquals(listOf(pending), incoming.carryingLocalRelayMessages(current).rooms.first().messages)
        assertEquals(emptyList<SyncedRoomMessage>(), incoming.withoutLocalRelayMessages().rooms.first().messages)
    }

    @Test
    fun roomMentionAutocompleteMatchesAndInsertsMember() {
        val members = listOf(
            SyncedRoomMember("b1", "Grok 研究员", platformId = "grok", role = "coordinator"),
            SyncedRoomMember("b2", "Muse 审阅", platformId = "meta-muse")
        )
        assertNull(RoomMentionAutocomplete.activeQuery("email@example.com"))
        assertNull(RoomMentionAutocomplete.activeQuery("你好 @Grok 研究员 请"))
        assertEquals("", RoomMentionAutocomplete.activeQuery("请 @"))
        assertEquals("gr", RoomMentionAutocomplete.activeQuery("请 @gr"))
        assertEquals(listOf("b1"), RoomMentionAutocomplete.matchingMembers("gr", members).map { it.botId })
        assertEquals("请 @Grok 研究员 ", RoomMentionAutocomplete.insertMention(members[0], "请 @gr"))
    }

    @Test
    fun decodesRoomCreateCapabilitiesAndToleratesLegacyPayloads() {
        val json = Json { ignoreUnknownKeys = true }
        val legacyPair = json.decodeFromString<PairApiResponse>(
            """{"ok":true,"deviceId":"and_1","deviceToken":"tok","hostName":"Old Mac"}"""
        )
        assertNull(legacyPair.capabilities)
        val updatedPair = json.decodeFromString<PairApiResponse>(
            """{"ok":true,"deviceId":"and_1","deviceToken":"tok","capabilities":["room-create-v1"]}"""
        )
        assertEquals(listOf("room-create-v1"), updatedPair.capabilities)

        val legacyWs = json.decodeFromString<MobileWsEnvelope>("""{"type":"snapshot"}""")
        assertNull(legacyWs.capabilities)
        val updatedWs = json.decodeFromString<MobileWsEnvelope>(
            """{"type":"snapshot","capabilities":["room-create-v1"]}"""
        )
        assertEquals(listOf("room-create-v1"), updatedWs.capabilities)

        val legacyDesktop = json.decodeFromString<PairedDesktopInfo>(
            """{"deviceId":"and_1","deviceToken":"tok","hostName":"Mac","activeHost":"127.0.0.1","candidateHosts":["127.0.0.1"],"port":19472,"fingerprint":"AA","pairedAtMs":1.0}"""
        )
        assertNull(legacyDesktop.serverCapabilities)

        val error = json.decodeFromString<CreateRoomApiResponse>(
            """{"ok":false,"code":"bot_offline","message":"Muse is not connected on the desktop"}"""
        )
        assertFalse(error.ok)
        assertNull(error.roomId)
        assertEquals("bot_offline", error.code)
    }

    @Test
    fun roomEligibilityAndValidationFollowDesktopRules() {
        // Mirrors desktop supportsCollabRooms: only Today is 1-1 only.
        PlatformId.entries.forEach { platform ->
            assertEquals(
                platform != PlatformId.TODAY,
                platform.supportsCollabRooms
            )
        }
        // Matches desktop MOBILE_ROOM_MAX_MEMBERS.
        assertEquals(6, CreateRoomRequest.MAX_MEMBERS)

        val snapshot = WorkspaceSnapshot(
            bots = listOf(
                SyncedBot("bot_grok", PlatformId.GROK, "Grok", activeAccountId = "acc_grok"),
                SyncedBot("bot_muse", PlatformId.META_MUSE, "Muse", activeAccountId = "acc_muse"),
                SyncedBot("bot_orca", PlatformId.ORCA, "Orcy", activeAccountId = "acc_orca"),
                SyncedBot("bot_today", PlatformId.TODAY, "Today", activeAccountId = "acc_today"),
                SyncedBot("bot_hark", PlatformId.HARK, "Hark Offline", activeAccountId = "acc_hark"),
                SyncedBot("bot_and_local", PlatformId.GROK, "Local Web", activeAccountId = "acc_grok", standaloneUrl = "https://grok.com")
            ),
            accounts = mapOf(
                "acc_grok" to SyncedAccount("acc_grok", PlatformId.GROK, status = ConnectionStatus.ONLINE),
                "acc_muse" to SyncedAccount("acc_muse", PlatformId.META_MUSE, status = ConnectionStatus.BUSY),
                "acc_orca" to SyncedAccount("acc_orca", PlatformId.ORCA, status = ConnectionStatus.ONLINE),
                "acc_today" to SyncedAccount("acc_today", PlatformId.TODAY, status = ConnectionStatus.ONLINE),
                "acc_hark" to SyncedAccount("acc_hark", PlatformId.HARK, status = ConnectionStatus.OFFLINE)
            )
        )
        val connectedState = BotArkUiState(
            snapshot = snapshot,
            connectionState = BridgeConnectionState.Connected("Mac", "127.0.0.1"),
            desktopCapabilities = setOf(MOBILE_CAP_ROOM_CREATE)
        )
        assertTrue(connectedState.canCreateRooms)
        assertEquals(listOf("bot_grok", "bot_muse", "bot_orca"), connectedState.eligibleRoomBots.map { it.id })
        assertFalse(connectedState.copy(desktopCapabilities = emptySet()).canCreateRooms)
        assertFalse(
            connectedState.copy(connectionState = BridgeConnectionState.Offline("Mac")).canCreateRooms
        )

        val hermesBot = SyncedBot("bot_hermes", PlatformId.HERMES, "Phone Hermes", activeAccountId = "acc_hermes")
        val withDirectCred = connectedState.copy(
            snapshot = snapshot.copy(bots = listOf(hermesBot)),
            directHermesCredentials = listOf(DirectHermesCredential(accountId = "acc_hermes", baseUrl = "http://127.0.0.1:8642"))
        )
        assertTrue(withDirectCred.eligibleRoomBots.isEmpty())

        assertNotNull(BotArkUiState.validateRoomCreation("", "", listOf("b1"), 8))
        assertNotNull(BotArkUiState.validateRoomCreation("", "", listOf("b1", "b2", "b3", "b4", "b5", "b6", "b7"), 8))
        assertNull(BotArkUiState.validateRoomCreation("", "", listOf("b1", "b2", "b3", "b4", "b5", "b6"), 8))
        assertNotNull(BotArkUiState.validateRoomCreation("", "", listOf("b1", "b1"), 8))
        assertNotNull(BotArkUiState.validateRoomCreation("a".repeat(121), "", listOf("b1", "b2"), 8))
        assertNotNull(BotArkUiState.validateRoomCreation("", "g".repeat(8001), listOf("b1", "b2"), 8))
        assertNotNull(BotArkUiState.validateRoomCreation("", "", listOf("b1", "b2"), 0))
        assertNotNull(BotArkUiState.validateRoomCreation("", "", listOf("b1", "b2"), 25))
        assertNull(BotArkUiState.validateRoomCreation("评审", "开始", listOf("b1", "b2"), 8))
    }

    @Test
    fun roomCreateRequestTrackerReusesIdAcrossRetriesAndRotatesOnFormChange() {
        val tracker = RoomCreateRequestTracker()
        val members = mutableListOf("b1", "b2")
        val first = tracker.clientRequestId("  评审  ", "  开始  ", members, CreateRoomRequest.MODE_AUTO, 8)
        assertTrue(first.startsWith("and_roomcreate_"))

        members[0] = "mutated"
        assertEquals(
            first,
            tracker.clientRequestId("评审", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 8)
        )
        assertNotEquals(
            first,
            tracker.clientRequestId("新标题", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 8)
        )
        assertNotEquals(
            first,
            tracker.clientRequestId("评审", "新目标", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 8)
        )
        assertNotEquals(
            first,
            tracker.clientRequestId("评审", "开始", listOf("b2", "b1"), CreateRoomRequest.MODE_AUTO, 8)
        )
        assertNotEquals(
            first,
            tracker.clientRequestId("评审", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_MANUAL, 8)
        )
        assertNotEquals(
            first,
            tracker.clientRequestId("评审", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 6)
        )
        assertEquals(
            first,
            tracker.clientRequestId("评审", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 8)
        )

        val reopenedSheet = RoomCreateRequestTracker()
        assertNotEquals(
            first,
            reopenedSheet.clientRequestId("评审", "开始", listOf("b1", "b2"), CreateRoomRequest.MODE_AUTO, 8)
        )
    }

    @Test
    fun decisionsCapabilityDecodesUnifiedDecisionsAndToleratesLegacySnapshots() {
        val json = Json { ignoreUnknownKeys = true }
        val legacyRaw = """
            {"version":1,"updatedAtMs":1,"hostName":"Mac","approvals":{"acc_1":[{"id":"a1","title":"Allow?"}]}}
        """.trimIndent()
        val legacy = json.decodeFromString<WorkspaceSnapshot>(legacyRaw)
        assertNull(legacy.decisions)
        assertNull(legacy.approvals["acc_1"]?.first()?.decisionOptionDetails)

        val decisionsRaw = """
            {
              "version": 1,
              "updatedAtMs": 100,
              "hostName": "Mac",
              "approvals": {
                "acc_m1": [{
                  "id": "appr_1", "status": "pending", "title": "Share?",
                  "hasExplicitTitle": true, "createdAt": 90,
                  "decisionOptionDetails": [{"kind": "allow_always", "scope": "destination_domain"}]
                }]
              },
              "decisions": [
                {
                  "id": "muse-sentinel:acc_m1:appr_1", "source": "muse-sentinel",
                  "botId": "bot_m1", "accountId": "acc_m1", "platformId": "meta-muse",
                  "title": "Share?", "createdAt": 90, "expiresAt": 9999999999999, "status": "pending",
                  "options": [
                    {"id": "allow_always:destination_domain", "label": "Always allow this site", "style": "primary", "decision": "allow_always", "scope": "destination_domain"},
                    {"id": "deny", "label": "Deny", "style": "danger", "decision": "deny"}
                  ]
                },
                {
                  "id": "internal:future:1", "source": "internal", "accountId": "", "platformId": "future-platform",
                  "title": "Confirm?", "createdAt": 10, "expiresAt": 1, "status": "pending", "options": []
                }
              ]
            }
        """.trimIndent()
        val decoded = json.decodeFromString<WorkspaceSnapshot>(decisionsRaw)
        assertEquals(2, decoded.decisions?.size)
        val first = decoded.decisions!!.first()
        assertTrue(first.isPending(nowMs = 100.0))
        assertEquals(PlatformId.META_MUSE, first.platform)
        assertEquals("Muse Sentinel", first.sourceBadge)
        assertEquals("destination_domain", first.options[0].scope)
        val second = decoded.decisions!!.last()
        assertNull(second.platform)
        assertFalse(second.isPending(nowMs = 100.0))
        assertEquals("destination_domain", decoded.approvals["acc_m1"]?.first()?.decisionOptionDetails?.first()?.scope)

        val ws = json.decodeFromString<MobileWsEnvelope>(
            """{"type":"decisions","decisions":[{"id":"hermes:acc_h:1","source":"hermes","accountId":"acc_h","platformId":"hermes","title":"Run?","createdAt":1,"status":"pending"}]}"""
        )
        assertEquals("hermes:acc_h:1", ws.decisions?.first()?.id)
    }

    @Test
    fun decisionRequestTrackerReusesIdAcrossRetriesAndGatesUiStateByCapability() {
        val tracker = DecisionRequestTracker()
        val first = tracker.clientRequestId("d1", "allow_once")
        assertTrue(first.startsWith("and_decide_"))
        assertEquals(first, tracker.clientRequestId("d1", "allow_once"))
        assertNotEquals(first, tracker.clientRequestId("d1", "deny"))
        assertNotEquals(first, tracker.clientRequestId("d2", "allow_once"))
        tracker.clear("d1")
        assertNotEquals(first, tracker.clientRequestId("d1", "allow_once"))

        val expired = jsonError("decision_expired")
        assertEquals("decision_expired", expired.code)
        assertFalse(expired.ok)

        val now = System.currentTimeMillis().toDouble()
        val snap = WorkspaceSnapshot(
            approvals = mapOf("acc_h" to listOf(SyncedApproval(id = "a1", title = "Legacy approval"))),
            decisions = listOf(
                SyncedDecision(
                    id = "hermes:acc_h:a1", source = "hermes", accountId = "acc_h", platformId = "hermes",
                    title = "Run?", createdAt = now - 1000, status = "pending",
                    options = listOf(SyncedDecisionOption(id = "allow_once", label = "Allow once", style = "primary"))
                ),
                SyncedDecision(
                    id = "hermes:acc_h:old", source = "hermes", accountId = "acc_h", platformId = "hermes",
                    title = "Old", createdAt = now - 2000, expiresAt = now - 10, status = "pending"
                )
            )
        )
        val legacyDesktopState = BotArkUiState(
            snapshot = snap,
            connectionState = BridgeConnectionState.Connected("Mac", "127.0.0.1"),
            desktopCapabilities = setOf(MOBILE_CAP_ROOM_CREATE)
        )
        assertFalse(legacyDesktopState.supportsDecisionInbox)
        assertEquals(1, legacyDesktopState.inboxBadgeCount)

        val decisionsState = legacyDesktopState.copy(
            desktopCapabilities = setOf(MOBILE_CAP_ROOM_CREATE, MOBILE_CAP_DECISIONS)
        )
        assertTrue(decisionsState.supportsDecisionInbox)
        assertEquals(listOf("hermes:acc_h:a1"), decisionsState.pendingDecisions.map { it.id })
        assertEquals(1, decisionsState.inboxBadgeCount)
    }

    @Test
    fun standalonePendingApprovalsExcludeDesktopDecisionsWhenDirectCredentialsSynced() {
        val snapshot = WorkspaceSnapshot(
            approvals = mapOf(
                "acc_desktop_hermes" to listOf(SyncedApproval(id = "req_shared", status = "pending", title = "Shared desktop approval")),
                "acc_and_hermes_local" to listOf(SyncedApproval(id = "req_local", status = "pending", title = "Phone-local approval"))
            ),
            decisions = listOf(
                SyncedDecision(
                    id = "hermes:acc_desktop_hermes:req_shared", source = "hermes",
                    accountId = "acc_desktop_hermes", platformId = "hermes", approvalId = "req_shared",
                    title = "Shared desktop approval", createdAt = 1.0, status = "pending",
                    options = listOf(SyncedDecisionOption(id = "allow_once", label = "Allow once"))
                )
            )
        )
        val state = BotArkUiState(
            snapshot = snapshot,
            directHermesCredentials = listOf(
                DirectHermesCredential(accountId = "acc_desktop_hermes", baseUrl = "http://127.0.0.1:8642"),
                DirectHermesCredential(accountId = "acc_and_hermes_local", baseUrl = "http://127.0.0.1:8643")
            ),
            connectionState = BridgeConnectionState.Connected("Mac", "127.0.0.1"),
            desktopCapabilities = setOf(MOBILE_CAP_DECISIONS)
        )
        assertEquals(listOf("hermes:acc_desktop_hermes:req_shared"), state.pendingDecisions.map { it.id })
        assertEquals(listOf("acc_and_hermes_local::req_local"), state.standalonePendingApprovals.map { it.id })
        assertEquals(2, state.inboxBadgeCount)
    }

    @Test
    fun dsBotSecretDecisionDecodesMetadataAndEncodesWriteOnlySecret() {
        val json = Json { ignoreUnknownKeys = true; encodeDefaults = false }
        val raw = """
            {
              "id": "ds-bot-secret:acc-1:req-1",
              "source": "ds-bot-secret",
              "accountId": "acc-1",
              "platformId": "ds-bot",
              "approvalId": "req-1",
              "title": "Chief needs NAS_PASSWORD",
              "createdAt": 1000.0,
              "status": "pending",
              "options": [
                {"id": "fill", "label": "Save", "style": "primary"},
                {"id": "cancel", "label": "Cancel", "style": "danger"}
              ],
              "secretInput": {
                "requestId": "req-1",
                "name": "NAS_PASSWORD",
                "kind": "fill",
                "delivery": "vault",
                "botName": "Chief",
                "purpose": "Unlock NAS",
                "minLength": 4,
                "allowsScope": true
              }
            }
        """.trimIndent()
        val decoded = json.decodeFromString<SyncedDecision>(raw)
        assertEquals(PlatformId.DS_BOT, decoded.platform)
        assertEquals("DS Bot", decoded.sourceBadge)
        assertEquals("NAS_PASSWORD", decoded.secretInput?.name)
        assertEquals(true, decoded.secretInput?.allowsScope)

        val legacy = json.decodeFromString<SyncedDecision>(
            """{"id":"d1","source":"hermes","accountId":"a","platformId":"hermes","title":"t","options":[]}"""
        )
        assertNull(legacy.secretInput)

        val encoded = json.encodeToString(
            com.qybaihe.botark.model.DecideDecisionRequest.serializer(),
            com.qybaihe.botark.model.DecideDecisionRequest(
                optionId = "fill",
                clientRequestId = "and_req_1",
                secretValue = "WriteOnlyCanary!123",
                secretScope = "bot"
            )
        )
        val roundTrip = json.decodeFromString(com.qybaihe.botark.model.DecideDecisionRequest.serializer(), encoded)
        assertEquals("fill", roundTrip.optionId)
        assertEquals("bot", roundTrip.secretScope)
        assertEquals("WriteOnlyCanary!123", roundTrip.secretValue)
        // Snapshots carry metadata only; no secret value ever enters WorkspaceSnapshot.
        val snapshot = WorkspaceSnapshot(decisions = listOf(decoded))
        assertFalse(json.encodeToString(WorkspaceSnapshot.serializer(), snapshot).contains("WriteOnlyCanary"))
        assertTrue(com.qybaihe.botark.service.DesktopBridgeClient.CAPS_QUERY.contains("secret-input-v1"))
    }

    @Test
    fun secretInputUiRequiresDesktopEchoedCapabilityAndDecodesReadOnly() {
        val json = Json { ignoreUnknownKeys = true }
        val decision = json.decodeFromString<SyncedDecision>(
            """
            {
              "id":"ds-bot-secret:acc_ds:r1","source":"ds-bot-secret","accountId":"acc_ds","platformId":"ds-bot",
              "title":"Chief needs KEY","options":[{"id":"fill","label":"Save"},{"id":"cancel","label":"Cancel"}],
              "secretInput":{"requestId":"r1","name":"KEY","kind":"fill","delivery":"vault","botName":"Chief","minLength":4,"allowsScope":true,"readOnly":true}
            }
            """.trimIndent()
        )
        assertEquals(true, decision.secretInput?.readOnly)

        val connected = BridgeConnectionState.Connected("Mac", "127.0.0.1")
        val withoutEcho = BotArkUiState(
            snapshot = WorkspaceSnapshot(decisions = listOf(decision)),
            connectionState = connected,
            desktopCapabilities = setOf(MOBILE_CAP_DECISIONS)
        )
        assertFalse(withoutEcho.supportsSecretInput)

        val withEcho = withoutEcho.copy(
            desktopCapabilities = setOf(MOBILE_CAP_DECISIONS, com.qybaihe.botark.model.MOBILE_CAP_SECRET_INPUT)
        )
        assertTrue(withEcho.supportsSecretInput)
        assertFalse(withEcho.copy(connectionState = BridgeConnectionState.Offline("Mac")).supportsSecretInput)

        val lockedMeta = decision.secretInput!!.copy(locked = true, readOnly = false)
        assertTrue(lockedMeta.canCancel)
        assertFalse(lockedMeta.canFillOrAllow)
        val readOnlyMeta = decision.secretInput!!.copy(locked = false, readOnly = true)
        assertFalse(readOnlyMeta.canCancel)
    }

    @Test
    fun decodesExtendedPlatformsQwenDoubaoGeminiAndTodayCollabRules() {
        val json = Json { ignoreUnknownKeys = true }
        val snapshot = json.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "bots": [
                {"id": "b_qwen", "platformId": "qwen", "name": "Qwen", "activeAccountId": "a_qwen"},
                {"id": "b_doubao", "platformId": "doubao", "name": "Doubao", "activeAccountId": "a_doubao"},
                {"id": "b_gem", "platformId": "gemini", "name": "Gemini", "activeAccountId": "a_gem"},
                {"id": "b_gemw", "platformId": "gemini-web", "name": "Gemini Web", "activeAccountId": "a_gemw"},
                {"id": "b_today", "platformId": "today", "name": "Today", "activeAccountId": "a_today"},
                {"id": "b_orca", "platformId": "orca", "name": "Orca", "activeAccountId": "a_orca"}
              ]
            }
            """.trimIndent()
        )
        assertEquals(
            listOf(
                PlatformId.QWEN, PlatformId.DOUBAO, PlatformId.GEMINI,
                PlatformId.GEMINI_WEB, PlatformId.TODAY, PlatformId.ORCA
            ),
            snapshot.bots.map { it.platformId }
        )
        assertEquals("qwen", PlatformId.QWEN.wireId)
        assertEquals("doubao", PlatformId.DOUBAO.wireId)
        assertTrue(PlatformId.QWEN.supportsCollabRooms)
        assertTrue(PlatformId.DOUBAO.supportsCollabRooms)
        assertTrue(PlatformId.GEMINI.supportsCollabRooms)
        assertTrue(PlatformId.GEMINI_WEB.supportsCollabRooms)
        assertFalse(PlatformId.TODAY.supportsCollabRooms)
        assertTrue(PlatformId.ORCA.supportsCollabRooms)
        assertEquals("https://chat.qwen.ai", PlatformId.QWEN.defaultHomeUrl)
        assertEquals("https://www.doubao.com", PlatformId.DOUBAO.defaultHomeUrl)
        // Extended platforms are desktop-synced; they do not enter the phone-side standalone picker.
        assertFalse(PlatformId.pickerOrder.contains(PlatformId.QWEN))
        assertFalse(PlatformId.pickerOrder.contains(PlatformId.DOUBAO))
    }

    @Test
    fun quickNewSessionMatchesDesktopAndIosPlatformSupport() {
        val expected = setOf(
            PlatformId.META_MUSE, PlatformId.GROK, PlatformId.HERMES, PlatformId.ANTIGRAVITY,
            PlatformId.QWEN, PlatformId.DOUBAO, PlatformId.GEMINI, PlatformId.GEMINI_WEB
        )
        for (platform in PlatformId.entries) {
            assertEquals(
                "supportsQuickNewSession mismatch for ${platform.wireId}",
                platform in expected,
                platform.supportsQuickNewSession
            )
        }
    }

    @Test
    fun decodesDecisionWithSourceNameCallerLabelAndMiniApp() {
        val json = Json { ignoreUnknownKeys = true }
        // Real desktop wire shape (miniAppDecisionSource.ts): internal decisions carry
        // a placeholder platformId:"grok" and empty accountId when no bot matched.
        val raw = """
            {
              "id": "miniapp:req_1",
              "source": "internal",
              "accountId": "",
              "platformId": "grok",
              "title": "Install Weather Card?",
              "createdAt": 1700000000000,
              "status": "pending",
              "callerLabel": "Claude Desktop",
              "sourceName": "Mini App",
              "futureUnknownKey": {"nested": [1, 2, 3]},
              "options": [
                {"id": "approve", "label": "Approve", "style": "primary"},
                {"id": "reject", "label": "Reject", "style": "danger"}
              ],
              "miniApp": {
                "appId": "weather-card",
                "name": "Weather Card",
                "description": "Shows a 3-day forecast",
                "digest": "sha256:0123456789abcdef0123",
                "isUpdate": true,
                "permissions": ["net:api.weather.example", "storage"],
                "codePreview": "export default () => 'hi'",
                "extraField": "ignored"
              }
            }
        """.trimIndent()
        val decoded = json.decodeFromString<SyncedDecision>(raw)
        assertEquals("Mini App", decoded.sourceName)
        assertEquals("Mini App", decoded.sourceBadge)
        assertEquals("Claude Desktop", decoded.callerLabel)
        // Placeholder wire platformId decodes as GROK, but must not drive icon or attribution.
        assertEquals(PlatformId.GROK, decoded.platform)
        assertEquals(DecisionIconKind.MINI_APP, decoded.iconKind(hasMatchedAccount = false))
        val app = decoded.miniApp
        assertNotNull(app)
        assertEquals("weather-card", app!!.appId)
        assertEquals("Weather Card", app.name)
        assertEquals(true, app.isUpdate)
        assertEquals(listOf("net:api.weather.example", "storage"), app.permissions)
        assertEquals("sha256:01234…", app.shortDigest)
        assertEquals("export default () => 'hi'", app.boundedCodePreview)

        // Unmatched internal cards attribute to their source name (never "Grok Bot") and use neutral icons.
        val emptyState = BotArkUiState(snapshot = WorkspaceSnapshot(decisions = listOf(decoded)))
        assertFalse(emptyState.hasMatchedBotOrAccount(decoded))
        assertEquals("Mini App", emptyState.botName(decoded))
        val peerSync = decoded.copy(id = "peer:1", sourceName = "Peer Sync", miniApp = null)
        assertEquals(DecisionIconKind.HUB, peerSync.iconKind(hasMatchedAccount = false))
        assertEquals("Peer Sync", emptyState.botName(peerSync))
        val dispatch = decoded.copy(id = "disp:1", sourceName = "Dispatch MCP", miniApp = null)
        assertEquals(DecisionIconKind.HUB, dispatch.iconKind(hasMatchedAccount = false))
        assertEquals("Dispatch MCP", emptyState.botName(dispatch))
        val vault = decoded.copy(id = "vault:1", sourceName = "Password Vault", miniApp = null)
        assertEquals(DecisionIconKind.VAULT_KEY, vault.iconKind(hasMatchedAccount = false))
        assertEquals("Password Vault", emptyState.botName(vault))

        // Missing sourceName falls back to the "BotArk" badge and neutral shield icon.
        val fallback = json.decodeFromString<SyncedDecision>(
            """{"id":"d2","source":"internal","accountId":"","platformId":"grok","title":"t"}"""
        )
        assertEquals("BotArk", fallback.sourceBadge)
        assertEquals("BotArk", emptyState.botName(fallback))
        assertEquals(DecisionIconKind.SHIELD, fallback.iconKind(hasMatchedAccount = false))
        assertNull(fallback.callerLabel)
        assertNull(fallback.miniApp)

        // When a real bot/account matched, the platform mark and bot name win.
        val matchedState = BotArkUiState(
            snapshot = WorkspaceSnapshot(
                bots = listOf(SyncedBot("bot_g", PlatformId.GROK, "Grok Researcher", activeAccountId = "acc_g")),
                accounts = mapOf("acc_g" to SyncedAccount("acc_g", PlatformId.GROK, displayName = "Grok Acc"))
            )
        )
        val matched = fallback.copy(accountId = "acc_g")
        assertTrue(matchedState.hasMatchedBotOrAccount(matched))
        assertEquals("Grok Researcher", matchedState.botName(matched))
        assertEquals(DecisionIconKind.PLATFORM, matched.iconKind(hasMatchedAccount = true))
        val hermes = fallback.copy(source = "hermes", accountId = "acc_h", platformId = "hermes")
        assertEquals(DecisionIconKind.PLATFORM, hermes.iconKind(hasMatchedAccount = false))
        assertEquals("Hermes", emptyState.botName(hermes))

        // Code preview is defensively bounded to 4096 chars.
        val longPreview = SyncedMiniAppDecision(appId = "x", codePreview = "a".repeat(5000))
        assertEquals(SyncedMiniAppDecision.MAX_CODE_PREVIEW_CHARS, longPreview.boundedCodePreview?.length)
    }

    @Test
    fun roomAssistantReplyExcludesToolRequestsNoticesAndUsers() {
        assertTrue(SyncedRoomMessage("m1", "Qwen", authorBotId = "b1", text = "Final answer").isAssistantReply)
        assertFalse(SyncedRoomMessage("m2", "Qwen", authorBotId = "b1", text = "[TOOL] {\"name\":\"read\",\"args\":{}}").isAssistantReply)
        assertFalse(SyncedRoomMessage("m3", "Qwen", authorBotId = "b1", text = "  [tool] {\"name\":\"x\"}").isAssistantReply)
        assertFalse(SyncedRoomMessage("m4", "User", text = "hello").isAssistantReply)
        assertFalse(SyncedRoomMessage("m5", "System", text = "joined", notice = true).isAssistantReply)
        assertFalse(SyncedRoomMessage("m6", "Tool", text = "output").isAssistantReply)
        assertFalse(SyncedRoomMessage("m7", "Qwen", authorBotId = "b1", text = "   ").isAssistantReply)
        // Mentioning [TOOL] mid-message is still a normal assistant reply.
        assertTrue(SyncedRoomMessage("m8", "Qwen", authorBotId = "b1", text = "Use [TOOL] blocks").isAssistantReply)
    }

    @Test
    fun localizesApproveAndRejectDecisionOptionLabels() {
        val approve = SyncedDecisionOption(id = "approve", label = "Approve")
        val reject = SyncedDecisionOption(id = "reject", label = "Reject")
        val custom = SyncedDecisionOption(id = "approve", label = "Publish v2")
        assertEquals(UiText.tr("批准"), approve.displayLabel)
        assertEquals(UiText.tr("拒绝"), reject.displayLabel)
        assertEquals("Publish v2", custom.displayLabel)
        assertEquals(UiText.tr("拒绝"), SyncedDecisionOption(id = "deny", label = "Deny", decision = "deny").displayLabel)
        assertEquals(UiText.tr("允许一次"), SyncedDecisionOption(id = "allow_once", label = "Allow once").displayLabel)
    }

    @Test
    fun decodesRoomReferencesBranchOriginMemoryAndPromptBudget() {
        val json = Json { ignoreUnknownKeys = true }
        val raw = """
            {
              "id": "room_branch",
              "title": "Launch · Branch",
              "mode": "manual",
              "turnLimit": 8,
              "unknownRoomKey": true,
              "branchOrigin": {
                "parentRoomId": "room_parent",
                "parentMessageId": "m_parent_1",
                "parentRoomTitle": "Launch",
                "branchedAt": 1735000000000,
                "extra": "ignored"
              },
              "memory": {
                "coveredCount": 42,
                "foldedCount": 30,
                "decisions": ["Ship on Friday"],
                "artifacts": ["docs/launch.md"],
                "digest": ["Scope agreed"],
                "archivedDecisions": ["Earlier idea"],
                "notes": "Watch QA sign-off",
                "updatedAtMs": 1735000001000
              },
              "promptBudget": {
                "preset": "custom",
                "maxChars": 48000,
                "memoryMaxChars": 4000,
                "recentWindow": 16,
                "maxMessageChars": 2000
              },
              "messages": [
                {
                  "id": "m1",
                  "author": "Qwen",
                  "authorBotId": "bot_qwen",
                  "text": "Here is the summary",
                  "references": [
                    {"label": "Spec", "text": "Launch checklist v3"},
                    {"label": "Ticket", "text": "ARK-42", "unknown": 1}
                  ]
                }
              ]
            }
        """.trimIndent()
        val room = json.decodeFromString<SyncedRoom>(raw)
        assertEquals("room_parent", room.branchOrigin?.parentRoomId)
        assertEquals("m_parent_1", room.branchOrigin?.parentMessageId)
        assertEquals("Launch", room.branchOrigin?.parentRoomTitle)
        assertEquals(1735000000000L, room.branchOrigin?.branchedAt)
        assertEquals(42, room.memory?.coveredCount)
        assertEquals(listOf("Ship on Friday"), room.memory?.decisions)
        assertEquals(listOf("docs/launch.md"), room.memory?.artifacts)
        assertEquals("Watch QA sign-off", room.memory?.notes)
        assertEquals(false, room.memory?.isEmpty)
        assertEquals("custom", room.promptBudget?.preset)
        assertEquals(48000, room.promptBudget?.maxChars)
        assertEquals(16, room.promptBudget?.recentWindow)
        val refs = room.messages.first().references
        assertEquals(2, refs?.size)
        assertEquals("Spec", refs?.get(0)?.label)
        assertEquals("Launch checklist v3", refs?.get(0)?.text)
        assertTrue(room.messages.first().isAssistantReply)

        // Legacy room without the new fields decodes with nulls and empty memory is detected.
        val legacy = json.decodeFromString<SyncedRoom>("""{"id":"r0","title":"Old"}""")
        assertNull(legacy.branchOrigin)
        assertNull(legacy.memory)
        assertNull(legacy.promptBudget)
        assertNull(legacy.messages.firstOrNull()?.references)
    }

    @Test
    fun applySnapshotPatchAppliesDirtySectionsAndRoomDeltas() {
        val json = Json { ignoreUnknownKeys = true }
        val base = WorkspaceSnapshot(
            updatedAtMs = 10.0,
            hostName = "Mac",
            selectedBotId = "bot_a",
            bots = listOf(SyncedBot("bot_a", PlatformId.QWEN, "Qwen", activeAccountId = "acc_a")),
            messages = mapOf(
                "bot_a" to listOf(SyncedMessage("m1", "bot_a", role = "user", text = "hi")),
                "bot_b" to listOf(SyncedMessage("m2", "bot_b", role = "bot", text = "old"))
            ),
            rooms = listOf(
                SyncedRoom(
                    id = "room_1",
                    title = "Parent",
                    mode = "manual",
                    turnLimit = 6,
                    messages = listOf(SyncedRoomMessage("r1", "User", text = "start"))
                )
            )
        )
        val patch = json.decodeFromString<WorkspaceSnapshotPatch>(
            """
            {
              "epoch": "msync_1",
              "baseRevision": 3,
              "revision": 4,
              "updatedAtMs": 20,
              "selectedBotId": null,
              "messages": {
                "upsert": {"bot_a": [{"id": "m3", "botId": "bot_a", "role": "bot", "text": "hello"}]},
                "remove": ["bot_b"]
              },
              "rooms": {
                "upsert": [
                  {
                    "id": "room_1",
                    "messages": [
                      {"id": "r1", "author": "User", "text": "start"},
                      {"id": "r2", "author": "Qwen", "authorBotId": "bot_a", "text": "done",
                       "references": [{"label": "Doc", "text": "spec"}]}
                    ]
                  },
                  {
                    "id": "room_2", "title": "Branch", "mode": "manual", "goal": "", "isFinal": false,
                    "running": false, "turnLimit": 8,
                    "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
                    "members": [], "tasks": [], "messages": [], "updatedAtMs": 20,
                    "branchOrigin": {"parentRoomId": "room_1", "parentMessageId": "r2", "parentRoomTitle": "Parent", "branchedAt": 20}
                  }
                ],
                "remove": []
              },
              "decisions": [{"id": "d1", "source": "internal", "platformId": "internal", "title": "Approve?"}]
            }
            """.trimIndent()
        )
        val next = applySnapshotPatch(base, patch)
        assertEquals(20.0, next.updatedAtMs, 0.0)
        assertNull(next.selectedBotId)
        assertEquals("Mac", next.hostName)
        assertEquals(base.bots, next.bots)
        assertEquals(listOf("m3"), next.messages["bot_a"]?.map { it.id })
        assertFalse(next.messages.containsKey("bot_b"))
        assertEquals(2, next.rooms.size)
        val room1 = next.rooms.first { it.id == "room_1" }
        // Partial delta preserved untouched fields (title/mode/turnLimit) and merged references.
        assertEquals("Parent", room1.title)
        assertEquals(6, room1.turnLimit)
        assertEquals(2, room1.messages.size)
        assertEquals("Doc", room1.messages[1].references?.first()?.label)
        val room2 = next.rooms.first { it.id == "room_2" }
        assertEquals("room_1", room2.branchOrigin?.parentRoomId)
        assertEquals("Parent", room2.branchOrigin?.parentRoomTitle)
        assertEquals("d1", next.decisions?.first()?.id)

        // Omitted selectedBotId keeps the base selection; partial delta for an unknown room is dropped.
        val keepSelection = applySnapshotPatch(
            base,
            WorkspaceSnapshotPatch(epoch = "e", baseRevision = 1, revision = 2, updatedAtMs = 11.0)
        )
        assertEquals("bot_a", keepSelection.selectedBotId)
        assertEquals(base.rooms, keepSelection.rooms)
    }

    @Test
    fun snapshotPatchTrackerEnforcesContinuityAndFallsBackOnMismatch() {
        val base = WorkspaceSnapshot(
            updatedAtMs = 1.0,
            rooms = listOf(SyncedRoom("room_1", "Room", updatedAtMs = 1.0))
        )
        val tracker = SnapshotPatchTracker()

        // Before any full snapshot cursor, patches cannot be trusted.
        val p1 = WorkspaceSnapshotPatch(epoch = "e1", baseRevision = 1, revision = 2, updatedAtMs = 2.0)
        assertEquals(SnapshotPatchOutcome.NeedsFullSnapshot, tracker.apply(base, p1))

        // Continuous patch after a full snapshot applies and advances the cursor.
        tracker.onFullSnapshot(revision = 1L, epoch = "e1")
        val applied = tracker.apply(base, p1)
        assertTrue(applied is SnapshotPatchOutcome.Applied)
        val afterP1 = (applied as SnapshotPatchOutcome.Applied).snapshot
        assertEquals(2.0, afterP1.updatedAtMs, 0.0)
        assertEquals(2L, tracker.revision)
        assertEquals("e1", tracker.epoch)

        // Revision gap (base 3 while at 2) -> full snapshot fallback, cursor cleared.
        val gap = WorkspaceSnapshotPatch(epoch = "e1", baseRevision = 3, revision = 4, updatedAtMs = 4.0)
        assertEquals(SnapshotPatchOutcome.NeedsFullSnapshot, tracker.apply(afterP1, gap))
        assertNull(tracker.revision)

        // Epoch mismatch (desktop restarted at same revision) -> fallback.
        tracker.onFullSnapshot(revision = 2L, epoch = "e1")
        val wrongEpoch = WorkspaceSnapshotPatch(epoch = "e2", baseRevision = 2, revision = 3, updatedAtMs = 3.0)
        assertEquals(SnapshotPatchOutcome.NeedsFullSnapshot, tracker.apply(afterP1, wrongEpoch))

        // Non-advancing revision -> fallback.
        tracker.onFullSnapshot(revision = 2L, epoch = "e1")
        val stale = WorkspaceSnapshotPatch(epoch = "e1", baseRevision = 2, revision = 2, updatedAtMs = 3.0)
        assertEquals(SnapshotPatchOutcome.NeedsFullSnapshot, tracker.apply(afterP1, stale))

        // Legacy full frame without epoch: first continuous patch adopts the epoch, later change is caught.
        tracker.onFullSnapshot(revision = 5L, epoch = null)
        val adopt = WorkspaceSnapshotPatch(epoch = "e9", baseRevision = 5, revision = 6, updatedAtMs = 6.0)
        assertTrue(tracker.apply(base, adopt) is SnapshotPatchOutcome.Applied)
        assertEquals("e9", tracker.epoch)
        val changedEpoch = WorkspaceSnapshotPatch(epoch = "e10", baseRevision = 6, revision = 7, updatedAtMs = 7.0)
        assertEquals(SnapshotPatchOutcome.NeedsFullSnapshot, tracker.apply(afterP1, changedEpoch))
    }

    @Test
    fun decodesWsSnapshotRevisionAndSnapshotPatchEnvelope() {
        val json = Json { ignoreUnknownKeys = true }
        val snapFrame = json.decodeFromString<MobileWsEnvelope>(
            """{"type":"snapshot","snapshot":{"version":1,"hostName":"Mac"},"snapshotRevision":7,"snapshotEpoch":"msync_abc","capabilities":["decisions-v1"]}"""
        )
        assertEquals(7L, snapFrame.snapshotRevision)
        assertEquals("msync_abc", snapFrame.snapshotEpoch)

        val patchFrame = json.decodeFromString<MobileWsEnvelope>(
            """{"type":"snapshot_patch","patch":{"epoch":"msync_abc","baseRevision":7,"revision":8,"updatedAtMs":99,"unknownKey":1}}"""
        )
        assertEquals("snapshot_patch", patchFrame.type)
        assertEquals("msync_abc", patchFrame.patch?.epoch)
        assertEquals(7L, patchFrame.patch?.baseRevision)
        assertEquals(8L, patchFrame.patch?.revision)

        val legacy = json.decodeFromString<MobileWsEnvelope>("""{"type":"snapshot"}""")
        assertNull(legacy.snapshotRevision)
        assertNull(legacy.patch)
    }

    @Test
    fun advertisesLiveRunsAlongsideAllEightCapabilities() {
        assertEquals(8, MOBILE_CLIENT_CAPABILITIES.size)
        assertTrue(MOBILE_CLIENT_CAPABILITIES.contains(MOBILE_CAP_LIVE_RUNS))
        assertEquals("live-runs-v1", MOBILE_CLIENT_CAPABILITIES.last())
        assertTrue(com.qybaihe.botark.service.DesktopBridgeClient.CAPS_QUERY.endsWith(",live-runs-v1"))
    }

    @Test
    fun decodesActiveRunsWhenPresentAbsentAndWithUnknownKeys() {
        val legacy = snapshotPatchJson.decodeFromString<WorkspaceSnapshot>(
            """{"version":1,"hostName":"Old Mac","bots":[],"rooms":[]}"""
        )
        assertNull(legacy.activeRuns)

        val decoded = snapshotPatchJson.decodeFromString<WorkspaceSnapshot>(
            """
            {
              "version": 1,
              "hostName": "Mac",
              "futureTopLevel": {"a": 1},
              "activeRuns": [
                {
                  "runId": "bot:bot_1:1",
                  "kind": "bot",
                  "botId": "bot_1",
                  "botName": "Qwen",
                  "platformId": "qwen",
                  "phase": "streaming",
                  "startedAt": 1700000000000,
                  "lastActivityAt": 1700000005000,
                  "stuck": false,
                  "lastSummary": "Streaming reply",
                  "accountId": "internal-should-be-ignored"
                },
                {
                  "runId": "room:room_1:bot_2:2",
                  "kind": "room",
                  "botId": "bot_2",
                  "botName": "Grok",
                  "platformId": "future-platform",
                  "roomId": "room_1",
                  "roomTitle": "Launch",
                  "phase": "waiting_approval",
                  "startedAt": 1700000001000,
                  "lastActivityAt": 1700000002000,
                  "stuck": true
                }
              ]
            }
            """.trimIndent()
        )
        val runs = decoded.activeRuns!!
        assertEquals(2, runs.size)
        assertEquals("bot:bot_1:1", runs[0].runId)
        assertFalse(runs[0].isRoom)
        assertEquals("Qwen", runs[0].displayName)
        assertEquals(PlatformId.QWEN, runs[0].platformId)
        assertEquals("Streaming reply", runs[0].lastSummary)
        // Unknown future platform coerces to null instead of failing the whole snapshot.
        assertTrue(runs[1].isRoom)
        assertNull(runs[1].platformId)
        assertEquals("Launch", runs[1].displayName)
        assertTrue(runs[1].stuck)
        assertNull(runs[1].lastSummary)

        // Room run without roomTitle falls back to botName.
        val untitled = SyncedLiveRun(
            runId = "r", kind = "room", botName = "Muse", roomId = "room_1",
            phase = "queued", startedAt = 1L, lastActivityAt = 1L
        )
        assertEquals("Muse", untitled.displayName)
    }

    @Test
    fun applySnapshotPatchUpdatesClearsAndPreservesActiveRuns() {
        val initialRun = SyncedLiveRun(
            runId = "run_1", kind = "bot", botId = "bot_a", botName = "Qwen",
            platformId = PlatformId.QWEN, phase = "connecting", startedAt = 100L, lastActivityAt = 100L
        )
        val base = WorkspaceSnapshot(hostName = "Mac", activeRuns = listOf(initialRun))

        // Omitted activeRuns keeps the base list.
        val untouched = applySnapshotPatch(
            base,
            WorkspaceSnapshotPatch(epoch = "e", baseRevision = 1, revision = 2, updatedAtMs = 2.0)
        )
        assertEquals(listOf(initialRun), untouched.activeRuns)

        // Present activeRuns replaces the list.
        val updated = applySnapshotPatch(
            base,
            snapshotPatchJson.decodeFromString<WorkspaceSnapshotPatch>(
                """
                {
                  "epoch": "e", "baseRevision": 1, "revision": 2, "updatedAtMs": 3,
                  "activeRuns": [
                    {"runId": "run_1", "kind": "bot", "botId": "bot_a", "botName": "Qwen", "platformId": "qwen",
                     "phase": "streaming", "startedAt": 100, "lastActivityAt": 150, "stuck": true, "lastSummary": "Tool: search"},
                    {"runId": "run_2", "kind": "room", "botId": "bot_b", "botName": "Doubao", "platformId": "doubao",
                     "roomId": "room_1", "roomTitle": "Spec", "phase": "waiting_tool", "startedAt": 120, "lastActivityAt": 160}
                  ]
                }
                """.trimIndent()
            )
        )
        assertEquals(listOf("run_1", "run_2"), updated.activeRuns?.map { it.runId })
        assertEquals("streaming", updated.activeRuns?.get(0)?.phase)
        assertTrue(updated.activeRuns?.get(0)?.stuck == true)
        assertEquals("Spec", updated.activeRuns?.get(1)?.roomTitle)

        // Empty list clears the section.
        val cleared = applySnapshotPatch(
            updated,
            snapshotPatchJson.decodeFromString<WorkspaceSnapshotPatch>(
                """{"epoch": "e", "baseRevision": 2, "revision": 3, "updatedAtMs": 4, "activeRuns": []}"""
            )
        )
        assertEquals(emptyList<SyncedLiveRun>(), cleared.activeRuns)
    }

    @Test
    fun decodesPromptTemplateExportAndStopRunResponses() {
        val templates = snapshotPatchJson.decodeFromString<PromptTemplatesApiResponse>(
            """
            {
              "ok": true,
              "extra": "ignored",
              "templates": [
                {
                  "id": "starter-review",
                  "title": "Code review",
                  "description": "Review a diff",
                  "trigger": "review",
                  "category": "dev",
                  "body": "Review {{file}} for {{bot}}{{cursor}}",
                  "variables": ["file"],
                  "updatedAt": 1735000000000,
                  "pinned": true
                }
              ]
            }
            """.trimIndent()
        )
        assertTrue(templates.ok)
        val t = templates.templates.single()
        assertEquals("starter-review", t.id)
        assertEquals("review", t.trigger)
        assertEquals("dev", t.category)
        assertEquals(listOf("file"), t.variables)
        assertEquals(1735000000000L, t.updatedAt)

        val export = snapshotPatchJson.decodeFromString<TranscriptExportApiResponse>(
            """{"ok":true,"format":"md","filename":"Launch.md","mimeType":"text/markdown; charset=utf-8","content":"# Launch","truncated":true,"unknown":1}"""
        )
        assertTrue(export.ok)
        assertEquals("md", export.format)
        assertEquals("Launch.md", export.filename)
        assertTrue(export.truncated)

        val stop = snapshotPatchJson.decodeFromString<StopLiveRunApiResponse>("""{"ok":true,"stopped":true}""")
        assertTrue(stop.ok && stop.stopped)
        val notFound = snapshotPatchJson.decodeFromString<StopLiveRunApiResponse>("""{"ok":false,"code":"run_not_found"}""")
        assertFalse(notFound.ok)
        assertEquals("run_not_found", notFound.code)
    }

    @Test
    fun liveRunHelpersSanitizeFormatAndSortWithoutWallClock() {
        assertNull(sanitizeLiveRunSummary(null))
        assertNull(sanitizeLiveRunSummary("   \n\t "))
        assertEquals("Tool: search api", sanitizeLiveRunSummary("  Tool:\n  search\u202e\u0007 api  "))
        // Truncates on code-point boundaries so emoji are never split into lone surrogates.
        val capped = sanitizeLiveRunSummary("🙂".repeat(20), maxChars = 5)
        assertEquals("🙂🙂🙂🙂🙂", capped)
        assertEquals(10, capped!!.length)

        assertEquals("0:00", formatLiveRunElapsed(1_000L, 500L))
        assertEquals("0:00", formatLiveRunElapsed(0L, 5_000L))
        assertEquals("0:07", formatLiveRunElapsed(1_000L, 8_999L))
        assertEquals("12:34", formatLiveRunElapsed(0L + 1L, 1L + (12 * 60 + 34) * 1000L))
        assertEquals("1:02:03", formatLiveRunElapsed(1L, 1L + (3600 + 2 * 60 + 3) * 1000L))

        val runs = listOf(
            SyncedLiveRun("c", "bot", botName = "C", phase = "streaming", startedAt = 10L, lastActivityAt = 10L),
            SyncedLiveRun("b", "bot", botName = "B", phase = "waiting_approval", startedAt = 50L, lastActivityAt = 50L),
            SyncedLiveRun("a", "bot", botName = "A", phase = "streaming", startedAt = 99L, lastActivityAt = 99L, stuck = true),
            SyncedLiveRun("d", "bot", botName = "D", phase = "retrying", startedAt = 5L, lastActivityAt = 5L),
            SyncedLiveRun("e", "bot", botName = "E", phase = "streaming", startedAt = 10L, lastActivityAt = 10L)
        )
        assertEquals(listOf("a", "b", "d", "c", "e"), sortLiveRuns(runs).map { it.runId })

        assertEquals("neutral", liveRunPhaseTone("queued"))
        assertEquals("online", liveRunPhaseTone("streaming"))
        assertEquals("attention", liveRunPhaseTone("waiting_approval"))
        assertEquals("attention", liveRunPhaseTone("retrying"))
        assertEquals("busy", liveRunPhaseTone("future_phase"))
        assertTrue(liveRunPhaseLabel("future_phase").isNotBlank())

        assertEquals("Launch.md", sanitizeExportFilename("../../etc/Launch.md", "fallback.md"))
        assertEquals("notes.json", sanitizeExportFilename("C:\\tmp\\notes.json", "fallback.md"))
        assertEquals("fallback.md", sanitizeExportFilename("...", "fallback.md"))
        assertEquals("fallback.md", sanitizeExportFilename(null, "fallback.md"))
    }

    private fun jsonError(code: String): DecideDecisionApiResponse =
        Json { ignoreUnknownKeys = true }.decodeFromString("""{"ok":false,"code":"$code","message":"err"}""")
}
