import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import Folio

private let home = "https://folio.example.com"
private let elsewhere = "https://other.example"

/// 同时扮演原文和附件两个接口，记下收到了什么。
private actor AttachmentServer: AttachmentSending, CaptureSending {
    private let capture: RawCapture
    private var failure: FolioAPIError?
    private var losesReply = false
    private var isSlow = false
    private var stored: [AttachmentRecord] = []
    private(set) var uploads: [String] = []
    private(set) var captureIds: [String?] = []

    init(capture: RawCapture) { self.capture = capture }

    func fail(_ error: FolioAPIError?) { failure = error }
    func loseNextReply() { losesReply = true }
    func slowDown() { isSlow = true }

    func deliver(_ queued: QueuedCapture) async throws -> RawCapture { capture }
    func triage(_ queued: QueuedCapture, captureId: String, item: JSONValue) async throws -> TriageResult {
        TriageResult(runId: "run_1", capture: capture, createdItems: [])
    }

    func upload(_ attachment: QueuedAttachment, data: Data, captureId: String?) async throws -> AttachmentRecord {
        if isSlow { try await Task.sleep(for: .milliseconds(200)) }
        if let failure { throw failure }
        uploads.append(attachment.filename)
        captureIds.append(captureId)
        let record = AttachmentRecord(id: "att_\(uploads.count)", captureId: captureId, itemId: attachment.itemId, filename: attachment.filename,
                                      mimeType: attachment.mimeType, kind: attachment.kind, sizeBytes: data.count, sha256: attachment.sha256,
                                      storageKey: "", visibility: attachment.visibility, encrypted: attachment.isPrivate,
                                      durationMs: attachment.durationMs, transcript: nil, actorId: "act_1", createdAt: attachment.createdAt)
        stored.append(record)
        if losesReply {
            losesReply = false
            throw FolioAPIError.offline
        }
        return record
    }

    func attachments(itemId: String?, captureId: String?) async throws -> [AttachmentRecord] {
        if let failure { throw failure }
        return stored.filter { $0.itemId == itemId && $0.captureId == captureId }
    }
}

