import Foundation

extension ListIcon {
    /// 网页用 Lucide 图标，这里换成含义最接近的系统图标。
    var symbol: String {
        switch self {
        case .inbox: "tray"
        case .compass: "safari"
        case .rocket: "paperplane"
        case .sparkles: "sparkles"
        case .wrench: "wrench.adjustable"
        case .bookOpen: "book"
        case .lightbulb: "lightbulb"
        case .users: "person.2"
        case .heart: "heart"
        case .lock: "lock"
        case .folder: "folder"
        case .layers: "square.3.layers.3d"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .terminal: "terminal"
        case .flame: "flame"
        case .bookmark: "bookmark"
        case .film: "film"
        case .music: "music.note"
        case .shoppingBag: "bag"
        case .plane: "airplane"
        case .wallet: "creditcard"
        case .graduationCap: "graduationcap"
        case .briefcase: "briefcase"
        case .home: "house"
        case .star: "star"
        case .globe: "globe"
        case .calendar: "calendar"
        case .cpu: "cpu"
        }
    }

    var label: String {
        switch self {
        case .inbox: "收件"
        case .compass: "指南"
        case .rocket: "项目"
        case .sparkles: "智能"
        case .wrench: "修补"
        case .bookOpen: "阅读"
        case .lightbulb: "灵感"
        case .users: "人际"
        case .heart: "健康"
        case .lock: "私密"
        case .folder: "归档"
        case .layers: "架构"
        case .code: "代码"
        case .terminal: "终端"
        case .flame: "聚焦"
        case .bookmark: "收藏"
        case .film: "影音"
        case .music: "音频"
        case .shoppingBag: "采购"
        case .plane: "出行"
        case .wallet: "财务"
        case .graduationCap: "学习"
        case .briefcase: "工作"
        case .home: "日常"
        case .star: "重要"
        case .globe: "网络"
        case .calendar: "日程"
        case .cpu: "硬件"
        }
    }

    /// 收件箱和私密的图标留给系统分组，自建分组选不到。
    static var choices: [ListIcon] { allCases.filter { $0 != .inbox && $0 != .lock } }
}

extension ListTone {
    var label: String {
        switch self {
        case .ink: "石墨"
        case .vermilion: "朱砂"
        case .sage: "松绿"
        case .amber: "赭石"
        case .cobalt: "青灰"
        case .plum: "绛紫"
        }
    }
}

extension ListKind {
    var label: String {
        switch self {
        case .system: "系统"
        case .area: "领域"
        case .project: "项目"
        case .collection: "收藏"
        }
    }

    var hint: String {
        switch self {
        case .system: "固定分组"
        case .area: "持续推进的生活或工作模块"
        case .project: "有明确目标和阶段终点的事"
        case .collection: "点子、文章、愿望单与参考"
        }
    }

    static var choices: [ListKind] { [.area, .project, .collection] }
}

/// 新建或编辑分组时的输入。
struct ListDraft: Equatable, Sendable {
    var name = ""
    var icon = ListIcon.folder
    var tone = ListTone.ink
    var kind = ListKind.area
    var description = ""
    var pinned = false

    init() {}

    init(_ list: ListBucket) {
        name = Labels.list(list.slug, in: [list])
        icon = list.icon
        tone = list.tone
        kind = list.kind
        description = list.description
        pinned = list.pinned
    }

    var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var trimmedDescription: String { description.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isValid: Bool { !trimmedName.isEmpty && trimmedName.utf16.count <= 80 && trimmedDescription.utf16.count <= 240 }

    var creation: JSONValue {
        .object(["name": .string(trimmedName), "icon": .string(icon.rawValue), "tone": .string(tone.rawValue),
                 "kind": .string(kind.rawValue), "description": .string(trimmedDescription), "pinned": .bool(pinned)])
    }

    /// 只带改过的。固定分组的类型不能改，带上会被整单拒绝。
    func changes(from list: ListBucket) -> [String: JSONValue] {
        let old = ListDraft(list)
        var patch: [String: JSONValue] = [:]
        if trimmedName != old.trimmedName { patch["name"] = .string(trimmedName) }
        if icon != old.icon { patch["icon"] = .string(icon.rawValue) }
        if tone != old.tone { patch["tone"] = .string(tone.rawValue) }
        if kind != old.kind, !list.isAnchor { patch["kind"] = .string(kind.rawValue) }
        if trimmedDescription != old.trimmedDescription { patch["description"] = .string(trimmedDescription) }
        if pinned != old.pinned { patch["pinned"] = .bool(pinned) }
        return patch
    }
}
