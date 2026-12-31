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
    case capture(CaptureSeed), item(String), renew(String), security

    var id: String {
        switch self {
        case .capture: "capture"
        case .item(let id): "item-" + id
        case .renew(let id): "renew-" + id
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

/// 只保留最近一次请求的账页。上锁后即使马上解锁，也不能接收上锁前的回应。
struct BillingSession {
    private(set) var summary: BillingSummaryResponse?
    private(set) var problem: String?
    private(set) var wipes = 0
    private var request = 0

    mutating func begin(days: Int) -> Int {
        request += 1
        if summary?.windowDays != days { summary = nil }
        problem = nil
        return request
    }

    mutating func receive(_ result: Result<BillingSummaryResponse, Error>, for read: Int) {
        guard read == request else { return }
        switch result {
        case .success(let latest): summary = latest
        case .failure(let error): problem = FolioAPIError.message(for: error)
        }
    }

    mutating func clear() {
        request += 1
        wipes += 1
        summary = nil
        problem = nil
    }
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
    private(set) var pendingAttachments: [QueuedAttachment] = []
    private(set) var rejectedAttachments: [QueuedAttachment] = []
    /// 附件传不上去的原因，成功一次就清掉。
    private(set) var attachmentProblem: String?
    /// 正在上传的附件和已送出的比例。
    private(set) var uploads: [String: Double] = [:]
    /// 队列正在往外发。
    var isFlushing: Bool { flushing > 0 }
    private var flushing = 0
    /// 附件有增减就加一，打开着的详情页据此重取。
    private(set) var attachmentChanges = 0
    /// 接下来的日程。标题属于哪条私密条目由 `item(_:)` 判断，上锁时界面遮住。
    private(set) var agenda: AgendaResponse?
    private(set) var agendaProblem: String?
    private(set) var agendaWipes = 0
    /// 续费账页，只在内存里。上锁、退到后台、解除配对、换工作区都当场清空。
    private var billingSession = BillingSession()
    var billing: BillingSummaryResponse? { billingSession.summary }
    var billingProblem: String? { billingSession.problem }
    var billingWipes: Int { billingSession.wipes }
    @ObservationIgnored weak var editor: InspectorDraft?
    /// 每次配对或解除配对加一。请求回来时号码变了，结果就作废。
    private(set) var epoch = 0
    enum ProposalAction: Equatable { case approving, rejecting }
    private(set) var busy: Set<String> = []
    private(set) var proposalAction: [String: ProposalAction] = [:]
    /// 在后台时不取附件，免得刚清掉又下回来。
    private(set) var isActive = false

    var tab = AppTab.today
    var sheet: AppSheet?
    var isFocusPresented = false
    var receipt: Receipt?
    var pairRequest: PairingLink?
    var pairProblem: String?
    /// 外部链接要切走页面时递增，让带着未保存编辑的表单走原本的确认流程，不直接丢内容。
    var sheetClosePrompt = 0
    /// 按每个表单实例独立登记的未保存标记，避免同一条目多次打开时 `onDisappear` 错清标记。
    @ObservationIgnored private var unsavedSheetTokens: Set<UUID> = []

    var hasUnsavedSheet: Bool { sheet != nil && !unsavedSheetTokens.isEmpty }

    func setSheetUnsaved(_ token: UUID, dirty: Bool) {
        if dirty { unsavedSheetTokens.insert(token) } else { unsavedSheetTokens.remove(token) }
    }

    let gate = BiometricGate()
    let updates = UpdateCenter()
    let vault = AttachmentVault()
    let reminders = ReminderScheduler()

    @ObservationIgnored private let cache = SnapshotFile<CachedWorkspace>(
        file: URL.applicationSupportDirectory.appending(path: "Workspace/snapshot.json"),
        options: [.atomic, .completeFileProtection])
    @ObservationIgnored private let socket = RealtimeClient()
    @ObservationIgnored private var polling: Task<Void, Never>?
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var link: NetworkLink?
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var wantsRefresh = false
    @ObservationIgnored private var syncDelay: Task<Void, Never>?
    /// 等工作区的下一天。
    @ObservationIgnored private var dayTurn: Task<Void, Never>?
    /// 内存里这份快照的 ETag。
    @ObservationIgnored private var snapshotTag: String?
    /// 每次服务端返回新快照或切换工作区时递增，拦截晚到的旧单条 GET 覆盖新状态。
    @ObservationIgnored private var snapshotGeneration = 0
    /// 正在转私密的条目，在服务端确认前已按私密处理，防止附件趁空档写进公开缓存。
    @ObservationIgnored private var sealingItemIds: Set<String> = []
    @ObservationIgnored private var convertingAttachmentsForItems: Set<String> = []
    /// 冷启动队列早于快照返回、因父条目未知而临时遮蔽过文件名，快照到达后补读一次恢复已确认公开的附件名。
    @ObservationIgnored private var hasProvisionallyMaskedOutbox = false
    /// 内存里的快照遮掉了附件名，解锁后要整份重取才拿得回来。
    @ObservationIgnored private var isSnapshotConcealed = false
    /// 回到前台时最后统一核对一次提醒，中间取到快照先不核对。
    @ObservationIgnored private var holdsReminderSync = false
    @ObservationIgnored private var outboxReads = 0
    @ObservationIgnored private var outboxShown = 0
    @ObservationIgnored private var changes = 0
    @ObservationIgnored private var changesInFlight = 0
    @ObservationIgnored private var awaiting: Set<String> = []
    @ObservationIgnored private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    @ObservationIgnored private var flushes = 0
    @ObservationIgnored private var fileWork: Task<Void, Never>?
    /// 刚撤回提醒但写入结果不确定（如超时/5xx）的条目。
    /// 内存集合只在确认最新条目已替换内存后移除；磁盘集合按单调版本号登记，只有新快照真正写盘成功且版本号未变时才清除。
    @ObservationIgnored private var unverifiedReminderIds: Set<String> = []
    @ObservationIgnored private var persistedUnverifiedReminderIds: [String: Int] = [:]
    @ObservationIgnored private var unverifiedRevision = 0
    @ObservationIgnored private var unverifiedLoadedWorkspace: String?

    private init() {
        credential = KeychainVault.load()
        gate.onLock = { [weak self] in
            guard let self else { return }
            self.billingSession.clear()
            self.clearAgenda()
            self.editor?.conceal(in: self.snapshot, current: self.item(self.editor?.draft?.base.id))
            self.concealAttachments()
        }
        gate.onUnlock = { [weak self] in
            guard let self else { return }
            Task { await self.reloadOutbox() }
            self.scheduleRefresh()
        }
        if let credential, CredentialMirror.shared.load() != credential { try? CredentialMirror.shared.save(credential) }
        network.pathUpdateHandler = { path in
            let link = NetworkLink(path)
            Task { @MainActor in AppModel.shared.networkChanged(link) }
        }
        network.start(queue: DispatchQueue(label: "dev.holo.folio.network"))
    }

    var api: FolioAPI? { credential.map { FolioAPI($0) } }
    var settings: WorkspaceSettings? { snapshot?.settings }
    var availableUpdate: FolioReleaseManifest? { updates.available }
    var mode: FocusMode { settings?.focusMode ?? .standard }
    /// 含已隐藏的，查名称和图标用。
    var lists: [ListBucket] { snapshot?.lists ?? [] }
    var activeLists: [ListBucket] { lists.filter { !$0.isArchived } }
    var listGroups: [ListGroup] { snapshot?.listGroups ?? [] }
    var directory: ListDirectory { ListDirectory(lists: lists, groups: listGroups) }
    /// 没排进今日、但日子到了的。
    var dueToday: [FolioItem] { TodayPlan.due(snapshot, among: items) }
    /// 数据换了一版或者过了一天就变，日程和账页据此重取。
    var dataRevision: String { "\(snapshot?.rev ?? 0)@\(snapshot?.workspaceDate ?? "")" }
    var agendaReloadKey: String { "\(dataRevision)#\(agendaWipes)#\(isActive ? 1 : 0)#\(gate.isOpen ? 1 : 0)" }
    /// 工作区时区里的今天。
    var today: String { CalendarDay.today(in: zone) }
    var zone: TimeZone { settings?.zone ?? .current }
    var rawCaptures: [RawCapture] { captures.filter { $0.triageState == .raw } }
    var proposals: [ChangeProposal] { (snapshot?.pendingProposals ?? []).filter { $0.status == .pending } }

    func item(_ id: String?) -> FolioItem? { id.flatMap { id in items.first { $0.id == id } } }
    func isMasked(_ item: FolioItem) -> Bool {
        !gate.isOpen && item.isSealed(in: snapshot?.hiddenSlugs ?? [])
    }
    func isMasked(_ capture: RawCapture) -> Bool { capture.isPrivate && !gate.isOpen }
    /// 附件自己、所在条目、来源记录，有一处是私密就遮住。
    func isMasked(_ attachment: AttachmentRecord) -> Bool { !gate.isOpen && isSensitive(attachment) }
    /// 绑定了条目的排队附件在父条目尚未加载确认公开前，上锁时一律按私密遮蔽文件名。
    func isMasked(_ attachment: QueuedAttachment) -> Bool { !gate.isOpen && shouldConcealQueued(attachment) }

    private func isSensitive(_ attachment: AttachmentRecord) -> Bool {
        attachment.isPrivate
            || item(attachment.itemId)?.isPrivate == true
            || attachment.itemId.map(sealingItemIds.contains) == true
            || captures.contains { $0.id == attachment.captureId && $0.isPrivate }
    }

    private func isAttachmentPrivate(_ attachment: QueuedAttachment) -> Bool {
        attachment.isPrivate
            || item(attachment.itemId)?.isPrivate == true
            || attachment.itemId.map(sealingItemIds.contains) == true
    }

    private func isAttachmentParentUnknown(_ attachment: QueuedAttachment) -> Bool {
        guard !isAttachmentPrivate(attachment), let itemId = attachment.itemId else { return false }
        return item(itemId) == nil
    }

    private func shouldConcealQueued(_ attachment: QueuedAttachment) -> Bool {
        isAttachmentPrivate(attachment) || isAttachmentParentUnknown(attachment)
    }

    /// 上锁和切到后台时能不能留着。快照里没有的附件，以后转成私密也发现不了，按私密处理。
    func survivesLock(_ attachment: AttachmentRecord) -> Bool {
        !isSensitive(attachment) && snapshot?.attachments?.contains { $0.id == attachment.id && !$0.isPrivate } == true
    }
    /// 当前看得见的条目上的标签。
    var visibleTags: [String] { Privacy.tags(in: items, includesPrivate: gate.isOpen, lists: gate.isOpen ? [] : lists) }
    func title(of item: FolioItem) -> String { isMasked(item) ? "私密事项" : item.title }

    /// 上着锁或在后台时，受保护条目的账单不进内存。快照还没到、说不清哪些清单受保护时一律不留。
    private func withholdBilling(_ item: FolioItem) -> FolioItem {
        guard !(gate.isOpen && isActive), item.billing != nil else { return item }
        if let snapshot { return item.withholdingBilling(in: snapshot.hiddenSlugs) }
        return item.withoutBilling
    }

    // MARK: 生命周期

    func activate() async {
        isActive = true
        // 冷启动时如果设备还没解锁过，钥匙串读不到，前台时补读一次。
        if credential == nil { credential = KeychainVault.load() }
        if let session = FocusController.shared.session, session.workspace != credential?.workspace { FocusController.shared.end() }
        guard let credential else { return await reloadOutbox() }
        if unverifiedLoadedWorkspace != credential.workspace {
            let savedUnverified = loadUnverifiedReminders(for: credential.workspace)
            unverifiedReminderIds = savedUnverified
            persistedUnverifiedReminderIds = Dictionary(uniqueKeysWithValues: savedUnverified.map { ($0, 0) })
            unverifiedLoadedWorkspace = credential.workspace
        }
        let started = epoch
        holdsReminderSync = true
        FocusController.shared.resume()
        connect()
        if let api { Task { await updates.checkQuietly(api) } }
        // 缓存、队列、最新快照各走各的，谁先到先用谁。附件传多久都不挡后面。
        let restoring = Task { await restoreCache(for: credential) }
        Task { await flush() }
        await deliverReminderActions()
        await refresh()
        await restoring.value
        guard started == epoch else { return }
        holdsReminderSync = false
        await syncReminders(force: true)
    }

    /// 网络先回来就不用缓存了。
    private func restoreCache(for credential: DeviceCredential) async {
        guard snapshot == nil else { return }
        let cache = self.cache, started = epoch
        let saved = await Task.detached(priority: .userInitiated) { cache.load() }.value
        guard started == epoch, snapshot == nil, let saved, saved.server == credential.server else { return }
        show(saved)
        snapshotTag = nil
        isSnapshotConcealed = true
    }

    func deactivate() {
        isActive = false
        gate.lock()
        dayTurn?.cancel()
        disconnect()
        if !pendingCaptures.isEmpty || !pendingAttachments.isEmpty { Task { await flush() } }
    }

    /// 从 Wi-Fi 换到蜂窝时旧连接已经不通，不等心跳超时，当场重连。
    private func networkChanged(_ next: NetworkLink) {
        let previous = link
        link = next
        guard let previous, next.isOnline, next != previous, isActive, credential != nil else { return }
        if polling == nil {
            socket.stop()
            connect()
        }
        Task { await flush() }
        Task {
            let settled = await deliverReminderActions()
            await refresh()
            if settled { await syncReminders(force: true) }
        }
    }

    /// 直接连 WebSocket。服务端不提供时会回 404、426 或 501，那时改成定时同步，不反复重连。
    private func connect() {
        guard isActive, polling == nil else { return }
        openSocket()
    }

    private func disconnect() {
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
            // 每次连上（含首次握手完成）都补一次条件刷新，覆盖快照与建连之间的空档；没变时走 304 几乎无开销。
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
        await reminders.pause()
        // 报不上去也继续换，服务端过了宽限时间会改用 Telegram。
        if let previous { try? await reminders.reportEmpty(to: FolioAPI(previous), workspace: previous.workspace) }
        let next = DeviceCredential(server: link.server, token: link.token, displayName: status.displayName, pairedAt: Date())
        do {
            try KeychainVault.save(next)
            try CredentialMirror.shared.save(next)
        } catch {
            // 只存成一半时两处都退回原来的配对，不留下界面上看不到的凭证。
            restore(previous)
            reminders.resume()
            await syncReminders(force: true)
            throw PairingFailure.storage
        }
        credential = next
        await leaveWorkspace()
        await activate()
    }

    /// 只清这台手机上的凭证和缓存，没送达的记录保留。
    func unpair(revoking: Bool) async throws {
        if let api, let credential {
            await reminders.pause()
            do {
                // 令牌停用之后就报不了了，所以先报空名单。
                try await reminders.reportEmpty(to: api, workspace: credential.workspace)
                if revoking, let keyId = credential.keyId { try await api.revokeToken(keyId) }
            } catch let error as FolioAPIError where error.isUnauthorized {
                // 401 说明令牌已经失效，直接接着清本机。
            } catch where revoking {
                reminders.resume()
                Task { await syncReminders(force: true) }
                throw error
            } catch {
                // 只清本机时断网也能清，服务端过了宽限时间会改用 Telegram。
            }
        }
        do {
            try CredentialMirror.shared.clear()
            try KeychainVault.clear()
        } catch {
            // 清一半等于没清，下次启动又会连上，所以退回去并告诉本人。
            restore(credential)
            reminders.resume()
            Task { await syncReminders(force: true) }
            throw PairingFailure.notCleared
        }
        credential = nil
        await leaveWorkspace()
        await reloadOutbox()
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
        vault.purgeAll()
        refreshTask?.cancel()
        refreshTask = nil
        syncDelay?.cancel()
        dayTurn?.cancel()
        wantsRefresh = false
        isRefreshing = false
        busy = []
        proposalAction = [:]
        awaiting = []
        receipt = nil
        sheet = nil
        unsavedSheetTokens = []
        isFocusPresented = false
        tab = .today
        attachmentProblem = nil
        uploads = [:]
        holdsReminderSync = false
        snapshotGeneration += 1
        sealingItemIds = []
        convertingAttachmentsForItems = []
        hasProvisionallyMaskedOutbox = false
        unverifiedReminderIds = []
        persistedUnverifiedReminderIds = [:]
        unverifiedLoadedWorkspace = nil
        clearWorkspace()
        await updates.settle()
        await reminders.clear()
        await OutboxCourier.shared.stop()
        await OutboxCourier.attachments.stop()
    }

    private func clearWorkspace() {
        billingSession.clear()
        clearAgenda()
        snapshot = nil
        items = []
        captures = []
        syncedAt = nil
        problem = nil
        snapshotTag = nil
        isSnapshotConcealed = false
        pendingCaptures = []
        rejectedCaptures = []
        pendingAttachments = []
        rejectedAttachments = []
        foreignCaptures = [:]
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
            let fresh: WorkspaceSnapshot, tag: String?
            switch try await api.snapshot(ifNoneMatch: reusableTag) {
            case .fresh(let snapshot, let etag): (fresh, tag) = (snapshot, etag)
            case .notModified:
                guard started == epoch else { return }
                problem = nil
                guard changes == before, changesInFlight == 0 else { return }
                syncedAt = Date()
                awaitNextDay()
                if !holdsReminderSync { Task { await syncReminders() } }
                return
            }
            let extra = try await (fresh.allItems.count >= 500 ? api.activeItems() : [])
            guard started == epoch else { return }
            problem = nil
            // 取快照期间本机又改了东西，这份可能是旧的。改动结束时会再取一次。
            guard changes == before, changesInFlight == 0 else { return }
            let saved = CachedWorkspace(server: credential.server, snapshot: fresh, extraItems: extra, savedAt: Date())
            let verifiedNow = persistedUnverifiedReminderIds
            unverifiedReminderIds = []
            snapshotGeneration += 1
            show(saved)
            snapshotTag = tag
            awaitNextDay()
            persist(saved, clearingPersistedUnverified: verifiedNow, workspace: credential.workspace, epoch: started)
            if !holdsReminderSync { Task { await syncReminders() } }
        } catch let error as FolioAPIError {
            guard started == epoch else { return }
            problem = error
            if error.isUnauthorized { disconnect() }
        } catch {}
    }

    /// 工作区的下一天一到就重取，「到日子了」和日程跟着翻页。按服务端给的时刻等，和手机时区无关。
    private func awaitNextDay() {
        dayTurn?.cancel()
        guard isActive, let next = WireDate.parse(snapshot?.nextDayAt) else { return }
        // 手机的钟比服务端快时，过了点也拿不到新的一天，隔一分钟再问。
        let left = next.timeIntervalSinceNow
        dayTurn = Task {
            try? await Task.sleep(for: .seconds(left > 0 ? left + 1 : 60))
            guard !Task.isCancelled else { return }
            await refresh()
        }
    }

    /// 手上这份能不能拿去问「变了没有」。下面几种情况必须整份重取：
    /// 名字遮掉了而现在已经解锁；有提醒等着新快照核实；条目达到 500 条快照上限，另有一部分是单独取的。
    private var reusableTag: String? {
        guard let snapshot, !(isSnapshotConcealed && gate.isOpen), unverifiedReminderIds.isEmpty, persistedUnverifiedReminderIds.isEmpty,
              snapshot.allItems.count < 500 else { return nil }
        return snapshotTag
    }

    /// 上锁或退到后台：解密过的附件、文件名、转写和受保护条目的账单都从内存里拿掉。解锁后重新取。
    private func concealAttachments() {
        vault.purgePrivate()
        if let current = snapshot {
            snapshot = current.concealingAttachments(extraItems: items)
            items = current.concealing(extraItems: items)
        } else {
            items = items.map(\.withoutBilling)
        }
        isSnapshotConcealed = true
        maskQueuedAttachmentsInMemory()
        // 磁盘上的清理在后台队列里做，撑到它做完再让系统挂起。
        Task { await inBackgroundTime { await vault.settle() } }
    }

    /// 内存里的排队附件在未解锁或非活跃时当场遮蔽文件名，不等后台磁盘升级完成。
    private func maskQueuedAttachmentsInMemory() {
        guard !(gate.isOpen && isActive) else { return }
        pendingAttachments = pendingAttachments.map { shouldConcealQueued($0) ? $0.concealed(force: true) : $0 }
        rejectedAttachments = rejectedAttachments.map { shouldConcealQueued($0) ? $0.concealed(force: true) : $0 }
    }

    /// 公开附件的缓存只留快照里还在、仍然公开的。条目一转私密，之前缓存的那份当场清掉。
    private func trimVault(excluding itemId: String? = nil) {
        guard let records = snapshot?.attachments else { return }
        let sealed = Set(items.filter(\.isPrivate).map(\.id))
            .union(captures.filter(\.isPrivate).map(\.id))
            .union(sealingItemIds)
            .union([itemId].compactMap { $0 })
        vault.keepPublic(Set(records.filter { record in
            !record.isPrivate && ![record.itemId, record.captureId].contains { $0.map(sealed.contains) == true }
        }.map(\.id)))
    }

    private func show(_ fresh: CachedWorkspace) {
        let showsNames = gate.isOpen && isActive
        let saved = showsNames ? fresh : fresh.concealingAttachments()
        snapshot = saved.snapshot
        isSnapshotConcealed = !showsNames
        let before = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        items = saved.snapshot.mergedItems(extra: saved.extraItems)
        if !showsNames { editor?.conceal(in: snapshot, current: item(editor?.draft?.base.id)) }
        for item in items { if let old = before[item.id] { noticeChange(from: old, to: item) } }
        maskQueuedAttachmentsInMemory()
        protectQueuedAttachments()
        if hasProvisionallyMaskedOutbox {
            hasProvisionallyMaskedOutbox = false
            Task { await reloadOutbox() }
        }
        if let workspace = credential?.workspace {
            // 上次运行时排下的通知，这次内存里没有旧条目可比，去系统里逐条对。
            Task { [items = items.map(\.withoutBilling)] in await reminders.sweep(items, workspace: workspace) }
        }
        captures = saved.snapshot.mergedCaptures().sorted { $0.receiptNo > $1.receiptNo }
        syncedAt = saved.savedAt
        trimVault()
        verifyFocus()
    }

    /// 正在专注的条目可能在别处转成了私密，或者已经不在工作区里。
    private func verifyFocus() {
        guard let id = FocusController.shared.session?.itemId else { return }
        let current = item(id)
        if current?.status.isClosed == true && FocusController.shared.session?.isPinnedOnly == true {
            return FocusController.shared.end()
        }
        FocusController.shared.verify(against: sealedIDs.contains(id) ? nil : current)
    }

    private func persist(_ fresh: CachedWorkspace, clearingPersistedUnverified verifiedIds: [String: Int] = [:],
                         workspace: String? = nil, epoch started: Int? = nil) {
        // 后台写入可能排队等到上锁以后，交给队列之前先脱敏。
        let saved = fresh.concealingAttachments()
        let glance = Glance(saved.snapshot, extra: saved.extraItems)
        writeFiles { [cache = self.cache] in
            let savedToDisk = (try? cache.save(saved)) != nil
            var previous = SharedFiles.glance.load()
            previous?.savedAt = glance.savedAt
            try? SharedFiles.glance.save(glance)
            if previous != glance { WidgetCenter.shared.reloadAllTimelines() }
            // 只有新快照真正落盘成功，才按当时记录的版本号移除对应条目；期间同一 ID 再次标为未核实时版本已递增，不会被旧回调误清。
            if savedToDisk, !verifiedIds.isEmpty, let workspace, let started {
                Task { @MainActor in
                    AppModel.shared.confirmPersistedUnverifiedCleared(verifiedIds, workspace: workspace, epoch: started)
                }
            }
        }
    }

    // MARK: 记录

    /// 落盘成功就返回，网络上的事在后台做。写不进磁盘或已切工作区时抛错，输入留在界面上。
    func capture(_ capture: QueuedCapture, attachments: [AttachmentDraft] = [],
                 expectedWorkspace: String? = nil, expectedEpoch: Int? = nil) async throws {
        if let expectedEpoch, epoch != expectedEpoch || credential?.workspace != expectedWorkspace {
            throw HeadlessActions.WorkspaceChanged()
        }
        let workspace = credential?.workspace, started = epoch
        try await Task.detached(priority: .userInitiated) {
            try HeadlessActions.stage(capture, attachments: attachments, workspace: workspace)
        }.value
        // 写盘期间换了工作区，这条已经记在原来那个名下，等配回去再发。
        guard started == epoch else { return }
        awaiting.insert(capture.idempotencyKey)
        Task { await flush() }
    }

    func flush() async {
        guard var sender = api, let workspace = credential?.workspace else { return }
        let started = epoch
        flushing += 1
        defer {
            flushing -= 1
            if flushing == 0 { uploads = [:] }
        }
        sender.onUpload = { id, fraction in Task { @MainActor in AppModel.shared.noteUpload(id, fraction, epoch: started) } }
        let uploader = sender
        await Task.detached(priority: .userInitiated) { AttachmentOutbox.shared.adoptOrphans(into: .shared) }.value
        await reloadOutbox()
        guard started == epoch, !pendingCaptures.isEmpty || !pendingAttachments.isEmpty else { return }
        if !pendingCaptures.isEmpty {
            let report = await inBackgroundTime { await OutboxCourier.shared.flush(using: uploader, workspace: workspace) }
            guard started == epoch else { return }
            await reloadOutbox()
            guard started == epoch else { return }
            announce(report)
            // 附件可能要传很久，文字先出现在收件箱里。
            if !report.delivered.isEmpty { await refresh() }
            guard started == epoch else { return }
        }
        if !pendingAttachments.isEmpty {
            let report = await inBackgroundTime {
                await OutboxCourier.attachments.run { await AttachmentOutbox.shared.flush(using: uploader, workspace: workspace) }
            }
            guard started == epoch else { return }
            await reloadOutbox()
            guard started == epoch else { return }
            announce(report)
            if !report.delivered.isEmpty { await refresh() }
        }
    }

    /// 回报可能乱序到达，只往前走。
    private func noteUpload(_ id: String, _ fraction: Double, epoch started: Int) {
        guard started == epoch, flushing > 0 else { return }
        uploads[id] = fraction == 0 ? uploads[id] ?? 0 : max(uploads[id] ?? 0, fraction)
    }

    private func announce(_ report: AttachmentOutbox.Report) {
        if !report.delivered.isEmpty { attachmentChanges += 1 }
        if let reason = report.rejected.values.first {
            say("有附件没传上去：\(reason)", .problem)
        } else if case .server(let status, _, _)? = report.stoppedBy, status >= 500, let error = report.stoppedBy {
            if attachmentProblem != error.message { say("附件先存在手机里：" + error.message, .waiting) }
            attachmentProblem = error.message
        }
        if report.stoppedBy == nil { attachmentProblem = nil }
    }

    /// 切到后台时向系统多要几秒。同时有几件事在做时，最后一件做完才归还。
    private func inBackgroundTime<T>(_ work: @MainActor () async -> T) async -> T {
        beginBackgroundTime()
        flushes += 1
        let result = await work()
        flushes -= 1
        if flushes == 0 { endBackgroundTime() }
        return result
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
        rejectedCaptures.removeAll { $0.id == capture.id }
        Task { await flush() }
    }

    func discardRejected(_ capture: QueuedCapture) {
        CaptureOutbox.shared.discardRejected(capture.idempotencyKey)
        // 原文已经在服务端时，附件还有处可挂，照样上传。
        if capture.captureId == nil { AttachmentOutbox.shared.discard(captureKey: capture.idempotencyKey) }
        rejectedCaptures.removeAll { $0.id == capture.id }
        Task { await reloadOutbox() }
    }

    // MARK: 附件

    /// 先写进磁盘再上传。写不进去或已经换了工作区时返回假。
    /// `isPrivate` 看编辑稿此刻的状态，刚打开私密、还没存下的也算。
    func attach(_ drafts: [AttachmentDraft], to item: FolioItem, isPrivate: Bool,
                expectedWorkspace: String, expectedEpoch: Int) async -> Bool {
        guard epoch == expectedEpoch, let workspace = credential?.workspace, workspace == expectedWorkspace else { return false }
        let restricted = isPrivate || item.isPrivate
        do {
            try await Task.detached(priority: .userInitiated) {
                for draft in drafts {
                    try AttachmentOutbox.shared.enqueue(draft, owner: .item(item.id), isPrivate: restricted, workspace: workspace)
                }
            }.value
        } catch {
            guard epoch == expectedEpoch else { return false }
            say("手机存储写不进去，附件没有存下", .problem)
            return false
        }
        guard epoch == expectedEpoch else { return true }
        await reloadOutbox()
        // 写盘期间条目转成了私密，刚入队的跟着转。
        protectQueuedAttachments()
        Task { await flush() }
        return true
    }

    /// 条目要转成私密时，排着队的附件一起转，已经缓存的公开附件也清掉。
    func makeAttachmentsPrivate(of itemId: String) async {
        sealingItemIds.insert(itemId)
        if FocusController.shared.session?.itemId == itemId { verifyFocus() }
        if let workspace = credential?.workspace { reminders.withdraw(itemId, workspace: workspace) }
        maskQueuedAttachmentsInMemory()
        trimVault(excluding: itemId)
        await Task.detached(priority: .userInitiated) { AttachmentOutbox.shared.makePrivate(itemId: itemId) }.value
        await reloadOutbox()
    }

    func retryRejected(_ attachment: QueuedAttachment) {
        do { try AttachmentOutbox.shared.retryRejected(attachment.id) } catch { return say("手机存储写不进去，没能重试", .problem) }
        rejectedAttachments.removeAll { $0.id == attachment.id }
        Task { await flush() }
    }

    func discard(_ attachment: QueuedAttachment) {
        AttachmentOutbox.shared.discard(attachment.id)
        pendingAttachments.removeAll { $0.id == attachment.id }
        rejectedAttachments.removeAll { $0.id == attachment.id }
        Task { await reloadOutbox() }
    }

    func attachments(itemId: String?, captureId: String?) -> [AttachmentRecord] {
        (snapshot?.attachments ?? []).filter { record in
            (itemId != nil && record.itemId == itemId) || (captureId != nil && record.captureId == captureId)
        }
    }

    func fetchAttachments(itemId: String?, captureId: String?) async throws -> [AttachmentRecord] {
        guard let api else { throw FolioAPIError.notPaired }
        let started = epoch
        async let ofItem = itemId == nil ? [] : api.attachments(itemId: itemId, captureId: nil)
        async let ofCapture = captureId == nil ? [] : api.attachments(itemId: nil, captureId: captureId)
        let found = try await ofItem + ofCapture
        guard started == epoch else { throw CancellationError() }
        var seen = Set<String>()
        return found.filter { seen.insert($0.id).inserted }.map { isMasked($0) ? $0.concealed : $0 }
    }

    /// 读附件的唯一入口，上着锁时私密附件连下载都不会开始。
    func file(for attachment: AttachmentRecord) async throws -> URL {
        guard let api, isActive, !isMasked(attachment) else { throw CancellationError() }
        return try await vault.file(for: attachment, isPrivate: !survivesLock(attachment), using: api)
    }

    func image(for attachment: AttachmentRecord) async throws -> UIImage {
        guard let api, isActive, !isMasked(attachment) else { throw CancellationError() }
        return try await vault.image(for: attachment, longestSide: 2400, isPrivate: !survivesLock(attachment), using: api)
    }

    func loadThumbnail(for attachment: AttachmentRecord) async throws -> UIImage {
        guard let api, isActive, !isMasked(attachment) else { throw CancellationError() }
        return try await vault.loadThumbnail(for: attachment, isPrivate: !survivesLock(attachment), using: api)
    }

    /// 已经在内存里的缩略图，没有就返回空。
    func thumbnail(for attachment: AttachmentRecord) -> UIImage? {
        isMasked(attachment) ? nil : vault.thumbnail(of: attachment.id, isPrivate: !survivesLock(attachment))
    }

    func delete(_ attachment: AttachmentRecord) async -> Bool {
        guard let api, busy.insert(attachment.id).inserted,
              let result = await change({ try await api.deleteAttachment(attachment.id) }) else { return false }
        busy.remove(attachment.id)
        if case .success = result {
            vault.forget(attachment.id)
            snapshot?.attachments?.removeAll { $0.id == attachment.id }
            attachmentChanges += 1
        }
        finish(result, done: "附件已删除")
        if case .success = result { return true }
        return false
    }

    // MARK: 提醒

    func syncReminders(force: Bool = false) async {
        guard let api, let workspace = credential?.workspace, let snapshot else { return }
        await reminders.sync(.init(api: api, workspace: workspace, rev: snapshot.rev, items: items.map(\.withoutBilling), lists: lists,
                                   settings: snapshot.settings, sealed: sealedIDs, unverified: unverifiedReminderIds), force: force)
    }

    func snooze(_ item: FolioItem, _ preset: ReminderPreset) async {
        guard let api, busy.insert(item.id).inserted,
              let result = await change({ try await api.snoozeReminder(item.id, .preset(preset), etag: item.etag) }) else { return }
        busy.remove(item.id)
        switch result {
        case .success(let saved):
            clearMemoryUnverified(saved.id)
            replace(saved)
            Haptics.success()
            let moment = WireDate.parse(saved.remindAt).map { ReminderAssurance.moment($0) } ?? preset.label(settings: settings)
            say("\(moment) 再提醒", .done)
            if reminders.permission == .notAsked { _ = await reminders.requestPermission() }
        case .failure(let error):
            if let apiError = error as? FolioAPIError, apiError.isConflict {
                say("这一条刚在别处改过，请刷新后再推迟", .problem)
                Task { await refresh() }
            } else {
                fail(error)
            }
        }
    }

    /// 通知上的点击先写进磁盘再发，联网后补交。
    func handle(_ tap: ReminderTap) async {
        // 从锁屏唤起时可能还没读过凭证。
        if credential == nil { credential = KeychainVault.load() }
        switch tap.outcome(in: credential?.workspace) {
        case .ignore: ReminderCenter.withdraw([tap.shown.id])
        case .open(let itemId): open(.item(itemId))
        case .queue(let action): await carryOut(action, from: tap)
        }
    }

    private func carryOut(_ action: QueuedReminderAction, from tap: ReminderTap) async {
        let started = epoch
        do { try ReminderActionOutbox.shared.enqueue(action) } catch {
            return await ReminderCenter.notify("手机存储写不进去，刚才点的「\(tap.action.label)」没有记下")
        }
        // 推迟先在本机排上，断网时到点也会再响。联网后以服务端的名单为准。
        // 条目刚转成私密的不排，通知上的标题是转之前的。
        if item(action.itemId)?.isPrivate != true, let entry = tap.entry(for: action) { await reminders.place(entry, zone: tap.shown.zone) }
        guard started == epoch else { return }
        await inBackgroundTime {
            guard await deliverReminderActions() else { return }
            await refresh()
            await syncReminders(force: true)
        }
        guard started == epoch else { return }
        if ReminderActionOutbox.shared.pending(for: action.workspace).contains(where: { $0.id == action.id }) {
            await ReminderCenter.notify("刚才点的「\(tap.action.label)」还没送到服务器，联网后自动补上")
        }
    }

    /// 把通知上点的操作发出去。真有送到的返回真，调用方接着取最新、核对提醒。
    @discardableResult
    private func deliverReminderActions() async -> Bool {
        guard let credential, !ReminderActionOutbox.shared.pending(for: credential.workspace).isEmpty else { return false }
        let api = FolioAPI(credential, limit: .prompt), workspace = credential.workspace, started = epoch
        let report = await OutboxCourier.shared.run { await ReminderActionOutbox.shared.flush(using: api, workspace: workspace) }
        guard started == epoch, !report.settled.isEmpty else { return false }
        if ReminderActionOutbox.shared.pending(for: workspace).isEmpty { ReminderCenter.dismissNotice() }
        let dropped = report.settled.values.compactMap { outcome -> String? in
            if case .dropped(let reason) = outcome { reason } else { nil }
        }
        if let reason = dropped.first {
            let text = "通知上点的操作没有执行：" + reason
            if isActive { say(text, .problem) } else { await ReminderCenter.notify(text) }
            return started == epoch
        }
        if isActive { say("通知上点的操作已经生效", .done) }
        return true
    }

    /// 目录在后台读，读完再换上。晚开始的先读完时，早开始的那份就不用了。
    private func reloadOutbox() async {
        outboxReads += 1
        let mine = outboxReads, workspace = credential?.workspace
        let (records, files) = await Task.detached(priority: .userInitiated) {
            (CaptureOutbox.shared.listing(for: workspace), AttachmentOutbox.shared.listing(for: workspace))
        }.value
        guard mine > outboxShown, workspace == credential?.workspace else { return }
        outboxShown = mine
        pendingCaptures = records.pending
        rejectedCaptures = records.rejected
        foreignCaptures = records.foreign.merging(files.foreign, uniquingKeysWith: +)
        damagedCaptures = records.damagedCount
        // 读盘期间可能刚上锁，或父条目已由先到达的快照确认转成私密，或父条目尚未加载确认公开，名字能不能露以现在为准。
        let showsNames = gate.isOpen && isActive
        let hasUnknownParent = !showsNames && (files.pending + files.rejected).contains(where: isAttachmentParentUnknown)
        hasProvisionallyMaskedOutbox = hasUnknownParent
        pendingAttachments = files.pending.map { !showsNames && shouldConcealQueued($0) ? $0.concealed(force: true) : $0 }
        rejectedAttachments = files.rejected.map { !showsNames && shouldConcealQueued($0) ? $0.concealed(force: true) : $0 }
        uploads = uploads.filter { id, _ in files.pending.contains { $0.id == id } }
        protectQueuedAttachments()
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
        // 「@18:30」说的是记下那天的钟点。整理得晚、时间已经过了的，就不再设提醒。
        let hints = CaptureHints(capture.rawText, now: WireDate.parse(capture.capturedAt) ?? Date())
        let remindAt = WireDate.parse(hints.remindAt).flatMap { $0 > Date() ? hints.remindAt : nil }
        let kind: ItemKind = horizon == .vault ? ([.link, .clip, .file].contains(capture.kind) ? .reference : .idea) : .task
        let visibility: Visibility = capture.isPrivate || hints.isPrivate ? .restricted : .standard
        // 撤销后可以再整理一次，所以每次都用新的幂等键。
        let item = TriageSpec.item(text: capture.rawText, title: hints.text, horizon: horizon, kind: kind,
                                   visibility: visibility, effortMin: hints.effortMin, remindAt: remindAt, tags: hints.tags,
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
            say(done, .done) { [weak self, runId = reply.runId] in
                await self?.undoTriage(runId: runId)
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
        guard let reply = await update(item, patch: ItemPatch(status: status), local: {
            $0.status = status
            $0.completedAt = status == .done ? WireDate.string(from: Date()) : nil
        }) else { return }
        if status == .done { Haptics.success() } else { Haptics.tap() }
        let previous = item.status, saved = reply.item
        let text = switch status {
        case .done: reply.nextOccurrenceItemId == nil ? "已完成" : "已完成 · 已生成下一期"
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
        guard let reply = await update(item, patch: ItemPatch(horizon: horizon), local: { $0.horizon = horizon }) else { return }
        Haptics.tap()
        let previous = item.horizon, saved = reply.item
        say(horizon == .now ? "现在就做这件" : "已移到\(horizon.label)", .done) { [weak self] in
            await self?.update(saved, patch: ItemPatch(horizon: previous)) { $0.horizon = previous }
        }
    }

    /// 只动一个字段的操作。别处刚改过同一处时不覆盖，换成最新内容并说明。
    @discardableResult
    private func update(_ item: FolioItem, patch: ItemPatch, local: (inout FolioItem) -> Void) async -> ItemEditReply? {
        guard let api, busy.insert(item.id).inserted else { return nil }
        let original = self.item(item.id) ?? item
        var next = original
        local(&next)
        replace(next)
        let editor = OccurrenceRecorder(api)
        guard let result = await change({ try await editor.apply(patch, to: item) }) else { return nil }
        busy.remove(item.id)
        switch result {
        case .success(.saved(let saved)):
            clearMemoryUnverified(saved.id)
            replace(saved)
            return ItemEditReply(item: saved.withoutBilling, nextOccurrenceItemId: await editor.next)
        case .success(.superseded(let latest)):
            clearMemoryUnverified(latest.id)
            replace(latest)
            Haptics.warning()
            say("别处刚把它改成了「\(latest.status.isClosed ? latest.status.label : latest.horizon.label)」，这次没有覆盖", .problem)
            return nil
        case .failure(let error):
            let withdrew = ReminderPlan.mustWithdraw(from: original, to: next)
            replace(original)
            if withdrew {
                if ReminderPlan.mayRestore(patch: patch, after: error, lists: lists) {
                    restoreReminder(original.id)
                } else {
                    markReminderUnverified(original.id)
                }
            }
            fail(error)
            return nil
        }
    }

    /// 详情页保存。冲突交给调用方处理，不在这里吞掉。
    func save(_ id: String, patch: ItemPatch, etag: String) async throws -> ItemEditReply {
        guard let api, let workspace = credential?.workspace else { throw FolioAPIError.notPaired }
        // 要转私密、移入隐藏清单、关闭或改提醒，旧通知先撤，不等服务器回应。
        let movingToHiddenList: Bool = {
            guard case .string(let slug)? = patch[.listSlug] else { return false }
            return slug == "private" || lists.contains { $0.slug == slug && $0.aiHidden }
        }()
        let turningPrivate = patch[.visibility] == .string(Visibility.restricted.rawValue) || movingToHiddenList
        let withdrew = turningPrivate || patch[.status] != nil || patch[.remindAt] != nil || patch[.remindTier] != nil
        if withdrew { reminders.withdraw(id, workspace: workspace, clearingBriefings: turningPrivate) }
        guard let result = await change({ try await api.editItem(id, patch: patch, etag: etag) }) else { throw CancellationError() }
        do {
            let reply = try result.get()
            if patch[.visibility] == .string(Visibility.standard.rawValue), !reply.item.isPrivate {
                sealingItemIds.remove(reply.item.id)
            }
            clearMemoryUnverified(reply.item.id)
            replace(reply.item)
            return ItemEditReply(item: withholdBilling(reply.item), nextOccurrenceItemId: reply.nextOccurrenceItemId)
        } catch {
            if withdrew {
                if ReminderPlan.mayRestore(patch: patch, after: error, lists: lists) {
                    restoreReminder(id)
                } else {
                    markReminderUnverified(id)
                }
            }
            throw error
        }
    }

    /// 昨天留下的怎么安排。`ids` 为空表示全部，包括没列出来的。
    func carryOver(_ action: CarryoverAction, ids: [String]? = nil) async {
        guard let api, busy.insert("carryover").inserted,
              let result = await change({ try await api.carryover(action, itemIds: ids) }) else { return }
        busy.remove("carryover")
        switch result {
        case .success(let receipt):
            for item in receipt.items { replace(item) }
            let settled = Set(receipt.items.map(\.id))
            if var brief = snapshot?.resurface {
                let left = max(0, brief.carryoverTotal - receipt.count)
                brief.morningCarryover.removeAll { settled.contains($0.id) }
                brief.morningCarryoverCount = left
                snapshot?.resurface = brief
            }
            Haptics.success()
            let place = switch action {
            case .keepToday: "留在今日"
            case .deferSoon: "放进近期"
            case .deferSomeday: "放进以后"
            }
            say(receipt.count == 0 ? "这几件已经在别处安排过了" : "\(receipt.count) 件\(place)", .done)
        case .failure(let error): fail(error)
        }
    }

    // MARK: 日程与续费

    private func clearAgenda() {
        agenda = nil
        agendaProblem = nil
        agendaWipes &+= 1
    }

    func loadAgenda() async {
        guard let api, isActive, gate.isOpen else { return }
        let started = epoch, wipes = agendaWipes
        do {
            let latest = try await api.agenda(days: Upcoming.days)
            guard started == epoch, wipes == agendaWipes, isActive, gate.isOpen, !Task.isCancelled else { return }
            agenda = latest
            agendaProblem = nil
        } catch is CancellationError {
        } catch {
            guard started == epoch, wipes == agendaWipes, isActive, gate.isOpen else { return }
            agendaProblem = FolioAPIError.message(for: error)
        }
    }

    /// 锁开着、人在前台才取。等回应的时候上了锁或换了工作区，晚到的不留。
    func loadBilling(days: Int) async {
        guard let api, gate.isOpen, isActive else { return }
        let started = epoch, read = billingSession.begin(days: days)
        let result: Result<BillingSummaryResponse, Error>
        do { result = .success(try await api.billingSummary(days: days)) }
        catch is CancellationError { return }
        catch { result = .failure(error) }
        guard started == epoch, gate.isOpen, isActive, !Task.isCancelled else { return }
        billingSession.receive(result, for: read)
    }

    /// 完成这一期并排好下一期。没成功返回假，留在原处让人再试。
    func renew(_ item: FolioItem, _ renewal: Renewal) async -> Bool {
        guard let api, busy.insert(item.id).inserted,
              let result = await change({ try await api.renew(item.id, renewal, etag: item.etag) }) else { return false }
        busy.remove(item.id)
        switch result {
        case .success(let receipt):
            clearMemoryUnverified(receipt.completedItem.id)
            replace(receipt.completedItem)
            if let next = receipt.nextItem { replace(next) }
            Haptics.success()
            guard let next = receipt.nextItem else {
                // 重复规则已经去掉了，重新打开也回不到原来的样子，所以不给撤销。
                say("这一期已完成，以后不再续", .done)
                return true
            }
            let day = next.day(in: zone).flatMap { WireDate.parse($0) }.map { "，下一期 " + Labels.day($0) } ?? ""
            let previous = item.status, completed = receipt.completedItem.withoutBilling
            say("已续费" + day, .done) { [weak self] in
                await self?.update(completed, patch: ItemPatch(status: previous)) { $0.status = previous }
            }
            return true
        case .failure(let error as FolioAPIError) where error.isConflict || error.status == 409:
            // 写入失败时保留当前版本，由 change 安排刷新，不自动重发续费。
            Haptics.warning()
            say(error.renewalMessage, .problem)
            return false
        case .failure(let error):
            fail(error)
            return false
        }
    }

    // MARK: 清单与分组

    func createList(_ draft: ListDraft) async -> Bool {
        guard let api, let result = await change({ try await api.createList(draft) }) else { return false }
        return settle(result, done: "建好了「\(draft.trimmedName)」")
    }

    func updateList(_ list: ListBucket, patch: [String: JSONValue], done: String) async -> Bool {
        guard !patch.isEmpty else { return true }
        var stamped = patch
        if let version = list.version { stamped["ifMatchVersion"] = .number(Double(version)) }
        let body = stamped
        guard let api, busy.insert(list.id).inserted,
              let result = await change({ try await api.updateList(list.slug, patch: body) }) else { return false }
        busy.remove(list.id)
        return settle(result, done: done)
    }

    func setHidden(_ list: ListBucket, _ hidden: Bool) async {
        let name = Labels.list(list.slug, in: lists)
        _ = await updateList(list, patch: ["archived": .bool(hidden)], done: hidden ? "「\(name)」已隐藏，里面的条目还在" : "「\(name)」已恢复")
    }

    func mergeList(_ list: ListBucket, into target: ListBucket) async -> Bool {
        guard let api, busy.insert(list.id).inserted,
              let result = await change({ try await api.mergeList(list.slug, into: target.slug) }) else { return false }
        busy.remove(list.id)
        switch result {
        case .success(let receipt):
            Haptics.success()
            say("\(receipt.movedCount) 条并进了「\(Labels.list(target.slug, in: lists))」", .done)
            return true
        case .failure(let error):
            fail(error)
            return false
        }
    }

    func createGroup(_ name: String) async -> Bool {
        guard let api, let result = await change({ try await api.createListGroup(name) }) else { return false }
        return settle(result, done: "建好了分组「\(name)」")
    }

    func rename(_ group: ListGroup, to name: String) async -> Bool {
        guard name != group.name else { return true }
        guard let api, busy.insert(group.id).inserted,
              let result = await change({ try await api.renameListGroup(group, to: name) }) else { return false }
        busy.remove(group.id)
        return settle(result, done: "分组改名为「\(name)」")
    }

    private func settle(_ result: Result<ListGroup, Error>, done: String) -> Bool {
        switch result {
        case .success(let saved):
            var groups = listGroups
            if let index = groups.firstIndex(where: { $0.id == saved.id }) { groups[index] = saved } else { groups.append(saved) }
            snapshot?.listGroups = groups
            Haptics.success()
            say(done, .done)
            return true
        case .failure(let error):
            fail(error)
            return false
        }
    }

    /// 只拆掉分组这一层，清单和里面的条目都还在。
    func dissolve(_ group: ListGroup) async {
        guard let api, busy.insert(group.id).inserted,
              let result = await change({ try await api.dissolveListGroup(group.id) }) else { return }
        busy.remove(group.id)
        if case .success = result {
            snapshot?.listGroups?.removeAll { $0.id == group.id }
            for index in lists.indices where lists[index].groupId == group.id { snapshot?.lists[index].groupId = nil }
        }
        finish(result, done: "「\(group.name)」已解散，清单都还在")
    }

    /// 先按新顺序显示，没存成再退回去。一次只排一轮，免得后一次的版本号对不上。
    func reorder(_ order: ListReorder) async {
        guard !order.isEmpty, let api, let originalLists = snapshot?.lists, busy.insert("reorder").inserted else { return }
        let originalGroups = snapshot?.listGroups
        snapshot?.lists = order.applied(to: originalLists)
        snapshot?.listGroups = order.applied(to: originalGroups ?? [])
        guard let result = await change({ try await api.reorderLists(order) }) else { return }
        busy.remove("reorder")
        switch result {
        case .success(let saved):
            // 回应里不含已隐藏的清单，手上那几张接着留。
            snapshot?.lists = saved.lists + lists.filter(\.isArchived)
            snapshot?.listGroups = saved.groups
            Haptics.tap()
        case .failure(let error):
            snapshot?.lists = originalLists
            snapshot?.listGroups = originalGroups
            fail(error)
        }
    }

    private func settle(_ result: Result<ListBucket, Error>, done: String) -> Bool {
        switch result {
        case .success(let saved):
            if let index = snapshot?.lists.firstIndex(where: { $0.slug == saved.slug }) {
                snapshot?.lists[index] = saved
            } else {
                snapshot?.lists.append(saved)
            }
            Haptics.success()
            say(done, .done)
            return true
        case .failure(let error):
            fail(error)
            return false
        }
    }

    func fetch(_ id: String) async throws -> FolioItem {
        try await fetchItem(id, retried: false)
    }

    private func fetchItem(_ id: String, retried: Bool) async throws -> FolioItem {
        guard let api else { throw FolioAPIError.notPaired }
        let started = epoch, beforeChanges = changes, beforeInFlight = changesInFlight
        let beforeUnverified = unverifiedRevision, beforeSnapshot = snapshotGeneration
        let latest = withholdBilling(try await api.item(id))
        guard started == epoch else { throw CancellationError() }
        let existing = item(latest.id)
        let isStrictlyNewer = existing.map { latest.version > $0.version } ?? false
        let isOlderVersion = existing.map { latest.version < $0.version } ?? false
        let isStale = isOlderVersion || (snapshotGeneration != beforeSnapshot && !isStrictlyNewer)
        let racedWithWrite = beforeInFlight > 0 || changes != beforeChanges || changesInFlight > 0 || unverifiedRevision != beforeUnverified
        if !isStale, !racedWithWrite {
            clearMemoryUnverified(latest.id)
            if existing != latest {
                // 递增写计数，拦截早先发出、尚未返回的旧完整快照把这里刚取到的新版本盖回去。
                changes += 1
                snapshotTag = nil
                replace(latest)
                if refreshTask != nil { scheduleRefresh() }
            }
        }
        if isStale || racedWithWrite {
            if let current = existing, current.version >= latest.version { return current }
            if isStale {
                guard !retried else { throw CancellationError() }
                return try await fetchItem(id, retried: true)
            }
        }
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
            return withholdBilling(saved)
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
            return withholdBilling(saved)
        case .failure(let error):
            fail(error)
            return nil
        }
    }

    private func replace(_ next: FolioItem) {
        let item = withholdBilling(next)
        if !(gate.isOpen && isActive), let current = snapshot, item.isSealed(in: current.hiddenSlugs) {
            if editor?.draft?.base.id == item.id { editor?.conceal(in: current, current: item) }
            // 单条回应可能先于整份快照把条目改成私密。
            snapshot = current.concealingAttachments(extraItems: [item])
        }
        if let index = items.firstIndex(where: { $0.id == item.id }) {
            let old = items[index]
            items[index] = item
            noticeChange(from: old, to: item)
            if old.isPrivate != item.isPrivate { trimVault() }
        } else {
            items.insert(item, at: 0)
        }
        maskQueuedAttachmentsInMemory()
        protectQueuedAttachments()
        if hasProvisionallyMaskedOutbox {
            hasProvisionallyMaskedOutbox = false
            Task { await reloadOutbox() }
        }
        if FocusController.shared.session?.itemId == item.id { verifyFocus() }
    }

    /// 条目换成新内容时，跟它绑在一起的旧通知当场处理，不等下一次同步。
    private func noticeChange(from old: FolioItem, to new: FolioItem) {
        guard let workspace = credential?.workspace, ReminderPlan.mustWithdraw(from: old, to: new) else { return }
        if old.isPrivate == new.isPrivate, old.remindTier == new.remindTier, !new.status.isClosed, let remindAt = new.remindAt, reminders.isScheduled(new.id, at: remindAt) {
            // 在通知上推迟的，新时间已经排好了，只收走挂着的旧通知。
            return ReminderCenter.removeDelivered([ReminderPlan.identifier(for: new.id, workspace: workspace)])
        }
        reminders.withdraw(new.id, workspace: workspace)
    }

    /// 提前撤了通知、改动却没成功时，照条目现在的样子排回去，断网也不漏掉。
    private func restoreReminder(_ itemId: String) {
        guard reminders.permission == .allowed || reminders.alarms.permission == .allowed, let workspace = credential?.workspace, let item = item(itemId),
              let entry = ReminderPlan.entry(for: item, workspace: workspace, lists: lists,
                                             snoozes: ReminderActionOutbox.shared.pending(for: workspace)) else { return }
        Task { await reminders.place(entry, zone: zone.identifier) }
    }

    /// 条目已经是私密的，还在排队的附件跟着转。别处改的、上次没来得及转的都在这里补上。
    private func protectQueuedAttachments() {
        let exposed = Set((pendingAttachments + rejectedAttachments).filter { !$0.isPrivate }.compactMap(\.itemId))
        for id in exposed where (item(id)?.isPrivate == true || sealingItemIds.contains(id))
            && convertingAttachmentsForItems.insert(id).inserted {
            Task {
                defer { convertingAttachmentsForItems.remove(id) }
                await makeAttachmentsPrivate(of: id)
            }
        }
    }

    // MARK: Agent 与设置

    func resolve(_ proposal: ChangeProposal, approve: Bool) async {
        guard let api, busy.insert(proposal.id).inserted else { return }
        let started = epoch
        proposalAction[proposal.id] = approve ? .approving : .rejecting
        Haptics.tap()
        defer {
            if started == epoch {
                busy.remove(proposal.id)
                proposalAction.removeValue(forKey: proposal.id)
            }
        }
        guard let result = await change({ () async throws -> [FolioItem] in
            if approve {
                let reply = try await api.approve(proposal.id)
                return reply.appliedItems ?? []
            } else {
                try await api.reject(proposal.id)
                return []
            }
        }) else { return }
        switch result {
        case .success(let appliedItems):
            snapshot?.pendingProposals.removeAll { $0.id == proposal.id }
            for item in appliedItems { replace(item) }
            if approve { Haptics.success() } else { Haptics.tap() }
            say(approve ? "已按建议修改" : "已拒绝，内容没有变", .done)
        case .failure(let error):
            if let apiError = error as? FolioAPIError, apiError.status == 409 || apiError.isConflict {
                snapshot?.pendingProposals.removeAll { $0.id == proposal.id }
                Haptics.warning()
                say(apiError.status == 409 ? "这条建议已经处理过了" : "相关条目刚在别处改过，这条建议已自动作废", .problem)
                scheduleRefresh()
            } else {
                fail(error)
            }
        }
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

    func updateRhythm(_ patch: [String: JSONValue]) async {
        guard let api, let workspace = credential?.workspace else { return }
        guard let result = await change({ try await api.updateSettings(patch) }) else { return }
        switch result {
        case .success(let saved):
            snapshot?.settings = saved
            reminders.withdrawBriefings(workspace: workspace)
            await syncReminders(force: true)
        case .failure(let error): fail(error)
        }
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

    private var sealedIDs: Set<String> {
        (snapshot?.sealedItemIDs(extra: items) ?? Set(items.filter(\.isPrivate).map(\.id))).union(sealingItemIds)
    }

    func isPinned(_ item: FolioItem) -> Bool {
        guard let current = FocusController.shared.session else { return false }
        return current.isPinnedOnly && current.workspace == credential?.workspace && current.itemId == item.id
    }

    func togglePin(_ item: FolioItem) {
        if isPinned(item) { return FocusController.shared.end() }
        if let active = FocusController.shared.session, !active.isPinnedOnly {
            say("正在专注计时中，先结束专注再钉选", .problem)
            return
        }
        guard let workspace = credential?.workspace else { return }
        var safe = self.item(item.id) ?? item
        if sealedIDs.contains(item.id) { safe.visibility = .restricted }
        FocusController.shared.pin(safe, workspace: workspace, zone: zone)
        isFocusPresented = false
    }

    func pinToday(cycling: Bool) async {
        if credential == nil { credential = KeychainVault.load() }
        guard let credential else { return }
        let focus = FocusController.shared
        let previous = focus.session
        if let previous, !previous.isPinnedOnly {
            if !cycling { say("正在专注计时中，先结束专注再钉选", .problem) }
            return
        }
        if cycling && (previous?.workspace != credential.workspace || previous?.isPinnedOnly != true) { return }
        if snapshot == nil { await restoreCache(for: credential) }
        if snapshot == nil || !cycling || !isActive { await refresh() }
        guard self.credential == credential, focus.session?.id == previous?.id, focus.session?.itemId == previous?.itemId else { return }
        let current = cycling ? previous?.itemId : nil
        guard let next = FocusController.Session.nextPublic(after: current, items: items, sealed: sealedIDs,
                                                             due: dueToday) else {
            if cycling { focus.end() } else { say("今日没有可钉的公开事项", .problem) }
            return
        }
        isFocusPresented = false
        focus.pin(next, workspace: credential.workspace, zone: zone)
    }

    func startFocus(_ item: FolioItem?, minutes: Int? = nil) {
        guard credential != nil else { return }
        if hasUnsavedSheet { return promptUnsavedSheet() }
        guard let workspace = credential?.workspace else { return }
        FocusController.shared.begin(item, minutes: minutes ?? item?.effortMin ?? 25, workspace: workspace)
        Haptics.tap()
        showFocus()
    }

    /// 快捷指令入口。已经在专注时只打开界面，不重置正在走的计时。
    func startFocusOnTopItem(minutes: Int) {
        guard credential != nil else { return }
        if hasUnsavedSheet { return promptUnsavedSheet() }
        guard let workspace = credential?.workspace else { return }
        if FocusController.shared.session == nil || FocusController.shared.session?.isPinnedOnly == true {
            FocusController.shared.begin(TodayPlan.essentials(TodayPlan.open(items)).first, minutes: minutes, workspace: workspace)
        }
        showFocus()
    }

    func completeFocusedItem() async {
        if credential == nil { credential = KeychainVault.load() }
        guard let credential, let session = FocusController.shared.session, session.workspace == credential.workspace else { return }
        let itemId = session.itemId
        FocusController.shared.end()
        isFocusPresented = false
        guard let itemId else { return Haptics.success() }
        if let item = item(itemId) {
            await setStatus(item, .done)
        } else {
            // 从锁屏唤起时工作区可能还没加载。
            reminders.withdraw(itemId, workspace: credential.workspace)
            do { try await HeadlessActions.setDone(true, itemId: itemId, using: FolioAPI(credential)) } catch { fail(error) }
        }
    }

    // MARK: 打开

    func open(_ link: DeepLink) {
        switch link {
        case .pair(let request): pairRequest = request
        case .badPair(let failure): pairProblem = failure.message
        case .capture:
            if hasUnsavedSheet {
                if case .capture = sheet { return }
                return promptUnsavedSheet()
            }
            present(.capture(CaptureSeed()))
        case .focus:
            guard credential != nil else { return }
            if let session = FocusController.shared.session, session.isPinnedOnly, let id = session.itemId {
                return open(.item(id))
            }
            if FocusController.shared.session != nil {
                if hasUnsavedSheet { return promptUnsavedSheet() }
                return showFocus()
            }
            tab = .today
            dismissSheetOrPrompt()
        case .today:
            isFocusPresented = false
            tab = .today
            dismissSheetOrPrompt()
        case .inbox:
            isFocusPresented = false
            tab = .inbox
            dismissSheetOrPrompt()
        case .item(let id):
            if hasUnsavedSheet {
                if sheet == .item(id) { return }
                return promptUnsavedSheet()
            }
            present(.item(id))
        }
    }

    private func dismissSheetOrPrompt() {
        guard sheet != nil else { return }
        if hasUnsavedSheet { promptUnsavedSheet() } else { sheet = nil }
    }

    private func promptUnsavedSheet() { sheetClosePrompt += 1 }

    func present(_ next: AppSheet) {
        guard credential != nil else { return }
        if hasUnsavedSheet {
            if sheet == next { return }
            if case (.capture, .capture) = (sheet, next) { return }
            return promptUnsavedSheet()
        }
        guard isFocusPresented else { return sheet = next }
        isFocusPresented = false
        afterDismissal { model in
            guard !model.hasUnsavedSheet else { return model.promptUnsavedSheet() }
            model.sheet = next
        }
    }

    private func showFocus() {
        if hasUnsavedSheet { return promptUnsavedSheet() }
        guard sheet != nil else { return isFocusPresented = true }
        sheet = nil
        afterDismissal { model in
            guard !model.hasUnsavedSheet else { return model.promptUnsavedSheet() }
            model.isFocusPresented = true
        }
    }

    /// 一层还在收起时弹另一层会被系统丢掉，等收起动画走完。
    private func afterDismissal(_ show: @escaping @MainActor (AppModel) -> Void) {
        let started = epoch
        Task {
            try? await Task.sleep(for: .milliseconds(500))
            guard started == epoch else { return }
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
    private static func unverifiedKey(for workspace: String) -> String {
        "unverifiedReminders-" + FolioGroup.fingerprint(workspace)
    }

    private func loadUnverifiedReminders(for workspace: String) -> Set<String> {
        Set(UserDefaults.standard.stringArray(forKey: Self.unverifiedKey(for: workspace)) ?? [])
    }

    private func savePersistedUnverifiedReminders(for workspace: String) {
        let key = Self.unverifiedKey(for: workspace)
        if persistedUnverifiedReminderIds.isEmpty {
            UserDefaults.standard.removeObject(forKey: key)
        } else {
            UserDefaults.standard.set(Array(persistedUnverifiedReminderIds.keys), forKey: key)
        }
    }

    private func markReminderUnverified(_ id: String) {
        unverifiedRevision += 1
        unverifiedReminderIds.insert(id)
        persistedUnverifiedReminderIds[id] = unverifiedRevision
        if let workspace = credential?.workspace { savePersistedUnverifiedReminders(for: workspace) }
    }

    /// 仅解除本次内存里的排除标记；磁盘 `snapshot.json` 未更新前，持久化排除标记照旧留在 UserDefaults。
    private func clearMemoryUnverified(_ id: String) {
        unverifiedReminderIds.remove(id)
    }

    private func confirmPersistedUnverifiedCleared(_ verifiedIds: [String: Int], workspace: String, epoch started: Int) {
        guard epoch == started, credential?.workspace == workspace else { return }
        for (id, version) in verifiedIds where persistedUnverifiedReminderIds[id] == version {
            persistedUnverifiedReminderIds.removeValue(forKey: id)
        }
        savePersistedUnverifiedReminders(for: workspace)
    }
}

/// 手机此刻走的网络。接口换了或计费方式变了，旧连接多半已经不通。
struct NetworkLink: Equatable, Sendable {
    let isOnline: Bool
    let interfaces: [String]
    let isExpensive: Bool
}

extension NetworkLink {
    init(_ path: NWPath) {
        self.init(isOnline: path.status == .satisfied, interfaces: path.availableInterfaces.map { "\($0.type)" },
                  isExpensive: path.isExpensive)
    }
}

struct CachedWorkspace: Codable, Sendable {
    let server: URL
    let snapshot: WorkspaceSnapshot
    let extraItems: [FolioItem]
    let savedAt: Date

    /// 持久化到磁盘前连同 `extraItems` 一起遮蔽私密附件文件名与转写，且把只在 `extraItems` 里的私密父条目纳入主快照附件判定。
    func concealingAttachments() -> CachedWorkspace {
        CachedWorkspace(server: server, snapshot: snapshot.concealingAttachments(extraItems: extraItems),
                        extraItems: snapshot.concealing(extraItems: extraItems), savedAt: savedAt)
    }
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
