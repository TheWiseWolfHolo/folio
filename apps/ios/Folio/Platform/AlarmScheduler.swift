import Foundation
import Observation
#if canImport(AlarmKit)
import AlarmKit
import SwiftUI
#endif

@MainActor
@Observable
final class AlarmScheduler {
    enum Permission { case unavailable, notAsked, allowed, denied }
    enum PlaceOutcome: Equatable { case scheduled, inFlight, failed }

    private(set) var permission: Permission = .unavailable
    private(set) var problem: String?
    private(set) var scheduled: [String: String] = [:]

    // 只保存核对排期所需的编号、时间和内容指纹。标题和第一步不进偏好设置。
    private struct Record: Codable, Equatable {
        let id: UUID
        let workspace: String
        let item: String
        let time: String
        let masked: Bool
        let digest: String
    }

    private static let key = "folio.alarms"
    @ObservationIgnored private var records: [UUID: Record] = [:] {
        didSet {
            if let data = try? JSONEncoder().encode(Array(records.values)) {
                UserDefaults.standard.set(data, forKey: Self.key)
            }
        }
    }
    @ObservationIgnored private var inFlight = Set<UUID>()

    init() {
        if let data = UserDefaults.standard.data(forKey: Self.key),
           let saved = try? JSONDecoder().decode([Record].self, from: data) {
            records = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        }
        refreshPermission()
    }

    func refreshPermission() {
        #if canImport(AlarmKit)
        switch AlarmManager.shared.authorizationState {
        case .authorized: permission = .allowed
        case .notDetermined: permission = .notAsked
        case .denied: permission = .denied
        @unknown default: permission = .unavailable
        }
        #endif
    }

    func requestPermission() async {
        #if canImport(AlarmKit)
        refreshPermission()
        guard permission == .notAsked else { return }
        do {
            _ = try await AlarmManager.shared.requestAuthorization()
            problem = nil
        } catch { problem = "无法请求系统闹钟权限" }
        refreshPermission()
        #endif
    }

    func withdraw(_ item: String, workspace: String, time: String? = nil) {
        let fp = FolioGroup.fingerprint(workspace)
        for record in records.values where record.item == item && record.workspace == fp {
            if let time, !QueuedReminderAction.isSame(record.time, time) { continue }
            cancel(record.id)
        }
    }

    private func cancel(_ id: UUID) {
        #if canImport(AlarmKit)
        do { try AlarmManager.shared.cancel(id: id) }
        catch {
            if (try? AlarmManager.shared.alarms.contains { $0.id == id }) != false {
                problem = "部分系统闹钟未能撤回"
                return
            }
        }
        #endif
        if let record = records.removeValue(forKey: id), scheduled[record.item] == record.time {
            scheduled[record.item] = nil
        }
    }

    func clear() {
        var ids = Set(records.keys)
        #if canImport(AlarmKit)
        if let alarms = try? AlarmManager.shared.alarms { ids.formUnion(alarms.map(\.id)) }
        #endif
        for id in ids { cancel(id) }
        scheduled = [:]
    }

    func sweep(workspace: String, known: [String: FolioItem], snoozes: [QueuedReminderAction]) {
        refreshPermission()
        problem = nil
        let fp = FolioGroup.fingerprint(workspace)
        if permission != .allowed { scheduled = [:] }
        for record in records.values {
            guard record.workspace == fp, permission == .allowed else { cancel(record.id); continue }
            guard let item = known[record.item] else { continue }
            if item.remindTier != .alarm || ReminderPlan.isStale(remindAt: record.time, isPrivate: record.masked,
                                                                 for: item, snoozes: snoozes) {
                cancel(record.id)
            }
        }
    }

    nonisolated static func preservedAck(recordItem: String, recordTime: String, masked: Bool,
                                         upcoming: [String: UpcomingReminderItem],
                                         withdrawn: Set<String>) -> ReminderAck? {
        guard !withdrawn.contains(recordItem),
              let item = upcoming[recordItem],
              item.effectiveTier == .alarm,
              (!item.isPrivate || masked),
              QueuedReminderAction.isSame(item.remindAt, recordTime) else { return nil }
        return ReminderAck(itemId: item.id, remindAt: item.remindAt)
    }

