import Foundation
import LocalAuthentication
import Observation
import SwiftUI

/// 私密条目的门。默认上锁，退到后台重新上锁，没设锁屏密码时一直锁着。
@MainActor
@Observable
final class BiometricGate {
    private static let key = "privateVaultLock"

    private(set) var isEnabled = UserDefaults.standard.object(forKey: BiometricGate.key) as? Bool ?? true
    private(set) var problem: String?
    private var isUnlocked = false
    private(set) var isAsking = false
    /// 每次上锁都会叫到，用来清掉已经解密的附件。没开这道门时退到后台同样会叫。
    @ObservationIgnored var onLock: (@MainActor () -> Void)?
    @ObservationIgnored var onUnlock: (@MainActor () -> Void)?

    var isOpen: Bool { !isEnabled || isUnlocked }

    /// 切走时遮住整个界面。退到后台会先上锁，所以不能看门开没开；系统弹面容验证时不遮。
    func coversContent(in phase: ScenePhase) -> Bool {
        guard isEnabled else { return false }
        return phase == .background || (phase == .inactive && !isAsking)
    }

    @discardableResult
    func unlock() async -> Bool {
        if isOpen { return true }
        isUnlocked = await authenticate("验证后显示私密条目")
        if isUnlocked { onUnlock?() }
        return isUnlocked
    }

    func lock() {
        isUnlocked = false
        onLock?()
    }

    /// 关掉这道门等于公开私密条目，要先验证本人。
    func setEnabled(_ enabled: Bool) async {
        guard enabled != isEnabled else { return }
        if !enabled {
            guard await authenticate("验证后关闭私密条目保护") else { return }
        }
        isEnabled = enabled
        lock()
        if isOpen { onUnlock?() }
        UserDefaults.standard.set(enabled, forKey: Self.key)
    }

    private func authenticate(_ reason: String) async -> Bool {
        guard !isAsking else { return false }
        isAsking = true
        defer { isAsking = false }
        problem = nil
        let context = LAContext()
        var failure: NSError?
        // 面容或触控不可用时，系统自动换成锁屏密码。
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &failure) else {
            problem = "先在系统设置里设好锁屏密码，才能打开私密条目"
            return false
        }
        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch let error as LAError where [.userCancel, .appCancel, .systemCancel].contains(error.code) {
            return false
        } catch {
            problem = "没有通过验证，再试一次"
            return false
        }
    }
}
