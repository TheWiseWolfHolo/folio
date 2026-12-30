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

    // MARK: 审计回归

    func testRebaseStopsWhenRemoteDowngradesPrivateItemToPublic() throws {
        let secret = try Fixture.item {
            $0.visibility = .restricted
            $0.listSlug = "private"
            $0.etag = "\"v2\""
        }
        var draft = ItemDraft(secret)
        draft.bodyMd = "敏感病历备注"

        var publicRemote = secret
        publicRemote.visibility = .standard
        publicRemote.listSlug = "inbox"
        publicRemote.etag = "\"v3\""

        let conflicts = draft.rebase(onto: publicRemote)
        XCTAssertTrue(conflicts.contains(.visibility), "别处降为公开时不能静默把敏感备注写回公开条目")
        XCTAssertTrue(conflicts.contains(.listSlug))
        XCTAssertTrue(draft.isPrivate)
        XCTAssertEqual(draft.visibility, .restricted)
        XCTAssertEqual(draft.listSlug, "private")
        XCTAssertEqual(draft.bodyMd, "敏感病历备注")

        draft.acceptTheirs(conflicts)
        XCTAssertEqual(draft.visibility, .standard)
        XCTAssertEqual(draft.listSlug, "inbox")
    }

    func testRebaseAllowsAgreedDeclassification() throws {
        let secret = try Fixture.item {
            $0.visibility = .restricted
            $0.listSlug = "private"
        }
        var draft = ItemDraft(secret)
        draft.setPrivate(false)
        draft.bodyMd = "打算公开的笔记"

        var publicRemote = secret
        publicRemote.visibility = .standard
        publicRemote.listSlug = "inbox"
        XCTAssertTrue(draft.rebase(onto: publicRemote).isEmpty)
    }

    func testPrivateAttachmentCaptionsNeverExposeFilename() throws {
        let pdf = AttachmentDraft(filename: "肿瘤检查结果.pdf", mimeType: "application/pdf", data: Data("pdf".utf8))
        let img = AttachmentDraft(filename: "体检报告.jpg", mimeType: "image/jpeg", data: Data("img".utf8))
        let voice = AttachmentDraft(filename: "复诊录音.m4a", mimeType: "audio/mp4", data: Data("aud".utf8))

        XCTAssertFalse(AttachmentTray.caption([pdf], isPrivate: true).contains("肿瘤"))
        XCTAssertFalse(AttachmentTray.caption([img], isPrivate: true).contains("体检"))
        XCTAssertFalse(AttachmentTray.caption([voice], isPrivate: true).contains("复诊"))
        XCTAssertFalse(AttachmentTray.caption([pdf, img], isPrivate: true).contains("肿瘤"))
        XCTAssertTrue(AttachmentTray.caption([pdf], isPrivate: false).contains("肿瘤检查结果.pdf"))
    }

    func testSnapshotConcealsPrivateAttachmentNameInCaptureText() throws {
        let raw = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let secret = try XCTUnwrap(raw.attachments?.first { $0.isPrivate && $0.captureId != nil })
        let captureId = try XCTUnwrap(secret.captureId)
        let data = try JSONEncoder().encode(raw)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        func injectFilename(_ key: String) {
            guard var list = json[key] as? [[String: Any]] else { return }
            for idx in list.indices where (list[idx]["id"] as? String) == captureId {
                list[idx]["rawText"] = "附件：" + secret.filename
                list[idx]["polishedText"] = "来源：" + secret.filename
            }
            json[key] = list
        }
        injectFilename("rawCaptures")
        injectFilename("allCaptures")
        let dirty = try JSONDecoder().decode(WorkspaceSnapshot.self, from: JSONSerialization.data(withJSONObject: json))
        let safe = dirty.concealingAttachments()
        let encoded = String(decoding: try JSONEncoder().encode(safe), as: UTF8.self)
        XCTAssertFalse(encoded.contains(secret.filename), "记录正文里带有的私密附件名也绝不能写进 snapshot.json")
    }

    func testSnapshotConcealsPrivateAttachmentNameEvenWhenAttachmentsTruncated() throws {
        var snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let data = try JSONEncoder().encode(snapshot)
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        json["attachments"] = []
        if var list = json["allCaptures"] as? [[String: Any]], let idx = list.firstIndex(where: { ($0["visibility"] as? String) == "private" }) {
            list[idx]["rawText"] = "附件：体检报告.pdf"
            list[idx]["polishedText"] = "分享的图片：肿瘤检查结果.jpg"
            json["allCaptures"] = list
        }
        if var items = json["allItems"] as? [[String: Any]], let idx = items.firstIndex(where: { ($0["visibility"] as? String) == "private" }) {
            items[idx]["title"] = "附件：体检报告.pdf"
            items[idx]["sourceQuote"] = "裸文件名.jpg"
            json["allItems"] = items
        }
        snapshot = try JSONDecoder().decode(WorkspaceSnapshot.self, from: JSONSerialization.data(withJSONObject: json))
        let extra = try Fixture.item {
            $0.visibility = .restricted
            $0.title = "附件：额外病历.pdf"
            $0.sourceQuote = "附加影像.heic"
        }
        let cached = CachedWorkspace(server: try PairingLink.origin("https://folio.example.com"),
                                     snapshot: snapshot, extraItems: [extra], savedAt: Date())
        let encoded = String(decoding: try JSONEncoder().encode(cached.concealingAttachments()), as: UTF8.self)
        XCTAssertFalse(encoded.contains("体检报告.pdf"))
        XCTAssertFalse(encoded.contains("肿瘤检查结果.jpg"))
        XCTAssertFalse(encoded.contains("裸文件名.jpg"))
        XCTAssertFalse(encoded.contains("额外病历.pdf"))
        XCTAssertFalse(encoded.contains("附加影像.heic"))

        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "体检资料.7z", knownNames: []), "私密附件")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "体检资料.7z\r\n复诊时间是下午三点", knownNames: []),
                       "私密附件\r\n复诊时间是下午三点")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "肿瘤检查结果.dcm", knownNames: []), "私密附件")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "手术模型.3mf", knownNames: []), "私密附件")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "病历扫描@2x.png", knownNames: []), "私密附件")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "血糖 5.6", knownNames: []), "血糖 5.6")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "复诊时间是下午三点", knownNames: []), "复诊时间是下午三点")
        XCTAssertEqual(AttachmentRecord.redactAttachmentNames(in: "请把报告发到 doctor@example.com", knownNames: []),
                       "请把报告发到 doctor@example.com")

        // 只存在于 extraItems 的私密父条目也必须触发主快照附件脱敏。
        var extraParentSnap = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        let publicAtt = try XCTUnwrap(extraParentSnap.attachments?.first { !$0.isPrivate && $0.itemId != nil })
        let parentId = try XCTUnwrap(publicAtt.itemId)
        let movedParent = try XCTUnwrap(extraParentSnap.allItems.first { $0.id == parentId })
        extraParentSnap.allItems.removeAll { $0.id == parentId }
        extraParentSnap.todayItems.removeAll { $0.id == parentId }
        extraParentSnap.eveningItems.removeAll { $0.id == parentId }
        var secretMoved = movedParent
        secretMoved.visibility = .restricted
        let cachedMoved = CachedWorkspace(server: try PairingLink.origin("https://folio.example.com"),
                                          snapshot: extraParentSnap, extraItems: [secretMoved], savedAt: Date())
        let concealedMoved = cachedMoved.concealingAttachments()
        XCTAssertEqual(concealedMoved.snapshot.attachments?.first { $0.id == publicAtt.id }?.filename, "私密附件")
    }

    func testLockedAndUnlockedUnpersistedDraftStillConfirmsBeforeClosing() {
        XCTAssertTrue(CaptureSheet.shouldConfirmClose(hasAttachments: true, isLocked: true, hasUnpersistedDraft: true))
        XCTAssertTrue(CaptureSheet.shouldConfirmClose(hasAttachments: false, isLocked: true, hasUnpersistedDraft: true))
        XCTAssertTrue(CaptureSheet.shouldConfirmClose(hasAttachments: false, isLocked: false, hasUnpersistedDraft: true))
        XCTAssertFalse(CaptureSheet.shouldConfirmClose(hasAttachments: false, isLocked: true, hasUnpersistedDraft: false))
        XCTAssertTrue(CaptureSheet.shouldConfirmClose(hasAttachments: true, isLocked: false, hasUnpersistedDraft: false))
    }
}
