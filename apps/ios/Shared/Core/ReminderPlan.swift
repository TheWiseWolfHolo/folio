import Foundation
@preconcurrency import UserNotifications

enum ReminderPreset: String, CaseIterable, Codable, Hashable, Sendable {
    case fifteenMin = "15m"
    case oneHour = "1h"
    case tonight = "tonight"
    case nextStart = "next_start"
    case tomorrowMorning = "tomorrow_9am"

    static let choices: [Self] = [.fifteenMin, .oneHour, .tonight, .nextStart]

    func label(settings: WorkspaceSettings?) -> String {
        switch self {
        case .fifteenMin: "15 分钟后"
        case .oneHour: "1 小时后"
        case .tonight: "今晚 " + (settings?.eveningClock ?? "21:00")
        case .nextStart: "下次开盘 " + (settings?.startClock ?? "11:00")
        case .tomorrowMorning: "明早 9:00"
        }
    }

    func date(from now: Date = Date(), in zone: TimeZone, settings: WorkspaceSettings? = nil,
              dayStartTime: String? = nil) -> Date {
        let calendar = Calendar.gregorian(in: zone)
        switch self {
        case .fifteenMin: return now.addingTimeInterval(900)
        case .oneHour: return now.addingTimeInterval(3600)
        case .tonight: return Self.next(settings?.eveningClock ?? "21:00", after: now, calendar: calendar)
        case .nextStart: return Self.next(dayStartTime ?? settings?.startClock ?? "11:00", after: now, calendar: calendar)
        case .tomorrowMorning:
            let tomorrow = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now)) ?? now
            return Self.next("09:00", after: tomorrow, calendar: calendar)
        }
    }

    static func next(_ clock: String, after now: Date, calendar: Calendar) -> Date {
        let parts = clock.split(separator: ":").compactMap { Int($0) }
        let time = DateComponents(hour: parts.first, minute: parts.last, second: 0)
        return calendar.nextDate(after: now, matching: time, matchingPolicy: .nextTime) ?? now
    }
}

enum ReminderSnooze: Equatable, Sendable {
    case preset(ReminderPreset)
    case at(String)

    var body: JSONValue {
        switch self {
        case .preset(let preset): .object(["preset": .string(preset.rawValue)])
        case .at(let time): .object(["remindAt": .string(time)])
        }
    }
}

/// 哪些提醒交给手机本地排期，以及通知上能写什么。
struct ReminderPlan: Equatable, Sendable {
    /// 系统每个 App 最多留 64 条待发通知，留 2 条给简报、4 条给专注和补传提示。
    static let limit = 58
    /// 服务端名单一次最多给这么多条，不满就是全部。
    static let serverLimit = 64
    static let prefix = "folio.rem."
    static let privateTitle = "有一项私密提醒到了时间"

    enum Category {
        static let standard = "folio.reminder"
        /// 只有「打开 Folio」，不能在锁屏上直接完成或推迟。
        static let restricted = "folio.reminder.private"
    }

    struct Entry: Equatable, Identifiable, Sendable {
        let workspace: String
        let itemId: String
        let remindAt: String
        let date: Date
        let title: String
        let body: String
        let isPrivate: Bool
        /// 本机刚推迟、服务器还不知道的。照样响，但不能报成已排好。
        var isAwaiting = false
        var tier: RemindTier = .standard
        var firstStep: String?

        var interruptionLevel: UNNotificationInterruptionLevel { tier == .passive ? .passive : .active }

        var id: String { ReminderPlan.identifier(for: itemId, workspace: workspace) }
        var category: String { isPrivate ? Category.restricted : Category.standard }
        var ack: ReminderAck { ReminderAck(itemId: itemId, remindAt: remindAt) }

        /// 比较能经 `UNNotificationRequest` 往返保存的字段（不含仅内存态的 `isAwaiting`），用于淘汰时准确清理 `placements`。
        func matchesNotification(_ other: Entry) -> Bool {
            id == other.id && remindAt == other.remindAt && title == other.title && body == other.body && isPrivate == other.isPrivate && tier == other.tier
        }
    }

    let entries: [Entry]
    /// 能报给服务端的，不含还没送达的推迟。
    var confirmed: [Entry] { entries.filter { !$0.isAwaiting } }

    /// 带上工作区指纹，两个工作区的通知不会互相顶掉或认错。
    static func identifier(for itemId: String, workspace: String) -> String {
        prefix + FolioGroup.fingerprint(workspace) + "." + itemId
    }

    static func isPrivate(_ visibility: Visibility, listSlug: String) -> Bool { visibility != .standard || listSlug == "private" }

    /// 条目变成这样以后，已经排好或挂着的旧通知要马上撤掉，不等联网。
    static func mustWithdraw(from old: FolioItem, to new: FolioItem) -> Bool {
        let turnedPrivate = isPrivate(new.visibility, listSlug: new.listSlug) && !isPrivate(old.visibility, listSlug: old.listSlug)
        return turnedPrivate || old.remindTier != new.remindTier || (new.status.isClosed && !old.status.isClosed) || !QueuedReminderAction.isSame(old.remindAt, new.remindAt)
    }

