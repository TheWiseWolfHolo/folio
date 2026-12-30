import SwiftUI
import UIKit

struct CaptureSheet: View {
    let seed: CaptureSeed
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var text = ""
    @State private var target = CaptureTarget.inbox
    @State private var isPrivate = false
    @State private var usedVoice = false
    @State private var before = ""
    @State private var problem: String?
    @State private var isSaving = false
    /// 接着写私密草稿之前要先验证。新写的不用，写的人就在眼前。
    @State private var isLocked = false
    @State private var speech = SpeechDictation()
    @State private var recorder = VoiceRecorder()
    @State private var attachments: [AttachmentDraft] = []
    @State private var isPickingPhotos = false
    @State private var isPickingFiles = false
    @State private var isAbandoning = false
    /// 草稿的附件读不回来，只能丢掉附件接着写。
    @State private var isDraftDamaged = false
    @FocusState private var isTyping: Bool

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var isBlank: Bool { isEmpty && attachments.isEmpty }
    private var hints: CaptureHints { CaptureHints(text) }
    private var isEffectivelyPrivate: Bool { isPrivate || hints.isPrivate }
    private var draftFile: SnapshotFile<CaptureDraft>? { model.credential.map { CaptureDraft.file(workspace: $0.workspace) } }
    private var draftAttachments: DraftAttachments? { model.credential.map { DraftAttachments(workspace: $0.workspace) } }

