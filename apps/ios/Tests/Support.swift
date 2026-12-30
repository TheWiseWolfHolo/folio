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

/// 不出网的服务器。每次调用分配独立主机名，按脚本回话，并记下收到过哪些请求。
final class StubServer: URLProtocol {
    struct Reply {
        var status = 200
        var headers: [String: String] = [:]
        var data = Data()
        /// 非空时按块流式送出，便于测试流式超限中止。
        var chunks: [Data]? = nil
    }

    private struct Session {
        let script: (URLRequest) -> Reply
        var received: [URLRequest] = []
    }

    private static let lock = NSLock()
    private static var sessions: [String: Session] = [:]
    private static var latestHost: String?
    private var isStopped = false

    static var requests: [URLRequest] {
        lock.withLock { latestHost.flatMap { sessions[$0]?.received } ?? [] }
    }

    static func requests(for api: FolioAPI) -> [URLRequest] {
        guard let host = api.server.host else { return [] }
        return lock.withLock { sessions[host]?.received ?? [] }
    }

    static func api(_ script: @escaping (URLRequest) -> Reply) -> FolioAPI {
        let host = "stub-\(UUID().uuidString.lowercased()).example"
        lock.withLock {
            sessions[host] = Session(script: script)
            latestHost = host
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubServer.self]
        return FolioAPI(server: URL(string: "https://\(host)")!, token: "t", session: URLSession(configuration: config))
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host ?? ""
        let script = Self.lock.withLock { () -> ((URLRequest) -> Reply)? in
            guard var session = Self.sessions[host] else { return nil }
            session.received.append(request)
            Self.sessions[host] = session
            return session.script
        }
        guard let reply = script?(request), let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let chunks = reply.chunks {
            for chunk in chunks {
                if Self.lock.withLock({ isStopped }) { return }
                client?.urlProtocol(self, didLoad: chunk)
            }
        } else {
            client?.urlProtocol(self, didLoad: reply.data)
        }
        if !Self.lock.withLock({ isStopped }) {
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        Self.lock.withLock { isStopped = true }
    }
}
