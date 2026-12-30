import Foundation

/// App 与扩展共用的文件目录。
/// 重签名后如果描述文件没带 App Group，容器取不到，退回各自的沙盒，主 App 功能不受影响。
enum FolioGroup {
    static let identifier = "group.dev.holo.folio"

    static let sharedContainer: URL? =
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)

    static var isShared: Bool { sharedContainer != nil }

    static let directory: URL = {
        let root = sharedContainer ?? URL.applicationSupportDirectory
        let folder = root.appending(path: "Folio", directoryHint: .isDirectory)
        try? prepare(folder)
        return folder
    }()

    /// 首次解锁后可读，锁屏小组件和后台补传才拿得到。
    static let protection: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]

    /// 建好目录并排除在 iCloud 与电脑备份之外，目录里的文件一并排除。
    static func prepare(_ folder: URL) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var target = folder
        try target.setResourceValues(values)
    }
}
