import AppIntents
import SwiftUI
import WidgetKit

@main
struct FolioWidgets: WidgetBundle {
    var body: some Widget {
        TodayWidget()
        InboxWidget()
        FocusActivityWidget()
        #if canImport(AlarmKit)
        AlarmActivityWidget()
        #endif
        CaptureControl()
        DictateControl()
    }
}

struct GlanceEntry: TimelineEntry {
    let date: Date
    /// 为空表示还没配对，或者重签名后读不到共享容器。
    let glance: Glance?
    var isStale = false

    static let sample = GlanceEntry(date: Date(), glance: Glance(
        entries: [
            .init(id: "a", title: "回复审稿意见", firstStep: "打开邮件", effortMin: 25, isNow: true, isDone: false),
            .init(id: "b", title: "整理相机背带", firstStep: nil, effortMin: 15, isNow: false, isDone: false),
            .init(id: "c", title: "给妈妈打电话", firstStep: nil, effortMin: 10, isNow: false, isDone: false)
        ],
        openCount: 4, doneCount: 2, inboxCount: 7, capacity: 5))
}

struct GlanceProvider: TimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry { .sample }

    func getSnapshot(in context: Context, completion: @escaping (GlanceEntry) -> Void) {
        if context.isPreview { return completion(.sample) }
        completion(GlanceEntry(date: Date(), glance: SharedFiles.glance.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<GlanceEntry>) -> Void) {
        Task {
            var glance = SharedFiles.glance.load()
            // 主 App 刚写过就不用再问服务器。
            if glance.map({ Date().timeIntervalSince($0.savedAt) > 300 }) ?? true {
                glance = await HeadlessActions.refreshGlance() ?? glance
            }
            let isStale = glance.map { Date().timeIntervalSince($0.savedAt) > 6 * 3600 } ?? false
            completion(Timeline(entries: [GlanceEntry(date: Date(), glance: glance, isStale: isStale)],
                                policy: .after(Date().addingTimeInterval(30 * 60))))
        }
    }
}

// MARK: 今日

struct TodayWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: FolioWidgetKind.today, provider: GlanceProvider()) { entry in
            TodayWidgetView(entry: entry)
                .widgetURL(URL(string: "folio://today"))
                .containerBackground(for: .widget) { Palette.canvas }
        }
        .configurationDisplayName("今日三件")
        .description("今天最要紧的三件事，做完直接勾掉。")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline])
    }
}

