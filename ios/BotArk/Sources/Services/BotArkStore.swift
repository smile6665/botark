import Foundation
import Observation
import SwiftUI
import UserNotifications

public enum BridgeConnectionState: Equatable {
    case unpaired
    case connecting
    /// HTTP snapshot succeeded, but the live WebSocket handshake is still pending or reconnecting.
    case syncing(hostName: String, activeHost: String)
    case connected(hostName: String, activeHost: String)
    case offline(hostName: String)

    /// True only when the live WebSocket handshake has completed.
    public var isBridgeConnected: Bool {
        if case .connected = self { return true }
        return false
    }

    /// True when the desktop HTTP API is reachable (live WS open or HTTP-only syncing).
    public var isDesktopReachable: Bool {
        switch self {
        case .connected, .syncing: return true
        case .unpaired, .connecting, .offline: return false
        }
    }
}

/// Exponential reconnect backoff (3s → 6s → 12s → 24s → 30s cap) with ±20% jitter.
/// `attempt` is never reset by HTTP snapshot success; it resets only once the live
/// WebSocket has stayed open for `stabilityThreshold` (30s).
internal struct ReconnectBackoffPolicy: Sendable {
    static let defaultBaseDelay: TimeInterval = 3
    static let defaultMaxDelay: TimeInterval = 30
    static let defaultStabilityThreshold: TimeInterval = 30
    static let jitterFraction: TimeInterval = 0.2

    let baseDelay: TimeInterval
    let maxDelay: TimeInterval
    let stabilityThreshold: TimeInterval
    let randomUnit: @Sendable () -> Double
    let now: @Sendable () -> Date

    private(set) var attempt: Int = 0
    private(set) var connectedAt: Date?
    private(set) var receivedFirstFrame = false

    init(
        baseDelay: TimeInterval = ReconnectBackoffPolicy.defaultBaseDelay,
        maxDelay: TimeInterval = ReconnectBackoffPolicy.defaultMaxDelay,
        stabilityThreshold: TimeInterval = ReconnectBackoffPolicy.defaultStabilityThreshold,
        randomUnit: @escaping @Sendable () -> Double = { Double.random(in: 0...1) },
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.baseDelay = baseDelay
        self.maxDelay = maxDelay
        self.stabilityThreshold = stabilityThreshold
        self.randomUnit = randomUnit
        self.now = now
    }

    func baseStep(forAttempt step: Int) -> TimeInterval {
        let exponent = min(max(0, step - 1), 16)
        return min(maxDelay, baseDelay * pow(2, Double(exponent)))
    }

    func jitterBounds(forAttempt step: Int) -> (lower: TimeInterval, upper: TimeInterval) {
        let base = baseStep(forAttempt: step)
        return (base * (1 - Self.jitterFraction), base * (1 + Self.jitterFraction))
    }

    mutating func nextDelay() -> TimeInterval {
        attempt += 1
        let bounds = jitterBounds(forAttempt: attempt)
        let unit = min(1, max(0, randomUnit()))
        return bounds.lower + (bounds.upper - bounds.lower) * unit
    }

    mutating func markHandshakeOpened(at openedAt: Date? = nil) {
        if connectedAt == nil { connectedAt = openedAt ?? now() }
        receivedFirstFrame = false
    }

    mutating func markInboundFrame(at frameAt: Date? = nil) {
        receivedFirstFrame = true
        resetIfStable(at: frameAt ?? now())
    }

    @discardableResult
    mutating func resetIfStable(at checkAt: Date? = nil) -> Bool {
        let current = checkAt ?? now()
        guard let connectedAt, current.timeIntervalSince(connectedAt) >= stabilityThreshold else {
            return false
        }
        attempt = 0
        return true
    }

    mutating func markDisconnected() {
        connectedAt = nil
        receivedFirstFrame = false
    }

    mutating func reset() {
        attempt = 0
        connectedAt = nil
        receivedFirstFrame = false
    }
}

public struct PendingApprovalItem: Identifiable, Equatable {
    public var id: String { "\(accountId)::\(approval.id)" }
    public let accountId: String
    public let botName: String
    public let platformId: PlatformId
    public let approval: SyncedApproval
}

public enum DecisionCardFeedback: Equatable, Sendable {
    case resolved(optionLabel: String)
    case alreadyResolved
    case expired
    case failed(String)
}

public enum LiveRunStopResult: Equatable, Sendable {
    case stopped
    case alreadyFinished
    case failed(String)
}

internal protocol DesktopBridgeServing: Sendable {
    func pair(
        payload: PairingPayload
    ) async throws -> (PairedDesktopInfo, WorkspaceSnapshot, [DirectHermesCredential])
    func probeBestHost(hosts: [String], port: Int) async -> String?
    func fetchSnapshotState(
        desktop: PairedDesktopInfo
    ) async throws -> DesktopSnapshotState
    func sendMessage(
        desktop: PairedDesktopInfo,
        botId: String,
        text: String,
        clientMessageId: String,
        attachments: [MobileOutboundAttachment]
    ) async throws -> String?
    func stopGeneration(desktop: PairedDesktopInfo, botId: String) async
    func startNewSession(desktop: PairedDesktopInfo, botId: String) async
    func sendRoomMessage(
        desktop: PairedDesktopInfo,
        roomId: String,
        text: String,
        clientMessageId: String
    ) async throws -> String?
    func stopRoom(desktop: PairedDesktopInfo, roomId: String) async
    func sendConclusionToParent(
        desktop: PairedDesktopInfo,
        roomId: String,
        messageId: String
    ) async throws -> SendConclusionApiResponse
    func createRoom(
        desktop: PairedDesktopInfo,
        request requestBody: CreateRoomRequest
    ) async throws -> CreateRoomApiResponse
    func decideApproval(
        desktop: PairedDesktopInfo,
        accountId: String,
        platformId: PlatformId,
        approvalId: String,
        decision: String
    ) async throws
    func decideDecision(
        desktop: PairedDesktopInfo,
        decisionId: String,
        optionId: String,
        clientRequestId: String,
        secretValue: String?,
        secretScope: String?
    ) async throws -> DecideDecisionApiResponse
    func stopLiveRun(desktop: PairedDesktopInfo, runId: String) async throws -> StopLiveRunApiResponse
    func fetchPromptTemplates(desktop: PairedDesktopInfo) async throws -> [SyncedPromptTemplate]
    func exportBot(
        desktop: PairedDesktopInfo,
        botId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult
    func exportRoom(
        desktop: PairedDesktopInfo,
        roomId: String,
        format: TranscriptExportFormat
    ) async throws -> TranscriptExportResult
    func connectWebSocket(
        desktop: PairedDesktopInfo,
        onOpen: (@Sendable () -> Void)?,
        onEvent: @escaping @Sendable (MobileWsEnvelope) -> Void,
        onDisconnect: @escaping @Sendable (WebSocketDisconnectDiagnostic) -> Void
    ) async
    func disconnectWebSocket() async
}

extension DesktopBridgeClient: DesktopBridgeServing {}

@Observable
@MainActor
public final class BotArkStore {
    public var snapshot: WorkspaceSnapshot = .empty
    public var pairedDesktop: PairedDesktopInfo?
    public var directHermesCredentials: [DirectHermesCredential] = []
    public var connectionState: BridgeConnectionState = .unpaired
    public var typingByBotId: [String: Bool] = [:]
    public var desktopCapabilities: Set<String> = []
    public var lastError: String?
    /// Surface-safe diagnostic for the latest live WebSocket drop (close code + domain/code, no tokens or IPs).
    public internal(set) var lastDisconnectDiagnostic: String?
    public var pairingBusy = false
    public var decidingDecisionIds: Set<String> = []
    public var decidingOptionByDecisionId: [String: String] = [:]
    public var decisionFeedback: [String: DecisionCardFeedback] = [:]
    /// Run IDs with an in-flight stop request (double-tap guard for Live Runs).
    public var stoppingLiveRunIds: Set<String> = []
    /// Desktop prompt templates cached in memory and refreshed on pair / reconnect.
    public private(set) var promptTemplates: [SyncedPromptTemplate] = []
    internal private(set) var postedNotifications: [(id: String, title: String, body: String)] = []

