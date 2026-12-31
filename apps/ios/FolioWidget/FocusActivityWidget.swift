import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

struct FocusActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FolioFocusAttributes.self) { context in
            LockScreenFocus(state: context.state, isOver: isOver(context))
                .activityBackgroundTint(Palette.canvas)
                .activitySystemActionForegroundColor(Palette.ink)
                .widgetURL(URL(string: "folio://focus"))
        } dynamicIsland: { context in
            let isOver = self.isOver(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(context.state.isPinnedOnly ? "当前" : "专注", systemImage: context.state.isPinnedOnly ? "pin.fill" : "timer").font(.caption).foregroundStyle(.secondary)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.state.isPinnedOnly {
                        Text(context.state.targetClock ?? "").monospacedDigit().privacySensitive()
                    } else {
                        Countdown(clock: context.state.clock, isOver: isOver)
                            .font(.title3.weight(.medium).monospacedDigit())
                            .multilineTextAlignment(.trailing)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                            .frame(maxWidth: 80, alignment: .trailing)
                    }
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.title).font(.headline).lineLimit(1).privacySensitive()
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if context.state.isPinnedOnly {
                        VStack(spacing: 8) {
                            if let step = context.state.firstStep, !step.isEmpty {
                                Text("先 " + step).font(.subheadline).lineLimit(1).privacySensitive()
                            }
                            PinnedButtons()
                        }
                    } else {
                        HStack(spacing: 10) {
                            FocusProgress(clock: context.state.clock, isOver: isOver)
                            FocusButtons(clock: context.state.clock)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.isPinnedOnly ? "pin.fill" : (context.state.clock.isRunning ? "timer" : "pause.fill")).foregroundStyle(Palette.signal)
            } compactTrailing: {
                if context.state.isPinnedOnly {
                    Text(context.state.targetClock ?? String(context.state.title.prefix(4)))
                        .font(.caption).lineLimit(1).privacySensitive()
                } else {
                    Countdown(clock: context.state.clock, isOver: isOver)
                        .font(.caption.monospacedDigit())
                        .multilineTextAlignment(.trailing)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: 46, alignment: .trailing)
                }
            } minimal: {
                Image(systemName: context.state.isPinnedOnly ? "pin.fill" : (isOver ? "checkmark" : "timer")).foregroundStyle(Palette.signal)
            }
            .keylineTint(Palette.signal)
            .widgetURL(URL(string: "folio://focus"))
        }
    }

    /// 到点时 App 可能没在运行，靠 staleDate 触发的 isStale 换成收尾画面。
    private func isOver(_ context: ActivityViewContext<FolioFocusAttributes>) -> Bool {
        context.state.isDone || (context.isStale && context.state.clock.isRunning)
    }
}

private struct LockScreenFocus: View {
    let state: FolioFocusAttributes.ContentState
    let isOver: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(state.title).font(.headline).foregroundStyle(Palette.ink).lineLimit(2)
                    if let step = state.firstStep, !step.isEmpty {
                        Text("先 " + step).font(.subheadline).foregroundStyle(Palette.ink2).lineLimit(1)
                    }
                }
                .privacySensitive()
                Spacer(minLength: 12)
                if state.isPinnedOnly {
                    Text(state.targetClock ?? "").monospacedDigit().foregroundStyle(Palette.ink2).privacySensitive()
                } else {
                    Countdown(clock: state.clock, isOver: isOver)
                        .font(.system(.title, design: .serif).monospacedDigit())
                        .foregroundStyle(Palette.ink)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 110, alignment: .trailing)
                }
            }
            if state.isPinnedOnly {
                PinnedButtons()
            } else {
                HStack(spacing: 10) {
                    FocusProgress(clock: state.clock, isOver: isOver)
                    FocusButtons(clock: state.clock)
                }
            }
        }
        .padding(16)
    }
}

private struct PinnedButtons: View {
    var body: some View {
        HStack {
            Button(intent: CompleteFocusIntent()) { Text("完成") }.tint(Palette.signal)
            Button(intent: CyclePinnedTaskIntent()) { Text("下一条") }
            Button(intent: EndFocusActivityIntent()) { Text("收起") }
        }
        .buttonStyle(.bordered)
        .font(.subheadline)
    }
}

private struct Countdown: View {
    let clock: FocusClock
    let isOver: Bool

    var body: some View {
        if isOver {
            Text("时间到")
        } else if let interval = clock.interval {
            Text(timerInterval: interval, countsDown: true)
        } else {
            Text(FocusClock.text(clock.remaining()))
        }
    }
}

private struct FocusProgress: View {
    let clock: FocusClock
    let isOver: Bool

    var body: some View {
        Group {
            if !isOver, let interval = clock.interval {
                ProgressView(timerInterval: interval, countsDown: false, label: { EmptyView() }, currentValueLabel: { EmptyView() })
            } else {
                ProgressView(value: isOver ? 1 : clock.progress())
            }
        }
        .tint(Palette.signal)
        .accessibilityHidden(true)
    }
}

private struct FocusButtons: View {
    let clock: FocusClock

    var body: some View {
        HStack(spacing: 8) {
            Button(intent: ToggleFocusTimerIntent()) {
                Image(systemName: clock.isRunning ? "pause.fill" : "play.fill").frame(width: 24, height: 24)
            }
            .accessibilityLabel(clock.isRunning ? "暂停" : "继续")
            Button(intent: CompleteFocusIntent()) { Image(systemName: "checkmark").frame(width: 24, height: 24) }
                .accessibilityLabel("完成")
        }
        .buttonBorderShape(.circle)
        .tint(Palette.signal)
    }
}
