import XCTest
@testable import Folio

final class WireModelTests: XCTestCase {
    func testSnapshotDecodesEveryPayload() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        XCTAssertEqual(snapshot.allItems.count, 4)
        XCTAssertEqual(snapshot.allCaptures.count, 3)
        XCTAssertEqual(snapshot.settings.focusMode, .standard)
        XCTAssertFalse(snapshot.lists.isEmpty)

        let secret = try XCTUnwrap(snapshot.allCaptures.first { $0.isPrivate })
        XCTAssertTrue(secret.encrypted)
        XCTAssertEqual(secret.rawText, "体检报告在抽屉里")
        let link = try XCTUnwrap(snapshot.allCaptures.first { $0.kind == .link })
        XCTAssertEqual(link.sourceUri, "https://example.com/post")
        XCTAssertTrue(link.receiptLabel.hasPrefix("#0"))

        let proposal = try XCTUnwrap(snapshot.pendingProposals.first)
        XCTAssertEqual(proposal.status, .pending)
        XCTAssertEqual(proposal.operations.first?.patch["horizon"], .string("evening"))
        XCTAssertFalse(proposal.serverDiffSummary.isEmpty)

        let run = try XCTUnwrap(snapshot.runs.first { $0.addedCount == 2 })
        XCTAssertEqual(run.actorName, "Codex")
        XCTAssertFalse(run.events.isEmpty)
    }

    func testItemWithStepsAndAnnotations() throws {
        let item = try Fixture.item()
        XCTAssertEqual(item.steps?.count, 3)
        XCTAssertEqual(item.steps?.filter { $0.acceptanceState == .proposed }.isEmpty, false)
        XCTAssertEqual(item.annotations?.first?.content, "上次失败在权限")
        XCTAssertEqual(item.hardDeadlineAt, "2026-12-31")
        XCTAssertNil(item.completedAt)
        XCTAssertTrue(item.etag.hasPrefix("\""), "ETag 带引号，要原样回传")
    }

    func testTokensAndRealtime() throws {
        struct Reply: Decodable { let tokens: [CapabilityTokenRecord] }
        let tokens = try Fixture.decode(Reply.self, "tokens").tokens
        let device = try XCTUnwrap(tokens.first { $0.kind == .pat })
        XCTAssertNotNil(WireDate.parse(device.expiresAt))
        XCTAssertNil(device.revokedAt)
        XCTAssertEqual(tokens.first { $0.kind == .agt }?.writeMode, .directSafe)

        let sync = try Fixture.decode(RealtimeSyncPayload.self, "realtime")
        XCTAssertEqual(sync.type, "sync")
        XCTAssertGreaterThan(sync.rev, 0)
    }

    func testUnknownEnumValuesFallBackSafely() throws {
        func decode<T: Decodable>(_ type: T.Type) throws -> T {
            try XCTUnwrap(JSONDecoder().decode([T].self, from: Data(#"["brand_new"]"#.utf8)).first)
        }
        XCTAssertEqual(try decode(Visibility.self), .restricted)
        XCTAssertEqual(try decode(WriteMode.self), .readOnly)
        XCTAssertEqual(try decode(AcceptanceState.self), .proposed)
        XCTAssertEqual(try decode(ItemStatus.self), .open)
    }

    func testRollbackReportsWhatWasKept() throws {
        func summary(_ skipped: String) throws -> String {
            try JSONDecoder().decode(RollbackResult.self, from: Data(#"{"runId":"run_1","revertedCount":2,"skippedConflicts":[\#(skipped)]}"#.utf8)).summary
        }
        XCTAssertEqual(try summary(""), "撤销了 2 处改动")
        let partial = try summary(#"{"entityId":"itm_1","reason":"changed"},{"entityId":"itm_2","reason":"changed"},{"entityId":"itm_3","reason":"changed"}"#)
        XCTAssertTrue(partial.contains("撤销了 2 处"), partial)
        XCTAssertTrue(partial.contains("3 处保持原样"), partial)
    }

    func testBackupListSkipsChecksumFiles() {
        let list = BackupList(backend: "r2", objects: [
            .init(key: "daily/2026-12-28.enc.json", size: 10, uploadedAt: "2026-12-28T00:00:00Z"),
            .init(key: "daily/2026-12-29.sha256", size: 1, uploadedAt: "2026-12-29T00:00:01Z"),
            .init(key: "daily/2026-12-29.enc.json", size: 10, uploadedAt: "2026-12-29T00:00:00Z")
        ])
        XCTAssertEqual(list.archives.map(\.key), ["daily/2026-12-29.enc.json", "daily/2026-12-28.enc.json"])
    }

    func testDates() throws {
        let plain = try XCTUnwrap(WireDate.parse("2026-12-30T01:02:03Z"))
        let fractional = try XCTUnwrap(WireDate.parse("2026-12-30T01:02:03.250Z"))
        XCTAssertEqual(fractional.timeIntervalSince(plain), 0.25, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(WireDate.parse("2026-12-30T09:02:03+08:00")), plain)
        XCTAssertNil(WireDate.parse(nil))
        XCTAssertNil(WireDate.parse(""))
        XCTAssertNil(WireDate.parse("2026-02-31"))
        XCTAssertEqual(WireDate.dayString(from: try XCTUnwrap(WireDate.parse("2026-12-31"))), "2026-12-31")
    }

    func testErrorsKeepServerType() {
        let body = Data(#"{"ok":false,"error":{"type":"token_revoked","message":"revoked"}}"#.utf8)
        XCTAssertThrowsError(try FolioAPI.decode(AuthStatus.self, status: 401, data: body)) { error in
            XCTAssertEqual((error as? FolioAPIError)?.isUnauthorized, true)
            XCTAssertEqual((error as? FolioAPIError)?.isPermanentRejection, false)
        }
        // 被拦到登录页时收到的是 200 的 HTML，不能当成功。
        XCTAssertThrowsError(try FolioAPI.decode(AuthStatus.self, status: 200, data: Data("<html>".utf8))) { error in
            XCTAssertEqual(error as? FolioAPIError, .unexpectedResponse(status: 200))
        }
    }
}
