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

enum RemindTier: String, Codable, CaseIterable, Hashable, Sendable {
    case passive, standard, alarm
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: RemindTier.standard) }
}

// 旧快照没有分级字段，解码时沿用普通提醒。
private extension KeyedDecodingContainer {
    func decode(_ type: RemindTier.Type, forKey key: Key) throws -> RemindTier {
        try decodeIfPresent(type, forKey: key) ?? .standard
    }
}

enum BriefingChannel: String, Codable, CaseIterable, Hashable, Sendable {
    case telegram, ios, both, off
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: BriefingChannel.both) }
}

enum WriteMode: String, Codable, CaseIterable, Hashable, Sendable {
    case directFull = "direct_full"
    case directSafe = "direct_safe"
    case proposeOnly = "propose_only"
    case readOnly = "read_only"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: WriteMode.readOnly) }
}

enum ListTone: String, Codable, CaseIterable, Hashable, Sendable {
    case ink, vermilion, sage, amber, cobalt, plum
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ListTone.ink) }
}

enum ListKind: String, Codable, CaseIterable, Hashable, Sendable {
    case system, area, project, collection
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ListKind.area) }
}

/// 与 `LIST_ICONS` 同名同序。原生图标见 ListStyle.swift。
enum ListIcon: String, Codable, CaseIterable, Hashable, Sendable {
    case inbox, compass, rocket, sparkles, wrench
    case bookOpen = "book-open"
    case lightbulb, users, heart, lock, folder, layers, code, terminal, flame, bookmark, film, music
    case shoppingBag = "shopping-bag"
    case plane, wallet
    case graduationCap = "graduation-cap"
    case briefcase, home, star, globe, calendar, cpu
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ListIcon.folder) }
}

enum ListAuthor: String, Codable, Hashable, Sendable {
    case system, human, agent
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ListAuthor.agent) }
}

/// 条目为什么会出现在今天。
enum TodayReason: String, Codable, Hashable, Sendable {
    case planned
    case reminderToday = "reminder_today"
    case dueToday = "due_today"
    case duePast = "due_past"
    case unknown
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: TodayReason.unknown) }
}

enum ScheduleBasis: String, Codable, Hashable, Sendable {
    case reminder, deadline
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: ScheduleBasis.deadline) }
}

enum SurfaceMode: String, Codable, Hashable, Sendable {
    case normal
    case forecastOnly = "forecast_only"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: SurfaceMode.normal) }
}

struct ItemSchedule: Codable, Hashable, Sendable {
    var basis: ScheduleBasis
    var anchorDate: String
    var timeZone: String
    var leadDays: Int?
    var reminderLocalTime: String?
    var surfaceMode: SurfaceMode?
}

enum BillingSettle: String, Codable, CaseIterable, Hashable, Sendable {
    case auto, manual
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: BillingSettle.manual) }
}

enum BillingMode: String, Codable, CaseIterable, Hashable, Sendable {
    case notify
    case forecastOnly = "forecast_only"
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: BillingMode.notify) }
}

/// 条目上的续费账单。金额保留服务端的十进制字符串，算的时候才转 `Decimal`。
struct ItemBilling: Codable, Hashable, Sendable {
    var amount: String
    var currency: String
    var paymentAlias: String
    var settle: BillingSettle
    var mode: BillingMode
}

/// 清单的上一层，只有一级。
struct ListGroup: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let name: String
    let sortRank: String
    let version: Int
    let createdAt: String?
    let updatedAt: String?
}

struct ListBucket: Codable, Hashable, Identifiable, Sendable {
    let id: String
    /// 所在分组，为空就在最外层。
    var groupId: String?
    let version: Int?
    let slug: String
    let name: String
    let icon: ListIcon
    let tone: ListTone
    let kind: ListKind
    let description: String
    let isStarter: Bool
    let pinned: Bool
    let aiHidden: Bool
    let archivedAt: String?
    let authoredBy: ListAuthor
    let sortRank: String
    let itemCount: Int?
    let createdAt: String?
    let updatedAt: String?

