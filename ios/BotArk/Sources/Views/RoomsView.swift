import SwiftUI
import UIKit

enum RoomMentionAutocomplete {
    static func activeQuery(in text: String) -> String? {
        guard let lastAt = text.lastIndex(where: { $0 == "@" || $0 == "＠" }) else { return nil }
        if lastAt > text.startIndex {
            let prev = text[text.index(before: lastAt)]
            if !prev.isWhitespace && !prev.isNewline { return nil }
        }
        let query = String(text[text.index(after: lastAt)...])
        if query.contains(where: { $0.isWhitespace || $0.isNewline || $0 == "@" || $0 == "＠" }) { return nil }
        return query
    }

    static func matchingMembers(query: String?, members: [SyncedRoomMember]) -> [SyncedRoomMember] {
        guard let query else { return [] }
        let needle = query.lowercased()
        if needle.isEmpty { return members }
        return members.filter { $0.name.lowercased().contains(needle) }
    }

    static func insertingMention(member: SyncedRoomMember, into text: String) -> String {
        guard activeQuery(in: text) != nil,
              let lastAt = text.lastIndex(where: { $0 == "@" || $0 == "＠" }) else {
            let separator = text.isEmpty || text.hasSuffix(" ") || text.hasSuffix("\n") ? "" : " "
            return text + separator + "@\(member.name) "
        }
        return String(text[..<lastAt]) + "@\(member.name) "
    }
}

private struct CreateRoomSession: Identifiable {
    let id = UUID()
}

struct RoomsView: View {
    @Bindable var store: BotArkStore
    let onOpenScanner: () -> Void
    let onSelectRoom: (String) -> Void
    var onSelectBot: ((String) -> Void)? = nil
    @State private var createRoomSession: CreateRoomSession?

    private var rooms: [SyncedRoom] {
        store.snapshot.collaborationRooms.sorted { lhs, rhs in
            let lp = lhs.pinned == true
            let rp = rhs.pinned == true
            if lp != rp { return lp }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }
    }

    var body: some View {
        ZStack(alignment: .top) {
            ArkTheme.canvas.ignoresSafeArea()

            LinearGradient(
                colors: [ArkTheme.prismViolet.opacity(0.06), ArkTheme.prismBlue.opacity(0.03), .clear],
                startPoint: .topTrailing,
                endPoint: .bottomLeading
            )
            .frame(height: 220)
            .ignoresSafeArea()

            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Text(String(localized: "Rooms"))
                        .font(ArkFont.bold(21))
                        .tracking(-0.4)

                    LivingPulseDot(
                        color: store.connectionState.isBridgeConnected ? ArkTheme.emerald : (store.connectionState.isDesktopReachable ? ArkTheme.amber : .gray),
                        size: 6,
                        animated: store.connectionState.isDesktopReachable
                    )

                    Spacer()

                    if store.canCreateRooms {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            createRoomSession = CreateRoomSession()
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(.primary)
                                .frame(width: 34, height: 34)
                                .background(ArkTheme.surface, in: Circle())
                                .overlay(Circle().strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(String(localized: "New Collaboration Room"))
                    }

                    Button(action: onOpenScanner) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(ArkTheme.onInk)
                            .frame(width: 34, height: 34)
                            .background(ArkTheme.ink, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Scan to Pair"))
                }
                .padding(.horizontal, 18)
                .padding(.top, 8)
                .padding(.bottom, 10)

                if rooms.isEmpty && store.activeLiveRuns.isEmpty {
                    emptyState
                } else {
                    ScrollView {
                        LazyVStack(spacing: 10) {
                            LiveRunsSection(
                                store: store,
                                onOpenBot: { botId in onSelectBot?(botId) },
                                onOpenRoom: onSelectRoom
                            )
                            .padding(.bottom, 4)

                            ForEach(rooms) { room in
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    onSelectRoom(room.id)
                                } label: {
                                    roomCard(room)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 18)
                        .padding(.bottom, 92)
                    }
                    .refreshable {
                        await store.reconnectDesktop()
                    }
                }
            }
        }
        .sheet(item: $createRoomSession) { session in
            CreateRoomSheet(store: store) { roomId in
                onSelectRoom(roomId)
            }
            .id(session.id)
        }
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            ZStack {
                Circle()
                    .fill(ArkTheme.prismViolet.opacity(0.10))
                    .frame(width: 72, height: 72)
                Image(systemName: "person.3.sequence.fill")
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundStyle(ArkTheme.accent)
            }
            .padding(.top, 56)

            Text(String(localized: "Continue Desktop Rooms Here"))
                .font(ArkFont.bold(18))

            Text(String(localized: "Create a collaboration room or turn on Administrator Dispatch in BotArk on your computer. Pair over Mobile Sync to see members, tasks and replies here."))
                .font(ArkFont.regular(13))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)

            if store.canCreateRooms {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    createRoomSession = CreateRoomSession()
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: "plus")
                        Text(String(localized: "New Collaboration Room"))
                    }
                    .font(ArkFont.semibold(13))
                    .foregroundStyle(ArkTheme.onInk)
                    .padding(.horizontal, 18)
                    .frame(height: 40)
                    .background(ArkTheme.ink, in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 6)
            }

            if store.pairedDesktop == nil {
                Button(action: onOpenScanner) {
                    HStack(spacing: 7) {
                        Image(systemName: "qrcode.viewfinder")
                        Text(String(localized: "Scan to Pair"))
                    }
                    .font(ArkFont.semibold(13))
                    .foregroundStyle(ArkTheme.onInk)
                    .padding(.horizontal, 18)
                    .frame(height: 40)
                    .background(ArkTheme.ink, in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(.top, 6)
            }
        }
    }

    private func roomCard(_ room: SyncedRoom) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .top, spacing: 11) {
                RoomAvatarCluster(members: room.members, size: 32)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        if room.pinned == true {
                            Image(systemName: "pin.fill")
                                .font(.system(size: 9))
                                .foregroundStyle(.tertiary)
                        }
                        Text(room.title)
                            .font(ArkFont.semibold(14.5))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if room.updatedAtMs > 0 {
                            Text(Self.formatShortTime(room.updatedAtMs))
                                .font(ArkFont.mono(10))
                                .foregroundStyle(.tertiary)
                        }
                    }

                    HStack(spacing: 6) {
                        if room.coordinatorId != nil {
                            roomBadge(String(localized: "Admin Dispatch"), color: ArkTheme.prismViolet)
                        } else {
                            roomBadge(
                                room.mode == "manual"
                                    ? String(localized: "Manual @")
                                    : String(localized: "Auto"),
                                color: .secondary
                            )
                        }
                        Text(String.localizedStringWithFormat(String(localized: "%lld members"), room.members.count))
                            .font(ArkFont.regular(11))
                            .foregroundStyle(.tertiary)
                    }
                }
            }

            if room.running, let speaker = room.speaker {
                HStack(spacing: 6) {
                    LivingPulseDot(color: ArkTheme.accent, size: 5.5, animated: true)
                    Text(
                        room.turn != nil
                            ? String.localizedStringWithFormat(String(localized: "%@ is replying · Turn %lld/%lld"), speaker, room.turn!, room.turnLimit)
                            : String.localizedStringWithFormat(String(localized: "%@ is replying…"), speaker)
                    )
                    .font(ArkFont.medium(12))
                    .foregroundStyle(ArkTheme.accent)
                    .lineLimit(1)
                }
            } else {
                Text(previewText(for: room))
                    .font(ArkFont.regular(12.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }

            if room.taskCounts.total > 0 {
                RoomTaskProgressBar(counts: room.taskCounts)
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
    }

    private func roomBadge(_ title: String, color: Color) -> some View {
        Text(title)
            .font(ArkFont.semibold(10))
            .foregroundStyle(color)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2.5)
            .background(color.opacity(0.10), in: Capsule())
    }

    private func previewText(for room: SyncedRoom) -> String {
        if let error = room.error, !error.isEmpty { return error }
        if let last = room.messages.last, !last.text.isEmpty {
            let clean = last.text
                .replacingOccurrences(of: "**", with: "")
                .replacingOccurrences(of: "`", with: "")
                .replacingOccurrences(of: "\n", with: " ")
            return last.isUser ? clean : "\(last.author): \(clean)"
        }
        return room.displayText
    }

    static func formatShortTime(_ ms: Double) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        let fmt = DateFormatter()
        fmt.dateFormat = Calendar.current.isDateInToday(date) ? "HH:mm" : "MM/dd"
        return fmt.string(from: date)
    }
}

