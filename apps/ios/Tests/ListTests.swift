import XCTest
@testable import Folio

final class ListTests: XCTestCase {
    private func lists() throws -> [ListBucket] { try Fixture.decode(WorkspaceSnapshot.self, "snapshot").lists }

    func testIconsMatchTheServer() {
        XCTAssertEqual(ListIcon.allCases.count, 28)
        XCTAssertEqual(Set(ListIcon.allCases.map(\.symbol)).count, 28, "两枚图标不能长得一样")
        XCTAssertFalse(ListIcon.choices.contains(.inbox))
        XCTAssertFalse(ListIcon.choices.contains(.lock))
    }

    func testDraftSendsOnlyChanges() throws {
        let deploy = try XCTUnwrap(lists().first { $0.slug == "deploy" })
        var draft = ListDraft(deploy)
        XCTAssertTrue(draft.changes(from: deploy).isEmpty)
        draft.icon = .terminal
        draft.pinned = true
        XCTAssertEqual(draft.changes(from: deploy), ["icon": .string("terminal"), "pinned": .bool(true)])
        draft.name = "   "
        XCTAssertFalse(draft.isValid)
        draft.name = "运维"
        draft.description = String(repeating: "长", count: 241)
        XCTAssertFalse(draft.isValid)
    }

    func testAnchorsKeepTheirKind() throws {
        let inbox = try XCTUnwrap(lists().first { $0.slug == "inbox" })
        var draft = ListDraft(inbox)
        draft.kind = .project
        XCTAssertTrue(draft.changes(from: inbox).isEmpty)
    }

    func testTodayGroupsHidePrivateOrigin() throws {
        let work = try Fixture.item()
        let secret = try Fixture.item {
            $0.visibility = .restricted
            $0.listSlug = "health"
        }
        let groups = TodayPlan.groups([secret, work], in: try lists())
        XCTAssertEqual(groups.map(\.slug), ["deploy", "private"], "按服务端的分组顺序")
        XCTAssertEqual(groups.last?.items, [secret])
        let unknown = try Fixture.item { $0.listSlug = "gone" }
        XCTAssertEqual(TodayPlan.groups([unknown, work], in: try lists()).map(\.slug), ["deploy", "gone"], "分组查不到也不能丢条目")
    }

    func testQuickMeansShortOrLowEnergy() throws {
        XCTAssertFalse(TodayPlan.isQuick(try Fixture.item()))
        XCTAssertTrue(TodayPlan.isQuick(try Fixture.item { $0.effortMin = 15 }))
        XCTAssertFalse(TodayPlan.isQuick(try Fixture.item { $0.effortMin = 16 }))
        XCTAssertTrue(TodayPlan.isQuick(try Fixture.item {
            $0.effortMin = 40
            $0.energyLevel = .low
        }))
    }

    func testTokenEditSendsOnlyChanges() throws {
        struct Reply: Decodable { let tokens: [CapabilityTokenRecord] }
        let tokens = try Fixture.decode(Reply.self, "tokens").tokens
        let agent = try XCTUnwrap(tokens.first { $0.kind == .agt })
        let device = try XCTUnwrap(tokens.first { $0.kind == .pat })
        var draft = TokenDraft(agent)
        XCTAssertTrue(draft.changes(from: agent).isEmpty)
        draft.dailyLimit = 500
        draft.expiry = .days(30)
        XCTAssertEqual(draft.changes(from: agent), ["dailyWriteLimit": .number(500), "ttlDays": .number(30)])
        draft.expiry = .never
        XCTAssertEqual(draft.changes(from: agent)["ttlDays"], .null)

        let steward = try XCTUnwrap(TokenPreset.all.first)
        XCTAssertTrue(steward.scopes.contains(.listsManage))
        XCTAssertTrue(TokenDraft(agent).matches(steward), "全权管家就是服务端给 Agent 的全部权限")

        var fixed = TokenDraft(device)
        fixed.adopt(TokenPreset.all[2])
        XCTAssertNil(fixed.changes(from: device)["scopes"])
        XCTAssertNil(fixed.changes(from: device)["writeMode"])
    }
}
