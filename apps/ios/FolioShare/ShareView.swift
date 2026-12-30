import SwiftUI
import UIKit

struct ShareView: View {
    private enum Stage: Equatable { case loading, editing, saving, saved(String), undelivered(String), failed(String), refused(String) }

    let load: () async -> SharedContent
    let finish: () -> Void
    let cancel: () -> Void

    @State private var stage = Stage.loading
    @State private var content = SharedContent()
    @State private var text = ""
    @State private var isPrivate = false
    /// 面板打开时连着的工作区，空表示还没配对。点「存下」时要还是它，不会存到别处去。
    @State private var initialWorkspace = CredentialMirror.shared.load()?.workspace

    private var isPaired: Bool { initialWorkspace != nil }
    /// 只有还没存、或者没写进磁盘时才能点存，收尾那一秒里再点会存出第二份。
    private var canSave: Bool {
        switch stage {
        case .editing, .failed: (!isEmpty || !content.images.isEmpty) && FolioGroup.isShared
        case .loading, .saving, .saved, .undelivered, .refused: false
        }
    }

    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .loading: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .saved(let message): result(message, "checkmark")
                case .undelivered(let message), .refused(let message): result(message, "exclamationmark.bubble")
                default: editor
                }
            }
            .background { PaperBackground() }
            .navigationTitle("存进 Folio")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark", action: cancel) }
                ToolbarItem(placement: .confirmationAction) {
                    if stage == .saving {
                        ProgressView().accessibilityHidden(true)
                    } else {
                        Button("存下", systemImage: "checkmark") { Task { await save() } }.disabled(!canSave)
                    }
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
        ScrollView {
            fields
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
    }

    private var fields: some View {
        VStack(alignment: .leading, spacing: 14) {
            if stage == .saving {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("正在保存并上传…").foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
            }
            if !content.images.isEmpty { thumbnails }
            if content.imageCount > content.images.count {
                Text("有 \(content.imageCount - content.images.count) 张图片读不出来或太大，不会存进去").foregroundStyle(Palette.signalText)
            }
            TextField(content.images.isEmpty ? "要记的内容" : "配一句话，可以不写", text: $text, axis: .vertical)
                .font(.body)
                .foregroundStyle(Palette.ink)
                .lineLimit(4...14)
                .disabled(stage == .saving)
            Toggle(isOn: $isPrivate) { Label("私密，加密保存", systemImage: isPrivate ? "lock.fill" : "lock.open") }
                .tint(Palette.sage)
                .disabled(stage == .saving)
            if case .failed(let message) = stage { Text(message).foregroundStyle(Palette.signalText) }
            if !FolioGroup.isShared {
                Text("安装包没带共享容器权限，这里存不进 Folio。重新签名时要保留 App Group。").foregroundStyle(Palette.signalText)
            } else if !isPaired {
                Text("还没有配对，会先存在手机里，配对后自动上传。").foregroundStyle(Palette.muted)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
    }

    private var thumbnails: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(Array(content.images.enumerated()), id: \.element.id) { index, image in
                    ShareThumbnail(data: image.data).accessibilityLabel("第 \(index + 1) 张图片")
                }
            }
        }
        .scrollIndicators(.hidden)
        .frame(height: 84)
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
        let haptics = UINotificationFeedbackGenerator()
        haptics.prepare()
        let host = content.url.flatMap { URL(string: $0)?.host() }
        let capture = QueuedCapture(rawText: isEmpty ? content.imageCaption(isPrivate: isPrivate) : text, kind: content.kind, sourceChannel: "ios_share",
                                    sourceContext: content.url == nil ? nil : content.title ?? host, sourceUri: content.url,
                                    isPrivate: isPrivate, hasAttachments: !content.images.isEmpty)
        do {
            let outcome = try await HeadlessActions.share(capture, attachments: content.images, openedIn: initialWorkspace)
            stage = outcome.isComplete ? .saved(outcome.message) : .undelivered(outcome.message)
            haptics.notificationOccurred(outcome.isComplete ? .success : .warning)
        } catch is HeadlessActions.WorkspaceChanged {
            // 不自动关，等本人看到。
            stage = .refused("打开这个面板以后，Folio 换了配对或解除了配对。这份内容没有存下，请关掉后重新分享一次。")
            haptics.notificationOccurred(.warning)
            return
        } catch {
            stage = .failed("手机存储写不进去，内容还没存下")
            haptics.notificationOccurred(.error)
            return
        }
        var pause = Duration.milliseconds(900)
        if case .undelivered = stage { pause = .seconds(3) }
        try? await Task.sleep(for: pause)
        finish()
    }
}

private struct ShareThumbnail: View {
    let data: Data
    @State private var image: UIImage?

    var body: some View {
        RoundedRectangle(cornerRadius: 10).fill(Palette.well)
            .overlay { if let image { Image(uiImage: image).resizable().scaledToFill() } }
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .frame(width: 84, height: 84)
            .task {
                let data = self.data
                image = await Task.detached {
                    ImageShrinker.source(data).flatMap { ImageShrinker.thumbnail(from: $0, longestSide: 252) }.map { UIImage(cgImage: $0) }
                }.value
            }
    }
}
