import AppIntents
import SwiftUI
import UIKit
import UserNotifications

@main
struct FolioApp: App {
    @UIApplicationDelegateAdaptor(FolioAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var phase
    @State private var model = AppModel.shared
    @State private var focus = FocusController.shared

    init() { FolioShortcuts.updateAppShortcutParameters() }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(focus)
                .environment(model.gate)
                .tint(Palette.signal)
                .environment(\.locale, Locale(identifier: "zh_CN"))
                .onOpenURL { url in
                    if let link = DeepLink(url) { model.open(link) }
                }
                .onChange(of: phase, initial: true) { _, next in
                    switch next {
                    case .active: Task { await model.activate() }
                    case .background: model.deactivate()
                    default: break
                    }
                }
        }
    }
}

private enum HomeShortcut: String {
    case capture, dictate, focus, inbox

    @MainActor
    func run(_ model: AppModel) {
        switch self {
        case .capture: model.present(.capture(CaptureSeed()))
        case .dictate: model.present(.capture(CaptureSeed(dictate: true)))
        case .focus: model.startFocusOnTopItem(minutes: 25)
        case .inbox: model.open(.inbox)
        }
    }
}

@MainActor
private final class FolioAppDelegate: NSObject, UIApplicationDelegate {
    /// 必须在启动完成前接上，不然点通知按钮唤起 App 时会漏掉那一下。
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        ReminderCenter.registerCategories(dayStartTime: ReminderCenter.dayStartTime)
        UNUserNotificationCenter.current().delegate = NotificationResponder.shared
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        if session.role == .windowApplication { config.delegateClass = FolioSceneDelegate.self }
        return config
    }
}

@MainActor
final class FolioSceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        if let item = options.shortcutItem { _ = handle(item) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor item: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        completionHandler(handle(item))
    }

    private func handle(_ item: UIApplicationShortcutItem) -> Bool {
        let prefix = "dev.holo.folio."
        guard item.type.hasPrefix(prefix),
              let shortcut = HomeShortcut(rawValue: String(item.type.dropFirst(prefix.count))) else { return false }
        shortcut.run(AppModel.shared)
        return true
    }
}
