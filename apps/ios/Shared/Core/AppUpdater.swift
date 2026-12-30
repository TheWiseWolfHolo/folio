import CryptoKit
import Foundation

/// 服务端发布的更新清单，字段与 `latest.json` 一一对应。
struct FolioReleaseManifest: Codable, Equatable, Sendable {
    let schemaVersion: Int
    let platform: String
    let bundleId: String
    let versionName: String
    let build: Int
    let commit: String
    let publishedAt: String
    let notes: String
    let packagePath: String
    let sha256: String
    let sizeBytes: Int
    let signatureEd25519: String
    let signatureMldsa65: String

    var label: String { "v\(versionName) (\(build))" }
}

/// 装在手机上的这一版。
struct InstalledRelease: Equatable, Sendable {
    let versionName: String
    let build: Int
    /// 打包脚本写进去的提交号，本机调试构建没有。
    let commit: String?

    /// 读不到构建号时为空，这时没法比较新旧，不能给出更新。
    static let current: InstalledRelease? = {
        let info = Bundle.main.infoDictionary
        guard let version = info?["CFBundleShortVersionString"] as? String,
              let build = (info?["CFBundleVersion"] as? String).flatMap({ Int($0) }), build > 0 else { return nil }
        return InstalledRelease(versionName: version, build: build, commit: info?["FolioGitCommit"] as? String)
    }()

    var label: String { "v\(versionName) (\(build))" }
}

enum UpdateCheck: Equatable, Sendable {
    case updateAvailable(FolioReleaseManifest)
    case upToDate
    case notPublished
}

enum UpdateFailure: Error, Equatable {
    case installedBuild, manifestSize, manifest, packagePath, publicKey, signature
    case interrupted, packageSize, packageHash, storage

    var message: String {
        switch self {
        case .installedBuild: "读不出这台手机上的构建号，没法比较版本"
        case .manifestSize: "更新清单大得不正常，没有采用"
        case .manifest: "更新清单内容不对，没有采用"
        case .packagePath: "安装包地址和版本号对不上，没有采用"
        case .publicKey: "App 内置的更新公钥读不出来"
        case .signature: "更新清单签名不对，没有采用"
        case .interrupted: "下载断了，重新下载一次"
        case .packageSize: "安装包大小和清单不符，已删掉"
        case .packageHash: "安装包校验没通过，已删掉"
        case .storage: "安装包写不进手机，看看空间够不够"
        }
    }

    static func message(for error: Error) -> String {
        (error as? UpdateFailure)?.message ?? FolioAPIError.message(for: error)
    }
}

/// 从已配对的服务器取更新清单和安装包。清单先验签，安装包边下边算摘要，对不上就删掉。
enum AppUpdater {
    static let bundleId = "dev.holo.folio"
    static let maxManifestBytes = 128 * 1024
    static let maxPackageBytes = 128 * 1024 * 1024
    static let pinnedPublicKey = "REPLACE_WITH_ED25519_SPKI_PUBKEY"
    static let downloads = FileManager.default.temporaryDirectory.appending(path: "FolioUpdates", directoryHint: .isDirectory)

    /// 安装包比普通请求大得多，总时长单独放宽。
    private static let session = FolioAPI.makeSession(requestTimeout: 30, resourceTimeout: 30 * 60)

    // MARK: 清单

    static func canonicalPayload(_ manifest: FolioReleaseManifest) -> String {
        "folio-update-v1\n\(manifest.platform)\n\(manifest.versionName)\n\(manifest.build)\n\(manifest.sha256.lowercased())\n\(manifest.sizeBytes)\n\(manifest.commit.lowercased())"
    }

    static func packageName(versionName: String, build: Int) -> String { "folio-ios-v\(versionName)-b\(build).ipa" }

