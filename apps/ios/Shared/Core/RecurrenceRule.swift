import Foundation

/// 与 packages/core 的 `RecurrenceRuleSchema` 同一套写法，周一到周日是 1 到 7。
enum RecurrenceRule: Hashable, Sendable {
    case daily, weekdays
    case weekly([Int])
    case monthly(Int)
    case afterDone(Int)

    /// 认不出或超出范围的写法返回空，不猜。周几会去重并排好序。
    init?(_ raw: String?) {
        guard let raw else { return nil }
        let parts = raw.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        switch (parts[0], parts.count) {
        case ("daily", 1): self = .daily
        case ("weekdays", 1): self = .weekdays
        case ("weekly", 2):
            let days = parts[1].split(separator: ",", omittingEmptySubsequences: false).map { Self.number(String($0), in: 1...7) }
            guard !days.isEmpty, !days.contains(nil) else { return nil }
            self = .weekly(Set(days.compactMap { $0 }).sorted())
        case ("monthly", 2):
            guard let day = Self.number(parts[1], in: 1...31) else { return nil }
            self = .monthly(day)
        case ("after_done", 2):
            guard let days = Self.number(parts[1], in: 1...365) else { return nil }
            self = .afterDone(days)
        default: return nil
        }
    }

    /// 只收不带前导零的十进制数，和服务端的正则一致。
    private static func number(_ text: String, in range: ClosedRange<Int>) -> Int? {
        guard let value = Int(text), String(value) == text, range.contains(value) else { return nil }
        return value
    }

    var raw: String {
        switch self {
        case .daily: "daily"
        case .weekdays: "weekdays"
        case .weekly(let days): "weekly:" + Set(days).sorted().map(String.init).joined(separator: ",")
        case .monthly(let day): "monthly:\(day)"
        case .afterDone(let days): "after_done:\(days)"
        }
    }

    static let dayNames = ["一", "二", "三", "四", "五", "六", "日"]

    var label: String {
        switch self {
        case .daily: "每天"
        case .weekdays: "工作日"
        case .weekly(let days): "每周" + days.map { Self.dayNames[$0 - 1] }.joined(separator: "、")
        case .monthly(let day): "每月 \(day) 日"
        case .afterDone(let days): "完成后隔 \(days) 天"
        }
    }

    /// 列表行上用的短写。
    var compactLabel: String {
        switch self {
        case .weekly(let days) where days.count > 2: "每周\(days.count)天"
        case .monthly(let day): "每月\(day)日"
        case .afterDone(let days): "隔\(days)天"
        default: label
        }
    }
}
