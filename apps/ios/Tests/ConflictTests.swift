import XCTest
@testable import Folio

/// 手里只有一个最新版本的服务端，etag 对不上就回 412。
private actor StrictEditor: ItemEditing {
    private let latest: FolioItem
    private(set) var etags: [String] = []

    init(latest: FolioItem) { self.latest = latest }

    func item(_ id: String) async throws -> FolioItem { latest }

    func updateItem(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem {
        etags.append(etag)
        guard etag == latest.etag else { throw FolioAPIError.server(status: 412, type: "etag_mismatch", message: "") }
        return latest
    }
}

final class ConflictTests: XCTestCase {
    func testQuickActionDoesNotOverwriteSameField() async throws {
        let base = try Fixture.item()
        let latest = try Fixture.item {
            $0.horizon = .soon
            $0.etag = "\"itm:v9\""
        }
        let editor = StrictEditor(latest: latest)
        let moved = try await editor.apply(ItemPatch(horizon: .today), to: base)
        XCTAssertEqual(moved, .superseded(latest))
        var etags = await editor.etags
        XCTAssertEqual(etags, [base.etag], "同一个字段别处改过，不再发第二次")

        let finished = try await editor.apply(ItemPatch(status: .done), to: base)
        XCTAssertEqual(finished, .saved(latest))
        etags = await editor.etags
        XCTAssertEqual(etags, [base.etag, base.etag, latest.etag], "别处改的是其他字段，换新版本重试一次")
    }

    func testSettleKeepsTypingAfterSubmit() throws {
        let base = try Fixture.item()
        var sent = ItemDraft(base)
        sent.title = "发出去的标题"
        let saved = try Fixture.item {
            $0.title = "发出去的标题"
            $0.etag = "\"itm:v9\""
        }
        var draft = sent
        draft.settle(sent: sent, saved: saved)
        XCTAssertFalse(draft.isDirty)
        XCTAssertEqual(draft.base.etag, saved.etag)

        draft = sent
        draft.title = base.title
        draft.bodyMd = "路上补的"
        draft.settle(sent: sent, saved: saved)
        XCTAssertEqual(draft.patch.fields, ["title": .string(base.title), "bodyMd": .string("路上补的")], "改回原值也算新的改动")
    }

    func testPatchOnlyContainsTouchedFields() throws {
        var draft = ItemDraft(try Fixture.item())
        XCTAssertFalse(draft.isDirty)
        draft.title = "新标题"
        draft.energyLevel = nil
        XCTAssertEqual(draft.patch.fields, ["title": .string("新标题"), "energyLevel": .null])
        draft.title = "  "
        XCTAssertFalse(draft.isValid)
    }

    func testRebaseKeepsMyInputAndReportsOverlap() throws {
        let base = try Fixture.item()
        var draft = ItemDraft(base)
        draft.title = "我改的"
        draft.effortMin = 45

        var latest = base
        latest.title = "别处改的"
        latest.horizon = .soon
        latest.etag = "\"itm:v9\""
        XCTAssertEqual(draft.rebase(onto: latest), [.title])
        XCTAssertEqual(draft.title, "我改的")
        XCTAssertEqual(draft.effortMin, 45)
        XCTAssertEqual(draft.horizon, .soon)
        XCTAssertEqual(draft.base.etag, latest.etag)

        draft.acceptTheirs([.title])
        XCTAssertEqual(draft.title, "别处改的")
        XCTAssertEqual(draft.patch.fields, ["effortMin": .number(45)])
    }

    func testRebaseWithoutOverlapIsSilent() throws {
        let base = try Fixture.item()
        var draft = ItemDraft(base)
        draft.bodyMd = "补充"
        var latest = base
        latest.status = .active
        XCTAssertTrue(draft.rebase(onto: latest).isEmpty)
        XCTAssertEqual(draft.patch.fields, ["bodyMd": .string("补充")])
    }

    func testPrivateMovesListTogether() throws {
        var draft = ItemDraft(try Fixture.item())
        draft.setPrivate(true)
        XCTAssertEqual(draft.listSlug, "private")
        XCTAssertEqual(draft.patch[.visibility], .string("private"))
        draft.setPrivate(false)
        XCTAssertEqual(draft.listSlug, "inbox")
    }

    func testIfMatchHeaderAndConflictStatus() throws {
        let item = try Fixture.item()
        let api = FolioAPI(server: try PairingLink.origin("https://folio.example.com"), token: "t")
        let request = try api.request("PATCH", "/items/" + item.id, body: ItemPatch(status: .done).body, headers: ["If-Match": item.etag])
        XCTAssertEqual(request.httpMethod, "PATCH")
        XCTAssertEqual(request.value(forHTTPHeaderField: "If-Match"), item.etag)
        XCTAssertEqual(try JSONDecoder().decode(JSONValue.self, from: XCTUnwrap(request.httpBody)), .object(["status": .string("done")]))
        let body = Data(#"{"ok":false,"error":{"type":"etag_mismatch","message":"stale"}}"#.utf8)
        XCTAssertThrowsError(try FolioAPI.decode(AuthStatus.self, status: 412, data: body)) {
            XCTAssertEqual(($0 as? FolioAPIError)?.isConflict, true)
        }
    }

    func testSnapshotCacheRoundTrip() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let file = SnapshotFile<CachedWorkspace>(
            file: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + "/snapshot.json"), options: .atomic)
        defer { try? FileManager.default.removeItem(at: file.file.deletingLastPathComponent()) }
        XCTAssertNil(file.load())
        try file.save(CachedWorkspace(server: try PairingLink.origin("https://folio.example.com"), snapshot: snapshot,
                                      extraItems: [], savedAt: Date()))
        XCTAssertEqual(file.load()?.snapshot, snapshot)
        file.clear()
        XCTAssertNil(file.load())
    }

    func testGlanceNeverContainsPrivateTitles() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        XCTAssertTrue(snapshot.allItems.contains { $0.isPrivate && $0.title == "约体检" })
        var glance = Glance(snapshot)
        XCTAssertFalse(glance.entries.contains { $0.title == "约体检" })
        let open = glance.openCount
        let first = try XCTUnwrap(glance.entries.first)
        glance.mark(first.id, done: true)
        glance.mark(first.id, done: true)
        XCTAssertEqual(glance.openCount, open - 1)
    }
}
