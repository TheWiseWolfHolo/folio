import Foundation

enum FolioAPIError: Error, Equatable, Sendable {
    case notPaired
    case offline
    case server(status: Int, type: String, message: String)
    /// 收到的内容不是 Folio 的响应，例如被 Cloudflare Access 拦到登录页，或服务端版本不匹配。
    case unexpectedResponse(status: Int)

    var status: Int? {
        switch self {
        case .server(let status, _, _), .unexpectedResponse(let status): status
        case .notPaired, .offline: nil
        }
    }

    var isUnauthorized: Bool {
        if case .server(401, _, _) = self { return true }
        return self == .notPaired
    }

    var isConflict: Bool { status == 412 }

    var isAlreadyTriaged: Bool {
        if case .server(_, "already_triaged", _) = self { return true }
        return false
    }

    /// 重试也不会成功的请求。401 重新配对后能补传，408、425、429 稍后能成功，都要保留。
    var isPermanentRejection: Bool {
        guard case .server(let status, _, _) = self else { return false }
        return (400..<500).contains(status) && ![401, 408, 425, 429].contains(status)
    }

    private static let labels: [String: String] = [
        "rate_limit_exceeded": "操作太频繁，过一会儿再试",
        "agent_writes_paused": "Agent 写入已暂停",
        "encryption_key_missing": "服务端还没有配置加密密钥，存不了私密内容",
        "validation_error": "输入格式有误",
        "etag_mismatch": "内容刚被别处更新过",
        "token_revoked": "这台设备的令牌已停用，请重新配对",
        "token_expired": "这台设备的令牌已过期，请重新配对",
        "not_found": "没找到对应内容，可能已被移走",
        "human_only_action": "这枚令牌没有本人权限",
        "insufficient_scope": "这枚令牌权限不够",
        "proposal_not_pending": "这条修改建议已经处理过了",
        "already_triaged": "这条已经整理过了",
        "storage_unavailable": "服务端还没有配置附件存储",
        "telegram_unconfigured": "服务端还没有配置 Telegram",
        "telegram_unavailable": "Telegram 没有收下，稍后再试",
        "invalid_snooze": "提醒时间已过，或者这一条已经关闭",
        "forbidden_scope": "这类令牌不能拿到所选权限",
        "conflict": "操作冲突，请重试"
    ]

    var message: String {
        switch self {
        case .notPaired: return "还没有配对工作区"
        case .offline: return "连不上服务器，检查一下网络"
        case .unexpectedResponse: return "服务器返回的内容不对，稍后再试"
        case .server(let status, let type, let message):
            if status == 413 { return "文件太大，单个附件最多 15 MB" }
            if let label = Self.labels[type] { return label }
            if status == 401 { return "登录已失效，请重新配对" }
            if status >= 500 { return "服务端出错，稍后再试" }
            let isChinese = message.unicodeScalars.contains { (0x4E00...0x9FFF).contains($0.value) }
            return isChinese ? message : "没有成功，稍后再试"
        }
    }

    static func message(for error: Error) -> String {
        (error as? FolioAPIError)?.message ?? "没有成功，稍后再试"
    }
}

enum RealtimeMode: String, Decodable, Sendable {
    case ws, sse, poll
    init(from decoder: Decoder) throws { self = try WireEnum.decode(decoder, fallback: RealtimeMode.poll) }
}

struct AuthStatus: Decodable, Sendable {
    let authenticated: Bool
    let ownerAccess: Bool
    let tokenKind: TokenKind?
    let displayName: String?
    let realtimeMode: RealtimeMode?
}

struct CaptureReceipt: Decodable, Sendable {
    let deduplicated: Bool
    let receiptLabel: String
    let capture: RawCapture
}

struct TriageResult: Decodable, Sendable {
    let runId: String
    let capture: RawCapture
    let createdItems: [FolioItem]
}

/// 完成周期条目时，服务端会一并给出下一期的编号。
struct ItemEditReply: Decodable, Sendable {
    let item: FolioItem
    let nextOccurrenceItemId: String?
}

struct ListMergeReceipt: Decodable, Sendable {
    let movedCount: Int
    let archivedSource: Bool
}

struct CarryoverReceipt: Decodable, Sendable {
    let count: Int
    let items: [FolioItem]
}

enum CarryoverAction: String, Sendable {
    case keepToday = "keep_today"
    case deferSoon = "defer_soon"
    case deferSomeday = "defer_someday"
}

struct ReminderAck: Codable, Hashable, Sendable {
    let itemId: String
    let remindAt: String
}

