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

    // MARK: 附件

    /// 样例里这条私密记录带着一段录音。
    func testSnapshotOnDiskNeverNamesPrivateAttachments() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let secret = try XCTUnwrap(snapshot.attachments?.first(where: \.isPrivate))
        let open = try XCTUnwrap(snapshot.attachments?.first { !$0.isPrivate })
        let safe = snapshot.concealingAttachments()
        let kept = try XCTUnwrap(safe.attachments?.first { $0.id == secret.id })
        XCTAssertEqual(kept.filename, "私密附件")
        XCTAssertNil(kept.transcript)
        XCTAssertEqual(kept.sizeBytes, secret.sizeBytes)
        XCTAssertEqual(safe.attachments?.first { $0.id == open.id }?.filename, open.filename)
        let written = String(decoding: try JSONEncoder().encode(safe), as: UTF8.self)
        XCTAssertFalse(written.contains(secret.filename))
    }

    func testPublicAttachmentOnAPrivateItemIsAlsoConcealed() throws {
        var snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let open = try XCTUnwrap(snapshot.attachments?.first { !$0.isPrivate && $0.itemId != nil })
        for index in snapshot.allItems.indices where snapshot.allItems[index].id == open.itemId {
            snapshot.allItems[index].visibility = .restricted
        }
        XCTAssertEqual(snapshot.concealingAttachments().attachments?.first { $0.id == open.id }?.filename, "私密附件")
    }

    func testDraftAttachmentsStayUntilCleared() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let home = DraftAttachments(workspace: "https://a.example", in: folder), other = DraftAttachments(workspace: "https://b.example", in: folder)
        let photo = AttachmentDraft(filename: "化验单.jpg", mimeType: "image/jpeg", data: Data("图".utf8))
        let voice = AttachmentDraft(filename: "录音.m4a", mimeType: "audio/mp4", data: Data("声".utf8), durationMs: 4200)
        XCTAssertTrue(home.isEmpty)
        try home.save([photo, voice])
        XCTAssertEqual(try home.load(), [photo, voice])
        XCTAssertFalse(home.isEmpty)
        XCTAssertTrue(other.isEmpty, "草稿不跟到别的工作区")
        try home.save([voice])
        XCTAssertEqual(try home.load(), [voice])
        home.clear()
        XCTAssertEqual(try home.load(), [])
    }

    func testDamagedDraftAttachmentsAreReported() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = DraftAttachments(workspace: "https://a.example", in: folder)
        try store.save([AttachmentDraft(filename: "化验单.jpg", mimeType: "image/jpeg", data: Data("图".utf8))])
        let files = try XCTUnwrap(FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }
        try FileManager.default.removeItem(at: try XCTUnwrap(files.first { $0.pathExtension == "bin" }))
        XCTAssertThrowsError(try store.load(), "少了内容不能当成没有附件")
    }

    // MARK: 详情页刚打开私密

    func testAutosaveAfterTurningPrivateCarriesThePrivacy() throws {
        var draft = ItemDraft(try Fixture.item())
        draft.bodyMd = "先写的备注"
        XCTAssertEqual(Set(draft.keeping(only: [.bodyMd]).patch.fields.keys), ["bodyMd"])
        draft.setPrivate(true)
        XCTAssertTrue(draft.isTurningPrivate)
        XCTAssertTrue(draft.isPrivate, "还没存下也按私密加附件")
        let patch = draft.keeping(only: [.bodyMd]).patch
        XCTAssertEqual(patch[.visibility], .string("private"))
        XCTAssertEqual(patch[.listSlug], .string("private"))
        XCTAssertEqual(patch[.bodyMd], .string("先写的备注"))
        XCTAssertEqual(Set(draft.keeping(only: [.visibility, .listSlug]).patch.fields.keys), ["visibility", "listSlug"], "单独先存私密时不带正文")
    }

    func testTurningPublicWaitsForTheServer() throws {
        var draft = ItemDraft(try Fixture.item {
            $0.visibility = .restricted
            $0.listSlug = "private"
        })
        draft.setPrivate(false)
        draft.bodyMd = "还没公开"
        XCTAssertTrue(draft.isPrivate, "没存下之前新附件仍按私密传")
        XCTAssertFalse(draft.isTurningPrivate)
        XCTAssertEqual(Set(draft.keeping(only: [.bodyMd]).patch.fields.keys), ["bodyMd"], "自动保存不会顺手把它公开")
    }

    // MARK: 分享面板的工作区

    func testShareStaysWithTheWorkspaceItOpenedIn() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let mirror = CredentialMirror(file: folder.appending(path: "device.json"))
        func pair(_ server: String, token: String = "t1") throws {
            try mirror.save(DeviceCredential(server: try XCTUnwrap(URL(string: server)), token: token, displayName: nil, pairedAt: Date(timeIntervalSince1970: 0)))
        }
        func check(_ opened: String?) throws -> DeviceCredential? { try HeadlessActions.credential(expecting: opened, in: mirror) }

        XCTAssertNil(try check(nil), "一直没配对，照样先存在手机里")
        try pair("https://a.example")
        XCTAssertThrowsError(try check(nil), "中途才配对")
        XCTAssertEqual(try check("https://a.example")?.token, "t1")
        try pair("https://a.example", token: "t2")
        XCTAssertEqual(try check("https://a.example")?.token, "t2", "同一工作区换了令牌不受影响")
        try pair("https://b.example")
        XCTAssertThrowsError(try check("https://a.example")) { XCTAssertTrue($0 is HeadlessActions.WorkspaceChanged) }
        try mirror.clear()
        XCTAssertThrowsError(try check("https://a.example"), "中途解除了配对")
    }
}
