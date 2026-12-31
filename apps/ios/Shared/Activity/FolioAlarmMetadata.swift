#if canImport(AlarmKit)
import AlarmKit
import CryptoKit
import Foundation

struct FolioAlarmMetadata: AlarmMetadata, Codable, Hashable, Sendable {
    let itemId: String
    let workspaceFingerprint: String
    let title: String
    let firstStep: String?
    let isPrivate: Bool

    init(_ entry: ReminderPlan.Entry) {
        itemId = entry.itemId
        workspaceFingerprint = FolioGroup.fingerprint(entry.workspace)
        isPrivate = entry.isPrivate
        title = entry.isPrivate ? "私密提醒" : entry.title
        firstStep = entry.isPrivate ? nil : entry.firstStep
    }

    // UUIDv5，使用标准 URL 命名空间。相同工作区、条目和提醒时间始终指向同一个闹钟。
    static func identifier(workspace: String, itemId: String, remindAt: String) -> UUID {
        let namespace: [UInt8] = [0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1,
                                  0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8]
        let name = FolioGroup.fingerprint(workspace) + ":" + itemId + ":" + remindAt
        var b = Array(Insecure.SHA1.hash(data: Data(namespace + Array(name.utf8))).prefix(16))
        b[6] = (b[6] & 0x0f) | 0x50
        b[8] = (b[8] & 0x3f) | 0x80
        return UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                           b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    }
}
#endif