    static func verifyManifest(_ manifest: FolioReleaseManifest, publicKey: String = pinnedPublicKey) throws {
        guard manifest.schemaVersion == 1, manifest.platform == "ios", manifest.bundleId == bundleId,
              versionParts(manifest.versionName) != nil, manifest.build > 0,
              isLowercaseHex(manifest.commit, count: 40), isLowercaseHex(manifest.sha256, count: 64),
              (1...maxPackageBytes).contains(manifest.sizeBytes) else { throw UpdateFailure.manifest }
        guard manifest.packagePath == "/api/v1/updates/ios/packages/"
            + packageName(versionName: manifest.versionName, build: manifest.build) else { throw UpdateFailure.packagePath }

        guard let spki = Data(base64Encoded: publicKey), spki.count == 44,
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: spki.suffix(32)) else { throw UpdateFailure.publicKey }
        // ML-DSA-65 只核对长度。包里没有对应公钥，真正把关的是 Ed25519。
        guard let classic = Data(base64Encoded: manifest.signatureEd25519), classic.count == 64,
              let postQuantum = Data(base64Encoded: manifest.signatureMldsa65), postQuantum.count == 3309,
              key.isValidSignature(classic, for: Data(canonicalPayload(manifest).utf8)) else { throw UpdateFailure.signature }
    }

    /// 先比构建号，一样时再比版本号。只往新的走，不降级。
    static func isNewer(_ manifest: FolioReleaseManifest, than installed: InstalledRelease) -> Bool {
        if manifest.build != installed.build { return manifest.build > installed.build }
        guard var remote = versionParts(manifest.versionName), var local = versionParts(installed.versionName) else { return false }
        let count = max(remote.count, local.count)
        remote += Array(repeating: 0, count: count - remote.count)
        local += Array(repeating: 0, count: count - local.count)
        return local.lexicographicallyPrecedes(remote)
    }

    private static func versionParts(_ text: String) -> [Int]? {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        let isValid = parts.count <= 6 && parts.allSatisfy { part in
            (1...9).contains(part.utf8.count) && part.utf8.allSatisfy { (48...57).contains($0) }
        }
        return isValid ? parts.compactMap { Int($0) } : nil
    }

    private static func isLowercaseHex(_ text: String, count: Int) -> Bool {
        text.utf8.count == count && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func checkForUpdate(using api: FolioAPI, installed: InstalledRelease? = InstalledRelease.current) async throws -> UpdateCheck {
        guard let installed else { throw UpdateFailure.installedBuild }
        let request = try api.request("GET", "/updates/ios/latest.json", headers: ["Cache-Control": "no-cache"])
        let (bytes, status) = try await open(request)
        defer { bytes.task.cancel() }
        // 还没发布过任何版本，不算出错。
        if status == 404 { return .notPublished }
        let manifest = try FolioAPI.decode(FolioReleaseManifest.self, status: status, data: try await readManifest(bytes))
        try verifyManifest(manifest)
        return isNewer(manifest, than: installed) ? .updateAvailable(manifest) : .upToDate
    }

    // MARK: 安装包

    /// 下到 `download.part`，大小和摘要都对上才改成正式文件名。中途出错或取消时不留半个文件。
    static func downloadVerifiedIpa(_ manifest: FolioReleaseManifest, using api: FolioAPI,
                                    onProgress: @escaping @MainActor @Sendable (Double) -> Void) async throws -> URL {
        try verifyManifest(manifest)
        removeDownloads()
        let part = downloads.appending(path: "download.part", directoryHint: .notDirectory)
        defer { try? FileManager.default.removeItem(at: part) }

        // 地址由已配对的服务器和版本号拼出，令牌不会发到别处。
        let name = packageName(versionName: manifest.versionName, build: manifest.build)
        let request = try api.request("GET", "/updates/ios/packages/" + name,
                                      headers: ["Accept": "application/octet-stream", "Accept-Encoding": "identity"])
        let (bytes, status) = try await open(request)
        defer { bytes.task.cancel() }
        guard status == 200 else { throw await refusal(bytes, status: status) }

        do {
            try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
            try Data().write(to: part)
            var writer = PackageWriter(file: try FileHandle(forWritingTo: part), limit: manifest.sizeBytes)
            defer { try? writer.file.close() }
            var buffer = Data(capacity: PackageWriter.chunk)
            var reported = ContinuousClock.now
            for try await byte in bytes {
                buffer.append(byte)
                guard buffer.count == PackageWriter.chunk else { continue }
                try Task.checkCancellation()
                try writer.append(buffer)
                buffer.removeAll(keepingCapacity: true)
                if reported.duration(to: .now) >= .milliseconds(80) {
                    reported = .now
                    await onProgress(Double(writer.size) / Double(manifest.sizeBytes))
                }
            }
            try writer.append(buffer)
            try Task.checkCancellation()
            guard writer.size == manifest.sizeBytes else { throw UpdateFailure.packageSize }
            guard hex(writer.digest.finalize()) == manifest.sha256.lowercased() else { throw UpdateFailure.packageHash }
            try writer.file.close()
            let file = packageFile(manifest)
            try FileManager.default.moveItem(at: part, to: file)
            await onProgress(1)
            return file
        } catch let error as UpdateFailure {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw UpdateFailure.interrupted
        } catch {
            throw UpdateFailure.storage
        }
    }

    static func verifyPackage(at file: URL, expectedSize: Int, expectedSha256: String) throws {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var size = 0
        var digest = SHA256()
        while let chunk = try handle.read(upToCount: 256 * 1024), !chunk.isEmpty {
            size += chunk.count
            guard size <= expectedSize else { throw UpdateFailure.packageSize }
            digest.update(data: chunk)
        }
        guard size == expectedSize else { throw UpdateFailure.packageSize }
        guard hex(digest.finalize()) == expectedSha256.lowercased() else { throw UpdateFailure.packageHash }
    }

    /// 上次下好的安装包还在，并且重新校验通过，就接着用。其余的一律清掉。
    static func storedPackage(for manifest: FolioReleaseManifest?) async -> URL? {
        if let manifest {
            let file = packageFile(manifest)
            if (try? verifyPackage(at: file, expectedSize: manifest.sizeBytes, expectedSha256: manifest.sha256)) != nil { return file }
        }
        removeDownloads()
        return nil
    }

    static func removeDownloads() { try? FileManager.default.removeItem(at: downloads) }

    private static func packageFile(_ manifest: FolioReleaseManifest) -> URL {
        downloads.appending(path: "Folio-v\(manifest.versionName)-b\(manifest.build).ipa", directoryHint: .notDirectory)
    }

    private static func hex(_ digest: SHA256.Digest) -> String { digest.map { String(format: "%02x", $0) }.joined() }

    private struct PackageWriter {
        static let chunk = 64 * 1024

        let file: FileHandle
        let limit: Int
        var size = 0
        var digest = SHA256()

        init(file: FileHandle, limit: Int) {
            self.file = file
            self.limit = limit
        }

        /// 超过清单写明的大小就停，不把多出来的写进磁盘。
        mutating func append(_ data: Data) throws {
            guard size + data.count <= limit else { throw UpdateFailure.packageSize }
            try file.write(contentsOf: data)
            digest.update(data: data)
            size += data.count
        }
    }

    // MARK: 网络

    /// 跳转一律不跟，3xx 会原样回来，由调用方当失败处理。
    private static func open(_ request: URLRequest) async throws -> (URLSession.AsyncBytes, Int) {
        let bytes: URLSession.AsyncBytes, response: URLResponse
        do { (bytes, response) = try await session.bytes(for: request, delegate: RedirectRefuser()) }
        catch is CancellationError { throw CancellationError() }
        catch let error as URLError where error.code == .cancelled { throw CancellationError() }
        catch { throw FolioAPIError.offline }
        return (bytes, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    private static func readManifest(_ bytes: URLSession.AsyncBytes) async throws -> Data {
        var data = Data()
        do {
            for try await byte in bytes {
                guard data.count < maxManifestBytes else { throw UpdateFailure.manifestSize }
                data.append(byte)
            }
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw FolioAPIError.offline
        }
        return data
    }

    /// 沿用普通接口的错误说明，例如令牌失效、安装包已移走。
    private static func refusal(_ bytes: URLSession.AsyncBytes, status: Int) async -> Error {
        do {
            _ = try FolioAPI.decode(FolioReleaseManifest.self, status: status, data: try await readManifest(bytes))
            return FolioAPIError.unexpectedResponse(status: status)
        } catch { return error }
    }
}
