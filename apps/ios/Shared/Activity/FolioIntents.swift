import ActivityKit
import AppIntents
import Foundation
import WidgetKit

enum FolioWidgetKind {
    static let today = "dev.holo.folio.widget.today"
    static let inbox = "dev.holo.folio.widget.inbox"
    static let captureControl = "dev.holo.folio.control.capture"
    static let dictateControl = "dev.holo.folio.control.dictate"
}

enum CaptureTarget: String, AppEnum {
    case inbox, today, evening

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "去处"
    static let caseDisplayRepresentations: [Self: DisplayRepresentation] = [
        .inbox: "收件箱", .today: "今日", .evening: "今晚"
    ]

    var horizon: Horizon? {
        switch self {
        case .inbox: nil
        case .today: .today
        case .evening: .evening
        }
    }
}

/// 不打开 App 直接记一条。绑到操作按钮或对 Siri 说都行，没给内容时系统会问。
struct QuickCaptureIntent: AppIntent {
    static let title: LocalizedStringResource = "记一条"
    static let description = IntentDescription("把一句话原样存进 Folio。没有网络时先存在手机里，联网后自动补传。")

    @Parameter(title: "内容", requestValueDialog: "要记什么？")
    var text: String

    @Parameter(title: "去处", default: .inbox)
    var target: CaptureTarget

    @Parameter(title: "设为私密", default: false)
    var isPrivate: Bool

    static var parameterSummary: some ParameterSummary {
        Summary("把\(\.$text)记到\(\.$target)") {
            \.$isPrivate
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw $text.needsValueError("要记什么？")
        }
        let hints = CaptureHints(text)
        let horizon = target.horizon ?? hints.destination
        let capture = QueuedCapture(rawText: text, sourceChannel: "ios_shortcut", isPrivate: isPrivate,
                                    target: horizon, hints: hints)
        let summary = try await HeadlessActions.capture(capture).message(target: horizon)
        WidgetCenter.shared.reloadAllTimelines()
        return .result(dialog: "\(summary)")
    }
}

/// 打开 App 并弹出记录面板，控制中心和操作按钮用。
struct OpenCaptureIntent: AppIntent {
    static let title: LocalizedStringResource = "打开记录面板"
    static let description = IntentDescription("打开 Folio 的记录面板，可以直接开始听写。")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "直接听写", default: false)
    var dictate: Bool

    init() {}
    init(dictate: Bool) { self.dictate = dictate }

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        AppModel.shared.present(.capture(CaptureSeed(dictate: dictate)))
        #endif
        return .result()
    }
}

/// 主屏小组件上的勾选。
struct ToggleTaskCompleteIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "完成待办"
    static let isDiscoverable = false

    @Parameter(title: "条目")
    var itemId: String

    @Parameter(title: "完成", default: true)
    var done: Bool

    init() {}
    init(itemId: String, done: Bool) {
        self.itemId = itemId
        self.done = done
    }

    func perform() async throws -> some IntentResult {
        guard let credential = CredentialMirror.shared.load() else { throw FolioAPIError.notPaired }
        let item = try await HeadlessActions.completeFromWidget(done: done, itemId: itemId, workspace: credential.workspace,
                                                                using: FolioAPI(credential))
        #if !FOLIO_WIDGET_EXTENSION
        if item.status.isClosed {
            await MainActor.run {
                guard AppModel.shared.credential == credential else { return }
                AppModel.shared.reminders.withdraw(item.id, workspace: credential.workspace)
                let focus = FocusController.shared
                if focus.session?.workspace == credential.workspace && focus.session?.itemId == item.id { focus.end() }
            }
        }
        #endif
        guard CredentialMirror.shared.load() == credential else { return .result() }
        if var glance = SharedFiles.glance.load() {
            glance.mark(itemId, done: item.status.isClosed)
            try? SharedFiles.glance.save(glance)
        }
        WidgetCenter.shared.reloadTimelines(ofKind: FolioWidgetKind.today)
        return .result()
    }
}

struct StartFocusIntent: AppIntent {
    static let title: LocalizedStringResource = "开始专注"
    static let description = IntentDescription("为今日排在最前的一件事开始倒计时。")
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "分钟", default: 25, inclusiveRange: (1, 60))
    var minutes: Int

    static var parameterSummary: some ParameterSummary {
        Summary("专注\(\.$minutes)分钟")
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        AppModel.shared.startFocusOnTopItem(minutes: minutes)
        #endif
        return .result()
    }
}

/// 灵动岛和锁屏上的暂停、继续。LiveActivityIntent 在主 App 进程执行。
struct ToggleFocusTimerIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "暂停或继续专注"

    init() {}

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        FocusController.shared.toggle()
        await FocusController.shared.finishUpdates()
        #endif
        return .result()
    }
}

struct CompleteFocusIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "完成正在专注的事"

    init() {}

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        await AppModel.shared.completeFocusedItem()
        await FocusController.shared.finishUpdates()
        #endif
        return .result()
    }
}

struct PinTodayIntent: AppIntent {
    static let title: LocalizedStringResource = "把首项钉上灵动岛"
    static let supportedModes: IntentModes = .foreground(.immediate)

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        await AppModel.shared.pinToday(cycling: false)
        await FocusController.shared.finishUpdates()
        #endif
        return .result()
    }
}

struct CyclePinnedTaskIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "下一条"
    static let isDiscoverable = false

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        await AppModel.shared.pinToday(cycling: true)
        await FocusController.shared.finishUpdates()
        #endif
        return .result()
    }
}

struct EndFocusActivityIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "收起"
    static let isDiscoverable = false

    @MainActor
    func perform() async throws -> some IntentResult {
        #if !FOLIO_WIDGET_EXTENSION
        if FocusController.shared.session?.isPinnedOnly == true {
            FocusController.shared.end()
            await FocusController.shared.finishUpdates()
        }
        #endif
        return .result()
    }
}

#if !FOLIO_WIDGET_EXTENSION
struct FolioShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: QuickCaptureIntent(),
                    phrases: ["用\(.applicationName)记一条", "记到\(.applicationName)", "\(.applicationName)记一下"],
                    shortTitle: "记一条", systemImageName: "square.and.pencil")
        AppShortcut(intent: OpenCaptureIntent(dictate: true),
                    phrases: ["打开\(.applicationName)听写", "\(.applicationName)听我说"],
                    shortTitle: "说一条", systemImageName: "mic")
        AppShortcut(intent: PinTodayIntent(),
                    phrases: ["用\(.applicationName)把首项钉上灵动岛"],
                    shortTitle: "把首项钉上灵动岛", systemImageName: "pin")
        AppShortcut(intent: StartFocusIntent(),
                    phrases: ["用\(.applicationName)开始专注", "\(.applicationName)开始专注"],
                    shortTitle: "开始专注", systemImageName: "timer")
        AppShortcut(intent: ToggleFocusTimerIntent(),
                    phrases: ["暂停\(.applicationName)专注", "继续\(.applicationName)专注"],
                    shortTitle: "暂停或继续", systemImageName: "playpause")
    }
}
#endif
