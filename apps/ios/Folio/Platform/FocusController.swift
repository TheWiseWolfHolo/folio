import ActivityKit
import Foundation
import Observation
import UIKit
import UserNotifications

/// 专注计时的唯一来源。界面、灵动岛、锁屏按钮都改这里，再由这里写回系统。
@MainActor
@Observable
final class FocusController {
    static let shared = FocusController()

    struct Session: Codable, Equatable, Sendable {
        static let hiddenTitle = "私密事项"

        var id = UUID().uuidString
        var workspace: String
        var itemId: String?
        var title: String
        var firstStep: String?
        var clock: FocusClock
        var pinZone: TimeZone?
        var targetClock: String?
        var isPinnedOnly: Bool { pinZone != nil }

        static func pinned(_ item: FolioItem, workspace: String, zone: TimeZone) -> Self {
            Session(workspace: workspace, itemId: item.id, title: hiddenTitle, firstStep: nil,
                    clock: FocusClock(minutes: 25), pinZone: zone).verified(against: item)
        }

        static func nextPublic(after id: String?, items: [FolioItem], sealed: Set<String>, due: [FolioItem] = []) -> FolioItem? {
            let open = TodayPlan.open(items)
            let today = open.filter { $0.horizon == .now } + due + open.filter { $0.horizon != .now }
            let start = today.firstIndex { $0.id == id }.map { $0 + 1 } ?? 0
            return (Array(today.dropFirst(start)) + Array(today.prefix(start))).first {
                $0.id != id && !$0.status.isClosed && !$0.isForecastOnly && !$0.isPrivate && !sealed.contains($0.id)
            }
        }

        /// 按条目当前的可见性决定能对外显示什么。查不到条目时按私密处理。
        func verified(against item: FolioItem?) -> Session {
            guard itemId != nil else { return self }
            var next = self
            next.targetClock = nil
            if let item, item.id == itemId, !item.isPrivate {
                next.title = String(item.title.prefix(80))
                if let zone = pinZone, let date = WireDate.parse(item.remindAt)
                    ?? (item.hardDeadlineAt?.count == 10 ? nil : WireDate.parse(item.hardDeadlineAt)) {
                    let parts = Calendar.gregorian(in: zone).dateComponents([.hour, .minute], from: date)
                    next.targetClock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
                }
                next.firstStep = item.firstStep.map { String($0.prefix(80)) }
            } else {
                next.title = Self.hiddenTitle
                next.firstStep = nil
            }
            return next
        }
    }

    private(set) var session: Session?

    @ObservationIgnored private let store = SnapshotFile<Session>(
        file: URL.applicationSupportDirectory.appending(path: "Workspace/focus.json"), options: FolioGroup.protection)
    @ObservationIgnored private var updates: Task<Void, Never>?
    @ObservationIgnored private var alarm: Task<Void, Never>?
    nonisolated static let notificationID = "focus-end"

    private init() {
        // 上次写下的标题可能已经不该露出来了，对过当前条目之前先遮住。
        session = store.load()?.verified(against: nil)
        if session?.clock.isFinished() == true { session?.clock.pause() }
        armAlarm()
    }

    var isRunning: Bool { session?.clock.isRunning == true }

    /// 私密条目不把标题交给锁屏和通知。
    func begin(_ item: FolioItem?, minutes: Int, workspace: String) {
        var clock = FocusClock(minutes: minutes)
        clock.start()
        session = Session(workspace: workspace, itemId: item?.id, title: "专注一会儿", firstStep: nil, clock: clock)
            .verified(against: item)
        askForNotifications()
        commit()
    }

    func pin(_ item: FolioItem, workspace: String, zone: TimeZone) {
        guard !item.status.isClosed else { return }
        var next = Session.pinned(item, workspace: workspace, zone: zone)
        if let current = session, current.workspace == workspace { next.id = current.id }
        session = next
        commit()
    }

    /// 条目有更新时重新核对。变成私密就立刻换掉灵动岛、锁屏和还没响的通知。
    func verify(against item: FolioItem?) {
        guard let current = session else { return }
        let next = current.verified(against: item)
        guard next != current else { return }
        session = next
        if (try? store.save(next)) == nil { store.clear() }
        scheduleNotification()
        syncActivity()
    }

    func toggle() {
        guard let active = session, !active.isPinnedOnly else { return }
        if session?.clock.isRunning == true { session?.clock.pause() } else { session?.clock.start() }
        commit()
    }

    func reset() {
        session?.clock.reset()
        commit()
    }

    /// 拨动表圈途中只改界面，松手时才 `commit`。
    func scrub(to minutes: Int) { session?.clock.set(minutes: minutes) }

    func end() {
        session = nil
        commit()
    }

    func commit() {
        if let session { try? store.save(session) } else { store.clear() }
        armAlarm()
        scheduleNotification()
        syncActivity()
    }

    /// 回到前台时补上在别处发生的变化，例如锁屏上手动划掉了实时活动。
    func resume() {
        if session?.clock.isRunning == true, session?.clock.isFinished() == true { finish(announce: false) }
        commit()
    }

    func finishUpdates() async { await updates?.value }

    // MARK: 到点

    private func armAlarm() {
        alarm?.cancel()
        guard let session, session.clock.isRunning else { return }
        let wait = session.clock.remaining()
        alarm = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.finish(announce: true)
        }
    }

    private func finish(announce: Bool) {
        guard session?.clock.isFinished() == true else { return }
        session?.clock.pause()
        if let session { try? store.save(session) }
        if announce, UIApplication.shared.applicationState == .active { Haptics.success() }
        syncActivity()
    }

    private func askForNotifications() {
        Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) }
    }

    private func scheduleNotification() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [Self.notificationID])
        guard let session, !session.isPinnedOnly else { return center.removeDeliveredNotifications(withIdentifiers: [Self.notificationID]) }
        guard session.clock.isRunning else { return }
        let content = UNMutableNotificationContent()
        content.title = "时间到"
        content.body = session.title
        content.sound = .default
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, session.clock.remaining()), repeats: false)
        center.add(UNNotificationRequest(identifier: Self.notificationID, content: content, trigger: trigger))
    }

    // MARK: 实时活动

    /// 更新排队执行，连续操作时以最后一次为准。
    private func syncActivity() {
        let previous = updates
        updates = Task {
            await previous?.value
            await pushActivity()
        }
    }

    private func pushActivity() async {
        let running = Activity<FolioFocusAttributes>.activities
        guard let session else {
            for activity in running { await activity.end(nil, dismissalPolicy: .immediate) }
            return
        }
        let state = FolioFocusAttributes.ContentState(title: session.title, firstStep: session.firstStep,
                                                      clock: session.clock, isDone: session.clock.isFinished(),
                                                      isPinnedOnly: session.isPinnedOnly, targetClock: session.targetClock)
        let content = ActivityContent(state: state, staleDate: session.clock.endsAt)
        let current = running.first { activity in
            activity.attributes.sessionId == session.id && (activity.activityState == .active || activity.activityState == .stale)
        }
        for activity in running where activity.id != current?.id {
            await activity.end(nil, dismissalPolicy: .immediate)
        }
        if let current {
            await current.update(content)
        } else if session.isPinnedOnly || session.clock.isRunning, ActivityAuthorizationInfo().areActivitiesEnabled,
                  UIApplication.shared.applicationState == .active {
            _ = try? Activity.request(attributes: FolioFocusAttributes(sessionId: session.id), content: content, pushType: nil)
        }
    }
}