    var body: some View {
        NavigationStack {
            // 锁着时编辑区整个不在界面里，旁白和外接键盘也碰不到。
            Group { if isLocked { lockedDraft } else { editor } }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background { PaperBackground() }
            .navigationTitle("记一条")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("收起", systemImage: "xmark") { Task { await close() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("存下", systemImage: "checkmark") { Task { await save() } }
                        .disabled(isBlank && !recorder.isRecording || isSaving || isLocked)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        // 带着附件时先问一句，不让一划就关。
        .interactiveDismissDisabled(!attachments.isEmpty || recorder.isRecording)
        .attachmentSources(photos: $isPickingPhotos, files: $isPickingFiles, limit: AttachmentDraft.maxCount - attachments.count) { drafts, refusal in
            problem = refusal
            add(drafts)
        }
        .confirmationDialog("附件还没存", isPresented: $isAbandoning, titleVisibility: .visible) {
            Button("存下") { Task { await save() } }
            Button("留作草稿") { if keepDraft() { dismiss() } }
            Button("不要附件", role: .destructive) {
                attachments = []
                if keepDraft() { dismiss() }
            }
            Button("继续编辑", role: .cancel) {}
        } message: { Text("留作草稿时，文字和附件都在这台手机里，下次打开接着写。") }
        .task { await begin() }
        .onChange(of: seed) { _, next in
            if let target = next.target { self.target = target }
            if next.dictate, !isLocked, !speech.isRecording { Task { await dictate() } }
        }
        .onChange(of: speech.text) { applySpeech() }
        .onChange(of: text) { keepText() }
        .onChange(of: isPrivate) { keepText() }
        .onChange(of: attachments.map(\.id)) { keepDraft() }
        .onChange(of: phase) { _, next in
            switch next {
            case .background:
                recorder.stop()
                putAway()
                Task { await speech.stop() }
            // 没开生物识别保护时，回来直接接着写。
            case .active: if isLocked, !gate.isEnabled { reopen() }
            default: break
            }
        }
        .onDisappear {
            recorder.cancel()
            Task { await speech.stop() }
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 12) {
            TextField("想到什么就写什么", text: $text, axis: .vertical)
                .font(.system(.title3, design: .serif))
                .foregroundStyle(Palette.ink)
                .lineLimit(3...12)
                .focused($isTyping)
                .disabled(speech.isRecording)
                .frame(maxHeight: .infinity, alignment: .top)
            hintLine
            if !attachments.isEmpty { AttachmentTray(drafts: $attachments) }
            if recorder.isRecording { RecordingBar(recorder: recorder) }
            if let notice = problem ?? speech.problem ?? recorder.problem {
                Text(notice).font(.footnote).foregroundStyle(Palette.signalText)
            }
            controls
        }
    }

    private var lockedDraft: some View {
        VStack(alignment: .leading, spacing: 4) {
            QuietNote(title: "有一条没写完的私密草稿", detail: problem ?? gate.problem, actionLabel: "验证后接着写") {
                Task { await unlockDraft() }
            }
            Button("把它存进收件箱，另写一条") { stashDraft() }.buttonStyle(.glass)
            if isDraftDamaged {
                Button("丢掉附件，只接着写文字", role: .destructive) { Task { await unlockDraft(droppingFiles: true) } }.buttonStyle(.glass)
            }
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private var hintLine: some View {
        let hints = self.hints
        let willBePrivate = isEffectivelyPrivate
        if target == .inbox, hints.horizon != nil || !hints.tags.isEmpty || hints.effortMin != nil || willBePrivate {
            HStack(spacing: 10) {
                if let horizon = hints.horizon { Chip(text: "排进" + horizon.label, symbol: horizon.symbol, color: Palette.ink2) }
                if let minutes = hints.effortMin { Chip(text: "\(minutes) 分") }
                ForEach(hints.tags, id: \.self) { Chip(text: "#" + $0) }
                if willBePrivate { Chip(text: "加密保存", symbol: "lock", color: Palette.sage) }
            }
        } else if willBePrivate {
            Chip(text: "加密保存，不给 Agent 看", symbol: "lock", color: Palette.sage)
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            GlassPills(options: CaptureTarget.allCases, selection: target, label: { $0.horizon?.label ?? "收件箱" }) { target = $0 }
            GlassEffectContainer(spacing: 10) {
                HStack(spacing: 10) {
                    Toggle(isOn: $isPrivate) {
                        Label("私密", systemImage: isPrivate ? "lock.fill" : "lock.open")
                            .font(.subheadline)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 48)
                    }
                    .toggleStyle(.button)
                    .buttonStyle(.plain)
                    .foregroundStyle(isPrivate ? Palette.sage : Palette.muted)
                    .glassEffect(isPrivate ? .regular.tint(Palette.sage.opacity(0.2)).interactive() : .regular.interactive(), in: Capsule())
                    AttachmentMenu(isPickingPhotos: $isPickingPhotos, isPickingFiles: $isPickingFiles, record: record) {
                        Image(systemName: "paperclip")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Palette.ink)
                            .frame(width: 48, height: 48)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: Circle())
                    .disabled(recorder.isRecording || speech.isRecording || attachments.count >= AttachmentDraft.maxCount)
                    Spacer(minLength: 0)
                    Button { Task { await dictate() } } label: { micLabel }
                        .disabled(recorder.isRecording)
                        .buttonStyle(.plain)
                        .glassEffect(speech.isRecording ? .regular.tint(Palette.signal).interactive() : .regular.interactive(), in: Capsule())
                        .accessibilityLabel(speech.isRecording ? "停止听写" : "开始听写")
                }
            }
        }
    }

    private var micLabel: some View {
        HStack(spacing: 8) {
            Image(systemName: speech.isRecording ? "waveform" : "mic.fill", variableValue: Double(speech.level))
            Text(speech.isRecording ? "正在听，点一下结束" : "说")
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(speech.isRecording ? .white : Palette.ink)
        .padding(.horizontal, 18)
        .frame(minHeight: 48)
        .contentShape(Capsule())
    }

    // MARK: 动作

    private func begin() async {
        if let target = seed.target { self.target = target }
        if isBlank {
            let draft = draftFile?.load()
            if draft != nil || draftAttachments?.isEmpty == false {
                isLocked = true
                // 只剩附件、说不清私不私密的，按私密处理。
                guard !(draft?.isPrivate ?? true) || gate.isOpen else { return }
                reopen()
                guard !isLocked else { return }
            }
        }
        if seed.dictate { await dictate() } else { isTyping = true }
    }

    /// 从磁盘接回草稿。内存里还有的是没写进去的，合在一起。读不出附件就先锁着，不拿残缺的盖掉原来的。
    private func reopen() {
        let stored: [AttachmentDraft]
        do { stored = try draftAttachments?.load() ?? [] } catch {
            isDraftDamaged = true
            problem = "草稿里的附件读不出来，再试一次"
            return
        }
        let draft = draftFile?.load()
        if isEmpty, let draft { text = draft.text }
        if draft?.isPrivate ?? !stored.isEmpty { isPrivate = true }
        let known = Set(stored.map(\.id))
        attachments = stored + attachments.filter { !known.contains($0.id) }
        problem = nil
        isDraftDamaged = false
        isLocked = false
        keepDraft()
    }

    private func unlockDraft(droppingFiles: Bool = false) async {
        guard await gate.unlock() else { return }
        if droppingFiles { draftAttachments?.clear() }
        reopen()
        if !isLocked { isTyping = true }
    }

    /// 退到后台。私密草稿写好盘就从内存里清掉，写不进去才留着。
    private func putAway() {
        let isKept = keepDraft()
        guard !isLocked, isEffectivelyPrivate, !isBlank else { return }
        isLocked = true
        guard isKept else { return }
        text = ""
        before = ""
        attachments = []
    }

    /// 选图和录音可能在上锁之后才交回来，这时直接并进磁盘上的草稿。
    private func add(_ drafts: [AttachmentDraft]) {
        guard !drafts.isEmpty else { return }
        if isLocked, let draftAttachments, let stored = try? draftAttachments.load(),
           (try? draftAttachments.save(Array((stored + drafts).prefix(AttachmentDraft.maxCount)))) != nil { return }
        attachments += drafts.prefix(max(0, AttachmentDraft.maxCount - attachments.count))
    }

    /// 不看内容也能腾出面板。草稿按私密存好，写不进去就原样留着。
    private func stashDraft() {
        let content = isEmpty ? draftFile?.load()?.text ?? "" : text
        do {
            let stored = try draftAttachments?.load() ?? [], known = Set(stored.map(\.id))
            let files = Array((stored + attachments.filter { !known.contains($0.id) }).prefix(AttachmentDraft.maxCount))
            if !content.isEmpty || !files.isEmpty {
                try model.capture(QueuedCapture(rawText: content.isEmpty ? AttachmentTray.caption(files) : content, sourceChannel: "ios",
                                                isPrivate: true, hasAttachments: !files.isEmpty), attachments: files)
            }
        } catch {
            problem = "草稿没能存进收件箱，还在原处"
            return Haptics.warning()
        }
        clearDraft()
        isDraftDamaged = false
        text = ""
        attachments = []
        before = ""
        isPrivate = false
        usedVoice = false
        problem = nil
        isLocked = false
        isTyping = true
    }

    private func dictate() async {
        if speech.isRecording {
            Haptics.tap()
            return await speech.stop()
        }
        isTyping = false
        before = text
        Haptics.tap()
        // 词表会交给语音识别，只放公开条目的标签。
        await speech.start(vocabulary: ["Folio", "MCP", "Agent", "Codex", "Claude"] + Privacy.tags(in: model.items, includesPrivate: false, lists: model.lists))
    }

    private func close() async {
        await speech.stop()
        recorder.stop()
        if attachments.isEmpty || isLocked { dismiss() } else { isAbandoning = true }
    }

    /// 听写和录音都要用话筒，同时只开一个。
    private func record() {
        Task {
            await speech.stop()
            isTyping = false
            problem = nil
            Haptics.tap()
            await recorder.start { add([$0]) }
        }
    }

    private func save() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        if speech.isRecording {
            await speech.stop()
            applySpeech()
        }
        recorder.stop()
        guard !isBlank, !isLocked else { return }
        let hints = self.hints
        let content = isEmpty ? AttachmentTray.caption(attachments) : text
        let onlyFiles: CaptureKind = attachments.contains { $0.kind == .image } ? .image : attachments.contains { $0.kind == .audio } ? .voice : .file
        let isLink = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)).map { $0.scheme == "https" || $0.scheme == "http" } ?? false
        let kind: CaptureKind = isEmpty ? onlyFiles : usedVoice ? .voice : isLink ? .link : .text
        let capture = QueuedCapture(rawText: content, kind: kind,
                                    sourceChannel: usedVoice ? "ios_voice" : "ios", isPrivate: isPrivate,
                                    target: target.horizon ?? hints.horizon, hints: isEmpty ? nil : hints, hasAttachments: !attachments.isEmpty)
        do {
            try model.capture(capture, attachments: attachments)
        } catch {
            problem = "手机存储写不进去，内容还在这里，先别关"
            return Haptics.warning()
        }
        text = ""
        attachments = []
        clearDraft()
        Haptics.success()
        dismiss()
    }

    /// 听到的内容接在开始听写前的文字后面。
    private func applySpeech() {
        // 锁上以后文字已经收进磁盘，晚到的结果不能再写回来。
        guard !speech.text.isEmpty, !isLocked else { return }
        usedVoice = true
        let needsBreak = !before.isEmpty && before.last?.isWhitespace != true
        text = before + (needsBreak ? "\n" : "") + speech.text
    }

    /// 文字和附件都写进磁盘。写不进去时返回假，内容还在界面上。
    @discardableResult
    private func keepDraft() -> Bool {
        // 锁着时内容还没读出来，这时写会把草稿冲掉。
        guard !isLocked, let draftAttachments else { return false }
        do { try draftAttachments.save(attachments) } catch {
            problem = "附件没能写进手机存储，先别关"
            return false
        }
        return keepText()
    }

    @discardableResult
    private func keepText() -> Bool {
        guard !isLocked, let draftFile else { return false }
        if isBlank {
            draftFile.clear()
            return true
        }
        return (try? draftFile.save(CaptureDraft(text: text, isMarkedPrivate: isPrivate))) != nil
    }

    private func clearDraft() {
        draftFile?.clear()
        draftAttachments?.clear()
    }
}

/// 已经选好、等着和文字一起存的附件。
struct AttachmentTray: View {
    @Binding var drafts: [AttachmentDraft]

