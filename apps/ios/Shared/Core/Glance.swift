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
        /// 没排进今日、但日子到了的。
        var isDue: Bool?
    }

    var savedAt: Date
    var entries: [Entry]
    var openCount: Int
    var doneCount: Int
    var inboxCount: Int
    var proposalCount: Int
    var capacity: Int

    init(_ snapshot: WorkspaceSnapshot, now: Date = Date(), extra: [FolioItem] = []) {
        let items = snapshot.mergedItems()
        let today = TodayPlan.open(items)
        let sealed = snapshot.sealedItemIDs(extra: extra)
        // 到日子的私密条目连条数都不算进来，不透露今天有私密的事到期。账单一概不进这份文件。
        let due = TodayPlan.due(snapshot, among: items).filter { !sealed.contains($0.id) }
        let dueIds = Set(due.map(\.id))
        savedAt = now
        entries = (today.filter { $0.horizon == .now } + due + today.filter { $0.horizon != .now })
            .filter { !sealed.contains($0.id) }.prefix(6).map {
                Entry(id: $0.id, title: String($0.title.prefix(120)), firstStep: $0.firstStep.map { String($0.prefix(120)) },
                      effortMin: $0.effortMin, isNow: $0.horizon == .now, isDone: false, isDue: dueIds.contains($0.id) ? true : nil)
            }
        openCount = today.count + due.count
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
        let today = items.filter { !$0.status.isClosed && !$0.isForecastOnly && ($0.horizon == .now || $0.horizon == .today) }
        return today.filter { $0.horizon == .now } + today.filter { $0.horizon != .now }
    }

    static func evening(_ items: [FolioItem]) -> [FolioItem] {
        items.filter { !$0.status.isClosed && !$0.isForecastOnly && $0.horizon == .evening }
    }

    /// 服务端算好的「到日子了」。以手上最新的条目为准，做完的和已经排进今日的不重复列，推迟到以后再提醒的排在后面。
    static func due(_ snapshot: WorkspaceSnapshot?, among items: [FolioItem]) -> [FolioItem] {
        guard let due = snapshot?.dueTodayItems, !due.isEmpty else { return [] }
        let latest = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Set<String>()
        let items = due.filter { seen.insert($0.id).inserted }.map { latest[$0.id] ?? $0 }
            .filter { !$0.status.isClosed && !$0.isForecastOnly && $0.horizon != .now && $0.horizon != .today }
        guard let tomorrow = WireDate.parse(snapshot?.nextDayAt) else { return items }
        let isPostponed = { (item: FolioItem) in WireDate.parse(item.remindAt).map { $0 >= tomorrow } ?? false }
        return items.filter { !isPostponed($0) } + items.filter(isPostponed)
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

    /// 一刻钟内能做完，或者低精力也能做的。
    static func isQuick(_ item: FolioItem) -> Bool {
        item.effortMin.map { $0 <= 15 } == true || item.energyLevel == .low
    }

    /// 按清单归拢，清单顺序跟服务端走，组内顺序不变。私密条目一律归到「私密」，不透露它原来在哪一组。
    static func groups(_ items: [FolioItem], in lists: [ListBucket]) -> [ItemGroup] {
        let order = Dictionary(lists.enumerated().map { ($1.slug, $0) }, uniquingKeysWith: { first, _ in first })
        return Dictionary(grouping: items) { $0.isPrivate ? "private" : $0.listSlug }
            .map { slug, items in ItemGroup(slug: slug, list: lists.first { $0.slug == slug }, items: items) }
            .sorted { (order[$0.slug] ?? .max, $0.slug) < (order[$1.slug] ?? .max, $1.slug) }
    }
}

/// 归到同一张清单下的条目。
struct ItemGroup: Identifiable, Equatable, Sendable {
    let slug: String
    let list: ListBucket?
    let items: [FolioItem]

    var id: String { slug }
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

