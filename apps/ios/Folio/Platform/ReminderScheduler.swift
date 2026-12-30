import Foundation
import Observation
@preconcurrency import UserNotifications

/// 把服务端的提醒名单排进系统通知，再把真正排上的报回去。服务端据此决定 Telegram 要不要马上发。
@MainActor
@Observable
final class ReminderScheduler {
    enum Permission: Sendable { case unknown, notAsked, allowed, denied }

    struct Context: Sendable {
        let api: FolioAPI
        let workspace: String
        let rev: Int
        let items: [FolioItem]
        let lists: [ListBucket]
        let zone: TimeZone
        let unverified: Set<String>
    }

    private(set) var permission = Permission.unknown
    /// 已经排进系统的，条目编号对提醒时间。
    private(set) var scheduled: [String: String] = [:]
    private(set) var deliveries: [String: UpcomingReminderItem] = [:]
    private(set) var problem: String?

    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var isPaused = false
    @ObservationIgnored private var next: (context: Context, mark: Int)?
    @ObservationIgnored private var running: Task<Void, Never>?
    @ObservationIgnored private var synced: (rev: Int, at: Date)?
    /// 每撤一条或临时排一条就编一个号。比手上名单更晚动过的条目，名单里那份是旧的，不能再排回去。
    @ObservationIgnored private var withdrawals: [String: Int] = [:]
    @ObservationIgnored private var lastWithdrawal = 0
    /// 同步途中临时排上的那条（附带当次排期编号 `mark`），万一被旧名单顶掉照这份补回来，旧失败不会误清更新的排期。
    @ObservationIgnored private var placements: [String: (entry: ReminderPlan.Entry, zone: String, mark: Int)] = [:]
    /// 串行化并发的 `place()`，避免两次离线推迟同时读到 59 条而超出 60 条上限。
    @ObservationIgnored private var placementTail: Task<Void, Never>?

    func isScheduled(_ itemId: String, at remindAt: String) -> Bool {
        QueuedReminderAction.isSame(scheduled[itemId], remindAt)
    }

    /// 内容没变、刚同步过就跳过。`force` 用在回到前台、刚给了权限这类时候。
    func sync(_ context: Context, force: Bool = false) async {
        guard !isPaused else { return }
        if !force, let synced, synced.rev == context.rev, Date().timeIntervalSince(synced.at) < 600 { return }
        next = (context, lastWithdrawal)
        if let running { return await running.value }
        let started = generation
        let task = Task {
            while started == generation, let (context, mark) = next {
                next = nil
                await perform(context, started: started, mark: mark)
            }
            if started == generation { running = nil }
        }
        running = task
        await task.value
    }

