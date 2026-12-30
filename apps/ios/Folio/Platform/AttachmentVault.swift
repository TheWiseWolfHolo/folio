import CoreGraphics
import Foundation
import ImageIO
import Observation
import UIKit

/// 下载来看的附件，公开和私密分开放。公开的跨前后台留着，换工作区才清；
/// 私密的解密后只放在受保护的缓存目录和内存里，上锁、退到后台时全部清掉。
/// 能不能看、算哪一类由 `AppModel` 判断，这里只管存取。
@MainActor
@Observable
final class AttachmentVault {
    /// 私密内容每清一次加一。正在看的界面据此收起，晚到的下载据此作废。
    private(set) var privateGeneration = 0

    private struct Download {
        let ticket: UUID
        let isPrivate: Bool
        let task: Task<URL, Error>
    }

    private struct Decoding {
        let isPrivate: Bool
        let task: Task<UIImage?, Never>
    }

    private static let maxDownloads = 4

    /// 换工作区时加一，作用同上，管的是公开附件。
    @ObservationIgnored private var publicGeneration = 0
    @ObservationIgnored private var downloads: [String: Download] = [:]
    @ObservationIgnored private var decodings: [UUID: Decoding] = [:]
    /// 上次核对过、可以留着的公开附件。
    @ObservationIgnored private var kept: Set<String>?
    @ObservationIgnored private var running = 0
    @ObservationIgnored private var waiting: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private let publicThumbnails = AttachmentVault.thumbnailCache()
    @ObservationIgnored private let privateThumbnails = AttachmentVault.thumbnailCache()
    @ObservationIgnored private let disk: AttachmentDisk

    /// 上次被系统直接结束时，私密的可能没来得及清。
    init(folder: URL = URL.cachesDirectory.appending(path: "Attachments", directoryHint: .isDirectory)) {
        disk = AttachmentDisk(root: folder)
        disk.clearAllButPublic()
    }

    private static func thumbnailCache() -> NSCache<NSString, UIImage> {
        let cache = NSCache<NSString, UIImage>()
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }

    private func generation(_ isPrivate: Bool) -> Int { isPrivate ? privateGeneration : publicGeneration }
    private func thumbnails(_ isPrivate: Bool) -> NSCache<NSString, UIImage> { isPrivate ? privateThumbnails : publicThumbnails }
    /// 名单已经建立过时，不在公开名单里的附件一律走私密路径，绝不写进公开目录。
    private func effectivePrivate(_ id: String, requested: Bool) -> Bool {
        requested || (kept.map { !$0.contains(id) } ?? false)
    }

    // MARK: 读取

    func file(for record: AttachmentRecord, isPrivate: Bool, using api: FolioAPI) async throws -> URL {
        let isPrivate = effectivePrivate(record.id, requested: isPrivate)
        let started = generation(isPrivate), diskGen = disk.generation(isPrivate: isPrivate)
        let download: Download
        if let current = downloads[record.id], current.isPrivate == isPrivate {
            download = current
        } else {
            // 刚从公开转成私密，原来那次下载不能再往公开目录里写。
            downloads[record.id]?.task.cancel()
            let task = Task { () async throws -> URL in
                if let known = try await disk.find(record, isPrivate: isPrivate) { return known }
                await takeSlot()
                defer { freeSlot() }
                guard !Task.isCancelled, started == generation(isPrivate),
                      isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
                let data = try await api.attachmentData(record.id)
                // 磁盘队列执行写盘前会再次在锁内核对代次和公开名单，即便主线程此时刚转私密也不会落盘到公开目录。
                guard !Task.isCancelled, started == generation(isPrivate),
                      isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
                return try await disk.save(data, for: record, isPrivate: isPrivate, generation: diskGen)
            }
            download = Download(ticket: UUID(), isPrivate: isPrivate, task: task)
            downloads[record.id] = download
        }
        defer { if downloads[record.id]?.ticket == download.ticket { downloads[record.id] = nil } }
        let file = try await download.task.value
        guard !download.task.isCancelled, started == generation(isPrivate),
              isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
        return file
    }

    func thumbnail(of id: String, isPrivate: Bool) -> UIImage? {
        thumbnails(effectivePrivate(id, requested: isPrivate)).object(forKey: id as NSString)
    }

    func loadThumbnail(for record: AttachmentRecord, isPrivate: Bool, using api: FolioAPI) async throws -> UIImage {
        let isPrivate = effectivePrivate(record.id, requested: isPrivate)
        if let known = thumbnail(of: record.id, isPrivate: isPrivate) { return known }
        let image = try await self.image(for: record, longestSide: 480, isPrivate: isPrivate, using: api)
        guard isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
        let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        thumbnails(isPrivate).setObject(image, forKey: record.id as NSString, cost: cost)
        return image
    }

