import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// 选照片和选文件的系统面板，记录面板和详情页共用。图片先压缩再交出来。
private struct AttachmentSources: ViewModifier {
    /// 选照片和选文件的系统面板，记录面板和详情页共用。图片先压缩再交出来。
    @Binding var isPickingPhotos: Bool
    @Binding var isPickingFiles: Bool
    let limit: Int
    /// 工作区切换时递增，取消还在路上的异步导入。
    let epoch: Int
    /// 第二个参数是没能收下的原因，没有就是空。
    let add: ([AttachmentDraft], String?) -> Void
    @State private var photos: [PhotosPickerItem] = []
    @State private var tasks: [UUID: Task<Void, Never>] = [:]

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: $isPickingPhotos, selection: $photos, maxSelectionCount: max(1, limit),
                          matching: .images, preferredItemEncoding: .current)
            .fileImporter(isPresented: $isPickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                guard case .success(let files) = result, !files.isEmpty else { return }
                start { await importFiles(files) }
            }
            .onChange(of: photos) { _, picked in
                guard !picked.isEmpty else { return }
                photos = []
                start { await importPhotos(picked) }
            }
            .onChange(of: epoch) { cancelAll() }
            .onDisappear { cancelAll() }
    }

    private func start(_ work: @escaping @MainActor () async -> Void) {
        let id = UUID()
        tasks[id] = Task {
            await work()
            tasks.removeValue(forKey: id)
        }
    }

    private func cancelAll() {
        for task in tasks.values { task.cancel() }
        tasks.removeAll()
    }

    private func importPhotos(_ picked: [PhotosPickerItem]) async {
        var drafts: [AttachmentDraft] = []
        for (index, item) in picked.enumerated() {
            guard !Task.isCancelled else { return }
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            guard !Task.isCancelled else { return }
            let name = picked.count == 1 ? "图片" : "图片 \(index + 1)"
            if let draft = await Task.detached(priority: .userInitiated, operation: { AttachmentDraft.image(data, name: name) }).value {
                drafts.append(draft)
            }
        }
        guard !Task.isCancelled else { return }
        add(drafts, drafts.count == picked.count ? nil : "有 \(picked.count - drafts.count) 张照片读不出来")
    }

    private func importFiles(_ files: [URL]) async {
        var drafts: [AttachmentDraft] = [], problem = files.count > limit ? "最多再加 \(limit) 个，后面的没有加上" : nil
        for file in files.prefix(limit) {
            guard !Task.isCancelled else { return }
            switch await Task.detached(priority: .userInitiated, operation: { Self.read(file) }).value {
            case .success(let draft): drafts.append(draft)
            case .failure(.tooLarge): problem = "「\(file.lastPathComponent)」超过 15 MB，放不进来"
            case .failure(.unreadable): problem = "「\(file.lastPathComponent)」读不出来"
            }
        }
        guard !Task.isCancelled else { return }
        add(drafts, problem)
    }

    private enum ReadFailure: Error { case tooLarge, unreadable }

    private nonisolated static func read(_ file: URL) -> Result<AttachmentDraft, ReadFailure> {
        let isScoped = file.startAccessingSecurityScopedResource()
        defer { if isScoped { file.stopAccessingSecurityScopedResource() } }
        let type = UTType(filenameExtension: file.pathExtension)
        let isImage = type?.conforms(to: .image) == true && type?.conforms(to: .svg) != true
        // 图片压缩后会变小，先不按原始大小拦。
        if !isImage, let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > AttachmentDraft.maxBytes {
            return .failure(.tooLarge)
        }
        guard let data = try? Data(contentsOf: file, options: .mappedIfSafe), !data.isEmpty else { return .failure(.unreadable) }
        if isImage, let draft = AttachmentDraft.image(data, name: file.lastPathComponent) { return .success(draft) }
        let draft = AttachmentDraft(filename: file.lastPathComponent, mimeType: type?.preferredMIMEType ?? "application/octet-stream",
                                    data: Data(data))
        return draft.isWithinLimit ? .success(draft) : .failure(.tooLarge)
    }
}

extension View {
    func attachmentSources(photos: Binding<Bool>, files: Binding<Bool>, limit: Int = AttachmentDraft.maxCount, epoch: Int = 0,
                           add: @escaping ([AttachmentDraft], String?) -> Void) -> some View {
        modifier(AttachmentSources(isPickingPhotos: photos, isPickingFiles: files, limit: limit, epoch: epoch, add: add))
    }
}

/// 「加附件」菜单。
struct AttachmentMenu<Label: View>: View {
    @Binding var isPickingPhotos: Bool
    @Binding var isPickingFiles: Bool
    let record: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Menu {
            Button { isPickingPhotos = true } label: { SwiftUI.Label("照片或截图", systemImage: "photo") }
            Button { isPickingFiles = true } label: { SwiftUI.Label("文件", systemImage: "doc") }
            Button(action: record) { SwiftUI.Label("录音", systemImage: "waveform") }
        } label: { label }
            .accessibilityLabel("加附件")
    }
}

/// 正在录音时的一条，点一下结束。
struct RecordingBar: View {
    let recorder: VoiceRecorder

    var body: some View {
        HStack(spacing: 12) {
            Button { recorder.stop() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "stop.fill")
                    Text(AttachmentText.clock(recorder.elapsed)).monospacedDigit()
                    Text("录音中，点一下结束")
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.white)
                .padding(.horizontal, 18)
                .frame(minHeight: 44)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.tint(Palette.signal).interactive(), in: Capsule())
            .accessibilityLabel("结束录音")
            Image(systemName: "waveform", variableValue: Double(recorder.level)).foregroundStyle(Palette.signalText).accessibilityHidden(true)
            Spacer(minLength: 0)
            Button("不要了") { recorder.cancel() }.font(.subheadline).foregroundStyle(Palette.muted).buttonStyle(.plain).frame(minHeight: 44)
        }
    }
}

enum AttachmentText {
    static func clock(_ seconds: TimeInterval) -> String {
        let total = Int(max(0, seconds).rounded(.down))
        return String(format: "%d:%02d", total / 60, total % 60)
    }

    static func size(_ bytes: Int) -> String { Int64(bytes).formatted(.byteCount(style: .file)) }

    static func symbol(_ kind: AttachmentKind) -> String {
        switch kind {
        case .image: "photo"
        case .audio: "waveform"
        case .file: "doc"
        }
    }
}
