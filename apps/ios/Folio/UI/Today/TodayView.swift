import SwiftUI

struct TodayView: View {
    @Environment(AppModel.self) private var model
    @State private var showsDone = false
    @State private var isQuickOnly = false
    @State private var folds = FoldMemory("today")
    @AppStorage("todayIsGrouped") private var isGrouped = false

    private var open: [FolioItem] { TodayPlan.open(model.items) }
    /// 已经列在「到日子了」里的，今晚就不再列一遍。
    private var evening: [FolioItem] {
        let due = Set(model.dueToday.map(\.id))
        return TodayPlan.evening(model.items).filter { !due.contains($0.id) }
    }

    /// 上锁时把私密条目筛出来，等于透露了它的用时和精力，所以不参与。
    private func filtered(_ items: [FolioItem]) -> [FolioItem] {
        isQuickOnly ? items.filter { !model.isMasked($0) && TodayPlan.isQuick($0) } : items
    }

    var body: some View {
        List {
            DayHeader(open: open, done: TodayPlan.done(model.items).count, capacity: model.settings?.todayCapacityLimit ?? 5)
                .paperRow(top: 4, bottom: 18)
                .listRowSeparator(.hidden)
            ScrollView(.horizontal) {
                GlassPills(options: FocusMode.allCases, selection: model.mode, label: \.label) { mode in
                    Task { await model.setMode(mode) }
                }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .scrollClipDisabled()
            .paperRow(bottom: 12)
            .listRowSeparator(.hidden)
            SyncNotice().paperRow().listRowSeparator(.hidden)
            CarryoverStrip().paperRow().listRowSeparator(.hidden)
            NudgeStrip(openCount: open.count).paperRow().listRowSeparator(.hidden)
            content
        }
        .paperList()
        .refreshable { await model.refresh() }
        .navigationTitle("今日")
        .toolbarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .folioToolbar()
    }

    @ViewBuilder
    private var content: some View {
        if model.snapshot == nil {
            if model.problem == nil {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 40).paperRow().listRowSeparator(.hidden)
            }
        } else {
            switch model.mode {
            case .standard:
                DueSection()
                let shown = filtered(open), later = filtered(evening)
                if !open.isEmpty || !evening.isEmpty {
                    ArrangeBar(isGrouped: $isGrouped, isQuickOnly: $isQuickOnly).paperRow().listRowSeparator(.hidden)
                }
                if isGrouped { grouped(shown) } else { rows(shown) }
                if open.isEmpty {
                    empty
                } else if shown.isEmpty {
                    Text("当前没有 15 分钟以内或低精力的今日待办").font(.subheadline).foregroundStyle(Palette.muted)
                        .paperRow(top: 14, bottom: 14).listRowSeparator(.hidden)
                }
                if !later.isEmpty {
                    Section { rows(later) } header: { SectionTitle(text: "今晚", count: later.count) }
                }
                done
            case .floor:
                DueSection()
                rows(TodayPlan.essentials(open))
                if open.isEmpty {
                    empty
                } else if open.count > 3 {
                    Text("标准模式可查看其余 \(open.count - 3) 项")
                        .font(.footnote).foregroundStyle(Palette.muted)
                        .paperRow(top: 10, bottom: 10).listRowSeparator(.hidden)
                }
            case .rescue:
                if let item = TodayPlan.essentials(open).first {
                    OneThing(item: item).paperRow(top: 12, bottom: 24).listRowSeparator(.hidden)
                } else {
                    empty
                }
                DueSection()
            }
        }
    }

    private func rows(_ items: [FolioItem], showsList: Bool = true) -> some View {
        ForEach(items) { item in
            ItemRow(item: item, showsList: showsList).paperRow().listRowSeparatorTint(Palette.line)
        }
    }

    private func grouped(_ items: [FolioItem]) -> some View {
        ForEach(TodayPlan.groups(items, in: model.lists)) { group in
            let isOpen = !folds.isFolded(group.slug)
            Section {
                if isOpen { rows(group.items, showsList: false) }
            } header: {
                FoldHeader(isOpen: isOpen) { folds.toggle(group.slug) } content: { ListHeader(group: group) }
            }
        }
    }

