#if canImport(AlarmKit)
import ActivityKit
import AlarmKit
import SwiftUI
import WidgetKit

struct AlarmActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: AlarmAttributes<FolioAlarmMetadata>.self) { context in
            HStack(spacing: 12) {
                Image(systemName: "alarm.fill").foregroundStyle(Palette.signal)
                AlarmLabel(metadata: context.attributes.metadata)
                Spacer(minLength: 4)
                AlarmTime(state: context.state).font(.title3.monospacedDigit())
            }
            .padding(16)
            .foregroundStyle(Palette.ink)
            .privacySensitive()
            .activityBackgroundTint(Palette.canvas)
            .activitySystemActionForegroundColor(Palette.ink)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: "alarm.fill").foregroundStyle(Palette.signal)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    AlarmTime(state: context.state).monospacedDigit()
                }
                DynamicIslandExpandedRegion(.bottom) {
                    AlarmLabel(metadata: context.attributes.metadata)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                Image(systemName: "alarm.fill").foregroundStyle(Palette.signal)
            } compactTrailing: {
                AlarmTime(state: context.state).font(.caption.monospacedDigit()).frame(maxWidth: 50)
            } minimal: {
                Image(systemName: "alarm.fill").foregroundStyle(Palette.signal)
            }
            .keylineTint(Palette.signal)
        }
    }
}

private struct AlarmLabel: View {
    let metadata: FolioAlarmMetadata?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(metadata?.title ?? "闹钟").font(.headline).lineLimit(2)
            if let step = metadata?.firstStep, !step.isEmpty {
                Text("先 " + step).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .privacySensitive()
    }
}

private struct AlarmTime: View {
    let state: AlarmPresentationState

    var body: some View {
        switch state.mode {
        case .countdown(let countdown):
            Text(timerInterval: min(Date(), countdown.fireDate)...countdown.fireDate, countsDown: true)
                .multilineTextAlignment(.trailing).frame(maxWidth: 80)
        case .paused: Text("已暂停")
        case .alert: Text("响铃中")
        @unknown default: Text("闹钟")
        }
    }
}
#endif
