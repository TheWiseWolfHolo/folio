import Foundation

// 与 packages/core/src/types.ts 一一对应。时间字段保留原始字符串，由 WireDate 按需解析，
// 这样一条格式不对的时间不会让整份快照解码失败。

enum WireEnum {
    /// 服务端以后新增枚举值时，旧客户端退到安全的默认值，不至于整份解码失败。
    static func decode<T: RawRepresentable>(_ decoder: Decoder, fallback: T) throws -> T where T.RawValue == String {
        let raw = try decoder.singleValueContainer().decode(String.self)
        return T(rawValue: raw) ?? fallback
    }
}

enum CaptureKind: String, Codable, CaseIterable, Hashable, Sendable {
    case text, voice, link, image, file, clip
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: CaptureKind.text) }
}

enum TriageState: String, Codable, CaseIterable, Hashable, Sendable {
    case raw, proposed, triaged, parked
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: TriageState.raw) }
}

enum ItemKind: String, Codable, CaseIterable, Hashable, Sendable {
    case task, idea, reference, project
    case waitingFor = "waiting_for"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ItemKind.task) }
}

enum ItemStatus: String, Codable, CaseIterable, Hashable, Sendable {
    case inbox, open, active, blocked, done, archived
    case wontDo = "wont_do"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ItemStatus.open) }

    var isClosed: Bool { self == .done || self == .wontDo || self == .archived }
}

enum Horizon: String, Codable, CaseIterable, Hashable, Sendable {
    case now, today, evening, soon, someday, vault
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: Horizon.someday) }
}

enum EnergyLevel: String, Codable, CaseIterable, Hashable, Sendable {
    case low, medium, high
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: EnergyLevel.medium) }
}

enum FocusMode: String, Codable, CaseIterable, Hashable, Sendable {
    case standard, floor, rescue
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: FocusMode.standard) }
}

enum Visibility: String, Codable, CaseIterable, Hashable, Sendable {
    case standard
    case restricted = "private"
    // 认不出的可见性一律当私密处理。
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: Visibility.restricted) }
}

enum Authorship: String, Codable, Hashable, Sendable {
    case human, agent
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: Authorship.agent) }
}

enum AcceptanceState: String, Codable, Hashable, Sendable {
    case accepted, proposed, dismissed
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: AcceptanceState.proposed) }
}

enum ProposalStatus: String, Codable, Hashable, Sendable {
    case pending, approved, rejected, conflicted
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ProposalStatus.conflicted) }
}

enum TokenKind: String, Codable, Hashable, Sendable {
    case cap, ro, agt, pat
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: TokenKind.agt) }
}

enum WriteMode: String, Codable, Hashable, Sendable {
    case directSafe = "direct_safe"
    case proposeOnly = "propose_only"
    case readOnly = "read_only"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: WriteMode.readOnly) }
}

struct ListBucket: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let slug: String
    let name: String
    let aiHidden: Bool
}

struct RawCapture: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let receiptNo: Int
    let kind: CaptureKind
    let rawText: String
    let polishedText: String?
    let sourceChannel: String
    let sourceContext: String?
    let sourceUri: String?
    let visibility: Visibility
    let encrypted: Bool
    let contentHash: String
    let archiveKey: String?
    var triageState: TriageState
    let actorId: String
    let idempotencyKey: String
    let capturedAt: String
    let createdAt: String

    var isPrivate: Bool { visibility == .restricted }
    var receiptLabel: String { "#" + String(format: "%03d", receiptNo) }
}

struct MicroStep: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let itemId: String
    var title: String
    var isDone: Bool
    let isStarter: Bool
    let effortMin: Int?
    let sortRank: String
    var acceptanceState: AcceptanceState
    let authoredBy: Authorship
    let createdByActorId: String
    let createdAt: String
    let updatedAt: String
}

struct AgentAnnotation: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let targetType: String
    let targetId: String
    let kind: String
    let content: String
    let meta: [String: JSONValue]
    let confidence: Double?
    let authorActorId: String
    let runId: String?
    let status: String
    let createdAt: String
}

struct FolioItem: Codable, Hashable, Identifiable, Sendable {
    let id: String
    var kind: ItemKind
    var title: String
    var bodyMd: String
    var aiSummary: String?
    var firstStep: String?
    var status: ItemStatus
    var horizon: Horizon
    var listSlug: String
    var hardDeadlineAt: String?
    var remindAt: String?
    var snoozedUntil: String?
    var waitingOn: String?
    var energyLevel: EnergyLevel?
    var effortMin: Int?
    var stance: String
    var confidence: Double?
    var visibility: Visibility
    var encrypted: Bool
    var tags: [String]
    var aiTags: [String]
    var contexts: [String]
    var sourceCaptureId: String?
    var sourceQuote: String?
    var sourceSpanStart: Int?
    var sourceSpanEnd: Int?
    var authoredBy: Authorship
    var sortRank: String
    var version: Int
    var etag: String
    var rolloverCount: Int
    var dwellDays: Int
    var wontDoReason: String?
    var createdByActorId: String
    var createdAt: String
    var movedAt: String
    var updatedAt: String
    var completedAt: String?
    var steps: [MicroStep]?
    var annotations: [AgentAnnotation]?

