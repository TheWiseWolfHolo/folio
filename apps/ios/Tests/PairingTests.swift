import XCTest
@testable import Folio

final class PairingTests: XCTestCase {
    private struct Tokens: Decodable { let pat: String, keyId: String, agent: String }
    private var tokens: Tokens!

    override func setUpWithError() throws { tokens = try Fixture.decode(Tokens.self, "device-token") }

    private func link(server: String, token: String) throws -> String {
        var parts = URLComponents()
        parts.scheme = "folio"
        parts.host = "pair"
        parts.queryItems = [URLQueryItem(name: "server", value: server), URLQueryItem(name: "token", value: token)]
        return try XCTUnwrap(parts.string)
    }

    private func assertFailure(_ expected: PairingLink.Failure, _ work: () throws -> PairingLink) {
        XCTAssertThrowsError(try work()) { XCTAssertEqual($0 as? PairingLink.Failure, expected) }
    }

    func testParsesQRCode() throws {
        let parsed = try PairingLink(link: link(server: "https://folio.example.com/", token: tokens.pat))
        XCTAssertEqual(parsed.server.absoluteString, "https://folio.example.com")
        XCTAssertEqual(parsed.token, tokens.pat)
        XCTAssertEqual(DeviceToken.parse(parsed.token)?.keyId, tokens.keyId)
        let encoded = "folio://pair?server=https%3A%2F%2Ffolio.example.com&token=\(tokens.pat)"
        XCTAssertEqual(try PairingLink(link: encoded), parsed)
    }

    func testRequiresHTTPSExceptLoopback() throws {
        assertFailure(.insecureServer) { try PairingLink(server: "http://folio.example.com", token: self.tokens.pat) }
        assertFailure(.insecureServer) { try PairingLink(server: "http://localhost.evil.com", token: self.tokens.pat) }
        XCTAssertEqual(try PairingLink.origin("http://127.0.0.1:8787", allowsLoopback: true).absoluteString, "http://127.0.0.1:8787")
        XCTAssertEqual(try PairingLink.origin("http://localhost:8787", allowsLoopback: true).port, 8787)
        for local in ["http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"] {
            XCTAssertThrowsError(try PairingLink.origin(local, allowsLoopback: false), "发布版不接受明文回环") {
                XCTAssertEqual($0 as? PairingLink.Failure, .insecureServer)
            }
        }
        XCTAssertEqual(try PairingLink.origin("https://Folio.example.com:443/").absoluteString, "https://folio.example.com")
        for bad in ["", "folio.example.com", "ftp://a.com", "https://a.com/path", "https://user:pw@a.com", "https://a.com?x=1"] {
            XCTAssertThrowsError(try PairingLink.origin(bad), bad)
        }
    }

    func testRejectsWrongTokens() throws {
        let server = "https://folio.example.com"
        assertFailure(.wrongTokenKind(.agt)) { try PairingLink(server: server, token: self.tokens.agent) }
        assertFailure(.badToken) { try PairingLink(server: server, token: String(self.tokens.pat.dropLast())) }
        let last = tokens.pat.last == "A" ? "B" : "A"
        assertFailure(.badToken) { try PairingLink(server: server, token: String(self.tokens.pat.dropLast()) + last) }
        assertFailure(.notPairingLink) { try PairingLink(link: "https://folio.example.com/pair?server=a&token=b") }
        let twice = try link(server: server, token: tokens.pat) + "&server=https%3A%2F%2Fevil.com"
        assertFailure(.notPairingLink) { try PairingLink(link: twice) }
    }

    func testDeepLinks() throws {
        func open(_ text: String) throws -> DeepLink? { DeepLink(try XCTUnwrap(URL(string: text))) }
        XCTAssertEqual(try open("folio://capture"), .capture)
        XCTAssertEqual(try open("folio://capture?dictate=1"), .capture, "外部链接打不开话筒")
        XCTAssertEqual(try open("folio://focus"), .focus)
        XCTAssertEqual(try open("folio://today"), .today)
        XCTAssertEqual(try open("folio://inbox"), .inbox)
        XCTAssertEqual(try open("folio://item/itm_01ABC"), .item("itm_01ABC"))
        XCTAssertNil(try open("folio://item/a%20b"))
        XCTAssertNil(try open("folio://unknown"))
        XCTAssertNil(try open("https://capture"))
        XCTAssertEqual(try open("folio://pair?server=x"), .badPair(.notPairingLink))
    }

    func testRequestCarriesTokenAndEscapesQuery() throws {
        let api = FolioAPI(server: try PairingLink.origin("https://folio.example.com"), token: tokens.pat)
        let request = try api.request("GET", "/search", query: [URLQueryItem(name: "q", value: "C++ 备份")])
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + tokens.pat)
        let url = try XCTUnwrap(request.url?.absoluteString)
        XCTAssertTrue(url.hasPrefix("https://folio.example.com/api/v1/search?q=C%2B%2B%20"), url)
        XCTAssertEqual(api.realtimeRequest?.url?.absoluteString, "wss://folio.example.com/api/v1/ws")
    }

    func testMirrorRoundTrip() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let mirror = CredentialMirror(file: folder.appending(path: "device.json"))
        let credential = DeviceCredential(server: try PairingLink.origin("https://folio.example.com"), token: tokens.pat,
                                          displayName: "iPhone", pairedAt: Date(timeIntervalSince1970: 1_800_000_000))
        try mirror.save(credential)
        XCTAssertEqual(mirror.load(), credential)
        XCTAssertEqual(credential.keyId, tokens.keyId)
        XCTAssertEqual(credential.workspace, "https://folio.example.com")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path(percentEncoded: false)), ["device.json"], "临时文件不留下")
        try mirror.clear()
        XCTAssertNil(mirror.load())
    }
}