struct RollbackResult: Decodable, Sendable {
    struct Skipped: Decodable, Sendable {
        let entityId: String
        let reason: String
    }

    let runId: String
    let revertedCount: Int
    let skippedConflicts: [Skipped]

    /// 哪些没撤销要说清楚，不能笼统报成功。
    var summary: String {
        let kept = skippedConflicts.count
        if kept == 0 { return "撤销了 \(revertedCount) 处改动" }
        return "撤销了 \(revertedCount) 处，\(kept) 处保持原样，因为后来改过或是私密条目"
    }
}

struct SearchResult: Decodable, Sendable {
    let items: [FolioItem]
    let captures: [RawCapture]
    let softTimeHint: String?
}

struct BackupReceipt: Decodable, Sendable {
    let archiveKey: String?
    let sha256: String
    let counts: [String: Int]
    let createdAt: String
    let archiveBackend: String
}

struct BackupList: Decodable, Sendable {
    struct Object: Decodable, Hashable, Sendable {
        let key: String
        let size: Int
        let uploadedAt: String?
    }

    let backend: String
    let objects: [Object]

    /// 每份备份旁边还有一个校验文件，不算一份。
    var archives: [Object] {
        objects.filter { $0.key.hasSuffix(".enc.json") }.sorted { ($0.uploadedAt ?? $0.key) > ($1.uploadedAt ?? $1.key) }
    }
}

private struct ErrorReply: Decodable {
    struct Detail: Decodable {
        let type: String?
        let message: String?
    }

    let error: Detail
}

/// 令牌接口不该发生跳转。遇到 3xx 原样返回，避免跟到 Access 登录页后把 HTML 当成功响应。
final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

struct FolioAPI: Sendable {
    let server: URL
    let token: String
    private let session: URLSession

    /// 单次请求的总时长要短于离线队列的租约。
    static let sharedSession = makeSession(requestTimeout: 20, resourceTimeout: 40)
    /// 附件最大 15 MB，慢网下要多给些时间，同样短于附件队列的租约。
    static let transferSession = makeSession(requestTimeout: 60, resourceTimeout: 300)

