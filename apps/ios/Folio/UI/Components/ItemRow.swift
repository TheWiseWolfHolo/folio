import SwiftUI

struct ItemRow: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    let item: FolioItem
    var showsHorizon = false
    var showsList = true
    /// 「到日子了」里说明它为什么在这儿。
    var reason: TodayReason?

    private var isDone: Bool { item.status.isClosed }
    private var isMasked: Bool { model.isMasked(item) }
    private var reasonText: String? {
        guard let reason else { return nil }
        if reason == .dueToday, let settle = item.billing?.settle { return settle == .auto ? "今天自动扣" : "今天续费" }
        return reason.label
    }

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            Button { Task { await model.setStatus(item, isDone ? .open : .done) } } label: {
                Image(systemName: isDone ? "checkmark.circle.fill" : "circle")
                    .font(.title3.weight(.light))
                    .foregroundStyle(isDone ? Palette.sage : item.horizon == .now ? Palette.signal : Palette.muted)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 44, height: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .disabled(model.busy.contains(item.id))
            .accessibilityLabel(isDone ? "重新打开 \(model.title(of: item))" : "完成 \(model.title(of: item))")
            Button(action: open) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.title(of: item))
                        .font(.body.weight(item.horizon == .now && !isDone ? .semibold : .regular))
                        .foregroundStyle(isDone ? Palette.muted : Palette.ink)
                        .strikethrough(isDone, color: Palette.muted)
                        .multilineTextAlignment(.leading)
                        .lineLimit(3)
                    if !isMasked, !isDone, let step = item.firstStep, !step.isEmpty {
                        Text("先 " + step).font(.subheadline).foregroundStyle(Palette.ink2).lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    meta
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .accessibilityHint(isMasked ? "验证后查看" : "查看详情")
        }
        .buttonStyle(.plain)
        .padding(.vertical, 6)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if !isDone {
                Button { Task { await model.setStatus(item, .done) } } label: { Label("完成", systemImage: "checkmark") }
                    .tint(Palette.sage)
                Button { Task { await model.move(item, to: item.horizon == .now ? .today : .now) } } label: {
                    Label(item.horizon == .now ? "今日" : "现在", systemImage: item.horizon == .now ? Horizon.today.symbol : Horizon.now.symbol)
                }
                .tint(Palette.signal)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button { Task { await model.setStatus(item, isDone ? .open : .archived) } } label: {
                Label(isDone ? "重开" : "归档", systemImage: isDone ? "arrow.uturn.backward" : "archivebox")
            }
            .tint(Palette.muted)
            if !isDone {
                let next: Horizon = item.horizon == .evening ? .soon : .evening
                Button { Task { await model.move(item, to: next) } } label: { Label(next.label, systemImage: next.symbol) }
                    .tint(Palette.ink2)
            }
        }
        .contextMenu {
            if item.isRenewable, !isMasked {
                Button { model.present(.renew(item.id)) } label: { Label("已续费…", systemImage: "arrow.clockwise") }
            }
            if !isDone {
                Button { model.togglePin(item) } label: {
                    Label(model.isPinned(item) ? "取消钉岛" : "钉上灵动岛", systemImage: model.isPinned(item) ? "pin.slash" : "pin")
                }
                Button { model.startFocus(item) } label: { Label("开始专注", systemImage: "timer") }
                Menu {
                    ForEach(ReminderPreset.choices, id: \.self) { preset in
                        Button(preset.label(settings: model.settings)) { Task { await model.snooze(item, preset) } }
                    }
                } label: { Label("提醒我", systemImage: "bell") }
                Menu {
                    ForEach(Horizon.allCases.filter { $0 != item.horizon }, id: \.self) { horizon in
                        Button { Task { await model.move(item, to: horizon) } } label: { Label(horizon.label, systemImage: horizon.symbol) }
                    }
                } label: { Label("移到", systemImage: "arrow.right") }
            }
        }
    }

    @ViewBuilder
    private var meta: some View {
        let steps = item.visibleSteps
        let bucket = model.lists.first { $0.slug == item.listSlug }
        let list = !showsList || item.listSlug == "inbox" || item.isPrivate ? nil : Labels.list(item.listSlug, in: model.lists)
        let files = model.attachments(itemId: item.id, captureId: item.sourceCaptureId).count
        FlowLayout(spacing: 8) {
            if item.isPrivate { Chip(text: "私密", symbol: "lock", color: Palette.sage) }
            if showsHorizon, !isDone { Chip(text: item.horizon.label, symbol: item.horizon.symbol) }
            if !isMasked {
                if item.status == .active { Chip(text: "进行中", color: Palette.signalText) }
                if let reasonText { Chip(text: reasonText, color: Palette.tone(.amber)) }
                if let deadline = item.hardDeadlineAt, reason != .dueToday { Chip(text: Labels.deadline(deadline), color: Palette.ink2) }
                if !isDone, let reminder = Labels.reminder(item.remindAt) {
                    Chip(text: reminder.text, symbol: reminder.isPast ? "bell.badge" : "bell",
                         color: reminder.isPast ? Palette.tone(.amber) : Palette.muted)
                }
                if let billing = item.billing { Chip(text: billing.amountText, symbol: "creditcard") }
                if let rule = RecurrenceRule(item.recurrenceRule) {
                    Chip(text: rule.compactLabel, symbol: "repeat").accessibilityLabel("重复：" + rule.label)
                }
                if let minutes = item.effortMin { Chip(text: "\(minutes) 分") }
                if !steps.isEmpty { Chip(text: "\(steps.filter(\.isDone).count)/\(steps.count)", symbol: "checklist") }
                if files > 0 { Chip(text: "\(files)", symbol: "paperclip").accessibilityLabel("\(files) 个附件") }
                if let list { Chip(text: list, symbol: bucket?.icon.symbol, color: Palette.tone(bucket?.tone ?? .ink)) }
            }
        }
    }

    private func open() {
        Task {
            if isMasked { guard await gate.unlock() else { return } }
            model.present(.item(item.id))
        }
    }
}
