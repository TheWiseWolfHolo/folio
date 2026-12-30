import SwiftUI

struct ShareView: View {
    private enum Stage: Equatable { case loading, editing, saving, saved(String), undelivered(String), failed(String) }

    let load: () async -> SharedContent
    let finish: () -> Void
    let cancel: () -> Void

    @State private var stage = Stage.loading
    @State private var content = SharedContent()
    @State private var text = ""
    @State private var isPrivate = false

    private var isPaired: Bool { CredentialMirror.shared.load() != nil }
    /// 只有还没存、或者没写进磁盘时才能点存，收尾那一秒里再点会存出第二份。
    private var canSave: Bool {
        switch stage {
        case .editing, .failed: !isEmpty && FolioGroup.isShared
        case .loading, .saving, .saved, .undelivered: false
        }
    }

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .saved(let message): result(message, "checkmark")
                case .undelivered(let message): result(message, "exclamationmark.bubble")
                default: editor
                }
            }
            .background { PaperBackground() }
            .navigationTitle("存进 Folio")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark", action: cancel) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("存下", systemImage: "checkmark") { Task { await save() } }
                        .disabled(!canSave)
                }
            }
        }
        .tint(Palette.signal)
        .task {
            content = await load()
            text = content.body
            stage = .editing
        }
    }

    private var editor: some View {
        VStack(alignment: .leading, spacing: 14) {
            TextField("要记的内容", text: $text, axis: .vertical)
                .font(.body)
                .foregroundStyle(Palette.ink)
                .lineLimit(4...14)
                .disabled(stage == .saving)
            Toggle(isOn: $isPrivate) { Label("私密，加密保存", systemImage: isPrivate ? "lock.fill" : "lock.open") }
                .tint(Palette.sage)
            if case .failed(let message) = stage { Text(message).foregroundStyle(Palette.signalText) }
            if !FolioGroup.isShared {
                Text("安装包没带共享容器权限，这里存不进 Folio。重新签名时要保留 App Group。").foregroundStyle(Palette.signalText)
            } else if !isPaired {
                Text("还没有配对，会先存在手机里，配对后自动上传。").foregroundStyle(Palette.muted)
            }
            Spacer(minLength: 0)
        }
        .font(.subheadline)
        .padding(20)
    }

    private func result(_ message: String, _ symbol: String) -> some View {
        Label(message, systemImage: symbol)
            .font(.headline)
            .foregroundStyle(Palette.ink)
            .padding(.horizontal, 22)
            .padding(.vertical, 14)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 26))
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func save() async {
        guard canSave else { return }
        stage = .saving
        let host = content.url.flatMap { URL(string: $0)?.host() }
        let capture = QueuedCapture(rawText: text, kind: content.kind, sourceChannel: "ios_share",
                                    sourceContext: content.url == nil ? nil : content.title ?? host, sourceUri: content.url, isPrivate: isPrivate)
        do {
            let outcome = try await HeadlessActions.capture(capture)
            let message = outcome.message(target: nil)
            stage = outcome.isComplete ? .saved(message) : .undelivered(message)
        } catch {
            stage = .failed("手机存储写不进去，内容还没存下")
            return
        }
        var pause = Duration.milliseconds(900)
        if case .undelivered = stage { pause = .seconds(3) }
        try? await Task.sleep(for: pause)
        finish()
    }
}
