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
    /// 清单和上次那份一样，沿用上次的结论。
    case notModified
}

struct UpdateReply: Equatable, Sendable {
    let check: UpdateCheck
    let etag: String?
}

struct DownloadProgress: Equatable, Sendable {
    var receivedBytes: Int64
    let totalBytes: Int64
    var bytesPerSecond = 0.0
    /// 已经下完，正在算摘要。
    var isVerifying = false

    var fraction: Double { totalBytes > 0 ? min(1, max(0, Double(receivedBytes) / Double(totalBytes))) : 0 }
}

/// 平滑后的下载速度。每次回调大小不一，直接相除会乱跳。
struct SpeedMeter {
    private var last: (time: TimeInterval, bytes: Int64)?
    private(set) var bytesPerSecond = 0.0

    mutating func record(_ bytes: Int64, at time: TimeInterval) {
        guard let last else {
            self.last = (time, bytes)
            return
        }
        let elapsed = time - last.time
        guard elapsed >= 0.25 else { return }
        let instant = Double(max(0, bytes - last.bytes)) / elapsed
        bytesPerSecond = bytesPerSecond == 0 ? instant : bytesPerSecond * 0.7 + instant * 0.3
        self.last = (time, bytes)
    }
}

/// 断掉的下载能从哪里接着下。系统给的续传数据里带着请求头，也就带着令牌，所以只放内存。
final class ResumePoint: @unchecked Sendable {
    /// 同一台服务器、同一枚令牌、同一个安装包才能续。
    struct Key: Equatable {
        let server: URL
        let token: String
        let sha256: String
    }

    private let lock = NSLock()
    private var key: Key?
    private var data: Data?
    /// 每次开始或清掉时加一，旧下载晚到的数据不再收。
    private var ticket = 0
    /// 每次清空时加一；旧任务在同一把锁内核对开始前取得的代次，失效后绝不写回令牌。
    private var epoch = 0

    var currentEpoch: Int { lock.withLock { epoch } }

    /// 取走能用的续传数据，同时登记这次下载。若期间已清过且传入了代次，则拒绝登记并抛出取消。
    func begin(_ key: Key, expectedEpoch: Int? = nil) throws -> (ticket: Int, data: Data?) {
        try lock.withLock {
            if let expectedEpoch, epoch != expectedEpoch { throw CancellationError() }
            let usable = self.key == key ? data : nil
            self.key = key
            data = nil
            ticket += 1
            return (ticket, usable)
        }
    }

    func keep(_ data: Data?, ticket: Int) {
        guard let data else { return }
        lock.withLock { if ticket == self.ticket { self.data = data } }
    }

    func isCurrent(_ ticket: Int) -> Bool { lock.withLock { self.ticket == ticket } }

    func saved(ticket: Int) throws -> Data? {
        try lock.withLock {
            guard self.ticket == ticket else { throw CancellationError() }
            return data
        }
    }

    func discard(ticket: Int) throws {
        try lock.withLock {
            guard self.ticket == ticket else { throw CancellationError() }
            data = nil
        }
    }

    func clear() {
        lock.withLock {
            key = nil
            data = nil
            ticket += 1
            epoch += 1
        }
    }
}

/// 每次尝试仍由系统下载任务负责续传。只在本次下载内保留最高进度。
@MainActor
final class PackageProgress {
    private var received: Int64 = 0
    private var verifying = false

    func accept(_ value: DownloadProgress) -> Bool {
        guard !verifying, value.receivedBytes >= received else { return false }
        received = value.receivedBytes
        verifying = value.isVerifying
        return true
    }
}

enum PackageRetry {
    private static let transient: Set<URLError.Code> = [
        .timedOut, .networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed
    ]

    static func run(point: ResumePoint, ticket: Int, saved: Data?,
                    wait: (Int) async throws -> Void = { try await Task.sleep(for: .seconds($0)) },
                    transfer: (Data?) async throws -> Void) async throws {
        var data = saved
        var retries = 0
        var restarted = false
        while true {
            try Task.checkCancellation()
            _ = try point.saved(ticket: ticket)
            do {
                try await transfer(data)
                try Task.checkCancellation()
                try point.discard(ticket: ticket)
                return
            } catch let error as URLError where transient.contains(error.code) {
                try Task.checkCancellation()
                data = try point.saved(ticket: ticket) ?? data
                guard retries < 3 else { throw UpdateFailure.interrupted }
                try await wait(1 << retries)
                retries += 1
            } catch let error where data != nil && !restarted && PackageTransfer.isRefusal(error) {
                // 服务器拒绝旧断点时，仅允许一次完整下载。
                try point.discard(ticket: ticket)
                data = nil
                restarted = true
            }
        }
    }