    private let bridge: any DesktopBridgeServing
    private let directHermes = DirectHermesClient()
    private var backoff: ReconnectBackoffPolicy
    private var reconnectTask: Task<Void, Never>?
    private var reconnectInFlight = false
    private var liveSocketTask: Task<Void, Never>?
    private var liveSocketHandshakeInFlight = false
    private var stabilityTask: Task<Void, Never>?
    private var liveSocketGeneration: UInt64 = 0
    private var activeDirectTasks: [String: Task<Void, Never>] = [:]
    private var decisionRequestTracker = DecisionRequestTracker()
    private var decisionFeedbackTasks: [String: Task<Void, Never>] = [:]
    private var notifiedPendingDecisionIds: Set<String> = []
    internal private(set) var snapshotRevisionTracker = SnapshotRevisionTracker()
    private var snapshotResyncInFlight = false
    /// Set when a mismatch fallback re-opened the live socket because the desktop's HTTP
    /// snapshot carried no revision; suppresses repeat HTTP/socket churn until a WS snapshot arrives.
    private var awaitingVersionedSocketSnapshot = false

    private static var cacheUrl: URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("BotArk", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("workspace-cache.json")
    }

    public convenience init() {
        self.init(bridge: DesktopBridgeClient(), autoConnect: true)
    }

    internal init(
        bridge: any DesktopBridgeServing,
        autoConnect: Bool,
        backoff: ReconnectBackoffPolicy = ReconnectBackoffPolicy()
    ) {
        self.bridge = bridge
        self.backoff = backoff
        self.pairedDesktop = KeychainStore.loadPairedDesktop()
        self.directHermesCredentials = KeychainStore.loadDirectHermesCredentials()
        loadCacheFromDisk()
        if let desktop = pairedDesktop {
            connectionState = .offline(hostName: desktop.hostName)
            if autoConnect {
                Task { await reconnectDesktop() }
            }
        }
    }

    internal var reconnectAttempt: Int { backoff.attempt }
    internal var hasPendingReconnect: Bool { reconnectTask != nil }

    internal func nextScheduledReconnectDelay() -> TimeInterval {
        backoff.nextDelay()
    }

    // MARK: - Derived Helpers

    public var pendingApprovals: [PendingApprovalItem] {
        var list: [PendingApprovalItem] = []
        for (accountId, items) in snapshot.approvals {
            let bot = snapshot.bots.first { $0.activeAccountId == accountId }
            let acc = snapshot.accounts[accountId]
            let platform = bot?.platformId ?? acc?.platformId ?? .metaMuse
            let name = bot?.name ?? acc?.displayName ?? platform.displayName
            for apr in items where apr.status == "pending" {
                list.append(PendingApprovalItem(accountId: accountId, botName: name, platformId: platform, approval: apr))
            }
        }
        return list
    }

    /// True only when the paired desktop negotiated `decisions-v1`; older desktops use legacy approvals.
    public var supportsDecisionInbox: Bool {
        connectionState.isDesktopReachable && desktopCapabilities.contains(DesktopBridgeClient.decisionsCapability)
    }

    /// True only when the paired desktop echoed `secret-input-v1`.
    public var supportsSecretInput: Bool {
        connectionState.isDesktopReachable && desktopCapabilities.contains(DesktopBridgeClient.secretInputCapability)
    }

    /// Live runs mirrored from the desktop (`live-runs-v1`), ordered like the desktop Live Runs panel.
    public var activeLiveRuns: [SyncedLiveRun] {
        SyncedLiveRun.sortForDisplay(snapshot.activeRuns ?? [])
    }

    public var pendingDecisions: [SyncedDecision] {
        let now = Date().timeIntervalSince1970 * 1000
        return (snapshot.decisions ?? [])
            .filter { $0.isPending(nowMs: now) }
            .sorted { lhs, rhs in
                lhs.createdAt == rhs.createdAt ? lhs.id < rhs.id : lhs.createdAt < rhs.createdAt
            }
    }

    /// Phone-local standalone Hermes approvals (not already represented in desktop decisions).
    public var standalonePendingApprovals: [PendingApprovalItem] {
        let desktopDecisionKeys = Set(
            (snapshot.decisions ?? []).compactMap { decision -> String? in
                guard let approvalId = decision.approvalId, !approvalId.isEmpty else { return nil }
                return "\(decision.accountId):\(approvalId)"
            }
        )
        return pendingApprovals.filter { item in
            guard !desktopDecisionKeys.contains("\(item.accountId):\(item.approval.id)") else { return false }
            return item.accountId.hasPrefix("acc_ios_") ||
            directHermesCredentials.contains { $0.accountId == item.accountId }
        }
    }

    public var inboxBadgeCount: Int {
        supportsDecisionInbox ? pendingDecisions.count + standalonePendingApprovals.count : pendingApprovals.count
    }

    public func botName(for decision: SyncedDecision) -> String {
        if let botId = decision.botId, let bot = snapshot.bots.first(where: { $0.id == botId }) {
            return bot.name
        }
        if !decision.accountId.isEmpty {
            if let bot = snapshot.bots.first(where: { $0.activeAccountId == decision.accountId }) {
                return bot.name
            }
            if let acc = snapshot.accounts[decision.accountId], !acc.displayName.isEmpty {
                return acc.displayName
            }
        }
        if let sourceName = decision.sourceName?.trimmingCharacters(in: .whitespacesAndNewlines), !sourceName.isEmpty {
            return sourceName
        }
        if let appName = decision.miniApp?.name, !appName.isEmpty {
            return appName
        }
        if decision.source == "internal" {
            return decision.sourceBadge
        }
        return decision.platform?.displayName ?? decision.sourceBadge
    }

