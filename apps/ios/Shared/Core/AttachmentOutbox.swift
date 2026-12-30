import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// 选好但还没入队的附件，内容已经压缩过。
struct AttachmentDraft: Equatable, Identifiable, Sendable {
    /// 与服务端 `MAX_ATTACHMENT_BYTES` 相同。
    static let maxBytes = 15 * 1024 * 1024
    static let maxCount = 10

    let id: String
    let filename: String
    let mimeType: String
    let kind: AttachmentKind
    let data: Data
    let durationMs: Int?

    init(filename: String, mimeType: String, data: Data, durationMs: Int? = nil, id: String = "att-" + UUID().uuidString.lowercased()) {
        self.id = id
        self.filename = Self.cleaned(filename)
        self.mimeType = mimeType
        self.data = data
        self.durationMs = durationMs
        kind = mimeType.hasPrefix("image/") ? .image : mimeType.hasPrefix("audio/") ? .audio : .file
    }

    /// 与服务端清理文件名的规则对齐：去掉控制字符与非法路径符，截断到 180 个 UTF-16 码元，空名回退 `attachment`。
    static func cleaned(_ filename: String) -> String {
        let clean = filename.replacingOccurrences(of: "[\\p{Cc}/\\\\<>:\"|?*]+", with: "_", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "attachment" }
        guard clean.utf16.count > 180 else { return clean }
        var result = ""
        var units = 0
        for character in clean {
            let width = character.utf16.count
            if units + width > 180 { break }
            result.append(character)
            units += width
        }
        return result.isEmpty ? "attachment" : result
    }

    /// 动图保留原样，其余图片压成 JPEG。读不出图像时返回空。
    static func image(_ data: Data, name: String) -> AttachmentDraft? {
        image(ImageShrinker.source(data), name: name) { data }
    }

    /// 直接从文件缩小，不把原图读进内存。
    static func image(file: URL, name: String) -> AttachmentDraft? {
        image(ImageShrinker.source(file), name: name) { try? Data(contentsOf: file, options: .mappedIfSafe) }
    }

    private static func image(_ source: CGImageSource?, name: String, original: () -> Data?) -> AttachmentDraft? {
        guard let source else { return nil }
        let stem = (name as NSString).deletingPathExtension
        let base = stem.isEmpty ? "图片" : stem
        if ImageShrinker.isAnimated(source), let data = original(), data.count <= maxBytes {
            return AttachmentDraft(filename: base + ".gif", mimeType: "image/gif", data: data)
        }
        return ImageShrinker.jpeg(from: source).map { AttachmentDraft(filename: base + ".jpg", mimeType: "image/jpeg", data: $0) }
    }

    var isWithinLimit: Bool { !data.isEmpty && data.count <= Self.maxBytes }
}

struct QueuedAttachment: Codable, Equatable, Identifiable, Sendable {
    let id: String
    var filename: String
    let mimeType: String
    let kind: AttachmentKind
    let sizeBytes: Int
    let sha256: String
    var visibility: Visibility
    let durationMs: Int?
    let transcript: String?
    let createdAt: String
    /// 跟着哪条记录走，记的是它的幂等键。原文送达后才知道真正的编号。
    let captureKey: String?
    /// 直接挂到条目上的附件，记条目编号。
    let itemId: String?
    /// 存下时连接的工作区。为空表示当时还没配对。
    var workspace: String?
    /// 发过至少一次。上次可能已经收下、只是没等到回应，再发之前要先查一遍。
    var wasAttempted = false
    var rejection: String?

    var isPrivate: Bool { visibility == .restricted }
    /// 上锁时界面和内存里用这份，真正的文件名只在磁盘上。父条目已确认转私密但磁盘尚未转完时，由调用方强制遮蔽。
    func concealed(force: Bool = false) -> QueuedAttachment {
        guard force || isPrivate else { return self }
        var copy = self
        copy.filename = AttachmentRecord.concealedName
        return copy
    }
    var concealed: QueuedAttachment { concealed(force: false) }
    func belongs(to workspace: String?) -> Bool {
        if itemId != nil { return self.workspace != nil && self.workspace == workspace }
        return self.workspace == nil || self.workspace == workspace
    }
}

enum AttachmentOwner: Equatable, Sendable {
    case capture(key: String)
    case item(String)
}