    /// 返回前再核对一次，解码期间上了锁就不交出去。
    func image(for record: AttachmentRecord, longestSide: Int, isPrivate: Bool, using api: FolioAPI) async throws -> UIImage {
        let isPrivate = effectivePrivate(record.id, requested: isPrivate)
        let started = generation(isPrivate)
        let source = try await file(for: record, isPrivate: isPrivate, using: api)
        guard started == generation(isPrivate), isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
        let id = UUID(), task = Task(priority: .userInitiated) { await Self.decode(source, longestSide: longestSide) }
        decodings[id] = Decoding(isPrivate: isPrivate, task: task)
        let image = await task.value
        decodings[id] = nil
        guard started == generation(isPrivate), isPrivate || (kept?.contains(record.id) ?? true) else { throw CancellationError() }
        guard let image else { throw CocoaError(.fileReadCorruptFile) }
        return image
    }

    /// 同时最多下四个，一屏缩略图不会把连接占满。
    private func takeSlot() async {
        guard running >= Self.maxDownloads else { return running += 1 }
        await withCheckedContinuation { waiting.append($0) }
    }

    /// 有人在等就把名额直接交过去。
    private func freeSlot() {
        if waiting.isEmpty { running -= 1 } else { waiting.removeFirst().resume() }
    }

    // MARK: 清理

    func forget(_ id: String) {
        downloads.removeValue(forKey: id)?.task.cancel()
        publicThumbnails.removeObject(forKey: id as NSString)
        privateThumbnails.removeObject(forKey: id as NSString)
        disk.remove(id)
    }

    /// 只留下名单里的公开附件。转成私密、被删掉、名单里找不到的，公开目录里的那份当场清掉。
    func keepPublic(_ ids: Set<String>) {
        guard ids != kept else { return }
        if kept.map({ !$0.isSubset(of: ids) }) ?? true { publicThumbnails.removeAllObjects() }
        kept = ids
        for (id, download) in downloads where !download.isPrivate && !ids.contains(id) {
            download.task.cancel()
            downloads[id] = nil
        }
        disk.keepPublic(ids)
    }

    /// 上锁或退到后台。只清私密的，公开的留着。
    func purgePrivate() {
        privateGeneration += 1
        cancel { $0 }
        privateThumbnails.removeAllObjects()
        disk.clearAllButPublic()
    }

    /// 换工作区或解除配对，一份不留。
    func purgeAll() {
        purgePrivate()
        publicGeneration += 1
        cancel { _ in true }
        kept = nil
        publicThumbnails.removeAllObjects()
        disk.clear()
    }

    /// 等交代过的清理都做完。退到后台时用它撑住后台时间。
    func settle() async { try? await disk.settle() }

    private func cancel(where matches: (_ isPrivate: Bool) -> Bool) {
        for (id, download) in downloads where matches(download.isPrivate) {
            download.task.cancel()
            downloads[id] = nil
        }
        for (id, decoding) in decodings where matches(decoding.isPrivate) {
            decoding.task.cancel()
            decodings[id] = nil
        }
    }

    /// 在主线程之外解码。清空时会被取消，还没开始的不再读文件，已经解出来的直接丢掉。
    private nonisolated static func decode(_ file: URL, longestSide: Int) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: longestSide
        ]
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return Task.isCancelled ? nil : UIImage(cgImage: image)
    }
}

/// 跨线程同步维护的磁盘写入策略：清理或收紧公开名单与最终原子落盘共用同一把锁，
/// 消除检查通过后、实际落盘前策略收紧导致的竞态窗口。
private final class DiskPolicy: @unchecked Sendable {
    private let lock = NSLock()
    private var privateGen = 0
    private var publicGen = 0
    private var keptPublic: Set<String>?

    func generation(isPrivate: Bool) -> Int {
        lock.withLock { isPrivate ? privateGen : publicGen }
    }

    /// 在锁内同时核对策略并执行极短的原子重命名发布，保证策略收紧后旧任务绝不能写入目标目录。
    func publish(id: String, isPrivate: Bool, expectedGen: Int, _ commit: () throws -> Void) throws {
        try lock.withLock {
            let allowed = isPrivate
                ? expectedGen == privateGen
                : expectedGen == publicGen && (keptPublic?.contains(id) ?? true)
            guard allowed else { throw CancellationError() }
            try commit()
        }
    }

    func setKeepPublic(_ ids: Set<String>) { lock.withLock { keptPublic = ids } }
    func bumpPrivate() { lock.withLock { privateGen += 1 } }
    func bumpAll() {
        lock.withLock {
            privateGen += 1
            publicGen += 1
            keptPublic = nil
        }
    }
}