    private var empty: some View {
        QuietNote(title: "今天还没有安排", detail: "从收件箱挑一件，或者直接记一条到今日。",
                  actionLabel: "记到今日") { model.present(.capture(CaptureSeed(target: .today))) }
            .paperRow().listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var done: some View {
        let items = TodayPlan.done(model.items)
        if !items.isEmpty {
            Section {
                if showsDone { rows(items) }
            } header: {
                Button { withAnimation(.snappy) { showsDone.toggle() } } label: {
                    HStack {
                        SectionTitle(text: "今天做完的", count: items.count)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
                            .rotationEffect(.degrees(showsDone ? 90 : 0))
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityValue(showsDone ? "已展开" : "已收起")
            }
        }
    }
}

/// 没排进今日、但日子到了的。三种模式都看得见，平时最多露三条。
private struct DueSection: View {
    private static let limit = 3

    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded = false

    var body: some View {
        let items = model.dueToday
        let listed = Set((items + TodayPlan.open(model.items) + TodayPlan.evening(model.items)).map(\.id))
        let charges = FolioItem.quietCharges(model.items, shown: listed, today: model.today, zone: model.zone)
        if !items.isEmpty || charges > 0 {
            Section {
                ForEach(isExpanded ? items : Array(items.prefix(Self.limit))) { item in
                    ItemRow(item: item, reason: TodayReason.main(model.snapshot?.todayReasonsById?[item.id] ?? []) ?? .unknown)
                        .paperRow().listRowSeparatorTint(Palette.line)
                }
                if items.count > Self.limit {
                    Button(isExpanded ? "收起" : "展开其余 \(items.count - Self.limit) 项") {
                        withAnimation(Animation.quiet(reduceMotion)) { isExpanded.toggle() }
                    }
                    .buttonStyle(.plain)
                    .font(.footnote)
                    .foregroundStyle(Palette.tone(.amber))
                    .frame(minHeight: 44)
                    .paperRow().listRowSeparator(.hidden)
                }
                if charges > 0 {
                    Text("今日另有 \(charges) 项自动扣费参考").font(.footnote).foregroundStyle(Palette.muted)
                        .paperRow(top: 8, bottom: 12).listRowSeparator(.hidden)
                }
            } header: {
                HStack(spacing: 7) {
                    Circle().fill(Palette.tone(.amber)).frame(width: 6, height: 6)
                    SectionTitle(text: "到日子了", count: items.count)
                }
            }
        }
    }
}

private struct DayHeader: View {
    let open: [FolioItem]
    let done: Int
    let capacity: Int
    @ScaledMetric(relativeTo: .largeTitle) private var numeral: CGFloat = 92

    var body: some View {
        TimelineView(.everyMinute) { context in
            let now = context.date
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .lastTextBaseline, spacing: 14) {
                    Text("\(Calendar.current.component(.day, from: now))")
                        .font(.system(size: min(numeral, 132), weight: .regular, design: .serif))
                        .monospacedDigit()
                        .kerning(-3)
                        .foregroundStyle(Palette.ink)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(monthAndWeekday(now)).font(.system(.title3, design: .serif)).foregroundStyle(Palette.ink)
                        Text(DayCapacity.summary(open: open.count, done: done,
                                                 effortMin: open.compactMap(\.effortMin).reduce(0, +), now: now))
                            .font(.footnote).foregroundStyle(Palette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .combine)
                DayRuler(progress: DayCapacity.dayProgress(at: now))
                CapacityLine(planned: open.count, limit: capacity)
            }
        }
    }

    private func monthAndWeekday(_ date: Date) -> String {
        let locale = Locale(identifier: "zh_CN")
        return "\(Calendar.current.component(.month, from: date))月 "
            + date.formatted(.dateTime.weekday(.abbreviated).locale(locale))
    }
}

/// 一天 24 小时的刻度，已经过去的部分涂深。
private struct DayRuler: View {
    let progress: Double

    var body: some View {
        Canvas { context, size in
            for hour in 0...24 {
                let x = min(size.width - 0.5, max(0.5, size.width * CGFloat(hour) / 24))
                let height: CGFloat = hour % 6 == 0 ? size.height : size.height * 0.5
                var tick = Path()
                tick.move(to: CGPoint(x: x, y: size.height))
                tick.addLine(to: CGPoint(x: x, y: size.height - height))
                let isPast = Double(hour) / 24 <= progress
                context.stroke(tick, with: .color(isPast ? Palette.ink2 : Palette.ink.opacity(0.2)), lineWidth: 1)
            }
            let x = size.width * CGFloat(progress)
            context.fill(Path(CGRect(x: 0, y: size.height - 1.5, width: x, height: 1.5)), with: .color(Palette.ink2))
            context.fill(Path(CGRect(x: max(0, x - 1), y: 0, width: 2, height: size.height)), with: .color(Palette.signal))
        }
        .frame(height: 12)
        .accessibilityElement()
        .accessibilityLabel("今天已过去百分之 \(Int(progress * 100))")
    }
}

private struct CapacityLine: View {
    let planned: Int
    let limit: Int

    var body: some View {
        let isOver = DayCapacity.isOver(planned: planned, limit: limit)
        HStack(spacing: 8) {
            GeometryReader { box in
                ZStack(alignment: .leading) {
                    Capsule().fill(Palette.well)
                    Capsule().fill(isOver ? Palette.signal : Palette.sage)
                        .frame(width: box.size.width * DayCapacity.fraction(planned: planned, limit: limit))
                }
            }
            .frame(width: 72, height: 4)
            Text(isOver ? "比上限多 \(planned - limit) 件" : "今日 \(planned)/\(limit)")
                .font(.caption.monospacedDigit())
                .foregroundStyle(isOver ? Palette.signalText : Palette.muted)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("今日安排了 \(planned) 件，上限 \(limit) 件")
    }
}

/// 排列方式和快速筛选。只是两组文字开关，不抢列表的注意力。
private struct ArrangeBar: View {
    @Binding var isGrouped: Bool
    @Binding var isQuickOnly: Bool

    var body: some View {
        HStack(spacing: 18) {
            option("按序", isOn: !isGrouped) { isGrouped = false }
            option("分组", isOn: isGrouped) { isGrouped = true }
            Spacer(minLength: 0)
            option("≤15 分", isOn: isQuickOnly) { isQuickOnly.toggle() }
                .accessibilityLabel("只看 15 分钟以内或低精力的")
        }
    }

    private func option(_ label: String, isOn: Bool, action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            withAnimation(.snappy(duration: 0.25), action)
        } label: {
            Text(label)
                .font(.footnote.weight(isOn ? .semibold : .regular))
                .foregroundStyle(isOn ? Palette.ink : Palette.muted)
                .lineLimit(1)
                .fixedSize()
                .padding(.bottom, 3)
                .overlay(alignment: .bottom) { if isOn { Palette.signal.frame(height: 1.5) } }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// 昨天没做完的，早上花几秒定个去处。平时只占一行。
private struct CarryoverStrip: View {
    @Environment(AppModel.self) private var model
    @State private var isExpanded = false

    var body: some View {
        if let brief = model.snapshot?.resurface, brief.carryoverTotal > 0 {
            VStack(alignment: .leading, spacing: 0) {
                Button { withAnimation(.snappy) { isExpanded.toggle() } } label: {
                    HStack(spacing: 6) {
                        Text("昨天留下 \(brief.carryoverTotal) 件").foregroundStyle(Palette.ink2)
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(Palette.muted)
                            .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        Spacer(minLength: 0)
                        if model.busy.contains("carryover") { ProgressView().controlSize(.small) }
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .accessibilityValue(isExpanded ? "已展开" : "已收起")
                FlowLayout(spacing: 20) {
                    choice("全留今日") { await model.carryOver(.keepToday) }
                    choice("放进近期") { await model.carryOver(.deferSoon) }
                }
                if isExpanded {
                    ForEach(brief.morningCarryover) { item in row(model.item(item.id) ?? item) }
                    if brief.carryoverTotal > brief.morningCarryover.count {
                        Text("还有 \(brief.carryoverTotal - brief.morningCarryover.count) 件没列出来，上面两个按钮会一起处理")
                            .font(.caption).foregroundStyle(Palette.muted).padding(.vertical, 8)
                    }
                }
            }
            .font(.footnote)
            .buttonStyle(.plain)
            .disabled(model.busy.contains("carryover"))
            .overlay(alignment: .top) { Palette.line.frame(height: 1) }
            .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
        }
    }

    private func row(_ item: FolioItem) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(model.title(of: item)).font(.subheadline).foregroundStyle(Palette.ink).lineLimit(2).padding(.top, 12)
            FlowLayout(spacing: 20) {
                choice("留今日") { await model.carryOver(.keepToday, ids: [item.id]) }
                choice("近期") { await model.carryOver(.deferSoon, ids: [item.id]) }
                choice("以后") { await model.carryOver(.deferSomeday, ids: [item.id]) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { Palette.line.frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(model.title(of: item))
    }

    private func choice(_ label: String, _ work: @escaping () async -> Void) -> some View {
        Button { Task { await work() } } label: {
            Text(label).foregroundStyle(Palette.signalText).lineLimit(1).fixedSize()
                .frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }
    }
}

/// 有待处理的事时才出现，最多一条，按重要程度挑。
private struct NudgeStrip: View {
    @Environment(AppModel.self) private var model
    let openCount: Int

    var body: some View {
        let limit = model.settings?.todayCapacityLimit ?? 5
        if !model.rejectedCaptures.isEmpty {
            strip("有 \(model.rejectedCaptures.count) 条记录没送达", "exclamationmark.bubble") { model.tab = .inbox }
        } else if !model.proposals.isEmpty {
            strip("Agent 提交了 \(model.proposals.count) 项修改，等你确认", "text.badge.checkmark") { model.tab = .agent }
        } else if model.mode == .standard, DayCapacity.isOver(planned: openCount, limit: limit) {
            strip("今日已排 \(openCount) 项，点此只显示三项", "scissors") { Task { await model.setMode(.floor) } }
        } else if !model.rawCaptures.isEmpty {
            strip("收件箱有 \(model.rawCaptures.count) 条待整理", "tray") { model.tab = .inbox }
        }
    }

    private func strip(_ text: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol).foregroundStyle(Palette.signalText)
                Text(text).foregroundStyle(Palette.ink)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
            }
            .font(.subheadline)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
        }
        .buttonStyle(.plain)
    }
}

/// 专注模式只留一件事。
private struct OneThing: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    let item: FolioItem

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(model.title(of: item)).font(.system(.largeTitle, design: .serif)).foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if !model.isMasked(item), let step = item.firstStep, !step.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("第一步").font(.caption).foregroundStyle(Palette.muted)
                    Text(step).font(.title3).foregroundStyle(Palette.ink2)
                }
            }
            if model.isMasked(item) {
                Button { Task { await gate.unlock() } } label: { Label("验证后查看", systemImage: "lock").frame(minHeight: 32) }
                    .buttonStyle(.glass)
                if let problem = gate.problem { Text(problem).font(.footnote).foregroundStyle(Palette.signalText) }
            }
            GlassEffectContainer(spacing: 10) {
                FlowLayout(spacing: 10) {
                    Button { model.togglePin(item) } label: {
                        Label(model.isPinned(item) ? "取消钉岛" : "钉上灵动岛", systemImage: model.isPinned(item) ? "pin.slash" : "pin")
                            .frame(minHeight: 32)
                    }
                    .buttonStyle(.glass)
                    Button { model.startFocus(item) } label: {
                        Label("专注 \(FocusClock.clamp(item.effortMin ?? 25)) 分", systemImage: "timer").frame(minHeight: 32)
                    }
                    .buttonStyle(.glassProminent)
                    Button { Task { await model.setStatus(item, .done) } } label: {
                        Label("完成", systemImage: "checkmark").frame(minHeight: 32)
                    }
                    .buttonStyle(.glass)
                    .disabled(model.busy.contains(item.id))
                    Button { model.present(.item(item.id)) } label: {
                        Image(systemName: "ellipsis").frame(minWidth: 24, minHeight: 32)
                    }
                    .buttonStyle(.glass)
                    .disabled(model.isMasked(item))
                    .accessibilityLabel("查看详情")
                }
                .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
