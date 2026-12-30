import Foundation

struct QueuedCapture: Codable, Equatable, Identifiable, Sendable {
    let idempotencyKey: String
    let rawText: String
    let kind: CaptureKind
    let sourceChannel: String
    let sourceContext: String?
    let sourceUri: String?
    let visibility: Visibility
    let capturedAt: String
    /// 为空表示只进收件箱。
    let target: Horizon?
    let title: String?
    let effortMin: Int?
    /// 1.x 留下的记录没有这一项。
    let remindAt: String?
    let tags: [String]
    /// 原文已经送达、只剩转成待办这一步时，这里有值。
    var captureId: String?
    /// 服务端明确拒绝的原因，只出现在「未送达」里。
    var rejection: String?
    /// 记下时连接的工作区，入队时写上。为空表示当时还没配对。
    var workspace: String?
    /// 有附件等着跟它一起上传。1.0 留下的记录没有这一项。
    var hasAttachments: Bool?

    var id: String { idempotencyKey }

    init(rawText: String, kind: CaptureKind = .text, sourceChannel: String, sourceContext: String? = nil,
         sourceUri: String? = nil, isPrivate: Bool = false, target: Horizon? = nil, hints: CaptureHints? = nil,
         capturedAt: Date = Date(), idempotencyKey: String = "ios-" + UUID().uuidString.lowercased(),
         hasAttachments: Bool = false) {
        self.hasAttachments = hasAttachments ? true : nil
        self.idempotencyKey = idempotencyKey
        self.rawText = rawText
        self.kind = kind
        self.sourceChannel = sourceChannel
        self.sourceContext = sourceContext.map { String($0.prefix(240)) }
        // 上限 2048，放不下的链接留在原文里，不截成一条坏链接。
        self.sourceUri = sourceUri.flatMap { $0.utf16.count <= 2048 ? $0 : nil }
        visibility = isPrivate || hints?.isPrivate == true ? .restricted : .standard
        self.capturedAt = WireDate.string(from: capturedAt)
        self.target = target
        title = hints?.text
        effortMin = hints?.effortMin
        remindAt = hints?.remindAt
        tags = hints?.tags ?? []
    }

    var captureBody: JSONValue {
        var body: [String: JSONValue] = [
            "rawText": .string(rawText),
            "kind": .string(kind.rawValue),
            "sourceChannel": .string(sourceChannel),
            "visibility": .string(visibility.rawValue),
            "capturedAt": .string(capturedAt),
            "idempotencyKey": .string(idempotencyKey)
        ]
        // 服务端只加密正文，来源两栏按明文存。私密记录不单独上传来源，链接写在正文里。
        if visibility == .standard {
            if let sourceContext { body["sourceContext"] = .string(sourceContext) }
            if let sourceUri { body["sourceUri"] = .string(sourceUri) }
        }
        return .object(body)
    }

    /// 转成待办的请求。幂等键由原文的键派生，补传多次也只会生成一条。
    var triageItem: JSONValue? {
        guard let target else { return nil }
        return TriageSpec.item(text: rawText, title: title, horizon: target, kind: .task, visibility: visibility,
                               effortMin: effortMin, remindAt: remindAt, tags: tags, idempotencyKey: idempotencyKey + "-item")
    }
}

enum TriageSpec {
    /// 私密记录派生的条目必须同样带上私密，服务端不会自动继承。
    static func item(text: String, title: String? = nil, horizon: Horizon, kind: ItemKind, visibility: Visibility,
                     effortMin: Int? = nil, remindAt: String? = nil, tags: [String] = [], idempotencyKey: String) -> JSONValue {
        let source = (title ?? text).trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = source.split(whereSeparator: \.isNewline).first.map(String.init) ?? source
        let list: String
        if visibility == .restricted {
            list = "private"
        } else {
            switch kind {
            case .reference: list = "reading"
            case .idea: list = "concepts"
            default: list = "inbox"
            }
        }
        var fields: [String: JSONValue] = [
            "kind": .string(kind.rawValue),
            "title": .string(String(firstLine.prefix(140))),
            "bodyMd": .string(text.contains(where: \.isNewline) || text.count > 140 ? text : ""),
            "horizon": .string(horizon.rawValue),
            "listSlug": .string(list),
            "visibility": .string(visibility.rawValue),
            "effortMin": JSONValue(effortMin),
            "tags": .array(tags.map(JSONValue.string)),
            "sourceQuote": .string(String(text.prefix(240))),
            "idempotencyKey": .string(idempotencyKey)
        ]
        if let remindAt { fields["remindAt"] = .string(remindAt) }
        return .object(fields)
    }
}

