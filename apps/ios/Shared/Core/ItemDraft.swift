import Foundation

/// 发给 `PATCH /api/v1/items/:id` 的字段，只含要改的。
struct ItemPatch: Equatable, Sendable {
    enum Key: String, Sendable {
        case title, bodyMd, firstStep, status, horizon, listSlug, hardDeadlineAt, remindAt, remindTier, recurrenceRule
        case energyLevel, effortMin, visibility, tags, wontDoReason, billing
    }

    private(set) var fields: [String: JSONValue] = [:]
    var isEmpty: Bool { fields.isEmpty }
    var body: JSONValue { .object(fields) }

    var reopensItem: Bool {
        guard let raw = self[.status]?.stringValue, let status = ItemStatus(rawValue: raw) else { return false }
        return !status.isClosed
    }

    init() {}

    init(status: ItemStatus) { self[.status] = .string(status.rawValue) }
    init(horizon: Horizon) { self[.horizon] = .string(horizon.rawValue) }

    subscript(key: Key) -> JSONValue? {
        get { fields[key.rawValue] }
        set { fields[key.rawValue] = newValue }
    }

    /// 单字段操作遇到 412 时用。别处改的正好是同一个字段，或者把条目关掉了，就不该再盖上去。
    func isSuperseded(from old: FolioItem, to latest: FolioItem) -> Bool {
        if self[.status] != nil, latest.status != old.status { return true }
        if self[.horizon] != nil, latest.horizon != old.horizon || (latest.status.isClosed && !old.status.isClosed) { return true }
        return false
    }
}

