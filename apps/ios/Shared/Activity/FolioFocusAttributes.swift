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
        var isPinnedOnly = false
        var targetClock: String?

        init(title: String, firstStep: String?, clock: FocusClock, isDone: Bool, isPinnedOnly: Bool = false, targetClock: String? = nil) {
            self.title = title
            self.firstStep = firstStep
            self.clock = clock
            self.isDone = isDone
            self.isPinnedOnly = isPinnedOnly
            self.targetClock = targetClock
        }

        init(from decoder: Decoder) throws {
            let box = try decoder.container(keyedBy: CodingKeys.self)
            title = try box.decode(String.self, forKey: .title)
            firstStep = try box.decodeIfPresent(String.self, forKey: .firstStep)
            clock = try box.decode(FocusClock.self, forKey: .clock)
            isDone = try box.decode(Bool.self, forKey: .isDone)
            isPinnedOnly = try box.decodeIfPresent(Bool.self, forKey: .isPinnedOnly) ?? false
            targetClock = try box.decodeIfPresent(String.self, forKey: .targetClock)
        }
    }

    let sessionId: String
}
