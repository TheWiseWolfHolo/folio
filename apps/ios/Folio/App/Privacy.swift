import Foundation

/// 上锁时哪些内容不能露出来。查不到、说不清的一律按私密处理。
enum Privacy {
    /// 按使用次数排好的标签。上锁时只统计公开条目，私密条目的标签也是私密内容。
    static func tags(in items: [FolioItem], includesPrivate: Bool, lists: [ListBucket] = []) -> [String] {
        let hidden = Set(lists.filter(\.aiHidden).map(\.slug) + ["private"])
        var counts: [String: Int] = [:]
        for item in items where includesPrivate || !(item.isPrivate || hidden.contains(item.listSlug)) {
            for tag in item.allTags { counts[tag, default: 0] += 1 }
        }
        return counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }.map(\.key)
    }

    /// 提案的摘要和前后差异是提交时写下的，条目后来转成私密也不会跟着变。
    /// 涉及的条目只要有一个是私密的，或者在当前快照里找不到，整条都遮住。
    static func hidesProposal(_ proposal: ChangeProposal, items: [FolioItem]) -> Bool {
        guard !proposal.operations.isEmpty else { return true }
        return proposal.operations.contains { operation in
            guard let item = items.first(where: { $0.id == operation.itemId }) else { return true }
            return item.isPrivate || isPrivate(operation.patch) || operation.beforeSnapshot.map(isPrivate) == true
        }
    }

    private static func isPrivate(_ fields: [String: JSONValue]) -> Bool {
        fields["visibility"] == .string("private") || fields["listSlug"] == .string("private")
    }
}

/// 没写完的内容随时落盘，误关面板或 App 被结束都能接着写。每个工作区一份。
struct CaptureDraft: Codable, Equatable, Sendable {
    var text: String
    /// 实际是否私密，开关和正文里的 `@私密` 都算。
    var isPrivate: Bool

    init(text: String, isMarkedPrivate: Bool) {
        self.text = text
        isPrivate = isMarkedPrivate || CaptureHints(text).isPrivate
    }

    static func file(workspace: String, in folder: URL = URL.applicationSupportDirectory.appending(path: "Workspace")) -> SnapshotFile<CaptureDraft> {
        SnapshotFile(file: folder.appending(path: "draft-\(FolioGroup.fingerprint(workspace)).json"), options: [.atomic, .completeFileProtection])
    }
}

/// 草稿里的附件。加进来就写盘，文件只在手机解锁时读得到；存下、清空或本人放弃时才删。
struct DraftAttachments: Sendable {
    private struct Entry: Codable {
        let id: String
        let filename: String
        let mimeType: String
        let durationMs: Int?
    }

    private static let protection: Data.WritingOptions = [.atomic, .completeFileProtection]
    private let folder: URL

    init(workspace: String, in parent: URL = URL.applicationSupportDirectory.appending(path: "Workspace")) {
        folder = parent.appending(path: "draft-files-" + FolioGroup.fingerprint(workspace), directoryHint: .isDirectory)
    }

    private var list: URL { folder.appending(path: "list.json", directoryHint: .notDirectory) }
    private func blob(_ id: String) -> URL { folder.appending(path: id + ".bin", directoryHint: .notDirectory) }

    /// 写不全就抛错，调用方不能放掉内存里的那份。
    func save(_ drafts: [AttachmentDraft]) throws {
        guard !drafts.isEmpty else { return clear() }
        try FolioGroup.prepare(folder)
        for draft in drafts where !FileManager.default.fileExists(atPath: blob(draft.id).path(percentEncoded: false)) {
            try draft.data.write(to: blob(draft.id), options: Self.protection)
        }
        let entries = drafts.map { Entry(id: $0.id, filename: $0.filename, mimeType: $0.mimeType, durationMs: $0.durationMs) }
        try JSONEncoder().encode(entries).write(to: list, options: Self.protection)
        let kept = Set(drafts.map { blob($0.id).lastPathComponent } + [list.lastPathComponent])
        for file in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        where !kept.contains(file.lastPathComponent) { try? FileManager.default.removeItem(at: file) }
    }

    /// 读不出来时抛错，不当成没有附件。
    func load() throws -> [AttachmentDraft] {
        guard !isEmpty else { return [] }
        return try JSONDecoder().decode([Entry].self, from: Data(contentsOf: list)).map { entry in
            AttachmentDraft(filename: entry.filename, mimeType: entry.mimeType, data: try Data(contentsOf: blob(entry.id)),
                            durationMs: entry.durationMs, id: entry.id)
        }
    }

    /// 不读内容，只看有没有。
    var isEmpty: Bool { !FileManager.default.fileExists(atPath: list.path(percentEncoded: false)) }

    func clear() { try? FileManager.default.removeItem(at: folder) }
}