    /// 1.0 存在手机里的快照只有前四项，升级后要照样读得出来。
    init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        id = try box.decode(String.self, forKey: .id)
        slug = try box.decode(String.self, forKey: .slug)
        name = try box.decode(String.self, forKey: .name)
        groupId = try box.decodeIfPresent(String.self, forKey: .groupId)
        version = try box.decodeIfPresent(Int.self, forKey: .version)
        aiHidden = try box.decode(Bool.self, forKey: .aiHidden)
        icon = try box.decodeIfPresent(ListIcon.self, forKey: .icon) ?? .folder
        tone = try box.decodeIfPresent(ListTone.self, forKey: .tone) ?? .ink
        kind = try box.decodeIfPresent(ListKind.self, forKey: .kind) ?? .area
        description = try box.decodeIfPresent(String.self, forKey: .description) ?? ""
        isStarter = try box.decodeIfPresent(Bool.self, forKey: .isStarter) ?? false
        pinned = try box.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        archivedAt = try box.decodeIfPresent(String.self, forKey: .archivedAt)
        authoredBy = try box.decodeIfPresent(ListAuthor.self, forKey: .authoredBy) ?? .system
        sortRank = try box.decodeIfPresent(String.self, forKey: .sortRank) ?? ""
        itemCount = try box.decodeIfPresent(Int.self, forKey: .itemCount)
        createdAt = try box.decodeIfPresent(String.self, forKey: .createdAt)
        updatedAt = try box.decodeIfPresent(String.self, forKey: .updatedAt)
    }

    var isArchived: Bool { archivedAt != nil }
    /// 收件箱和私密是固定清单，不能隐藏、改名、排序，也不能归并到别处。
    var isAnchor: Bool { slug == "inbox" || slug == "private" || kind == .system }
}

enum AttachmentKind: String, Codable, Hashable, Sendable {
    case image, audio, file
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: AttachmentKind.file) }
}

struct AttachmentRecord: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let captureId: String?
    let itemId: String?
    private(set) var filename: String
    let mimeType: String
    let kind: AttachmentKind
    let sizeBytes: Int
    let sha256: String
    let storageKey: String
    let visibility: Visibility
    let encrypted: Bool
    let durationMs: Int?
    private(set) var transcript: String?
    let actorId: String
    let createdAt: String

    static let concealedName = "私密附件"

    var isPrivate: Bool { visibility == .restricted }

    /// 去掉文件名和转写，只留编号、类型和大小。
    var concealed: AttachmentRecord {
        var copy = self
        copy.filename = Self.concealedName
        copy.transcript = nil
        return copy
    }

    /// 遮蔽已知私密附件名、系统自动生成的附件占位前缀以及独立文件名行（支持 `.7z`/`.3mf`/`.dcm`/`@2x.png`，不误伤邮箱或数字正文）。
    static func redactAttachmentNames(in text: String, knownNames: [String]) -> String {
        var result = text
        let targets = Array(Set(knownNames.filter { !$0.isEmpty && $0 != concealedName }))
            .sorted { $0.count > $1.count }
        for name in targets {
            result = result.replacingOccurrences(of: name, with: concealedName)
        }
        result = result.replacingOccurrences(
            of: #"(?m)^(?:\d+\s*个)?(?:附件|分享的图片)：[^\r\n]+"#,
            with: concealedName,
            options: .regularExpression
        )
        // 按完整换行边界逐行处理并保留原始换行符（兼容 CRLF / LF / CR；Swift 会把 \r\n 视为单个 Character）。
        var out = ""
        var index = result.startIndex
        while index < result.endIndex {
            let lineRange = result.lineRange(for: index..<index)
            let segment = result[lineRange]
            var contentEnd = segment.endIndex
            while contentEnd > segment.startIndex {
                let prev = segment.index(before: contentEnd)
                if segment[prev].isNewline { contentEnd = prev } else { break }
            }
            let body = String(segment[..<contentEnd])
            let newline = String(segment[contentEnd...])
            out += (isStandaloneFilenameLine(body) ? concealedName : body) + newline
            index = lineRange.upperBound
        }
        return out
    }

    private static func isStandaloneFilenameLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("/"), !trimmed.contains("\\"), !trimmed.contains("://") else { return false }
        // 排除包含邮箱地址的正文行（如 "请把报告发到 doctor@example.com"），保留 Retina 命名后缀（如 "@2x.png"）。
        if trimmed.range(of: #"(?i)(?:^|\s)[A-Za-z0-9._%+-]+@(?!1x\.|2x\.|3x\.)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$"#,
                         options: .regularExpression) != nil {
            return false
        }
        guard let dot = trimmed.lastIndex(of: "."), dot > trimmed.startIndex else { return false }
        let ext = String(trimmed[trimmed.index(after: dot)...])
        guard (1...8).contains(ext.count),
              ext.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) && $0.isASCII }),
              ext.unicodeScalars.contains(where: { CharacterSet.letters.contains($0) && $0.isASCII }) else {
            return false
        }
        return true
    }
}