    func activeSnoozingAcks(workspace: String, upcoming: [String: UpcomingReminderItem],
                            excluding withdrawn: Set<String>) -> [ReminderAck] {
        #if canImport(AlarmKit)
        guard permission == .allowed, let alarms = try? AlarmManager.shared.alarms else { return [] }
        let fp = FolioGroup.fingerprint(workspace)
        var result: [ReminderAck] = []
        for alarm in alarms {
            guard alarm.state == .countdown || alarm.state == .alerting || alarm.state == .paused else { continue }
            guard let record = records[alarm.id], record.workspace == fp else { continue }
            if let ack = Self.preservedAck(recordItem: record.item, recordTime: record.time, masked: record.masked,
                                           upcoming: upcoming, withdrawn: withdrawn) {
                scheduled[record.item] = record.time
                result.append(ack)
            }
        }
        return result
        #else
        return []
        #endif
    }

    func reconcile(entries: [ReminderPlan.Entry], upcoming: [String: UpcomingReminderItem], preserving: Set<String>) {
        #if canImport(AlarmKit)
        let wanted = Set(entries.filter { $0.tier == .alarm }.map {
            FolioAlarmMetadata.identifier(workspace: $0.workspace, itemId: $0.itemId, remindAt: $0.remindAt)
        })
        if let alarms = try? AlarmManager.shared.alarms {
            let live = Set(alarms.map(\.id))
            for id in live where records[id] == nil && !inFlight.contains(id) { cancel(id) }
            for id in records.keys where !live.contains(id) && !inFlight.contains(id) {
                if let old = records.removeValue(forKey: id) { scheduled[old.item] = nil }
            }
        }
        for record in records.values where !preserving.contains(record.item) && !wanted.contains(record.id) {
            // 贪睡期间原定时间已经过去。只要仍然是同一条有效闹钟，就保留系统的倒计时。
            if Self.preservedAck(recordItem: record.item, recordTime: record.time, masked: record.masked,
                                 upcoming: upcoming, withdrawn: preserving) != nil,
               let date = WireDate.parse(record.time), date <= Date() { continue }
            cancel(record.id)
        }
        #endif
    }

    func place(_ entry: ReminderPlan.Entry, stillValid: () -> Bool) async -> PlaceOutcome {
        #if canImport(AlarmKit)
        guard entry.tier == .alarm, permission == .allowed, entry.date > Date(), stillValid() else { return .failed }
        let metadata = FolioAlarmMetadata(entry)
        let id = FolioAlarmMetadata.identifier(workspace: entry.workspace, itemId: entry.itemId, remindAt: entry.remindAt)
        let record = Record(id: id, workspace: metadata.workspaceFingerprint, item: entry.itemId,
                            time: entry.remindAt, masked: entry.isPrivate,
                            digest: FolioGroup.fingerprint(metadata.title + "\n" + (metadata.firstStep ?? "")))
        if records[id] == record, (try? AlarmManager.shared.alarms.contains { $0.id == id }) == true {
            scheduled[entry.itemId] = entry.remindAt
            return .scheduled
        }
        guard inFlight.insert(id).inserted else { return .inFlight }
        defer { inFlight.remove(id) }
        for old in records.values where old.item == entry.itemId && old.workspace == record.workspace {
            cancel(old.id)
        }
        let snoozeButton = AlarmButton(text: "贪睡 10 分钟", textColor: .white, systemImageName: "zzz")
        let alert: AlarmPresentation.Alert
        if #available(iOS 26.1, *) {
            alert = AlarmPresentation.Alert(
                title: "\(metadata.title)",
                secondaryButton: snoozeButton,
                secondaryButtonBehavior: .countdown)
        } else {
            alert = AlarmPresentation.Alert(
                title: "\(metadata.title)",
                stopButton: AlarmButton(text: "停止", textColor: .white, systemImageName: "stop.circle"),
                secondaryButton: snoozeButton,
                secondaryButtonBehavior: .countdown)
        }
        let countdown = AlarmPresentation.Countdown(title: "\(metadata.title)")
        let presentation = AlarmPresentation(alert: alert, countdown: countdown, paused: nil)
        let attributes = AlarmAttributes(presentation: presentation, metadata: metadata, tintColor: Palette.signal)
        // 停止按钮只静音，不隐式把事项标成完成，也避免在锁屏直接完成私密条目。
        let configuration = AlarmManager.AlarmConfiguration<FolioAlarmMetadata>(
            countdownDuration: Alarm.CountdownDuration(preAlert: nil, postAlert: 10 * 60),
            schedule: .fixed(entry.date),
            attributes: attributes,
            sound: .default)
        do {
            _ = try await AlarmManager.shared.schedule(id: id, configuration: configuration)
            records[id] = record
            guard stillValid() else { cancel(id); return .failed }
            scheduled[entry.itemId] = entry.remindAt
            return .scheduled
        } catch {
            refreshPermission()
            return .failed
        }
        #else
        return .failed
        #endif
    }
}