struct RoomChatView: View {
    @Bindable var store: BotArkStore
    let roomId: String
    let onBack: () -> Void
    var onSelectRoom: ((String) -> Void)? = nil

    @State private var draft = ""
    @State private var showInspector = false
    @State private var showTasks = false
    @State private var sendError: String?
    @State private var sendingConclusionIds: Set<String> = []
    @State private var sentConclusionIds: Set<String> = []
    @State private var exportPresenter = TranscriptExportPresenter()
    @State private var templateState = PromptTemplateComposerState()
    @State private var didRequestTemplates = false

    private var room: SyncedRoom? {
        store.snapshot.collaborationRooms.first { $0.id == roomId }
    }

    private var mentionSuggestions: [SyncedRoomMember] {
        guard let room else { return [] }
        return RoomMentionAutocomplete.matchingMembers(
            query: RoomMentionAutocomplete.activeQuery(in: draft),
            members: room.members
        )
    }

    var body: some View {
        Group {
            if let room {
                roomCanvas(room)
            } else {
                VStack(spacing: 12) {
                    Text(String(localized: "Room Removed"))
                        .font(ArkFont.medium(14))
                        .foregroundStyle(.secondary)
                    Button(String(localized: "Back"), action: onBack)
                        .font(ArkFont.semibold(13))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ArkTheme.canvas.ignoresSafeArea())
            }
        }
        .sheet(isPresented: $showInspector) {
            if let room {
                RoomInspectorSheet(room: room) { member in
                    showInspector = false
                    draft = RoomMentionAutocomplete.insertingMention(member: member, into: draft)
                }
            }
        }
        .sheet(item: $templateState.fillingTemplate) { template in
            PromptTemplateFillSheet(
                template: template,
                contextName: room?.title ?? ""
            ) { values in
                templateState.insert(template, values: values, draft: &draft, contextName: room?.title ?? "")
            }
        }
        .transcriptExportOverlay(exportPresenter)
    }