struct RawCapture: Codable, Hashable, Identifiable, Sendable {
    let id: String
    let receiptNo: Int
    let kind: CaptureKind
    private(set) var rawText: String
    private(set) var polishedText: String?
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

    /// 把正文中顺带写入的私密附件文件名或自动附件占位替换成通用占位，避免写进磁盘缓存。
    func concealing(filenames: [String]) -> RawCapture {
        var copy = self
        copy.rawText = AttachmentRecord.redactAttachmentNames(in: copy.rawText, knownNames: filenames)
        if let polished = copy.polishedText {
            copy.polishedText = AttachmentRecord.redactAttachmentNames(in: polished, knownNames: filenames)
        }
        return copy
    }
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
    var schedule: ItemSchedule?
    var billing: ItemBilling?
    var remindAt: String?
    var remindTier: RemindTier = .standard
    var remindOrigin: Authorship?
    var recurrenceRule: String?
    var recurrenceSeriesId: String?
    var recurrenceSeq: Int?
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

    var isPrivate: Bool { visibility == .restricted || listSlug == "private" }
    var visibleSteps: [MicroStep] { (steps ?? []).filter { $0.acceptanceState != .dismissed } }
    var allTags: [String] { tags + aiTags.filter { !tags.contains($0) } }

    /// 只记账、不提醒的条目不进今日和今晚。
    var isForecastOnly: Bool { schedule?.surfaceMode == .forecastOnly }

    /// 私密的，或者所在清单对 Agent 隐藏。`hidden` 是那些清单的代号。
    func isSealed(in hidden: Set<String>) -> Bool { isPrivate || hidden.contains(listSlug) }

    /// 受保护的条目去掉整份账单。金额、币种、付款方式一个都不留。
    func withholdingBilling(in hidden: Set<String>) -> FolioItem {
        isSealed(in: hidden) ? withoutBilling : self
    }

    var withoutBilling: FolioItem {
        guard billing != nil else { return self }
        var copy = self
        copy.billing = nil
        return copy
    }

    /// 遮蔽私密条目里由附件自动生成的标题和原话摘录。
    func concealing(filenames: [String]) -> FolioItem {
        var copy = self
        copy.title = AttachmentRecord.redactAttachmentNames(in: copy.title, knownNames: filenames)
        if let quote = copy.sourceQuote {
            copy.sourceQuote = AttachmentRecord.redactAttachmentNames(in: quote, knownNames: filenames)
        }
        return copy
    }
}

fileprivate extension JSONValue {
    static func removingBilling(_ fields: [String: JSONValue]) -> [String: JSONValue] {
        fields.filter { $0.key != "billing" }.mapValues { $0.withoutBilling }
    }

    var withoutBilling: JSONValue {
        switch self {
        case .object(let fields): .object(Self.removingBilling(fields))
        case .array(let values): .array(values.map { $0.withoutBilling })
        default: self
        }
    }
}

struct ProposalOperation: Codable, Hashable, Sendable {
    let op: String
    let itemId: String
    let ifMatchEtag: String
    let patch: [String: JSONValue]
    let beforeSnapshot: [String: JSONValue]?

    var withoutBilling: ProposalOperation {
        ProposalOperation(op: op, itemId: itemId, ifMatchEtag: ifMatchEtag, patch: JSONValue.removingBilling(patch),
                          beforeSnapshot: beforeSnapshot.map(JSONValue.removingBilling))
    }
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

