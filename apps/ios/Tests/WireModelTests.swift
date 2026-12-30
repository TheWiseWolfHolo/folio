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

    private struct Replies: Decodable {
        struct Lists: Decodable { let lists: [ListBucket] }
        struct List: Decodable { let list: ListBucket }
        struct Attachments: Decodable { let attachments: [AttachmentRecord] }
        struct Item: Decodable { let item: FolioItem }
        struct Token: Decodable { let record: CapabilityTokenRecord }

        let lists: Lists, listCreated: List, listHidden: List, attachments: Attachments
        let upcoming: UpcomingReminders, pushStatus: PushStatusResponse
        let snoozed: Item, completed: ItemEditReply, carryover: CarryoverReceipt, merged: ListMergeReceipt, token: Token
    }

    func testSnapshotIsNotResentWhenUnchanged() async throws {
        let body = try Fixture.data("snapshot"), tag = "\"rev-7\""
        let api = StubServer.api { request in
            request.value(forHTTPHeaderField: "If-None-Match") == tag ? .init(status: 304) : .init(headers: ["ETag": tag], data: body)
        }
        guard case .fresh(let snapshot, let etag) = try await api.snapshot(ifNoneMatch: nil) else { return XCTFail("头一次要整份取回") }
        XCTAssertEqual(snapshot.rev, try Fixture.decode(WorkspaceSnapshot.self, "snapshot").rev)
        XCTAssertEqual(etag, tag)
        guard case .notModified = try await api.snapshot(ifNoneMatch: etag) else { return XCTFail("没变就沿用手上那份") }
        guard case .fresh = try await api.snapshot(ifNoneMatch: "\"rev-6\"") else { return XCTFail("旧标记要换回新内容") }
        XCTAssertEqual(StubServer.requests(for: api).map { $0.value(forHTTPHeaderField: "If-None-Match") }, [nil, tag, "\"rev-6\""])
        XCTAssertTrue(StubServer.requests(for: api).allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer t" })
    }

    /// 没带标记却收到 304，手上没有可沿用的内容，要当成出错。
    func testUnaskedNotModifiedIsAnError() async {
        let api = StubServer.api { _ in .init(status: 304) }
        do {
            _ = try await api.snapshot(ifNoneMatch: nil)
            XCTFail("不该成功")
        } catch {
            XCTAssertEqual(error as? FolioAPIError, .unexpectedResponse(status: 304))
        }
    }

    func testListsCarryStyleAndState() throws {
        let replies = try Fixture.decode(Replies.self, "replies")
        let trip = replies.listCreated.list
        XCTAssertEqual(trip.name, "冰岛自驾")
        XCTAssertEqual(trip.icon, .plane)
        XCTAssertEqual(trip.tone, .cobalt)
        XCTAssertEqual(trip.kind, .project)
        XCTAssertEqual(trip.description, "路线、签证与装备")
        XCTAssertEqual(trip.authoredBy, .human)
        XCTAssertTrue(trip.pinned)
        XCTAssertFalse(trip.isStarter)
        XCTAssertFalse(trip.isAnchor)
        XCTAssertTrue(replies.listHidden.list.isArchived)

        let lists = replies.lists.lists
        XCTAssertEqual(lists.first { $0.slug == "reading" }?.icon, .bookOpen, "带连字符的图标名")
        XCTAssertEqual(lists.first { $0.slug == "deploy" }?.itemCount, 1)
        XCTAssertEqual(lists.first { $0.slug == "deploy" }?.isStarter, true)
        XCTAssertEqual(Set(lists.filter(\.isAnchor).map(\.slug)), ["inbox", "private"])
        XCTAssertEqual(lists.filter(\.isArchived).map(\.name), ["旧相机"])
    }

    func testListsFromOlderCacheStillDecode() throws {
        let raw = #"[{"id":"1","slug":"deploy","name":"发布","aiHidden":false},{"id":"2","slug":"x","name":"新","aiHidden":false,"icon":"brand-new","tone":"neon","kind":"zone"}]"#
        let lists = try JSONDecoder().decode([ListBucket].self, from: Data(raw.utf8))
        for list in lists {
            XCTAssertEqual(list.icon, .folder)
            XCTAssertEqual(list.tone, .ink)
            XCTAssertEqual(list.kind, .area)
            XCTAssertFalse(list.isArchived)
        }
    }

    func testAttachmentRecords() throws {
        let attachments = try XCTUnwrap(Fixture.decode(WorkspaceSnapshot.self, "snapshot").attachments)
        let photo = try XCTUnwrap(attachments.first { $0.kind == .image })
        XCTAssertEqual(photo.filename, "背带 “对比”.jpg")
        XCTAssertEqual(photo.mimeType, "image/jpeg")
        XCTAssertEqual(photo.sizeBytes, 7)
        XCTAssertNotNil(photo.itemId)
        XCTAssertFalse(photo.isPrivate)
        let clip = try XCTUnwrap(attachments.first { $0.kind == .audio })
        XCTAssertEqual(clip.durationMs, 4200)
        XCTAssertNotNil(clip.captureId)
        XCTAssertTrue(clip.isPrivate)
        XCTAssertTrue(clip.encrypted)
    }

    func testRemindersAndPushStatus() throws {
        let replies = try Fixture.decode(Replies.self, "replies")
        XCTAssertEqual(replies.upcoming.count, 2)
        let strap = try XCTUnwrap(replies.upcoming.items.first)
        XCTAssertEqual(strap.title, "给相机换背带")
        XCTAssertEqual(strap.recurrenceRule, "weekly:2,5")
        XCTAssertEqual(strap.remindOrigin, .human)
        XCTAssertTrue(strap.deliverySummary.iosScheduled)
        XCTAssertEqual(strap.deliverySummary.telegramState, "failed")
        XCTAssertEqual(replies.upcoming.items.last?.isPrivate, true)

        XCTAssertTrue(replies.pushStatus.telegramConfigured)
        XCTAssertTrue(replies.pushStatus.telegramChatBound)
        XCTAssertFalse(replies.pushStatus.webhookConfigured)
        XCTAssertEqual(replies.pushStatus.recentDeliveries.first?.attempts, 1)
        XCTAssertEqual(replies.pushStatus.recentDeliveries.first?.state, "failed")
    }

    func testRecurrenceAndCarryoverReplies() throws {
        let replies = try Fixture.decode(Replies.self, "replies")
        let done = replies.completed.item
        XCTAssertEqual(done.status, .done)
        XCTAssertEqual(done.recurrenceRule, "weekly:2,5")
        XCTAssertEqual(done.recurrenceSeq, 1)
        XCTAssertNotNil(done.recurrenceSeriesId)
        XCTAssertNotNil(replies.completed.nextOccurrenceItemId)
        XCTAssertNotEqual(replies.completed.nextOccurrenceItemId, done.id)
        XCTAssertNotNil(WireDate.parse(replies.snoozed.item.remindAt))
        XCTAssertEqual(replies.carryover.count, 1)
        XCTAssertTrue(replies.merged.archivedSource)
        XCTAssertEqual(replies.token.record.dailyWriteLimit, 1000)
        XCTAssertNotNil(replies.token.record.expiresAt)

        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        XCTAssertEqual(snapshot.settings.zone.identifier, "Asia/Shanghai")
        XCTAssertEqual(snapshot.resurface.morningCarryoverCount, 2)
        XCTAssertEqual(snapshot.resurface.carryoverTotal, 2)
    }

    /// 1.0 的缓存没有这次新增的字段，升级后第一次打开、还没联网时也要读得出来。
    func testSnapshotFromOlderCacheStillDecodes() throws {
        guard var old = try JSONSerialization.jsonObject(with: Fixture.data("snapshot")) as? [String: Any],
              var settings = old["settings"] as? [String: Any], var brief = old["resurface"] as? [String: Any],
              let items = old["allItems"] as? [[String: Any]] else { return XCTFail() }
        old["attachments"] = nil
        settings["timezone"] = nil
        brief["morningCarryoverCount"] = nil
        old["settings"] = settings
        old["resurface"] = brief
        let added: Set<String> = ["remindOrigin", "recurrenceRule", "recurrenceSeriesId", "recurrenceSeq"]
        old["allItems"] = items.map { item in item.filter { !added.contains($0.key) } }
        let snapshot = try JSONDecoder().decode(WorkspaceSnapshot.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertEqual(snapshot.allItems.count, 4)
        XCTAssertNil(snapshot.attachments)
        XCTAssertEqual(snapshot.settings.zone, .current)
        XCTAssertEqual(snapshot.resurface.carryoverTotal, snapshot.resurface.morningCarryover.count)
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
