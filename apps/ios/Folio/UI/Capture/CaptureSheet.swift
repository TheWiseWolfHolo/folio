import SwiftUI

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
    @FocusState private var isTyping: Bool

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hints: CaptureHints { CaptureHints(text) }
    private var isEffectivelyPrivate: Bool { isPrivate || hints.isPrivate }
    private var draftFile: SnapshotFile<CaptureDraft>? { model.credential.map { CaptureDraft.file(workspace: $0.workspace) } }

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
                        .disabled(isEmpty || isSaving || isLocked)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task { await begin() }
        .onChange(of: seed) { _, next in
            if let target = next.target { self.target = target }
            if next.dictate, !isLocked, !speech.isRecording { Task { await dictate() } }
        }
        .onChange(of: speech.text) { applySpeech() }
        .onChange(of: text) { keepDraft() }
        .onChange(of: isPrivate) { keepDraft() }
        .onChange(of: phase) { _, next in
            guard next == .background else { return }
            keepDraft()
            if gate.isEnabled, isEffectivelyPrivate, !isEmpty { isLocked = true }
            Task { await speech.stop() }
        }
        .onDisappear { Task { await speech.stop() } }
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
            if let notice = problem ?? speech.problem {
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
                    Spacer(minLength: 0)
                    Button { Task { await dictate() } } label: { micLabel }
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
        if text.isEmpty, let draft = draftFile?.load() {
            guard !draft.isPrivate || gate.isOpen else {
                isLocked = true
                return
            }
            resume(draft)
        }
        if seed.dictate { await dictate() } else { isTyping = true }
    }

    private func resume(_ draft: CaptureDraft) {
        text = draft.text
        isPrivate = draft.isPrivate
    }

    private func unlockDraft() async {
        guard await gate.unlock() else { return }
        if text.isEmpty, let draft = draftFile?.load() { resume(draft) }
        isLocked = false
        keepDraft()
        isTyping = true
    }

    /// 不看内容也能腾出面板。草稿按私密存好，写不进去就原样留着。
    private func stashDraft() {
        guard let content = text.isEmpty ? draftFile?.load()?.text : text else { return isLocked = false }
        do {
            try model.capture(QueuedCapture(rawText: content, sourceChannel: "ios", isPrivate: true))
        } catch {
            problem = "手机存储写不进去，草稿还在"
            return Haptics.warning()
        }
        draftFile?.clear()
        text = ""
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
        dismiss()
    }

    private func save() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        if speech.isRecording {
            await speech.stop()
            applySpeech()
        }
        guard !isEmpty, !isLocked else { return }
        let hints = self.hints
        let isLink = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)).map { $0.scheme == "https" || $0.scheme == "http" } ?? false
        let capture = QueuedCapture(rawText: text, kind: usedVoice ? .voice : isLink ? .link : .text,
                                    sourceChannel: usedVoice ? "ios_voice" : "ios", isPrivate: isPrivate,
                                    target: target.horizon ?? hints.horizon, hints: hints)
        do {
            try model.capture(capture)
        } catch {
            problem = "手机存储写不进去，内容还在这里，先别关"
            return Haptics.warning()
        }
        text = ""
        draftFile?.clear()
        Haptics.success()
        dismiss()
    }

    /// 听到的内容接在开始听写前的文字后面。
    private func applySpeech() {
        guard !speech.text.isEmpty else { return }
        usedVoice = true
        let needsBreak = !before.isEmpty && before.last?.isWhitespace != true
        text = before + (needsBreak ? "\n" : "") + speech.text
    }

    private func keepDraft() {
        // 锁着时正文还没读出来，这时写会把草稿冲掉。
        guard !isLocked, let draftFile else { return }
        if isEmpty { draftFile.clear() } else { try? draftFile.save(CaptureDraft(text: text, isMarkedPrivate: isPrivate)) }
    }
}
