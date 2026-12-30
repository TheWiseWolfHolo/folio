import Foundation
import Network
import Observation
import UIKit
import WidgetKit

enum AppTab: Hashable { case today, inbox, vault, agent, search }

struct CaptureSeed: Equatable {
    var dictate = false
    var target: CaptureTarget?
}

enum AppSheet: Identifiable, Equatable {
    case capture(CaptureSeed), item(String), security

    var id: String {
        switch self {
        case .capture: "capture"
        case .item(let id): "item-" + id
        case .security: "security"
        }
    }
}

/// 顶部的回执胶囊。
struct Receipt: Identifiable {
    enum Tone { case done, waiting, problem }

    let id = UUID()
    let text: String
    let tone: Tone
    let undo: (@MainActor () async -> Void)?
}

/// 全 App 共用的工作区状态。改动先反映到界面，再等服务端确认，没成功就退回去并说明原因。
@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    private(set) var credential: DeviceCredential?
    private(set) var snapshot: WorkspaceSnapshot?
    private(set) var items: [FolioItem] = []
    private(set) var captures: [RawCapture] = []
    private(set) var syncedAt: Date?
    private(set) var isRefreshing = false
    private(set) var problem: FolioAPIError?
    private(set) var realtime = RealtimeClient.State.off
    private(set) var pendingCaptures: [QueuedCapture] = []
    private(set) var rejectedCaptures: [QueuedCapture] = []
    /// 属于其他工作区、留在手机里的记录数，按地址统计。
    private(set) var foreignCaptures: [String: Int] = [:]
    private(set) var damagedCaptures = 0
    /// 每次配对或解除配对加一。请求回来时号码变了，结果就作废。
    private(set) var epoch = 0
    private(set) var busy: Set<String> = []

    var tab = AppTab.today
    var sheet: AppSheet?
    var isFocusPresented = false
    var receipt: Receipt?
    var pairRequest: PairingLink?
    var pairProblem: String?

    let gate = BiometricGate()
    let updates = UpdateCenter()

    @ObservationIgnored private let cache = SnapshotFile<CachedWorkspace>(
        file: URL.applicationSupportDirectory.appending(path: "Workspace/snapshot.json"),
        options: [.atomic, .completeFileProtection])
    @ObservationIgnored private let socket = RealtimeClient()
    @ObservationIgnored private var polling: Task<Void, Never>?
    @ObservationIgnored private var connecting: Task<Void, Never>?
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var isOnline = true
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var wantsRefresh = false
    @ObservationIgnored private var syncDelay: Task<Void, Never>?
    @ObservationIgnored private var changes = 0
    @ObservationIgnored private var changesInFlight = 0
    @ObservationIgnored private var awaiting: Set<String> = []
    @ObservationIgnored private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    @ObservationIgnored private var flushes = 0
    @ObservationIgnored private var fileWork: Task<Void, Never>?

    private init() {
        credential = KeychainVault.load()
        if let credential, CredentialMirror.shared.load() != credential { try? CredentialMirror.shared.save(credential) }
        reloadOutbox()
        network.pathUpdateHandler = { path in
            let online = path.status == .satisfied
            Task { @MainActor in AppModel.shared.networkChanged(online) }
        }
        network.start(queue: DispatchQueue(label: "dev.holo.folio.network"))
    }

    var api: FolioAPI? { credential.map { FolioAPI($0) } }
    var settings: WorkspaceSettings? { snapshot?.settings }
    var availableUpdate: FolioReleaseManifest? { updates.available }
    var mode: FocusMode { settings?.focusMode ?? .standard }
    var lists: [ListBucket] { snapshot?.lists ?? [] }
    var rawCaptures: [RawCapture] { captures.filter { $0.triageState == .raw } }
    var proposals: [ChangeProposal] { (snapshot?.pendingProposals ?? []).filter { $0.status == .pending } }

    func item(_ id: String?) -> FolioItem? { id.flatMap { id in items.first { $0.id == id } } }
    func isMasked(_ item: FolioItem) -> Bool { item.isPrivate && !gate.isOpen }
    func isMasked(_ capture: RawCapture) -> Bool { capture.isPrivate && !gate.isOpen }
    /// 当前看得见的条目上的标签。
    var visibleTags: [String] { Privacy.tags(in: items, includesPrivate: gate.isOpen, lists: gate.isOpen ? [] : lists) }
    func title(of item: FolioItem) -> String { isMasked(item) ? "私密事项" : item.title }

    // MARK: 生命周期

    func activate() async {
        isActive = true
        // 冷启动时如果设备还没解锁过，钥匙串读不到，前台时补读一次。
        if credential == nil { credential = KeychainVault.load() }
        if let session = FocusController.shared.session, session.workspace != credential?.workspace { FocusController.shared.end() }
        guard let credential else { return }
        reloadOutbox()
        if snapshot == nil {
            let cache = self.cache, started = epoch
            let saved = await Task.detached { cache.load() }.value
            guard started == epoch else { return }
            if snapshot == nil, let saved, saved.server == credential.server { show(saved) }
        }
        connect()
        if let api { Task { await updates.checkQuietly(api) } }
        FocusController.shared.resume()
        await flush()
        await refresh()
    }

    func deactivate() {
        isActive = false
        gate.lock()
        disconnect()
        if !pendingCaptures.isEmpty { Task { await flush() } }
    }

    private func networkChanged(_ online: Bool) {
        defer { isOnline = online }
        guard online, !isOnline, isActive, credential != nil else { return }
        connect()
        Task {
            await flush()
            await refresh()
        }
    }

    /// 先问服务端支持哪种方式。没有 WebSocket 的部署改成定时同步，不反复重连。
    private func connect() {
        guard isActive, connecting == nil, polling == nil, let api else { return }
        connecting = Task {
            let mode = (try? await api.authStatus())?.realtimeMode ?? .ws
            guard !Task.isCancelled else { return }
            connecting = nil
            guard isActive else { return }
            if mode == .ws { openSocket() } else { startPolling() }
        }
    }

    private func disconnect() {
        connecting?.cancel()
        connecting = nil
        polling?.cancel()
        polling = nil
        socket.stop()
        realtime = .off
    }

    private func startPolling() {
        guard polling == nil else { return }
        realtime = .polling
        polling = Task {
            while true {
                try? await Task.sleep(for: .seconds(30))
                guard !Task.isCancelled else { return }
                await refresh()
            }
        }
    }

    private func openSocket() {
        guard let request = api?.realtimeRequest else { return }
        socket.start(request, onState: { [weak self] state in
            guard let self else { return }
            self.realtime = state
            // 断线期间的变更不会补推，连上后主动取一次。
            if state == .live { self.scheduleRefresh() }
            if state == .polling { self.startPolling() }
        }, onSync: { [weak self] payload in
            guard let self, payload.rev != self.snapshot?.rev else { return }
            self.scheduleRefresh()
        })
    }

    private func scheduleRefresh() {
        syncDelay?.cancel()
        syncDelay = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await refresh()
        }
    }

    // MARK: 配对

    /// 确认令牌有本人权限后才保存。
    func pair(_ link: PairingLink) async throws {
        let status = try await FolioAPI(server: link.server, token: link.token).authStatus()
        guard status.authenticated else { throw PairingFailure.rejected }
        guard status.ownerAccess else { throw PairingFailure.notOwner }
        let previous = credential
        let next = DeviceCredential(server: link.server, token: link.token, displayName: status.displayName, pairedAt: Date())
        do {
            try KeychainVault.save(next)
            try CredentialMirror.shared.save(next)
        } catch {
            // 只存成一半时两处都退回原来的配对，不留下界面上看不到的凭证。
            restore(previous)
            throw PairingFailure.storage
        }
        credential = next
        await leaveWorkspace()
        reloadOutbox()
        await activate()
    }

    /// 只清这台手机上的凭证和缓存，没送达的记录保留。
    func unpair(revoking: Bool) async throws {
        if revoking, let api, let keyId = credential?.keyId {
            // 401 说明令牌已经失效，直接接着清本机。
            do { try await api.revokeToken(keyId) } catch let error as FolioAPIError where error.isUnauthorized {}
        }
        do {
            try CredentialMirror.shared.clear()
            try KeychainVault.clear()
        } catch {
            // 清一半等于没清，下次启动又会连上，所以退回去并告诉本人。
            restore(credential)
            throw PairingFailure.notCleared
        }
        credential = nil
        await leaveWorkspace()
        reloadOutbox()
    }

    private func restore(_ previous: DeviceCredential?) {
        if let previous {
            try? KeychainVault.save(previous)
            try? CredentialMirror.shared.save(previous)
        } else {
            try? KeychainVault.clear()
            try? CredentialMirror.shared.clear()
        }
    }

    /// 离开当前工作区。上锁、停掉计时和路上的请求，界面状态全部归零。
    /// 没送达的记录和草稿按工作区分开存着，不删也不会发到别处。
    private func leaveWorkspace() async {
        epoch += 1
        gate.lock()
        FocusController.shared.end()
        disconnect()
        updates.reset()
        refreshTask?.cancel()
        refreshTask = nil
        syncDelay?.cancel()
        wantsRefresh = false
        isRefreshing = false
        busy = []
        awaiting = []
        receipt = nil
        sheet = nil
        isFocusPresented = false
        tab = .today
        clearWorkspace()
        await OutboxCourier.shared.stop()
    }

    private func clearWorkspace() {
        snapshot = nil
        items = []
        captures = []
        syncedAt = nil
        problem = nil
        writeFiles { [cache = self.cache] in
            cache.clear()
            SharedFiles.glance.clear()
            WidgetCenter.shared.reloadAllTimelines()
        }
    }

    /// 缓存的读写按顺序在后台做。解除配对时的清除排在最后，不会被晚到的旧快照重新写回来。
    private func writeFiles(_ work: @escaping @Sendable () -> Void) {
        let previous = fileWork
        fileWork = Task.detached(priority: .utility) {
            await previous?.value
            work()
        }
    }

    // MARK: 同步

    func refresh() async {
        guard credential != nil else { return }
        wantsRefresh = true
        if let refreshTask { return await refreshTask.value }
        let started = epoch
        let task = Task {
            isRefreshing = true
            while wantsRefresh, started == epoch {
                wantsRefresh = false
                await load()
            }
            guard started == epoch else { return }
            isRefreshing = false
            refreshTask = nil
        }
        refreshTask = task
        await task.value
    }

    private func load() async {
        guard let credential, let api else { return }
        let before = changes, started = epoch
        do {
            let fresh = try await api.snapshot()
            let extra = try await (fresh.allItems.count >= 200 ? api.activeItems() : [])
            guard started == epoch else { return }
            problem = nil
            // 取快照期间本机又改了东西，这份可能是旧的。改动结束时会再取一次。
            guard changes == before, changesInFlight == 0 else { return }
            let saved = CachedWorkspace(server: credential.server, snapshot: fresh, extraItems: extra, savedAt: Date())
            show(saved)
            persist(saved)
        } catch let error as FolioAPIError {
            guard started == epoch else { return }
            problem = error
            if error.isUnauthorized { disconnect() }
        } catch {}
    }

    private func show(_ saved: CachedWorkspace) {
        snapshot = saved.snapshot
        items = saved.snapshot.mergedItems(extra: saved.extraItems)
        captures = saved.snapshot.mergedCaptures().sorted { $0.receiptNo > $1.receiptNo }
        syncedAt = saved.savedAt
        verifyFocus()
    }

    /// 正在专注的条目可能在别处转成了私密，或者已经不在工作区里。
    private func verifyFocus() {
        FocusController.shared.verify(against: item(FocusController.shared.session?.itemId))
    }

    private func persist(_ saved: CachedWorkspace) {
        let glance = Glance(saved.snapshot)
        writeFiles { [cache = self.cache] in
            // 目录已排除在备份之外，快照里有解密后的私密内容。
            try? cache.save(saved)
            var previous = SharedFiles.glance.load()
            previous?.savedAt = glance.savedAt
            try? SharedFiles.glance.save(glance)
            if previous != glance { WidgetCenter.shared.reloadAllTimelines() }
        }
    }

    // MARK: 记录

    /// 落盘成功就返回，网络上的事在后台做。写不进磁盘时抛错，输入留在界面上。
    func capture(_ capture: QueuedCapture) throws {
        try CaptureOutbox.shared.enqueue(capture, workspace: credential?.workspace)
        awaiting.insert(capture.idempotencyKey)
        reloadOutbox()
        Task { await flush() }
    }

    func flush() async {
        guard let api, let workspace = credential?.workspace else { return }
        reloadOutbox()
        guard !pendingCaptures.isEmpty else { return }
        let started = epoch
        beginBackgroundTime()
        flushes += 1
        let report = await OutboxCourier.shared.flush(using: api, workspace: workspace)
        flushes -= 1
        if flushes == 0 { endBackgroundTime() }
        guard started == epoch else { return }
        reloadOutbox()
        announce(report)
        if !report.delivered.isEmpty { await refresh() }
    }

    /// 切到后台时向系统多要几秒把队列发完。时间用完也没关系，记录都在磁盘上。
    private func beginBackgroundTime() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "flush-outbox") {
            Task { @MainActor in AppModel.shared.endBackgroundTime() }
        }
    }

    private func endBackgroundTime() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    func retryRejected(_ capture: QueuedCapture) {
        do { try CaptureOutbox.shared.retryRejected(capture.idempotencyKey) } catch { return say("手机存储写不进去，没能重试", .problem) }
        awaiting.insert(capture.idempotencyKey)
        reloadOutbox()
        Task { await flush() }
    }

    func discardRejected(_ capture: QueuedCapture) {
        CaptureOutbox.shared.discardRejected(capture.idempotencyKey)
        reloadOutbox()
    }

    private func reloadOutbox() {
        let outbox = CaptureOutbox.shared, workspace = credential?.workspace
        pendingCaptures = outbox.pending(for: workspace)
        rejectedCaptures = outbox.rejected(for: workspace)
        foreignCaptures = outbox.foreign(to: workspace)
        damagedCaptures = outbox.damagedCount
    }

    private func announce(_ report: CaptureOutbox.Report) {
        // 这一轮没轮到的留给下一轮报告，除非已经停下来了。
        let mine = report.stoppedBy == nil
            ? awaiting.filter { report.delivered[$0] != nil || report.rejected[$0] != nil } : awaiting
        awaiting.subtract(mine)
        if let delivery = mine.compactMap({ report.delivered[$0] }).first {
            let number = delivery.receiptNo.map { "#" + String(format: "%03d", $0) + " " } ?? ""
            switch delivery.triage {
            case .none: say(number + "已存进收件箱", .done)
            case .done(let runId, _):
                say(number + "已排好", .done) { [weak self] in await self?.undoTriage(runId: runId) }
            case .alreadyTriaged: say(number + "原文已存，之前已经整理过", .done)
            case .refused(let reason): say(number + "原文已存，没排进待办：" + reason, .problem)
            }
        } else if let reason = mine.compactMap({ report.rejected[$0] }).first {
            say("服务器没收下：\(reason)。原文在收件箱的「未送达」里", .problem)
        } else if !mine.isEmpty, report.stoppedBy != nil {
            say("已存在手机里，联网后自动补传", .waiting)
        } else if !report.delivered.isEmpty {
            say("补传了 \(report.delivered.count) 条记录", .done)
        }
    }

    func triage(_ capture: RawCapture, to horizon: Horizon) async {
        let hints = CaptureHints(capture.rawText)
        let kind: ItemKind = horizon == .vault ? ([.link, .clip, .file].contains(capture.kind) ? .reference : .idea) : .task
        let visibility: Visibility = capture.isPrivate || hints.isPrivate ? .restricted : .standard
        // 撤销后可以再整理一次，所以每次都用新的幂等键。
        let item = TriageSpec.item(text: capture.rawText, title: hints.text, horizon: horizon, kind: kind,
                                   visibility: visibility, effortMin: hints.effortMin, tags: hints.tags,
                                   idempotencyKey: "ios-" + UUID().uuidString.lowercased())
        await settle(capture, state: .triaged, items: [item], done: "\(capture.receiptLabel) 已放进\(horizon.label)")
    }

    func park(_ capture: RawCapture) async {
        await settle(capture, state: .parked, items: [], done: "\(capture.receiptLabel) 已归档")
    }

    private func settle(_ capture: RawCapture, state: TriageState, items: [JSONValue], done: String) async {
        guard let api, busy.insert(capture.id).inserted else { return }
        mark(capture.id, as: state)
        let result = await change { try await api.triage(capture.id, state: state, items: items) }
        if result != nil { busy.remove(capture.id) }
        switch result {
        case nil: return
        case .success(let reply):
            for item in reply.createdItems { replace(item) }
            Haptics.success()
            say(done, .done) { [weak self] in
                await self?.undoTriage(runId: reply.runId)
            }
        case .failure(let error):
            mark(capture.id, as: capture.triageState)
            fail(error)
        }
    }

    /// 后来改过的条目由服务端判断并保留，这里只如实转告。
    private func undoTriage(runId: String) async {
        guard let api, let result = await change({ try await api.rollback(runId) }) else { return }
        report(result)
    }

    private func report(_ result: Result<RollbackResult, Error>) {
        switch result {
        case .success(let reply):
            Haptics.success()
            say(reply.summary, reply.skippedConflicts.isEmpty ? .done : .problem)
        case .failure(let error): fail(error)
        }
    }

    private func mark(_ captureId: String, as state: TriageState) {
        guard let index = captures.firstIndex(where: { $0.id == captureId }) else { return }
        captures[index].triageState = state
    }

    // MARK: 条目

    func setStatus(_ item: FolioItem, _ status: ItemStatus) async {
        guard let saved = await update(item, patch: ItemPatch(status: status), local: {
            $0.status = status
            $0.completedAt = status == .done ? WireDate.string(from: Date()) : nil
        }) else { return }
        if status == .done { Haptics.success() } else { Haptics.tap() }
        let previous = item.status
        let text = switch status {
        case .done: "已完成"
        case .archived: "已归档"
        case .wontDo: "这件不做了"
        case .active: "正在进行"
        default: "已重新打开"
        }
        say(text, .done) { [weak self] in
            await self?.update(saved, patch: ItemPatch(status: previous)) { $0.status = previous }
        }
    }

    func move(_ item: FolioItem, to horizon: Horizon) async {
        guard let saved = await update(item, patch: ItemPatch(horizon: horizon), local: { $0.horizon = horizon }) else { return }
        Haptics.tap()
        let previous = item.horizon
        say(horizon == .now ? "现在就做这件" : "已移到\(horizon.label)", .done) { [weak self] in
            await self?.update(saved, patch: ItemPatch(horizon: previous)) { $0.horizon = previous }
        }
    }

    /// 只动一个字段的操作。别处刚改过同一处时不覆盖，换成最新内容并说明。
    @discardableResult
    private func update(_ item: FolioItem, patch: ItemPatch, local: (inout FolioItem) -> Void) async -> FolioItem? {
        guard let api, busy.insert(item.id).inserted else { return nil }
        let original = self.item(item.id) ?? item
        var next = original
        local(&next)
        replace(next)
        guard let result = await change({ try await api.apply(patch, to: item) }) else { return nil }
        busy.remove(item.id)
        switch result {
        case .success(.saved(let saved)):
            replace(saved)
            return saved
        case .success(.superseded(let latest)):
            replace(latest)
            Haptics.warning()
            say("别处刚把它改成了「\(latest.status.isClosed ? latest.status.label : latest.horizon.label)」，这次没有覆盖", .problem)
            return nil
        case .failure(let error):
            replace(original)
            fail(error)
            return nil
        }
    }

    /// 详情页保存。冲突交给调用方处理，不在这里吞掉。
    func save(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem {
        guard let api else { throw FolioAPIError.notPaired }
        guard let result = await change({ try await api.updateItem(id, patch: patch, etag: etag) }) else { throw CancellationError() }
        let saved = try result.get()
        replace(saved)
        return saved
    }

    func fetch(_ id: String) async throws -> FolioItem {
        guard let api else { throw FolioAPIError.notPaired }
        let started = epoch
        let latest = try await api.item(id)
        guard started == epoch else { throw CancellationError() }
        if changesInFlight == 0 { replace(latest) }
        return latest
    }

    func setStep(_ step: MicroStep, isDone: Bool? = nil, acceptance: AcceptanceState? = nil) async -> FolioItem? {
        guard let api, busy.insert(step.id).inserted else { return nil }
        let original = item(step.itemId)
        if var next = original, let index = next.steps?.firstIndex(where: { $0.id == step.id }) {
            if let isDone { next.steps?[index].isDone = isDone }
            if let acceptance { next.steps?[index].acceptanceState = acceptance }
            replace(next)
        }
        guard let result = await change({ try await api.updateStep(step, isDone: isDone, acceptance: acceptance) }) else { return nil }
        busy.remove(step.id)
        switch result {
        case .success(let saved):
            Haptics.tap()
            replace(saved)
            return saved
        case .failure(let error):
            if let original { replace(original) }
            fail(error)
            return nil
        }
    }

    func addStep(_ title: String, to itemId: String, isStarter: Bool) async -> FolioItem? {
        guard let api else { return nil }
        switch await change({ try await api.addStep(to: itemId, title: title, isStarter: isStarter) }) {
        case nil: return nil
        case .success(let saved):
            replace(saved)
            return saved
        case .failure(let error):
            fail(error)
            return nil
        }
    }

    private func replace(_ item: FolioItem) {
        if let index = items.firstIndex(where: { $0.id == item.id }) { items[index] = item } else { items.insert(item, at: 0) }
        if FocusController.shared.session?.itemId == item.id { verifyFocus() }
    }

    // MARK: Agent 与设置

    func resolve(_ proposal: ChangeProposal, approve: Bool) async {
        guard let api, busy.insert(proposal.id).inserted else { return }
        guard let result = await change({
            if approve { try await api.approve(proposal.id) } else { try await api.reject(proposal.id) }
        }) else { return }
        busy.remove(proposal.id)
        if case .success = result { snapshot?.pendingProposals.removeAll { $0.id == proposal.id } }
        finish(result, done: approve ? "已按建议修改" : "已拒绝，内容没有变")
    }

    func rollback(_ run: AgentRunSummary) async {
        guard let api, busy.insert(run.runId).inserted,
              let result = await change({ try await api.rollback(run.runId) }) else { return }
        busy.remove(run.runId)
        report(result)
    }

    func setMode(_ mode: FocusMode) async {
        await updateSettings(["focusMode": .string(mode.rawValue)]) { $0.focusMode = mode }
    }

    func setCapacity(_ limit: Int) async {
        await updateSettings(["todayCapacityLimit": .number(Double(limit))]) { $0.todayCapacityLimit = limit }
    }

    func setAgentWrites(_ enabled: Bool) async {
        await updateSettings(["agentWritesEnabled": .bool(enabled)]) { $0.agentWritesEnabled = enabled }
    }

    private func updateSettings(_ patch: [String: JSONValue], local: (inout WorkspaceSettings) -> Void) async {
        guard let api, let original = snapshot?.settings else { return }
        var next = original
        local(&next)
        snapshot?.settings = next
        switch await change({ try await api.updateSettings(patch) }) {
        case nil: return
        case .success(let saved): snapshot?.settings = saved
        case .failure(let error):
            snapshot?.settings = original
            fail(error)
        }
    }

    // MARK: 专注

    func startFocus(_ item: FolioItem?, minutes: Int? = nil) {
        guard let workspace = credential?.workspace else { return }
        FocusController.shared.begin(item, minutes: minutes ?? item?.effortMin ?? 25, workspace: workspace)
        Haptics.tap()
        showFocus()
    }

    /// 快捷指令入口。已经在专注时只打开界面，不重置正在走的计时。
    func startFocusOnTopItem(minutes: Int) {
        guard let workspace = credential?.workspace else { return }
        if FocusController.shared.session == nil {
            FocusController.shared.begin(TodayPlan.essentials(TodayPlan.open(items)).first, minutes: minutes, workspace: workspace)
        }
        showFocus()
    }

    func completeFocusedItem() async {
        let itemId = FocusController.shared.session?.itemId
        FocusController.shared.end()
        isFocusPresented = false
        guard let itemId else { return Haptics.success() }
        if let item = item(itemId) {
            await setStatus(item, .done)
        } else {
            // 从锁屏唤起时工作区可能还没加载。
            do { try await HeadlessActions.setDone(true, itemId: itemId, using: HeadlessActions.api()) } catch { fail(error) }
        }
    }

    // MARK: 打开

    func open(_ link: DeepLink) {
        switch link {
        case .pair(let request): pairRequest = request
        case .badPair(let failure): pairProblem = failure.message
        case .capture: present(.capture(CaptureSeed()))
        case .focus:
            guard credential != nil else { return }
            if FocusController.shared.session != nil { return showFocus() }
            sheet = nil
            tab = .today
        case .inbox:
            sheet = nil
            isFocusPresented = false
            tab = .inbox
        case .item(let id): present(.item(id))
        }
    }

    func present(_ next: AppSheet) {
        guard credential != nil else { return }
        guard isFocusPresented else { return sheet = next }
        isFocusPresented = false
        afterDismissal { $0.sheet = next }
    }

    private func showFocus() {
        guard sheet != nil else { return isFocusPresented = true }
        sheet = nil
        afterDismissal { $0.isFocusPresented = true }
    }

    /// 一层还在收起时弹另一层会被系统丢掉，等收起动画走完。
    private func afterDismissal(_ show: @escaping @MainActor (AppModel) -> Void) {
        Task {
            try? await Task.sleep(for: .milliseconds(500))
            show(self)
        }
    }

    // MARK: 回执

    func say(_ text: String, _ tone: Receipt.Tone, undo: (@MainActor () async -> Void)? = nil) {
        receipt = Receipt(text: text, tone: tone, undo: undo)
    }

    func fail(_ error: Error) {
        if error is CancellationError { return }
        Haptics.warning()
        say(FolioAPIError.message(for: error), .problem)
    }

    private func finish(_ result: Result<Void, Error>, done: String) {
        switch result {
        case .success:
            Haptics.success()
            say(done, .done)
        case .failure(let error): fail(error)
        }
    }

    /// 所有写操作都经过这里。进行期间不让旧快照盖掉界面，结束后统一取一次最新。
    /// 期间换了工作区就返回空，调用方不能再碰界面上的数据。
    private func change<T>(_ work: () async throws -> T) async -> Result<T, Error>? {
        let started = epoch
        changes += 1
        changesInFlight += 1
        let result: Result<T, Error>
        do { result = .success(try await work()) } catch { result = .failure(error) }
        changesInFlight -= 1
        guard started == epoch else { return nil }
        scheduleRefresh()
        return result
    }
}

struct CachedWorkspace: Codable, Sendable {
    let server: URL
    let snapshot: WorkspaceSnapshot
    let extraItems: [FolioItem]
    let savedAt: Date
}

enum PairingFailure: Error {
    case rejected, notOwner, storage, notCleared

    var message: String {
        switch self {
        case .rejected: "服务器不认这枚令牌，可能已经停用"
        case .notOwner: "这枚令牌没有本人权限，请在网页创建「个人设备」令牌"
        case .storage: "凭证存不进钥匙串，重启手机后再试"
        case .notCleared: "这台手机上的凭证没清掉，配对还在"
        }
    }

    static func message(for error: Error) -> String {
        (error as? PairingFailure)?.message ?? (error as? PairingLink.Failure)?.message ?? FolioAPIError.message(for: error)
    }
}
