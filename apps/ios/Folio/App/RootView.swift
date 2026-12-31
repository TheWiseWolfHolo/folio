import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Namespace private var zoom

    var body: some View {
        @Bindable var model = model

        Group {
            if model.credential == nil { PairingView() } else { tabs }
        }
        .folioOverlays()
        .task(id: model.receipt?.id) {
            guard let receipt = model.receipt else { return }
            try? await Task.sleep(for: .seconds(receipt.undo == nil ? 3 : 6))
            guard !Task.isCancelled else { return }
            model.receipt = nil
        }
        .sheet(item: $model.sheet) { sheet in
            Group {
                switch sheet {
                case .capture(let seed): CaptureSheet(seed: seed)
                case .item(let id): ItemInspector(itemId: id)
                case .renew(let id): RenewSheet(itemId: id)
                case .security: SecuritySheet()
                }
            }
            .folioOverlays()
        }
        .fullScreenCover(isPresented: $model.isFocusPresented) {
            FocusSanctuary()
                .folioOverlays()
                .navigationTransition(.zoom(sourceID: "focus", in: zoom))
        }
        .alert("没有配对成功", isPresented: $model.pairProblem.isPresent) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(model.pairProblem ?? "")
        }
        // 外部链接能带来任意服务器地址，必须让本人看清域名再决定。
        .confirmationDialog("连接到 \(model.pairRequest?.server.absoluteString ?? "")？",
                            isPresented: Binding(get: { model.pairRequest != nil && model.credential != nil },
                                                 set: { if !$0 { model.pairRequest = nil } }),
                            titleVisibility: .visible, presenting: model.pairRequest) { link in
            Button("改为连接这个工作区", role: .destructive) { switchWorkspace(to: link) }
            Button("取消", role: .cancel) {}
        } message: { _ in
            Text(switchWarning)
        }
    }

    private var tabs: some View {
        @Bindable var model = model

        return TabView(selection: $model.tab) {
            Tab("今日", systemImage: "sun.horizon", value: AppTab.today) {
                NavigationStack { TodayView() }
            }
            Tab("收件箱", systemImage: "tray", value: AppTab.inbox) {
                NavigationStack { InboxView() }
            }
            .badge(model.rawCaptures.count)
            Tab("资料库", systemImage: "books.vertical", value: AppTab.vault) {
                NavigationStack { VaultView() }
            }
            Tab("Agent", systemImage: "text.badge.checkmark", value: AppTab.agent) {
                NavigationStack { AgentHubView() }
            }
            .badge(model.proposals.count)
            Tab(value: AppTab.search, role: .search) {
                NavigationStack { SearchView() }
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .tabViewBottomAccessory {
            AccessoryBar()
                .matchedTransitionSource(id: "focus", in: zoom)
        }
        // 换工作区后重建所有页面，搜索词、筛选和结果都不带过去。
        .id(model.epoch)
    }

    private var switchWarning: String {
        var text = "现在连接的是 \(model.credential?.workspace ?? "")。"
        let waiting = model.pendingCaptures.count
        if waiting > 0, model.pairRequest?.server != model.credential?.server {
            text += "还有 \(waiting) 条没送达的记录会留在手机里，连回原来的工作区才上传。"
        }
        return text + "不是你自己扫码打开的，就选取消。"
    }

    private func switchWorkspace(to link: PairingLink) {
        Task {
            do {
                try await model.pair(link)
                model.say("已连接到 \(link.server.absoluteString)", .done)
            } catch {
                model.pairProblem = PairingFailure.message(for: error)
            }
        }
    }
}

/// 标签栏上方的常驻条。专注时显示倒计时，平时是记录入口。
private struct AccessoryBar: View {
    @Environment(AppModel.self) private var model
    @Environment(FocusController.self) private var focus
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement

    var body: some View {
        if let session = focus.session, !session.isPinnedOnly { focusBar(session) } else { captureBar }
    }

    private var captureBar: some View {
        HStack(spacing: 0) {
            Button { model.present(.capture(CaptureSeed())) } label: {
                HStack(spacing: 10) {
                    Image(systemName: "square.and.pencil").foregroundStyle(Palette.signal)
                    Text(placement == .inline ? "记一条" : "想到什么，先记下来").foregroundStyle(Palette.ink2).lineLimit(1)
                    Spacer(minLength: 0)
                }
                .font(.subheadline)
                .padding(.leading, 16)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("记一条")
            Button { model.present(.capture(CaptureSeed(dictate: true))) } label: {
                Image(systemName: "mic")
                    .font(.body.weight(.medium))
                    .foregroundStyle(Palette.ink)
                    .frame(width: 52)
                    .frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("说一条")
        }
        .buttonStyle(.plain)
    }

    private func focusBar(_ session: FocusController.Session) -> some View {
        HStack(spacing: 0) {
            Button { model.isFocusPresented = true } label: {
                HStack(spacing: 10) {
                    ClockText(clock: session.clock)
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundStyle(Palette.signalText)
                    if placement != .inline {
                        Text(session.title).font(.subheadline).foregroundStyle(Palette.ink).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, 16)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("正在专注：\(session.title)")
            .accessibilityHint("打开专注界面")
            Button { focus.toggle() } label: {
                Image(systemName: session.clock.isRunning ? "pause.fill" : "play.fill")
                    .foregroundStyle(Palette.ink)
                    .contentTransition(.symbolEffect(.replace))
                    .frame(width: 52)
                    .frame(maxHeight: .infinity)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(session.clock.isRunning ? "暂停" : "继续")
        }
        .buttonStyle(.plain)
    }
}

extension Binding where Value == String? {
    /// 有内容时弹出，关闭时清空。
    var isPresent: Binding<Bool> {
        Binding<Bool>(get: { wrappedValue != nil }, set: { if !$0 { wrappedValue = nil } })
    }
}