protocol AttachmentSending: Sendable {
    func upload(_ attachment: QueuedAttachment, data: Data, captureId: String?) async throws -> AttachmentRecord
    func attachments(itemId: String?, captureId: String?) async throws -> [AttachmentRecord]
}

extension FolioAPI: AttachmentSending {
    func upload(_ attachment: QueuedAttachment, data: Data, captureId: String?) async throws -> AttachmentRecord {
        let form = MultipartForm(attachment, data: data, captureId: captureId), id = attachment.id
        guard let onUpload else { return try await uploadAttachment(form) }
        onUpload(id, 0)
        return try await uploadAttachment(form) { fraction in onUpload(id, fraction) }
    }
}

/// `POST /api/v1/attachments` 的请求体。
struct MultipartForm: Sendable {
    let contentType: String
    let body: Data

    init(_ attachment: QueuedAttachment, data: Data, captureId: String?, boundary: String = "folio-" + UUID().uuidString) {
        contentType = "multipart/form-data; boundary=" + boundary
        // 各字段加上分隔行一般不到 2 KB，一次留够，附件内容不用反复搬动。
        var body = Data(capacity: data.count + 4096 + (attachment.transcript?.utf8.count ?? 0))
        func add(_ text: String) { body.append(contentsOf: text.utf8) }
        let fields: [(String, String?)] = [
            ("filename", attachment.filename), ("itemId", attachment.itemId), ("captureId", captureId),
            ("visibility", attachment.visibility.rawValue), ("durationMs", attachment.durationMs.map(String.init)),
            ("transcript", attachment.transcript)
        ]
        for case let (name, value?) in fields {
            add("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n")
        }
        // 真正的文件名走上面的 filename 字段，这里只放固定的 ASCII 名，不用处理转义。
        let type = attachment.mimeType.unicodeScalars.allSatisfy { $0.isASCII && $0.value > 32 } ? attachment.mimeType : "application/octet-stream"
        add("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"upload\"\r\nContent-Type: \(type)\r\n\r\n")
        body.append(data)
        add("\r\n--\(boundary)--\r\n")
        self.body = body
    }
}

/// 附件的离线队列。内容和说明各一个文件，说明写成了才算入队。主 App 和分享扩展共用。
struct AttachmentOutbox: Sendable {
    enum Failure: Error { case empty, tooLarge, unpaired }

    struct Report: Equatable, Sendable {
        var delivered: [String: AttachmentRecord] = [:]
        var rejected: [String: String] = [:]
        /// 让本轮停下的错误，队列里剩下的都还在。
        var stoppedBy: FolioAPIError?
    }

    /// 一次读出来的队列全貌。
    struct Listing: Sendable {
        var pending: [QueuedAttachment] = []
        var rejected: [QueuedAttachment] = []
        /// 属于其他工作区的，按地址统计。
        var foreign: [String: Int] = [:]
    }

    private let directory: URL
    private let pendingFolder: RecordFolder<QueuedAttachment>
    private let rejectedFolder: RecordFolder<QueuedAttachment>
    private let blobs: URL
    private let leases: LeaseFolder

    static let shared = AttachmentOutbox(directory: FolioGroup.directory.appending(path: "Attachments", directoryHint: .isDirectory))

    /// 重传时先查一遍（最长 40 秒）再上传（最长 300 秒），租约要长过两样加起来。
    static let leaseLifetime: TimeInterval = 420

    init(directory: URL, leaseLifetime: TimeInterval = AttachmentOutbox.leaseLifetime) {
        self.directory = directory
        pendingFolder = RecordFolder(folder: directory.appending(path: "Pending", directoryHint: .isDirectory))
        rejectedFolder = RecordFolder(folder: directory.appending(path: "Rejected", directoryHint: .isDirectory))
        blobs = directory.appending(path: "Blobs", directoryHint: .isDirectory)
        leases = LeaseFolder(folder: directory.appending(path: "Leases", directoryHint: .isDirectory), lifetime: leaseLifetime)
        try? FolioGroup.prepare(directory)
    }

