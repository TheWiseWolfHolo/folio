import Foundation

/// 在通知上点的「完成」或「推迟」。只记编号和时间，不带标题。
struct QueuedReminderAction: Codable, Equatable, Identifiable, Sendable {
    enum Kind: String, Codable, Sendable { case complete, snooze }

    let id: String
    let workspace: String
    let itemId: String
    let kind: Kind
    /// 推迟到的绝对时间，点下去时就算好。补执行可能在几小时后，不能再按「1 小时后」重算。
    let remindAt: String?
    /// 那条通知原本的提醒时间。补执行时对不上，说明别处又改过，不再覆盖。
    var sourceRemindAt: String?
    /// 被这一条合并掉的推迟目标。其中某一次可能已经送达、只是没等到回应，服务器停在这些时间上也算对得上。
    var mergedRemindAts: [String]?
    let tappedAt: String

    static func complete(_ itemId: String, workspace: String, sourceRemindAt: String?, now: Date = Date()) -> QueuedReminderAction {
        QueuedReminderAction(id: makeID(), workspace: workspace, itemId: itemId, kind: .complete, remindAt: nil,
                             sourceRemindAt: sourceRemindAt, tappedAt: WireDate.string(from: now))
    }

    static func snooze(_ itemId: String, to date: Date, workspace: String, sourceRemindAt: String?, now: Date = Date()) -> QueuedReminderAction {
        QueuedReminderAction(id: makeID(), workspace: workspace, itemId: itemId, kind: .snooze, remindAt: WireDate.string(from: date),
                             sourceRemindAt: sourceRemindAt, tappedAt: WireDate.string(from: now))
    }

    private static func makeID() -> String { "act-" + UUID().uuidString.lowercased() }

    /// 服务器上的提醒时间还是点按钮时的那个，才能执行。按时刻比，写法可能不同。
    func accepts(_ current: String?) -> Bool {
        Self.isSame(current, sourceRemindAt) || (mergedRemindAts ?? []).contains { Self.isSame(current, $0) }
    }

    /// 接替同一条目上还没送出的推迟。服务器还停在最初的时间，所以原来的时间要留着。
    func merging(_ earlier: QueuedReminderAction) -> QueuedReminderAction {
        var merged = self
        merged.sourceRemindAt = earlier.sourceRemindAt
        merged.mergedRemindAts = (mergedRemindAts ?? []) + (earlier.mergedRemindAts ?? []) + [earlier.remindAt].compactMap { $0 }
        return merged
    }

    /// 按条目的最新内容判断还要不要执行，返回空表示可以写。
    func settled(by item: FolioItem, now: Date) -> ReminderActionOutbox.Outcome? {
        if kind == .complete, item.status == .done { return .applied }
        guard !item.status.isClosed else { return .dropped("这一条已经关闭") }
        guard !ReminderPlan.isPrivate(item.visibility, listSlug: item.listSlug) else { return .dropped("这一条后来转成了私密，请打开 Folio 处理") }
        // 上次其实推迟成功了，只是没等到回应。
        if kind == .snooze, Self.isSame(item.remindAt, remindAt) { return .applied }
        guard accepts(item.remindAt) else { return .dropped("提醒时间在别处改过") }
        guard kind == .snooze else { return nil }
        guard let target = WireDate.parse(remindAt), target > now else { return .dropped("推迟到的时间已经过了") }
        return nil
    }

    static func isSame(_ first: String?, _ second: String?) -> Bool {
        if first == nil, second == nil { return true }
        guard let first = WireDate.parse(first), let second = WireDate.parse(second) else { return false }
        return Int64((first.timeIntervalSince1970 * 1000).rounded()) == Int64((second.timeIntervalSince1970 * 1000).rounded())
    }
}

protocol ReminderActing: Sendable {
    func item(_ id: String) async throws -> FolioItem
    /// 带着刚核对过的版本去写，期间又变了就会得到 412。
    func complete(_ item: FolioItem) async throws -> FolioItem
    func snooze(_ item: FolioItem, to remindAt: String) async throws -> FolioItem
}

