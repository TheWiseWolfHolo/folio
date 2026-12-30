import Foundation
import XCTest
@testable import Folio

private final class BundleMarker {}

enum Fixture {
    /// 样例由 packages/core 的真实引擎生成，不是手写的。
    static func data(_ name: String) throws -> Data {
        let bundle = Bundle(for: BundleMarker.self)
        let url = try XCTUnwrap(bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        return try Data(contentsOf: url)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(type, from: data(name))
    }

    static func item(_ change: (inout FolioItem) -> Void = { _ in }) throws -> FolioItem {
        struct Reply: Decodable { let item: FolioItem }
        var item = try decode(Reply.self, "item").item
        change(&item)
        return item
    }

    static func capture() throws -> RawCapture {
        try XCTUnwrap(decode(WorkspaceSnapshot.self, "snapshot").allCaptures.first)
    }
}

/// 不出网的服务器。按脚本回话，并记下收到过哪些请求。
final class StubServer: URLProtocol {
    struct Reply {
        var status = 200
        var headers: [String: String] = [:]
        var data = Data()
    }

    private static let lock = NSLock()
    private static var script: ((URLRequest) -> Reply)?
    private static var received: [URLRequest] = []

    static var requests: [URLRequest] { lock.withLock { received } }

    static func api(_ script: @escaping (URLRequest) -> Reply) -> FolioAPI {
        lock.withLock {
            self.script = script
            received = []
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        return FolioAPI(server: URL(string: "https://todo.example")!, token: "t", session: URLSession(configuration: config))
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let script = Self.lock.withLock { () -> ((URLRequest) -> Reply)? in
            Self.received.append(request)
            return Self.script
        }
        guard let reply = script?(request), let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
