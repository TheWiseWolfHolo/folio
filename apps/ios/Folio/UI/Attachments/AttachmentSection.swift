import SwiftUI

/// 详情页的附件区：挂在条目上的，加上来源记录带来的。
struct AttachmentSection: View {
    let item: FolioItem
    /// 录音和选图要等一会儿，交回来时再问一次此刻是不是私密。
    let isPrivate: @MainActor () -> Bool
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @Environment(\.scenePhase) private var phase
    @State private var fetched: [AttachmentRecord]?
    @State private var problem: String?
    @State private var recorder = VoiceRecorder()
    @State private var isPickingPhotos = false
    @State private var isPickingFiles = false
    @State private var isImporting = false
    /// 打开这个详情页时连着的工作区与代次，异步选图、选文件或录音完成后只能落回这里。
    @State private var pinned: (workspace: String, epoch: Int)?

    private var records: [AttachmentRecord] { fetched ?? model.attachments(itemId: item.id, captureId: item.sourceCaptureId) }
    private var waiting: [QueuedAttachment] {
        (model.pendingAttachments + model.rejectedAttachments).filter { $0.itemId == item.id }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("附件").font(.caption).foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
                if !recorder.isRecording {
                    AttachmentMenu(isPickingPhotos: $isPickingPhotos, isPickingFiles: $isPickingFiles, record: record) {
                        Image(systemName: "plus").foregroundStyle(Palette.signalText).frame(width: 44, height: 44, alignment: .trailing).contentShape(Rectangle())
                    }
                }
            }
            if recorder.isRecording { RecordingBar(recorder: recorder) }
            if isImporting { ImportingRow() }
            if let notice = problem ?? recorder.problem { Text(notice).font(.footnote).foregroundStyle(Palette.signalText) }
            AttachmentGallery(records: records, canDelete: true)
            ForEach(waiting) { QueuedAttachmentRow(attachment: $0) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear {
            if pinned == nil, let workspace = model.credential?.workspace {
                pinned = (workspace, model.epoch)
            }
        }
        .attachmentSources(photos: $isPickingPhotos, files: $isPickingFiles, importing: $isImporting, epoch: model.epoch) { drafts, refusal in
            guard let pinned, pinned.epoch == model.epoch else { return }
            problem = refusal
            if !drafts.isEmpty { attach(drafts, workspace: pinned.workspace, epoch: pinned.epoch) }
        }
        .task(id: LoadKey(changes: model.attachmentChanges, generation: model.vault.privateGeneration, isActive: model.isActive, isOpen: gate.isOpen)) {
            await load()
        }
        // 上锁或退到后台时，取回来的文件名和转写一起放掉。
        .onChange(of: model.vault.privateGeneration) { fetched = nil }
        .onChange(of: model.epoch) { recorder.cancel() }
        .onChange(of: phase) { _, next in if next == .background { recorder.stop() } }
        .onDisappear {
            if pinned?.epoch != model.epoch { recorder.cancel() } else { recorder.stop() }
        }
    }

    private func record() {
        let anchor = pinned ?? model.credential.map { ($0.workspace, model.epoch) }
        guard let anchor else { return }
        if pinned == nil { pinned = anchor }
        Task {
            await recorder.start { draft in
                attach([draft], workspace: anchor.workspace, epoch: anchor.epoch)
            }
        }
    }

    /// 私不私密在交回来的这一刻就定下，写盘在后台做。
    private func attach(_ drafts: [AttachmentDraft], workspace: String, epoch: Int) {
        let restricted = isPrivate()
        Task { _ = await model.attach(drafts, to: item, isPrivate: restricted, expectedWorkspace: workspace, expectedEpoch: epoch) }
    }

    private struct LoadKey: Hashable {
        let changes: Int
        let generation: Int
        let isActive: Bool
        let isOpen: Bool
    }

    private func load() async {
        guard model.isActive else { return }
        do {
            fetched = try await model.fetchAttachments(itemId: item.id, captureId: item.sourceCaptureId)
            problem = nil
        } catch is CancellationError {
        } catch {
            // 断网时退回上次同步的名单，已经有的照样显示。
            if records.isEmpty { problem = "附件列表没取到：" + FolioAPIError.message(for: error) }
        }
    }
}
