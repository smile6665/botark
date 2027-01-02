import Foundation
import SwiftUI
import UIKit
import XCTest
@testable import BotArk

final class MobileP1Tests: XCTestCase {
    // MARK: - Live Runs decoding & patch application

    func testActiveRunsDecodingPresentAbsentAndUnknownKeys() throws {
        let legacyJson = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertNil(legacy.activeRuns, "Older desktops omit activeRuns")

        let json = """
        {
          "version": 1, "updatedAtMs": 100, "hostName": "Mac", "selectedBotId": null,
          "groups": [], "bots": [], "accounts": {}, "messages": {}, "approvals": {},
          "unknownSnapshotKey": {"nested": true},
          "activeRuns": [
            {
              "runId": "run_bot_1",
              "kind": "bot",
              "botId": "bot_qwen",
              "botName": "Qwen",
              "platformId": "qwen",
              "phase": "streaming",
              "startedAt": 1700000000000,
              "lastActivityAt": 1700000005000,
              "stuck": false,
              "lastSummary": "Reading\\n\\tfile\\u0007 \\u202Enow",
              "futureRunKey": [1, 2, 3]
            },
            {
              "runId": "run_room_1",
              "kind": "room",
              "botId": "bot_grok",
              "botName": "Grok",
              "platformId": "future-platform-z",
              "roomId": "room_1",
              "roomTitle": "Release Review",
              "phase": "waiting_approval",
              "startedAt": 1700000001000,
              "lastActivityAt": 1700000002000,
              "stuck": true,
              "lastSummary": "   "
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        let runs = try XCTUnwrap(decoded.activeRuns)
        XCTAssertEqual(runs.count, 2)

        let botRun = runs[0]
        XCTAssertEqual(botRun.id, "run_bot_1")
        XCTAssertFalse(botRun.isRoom)
        XCTAssertEqual(botRun.platformId, .qwen)
        XCTAssertEqual(botRun.phase, "streaming")
        XCTAssertEqual(botRun.startedAt, 1_700_000_000_000)
        XCTAssertEqual(botRun.lastActivityAt, 1_700_000_005_000)
        XCTAssertFalse(botRun.stuck)
        XCTAssertEqual(botRun.sanitizedSummary, "Reading file now")

        let roomRun = runs[1]
        XCTAssertTrue(roomRun.isRoom)
        XCTAssertNil(roomRun.platformId, "Unknown future platformId must not fail snapshot decoding")
        XCTAssertEqual(roomRun.roomId, "room_1")
        XCTAssertEqual(roomRun.displayTitle, "Release Review")
        XCTAssertTrue(roomRun.stuck)
        XCTAssertNil(roomRun.sanitizedSummary, "Whitespace-only summaries are hidden")

        // Elapsed formatter is pure and clamps negative deltas.
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 10_000, nowMs: 10_000), "0:00")
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 10_000, nowMs: 17_900), "0:07")
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 0, nowMs: 185_000), "0:00")
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 1_000, nowMs: 186_000), "3:05")
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 1_000, nowMs: 3_730_000), "1:02:09")
        XCTAssertEqual(LiveRunElapsedFormatter.string(startedAtMs: 50_000, nowMs: 10_000), "0:00")

        // Ordering mirrors the desktop panel: stuck -> waiting_approval -> retrying -> oldest first.
        func makeRun(_ id: String, phase: String, startedAt: Double, stuck: Bool = false) -> SyncedLiveRun {
            SyncedLiveRun(
                runId: id, kind: "bot", botName: id, phase: phase,
                startedAt: startedAt, lastActivityAt: startedAt, stuck: stuck
            )
        }
        let ordered = SyncedLiveRun.sortForDisplay([
            makeRun("newest", phase: "streaming", startedAt: 500),
            makeRun("retry", phase: "retrying", startedAt: 400),
            makeRun("oldest", phase: "streaming", startedAt: 100),
            makeRun("approval", phase: "waiting_approval", startedAt: 300),
            makeRun("stuck", phase: "streaming", startedAt: 600, stuck: true)
        ])
        XCTAssertEqual(ordered.map(\.runId), ["stuck", "approval", "retry", "oldest", "newest"])
    }

    func testApplySnapshotPatchUpdatesKeepsAndClearsActiveRuns() throws {
        let baseJson = """
        {
          "version": 1, "updatedAtMs": 10, "hostName": "Mac", "selectedBotId": null,
          "groups": [], "bots": [], "accounts": {}, "messages": {}, "approvals": {},
          "activeRuns": [
            {"runId": "r1", "kind": "bot", "botName": "Muse", "phase": "streaming", "startedAt": 1, "lastActivityAt": 2, "stuck": false}
          ]
        }
        """
        let base = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(baseJson.utf8))
        XCTAssertEqual(base.activeRuns?.map(\.runId), ["r1"])

        // Omitted activeRuns keeps the base list untouched.
        let untouched = try JSONDecoder().decode(
            WorkspaceSnapshotPatch.self,
            from: Data(#"{"epoch":"e1","baseRevision":1,"revision":2,"updatedAtMs":20}"#.utf8)
        )
        XCTAssertFalse(untouched.hasActiveRuns)
        XCTAssertEqual(applySnapshotPatch(base: base, patch: untouched).activeRuns?.map(\.runId), ["r1"])

        // Present activeRuns replaces the list.
        let replaced = try JSONDecoder().decode(
            WorkspaceSnapshotPatch.self,
            from: Data(#"""
            {"epoch":"e1","baseRevision":2,"revision":3,"updatedAtMs":30,
             "activeRuns":[
               {"runId":"r2","kind":"room","botName":"Grok","roomId":"room_9","roomTitle":"Design","phase":"waiting_tool","startedAt":5,"lastActivityAt":6,"stuck":true},
               {"runId":"r3","kind":"bot","botName":"Hermes","phase":"queued","startedAt":7,"lastActivityAt":7,"stuck":false}
             ]}
            """#.utf8)
        )
        XCTAssertTrue(replaced.hasActiveRuns)
        let afterReplace = applySnapshotPatch(base: base, patch: replaced)
        XCTAssertEqual(afterReplace.activeRuns?.map(\.runId), ["r2", "r3"])
        XCTAssertEqual(afterReplace.activeRuns?.first?.roomTitle, "Design")
        XCTAssertEqual(base.activeRuns?.map(\.runId), ["r1"], "applySnapshotPatch must not mutate the base")

        // Empty array clears the list.
        let emptied = try JSONDecoder().decode(
            WorkspaceSnapshotPatch.self,
            from: Data(#"{"epoch":"e1","baseRevision":3,"revision":4,"updatedAtMs":40,"activeRuns":[]}"#.utf8)
        )
        XCTAssertEqual(applySnapshotPatch(base: afterReplace, patch: emptied).activeRuns, [])

        // Explicit null clears the list too.
        let nulled = try JSONDecoder().decode(
            WorkspaceSnapshotPatch.self,
            from: Data(#"{"epoch":"e1","baseRevision":3,"revision":4,"updatedAtMs":40,"activeRuns":null}"#.utf8)
        )
        XCTAssertTrue(nulled.hasActiveRuns)
        XCTAssertNil(applySnapshotPatch(base: afterReplace, patch: nulled).activeRuns)

        // Round-tripping a patch through Codable preserves activeRuns.
        let encoded = try JSONEncoder().encode(replaced)
        let redecoded = try JSONDecoder().decode(WorkspaceSnapshotPatch.self, from: encoded)
        XCTAssertEqual(redecoded.activeRuns, replaced.activeRuns)
        XCTAssertTrue(redecoded.hasActiveRuns)
    }

    // MARK: - Capabilities

    func testSyncCapabilitiesIncludeLiveRunsV1AndAllEightFlags() throws {
        let expected = [
            "orca-platform-v1",
            "room-create-v1",
            "decisions-v1",
            "secret-input-v1",
            "extended-platforms-v1",
            "room-memory-v1",
            "snapshot-patch-v1",
            "live-runs-v1"
        ]
        XCTAssertEqual(DesktopBridgeClient.liveRunsCapability, "live-runs-v1")
        XCTAssertEqual(DesktopBridgeClient.syncCapabilityList, expected)
        XCTAssertEqual(DesktopBridgeClient.syncCapabilityList.count, 8)
        XCTAssertEqual(DesktopBridgeClient.syncCapabilities, expected.joined(separator: ","))
        let hello = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(DesktopBridgeClient.makeHelloFrame().utf8)) as? [String: Any]
        )
        XCTAssertEqual(hello["capabilities"] as? [String], expected)
    }

    // MARK: - Endpoint request construction

    func testP1EndpointRequestConstruction() throws {
        let desktop = Self.makeDesktop()

        let stop = try DesktopBridgeClient.makeStopLiveRunRequest(desktop: desktop, runId: "run:bot/1 a")
        XCTAssertEqual(stop.httpMethod, "POST")
        XCTAssertEqual(stop.url?.absoluteString, "http://127.0.0.1:19472/api/mobile/v1/live-runs/run:bot%2F1%20a/stop")
        XCTAssertEqual(stop.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        XCTAssertNil(stop.httpBody, "Stop request must send an empty body")

        let templates = try DesktopBridgeClient.makeFetchPromptTemplatesRequest(desktop: desktop)
        XCTAssertEqual(templates.httpMethod, "GET")
        XCTAssertEqual(templates.url?.absoluteString, "http://127.0.0.1:19472/api/mobile/v1/prompt-templates")
        XCTAssertEqual(templates.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")

        let botMd = try DesktopBridgeClient.makeExportBotRequest(desktop: desktop, botId: "bot 1/x", format: .md)
        XCTAssertEqual(botMd.httpMethod, "GET")
        XCTAssertEqual(botMd.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        let botMdComponents = try XCTUnwrap(URLComponents(url: XCTUnwrap(botMd.url), resolvingAgainstBaseURL: false))
        XCTAssertEqual(botMdComponents.percentEncodedPath, "/api/mobile/v1/bots/bot%201%2Fx/export")
        XCTAssertEqual(botMdComponents.queryItems?.first(where: { $0.name == "format" })?.value, "md")

        let botJson = try DesktopBridgeClient.makeExportBotRequest(desktop: desktop, botId: "bot_1", format: .json)
        let botJsonComponents = try XCTUnwrap(URLComponents(url: XCTUnwrap(botJson.url), resolvingAgainstBaseURL: false))
        XCTAssertEqual(botJsonComponents.path, "/api/mobile/v1/bots/bot_1/export")
        XCTAssertEqual(botJsonComponents.queryItems?.first(where: { $0.name == "format" })?.value, "json")

        let roomMd = try DesktopBridgeClient.makeExportRoomRequest(desktop: desktop, roomId: "room/9", format: .md)
        XCTAssertEqual(roomMd.httpMethod, "GET")
        XCTAssertEqual(roomMd.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        let roomComponents = try XCTUnwrap(URLComponents(url: XCTUnwrap(roomMd.url), resolvingAgainstBaseURL: false))
        XCTAssertEqual(roomComponents.percentEncodedPath, "/api/mobile/v1/rooms/room%2F9/export")
        XCTAssertEqual(roomComponents.queryItems?.first(where: { $0.name == "format" })?.value, "md")
    }

    /// Desktop #312 derives `allowedPlatforms` per export request from `?caps=`; omitting it fails
    /// closed with 404 for Orca / Qwen / Doubao / Today / Gemini / Gemini Web bots and room members.
    func testExportRequestsAdvertiseAllEightSyncCapabilities() throws {
        let desktop = Self.makeDesktop()
        let expectedCaps = [
            "orca-platform-v1",
            "room-create-v1",
            "decisions-v1",
            "secret-input-v1",
            "extended-platforms-v1",
            "room-memory-v1",
            "snapshot-patch-v1",
            "live-runs-v1"
        ]
        XCTAssertEqual(DesktopBridgeClient.syncCapabilityList, expectedCaps)

        let requests: [(String, TranscriptExportFormat, URLRequest)] = [
            ("/api/mobile/v1/bots/bot_orca/export", .md, try DesktopBridgeClient.makeExportBotRequest(desktop: desktop, botId: "bot_orca", format: .md)),
            ("/api/mobile/v1/bots/bot_qwen/export", .json, try DesktopBridgeClient.makeExportBotRequest(desktop: desktop, botId: "bot_qwen", format: .json)),
            ("/api/mobile/v1/rooms/room_1/export", .md, try DesktopBridgeClient.makeExportRoomRequest(desktop: desktop, roomId: "room_1", format: .md)),
            ("/api/mobile/v1/rooms/room_1/export", .json, try DesktopBridgeClient.makeExportRoomRequest(desktop: desktop, roomId: "room_1", format: .json))
        ]
        for (path, format, request) in requests {
            XCTAssertEqual(
                request.url?.absoluteString,
                "http://127.0.0.1:19472\(path)?format=\(format.rawValue)&caps=\(expectedCaps.joined(separator: ","))"
            )
            let components = try XCTUnwrap(URLComponents(url: XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            XCTAssertEqual(components.path, path)
            XCTAssertEqual(components.queryItems?.first(where: { $0.name == "format" })?.value, format.rawValue)
            let caps = try XCTUnwrap(components.queryItems?.first(where: { $0.name == "caps" })?.value, "export URL must carry ?caps=")
            XCTAssertEqual(caps.split(separator: ",").map(String.init), expectedCaps)
            XCTAssertTrue(caps.split(separator: ",").contains("orca-platform-v1"))
            XCTAssertTrue(caps.split(separator: ",").contains("extended-platforms-v1"))
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer secret-token")
        }
    }

    // MARK: - Endpoint response decoding (through URLSession with a stub protocol)

    func testP1EndpointResponseDecodingAndErrorMapping() async throws {
        let client = Self.makeStubbedClient()
        let desktop = Self.makeDesktop()

        StubURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/api/mobile/v1/live-runs/run_1/stop")
            XCTAssertEqual(request.httpMethod, "POST")
            return (200, #"{"ok":true,"stopped":true}"#)
        }
        let stopped = try await client.stopLiveRun(desktop: desktop, runId: "run_1")
        XCTAssertTrue(stopped.ok)
        XCTAssertEqual(stopped.stopped, true)
        XCTAssertFalse(stopped.isRunNotFound)

        StubURLProtocol.handler = { _ in (404, #"{"ok":false,"code":"run_not_found"}"#) }
        let missing = try await client.stopLiveRun(desktop: desktop, runId: "gone")
        XCTAssertFalse(missing.ok)
        XCTAssertTrue(missing.isRunNotFound)

        StubURLProtocol.handler = { _ in (401, #"{"ok":false}"#) }
        do {
            _ = try await client.stopLiveRun(desktop: desktop, runId: "run_1")
            XCTFail("401 must surface as unauthorized")
        } catch DesktopBridgeError.unauthorized {
            // expected
        }

        StubURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/api/mobile/v1/prompt-templates")
            return (200, #"""
            {"ok":true,"templates":[
              {"id":"t1","title":"Review PR","description":"Check diffs","trigger":"review","category":"dev",
               "body":"Review {{repo}} on {{date}}{{cursor}}","variables":["repo"],"updatedAt":1700000000000},
              {"id":"t2","title":"要約","body":"{{topic}} を要約して","updatedAt":1700000001000}
            ]}
            """#)
        }
        let templates = try await client.fetchPromptTemplates(desktop: desktop)
        XCTAssertEqual(templates.count, 2)
        XCTAssertEqual(templates[0].trigger, "review")
        XCTAssertEqual(templates[0].variables, ["repo"])
        XCTAssertEqual(templates[0].fillableVariables, ["repo"])
        XCTAssertEqual(templates[1].title, "要約")
        XCTAssertEqual(templates[1].variables, ["topic"], "Missing server variables fall back to body extraction")

        StubURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.query, "format=json&caps=\(DesktopBridgeClient.syncCapabilities)")
            return (200, #"{"ok":true,"format":"json","filename":"Qwen.json","mimeType":"application/json","content":"{\"messages\":[]}","truncated":true}"#)
        }
        let exported = try await client.exportBot(desktop: desktop, botId: "bot_1", format: .json)
        XCTAssertTrue(exported.ok)
        XCTAssertEqual(exported.format, "json")
        XCTAssertEqual(exported.filename, "Qwen.json")
        XCTAssertEqual(exported.mimeType, "application/json")
        XCTAssertEqual(exported.content, #"{"messages":[]}"#)
        XCTAssertTrue(exported.truncated)

        StubURLProtocol.handler = { _ in
            (200, ##"{"ok":true,"format":"md","filename":"Room.md","mimeType":"text/markdown","content":"# Room","truncated":false}"##)
        }
        let roomExport = try await client.exportRoom(desktop: desktop, roomId: "room_1", format: .md)
        XCTAssertEqual(roomExport.filename, "Room.md")
        XCTAssertEqual(roomExport.content, "# Room")
        XCTAssertFalse(roomExport.truncated)

        StubURLProtocol.handler = { _ in (500, #"{"ok":false,"message":"boom"}"#) }
        do {
            _ = try await client.exportRoom(desktop: desktop, roomId: "room_1", format: .md)
            XCTFail("500 must throw")
        } catch DesktopBridgeError.serverError(let message) {
            XCTAssertEqual(message, "boom")
        }
        StubURLProtocol.handler = nil
    }

    // MARK: - Store live-run stop, prompt-template cache & export gating

    @MainActor
    func testStoreStopLiveRunDoubleTapGuardNotFoundAndPromptTemplateCache() async throws {
        let bridge = P1MockBridge()
        let store = BotArkStore(bridge: bridge, autoConnect: false)
        store.wipeAllLocalData()
        defer { store.wipeAllLocalData() }
        store.pairedDesktop = Self.makeDesktop()

        let run = SyncedLiveRun(
            runId: "run_1", kind: "bot", botId: "bot_1", botName: "Qwen", platformId: .qwen,
            phase: "streaming", startedAt: 1, lastActivityAt: 2, stuck: true
        )
        let roomRun = SyncedLiveRun(
            runId: "run_2", kind: "room", botId: "bot_2", botName: "Grok", roomId: "room_1", roomTitle: "Review",
            phase: "waiting_approval", startedAt: 3, lastActivityAt: 4, stuck: false
        )
        store.snapshot.activeRuns = [run, roomRun]
        XCTAssertEqual(store.activeLiveRuns.map(\.runId), ["run_1", "run_2"])

        // Offline: fails without calling the bridge.
        store.connectionState = .offline(hostName: "Test Mac")
        let offlineResult = await store.stopLiveRun(run)
        guard case .failed = offlineResult else { return XCTFail("Offline stop should fail") }
        let offlineStops = await bridge.stoppedRunIds
        XCTAssertTrue(offlineStops.isEmpty)

        store.connectionState = .connected(hostName: "Test Mac", activeHost: "127.0.0.1")

        // Double-tap guard: an already-stopping run returns nil and does not dispatch again.
        store.stoppingLiveRunIds.insert(run.runId)
        let ignored = await store.stopLiveRun(run)
        XCTAssertNil(ignored)
        store.stoppingLiveRunIds.remove(run.runId)

        let stopped = await store.stopLiveRun(run)
        XCTAssertEqual(stopped, .stopped)
        XCTAssertEqual(store.snapshot.activeRuns?.map(\.runId), ["run_2"])
        XCTAssertFalse(store.stoppingLiveRunIds.contains(run.runId))

        // 404 run_not_found removes the stale run and reports alreadyFinished.
        await bridge.setStopResponse(StopLiveRunApiResponse(ok: false, code: "run_not_found"))
        let notFound = await store.stopLiveRun(roomRun)
        XCTAssertEqual(notFound, .alreadyFinished)
        XCTAssertEqual(store.snapshot.activeRuns, [])

        // Prompt templates cache: populated when reachable, preserved on error, cleared on unpair.
        let sample = SyncedPromptTemplate(id: "t1", title: "Review", trigger: "review", body: "Hi {{name}}", variables: ["name"])
        await bridge.setTemplates(.success([sample]))
        await store.refreshPromptTemplates()
        XCTAssertEqual(store.promptTemplates, [sample])

        await bridge.setTemplates(.failure(DesktopBridgeError.serverError("404")))
        await store.refreshPromptTemplates()
        XCTAssertEqual(store.promptTemplates, [sample], "Failed refresh keeps previous cache")

        do {
            _ = try await store.exportBotTranscript(botId: "bot_1", format: .md)
            XCTFail("Export error should propagate")
        } catch {
            // expected
        }
        await bridge.setExportResult(TranscriptExportResult(format: "md", filename: "a.md", mimeType: "text/markdown", content: "# hi"))
        let result = try await store.exportRoomTranscript(roomId: "room_1", format: .md)
        XCTAssertEqual(result.content, "# hi")

        store.unpairDesktop()
        XCTAssertTrue(store.promptTemplates.isEmpty)
    }

    // MARK: - Prompt template engine

    func testPromptTemplateSlashFilterVariableExtractionAndInsertion() {
        // Slash query only activates at the start of the composer and never during IME composition.
        XCTAssertEqual(PromptTemplateEngine.activeSlashQuery(in: "/", isComposing: false)?.query, "")
        XCTAssertEqual(PromptTemplateEngine.activeSlashQuery(in: "/rev", isComposing: false)?.query, "rev")
        XCTAssertEqual(PromptTemplateEngine.activeSlashQuery(in: "/要約", isComposing: false)?.query, "要約")
        XCTAssertEqual(PromptTemplateEngine.activeSlashQuery(in: "/한글", isComposing: false)?.query, "한글")
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "/rev", isComposing: true), "IME marked text must suppress the popup")
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "/にほ", isComposing: true))
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "hello /rev", isComposing: false), "Slash must be at the start")
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "/rev now", isComposing: false))
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "/a/b", isComposing: false))
        XCTAssertNil(PromptTemplateEngine.activeSlashQuery(in: "", isComposing: false))

        let templates = [
            SyncedPromptTemplate(id: "1", title: "Summarize text", trigger: "sum", body: "Summarize {{text}}"),
            SyncedPromptTemplate(id: "2", title: "Review pull request", trigger: "review", body: "Review {{repo}}"),
            SyncedPromptTemplate(id: "3", title: "Deep dive", trigger: "rev", body: "Deep dive"),
            SyncedPromptTemplate(id: "4", title: "要約テンプレート", body: "要約して"),
            SyncedPromptTemplate(id: "5", title: "Release notes", description: "review release", body: "Notes")
        ]
        XCTAssertEqual(PromptTemplateEngine.filter(templates, query: "").map(\.id), ["1", "2", "3", "4", "5"])
        XCTAssertEqual(
            PromptTemplateEngine.filter(templates, query: "rev").map(\.id),
            ["3", "2", "5"],
            "Exact trigger beats trigger prefix which beats substring"
        )
        XCTAssertEqual(PromptTemplateEngine.filter(templates, query: "/REVIEW").map(\.id), ["2", "5"])
        XCTAssertEqual(PromptTemplateEngine.filter(templates, query: "要約").map(\.id), ["4"])
        XCTAssertEqual(PromptTemplateEngine.filter(templates, query: "smrz").map(\.id), ["1"], "Subsequence match on title")
        XCTAssertTrue(PromptTemplateEngine.filter(templates, query: "zzzz").isEmpty)

        // Variable extraction: unique, ordered, reserved names excluded, escapes and invalid spans literal.
        let body = "Hi {{name}}, review {{ repo }} on {{date}} for {{bot}}. {{name}} again \\{{literal}} {{ }} {{bad!}} {{cursor}}"
        XCTAssertEqual(PromptTemplateEngine.extractVariables(in: body), ["name", "repo"])
        XCTAssertTrue(PromptTemplateEngine.usesClipboard("Paste: {{ clipboard }}"))
        XCTAssertFalse(PromptTemplateEngine.usesClipboard("Literal: \\{{clipboard}}"))

        // Single-pass fill: context tokens, cursor caret, missing variables verbatim, no re-scanning of values.
        let fill = PromptTemplateEngine.fill(
            body: "📋 {{clipboard}}\nRepo: {{repo}}\n{{cursor}}By {{bot}} on {{date}} {{missing}}",
            values: ["repo": "{{cursor}}"],
            context: PromptTemplateEngine.FillContext(date: "2026-12-25", botName: "Qwen", clipboard: "clip")
        )
        XCTAssertEqual(fill.text, "📋 clip\nRepo: {{cursor}}\nBy Qwen on 2026-12-25 {{missing}}")
        XCTAssertEqual(fill.missing, ["missing"])
        let expectedPrefix = "📋 clip\nRepo: {{cursor}}\n"
        XCTAssertEqual(fill.cursorOffset, expectedPrefix.utf16.count)

        // Insertion replaces the leading `/query` and places the caret; it only returns draft text.
        let template = SyncedPromptTemplate(
            id: "t", title: "Review", trigger: "rev",
            body: "Review {{repo}}: {{cursor}}\nClip={{clipboard}} Bot={{bot}}",
            variables: ["repo"]
        )
        let inserted = PromptTemplateEngine.inserting(
            template: template,
            values: ["repo": "botark"],
            context: PromptTemplateEngine.FillContext(date: "2026-12-25", botName: "Grok", clipboard: "pasted"),
            into: "/rev"
        )
        XCTAssertEqual(inserted.text, "Review botark: \nClip=pasted Bot=Grok")
        XCTAssertEqual(inserted.caretUTF16, "Review botark: ".utf16.count)

        let withoutSlash = PromptTemplateEngine.inserting(template: template, values: ["repo": "x"], into: "Note")
        XCTAssertTrue(withoutSlash.text.hasPrefix("Note Review x: "))
        XCTAssertEqual(withoutSlash.caretUTF16, "Note Review x: ".utf16.count)

        XCTAssertEqual(
            PromptTemplateEngine.isoDateString(
                for: Date(timeIntervalSince1970: 1_700_000_000),
                timeZone: TimeZone(secondsFromGMT: 0)!
            ),
            "2023-11-14"
        )
    }

    @MainActor
    func testPromptTemplateComposerStateRespectsImeFillSheetAndClipboard() {
        let state = PromptTemplateComposerState()
        let simple = SyncedPromptTemplate(id: "s", title: "Simple", trigger: "s", body: "Hello {{cursor}}world")
        let withVars = SyncedPromptTemplate(id: "v", title: "Vars", trigger: "v", body: "Hi {{name}}", variables: ["name"])
        let withClip = SyncedPromptTemplate(id: "c", title: "Clip", trigger: "c", body: "[{{clipboard}}]")

        // While composing (IME), suggestions stay empty even if the draft starts with `/`.
        state.isComposing = true
        var draft = "/s"
        XCTAssertNil(state.slashQuery(in: draft))
        XCTAssertTrue(state.suggestions(in: draft, templates: [simple]).isEmpty)

        state.isComposing = false
        XCTAssertEqual(
            state.suggestions(in: draft, templates: [simple, withVars]).map(\.id),
            ["s", "v"],
            "Exact trigger ranks first; `s` also fuzzy-matches the title `Vars`"
        )
        XCTAssertEqual(state.suggestions(in: "/z", templates: [simple, withVars]).map(\.id), [])

        // Templates with variables open the fill sheet and leave the draft untouched until confirmed.
        draft = "/v"
        state.select(withVars, draft: &draft, contextName: "Qwen", clipboardProvider: { "clip" })
        XCTAssertEqual(state.fillingTemplate, withVars)
        XCTAssertEqual(draft, "/v")
        state.insert(withVars, values: ["name": "Ada"], draft: &draft, contextName: "Qwen", clipboardProvider: { "clip" })
        XCTAssertEqual(draft, "Hi Ada")
        XCTAssertNil(state.fillingTemplate)
        XCTAssertEqual(state.pendingCaretUTF16, "Hi Ada".utf16.count)

        // Clipboard is only read when the template actually uses {{clipboard}}.
        var clipboardReads = 0
        draft = "/s"
        state.select(simple, draft: &draft, contextName: "Qwen", clipboardProvider: { clipboardReads += 1; return "clip" })
        XCTAssertEqual(draft, "Hello world")
        XCTAssertEqual(state.pendingCaretUTF16, "Hello ".utf16.count)
        XCTAssertEqual(clipboardReads, 0)

        draft = "/c"
        state.select(withClip, draft: &draft, contextName: "Qwen", clipboardProvider: { clipboardReads += 1; return "pasted" })
        XCTAssertEqual(draft, "[pasted]")
        XCTAssertEqual(clipboardReads, 1)
    }

    // MARK: - Export filename sanitization & temp file lifecycle

    func testTranscriptExportFilenameSanitizationAndTempFileLifecycle() throws {
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("../../etc/passwd", format: .md), "passwd.md")
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("..\\..\\evil.json", format: .json), "evil.json")
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("Chat: \"Qwen\"?.md", format: .md), "Chat_ _Qwen__.md")
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("   ", format: .json), "transcript.json")
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("notes.txt", format: .md), "notes.md")
        XCTAssertEqual(TranscriptExportFileWriter.sanitizedFilename("a\u{202E}b\u{0007}.json", format: .json), "ab.json")
        let long = TranscriptExportFileWriter.sanitizedFilename(String(repeating: "あ", count: 200), format: .md)
        XCTAssertLessThanOrEqual(long.utf8.count, TranscriptExportFileWriter.maxFilenameUTF8Bytes)
        XCTAssertTrue(long.hasSuffix(".md"))

        let base = FileManager.default.temporaryDirectory.appendingPathComponent("botark-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let result = TranscriptExportResult(
            format: "md", filename: "../Release Review.md", mimeType: "text/markdown", content: "# Hello"
        )
        let url = try TranscriptExportFileWriter.writeTemporaryFile(result: result, format: .md, in: base)
        XCTAssertEqual(url.lastPathComponent, "Release Review.md")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "# Hello")
        TranscriptExportFileWriter.cleanup(url)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }

    // MARK: - Composer IME send clearing & export banner timing

    /// Sending while a Japanese/Chinese/Korean IME has marked text sets `draft = ""`; the text view
    /// must clear immediately so ending composition cannot resurrect the sent text into the draft.
    @MainActor
    func testComposerClearsDraftDuringImeCompositionOnSendWithoutResurrecting() {
        var boundText = "こんにちは"
        var composing = false
        var caret: Int?
        let composer = ComposerTextView(
            text: Binding(get: { boundText }, set: { boundText = $0 }),
            placeholder: "Message",
            isEnabled: true,
            isComposing: Binding(get: { composing }, set: { composing = $0 }),
            pendingCaretUTF16: Binding(get: { caret }, set: { caret = $0 })
        )
        let coordinator = composer.makeCoordinator()
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 120))
        let textView = UITextView(frame: window.bounds)
        window.addSubview(textView)
        window.isHidden = false
        _ = textView.becomeFirstResponder()
        textView.text = "こんにちは"
        textView.setMarkedText("にほん", selectedRange: NSRange(location: 3, length: 0))
        XCTAssertNotNil(textView.markedTextRange, "Setup requires active IME marked text")

        // Non-empty programmatic updates during composition still must not clobber marked text.
        coordinator.apply(text: "こんにちは世界", to: textView, force: false)
        XCTAssertTrue(textView.text.hasPrefix("こんにちは"))
        XCTAssertNotNil(textView.markedTextRange)

        // Send clears the draft mid-composition.
        boundText = ""
        coordinator.apply(text: "", to: textView, force: false)
        XCTAssertEqual(textView.text, "")
        XCTAssertNil(textView.markedTextRange)

        // Ending composition afterwards must keep the draft empty (no double-send resurrection).
        textView.unmarkText()
        coordinator.textViewDidChange(textView)
        XCTAssertEqual(boundText, "")
        XCTAssertFalse(composing)
        window.isHidden = true
    }

    @MainActor
    func testTruncatedExportBannerShowsAfterShareSheetClosesAndOnlyOnce() throws {
        let presenter = TranscriptExportPresenter()
        defer { presenter.cancelBanner() }
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("botark-share-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let result = TranscriptExportResult(format: "md", filename: "Long.md", mimeType: "text/markdown", content: "# long", truncated: true)
        let url = try TranscriptExportFileWriter.writeTemporaryFile(result: result, format: .md, in: base)

        presenter.shareFile = TranscriptExportPresenter.ShareFile(url: url, truncated: true)
        XCTAssertNil(presenter.banner, "Truncation notice must not appear underneath the open share sheet")

        presenter.finishSharing()
        XCTAssertNil(presenter.shareFile)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertEqual(presenter.banner?.kind, .info)
        XCTAssertEqual(presenter.banner?.text, String(localized: "Export was shortened to fit mobile sync limits."))

        // A second dismissal callback must be a no-op.
        presenter.banner = nil
        presenter.finishSharing()
        XCTAssertNil(presenter.banner)

        // Non-truncated exports close quietly.
        let plainURL = try TranscriptExportFileWriter.writeTemporaryFile(
            result: TranscriptExportResult(format: "md", filename: "Short.md", mimeType: "text/markdown", content: "# hi"),
            format: .md,
            in: base
        )
        presenter.shareFile = TranscriptExportPresenter.ShareFile(url: plainURL, truncated: false)
        presenter.finishSharing()
        XCTAssertNil(presenter.banner)
    }

    // MARK: - Localization parity (en, zh-Hans, ko, ja)

    func testLocalizationParityAcrossEnglishChineseKoreanAndJapanese() throws {
        func stringsTable(_ language: String, _ table: String) throws -> [String: String] {
            let lproj = try XCTUnwrap(
                Bundle.main.path(forResource: language, ofType: "lproj"),
                "\(language).lproj must be bundled"
            )
            let file = (lproj as NSString).appendingPathComponent("\(table).strings")
            let dict = try XCTUnwrap(NSDictionary(contentsOfFile: file) as? [String: String], "\(language)/\(table).strings")
            return dict
        }

        func formatSpecifiers(_ value: String) -> [String] {
            let pattern = #"%(?:\d+\$)?(@|lld|ld|d|i|u|f|%)"#
            let regex = try! NSRegularExpression(pattern: pattern)
            let ns = value as NSString
            return regex.matches(in: value, range: NSRange(location: 0, length: ns.length)).map {
                ns.substring(with: $0.range(at: 1))
            }
        }

        XCTAssertTrue(Bundle.main.localizations.contains("ja"), "ja must be a registered localization")

        for table in ["Localizable", "InfoPlist"] {
            let english = try stringsTable("en", table)
            XCTAssertFalse(english.isEmpty)
            for language in ["zh-Hans", "ko", "ja"] {
                let localized = try stringsTable(language, table)
                for (key, englishValue) in english {
                    let translated = try XCTUnwrap(localized[key], "Missing \(table) key in \(language): \(key)")
                    XCTAssertFalse(
                        translated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        "Empty \(table) translation in \(language): \(key)"
                    )
                    XCTAssertEqual(
                        formatSpecifiers(translated),
                        formatSpecifiers(englishValue),
                        "Format specifiers differ for \(table) key in \(language): \(key)"
                    )
                }
            }
        }

        // Spot-check natural Japanese strings resolve through the bundle (including format substitution).
        let jaPath = try XCTUnwrap(Bundle.main.path(forResource: "ja", ofType: "lproj"))
        let ja = try XCTUnwrap(Bundle(path: jaPath))
        XCTAssertEqual(ja.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "スキャンしてペアリング")
        XCTAssertEqual(ja.localizedString(forKey: "Live Runs", value: nil, table: nil), "ライブ実行")
        XCTAssertEqual(ja.localizedString(forKey: "Copy as Markdown", value: nil, table: nil), "Markdown としてコピー")
        let stopFormat = ja.localizedString(forKey: "Stop %@", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(stopFormat, "Qwen"), "Qwen を停止")
        XCTAssertNotEqual(
            ja.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist"),
            "NSCameraUsageDescription"
        )
    }

    func testRoomEligibilityEmptyStateNamesTodayInsteadOfOrcaAcrossLocales() throws {
        let key = "No connected room-eligible desktop bots found. Connect at least two bots in BotArk Desktop (Today bots can't join collaboration rooms yet)."
        let expected: [String: String] = [
            "en": "No connected room-eligible desktop bots found. Connect at least two bots in BotArk Desktop (Today bots can't join collaboration rooms yet).",
            "zh-Hans": "暂无可用成员，请先在电脑端 BotArk 连接至少两个智能体（Today Bot 暂不支持协作群聊）。",
            "ja": "ルームに参加できる接続済みのデスクトップ Bot がありません。BotArk デスクトップで 2 つ以上の Bot を接続してください（Today Bot はコラボレーションルームにまだ対応していません）。",
            "ko": "대화방에 넣을 수 있는 연결된 데스크톱 Bot이 없어요. BotArk 데스크톱에서 Bot을 두 개 이상 연결해 주세요(Today Bot은 아직 협업 대화방에 참여할 수 없어요)."
        ]
        for (language, copy) in expected {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            let bundle = try XCTUnwrap(Bundle(path: path))
            let localized = bundle.localizedString(forKey: key, value: nil, table: nil)
            XCTAssertEqual(localized, copy, "Unexpected \(language) room empty-state copy")
            XCTAssertTrue(localized.contains("Today"))
            XCTAssertFalse(localized.contains("Orca"))
        }
    }

    // MARK: - Helpers

    private static func makeDesktop() -> PairedDesktopInfo {
        PairedDesktopInfo(
            deviceId: "ios_p1_test",
            deviceToken: "secret-token",
            hostName: "Test Mac",
            activeHost: "127.0.0.1",
            candidateHosts: ["127.0.0.1"],
            port: 19472,
            fingerprint: "AA",
            pairedAtMs: 1
        )
    }

    private static func makeStubbedClient() -> DesktopBridgeClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)
        return DesktopBridgeClient(session: session, wsSession: session)
    }
}

private actor P1MockBridge: DesktopBridgeServing {
    private(set) var stoppedRunIds: [String] = []
    private var stopResponse = StopLiveRunApiResponse(ok: true, stopped: true)
    private var templatesResult: Result<[SyncedPromptTemplate], Error> = .success([])
    private var exportResult: Result<TranscriptExportResult, Error> = .failure(DesktopBridgeError.serverError("not set"))

    func setStopResponse(_ response: StopLiveRunApiResponse) { stopResponse = response }
    func setTemplates(_ result: Result<[SyncedPromptTemplate], Error>) { templatesResult = result }
    func setExportResult(_ result: TranscriptExportResult) { exportResult = .success(result) }

    func pair(payload: PairingPayload) async throws -> (PairedDesktopInfo, WorkspaceSnapshot, [DirectHermesCredential]) {
        throw DesktopBridgeError.invalidResponse("Not used")
    }
    func probeBestHost(hosts: [String], port: Int) async -> String? { hosts.first }
    func fetchSnapshotState(desktop: PairedDesktopInfo) async throws -> DesktopSnapshotState {
        DesktopSnapshotState(snapshot: .empty)
    }
    func sendMessage(desktop: PairedDesktopInfo, botId: String, text: String, clientMessageId: String, attachments: [MobileOutboundAttachment]) async throws -> String? { clientMessageId }
    func stopGeneration(desktop: PairedDesktopInfo, botId: String) async {}
    func startNewSession(desktop: PairedDesktopInfo, botId: String) async {}
    func sendRoomMessage(desktop: PairedDesktopInfo, roomId: String, text: String, clientMessageId: String) async throws -> String? { clientMessageId }
    func stopRoom(desktop: PairedDesktopInfo, roomId: String) async {}
    func sendConclusionToParent(desktop: PairedDesktopInfo, roomId: String, messageId: String) async throws -> SendConclusionApiResponse {
        SendConclusionApiResponse(ok: true)
    }
    func createRoom(desktop: PairedDesktopInfo, request requestBody: CreateRoomRequest) async throws -> CreateRoomApiResponse {
        CreateRoomApiResponse(ok: true, roomId: "r", room: nil, code: nil, message: nil)
    }
    func decideApproval(desktop: PairedDesktopInfo, accountId: String, platformId: PlatformId, approvalId: String, decision: String) async throws {}
    func decideDecision(desktop: PairedDesktopInfo, decisionId: String, optionId: String, clientRequestId: String, secretValue: String?, secretScope: String?) async throws -> DecideDecisionApiResponse {
        DecideDecisionApiResponse(ok: true, decisionId: decisionId, optionId: optionId, status: "resolved", alreadyResolved: nil, code: nil, message: nil)
    }
    func stopLiveRun(desktop: PairedDesktopInfo, runId: String) async throws -> StopLiveRunApiResponse {
        stoppedRunIds.append(runId)
        return stopResponse
    }
    func fetchPromptTemplates(desktop: PairedDesktopInfo) async throws -> [SyncedPromptTemplate] {
        try templatesResult.get()
    }
    func exportBot(desktop: PairedDesktopInfo, botId: String, format: TranscriptExportFormat) async throws -> TranscriptExportResult {
        try exportResult.get()
    }
    func exportRoom(desktop: PairedDesktopInfo, roomId: String, format: TranscriptExportFormat) async throws -> TranscriptExportResult {
        try exportResult.get()
    }
    func connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: (@Sendable () -> Void)?,
        onEvent: @escaping @Sendable (MobileWsEnvelope) -> Void,
        onDisconnect: @escaping @Sendable (WebSocketDisconnectDiagnostic) -> Void
    ) async {}
    func disconnectWebSocket() async {}
}

private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, String))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler, let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let (status, body) = handler(request)
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
