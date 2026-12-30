import SwiftUI
import UIKit

struct FocusSanctuary: View {
    @Environment(AppModel.self) private var model
    @Environment(FocusController.self) private var focus
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var isCapturing = false
    @State private var isEnding = false

    var body: some View {
        ZStack {
            PaperBackground()
            if let session = focus.session { content(session) }
        }
        .safeAreaInset(edge: .top) { topBar }
        .onChange(of: focus.session == nil) { _, ended in if ended { dismiss() } }
        // 计时走着、这一页开着时不自动熄屏。离开或切到后台就还给系统。
        .onChange(of: focus.isRunning && phase == .active, initial: true) { _, keepsAwake in
            UIApplication.shared.isIdleTimerDisabled = keepsAwake
        }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
        .sheet(isPresented: $isCapturing) {
            CaptureSheet(seed: CaptureSeed()).folioOverlays()
        }
        .confirmationDialog("结束这次专注？", isPresented: $isEnding, titleVisibility: .visible) {
            if focus.session?.itemId != nil { Button("做完了") { Task { await model.completeFocusedItem() } } }
            Button(focus.session?.itemId == nil ? "结束专注" : "先到这里，事情还没完") { focus.end() }
            Button("继续专注", role: .cancel) {}
        }
    }

    private var topBar: some View {
        GlassEffectContainer {
            HStack {
                Button { dismiss() } label: { Image(systemName: "chevron.down").frame(width: 28, height: 28) }
                    .accessibilityLabel("收起，计时继续")
                Spacer()
                Button { isCapturing = true } label: {
                    Label("记下杂念", systemImage: "square.and.pencil").lineLimit(1).frame(minHeight: 28)
                }
            }
        }
        .buttonStyle(.glass)
        .padding(.horizontal, 20)
        .padding(.top, 8)
    }

    private func content(_ session: FocusController.Session) -> some View {
        ScrollView {
            VStack(spacing: 26) {
                VStack(spacing: 8) {
                    Text(session.title)
                        .font(.system(.title, design: .serif))
                        .foregroundStyle(Palette.ink)
                    if let step = session.firstStep, !step.isEmpty {
                        Text("先 " + step).font(.body).foregroundStyle(Palette.ink2)
                    }
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                FocusDialView(clock: session.clock, scrub: { focus.scrub(to: $0) }, commit: { focus.commit() })
                    .frame(maxWidth: 340)
                if !session.clock.isRunning {
                    VernierRuler(minutes: session.clock.minutes, scrub: { focus.scrub(to: $0) }, commit: { focus.commit() })
                        .transition(.opacity)
                }
                ViewThatFits(in: .horizontal) {
                    presets(session.clock)
                    ScrollView(.horizontal) { presets(session.clock) }.scrollIndicators(.hidden).scrollClipDisabled()
                }
                // 走着的时候点到会打断计时，先暂停才能换。
                .disabled(session.clock.isRunning)
                .opacity(session.clock.isRunning ? 0.45 : 1)
                controls(session.clock)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 24)
            .padding(.vertical, 20)
            .animation(.snappy, value: session.clock.isRunning)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollEdgeEffectStyle(.soft, for: .top)
    }

    private func presets(_ clock: FocusClock) -> some View {
        GlassPills(options: FocusClock.presets, selection: clock.minutes, label: { "\($0) 分" }) { minutes in
            focus.scrub(to: minutes)
            focus.commit()
        }
    }

    private func controls(_ clock: FocusClock) -> some View {
        GlassEffectContainer(spacing: 16) {
            HStack(spacing: 16) {
                control("重置", "arrow.counterclockwise", size: 56) { focus.reset() }
                control(clock.isRunning ? "暂停" : clock.isFinished() ? "再来一轮" : "开始",
                        clock.isRunning ? "pause.fill" : "play.fill", size: 76, tint: Palette.signal) { focus.toggle() }
                control("结束", "checkmark", size: 56) { isEnding = true }
            }
        }
    }

    private func control(_ label: String, _ symbol: String, size: CGFloat, tint: Color? = nil,
                         action: @escaping () -> Void) -> some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            Image(systemName: symbol)
                .font(.system(size: size * 0.36, weight: .medium))
                .foregroundStyle(tint == nil ? Palette.ink : .white)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: size, height: size)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .glassEffect(Glass.regular.tint(tint).interactive(), in: Circle())
        .accessibilityLabel(label)
    }
}

/// 圆形表盘。停着的时候可以沿表圈拨动时长，走着的时候只显示，避免误碰打断。
private struct FocusDialView: View {
    let clock: FocusClock
    let scrub: (Int) -> Void
    let commit: () -> Void
    @State private var dragged: Double?
    @ScaledMetric(relativeTo: .largeTitle) private var numeral: CGFloat = 62

    var body: some View {
        TimelineView(.animation(minimumInterval: 0.5, paused: !clock.isRunning)) { context in
            let remaining = clock.remaining(at: context.date)
            GeometryReader { box in
                let side = min(box.size.width, box.size.height)
                ZStack {
                    Color.clear.glassEffect(.regular, in: Circle())
                    DialFace(minutes: remaining / 60, isRunning: clock.isRunning)
                    VStack(spacing: 2) {
                        Text(FocusClock.text(remaining))
                            .font(.system(size: min(numeral, 84), weight: .light, design: .serif))
                            .monospacedDigit()
                            .foregroundStyle(Palette.ink)
                        Text(caption(context.date))
                            .font(.footnote)
                            .foregroundStyle(Palette.muted)
                    }
                }
                .frame(width: side, height: side)
                .position(x: box.size.width / 2, y: box.size.height / 2)
                .contentShape(BezelRing())
                .gesture(drag(in: box.size), isEnabled: !clock.isRunning)
            }
            .aspectRatio(1, contentMode: .fit)
            // 放在时间线里面，旁白读到的才是此刻的剩余时间。
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("剩余时间")
            .accessibilityValue(FocusClock.text(remaining))
            .accessibilityAdjustableAction { direction in
                guard !clock.isRunning else { return }
                scrub(FocusClock.clamp(clock.minutes + (direction == .increment ? 5 : -5)))
                commit()
            }
        }
    }

