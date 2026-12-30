import XCTest
@testable import Folio

final class PrivacyTests: XCTestCase {
    func testDraftRemembersEffectivePrivacy() throws {
        XCTAssertTrue(CaptureDraft(text: "体检 @私密", isMarkedPrivate: false).isPrivate, "正文里写了也算")
        XCTAssertTrue(CaptureDraft(text: "体检", isMarkedPrivate: true).isPrivate)
        XCTAssertFalse(CaptureDraft(text: "体检", isMarkedPrivate: false).isPrivate)

        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let home = CaptureDraft.file(workspace: "https://a.example", in: folder)
        let other = CaptureDraft.file(workspace: "https://b.example", in: folder)
        let draft = CaptureDraft(text: "体检 @私密", isMarkedPrivate: false)
        try home.save(draft)
        XCTAssertEqual(home.load(), draft)
        XCTAssertNil(other.load(), "草稿不跟到别的工作区")
    }

    func testTagsLeaveOutPrivateItems() throws {
        let open = try Fixture.item()
        let secret = try Fixture.item {
            $0.visibility = .restricted
            $0.tags = ["病历"]
            $0.aiTags = ["复诊"]
        }
        let hidden = try Fixture.item {
            $0.listSlug = "quiet"
            $0.tags = ["家事"]
            $0.aiTags = []
        }
        let lists = try JSONDecoder().decode([ListBucket].self, from: Data(#"[{"id":"1","slug":"quiet","name":"安静","aiHidden":true}]"#.utf8))
        let items = [open, secret, hidden]
        XCTAssertEqual(Set(Privacy.tags(in: items, includesPrivate: false, lists: lists)), Set(open.allTags))
        XCTAssertEqual(Set(Privacy.tags(in: items, includesPrivate: true)), Set(open.allTags + ["病历", "复诊", "家事"]))
    }

    func testProposalIsHiddenWhenAnyTargetIsPrivateOrUnknown() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let proposal = try XCTUnwrap(snapshot.pendingProposals.first)
        let target = try Fixture.item()
        XCTAssertEqual(proposal.operations.map(\.itemId), [target.id])
        XCTAssertFalse(Privacy.hidesProposal(proposal, items: snapshot.mergedItems()))
        XCTAssertTrue(Privacy.hidesProposal(proposal, items: []), "查不到就当私密")
        XCTAssertTrue(Privacy.hidesProposal(proposal, items: [try Fixture.item { $0.visibility = .restricted }]))
    }
}