    /// 写不进磁盘时抛错。同一份内容挂到同一处只存一次，但不会拿公开的那份顶替私密的。
    @discardableResult
    func enqueue(_ draft: AttachmentDraft, owner: AttachmentOwner, isPrivate: Bool, workspace: String?, now: Date = Date()) throws -> QueuedAttachment {
        guard !draft.data.isEmpty else { throw Failure.empty }
        guard draft.data.count <= AttachmentDraft.maxBytes else { throw Failure.tooLarge }
        let captureKey: String? = if case .capture(let key) = owner { key } else { nil }
        let itemId: String? = if case .item(let id) = owner { id } else { nil }
        if itemId != nil && workspace == nil { throw Failure.unpaired }
        let digest = SHA256.hash(data: draft.data).map { String(format: "%02x", $0) }.joined()
        if let known = pendingFolder.all().first(where: {
            $0.sha256 == digest && $0.captureKey == captureKey && $0.itemId == itemId && $0.workspace == workspace && ($0.isPrivate || !isPrivate)
        }) { return known }
        let queued = QueuedAttachment(id: draft.id, filename: draft.filename, mimeType: draft.mimeType, kind: draft.kind,
                                      sizeBytes: draft.data.count, sha256: digest, visibility: isPrivate ? .restricted : .standard,
                                      durationMs: draft.durationMs, transcript: nil, createdAt: WireDate.string(from: now),
                                      captureKey: captureKey, itemId: itemId, workspace: workspace)
        // 目录没能排除出备份时，私密内容宁可不收。
        if isPrivate { try FolioGroup.prepare(directory) }
        try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
        // 私密内容只在解锁时读得到，补传等下次打开。
        let options: Data.WritingOptions = isPrivate ? [.atomic, .completeFileProtection] : FolioGroup.protection
        try draft.data.write(to: blob(queued.id), options: options)
        do { try pendingFolder.save(queued) } catch {
            try? FileManager.default.removeItem(at: blob(queued.id))
            throw error
        }
        return queued
    }

    func pending(for workspace: String?) -> [QueuedAttachment] { sorted(pendingFolder).filter { $0.belongs(to: workspace) } }
    func rejected(for workspace: String?) -> [QueuedAttachment] { sorted(rejectedFolder).filter { $0.belongs(to: workspace) } }

    func foreign(to workspace: String?) -> [String: Int] { Self.foreign(pendingFolder.all() + rejectedFolder.all(), to: workspace) }

    /// 两个目录各读一遍，三份结果一起出。
    func listing(for workspace: String?) -> Listing {
        let waiting = sorted(pendingFolder), refused = sorted(rejectedFolder)
        return Listing(pending: waiting.filter { $0.belongs(to: workspace) }, rejected: refused.filter { $0.belongs(to: workspace) },
                       foreign: Self.foreign(waiting + refused, to: workspace))
    }

    private static func foreign(_ attachments: [QueuedAttachment], to workspace: String?) -> [String: Int] {
        attachments.reduce(into: [:]) { counts, attachment in
            if let owner = attachment.workspace, owner != workspace { counts[owner, default: 0] += 1 }
        }
    }