    private func roomCanvas(_ room: SyncedRoom) -> some View {
        let canSend = store.canSendToRooms

        return VStack(spacing: 0) {
            HStack(spacing: 10) {
                Button(action: onBack) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.primary)
                        .frame(width: 34, height: 34)
                        .background(ArkTheme.surface, in: Circle())
                        .overlay(Circle().strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "Back"))

                VStack(alignment: .leading, spacing: 1) {
                    Text(room.title)
                        .font(ArkFont.semibold(14.5))
                        .lineLimit(1)
                    Text(headerSubtitle(for: room))
                        .font(ArkFont.medium(10.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer()

                if room.running {
                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        store.stopRoom(roomId: room.id)
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 32, height: 32)
                            .background(ArkTheme.rose, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(String(localized: "Stop Room"))
                }

                TranscriptExportMenuButton(
                    isEnabled: store.connectionState.isDesktopReachable,
                    presenter: exportPresenter
                ) { format in
                    try await store.exportRoomTranscript(roomId: room.id, format: format)
                }

                Button {
                    showInspector = true
                } label: {
                    Image(systemName: "person.2.fill")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.primary)
                        .frame(width: 34, height: 34)
                        .background(ArkTheme.surface, in: Circle())
                        .overlay(Circle().strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "Members and Tasks"))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            if let origin = room.branchOrigin {
                branchBanner(origin)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 6)
            }

            if !room.goal.isEmpty || room.taskCounts.total > 0 {
                goalStrip(room)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 6)
            }

            if let error = room.error, !error.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                    Text(error)
                        .font(ArkFont.medium(11))
                        .lineLimit(2)
                    Spacer()
                }
                .foregroundStyle(ArkTheme.rose)
                .padding(.horizontal, 16)
                .padding(.bottom, 4)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(room.members) { member in
                        Button {
                            draft = RoomMentionAutocomplete.insertingMention(member: member, into: draft)
                        } label: {
                            RoomMemberChip(member: member)
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 2)
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 12) {
                        if room.messages.isEmpty {
                            VStack(spacing: 8) {
                                RoomAvatarCluster(members: room.members, size: 42)
                                Text(room.title)
                                    .font(ArkFont.semibold(15))
                                Text(
                                    room.mode == "manual"
                                        ? String(localized: "Manual mode: @mention a member below to assign a task.")
                                        : String(localized: "Send a brief to start the collaboration round.")
                                )
                                .font(ArkFont.regular(12))
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 28)
                            }
                            .padding(.top, 48)
                        } else {
                            ForEach(room.messages) { message in
                                RoomMessageRow(
                                    message: message,
                                    members: room.members,
                                    canSendConclusion: room.branchOrigin != nil,
                                    conclusionState: conclusionState(for: message),
                                    onSendConclusion: room.branchOrigin != nil && !message.isUser && message.notice != true
                                        ? { sendConclusion(roomId: room.id, message: message) }
                                        : nil
                                )
                                .id(message.id)
                            }
                        }