    /// 系统里的一条通知和条目现在的样子对不上。还没送达的推迟目标算对得上。
    static func isStale(remindAt: String, isPrivate isMasked: Bool, for item: FolioItem, snoozes: [QueuedReminderAction]) -> Bool {
        if item.status.isClosed { return true }
        if isPrivate(item.visibility, listSlug: item.listSlug), !isMasked { return true }
        if QueuedReminderAction.isSame(remindAt, item.remindAt) { return false }
        return !snoozes.contains {
            $0.kind == .snooze && $0.itemId == item.id && QueuedReminderAction.isSame($0.remindAt, remindAt) && $0.accepts(item.remindAt)
        }
    }

    /// 提前撤回本地通知后，只有在服务端明确拒收且不涉及转私密、移入隐藏清单、冲突或已删除时，才能照本地旧条目排回去。
    /// 网络超时、5xx 或 412 时服务端可能已落盘，绝不能重新排回旧公开标题。
    static func mayRestore(patch: ItemPatch, after error: Error, lists: [ListBucket] = []) -> Bool {
        if patch[.visibility] == .string(Visibility.restricted.rawValue) { return false }
        if case .string(let slug)? = patch[.listSlug],
           slug == "private" || lists.contains(where: { $0.slug == slug && $0.aiHidden }) {
            return false
        }
        guard case .server(let status, _, _) = error as? FolioAPIError else { return false }
        return status == 400 || status == 403 || status == 422
    }

    /// 供主 App 和小组件共用：当场撤掉待发和已送达的提醒通知。
    static func withdrawLocal(identifier: String) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    static func withdrawLocal(itemId: String, workspace: String) {
        withdrawLocal(identifier: identifier(for: itemId, workspace: workspace))
    }

    /// 在普通同步里，排除本次开始后被撤回或由本地临时排好的条目，并把本地保留条数算进 58 条上限。
    static func entriesKeepingPreserved(from entries: [Entry], excludedItemIds: Set<String>, preservedCount: Int) -> [Entry] {
        let budget = max(0, limit - max(0, preservedCount))
        return Array(entries.filter { !excludedItemIds.contains($0.itemId) }.prefix(budget))
    }

    /// 单独给一个条目排，用本机已知的内容。已关闭、没设提醒或已经过点的返回空，有没送达的推迟就按推迟后的时间。
    static func entry(for item: FolioItem, workspace: String, lists: [ListBucket], snoozes: [QueuedReminderAction], now: Date = Date()) -> Entry? {
        guard !item.status.isClosed, let remindAt = item.remindAt else { return nil }
        let snooze = snoozes.last { $0.kind == .snooze && $0.itemId == item.id && $0.accepts(remindAt) }
        let source = Source(id: item.id, title: item.title, visibility: item.visibility, remindAt: remindAt,
                            tier: item.remindTier, firstStep: item.firstStep, rule: item.recurrenceRule, listSlug: item.listSlug)
        var entry = Self.entry(source, at: snooze?.remindAt ?? remindAt, workspace: workspace, lists: lists, now: now)
        entry?.isAwaiting = snooze != nil
        return entry
    }

    /// 断网时临时加一条，同样不超过上限，超出的是时间最晚的那条。
    static func placing(_ entry: Entry, among scheduled: [Entry]) -> [Entry] {
        capped(scheduled.filter { $0.id != entry.id } + [entry])
    }

    private static func capped(_ entries: [Entry]) -> [Entry] {
        Array(entries.sorted { ($0.date, $0.itemId) < ($1.date, $1.itemId) }.prefix(limit))
    }

    private struct Source {
        let id: String
        let title: String
        let visibility: Visibility
        let remindAt: String
        let tier: RemindTier
        let firstStep: String?
        let rule: String?
        let listSlug: String
    }

