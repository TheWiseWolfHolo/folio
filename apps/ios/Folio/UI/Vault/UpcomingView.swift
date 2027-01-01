import SwiftUI

/// 「接下来」：左边一列日子，右边是那天的事。隔得远的日子之间写明空了几天。
struct UpcomingView: View {
    @Environment(AppModel.self) private var model
    @State private var folds = FoldMemory("upcoming")

    var body: some View {
        let upcoming = Upcoming(agenda: model.agenda, items: model.items, today: model.today, zone: model.zone)
        List {
            SyncNotice().paperRow().listRowSeparator(.hidden)
            if let problem = model.agendaProblem {
                Text(problem + "。重复的事往后推算的几期可能不全").font(.footnote).foregroundStyle(Palette.muted)
                    .paperRow(top: 6, bottom: 6).listRowSeparator(.hidden)
            }
            ForEach(upcoming.stretches) { stretch in
                let isOpen = !folds.isFolded(stretch.id, byDefault: stretch.reach == .year)
                Section {
                    if isOpen {
                        ForEach(stretch.days) { day in
                            DayBlock(day: day).paperRow().listRowSeparator(.hidden)
                        }
                    }
                } header: {
                    FoldHeader(isOpen: isOpen) { folds.toggle(stretch.id) } content: { SectionTitle(text: stretch.reach.label, count: stretch.count) }
                }
            }
            if !upcoming.routineIds.isEmpty {
                Section {
                    ForEach(upcoming.routineIds.compactMap { model.item($0) }) { item in
                        ItemRow(item: item).paperRow().listRowSeparatorTint(Palette.line)
                    }
                } header: { SectionTitle(text: "天天都有的") }
            }
            if upcoming.stretches.isEmpty, upcoming.routineIds.isEmpty, model.snapshot != nil {
                QuietNote(title: "接下来是空的", detail: "给条目写上截止日期或提醒，就会排到这里。").paperRow().listRowSeparator(.hidden)
            }
        }
        .paperList()
        .refreshable {
            await model.refresh()
            await model.loadAgenda()
        }
        .navigationTitle("接下来")
        .toolbarTitleDisplayMode(.inline)
        .task(id: model.agendaReloadKey) { await model.loadAgenda() }
    }
}

private struct DayBlock: View {
    let day: Upcoming.Day
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @ScaledMetric(relativeTo: .title3) private var gutter: CGFloat = 58

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if day.gap > 0 {
                Text("空 \(day.gap) 天").font(.caption2).foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, minHeight: 26, alignment: .leading)
            }
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(CalendarDay.dayOfMonth(day.date))").font(.system(.title2, design: .serif).monospacedDigit()).foregroundStyle(Palette.ink)
                    Text(caption).font(.caption2).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                }
                .frame(width: gutter, alignment: .leading)
                .padding(.vertical, 8)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(WireDate.parse(day.date).map { Labels.day($0) } ?? day.date)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(day.entries) { row($0) }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Palette.line.frame(width: 1) }
            }
        }
    }

    /// 不在今年的多写一行年份。
    private var caption: String {
        let parts = day.date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return "" }
        let short = "\(parts[1])月 周" + CalendarDay.weekday(day.date)
        return day.date.prefix(4) == model.today.prefix(4) ? short : "\(parts[0])年\n" + short
    }

    private func row(_ entry: Upcoming.Entry) -> some View {
        let item = model.item(entry.itemId)
        // 手上查不到的条目说不清是不是私密，锁着时一起遮住。
        let isMasked = if let item { model.isMasked(item) } else { !gate.isOpen }
        return Button {
            Task {
                if isMasked { guard await gate.unlock() else { return } }
                model.present(.item(entry.itemId))
            }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(isMasked ? "私密事项" : entry.title)
                    .foregroundStyle(entry.isProjected ? Palette.muted : Palette.ink)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                FlowLayout(spacing: 8) {
                    if entry.isProjected { Chip(text: "预告", symbol: "arrow.turn.down.right") }
                    if isMasked {
                        Chip(text: "私密", symbol: "lock", color: Palette.sage)
                    } else {
                        if let clock = clockText(entry) { Chip(text: clock + " 提醒", symbol: "bell") }
                        if let due = CalendarDay.of(entry.hardDeadlineAt, in: model.zone), item?.billing == nil || due != entry.date {
                            Chip(text: due == entry.date ? "截止" : (WireDate.parse(due).map { Labels.day($0) } ?? due) + " 截止")
                        }
                        if let rule = RecurrenceRule(item?.recurrenceRule) { Chip(text: rule.compactLabel, symbol: "repeat") }
                        if let billing = item?.billing { Chip(text: billing.amountText, symbol: "creditcard") }
                        if entry.listSlug != "inbox" { Chip(text: Labels.list(entry.listSlug, in: model.lists)) }
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(isMasked ? "验证后查看" : entry.isProjected ? "按重复规则推算的，打开原条目" : "查看详情")
    }

    /// 当天就提醒的写上钟点。
    private func clockText(_ entry: Upcoming.Entry) -> String? {
        guard let date = WireDate.parse(entry.remindAt), CalendarDay.of(entry.remindAt, in: model.zone) == entry.date else { return nil }
        let parts = Calendar.gregorian(in: model.zone).dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }
}
