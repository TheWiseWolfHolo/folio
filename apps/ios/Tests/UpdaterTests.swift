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
            "schemaVersion": 1, "platform": "ios", "bundleId": "dev.holo.folio", "versionName": version, "build": build,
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
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release), "别的私钥签的不认，内置公钥本身要能解析") {
            XCTAssertEqual($0 as? UpdateFailure, .signature)
        }
        XCTAssertThrowsError(try AppUpdater.verifyManifest(release, publicKey: "AAAA")) {
            XCTAssertEqual($0 as? UpdateFailure, .publicKey)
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
}