protocol CaptureSending: Sendable {
    func deliver(_ capture: QueuedCapture) async throws -> RawCapture
    func triage(_ capture: QueuedCapture, captureId: String, item: JSONValue) async throws -> TriageResult
}

extension FolioAPI: CaptureSending {
    func deliver(_ capture: QueuedCapture) async throws -> RawCapture {
        try await appendCapture(capture.captureBody, idempotencyKey: capture.idempotencyKey).capture
    }

    func triage(_ capture: QueuedCapture, captureId: String, item: JSONValue) async throws -> TriageResult {
        try await triage(captureId, state: .triaged, items: [item])
    }
}

/// 离线队列。每条记录一个文件，主 App、分享扩展和小组件可以同时写，互不覆盖。
struct CaptureOutbox: Sendable {
    struct Delivery: Equatable, Sendable {
        var receiptNo: Int?
        var triage: TriageOutcome = .none
    }

    enum TriageOutcome: Equatable, Sendable {
        case none
        case done(runId: String, itemIds: [String])
        /// 服务端说这条原文已经整理过，可能是上次成功了但没收到回应。
        case alreadyTriaged
        /// 原文已在收件箱，但转成待办被拒绝。这条安排留在「未送达」里，可以重试。
        case refused(String)
    }

    struct Report: Equatable, Sendable {
        var delivered: [String: Delivery] = [:]
        var rejected: [String: String] = [:]
        /// 让本轮停下的错误，队列里剩下的都还在。
        var stoppedBy: FolioAPIError?
    }

    /// 一次读出来的队列全貌。
    struct Listing: Sendable {
        var pending: [QueuedCapture] = []
        var rejected: [QueuedCapture] = []
        /// 属于其他工作区的，按地址统计。
        var foreign: [String: Int] = [:]
        var damagedCount = 0
    }

