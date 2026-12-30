import SwiftUI

struct InboxView: View {
    @Environment(AppModel.self) private var model
    @State private var showsHistory = false

    private var history: [RawCapture] { model.captures.filter { $0.triageState != .raw } }

    var body: some View {
        List {
            SyncNotice().paperRow().listRowSeparator(.hidden)
            if !model.rejectedCaptures.isEmpty {
                Section {
                    ForEach(model.rejectedCaptures) { RejectedRow(capture: $0).paperRow(top: 10, bottom: 10) }
                } header: { SectionTitle(text: "未送达", count: model.rejectedCaptures.count) }
            }
            if !model.rejectedAttachments.isEmpty {
                Section {
                    ForEach(model.rejectedAttachments) { QueuedAttachmentRow(attachment: $0).paperRow(top: 10, bottom: 10) }
                } header: { SectionTitle(text: "没传上去的附件", count: model.rejectedAttachments.count) }
            }
            if !model.pendingAttachments.isEmpty {
                Section {
                    ForEach(model.pendingAttachments) { QueuedAttachmentRow(attachment: $0).paperRow(top: 10, bottom: 10) }
                } header: { SectionTitle(text: "等待上传的附件", count: model.pendingAttachments.count) }
            }
            if !model.pendingCaptures.isEmpty {
                Section {
                    ForEach(model.pendingCaptures) { PendingRow(capture: $0).paperRow(top: 10, bottom: 10) }
                } header: { SectionTitle(text: "等待上传", count: model.pendingCaptures.count) }
            }
            ForEach(model.rawCaptures) { capture in
                CaptureRow(capture: capture).paperRow(top: 14, bottom: 14).listRowSeparatorTint(Palette.line)
            }
            if model.rawCaptures.isEmpty, model.snapshot != nil {
                QuietNote(title: "都整理完了", detail: "新记录会先到这里，原文永远保留。")
                    .paperRow().listRowSeparator(.hidden)
            }
            if !history.isEmpty {
                Section {
                    if showsHistory {
                        ForEach(history) { capture in
                            CaptureRow(capture: capture).paperRow(top: 14, bottom: 14).listRowSeparatorTint(Palette.line)
                        }
                    }
                } header: {
                    Button { withAnimation(.snappy) { showsHistory.toggle() } } label: {
                        HStack {
                            SectionTitle(text: "整理过的原文", count: history.count)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
                                .rotationEffect(.degrees(showsHistory ? 90 : 0))
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .paperList()
        .refreshable {
            await model.flush()
            await model.refresh()
        }
        .navigationTitle("收件箱")
        .toolbarTitleDisplayMode(.large)
        .folioToolbar()
    }
}

/// 一条原文。内容不能改，只能决定放到哪里。
struct CaptureRow: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    let capture: RawCapture
    @State private var isExpanded = false

    var body: some View {
        let isMasked = model.isMasked(capture)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Text(capture.receiptLabel)
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(Palette.signalText)
                Chip(text: capture.kind.label, symbol: capture.kind.symbol)
                Chip(text: Labels.channel(capture.sourceChannel))
                Spacer(minLength: 0)
                Text(Labels.relative(capture.capturedAt)).font(.caption).foregroundStyle(Palette.muted)
            }
            Button {
                if isMasked { Task { await gate.unlock() } } else { withAnimation(.snappy) { isExpanded.toggle() } }
            } label: {
                Text(isMasked ? "私密记录，轻点验证后查看" : capture.rawText)
                    .font(.body)
                    .foregroundStyle(isMasked ? Palette.muted : Palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(isExpanded ? nil : 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if !isMasked {
                source
                let files = model.attachments(itemId: nil, captureId: capture.id)
                if !files.isEmpty { AttachmentGallery(records: files) }
            }
            if capture.triageState == .raw {
                actions
            } else {
                Chip(text: capture.triageState.label)
            }
        }
        .contextMenu {
            if !isMasked {
                Button { UIPasteboard.general.string = capture.rawText } label: { Label("拷贝原文", systemImage: "doc.on.doc") }
            }
        }
    }

    @ViewBuilder
    private var source: some View {
        if let uri = capture.sourceUri, let url = URL(string: uri), url.scheme == "https" || url.scheme == "http" {
            Link(destination: url) {
                Chip(text: capture.sourceContext ?? url.host() ?? uri, symbol: "arrow.up.right", color: Palette.ink2)
            }
            .frame(minHeight: 32)
        } else if let context = capture.sourceContext, !context.isEmpty {
            Chip(text: context)
        }
    }

    private var actions: some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                ForEach([Horizon.today, .evening, .vault], id: \.self) { horizon in
                    Button { Task { await model.triage(capture, to: horizon) } } label: {
                        Label(horizon.label, systemImage: horizon.symbol).font(.subheadline).frame(minHeight: 28)
                    }
                    .buttonStyle(.glass)
                }
                Spacer(minLength: 0)
                Menu {
                    Button { Task { await model.triage(capture, to: .soon) } } label: { Label("近期", systemImage: Horizon.soon.symbol) }
                    Button { Task { await model.triage(capture, to: .someday) } } label: { Label("以后", systemImage: Horizon.someday.symbol) }
                    Button { Task { await model.park(capture) } } label: { Label("只留原文，归档", systemImage: "tray.and.arrow.down") }
                } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28)
                }
                .buttonStyle(.glass)
                .accessibilityLabel("更多去处")
            }
        }
        .disabled(model.busy.contains(capture.id))
    }
}

private struct PendingRow: View {
    @Environment(BiometricGate.self) private var gate
    let capture: QueuedCapture

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(capture.visibility == .restricted && !gate.isOpen ? "私密记录" : capture.rawText)
                .foregroundStyle(Palette.ink).lineLimit(4)
            Text("存在手机里，联网后自动上传").font(.caption).foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct RejectedRow: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    let capture: QueuedCapture
    @State private var isDiscarding = false

    private var isMasked: Bool { capture.visibility == .restricted && !gate.isOpen }
    /// 原文已经送达，没成的只是排进待办。
    private var isSaved: Bool { capture.captureId != nil }
    private var reason: String {
        let cause = capture.rejection ?? "服务器没有收下"
        return isSaved ? "原文已在收件箱，没排进\(capture.target?.label ?? "待办")：\(cause)" : cause
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(isMasked ? "私密记录" : capture.rawText).foregroundStyle(Palette.ink).lineLimit(6)
            Text(reason).font(.caption).foregroundStyle(Palette.signalText)
            HStack(spacing: 8) {
                Button("再试一次") { model.retryRejected(capture) }
                Button("拷贝") {
                    Task {
                        if isMasked { guard await gate.unlock() else { return } }
                        UIPasteboard.general.string = capture.rawText
                        model.say("已拷贝原文", .done)
                    }
                }
                Spacer(minLength: 0)
                Button("丢弃", role: .destructive) { isDiscarding = true }
            }
            .buttonStyle(.glass)
            .font(.subheadline)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .confirmationDialog(isSaved ? "只丢弃这次安排，原文还在收件箱" : "丢弃后找不回来", isPresented: $isDiscarding, titleVisibility: .visible) {
            Button(isSaved ? "丢弃这次安排" : "丢弃这条记录", role: .destructive) { model.discardRejected(capture) }
            Button("留着", role: .cancel) {}
        }
    }
}
