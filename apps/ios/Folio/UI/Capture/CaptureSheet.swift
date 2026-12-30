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
    @State private var isImporting = false
    @State private var isAbandoning = false
    /// 草稿的附件读不回来，只能丢掉附件接着写。
    @State private var isDraftDamaged = false
    /// 最近一次把草稿写进磁盘是否失败。解锁后如果磁盘仍然不可写，也绝不静默丢掉文字或附件。
    @State private var hasUnpersistedDraft = false
    /// 停笔后才写盘，等着写的那一次。
    @State private var writing: Task<Void, Never>?
    @State private var dirtySince: Date?
    /// 打开面板时的工作区与代次，跨过听写或选图后绝不写进别的工作区。
    @State private var openedAnchor: WorkspaceAnchor?
    @State private var saveTask: Task<Void, Never>?
    @State private var unsavedToken = UUID()
    @FocusState private var isTyping: Bool

    private struct WorkspaceAnchor: Equatable {
        let workspace: String?
        let epoch: Int
    }

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var isBlank: Bool { isEmpty && attachments.isEmpty }
    /// 上锁后磁盘写盘失败、只留在内存里的草稿，关掉会直接丢失。
    private var hasMemoryOnlyDraft: Bool { isLocked && (hasUnpersistedDraft || !attachments.isEmpty || !isEmpty) }
    private var needsCloseConfirm: Bool {
        Self.shouldConfirmClose(hasAttachments: !attachments.isEmpty, isLocked: isLocked, hasUnpersistedDraft: hasUnpersistedDraft || hasMemoryOnlyDraft)
    }
    private var hasProtectedDraft: Bool {
        !attachments.isEmpty || recorder.isRecording || hasUnpersistedDraft || hasMemoryOnlyDraft
            || isImporting || isSaving || speech.phase != .idle
    }
    private var hints: CaptureHints { CaptureHints(text) }
    private var isEffectivelyPrivate: Bool { isPrivate || hints.isPrivate }
    private var draftFile: SnapshotFile<CaptureDraft>? {
        (openedAnchor?.workspace ?? model.credential?.workspace).map { CaptureDraft.file(workspace: $0) }
    }
    private var draftAttachments: DraftAttachments? {
        (openedAnchor?.workspace ?? model.credential?.workspace).map { DraftAttachments(workspace: $0) }
    }

    nonisolated static func shouldConfirmClose(hasAttachments: Bool, isLocked: Bool, hasUnpersistedDraft: Bool) -> Bool {
        hasUnpersistedDraft || (!isLocked && hasAttachments)
    }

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
                    Button("收起", systemImage: "xmark") { Task { await close() } }.disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        ProgressView().accessibilityLabel("正在存下")
                    } else {
                        Button("存下", systemImage: "checkmark") { startSave() }.disabled(!canSave)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        // 带着附件或草稿尚未成功落盘时先问一句，不让一划就关。
        .interactiveDismissDisabled(hasProtectedDraft)
        .onChange(of: hasProtectedDraft, initial: true) { _, dirty in
            model.setSheetUnsaved(unsavedToken, dirty: dirty)
        }
        .onDisappear { model.setSheetUnsaved(unsavedToken, dirty: false) }
        .onChange(of: model.sheetClosePrompt) { _, _ in Task { await close() } }
        .onAppear { pinWorkspace() }
        .attachmentSources(photos: $isPickingPhotos, files: $isPickingFiles, importing: $isImporting, limit: AttachmentDraft.maxCount - attachments.count, epoch: model.epoch) { drafts, refusal in
            guard isSameWorkspace else { return }
            problem = refusal
            add(drafts)
        }
        .confirmationDialog(hasUnpersistedDraft || hasMemoryOnlyDraft ? "未落盘的草稿还没存" : isImporting ? "附件还在处理" : "附件还没存",
                            isPresented: $isAbandoning, titleVisibility: .visible) {
            if hasMemoryOnlyDraft {
                Button("存进收件箱") { Task { if await stashDraft() { dismiss() } } }
                Button("验证后接着写") { Task { await unlockDraft() } }
                Button("放弃未存内容", role: .destructive) {
                    abandonMemoryDraft()
                    dismiss()
                }
                Button("先不关", role: .cancel) {}
            } else if hasUnpersistedDraft {
                Button("存下") { startSave() }
                Button("重试留作草稿") { if keepDraft() { dismiss() } }
                Button("放弃未存内容", role: .destructive) {
                    abandonMemoryDraft()
                    dismiss()
                }
                Button("继续编辑", role: .cancel) {}
            } else if isImporting {
                Button("不等了，直接关", role: .destructive) { if keepDraft() { dismiss() } }
                Button("等它处理完", role: .cancel) {}
            } else {
                Button("存下") { startSave() }
                Button("留作草稿") { if keepDraft() { dismiss() } }
                Button("不要附件", role: .destructive) {
                    attachments = []
                    if keepDraft() { dismiss() }
                }
                Button("继续编辑", role: .cancel) {}
            }
        } message: {
            Text(hasUnpersistedDraft || hasMemoryOnlyDraft ? "手机存储刚才写不进去，这份内容只在内存里，直接关掉会丢失。"
                 : isImporting ? "现在关掉，还没处理完的照片和文件不会加进来，已经写下的留作草稿。" : "留作草稿时，文字和附件都在这台手机里，下次打开接着写。")
        }
        .task { await begin() }
        .onChange(of: model.epoch) {
            saveTask?.cancel()
            saveTask = nil
            recorder.cancel()
        }
        .onChange(of: seed) { _, next in
            if let target = next.target { self.target = target }
            if next.dictate, !isLocked, speech.phase == .idle { Task { await dictate() } }
        }
        .onChange(of: speech.text) { applySpeech() }
        .onChange(of: text) { keepTextSoon() }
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
            if writing != nil { keepText() }
            saveTask?.cancel()
            saveTask = nil
            recorder.cancel()
            Task { await speech.stop() }
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 12) {
            if speech.isRecording { transcript } else {
                TextField("想到什么就写什么", text: $text, axis: .vertical)
                    .font(.system(.title3, design: .serif))
                    .foregroundStyle(Palette.ink)
                    .lineLimit(3...12)
                    .focused($isTyping)
                    // 存成后会清空，途中再写的字留不住。
                    .disabled(isSaving)
                    .frame(maxHeight: .infinity, alignment: .top)
            }
            hintLine
            if !attachments.isEmpty { AttachmentTray(drafts: $attachments).disabled(isSaving) }
            if isImporting { ImportingRow() }
            if recorder.isRecording { RecordingBar(recorder: recorder) }
            if let notice = problem ?? speech.problem ?? recorder.problem {
                Text(notice).font(.footnote).foregroundStyle(Palette.signalText)
            }
            controls.disabled(isSaving)
        }
    }

    /// 听写时的实时正文。停下之前不能改，但要看得清、能往回翻。
    private var transcript: some View {
        ScrollView {
            Text(isEmpty ? "正在听…" : text)
                .font(.system(.title3, design: .serif))
                .foregroundStyle(isEmpty ? Palette.muted : Palette.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .frame(maxHeight: .infinity, alignment: .top)
        .accessibilityLabel("听写内容")
        .accessibilityValue(text)
    }

    private var lockedDraft: some View {
        VStack(alignment: .leading, spacing: 4) {
            QuietNote(title: "有一条没写完的私密草稿",
                      detail: problem ?? (hasMemoryOnlyDraft ? "刚才没写进手机存储，内容还留在内存里，先别直接关闭" : gate.problem),
                      actionLabel: "验证后接着写") {
                Task { await unlockDraft() }
            }
            GlassEffectContainer(spacing: 8) {
                VStack(alignment: .leading, spacing: 8) {
                    Button("把它存进收件箱，另写一条") { Task { await stashDraft() } }.buttonStyle(.glass)
                    if isDraftDamaged {
                        Button("丢掉附件，只接着写文字", role: .destructive) { Task { await unlockDraft(droppingFiles: true) } }.buttonStyle(.glass)
                    }
                }
            }
            .disabled(isSaving)
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private var hintLine: some View {
        let hints = self.hints
        let willBePrivate = isEffectivelyPrivate
        if target == .inbox || hints.remindAt != nil,
           hints.destination != nil || !hints.tags.isEmpty || hints.effortMin != nil || willBePrivate {
            FlowLayout(spacing: 10) {
                if let horizon = target.horizon ?? hints.destination { Chip(text: "排进" + horizon.label, symbol: horizon.symbol, color: Palette.ink2) }
                if let date = WireDate.parse(hints.remindAt) {
                    Chip(text: ReminderAssurance.moment(date) + " 提醒", symbol: "bell", color: Palette.ink2)
                }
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
            ScrollView(.horizontal) {
                GlassPills(options: CaptureTarget.allCases, selection: target, label: { $0.horizon?.label ?? "收件箱" }) { target = $0 }
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            GlassEffectContainer(spacing: 10) {
                // 窄屏或大字号一行放不下时换行。
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        privacyButton
                        attachmentButton
                        Spacer(minLength: 0)
                        micButton
                    }
                    FlowLayout(spacing: 10) {
                        privacyButton
                        attachmentButton
                        micButton
                    }
                }
            }
        }
    }

    private var privacyButton: some View {
        Button {
            isPrivate.toggle()
            Haptics.tap()
        } label: {
            Label("私密", systemImage: isPrivate ? "lock.fill" : "lock.open")
                .font(.subheadline)
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(isPrivate ? Palette.sage : Palette.muted)
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(isPrivate ? .regular.tint(Palette.sage.opacity(0.2)).interactive() : .regular.interactive(), in: Capsule())
        .accessibilityAddTraits(isPrivate ? .isSelected : [])
    }

    private var attachmentButton: some View {
        AttachmentMenu(isPickingPhotos: $isPickingPhotos, isPickingFiles: $isPickingFiles, record: record) {
            Image(systemName: "paperclip")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Palette.ink)
                .frame(width: 48, height: 48)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Circle())
        .disabled(recorder.isRecording || speech.phase != .idle || isImporting || attachments.count >= AttachmentDraft.maxCount)
    }

    private var micButton: some View {
        Button { Task { await dictate() } } label: { micLabel }
            .buttonStyle(.plain)
            .glassEffect(speech.phase == .listening ? .regular.tint(Palette.signal).interactive() : .regular.interactive(), in: Capsule())
            .disabled(recorder.isRecording || speech.phase == .starting || speech.phase == .finishing)
            .accessibilityLabel(speech.phase == .idle ? "开始听写" : speech.phase == .listening ? "停止听写" : micText)
    }

    private var micText: String {
        switch speech.phase {
        case .idle: "说"
        case .starting: "正在准备…"
        case .listening: "正在听，点一下结束"
        case .finishing: "收尾中…"
        }
    }

    private var micLabel: some View {
        HStack(spacing: 8) {
            switch speech.phase {
            case .idle: Image(systemName: "mic.fill")
            case .listening: Image(systemName: "waveform", variableValue: Double(speech.level))
            case .starting, .finishing: ProgressView()
            }
            Text(micText)
        }
        .lineLimit(1)
        .fixedSize()
        .font(.subheadline.weight(.medium))
        .foregroundStyle(speech.phase == .listening ? .white : Palette.ink)
        .padding(.horizontal, 18)
        .frame(minHeight: 48)
        .contentShape(Capsule())
    }

    // MARK: 动作

    /// 听写和录音时可以直接存，会先收尾再存。
    private var canSave: Bool {
        !isSaving && !isLocked && !isImporting && (!isBlank || recorder.isRecording || speech.phase == .listening)
    }

    private var isSameWorkspace: Bool {
        guard let openedAnchor else { return true }
        return openedAnchor.epoch == model.epoch && openedAnchor.workspace == model.credential?.workspace
    }

    private func pinWorkspace() {
        if openedAnchor == nil { openedAnchor = WorkspaceAnchor(workspace: model.credential?.workspace, epoch: model.epoch) }
    }

    private func abandonMemoryDraft() {
        text = ""
        before = ""
        attachments = []
        hasUnpersistedDraft = false
    }

    private func startSave() {
        guard !isSaving, !isImporting else { return }
        saveTask?.cancel()
        saveTask = Task {
            await save()
            saveTask = nil
        }
    }

    private func begin() async {
        pinWorkspace()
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
        pinWorkspace()
        guard await gate.unlock(), isSameWorkspace else { return }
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
        guard !drafts.isEmpty, isSameWorkspace else { return }
        if isLocked, let draftAttachments, let stored = try? draftAttachments.load(),
           (try? draftAttachments.save(Array((stored + drafts).prefix(AttachmentDraft.maxCount)))) != nil { return }
        attachments += drafts.prefix(max(0, AttachmentDraft.maxCount - attachments.count))
        if isLocked { hasUnpersistedDraft = true }
    }

    /// 不看内容也能腾出面板。草稿按私密存好，写不进去就原样留着。
    @discardableResult
    private func stashDraft() async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        pinWorkspace()
        guard let anchor = openedAnchor, isSameWorkspace else {
            problem = "工作区已经切换，这份草稿没有转存"
            return false
        }
        let content = isEmpty ? draftFile?.load()?.text ?? "" : text
        do {
            let stored = try draftAttachments?.load() ?? [], known = Set(stored.map(\.id))
            let files = Array((stored + attachments.filter { !known.contains($0.id) }).prefix(AttachmentDraft.maxCount))
            if !content.isEmpty || !files.isEmpty {
                try await model.capture(QueuedCapture(rawText: content.isEmpty ? AttachmentTray.caption(files, isPrivate: true) : content, sourceChannel: "ios",
                                                isPrivate: true, hasAttachments: !files.isEmpty), attachments: files,
                                  expectedWorkspace: anchor.workspace, expectedEpoch: anchor.epoch)
            }
        } catch is HeadlessActions.WorkspaceChanged {
            problem = "工作区已经切换，这份草稿没有转存"
            Haptics.warning()
            return false
        } catch {
            problem = "草稿没能存进收件箱，还在原处"
            Haptics.warning()
            return false
        }
        clearDraft()
        isDraftDamaged = false
        hasUnpersistedDraft = false
        text = ""
        attachments = []
        before = ""
        isPrivate = false
        usedVoice = false
        problem = nil
        isLocked = false
        isTyping = true
        return true
    }

    private func dictate() async {
        if speech.isRecording {
            Haptics.tap()
            return await speech.stop()
        }
        guard speech.phase == .idle else { return }
        isTyping = false
        before = text
        Haptics.tap()
        // 词表会交给语音识别，只放公开条目的标签。
        await speech.start(vocabulary: ["Folio", "MCP", "Agent", "Codex", "Claude"] + Privacy.tags(in: model.items, includesPrivate: false, lists: model.lists))
    }

    private func close() async {
        await speech.stop()
        recorder.stop()
        // 停笔还没到时间的先写下去，别把正常草稿当成没落盘。
        if writing != nil { keepText() }
        if needsCloseConfirm || isImporting {
            isAbandoning = true
        } else {
            dismiss()
        }
    }

    /// 听写和录音都要用话筒，同时只开一个。
    private func record() {
        pinWorkspace()
        guard let anchor = openedAnchor else { return }
        Task {
            await speech.stop()
            isTyping = false
            problem = nil
            await recorder.start { draft in
                guard anchor.epoch == model.epoch, anchor.workspace == model.credential?.workspace else { return }
                add([draft])
            }
        }
    }

    private func save() async {
        guard !isSaving else { return }
        pinWorkspace()
        guard let anchor = openedAnchor, isSameWorkspace else { return }
        isSaving = true
        defer { isSaving = false }
        if speech.phase != .idle {
            await speech.stop()
            guard !Task.isCancelled, anchor.epoch == model.epoch, anchor.workspace == model.credential?.workspace else { return }
            applySpeech()
        }
        recorder.stop()
        guard !Task.isCancelled, anchor.epoch == model.epoch, anchor.workspace == model.credential?.workspace else { return }
        guard !isLocked else { return }
        guard !isBlank else {
            problem = speech.problem ?? recorder.problem ?? "还没有内容，没有存"
            return Haptics.warning()
        }
        isTyping = false
        // 存的过程中退到后台也不丢，草稿先写好，存成了再删。
        if writing != nil { keepText() }
        let hints = self.hints
        let content = isEmpty ? AttachmentTray.caption(attachments, isPrivate: isEffectivelyPrivate) : text
        let onlyFiles: CaptureKind = attachments.contains { $0.kind == .image } ? .image : attachments.contains { $0.kind == .audio } ? .voice : .file
        let isLink = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)).map { $0.scheme == "https" || $0.scheme == "http" } ?? false
        let kind: CaptureKind = isEmpty ? onlyFiles : usedVoice ? .voice : isLink ? .link : .text
        let capture = QueuedCapture(rawText: content, kind: kind,
                                    sourceChannel: usedVoice ? "ios_voice" : "ios", isPrivate: isPrivate,
                                    target: target.horizon ?? hints.destination, hints: isEmpty ? nil : hints, hasAttachments: !attachments.isEmpty)
        do {
            try await model.capture(capture, attachments: attachments, expectedWorkspace: anchor.workspace, expectedEpoch: anchor.epoch)
        } catch is HeadlessActions.WorkspaceChanged {
            problem = "工作区已经切换，内容没有存进新工作区"
            return Haptics.warning()
        } catch {
            problem = "手机存储写不进去，内容还在这里，先别关"
            return Haptics.warning()
        }
        text = ""
        attachments = []
        hasUnpersistedDraft = false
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
            hasUnpersistedDraft = !isBlank
            return false
        }
        return keepText()
    }

    /// 停笔约 0.4 秒后写盘。一直不停地写或听写时，最多隔两秒写一次。写成之前按没落盘算。
    private func keepTextSoon() {
        guard !isLocked, draftFile != nil else { return }
        let since = dirtySince ?? Date()
        guard !isBlank, Date().timeIntervalSince(since) < 2 else {
            keepText()
            return
        }
        dirtySince = since
        hasUnpersistedDraft = true
        writing?.cancel()
        writing = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            keepText()
        }
    }

    @discardableResult
    private func keepText() -> Bool {
        writing?.cancel()
        writing = nil
        dirtySince = nil
        guard !isLocked, let draftFile else { return false }
        if isBlank {
            draftFile.clear()
            hasUnpersistedDraft = false
            return true
        }
        let saved = (try? draftFile.save(CaptureDraft(text: text, isMarkedPrivate: isPrivate))) != nil
        hasUnpersistedDraft = !saved
        if !saved { problem = "草稿没能写进手机存储，先别关" }
        return saved
    }

    private func clearDraft() {
        writing?.cancel()
        writing = nil
        dirtySince = nil
        draftFile?.clear()
        draftAttachments?.clear()
        hasUnpersistedDraft = false
    }
}