private struct TodayWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: GlanceEntry

    var body: some View {
        if let glance = entry.glance {
            switch family {
            case .accessoryInline: Text(glance.entries.first { !$0.isDone }?.title ?? "今日已清空")
            case .accessoryRectangular: lockScreen(glance)
            default: home(glance)
            }
        } else {
            Text("打开 Folio 完成配对").font(.footnote).foregroundStyle(Palette.muted)
        }
    }

    private func lockScreen(_ glance: Glance) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(glance.entries.prefix(3)) { item in
                HStack(spacing: 5) {
                    Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle").imageScale(.small)
                    Text(item.title).lineLimit(1).strikethrough(item.isDone)
                }
                .font(.footnote)
                .privacySensitive()
            }
            if glance.entries.isEmpty { Text("今日没有待办").font(.footnote) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func home(_ glance: Glance) -> some View {
        let limit = family == .systemLarge ? 6 : 3
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(Calendar.current.component(.day, from: entry.date))")
                    .font(.system(size: 26, design: .serif).monospacedDigit())
                    .foregroundStyle(Palette.ink)
                Spacer(minLength: 0)
                Text(entry.isStale ? "数据较旧" : "\(glance.openCount)/\(glance.capacity)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(glance.openCount > glance.capacity ? Palette.signalText : Palette.muted)
            }
            Spacer(minLength: 4)
            if glance.entries.isEmpty {
                Text(glance.openCount > 0 ? "\(glance.openCount) 件私密事项，打开 Folio 查看" : "今天还没有安排")
                    .font(.footnote).foregroundStyle(Palette.muted)
            }
            ForEach(glance.entries.prefix(limit)) { item in
                HStack(spacing: 8) {
                    Button(intent: ToggleTaskCompleteIntent(itemId: item.id, done: !item.isDone)) {
                        Image(systemName: item.isDone ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(item.isDone ? Palette.sage : item.isNow ? Palette.signal : Palette.muted)
                            .frame(width: 24, height: 30)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.isDone ? "重新打开 \(item.title)" : "完成 \(item.title)")
                    title(item)
                }
            }
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private func title(_ item: Glance.Entry) -> some View {
        let label = HStack(spacing: 6) {
            Text(item.title)
                .font(.footnote.weight(item.isNow ? .semibold : .regular))
                .foregroundStyle(item.isDone ? Palette.muted : Palette.ink)
                .strikethrough(item.isDone)
                .lineLimit(1)
            Spacer(minLength: 0)
            if family != .systemSmall, let minutes = item.effortMin {
                Text("\(minutes) 分").font(.caption2).foregroundStyle(Palette.muted)
            }
        }
        .privacySensitive()
        // 小尺寸不支持多个链接，整块点开就是今日页。
        if family != .systemSmall, let url = DeepLink.itemURL(item.id) { Link(destination: url) { label } } else { label }
    }
}

// MARK: 收件箱

struct InboxWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: FolioWidgetKind.inbox, provider: GlanceProvider()) { entry in
            InboxWidgetView(entry: entry).containerBackground(for: .widget) { Palette.canvas }
        }
        .configurationDisplayName("收件箱")
        .description("还有几条没整理，点一下就能记新的。")
        .supportedFamilies([.systemSmall, .accessoryCircular])
    }
}

private struct InboxWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: GlanceEntry

    var body: some View {
        let count = entry.glance?.inboxCount ?? 0
        if family == .accessoryCircular {
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 0) {
                    Image(systemName: "square.and.pencil").font(.caption)
                    Text("\(count)").font(.title3.monospacedDigit())
                }
            }
            .widgetURL(URL(string: "folio://capture"))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("记一条，收件箱有 \(count) 条待整理")
        } else {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(count)").font(.system(size: 46, design: .serif).monospacedDigit()).foregroundStyle(Palette.ink)
                    .lineLimit(1).minimumScaleFactor(0.6).widgetAccentable()
                Text(entry.glance == nil ? "打开 Folio 完成配对" : count == 0 ? "收件箱已清空" : "条等着整理")
                    .font(.footnote).foregroundStyle(Palette.muted).lineLimit(2).minimumScaleFactor(0.8)
                Spacer(minLength: 0)
                HStack(spacing: 6) {
                    Button(intent: OpenCaptureIntent(dictate: false)) {
                        Text("记一条").font(.footnote.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.7)
                            .frame(maxWidth: .infinity, minHeight: 28)
                            .widgetAccentable()
                    }
                    Button(intent: OpenCaptureIntent(dictate: true)) { Image(systemName: "mic.fill").frame(minHeight: 28).widgetAccentable() }
                        .accessibilityLabel("说一条")
                }
                .tint(Palette.signal)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .widgetURL(URL(string: "folio://inbox"))
        }
    }
}

// MARK: 控制中心

struct CaptureControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: FolioWidgetKind.captureControl) {
            ControlWidgetButton(action: OpenCaptureIntent(dictate: false)) { Label("记一条", systemImage: "square.and.pencil") }
        }
        .displayName("记一条")
        .description("打开 Folio 的记录面板。")
    }
}

struct DictateControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: FolioWidgetKind.dictateControl) {
            ControlWidgetButton(action: OpenCaptureIntent(dictate: true)) { Label("说一条", systemImage: "mic.fill") }
        }
        .displayName("说一条")
        .description("打开 Folio 并直接开始听写。")
    }
}
