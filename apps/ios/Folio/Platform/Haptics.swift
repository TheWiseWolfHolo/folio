import UIKit

@MainActor
enum Haptics {
    private static let light = UIImpactFeedbackGenerator(style: .light)
    private static let rigid = UIImpactFeedbackGenerator(style: .rigid)
    private static let notice = UINotificationFeedbackGenerator()

    static func tap() { light.impactOccurred() }

    /// 表圈每过一分钟一下，逢五稍重。
    static func tick(_ minute: Int) {
        rigid.impactOccurred(intensity: minute % 5 == 0 ? 0.8 : 0.35)
        rigid.prepare()
    }

    static func success() { notice.notificationOccurred(.success) }
    static func warning() { notice.notificationOccurred(.warning) }
}
