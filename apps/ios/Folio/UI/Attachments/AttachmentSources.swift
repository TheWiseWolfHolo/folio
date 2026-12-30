import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// 选照片和选文件的系统面板，记录面板和详情页共用。图片先压缩再交出来。
private struct AttachmentSources: ViewModifier {
    /// 选照片和选文件的系统面板，记录面板和详情页共用。图片先压缩再交出来。
    @Binding var isPickingPhotos: Bool
    @Binding var isPickingFiles: Bool
    /// 选好了、还在读取和压缩。
    @Binding var isImporting: Bool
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
        isImporting = true
        tasks[id] = Task {
            await work()
            // 已经被整批取消的，状态由取消那边收尾。
            guard tasks.removeValue(forKey: id) != nil else { return }
            isImporting = !tasks.isEmpty
        }
    }

    private func cancelAll() {
        for task in tasks.values { task.cancel() }
        tasks.removeAll()
        if isImporting { isImporting = false }
    }

    private func importPhotos(_ picked: [PhotosPickerItem]) async {
        let found = await Self.mapInOrder(picked) { try? await $0.loadTransferable(type: PickedPhoto.self)?.draft }
        guard !Task.isCancelled else { return }
        let drafts = found.enumerated().compactMap { index, draft in draft?.named(picked.count == 1 ? "图片" : "图片 \(index + 1)") }
        add(drafts, drafts.count == picked.count ? nil : "有 \(picked.count - drafts.count) 张照片读不出来")
    }

    private func importFiles(_ files: [URL]) async {
        let chosen = Array(files.prefix(limit))
        let results = await Self.mapInOrder(chosen) { Self.read($0) }
        guard !Task.isCancelled else { return }
        var drafts: [AttachmentDraft] = [], problem = files.count > limit ? "最多再加 \(limit) 个，后面的没有加上" : nil
        for (file, result) in zip(chosen, results) {
            switch result {
            case .success(let draft): drafts.append(draft)
            case .failure(.tooLarge): problem = "「\(file.lastPathComponent)」超过 15 MB，放不进来"
            case .failure(.unreadable): problem = "「\(file.lastPathComponent)」读不出来"
            }
        }
        add(drafts, problem)
    }

    /// 同时处理三个，结果照原来的顺序交回。再多就容易在大图上吃光内存。
    private nonisolated static func mapInOrder<Input: Sendable, Output: Sendable>(
        _ inputs: [Input], _ work: @escaping @Sendable (Input) async -> Output
    ) async -> [Output] {
        await withTaskGroup(of: (Int, Output).self) { group in
            var results: [Int: Output] = [:]
            for (index, input) in inputs.enumerated() {
                if index >= 3, let (done, output) = await group.next() { results[done] = output }
                if Task.isCancelled { break }
                group.addTask { (index, await work(input)) }
            }
            for await (done, output) in group { results[done] = output }
            return results.sorted { $0.key < $1.key }.map(\.value)
        }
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
        if isImage, let draft = AttachmentDraft.image(file: file, name: file.lastPathComponent) { return .success(draft) }
        guard let data = try? Data(contentsOf: file, options: .mappedIfSafe), !data.isEmpty else { return .failure(.unreadable) }
        let draft = AttachmentDraft(filename: file.lastPathComponent, mimeType: type?.preferredMIMEType ?? "application/octet-stream",
                                    data: Data(data))
        return draft.isWithinLimit ? .success(draft) : .failure(.tooLarge)
    }
}

/// 系统把照片放在一个临时文件里，闭包返回后就删，所以当场压好，不留副本。
private struct PickedPhoto: Transferable {
    let draft: AttachmentDraft

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            guard let draft = AttachmentDraft.image(file: received.file, name: "图片") else { throw CocoaError(.fileReadCorruptFile) }
            return PickedPhoto(draft: draft)
        }
    }
}

private extension AttachmentDraft {
    func named(_ stem: String) -> AttachmentDraft {
        AttachmentDraft(filename: stem + "." + (filename as NSString).pathExtension, mimeType: mimeType, data: data, durationMs: durationMs, id: id)
    }
}

extension View {
    func attachmentSources(photos: Binding<Bool>, files: Binding<Bool>, importing: Binding<Bool>, limit: Int = AttachmentDraft.maxCount, epoch: Int = 0,
                           add: @escaping ([AttachmentDraft], String?) -> Void) -> some View {
        modifier(AttachmentSources(isPickingPhotos: photos, isPickingFiles: files, isImporting: importing, limit: limit, epoch: epoch, add: add))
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
                    Text("结束")
                }
                .lineLimit(1)
                .fixedSize()
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.white)
                .padding(.horizontal, 18)
                .frame(minHeight: 44)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.tint(Palette.signal).interactive(), in: Capsule())
            .accessibilityLabel("结束录音")
            .accessibilityValue(AttachmentText.clock(recorder.elapsed))
            WaveStrip(levels: recorder.levels)
            Button("不要了") { recorder.cancel() }
                .font(.subheadline).foregroundStyle(Palette.muted).buttonStyle(.plain)
                .lineLimit(1).fixedSize().frame(minHeight: 44).contentShape(Rectangle())
        }
    }
}

/// 紧凑波形，新的声音从右边进来。
private struct WaveStrip: View {
    let levels: [Float]

    var body: some View {
        Canvas { context, size in
            let step = size.width / CGFloat(max(1, levels.count)), width = max(1, step * 0.55)
            for (index, level) in levels.enumerated() {
                let height = max(2, CGFloat(level) * size.height)
                let bar = CGRect(x: CGFloat(index) * step, y: (size.height - height) / 2, width: width, height: height)
                context.fill(Path(roundedRect: bar, cornerRadius: width / 2), with: .color(Palette.signal))
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 24)
        .accessibilityHidden(true)
    }
}

/// 附件还在读取和压缩。
struct ImportingRow: View {
    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text("正在处理附件…").font(.subheadline).foregroundStyle(Palette.muted)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }
}

/// 播放进度条，附件和草稿共用。
struct ClipSlider: View {
    let player: ClipPlayer

    var body: some View {
        Slider(value: Binding(get: { player.position }, set: { player.scrub(to: $0) }), in: 0...max(0.1, player.duration)) {
            Text("播放进度")
        } onEditingChanged: { player.setScrubbing($0) }
            .tint(Palette.signal)
            .accessibilityValue(AttachmentText.clock(player.position))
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