    /// 条目转成私密后，还在排队的也改按私密传，磁盘上的内容换成更严的保护。
    /// 正在上传的跳过，服务端会照条目的可见性加密它。
    func makePrivate(itemId: String) {
        let owner = UUID().uuidString
        for folder in [pendingFolder, rejectedFolder] {
            for listed in folder.all() where listed.itemId == itemId && !listed.isPrivate {
                guard leases.claim(listed.id, owner: owner) else { continue }
                defer { leases.release(listed.id, owner: owner) }
                guard var attachment = folder.load(listed.id) else { continue }
                attachment.visibility = .restricted
                try? folder.save(attachment)
                try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete],
                                                       ofItemAtPath: blob(listed.id).path(percentEncoded: false))
            }
        }
    }

    func data(of id: String) -> Data? { try? Data(contentsOf: blob(id)) }

    func retryRejected(_ id: String) throws {
        guard var attachment = rejectedFolder.load(id) else { return }
        attachment.rejection = nil
        try pendingFolder.save(attachment)
        rejectedFolder.remove(id)
    }

    func discard(_ id: String) {
        pendingFolder.remove(id)
        rejectedFolder.remove(id)
        try? FileManager.default.removeItem(at: blob(id))
    }

    /// 原文被丢弃时，跟着它的附件也没有去处了。
    func discard(captureKey: String) {
        for attachment in pendingFolder.all() + rejectedFolder.all() where attachment.captureKey == captureKey { discard(attachment.id) }
    }

    /// 存完附件、还没存下文字时进程就没了，会剩下找不到原文的附件。用同一个幂等键补一条说明，附件照样有处可挂。
    func adoptOrphans(into captures: CaptureOutbox, now: Date = Date()) {
        for attachment in pendingFolder.all() {
            guard let key = attachment.captureKey, !captures.isTracking(key),
                  let created = WireDate.parse(attachment.createdAt), now.timeIntervalSince(created) > 60 else { continue }
            let caption: String = if attachment.isPrivate {
                switch attachment.kind {
                case .image: "私密图片"
                case .audio: "私密录音"
                case .file: "私密附件"
                }
            } else {
                "附件：" + attachment.filename
            }
            let capture = QueuedCapture(rawText: caption, kind: attachment.kind == .image ? .image : .file,
                                        sourceChannel: "ios", isPrivate: attachment.isPrivate, capturedAt: created,
                                        idempotencyKey: key, hasAttachments: true)
            try? captures.enqueue(capture, workspace: attachment.workspace)
        }
    }

    /// 依次上传。原文还没送达的先跳过，断网、限流、存储没配好就停下保留，明确被拒的移到「未送达」。
    func flush(using sender: some AttachmentSending, workspace: String, captures: CaptureOutbox = .shared) async -> Report {
        var report = Report()
        let owner = UUID().uuidString
        for listed in pending(for: workspace) {
            if Task.isCancelled {
                report.stoppedBy = .offline
                return report
            }
            var captureId: String?
            if let key = listed.captureKey {
                guard let binding = captures.binding(for: key), binding.workspace == workspace else { continue }
                captureId = binding.captureId
            }
            guard leases.claim(listed.id, owner: owner) else { continue }
            defer { leases.release(listed.id, owner: owner) }
            // 领到租约后重新读一遍，别的进程可能刚传完，或工作区不再匹配。
            guard var queued = pendingFolder.load(listed.id), queued.belongs(to: workspace) else { continue }
            guard let data = data(of: queued.id) else {
                // 文件还在、只是锁着读不到，等解锁再传。
                if !FileManager.default.fileExists(atPath: blob(queued.id).path(percentEncoded: false)) {
                    report.rejected[queued.id] = reject(queued, reason: "手机里的文件不见了") ? "手机里的文件不见了" : nil
                }
                continue
            }
            do {
                var saved: AttachmentRecord?
                if queued.wasAttempted {
                    saved = try await sender.attachments(itemId: queued.itemId, captureId: captureId).first { $0.sha256 == queued.sha256 }
                } else {
                    queued.wasAttempted = true
                    guard (try? pendingFolder.save(queued)) != nil else {
                        report.stoppedBy = .offline
                        return report
                    }
                }
                if saved == nil { saved = try await sender.upload(queued, data: data, captureId: captureId) }
                report.delivered[queued.id] = saved
                discard(queued.id)
                forgetBindingIfUnused(queued.captureKey, captures: captures)
            } catch let error as FolioAPIError where error.isPermanentRejection {
                guard reject(queued, reason: error.message) else {
                    report.stoppedBy = .offline
                    return report
                }
                report.rejected[queued.id] = error.message
            } catch {
                report.stoppedBy = (error as? FolioAPIError) ?? .offline
                return report
            }
        }
        return report
    }

    private func forgetBindingIfUnused(_ key: String?, captures: CaptureOutbox) {
        guard let key, !(pendingFolder.all() + rejectedFolder.all()).contains(where: { $0.captureKey == key }) else { return }
        captures.forgetBinding(key)
    }

    private func reject(_ attachment: QueuedAttachment, reason: String) -> Bool {
        var refused = attachment
        refused.rejection = reason
        guard (try? rejectedFolder.save(refused)) != nil else { return false }
        pendingFolder.remove(attachment.id)
        return true
    }

    private func blob(_ id: String) -> URL { blobs.appending(path: id + ".bin", directoryHint: .notDirectory) }

    private func sorted(_ folder: RecordFolder<QueuedAttachment>) -> [QueuedAttachment] {
        folder.all().sorted { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
    }
}
