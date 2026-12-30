import XCTest
@testable import Folio

private let home = "https://folio.example.com"
private let elsewhere = "https://other.example"

/// 按脚本回应的服务端，记下收到的请求顺序。
private actor ScriptedServer: CaptureSending {
    private let capture: RawCapture
    private var failures: [String: FolioAPIError] = [:]
    private var triageFailure: FolioAPIError?
    private var isSlow = false
    private(set) var delivered: [String] = []
    private(set) var triaged: [String] = []

    init(capture: RawCapture) { self.capture = capture }

    func fail(_ key: String, _ error: FolioAPIError?) { failures[key] = error }
    func failTriage(_ error: FolioAPIError?) { triageFailure = error }

    func slowDown() { isSlow = true }

    func deliver(_ queued: QueuedCapture) async throws -> RawCapture {
        if isSlow { try await Task.sleep(for: .milliseconds(200)) }
        if let error = failures[queued.idempotencyKey] { throw error }
        delivered.append(queued.idempotencyKey)
        var saved = capture
        saved.triageState = .raw
        return saved
    }

    func triage(_ queued: QueuedCapture, captureId: String, item: JSONValue) async throws -> TriageResult {
        if let triageFailure { throw triageFailure }
        triaged.append(queued.idempotencyKey)
        return TriageResult(runId: "run_1", capture: capture, createdItems: [])
    }
}

