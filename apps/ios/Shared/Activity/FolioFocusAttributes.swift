import ActivityKit
import Foundation

struct FolioFocusAttributes: ActivityAttributes {
    /// 标题放在可更新的状态里。条目中途转成私密时原地换掉，不用在后台重建实时活动。
    struct ContentState: Codable, Hashable, Sendable {
        var title: String
        var firstStep: String?
        var clock: FocusClock
        /// 走完或主动完成后的收尾画面。
        var isDone: Bool
    }

    let sessionId: String
}
