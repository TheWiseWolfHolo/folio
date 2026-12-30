import SwiftUI
import UIKit

/// 提醒与推送：手机这边排了多少，Telegram 通不通，最近送得怎么样。
struct PushSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var status: PushStatusResponse?
    @State private var problem: String?
    @State private var isTesting = false
    @State private var showsHistory = false

    var body: some View {
        Section {
            LabeledContent("手机通知") { permission }
            LabeledContent("本机已排好", value: "\(model.reminders.scheduled.count) 条")
            if let issue = model.reminders.problem {
                Button { Task { await model.syncReminders(force: true) } } label: { Label(issue, systemImage: "arrow.clockwise") }
                    .font(.footnote)
            }
            LabeledContent("Telegram", value: telegram)
            if let problem {
                Button { Task { await load() } } label: { Label(problem, systemImage: "arrow.clockwise") }.font(.footnote)
            }
            Button { Task { await test() } } label: {
                HStack {
                    Text(isTesting ? "正在发送" : "发测试提醒")
                    Spacer()
                    if isTesting { ProgressView() }
                }
            }
            .disabled(isTesting || status?.telegramConfigured != true || status?.telegramChatBound != true)
            if let recent = status?.recentDeliveries, !recent.isEmpty {
                DisclosureGroup("最近投递", isExpanded: $showsHistory) {
                    ForEach(Array(recent.prefix(10).enumerated()), id: \.offset) { delivery($1) }
                }
                .tint(Palette.muted)
            }
        } header: { Text("提醒与推送") } footer: {
            Text("手机排好的提醒到点由手机叫你，15 分钟没处理再由 Telegram 补一次。私密条目只说有一项私密提醒，不带标题。")
        }
        .task {
            await model.reminders.refreshPermission()
            await load()
        }
    }

    @ViewBuilder
    private var permission: some View {
        switch model.reminders.permission {
        case .allowed: Text("已允许")
        case .unknown: Text("正在确认")
        case .notAsked:
            Button("允许通知") {
                Task { if await model.reminders.requestPermission() { await model.syncReminders(force: true) } }
            }
        case .denied:
            Button("去系统设置打开") {
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
            }
        }
    }

    private var telegram: String {
        guard let status else { return problem == nil ? "正在确认" : "没取到" }
        guard status.telegramConfigured else { return "未配置 Bot Token" }
        guard status.telegramChatBound else { return "待绑定本人 Chat ID" }
        return status.webhookConfigured ? "已连通，双向收件" : "已连通，单向推送"
    }

    private func delivery(_ delivery: PushStatusResponse.Delivery) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(WireDate.parse(delivery.remindAt).map { ReminderAssurance.moment($0) } ?? delivery.remindAt)
            Spacer(minLength: 8)
            Text(Self.label(delivery.state) + (delivery.attempts > 1 ? "，试了 \(delivery.attempts) 次" : ""))
                .foregroundStyle(delivery.state == "failed" ? Palette.signalText : Palette.muted)
        }
        .font(.footnote)
    }

    private static func label(_ state: String) -> String {
        switch state {
        case "sent": "已送达"
        case "failed": "失败"
        case "unknown": "超时，结果未知"
        case "cancelled": "已取消"
        case "pending", "claimed": "待发送"
        default: state
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        do {
            status = try await api.pushStatus()
            problem = nil
        } catch is CancellationError {
        } catch { problem = FolioAPIError.message(for: error) }
    }

    private func test() async {
        guard let api = model.api, !isTesting else { return }
        isTesting = true
        defer { isTesting = false }
        do {
            try await api.sendTestPush()
            Haptics.success()
            model.say("Telegram 收下了，去看看有没有到", .done)
        } catch { model.fail(error) }
        await load()
    }
}
