import QuickLook
import SwiftUI
import UIKit

/// 一组附件：图片排成网格，音频能直接播，文件点开预览。上锁时私密附件只剩一句说明。
struct AttachmentGallery: View {
    let records: [AttachmentRecord]
    var canDelete = false
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var viewing: AttachmentRecord?
    @State private var previewing: Preview?
    @State private var deleting: AttachmentRecord?

    private struct Preview: Identifiable {
        let id: String
        let name: String
        let file: URL
    }

    private var visible: [AttachmentRecord] { records.filter { !model.isMasked($0) } }

    var body: some View {
        let visible = self.visible
        let images = visible.filter { $0.kind == .image }
        let hidden = records.count - visible.count
        VStack(alignment: .leading, spacing: 10) {
            if hidden > 0 {
                Button { Task { await gate.unlock() } } label: {
                    Label("\(hidden) 个私密附件，验证后查看", systemImage: "lock")
                        .font(.subheadline).foregroundStyle(Palette.muted)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
            }
            if !images.isEmpty {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 92, maximum: 160), spacing: 8)], alignment: .leading, spacing: 8) {
                    ForEach(images) { image in
                        AttachmentThumbnail(record: image) { viewing = image }
                            .contextMenu { if canDelete { deleteButton(image) } }
                    }
                }
            }
            ForEach(visible.filter { $0.kind == .audio }) { clip in
                AudioClipRow(record: clip).contextMenu { if canDelete { deleteButton(clip) } }
            }
            ForEach(visible.filter { $0.kind == .file }) { file in
                Button { Task { await preview(file) } } label: { fileRow(file) }
                    .contextMenu { if canDelete { deleteButton(file) } }
            }
        }
        .buttonStyle(.plain)
        .onChange(of: model.vault.generation) {
            viewing = nil
            previewing = nil
            deleting = nil
        }
        .fullScreenCover(item: $viewing) { first in
            ImageViewer(images: images, first: first).folioOverlays()
        }
        .fullScreenCover(item: $previewing) { FileViewer(name: $0.name, file: $0.file).folioOverlays() }
        .confirmationDialog("删除「\(deleting?.filename ?? "")」？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { record in
            Button("删除附件", role: .destructive) { Task { _ = await model.delete(record) } }
            Button("留着", role: .cancel) {}
        } message: { _ in Text("服务器上的这一份会一起删掉，找不回来。") }
    }

    private func deleteButton(_ record: AttachmentRecord) -> some View {
        Button(role: .destructive) { deleting = record } label: { Label("删除", systemImage: "trash") }
    }

    private func fileRow(_ record: AttachmentRecord) -> some View {
        HStack(spacing: 10) {
            Image(systemName: AttachmentText.symbol(.file)).foregroundStyle(Palette.muted)
            Text(record.filename).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 0)
            Text(AttachmentText.size(record.sizeBytes)).font(.caption).foregroundStyle(Palette.muted)
        }
        .font(.subheadline)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("打开预览")
    }

    private func preview(_ record: AttachmentRecord) async {
        do {
            let file = try await model.file(for: record)
            previewing = Preview(id: record.id, name: record.filename, file: file)
        } catch is CancellationError {
        } catch { model.fail(error) }
    }
}

/// 前后台切换、上锁或清空之后重新取一次。
private struct LoadKey: Hashable {
    let id: String
    let generation: Int
    let isActive: Bool
}

private struct AttachmentThumbnail: View {
    let record: AttachmentRecord
    let open: () -> Void
    @Environment(AppModel.self) private var model
    @State private var hasFailed = false

    var body: some View {
        Button(action: open) {
            Rectangle().fill(Palette.well)
                .aspectRatio(1, contentMode: .fit)
                .overlay {
                    if let image = model.thumbnail(for: record) {
                        Image(uiImage: image).resizable().scaledToFill()
                    } else if hasFailed {
                        Image(systemName: "photo.badge.exclamationmark").foregroundStyle(Palette.muted)
                    } else {
                        ProgressView()
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 10))
                .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .accessibilityLabel("图片 \(record.filename)")
        .task(id: LoadKey(id: record.id, generation: model.vault.generation, isActive: model.isActive)) {
            guard model.isActive else { return }
            do {
                try await model.loadThumbnail(for: record)
                hasFailed = false
            } catch is CancellationError {
            } catch { hasFailed = true }
        }
    }
}

private struct AudioClipRow: View {
    let record: AttachmentRecord
    @Environment(AppModel.self) private var model
    @State private var player = ClipPlayer()
    @State private var isLoading = false

    private var length: TimeInterval { player.isLoaded ? player.duration : Double(record.durationMs ?? 0) / 1000 }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Button { Task { await toggle() } } label: {
                    Group {
                        if isLoading { ProgressView() } else {
                            Image(systemName: player.isPlaying ? "pause.fill" : "play.fill").contentTransition(.symbolEffect(.replace))
                        }
                    }
                    .foregroundStyle(Palette.ink)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel(player.isPlaying ? "暂停" : "播放 \(record.filename)")
                if player.isLoaded {
                    Slider(value: Binding(get: { player.position }, set: { player.seek(to: $0) }), in: 0...max(0.1, player.duration))
                        .tint(Palette.signal)
                        .accessibilityLabel("播放进度")
                } else {
                    Text(record.filename).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                }
                Text(AttachmentText.clock(player.isLoaded ? player.position : length) + (player.isLoaded ? " / " + AttachmentText.clock(length) : ""))
                    .font(.caption.monospacedDigit()).foregroundStyle(Palette.muted)
            }
            if let transcript = record.transcript, !transcript.isEmpty {
                Text(transcript).font(.footnote).foregroundStyle(Palette.ink2).textSelection(.enabled)
            }
        }
        .font(.subheadline)
        // 上锁或退到后台时立刻停下，内存里的声音也放掉。
        .onChange(of: model.vault.generation) { player.unload() }
        .onDisappear { player.unload() }
    }

    private func toggle() async {
        guard !isLoading else { return }
        do {
            if !player.isLoaded {
                isLoading = true
                defer { isLoading = false }
                try player.load(await model.file(for: record))
            }
            try player.toggle()
        } catch is CancellationError {
        } catch let error as FolioAPIError {
            model.fail(error)
        } catch {
            model.say("这段音频放不出来", .problem)
        }
    }
}

