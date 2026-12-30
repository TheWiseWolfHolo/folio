import Foundation

struct DeviceCredential: Codable, Equatable, Sendable {
    let server: URL
    let token: String
    var displayName: String?
    let pairedAt: Date

    /// 令牌里的 keyId，可直接作为 `DELETE /api/v1/tokens/:id` 的参数。
    var keyId: String? { DeviceToken.parse(token)?.keyId }
    /// 工作区标识。一台服务器只有一个工作区，所以用规范化后的源地址；换令牌重新配对仍算同一个。
    var workspace: String { server.absoluteString }
}

/// `td_<kind>_<env>_<keyId8>_<secret43><crc6>`，与 packages/core/src/crypto.ts 的离线校验一致。
struct DeviceToken: Equatable, Sendable {
    let kind: TokenKind
    let keyId: String

    static func parse(_ raw: String) -> DeviceToken? {
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = token.split(separator: "_", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 5, parts[0] == "td", let kind = TokenKind(rawValue: parts[1]),
              parts[2] == "live" || parts[2] == "test",
              parts[3].utf8.count == 8, parts[3].utf8.allSatisfy({ isDigit($0) || isLower($0) }),
              parts[4].utf8.count == 49, parts[4].utf8.allSatisfy({ isDigit($0) || isLower($0) || isUpper($0) })
        else { return nil }
        guard checksum(String(token.dropLast(6))) == String(token.suffix(6)) else { return nil }
        return DeviceToken(kind: kind, keyId: parts[3])
    }

    static func checksum(_ body: String) -> String {
        var crc: UInt32 = 0xFFFF_FFFF
        for byte in body.utf8 {
            crc ^= UInt32(byte)
            for _ in 0..<8 { crc = crc & 1 == 1 ? 0xEDB8_8320 ^ (crc >> 1) : crc >> 1 }
        }
        crc ^= 0xFFFF_FFFF
        let alphabet = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz")
        var text = ""
        while crc > 0 {
            text = String(alphabet[Int(crc % 62)]) + text
            crc /= 62
        }
        return String(repeating: "0", count: max(0, 6 - text.count)) + text
    }

    private static func isDigit(_ byte: UInt8) -> Bool { byte >= 48 && byte <= 57 }
    private static func isUpper(_ byte: UInt8) -> Bool { byte >= 65 && byte <= 90 }
    private static func isLower(_ byte: UInt8) -> Bool { byte >= 97 && byte <= 122 }
}

/// 主凭证在主 App 的钥匙串。扩展拿不到那条钥匙串，读这里的镜像文件。
struct CredentialMirror: Sendable {
    let file: URL

    static let shared = CredentialMirror(file: FolioGroup.directory.appending(path: "device.json"))

    func load() -> DeviceCredential? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(DeviceCredential.self, from: data)
    }

    /// 先在旁边写好并设好保护和备份排除，再一次替换过去，任何时刻都不会露出没保护好的令牌。
    func save(_ credential: DeviceCredential) throws {
        let draft = file.deletingLastPathComponent().appending(path: ".device-" + UUID().uuidString, directoryHint: .notDirectory)
        defer { try? FileManager.default.removeItem(at: draft) }
        try JSONEncoder().encode(credential).write(to: draft, options: FolioGroup.protection)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var target = draft
        try target.setResourceValues(values)
        guard rename(draft.path(percentEncoded: false), file.path(percentEncoded: false)) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    func clear() throws {
        do { try FileManager.default.removeItem(at: file) }
        catch let error as CocoaError where error.code == .fileNoSuchFile {}
    }
}