    /// 原文送达后得到的编号。附件要靠它才知道挂到哪条记录上。
    struct Binding: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let captureId: String
        let workspace: String
    }

    private let bindings: RecordFolder<Binding>
    private let pendingFolder: URL
    private let rejectedFolder: URL
    private let damagedFolder: URL
    private let leases: LeaseFolder

    static let shared = CaptureOutbox(directory: FolioGroup.directory.appending(path: "Outbox", directoryHint: .isDirectory))

    init(directory: URL, leaseLifetime: TimeInterval = 90) {
        bindings = RecordFolder(folder: directory.appending(path: "Bindings", directoryHint: .isDirectory))
        pendingFolder = directory.appending(path: "Pending", directoryHint: .isDirectory)
        rejectedFolder = directory.appending(path: "Rejected", directoryHint: .isDirectory)
        damagedFolder = directory.appending(path: "Damaged", directoryHint: .isDirectory)
        leases = LeaseFolder(folder: directory.appending(path: "Leases", directoryHint: .isDirectory), lifetime: leaseLifetime)
        try? FolioGroup.prepare(directory)
    }

    /// 写不进磁盘时抛错，调用方要把输入留在界面上。同一个幂等键只存一份。
    func enqueue(_ capture: QueuedCapture, workspace: String?) throws {
        let file = try location(capture.idempotencyKey, in: pendingFolder)
        guard !FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) else { return }
        var stamped = capture
        stamped.workspace = capture.workspace ?? workspace
        try write(stamped, to: file)
    }

    /// 属于这个工作区的，加上还没配对时记下的。
    func pending(for workspace: String?) -> [QueuedCapture] { read(pendingFolder).filter { $0.belongs(to: workspace) } }
    func rejected(for workspace: String?) -> [QueuedCapture] { read(rejectedFolder).filter { $0.belongs(to: workspace) } }

    /// 留在手机里、属于其他工作区的条数，按地址统计。
    func foreign(to workspace: String?) -> [String: Int] { Self.foreign(read(pendingFolder) + read(rejectedFolder), to: workspace) }

    private static func foreign(_ captures: [QueuedCapture], to workspace: String?) -> [String: Int] {
        captures.reduce(into: [:]) { counts, capture in
            if let owner = capture.workspace, owner != workspace { counts[owner, default: 0] += 1 }
        }
    }

    /// 每个目录只读一遍。
    func listing(for workspace: String?) -> Listing {
        let waiting = read(pendingFolder), refused = read(rejectedFolder)
        return Listing(pending: waiting.filter { $0.belongs(to: workspace) }, rejected: refused.filter { $0.belongs(to: workspace) },
                       foreign: Self.foreign(waiting + refused, to: workspace), damagedCount: damagedCount)
    }

    /// 内容损坏、解不开的文件数。文件原样留在 Damaged 目录。
    var damagedCount: Int { files(in: damagedFolder).count }

    func binding(for key: String) -> Binding? { bindings.load(key) }
    func forgetBinding(_ key: String) { bindings.remove(key) }

    /// 这个幂等键还有没有下落：在排队、被拒，或者已经送达并留了编号。
    func isTracking(_ key: String) -> Bool {
        binding(for: key) != nil || [pendingFolder, rejectedFolder].contains { folder in
            (try? location(key, in: folder)).map { FileManager.default.fileExists(atPath: $0.path(percentEncoded: false)) } == true
        }
    }

    func retryRejected(_ key: String) throws {
        guard var capture = read(rejectedFolder).first(where: { $0.idempotencyKey == key }) else { return }
        capture.rejection = nil
        try enqueue(capture, workspace: capture.workspace)
        discardRejected(key)
    }

    func discardRejected(_ key: String) { remove(key, from: rejectedFolder) }

    /// 按记录时间依次发送这个工作区的记录。遇到断网、限流、登录失效就停下保留；明确被拒的移到「未送达」，不挡后面的。
    /// 每条先领租约，别的进程正在发的跳过。
    func flush(using sender: some CaptureSending, workspace: String) async -> Report {
        var report = Report()
        let owner = UUID().uuidString
        for listed in pending(for: workspace) {
            let key = listed.idempotencyKey
            if Task.isCancelled {
                report.stoppedBy = .offline
                return report
            }
            guard leases.claim(key, owner: owner) else { continue }
            defer { leases.release(key, owner: owner) }
            // 领到租约后重新读一遍，别的进程可能刚发完，或者已经走完了第一步。
            guard let capture = load(key) else { continue }
            do {
                report.delivered[key] = try await send(capture, using: sender, owner: owner, workspace: workspace)
            } catch let error as FolioAPIError where error.isPermanentRejection {
                guard reject(capture, reason: error.message) else {
                    report.stoppedBy = .offline
                    return report
                }
                report.rejected[key] = error.message
            } catch is LeaseLost {
                continue
            } catch {
                report.stoppedBy = (error as? FolioAPIError) ?? .offline
                return report
            }
        }
        return report
    }

    private struct LeaseLost: Error {}

    private func send(_ queued: QueuedCapture, using sender: some CaptureSending, owner: String,
                      workspace: String) async throws -> Delivery {
        var capture = queued
        var delivery = Delivery()
        var isSettled = false
        if capture.captureId == nil {
            let saved = try await sender.deliver(capture)
            delivery.receiptNo = saved.receiptNo
            capture.captureId = saved.id
            if capture.hasAttachments == true {
                // 编号记不下来就当没发成，原文留在队列里。幂等键没变，重发不会多出一条。
                do { try bindings.save(Binding(id: capture.idempotencyKey, captureId: saved.id, workspace: workspace)) }
                catch { throw FolioAPIError.offline }
            }
            isSettled = saved.triageState != .raw
            if capture.target != nil, !isSettled {
                // 第一步可能拖过了租约。续不上，或者文件已经被接手的进程处理掉，就到此为止。
                guard leases.claim(capture.idempotencyKey, owner: owner), load(capture.idempotencyKey) != nil else { throw LeaseLost() }
                // 记住第一步已经完成，第二步失败时不用重发原文。
                try? write(capture, to: location(capture.idempotencyKey, in: pendingFolder))
            }
        }
        if let item = capture.triageItem, let captureId = capture.captureId {
            if isSettled {
                delivery.triage = .alreadyTriaged
            } else {
                do {
                    let result = try await sender.triage(capture, captureId: captureId, item: item)
                    delivery.receiptNo = result.capture.receiptNo
                    delivery.triage = .done(runId: result.runId, itemIds: result.createdItems.map(\.id))
                } catch let error as FolioAPIError where error.isAlreadyTriaged {
                    delivery.triage = .alreadyTriaged
                } catch let error as FolioAPIError where error.isPermanentRejection {
                    // 原文已送达，没成的只是排进待办，移到「未送达」等本人处理。
                    guard reject(capture, reason: error.message) else { throw FolioAPIError.offline }
                    delivery.triage = .refused(error.message)
                }
            }
        }
        remove(capture.idempotencyKey, from: pendingFolder)
        return delivery
    }

    /// 先写进「未送达」再从队列删掉，写不进去就留在队列里。
    private func reject(_ capture: QueuedCapture, reason: String) -> Bool {
        var refused = capture
        refused.rejection = reason
        do { try write(refused, to: location(capture.idempotencyKey, in: rejectedFolder)) } catch { return false }
        remove(capture.idempotencyKey, from: pendingFolder)
        return true
    }

    // MARK: 文件

    private func location(_ key: String, in folder: URL) throws -> URL {
        guard DeepLink.isIdentifier(key) else { throw CocoaError(.fileWriteInvalidFileName) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appending(path: key + ".json", directoryHint: .notDirectory)
    }

    private func write(_ capture: QueuedCapture, to file: URL) throws {
        try JSONEncoder().encode(capture).write(to: file, options: FolioGroup.protection)
    }

    private func remove(_ key: String, from folder: URL) {
        guard let file = try? location(key, in: folder) else { return }
        try? FileManager.default.removeItem(at: file)
    }

    private func load(_ key: String) -> QueuedCapture? {
        guard let file = try? location(key, in: pendingFolder), let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(QueuedCapture.self, from: data)
    }

    private func files(in folder: URL) -> [URL] {
        let all = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        return all.filter { $0.pathExtension == "json" }
    }

    private func read(_ folder: URL) -> [QueuedCapture] {
        files(in: folder).compactMap { file -> QueuedCapture? in
            // 读不到多半是设备还没解锁过，文件留在原处，下次再读。
            guard let data = try? Data(contentsOf: file) else { return nil }
            if let capture = try? JSONDecoder().decode(QueuedCapture.self, from: data) { return capture }
            quarantine(file)
            return nil
        }
        .sorted { ($0.capturedAt, $0.idempotencyKey) < ($1.capturedAt, $1.idempotencyKey) }
    }

    /// 解不开的文件移出队列但不删，里面可能还有能找回的原文。
    private func quarantine(_ file: URL) {
        try? FileManager.default.createDirectory(at: damagedFolder, withIntermediateDirectories: true)
        let name = "\(file.deletingPathExtension().lastPathComponent)-\(UUID().uuidString.prefix(8)).json"
        try? FileManager.default.moveItem(at: file, to: damagedFolder.appending(path: name, directoryHint: .notDirectory))
    }
}