    /// 涉及的条目不在 `open` 里（私密、隐藏清单，或者根本查不到）时，去掉建议里带的账单。
    func withholdingBilling(unlessIn open: Set<String>, hidden: Set<String>) -> ChangeProposal {
        func protected(_ fields: [String: JSONValue]) -> Bool {
            fields["visibility"] == .string("private") || fields["listSlug"]?.stringValue.map(hidden.contains) == true
        }
        func redact(_ operation: ProposalOperation) -> ProposalOperation {
            guard open.contains(operation.itemId), !protected(operation.patch),
                  operation.beforeSnapshot.map(protected) != true else { return operation.withoutBilling }
            return operation
        }
        return ChangeProposal(id: id, runId: runId, actorId: actorId, tokenId: tokenId, status: status, serverDiffSummary: serverDiffSummary,
                              agentReason: agentReason, operations: operations.map(redact),
                              createdAt: createdAt, resolvedAt: resolvedAt)
    }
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
    var before: [String: JSONValue]?
    var after: [String: JSONValue]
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
    var events: [AuditEvent]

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
    /// 1.0 的缓存里没有这一项，取不到时按手机所在时区算。
    var timezone: String?
    var dayStartTime: String?
    var eveningTime: String?
    var morningBriefingEnabled: Bool?
    var eveningBriefingEnabled: Bool?
    var briefingChannel: BriefingChannel?

    var startClock: String { dayStartTime ?? "11:00" }
    var eveningClock: String { eveningTime ?? "21:00" }
    var morningEnabled: Bool { morningBriefingEnabled ?? true }
    var eveningEnabled: Bool { eveningBriefingEnabled ?? true }
    var channel: BriefingChannel { briefingChannel ?? .both }

    var zone: TimeZone { timezone.flatMap { TimeZone(identifier: $0) } ?? .current }
}

struct ResurfaceBrief: Codable, Hashable, Sendable {
    /// 服务端最多给十条预览，总数看 `carryoverTotal`。
    var morningCarryover: [FolioItem]
    var morningCarryoverCount: Int?
    var staleNudges: [FolioItem]
    var forgottenGems: [FolioItem]
    let unprocessedCapturesCount: Int
    let pendingProposalsCount: Int
    let todayCount: Int
    let todayCapacityLimit: Int

    var carryoverTotal: Int { max(morningCarryoverCount ?? 0, morningCarryover.count) }
}

struct WorkspaceSnapshot: Codable, Hashable, Sendable {
    let serverTime: String
    let rev: Int
    var settings: WorkspaceSettings
    /// 含已经隐藏的清单，选清单时要自己排除。
    var lists: [ListBucket]
    var listGroups: [ListGroup]?
    /// 工作区时区里的今天，以及下一天从什么时刻开始。
    var workspaceDate: String?
    var nextDayAt: String?
    let knownTags: [String]
    var rawCaptures: [RawCapture]
    var todayItems: [FolioItem]
    var eveningItems: [FolioItem]
    /// 没排进今日、但日子到了的。1.x 的缓存里没有。
    var dueTodayItems: [FolioItem]?
    var todayReasonsById: [String: [TodayReason]]?
    var pendingProposals: [ChangeProposal]
    var resurface: ResurfaceBrief
    var allItems: [FolioItem]
    var allCaptures: [RawCapture]
    var runs: [AgentRunSummary]
    /// 最近 200 个附件。
    var attachments: [AttachmentRecord]?

    /// `allItems` 在服务端按排序取前 200 条且包含已关闭条目，新条目可能被截掉。
    /// 今日、今晚和到日子的另有单独的数组，合并后以 id 去重。
    func mergedItems(extra: [FolioItem] = []) -> [FolioItem] {
        var seen = Set<String>()
        return (allItems + todayItems + eveningItems + (dueTodayItems ?? []) + extra).filter { seen.insert($0.id).inserted }
    }

    func mergedCaptures() -> [RawCapture] {
        var seen = Set<String>()
        return (allCaptures + rawCaptures).filter { seen.insert($0.id).inserted }
    }

    /// 对 Agent 隐藏的清单。私密清单不在名单里也算。
    var hiddenSlugs: Set<String> { Set(lists.filter(\.aiHidden).map(\.slug)).union(["private"]) }

    /// 同一条可能有新旧两份。任一份受保护时，另一份也不能保留账单或出现在小组件。
    func sealedItemIDs(extra: [FolioItem] = []) -> Set<String> {
        let hidden = hiddenSlugs
        let copies = [allItems, todayItems, eveningItems, dueTodayItems ?? [], extra,
                      resurface.morningCarryover, resurface.staleNudges, resurface.forgottenGems]
        return Set(copies.joined().filter { $0.isSealed(in: hidden) }.map(\.id))
    }

