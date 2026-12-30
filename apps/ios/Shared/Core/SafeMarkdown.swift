import Foundation

/// 备注的只读排版，规则与网页端 SafeMarkdownNotes 一致。
/// 只认标题、列表、代码、粗斜体和 http/https 链接，其余原样显示，不解析 HTML，也不加载远程图片。
enum SafeMarkdown {
    enum Block: Equatable, Sendable {
        case heading(Int, AttributedString)
        case bullet(AttributedString)
        case paragraph(AttributedString)
        case code(String)
    }

    /// 只放行带主机名的 http 和 https。
    static func link(_ raw: String) -> URL? {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host()?.isEmpty == false else { return nil }
        return url
    }

    static func links(in text: String) -> [URL] {
        blocks(text).flatMap { block -> [URL] in
            switch block {
            case .heading(_, let line), .bullet(let line), .paragraph(let line): line.runs.compactMap { $0.link }
            case .code: []
            }
        }
    }

    static func blocks(_ text: String) -> [Block] {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [Block] = [], paragraph: [String] = [], index = 0
        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(inline(paragraph.joined(separator: "\n")))) }
            paragraph = []
        }
        while index < lines.count {
            let line = lines[index], trimmed = line.trimmingCharacters(in: .whitespaces)
            index += 1
            if trimmed.hasPrefix("```") {
                flush()
                var code: [String] = []
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    code.append(lines[index])
                    index += 1
                }
                index += 1
                blocks.append(.code(code.joined(separator: "\n")))
            } else if trimmed.isEmpty {
                flush()
            } else if let level = (1...3).first(where: { trimmed.hasPrefix(String(repeating: "#", count: $0) + " ") }) {
                flush()
                blocks.append(.heading(level, inline(String(trimmed.dropFirst(level + 1)))))
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                flush()
                blocks.append(.bullet(inline(String(trimmed.dropFirst(2)))))
            } else {
                paragraph.append(line)
            }
        }
        flush()
        return blocks
    }

    private static let token = try? NSRegularExpression(pattern: [
        "`([^`\\n]+)`",
        "\\[([^\\]\\n]{1,140})\\]\\((https?://[^\\s)]+)\\)",
        "(https?://[^\\s<>()\\[\\]\"'，。；：！？）】」』》、]+)",
        "\\*\\*([^*\\n]+)\\*\\*",
        "\\*([^*\\n]+)\\*"
    ].joined(separator: "|"), options: .caseInsensitive)

    static func inline(_ text: String) -> AttributedString {
        guard let token else { return AttributedString(text) }
        var result = AttributedString(), cursor = text.startIndex
        for match in token.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
            guard let whole = Range(match.range, in: text) else { continue }
            func group(_ index: Int) -> String? { Range(match.range(at: index), in: text).map { String(text[$0]) } }
            result += AttributedString(String(text[cursor..<whole.lowerBound]))
            cursor = whole.upperBound
            if let code = group(1) {
                result += styled(code, .code)
            } else if let label = group(2), let target = group(3) {
                result += linked(label, to: target) ?? AttributedString(String(text[whole]))
            } else if let bare = group(4) {
                // 句末的标点不算进链接。
                var address = bare
                while let last = address.last, ".,;:!?".contains(last) { address.removeLast() }
                result += linked(address, to: address) ?? AttributedString(address)
                result += AttributedString(String(bare.dropFirst(address.count)))
            } else if let strong = group(5) {
                result += styled(strong, .stronglyEmphasized)
            } else if let emphasis = group(6) {
                result += styled(emphasis, .emphasized)
            }
        }
        result += AttributedString(String(text[cursor...]))
        return result
    }

    private static func styled(_ text: String, _ intent: InlinePresentationIntent) -> AttributedString {
        var part = AttributedString(text)
        part.inlinePresentationIntent = intent
        return part
    }

    private static func linked(_ text: String, to target: String) -> AttributedString? {
        guard let url = link(target) else { return nil }
        var part = AttributedString(text)
        part.link = url
        return part
    }
}