                        if let live = room.liveReply, !live.text.isEmpty {
                            RoomMessageRow(message: live, members: room.members)
                                .id("live-reply")
                        } else if room.running {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(
                                    room.speaker != nil
                                        ? String.localizedStringWithFormat(String(localized: "%@ is thinking…"), room.speaker!)
                                        : String(localized: "Coordinating…")
                                )
                                .font(ArkFont.medium(12))
                                .foregroundStyle(.secondary)
                                Spacer()
                            }
                            .padding(.horizontal, 6)
                            .id("room-typing")
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: room.messages.count) { _, _ in scrollToBottom(proxy: proxy, room: room) }
                .onChange(of: room.liveReply?.text) { _, _ in scrollToBottom(proxy: proxy, room: room) }
                .onAppear { scrollToBottom(proxy: proxy, room: room) }
            }

            if let sendError, !sendError.isEmpty {
                HStack {
                    Text(sendError)
                        .font(ArkFont.medium(11.5))
                        .foregroundStyle(ArkTheme.rose)
                    Spacer()
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 2)
            }

            if !mentionSuggestions.isEmpty && canSend {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(mentionSuggestions) { member in
                            Button {
                                draft = RoomMentionAutocomplete.insertingMention(member: member, into: draft)
                            } label: {
                                HStack(spacing: 5) {
                                    RoomMemberAvatar(member: member, size: 18)
                                    Text(member.name)
                                        .font(ArkFont.medium(12))
                                        .foregroundStyle(.primary)
                                    if member.isCoordinator {
                                        Text(String(localized: "Admin"))
                                            .font(ArkFont.semibold(9.5))
                                            .foregroundStyle(ArkTheme.prismViolet)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(ArkTheme.surface, in: Capsule())
                                .overlay(Capsule().strokeBorder(ArkTheme.accent.opacity(0.35), lineWidth: 0.8))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 4)
                }
            }

            if canSend, !store.promptTemplates.isEmpty, let slashQuery = templateState.slashQuery(in: draft) {
                PromptTemplateSlashPopup(
                    suggestions: templateState.suggestions(in: draft, templates: store.promptTemplates),
                    query: slashQuery.query
                ) { template in
                    templateState.select(template, draft: &draft, contextName: room.title)
                }
                .padding(.horizontal, 14)
                .padding(.top, 4)
            }

            HStack(alignment: .bottom, spacing: 6) {
                Button {
                    let prefix = draft.isEmpty || draft.hasSuffix(" ") || draft.hasSuffix("\n") ? "" : " "
                    draft += prefix + "@"
                } label: {
                    Image(systemName: "at")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(.primary)
                        .frame(width: 32, height: 32)
                        .background(ArkTheme.subtleFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .padding(.leading, 5)
                .padding(.vertical, 4)
                .accessibilityLabel(String(localized: "Mention Member"))

                ComposerTextView(
                    text: $draft,
                    placeholder: canSend
                        ? String(localized: "Message room · @ to mention…")
                        : String(localized: "Offline · Read Only"),
                    isEnabled: canSend,
                    isComposing: $templateState.isComposing,
                    pendingCaretUTF16: $templateState.pendingCaretUTF16
                )
                .padding(.horizontal, 4)
                .padding(.vertical, 1)

                let ready = canSend && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                Button {
                    let textToSend = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !textToSend.isEmpty else { return }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    draft = ""
                    sendError = nil
                    Task {
                        await store.sendRoomMessage(roomId: room.id, text: textToSend)
                        if let err = store.lastError {
                            sendError = err
                        }
                    }
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13.5, weight: .bold))
                        .foregroundStyle(ready ? ArkTheme.onInk : .secondary)
                        .frame(width: 32, height: 32)
                        .background(ready ? ArkTheme.ink : ArkTheme.subtleFill, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(!ready)
                .padding(4)
            }
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .strokeBorder(ArkTheme.hairline, lineWidth: 0.9)
            )
            .shadow(color: ArkTheme.cardShadow, radius: 12, y: 4)
            .padding(.horizontal, 14)
            .padding(.top, 6)
            .padding(.bottom, 10)
        }
        .background(ArkTheme.canvas.ignoresSafeArea())
        .onChange(of: draft) { _, newDraft in
            guard templateState.slashQuery(in: newDraft) != nil,
                  !didRequestTemplates,
                  store.promptTemplates.isEmpty else { return }
            didRequestTemplates = true
            Task { await store.refreshPromptTemplates() }
        }
    }

    private func branchBanner(_ origin: SyncedRoomBranchOrigin) -> some View {
        let parent = store.snapshot.collaborationRooms.first { $0.id == origin.parentRoomId }
        let parentTitle = parent?.title ?? origin.parentRoomTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = (parentTitle?.isEmpty == false)
            ? String.localizedStringWithFormat(String(localized: "Branched from %@"), parentTitle!)
            : String(localized: "Branched from a parent room")

        return Group {
            if parent != nil, let onSelectRoom {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onSelectRoom(origin.parentRoomId)
                } label: {
                    branchBannerContent(label: label, canJump: true)
                }
                .buttonStyle(.plain)
                .accessibilityHint(String(localized: "Open parent room"))
            } else {
                branchBannerContent(label: label, canJump: false)
            }
        }
    }

    private func branchBannerContent(label: String, canJump: Bool) -> some View {
        HStack(spacing: 7) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ArkTheme.prismViolet)
            Text(label)
                .font(ArkFont.medium(11.5))
                .foregroundStyle(canJump ? .primary : .secondary)
                .lineLimit(1)
            Spacer(minLength: 4)
            if canJump {
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.tertiary)
            } else {
                Text(String(localized: "Unavailable"))
                    .font(ArkFont.medium(10))
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
        .background(ArkTheme.prismViolet.opacity(0.06), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ArkTheme.prismViolet.opacity(0.18), lineWidth: 0.8)
        )
        .opacity(canJump ? 1 : 0.8)
    }

    private func conclusionState(for message: SyncedRoomMessage) -> RoomConclusionSendState {
        if sendingConclusionIds.contains(message.id) { return .sending }
        if sentConclusionIds.contains(message.id) { return .sent }
        return store.canSendToRooms ? .ready : .disabled
    }

    private func sendConclusion(roomId: String, message: SyncedRoomMessage) {
        guard !sendingConclusionIds.contains(message.id), !sentConclusionIds.contains(message.id) else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        sendingConclusionIds.insert(message.id)
        sendError = nil
        Task {
            defer { sendingConclusionIds.remove(message.id) }
            do {
                try await store.sendConclusionToParent(roomId: roomId, messageId: message.id)
                sentConclusionIds.insert(message.id)
            } catch {
                sendError = error.localizedDescription
            }
        }
    }

    private func goalStrip(_ room: SyncedRoom) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    showTasks.toggle()
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: room.isFinal ? "checkmark.seal.fill" : "target")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(room.isFinal ? ArkTheme.emerald : ArkTheme.accent)
                    Text(room.goal.isEmpty ? room.title : room.goal)
                        .font(ArkFont.medium(12))
                        .foregroundStyle(.primary)
                        .lineLimit(showTasks ? 4 : 1)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if room.taskCounts.total > 0 {
                        Text("\(room.taskCounts.done)/\(room.taskCounts.total)")
                            .font(ArkFont.mono(10.5))
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: showTasks ? "chevron.up" : "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .buttonStyle(.plain)

            if room.taskCounts.total > 0 {
                RoomTaskProgressBar(counts: room.taskCounts)
            }

            if showTasks && !room.tasks.isEmpty {
                Divider().overlay(ArkTheme.hairline)
                ForEach(room.tasks.suffix(8)) { task in
                    RoomTaskRow(task: task)
                }
            }
        }
        .padding(11)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
    }

    private func headerSubtitle(for room: SyncedRoom) -> String {
        if room.running, let turn = room.turn {
            return String.localizedStringWithFormat(String(localized: "Turn %lld/%lld · %lld members"), turn, room.turnLimit, room.members.count)
        }
        switch store.connectionState {
        case .connected(let host, _):
            return String.localizedStringWithFormat(String(localized: "%@ · %lld members"), host, room.members.count)
        case .syncing(let host, _):
            return String.localizedStringWithFormat(String(localized: "%@ · Syncing · %lld members"), host, room.members.count)
        default:
            return String.localizedStringWithFormat(String(localized: "Offline · %lld members"), room.members.count)
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, room: SyncedRoom) {
        withAnimation(.easeOut(duration: 0.18)) {
            if room.running {
                proxy.scrollTo(room.liveReply != nil ? "live-reply" : "room-typing", anchor: .bottom)
            } else if let lastId = room.messages.last?.id {
                proxy.scrollTo(lastId, anchor: .bottom)
            }
        }
    }
}

struct RoomAvatarCluster: View {
    let members: [SyncedRoomMember]
    var size: CGFloat = 32

