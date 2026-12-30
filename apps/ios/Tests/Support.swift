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