/// 已经选好、等着和文字一起存的附件。
struct AttachmentTray: View {
    @Binding var drafts: [AttachmentDraft]

    /// 只有附件没写字时，原文用这句说明。私密记录绝不把附件文件名写入正文。
    nonisolated static func caption(_ drafts: [AttachmentDraft], isPrivate: Bool = false) -> String {
        guard let first = drafts.first else { return "" }
        if isPrivate {
            if drafts.count == 1 {
                switch first.kind {
                case .image: return "私密图片"
                case .audio: return "私密录音"
                case .file: return "私密附件"
                }
            }
            return drafts.allSatisfy { $0.kind == .image } ? "\(drafts.count) 张私密图片" : "\(drafts.count) 个私密附件"
        }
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
                        } else if draft.kind == .audio {
                            DraftClip(draft: draft)
                        } else {
                            Image(systemName: AttachmentText.symbol(draft.kind)).foregroundStyle(Palette.muted)
                            Text(draft.filename)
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

/// 刚录好的一段，存之前可以先听一遍。
private struct DraftClip: View {
    let draft: AttachmentDraft
    @Environment(\.scenePhase) private var phase
    @State private var player = ClipPlayer()
    @State private var hasFailed = false

    private var time: String {
        AttachmentText.clock(player.isPlaying ? player.position : player.isLoaded ? player.duration : Double(draft.durationMs ?? 0) / 1000)
    }

    var body: some View {
        Button {
            do {
                if !player.isLoaded { try player.load(draft.data) }
                try player.toggle()
            } catch { hasFailed = true }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: hasFailed ? "exclamationmark.triangle" : player.isPlaying ? "pause.fill" : "play.fill")
                    .contentTransition(.symbolEffect(.replace))
                Text(time).font(.footnote.monospacedDigit()).lineLimit(1).fixedSize()
            }
            .foregroundStyle(Palette.ink)
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(player.isPlaying ? "暂停试听" : "试听 \(draft.filename)")
        .onChange(of: phase) { _, next in if next != .active { player.pause() } }
        .onDisappear { player.unload() }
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
                image = await Task.detached {
                    ImageShrinker.source(data).flatMap { ImageShrinker.thumbnail(from: $0, longestSide: 160) }.map { UIImage(cgImage: $0) }
                }.value
            }
    }
}
