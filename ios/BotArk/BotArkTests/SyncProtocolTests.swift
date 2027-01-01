import UIKit
import XCTest
@testable import BotArk

final class SyncProtocolTests: XCTestCase {
    func testEnglishAndSimplifiedChineseAreBundled() throws {
        func localization(_ language: String) throws -> Bundle {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            return try XCTUnwrap(Bundle(path: path))
        }

        let english = try localization("en")
        let chinese = try localization("zh-Hans")
        let korean = try localization("ko")
        XCTAssertEqual(english.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "Scan to Pair")
        XCTAssertEqual(chinese.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "扫码配对")
        XCTAssertEqual(korean.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "스캔하여 페어링")
        XCTAssertEqual(korean.localizedString(forKey: "Rooms", value: nil, table: nil), "대화방")
        XCTAssertEqual(korean.localizedString(forKey: "Decision Inbox", value: nil, table: nil), "결정 보관함")

        let format = chinese.localizedString(forKey: "Agents Imported: %lld", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(format, 4), "已导入 4 个智能体")
        let koreanFormat = korean.localizedString(forKey: "Agents Imported: %lld", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(koreanFormat, 4), "에이전트 4개를 가져왔어요")
        let membersEn = english.localizedString(forKey: "%@ · %lld members", value: nil, table: nil)
        let membersZh = chinese.localizedString(forKey: "%@ · %lld members", value: nil, table: nil)
        let membersKo = korean.localizedString(forKey: "%@ · %lld members", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(membersEn, "Mac", 3), "Mac · 3 members")
        XCTAssertEqual(String.localizedStringWithFormat(membersZh, "Mac", 3), "Mac · 3 位成员")
        XCTAssertEqual(String.localizedStringWithFormat(membersKo, "Mac", 3), "Mac · 멤버 3명")
        XCTAssertEqual(
            chinese.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist"),
            "扫描 BotArk 电脑端二维码以配对设备。"
        )
        XCTAssertEqual(
            korean.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist"),
            "컴퓨터의 BotArk에서 QR 코드를 스캔해 이 기기를 페어링해요."
        )
    }