extension FolioAPI: ReminderActing {
    func complete(_ item: FolioItem) async throws -> FolioItem {
        try await updateItem(item.id, patch: ItemPatch(status: .done), etag: item.etag)
    }
    func snooze(_ item: FolioItem, to remindAt: String) async throws -> FolioItem {
        try await snoozeReminder(item.id, .at(remindAt), etag: item.etag)
    }
}

/// 通知按钮的离线队列。先落盘再发送，断网或超时都留着，下次联网补执行。
struct ReminderActionOutbox: Sendable {
    enum Outcome: Equatable, Sendable {
        case applied
        /// 别处已经处理过、改过提醒或转成了私密，或者推迟到的时间已经过去，没有写入。
        case dropped(String)
    }

    struct Report: Equatable, Sendable {
        var settled: [String: Outcome] = [:]
        var stoppedBy: FolioAPIError?
    }

    private let folder: RecordFolder<QueuedReminderAction>
    private let leases: LeaseFolder

    static let shared = ReminderActionOutbox(directory: FolioGroup.directory.appending(path: "ReminderActions", directoryHint: .isDirectory))

    init(directory: URL, leaseLifetime: TimeInterval = 150) {
        folder = RecordFolder(folder: directory.appending(path: "Pending", directoryHint: .isDirectory))
        leases = LeaseFolder(folder: directory.appending(path: "Leases", directoryHint: .isDirectory), lifetime: leaseLifetime)
        try? FolioGroup.prepare(directory)
    }

    /// 同一条目上还没送出的推迟由新的一条接替。先写新的再删旧的，中途断掉也不会两条都没有。
    func enqueue(_ action: QueuedReminderAction) throws {
        let earlier = pending(for: action.workspace).filter { $0.itemId == action.itemId && $0.kind == .snooze && $0.id != action.id }
        try folder.save(earlier.reversed().reduce(action) { $0.merging($1) })
        for old in earlier { folder.remove(old.id) }
    }

    /// 只给出这个工作区的，别的工作区的原样留着。
    func pending(for workspace: String) -> [QueuedReminderAction] {
        folder.all().filter { $0.workspace == workspace }.sorted { ($0.tappedAt, $0.id) < ($1.tappedAt, $1.id) }
    }

    func flush(using sender: some ReminderActing, workspace: String, now: Date = Date()) async -> Report {
        var report = Report()
        let owner = UUID().uuidString
        for action in pending(for: workspace) {
            if Task.isCancelled {
                report.stoppedBy = .offline
                return report
            }
            guard leases.claim(action.id, owner: owner) else { continue }
            defer { leases.release(action.id, owner: owner) }
            guard folder.load(action.id) != nil else { continue }
            do {
                report.settled[action.id] = try await perform(action, using: sender, now: now)
                folder.remove(action.id)
            } catch let error as FolioAPIError where error.isPermanentRejection && !error.isConflict {
                report.settled[action.id] = .dropped(error.message)
                folder.remove(action.id)
            } catch {
                report.stoppedBy = (error as? FolioAPIError) ?? .offline
                return report
            }
        }
        return report
    }

    /// 每次写之前都读最新内容核对。写的时候撞上别处的改动，重新核对一次，不拿新版本硬盖。
    private func perform(_ action: QueuedReminderAction, using sender: some ReminderActing, now: Date) async throws -> Outcome {
        var hasRetried = false
        while true {
            let item = try await sender.item(action.itemId)
            if let outcome = action.settled(by: item, now: now) { return outcome }
            do {
                if action.kind == .snooze, let remindAt = action.remindAt {
                    _ = try await sender.snooze(item, to: remindAt)
                } else {
                    _ = try await sender.complete(item)
                }
                return .applied
            } catch let error as FolioAPIError where error.isConflict && !hasRetried {
                hasRetried = true
            }
        }
    }
}