private extension QueuedCapture {
    func belongs(to workspace: String?) -> Bool { self.workspace == nil || self.workspace == workspace }
}

/// 跨进程的发送租约。进程被系统结束后租约自己过期，别的进程可以接手。
/// 没用 flock：持有共享容器里的文件锁进入挂起状态，系统会直接结束进程。
struct LeaseFolder: Sendable {
    private struct Lease: Codable {
        let owner: String
        let expiresAt: Date
    }

    let folder: URL
    let lifetime: TimeInterval

    /// 领取或续期。读和写放在同一次文件协调里，两个进程不会同时领到。
    func claim(_ key: String, owner: String, now: Date = Date()) -> Bool {
        var isMine = false
        coordinate(key) { file in
            if let held = read(file), held.owner != owner, held.expiresAt > now { return }
            guard let data = try? JSONEncoder().encode(Lease(owner: owner, expiresAt: now.addingTimeInterval(lifetime))),
                  (try? data.write(to: file, options: FolioGroup.protection)) != nil else { return }
            isMine = true
        }
        return isMine
    }

    func release(_ key: String, owner: String) {
        coordinate(key) { file in
            if read(file)?.owner == owner { try? FileManager.default.removeItem(at: file) }
        }
    }

    private func read(_ file: URL) -> Lease? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Lease.self, from: data)
    }

    private func coordinate(_ key: String, _ work: (URL) -> Void) {
        guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil else { return }
        let file = folder.appending(path: key + ".lock", directoryHint: .notDirectory)
        NSFileCoordinator().coordinate(writingItemAt: file, options: .forReplacing, error: nil, byAccessor: work)
    }
}