/// 全屏看图。左右翻页，双指或双击放大。
private struct ImageViewer: View {
    let images: [AttachmentRecord]
    @State var current: String
    @State private var shared: URL?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    init(images: [AttachmentRecord], first: AttachmentRecord) {
        self.images = images
        _current = State(initialValue: first.id)
    }

    var body: some View {
        NavigationStack {
            TabView(selection: $current) {
                ForEach(images) { ImagePage(record: $0).tag($0.id) }
            }
            .tabViewStyle(.page(indexDisplayMode: images.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
            .background { Color.black.ignoresSafeArea() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) { if let shared { ShareLink(item: shared) } }
            }
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
        }
        .preferredColorScheme(.dark)
        .task(id: current) {
            shared = nil
            guard let record = images.first(where: { $0.id == current }) else { return }
            shared = try? await model.file(for: record)
        }
        .onChange(of: model.vault.generation) { dismiss() }
    }
}

private struct ImagePage: View {
    let record: AttachmentRecord
    @Environment(AppModel.self) private var model
    @State private var image: UIImage?
    @State private var problem: String?

    var body: some View {
        ZStack {
            if let image {
                ZoomableImage(image: image).accessibilityLabel(record.filename)
            } else if let problem {
                Text(problem).font(.subheadline).foregroundStyle(.white)
            } else {
                ProgressView().tint(.white)
            }
        }
        .task {
            do { image = try await model.image(for: record) }
            catch is CancellationError {}
            catch { problem = (error as? FolioAPIError)?.message ?? "这张图打不开" }
        }
        .onChange(of: model.vault.generation) { image = nil }
    }
}

private struct ZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> ZoomView { ZoomView() }
    func updateUIView(_ view: ZoomView, context: Context) { view.show(image) }

    final class ZoomView: UIScrollView, UIScrollViewDelegate {
        private let picture = UIImageView()

        init() {
            super.init(frame: .zero)
            delegate = self
            minimumZoomScale = 1
            maximumZoomScale = 5
            showsVerticalScrollIndicator = false
            showsHorizontalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            picture.contentMode = .scaleAspectFit
            addSubview(picture)
            let tap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom))
            tap.numberOfTapsRequired = 2
            addGestureRecognizer(tap)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("不从 storyboard 创建") }

        func show(_ image: UIImage) { if picture.image !== image { picture.image = image } }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard zoomScale == 1, picture.frame != bounds, bounds.origin == .zero else { return }
            picture.frame = bounds
            contentSize = bounds.size
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

        @objc private func toggleZoom(_ tap: UITapGestureRecognizer) {
            guard zoomScale == 1 else { return setZoomScale(1, animated: true) }
            let point = tap.location(in: picture), side = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
            zoom(to: CGRect(x: point.x - side.width / 2, y: point.y - side.height / 2, width: side.width, height: side.height), animated: true)
        }
    }
}

/// 文件预览套在自己的页面里，切走时和别处一样会被遮住。
private struct FileViewer: View {
    let name: String
    let file: URL
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            QuickLookPage(file: file)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(name)
                .toolbarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭", systemImage: "xmark") { dismiss() } }
                    ToolbarItem(placement: .topBarTrailing) { ShareLink(item: file) }
                }
        }
        .onChange(of: model.vault.generation) { dismiss() }
    }
}

private struct QuickLookPage: UIViewControllerRepresentable {
    let file: URL

    func makeCoordinator() -> Source { Source(file) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}

    @MainActor
    final class Source: NSObject, @preconcurrency QLPreviewControllerDataSource {
        private let file: URL

        init(_ file: URL) { self.file = file }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem { file as NSURL }
    }
}

/// 还在手机里排队的附件。私密的不写文件名。
struct QueuedAttachmentRow: View {
    let attachment: QueuedAttachment
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var isDiscarding = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Image(systemName: AttachmentText.symbol(attachment.kind)).foregroundStyle(Palette.muted)
                Text(attachment.isPrivate && !gate.isOpen ? "私密附件" : attachment.filename)
                    .foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                Text(AttachmentText.size(attachment.sizeBytes)).font(.caption).foregroundStyle(Palette.muted)
            }
            Text(attachment.rejection ?? model.attachmentProblem ?? "存在手机里，联网后自动上传")
                .font(.caption).foregroundStyle(attachment.rejection == nil ? Palette.muted : Palette.signalText)
            if attachment.rejection != nil {
                HStack(spacing: 8) {
                    Button("再试一次") { model.retryRejected(attachment) }
                    Spacer(minLength: 0)
                    Button("丢弃", role: .destructive) { isDiscarding = true }
                }
                .buttonStyle(.glass)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .confirmationDialog("丢弃后找不回来", isPresented: $isDiscarding, titleVisibility: .visible) {
            Button("丢弃这个附件", role: .destructive) { model.discard(attachment) }
            Button("留着", role: .cancel) {}
        }
    }
}