    private func perform(_ context: Context, started: Int, mark: Int) async {
        // 先按本机已知的内容收走过时的，断网时也做得到。
        await sweep(context.items, workspace: context.workspace)
        do {
            let upcoming = try await context.api.upcomingReminders()
            let permission = await ReminderCenter.permission()
            guard started == generation else { return }
            self.permission = permission
            deliveries = Dictionary(upcoming.items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let pending = await ReminderCenter.pending()
            guard started == generation else { return }

            let plan = ReminderPlan(permission == .allowed ? upcoming.items : [], workspace: context.workspace, known: context.items, lists: context.lists,
                                    snoozes: ReminderActionOutbox.shared.pending(for: context.workspace), placed: pending.compactMap(\.entry),
                                    excludedFromFallback: context.unverified)
            let withdrawnItems = Set(withdrawals.compactMap { $0.value > mark ? $0.key : nil })
            // 同步途中本机刚排上的通知（如刚点的离线推迟）比旧名单更新，绝不能被这次同步删掉。
            let preserved: [String: ReminderCenter.Pending] = permission == .allowed ? Dictionary(
                placements.values
                    .filter { $0.entry.workspace == context.workspace && withdrawnItems.contains($0.entry.itemId) }
                    .map { ($0.entry.id, ReminderCenter.Pending($0.entry, zone: $0.zone)) },
                uniquingKeysWith: { _, newer in newer }
            ) : [:]
            let entries = ReminderPlan.entriesKeepingPreserved(from: plan.entries, excludedItemIds: withdrawnItems, preservedCount: preserved.count)
            var wanted = Dictionary(entries.map { ($0.id, ReminderCenter.Pending($0, zone: context.zone.identifier)) },
                                    uniquingKeysWith: { first, _ in first })
            for (id, item) in preserved { wanted[id] = item }
            // 内容变了的先撤再加，但不动已被本机新排期接管的通知 ID。
            ReminderCenter.removePending(pending.filter { preserved[$0.id] == nil && wanted[$0.id] != $0 }.map(\.id))
            let kept = Set(pending.filter { preserved[$0.id] == nil && wanted[$0.id] == $0 }.map(\.id))
            var addedCount = 0
            for entry in entries where !kept.contains(entry.id) && !isWithdrawn(entry.itemId, since: mark) {
                let livePreserved = permission == .allowed ? placements.values
                    .filter { $0.entry.workspace == context.workspace && isWithdrawn($0.entry.itemId, since: mark) }.count : 0
                guard kept.count + addedCount + livePreserved < ReminderPlan.limit else { break }
                if (try? await ReminderCenter.add(entry, zone: context.zone.identifier)) != nil { addedCount += 1 }
                // 加的这一下里换了工作区、条目转成私密或刚被推迟，把旧的这条撤掉。
                if started != generation || isWithdrawn(entry.itemId, since: mark) { ReminderCenter.withdraw([entry.id]) }
                guard started == generation else { return }
                if isWithdrawn(entry.itemId, since: mark), let newer = placements[entry.itemId] { await place(newer.entry, zone: newer.zone) }
                guard started == generation else { return }
            }
            // 只认系统里确实存在的，排失败或已被移除的不算；并发导致超过 60 条时淘汰最晚的。
            var currentPending = await ReminderCenter.pending()
            guard started == generation else { return }
            let workspaceEntries = currentPending.filter { $0.workspace == context.workspace }.compactMap(\.entry)
            if workspaceEntries.count > ReminderPlan.limit {
                let keptIds = Set(workspaceEntries.sorted { ($0.date, $0.itemId) < ($1.date, $1.itemId) }.prefix(ReminderPlan.limit).map(\.id))
                let overflow = workspaceEntries.filter { !keptIds.contains($0.id) }
                ReminderCenter.removePending(overflow.map(\.id))
                for dropped in overflow {
                    if placements[dropped.itemId]?.entry.matchesNotification(dropped) == true { placements[dropped.itemId] = nil }
                }
                let overflowIds = Set(overflow.map(\.id))
                currentPending.removeAll { overflowIds.contains($0.id) }
            }
            let actualById = Dictionary(currentPending.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
            let settled = entries.filter { actualById[$0.id] == wanted[$0.id] && !isWithdrawn($0.itemId, since: mark) }
            var nextScheduled: [String: String] = [:]
            if permission == .allowed {
                for (itemId, placedInfo) in placements where placedInfo.entry.workspace == context.workspace && isWithdrawn(itemId, since: mark) {
                    let expected = ReminderCenter.Pending(placedInfo.entry, zone: placedInfo.zone)
                    if actualById[placedInfo.entry.id] == expected {
                        nextScheduled[itemId] = placedInfo.entry.remindAt
                    }
                }
            }
            for entry in settled { nextScheduled[entry.itemId] = entry.remindAt }
            scheduled = nextScheduled
            let acks = plan.confirmed.filter { !isWithdrawn($0.itemId, since: mark) && scheduled[$0.itemId] == $0.remindAt }.map(\.ack)
            try await context.api.acknowledgeReminders(deviceId: Self.deviceId(for: context.workspace), scheduled: acks)
            guard started == generation else { return }
            // 同步途中又有条目变了，这一轮不算数，下次照常重来。
            synced = lastWithdrawal == mark ? (context.rev, Date()) : nil
            let missing = entries.filter { actualById[$0.id] != wanted[$0.id] && !isWithdrawn($0.itemId, since: mark) }.count
            problem = missing == 0 ? nil : "有 \(missing) 条提醒没能排进系统"
        } catch is CancellationError {
        } catch {
            guard started == generation else { return }
            synced = nil
            problem = FolioAPIError.message(for: error)
        }
    }

    // MARK: 不等联网的撤回和补排

    /// 条目转私密、关闭或改了时间时同步调用，旧通知当场从系统里拿掉。
    func withdraw(_ itemId: String, workspace: String) {
        ReminderCenter.withdraw([ReminderPlan.identifier(for: itemId, workspace: workspace)])
        lastWithdrawal += 1
        withdrawals[itemId] = lastWithdrawal
        placements[itemId] = nil
        scheduled[itemId] = nil
        synced = nil
    }

    private func isWithdrawn(_ itemId: String, since mark: Int) -> Bool { (withdrawals[itemId] ?? 0) > mark }

    /// 拿系统里现有的通知和本机的条目对一遍：别的工作区的、关闭的、改了时间的、转成私密的，都收走。
    func sweep(_ items: [FolioItem], workspace: String) async {
        let started = generation, mark = lastWithdrawal
        let known = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let pending = await ReminderCenter.pending(), delivered = await ReminderCenter.delivered()
        guard started == generation else { return }
        let snoozes = ReminderActionOutbox.shared.pending(for: workspace)
        func isStale(_ shown: ReminderCenter.Pending) -> Bool {
            guard shown.workspace == workspace else { return true }
            guard let item = known[shown.itemId] else { return false }
            return ReminderPlan.isStale(remindAt: shown.remindAt, isPrivate: shown.isPrivate, for: item, snoozes: snoozes)
        }
        // 扫描途中刚被本机新排期接管的通知 ID，不要拿旧快照误删。
        let protectedPendingIds = Set(placements.values
            .filter { $0.entry.workspace == workspace && isWithdrawn($0.entry.itemId, since: mark) }
            .map(\.entry.id))
        ReminderCenter.removePending(pending.filter { !protectedPendingIds.contains($0.id) && isStale($0) }.map(\.id))
        ReminderCenter.removeDelivered(delivered.filter { isStale($0) }.map(\.id))
    }

    /// 不等同步，先在本机排上一条，和其他提醒一起算上限。推迟还没送到、或者撤了又没改成时用。
    /// 并发调用按顺序串行执行，添加结束后再次检查上限，确保任何交错都不会超过 60 条。
    func place(_ entry: ReminderPlan.Entry, zone: String) async {
        guard !isPaused else { return }
        lastWithdrawal += 1
        let started = generation, mark = lastWithdrawal
        withdrawals[entry.itemId] = mark
        placements[entry.itemId] = (entry, zone, mark)
        let previous = placementTail
        let task = Task {
            await previous?.value
            await self.performPlace(entry, zone: zone, started: started, mark: mark)
        }
        placementTail = task
        await task.value
    }

    private func performPlace(_ entry: ReminderPlan.Entry, zone: String, started: Int, mark: Int) async {
        guard !isPaused, started == generation, !isWithdrawn(entry.itemId, since: mark) else { return }
        let pending = await ReminderCenter.pending().filter { $0.workspace == entry.workspace }.compactMap(\.entry)
        guard started == generation, !isWithdrawn(entry.itemId, since: mark) else { return }
        let kept = Set(ReminderPlan.placing(entry, among: pending).map(\.id))
        let evicted = pending.filter { !kept.contains($0.id) }
        ReminderCenter.removePending(evicted.map(\.id) + pending.map(\.id).filter { $0 == entry.id })
        for dropped in evicted {
            scheduled[dropped.itemId] = nil
            if placements[dropped.itemId]?.entry.matchesNotification(dropped) == true { placements[dropped.itemId] = nil }
        }
        guard kept.contains(entry.id) else {
            if placements[entry.itemId]?.mark == mark {
                scheduled[entry.itemId] = nil
                placements[entry.itemId] = nil
            }
            return
        }
        guard (try? await ReminderCenter.add(entry, zone: zone)) != nil else {
            if placements[entry.itemId]?.mark == mark {
                scheduled[entry.itemId] = nil
                placements[entry.itemId] = nil
            }
            return
        }
        guard started == generation, !isWithdrawn(entry.itemId, since: mark) else {
            // 刚又排了一次的，新的那条会顶掉这条，不用撤。
            if started != generation || placements[entry.itemId] == nil { ReminderCenter.withdraw([entry.id]) }
            return
        }
        scheduled[entry.itemId] = entry.remindAt
        synced = nil
        // 再核对一次系统待发数量，防止与同步循环最后一次添加交错后超过 60 条。
        await trimOverflow(workspace: entry.workspace, started: started)
    }

    private func trimOverflow(workspace: String, started: Int) async {
        let workspaceEntries = await ReminderCenter.pending().filter { $0.workspace == workspace }.compactMap(\.entry)
        guard started == generation, workspaceEntries.count > ReminderPlan.limit else { return }
        let keptIds = Set(workspaceEntries.sorted { ($0.date, $0.itemId) < ($1.date, $1.itemId) }.prefix(ReminderPlan.limit).map(\.id))
        let overflow = workspaceEntries.filter { !keptIds.contains($0.id) }
        ReminderCenter.removePending(overflow.map(\.id))
        for dropped in overflow {
            scheduled[dropped.itemId] = nil
            if placements[dropped.itemId]?.entry.matchesNotification(dropped) == true { placements[dropped.itemId] = nil }
        }
    }

    func refreshPermission() async { permission = await ReminderCenter.permission() }

    /// 只在本人设提醒、或主动点了打开时才问。
    func requestPermission() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) ?? false
        await refreshPermission()
        return granted
    }

