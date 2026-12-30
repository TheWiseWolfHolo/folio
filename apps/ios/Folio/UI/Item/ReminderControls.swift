import SwiftUI
import UIKit

/// 提醒行：快捷时间、自选时间、清除，外加一句谁会来叫你。
struct ReminderControl: View {
    @Binding var value: String?
    let item: FolioItem
    /// 编辑稿当前是否私密，还没存也按它显示。
    let isPrivate: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            // 中文日期加时间很长，一行放不下就整个挪到下一行，不挤成两截。
            ViewThatFits(in: .horizontal) {
                HStack {
                    title
                    Spacer(minLength: 12)
                    picker
                }
                VStack(alignment: .leading, spacing: 4) {
                    title
                    picker
                }
            }
            .frame(minHeight: 48)
            ActionRow {
                ForEach(ReminderPreset.allCases, id: \.self) { preset in
                    Button(preset.label) {
                        Haptics.tap()
                        choose(preset.date(in: model.zone))
                    }
                    .buttonStyle(.glass)
                    .font(.footnote)
                }
            }
            if let value { assurance(value) }
        }
        .padding(.bottom, 10)
        .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
        .task { await model.reminders.refreshPermission() }
    }

    private var title: some View {
        Text("提醒").font(.subheadline).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
    }

    @ViewBuilder
    private var picker: some View {
        if let raw = value {
            let date = WireDate.parse(raw) ?? Date()
            HStack(spacing: 4) {
                DatePicker("提醒时间", selection: Binding(get: { date }, set: { choose($0) }), in: min(date, Date())...,
                           displayedComponents: [.date, .hourAndMinute])
                    .labelsHidden()
                    .fixedSize()
                Button { value = nil } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除提醒")
            }
        } else {
            Button("自选时间") { choose(Date().addingTimeInterval(3600)) }
                .foregroundStyle(Palette.ink)
                .lineLimit(1)
                .fixedSize()
                .frame(minHeight: 44)
        }
    }

    /// 秒数归零，通知和界面上显示的时间对得上。
    private func choose(_ date: Date) {
        let whole = Calendar.current.dateInterval(of: .minute, for: date)?.start ?? date
        value = WireDate.string(from: whole > Date() ? whole : date)
    }

    @ViewBuilder
    private func assurance(_ value: String) -> some View {
        let isSaved = value == item.remindAt
        VStack(alignment: .leading, spacing: 2) {
            if isSaved {
                let upcoming = model.reminders.deliveries[item.id].flatMap { $0.remindAt == value ? $0.deliverySummary : nil }
                Text(ReminderAssurance.text(remindAt: value, delivery: upcoming, isOnPhone: model.reminders.isScheduled(item.id, at: value),
                                            isPrivate: isPrivate) + (item.remindOrigin == .agent ? " · Agent 设的" : ""))
            } else {
                Text((WireDate.parse(value).map { ReminderAssurance.moment($0) } ?? "") + " · 存下后生效" + (isPrivate ? " · 私密脱敏" : ""))
            }
            switch model.reminders.permission {
            case .denied:
                permissionButton("手机没有通知权限，去系统设置打开") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                }
            case .notAsked:
                permissionButton("让这台手机也来提醒") {
                    Task { if await model.reminders.requestPermission() { await model.syncReminders(force: true) } }
                }
            case .allowed, .unknown: EmptyView()
            }
        }
        .font(.caption)
        .foregroundStyle(Palette.muted)
    }

    private func permissionButton(_ label: String, action: @escaping () -> Void) -> some View {
        Button(label, action: action).buttonStyle(.plain).foregroundStyle(Palette.signalText).frame(minHeight: 44).contentShape(Rectangle())
    }
}

/// 重复行。写法与服务端的五种规则一一对应。
struct RecurrenceControl: View {
    @Binding var value: String?
    let remindAt: String?
    let zone: TimeZone

    private enum Choice: Hashable { case none, daily, weekdays, weekly, monthly, afterDone }

    private var rule: RecurrenceRule? { RecurrenceRule(value) }

    private var choice: Choice {
        switch rule {
        case nil: .none
        case .daily: .daily
        case .weekdays: .weekdays
        case .weekly: .weekly
        case .monthly: .monthly
        case .afterDone: .afterDone
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("重复").font(.subheadline).foregroundStyle(Palette.muted)
                Spacer(minLength: 12)
                Picker("重复", selection: Binding(get: { choice }, set: { pick($0) })) {
                    Text("不重复").tag(Choice.none)
                    Text("每天").tag(Choice.daily)
                    Text("工作日").tag(Choice.weekdays)
                    Text("每周").tag(Choice.weekly)
                    Text("每月").tag(Choice.monthly)
                    Text("完成后隔几天").tag(Choice.afterDone)
                }
            }
            .frame(minHeight: 48)
            detail
            if rule != nil {
                Text("同一系列最多保留 1 条未完成，漏做不堆积逾期").font(.caption).foregroundStyle(Palette.muted)
            } else if let value {
                Text("这条规则这个版本认不出来：\(value)。不动它就会原样保留").font(.caption).foregroundStyle(Palette.signalText)
            }
        }
        .padding(.bottom, value == nil ? 0 : 10)
        .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
    }

    @ViewBuilder
    private var detail: some View {
        switch rule {
        case .weekly(let days):
            HStack(spacing: 4) {
                ForEach(1...7, id: \.self) { day in
                    let isOn = days.contains(day)
                    Button {
                        // 至少留一天，不然规则就不成立了。
                        let next = isOn ? days.filter { $0 != day } : days + [day]
                        if !next.isEmpty { value = RecurrenceRule.weekly(next).raw }
                    } label: {
                        Text(RecurrenceRule.dayNames[day - 1])
                            .font(.subheadline.weight(isOn ? .semibold : .regular))
                            .foregroundStyle(isOn ? Palette.ink : Palette.muted)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background { if isOn { RoundedRectangle(cornerRadius: 12).fill(Palette.well) } }
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("周" + RecurrenceRule.dayNames[day - 1])
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
        case .monthly(let day):
            Stepper("每月 \(day) 日", value: Binding(get: { day }, set: { value = RecurrenceRule.monthly($0).raw }), in: 1...31)
                .font(.subheadline)
        case .afterDone(let days):
            Stepper("完成后隔 \(days) 天", value: Binding(get: { days }, set: { value = RecurrenceRule.afterDone($0).raw }), in: 1...365)
                .font(.subheadline)
        case .daily, .weekdays, nil: EmptyView()
        }
    }

    /// 周几和几号先取提醒那天的，没设提醒就取今天。
    private func pick(_ choice: Choice) {
        guard choice != self.choice else { return }
        let parts = Calendar.gregorian(in: zone).dateComponents([.weekday, .day], from: WireDate.parse(remindAt) ?? Date())
        value = switch choice {
        case .none: nil
        case .daily: RecurrenceRule.daily.raw
        case .weekdays: RecurrenceRule.weekdays.raw
        case .weekly: RecurrenceRule.weekly([((parts.weekday ?? 2) + 5) % 7 + 1]).raw
        case .monthly: RecurrenceRule.monthly(parts.day ?? 1).raw
        case .afterDone: RecurrenceRule.afterDone(3).raw
        }
    }
}