    public func status(for bot: SyncedBot) -> ConnectionStatus {
        if bot.isStandaloneWeb { return .online }
        if let acc = snapshot.accounts[bot.activeAccountId] {
            if !connectionState.isDesktopReachable && bot.platformId == .hermes && directCredential(for: bot) != nil {
                return .online
            }
            return acc.status
        }
        return directCredential(for: bot) != nil ? .online : .offline
    }

    public var hasStandaloneBots: Bool {
        !directHermesCredentials.isEmpty || snapshot.bots.contains(where: \.isStandaloneWeb)
    }

    public func directCredential(for bot: SyncedBot) -> DirectHermesCredential? {
        guard bot.platformId == .hermes else { return nil }
        return directHermesCredentials.first { $0.accountId == bot.activeAccountId || $0.botId == bot.id }
    }

    public func canSend(to bot: SyncedBot) -> Bool {
        if bot.isStandaloneWeb { return true }
        if connectionState.isDesktopReachable { return true }
        return directCredential(for: bot) != nil
    }

    /// Photo/video attachments are sent over HTTP, so they stay available while `.syncing`.
    public var canAttachPhotos: Bool {
        connectionState.isDesktopReachable
    }

    /// On foreground, cancel any pending WS reconnect backoff (including while `.syncing`)
    /// and reconnect immediately, coalescing if HTTP reconnect or WS handshake is already in flight.
    internal func handleScenePhase(_ phase: ScenePhase) {
        guard phase == .active,
              pairedDesktop != nil,
              !connectionState.isBridgeConnected,
              !reconnectInFlight,
              !liveSocketHandshakeInFlight else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        Task { await reconnectDesktop() }
    }

    public func transportSummary(for bot: SyncedBot) -> String {
        if bot.isStandaloneWeb {
            return String(localized: "Direct Connection from This Device")
        }
        switch connectionState {
        case .connected(let hostName, _):
            return String.localizedStringWithFormat(String(localized: "Connected through %@"), hostName)
        case .syncing(let hostName, _):
            return String.localizedStringWithFormat(String(localized: "Syncing with %@ · Live updates reconnecting"), hostName)
        default:
            break
        }
        if directCredential(for: bot) != nil {
            return String(localized: "Standalone Hermes")
        }
        return String(localized: "Offline read-only cache. Reconnects when the desktop is reachable.")
    }

    // MARK: - Zero-Server QR Pairing

    public func pair(withUri rawUri: String) async {
        guard let payload = PairingPayload.parse(rawUri) else {
            lastError = String(localized: "Invalid QR code. Scan the pairing code in BotArk’s desktop Mobile Sync settings.")
            return
        }
        pairingBusy = true
        lastError = nil
        defer { pairingBusy = false }

        do {
            let (info, initialSnapshot, directCreds) = try await bridge.pair(payload: payload)
            backoff.reset()
            snapshotRevisionTracker.reset()
            awaitingVersionedSocketSnapshot = false
            lastDisconnectDiagnostic = nil
            self.pairedDesktop = info
            self.desktopCapabilities = Set(info.serverCapabilities ?? [])
            KeychainStore.savePairedDesktop(info)
            if !directCreds.isEmpty {
                mergeDirectHermesCredentials(directCreds)
            }
            applySnapshot(initialSnapshot)
            connectionState = .syncing(hostName: info.hostName, activeHost: info.activeHost)
            openLiveSocket(for: info)
            Task { await refreshPromptTemplates() }
            if ProcessInfo.processInfo.environment["BOTARK_TEST_PAIR_URI"] == nil {
                requestNotificationPermission()
            }
        } catch {
            lastError = error.localizedDescription
        }
    }

    public func reconnectDesktop() async {
        reconnectTask?.cancel()
        reconnectTask = nil
        guard var desktop = pairedDesktop else {
            connectionState = .unpaired
            return
        }
        reconnectInFlight = true
        defer { reconnectInFlight = false }
        if !connectionState.isDesktopReachable {
            connectionState = .connecting
        }
        lastError = nil

        var hostsToTry = [desktop.activeHost]
        for h in desktop.candidateHosts where !hostsToTry.contains(h) {
            hostsToTry.append(h)
        }

        if let best = await bridge.probeBestHost(hosts: hostsToTry, port: desktop.port) {
            guard pairedDesktop?.deviceId == desktop.deviceId else { return }
            desktop.activeHost = best
            self.pairedDesktop = desktop
            KeychainStore.savePairedDesktop(desktop)
            do {
                let state = try await bridge.fetchSnapshotState(desktop: desktop)
                guard pairedDesktop?.deviceId == desktop.deviceId else { return }
                desktop.serverCapabilities = state.capabilities
                self.pairedDesktop = desktop
                KeychainStore.savePairedDesktop(desktop)
                desktopCapabilities = Set(state.capabilities)
                applySnapshot(state.snapshot)
                snapshotRevisionTracker.recordFullSnapshot(
                    revision: state.snapshotRevision,
                    epoch: state.snapshotEpoch
                )
                awaitingVersionedSocketSnapshot = false
                // HTTP proves reachability only; `.connected` waits for the WS handshake
                // and `backoff.attempt` resets only after a stable WS session.
                connectionState = .syncing(hostName: desktop.hostName, activeHost: best)
                openLiveSocket(for: desktop)
                Task { await refreshPromptTemplates() }
                return
            } catch DesktopBridgeError.unauthorized {
                lastError = DesktopBridgeError.unauthorized.localizedDescription
                connectionState = .offline(hostName: desktop.hostName)
                return
            } catch {
                lastError = error.localizedDescription
            }
        }
        connectionState = .offline(hostName: desktop.hostName)
        scheduleReconnect()
    }

    public func unpairDesktop() {
        reconnectTask?.cancel()
        reconnectTask = nil
        reconnectInFlight = false
        liveSocketTask?.cancel()
        liveSocketTask = nil
        liveSocketHandshakeInFlight = false
        stabilityTask?.cancel()
        stabilityTask = nil
        liveSocketGeneration &+= 1
        backoff.reset()
        snapshotRevisionTracker.reset()
        awaitingVersionedSocketSnapshot = false
        lastDisconnectDiagnostic = nil
        Task { await bridge.disconnectWebSocket() }
        KeychainStore.clearPairedDesktop()
        pairedDesktop = nil
        desktopCapabilities = []
        promptTemplates = []
        stoppingLiveRunIds = []
        decidingDecisionIds = []
        decidingOptionByDecisionId = [:]
        decisionFeedback = [:]
        decisionFeedbackTasks.values.forEach { $0.cancel() }
        decisionFeedbackTasks = [:]
        notifiedPendingDecisionIds = []
        connectionState = .unpaired
    }

    public func wipeAllLocalData() {
        unpairDesktop()
        KeychainStore.clearDirectHermesCredentials()
        directHermesCredentials = []
        snapshot = .empty
        typingByBotId = [:]
        desktopCapabilities = []
        postedNotifications = []
        try? FileManager.default.removeItem(at: Self.cacheUrl)
    }

    // MARK: - Encrypted AirDrop Offline Bundle Import (.botark-sync)

