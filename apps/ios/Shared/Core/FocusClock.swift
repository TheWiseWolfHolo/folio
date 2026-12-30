import Foundation

/// 专注倒计时。运行时只记结束时刻，暂停时记剩余秒数，退到后台、重启后都算得回来。
struct FocusClock: Codable, Hashable, Sendable {
    static let presets = [5, 15, 25, 45]
    static let maxMinutes = 60

    private(set) var duration: TimeInterval
    private(set) var pausedRemaining: TimeInterval
    private(set) var endsAt: Date?

    init(minutes: Int) {
        let seconds = TimeInterval(Self.clamp(minutes) * 60)
        duration = seconds
        pausedRemaining = seconds
    }

    static func clamp(_ minutes: Int) -> Int { min(maxMinutes, max(1, minutes)) }

    var isRunning: Bool { endsAt != nil }
    var minutes: Int { Int((duration / 60).rounded()) }

    func remaining(at now: Date = Date()) -> TimeInterval {
        guard let endsAt else { return pausedRemaining }
        return min(duration, max(0, endsAt.timeIntervalSince(now)))
    }

    /// 已经过去的比例，0 到 1。
    func progress(at now: Date = Date()) -> Double {
        duration > 0 ? min(1, max(0, 1 - remaining(at: now) / duration)) : 0
    }

    func isFinished(at now: Date = Date()) -> Bool { remaining(at: now) <= 0 }

    /// 倒计时视图用的起止时间。
    var interval: ClosedRange<Date>? {
        endsAt.map { $0.addingTimeInterval(-duration)...$0 }
    }

    mutating func start(at now: Date = Date()) {
        guard endsAt == nil else { return }
        if pausedRemaining <= 0 { pausedRemaining = duration }
        endsAt = now.addingTimeInterval(pausedRemaining)
    }

    mutating func pause(at now: Date = Date()) {
        guard endsAt != nil else { return }
        pausedRemaining = remaining(at: now)
        endsAt = nil
    }

    mutating func reset() {
        endsAt = nil
        pausedRemaining = duration
    }

    /// 拨动表圈时调用，会停下计时。
    mutating func set(minutes: Int) { self = FocusClock(minutes: minutes) }

    static func text(_ seconds: TimeInterval) -> String {
        let total = max(0, Int(seconds.rounded(.up)))
        return String(format: "%02d:%02d", total / 60, total % 60)
    }
}

/// 表圈一圈 60 分钟，12 点方向是 60。
enum FocusDial {
    static let pointsPerMinute: Double = 10

    /// 触点相对圆心的位置换算成分钟，范围 0 到 60。
    static func minutes(dx: Double, dy: Double) -> Double {
        let turn = atan2(dx, -dy) / (2 * .pi)
        return (turn < 0 ? turn + 1 : turn) * 60
    }

    /// 跨过 12 点时停在端点，不会从 60 分钟跳回 1 分钟。
    static func scrub(from previous: Double, to raw: Double) -> Double {
        let step = raw - previous
        if step < -30 { return 60 }
        if step > 30 { return 1 }
        return min(60, max(1, raw))
    }

    /// 横向游标尺向左拖增加分钟。
    static func vernier(from start: Double, translation: Double) -> Double {
        min(60, max(1, start - translation / pointsPerMinute))
    }
}

enum DayCapacity {
    static func fraction(planned: Int, limit: Int) -> Double {
        limit > 0 ? min(1, max(0, Double(planned) / Double(limit))) : 0
    }

    static func isOver(planned: Int, limit: Int) -> Bool { planned > limit }

    /// 今天已经过去的比例。
    static func dayProgress(at now: Date = Date(), calendar: Calendar = .current) -> Double {
        guard let day = calendar.dateInterval(of: .day, for: now), day.duration > 0 else { return 0 }
        return min(1, max(0, now.timeIntervalSince(day.start) / day.duration))
    }

    static func summary(open: Int, done: Int, effortMin: Int, now: Date = Date()) -> String {
        var parts = [open > 0 ? "\(open) 项待办" : "没有待办"]
        if done > 0 { parts.append("已完成 \(done) 项") }
        if effortMin > 0 {
            let finish = now.addingTimeInterval(TimeInterval(effortMin * 60))
            parts.append("约 " + finish.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)
                .locale(Locale(identifier: "zh_CN"))) + " 做完")
        }
        return parts.joined(separator: "，")
    }
}
