import Foundation

/// 从随手记的一句话里认出 `@今晚`、`15分钟`、`#标签`、`@私密`，规则与网页端 capture-parse.ts 一致。
/// 原文照样逐字保存，这里只影响派生待办的字段。
struct CaptureHints: Equatable, Sendable {
    var text: String
    var horizon: Horizon?
    var effortMin: Int?
    var tags: [String] = []
    var isPrivate = false

    init(_ input: String) {
        var work = input
        let horizons: [(String, Horizon)] = [("现在|now", .now), ("今晚|晚|evening", .evening), ("今日|今|today", .today)]
        for (words, value) in horizons {
            if let rest = Self.strip("(?:^|\\s)@(?:\(words))(?=\\s|$)", from: work) {
                work = rest
                horizon = value
                break
            }
        }
        if let rest = Self.strip("(?:^|\\s)@(?:私密|private)(?=\\s|$)", from: work) {
            work = rest
            isPrivate = true
        }
        if let match = Self.first("(?:^|\\s)(\\d{1,3})\\s*(?:m|min|分钟)(?=\\s|$)", in: work),
           let digits = Range(match.range(at: 1), in: work), let minutes = Int(work[digits]), (1...480).contains(minutes),
           let whole = Range(match.range, in: work) {
            effortMin = minutes
            work.replaceSubrange(whole, with: " ")
        }
        while let match = Self.first("(?:^|\\s)#([^\\s#]{1,24})", in: work),
              let name = Range(match.range(at: 1), in: work), let whole = Range(match.range, in: work) {
            let tag = String(work[name])
            if tags.count < 5, !tags.contains(tag) { tags.append(tag) }
            work.replaceSubrange(whole, with: " ")
        }
        let clean = work.replacingOccurrences(of: "[ \\t]{2,}", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        text = clean.isEmpty ? input.trimmingCharacters(in: .whitespacesAndNewlines) : clean
    }

    private static func first(_ pattern: String, in text: String) -> NSTextCheckingResult? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return nil }
        return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
    }

    private static func strip(_ pattern: String, from text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return nil }
        let range = NSRange(text.startIndex..., in: text)
        guard regex.firstMatch(in: text, range: range) != nil else { return nil }
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: " ")
    }
}