protocol ItemEditing: Sendable {
    func item(_ id: String) async throws -> FolioItem
    func updateItem(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem
}

extension FolioAPI: ItemEditing {}

/// 完成周期条目后要告诉本人下一期已经生成，这里记下服务端给的编号。
actor OccurrenceRecorder: ItemEditing {
    private let api: FolioAPI
    private(set) var next: String?

    init(_ api: FolioAPI) { self.api = api }

    func item(_ id: String) async throws -> FolioItem { try await api.item(id) }

    func updateItem(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem {
        let reply = try await api.editItem(id, patch: patch, etag: etag)
        next = reply.nextOccurrenceItemId
        return reply.item
    }
}

enum ItemEditOutcome: Equatable, Sendable {
    case saved(FolioItem)
    /// 别处已经改过同一处，这里没有写入，带回最新内容。
    case superseded(FolioItem)
}

extension ItemEditing {
    /// 完成、移动、归档这类一步操作。只在别处改的是其他字段时才用新版本重试一次。
    func apply(_ patch: ItemPatch, to old: FolioItem) async throws -> ItemEditOutcome {
        do {
            return .saved(try await updateItem(old.id, patch: patch, etag: old.etag))
        } catch let error as FolioAPIError where error.isConflict {
            let latest = try await item(old.id)
            if patch.isSuperseded(from: old, to: latest) { return .superseded(latest) }
            return .saved(try await updateItem(old.id, patch: patch, etag: latest.etag))
        }
    }
}

/// 详情页的编辑稿。服务端内容变了以后做三方合并：没碰过的字段跟随服务端，碰过的字段保留输入。
struct ItemDraft: Equatable, Sendable {
    enum Field: String, CaseIterable, Sendable {
        case title, firstStep, bodyMd, horizon, listSlug, energyLevel, effortMin, hardDeadlineAt, remindAt, remindTier, recurrenceRule, billing, tags, visibility

        var key: ItemPatch.Key {
            switch self {
            case .title: .title
            case .firstStep: .firstStep
            case .bodyMd: .bodyMd
            case .horizon: .horizon
            case .listSlug: .listSlug
            case .energyLevel: .energyLevel
            case .effortMin: .effortMin
            case .hardDeadlineAt: .hardDeadlineAt
            case .remindAt: .remindAt
            case .remindTier: .remindTier
            case .recurrenceRule: .recurrenceRule
            case .billing: .billing
            case .tags: .tags
            case .visibility: .visibility
            }
        }
    }

    private(set) var base: FolioItem
    var title: String
    var firstStep: String
    var bodyMd: String
    var horizon: Horizon
    var listSlug: String
    var energyLevel: EnergyLevel?
    var effortMin: Int?
    var hardDeadlineAt: String?
    var remindAt: String?
    var remindTier: RemindTier
    var recurrenceRule: String?
    /// 正在填的账单，可能还没填完整。
    var billing: ItemBilling?
    var tags: [String]
    var visibility: Visibility

    init(_ item: FolioItem) {
        base = item
        title = item.title
        firstStep = item.firstStep ?? ""
        bodyMd = item.bodyMd
        horizon = item.horizon
        listSlug = item.listSlug
        energyLevel = item.energyLevel
        effortMin = item.effortMin
        hardDeadlineAt = item.hardDeadlineAt
        remindAt = item.remindAt
        remindTier = item.remindTier
        recurrenceRule = item.recurrenceRule
        billing = item.billing
        tags = item.tags
        visibility = item.visibility
    }

    var trimmedTitle: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isValid: Bool {
        !trimmedTitle.isEmpty && trimmedTitle.utf16.count <= 500
            && firstStep.utf16.count <= 500 && bodyMd.utf16.count <= 100_000
            && (effortMin.map { (1...600).contains($0) } ?? true) && billing?.problem == nil
    }

    /// 刚打开私密、服务端还不知道。这时往外发的任何内容都要连同私密一起发。
    var isTurningPrivate: Bool { !base.isPrivate && visibility == .restricted }
    /// 新加的内容按哪种存。打开私密马上算，关掉私密要等服务端存下才算。
    var isPrivate: Bool { base.isPrivate || visibility == .restricted || listSlug == "private" }

    var touched: [Field] { Field.allCases.filter { value($0) != ItemDraft(base).value($0) } }
    var isDirty: Bool { !touched.isEmpty }

    var patch: ItemPatch {
        var patch = ItemPatch()
        for field in touched { patch[field.key] = value(field) }
        return patch
    }

    /// 私密清单在服务端强制加密，可见性和清单要一起改。
    mutating func setPrivate(_ isPrivate: Bool) {
        visibility = isPrivate ? .restricted : .standard
        if isPrivate { listSlug = "private" } else if listSlug == "private" { listSlug = "inbox" }
    }

    func isSealed(in hidden: Set<String>) -> Bool {
        isPrivate || hidden.contains(base.listSlug) || hidden.contains(listSlug)
    }

    /// 上锁时同时移除旧值和输入，避免解锁后把脱敏误当成删除账单的操作。
    mutating func withholdBilling() {
        base.billing = nil
        billing = nil
    }

    mutating func addTag(_ raw: String) {
        let tag = raw.trimmingCharacters(in: CharacterSet(charactersIn: "#").union(.whitespacesAndNewlines))
        guard !tag.isEmpty, tag.utf16.count <= 48, tags.count < 20, !tags.contains(tag) else { return }
        tags.append(tag)
    }

    /// 换到服务端的新版本上，返回双方都改过且结果不同的字段。输入一律保留。
    @discardableResult
    mutating func rebase(onto latest: FolioItem) -> [Field] {
        let mine = touched
        let before = ItemDraft(base), theirs = ItemDraft(latest)
        var conflicts = mine.filter { theirs.value($0) != before.value($0) && theirs.value($0) != value($0) }
        var merged = theirs
        for field in mine { merged.copy(field, from: self) }
        // 别处把私密条目改回了公开：本机还有未存输入且仍打算保持私密时，不能静默跟着公开。
        let wantsPrivate = visibility == .restricted || listSlug == "private"
        if !mine.isEmpty && before.isPrivate && wantsPrivate && !theirs.isPrivate {
            if !conflicts.contains(.visibility) { conflicts.append(.visibility) }
            merged.visibility = visibility
            if listSlug == "private" && theirs.listSlug != "private" {
                if !conflicts.contains(.listSlug) { conflicts.append(.listSlug) }
                merged.listSlug = listSlug
            }
        }
        self = merged
        return conflicts
    }

    /// 存完后把请求在路上时又改的字段接着留下。和发出去的那一版比，改回原值也算改过。
    mutating func settle(sent: ItemDraft, saved: FolioItem) {
        var merged = ItemDraft(saved)
        for field in Field.allCases where value(field) != sent.value(field) { merged.copy(field, from: self) }
        self = merged
    }

    /// 只取指定字段的改动，备注失去焦点时单独存它用。其余没存的输入不受影响。
    /// 刚打开私密时把可见性和清单一并带上，不会让这些内容先以公开的样子存上去。
    func keeping(only fields: [Field]) -> ItemDraft {
        let fields = isTurningPrivate ? fields + [.visibility, .listSlug] : fields
        var draft = ItemDraft(base)
        for field in touched where fields.contains(field) { draft.copy(field, from: self) }
        return draft
    }

    /// 放弃指定字段的输入，采用当前服务端版本。
    mutating func acceptTheirs(_ fields: [Field]) {
        let theirs = ItemDraft(base)
        for field in fields { copy(field, from: theirs) }
    }

    private func value(_ field: Field) -> JSONValue {
        switch field {
        case .title: return .string(trimmedTitle)
        case .firstStep:
            let text = firstStep.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? .null : .string(text)
        case .bodyMd: return .string(bodyMd)
        case .horizon: return .string(horizon.rawValue)
        case .listSlug: return .string(listSlug)
        case .energyLevel: return JSONValue(energyLevel?.rawValue)
        case .effortMin: return JSONValue(effortMin)
        case .hardDeadlineAt: return JSONValue(hardDeadlineAt)
        case .remindAt: return JSONValue(remindAt)
        case .remindTier: return .string(remindTier.rawValue)
        case .recurrenceRule: return JSONValue(recurrenceRule)
        case .billing: return billing?.json ?? .null
        case .tags: return .array(tags.map(JSONValue.string))
        case .visibility: return .string(visibility.rawValue)
        }
    }

    private mutating func copy(_ field: Field, from other: ItemDraft) {
        switch field {
        case .title: title = other.title
        case .firstStep: firstStep = other.firstStep
        case .bodyMd: bodyMd = other.bodyMd
        case .horizon: horizon = other.horizon
        case .listSlug: listSlug = other.listSlug
        case .energyLevel: energyLevel = other.energyLevel
        case .effortMin: effortMin = other.effortMin
        case .hardDeadlineAt: hardDeadlineAt = other.hardDeadlineAt
        case .remindAt: remindAt = other.remindAt
        case .remindTier: remindTier = other.remindTier
        case .recurrenceRule: recurrenceRule = other.recurrenceRule
        case .billing: billing = other.billing
        case .tags: tags = other.tags
        case .visibility: visibility = other.visibility
        }
    }
}
