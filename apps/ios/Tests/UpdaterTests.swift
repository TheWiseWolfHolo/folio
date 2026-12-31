import CryptoKit
import XCTest
@testable import Folio

final class UpdaterTests: XCTestCase {
    private let key = Curve25519.Signing.PrivateKey()
    /// 12 字节 SPKI 头加 32 字节裸公钥。
    private var publicKey: String {
        (Data(base64Encoded: "MCowBQYDK2VwAyEA")! + key.publicKey.rawRepresentation).base64EncodedString()
    }

    /// 先签好一份正确的清单，再按需改字段，签名不重算。
    private func manifest(version: String = "1.0.0", build: Int = 2, sha256: String = String(repeating: "ab", count: 32),
                          size: Int = 3_858_000, tamper: (inout [String: Any]) -> Void = { _ in }) throws -> FolioReleaseManifest {
        let commit = String(repeating: "0f", count: 20)
        let payload = "folio-update-v1\nios\n\(version)\n\(build)\n\(sha256)\n\(size)\n\(commit)"
        var fields: [String: Any] = [
            "schemaVersion": 1, "platform": "ios", "bundleId": AppUpdater.bundleId, "versionName": version, "build": build,
            "commit": commit, "publishedAt": "2026-12-30T07:00:00Z", "notes": "更新说明",
            "packagePath": "/api/v1/updates/ios/packages/folio-ios-v\(version)-b\(build).ipa",
            "sha256": sha256, "sizeBytes": size,
            "signatureEd25519": try key.signature(for: Data(payload.utf8)).base64EncodedString(),
            "signatureMldsa65": Data(repeating: 7, count: 3309).base64EncodedString()
        ]
        tamper(&fields)
        return try JSONDecoder().decode(FolioReleaseManifest.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func assertRejected(_ expected: UpdateFailure, line: UInt = #line, _ tamper: (inout [String: Any]) -> Void) throws {
        let bad = try manifest(tamper: tamper)
        XCTAssertThrowsError(try AppUpdater.verifyManifest(bad, publicKey: publicKey), line: line) {
            XCTAssertEqual($0 as? UpdateFailure, expected, line: line)
        }
    }

    func testSignedManifestPasses() throws {
        XCTAssertNoThrow(try AppUpdater.verifyManifest(manifest(), publicKey: publicKey))
        XCTAssertNoThrow(try AppUpdater.verifyManifest(manifest(version: "1.10", build: 12), publicKey: publicKey))
    }

    func testOnlyThePinnedKeyIsTrusted() throws {
        let release = try manifest()
        let otherKey = Curve25519.Signing.PrivateKey()
        let otherPublicKey = (Data(base64Encoded: "MCowBQYDK2VwAyEA")! + otherKey.publicKey.rawRepresentation).base64EncodedString()
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release, publicKey: otherPublicKey), "别的私钥签的不认") {
            XCTAssertEqual($0 as? UpdateFailure, .signature)
        }
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release, publicKey: "")) {
            XCTAssertEqual($0 as? UpdateFailure, .publicKey)
        }
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release, publicKey: "AAAA")) {
            XCTAssertEqual($0 as? UpdateFailure, .publicKey)
        }
        let expectedDefaultError: UpdateFailure = AppUpdater.pinnedPublicKey.isEmpty ? .publicKey : .signature
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release)) {
            XCTAssertEqual($0 as? UpdateFailure, expectedDefaultError)
        }
    }

    func testTamperedFieldsFailTheSignature() throws {
        try assertRejected(.signature) { $0["sha256"] = String(repeating: "cd", count: 32) }
        try assertRejected(.signature) { $0["commit"] = String(repeating: "1", count: 40) }
        try assertRejected(.signature) { $0["sizeBytes"] = 3_858_001 }
        try assertRejected(.signature) {
            $0["build"] = 3
            $0["packagePath"] = "/api/v1/updates/ios/packages/folio-ios-v1.0.0-b3.ipa"
        }
        try assertRejected(.signature) {
            $0["versionName"] = "9.0.0"
            $0["packagePath"] = "/api/v1/updates/ios/packages/folio-ios-v9.0.0-b2.ipa"
        }
    }

    func testWrongIdentityOrPathIsRejected() throws {
        try assertRejected(.manifest) { $0["schemaVersion"] = 2 }
        try assertRejected(.manifest) { $0["platform"] = "android" }
        try assertRejected(.manifest) { $0["bundleId"] = "dev.holo.other" }
        try assertRejected(.packagePath) { $0["build"] = 3 }
        for path in ["https://evil.example/folio-ios-v1.0.0-b2.ipa", "/api/v1/updates/ios/packages/../latest.json"] {
            try assertRejected(.packagePath) { $0["packagePath"] = path }
        }
    }

    func testMalformedValuesAreRejected() throws {
        for version in ["", "1.", "1..0", "v1.0", "1.0-beta", "１.0"] { try assertRejected(.manifest) { $0["versionName"] = version } }
        for size in [0, -1, AppUpdater.maxPackageBytes + 1] { try assertRejected(.manifest) { $0["sizeBytes"] = size } }
        try assertRejected(.manifest) { $0["build"] = 0 }
        try assertRejected(.manifest) { $0["commit"] = "64b7930" }
        try assertRejected(.manifest) { $0["sha256"] = String(repeating: "AB", count: 32) }
    }

    func testBothSignaturesMustBeComplete() throws {
        try assertRejected(.signature) { $0["signatureMldsa65"] = Data(repeating: 7, count: 3308).base64EncodedString() }
        try assertRejected(.signature) { $0["signatureMldsa65"] = "" }
        try assertRejected(.signature) { $0["signatureEd25519"] = Data(repeating: 7, count: 63).base64EncodedString() }
        try assertRejected(.signature) { $0["signatureEd25519"] = Data(repeating: 7, count: 64).base64EncodedString() }
    }

    func testOnlyMovesForward() throws {
        let installed = InstalledRelease(versionName: "1.2.0", build: 5, commit: nil)
        func isNewer(_ version: String, _ build: Int) throws -> Bool {
            AppUpdater.isNewer(try manifest(version: version, build: build), than: installed)
        }
        XCTAssertTrue(try isNewer("1.2.0", 6))
        XCTAssertTrue(try isNewer("1.1.0", 6), "构建号更大就是更新")
        XCTAssertTrue(try isNewer("1.10.0", 5), "按数字比，1.10 比 1.2 新")
        XCTAssertTrue(try isNewer("1.2.0.1", 5))
        XCTAssertFalse(try isNewer("1.2.0", 5))
        XCTAssertFalse(try isNewer("1.2", 5), "补零后相同")
        XCTAssertFalse(try isNewer("1.1.9", 5))
        XCTAssertFalse(try isNewer("9.0.0", 4), "构建号更小一律不装")
    }

    func testPackageMustMatchSizeAndHash() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".ipa")
        defer { try? FileManager.default.removeItem(at: file) }
        let data = Data((0..<600_000).map { UInt8(truncatingIfNeeded: $0) })
        try data.write(to: file)
        let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()

        XCTAssertNoThrow(try AppUpdater.verifyPackage(at: file, expectedSize: data.count, expectedSha256: hash))
        for size in [data.count - 1, data.count + 1] {
            XCTAssertThrowsError(try AppUpdater.verifyPackage(at: file, expectedSize: size, expectedSha256: hash)) {
                XCTAssertEqual($0 as? UpdateFailure, .packageSize)
            }
        }
        XCTAssertThrowsError(try AppUpdater.verifyPackage(at: file, expectedSize: data.count, expectedSha256: String(repeating: "0", count: 64))) {
            XCTAssertEqual($0 as? UpdateFailure, .packageHash)
        }
    }

    // MARK: 检查

    private func interpret(_ status: Int, _ data: Data = Data(), etag: String? = nil, asked: String? = nil) throws -> UpdateReply {
        try AppUpdater.interpret(HTTPReply(data: data, status: status, etag: etag), asked: asked,
                                 installed: InstalledRelease(versionName: "1.1.0", build: 3, commit: nil), publicKey: publicKey)
    }

    func testCheckReadsEachKindOfReply() throws {
        let newer = try manifest(version: "1.2.0", build: 4), current = try manifest(version: "1.1.0", build: 3)
        XCTAssertEqual(try interpret(200, JSONEncoder().encode(newer), etag: "\"a\""), UpdateReply(check: .updateAvailable(newer), etag: "\"a\""))
        XCTAssertEqual(try interpret(200, JSONEncoder().encode(current), etag: "\"b\""), UpdateReply(check: .upToDate, etag: "\"b\""))
        XCTAssertEqual(try interpret(404), UpdateReply(check: .notPublished, etag: nil))
        XCTAssertEqual(try interpret(304, asked: "\"a\""), UpdateReply(check: .notModified, etag: "\"a\""))
        XCTAssertThrowsError(try interpret(304), "没带标记就没有可沿用的结论")
        XCTAssertThrowsError(try interpret(302), "跳转不跟，也不算成功")
        XCTAssertThrowsError(try interpret(200, Data(count: AppUpdater.maxManifestBytes + 1))) {
            XCTAssertEqual($0 as? UpdateFailure, .manifestSize)
        }
        let forged = try manifest(version: "1.2.0", build: 4) { $0["sizeBytes"] = 1 }
        XCTAssertThrowsError(try interpret(200, JSONEncoder().encode(forged), etag: "\"c\"")) {
            XCTAssertEqual($0 as? UpdateFailure, .signature)
        }
    }

    func testCheckSendsTheETag() async throws {
        let api = StubServer.api { _ in .init(status: 304) }
        let installed = InstalledRelease(versionName: "1.1.0", build: 3, commit: nil)
        let reply = try await AppUpdater.checkForUpdate(using: api, installed: installed, ifNoneMatch: "\"a\"")
        XCTAssertEqual(reply.check, .notModified)
        XCTAssertEqual(StubServer.requests(for: api).first?.value(forHTTPHeaderField: "If-None-Match"), "\"a\"")
        XCTAssertEqual(StubServer.requests(for: api).first?.url?.path, "/api/v1/updates/ios/latest.json")
    }

    // MARK: 下载

    @MainActor
    func testProgressCaption() {
        var progress = DownloadProgress(receivedBytes: 0, totalBytes: 4_400_000)
        XCTAssertEqual(progress.fraction, 0)
        XCTAssertEqual(UpdateSection.caption(progress), "正在准备下载…")
        progress.receivedBytes = 1_800_000
        XCTAssertEqual(UpdateSection.caption(progress), "1.8 / 4.4 MB")
        progress.bytesPerSecond = 3_200_000
        XCTAssertEqual(UpdateSection.caption(progress), "1.8 / 4.4 MB · 3.2 MB/s")
        progress.receivedBytes = 2_200_000
        XCTAssertEqual(progress.fraction, 0.5, accuracy: 0.0001)
        progress.receivedBytes = 9_000_000
        XCTAssertEqual(progress.fraction, 1, "不会超过一")
        progress.isVerifying = true
        XCTAssertEqual(UpdateSection.caption(progress), "正在校验 SHA-256…")
        XCTAssertEqual(DownloadProgress(receivedBytes: 5, totalBytes: 0).fraction, 0)
    }

    func testSpeedIsSmoothed() {
        var meter = SpeedMeter()
        meter.record(500_000, at: 10)
        XCTAssertEqual(meter.bytesPerSecond, 0, "续传时先记下起点，不算进速度")
        meter.record(900_000, at: 10.1)
        XCTAssertEqual(meter.bytesPerSecond, 0, "间隔太短先不算")
        meter.record(1_500_000, at: 10.5)
        XCTAssertEqual(meter.bytesPerSecond, 2_000_000, accuracy: 1)
        meter.record(1_500_000, at: 11)
        XCTAssertEqual(meter.bytesPerSecond, 1_400_000, accuracy: 1, "停一下不会直接掉到零")
    }

    func testCheckAbortsOversizedManifestWhileStreaming() async throws {
        let installed = InstalledRelease(versionName: "1.1.0", build: 3, commit: nil)
        let declaredLarge = StubServer.api { _ in
            .init(status: 200, headers: ["Content-Length": "50000000"], data: Data("{}".utf8))
        }
        do {
            _ = try await AppUpdater.checkForUpdate(using: declaredLarge, installed: installed)
            XCTFail("声明超过上限时应立即拒绝")
        } catch { XCTAssertEqual(error as? UpdateFailure, .manifestSize) }

        let chunk = Data(repeating: 65, count: 64 * 1024)
        let chunkedLarge = StubServer.api { _ in
            .init(status: 200, chunks: Array(repeating: chunk, count: 5))
        }
        do {
            _ = try await AppUpdater.checkForUpdate(using: chunkedLarge, installed: installed)
            XCTFail("流式累计超过上限时应立即拒绝")
        } catch { XCTAssertEqual(error as? UpdateFailure, .manifestSize) }
    }

    func testResumeOnlyContinuesTheSamePackage() throws {
        let point = ResumePoint(), partial = Data("续传".utf8)
        let serverA = URL(string: "https://a.example")!, serverB = URL(string: "https://b.example")!
        let mine = ResumePoint.Key(server: serverA, token: "t", sha256: "aa")
        let first = try point.begin(mine)
        XCTAssertNil(first.data)
        point.keep(partial, ticket: first.ticket)
        let second = try point.begin(mine)
        XCTAssertEqual(second.data, partial)
        XCTAssertNil(try point.begin(mine).data, "取走就没了，不会拿旧数据续两次")

        for other in [
            ResumePoint.Key(server: serverA, token: "t", sha256: "bb"),
            ResumePoint.Key(server: serverA, token: "别的令牌", sha256: "aa"),
            ResumePoint.Key(server: serverB, token: "t", sha256: "aa")
        ] {
            let started = try point.begin(mine)
            point.keep(partial, ticket: started.ticket)
            XCTAssertNil(try point.begin(other).data, "换了版本、令牌或服务器就从头下")
        }

        let last = try point.begin(mine)
        let staleEpoch = point.currentEpoch
        point.clear()
        point.keep(partial, ticket: last.ticket)
        XCTAssertThrowsError(try point.begin(mine, expectedEpoch: staleEpoch), "解配清理后旧代次绝不能重新写入令牌") {
            XCTAssertTrue($0 is CancellationError)
        }
        XCTAssertNil(try point.begin(mine).data, "清掉之后，晚到的数据不收")
    }

    func testPartialContentExpectedSizeAcceptsFullOrRemainingBytes() {
        XCTAssertTrue(AppUpdater.isExpectedDownloadSizeValid(-1, total: 1000, resumedOffset: 0, status: 200))
        XCTAssertTrue(AppUpdater.isExpectedDownloadSizeValid(1000, total: 1000, resumedOffset: 0, status: 200))
        XCTAssertFalse(AppUpdater.isExpectedDownloadSizeValid(600, total: 1000, resumedOffset: 0, status: 200))
        XCTAssertTrue(AppUpdater.isExpectedDownloadSizeValid(1000, total: 1000, resumedOffset: 400, status: 206))
        XCTAssertTrue(AppUpdater.isExpectedDownloadSizeValid(600, total: 1000, resumedOffset: 400, status: 206))
        XCTAssertFalse(AppUpdater.isExpectedDownloadSizeValid(599, total: 1000, resumedOffset: 400, status: 206))
        XCTAssertFalse(AppUpdater.isExpectedDownloadSizeValid(600, total: 1000, resumedOffset: 0, status: 206))
    }
}
