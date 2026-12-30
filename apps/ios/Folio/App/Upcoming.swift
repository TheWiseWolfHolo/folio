import Foundation

/// 「接下来」的时间线。近 90 天听服务端的，含按重复规则推算出来的后几期；再往后只列手上条目自己写着的日子。
struct Upcoming: Equatable, Sendable {
    static let days = 90
    private static let farthest = 365

    enum Reach: String, CaseIterable, Sendable {
        case week, month, year

        var label: String {
            switch self {
            case .week: "7 天内"
            case .month: "一个月内"
            case .year: "一年内"
            }
        }
    }

    struct Entry: Equatable, Identifiable, Sendable {
        let itemId: String
        let title: String
        let listSlug: String
        let date: String
        let hardDeadlineAt: String?
        let remindAt: String?
        /// 推算出来的后几期，只能看，点了回到原条目。
        let isProjected: Bool

        var id: String { itemId + "@" + date }
    }

    struct Day: Equatable, Identifiable, Sendable {
        let date: String
        /// 和前一个有事的日子之间空了几天。
        let gap: Int
        let entries: [Entry]

        var id: String { date }
    }

    struct Stretch: Equatable, Identifiable, Sendable {
        let reach: Reach
        let days: [Day]

        var id: String { reach.rawValue }
        var count: Int { days.reduce(0) { $0 + $1.entries.count } }
    }

    let stretches: [Stretch]
    /// 差不多天天都有的只提一次，不逐日列。
    let routineIds: [String]

    var entries: [Entry] { stretches.flatMap { $0.days.flatMap(\.entries) } }

    /// 清单里先看近的，日子在 30 天以后的收起来。没写日子的算近的。
    static func part(_ items: [FolioItem], today: String, zone: TimeZone) -> (near: [FolioItem], later: [FolioItem]) {
        let edge = CalendarDay.shift(today, days: 30)
        let isLater = { (item: FolioItem) in !item.status.isClosed && (item.day(in: zone).map { $0 > edge } ?? false) }
        return (items.filter { !isLater($0) }, items.filter(isLater))
    }

    init(agenda: AgendaResponse?, items: [FolioItem], today: String, zone: TimeZone) {
        let known = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var found: [Entry] = [], covered = Set<String>()
        for entry in agenda?.upcoming ?? [] where entry.date > today && known[entry.itemId]?.status.isClosed != true {
            found.append(Entry(itemId: entry.itemId, title: known[entry.itemId]?.title ?? entry.title, listSlug: entry.listSlug, date: entry.date,
                               hardDeadlineAt: entry.hardDeadlineAt, remindAt: entry.remindAt, isProjected: entry.projected))
            if !entry.projected { covered.insert(entry.itemId) }
        }
        // 没连上服务端时，手上条目的日子照样列得出来，只是没有推算的后几期。
        let last = CalendarDay.shift(today, days: Self.farthest)
        for item in items where !item.status.isClosed && !item.isForecastOnly && !covered.contains(item.id) {
            let dates = [CalendarDay.of(item.hardDeadlineAt, in: zone), CalendarDay.of(item.remindAt, in: zone)].compactMap { $0 }
            guard let date = dates.filter({ $0 > today }).min(), date <= last, agenda.map({ date >= $0.windowEndDate }) ?? true else { continue }
            found.append(Entry(itemId: item.id, title: item.title, listSlug: item.listSlug, date: date,
                               hardDeadlineAt: item.hardDeadlineAt, remindAt: item.remindAt, isProjected: false))
        }

        let routines = Set(items.filter { ["daily", "weekdays", "after_done:1"].contains($0.recurrenceRule ?? "") }.map(\.id))
        var seen = Set<String>()
        routineIds = found.map(\.itemId).filter { routines.contains($0) && seen.insert($0).inserted }

        let month = CalendarDay.shift(today, months: 1, day: CalendarDay.dayOfMonth(today))
        let byDay = Dictionary(grouping: found.filter { !routines.contains($0.itemId) }, by: \.date)
        var previous = today, days: [Reach: [Day]] = [:]
        for date in byDay.keys.sorted() {
            let entries = (byDay[date] ?? []).sorted {
                ($0.remindAt ?? "", $0.isProjected ? 1 : 0, $0.itemId) < ($1.remindAt ?? "", $1.isProjected ? 1 : 0, $1.itemId)
            }
            let reach: Reach = CalendarDay.distance(from: today, to: date) <= 7 ? .week : date <= month ? .month : .year
            days[reach, default: []].append(Day(date: date, gap: max(0, CalendarDay.distance(from: previous, to: date) - 1), entries: entries))
            previous = date
        }
        stretches = Reach.allCases.compactMap { reach in days[reach].map { Stretch(reach: reach, days: $0) } }
    }
}