    /// - known: 本机快照里的条目。本机已经知道关闭或转私密的，以本机为准。
    ///   服务端的名单从最早的排起，不排除过点还没关的条目，攒多了会把后面的挤出去，这时也用它补回来。
    /// - snoozes: 还没送达的推迟，按推迟后的时间排。
    /// - placed: 系统里已经排着的，名单不全时用来找回推迟过的条目。
    /// - excludedFromFallback: 刚撤回但结果不确定（如超时）的条目，在服务器重新核实前不从旧 `known` 补排。
    init(_ upcoming: [UpcomingReminderItem], workspace: String, known: [FolioItem] = [], lists: [ListBucket] = [],
         sealed: Set<String> = [], snoozes: [QueuedReminderAction] = [], placed: [Entry] = [], excludedFromFallback: Set<String> = [], now: Date = Date()) {
        let local = Dictionary(known.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let waiting = Dictionary(snoozes.filter { $0.kind == .snooze }.map { ($0.itemId, $0) }, uniquingKeysWith: { _, last in last })
        var seen = Set<String>()
        var sources: [Source] = []
        for item in upcoming where seen.insert(item.id).inserted {
            let mine = local[item.id]
            if mine?.status.isClosed == true { continue }
            let isMinePrivate = mine.map { Self.isPrivate($0.visibility, listSlug: $0.listSlug) } == true
                || sealed.contains(item.id)
            sources.append(Source(id: item.id, title: item.title, visibility: isMinePrivate ? .restricted : item.visibility,
                                  remindAt: item.remindAt, tier: item.effectiveTier, firstStep: item.firstStep,
                                  rule: item.recurrenceRule, listSlug: item.listSlug))
        }
        let isPartial = upcoming.count >= Self.serverLimit
        if isPartial {
            for item in known where !item.status.isClosed && !excludedFromFallback.contains(item.id) {
                guard let remindAt = item.remindAt, seen.insert(item.id).inserted else { continue }
                sources.append(Source(id: item.id, title: item.title, visibility: sealed.contains(item.id) ? .restricted : item.visibility,
                                      remindAt: remindAt,
                                      tier: item.remindTier, firstStep: item.firstStep, rule: item.recurrenceRule, listSlug: item.listSlug))
            }
        }
        var entries = sources.compactMap { source -> Entry? in
            let snooze = waiting[source.id].flatMap { $0.accepts(source.remindAt) ? $0 : nil }
            var entry = Self.entry(source, at: snooze?.remindAt ?? source.remindAt, workspace: workspace, lists: lists, now: now)
            entry?.isAwaiting = snooze != nil
            return entry
        }
        if isPartial {
            entries += placed.filter { entry in
                entry.workspace == workspace && entry.date > now && !seen.contains(entry.itemId)
                    && QueuedReminderAction.isSame(entry.remindAt, waiting[entry.itemId]?.remindAt)
            }.map { entry in
                var entry = entry
                entry.isAwaiting = true
                return entry
            }
        }
        self.entries = Self.capped(entries)
    }

    private static func entry(_ source: Source, at remindAt: String, workspace: String, lists: [ListBucket], now: Date) -> Entry? {
        guard let date = WireDate.parse(remindAt), date.timeIntervalSince(now) > 1 else { return nil }
        guard !isPrivate(source.visibility, listSlug: source.listSlug), !lists.contains(where: { $0.slug == source.listSlug && $0.aiHidden }) else {
            return Entry(workspace: workspace, itemId: source.id, remindAt: remindAt, date: date, title: privateTitle, body: "", isPrivate: true, tier: source.tier)
        }
        let details = [source.listSlug == "inbox" ? nil : Labels.list(source.listSlug, in: lists), RecurrenceRule(source.rule)?.label]
        return Entry(workspace: workspace, itemId: source.id, remindAt: remindAt, date: date, title: String(source.title.prefix(160)),
                     body: details.compactMap { $0 }.joined(separator: " · "), isPrivate: false, tier: source.tier,
                     firstStep: source.firstStep.map { String($0.prefix(100)) })
    }
}

/// 提醒行下面那句「谁来叫你」。
enum ReminderAssurance {
    static func text(remindAt: String, delivery: UpcomingReminderItem.Delivery?, isOnPhone: Bool, isPrivate: Bool,
                     tier: RemindTier = .standard, alarmScheduled: Bool = false,
                     now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date = WireDate.parse(remindAt) else { return "提醒时间认不出来，重新选一个" }
        var parts = [moment(date, now: now, calendar: calendar)]
        let isOverdue = date <= now
        if tier == .passive {
            if isOnPhone || delivery?.iosScheduled == true {
                parts.append(isOverdue ? "已进通知中心" : "静默已排好")
            } else {
                parts.append(isOverdue ? "时间已过" : "手机通知未开启")
            }
            if isPrivate { parts.append("私密脱敏") }
            return parts.joined(separator: " · ")
        }
        if tier == .alarm && !isOverdue {
            parts.append(alarmScheduled ? "闹钟已排好" : (isOnPhone ? "降级为普通提醒" : "本机未排好"))
            if isPrivate { parts.append("私密脱敏") }
            return parts.joined(separator: " · ")
        }
        switch delivery?.telegramState {
        case "failed": parts.append("Telegram 发送失败")
        case "sent": parts.append("Telegram 已送达")
        default:
            if isOnPhone || delivery?.iosScheduled == true {
                parts.append(isOverdue ? "手机已提醒" : "手机已排好")
            } else {
                parts.append(isOverdue ? "时间已过" : "Telegram 兜底")
            }
        }
        if isPrivate { parts.append("私密脱敏") }
        return parts.joined(separator: " · ")
    }

    static func moment(_ date: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let clock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        switch days {
        case -1: return "昨天 " + clock
        case 0: return "今天 " + clock
        case 1: return "明天 " + clock
        default:
            let day = "\(parts.month ?? 1)月\(parts.day ?? 1)日 " + clock
            return parts.year == calendar.component(.year, from: now) ? day : "\(parts.year ?? 0)年" + day
        }
    }
}