    var body: some View {
        let shown = Array(members.prefix(3))
        let width = shown.count <= 1 ? size : size + CGFloat(shown.count - 1) * (size * 0.55)
        ZStack(alignment: .leading) {
            if shown.isEmpty {
                Image(systemName: "person.3.fill")
                    .font(.system(size: size * 0.45))
                    .foregroundStyle(.secondary)
                    .frame(width: size, height: size)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: size * 0.32, style: .continuous))
            } else {
                ForEach(Array(shown.enumerated()), id: \.element.id) { idx, member in
                    RoomMemberAvatar(member: member, size: size)
                        .overlay(
                            RoundedRectangle(cornerRadius: size * 0.32, style: .continuous)
                                .strokeBorder(ArkTheme.surface, lineWidth: 2)
                        )
                        .offset(x: CGFloat(idx) * (size * 0.55))
                        .zIndex(Double(shown.count - idx))
                }
            }
        }
        .frame(width: width, height: size, alignment: .leading)
    }
}

struct RoomMemberAvatar: View {
    let member: SyncedRoomMember
    var size: CGFloat = 32

    var body: some View {
        ZStack {
            if let platform = member.platform {
                LinearGradient(
                    colors: [platform.brandColor.opacity(0.16), platform.brandColor.opacity(0.05)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                PlatformIconView(platform: platform, size: size * 0.62)
            } else {
                ArkTheme.subtleFill
                Text(String(member.name.prefix(1)))
                    .font(ArkFont.semibold(size * 0.46))
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.32, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: size * 0.32, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
    }
}

struct RoomMemberChip: View {
    let member: SyncedRoomMember

    private var stateColor: Color {
        switch member.state {
        case "working": return ArkTheme.accent
        case "waiting": return ArkTheme.amber
        case "done": return ArkTheme.emerald
        case "failed": return ArkTheme.rose
        default: return .secondary.opacity(0.4)
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(stateColor)
                .frame(width: 6, height: 6)
            Text(member.name)
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.primary)
                .lineLimit(1)
            if member.isCoordinator {
                Image(systemName: "crown.fill")
                    .font(.system(size: 8.5))
                    .foregroundStyle(ArkTheme.amber)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(ArkTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
    }
}

struct RoomTaskProgressBar: View {
    let counts: SyncedRoomTaskCounts

    var body: some View {
        HStack(spacing: 8) {
            GeometryReader { geo in
                let total = max(1, counts.total)
                HStack(spacing: 2) {
                    if counts.done > 0 {
                        Capsule()
                            .fill(ArkTheme.emerald)
                            .frame(width: geo.size.width * CGFloat(counts.done) / CGFloat(total))
                    }
                    if counts.working > 0 {
                        Capsule()
                            .fill(ArkTheme.accent)
                            .frame(width: geo.size.width * CGFloat(counts.working) / CGFloat(total))
                    }
                    if counts.failed > 0 {
                        Capsule()
                            .fill(ArkTheme.rose)
                            .frame(width: geo.size.width * CGFloat(counts.failed) / CGFloat(total))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ArkTheme.subtleFill, in: Capsule())
            }
            .frame(height: 4)

            Text(String.localizedStringWithFormat(String(localized: "%lld open · %lld done"), counts.open, counts.done))
                .font(ArkFont.mono(9.5))
                .foregroundStyle(.tertiary)
                .fixedSize()
        }
    }
}

struct RoomTaskRow: View {
    let task: SyncedRoomTask

    private var icon: (String, Color) {
        switch task.state {
        case "working": return ("arrow.triangle.2.circlepath", ArkTheme.accent)
        case "done": return ("checkmark.circle.fill", ArkTheme.emerald)
        case "failed": return ("xmark.circle.fill", ArkTheme.rose)
        default: return ("clock", .secondary)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 7) {
            Image(systemName: icon.0)
                .font(.system(size: 11))
                .foregroundStyle(icon.1)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 1) {
                Text(task.assigneeName)
                    .font(ArkFont.semibold(11))
                    .foregroundStyle(.primary)
                Text(task.prompt)
                    .font(ArkFont.regular(11))
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            Spacer(minLength: 4)
        }
    }
}

enum RoomConclusionSendState: Equatable {
    case disabled
    case ready
    case sending
    case sent
}

private struct RoomMessageRow: View {
    let message: SyncedRoomMessage
    let members: [SyncedRoomMember]
    var canSendConclusion: Bool = false
    var conclusionState: RoomConclusionSendState = .disabled
    var onSendConclusion: (() -> Void)? = nil

    private var platform: PlatformId? {
        guard let botId = message.authorBotId else { return nil }
        return members.first { $0.botId == botId }?.platform
    }

    private var isAssistantMessage: Bool {
        !message.isUser && message.notice != true
    }

    var body: some View {
        if message.notice == true {
            Text(message.text)
                .font(ArkFont.regular(11))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 12)
                .padding(.vertical, 5)
                .background(ArkTheme.subtleFill, in: Capsule())
                .frame(maxWidth: .infinity)
        } else {
            HStack(alignment: .top, spacing: 8) {
                if message.isUser { Spacer(minLength: 44) }

                if !message.isUser {
                    if let authorId = message.authorBotId,
                       let member = members.first(where: { $0.botId == authorId }) {
                        RoomMemberAvatar(member: member, size: 28)
                    } else {
                        Image(systemName: "wrench.and.screwdriver.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .frame(width: 28, height: 28)
                            .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                }

                VStack(alignment: message.isUser ? .trailing : .leading, spacing: 5) {
                    if !message.isUser {
                        HStack(spacing: 6) {
                            Text(message.author)
                                .font(ArkFont.semibold(11.5))
                                .foregroundStyle(.secondary)
                            if let platform {
                                PlatformBadgePill(platform: platform)
                            }
                            if message.final == true {
                                Text(String(localized: "Final"))
                                    .font(ArkFont.semibold(9.5))
                                    .foregroundStyle(ArkTheme.emerald)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(ArkTheme.emerald.opacity(0.12), in: Capsule())
                            }
                        }
                    }

                    if let media = message.media, !media.isEmpty {
                        ForEach(Array(media.enumerated()), id: \.offset) { _, part in
                            if let img = BotAvatarView.decodeBase64Image(part.path) {
                                Image(uiImage: img)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(maxWidth: 220, maxHeight: 220)
                                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            } else {
                                Label(part.name ?? String(localized: "Attachment"), systemImage: "paperclip")
                                    .font(ArkFont.regular(11))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    if !message.text.isEmpty {
                        let bubbleShape = UnevenRoundedRectangle(
                            topLeadingRadius: 16,
                            bottomLeadingRadius: message.isUser ? 16 : 5,
                            bottomTrailingRadius: message.isUser ? 5 : 16,
                            topTrailingRadius: 16,
                            style: .continuous
                        )
                        markdownText(displayBody(message.text))
                            .font(ArkFont.regular(13.5))
                            .lineSpacing(3)
                            .foregroundStyle(message.isUser ? ArkTheme.onInk : .primary)
                            .textSelection(.enabled)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background(message.isUser ? ArkTheme.ink : ArkTheme.surface, in: bubbleShape)
                            .overlay(
                                bubbleShape.strokeBorder(
                                    message.final == true ? ArkTheme.emerald.opacity(0.45) : (message.isUser ? .clear : ArkTheme.hairline),
                                    lineWidth: 0.9
                                )
                            )
                    }

                    if let references = message.references, !references.isEmpty {
                        RoomMessageReferencesView(references: references)
                            .frame(maxWidth: 260, alignment: message.isUser ? .trailing : .leading)
                    }

                    if canSendConclusion, isAssistantMessage, !message.text.isEmpty, let onSendConclusion {
                        Button(action: onSendConclusion) {
                            HStack(spacing: 4) {
                                switch conclusionState {
                                case .sending:
                                    ProgressView().controlSize(.mini)
                                case .sent:
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.system(size: 10.5, weight: .semibold))
                                case .ready, .disabled:
                                    Image(systemName: "arrowshape.turn.up.left.fill")
                                        .font(.system(size: 10, weight: .semibold))
                                }
                                Text(
                                    conclusionState == .sent
                                        ? String(localized: "Sent to parent")
                                        : String(localized: "Send conclusion to parent")
                                )
                                .font(ArkFont.medium(11))
                            }
                            .foregroundStyle(conclusionState == .sent ? ArkTheme.emerald : ArkTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4.5)
                            .background(
                                (conclusionState == .sent ? ArkTheme.emerald : ArkTheme.accent).opacity(0.10),
                                in: Capsule()
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(conclusionState != .ready)
                        .opacity(conclusionState == .disabled ? 0.5 : 1)
                    }

                    if let error = message.error, !error.isEmpty {
                        Label(error, systemImage: "exclamationmark.circle.fill")
                            .font(ArkFont.medium(11))
                            .foregroundStyle(ArkTheme.rose)
                    } else if message.isUser && message.delivery == "sending" {
                        Text(String(localized: "Sending"))
                            .font(ArkFont.mono(10))
                            .foregroundStyle(.tertiary)
                    }
                }

                if !message.isUser { Spacer(minLength: 28) }
            }
        }
    }

    private func displayBody(_ raw: String) -> String {
        raw.replacingOccurrences(
            of: #"^\s*\[FINAL\]\s*"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
    }

    private func markdownText(_ raw: String) -> Text {
        if let attr = try? AttributedString(
            markdown: raw,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attr)
        }
        return Text(raw)
    }
}

/// Expandable chips for the context references attached to a room message.
private struct RoomMessageReferencesView: View {
    let references: [SyncedRoomReference]
    @State private var expandedIndex: Int? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 5) {
                    ForEach(Array(references.enumerated()), id: \.offset) { idx, reference in
                        let isOpen = expandedIndex == idx
                        Button {
                            withAnimation(.easeInOut(duration: 0.16)) {
                                expandedIndex = isOpen ? nil : idx
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "quote.opening")
                                    .font(.system(size: 8.5, weight: .semibold))
                                Text(reference.label.isEmpty ? String(localized: "Reference") : reference.label)
                                    .font(ArkFont.medium(10.5))
                                    .lineLimit(1)
                                Image(systemName: isOpen ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 8, weight: .semibold))
                            }
                            .foregroundStyle(isOpen ? ArkTheme.accent : .secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                isOpen ? ArkTheme.accent.opacity(0.12) : ArkTheme.subtleFill,
                                in: Capsule()
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if let idx = expandedIndex, references.indices.contains(idx) {
                let reference = references[idx]
                VStack(alignment: .leading, spacing: 3) {
                    Text(reference.label.isEmpty ? String(localized: "Reference") : reference.label)
                        .font(ArkFont.semibold(10))
                        .foregroundStyle(.secondary)
                    Text(reference.text)
                        .font(ArkFont.mono(10.5))
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(9)
                .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                )
            }
        }
    }
}

private struct RoomInspectorSheet: View {
    let room: SyncedRoom
    let onMention: (SyncedRoomMember) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section(String(localized: "Members")) {
                    ForEach(room.members) { member in
                        HStack(spacing: 10) {
                            RoomMemberAvatar(member: member, size: 32)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(member.name)
                                        .font(ArkFont.semibold(13.5))
                                    if member.isCoordinator {
                                        Text(String(localized: "Admin"))
                                            .font(ArkFont.semibold(9.5))
                                            .foregroundStyle(ArkTheme.prismViolet)
                                    }
                                }
                                Text(member.detail ?? stateLabel(member.state))
                                    .font(ArkFont.regular(11.5))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Button(String(localized: "Mention")) {
                                onMention(member)
                            }
                            .font(ArkFont.semibold(12))
                        }
                    }
                }

                if !room.tasks.isEmpty {
                    Section(String(localized: "Tasks")) {
                        ForEach(room.tasks) { task in
                            RoomTaskRow(task: task)
                                .padding(.vertical, 2)
                        }
                    }
                }

                if let memory = room.memory, !memory.isEmpty {
                    Section(String(localized: "Room Memory")) {
                        memoryList(title: String(localized: "Decisions"), items: memory.decisions)
                        memoryList(title: String(localized: "Artifacts"), items: memory.artifacts)
                        memoryList(title: String(localized: "Summary"), items: memory.digest)
                        memoryList(title: String(localized: "Archived Decisions"), items: memory.archivedDecisions)
                        if let notes = memory.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(String(localized: "Notes"))
                                    .font(ArkFont.semibold(11))
                                    .foregroundStyle(.secondary)
                                Text(notes)
                                    .font(ArkFont.regular(12))
                                    .foregroundStyle(.primary)
                            }
                            .padding(.vertical, 2)
                        }
                        if memory.coveredCount > 0 {
                            Text(String.localizedStringWithFormat(String(localized: "Covers %lld earlier messages"), memory.coveredCount))
                                .font(ArkFont.regular(11))
                                .foregroundStyle(.tertiary)
                        }
                    }
                }

                if let budget = room.promptBudget {
                    Section(String(localized: "Prompt Budget")) {
                        LabeledContent(String(localized: "Preset"), value: budget.presetLabel)
                        if let maxChars = budget.maxChars {
                            LabeledContent(String(localized: "Max characters"), value: "\(maxChars)")
                        }
                        if let memoryMaxChars = budget.memoryMaxChars {
                            LabeledContent(String(localized: "Memory characters"), value: "\(memoryMaxChars)")
                        }
                        if let recentWindow = budget.recentWindow {
                            LabeledContent(String(localized: "Recent messages"), value: "\(recentWindow)")
                        }
                        if let maxMessageChars = budget.maxMessageChars {
                            LabeledContent(String(localized: "Max message characters"), value: "\(maxMessageChars)")
                        }
                    }
                    .font(ArkFont.regular(13))
                }
            }
            .navigationTitle(room.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(String(localized: "Done")) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func memoryList(title: String, items: [String]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(ArkFont.semibold(11))
                    .foregroundStyle(.secondary)
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .top, spacing: 6) {
                        Text("•")
                            .font(ArkFont.regular(12))
                            .foregroundStyle(.tertiary)
                        Text(item)
                            .font(ArkFont.regular(12))
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func stateLabel(_ state: String) -> String {
        switch state {
        case "working": return String(localized: "Working")
        case "waiting": return String(localized: "Queued")
        case "done": return String(localized: "Done")
        case "failed": return String(localized: "Failed")
        default: return String(localized: "Idle")
        }
    }
}

struct CreateRoomSheet: View {
    @Bindable var store: BotArkStore
    let onCreated: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var title = ""
    @State private var goal = ""
    @State private var selectedIds: [String] = []
    @State private var mode: RoomReplyMode = .auto
    @State private var turnLimit = CreateRoomRequest.defaultTurnLimit
    @State private var creating = false
    @State private var errorMessage: String?
    @State private var requestTracker = RoomCreateRequestTracker()

    private var eligibleBots: [SyncedBot] { store.eligibleRoomBots }

    private var placeholderTitle: String {
        let names = selectedIds.compactMap { id in eligibleBots.first { $0.id == id }?.name }
        if names.count >= 2 {
            return String.localizedStringWithFormat(
                String(localized: "Room name (default: %@)"),
                names.joined(separator: " · ")
            )
        }
        return String(localized: "Room name (optional)")
    }

    private func toggleBot(_ botId: String) {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        errorMessage = nil
        if let idx = selectedIds.firstIndex(of: botId) {
            selectedIds.remove(at: idx)
        } else if selectedIds.count < CreateRoomRequest.maxMembers {
            selectedIds.append(botId)
        }
    }

    private func submit() {
        guard !creating else { return }
        creating = true
        errorMessage = nil
        let requestId = requestTracker.clientRequestId(
            title: title,
            goal: goal,
            memberIds: selectedIds,
            mode: mode,
            turnLimit: turnLimit
        )
        Task {
            do {
                let roomId = try await store.createRoom(
                    title: title,
                    goal: goal,
                    memberIds: selectedIds,
                    mode: mode,
                    turnLimit: turnLimit,
                    clientRequestId: requestId
                )
                creating = false
                dismiss()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.18) {
                    onCreated(roomId)
                }
            } catch {
                creating = false
                errorMessage = error.localizedDescription
            }
        }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                ArkTheme.canvas.ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(String(localized: "New Collaboration Room"))
                                .font(ArkFont.bold(20))
                                .tracking(-0.4)
                            Text(String(localized: "Creates a room on your paired desktop using its connected bots."))
                                .font(ArkFont.regular(12.5))
                                .foregroundStyle(.secondary)
                        }

                        VStack(alignment: .leading, spacing: 10) {
                            TextField(placeholderTitle, text: $title)
                                .font(ArkFont.medium(14))
                                .disabled(creating)
                                .padding(.horizontal, 14)
                                .frame(height: 44)
                                .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                                        .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                                )

                            TextField(
                                String(localized: "Goal or first brief (optional, starts the round)"),
                                text: $goal,
                                axis: .vertical
                            )
                            .font(ArkFont.regular(14))
                            .lineLimit(2...5)
                            .disabled(creating)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 13, style: .continuous)
                                    .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                            )
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(
                                    String.localizedStringWithFormat(
                                        String(localized: "Choose %lld–%lld members"),
                                        CreateRoomRequest.minMembers,
                                        CreateRoomRequest.maxMembers
                                    )
                                )
                                .font(ArkFont.medium(12))
                                .foregroundStyle(.secondary)
                                Spacer()
                                Text("\(selectedIds.count) / \(CreateRoomRequest.maxMembers)")
                                    .font(ArkFont.mono(11.5))
                                    .foregroundStyle(.secondary)
                            }

                            if eligibleBots.isEmpty {
                                Text(String(localized: "No connected room-eligible desktop bots found. Connect at least two bots in BotArk Desktop (Today bots can't join collaboration rooms yet)."))
                                    .font(ArkFont.regular(12.5))
                                    .foregroundStyle(.secondary)
                                    .padding(14)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            } else {
                                ForEach(eligibleBots) { bot in
                                    let orderIndex = selectedIds.firstIndex(of: bot.id)
                                    let checked = orderIndex != nil
                                    let maxReached = !checked && selectedIds.count >= CreateRoomRequest.maxMembers
                                    let account = store.snapshot.accounts[bot.activeAccountId]

                                    Button {
                                        toggleBot(bot.id)
                                    } label: {
                                        HStack(spacing: 10) {
                                            PlatformIconView(platform: bot.platformId, size: 24)
                                                .frame(width: 34, height: 34)
                                                .background(
                                                    bot.platformId.brandColor.opacity(0.12),
                                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                )

                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(bot.name)
                                                    .font(ArkFont.semibold(13.5))
                                                    .foregroundStyle(.primary)
                                                    .lineLimit(1)
                                                Text(
                                                    [
                                                        bot.platformId.shortLabel,
                                                        account?.handle.isEmpty == false ? account?.handle : nil,
                                                        store.status(for: bot).label
                                                    ]
                                                    .compactMap { $0 }
                                                    .joined(separator: " · ")
                                                )
                                                .font(ArkFont.regular(11))
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                            }

                                            Spacer(minLength: 8)

                                            if let orderIndex {
                                                Text("\(orderIndex + 1)")
                                                    .font(ArkFont.semibold(11))
                                                    .foregroundStyle(ArkTheme.onInk)
                                                    .frame(width: 22, height: 22)
                                                    .background(ArkTheme.ink, in: Circle())
                                            } else {
                                                Circle()
                                                    .strokeBorder(ArkTheme.hairline, lineWidth: 1.2)
                                                    .frame(width: 20, height: 20)
                                            }
                                        }
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 10)
                                        .background(
                                            ArkTheme.surface,
                                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                                        )
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                .strokeBorder(checked ? ArkTheme.accent.opacity(0.55) : ArkTheme.hairline, lineWidth: 0.9)
                                        )
                                        .opacity(maxReached ? 0.5 : 1)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(creating || maxReached)
                                }
                            }
                        }

                        VStack(alignment: .leading, spacing: 12) {
                            Picker(String(localized: "Reply Mode"), selection: $mode) {
                                ForEach(RoomReplyMode.allCases) { option in
                                    Text(option.label).tag(option)
                                }
                            }
                            .pickerStyle(.segmented)
                            .disabled(creating)

                            Stepper(
                                value: $turnLimit,
                                in: CreateRoomRequest.minTurnLimit...CreateRoomRequest.maxTurnLimit
                            ) {
                                Text(
                                    String.localizedStringWithFormat(
                                        String(localized: "Turn limit: %lld"),
                                        turnLimit
                                    )
                                )
                                .font(ArkFont.medium(13))
                            }
                            .disabled(creating)
                        }
                        .padding(14)
                        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
                        )

                        if let errorMessage, !errorMessage.isEmpty {
                            Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                                .font(ArkFont.medium(12))
                                .foregroundStyle(ArkTheme.rose)
                        }

                        Button(action: submit) {
                            HStack(spacing: 8) {
                                if creating {
                                    ProgressView()
                                        .controlSize(.small)
                                        .tint(ArkTheme.onInk)
                                } else {
                                    Image(systemName: "person.3.fill")
                                        .font(.system(size: 13, weight: .semibold))
                                }
                                Text(creating ? String(localized: "Creating…") : String(localized: "Create Room"))
                                    .font(ArkFont.semibold(14.5))
                            }
                            .foregroundStyle(ArkTheme.onInk)
                            .frame(maxWidth: .infinity)
                            .frame(height: 48)
                            .background(ArkTheme.ink, in: Capsule())
                            .opacity(selectedIds.count < CreateRoomRequest.minMembers || creating ? 0.55 : 1)
                        }
                        .buttonStyle(.plain)
                        .disabled(selectedIds.count < CreateRoomRequest.minMembers || creating)
                    }
                    .padding(18)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                        .font(ArkFont.medium(14))
                        .disabled(creating)
                }
            }
            .onChange(of: eligibleBots.map(\.id)) { _, availableIds in
                let available = Set(availableIds)
                selectedIds.removeAll { !available.contains($0) }
            }
        }
        .presentationDetents([.large])
    }
}