    static func canRetry(_ code: URLError.Code) -> Bool { transient.contains(code) }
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
        case .publicKey: "当前构建未配置有效的更新签名公钥"
        case .signature: "更新清单签名不对，没有采用"
        case .interrupted: "下载断了，再试一次"
        case .packageSize: "安装包大小和清单不符，已删掉"
        case .packageHash: "安装包校验没通过，已删掉"
        case .storage: "安装包写不进手机，看看空间够不够"
        }
    }

    static func message(for error: Error) -> String {
        (error as? UpdateFailure)?.message ?? FolioAPIError.message(for: error)
    }
}

/// 从已配对的服务器取更新清单和安装包。清单先验签，安装包下完再算摘要，对不上就删掉。
enum AppUpdater {
    static var bundleId: String {
        if let configured = (Bundle.main.object(forInfoDictionaryKey: "FolioUpdateBundleId") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines), !configured.isEmpty {
            return configured
        }
        return Bundle.main.bundleIdentifier ?? "dev.holo.folio"
    }
    static let maxManifestBytes = 128 * 1024
    static let maxPackageBytes = 128 * 1024 * 1024
    static var pinnedPublicKey: String {
        (Bundle.main.object(forInfoDictionaryKey: "FolioUpdatePublicKey") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
    /// 放缓存目录，临时目录随时会被系统清掉。不进备份。
    static let downloads = URL.cachesDirectory.appending(path: "FolioUpdates", directoryHint: .isDirectory)
    static let resumePoint = ResumePoint()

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

    static func checkForUpdate(using api: FolioAPI, installed: InstalledRelease? = InstalledRelease.current,
                               ifNoneMatch etag: String? = nil) async throws -> UpdateReply {
        guard let installed else { throw UpdateFailure.installedBuild }
        var headers = ["Cache-Control": "no-cache"]
        headers["If-None-Match"] = etag
        let reply: HTTPReply
        do {
            reply = try await api.exchange(try api.request("GET", "/updates/ios/latest.json", headers: headers),
                                           maxBytes: maxManifestBytes)
        } catch FolioAPIError.responseTooLarge {
            throw UpdateFailure.manifestSize
        }
        return try interpret(reply, asked: etag, installed: installed)
    }

    static func interpret(_ reply: HTTPReply, asked etag: String?, installed: InstalledRelease,
                          publicKey: String = pinnedPublicKey) throws -> UpdateReply {
        if reply.status == 304, etag != nil { return UpdateReply(check: .notModified, etag: etag) }
        // 还没发布过任何版本，不算出错。
        if reply.status == 404 { return UpdateReply(check: .notPublished, etag: nil) }
        guard reply.data.count <= maxManifestBytes else { throw UpdateFailure.manifestSize }
        let manifest = try FolioAPI.decode(FolioReleaseManifest.self, status: reply.status, data: reply.data)
        try verifyManifest(manifest, publicKey: publicKey)
        return UpdateReply(check: isNewer(manifest, than: installed) ? .updateAvailable(manifest) : .upToDate, etag: reply.etag)
    }

    // MARK: 安装包

    /// 下到 `download.part`，大小和摘要都对上才改成正式文件名。中断或取消后，同一个安装包再下会接着上次的进度。
    static func downloadVerifiedIpa(_ manifest: FolioReleaseManifest, using api: FolioAPI, expectedEpoch: Int? = nil,
                                    onProgress: @escaping @MainActor @Sendable (DownloadProgress) -> Void) async throws -> URL {
        try Task.checkCancellation()
        if let expectedEpoch, expectedEpoch != resumePoint.currentEpoch { throw CancellationError() }
        try verifyManifest(manifest)
        await removeDownloads()
        try Task.checkCancellation()
        do { try FolioGroup.prepare(downloads) } catch { throw UpdateFailure.storage }
        let part = downloads.appending(path: "download.part", directoryHint: .notDirectory)
        defer { try? FileManager.default.removeItem(at: part) }

        // 地址由已配对的服务器和版本号拼出，令牌不会发到别处。
        let name = packageName(versionName: manifest.versionName, build: manifest.build)
        let request = try api.request("GET", "/updates/ios/packages/" + name,
                                      headers: ["Accept": "application/octet-stream", "Accept-Encoding": "identity"])
        try Task.checkCancellation()
        let (ticket, saved) = try resumePoint.begin(ResumePoint.Key(server: api.server, token: api.token, sha256: manifest.sha256),
                                                    expectedEpoch: expectedEpoch)
        let meter = await PackageProgress()
        let report: @MainActor @Sendable (DownloadProgress) -> Void = { progress in
            guard resumePoint.isCurrent(ticket), meter.accept(progress) else { return }
            onProgress(progress)
        }
        try await PackageRetry.run(point: resumePoint, ticket: ticket, saved: saved) { data in
            try await PackageTransfer(size: Int64(manifest.sizeBytes), part: part, resuming: data, onProgress: report,
                                      onInterrupted: { AppUpdater.resumePoint.keep($0, ticket: ticket) }).run(request)
        }
        try Task.checkCancellation()
        await report(DownloadProgress(receivedBytes: Int64(manifest.sizeBytes), totalBytes: Int64(manifest.sizeBytes),
                                      isVerifying: true))
        let file = packageFile(manifest)
        try await Task.detached(priority: .userInitiated) {
            do {
                try AppUpdater.verifyPackage(at: part, expectedSize: manifest.sizeBytes, expectedSha256: manifest.sha256)
                try FileManager.default.moveItem(at: part, to: file)
            } catch let error as UpdateFailure {
                throw error
            } catch {
                throw UpdateFailure.storage
            }
        }.value
        do {
            try Task.checkCancellation()
            _ = try resumePoint.saved(ticket: ticket)
            return file
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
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
        await removeDownloads()
        return nil
    }

    static func removeDownloads() async {
        try? FileManager.default.removeItem(at: downloads)
        // 1.1.0 以前放在临时目录。
        try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appending(path: "FolioUpdates"))
    }

    /// 206 续传时不同系统版本可能把预期总字节报成整包大小或剩余 Content-Length，两者都放行；下完仍会逐字节核对精确大小与 SHA-256。
    static func isExpectedDownloadSizeValid(_ expected: Int64, total: Int64, resumedOffset: Int64, status: Int) -> Bool {
        if expected < 0 || expected == total { return true }
        return status == 206 && resumedOffset > 0 && resumedOffset < total && expected == total - resumedOffset
    }

    private static func packageFile(_ manifest: FolioReleaseManifest) -> URL {
        downloads.appending(path: "Folio-v\(manifest.versionName)-b\(manifest.build).ipa", directoryHint: .notDirectory)
    }

    private static func hex(_ digest: SHA256.Digest) -> String { digest.map { String(format: "%02x", $0) }.joined() }
}

/// 一次安装包下载。由系统整块写盘，这里只看进度、核对大小、把下好的文件挪走。
private final class PackageTransfer: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    /// 安装包比普通请求大得多，总时长单独放宽。
    private static let limit = RequestLimit(idle: 30, total: 30 * 60)
    private static let maxErrorBytes: Int64 = 128 * 1024
    private let size: Int64
    private let part: URL
    private let saved: Data?
    private let onProgress: @MainActor @Sendable (DownloadProgress) -> Void
    private let onInterrupted: @Sendable (Data?) -> Void

    private let lock = NSLock()
    private var continuation: CheckedContinuation<Void, Error>?
    private var settled: Result<Void, Error>?

    /// 下面几项只在会话自己的串行队列上读写。
    private var meter = SpeedMeter()
    private var reportedAt: TimeInterval = 0
    private var resumedOffset: Int64 = 0
    private var hasReceived = false
    private var outcome: Result<Void, Error>?

    init(size: Int64, part: URL, resuming saved: Data?, onProgress: @escaping @MainActor @Sendable (DownloadProgress) -> Void,
         onInterrupted: @escaping @Sendable (Data?) -> Void) {
        self.size = size
        self.part = part
        self.saved = saved
        self.onProgress = onProgress
        self.onInterrupted = onInterrupted
    }

    /// 服务器明确拒绝，或内容对不上。断网和取消不算。
    static func isRefusal(_ error: Error) -> Bool {
        if let error = error as? FolioAPIError { return error.status != nil }
        return error as? UpdateFailure == .packageSize
    }

    func run(_ request: URLRequest) async throws {
        let session = FolioAPI.makeSession(delegate: self, limit: Self.limit)
        defer { session.finishTasksAndInvalidate() }
        let task: URLSessionDownloadTask
        if let saved { task = session.downloadTask(withResumeData: saved) } else { task = session.downloadTask(with: request) }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                let early = lock.withLock { () -> Result<Void, Error>? in
                    if settled == nil { self.continuation = continuation }
                    return settled
                }
                if let early { continuation.resume(with: early) } else { task.resume() }
            }
        } onCancel: {
            task.cancel(byProducingResumeData: { [onInterrupted] data in onInterrupted(data) })
        }
    }

    private func settle(_ result: Result<Void, Error>) {
        let waiting = lock.withLock { () -> CheckedContinuation<Void, Error>? in
            guard settled == nil else { return nil }
            settled = result
            defer { continuation = nil }
            return continuation
        }
        waiting?.resume(with: result)
    }

    private func isAccepted(_ task: URLSessionTask) -> Bool {
        (200..<300).contains((task.response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    private func report(_ received: Int64) {
        let now = ProcessInfo.processInfo.systemUptime
        meter.record(received, at: now)
        guard now - reportedAt >= 0.1 || received == size else { return }
        reportedAt = now
        let progress = DownloadProgress(receivedBytes: received, totalBytes: size, bytesPerSecond: meter.bytesPerSecond)
        DispatchQueue.main.async { [onProgress] in MainActor.assumeIsolated { onProgress(progress) } }
    }

    // MARK: 会话回调

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didResumeAtOffset fileOffset: Int64,
                    expectedTotalBytes: Int64) {
        guard outcome == nil, isAccepted(downloadTask) else { return }
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard fileOffset >= 0, fileOffset <= size,
              AppUpdater.isExpectedDownloadSizeValid(expectedTotalBytes, total: size, resumedOffset: fileOffset, status: status) else {
            outcome = .failure(UpdateFailure.packageSize)
            return downloadTask.cancel()
        }
        resumedOffset = fileOffset
        report(fileOffset)
    }

    /// 超过清单写明的大小就停，不把多出来的下完。
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard outcome == nil else { return }
        guard isAccepted(downloadTask) else {
            if totalBytesWritten > Self.maxErrorBytes {
                let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
                outcome = .failure(FolioAPIError.unexpectedResponse(status: status))
                downloadTask.cancel()
            }
            return
        }
        let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
        guard totalBytesWritten <= size,
              AppUpdater.isExpectedDownloadSizeValid(totalBytesExpectedToWrite, total: size, resumedOffset: resumedOffset, status: status) else {
            outcome = .failure(UpdateFailure.packageSize)
            return downloadTask.cancel()
        }
        hasReceived = true
        report(totalBytesWritten)
    }

    /// 系统的临时文件在这个方法返回后就没了，要当场挪走。
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard outcome == nil else { return }
        guard isAccepted(downloadTask) else {
            outcome = .failure(Self.refusal(downloadTask, body: location))
            return
        }
        do {
            try? FileManager.default.removeItem(at: part)
            try FileManager.default.moveItem(at: location, to: part)
            outcome = .success(())
        } catch {
            outcome = .failure(UpdateFailure.storage)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let outcome { return settle(outcome) }
        guard let error else { return settle(.failure(UpdateFailure.interrupted)) }
        let code = (error as? URLError)?.code
        let fresh = (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        if code == .cancelled {
            onInterrupted(fresh ?? saved)
            return settle(.failure(CancellationError()))
        }
        if let code, PackageRetry.canRetry(code) {
            onInterrupted(fresh ?? saved)
            if fresh != nil || saved != nil || hasReceived { return settle(.failure(URLError(code))) }
        } else if fresh != nil || saved != nil {
            // 漫游受限、移动网络禁用或证书错误等不自动重试的失败，也保留断点数据供手动重试续传。
            onInterrupted(fresh ?? saved)
        }
        settle(.failure(hasReceived ? UpdateFailure.interrupted : FolioAPIError.offline))
    }

    /// 跳转一律不跟，3xx 会原样回来，当失败处理。
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }

    /// 沿用普通接口的错误说明，例如令牌失效、安装包已移走。
    private static func refusal(_ task: URLSessionTask, body: URL) -> Error {
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        let size = (try? body.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        guard size <= maxErrorBytes, let data = try? Data(contentsOf: body) else {
            return FolioAPIError.unexpectedResponse(status: status)
        }
        do {
            _ = try FolioAPI.decode(FolioReleaseManifest.self, status: status, data: data)
            return FolioAPIError.unexpectedResponse(status: status)
        } catch { return error }
    }
}