    // MARK: 离开工作区

    /// 停住正在进行的排期，之后报上去的空名单不会被它盖掉。
    func pause() async {
        isPaused = true
        generation += 1
        next = nil
        synced = nil
        let old = running
        running = nil
        old?.cancel()
        await old?.value
        let pendingPlace = placementTail
        placementTail = nil
        await pendingPlace?.value
    }

    func resume() { isPaused = false }

    /// 告诉服务端这台手机一条都没排，提醒改由 Telegram 负责。
    func reportEmpty(to api: FolioAPI, workspace: String) async throws {
        try await api.acknowledgeReminders(deviceId: Self.deviceId(for: workspace), scheduled: [])
    }

    func clear() async {
        await ReminderCenter.removeAll()
        scheduled = [:]
        deliveries = [:]
        withdrawals = [:]
        placements = [:]
        problem = nil
        isPaused = false
    }

    /// 每个工作区一个固定编号，换令牌重新配对也不变。
    static func deviceId(for workspace: String) -> String {
        let key = "reminderDevice-" + FolioGroup.fingerprint(workspace)
        if let known = UserDefaults.standard.string(forKey: key) { return known }
        let fresh = "ios-" + UUID().uuidString.lowercased()
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }
}

/// 与系统通知中心打交道的部分。通知对象不出这里，外面只见到自己的值类型。
enum ReminderCenter {
    enum Key {
        static let item = "itemId"
        static let workspace = "workspace"
        static let remindAt = "remindAt"
        static let zone = "zone"
    }