    public func importOfflineBundle(fileData: Data, transferKey: String) throws {
        let outer = try JSONDecoder().decode(OfflineSyncOuterBundle.self, from: fileData)
        guard outer.format == "botark-sync-v1" else {
            throw DesktopBridgeError.invalidResponse(String.localizedStringWithFormat(String(localized: "Unsupported sync bundle format: %@"), outer.format))
        }
        let plainData = try SyncCrypto.decryptAesGcmCombined(outer.payload, keyBase64Url: transferKey)
        let inner = try JSONDecoder().decode(OfflineSyncInnerPayload.self, from: plainData)
        if let creds = inner.directCredentials, !creds.isEmpty {
            mergeDirectHermesCredentials(creds)
        }
        applySnapshot(inner.snapshot)
        snapshotRevisionTracker.reset()
        awaitingVersionedSocketSnapshot = false
        lastError = nil
    }

    // MARK: - Standalone Add Hermes Server (No Computer Needed)

    public func addStandaloneHermes(name: String, baseUrl: String, apiKey: String?, model: String?) async throws {
        let normalizedUrl = DirectHermesClient.normalizeBaseUrl(baseUrl)
        let (_, defaultModel) = try await directHermes.probe(baseUrl: normalizedUrl, apiKey: apiKey)
        let finalModel: String
        if let trimmedModel = model?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedModel.isEmpty {
            finalModel = trimmedModel
        } else {
            finalModel = defaultModel
        }

        let accountId = "acc_ios_hermes_\(UUID().uuidString.prefix(8).lowercased())"
        let botId = "bot_ios_hermes_\(UUID().uuidString.prefix(8).lowercased())"
        let displayName = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Hermes" : name.trimmingCharacters(in: .whitespacesAndNewlines)

        let cred = DirectHermesCredential(
            accountId: accountId,
            botId: botId,
            botName: displayName,
            baseUrl: normalizedUrl,
            apiKey: apiKey?.trimmingCharacters(in: .whitespacesAndNewlines),
            model: finalModel,
            displayName: displayName
        )
        mergeDirectHermesCredentials([cred])

        let groupId: String
        if let firstGroup = snapshot.groups.first {
            groupId = firstGroup.id
        } else {
            groupId = SyncedGroup.standaloneDefault.id
            snapshot.groups.append(.standaloneDefault)
        }
        snapshot.accounts[accountId] = SyncedAccount(
            id: accountId,
            platformId: .hermes,
            displayName: displayName,
            handle: normalizedUrl,
            status: .online
        )
        snapshot.bots.insert(
            SyncedBot(
                id: botId,
                platformId: .hermes,
                name: displayName,
                avatarShape: "clover",
                avatarColor: "green",
                groupId: groupId,
                activeAccountId: accountId
            ),
            at: 0
        )
        snapshot.messages[botId] = []
        saveCacheToDisk()
    }

    @discardableResult
    public func addStandaloneWebBot(platformId: PlatformId, name: String, customUrl: String? = nil) -> SyncedBot {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = trimmedName.isEmpty ? platformId.displayName : trimmedName
        let rawUrl: String
        if let trimmedUrl = customUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedUrl.isEmpty {
            rawUrl = trimmedUrl
        } else {
            rawUrl = platformId.defaultHomeUrl
        }
        let finalUrl = rawUrl.hasPrefix("http://") || rawUrl.hasPrefix("https://")
            ? rawUrl
            : "https://\(rawUrl)"
        let host = URL(string: finalUrl)?.host ?? finalUrl

        let suffix = UUID().uuidString.prefix(8).lowercased()
        let accountId = "acc_ios_\(platformId.rawValue)_\(suffix)"
        let botId = "bot_ios_\(platformId.rawValue)_\(suffix)"

        let groupId: String
        if let firstGroup = snapshot.groups.first {
            groupId = firstGroup.id
        } else {
            groupId = SyncedGroup.standaloneDefault.id
            snapshot.groups.append(.standaloneDefault)
        }

        snapshot.accounts[accountId] = SyncedAccount(
            id: accountId,
            platformId: platformId,
            displayName: displayName,
            handle: host,
            status: .online
        )
        let bot = SyncedBot(
            id: botId,
            platformId: platformId,
            name: displayName,
            groupId: groupId,
            activeAccountId: accountId,
            standaloneUrl: finalUrl
        )
        snapshot.bots.insert(bot, at: 0)
        snapshot.messages[botId] = []
        saveCacheToDisk()
        return bot
    }

    public func removeStandaloneBot(botId: String) {
        guard let removed = snapshot.bots.first(where: { $0.id == botId }) else { return }
        snapshot.bots.removeAll { $0.id == botId }
        snapshot.accounts.removeValue(forKey: removed.activeAccountId)
        snapshot.messages.removeValue(forKey: botId)
        directHermesCredentials.removeAll { $0.botId == botId || $0.accountId == removed.activeAccountId }
        KeychainStore.saveDirectHermesCredentials(directHermesCredentials)
        saveCacheToDisk()
    }

    // MARK: - Messaging & Approvals (Dual-Mode: Desktop Bridge or Direct Hermes)

    public func sendMessage(
        to bot: SyncedBot,
        text: String,
        attachments: [MobileOutboundAttachment] = []
    ) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }

        let optimisticMedia: [SyncedMediaPart]? = attachments.isEmpty ? nil : attachments.map { att in
            let kind: String
            if att.mimeType.hasPrefix("image/") {
                kind = "image"
            } else if att.mimeType.hasPrefix("video/") {
                kind = "video"
            } else if att.mimeType.hasPrefix("audio/") {
                kind = "audio"
            } else {
                kind = "file"
            }
            return SyncedMediaPart(kind: kind, path: att.dataUrl, name: att.name, mimeType: att.mimeType)
        }

        let clientMsgId = "ios_msg_\(UUID().uuidString.lowercased())"
        var userMsg = SyncedMessage(
            id: clientMsgId,
            botId: bot.id,
            accountId: bot.activeAccountId,
            role: "user",
            text: trimmed,
            createdAt: Date().timeIntervalSince1970 * 1000,
            delivery: "sending",
            media: optimisticMedia
        )
        if let desktop = pairedDesktop, connectionState.isDesktopReachable {
            userMsg.isLocalRelayMessage = true
            appendOrUpdateMessage(botId: bot.id, message: userMsg)
            do {
                let messageId = try await bridge.sendMessage(
                    desktop: desktop,
                    botId: bot.id,
                    text: trimmed,
                    clientMessageId: clientMsgId,
                    attachments: attachments
                )
                if messageId != clientMsgId {
                    // Older desktops publish their own ID in the next snapshot.
                    snapshot.messages[bot.id]?.removeAll { $0.id == clientMsgId && $0.isLocalRelayMessage }
                }
            } catch {
                if let index = snapshot.messages[bot.id]?.firstIndex(where: { $0.id == clientMsgId && $0.isLocalRelayMessage }) {
                    snapshot.messages[bot.id]?[index].delivery = "failed"
                    snapshot.messages[bot.id]?[index].error = error.localizedDescription
                }
            }
            return
        }
        appendOrUpdateMessage(botId: bot.id, message: userMsg)