    /// 遮蔽 `extraItems` 中的私密条目账单和附件文件名，供持久化 `CachedWorkspace` 与 `concealingAttachments()` 共用。
    func concealing(extraItems: [FolioItem]) -> [FolioItem] {
        var captureNames: [String: [String]] = [:]
        var itemNames: [String: [String]] = [:]
        let parents = Set((mergedItems(extra: extraItems)).filter(\.isPrivate).map(\.id) + mergedCaptures().filter(\.isPrivate).map(\.id))
        for record in attachments ?? [] {
            let isPrivate = record.isPrivate || [record.itemId, record.captureId].contains { $0.map(parents.contains) == true }
            if isPrivate {
                if let captureId = record.captureId { captureNames[captureId, default: []].append(record.filename) }
                if let itemId = record.itemId { itemNames[itemId, default: []].append(record.filename) }
            }
        }
        let sealed = sealedItemIDs(extra: extraItems)
        return extraItems.map { original in
            let item = sealed.contains(original.id) ? original.withoutBilling : original
            let names = (itemNames[item.id] ?? []) + (item.sourceCaptureId.flatMap { captureNames[$0] } ?? [])
            guard item.isPrivate || !names.isEmpty else { return item }
            return item.concealing(filenames: names)
        }
    }

    /// 私密附件只留编号和类型，私密条目去掉账单。写进磁盘的缓存一律用这份，上锁后内存里也换成这份。
    /// 附件自己、所在条目（含截断后单独取回的 `extraItems`）、来源记录有一处私密就算；对应记录与条目里带有的文件名或自动占位也一并遮掉。
    func concealingAttachments(extraItems: [FolioItem] = []) -> WorkspaceSnapshot {
        let parents = Set(mergedItems(extra: extraItems).filter(\.isPrivate).map(\.id) + mergedCaptures().filter(\.isPrivate).map(\.id))
        var captureNames: [String: [String]] = [:]
        var itemNames: [String: [String]] = [:]
        var copy = self
        if let attachments {
            copy.attachments = attachments.map { record in
                let isPrivate = record.isPrivate || [record.itemId, record.captureId].contains { $0.map(parents.contains) == true }
                if isPrivate {
                    if let captureId = record.captureId { captureNames[captureId, default: []].append(record.filename) }
                    if let itemId = record.itemId { itemNames[itemId, default: []].append(record.filename) }
                }
                return isPrivate ? record.concealed : record
            }
        }
        func conceal(_ capture: RawCapture) -> RawCapture {
            guard capture.isPrivate || captureNames[capture.id] != nil else { return capture }
            return capture.concealing(filenames: captureNames[capture.id] ?? [])
        }
        let sealed = sealedItemIDs(extra: extraItems)
        func conceal(_ original: FolioItem) -> FolioItem {
            let item = sealed.contains(original.id) ? original.withoutBilling : original
            let names = (itemNames[item.id] ?? []) + (item.sourceCaptureId.flatMap { captureNames[$0] } ?? [])
            guard item.isPrivate || !names.isEmpty else { return item }
            return item.concealing(filenames: names)
        }
        copy.rawCaptures = copy.rawCaptures.map(conceal)
        copy.allCaptures = copy.allCaptures.map(conceal)
        copy.allItems = copy.allItems.map(conceal)
        copy.todayItems = copy.todayItems.map(conceal)
        copy.eveningItems = copy.eveningItems.map(conceal)
        copy.dueTodayItems = copy.dueTodayItems?.map(conceal)
        copy.resurface.morningCarryover = copy.resurface.morningCarryover.map(conceal)
        copy.resurface.staleNudges = copy.resurface.staleNudges.map(conceal)
        copy.resurface.forgottenGems = copy.resurface.forgottenGems.map(conceal)
        let open = Set(mergedItems(extra: extraItems).map(\.id)).subtracting(sealed)
        copy.pendingProposals = copy.pendingProposals.map { $0.withholdingBilling(unlessIn: open, hidden: hiddenSlugs) }
        // 历史记录里可能嵌套提案或旧版本，当前条目的可见性无法代表当时的状态。
        for run in copy.runs.indices {
            for index in copy.runs[run].events.indices {
                var event = copy.runs[run].events[index]
                event.before = event.before.map(JSONValue.removingBilling)
                event.after = JSONValue.removingBilling(event.after)
                copy.runs[run].events[index] = event
            }
        }
        return copy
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

struct UpcomingReminderItem: Codable, Hashable, Identifiable, Sendable {
    struct Delivery: Codable, Hashable, Sendable {
        let iosScheduled: Bool
        let telegramState: String?
        let telegramError: String?
    }

    let id: String
    let title: String
    let visibility: Visibility
    let remindAt: String
    let remindOrigin: Authorship?
    let recurrenceRule: String?
    let listSlug: String
    let etag: String
    let deliverySummary: Delivery
    let remindTier: RemindTier?
    let firstStep: String?

    var effectiveTier: RemindTier { remindTier ?? .standard }
    var isPrivate: Bool { visibility == .restricted || listSlug == "private" }
}

struct UpcomingReminders: Codable, Hashable, Sendable {
    let count: Int
    let items: [UpcomingReminderItem]
}

struct PushStatusResponse: Codable, Hashable, Sendable {
    struct Delivery: Codable, Hashable, Sendable {
        let channel: String
        let state: String
        let attempts: Int
        let remindAt: String
        let updatedAt: String
        let lastError: String?
    }

    struct Rhythm: Codable, Hashable, Sendable {
        let dayStartTime: String
        let eveningTime: String
        let morningBriefingEnabled: Bool
        let eveningBriefingEnabled: Bool
        let briefingChannel: BriefingChannel
    }

    struct Briefing: Codable, Hashable, Sendable {
        let id: String?
        let workspaceDate: String
        let kind: String
        let channel: String
        let state: String
        let attempts: Int
        let lastError: String?
        let externalMessageId: String?
        let leaseUntil: String?
        let createdAt: String?
        let updatedAt: String
    }

    let rhythm: Rhythm?
    let recentBriefings: [Briefing]?
    let telegramConfigured: Bool
    let telegramChatBound: Bool
    let webhookConfigured: Bool
    let recentDeliveries: [Delivery]
}

/// 日程里的一行。`projected` 是按重复规则推算出来的后几期，点它回到原条目。
struct AgendaEntry: Decodable, Hashable, Identifiable, Sendable {
    let itemId: String
    let title: String
    let listSlug: String
    let recurrenceSeriesId: String?
    let hardDeadlineAt: String?
    let remindAt: String?
    let date: String
    let projected: Bool

    var id: String { itemId + "@" + date }
}

/// 今日和过期条目的详情由工作区快照提供，日程只留它们的编号，避免多存一份私密内容。
struct AgendaResponse: Decodable, Equatable, Sendable {
    struct ItemReference: Decodable, Equatable, Sendable {
        let id: String
    }

    let workspaceDate: String
    let nextDayAt: String
    let todayItems: [ItemReference]
    let dueTodayItems: [ItemReference]
    let todayReasonsById: [String: [TodayReason]]
    let overdueItems: [ItemReference]
    let windowDays: Int
    let windowEndDate: String
    let upcoming: [AgendaEntry]
}

struct BillingForecastEntry: Decodable, Hashable, Identifiable, Sendable {
    let itemId: String
    let recurrenceSeriesId: String?
    let title: String
    let listSlug: String
    let hardDeadlineAt: String?
    let remindAt: String?
    let date: String
    let projected: Bool
    let chargeDate: String
    let amount: String
    let currency: String
    let paymentAlias: String
    let settle: BillingSettle
    let mode: BillingMode

    var id: String { itemId + "@" + date }
}

struct BillingCard: Decodable, Hashable, Identifiable, Sendable {
    let paymentAlias: String
    let autoTotals: [String: String]
    let manualTotals: [String: String]
    let totals: [String: String]
    let items: [BillingForecastEntry]

    var id: String { paymentAlias }
}

struct SilentReference: Decodable, Hashable, Identifiable, Sendable {
    let itemId: String
    let title: String
    let amount: String
    let currency: String
    let paymentAlias: String
    let settle: BillingSettle
    let mode: BillingMode
    let recurrenceRule: String?
    let hardDeadlineAt: String?
    let monthlyCost: String?

    var id: String { itemId }
}

/// 只实现 `Decodable`，编译器保证它写不进任何快照文件。
struct BillingSummaryResponse: Decodable, Equatable, Sendable {
    let workspaceDate: String
    let windowDays: Int
    let windowEndDate: String
    let byCard: [BillingCard]
    let overallTotals: [String: String]
    let silentReferences: [SilentReference]
    let todayAutoCount: Int
    let unscheduledCount: Int
}
