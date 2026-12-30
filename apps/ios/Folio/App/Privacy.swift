import CryptoKit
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
        let digest = SHA256.hash(data: Data(workspace.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return SnapshotFile(file: folder.appending(path: "draft-\(digest).json"), options: [.atomic, .completeFileProtection])
    }
}