    /// 小组件勾选完成后立刻清理对应工作区的本地提醒，不等主 App 重新打开。
    @discardableResult
    static func completeFromWidget(done: Bool, itemId: String, workspace: String, using editor: some ItemEditing,
                                   withdraw: (String) -> Void = ReminderPlan.withdrawLocal(identifier:)) async throws -> FolioItem {
        let item = try await setDone(done, itemId: itemId, using: editor)
        if item.status.isClosed {
            withdraw(ReminderPlan.identifier(for: item.id, workspace: workspace))
        }
        return item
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

    struct ShareOutcome: Equatable, Sendable {
        let capture: CaptureOutcome
        /// 还留在手机里、等主 App 接着传的附件数。
        let waiting: Int
        let refused: Int

        var isComplete: Bool { capture.isComplete && refused == 0 }
        var message: String {
            var text = capture.message(target: nil)
            if refused > 0 { text += "。\(refused) 个附件服务器没收下，在收件箱的「未送达」里" }
            if waiting > 0, capture != .queued { text += "，\(waiting) 个附件稍后接着传" }
            return text
        }
    }

    /// 附件和文字都先写进磁盘，写不全就整份撤回并抛错，不会只存下一半还报成功。
    static func stage(_ capture: QueuedCapture, attachments: [AttachmentDraft], workspace: String?) throws {
        let outbox = AttachmentOutbox.shared
        do {
            for draft in attachments {
                try outbox.enqueue(draft, owner: .capture(key: capture.idempotencyKey), isPrivate: capture.visibility == .restricted, workspace: workspace)
            }
            try CaptureOutbox.shared.enqueue(capture, workspace: workspace)
        } catch {
            outbox.discard(captureKey: capture.idempotencyKey)
            throw error
        }
    }

    /// 分享面板打开以后，手机改配到了别的工作区，或者解除了配对。
    struct WorkspaceChanged: Error {}

    /// 取当前凭证，并确认还是分享面板打开时的那个工作区。`workspace` 为空表示打开时还没配对。
    static func credential(expecting workspace: String?, in mirror: CredentialMirror = .shared) throws -> DeviceCredential? {
        let credential = mirror.load()
        guard credential?.workspace == workspace else { throw WorkspaceChanged() }
        return credential
    }

    /// 分享扩展用。能传多少传多少，到时间就收手，剩下的由主 App 接着传。
    /// 凭证只在这里取一次，后面的落盘和上传都用它，中途换配对也不会串到别处。
    static func share(_ capture: QueuedCapture, attachments: [AttachmentDraft], openedIn initialWorkspace: String?,
                      uploadLimit: Duration = .seconds(15)) async throws -> ShareOutcome {
        let credential = try Self.credential(expecting: initialWorkspace)
        try stage(capture, attachments: attachments, workspace: credential?.workspace)
        let mine = Set(attachments.map(\.id))
        guard let credential else { return ShareOutcome(capture: .queued, waiting: mine.count, refused: 0) }
        let api = FolioAPI(credential), workspace = credential.workspace
        let report = await OutboxCourier.shared.flush(using: api, workspace: workspace)
        let outcome: CaptureOutcome = if let delivery = report.delivered[capture.idempotencyKey] { .saved(delivery) }
            else if let reason = report.rejected[capture.idempotencyKey] { .rejected(reason) } else { .queued }
        if case .saved = outcome, !mine.isEmpty {
            let deadline = Task {
                try await Task.sleep(for: uploadLimit)
                await OutboxCourier.attachments.stop()
            }
            _ = await OutboxCourier.attachments.run { await AttachmentOutbox.shared.flush(using: api, workspace: workspace) }
            deadline.cancel()
        }
        return ShareOutcome(capture: outcome, waiting: AttachmentOutbox.shared.pending(for: workspace).filter { mine.contains($0.id) }.count,
                            refused: AttachmentOutbox.shared.rejected(for: workspace).filter { mine.contains($0.id) }.count)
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
