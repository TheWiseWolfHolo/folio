import Foundation

/// 小组件和快捷指令读的精简快照。私密条目只计数，标题不写进共享容器。
struct Glance: Codable, Equatable, Sendable {
    struct Entry: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let title: String
        let firstStep: String?
        let effortMin: Int?
        let isNow: Bool
        var isDone: Bool
    }

    var savedAt: Date
    var entries: [Entry]
    var openCount: Int
    var doneCount: Int
    var inboxCount: Int
    var proposalCount: Int
    var capacity: Int

    init(_ snapshot: WorkspaceSnapshot, now: Date = Date()) {
        let items = snapshot.mergedItems()
        let today = TodayPlan.open(items)
        savedAt = now
        entries = today.filter { !$0.isPrivate }.prefix(6).map {
            Entry(id: $0.id, title: String($0.title.prefix(120)), firstStep: $0.firstStep.map { String($0.prefix(120)) },
                  effortMin: $0.effortMin, isNow: $0.horizon == .now, isDone: false)
        }
        openCount = today.count
        doneCount = TodayPlan.done(items, on: now).count
        inboxCount = snapshot.resurface.unprocessedCapturesCount
        proposalCount = snapshot.resurface.pendingProposalsCount
        capacity = snapshot.settings.todayCapacityLimit
    }

    init(entries: [Entry], openCount: Int, doneCount: Int, inboxCount: Int, capacity: Int, savedAt: Date = Date()) {
        self.savedAt = savedAt
        self.entries = entries
        self.openCount = openCount
        self.doneCount = doneCount
        self.inboxCount = inboxCount
        self.capacity = capacity
        proposalCount = 0
    }

    mutating func mark(_ id: String, done: Bool) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].isDone != done else { return }
        entries[index].isDone = done
        openCount = max(0, openCount + (done ? -1 : 1))
        doneCount = max(0, doneCount + (done ? 1 : -1))
    }
}

enum TodayPlan {
    static func open(_ items: [FolioItem]) -> [FolioItem] {
        let today = items.filter { !$0.status.isClosed && ($0.horizon == .now || $0.horizon == .today) }
        return today.filter { $0.horizon == .now } + today.filter { $0.horizon != .now }
    }

    static func evening(_ items: [FolioItem]) -> [FolioItem] {
        items.filter { !$0.status.isClosed && $0.horizon == .evening }
    }

    static func done(_ items: [FolioItem], on day: Date = Date(), calendar: Calendar = .current) -> [FolioItem] {
        items.filter { item in
            item.status == .done && WireDate.parse(item.completedAt).map { calendar.isDate($0, inSameDayAs: day) } == true
        }
    }

    /// 精简模式最多三件，正在做的在前，其次是低精力就能做的。
    static func essentials(_ open: [FolioItem]) -> [FolioItem] {
        let now = open.filter { $0.horizon == .now }
        let rest = open.filter { $0.horizon != .now }
        return Array((now + rest.filter { $0.energyLevel == .low } + rest.filter { $0.energyLevel != .low }).prefix(3))
    }
}

struct SnapshotFile<Value: Codable & Sendable>: Sendable {
    let file: URL
    let options: Data.WritingOptions

    func load() -> Value? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Value.self, from: data)
    }

    func save(_ value: Value) throws {
        try FolioGroup.prepare(file.deletingLastPathComponent())
        try JSONEncoder().encode(value).write(to: file, options: options)
    }

    func clear() { try? FileManager.default.removeItem(at: file) }
}

enum SharedFiles {
    static let glance = SnapshotFile<Glance>(file: FolioGroup.directory.appending(path: "glance.json"),
                                             options: FolioGroup.protection)
}

/// 不经过界面的操作，供小组件、快捷指令和分享扩展使用。
enum HeadlessActions {
    static func api() throws -> FolioAPI {
        guard let credential = CredentialMirror.shared.load() else { throw FolioAPIError.notPaired }
        return FolioAPI(credential)
    }

    /// 完成或重新打开一条。小组件上的内容可能是旧的，别处已经归档或改过状态的不再覆盖。
    @discardableResult
    static func setDone(_ done: Bool, itemId: String, using editor: some ItemEditing) async throws -> FolioItem {
        let item = try await editor.item(itemId)
        guard done ? !item.status.isClosed : item.status == .done else { return item }
        switch try await editor.apply(ItemPatch(status: done ? .done : .open), to: item) {
        case .saved(let latest), .superseded(let latest): return latest
        }
    }

    enum CaptureOutcome: Equatable, Sendable {
        case saved(CaptureOutbox.Delivery)
        case queued
        case rejected(String)

        /// 给快捷指令和分享面板的回执。原文存没存、排没排进去分开说。
        func message(target: Horizon?) -> String {
            switch self {
            case .queued: return "已存在手机里，联网后自动补传"
            case .rejected(let reason): return "服务器没收下：\(reason)。原文在 Folio 收件箱的「未送达」里"
            case .saved(let delivery):
                let number = delivery.receiptNo.map { "#" + String(format: "%03d", $0) + " " } ?? ""
                switch delivery.triage {
                case .none: return number + "已存进收件箱"
                case .done: return number + "已记到" + (target?.label ?? "收件箱")
                case .alreadyTriaged: return number + "原文已存，之前已经整理过"
                case .refused(let reason): return number + "原文已存进收件箱，没排进\(target?.label ?? "待办")：\(reason)"
                }
            }
        }

        var isComplete: Bool {
            switch self {
            case .rejected: return false
            case .queued: return true
            case .saved(let delivery):
                if case .refused = delivery.triage { return false }
                return true
            }
        }
    }

    /// 先落盘再发送，进程中途被系统结束也不会丢。
    static func capture(_ capture: QueuedCapture) async throws -> CaptureOutcome {
        let credential = CredentialMirror.shared.load()
        try CaptureOutbox.shared.enqueue(capture, workspace: credential?.workspace)
        guard let credential else { return .queued }
        let report = await OutboxCourier.shared.flush(using: FolioAPI(credential), workspace: credential.workspace)
        if let delivery = report.delivered[capture.idempotencyKey] { return .saved(delivery) }
        if let reason = report.rejected[capture.idempotencyKey] { return .rejected(reason) }
        return .queued
    }

    static func refreshGlance() async -> Glance? {
        guard let credential = CredentialMirror.shared.load(),
              let snapshot = try? await FolioAPI(credential).snapshot() else { return nil }
        // 取快照期间可能已经解除配对或换了工作区。
        guard CredentialMirror.shared.load() == credential else { return nil }
        let glance = Glance(snapshot)
        try? SharedFiles.glance.save(glance)
        return glance
    }
}
