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

    /// 收件箱和私密的图标留给系统清单，自建清单选不到。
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
        case .system: "固定清单"
        case .area: "持续推进的生活或工作模块"
        case .project: "有明确目标和阶段终点的事"
        case .collection: "点子、文章、愿望单与参考"
        }
    }

    static var choices: [ListKind] { [.area, .project, .collection] }
}

/// 新建或编辑清单时的输入。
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

    /// 只带改过的。固定清单的名称和类型不能改，带上会被整单拒绝。
    func changes(from list: ListBucket) -> [String: JSONValue] {
        let old = ListDraft(list)
        var patch: [String: JSONValue] = [:]
        if trimmedName != old.trimmedName, !list.isAnchor { patch["name"] = .string(trimmedName) }
        if icon != old.icon { patch["icon"] = .string(icon.rawValue) }
        if tone != old.tone { patch["tone"] = .string(tone.rawValue) }
        if kind != old.kind, !list.isAnchor { patch["kind"] = .string(kind.rawValue) }
        if trimmedDescription != old.trimmedDescription { patch["description"] = .string(trimmedDescription) }
        if pinned != old.pinned { patch["pinned"] = .bool(pinned) }
        return patch
    }
}

/// 清单换顺序、换分组。只写提到的，没提到的服务端原样不动。
struct ListReorder: Equatable, Sendable {
    struct Move: Equatable, Sendable {
        let slug: String
        /// 为空就是放回最外层。
        let groupId: String?
    }

    var slugs: [String] = []
    var groupIds: [String] = []
    var moves: [Move] = []

    var isEmpty: Bool { slugs.isEmpty && groupIds.isEmpty && moves.isEmpty }

    init(slugs: [String] = [], groupIds: [String] = [], moves: [Move] = []) {
        self.slugs = slugs
        self.groupIds = groupIds
        self.moves = moves
    }

    /// 同一层拖动后的顺序。置顶的总在前、对 Agent 隐藏的总在后，这是服务端定的，拖过界会回到自己那一段。
    init(_ arranged: [ListBucket], from old: [ListBucket]) {
        let movable = arranged.filter { !$0.isAnchor }
        let settled = movable.filter { !$0.aiHidden && $0.pinned } + movable.filter { !$0.aiHidden && !$0.pinned }
            + movable.filter { $0.aiHidden && $0.pinned } + movable.filter { $0.aiHidden && !$0.pinned }
        let next = settled.map(\.slug)
        self.init(slugs: next == old.filter { !$0.isAnchor }.map(\.slug) ? [] : next)
    }

    var body: JSONValue {
        var fields: [String: JSONValue] = [:]
        if !slugs.isEmpty { fields["orderedSlugs"] = .array(slugs.map(JSONValue.string)) }
        if !groupIds.isEmpty { fields["orderedGroupIds"] = .array(groupIds.map(JSONValue.string)) }
        if !moves.isEmpty {
            fields["moves"] = .array(moves.map { .object(["slug": .string($0.slug), "groupId": $0.groupId.map(JSONValue.string) ?? .null]) })
        }
        return .object(fields)
    }

    /// 先在本机排好，不等服务端。
    func applied(to lists: [ListBucket]) -> [ListBucket] {
        Self.permute(lists, by: slugs, \.slug).map { list in
            guard let move = moves.first(where: { $0.slug == list.slug }) else { return list }
            var moved = list
            moved.groupId = move.groupId
            return moved
        }
    }

    func applied(to groups: [ListGroup]) -> [ListGroup] { Self.permute(groups, by: groupIds, \.id) }

    /// 提到的在它们原来占的几个位置之间换，其余不动。
    private static func permute<Element>(_ all: [Element], by order: [String], _ key: (Element) -> String) -> [Element] {
        let wanted = order.compactMap { id in all.first { key($0) == id } }
        let named = Set(wanted.map(key))
        var next = wanted.makeIterator()
        return all.map { named.contains(key($0)) ? next.next() ?? $0 : $0 }
    }
}

/// 资料库的目录：一层分组，没归组的清单在最外层。已隐藏的不列。
struct ListDirectory: Equatable, Sendable {
    struct Shelf: Equatable, Identifiable, Sendable {
        let group: ListGroup
        let lists: [ListBucket]
        var id: String { group.id }
    }

    let shelves: [Shelf]
    let loose: [ListBucket]

    init(lists: [ListBucket], groups: [ListGroup]) {
        let open = lists.filter { !$0.isArchived }, known = Set(groups.map(\.id))
        shelves = groups.map { group in Shelf(group: group, lists: open.filter { $0.groupId == group.id }) }
        loose = open.filter { list in !(list.groupId.map(known.contains) ?? false) }
    }
}