final class OutboxTests: XCTestCase {
    private var folder: URL!
    private var outbox: CaptureOutbox!
    private var server: ScriptedServer!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        outbox = CaptureOutbox(directory: folder)
        server = ScriptedServer(capture: try Fixture.capture())
    }

    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func capture(_ key: String, second: TimeInterval = 0, target: Horizon? = nil) -> QueuedCapture {
        QueuedCapture(rawText: "记录 " + key, sourceChannel: "ios", target: target,
                      capturedAt: Date(timeIntervalSince1970: 1_800_000_000 + second), idempotencyKey: key)
    }

    func testDedupesByKeyAndSurvivesReload() throws {
        let first = capture("a")
        try outbox.enqueue(first, workspace: home)
        try outbox.enqueue(first, workspace: home)
        var stamped = first
        stamped.workspace = home
        XCTAssertEqual(CaptureOutbox(directory: folder).pending(for: home), [stamped])
        XCTAssertThrowsError(try outbox.enqueue(capture("../a"), workspace: home))
    }

    func testFlushesInCaptureOrder() async throws {
        try outbox.enqueue(capture("late", second: 20), workspace: home)
        try outbox.enqueue(capture("early", second: 10), workspace: home)
        let report = await outbox.flush(using: server, workspace: home)
        let delivered = await server.delivered
        XCTAssertEqual(delivered, ["early", "late"])
        XCTAssertEqual(Set(report.delivered.keys), ["early", "late"])
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
    }

    func testPermanentRejectionLeavesQueueButKeepsText() async throws {
        try outbox.enqueue(capture("bad", second: 1), workspace: home)
        try outbox.enqueue(capture("good", second: 2), workspace: home)
        await server.fail("bad", .server(status: 400, type: "validation_error", message: ""))
        let report = await outbox.flush(using: server, workspace: home)
        XCTAssertNotNil(report.rejected["bad"])
        XCTAssertNotNil(report.delivered["good"])
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        XCTAssertEqual(outbox.rejected(for: home).map(\.rawText), ["记录 bad"])

        try outbox.retryRejected("bad")
        XCTAssertEqual(outbox.pending(for: home).map(\.idempotencyKey), ["bad"])
        XCTAssertNil(outbox.pending(for: home).first?.rejection)
        XCTAssertTrue(outbox.rejected(for: home).isEmpty)
    }

    func testTransientFailuresStayQueued() async throws {
        let errors: [FolioAPIError] = [
            .offline, .server(status: 401, type: "token_expired", message: ""),
            .server(status: 429, type: "rate_limit_exceeded", message: ""),
            .server(status: 503, type: "internal_error", message: ""), .unexpectedResponse(status: 200)
        ]
        try outbox.enqueue(capture("a", second: 1), workspace: home)
        try outbox.enqueue(capture("b", second: 2), workspace: home)
        for error in errors {
            await server.fail("a", error)
            let report = await outbox.flush(using: server, workspace: home)
            XCTAssertEqual(report.stoppedBy, error)
            XCTAssertEqual(outbox.pending(for: home).map(\.idempotencyKey), ["a", "b"])
        }
    }

    func testTriageResumesWithoutResendingCapture() async throws {
        try outbox.enqueue(capture("a", target: .today), workspace: home)
        await server.failTriage(.offline)
        _ = await outbox.flush(using: server, workspace: home)
        XCTAssertNotNil(outbox.pending(for: home).first?.captureId)
        await server.failTriage(nil)
        let report = await outbox.flush(using: server, workspace: home)
        let delivered = await server.delivered, triaged = await server.triaged
        XCTAssertEqual(delivered, ["a"], "原文只发一次")
        XCTAssertEqual(triaged, ["a"])
        XCTAssertEqual(report.delivered["a"]?.triage, .done(runId: "run_1", itemIds: []))
    }

    func testRecordsStayWithTheirWorkspace() async throws {
        try outbox.enqueue(capture("mine", second: 1), workspace: home)
        try outbox.enqueue(capture("theirs", second: 2), workspace: elsewhere)
        try outbox.enqueue(capture("unpaired", second: 3), workspace: nil)
        XCTAssertEqual(outbox.foreign(to: home), [elsewhere: 1])
        XCTAssertEqual(outbox.foreign(to: nil), [home: 1, elsewhere: 1])
        let listing = outbox.listing(for: home)
        XCTAssertEqual(listing.pending, outbox.pending(for: home), "一次读出来的和分开读的一致")
        XCTAssertEqual(listing.rejected, outbox.rejected(for: home))
        XCTAssertEqual(listing.foreign, outbox.foreign(to: home))
        _ = await outbox.flush(using: server, workspace: home)
        var delivered = await server.delivered
        XCTAssertEqual(delivered, ["mine", "unpaired"])
        XCTAssertEqual(outbox.pending(for: elsewhere).map(\.idempotencyKey), ["theirs"], "别的工作区的记录原样留着")
        _ = await outbox.flush(using: server, workspace: elsewhere)
        delivered = await server.delivered
        XCTAssertEqual(delivered, ["mine", "unpaired", "theirs"])
    }

    func testTwoProcessesDeliverOnce() async throws {
        try outbox.enqueue(capture("a"), workspace: home)
        await server.slowDown()
        let mine = CaptureOutbox(directory: folder), other = CaptureOutbox(directory: folder), server = self.server!
        async let first = mine.flush(using: server, workspace: home)
        async let second = other.flush(using: server, workspace: home)
        let reports = await [first, second]
        let delivered = await server.delivered
        XCTAssertEqual(delivered, ["a"])
        XCTAssertEqual(reports.filter { $0.delivered["a"] != nil }.count, 1)
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
    }

    func testLeaseBlocksOthersUntilItExpires() async throws {
        let leases = LeaseFolder(folder: folder.appending(path: "Leases", directoryHint: .isDirectory), lifetime: 90)
        let now = Date()
        XCTAssertTrue(leases.claim("a", owner: "one", now: now))
        XCTAssertTrue(leases.claim("a", owner: "one", now: now), "自己可以续期")
        XCTAssertFalse(leases.claim("a", owner: "two", now: now.addingTimeInterval(89)))

        try outbox.enqueue(capture("a"), workspace: home)
        _ = await outbox.flush(using: server, workspace: home)
        var delivered = await server.delivered
        XCTAssertEqual(delivered, [], "别的进程正在发，这一轮跳过")
        XCTAssertEqual(outbox.pending(for: home).count, 1)

        XCTAssertTrue(leases.claim("a", owner: "two", now: now.addingTimeInterval(91)))
        leases.release("a", owner: "one")
        XCTAssertFalse(leases.claim("a", owner: "three", now: now.addingTimeInterval(92)), "过期的旧主人不能放掉别人的租约")
        leases.release("a", owner: "two")

        XCTAssertTrue(leases.claim("a", owner: "crashed", now: now.addingTimeInterval(-120)))
        _ = await outbox.flush(using: server, workspace: home)
        delivered = await server.delivered
        XCTAssertEqual(delivered, ["a"], "进程死掉后租约过期，由下一个接手")
    }

    func testAlreadyTriagedCountsAsDelivered() async throws {
        try outbox.enqueue(capture("a", target: .today), workspace: home)
        await server.failTriage(.server(status: 409, type: "already_triaged", message: ""))
        let report = await outbox.flush(using: server, workspace: home)
        XCTAssertEqual(report.delivered["a"]?.triage, .alreadyTriaged)
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        XCTAssertTrue(outbox.rejected(for: home).isEmpty)
    }

    func testRefusedTriageIsKeptAndRetryable() async throws {
        let refusal = FolioAPIError.server(status: 400, type: "validation_error", message: "")
        try outbox.enqueue(capture("a", target: .today), workspace: home)
        await server.failTriage(refusal)
        let report = await outbox.flush(using: server, workspace: home)
        XCTAssertEqual(report.delivered["a"]?.triage, .refused(refusal.message))
        XCTAssertNotNil(outbox.rejected(for: home).first?.captureId)

        try outbox.retryRejected("a")
        await server.failTriage(nil)
        _ = await outbox.flush(using: server, workspace: home)
        let delivered = await server.delivered, triaged = await server.triaged
        XCTAssertEqual(delivered, ["a"], "重试只补排进待办，不重发原文")
        XCTAssertEqual(triaged, ["a"])
        XCTAssertTrue(outbox.rejected(for: home).isEmpty)
    }

    func testShortcutReplyNeverOverclaims() {
        typealias Outcome = HeadlessActions.CaptureOutcome
        let claim = "已记到" + Horizon.today.label
        XCTAssertEqual(Outcome.saved(.init(receiptNo: 7, triage: .done(runId: "r", itemIds: []))).message(target: .today), "#007 " + claim)
        let refused = Outcome.saved(.init(receiptNo: 7, triage: .refused("内容不对")))
        XCTAssertFalse(refused.message(target: .today).contains(claim))
        XCTAssertFalse(refused.isComplete)
        for outcome in [Outcome.queued, .rejected("内容不对"), .saved(.init(receiptNo: 7, triage: .alreadyTriaged))] {
            XCTAssertFalse(outcome.message(target: .today).contains(claim))
        }
        XCTAssertFalse(Outcome.rejected("内容不对").isComplete)
    }

    func testDamagedFileIsSetAsideNotDeleted() throws {
        try outbox.enqueue(capture("a"), workspace: home)
        try Data("{".utf8).write(to: folder.appending(path: "Pending/broken.json"))
        XCTAssertEqual(outbox.pending(for: home).map(\.idempotencyKey), ["a"])
        XCTAssertEqual(outbox.damagedCount, 1)
        XCTAssertEqual(outbox.pending(for: home).count, 1)
        XCTAssertEqual(outbox.damagedCount, 1)
    }

    func testRequestBodies() throws {
        let queued = QueuedCapture(rawText: "体检 #健康 @私密", sourceChannel: "ios", sourceContext: "页面标题",
                                   sourceUri: "https://example.com", target: .today, hints: CaptureHints("体检 #健康 @私密"))
        guard case .object(let body) = queued.captureBody, case .object(let item)? = queued.triageItem else { return XCTFail() }
        XCTAssertEqual(body["rawText"], .string("体检 #健康 @私密"), "原文逐字保留")
        XCTAssertEqual(body["visibility"], .string("private"))
        XCTAssertNil(body["sourceUri"], "服务端不加密来源，私密记录不上传")
        XCTAssertEqual(item["visibility"], .string("private"))
        XCTAssertEqual(item["listSlug"], .string("private"))
        XCTAssertEqual(item["title"], .string("体检"))
        XCTAssertEqual(item["idempotencyKey"], .string(queued.idempotencyKey + "-item"))
    }

    func testCaptureHints() {
        let hints = CaptureHints("整理背带 15分钟 #相机 @今晚")
        XCTAssertEqual(hints.text, "整理背带")
        XCTAssertEqual(hints.horizon, .evening)
        XCTAssertEqual(hints.effortMin, 15)
        XCTAssertEqual(hints.tags, ["相机"])
        XCTAssertFalse(hints.isPrivate)
        XCTAssertEqual(CaptureHints("发给 a@today.com").horizon, nil)
        XCTAssertEqual(CaptureHints("#只有标签").text, "#只有标签")
    }
}