        if !attachments.isEmpty && trimmed.isEmpty {
            markMessageDelivery(botId: bot.id, messageId: clientMsgId, delivery: "failed", error: String(localized: "A desktop connection is required to send photos or videos."))
            return
        }

        // Path 2: Standalone Direct Hermes SSE (computer asleep / away!)
        if let cred = directCredential(for: bot) {
            markMessageDelivery(botId: bot.id, messageId: clientMsgId, delivery: "sent", error: nil)
            typingByBotId[bot.id] = true
            activeDirectTasks[bot.id]?.cancel()
            activeDirectTasks[bot.id] = Task {
                do {
                    let result = try await directHermes.streamChat(
                        credential: cred,
                        botId: bot.id,
                        sessionId: bot.activeSessionId,
                        text: trimmed,
                        onDelta: { [weak self] msgId, partialText, tools, sid in
                            Task { @MainActor in
                                guard let self else { return }
                                if let sid, let idx = self.snapshot.bots.firstIndex(where: { $0.id == bot.id }) {
                                    self.snapshot.bots[idx].activeSessionId = sid
                                }
                                self.appendOrUpdateMessage(
                                    botId: bot.id,
                                    message: SyncedMessage(
                                        id: msgId,
                                        botId: bot.id,
                                        accountId: bot.activeAccountId,
                                        role: "bot",
                                        text: partialText,
                                        createdAt: Date().timeIntervalSince1970 * 1000,
                                        tools: tools.isEmpty ? nil : tools
                                    )
                                )
                            }
                        },
                        onApproval: { [weak self] approvals in
                            Task { @MainActor in
                                self?.snapshot.approvals[bot.activeAccountId] = approvals
                                if let first = approvals.first {
                                    self?.postLocalNotification(title: String.localizedStringWithFormat(String(localized: "%@ Needs Approval"), bot.name), body: first.title)
                                }
                            }
                        }
                    )
                    if let sid = result.sessionId, let idx = self.snapshot.bots.firstIndex(where: { $0.id == bot.id }) {
                        self.snapshot.bots[idx].activeSessionId = sid
                    }
                    self.appendOrUpdateMessage(
                        botId: bot.id,
                        message: SyncedMessage(
                            id: result.messageId,
                            botId: bot.id,
                            accountId: bot.activeAccountId,
                            role: "bot",
                            text: result.finalText,
                            createdAt: Date().timeIntervalSince1970 * 1000,
                            tools: result.tools.isEmpty ? nil : result.tools
                        )
                    )
                    self.typingByBotId[bot.id] = false
                    self.saveCacheToDisk()
                } catch {
                    self.typingByBotId[bot.id] = false
                    self.markMessageDelivery(botId: bot.id, messageId: clientMsgId, delivery: "failed", error: error.localizedDescription)
                    self.lastError = error.localizedDescription
                }
            }
            return
        }