    /// 只有附件没写字时，原文用这句说明。
    static func caption(_ drafts: [AttachmentDraft]) -> String {
        guard let first = drafts.first else { return "" }
        if drafts.count == 1 { return "附件：" + first.filename }
        return "\(drafts.count) 个附件：" + drafts.map(\.filename).joined(separator: "、")
    }

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 10) {
                ForEach(drafts) { draft in
                    HStack(spacing: 6) {
                        if draft.kind == .image {
                            DraftThumbnail(data: draft.data)
                        } else {
                            Image(systemName: AttachmentText.symbol(draft.kind)).foregroundStyle(Palette.muted)
                            Text(draft.durationMs.map { AttachmentText.clock(Double($0) / 1000) } ?? draft.filename)
                                .font(.footnote).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle).frame(maxWidth: 140)
                        }
                        Button { drafts.removeAll { $0.id == draft.id } } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted).frame(width: 36, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("去掉 \(draft.filename)")
                    }
                }
            }
        }
        .scrollIndicators(.hidden)
        .frame(height: 56)
    }
}

private struct DraftThumbnail: View {
    let data: Data
    @State private var image: UIImage?

    var body: some View {
        RoundedRectangle(cornerRadius: 8).fill(Palette.well)
            .overlay { if let image { Image(uiImage: image).resizable().scaledToFill() } }
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .frame(width: 52, height: 52)
            .task {
                let data = self.data
                image = await Task.detached { ImageShrinker.jpeg(from: data, longestSide: 160).flatMap { UIImage(data: $0) } }.value
            }
    }
}
