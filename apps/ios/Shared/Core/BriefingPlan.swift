import Foundation

struct BriefingPlan: Equatable, Sendable {
    static let prefix = "folio.briefing."
    let id: String
    let title: String
    let body: String
    let date: Date
    let isPassive: Bool

    static func ids(workspace: String) -> [String] {
        ["morning", "evening"].map { prefix + $0 + "." + FolioGroup.fingerprint(workspace) }
    }

    static func upcoming(workspace: String, settings: WorkspaceSettings, items: [FolioItem],
                         sealed: Set<String>, now: Date = Date()) -> [Self] {
        guard settings.channel == .ios || settings.channel == .both else { return [] }
        let calendar = Calendar.gregorian(in: settings.zone)
        let ids = ids(workspace: workspace)
        return [true, false].compactMap { morning in
            guard morning ? settings.morningEnabled : settings.eveningEnabled else { return nil }
            let clock = morning ? settings.startClock : settings.eveningClock
            let date = ReminderPreset.next(clock, after: now, calendar: calendar)
            let day = WireDate.dayString(from: date, calendar: calendar)
            func due(_ raw: String?) -> Bool {
                guard let raw, let instant = WireDate.parse(raw) else { return false }
                return (raw.count == 10 ? raw : WireDate.dayString(from: instant, calendar: calendar)) <= day
            }
            var seen = Set<String>()
            let pending = items.filter {
                !$0.status.isClosed && !$0.isForecastOnly && seen.insert($0.id).inserted &&
                    ([Horizon.now, .today, .evening].contains($0.horizon) || due($0.hardDeadlineAt) || due($0.remindAt)
                     || due($0.schedule?.anchorDate))
            }
            guard !pending.isEmpty else { return nil }
            let visible = pending.filter { !$0.isPrivate && !sealed.contains($0.id) }
            var parts = visible.prefix(2).map { String($0.title.prefix(60)) }
            let hidden = pending.count - visible.count
            if hidden > 0 { parts.append("私密 \(hidden) 项") }
            let title = morning ? "开盘简报" : "晚间简报"
            return Self(id: ids[morning ? 0 : 1], title: "\(title) · \(pending.count) 项待办",
                        body: parts.joined(separator: " · "), date: date, isPassive: settings.channel == .both)
        }
    }
}