    func testStandaloneGroupFollowsLanguageWithoutRenamingUserGroups() throws {
        let en = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "en", ofType: "lproj"))))
        let zh = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "zh-Hans", ofType: "lproj"))))
        let ko = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "ko", ofType: "lproj"))))
        let ja = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "ja", ofType: "lproj"))))
        for savedName in ["Personal Agents", "个人智能体", "개인 에이전트", "パーソナルエージェント"] {
            let saved = SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: savedName)
            XCTAssertEqual(saved.displayName(in: en), "Personal Agents")
            XCTAssertEqual(saved.displayName(in: zh), "个人智能体")
            XCTAssertEqual(saved.displayName(in: ko), "개인 에이전트")
            XCTAssertEqual(saved.displayName(in: ja), "パーソナルエージェント")
        }
        XCTAssertEqual(SyncedGroup(id: "desktop-group", name: "Personal Agents").displayName(in: zh), "Personal Agents")
        XCTAssertEqual(SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: "My team").displayName(in: zh), "My team")
        XCTAssertEqual(SyncedGroup(id: "desktop-group", name: "Personal Agents").displayName(in: ko), "Personal Agents")
        XCTAssertEqual(SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: "My team").displayName(in: ko), "My team")
        XCTAssertEqual(SyncedGroup(id: "desktop-group", name: "Personal Agents").displayName(in: ja), "Personal Agents")
        XCTAssertEqual(SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: "My team").displayName(in: ja), "My team")
    }

    func testDesktopSnapshotReconcilesOptimisticSendByID() {
        let bot = SyncedBot(id: "bot", platformId: .hermes, name: "Fixture", groupId: "group",
                            activeAccountId: "account", activeSessionId: "session")
        var current = WorkspaceSnapshot.empty
        current.bots = [bot]
        var pending = SyncedMessage(id: "client-id", botId: "bot", accountId: "account", role: "user",
                                    text: "Draft", createdAt: 1, delivery: "sending")
        pending.isLocalRelayMessage = true
        current.messages = ["bot": [pending]]

        var incoming = WorkspaceSnapshot.empty
        incoming.bots = [bot]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.messages["bot"], [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = "failed"
        incoming.messages = ["bot": [confirmed]]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [confirmed])

        incoming.messages = [:]
        incoming.bots[0].activeSessionId = "new-session"
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertNil(incoming.messages["bot"])
    }

    func testParseValidPairingUriWithLanAndTailscaleHosts() {
        let uri = "botark://pair?v=1&hosts=192.168.1.24,100.88.12.5&port=19472&token=abc123token&key=QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI&name=MacBook%20Pro&fp=9A12BC34"
        let payload = PairingPayload.parse(uri)
        XCTAssertNotNil(payload)
        XCTAssertEqual(payload?.version, 1)
        XCTAssertEqual(payload?.hosts, ["192.168.1.24", "100.88.12.5"])
        XCTAssertEqual(payload?.port, 19472)
        XCTAssertEqual(payload?.token, "abc123token")
        XCTAssertEqual(payload?.name, "MacBook Pro")
        XCTAssertEqual(payload?.fp, "9A12BC34")
    }

    func testRejectInvalidPairingUris() {
        XCTAssertNil(PairingPayload.parse("https://example.com/pair"))
        XCTAssertNil(PairingPayload.parse("botark://other?hosts=127.0.0.1&port=19472&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=&port=19472&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=99999&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=19472&token=&key=y"))
    }

    /// Exact cross-platform Node.js (`mobileSyncCrypto.ts`) <-> iOS Swift CryptoKit AES-256-GCM vector.
    /// Key = 32 x 0x42 (base64url), IV = 12 x 0x11, Plaintext = "BotArk-Zero-Server-2026".
    func testCrossPlatformNodeAesGcmDecryptionVector() throws {
        let keyB64Url = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"

        let decrypted = try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: keyB64Url)
        XCTAssertEqual(String(data: decrypted, encoding: .utf8), "BotArk-Zero-Server-2026")

        // Verify Swift encrypt with identical IV matches Node byte-for-byte
        let iv = Data(repeating: 0x11, count: 12)
        let reEncrypted = try SyncCrypto.encryptAesGcmCombined(
            Data("BotArk-Zero-Server-2026".utf8),
            keyBase64Url: keyB64Url,
            nonceData: iv
        )
        XCTAssertEqual(reEncrypted, nodeCombined)
    }

    func testAesGcmDecryptionRejectsWrongKey() {
        let wrongKey = SyncCrypto.encodeBase64Url(Data(repeating: 0x99, count: 32))
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"
        XCTAssertThrowsError(try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: wrongKey))
    }

    func testHermesSseParserHandlesCrlfCommentsAndMultipleEvents() {
        var parser = HermesSseParser()
        XCTAssertNil(parser.feedLine(": keepalive\r"))
        XCTAssertNil(parser.feedLine("event: assistant.delta\r"))
        XCTAssertNil(parser.feedLine("data: {\"delta\":\"Hello\"}\r"))
        let first = parser.feedLine("\r")
        XCTAssertEqual(first?.event, "assistant.delta")
        XCTAssertEqual(first?.data, "{\"delta\":\"Hello\"}")

        XCTAssertNil(parser.feedLine("event: tool.started"))
        XCTAssertNil(parser.feedLine("data: {\"tool_name\":\"terminal\"}"))
        let second = parser.feedLine("")
        XCTAssertEqual(second?.event, "tool.started")
        XCTAssertEqual(second?.data, "{\"tool_name\":\"terminal\"}")

        XCTAssertNil(parser.feedLine("event: approval.request"))
        XCTAssertNil(parser.feedLine("data: {\"request_id\":\"req_1\",\"command\":\"git status\"}"))
        let third = parser.feedLine("")
        XCTAssertEqual(third?.event, "approval.request")
        XCTAssertEqual(third?.data, "{\"request_id\":\"req_1\",\"command\":\"git status\"}")
    }

    func testDirectHermesUrlNormalization() {
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("127.0.0.1:8642/v1/chat/completions"), "http://127.0.0.1:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("https://hermes.ts.net:8642/v1/"), "https://hermes.ts.net:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("http://localhost:8642///"), "http://localhost:8642")
    }

    func testDecodesCollaborationRoomsAndToleratesLegacySnapshotsAndUnknownPlatforms() throws {
        let legacyJson = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacy.collaborationRooms, [])

        let roomJson = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [],
          "accounts": {},
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "发布评审",
            "pinned": true,
            "mode": "auto",
            "coordinatorId": "bot_grok",
            "goal": "请审阅发布方案",
            "isFinal": false,
            "running": true,
            "speaker": "Grok 研究员",
            "turn": 2,
            "turnLimit": 8,
            "taskCounts": {"open": 1, "working": 1, "done": 1, "failed": 0, "total": 2},
            "members": [
              {"botId": "bot_grok", "name": "Grok 研究员", "platformId": "grok", "role": "coordinator", "state": "working"},
              {"botId": "bot_gem", "name": "Gemini 审阅", "platformId": "gemini", "role": "member", "state": "done"},
              {"botId": "bot_future", "name": "未来平台", "platformId": "future-platform-x", "role": "member", "state": "idle"}
            ],
            "tasks": [
              {"id": "t1", "assigneeBotId": "bot_grok", "assigneeName": "Grok 研究员", "prompt": "审阅方案", "assignedBy": "User", "state": "working"}
            ],
            "messages": [
              {"id": "m1", "author": "User", "text": "@Grok 研究员 请审阅发布方案", "createdAt": 50}
            ],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(roomJson.utf8))
        let room = try XCTUnwrap(decoded.collaborationRooms.first)
        XCTAssertEqual(room.title, "发布评审")
        XCTAssertTrue(room.running)
        XCTAssertEqual(room.taskCounts.working, 1)
        XCTAssertEqual(room.members[0].platform, .grok)
        XCTAssertEqual(room.members[1].platformId, "gemini")
        XCTAssertEqual(room.members[1].platform, .gemini)
        XCTAssertEqual(room.members[2].platformId, "future-platform-x")
        XCTAssertNil(room.members[2].platform)
        XCTAssertTrue(room.messages[0].isUser)
    }

    /// Desktop syncs platformId "orca" bots/accounts/room members only to
    /// clients advertising the `orca-platform-v1` capability; this build must
    /// decode them (older builds without the case never receive them).
    func testDecodesOrcaBotAccountAndRoomMember() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": "bot_orca",
          "groups": [],
          "bots": [{
            "id": "bot_orca",
            "platformId": "orca",
            "name": "Orcy",
            "groupId": "group",
            "activeAccountId": "acc_orca",
            "lastActivityAt": 90
          }],
          "accounts": {
            "acc_orca": {
              "id": "acc_orca",
              "platformId": "orca",
              "displayName": "Orca",
              "handle": "mini",
              "status": "online"
            }
          },
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "评审",
            "mode": "auto",
            "goal": "",
            "isFinal": false,
            "running": false,
            "turnLimit": 6,
            "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
            "members": [
              {"botId": "bot_orca", "name": "Orcy", "platformId": "orca", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        let bot = try XCTUnwrap(decoded.bots.first)
        XCTAssertEqual(bot.platformId, .orca)
        XCTAssertEqual(decoded.accounts["acc_orca"]?.platformId, .orca)
        let member = try XCTUnwrap(decoded.collaborationRooms.first?.members.first)
        XCTAssertEqual(member.platformId, "orca")
        XCTAssertEqual(member.platform, .orca)

        XCTAssertEqual(PlatformId.orca.displayName, "Orca")
        XCTAssertEqual(PlatformId.orca.shortLabel, "Orca")
        XCTAssertEqual(PlatformId.orca.assetImageName, "PlatformOrca")
        XCTAssertEqual(PlatformId.orca.defaultHomeUrl, "https://orca.dev/docs/bots")
        // Orca is desktop-configured; never offer on-device account creation.
        XCTAssertFalse(PlatformId.pickerOrder.contains(.orca))
    }

    func testDesktopSnapshotReconcilesOptimisticRoomSendByID() {
        var pending = SyncedRoomMessage(id: "room-client-1", author: "User", text: "@Grok 检查一下", delivery: "sending")
        pending.isLocalRelayMessage = true
        var current = WorkspaceSnapshot.empty
        current.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [pending])]

        var incoming = WorkspaceSnapshot.empty
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.collaborationRooms.first?.messages, [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = nil
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [confirmed])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [confirmed])
    }

    func testRoomMentionAutocomplete() {
        let members = [
            SyncedRoomMember(botId: "b1", name: "Grok 研究员", platformId: "grok", role: "coordinator"),
            SyncedRoomMember(botId: "b2", name: "Muse 审阅", platformId: "meta-muse")
        ]
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "email@example.com"))
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "你好 @Grok 研究员 请"))
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @"), "")
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @gr"), "gr")

        let matches = RoomMentionAutocomplete.matchingMembers(query: "gr", members: members)
        XCTAssertEqual(matches.map(\.botId), ["b1"])
        let inserted = RoomMentionAutocomplete.insertingMention(member: members[0], into: "请 @gr")
        XCTAssertEqual(inserted, "请 @Grok 研究员 ")
    }

    func testCreateRoomRequestEncodingAndResponseDecoding() throws {
        let full = CreateRoomRequest(
            title: "  发布互审  ",
            goal: "  请交叉审阅发布方案  ",
            memberIds: ["bot_grok", "bot_muse"],
            mode: .manual,
            turnLimit: 6,
            clientRequestId: "ios_roomcreate_abc123"
        )
        let fullData = try JSONEncoder().encode(full)
        let fullObj = try XCTUnwrap(JSONSerialization.jsonObject(with: fullData) as? [String: Any])
        XCTAssertEqual(fullObj["title"] as? String, "发布互审")
        XCTAssertEqual(fullObj["goal"] as? String, "请交叉审阅发布方案")
        XCTAssertEqual(fullObj["memberIds"] as? [String], ["bot_grok", "bot_muse"])
        XCTAssertEqual(fullObj["mode"] as? String, "manual")
        XCTAssertEqual(fullObj["turnLimit"] as? Int, 6)
        XCTAssertEqual(fullObj["clientRequestId"] as? String, "ios_roomcreate_abc123")

        let minimal = CreateRoomRequest(
            title: "   ",
            goal: nil,
            memberIds: ["bot_grok", "bot_muse"],
            clientRequestId: "ios_roomcreate_minimal"
        )
        let minimalObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(minimal)) as? [String: Any]
        )
        XCTAssertNil(minimalObj["title"])
        XCTAssertNil(minimalObj["goal"])
        XCTAssertEqual(minimalObj["mode"] as? String, "auto")
        XCTAssertEqual(minimalObj["turnLimit"] as? Int, 8)

        let createdJson = """
        {
          "ok": true,
          "roomId": "room_created_1",
          "room": {
            "id": "room_created_1",
            "title": "发布互审",
            "mode": "manual",
            "goal": "请交叉审阅发布方案",
            "isFinal": false,
            "running": true,
            "turnLimit": 6,
            "taskCounts": {"open": 1, "working": 0, "done": 0, "failed": 0, "total": 1},
            "members": [
              {"botId": "bot_grok", "name": "Grok", "platformId": "grok", "role": "member", "state": "waiting"},
              {"botId": "bot_muse", "name": "Muse", "platformId": "meta-muse", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [{"id": "m1", "author": "User", "text": "请交叉审阅发布方案", "createdAt": 10}],
            "updatedAtMs": 10
          }
        }
        """
        let created = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(createdJson.utf8))
        XCTAssertTrue(created.ok)
        XCTAssertEqual(created.roomId, "room_created_1")
        XCTAssertEqual(created.room?.title, "发布互审")
        XCTAssertEqual(created.room?.turnLimit, 6)
        XCTAssertEqual(created.room?.members.count, 2)

        let errorJson = """
        {"ok":false,"code":"ineligible_bot","message":"Orcy is not eligible for collaboration rooms"}
        """
        let error = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(errorJson.utf8))
        XCTAssertFalse(error.ok)
        XCTAssertNil(error.roomId)
        XCTAssertEqual(error.code, "ineligible_bot")
        XCTAssertEqual(error.message, "Orcy is not eligible for collaboration rooms")
    }

    func testRoomCreateCapabilityNegotiationAndLegacyCompatibility() throws {
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("orca-platform-v1"))
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("room-create-v1"))

        let legacyPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","hostName":"Old Mac","fp":"AA"}"#.utf8)
        )
        XCTAssertNil(legacyPair.capabilities)

        let updatedPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedPair.capabilities, ["room-create-v1"])

        let legacyWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot"}"#.utf8)
        )
        XCTAssertNil(legacyWs.capabilities)
        let updatedWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedWs.capabilities, ["room-create-v1"])

        let legacyDesktop = try JSONDecoder().decode(
            PairedDesktopInfo.self,
            from: Data(
                #"{"deviceId":"ios_1","deviceToken":"tok","hostName":"Mac","activeHost":"192.168.1.2","candidateHosts":["192.168.1.2"],"port":19472,"fingerprint":"AA","pairedAtMs":1}"#.utf8
            )
        )
        XCTAssertNil(legacyDesktop.serverCapabilities)
    }

    func testRoomEligibilityExcludesOnlyToday() {
        for platform in PlatformId.allCases {
            XCTAssertEqual(
                platform.supportsCollabRooms,
                platform != .today,
                "Unexpected room eligibility for \(platform)"
            )
        }
        XCTAssertTrue(PlatformId.orca.supportsCollabRooms)
        XCTAssertFalse(PlatformId.today.supportsCollabRooms)
        XCTAssertTrue(PlatformId.grok.supportsCollabRooms)
        XCTAssertTrue(PlatformId.metaMuse.supportsCollabRooms)
        XCTAssertTrue(PlatformId.qwen.supportsCollabRooms)
        XCTAssertTrue(PlatformId.doubao.supportsCollabRooms)
        XCTAssertTrue(PlatformId.gemini.supportsCollabRooms)
        XCTAssertTrue(PlatformId.geminiWeb.supportsCollabRooms)
    }

    @MainActor
    func testRoomCreationValidationRules() {
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: "", memberIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: String(repeating: "a", count: 121), goal: "", memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: String(repeating: "g", count: 8_001), memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 0))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 25))
        XCTAssertNil(BotArkStore.validateRoomCreation(title: "评审", goal: "开始", memberIds: ["b1", "b2"], turnLimit: 8))
    }

    func testRoomCreateRequestTrackerReusesIdAcrossRetriesAndRotatesOnFormChange() {
        var tracker = RoomCreateRequestTracker()
        let first = tracker.clientRequestId(
            title: "  评审  ",
            goal: "  开始  ",
            memberIds: ["b1", "b2"],
            mode: .auto,
            turnLimit: 8
        )
        XCTAssertTrue(first.hasPrefix("ios_roomcreate_"))
        XCTAssertEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "新标题", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "新目标", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b2", "b1"], mode: .auto, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .manual, turnLimit: 8),
            first
        )
        XCTAssertNotEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 6),
            first
        )
        XCTAssertEqual(
            tracker.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )

        var reopenedSheet = RoomCreateRequestTracker()
        XCTAssertNotEqual(
            reopenedSheet.clientRequestId(title: "评审", goal: "开始", memberIds: ["b1", "b2"], mode: .auto, turnLimit: 8),
            first
        )
    }

    func testDecisionsCapabilityNegotiationAndLegacySnapshotDecoding() throws {
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("decisions-v1"))
        XCTAssertEqual(DesktopBridgeClient.decisionsCapability, "decisions-v1")

        // Legacy desktop snapshots omit `decisions` and enriched approval metadata entirely.
        let legacyJson = """
        {
          "version": 1, "updatedAtMs": 1, "hostName": "Old Mac", "selectedBotId": null,
          "groups": [], "bots": [], "accounts": {}, "messages": {},
          "approvals": {"acc_1": [{"id": "req_1", "status": "pending", "title": "Allow?"}]}
        }
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacy.decisions)
        XCTAssertNil(legacy.approvals["acc_1"]?.first?.decisionOptionDetails)
        XCTAssertNil(legacy.approvals["acc_1"]?.first?.createdAt)

        let updatedPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","capabilities":["room-create-v1","decisions-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedPair.capabilities, ["room-create-v1", "decisions-v1"])
    }

    func testDecodesUnifiedDecisionsEnrichedApprovalsAndWsDecisionsEvent() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [{"id": "bot_m1", "platformId": "meta-muse", "name": "Muse", "groupId": "g", "activeAccountId": "acc_m1", "lastActivityAt": 1}],
          "accounts": {"acc_m1": {"id": "acc_m1", "platformId": "meta-muse", "displayName": "Muse", "handle": "@muse", "status": "attention"}},
          "messages": {},
          "approvals": {
            "acc_m1": [{
              "id": "appr_1",
              "status": "pending",
              "title": "Share with github.com?",
              "hasExplicitTitle": true,
              "createdAt": 90,
              "decisionOptions": ["allow_always", "deny"],
              "decisionOptionDetails": [{"kind": "allow_always", "scope": "destination_domain"}, {"kind": "deny"}]
            }]
          },
          "decisions": [
            {
              "id": "muse-sentinel:acc_m1:appr_1",
              "source": "muse-sentinel",
              "botId": "bot_m1",
              "accountId": "acc_m1",
              "platformId": "meta-muse",
              "approvalId": "appr_1",
              "title": "Share with github.com?",
              "createdAt": 90,
              "expiresAt": 9999999999999,
              "status": "pending",
              "options": [
                {"id": "allow_always:destination_domain", "label": "Always allow this site", "style": "primary", "decision": "allow_always", "scope": "destination_domain"},
                {"id": "deny", "label": "Deny", "style": "danger", "decision": "deny"}
              ]
            },
            {
              "id": "internal:portal:c1",
              "source": "internal",
              "accountId": "",
              "platformId": "future-internal-platform",
              "title": "Confirm dispatch?",
              "createdAt": 50,
              "expiresAt": 1,
              "status": "pending",
              "options": [{"id": "confirm", "label": "Confirm", "style": "primary"}]
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.decisions?.count, 2)
        let first = try XCTUnwrap(decoded.decisions?.first)
        XCTAssertTrue(first.isPending(nowMs: 100))
        XCTAssertEqual(first.platform, .metaMuse)
        XCTAssertEqual(first.sourceBadge, "Muse Sentinel")
        XCTAssertEqual(first.options[0].scope, "destination_domain")

        // Unknown future platformId strings and expired decisions must not break decoding.
        let second = try XCTUnwrap(decoded.decisions?.last)
        XCTAssertNil(second.platform)
        XCTAssertFalse(second.isPending(nowMs: 100))
        XCTAssertEqual(decoded.approvals["acc_m1"]?.first?.decisionOptionDetails?.first?.scope, "destination_domain")

        let ws = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"decisions","decisions":[{"id":"hermes:acc_h:1","source":"hermes","accountId":"acc_h","platformId":"hermes","title":"Run?","createdAt":1,"status":"pending","options":[{"id":"allow_once","label":"Allow once"}]}]}"#.utf8)
        )
        XCTAssertEqual(ws.decisions?.first?.id, "hermes:acc_h:1")
    }

    func testDecisionRequestTrackerAndResponseDecoding() throws {
        var tracker = DecisionRequestTracker()
        let first = tracker.clientRequestId(decisionId: "d1", optionId: "allow_once")
        XCTAssertTrue(first.hasPrefix("ios_decide_"))
        XCTAssertEqual(tracker.clientRequestId(decisionId: "d1", optionId: "allow_once"), first)
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d1", optionId: "deny"), first)
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d2", optionId: "allow_once"), first)
        tracker.clear(decisionId: "d1")
        XCTAssertNotEqual(tracker.clientRequestId(decisionId: "d1", optionId: "allow_once"), first)

        let encoded = try JSONEncoder().encode(DecideDecisionRequest(optionId: "allow_once", clientRequestId: first))
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertEqual(obj["optionId"] as? String, "allow_once")
        XCTAssertEqual(obj["clientRequestId"] as? String, first)

        let ok = try JSONDecoder().decode(
            DecideDecisionApiResponse.self,
            from: Data(#"{"ok":true,"decisionId":"d1","optionId":"allow_once","status":"resolved"}"#.utf8)
        )
        XCTAssertTrue(ok.ok)
        XCTAssertEqual(ok.status, "resolved")

        for code in ["unknown_decision", "already_resolved", "decision_expired", "invalid_option", "duplicate_request"] {
            let err = try JSONDecoder().decode(
                DecideDecisionApiResponse.self,
                from: Data("{\"ok\":false,\"code\":\"\(code)\",\"message\":\"Rejected\"}".utf8)
            )
            XCTAssertFalse(err.ok)
            XCTAssertEqual(err.code, code)
        }
    }

    @MainActor
    func testDecisionLocalNotificationsOnlyFireOncePerPendingDecisionAndUseStableIdentifier() throws {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["decisions-v1"]
        let d1 = SyncedDecision(
            id: "hermes:acc_h:1", source: "hermes", accountId: "acc_h", platformId: "hermes",
            title: "Run ls", createdAt: 10, status: "pending",
            options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
        )
        let d2 = SyncedDecision(
            id: "muse-sentinel:acc_m:2", source: "muse-sentinel", accountId: "acc_m", platformId: "meta-muse",
            title: "Share file", createdAt: 20, status: "pending",
            options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
        )
        let makeEnvelope: ([SyncedDecision]) -> MobileWsEnvelope = { decisions in
            let data = try! JSONEncoder().encode(["decisions": decisions])
            let obj = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
            var dict: [String: Any] = ["type": "decisions"]
            dict["decisions"] = obj["decisions"]
            let raw = try! JSONSerialization.data(withJSONObject: dict)
            return try! JSONDecoder().decode(MobileWsEnvelope.self, from: raw)
        }

        store.handleWsEnvelope(makeEnvelope([d1]))
        store.handleWsEnvelope(makeEnvelope([d1]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))

        XCTAssertEqual(store.postedNotifications.map(\.id), ["decision:hermes:acc_h:1", "decision:muse-sentinel:acc_m:2"])

        // Once d1 is resolved/expired and later reappears as pending, it may notify again.
        var resolvedD1 = d1
        resolvedD1 = SyncedDecision(
            id: d1.id, source: d1.source, accountId: d1.accountId, platformId: d1.platformId,
            title: d1.title, createdAt: d1.createdAt, status: "resolved", options: d1.options
        )
        store.handleWsEnvelope(makeEnvelope([resolvedD1, d2]))
        store.handleWsEnvelope(makeEnvelope([d1, d2]))
        XCTAssertEqual(store.postedNotifications.map(\.id), [
            "decision:hermes:acc_h:1", "decision:muse-sentinel:acc_m:2", "decision:hermes:acc_h:1"
        ])
        store.wipeAllLocalData()
    }

    @MainActor
    func testStandaloneApprovalsExcludeDesktopDecisionsWhenDirectCredentialsSynced() {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.directHermesCredentials = [
            DirectHermesCredential(accountId: "acc_desktop_hermes", baseUrl: "http://127.0.0.1:8642"),
            DirectHermesCredential(accountId: "acc_ios_hermes_local", baseUrl: "http://127.0.0.1:8643")
        ]
        store.snapshot.approvals = [
            "acc_desktop_hermes": [SyncedApproval(id: "req_shared", status: "pending", title: "Shared desktop approval")],
            "acc_ios_hermes_local": [SyncedApproval(id: "req_local", status: "pending", title: "Phone-local approval")]
        ]
        store.snapshot.decisions = [
            SyncedDecision(
                id: "hermes:acc_desktop_hermes:req_shared", source: "hermes",
                accountId: "acc_desktop_hermes", platformId: "hermes", approvalId: "req_shared",
                title: "Shared desktop approval", createdAt: 1, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
            )
        ]
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["decisions-v1"]
        XCTAssertEqual(store.pendingDecisions.map(\.id), ["hermes:acc_desktop_hermes:req_shared"])
        XCTAssertEqual(store.standalonePendingApprovals.map(\.id), ["acc_ios_hermes_local::req_local"])
        XCTAssertEqual(store.inboxBadgeCount, 2)
        store.wipeAllLocalData()
    }

    @MainActor
    func testStoreDecisionInboxCapabilityGateAndDoubleTapGuard() async {
        let store = BotArkStore()
        store.wipeAllLocalData()
        store.snapshot.decisions = [
            SyncedDecision(
                id: "hermes:acc_h:1", source: "hermes", accountId: "acc_h", platformId: "hermes",
                title: "Run ls", createdAt: 10, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once", style: "primary")]
            ),
            SyncedDecision(
                id: "hermes:acc_h:2", source: "hermes", accountId: "acc_h", platformId: "hermes",
                title: "Expired", createdAt: 5, expiresAt: 1, status: "pending",
                options: [SyncedDecisionOption(id: "allow_once", label: "Allow once")]
            )
        ]
        // Older desktop (no `decisions-v1` capability): falls back to legacy approvals UI.
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["room-create-v1"]
        XCTAssertFalse(store.supportsDecisionInbox)
        XCTAssertEqual(store.inboxBadgeCount, 0)

        // Updated desktop echoes `decisions-v1`.
        store.desktopCapabilities = ["room-create-v1", "decisions-v1"]
        XCTAssertTrue(store.supportsDecisionInbox)
        XCTAssertEqual(store.pendingDecisions.map(\.id), ["hermes:acc_h:1"])
        XCTAssertEqual(store.inboxBadgeCount, 1)

        // Double-tap guard: second call while in flight returns immediately without overwriting state.
        let decision = try! XCTUnwrap(store.pendingDecisions.first)
        store.decidingDecisionIds.insert(decision.id)
        store.pairedDesktop = PairedDesktopInfo(
            deviceId: "ios_t", deviceToken: "tok", hostName: "Mac", activeHost: "127.0.0.1",
            candidateHosts: ["127.0.0.1"], port: 1, fingerprint: "AA", pairedAtMs: 1
        )
        await store.decideDecision(decision, option: decision.options[0])
        XCTAssertTrue(store.decidingDecisionIds.contains(decision.id))
        XCTAssertNil(store.decisionFeedback[decision.id])
        store.wipeAllLocalData()
    }

    func testDsBotSecretDecisionMetadataAndWriteOnlyRequest() throws {
        let json = """
        {
          "id": "ds-bot-secret:acc-1:req-1",
          "source": "ds-bot-secret",
          "accountId": "acc-1",
          "platformId": "ds-bot",
          "approvalId": "req-1",
          "title": "Chief needs NAS_PASSWORD",
          "createdAt": 1000,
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
        """
        let decision = try JSONDecoder().decode(SyncedDecision.self, from: Data(json.utf8))
        XCTAssertEqual(decision.platform, .dsBot)
        XCTAssertEqual(decision.sourceBadge, "DS Bot")
        XCTAssertEqual(decision.secretInput?.name, "NAS_PASSWORD")
        XCTAssertEqual(decision.secretInput?.allowsScope, true)
        XCTAssertEqual(PlatformId.dsBot.assetImageName, "PlatformDsBot")

        let snapshot = WorkspaceSnapshot(
            version: 1, updatedAtMs: 1000, hostName: "PC", selectedBotId: nil,
            groups: [], bots: [], accounts: [:], messages: [:], approvals: [:],
            decisions: [decision]
        )
        let snapshotData = try JSONEncoder().encode(snapshot)
        XCTAssertFalse(String(data: snapshotData, encoding: .utf8)!.contains("WriteOnlyCanary"))

        let request = DecideDecisionRequest(
            optionId: "fill", clientRequestId: "ios_req_1", secretValue: "WriteOnlyCanary!123", secretScope: "bot"
        )
        let body = try JSONEncoder().encode(request)
        let decodedBody = try JSONSerialization.jsonObject(with: body) as? [String: Any]
        XCTAssertEqual(decodedBody?["optionId"] as? String, "fill")
        XCTAssertEqual(decodedBody?["secretScope"] as? String, "bot")
        XCTAssertEqual(decodedBody?["secretValue"] as? String, "WriteOnlyCanary!123")
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("secret-input-v1"))
    }

    @MainActor
    func testSecretInputCapabilityGateAndReadOnlyMetadata() throws {
        let json = """
        {
          "id": "ds-bot-secret:acc_ds:r1",
          "source": "ds-bot-secret",
          "accountId": "acc_ds",
          "platformId": "ds-bot",
          "title": "Chief needs KEY",
          "createdAt": 1,
          "status": "pending",
          "options": [{"id": "fill", "label": "Save"}, {"id": "cancel", "label": "Cancel"}],
          "secretInput": {
            "requestId": "r1", "name": "KEY", "kind": "fill", "delivery": "vault",
            "botName": "Chief", "minLength": 4, "allowsScope": true, "readOnly": true
          }
        }
        """
        let decision = try JSONDecoder().decode(SyncedDecision.self, from: Data(json.utf8))
        XCTAssertEqual(decision.secretInput?.readOnly, true)

        let store = BotArkStore()
        store.wipeAllLocalData()
        store.connectionState = .connected(hostName: "Mac", activeHost: "127.0.0.1")
        store.desktopCapabilities = ["decisions-v1"]
        XCTAssertFalse(store.supportsSecretInput)
        store.desktopCapabilities = ["decisions-v1", "secret-input-v1"]
        XCTAssertTrue(store.supportsSecretInput)
        store.connectionState = .offline(hostName: "Mac")
        XCTAssertFalse(store.supportsSecretInput)
        store.wipeAllLocalData()

        var lockedMeta = decision.secretInput!
        lockedMeta = SyncedDecisionSecretInput(
            requestId: lockedMeta.requestId, name: lockedMeta.name, kind: lockedMeta.kind,
            delivery: lockedMeta.delivery, botName: lockedMeta.botName,
            minLength: lockedMeta.minLength, allowsScope: lockedMeta.allowsScope,
            locked: true, readOnly: false
        )
        XCTAssertTrue(lockedMeta.canCancel)
        XCTAssertFalse(lockedMeta.canFillOrAllow)
        XCTAssertFalse(decision.secretInput!.canFillOrAllow)
        XCTAssertFalse(decision.secretInput!.canCancel)
    }

    func testDecodesExtendedPlatformsAndMetadata() throws {
        let json = """
        {
          "version": 1, "updatedAtMs": 100, "hostName": "Mac", "selectedBotId": "bot_qwen",
          "groups": [],
          "bots": [
            {"id": "bot_qwen", "platformId": "qwen", "name": "千问", "groupId": "g", "activeAccountId": "acc_qwen", "lastActivityAt": 1},
            {"id": "bot_doubao", "platformId": "doubao", "name": "豆包", "groupId": "g", "activeAccountId": "acc_doubao", "lastActivityAt": 1},
            {"id": "bot_today", "platformId": "today", "name": "Today", "groupId": "g", "activeAccountId": "acc_today", "lastActivityAt": 1},
            {"id": "bot_gemini", "platformId": "gemini", "name": "Gemini", "groupId": "g", "activeAccountId": "acc_gemini", "lastActivityAt": 1},
            {"id": "bot_gw", "platformId": "gemini-web", "name": "Gemini Web", "groupId": "g", "activeAccountId": "acc_gw", "lastActivityAt": 1}
          ],
          "accounts": {
            "acc_qwen": {"id": "acc_qwen", "platformId": "qwen", "displayName": "Qwen", "handle": "dashscope", "status": "online"},
            "acc_doubao": {"id": "acc_doubao", "platformId": "doubao", "displayName": "Doubao", "handle": "ark", "status": "online"},
            "acc_today": {"id": "acc_today", "platformId": "today", "displayName": "Today", "handle": "today", "status": "online"},
            "acc_gemini": {"id": "acc_gemini", "platformId": "gemini", "displayName": "Gemini", "handle": "ai", "status": "online"},
            "acc_gw": {"id": "acc_gw", "platformId": "gemini-web", "displayName": "Gemini Web", "handle": "google", "status": "online"}
          },
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_ext", "title": "Extended", "mode": "auto", "goal": "", "isFinal": false, "running": false,
            "turnLimit": 6, "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
            "members": [
              {"botId": "bot_qwen", "name": "千问", "platformId": "qwen", "role": "member", "state": "idle"},
              {"botId": "bot_doubao", "name": "豆包", "platformId": "doubao", "role": "member", "state": "idle"},
              {"botId": "bot_gemini", "name": "Gemini", "platformId": "gemini", "role": "member", "state": "idle"},
              {"botId": "bot_gw", "name": "Gemini Web", "platformId": "gemini-web", "role": "member", "state": "idle"}
            ],
            "tasks": [], "messages": [], "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(
            decoded.bots.map(\.platformId),
            [.qwen, .doubao, .today, .gemini, .geminiWeb]
        )
        XCTAssertEqual(decoded.accounts["acc_gw"]?.platformId, .geminiWeb)
        XCTAssertEqual(decoded.collaborationRooms.first?.members.map(\.platform), [.qwen, .doubao, .gemini, .geminiWeb])

        XCTAssertEqual(PlatformId.qwen.rawValue, "qwen")
        XCTAssertEqual(PlatformId.doubao.rawValue, "doubao")
        XCTAssertEqual(PlatformId.today.rawValue, "today")
        XCTAssertEqual(PlatformId.gemini.rawValue, "gemini")
        XCTAssertEqual(PlatformId.geminiWeb.rawValue, "gemini-web")

        XCTAssertEqual(PlatformId.qwen.assetImageName, "PlatformQwen")
        XCTAssertEqual(PlatformId.doubao.assetImageName, "PlatformDoubao")
        XCTAssertEqual(PlatformId.today.assetImageName, "PlatformToday")
        XCTAssertEqual(PlatformId.gemini.assetImageName, "PlatformGemini")
        XCTAssertEqual(PlatformId.geminiWeb.assetImageName, "PlatformGeminiWeb")

        XCTAssertEqual(PlatformId.geminiWeb.displayName, "Gemini Web")
        XCTAssertEqual(PlatformId.geminiWeb.shortLabel, "Gemini Web")
        XCTAssertEqual(PlatformId.qwen.defaultHomeUrl, "https://dashscope.console.aliyun.com")
        XCTAssertEqual(PlatformId.doubao.defaultHomeUrl, "https://ark.volcengine.com")
        XCTAssertEqual(PlatformId.today.defaultHomeUrl, "https://today.ai")
        XCTAssertEqual(PlatformId.gemini.defaultHomeUrl, "https://gemini.google.com/app")
        XCTAssertEqual(PlatformId.geminiWeb.defaultHomeUrl, "https://gemini.google.com/app")

        for platform in [PlatformId.qwen, .doubao, .gemini, .geminiWeb] {
            XCTAssertTrue(platform.supportsQuickNewSession, "\(platform) should support quick new session")
        }
        XCTAssertFalse(PlatformId.today.supportsQuickNewSession)

        // Asset catalogs exist for every platform so icons never render blank.
        for platform in PlatformId.allCases {
            XCTAssertNotNil(UIImage(named: platform.assetImageName), "Missing asset \(platform.assetImageName)")
        }
    }

    func testDecodesDecisionSourceNameCallerLabelAndMiniApp() throws {
        let longCode = String(repeating: "x", count: 5_000)
        let json = """
        {
          "id": "mini-app:app_1:1",
          "source": "internal",
          "accountId": "",
          "platformId": "grok",
          "title": "Approve mini app “Weather” from Claude Desktop?",
          "createdAt": 100,
          "status": "pending",
          "callerLabel": "Claude Desktop",
          "sourceName": "Mini App",
          "unknownFutureKey": {"nested": [1, 2, 3]},
          "miniApp": {
            "appId": "app_1",
            "name": "Weather",
            "description": "Shows a forecast card",
            "digest": "0123456789abcdef0123456789abcdef",
            "isUpdate": true,
            "permissions": ["network:fetch", "storage:read"],
            "codePreview": "\(longCode)",
            "extraField": "ignored"
          },
          "options": [
            {"id": "approve", "label": "Approve", "style": "primary", "decision": "approve"},
            {"id": "reject", "label": "Reject", "style": "danger", "decision": "reject"},
            {"id": "approve", "label": "Ship it", "style": "primary"}
          ]
        }
        """
        let decision = try JSONDecoder().decode(SyncedDecision.self, from: Data(json.utf8))
        XCTAssertEqual(decision.sourceBadge, "Mini App")
        XCTAssertEqual(decision.callerLabel, "Claude Desktop")
        XCTAssertEqual(decision.leadingIcon, .symbol("puzzlepiece.extension"))
        let miniApp = try XCTUnwrap(decision.miniApp)
        XCTAssertEqual(miniApp.appId, "app_1")
        XCTAssertEqual(miniApp.name, "Weather")
        XCTAssertEqual(miniApp.description, "Shows a forecast card")
        XCTAssertEqual(miniApp.shortDigest, "0123456789ab")
        XCTAssertTrue(miniApp.isUpdate)
        XCTAssertEqual(miniApp.permissions, ["network:fetch", "storage:read"])
        XCTAssertEqual(miniApp.codePreview?.count, SyncedMiniAppDecision.codePreviewMaxChars)

        // Canonical approve/reject labels localize; custom server labels stay verbatim.
        XCTAssertEqual(decision.options[0].displayLabel, String(localized: "Approve"))
        XCTAssertEqual(decision.options[1].displayLabel, String(localized: "Reject"))
        XCTAssertEqual(decision.options[2].displayLabel, "Ship it")

        // Source-specific badges and SF Symbol icons for the other internal sources.
        let expectations: [(String, String, String)] = [
            ("Dispatch MCP", "Dispatch MCP", "shield.lefthalf.filled"),
            ("Password Vault", "Password Vault", "key.fill"),
            ("Peer Sync", "Peer Sync", "person.2.wave.2"),
            ("", "BotArk", "shield.lefthalf.filled")
        ]
        for (rawSourceName, expectedBadge, expectedSymbol) in expectations {
            let sourceField = rawSourceName.isEmpty ? "" : ", \"sourceName\": \"\(rawSourceName)\""
            let payload = """
            {"id":"d_\(expectedSymbol)","source":"internal","accountId":"","platformId":"unknown-internal",
             "title":"Confirm","createdAt":1,"status":"pending","options":[]\(sourceField)}
            """
            let decoded = try JSONDecoder().decode(SyncedDecision.self, from: Data(payload.utf8))
            XCTAssertEqual(decoded.sourceBadge, expectedBadge)
            XCTAssertEqual(decoded.leadingIcon, .symbol(expectedSymbol))
        }

        // Bot-backed approvals still use their platform icon.
        let hermes = SyncedDecision(
            id: "hermes:a:1", source: "hermes", accountId: "a", platformId: "hermes",
            title: "Run", createdAt: 1, options: []
        )
        XCTAssertEqual(hermes.leadingIcon, .platform(.hermes))
        XCTAssertEqual(hermes.sourceBadge, "Hermes")
    }

    func testDecodesRoomReferencesBranchOriginMemoryAndPromptBudget() throws {
        let json = """
        {
          "id": "room_branch",
          "title": "分支讨论",
          "mode": "auto",
          "goal": "评估方案",
          "isFinal": false,
          "running": false,
          "turnLimit": 8,
          "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
          "members": [],
          "tasks": [],
          "messages": [{
            "id": "m1",
            "author": "Grok",
            "authorBotId": "bot_grok",
            "text": "结论如下",
            "createdAt": 10,
            "references": [
              {"label": "Requested tool", "text": "web_search", "unknownKey": true},
              {"label": "Draft", "text": "Line 1\\nLine 2"}
            ]
          }],
          "branchOrigin": {
            "parentRoomId": "room_parent",
            "parentMessageId": "pm_1",
            "parentRoomTitle": "发布评审",
            "branchedAt": 1700000000000,
            "branchedAtMessageCount": 3
          },
          "memory": {
            "coveredCount": 42,
            "foldedCount": 10,
            "decisions": ["采用方案 B"],
            "artifacts": ["docs/plan.md"],
            "digest": ["已完成初稿"],
            "archivedDecisions": ["旧方案 A"],
            "notes": "下周复查",
            "updatedAtMs": 1700000001000
          },
          "promptBudget": {
            "preset": "large",
            "maxChars": 24000,
            "memoryMaxChars": 4000,
            "recentWindow": 20,
            "maxMessageChars": 2000
          },
          "updatedAtMs": 20,
          "futureRoomKey": "ignored"
        }
        """
        let room = try JSONDecoder().decode(SyncedRoom.self, from: Data(json.utf8))
        XCTAssertEqual(room.messages.first?.references, [
            SyncedRoomReference(label: "Requested tool", text: "web_search"),
            SyncedRoomReference(label: "Draft", text: "Line 1\nLine 2")
        ])
        XCTAssertEqual(
            room.branchOrigin,
            SyncedRoomBranchOrigin(
                parentRoomId: "room_parent",
                parentMessageId: "pm_1",
                parentRoomTitle: "发布评审",
                branchedAt: 1_700_000_000_000,
                branchedAtMessageCount: 3
            )
        )
        let memory = try XCTUnwrap(room.memory)
        XCTAssertEqual(memory.coveredCount, 42)
        XCTAssertEqual(memory.foldedCount, 10)
        XCTAssertEqual(memory.decisions, ["采用方案 B"])
        XCTAssertEqual(memory.artifacts, ["docs/plan.md"])
        XCTAssertEqual(memory.digest, ["已完成初稿"])
        XCTAssertEqual(memory.archivedDecisions, ["旧方案 A"])
        XCTAssertEqual(memory.notes, "下周复查")
        XCTAssertFalse(memory.isEmpty)
        XCTAssertEqual(
            room.promptBudget,
            SyncedRoomPromptBudget(
                preset: "large", maxChars: 24_000, memoryMaxChars: 4_000, recentWindow: 20, maxMessageChars: 2_000
            )
        )

        // Compact/partial memory and prompt budget decode with safe defaults.
        let compactJson = """
        {"id":"r2","title":"Compact","mode":"auto","goal":"","isFinal":false,"running":false,"turnLimit":6,
         "taskCounts":{"open":0,"working":0,"done":0,"failed":0,"total":0},"members":[],"tasks":[],"messages":[],
         "memory":{"decisions":["Ship it"],"notes":"ok"},
         "promptBudget":{"preset":"custom","maxChars":9000},
         "branchOrigin":{"parentRoomId":"p","parentMessageId":"m"},
         "updatedAtMs":1}
        """
        let compact = try JSONDecoder().decode(SyncedRoom.self, from: Data(compactJson.utf8))
        XCTAssertEqual(compact.memory?.decisions, ["Ship it"])
        XCTAssertEqual(compact.memory?.artifacts, [])
        XCTAssertEqual(compact.memory?.coveredCount, 0)
        XCTAssertEqual(compact.memory?.notes, "ok")
        XCTAssertEqual(compact.promptBudget?.preset, "custom")
        XCTAssertEqual(compact.promptBudget?.maxChars, 9_000)
        XCTAssertNil(compact.promptBudget?.recentWindow)
        XCTAssertEqual(compact.branchOrigin?.parentRoomId, "p")
        XCTAssertNil(compact.branchOrigin?.parentRoomTitle)
        XCTAssertNil(compact.messages.first?.references)
    }

    func testApplySnapshotPatchContinuityEpochMismatchAndRevisionGapFallback() throws {
        let baseJson = """
        {
          "version": 1, "updatedAtMs": 100, "hostName": "Mac", "selectedBotId": "bot_1",
          "groups": [{"id": "g", "name": "Personal Agents", "collapsed": false}],
          "bots": [{"id": "bot_1", "platformId": "qwen", "name": "Qwen", "groupId": "g", "activeAccountId": "acc_1", "lastActivityAt": 1}],
          "accounts": {"acc_1": {"id": "acc_1", "platformId": "qwen", "displayName": "Qwen", "handle": "h", "status": "online"}},
          "messages": {
            "bot_1": [{"id": "m1", "botId": "bot_1", "accountId": "acc_1", "role": "bot", "text": "v1", "createdAt": 1}],
            "bot_gone": [{"id": "m9", "botId": "bot_gone", "accountId": "acc_1", "role": "bot", "text": "old", "createdAt": 1}]
          },
          "approvals": {},
          "rooms": [
            {"id": "r1", "title": "Room 1", "mode": "auto", "goal": "g1", "isFinal": false, "running": true, "turnLimit": 6,
             "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0}, "members": [], "tasks": [], "messages": [], "updatedAtMs": 50},
            {"id": "r_drop", "title": "Drop", "mode": "auto", "goal": "", "isFinal": false, "running": false, "turnLimit": 6,
             "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0}, "members": [], "tasks": [], "messages": [], "updatedAtMs": 50}
          ]
        }
        """
        let base = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(baseJson.utf8))

        let patchJson = """
        {
          "type": "snapshot_patch",
          "patch": {
            "epoch": "msync_1",
            "baseRevision": 1,
            "revision": 2,
            "updatedAtMs": 200,
            "selectedBotId": null,
            "messages": {
              "upsert": {"bot_1": [{"id": "m2", "botId": "bot_1", "accountId": "acc_1", "role": "bot", "text": "v2", "createdAt": 2}]},
              "remove": ["bot_gone"]
            },
            "rooms": {
              "upsert": [
                {"id": "r1", "running": false, "speaker": "Qwen", "updatedAtMs": 150},
                {"id": "r_new", "title": "New Room", "mode": "manual", "goal": "g2", "isFinal": false, "running": false, "turnLimit": 4,
                 "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0}, "members": [], "tasks": [], "messages": [],
                 "memory": {"decisions": ["Keep it simple"]}, "updatedAtMs": 180}
              ],
              "remove": ["r_drop"]
            }
          }
        }
        """
        let envelope = try JSONDecoder().decode(MobileWsEnvelope.self, from: Data(patchJson.utf8))
        XCTAssertEqual(envelope.type, "snapshot_patch")
        let patch = try XCTUnwrap(envelope.patch)
        XCTAssertTrue(patch.hasSelectedBotId)
        XCTAssertNil(patch.selectedBotId)

        // Without a versioned base snapshot, a patch cannot be applied.
        var unversioned = SnapshotRevisionTracker()
        XCTAssertEqual(unversioned.apply(patch, to: base), .requiresFullSnapshot)

        // Versioned WS snapshot establishes the base revision (epoch is learned from the first patch).
        let snapshotEnvelope = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot","snapshotRevision":1}"#.utf8)
        )
        XCTAssertEqual(snapshotEnvelope.snapshotRevision, 1)
        var tracker = SnapshotRevisionTracker()
        tracker.recordFullSnapshot(revision: snapshotEnvelope.snapshotRevision, epoch: snapshotEnvelope.snapshotEpoch)

        guard case .applied(let next) = tracker.apply(patch, to: base) else {
            return XCTFail("Continuous patch should apply")
        }
        XCTAssertEqual(tracker.epoch, "msync_1")
        XCTAssertEqual(tracker.revision, 2)
        XCTAssertEqual(next.updatedAtMs, 200)
        XCTAssertNil(next.selectedBotId, "Explicit null selectedBotId must clear the selection")
        XCTAssertEqual(next.messages["bot_1"]?.first?.text, "v2")
        XCTAssertNil(next.messages["bot_gone"])
        XCTAssertEqual(next.rooms?.map(\.id), ["r1", "r_new"])
        let patchedRoom = try XCTUnwrap(next.rooms?.first)
        XCTAssertEqual(patchedRoom.title, "Room 1", "Partial room delta keeps untouched fields")
        XCTAssertEqual(patchedRoom.goal, "g1")
        XCTAssertFalse(patchedRoom.running)
        XCTAssertEqual(patchedRoom.speaker, "Qwen")
        XCTAssertEqual(next.rooms?.last?.memory?.decisions, ["Keep it simple"])
        XCTAssertEqual(next.bots.map(\.id), base.bots.map(\.id), "Untouched sections carry over")
        XCTAssertEqual(base.selectedBotId, "bot_1", "applySnapshotPatch must not mutate the base")

        // Re-delivering the same revision is a harmless duplicate.
        XCTAssertEqual(tracker.apply(patch, to: next), .ignoredDuplicate)

        // Epoch change (desktop restarted) requires a full snapshot even if revision numbers look sequential.
        let wrongEpoch = WorkspaceSnapshotPatch(epoch: "msync_2", baseRevision: 2, revision: 3, updatedAtMs: 300)
        XCTAssertEqual(tracker.apply(wrongEpoch, to: next), .requiresFullSnapshot)
        XCTAssertEqual(tracker.revision, 2, "Failed patch must not advance the tracker")

        // Revision gap (missed revision 3) requires a full snapshot.
        let gap = WorkspaceSnapshotPatch(epoch: "msync_1", baseRevision: 3, revision: 4, updatedAtMs: 400)
        XCTAssertEqual(tracker.apply(gap, to: next), .requiresFullSnapshot)

        // Non-increasing revision in a patch is rejected.
        let invalid = WorkspaceSnapshotPatch(epoch: "msync_1", baseRevision: 2, revision: 2, updatedAtMs: 400)
        XCTAssertEqual(tracker.apply(invalid, to: next), .requiresFullSnapshot)

        // Next continuous patch (2 -> 3) applies and keeps the previous selection when the key is omitted.
        let continuous = try JSONDecoder().decode(
            WorkspaceSnapshotPatch.self,
            from: Data(#"{"epoch":"msync_1","baseRevision":2,"revision":3,"updatedAtMs":350,"selectedBotId":"bot_1"}"#.utf8)
        )
        guard case .applied(let third) = tracker.apply(continuous, to: next) else {
            return XCTFail("Next continuous patch should apply")
        }
        XCTAssertEqual(third.selectedBotId, "bot_1")
        XCTAssertEqual(tracker.revision, 3)
    }
}