        markMessageDelivery(botId: bot.id, messageId: clientMsgId, delivery: "failed", error: String(localized: "Connect to the desktop app to message this platform."))
    }

    public func stopGeneration(for bot: SyncedBot) {
        typingByBotId[bot.id] = false
        activeDirectTasks[bot.id]?.cancel()
        activeDirectTasks.removeValue(forKey: bot.id)
        if let desktop = pairedDesktop, connectionState.isDesktopReachable {
            Task { await bridge.stopGeneration(desktop: desktop, botId: bot.id) }
        }
    }

    public func startNewSession(for bot: SyncedBot) {
        if let desktop = pairedDesktop, connectionState.isDesktopReachable {
            Task { await bridge.startNewSession(desktop: desktop, botId: bot.id) }
        } else if let idx = snapshot.bots.firstIndex(where: { $0.id == bot.id }) {
            snapshot.bots[idx].activeSessionId = nil
            snapshot.messages[bot.id] = []
            saveCacheToDisk()
        }
    }

    public var canSendToRooms: Bool {
        connectionState.isDesktopReachable
    }

    public var canCreateRooms: Bool {
        connectionState.isDesktopReachable &&
        desktopCapabilities.contains(DesktopBridgeClient.roomCreateCapability)
    }

    /// Synced desktop bots eligible for new collaboration rooms: excludes Today
    /// (1-1 only on desktop), phone-local standalone bots, and offline bots.
    public var eligibleRoomBots: [SyncedBot] {
        snapshot.bots.filter { bot in
            bot.platformId.supportsCollabRooms &&
            !bot.isStandaloneWeb &&
            !bot.id.hasPrefix("bot_ios_") &&
            directCredential(for: bot) == nil &&
            status(for: bot).isLive
        }
    }

    public static func validateRoomCreation(
        title: String,
        goal: String,
        memberIds: [String],
        turnLimit: Int
    ) -> String? {
        var seen = Set<String>()
        for id in memberIds {
            let clean = id.trimmingCharacters(in: .whitespacesAndNewlines)
            if clean.isEmpty || !seen.insert(clean).inserted {
                return String(localized: "Each member can only be selected once.")
            }
        }
        if memberIds.count < CreateRoomRequest.minMembers || memberIds.count > CreateRoomRequest.maxMembers {
            return String.localizedStringWithFormat(
                String(localized: "Choose %lld–%lld members"),
                CreateRoomRequest.minMembers,
                CreateRoomRequest.maxMembers
            )
        }
        if title.trimmingCharacters(in: .whitespacesAndNewlines).count > CreateRoomRequest.titleMaxChars {
            return String.localizedStringWithFormat(
                String(localized: "Room name must be at most %lld characters."),
                CreateRoomRequest.titleMaxChars
            )
        }
        if goal.trimmingCharacters(in: .whitespacesAndNewlines).count > CreateRoomRequest.goalMaxChars {
            return String.localizedStringWithFormat(
                String(localized: "Goal must be at most %lld characters."),
                CreateRoomRequest.goalMaxChars
            )
        }
        if turnLimit < CreateRoomRequest.minTurnLimit || turnLimit > CreateRoomRequest.maxTurnLimit {
            return String.localizedStringWithFormat(
                String(localized: "Turn limit must be between %lld and %lld."),
                CreateRoomRequest.minTurnLimit,
                CreateRoomRequest.maxTurnLimit
            )
        }
        return nil
    }

    @discardableResult
    public func createRoom(
        title: String,
        goal: String,
        memberIds: [String],
        mode: RoomReplyMode,
        turnLimit: Int,
        clientRequestId: String = RoomCreateRequestTracker.makeClientRequestId()
    ) async throws -> String {
        if let validationError = Self.validateRoomCreation(
            title: title,
            goal: goal,
            memberIds: memberIds,
            turnLimit: turnLimit
        ) {
            throw DesktopBridgeError.serverError(validationError)
        }
        guard canCreateRooms, let desktop = pairedDesktop else {
            throw DesktopBridgeError.serverError(
                String(localized: "This desktop does not support creating rooms yet. Update BotArk Desktop and reconnect.")
            )
        }
        let request = CreateRoomRequest(
            title: title,
            goal: goal,
            memberIds: memberIds,
            mode: mode,
            turnLimit: turnLimit,
            clientRequestId: clientRequestId
        )
        let response = try await bridge.createRoom(desktop: desktop, request: request)
        guard let roomId = response.roomId else {
            throw DesktopBridgeError.invalidResponse(String(localized: "Missing room ID"))
        }
        if let room = response.room {
            var rooms = snapshot.rooms ?? []
            if let idx = rooms.firstIndex(where: { $0.id == room.id }) {
                rooms[idx] = room
            } else {
                rooms.insert(room, at: 0)
            }
            snapshot.rooms = rooms
        }
        return roomId
    }

    public func sendRoomMessage(roomId: String, text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            lastError = String(localized: "Connect to the desktop app to message collaboration rooms.")
            return
        }
        let clientMsgId = "ios_room_\(UUID().uuidString.lowercased())"
        var userMsg = SyncedRoomMessage(
            id: clientMsgId,
            author: "User",
            text: trimmed,
            createdAt: Date().timeIntervalSince1970 * 1000,
            delivery: "sending"
        )
        userMsg.isLocalRelayMessage = true
        upsertRoomMessage(roomId: roomId, message: userMsg)
        do {
            let messageId = try await bridge.sendRoomMessage(
                desktop: desktop,
                roomId: roomId,
                text: trimmed,
                clientMessageId: clientMsgId
            )
            if messageId != clientMsgId {
                removeLocalRelayRoomMessage(roomId: roomId, messageId: clientMsgId)
            }
        } catch {
            updateLocalRelayRoomMessage(roomId: roomId, messageId: clientMsgId) { msg in
                msg.delivery = "failed"
                msg.error = error.localizedDescription
            }
        }
    }

    public func stopRoom(roomId: String) {
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else { return }
        Task { await bridge.stopRoom(desktop: desktop, roomId: roomId) }
    }

    /// Posts an assistant message from a branched room back into its parent room on the desktop.
    public func sendConclusionToParent(roomId: String, messageId: String) async throws {
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            throw DesktopBridgeError.serverError(
                String(localized: "Connect to the desktop app to send conclusions to the parent room.")
            )
        }
        _ = try await bridge.sendConclusionToParent(desktop: desktop, roomId: roomId, messageId: messageId)
    }

    // MARK: - Live Runs, Prompt Templates & Transcript Export (P1)

    /// Stops a live bot turn or room round on the desktop. Returns `nil` when a stop for the
    /// same run is already in flight (double-tap guard). Removes the run locally on success
    /// or `run_not_found`; the next snapshot/patch stays authoritative.
    @discardableResult
    public func stopLiveRun(_ run: SyncedLiveRun) async -> LiveRunStopResult? {
        guard !stoppingLiveRunIds.contains(run.runId) else { return nil }
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            let message = String(localized: "Connect to the desktop app to stop runs.")
            lastError = message
            return .failed(message)
        }
        stoppingLiveRunIds.insert(run.runId)
        defer { stoppingLiveRunIds.remove(run.runId) }
        do {
            let response = try await bridge.stopLiveRun(desktop: desktop, runId: run.runId)
            removeActiveRun(runId: run.runId)
            return (response.isRunNotFound || response.stopped == false) ? .alreadyFinished : .stopped
        } catch {
            let message = error.localizedDescription
            lastError = message
            return .failed(message)
        }
    }

    private func removeActiveRun(runId: String) {
        guard var runs = snapshot.activeRuns else { return }
        runs.removeAll { $0.runId == runId }
        snapshot.activeRuns = runs
        saveCacheToDisk()
    }

    /// Refreshes the cached desktop prompt templates. Failures keep the previous cache and
    /// never clobber `lastError` (older desktops may not expose `/prompt-templates`).
    public func refreshPromptTemplates() async {
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else { return }
        do {
            let templates = try await bridge.fetchPromptTemplates(desktop: desktop)
            guard pairedDesktop?.deviceId == desktop.deviceId else { return }
            promptTemplates = templates
        } catch {
            // Keep cached templates; `/` popup simply stays empty when none were fetched.
        }
    }

    public func exportBotTranscript(botId: String, format: TranscriptExportFormat) async throws -> TranscriptExportResult {
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            throw DesktopBridgeError.serverError(
                String(localized: "Connect to the desktop app to export transcripts.")
            )
        }
        return try await bridge.exportBot(desktop: desktop, botId: botId, format: format)
    }

    public func exportRoomTranscript(roomId: String, format: TranscriptExportFormat) async throws -> TranscriptExportResult {
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            throw DesktopBridgeError.serverError(
                String(localized: "Connect to the desktop app to export transcripts.")
            )
        }
        return try await bridge.exportRoom(desktop: desktop, roomId: roomId, format: format)
    }

    private func upsertRoomMessage(roomId: String, message: SyncedRoomMessage) {
        guard var currentRooms = snapshot.rooms,
              let roomIdx = currentRooms.firstIndex(where: { $0.id == roomId }) else { return }
        var room = currentRooms[roomIdx]
        if let idx = room.messages.firstIndex(where: { $0.id == message.id }) {
            room.messages[idx] = message
        } else {
            room.messages.append(message)
        }
        currentRooms[roomIdx] = room
        snapshot.rooms = currentRooms
    }

    private func removeLocalRelayRoomMessage(roomId: String, messageId: String) {
        guard var currentRooms = snapshot.rooms,
              let roomIdx = currentRooms.firstIndex(where: { $0.id == roomId }) else { return }
        var room = currentRooms[roomIdx]
        room.messages.removeAll { $0.id == messageId && $0.isLocalRelayMessage }
        currentRooms[roomIdx] = room
        snapshot.rooms = currentRooms
    }

    private func updateLocalRelayRoomMessage(
        roomId: String,
        messageId: String,
        mutate: (inout SyncedRoomMessage) -> Void
    ) {
        guard var currentRooms = snapshot.rooms,
              let roomIdx = currentRooms.firstIndex(where: { $0.id == roomId }) else { return }
        var room = currentRooms[roomIdx]
        guard let msgIdx = room.messages.firstIndex(where: { $0.id == messageId && $0.isLocalRelayMessage }) else { return }
        mutate(&room.messages[msgIdx])
        currentRooms[roomIdx] = room
        snapshot.rooms = currentRooms
    }

    public func decideApproval(item: PendingApprovalItem, decision: String) async {
        // Optimistically remove card
        if var list = snapshot.approvals[item.accountId] {
            list.removeAll { $0.id == item.approval.id }
            snapshot.approvals[item.accountId] = list
        }
        if let desktop = pairedDesktop, connectionState.isDesktopReachable {
            do {
                try await bridge.decideApproval(
                    desktop: desktop,
                    accountId: item.accountId,
                    platformId: item.platformId,
                    approvalId: item.approval.id,
                    decision: decision
                )
            } catch {
                lastError = error.localizedDescription
            }
        } else if item.platformId == .hermes,
                  let cred = directHermesCredentials.first(where: { $0.accountId == item.accountId }) {
            try? await directHermes.decideApproval(credential: cred, approvalId: item.approval.id, decision: decision)
        }
    }

    public func decideDecision(
        _ decision: SyncedDecision,
        option: SyncedDecisionOption,
        secretValue: String? = nil,
        secretScope: String? = nil
    ) async {
        // Double-tap guard: ignore taps while a decision for this card is already in flight.
        guard !decidingDecisionIds.contains(decision.id) else { return }
        guard let desktop = pairedDesktop, connectionState.isDesktopReachable else {
            decisionFeedback[decision.id] = .failed(String(localized: "Connect to the desktop app to respond to decisions."))
            return
        }
        decidingDecisionIds.insert(decision.id)
        decidingOptionByDecisionId[decision.id] = option.id
        if case .failed = decisionFeedback[decision.id] {
            decisionFeedback.removeValue(forKey: decision.id)
        }
        defer {
            decidingDecisionIds.remove(decision.id)
            decidingOptionByDecisionId.removeValue(forKey: decision.id)
        }

        let requestId = decisionRequestTracker.clientRequestId(decisionId: decision.id, optionId: option.id)
        do {
            _ = try await bridge.decideDecision(
                desktop: desktop,
                decisionId: decision.id,
                optionId: option.id,
                clientRequestId: requestId,
                secretValue: secretValue,
                secretScope: secretScope
            )
            decisionRequestTracker.clear(decisionId: decision.id)
            if var decisions = snapshot.decisions {
                decisions.removeAll { $0.id == decision.id }
                snapshot.decisions = decisions
                saveCacheToDisk()
            }
            setTemporaryDecisionFeedback(.resolved(optionLabel: option.displayLabel), for: decision.id)
        } catch {
            if secretValue != nil {
                // Allow a corrected secret submission to dispatch with a fresh idempotency key.
                decisionRequestTracker.clear(decisionId: decision.id)
            }
            let message = error.localizedDescription
            let lowered = message.lowercased()
            if lowered.contains("expired") {
                if var decisions = snapshot.decisions {
                    decisions.removeAll { $0.id == decision.id }
                    snapshot.decisions = decisions
                }
                setTemporaryDecisionFeedback(.expired, for: decision.id)
            } else if lowered.contains("already") || lowered.contains("no longer pending") {
                if var decisions = snapshot.decisions {
                    decisions.removeAll { $0.id == decision.id }
                    snapshot.decisions = decisions
                }
                setTemporaryDecisionFeedback(.alreadyResolved, for: decision.id)
            } else {
                decisionFeedback[decision.id] = .failed(message)
            }
            lastError = message
        }
    }

    private func setTemporaryDecisionFeedback(_ feedback: DecisionCardFeedback, for decisionId: String) {
        decisionFeedbackTasks[decisionId]?.cancel()
        decisionFeedback[decisionId] = feedback
        decisionFeedbackTasks[decisionId] = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            guard !Task.isCancelled else { return }
            self?.decisionFeedback.removeValue(forKey: decisionId)
            self?.decisionFeedbackTasks.removeValue(forKey: decisionId)
        }
    }

    // MARK: - Live WebSocket Handling

    private func openLiveSocket(for desktop: PairedDesktopInfo) {
        reconnectTask?.cancel()
        reconnectTask = nil
        liveSocketTask?.cancel()
        stabilityTask?.cancel()
        stabilityTask = nil
        liveSocketGeneration &+= 1
        let generation = liveSocketGeneration
        liveSocketHandshakeInFlight = true
        backoff.markDisconnected()
        liveSocketTask = Task { @MainActor [weak self] in
            guard let self,
                  !Task.isCancelled,
                  self.liveSocketGeneration == generation,
                  self.pairedDesktop?.deviceId == desktop.deviceId else { return }
            await self.bridge.connectWebSocket(
                desktop: desktop,
                onOpen: { [weak self] in
                    Task { @MainActor in
                        self?.handleLiveSocketOpen(generation: generation, desktop: desktop)
                    }
                },
                onEvent: { [weak self] env in
                    Task { @MainActor in
                        guard let self, self.liveSocketGeneration == generation else { return }
                        self.backoff.markInboundFrame()
                        self.handleWsEnvelope(env)
                    }
                },
                onDisconnect: { [weak self] diagnostic in
                    Task { @MainActor in
                        guard let self,
                              self.liveSocketGeneration == generation,
                              let current = self.pairedDesktop else { return }
                        self.liveSocketHandshakeInFlight = false
                        self.stabilityTask?.cancel()
                        self.stabilityTask = nil
                        self.backoff.markDisconnected()
                        self.lastDisconnectDiagnostic = diagnostic.summary
                        // Keep HTTP reachability honest while the live socket is down.
                        self.connectionState = .syncing(hostName: current.hostName, activeHost: current.activeHost)
                        self.scheduleReconnect()
                    }
                }
            )
        }
    }

    private func handleLiveSocketOpen(generation: UInt64, desktop: PairedDesktopInfo) {
        guard liveSocketGeneration == generation,
              let current = pairedDesktop,
              current.deviceId == desktop.deviceId else { return }
        liveSocketHandshakeInFlight = false
        backoff.markHandshakeOpened()
        lastDisconnectDiagnostic = nil
        connectionState = .connected(hostName: current.hostName, activeHost: current.activeHost)
        stabilityTask?.cancel()
        let threshold = backoff.stabilityThreshold
        stabilityTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(threshold * 1_000_000_000))
            guard !Task.isCancelled, let self, self.liveSocketGeneration == generation else { return }
            self.backoff.resetIfStable()
            self.stabilityTask = nil
        }
    }

    private func scheduleReconnect() {
        reconnectTask?.cancel()
        let delay = backoff.nextDelay()
        reconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled, let self, self.pairedDesktop != nil else { return }
            self.reconnectTask = nil
            await self.reconnectDesktop()
        }
    }

    internal func handleWsEnvelope(_ env: MobileWsEnvelope) {
        switch env.type {
        case "snapshot":
            if let capabilities = env.capabilities {
                desktopCapabilities = Set(capabilities)
            }
            if let snap = env.snapshot {
                applySnapshot(snap)
                snapshotRevisionTracker.recordFullSnapshot(
                    revision: env.snapshotRevision,
                    epoch: env.snapshotEpoch
                )
                awaitingVersionedSocketSnapshot = false
            }
        case "snapshot_patch":
            guard let patch = env.patch else { return }
            switch snapshotRevisionTracker.apply(patch, to: snapshot) {
            case .applied(let next):
                applySnapshot(next)
            case .ignoredDuplicate:
                break
            case .requiresFullSnapshot:
                resyncFullSnapshotAfterPatchMismatch()
            }
        case "message_delta":
            if let botId = env.botId, let msgId = env.messageId {
                typingByBotId[botId] = true
                appendOrUpdateMessage(
                    botId: botId,
                    message: SyncedMessage(
                        id: msgId,
                        botId: botId,
                        accountId: env.accountId ?? "",
                        role: "bot",
                        text: env.text ?? "",
                        createdAt: Date().timeIntervalSince1970 * 1000,
                        tools: env.tools,
                        media: env.media
                    )
                )
            }
        case "message":
            if let botId = env.botId, let msg = env.message {
                typingByBotId[botId] = false
                appendOrUpdateMessage(botId: botId, message: msg)
                saveCacheToDisk()
                if !msg.isUser, let botName = snapshot.bots.first(where: { $0.id == botId })?.name {
                    postLocalNotification(title: botName, body: String(msg.text.prefix(120)))
                }
            }
        case "typing":
            if let botId = env.botId, let isTyping = env.isTyping {
                typingByBotId[botId] = isTyping
            }
        case "status":
            if let accountId = env.accountId, let status = env.status, var acc = snapshot.accounts[accountId] {
                acc.status = status
                acc.statusDetail = env.detail
                snapshot.accounts[accountId] = acc
            }
        case "approvals":
            if let accountId = env.accountId, let pending = env.pending {
                snapshot.approvals[accountId] = pending
                if !supportsDecisionInbox, let first = pending.first {
                    let botName = snapshot.bots.first { $0.activeAccountId == accountId }?.name ?? "BotArk"
                    postLocalNotification(title: String.localizedStringWithFormat(String(localized: "%@ Needs Security Approval"), botName), body: first.title)
                }
            }
        case "decisions":
            if let decisions = env.decisions {
                snapshot.decisions = decisions
                notifyForNewPendingDecisions(decisions)
            }
        default:
            break
        }
    }

    /// Epoch change or revision gap: drop back to an authoritative HTTP snapshot. Coalesced so a
    /// burst of mismatched patches triggers at most one request. When the desktop includes
    /// `snapshotRevision` in the HTTP payload, patch tracking resumes immediately; otherwise
    /// (older desktop) we re-open the live socket once so a versioned WS snapshot re-arms
    /// tracking instead of looping HTTP fetches on every later patch.
    private func resyncFullSnapshotAfterPatchMismatch() {
        snapshotRevisionTracker.reset()
        guard !snapshotResyncInFlight, !awaitingVersionedSocketSnapshot, let desktop = pairedDesktop else { return }
        snapshotResyncInFlight = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.snapshotResyncInFlight = false }
            do {
                let state = try await self.bridge.fetchSnapshotState(desktop: desktop)
                guard self.pairedDesktop?.deviceId == desktop.deviceId else { return }
                self.desktopCapabilities = Set(state.capabilities)
                self.applySnapshot(state.snapshot)
                if state.snapshotRevision != nil {
                    self.snapshotRevisionTracker.recordFullSnapshot(
                        revision: state.snapshotRevision,
                        epoch: state.snapshotEpoch
                    )
                } else {
                    self.awaitingVersionedSocketSnapshot = true
                    self.openLiveSocket(for: desktop)
                }
            } catch DesktopBridgeError.unauthorized {
                self.lastError = DesktopBridgeError.unauthorized.localizedDescription
                self.connectionState = .offline(hostName: desktop.hostName)
            } catch {
                self.lastError = error.localizedDescription
            }
        }
    }

    private func notifyForNewPendingDecisions(_ decisions: [SyncedDecision]) {
        guard supportsDecisionInbox else { return }
        let now = Date().timeIntervalSince1970 * 1000
        let pending = decisions.filter { $0.isPending(nowMs: now) }
        let pendingIds = Set(pending.map(\.id))
        let clearedIds = notifiedPendingDecisionIds.subtracting(pendingIds)
        if !clearedIds.isEmpty {
            notifiedPendingDecisionIds.subtract(clearedIds)
            let identifiers = clearedIds.map { "decision:\($0)" }
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: identifiers)
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        for decision in pending where !notifiedPendingDecisionIds.contains(decision.id) {
            notifiedPendingDecisionIds.insert(decision.id)
            postLocalNotification(
                title: String.localizedStringWithFormat(String(localized: "%@ Needs Your Decision"), botName(for: decision)),
                body: decision.title,
                identifier: "decision:\(decision.id)"
            )
        }
    }

    // MARK: - Local Cache & Notifications

    private func applySnapshot(_ incoming: WorkspaceSnapshot) {
        let localOnlyBots = snapshot.bots.filter { bot in
            (bot.isStandaloneWeb || bot.id.hasPrefix("bot_ios_")) &&
            !incoming.bots.contains(where: { $0.id == bot.id })
        }
        var merged = incoming
        merged.carryLocalRelayMessages(from: snapshot)
        if !localOnlyBots.isEmpty {
            let fallbackGroupId = merged.groups.first?.id ?? SyncedGroup.standaloneDefault.id
            if merged.groups.isEmpty {
                merged.groups.append(.standaloneDefault)
            }
            for var bot in localOnlyBots {
                if !merged.groups.contains(where: { $0.id == bot.groupId }) {
                    bot.groupId = fallbackGroupId
                }
                merged.bots.append(bot)
                if let acc = snapshot.accounts[bot.activeAccountId] {
                    merged.accounts[bot.activeAccountId] = acc
                }
                if let msgs = snapshot.messages[bot.id] {
                    merged.messages[bot.id] = msgs
                }
            }
        }
        self.snapshot = merged
        saveCacheToDisk()
    }

    private func mergeDirectHermesCredentials(_ incoming: [DirectHermesCredential]) {
        var map = Dictionary(uniqueKeysWithValues: directHermesCredentials.map { ($0.accountId, $0) })
        for c in incoming { map[c.accountId] = c }
        directHermesCredentials = Array(map.values)
        KeychainStore.saveDirectHermesCredentials(directHermesCredentials)
    }

    private func appendOrUpdateMessage(botId: String, message: SyncedMessage) {
        var list = snapshot.messages[botId] ?? []
        if let idx = list.firstIndex(where: { $0.id == message.id }) {
            list[idx] = message
        } else {
            list.append(message)
        }
        snapshot.messages[botId] = list
    }

    private func markMessageDelivery(botId: String, messageId: String, delivery: String, error: String?) {
        guard var list = snapshot.messages[botId],
              let idx = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[idx].delivery = delivery
        list[idx].error = error
        snapshot.messages[botId] = list
    }

    private func saveCacheToDisk() {
        if let data = try? JSONEncoder().encode(snapshot.withoutLocalRelayMessages) {
            try? data.write(to: Self.cacheUrl, options: [.atomic, .completeFileProtection])
        }
    }

    private func loadCacheFromDisk() {
        guard let data = try? Data(contentsOf: Self.cacheUrl),
              let cached = try? JSONDecoder().decode(WorkspaceSnapshot.self, from: data) else { return }
        self.snapshot = cached
    }

    private func requestNotificationPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func postLocalNotification(title: String, body: String, identifier: String = UUID().uuidString) {
        postedNotifications.append((id: identifier, title: title, body: body))
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let req = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }
}