    static let noticeID = "folio.pending-action"

    struct Pending: Hashable, Sendable {
        let id: String
        let itemId: String
        let remindAt: String
        let workspace: String
        let zone: String
        let title: String
        let body: String
        let category: String

        var isPrivate: Bool { category == ReminderPlan.Category.restricted }
        var entry: ReminderPlan.Entry? {
            WireDate.parse(remindAt).map {
                ReminderPlan.Entry(workspace: workspace, itemId: itemId, remindAt: remindAt, date: $0, title: title, body: body, isPrivate: isPrivate)
            }
        }

        init(_ entry: ReminderPlan.Entry, zone: String) {
            id = entry.id
            itemId = entry.itemId
            remindAt = entry.remindAt
            title = entry.title
            body = entry.body
            category = entry.category
            workspace = entry.workspace
            self.zone = zone
        }

        init(_ request: UNNotificationRequest) {
            let content = request.content
            func info(_ key: String) -> String { content.userInfo[key] as? String ?? "" }
            id = request.identifier
            itemId = info(Key.item)
            remindAt = info(Key.remindAt)
            workspace = info(Key.workspace)
            zone = info(Key.zone)
            title = content.title
            body = content.body
            category = content.categoryIdentifier
        }
    }

    static func registerCategories() {
        let done = UNNotificationAction(identifier: ReminderTap.Action.done.rawValue, title: "完成")
        let hour = UNNotificationAction(identifier: ReminderTap.Action.oneHour.rawValue, title: "1 小时后")
        let tomorrow = UNNotificationAction(identifier: ReminderTap.Action.tomorrow.rawValue, title: "明早 9:00")
        let open = UNNotificationAction(identifier: ReminderTap.Action.open.rawValue, title: "打开 Folio", options: .foreground)
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: ReminderPlan.Category.standard, actions: [done, hour, tomorrow], intentIdentifiers: []),
            UNNotificationCategory(identifier: ReminderPlan.Category.restricted, actions: [open], intentIdentifiers: [])
        ])
    }

    static func permission() async -> ReminderScheduler.Permission {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .notDetermined: .notAsked
        case .denied: .denied
        case .authorized, .provisional, .ephemeral: .allowed
        @unknown default: .denied
        }
    }

    static func pending() async -> [Pending] {
        await UNUserNotificationCenter.current().pendingNotificationRequests()
            .filter { $0.identifier.hasPrefix(ReminderPlan.prefix) }.map(Pending.init)
    }

    static func delivered() async -> [Pending] {
        await UNUserNotificationCenter.current().deliveredNotifications().map(\.request)
            .filter { $0.identifier.hasPrefix(ReminderPlan.prefix) }.map(Pending.init)
    }

    static func add(_ entry: ReminderPlan.Entry, zone: String) async throws {
        let content = UNMutableNotificationContent()
        content.title = entry.title
        content.body = entry.body
        content.sound = .default
        content.categoryIdentifier = entry.category
        content.threadIdentifier = "folio.reminders"
        content.userInfo = [Key.item: entry.itemId, Key.workspace: entry.workspace, Key.remindAt: entry.remindAt, Key.zone: zone]
        // 按 UTC 写死时刻，出差换了时区也在同一瞬间响。
        let calendar = Calendar.gregorian(in: .gmt)
        var moment = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: entry.date)
        moment.calendar = calendar
        moment.timeZone = .gmt
        let trigger = UNCalendarNotificationTrigger(dateMatching: moment, repeats: false)
        try await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: entry.id, content: content, trigger: trigger))
    }

    static func removePending(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids)
    }

    static func removeDelivered(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
    }

    /// 还没响的和已经挂在通知中心的一起撤。
    static func withdraw(_ ids: [String]) {
        removePending(ids)
        removeDelivered(ids)
    }

    static func removeAll() async {
        let ids = await pending().map(\.id) + delivered().map(\.id)
        withdraw(ids + [noticeID])
    }

    /// 点了按钮但没送到服务器时如实说一声，不带条目内容。
    static func notify(_ text: String) async {
        let content = UNMutableNotificationContent()
        content.title = "Folio"
        content.body = text
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: noticeID, content: content, trigger: nil))
    }

    static func dismissNotice() {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [noticeID])
    }
}

