import Foundation

struct PairingLink: Equatable, Sendable {
    let server: URL
    let token: String

    enum Failure: Error, Equatable {
        case notPairingLink, badServer, insecureServer, badToken, wrongTokenKind(TokenKind)

        var message: String {
            switch self {
            case .notPairingLink: "这不是 Folio 的配对二维码"
            case .badServer: "服务器地址不对，只填到域名，例如 https://folio.example.com"
            case .insecureServer: "服务器地址必须是 https"
            case .badToken: "令牌不完整或抄错了，回网页「安全」页重新复制"
            case .wrongTokenKind(let kind): "这是\(kind.label)令牌，请在网页创建「个人设备」令牌"
            }
        }
    }

    init(server: String, token: String) throws {
        self.server = try PairingLink.origin(server)
        let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = DeviceToken.parse(clean) else { throw Failure.badToken }
        guard parsed.kind == .pat else { throw Failure.wrongTokenKind(parsed.kind) }
        self.token = clean
    }

    /// `folio://pair?server=<origin>&token=<pat>`
    init(link: String) throws {
        let text = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: text), parts.scheme?.lowercased() == "folio", parts.host == "pair" else {
            throw Failure.notPairingLink
        }
        let query = parts.queryItems ?? []
        let servers = query.filter { $0.name == "server" }.compactMap(\.value)
        let tokens = query.filter { $0.name == "token" }.compactMap(\.value)
        guard servers.count == 1, tokens.count == 1 else { throw Failure.notPairingLink }
        try self.init(server: servers[0], token: tokens[0])
    }

    #if DEBUG
    static let allowsLoopback = true
    #else
    static let allowsLoopback = false
    #endif

    /// 只接受裸源地址。http 只在调试构建里放行本机回环，供模拟器联调。
    static func origin(_ raw: String, allowsLoopback: Bool = PairingLink.allowsLoopback) throws -> URL {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { throw Failure.badServer }
        let loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)
        guard scheme == "https" || (scheme == "http" && loopback && allowsLoopback) else {
            throw scheme == "http" ? Failure.insecureServer : Failure.badServer
        }
        var clean = URLComponents()
        clean.scheme = scheme
        clean.host = host
        // 默认端口写不写是同一个地址，统一去掉。
        clean.port = parts.port == (scheme == "https" ? 443 : 80) ? nil : parts.port
        guard let url = clean.url else { throw Failure.badServer }
        return url
    }
}

enum DeepLink: Equatable, Sendable {
    case pair(PairingLink)
    case badPair(PairingLink.Failure)
    case capture
    case focus
    case today
    case inbox
    case item(String)

    init?(_ url: URL) {
        guard url.scheme?.lowercased() == "folio", let host = url.host()?.lowercased() else { return nil }
        switch host {
        case "pair":
            do { self = .pair(try PairingLink(link: url.absoluteString)) }
            catch let failure as PairingLink.Failure { self = .badPair(failure) }
            catch { self = .badPair(.notPairingLink) }
        // 链接谁都能发，只打开面板，不能借它打开话筒。
        case "capture": self = .capture
        case "focus": self = .focus
        case "today": self = .today
        case "inbox": self = .inbox
        case "item":
            let id = url.lastPathComponent
            guard DeepLink.isIdentifier(id) else { return nil }
            self = .item(id)
        default: return nil
        }
    }

    static func itemURL(_ id: String) -> URL? { URL(string: "folio://item/\(id)") }

    static func isIdentifier(_ id: String) -> Bool {
        !id.isEmpty && id.utf8.count <= 64 && id.utf8.allSatisfy {
            ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || $0 == 95 || $0 == 45
        }
    }
}