/// 附件缓存的磁盘部分，都在一条串行队列上做，先交代的先做完。
private struct AttachmentDisk: Sendable {
    private static let publicLimit = 100 * 1024 * 1024

    private let root: URL
    private let publicFolder: URL
    private let privateFolder: URL
    private let queue = DispatchQueue(label: "dev.holo.folio.attachments", qos: .userInitiated)
    private let policy = DiskPolicy()

    init(root: URL) {
        self.root = root
        publicFolder = root.appending(path: "Public", directoryHint: .isDirectory)
        privateFolder = root.appending(path: "Private", directoryHint: .isDirectory)
    }

    func generation(isPrivate: Bool) -> Int { policy.generation(isPrivate: isPrivate) }

    private func perform<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async { continuation.resume(with: Result { try work() }) }
        }
    }

    func find(_ record: AttachmentRecord, isPrivate: Bool) async throws -> URL? {
        let file = location(of: record, isPrivate: isPrivate)
        return try await perform {
            guard FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) else { return nil }
            // 看过一次就算新的，清理时先删最久没看的。
            if !isPrivate { touch(file.deletingLastPathComponent()) }
            return file
        }
    }

    func save(_ data: Data, for record: AttachmentRecord, isPrivate: Bool, generation: Int) async throws -> URL {
        let file = location(of: record, isPrivate: isPrivate)
        return try await perform {
            try FolioGroup.prepare(root)
            try FileManager.default.createDirectory(at: privateFolder, withIntermediateDirectories: true)
            // 先写进受严密保护的临时暂存文件（位于 Private 下，崩溃重启会被 clearAllButPublic 清理），
            // 再在策略锁内原子移入最终目录，彻底消除检查与写盘之间的公开目录落盘窗口。
            let staging = privateFolder.appending(path: ".stage-" + UUID().uuidString, directoryHint: .notDirectory)
            defer { try? FileManager.default.removeItem(at: staging) }
            try data.write(to: staging, options: [.atomic, .completeFileProtection])
            try policy.publish(id: record.id, isPrivate: isPrivate, expectedGen: generation) {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try? FileManager.default.removeItem(at: file)
                try FileManager.default.moveItem(at: staging, to: file)
                if !isPrivate {
                    try? FileManager.default.setAttributes(
                        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                        ofItemAtPath: file.path(percentEncoded: false)
                    )
                }
            }
            if !isPrivate {
                touch(file.deletingLastPathComponent())
                trim()
            }
            return file
        }
    }

    func remove(_ id: String) {
        queue.async {
            for folder in [publicFolder, privateFolder] {
                try? FileManager.default.removeItem(at: folder.appending(path: id, directoryHint: .isDirectory))
            }
        }
    }

    func keepPublic(_ ids: Set<String>) {
        policy.setKeepPublic(ids)
        queue.async {
            for folder in children(of: publicFolder) where !ids.contains(folder.lastPathComponent) { try? FileManager.default.removeItem(at: folder) }
        }
    }

    /// 以前的版本把附件直接放在根目录下，也在这里一起清掉。
    func clearAllButPublic() {
        policy.bumpPrivate()
        queue.async {
            for folder in children(of: root) where folder.lastPathComponent != publicFolder.lastPathComponent { try? FileManager.default.removeItem(at: folder) }
        }
    }

    func clear() {
        policy.bumpAll()
        queue.async { try? FileManager.default.removeItem(at: root) }
    }

    func settle() async throws { try await perform {} }

    private func location(of record: AttachmentRecord, isPrivate: Bool) -> URL {
        let name = record.filename.components(separatedBy: CharacterSet(charactersIn: "/:\\").union(.controlCharacters)).joined(separator: "_")
        return (isPrivate ? privateFolder : publicFolder).appending(path: record.id, directoryHint: .isDirectory)
            .appending(path: name.isEmpty || name.hasPrefix(".") ? "附件" + name : String(name.suffix(80)), directoryHint: .notDirectory)
    }

    private func children(of folder: URL, keys: [URLResourceKey] = []) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys)) ?? []
    }

    private func touch(_ folder: URL) {
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: folder.path(percentEncoded: false))
    }

    /// 超过上限时从最久没看的删起。
    private func trim() {
        let entries = children(of: publicFolder, keys: [.contentModificationDateKey]).map { folder in
            let size = children(of: folder, keys: [.fileSizeKey]).reduce(0) {
                $0 + ((try? $1.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0)
            }
            let seen = (try? folder.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            return (folder: folder, size: size, seen: seen)
        }
        var total = entries.reduce(0) { $0 + $1.size }
        for entry in entries.sorted(by: { $0.seen < $1.seen }) where total > Self.publicLimit {
            try? FileManager.default.removeItem(at: entry.folder)
            total -= entry.size
        }
    }
}
