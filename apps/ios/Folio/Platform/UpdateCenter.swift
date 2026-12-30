import Foundation
import Observation

/// 应用更新的界面状态。后台检查出错不打扰，手动检查才说明原因。
@MainActor
@Observable
final class UpdateCenter {
    enum Outcome: Equatable { case upToDate, notPublished, failed(String) }
    enum Download: Equatable { case idle, running(DownloadProgress), ready(URL), failed(String) }

    private static let checkedKey = "updateCheckedAt"
    private static let manifestKey = "updateManifest"
    private static let etagKey = "updateManifestETag"
    private static let interval: TimeInterval = 6 * 60 * 60

    private(set) var available: FolioReleaseManifest?
    private(set) var isChecking = false
    private(set) var outcome: Outcome?
    private(set) var download = Download.idle

    /// 换工作区时加一，路上的检查结果作废。
    @ObservationIgnored private var generation = 0
    /// 每次开始、取消或清理下载时加一，旧任务不能再改界面。
    @ObservationIgnored private var run = 0
    /// 下载和清理都动同一个目录，按顺序一件件做。
    @ObservationIgnored private var work: Task<Void, Never>?

    init() {
        available = Self.remembered()
        restorePackage()
    }

    var isDownloading: Bool {
        if case .running = download { return true }
        return false
    }

    // MARK: 检查

    /// 回到前台时调用，六小时内最多问一次服务器。
    func checkQuietly(_ api: FolioAPI) async {
        // 缓存目录可能被系统清过，安装包不在了就回到可下载。
        if case .ready(let file) = download, !FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) { download = .idle }
        if let last = UserDefaults.standard.object(forKey: Self.checkedKey) as? Date,
           (0..<Self.interval).contains(Date().timeIntervalSince(last)) { return }
        await check(api, isQuiet: true)
    }

    func check(_ api: FolioAPI, isQuiet: Bool = false) async {
        guard !isChecking, !isDownloading else { return }
        let started = generation
        isChecking = true
        outcome = nil
        let result: Result<UpdateReply, Error>
        do { result = .success(try await AppUpdater.checkForUpdate(using: api, ifNoneMatch: Self.rememberedETag())) }
        catch { result = .failure(error) }
        guard started == generation else { return }
        isChecking = false
        switch result {
        case .success(let reply):
            UserDefaults.standard.set(Date(), forKey: Self.checkedKey)
            // 检查期间开始了下载，先让它下完，这次的结果下回再看。
            guard !isDownloading else { return }
            switch reply.check {
            case .notModified:
                if available == nil { outcome = .upToDate }
                return
            case .updateAvailable(let manifest): offer(manifest)
            case .upToDate:
                offer(nil)
                outcome = .upToDate
            case .notPublished:
                offer(nil)
                outcome = .notPublished
            }
            Self.remember(etag: reply.etag)
        case .failure(let error):
            if error is CancellationError { return }
            // 没连上不算检查过，下次回到前台再试。
            if (error as? FolioAPIError) != .offline { UserDefaults.standard.set(Date(), forKey: Self.checkedKey) }
            if !isQuiet { outcome = .failed(UpdateFailure.message(for: error)) }
        }
    }

    private func offer(_ manifest: FolioReleaseManifest?) {
        guard manifest != available else { return }
        available = manifest
        discardPackage()
        if let manifest, let data = try? JSONEncoder().encode(manifest) {
            UserDefaults.standard.set(data, forKey: Self.manifestKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Self.manifestKey)
        }
    }

    /// 上次查到的新版本，重启后不用等六小时再出现。读出来重新验签，已经装上的不再提示。
    private static func remembered() -> FolioReleaseManifest? {
        guard let data = UserDefaults.standard.data(forKey: manifestKey), let installed = InstalledRelease.current,
              let manifest = try? JSONDecoder().decode(FolioReleaseManifest.self, from: data),
              (try? AppUpdater.verifyManifest(manifest)) != nil, AppUpdater.isNewer(manifest, than: installed) else {
            // 存着却用不上，说明结论已经变了，下次要重新取一份。
            if UserDefaults.standard.object(forKey: manifestKey) != nil { UserDefaults.standard.removeObject(forKey: etagKey) }
            UserDefaults.standard.removeObject(forKey: manifestKey)
            return nil
        }
        return manifest
    }

    /// 结论是拿清单和当时装的版本比出来的，装了别的版本就不能再沿用。
    private static func rememberedETag() -> String? {
        guard let saved = UserDefaults.standard.dictionary(forKey: etagKey) as? [String: String],
              let installed = InstalledRelease.current, saved["installed"] == installed.label else { return nil }
        return saved["etag"]
    }

    private static func remember(etag: String?) {
        if let etag, let installed = InstalledRelease.current {
            UserDefaults.standard.set(["etag": etag, "installed": installed.label], forKey: etagKey)
        } else {
            UserDefaults.standard.removeObject(forKey: etagKey)
        }
    }

    // MARK: 下载

    func startDownload(_ api: FolioAPI) {
        guard let manifest = available, !isDownloading else { return }
        let resumeEpoch = AppUpdater.resumePoint.currentEpoch
        download = .running(DownloadProgress(receivedBytes: 0, totalBytes: Int64(manifest.sizeBytes)))
        perform { [self] mine in
            do {
                let file = try await AppUpdater.downloadVerifiedIpa(manifest, using: api, expectedEpoch: resumeEpoch) { [weak self] progress in
                    guard let self, mine == self.run else { return }
                    self.download = .running(progress)
                }
                // 下完那一刻正好点了取消，文件也不留。
                guard mine == run else { return await AppUpdater.removeDownloads() }
                download = .ready(file)
                Haptics.success()
            } catch {
                guard mine == run else { return }
                download = error is CancellationError ? .idle : .failed(UpdateFailure.message(for: error))
            }
        }
    }

    /// 停掉正在下的。已经收到的部分留着，再点下载时接着下。
    func cancelDownload() {
        download = .idle
        perform { _ in await AppUpdater.removeDownloads() }
    }

    /// 连同下好的安装包和续传进度一起清掉。
    func discardPackage() {
        AppUpdater.resumePoint.clear()
        download = .idle
        perform { _ in
            AppUpdater.resumePoint.clear()
            await AppUpdater.removeDownloads()
        }
    }

    /// 解除配对或换工作区时全部归零。
    func reset() {
        generation += 1
        isChecking = false
        outcome = nil
        available = nil
        UserDefaults.standard.removeObject(forKey: Self.manifestKey)
        UserDefaults.standard.removeObject(forKey: Self.checkedKey)
        UserDefaults.standard.removeObject(forKey: Self.etagKey)
        discardPackage()
    }

    /// 等正在进行的清理任务落定。
    func settle() async {
        await work?.value
    }

    private func restorePackage() {
        let manifest = available
        perform { [self] mine in
            let file = await AppUpdater.storedPackage(for: manifest)
            if let file, mine == run { download = .ready(file) }
        }
    }

    private func perform(_ job: @escaping @MainActor (Int) async -> Void) {
        run += 1
        let mine = run, previous = work
        previous?.cancel()
        work = Task {
            await previous?.value
            guard !Task.isCancelled, mine == run else { return }
            await job(mine)
        }
    }
}