    /// 不存 Cookie，也不落缓存。
    static func makeSession(requestTimeout: TimeInterval, resourceTimeout: TimeInterval) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = resourceTimeout
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }

    init(server: URL, token: String, session: URLSession = FolioAPI.sharedSession) {
        self.server = server
        self.token = token
        self.session = session
    }

    init(_ credential: DeviceCredential, session: URLSession = FolioAPI.sharedSession) {
        self.init(server: credential.server, token: credential.token, session: session)
    }

    // MARK: 请求

    func request(_ method: String, _ path: String, query: [URLQueryItem] = [], body: JSONValue? = nil,
                 headers: [String: String] = [:]) throws -> URLRequest {
        guard var parts = URLComponents(url: server, resolvingAgainstBaseURL: false) else { throw FolioAPIError.notPaired }
        parts.percentEncodedPath = "/api/v1" + path
        if !query.isEmpty {
            parts.queryItems = query
            // URLComponents 不转义加号，服务端会把它读成空格。
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw FolioAPIError.notPaired }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let body {
            request.httpBody = try JSONEncoder().encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    static func decode<T: Decodable>(_ type: T.Type, status: Int, data: Data) throws -> T {
        guard (200..<300).contains(status) else {
            guard let failure = try? JSONDecoder().decode(ErrorReply.self, from: data) else {
                throw FolioAPIError.unexpectedResponse(status: status)
            }
            throw FolioAPIError.server(status: status, type: failure.error.type ?? "http_error",
                                       message: failure.error.message ?? "")
        }
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw FolioAPIError.unexpectedResponse(status: status) }
    }

    private func send<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [], body: JSONValue? = nil,
                                    headers: [String: String] = [:]) async throws -> T {
        let request = try self.request(method, path, query: query, body: body, headers: headers)
        let (data, status) = try await exchange(request, over: session)
        return try Self.decode(T.self, status: status, data: data)
    }

    private func exchange(_ request: URLRequest, over session: URLSession) async throws -> (Data, Int) {
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: request, delegate: RedirectRefuser()) }
        catch let error as URLError where error.code == .cancelled { throw CancellationError() }
        catch is CancellationError { throw CancellationError() }
        catch { throw FolioAPIError.offline }
        guard let http = response as? HTTPURLResponse else { throw FolioAPIError.unexpectedResponse(status: 0) }
        return (data, http.statusCode)
    }

    private static func segment(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "_-"))) ?? id
    }

    // MARK: 接口

    func authStatus() async throws -> AuthStatus { try await send("GET", "/auth/status") }

    func snapshot() async throws -> WorkspaceSnapshot { try await send("GET", "/snapshot") }

    func activeItems() async throws -> [FolioItem] {
        struct Reply: Decodable { let items: [FolioItem] }
        let reply: Reply = try await send("GET", "/items", query: [
            URLQueryItem(name: "status", value: "active_all"), URLQueryItem(name: "limit", value: "200")
        ])
        return reply.items
    }

    func item(_ id: String) async throws -> FolioItem {
        struct Reply: Decodable { let item: FolioItem }
        let reply: Reply = try await send("GET", "/items/" + Self.segment(id))
        return reply.item
    }

    func updateItem(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem {
        try await editItem(id, patch: patch, etag: etag).item
    }

    func editItem(_ id: String, patch: ItemPatch, etag: String) async throws -> ItemEditReply {
        try await send("PATCH", "/items/" + Self.segment(id), body: patch.body, headers: ["If-Match": etag])
    }

    func addStep(to itemId: String, title: String, isStarter: Bool) async throws -> FolioItem {
        struct Reply: Decodable { let item: FolioItem }
        let reply: Reply = try await send("POST", "/items/" + Self.segment(itemId) + "/steps",
                                          body: .object(["title": .string(title), "isStarter": .bool(isStarter)]))
        return reply.item
    }

    func updateStep(_ step: MicroStep, isDone: Bool? = nil, acceptance: AcceptanceState? = nil) async throws -> FolioItem {
        struct Reply: Decodable { let item: FolioItem }
        var body: [String: JSONValue] = [:]
        if let isDone { body["isDone"] = .bool(isDone) }
        if let acceptance { body["acceptanceState"] = .string(acceptance.rawValue) }
        let reply: Reply = try await send("PATCH", "/items/" + Self.segment(step.itemId) + "/steps/" + Self.segment(step.id),
                                          body: .object(body))
        return reply.item
    }

    func appendCapture(_ body: JSONValue, idempotencyKey: String) async throws -> CaptureReceipt {
        try await send("POST", "/captures", body: body, headers: ["Idempotency-Key": idempotencyKey])
    }

    func triage(_ captureId: String, state: TriageState, items: [JSONValue]) async throws -> TriageResult {
        try await send("POST", "/captures/" + Self.segment(captureId) + "/triage",
                       body: .object(["markState": .string(state.rawValue), "items": .array(items)]))
    }

    func search(_ text: String) async throws -> SearchResult {
        try await send("GET", "/search", query: [URLQueryItem(name: "q", value: text)])
    }

    func approve(_ proposalId: String) async throws {
        struct Reply: Decodable { let proposal: ChangeProposal }
        let _: Reply = try await send("POST", "/proposals/" + Self.segment(proposalId) + "/approve")
    }

    func reject(_ proposalId: String) async throws {
        struct Reply: Decodable { let proposal: ChangeProposal }
        let _: Reply = try await send("POST", "/proposals/" + Self.segment(proposalId) + "/reject")
    }

    func rollback(_ runId: String) async throws -> RollbackResult {
        try await send("POST", "/runs/" + Self.segment(runId) + "/rollback")
    }

    func tokens() async throws -> [CapabilityTokenRecord] {
        struct Reply: Decodable { let tokens: [CapabilityTokenRecord] }
        let reply: Reply = try await send("GET", "/tokens")
        return reply.tokens
    }

    @discardableResult
    func revokeToken(_ id: String) async throws -> Bool {
        struct Reply: Decodable { let revoked: Bool }
        let reply: Reply = try await send("DELETE", "/tokens/" + Self.segment(id))
        return reply.revoked
    }

    func updateToken(_ id: String, patch: [String: JSONValue]) async throws -> CapabilityTokenRecord {
        struct Reply: Decodable { let record: CapabilityTokenRecord }
        let reply: Reply = try await send("PATCH", "/tokens/" + Self.segment(id), body: .object(patch))
        return reply.record
    }

    // MARK: 分组

    func lists(includeArchived: Bool = true) async throws -> [ListBucket] {
        struct Reply: Decodable { let lists: [ListBucket] }
        let reply: Reply = try await send("GET", "/lists", query: includeArchived ? [URLQueryItem(name: "includeArchived", value: "1")] : [])
        return reply.lists
    }

    func createList(_ draft: ListDraft) async throws -> ListBucket {
        struct Reply: Decodable { let list: ListBucket }
        let reply: Reply = try await send("POST", "/lists", body: draft.creation)
        return reply.list
    }

    func updateList(_ slug: String, patch: [String: JSONValue]) async throws -> ListBucket {
        struct Reply: Decodable { let list: ListBucket }
        let reply: Reply = try await send("PATCH", "/lists/" + Self.segment(slug), body: .object(patch))
        return reply.list
    }

    func mergeList(_ slug: String, into target: String) async throws -> ListMergeReceipt {
        try await send("POST", "/lists/" + Self.segment(slug) + "/merge",
                       body: .object(["targetSlug": .string(target), "archiveSource": .bool(true)]))
    }

    // MARK: 附件

    func attachments(itemId: String? = nil, captureId: String? = nil) async throws -> [AttachmentRecord] {
        struct Reply: Decodable { let attachments: [AttachmentRecord] }
        let query = [itemId.map { URLQueryItem(name: "itemId", value: $0) }, captureId.map { URLQueryItem(name: "captureId", value: $0) }]
        let reply: Reply = try await send("GET", "/attachments", query: query.compactMap { $0 })
        return reply.attachments
    }

    func uploadAttachment(_ form: MultipartForm) async throws -> AttachmentRecord {
        struct Reply: Decodable { let attachment: AttachmentRecord }
        var request = try self.request("POST", "/attachments", headers: ["Content-Type": form.contentType])
        request.httpBody = form.body
        let (data, status) = try await exchange(request, over: Self.transferSession)
        return try Self.decode(Reply.self, status: status, data: data).attachment
    }

    /// 附件原文。失败时服务端回的是 JSON 错误，走同一套解析。
    func attachmentData(_ id: String) async throws -> Data {
        struct Nothing: Decodable {}
        let request = try self.request("GET", "/attachments/" + Self.segment(id) + "/blob", headers: ["Accept": "*/*"])
        let (data, status) = try await exchange(request, over: Self.transferSession)
        guard (200..<300).contains(status) else {
            _ = try Self.decode(Nothing.self, status: status, data: data)
            throw FolioAPIError.unexpectedResponse(status: status)
        }
        return data
    }

    func deleteAttachment(_ id: String) async throws {
        struct Reply: Decodable { let deleted: Bool }
        let _: Reply = try await send("DELETE", "/attachments/" + Self.segment(id))
    }

    // MARK: 提醒与收口

    func upcomingReminders(limit: Int = 64) async throws -> UpcomingReminders {
        try await send("GET", "/reminders/upcoming", query: [URLQueryItem(name: "limit", value: String(limit))])
    }

    /// 整份替换这台设备已排好的提醒，空数组表示一条都没有。
    func acknowledgeReminders(deviceId: String, scheduled: [ReminderAck]) async throws {
        struct Reply: Decodable { let count: Int }
        let entries = scheduled.map { JSONValue.object(["itemId": .string($0.itemId), "remindAt": .string($0.remindAt)]) }
        let _: Reply = try await send("POST", "/reminders/acks", body: .object(["deviceId": .string(deviceId), "scheduled": .array(entries)]))
    }

    func snoozeReminder(_ itemId: String, _ snooze: ReminderSnooze, etag: String? = nil) async throws -> FolioItem {
        struct Reply: Decodable { let item: FolioItem }
        let headers = etag.map { ["If-Match": $0] } ?? [:]
        let reply: Reply = try await send("POST", "/reminders/" + Self.segment(itemId) + "/snooze", body: snooze.body, headers: headers)
        return reply.item
    }

    func carryover(_ action: CarryoverAction, itemIds: [String]? = nil) async throws -> CarryoverReceipt {
        var body: [String: JSONValue] = ["action": .string(action.rawValue)]
        if let itemIds { body["itemIds"] = .array(itemIds.map(JSONValue.string)) }
        return try await send("POST", "/items/carryover", body: .object(body))
    }

    func pushStatus() async throws -> PushStatusResponse { try await send("GET", "/push/status") }

    func sendTestPush() async throws {
        struct Reply: Decodable { let ok: Bool }
        let _: Reply = try await send("POST", "/push/test")
    }

    func updateSettings(_ patch: [String: JSONValue]) async throws -> WorkspaceSettings {
        struct Reply: Decodable { let settings: WorkspaceSettings }
        let reply: Reply = try await send("PATCH", "/settings", body: .object(patch))
        return reply.settings
    }

    func exportBackup() async throws -> BackupReceipt { try await send("POST", "/backups/export") }

    func backups() async throws -> BackupList { try await send("GET", "/backups") }

    var realtimeRequest: URLRequest? {
        guard var parts = URLComponents(url: server, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme == "http" ? "ws" : "wss"
        parts.path = "/api/v1/ws"
        guard let url = parts.url else { return nil }
        var request = URLRequest(url: url)
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        return request
    }
}