/// 同一进程里的补传排队执行，避免两轮同时发送同一条。
actor OutboxCourier {
    private struct Trip: Sendable {
        let cancel: @Sendable () -> Void
        let finished: @Sendable () async -> Void
    }

    static let shared = OutboxCourier()
    /// 附件传得慢，另排一队，不挡文字记录和提醒动作。
    static let attachments = OutboxCourier()

    private var last: Trip?
    private var running: [UUID: Trip] = [:]

    func flush(_ outbox: CaptureOutbox = .shared, using sender: some CaptureSending, workspace: String) async -> CaptureOutbox.Report {
        await run { await outbox.flush(using: sender, workspace: workspace) }
    }

    func run<Report: Sendable>(_ work: @escaping @Sendable () async -> Report) async -> Report {
        let previous = last
        let task = Task { () -> Report in
            await previous?.finished()
            return await work()
        }
        let id = UUID(), trip = Trip(cancel: { task.cancel() }, finished: { _ = await task.value })
        last = trip
        running[id] = trip
        defer { running[id] = nil }
        return await task.value
    }

    /// 换工作区时停掉还在发的，没发完的留在磁盘上。
    func stop() async {
        let trips = Array(running.values)
        trips.forEach { $0.cancel() }
        for trip in trips { await trip.finished() }
    }
}

/// 一条记录一个 JSON 文件的目录。解不开的移到旁边的 Damaged，不删。
struct RecordFolder<Record: Codable & Identifiable & Sendable>: Sendable where Record.ID == String {
    let folder: URL

    func save(_ record: Record) throws {
        try JSONEncoder().encode(record).write(to: location(record.id), options: FolioGroup.protection)
    }

    func load(_ id: String) -> Record? {
        guard let file = try? location(id), let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Record.self, from: data)
    }

    func remove(_ id: String) {
        guard let file = try? location(id) else { return }
        try? FileManager.default.removeItem(at: file)
    }

    func all() -> [Record] {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "json" }.compactMap { file -> Record? in
            // 读不到多半是设备还没解锁过，文件留在原处，下次再读。
            guard let data = try? Data(contentsOf: file) else { return nil }
            if let record = try? JSONDecoder().decode(Record.self, from: data) { return record }
            let damaged = folder.deletingLastPathComponent().appending(path: "Damaged", directoryHint: .isDirectory)
            try? FileManager.default.createDirectory(at: damaged, withIntermediateDirectories: true)
            let name = "\(file.deletingPathExtension().lastPathComponent)-\(UUID().uuidString.prefix(8)).json"
            try? FileManager.default.moveItem(at: file, to: damaged.appending(path: name, directoryHint: .notDirectory))
            return nil
        }
    }

    private func location(_ id: String) throws -> URL {
        guard DeepLink.isIdentifier(id) else { throw CocoaError(.fileWriteInvalidFileName) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.appending(path: id + ".json", directoryHint: .notDirectory)
    }
}
