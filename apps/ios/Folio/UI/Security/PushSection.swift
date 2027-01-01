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
    @State private var isSaving = false
    @State private var pendingPatches: [String: JSONValue] = [:]
    @State private var draftClocks: [String: String] = [:]

    var body: some View {
        if let settings = model.settings { rhythm(settings) }
        Section {
            LabeledContent("系统闹钟（AlarmKit）") { alarmPermission }
            if !model.reminders.alarms.scheduled.isEmpty {
                LabeledContent("闹钟已排好", value: "\(model.reminders.alarms.scheduled.count) 条")
            }
            if model.reminders.fallbackCount > 0 {
                LabeledContent("降级为普通提醒", value: "\(model.reminders.fallbackCount) 条")
            }
            if let issue = model.reminders.alarms.problem { Text(issue).foregroundStyle(Palette.signalText) }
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
            Text("若在系统桌面锁定或隐藏 Folio，系统闹钟可能无法按时响铃。私密条目已有应用内验证，无需锁定整个 App。")
        }
        .task {
            await model.reminders.refreshPermission()
            await load()
        }
    }

    private func rhythm(_ settings: WorkspaceSettings) -> some View {
        Section {
            clock("开盘时间", key: "dayStartTime", value: settings.startClock)
            clock("晚间时间", key: "eveningTime", value: settings.eveningClock)
            Toggle("开盘简报", isOn: Binding(get: { settings.morningEnabled }, set: { save("morningBriefingEnabled", .bool($0)) }))
            Toggle("晚间简报", isOn: Binding(get: { settings.eveningEnabled }, set: { save("eveningBriefingEnabled", .bool($0)) }))
            Picker("简报渠道", selection: Binding(get: { settings.channel }, set: { save("briefingChannel", .string($0.rawValue)) })) {
                ForEach(BriefingChannel.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            Group {
                Button("发测试开盘简报") { Task { await test(kind: "morning") } }
                Button("发测试晚间简报") { Task { await test(kind: "evening") } }
            }
            .disabled(isTesting || status?.telegramConfigured != true || status?.telegramChatBound != true)
            if let issue = model.reminders.briefingProblem { Text(issue).foregroundStyle(Palette.signalText) }
            if let history = status?.recentBriefings, !history.isEmpty {
                DisclosureGroup("最近简报") {
                    ForEach(Array(history.enumerated()), id: \.offset) { _, delivery in
                        LabeledContent(delivery.workspaceDate + (delivery.kind == "morning" ? " 开盘" : " 晚间"),
                                       value: Self.label(delivery.state))
                            .font(.footnote)
                    }
                }
            }
        } header: { Text("作息与简报") } footer: {
            Text("按工作区时区 \(settings.zone.identifier) 排期。选择两端时，iPhone 静默接收。测试简报通过 Telegram 发送。")
        }
    }

    private func clock(_ label: String, key: String, value: String) -> some View {
        let calendar = Calendar.gregorian(in: model.zone)
        let shown = draftClocks[key] ?? value
        let date = ReminderPreset.next(shown, after: Date(), calendar: calendar)
        return DatePicker(label, selection: Binding(get: { date }, set: { next in
            let parts = calendar.dateComponents([.hour, .minute], from: next)
            let formatted = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
            draftClocks[key] = formatted
            save(key, .string(formatted))
        }), displayedComponents: .hourAndMinute)
        .environment(\.timeZone, model.zone)
    }

    private func save(_ key: String, _ value: JSONValue) {
        pendingPatches[key] = value
        guard !isSaving else { return }
        isSaving = true
        Task {
            while !pendingPatches.isEmpty {
                let batch = pendingPatches
                pendingPatches = [:]
                await model.updateRhythm(batch)
                for key in batch.keys where pendingPatches[key] == nil {
                    draftClocks[key] = nil
                }
            }
            isSaving = false
        }
    }

    @ViewBuilder
    private var alarmPermission: some View {
        switch model.reminders.alarms.permission {
        case .allowed: Text("已允许")
        case .unavailable: Text("不可用")
        case .notAsked:
            Button("允许闹钟") {
                Task {
                    await model.reminders.alarms.requestPermission()
                    await model.syncReminders(force: true)
                }
            }
        case .denied:
            Button("去系统设置") {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            }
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
        guard let status else { return problem == nil ? "正在确认" : "暂时无法获取" }
        guard status.telegramConfigured else { return "未配置 Bot Token" }
        guard status.telegramChatBound else { return "待绑定本人 Chat ID" }
        return status.webhookConfigured ? "已配置双向收发" : "已配置单向推送"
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
        case "skipped": "无待办，已跳过"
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

    private func test(kind: String? = nil) async {
        guard let api = model.api, !isTesting else { return }
        isTesting = true
        defer { isTesting = false }
        do {
            if let kind { try await api.sendTestBriefing(kind: kind) } else { try await api.sendTestPush() }
            Haptics.success()
            model.say("测试消息已发往 Telegram", .done)
        } catch { model.fail(error) }
        await load()
    }
}