    private func caption(_ now: Date) -> String {
        if clock.isFinished(at: now) { return "时间到" }
        guard let end = clock.endsAt else { return "沿表圈拨动调时长" }
        return end.formatted(.dateTime.hour().minute().locale(Locale(identifier: "zh_CN"))) + " 结束"
    }

    private func drag(in box: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 4)
            .onChanged { value in
                let raw = FocusDial.minutes(dx: value.location.x - box.width / 2, dy: value.location.y - box.height / 2)
                let next = dragged.map { FocusDial.scrub(from: $0, to: raw) } ?? max(1, raw)
                dragged = next
                let minute = Int(next.rounded())
                guard minute != clock.minutes else { return }
                Haptics.tick(minute)
                scrub(minute)
            }
            .onEnded { _ in
                dragged = nil
                commit()
            }
    }
}

/// 只有外圈接手势，中间留给滚动。
private struct BezelRing: Shape {
    func path(in rect: CGRect) -> Path {
        let radius = min(rect.width, rect.height) / 2
        let center = CGPoint(x: rect.midX, y: rect.midY)
        var ring = Path()
        ring.addArc(center: center, radius: radius * 0.8, startAngle: .zero, endAngle: .degrees(360), clockwise: false)
        return ring.strokedPath(StrokeStyle(lineWidth: radius * 0.44))
    }
}

private struct DialFace: View {
    let minutes: Double
    let isRunning: Bool

    var body: some View {
        Canvas { context, size in
            let center = CGPoint(x: size.width / 2, y: size.height / 2)
            let radius = min(size.width, size.height) / 2 - 14
            func point(_ minute: Double, _ distance: CGFloat) -> CGPoint {
                let angle = minute / 60 * 2 * .pi - .pi / 2
                return CGPoint(x: center.x + CGFloat(cos(angle)) * distance, y: center.y + CGFloat(sin(angle)) * distance)
            }
            for minute in 1...60 {
                let isMajor = minute % 5 == 0
                var tick = Path()
                tick.move(to: point(Double(minute), radius))
                tick.addLine(to: point(Double(minute), radius - (isMajor ? 14 : 8)))
                let isCovered = Double(minute) <= minutes + 0.01
                context.stroke(tick, with: .color(isCovered ? Palette.signal : Palette.ink.opacity(isMajor ? 0.35 : 0.18)),
                               lineWidth: isMajor ? 2 : 1)
            }
            let knob = point(minutes, radius - 7)
            let width: CGFloat = isRunning ? 8 : 18
            context.fill(Path(ellipseIn: CGRect(x: knob.x - width / 2, y: knob.y - width / 2, width: width, height: width)),
                         with: .color(Palette.signal))
        }
        .accessibilityHidden(true)
    }
}

/// 横向游标尺，左右拖动微调分钟。
private struct VernierRuler: View {
    let minutes: Int
    let scrub: (Int) -> Void
    let commit: () -> Void
    @State private var start: Double?
    @State private var offset: Double?

    var body: some View {
        let value = offset ?? Double(minutes)
        Canvas { context, size in
            let middle = size.width / 2
            for minute in 1...FocusClock.maxMinutes {
                let x = middle + CGFloat((Double(minute) - value) * FocusDial.pointsPerMinute)
                guard x > -20, x < size.width + 20 else { continue }
                let isMajor = minute % 5 == 0
                let fade = max(0, 1 - abs(x - middle) / middle)
                var tick = Path()
                tick.move(to: CGPoint(x: x, y: 8))
                tick.addLine(to: CGPoint(x: x, y: isMajor ? 26 : 18))
                context.stroke(tick, with: .color(Palette.ink.opacity(0.7 * fade)), lineWidth: 1)
                if isMajor {
                    context.draw(Text("\(minute)").font(.caption2.monospacedDigit()).foregroundStyle(Palette.muted.opacity(fade)),
                                 at: CGPoint(x: x, y: 38))
                }
            }
            context.fill(Path(CGRect(x: middle - 1, y: 0, width: 2, height: 28)), with: .color(Palette.signal))
        }
        .frame(height: 48)
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 4)
                .onChanged { drag in
                    let origin = start ?? Double(minutes)
                    start = origin
                    let next = FocusDial.vernier(from: origin, translation: drag.translation.width)
                    offset = next
                    let minute = Int(next.rounded())
                    guard minute != minutes else { return }
                    Haptics.tick(minute)
                    scrub(minute)
                }
                .onEnded { _ in
                    start = nil
                    withAnimation(.snappy) { offset = nil }
                    commit()
                }
        )
        .accessibilityElement()
        .accessibilityLabel("专注时长")
        .accessibilityValue("\(minutes) 分钟")
        .accessibilityAdjustableAction { direction in
            scrub(FocusClock.clamp(minutes + (direction == .increment ? 1 : -1)))
            commit()
        }
    }
}
