import Observation
import SwiftUI

/// 哪些组收着，每个工作区分开记，下次打开还是原样。
@MainActor
@Observable
final class FoldMemory {
    private let key: String
    private let defaults: UserDefaults
    /// 和默认状态相反的那些。
    private var flipped: Set<String>

    /// 不指定工作区就用正连着的。换工作区时页面整个重建，会重新读一份。
    init(_ scope: String, workspace: String? = nil, defaults: UserDefaults = .standard) {
        key = "folds-\(scope)-" + FolioGroup.fingerprint(workspace ?? AppModel.shared.credential?.workspace ?? "")
        self.defaults = defaults
        flipped = Set(defaults.stringArray(forKey: key) ?? [])
    }

    func isFolded(_ id: String, byDefault: Bool = false) -> Bool { flipped.contains(id) != byDefault }

    func toggle(_ id: String) {
        if flipped.remove(id) == nil { flipped.insert(id) }
        defaults.set(flipped.sorted(), forKey: key)
    }
}

/// 点一下收起或展开的标题行。
struct FoldHeader<Content: View>: View {
    let isOpen: Bool
    let toggle: () -> Void
    @ViewBuilder let content: Content
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button { withAnimation(Animation.quiet(reduceMotion)) { toggle() } } label: {
            HStack(spacing: 8) {
                content
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .textCase(nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits([.isHeader, .isButton])
        .accessibilityValue(isOpen ? "已展开" : "已收起")
    }
}

extension Animation {
    /// 账单和日程用的短过渡。系统开了「减弱动态效果」就不动。
    static func quiet(_ reduceMotion: Bool) -> Animation? { reduceMotion ? nil : .easeOut(duration: 0.22) }
}
