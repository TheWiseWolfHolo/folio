import XCTest
@testable import Folio

final class SafeMarkdownTests: XCTestCase {
    private func links(_ text: String) -> [String] { SafeMarkdown.links(in: text).map(\.absoluteString) }

    func testKeepsWebLinks() {
        XCTAssertEqual(links("看 https://example.com/a?b=1 和 [文档](http://docs.example.com/x)"),
                       ["https://example.com/a?b=1", "http://docs.example.com/x"])
        XCTAssertEqual(links("- https://example.com/list\n# https://example.com/title"),
                       ["https://example.com/list", "https://example.com/title"])
    }

    func testBlocksOtherSchemes() {
        let hostile = ["[点我](javascript:alert(1))", "javascript:alert(1)", "[a](JAVASCRIPT:alert(1))", "[a](data:text/html,x)",
                       "[a](file:///etc/passwd)", "[a](folio://pair?token=x)", "tel:10086", "<a href=\"javascript:alert(1)\">x</a>"]
        for text in hostile { XCTAssertEqual(links(text), [], text) }
        XCTAssertNil(SafeMarkdown.link("javascript:alert(1)"))
        XCTAssertNil(SafeMarkdown.link("https://"))
        XCTAssertNotNil(SafeMarkdown.link("HTTPS://example.com"))
    }

    func testTrailingPunctuationStaysOutside() {
        XCTAssertEqual(links("见 https://example.com/a. 然后"), ["https://example.com/a"])
        XCTAssertEqual(links("见 https://example.com/a，然后"), ["https://example.com/a"])
    }

    func testCodeIsNotLinked() {
        XCTAssertEqual(links("`https://example.com`"), [])
        XCTAssertEqual(links("```\nhttps://example.com\n```"), [])
    }

    func testTextIsNeverLost() {
        let source = "**重点** 和 *斜体*，[a](javascript:x) <b>原样</b>"
        XCTAssertEqual(String(SafeMarkdown.inline(source).characters), "重点 和 斜体，[a](javascript:x) <b>原样</b>")
    }

    func testBlocks() {
        XCTAssertEqual(SafeMarkdown.blocks("# 标题\r\n第一行\r\n第二行\r\n\r\n- 一项\n```\nlet a = 1"), [
            .heading(1, AttributedString("标题")), .paragraph(AttributedString("第一行\n第二行")),
            .bullet(AttributedString("一项")), .code("let a = 1")
        ])
    }
}