/// 在通知上点了什么。从系统对象里抄出来，可以安全地带到主线程。
struct ReminderTap: Sendable {
    enum Action: String, Sendable {
        case done = "folio.done"
        case oneHour = "folio.hour"
        case tomorrow = "folio.tomorrow"
        case open = "folio.open"

        var preset: ReminderPreset? {
            switch self {
            case .oneHour: .oneHour
            case .tomorrow: .tomorrowMorning
            case .done, .open: nil
            }
        }

        var label: String { preset?.label ?? (self == .done ? "完成" : "打开 Folio") }
    }

    let action: Action
    let shown: ReminderCenter.Pending

    /// 点了以后该做什么。
    enum Outcome: Equatable, Sendable {
        /// 不是当前工作区的通知，换过配对或已经解除，什么都不做。
        case ignore
        case open(String)
        case queue(QueuedReminderAction)
    }

    init(action: Action, shown: ReminderCenter.Pending) {
        self.action = action
        self.shown = shown
    }

    func outcome(in workspace: String?, now: Date = Date()) -> Outcome {
        guard shown.workspace == workspace else { return .ignore }
        switch action {
        case .open: return .open(shown.itemId)
        case .done: return .queue(.complete(shown.itemId, workspace: shown.workspace, sourceRemindAt: shown.remindAt, now: now))
        case .oneHour, .tomorrow:
            let target = (action.preset ?? .oneHour).date(from: now, in: TimeZone(identifier: shown.zone) ?? .current)
            return .queue(.snooze(shown.itemId, to: target, workspace: shown.workspace, sourceRemindAt: shown.remindAt, now: now))
        }
    }

    /// 推迟之后本机要先排上的那一条。
    func entry(for snooze: QueuedReminderAction) -> ReminderPlan.Entry? {
        guard snooze.kind == .snooze, let remindAt = snooze.remindAt, let date = WireDate.parse(remindAt) else { return nil }
        return ReminderPlan.Entry(workspace: shown.workspace, itemId: shown.itemId, remindAt: remindAt, date: date,
                                  title: shown.title, body: shown.body, isPrivate: shown.isPrivate, isAwaiting: true)
    }

    /// 不是提醒的通知，或者只是划掉，返回空。
    init?(_ response: UNNotificationResponse) {
        let request = response.notification.request
        guard request.identifier.hasPrefix(ReminderPlan.prefix) else { return nil }
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
            action = .open
        } else if let known = Action(rawValue: response.actionIdentifier) {
            action = known
        } else {
            return nil
        }
        shown = ReminderCenter.Pending(request)
    }
}

/// 系统可能在任何线程回调，这里只抄出数据，处理和回执都放到主线程。
final class NotificationResponder: NSObject, UNUserNotificationCenterDelegate, Sendable {
    static let shared = NotificationResponder()

    private struct Completion: @unchecked Sendable { let call: () -> Void }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let tap = ReminderTap(response), completion = Completion(call: completionHandler)
        Task { @MainActor in
            if let tap { await AppModel.shared.handle(tap) }
            completion.call()
        }
    }

    /// 前台时提醒照常弹出。专注到点由界面自己表现，这里只让它响一声。
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        let id = notification.request.identifier
        if id.hasPrefix(ReminderPlan.prefix) { return completionHandler([.banner, .list, .sound]) }
        completionHandler(id == FocusController.notificationID ? [.sound] : [])
    }
}
