import CoreGraphics
import Foundation
import ImageIO
import Observation
import UIKit

/// 下载来看的附件。解密后的内容只放在受保护的缓存目录和内存里，上锁、退到后台、换工作区时全部清掉。
/// 能不能看由 `AppModel` 判断，这里只管存取。
@MainActor
@Observable
final class AttachmentVault {
    private(set) var thumbnails: [String: UIImage] = [:]
    /// 每清一次加一。正在看的界面据此收起，晚到的下载据此作废。
    private(set) var generation = 0

    @ObservationIgnored private var downloads: [String: Task<URL, Error>] = [:]
    @ObservationIgnored private var decodings: [UUID: Task<UIImage?, Never>] = [:]
    @ObservationIgnored private let folder = URL.cachesDirectory.appending(path: "Attachments", directoryHint: .isDirectory)

    /// 上次被系统直接结束时可能没来得及清。
    init() { try? FileManager.default.removeItem(at: folder) }

    func file(for record: AttachmentRecord, using api: FolioAPI) async throws -> URL {
        if let running = downloads[record.id] { return try await running.value }
        let target = location(of: record), started = generation
        if FileManager.default.fileExists(atPath: target.path(percentEncoded: false)) { return target }
        let task = Task { () async throws -> URL in
            let data = try await api.attachmentData(record.id)
            // 写文件和清空都在主线程上，清空之后不会再有旧内容落盘。
            guard !Task.isCancelled, started == generation else { throw CancellationError() }
            try FolioGroup.prepare(folder)
            try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: target, options: [.atomic, .completeFileProtection])
            return target
        }
        downloads[record.id] = task
        defer { if started == generation { downloads[record.id] = nil } }
        return try await task.value
    }

    func loadThumbnail(for record: AttachmentRecord, using api: FolioAPI) async throws {
        guard record.kind == .image, thumbnails[record.id] == nil else { return }
        let image = try await self.image(for: record, longestSide: 480, using: api)
        thumbnails[record.id] = image
    }

    /// 返回前再核对一次，解码期间上了锁就不交出去。
    func image(for record: AttachmentRecord, longestSide: Int, using api: FolioAPI) async throws -> UIImage {
        let started = generation
        let source = try await file(for: record, using: api)
        guard started == generation else { throw CancellationError() }
        let id = UUID(), task = Task(priority: .userInitiated) { await Self.decode(source, longestSide: longestSide) }
        decodings[id] = task
        let image = await task.value
        decodings[id] = nil
        guard started == generation else { throw CancellationError() }
        guard let image else { throw CocoaError(.fileReadCorruptFile) }
        return image
    }

    func forget(_ id: String) {
        thumbnails[id] = nil
        try? FileManager.default.removeItem(at: folder.appending(path: id, directoryHint: .isDirectory))
    }

    func purge() {
        generation += 1
        downloads.values.forEach { $0.cancel() }
        downloads = [:]
        decodings.values.forEach { $0.cancel() }
        decodings = [:]
        thumbnails = [:]
        try? FileManager.default.removeItem(at: folder)
    }

    private func location(of record: AttachmentRecord) -> URL {
        let name = record.filename.components(separatedBy: CharacterSet(charactersIn: "/:\\").union(.controlCharacters)).joined(separator: "_")
        return folder.appending(path: record.id, directoryHint: .isDirectory)
            .appending(path: name.isEmpty || name.hasPrefix(".") ? "附件" + name : String(name.suffix(80)), directoryHint: .notDirectory)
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