final class AttachmentTests: XCTestCase {
    private var folder: URL!
    private var outbox: AttachmentOutbox!
    private var captures: CaptureOutbox!
    private var server: AttachmentServer!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        outbox = AttachmentOutbox(directory: folder.appending(path: "Attachments", directoryHint: .isDirectory))
        captures = CaptureOutbox(directory: folder.appending(path: "Outbox", directoryHint: .isDirectory))
        server = AttachmentServer(capture: try Fixture.capture())
    }

    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func photo(_ name: String = "截图.jpg", _ content: String = "图") -> AttachmentDraft {
        AttachmentDraft(filename: name, mimeType: "image/jpeg", data: Data(content.utf8))
    }

    private func reopened() -> AttachmentOutbox {
        AttachmentOutbox(directory: folder.appending(path: "Attachments", directoryHint: .isDirectory))
    }

    // MARK: 落盘

    func testSharedImageSurvivesReload() throws {
        let saved = try outbox.enqueue(photo(), owner: .capture(key: "ios-1"), isPrivate: false, workspace: nil)
        let loaded = try XCTUnwrap(reopened().pending(for: home).first, "没配对时存的，配对后也看得到")
        XCTAssertEqual(loaded, saved)
        XCTAssertEqual(loaded.captureKey, "ios-1")
        XCTAssertEqual(loaded.kind, .image)
        XCTAssertEqual(reopened().data(of: saved.id), Data("图".utf8))
    }

    func testSameContentOnSameOwnerIsStoredOnce() throws {
        let first = try outbox.enqueue(photo(), owner: .capture(key: "ios-1"), isPrivate: false, workspace: home)
        let again = try outbox.enqueue(photo("改了名.jpg"), owner: .capture(key: "ios-1"), isPrivate: false, workspace: home)
        XCTAssertEqual(first.id, again.id)
        try outbox.enqueue(photo(), owner: .capture(key: "ios-2"), isPrivate: false, workspace: home)
        try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        XCTAssertEqual(outbox.pending(for: home).count, 3)
    }

    func testRefusesEmptyAndOversized() {
        XCTAssertThrowsError(try outbox.enqueue(photo("空.jpg", ""), owner: .item("itm_1"), isPrivate: false, workspace: home))
        let huge = AttachmentDraft(filename: "大.zip", mimeType: "application/zip", data: Data(count: AttachmentDraft.maxBytes + 1))
        XCTAssertFalse(huge.isWithinLimit)
        XCTAssertThrowsError(try outbox.enqueue(huge, owner: .item("itm_1"), isPrivate: false, workspace: home))
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
    }

    func testDiscardRemovesContentToo() throws {
        let saved = try outbox.enqueue(photo(), owner: .capture(key: "ios-1"), isPrivate: true, workspace: home)
        outbox.discard(captureKey: "ios-1")
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        XCTAssertNil(outbox.data(of: saved.id))
    }

    // MARK: 上传

    func testWaitsForItsCaptureThenUsesTheRealId() async throws {
        let capture = QueuedCapture(rawText: "两张截图", kind: .image, sourceChannel: "ios_share", idempotencyKey: "ios-1", hasAttachments: true)
        try outbox.enqueue(photo("一.jpg", "1"), owner: .capture(key: "ios-1"), isPrivate: false, workspace: home)
        try outbox.enqueue(photo("二.jpg", "2"), owner: .capture(key: "ios-1"), isPrivate: false, workspace: home)
        try captures.enqueue(capture, workspace: home)

        let early = await outbox.flush(using: server, workspace: home, captures: captures)
        XCTAssertTrue(early.delivered.isEmpty)
        XCTAssertEqual(outbox.pending(for: home).count, 2, "原文没送达前先不传")

        _ = await captures.flush(using: server, workspace: home)
        let expected = try Fixture.capture().id
        XCTAssertEqual(captures.binding(for: "ios-1")?.captureId, expected)
        let report = await outbox.flush(using: server, workspace: home, captures: captures)
        let uploads = await server.uploads, ids = await server.captureIds
        XCTAssertEqual(report.delivered.count, 2)
        XCTAssertEqual(Set(uploads), ["一.jpg", "二.jpg"])
        XCTAssertEqual(ids, [expected, expected])
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        XCTAssertNil(captures.binding(for: "ios-1"), "传完就不用再记编号")
    }

    func testStaysWithItsWorkspace() async throws {
        try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: elsewhere)
        _ = await outbox.flush(using: server, workspace: home, captures: captures)
        let uploads = await server.uploads
        XCTAssertEqual(uploads, [])
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        XCTAssertEqual(outbox.pending(for: elsewhere).count, 1)
        XCTAssertEqual(outbox.foreign(to: home), [elsewhere: 1])
        XCTAssertEqual(outbox.listing(for: home).foreign, [elsewhere: 1])
        XCTAssertTrue(outbox.listing(for: home).pending.isEmpty)
        XCTAssertEqual(outbox.listing(for: elsewhere).pending, outbox.pending(for: elsewhere))
    }

    func testTransientFailuresKeepTheFile() async throws {
        let saved = try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        let errors: [FolioAPIError] = [.offline, .server(status: 401, type: "token_expired", message: ""),
                                       .server(status: 429, type: "rate_limit_exceeded", message: ""),
                                       .server(status: 503, type: "internal_error", message: "")]
        for error in errors {
            await server.fail(error)
            let report = await outbox.flush(using: server, workspace: home, captures: captures)
            XCTAssertEqual(report.stoppedBy, error)
            XCTAssertEqual(outbox.pending(for: home).map(\.id), [saved.id])
            XCTAssertNotNil(outbox.data(of: saved.id))
        }
    }

    func testRefusedFileIsKeptAndRetryable() async throws {
        let saved = try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        await server.fail(.server(status: 400, type: "validation_error", message: ""))
        let report = await outbox.flush(using: server, workspace: home, captures: captures)
        XCTAssertNotNil(report.rejected[saved.id])
        XCTAssertEqual(outbox.rejected(for: home).map(\.id), [saved.id])
        XCTAssertEqual(outbox.listing(for: home).rejected.map(\.id), [saved.id])
        XCTAssertNotNil(outbox.data(of: saved.id))

        await server.fail(nil)
        try outbox.retryRejected(saved.id)
        _ = await outbox.flush(using: server, workspace: home, captures: captures)
        let uploads = await server.uploads
        XCTAssertEqual(uploads, ["截图.jpg"])
        XCTAssertTrue(outbox.rejected(for: home).isEmpty)
    }

    func testLostReplyDoesNotUploadTwice() async throws {
        let saved = try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        await server.loseNextReply()
        let first = await outbox.flush(using: server, workspace: home, captures: captures)
        XCTAssertEqual(first.stoppedBy, .offline)
        XCTAssertEqual(outbox.pending(for: home).first?.wasAttempted, true)
        let second = await outbox.flush(using: server, workspace: home, captures: captures)
        let uploads = await server.uploads
        XCTAssertEqual(second.delivered[saved.id]?.id, "att_1")
        XCTAssertEqual(uploads.count, 1, "服务端已经收下，查到就不再发")
    }

    func testAppAndExtensionUploadOnce() async throws {
        try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        await server.slowDown()
        let mine = reopened(), other = reopened(), server = self.server!, captures = self.captures!
        async let first = mine.flush(using: server, workspace: home, captures: captures)
        async let second = other.flush(using: server, workspace: home, captures: captures)
        let reports = await [first, second]
        let uploads = await server.uploads
        XCTAssertEqual(uploads.count, 1)
        XCTAssertEqual(reports.filter { !$0.delivered.isEmpty }.count, 1)
    }

    func testLeaseHeldElsewhereSkipsThisRound() async throws {
        let saved = try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        let leases = LeaseFolder(folder: folder.appending(path: "Attachments/Leases", directoryHint: .isDirectory), lifetime: AttachmentOutbox.leaseLifetime)
        XCTAssertTrue(leases.claim(saved.id, owner: "share"))
        _ = await outbox.flush(using: server, workspace: home, captures: captures)
        var uploads = await server.uploads
        XCTAssertEqual(uploads, [])
        leases.release(saved.id, owner: "share")
        _ = await outbox.flush(using: server, workspace: home, captures: captures)
        uploads = await server.uploads
        XCTAssertEqual(uploads.count, 1)
    }

    func testLeaseOutlastsTheLongestUpload() {
        XCTAssertGreaterThanOrEqual(AttachmentOutbox.leaseLifetime, 420)
    }

    // MARK: 私密

    func testQueuedAttachmentsFollowTheItemIntoPrivacy() async throws {
        let mine = try outbox.enqueue(photo("体检单.jpg"), owner: .item("itm_1"), isPrivate: false, workspace: home)
        let other = try outbox.enqueue(photo("风景.jpg"), owner: .item("itm_2"), isPrivate: false, workspace: home)
        outbox.makePrivate(itemId: "itm_1")
        let waiting = Dictionary(uniqueKeysWithValues: reopened().pending(for: home).map { ($0.id, $0) })
        XCTAssertEqual(waiting[mine.id]?.isPrivate, true)
        XCTAssertEqual(waiting[other.id]?.isPrivate, false)
        XCTAssertEqual(waiting[mine.id]?.concealed.filename, "私密附件")
        XCTAssertEqual(waiting[other.id]?.concealed.filename, "风景.jpg")
        XCTAssertNotNil(outbox.data(of: mine.id))
        let form = MultipartForm(try XCTUnwrap(waiting[mine.id]), data: Data("图".utf8), captureId: nil)
        XCTAssertTrue(String(decoding: form.body, as: UTF8.self).contains("name=\"visibility\"\r\n\r\nprivate\r\n"))
    }

    func testPrivateCopyIsNotReplacedByAPublicOne() throws {
        try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: false, workspace: home)
        let secret = try outbox.enqueue(photo(), owner: .item("itm_1"), isPrivate: true, workspace: home)
        XCTAssertTrue(secret.isPrivate)
        XCTAssertEqual(outbox.pending(for: home).filter(\.isPrivate).map(\.id), [secret.id])
    }

    /// 目录准备不好时，私密附件不落盘，也不留下半份。
    func testPrivateAttachmentIsRefusedWhenTheFolderIsNotReady() throws {
        let blocked = folder.appending(path: "Blocked", directoryHint: .notDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("占着位置".utf8).write(to: blocked)
        let broken = AttachmentOutbox(directory: blocked)
        XCTAssertThrowsError(try broken.enqueue(photo(), owner: .item("itm_1"), isPrivate: true, workspace: home))
        XCTAssertTrue(broken.pending(for: home).isEmpty)
    }

    func testOrphanGetsACaptureWithTheSameKeyAndPrivacy() throws {
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        try outbox.enqueue(photo(), owner: .capture(key: "ios-lost"), isPrivate: true, workspace: home, now: start)
        outbox.adoptOrphans(into: captures, now: start.addingTimeInterval(30))
        XCTAssertTrue(captures.pending(for: home).isEmpty, "刚存下的可能还在写，先不动")
        outbox.adoptOrphans(into: captures, now: start.addingTimeInterval(120))
        outbox.adoptOrphans(into: captures, now: start.addingTimeInterval(180))
        let adopted = captures.pending(for: home)
        XCTAssertEqual(adopted.map(\.idempotencyKey), ["ios-lost"])
        XCTAssertEqual(adopted.first?.visibility, .restricted)
        XCTAssertEqual(adopted.first?.hasAttachments, true)
        XCTAssertFalse(adopted.first?.rawText.contains("截图") == true, "私密孤立附件补建记录时不能把文件名写进正文")
    }

    func testItemAttachmentRefusesNilWorkspace() {
        XCTAssertThrowsError(try outbox.enqueue(photo("体检单.jpg"), owner: .item("itm_1"), isPrivate: true, workspace: nil))
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
        let legacy = QueuedAttachment(id: "att_legacy", filename: "旧文件.jpg", mimeType: "image/jpeg", kind: .image,
                                      sizeBytes: 3, sha256: "abc", visibility: .restricted, durationMs: nil, transcript: nil,
                                      createdAt: "2026-01-01T00:00:00.000Z", captureKey: nil, itemId: "itm_1", workspace: nil)
        XCTAssertFalse(legacy.belongs(to: home), "旧版残留的无工作区条目附件也绝不能匹配任意工作区")
        XCTAssertFalse(legacy.belongs(to: nil))
    }

    // MARK: 内容

    func testMultipartBody() throws {
        let saved = try outbox.enqueue(AttachmentDraft(filename: "录音 \"一\".m4a", mimeType: "audio/mp4", data: Data("声音".utf8), durationMs: 4200),
                                       owner: .capture(key: "ios-1"), isPrivate: true, workspace: home)
        let form = MultipartForm(saved, data: Data("声音".utf8), captureId: "cap_1", boundary: "B")
        XCTAssertEqual(form.contentType, "multipart/form-data; boundary=B")
        XCTAssertEqual(String(decoding: form.body, as: UTF8.self), [
            "--B", "Content-Disposition: form-data; name=\"filename\"", "", "录音 _一_.m4a",
            "--B", "Content-Disposition: form-data; name=\"captureId\"", "", "cap_1",
            "--B", "Content-Disposition: form-data; name=\"visibility\"", "", "private",
            "--B", "Content-Disposition: form-data; name=\"durationMs\"", "", "4200",
            "--B", "Content-Disposition: form-data; name=\"file\"; filename=\"upload\"", "Content-Type: audio/mp4", "", "声音",
            "--B--", ""
        ].joined(separator: "\r\n"))
    }

    func testFilenameCannotEscapeOrInject() {
        XCTAssertEqual(AttachmentDraft(filename: "../../a\r\nb.png", mimeType: "image/png", data: Data([1])).filename, ".._.._a_b.png")
        XCTAssertEqual(AttachmentDraft(filename: "", mimeType: "text/plain", data: Data([1])).filename, "attachment")
        XCTAssertEqual(AttachmentDraft.cleaned("合同<终稿>\"v2\"?*.pdf"), "合同_终稿_v2_.pdf")
        let medium = String(repeating: "a", count: 130) + ".pdf"
        XCTAssertEqual(AttachmentDraft.cleaned(medium), medium, "134 码元在服务端 180 上限以内，完整保留")
        let long = AttachmentDraft.cleaned(String(repeating: "长", count: 200) + ".pdf")
        XCTAssertEqual(long, String(repeating: "长", count: 180), "与服务端 180 UTF-16 码元上限对齐")
    }

    func testImageIsShrunkStraightFromTheFile() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(path: "原图.png", directoryHint: .notDirectory)
        try png(width: 2400, height: 1200).write(to: file)
        let draft = try XCTUnwrap(AttachmentDraft.image(file: file, name: "原图.png"))
        XCTAssertEqual(try size(of: draft.data), CGSize(width: 1600, height: 800))
        XCTAssertEqual(draft.filename, "原图.jpg")
        XCTAssertNil(AttachmentDraft.image(file: folder.appending(path: "没有.png"), name: "没有.png"))
    }

    func testImagesShrinkToLongestSide() throws {
        let small = try XCTUnwrap(ImageShrinker.jpeg(from: png(width: 2400, height: 1200)))
        XCTAssertEqual(try size(of: small), CGSize(width: 1600, height: 800))
        XCTAssertNil(ImageShrinker.jpeg(from: Data("不是图片".utf8)))
        XCTAssertNil(AttachmentDraft.image(Data("不是图片".utf8), name: "x.png"))
        let draft = try XCTUnwrap(AttachmentDraft.image(png(width: 40, height: 20), name: "截图.png"))
        XCTAssertEqual(draft.filename, "截图.jpg")
        XCTAssertEqual(draft.mimeType, "image/jpeg")
    }

    private func png(width: Int, height: Int) throws -> Data {
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let output = NSMutableData()
        let target = try XCTUnwrap(CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(target, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(target))
        return output as Data
    }

    private func size(of data: Data) throws -> CGSize {
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        return CGSize(width: image.width, height: image.height)
    }

    // MARK: 下载缓存

    private func record(_ id: String) -> AttachmentRecord {
        AttachmentRecord(id: id, captureId: nil, itemId: "itm_1", filename: id + ".txt", mimeType: "text/plain", kind: .file, sizeBytes: 6,
                         sha256: "", storageKey: "", visibility: .standard, encrypted: false, durationMs: nil, transcript: nil,
                         actorId: "act_1", createdAt: "2026-12-30T07:00:00Z")
    }

    private func exists(_ file: URL) -> Bool { FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) }

    @MainActor
    func testLockingClearsPrivateCopiesAndKeepsPublicOnes() async throws {
        let api = StubServer.api { _ in .init(data: Data("内容".utf8)) }
        let root = folder.appending(path: "Vault", directoryHint: .isDirectory)
        let vault = AttachmentVault(folder: root)
        let open = try await vault.file(for: record("att_open"), isPrivate: false, using: api)
        let secret = try await vault.file(for: record("att_secret"), isPrivate: true, using: api)
        XCTAssertTrue(exists(open) && exists(secret))

        let before = vault.privateGeneration
        vault.purgePrivate()
        await vault.settle()
        XCTAssertGreaterThan(vault.privateGeneration, before)
        XCTAssertTrue(exists(open), "公开的切后台不删")
        XCTAssertFalse(exists(secret))

        let again = try await vault.file(for: record("att_open"), isPrivate: false, using: api)
        XCTAssertEqual(again, open)
        XCTAssertEqual(StubServer.requests(for: api).count, 2, "公开的回来直接用，不重新下")
        _ = try await vault.file(for: record("att_secret"), isPrivate: true, using: api)
        XCTAssertEqual(StubServer.requests(for: api).count, 3, "私密的要重新取")

        // 上次没来得及清就被系统结束，下次启动补清私密的。
        let restarted = AttachmentVault(folder: root)
        await restarted.settle()
        XCTAssertTrue(exists(open))
        XCTAssertFalse(exists(secret))
    }

    @MainActor
    func testPublicCopyGoesOnceItTurnsPrivateOrTheWorkspaceChanges() async throws {
        let api = StubServer.api { _ in .init(data: Data("内容".utf8)) }
        let vault = AttachmentVault(folder: folder.appending(path: "Vault", directoryHint: .isDirectory))
        let first = try await vault.file(for: record("att_1"), isPrivate: false, using: api)
        let second = try await vault.file(for: record("att_2"), isPrivate: false, using: api)
        vault.keepPublic(["att_2"])
        await vault.settle()
        XCTAssertFalse(exists(first), "不在公开名单里的当场清掉")
        XCTAssertTrue(exists(second))

        vault.purgeAll()
        await vault.settle()
        XCTAssertFalse(exists(second))
    }

    @MainActor
    func testDownloadFinishingAfterLockIsDiscarded() async throws {
        let arrived = expectation(description: "请求已发出"), finished = expectation(description: "脚本返回")
        let gate = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var wasReleasedByTest = false
        let api = StubServer.api { _ in
            arrived.fulfill()
            let result = gate.wait(timeout: .now() + 30)
            lock.withLock { wasReleasedByTest = (result == .success) }
            finished.fulfill()
            return .init(data: Data("内容".utf8))
        }
        defer { gate.signal() }
        let root = folder.appending(path: "Vault", directoryHint: .isDirectory)
        let vault = AttachmentVault(folder: root), secret = record("att_secret")
        let download = Task { try await vault.file(for: secret, isPrivate: true, using: api) }
        await fulfillment(of: [arrived], timeout: 5)
        vault.purgePrivate()
        gate.signal()
        do {
            _ = try await download.value
            XCTFail("上锁之后不该再交出文件")
        } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        await fulfillment(of: [finished], timeout: 5)
        await vault.settle()
        XCTAssertTrue(lock.withLock { wasReleasedByTest }, "测试应明确控制释放顺序")
        XCTAssertFalse(exists(root.appending(path: "Private/att_secret", directoryHint: .isDirectory)))
    }

    @MainActor
    func testPublicDownloadInFlightCannotWriteAfterKeepPublicExcludesIt() async throws {
        let arrived = expectation(description: "公开请求已发出"), finished = expectation(description: "公开脚本返回")
        let gate = DispatchSemaphore(value: 0)
        let api = StubServer.api { _ in
            arrived.fulfill()
            _ = gate.wait(timeout: .now() + 30)
            finished.fulfill()
            return .init(data: Data("即将转私密".utf8))
        }
        defer { gate.signal() }
        let root = folder.appending(path: "Vault", directoryHint: .isDirectory)
        let vault = AttachmentVault(folder: root), item = record("att_race")
        vault.keepPublic(["att_race"])
        let download = Task { try await vault.file(for: item, isPrivate: false, using: api) }
        await fulfillment(of: [arrived], timeout: 5)
        vault.keepPublic([])
        gate.signal()
        do {
            _ = try await download.value
            XCTFail("移出公开名单后的在途下载绝不能成功落盘")
        } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        await fulfillment(of: [finished], timeout: 5)
        await vault.settle()
        XCTAssertFalse(exists(root.appending(path: "Public/att_race", directoryHint: .isDirectory)))
    }

    @MainActor
    func testExcludedAttachmentNeverEntersPublicCacheEvenIfRequestedAsPublic() async throws {
        let api = StubServer.api { _ in .init(data: Data("敏感图".utf8)) }
        let root = folder.appending(path: "Vault", directoryHint: .isDirectory)
        let vault = AttachmentVault(folder: root), target = record("att_turning_private")
        vault.keepPublic([])
        await vault.settle()

        // 即便调用方尚以为它是公开，不在公开名单里时也绝不落盘到 Public 目录。
        let stored = try await vault.file(for: target, isPrivate: false, using: api)
        XCTAssertFalse(stored.path(percentEncoded: false).contains("/Public/"))
        XCTAssertFalse(exists(root.appending(path: "Public/att_turning_private", directoryHint: .isDirectory)))
        vault.purgePrivate()
        await vault.settle()
        XCTAssertFalse(exists(stored), "上锁后必须被清掉")
    }

    func testForcedConcealmentMasksStandardQueuedAttachment() throws {
        let outbox = AttachmentOutbox(directory: folder.appending(path: "Queue", directoryHint: .isDirectory))
        let draft = AttachmentDraft(filename: "体检报告.pdf", mimeType: "application/pdf", data: Data("pdf".utf8))
        let queued = try outbox.enqueue(draft, owner: .item("itm_1"), isPrivate: false, workspace: "w")
        XCTAssertEqual(queued.concealed.filename, "体检报告.pdf")
        XCTAssertEqual(queued.concealed(force: true).filename, AttachmentRecord.concealedName)
        XCTAssertFalse(queued.concealed(force: true).isPrivate, "保留原可见性标记以便后台继续升级磁盘保护")
    }
}