    var isPrivate: Bool { visibility == .restricted }
    var visibleSteps: [MicroStep] { (steps ?? []).filter { $0.acceptanceState != .dismissed } }
    var allTags: [String] { tags + aiTags.filter { !tags.contains($0) } }
}

struct ProposalOperation: Codable, Hashable, Sendable {
    let op: String
    let itemId: String
    let ifMatchEtag: String
    let patch: [String: JSONValue]
    let beforeSnapshot: [String: JSONValue]?
}

struct ChangeProposal: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let runId: String
    let actorId: String
    let tokenId: String?
    let status: ProposalStatus
    let serverDiffSummary: String
    let agentReason: String?
    let operations: [ProposalOperation]
    let createdAt: String
    let resolvedAt: String?
}

struct AuditEvent: Codable, Hashable, Identifiable, Sendable {
    let seq: Int
    let eventId: String
    let runId: String?
    let hlc: String
    let actorId: String
    let actorName: String
    let actorKind: String
    let tokenId: String?
    let entityType: String
    let entityId: String
    let op: String
    let before: [String: JSONValue]?
    let after: [String: JSONValue]
    let reason: String?
    let revertsRunId: String?
    let createdAt: String

    var id: String { eventId }
}

struct AgentRunSummary: Codable, Hashable, Identifiable, Sendable {
    let runId: String
    let actorId: String
    let actorName: String
    let tokenPrefix: String?
    let createdAt: String
    let eventCount: Int
    let addedCount: Int
    let modifiedCount: Int
    let archivedCount: Int
    let sourceCaptureIds: [String]
    let reverted: Bool
    let revertedAt: String?
    let events: [AuditEvent]

    var id: String { runId }
}

struct CapabilityTokenRecord: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let actorId: String
    let name: String
    let kind: TokenKind
    let keyId: String
    let prefix: String
    let scopes: [String]
    let writeMode: WriteMode
    let allowedLists: [String]
    let dailyWriteLimit: Int
    let minuteWriteLimit: Int
    let writesToday: Int
    let expiresAt: String?
    let revokedAt: String?
    let lastUsedAt: String?
    let createdAt: String
}

struct WorkspaceSettings: Codable, Hashable, Sendable {
    var agentWritesEnabled: Bool
    var todayCapacityLimit: Int
    var focusMode: FocusMode
    var staleDaysThreshold: Int
    var encryptionEnabled: Bool
    var r2ArchiveConfigured: Bool
}

struct ResurfaceBrief: Codable, Hashable, Sendable {
    let morningCarryover: [FolioItem]
    let staleNudges: [FolioItem]
    let forgottenGems: [FolioItem]
    let unprocessedCapturesCount: Int
    let pendingProposalsCount: Int
    let todayCount: Int
    let todayCapacityLimit: Int
}

struct WorkspaceSnapshot: Codable, Hashable, Sendable {
    let serverTime: String
    let rev: Int
    var settings: WorkspaceSettings
    let lists: [ListBucket]
    let knownTags: [String]
    let rawCaptures: [RawCapture]
    let todayItems: [FolioItem]
    let eveningItems: [FolioItem]
    var pendingProposals: [ChangeProposal]
    let resurface: ResurfaceBrief
    var allItems: [FolioItem]
    var allCaptures: [RawCapture]
    let runs: [AgentRunSummary]

    /// `allItems` 在服务端按排序取前 200 条且包含已关闭条目，新条目可能被截掉。
    /// 今日和今晚另有单独的数组，合并后以 id 去重。
    func mergedItems(extra: [FolioItem] = []) -> [FolioItem] {
        var seen = Set<String>()
        return (allItems + todayItems + eveningItems + extra).filter { seen.insert($0.id).inserted }
    }

    func mergedCaptures() -> [RawCapture] {
        var seen = Set<String>()
        return (allCaptures + rawCaptures).filter { seen.insert($0.id).inserted }
    }
}

struct RealtimeSyncPayload: Codable, Hashable, Sendable {
    let type: String
    let rev: Int
    let actor: String
    let summary: String
    let entityType: String
    let entityId: String
    let ts: String
}
