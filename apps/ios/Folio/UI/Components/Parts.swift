import SwiftUI

extension Horizon {
    var symbol: String {
        switch self {
        case .now: "smallcircle.filled.circle"
        case .today: "sun.max"
        case .evening: "moon"
        case .soon: "calendar"
        case .someday: "hourglass"
        case .vault: "archivebox"
        }
    }
}

/// 倒计时数字。运行时由系统逐秒刷新，不用自己起定时器。
struct ClockText: View {
    let clock: FocusClock

    var body: some View {
        if let interval = clock.interval, !clock.isFinished() {
            Text(timerInterval: interval, countsDown: true)
        } else {
            Text(clock.isFinished() ? "时间到" : FocusClock.text(clock.remaining()))
        }
    }
}

struct SectionTitle: View {
    let text: String
    var count: Int?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(text).font(.footnote.weight(.semibold)).foregroundStyle(Palette.ink2).lineLimit(1)
            if let count, count > 0 {
                Text("\(count)").font(.caption.monospacedDigit()).foregroundStyle(Palette.muted)
            }
            Spacer(minLength: 0)
        }
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// 分组标题：图标、矿物色点和一行说明。
struct ListHeader: View {
    @Environment(AppModel.self) private var model
    let group: ListGroup

    var body: some View {
        let tone = Palette.tone(group.list?.tone ?? .ink)
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 7) {
                Circle().fill(tone).frame(width: 6, height: 6)
                Image(systemName: (group.list?.icon ?? .folder).symbol).font(.footnote).foregroundStyle(tone)
                Text(Labels.list(group.slug, in: model.lists)).font(.footnote.weight(.semibold)).foregroundStyle(Palette.ink2).lineLimit(1)
                Text("\(group.items.count)").font(.caption.monospacedDigit()).foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
            }
            if let note = group.list?.description, !note.isEmpty {
                Text(note).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
            }
        }
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// 玻璃分段选择，用于模式、去处和筛选。`selection` 为空表示一个都没选中。
struct GlassPills<Value: Hashable & Sendable>: View {
    let options: [Value]
    let selection: Value?
    let label: (Value) -> String
    let select: (Value) -> Void
    @Namespace private var glass

    var body: some View {
        GlassEffectContainer(spacing: 6) {
            HStack(spacing: 6) {
                ForEach(options, id: \.self) { option in
                    let isOn = option == selection
                    Button {
                        guard !isOn else { return }
                        Haptics.tap()
                        withAnimation(.snappy(duration: 0.25)) { select(option) }
                    } label: {
                        Text(label(option))
                            .font(.subheadline.weight(isOn ? .semibold : .regular))
                            .foregroundStyle(isOn ? Palette.ink : Palette.muted)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 44)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .glassEffect(isOn ? .regular.tint(Palette.signal.opacity(0.18)).interactive() : .regular.interactive(),
                                 in: Capsule())
                    .glassEffectID(option, in: glass)
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
        }
    }
}

/// 一排玻璃按钮，窄屏或大字号放不下时自动换行。
struct ActionRow<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            FlowLayout(spacing: 8) { content }.lineLimit(1)
        }
    }
}

struct Chip: View {
    let text: String
    var symbol: String?
    var color = Palette.muted

    var body: some View {
        HStack(spacing: 3) {
            if let symbol { Image(systemName: symbol).imageScale(.small) }
            Text(text).lineLimit(1)
        }
        .font(.caption)
        .foregroundStyle(color)
    }
}

/// 一行说明加一个可选动作，没有内容或加载失败时用。
struct QuietNote: View {
    let title: String
    var detail: String?
    var actionLabel: String?
    var action: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.system(.title3, design: .serif)).foregroundStyle(Palette.ink)
            if let detail { Text(detail).font(.subheadline).foregroundStyle(Palette.muted) }
            if let actionLabel, let action {
                Button(actionLabel, action: action)
                    .buttonStyle(.glass)
                    .padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 28)
    }
}

/// 数据不是最新时说清楚原因，正常时不占地方。
struct SyncNotice: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let problem = model.problem {
            Button { Task { await model.refresh() } } label: {
                HStack(spacing: 8) {
                    Image(systemName: "arrow.clockwise")
                    VStack(alignment: .leading, spacing: 2) {
                        Text(problem.message).foregroundStyle(Palette.ink)
                        if let synced = model.syncedAt {
                            Text("显示的是 \(Labels.moment(synced)) 的内容").foregroundStyle(Palette.muted)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .font(.footnote)
                .foregroundStyle(Palette.signalText)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("轻点重试")
        }
    }
}

/// 自动换行的标签排布。
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(subviews, width: proposal.width ?? .infinity).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let points = arrange(subviews, width: bounds.width).points
        for (view, point) in zip(subviews, points) {
            view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y),
                       proposal: ProposedViewSize(width: bounds.width, height: nil))
        }
    }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> (points: [CGPoint], size: CGSize) {
        var points: [CGPoint] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            if x > 0, x + size.width > width {
                x = 0
                y += row + spacing
                row = 0
            }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            row = max(row, size.height)
            widest = max(widest, x - spacing)
        }
        return (points, CGSize(width: widest, height: y + row))
    }
}
