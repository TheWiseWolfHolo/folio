import Foundation

/// 金额一律走 `Decimal`。币种之间不换算，也不相加。
enum Money {
    /// 只认服务端的写法：不带正负号、不带分组逗号，最多四位小数。
    static func decimal(_ raw: String) -> Decimal? {
        guard raw.range(of: #"^[0-9]+(?:\.[0-9]{1,4})?\z"#, options: .regularExpression) != nil else { return nil }
        return Decimal(string: raw, locale: Locale(identifier: "en_US_POSIX"))
    }

    static func text(_ value: Decimal, _ currency: String) -> String {
        currency + " " + Decimal.FormatStyle(locale: Locale(identifier: "en_US")).precision(.fractionLength(2...4)).format(value)
    }

    static func text(_ raw: String, _ currency: String) -> String {
        decimal(raw).map { text($0, currency) } ?? currency + " " + raw
    }
}

/// 同一币种的自动、手动两栏。
struct MoneyLine: Equatable, Identifiable, Sendable {
    let currency: String
    var auto: Decimal = 0
    var manual: Decimal = 0

    var id: String { currency }
    var total: Decimal { auto + manual }

    /// 每个币种一行，按币种代码排。
    static func lines(_ entries: [BillingForecastEntry]) -> [MoneyLine] {
        var lines: [String: MoneyLine] = [:]
        for entry in entries {
            guard let amount = Money.decimal(entry.amount) else { continue }
            var line = lines[entry.currency] ?? MoneyLine(currency: entry.currency)
            switch entry.settle {
            case .auto: line.auto += amount
            case .manual: line.manual += amount
            }
            lines[entry.currency] = line
        }
        return lines.values.sorted { $0.currency < $1.currency }
    }
}

extension ItemBilling {
    static let currencies = ["CNY", "USD", "EUR", "HKD", "JPY", "GBP"]

    init() { self.init(amount: "", currency: "CNY", paymentAlias: "", settle: .auto, mode: .notify) }

    /// 全角数字转半角，去掉首尾空白。有的地区数字键盘给的小数点是逗号；`1,234` 分不清是千位还是小数，不猜，留给校验拦下。
    var normalized: ItemBilling {
        var copy = self
        copy.amount = amount.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = copy.amount.split(separator: ",", omittingEmptySubsequences: false)
        if parts.count == 2, !copy.amount.contains("."), (1...4).contains(parts[1].count), parts[1].count != 3 {
            copy.amount = parts.joined(separator: ".")
        }
        copy.currency = currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        copy.paymentAlias = paymentAlias.trimmingCharacters(in: .whitespacesAndNewlines)
        return copy
    }

    /// 和服务端 `ItemBillingSchema` 同一套要求。没问题时为空。
    var problem: String? {
        let clean = normalized
        let isPlain = clean.amount.range(of: #"^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{1,4})?\z"#, options: .regularExpression) != nil
        guard isPlain, let value = Money.decimal(clean.amount), value > 0 else { return "金额填大于零的数字，最多四位小数" }
        guard clean.currency.range(of: #"^[A-Z]{3}\z"#, options: .regularExpression) != nil else { return "币种是三个字母，比如 CNY" }
        guard !clean.paymentAlias.isEmpty else { return "给付款方式起个名字，比如「主用信用卡」" }
        guard clean.paymentAlias.utf16.count <= 64 else { return "付款方式最长 64 个字" }
        guard !Self.hasCardNumber(clean.paymentAlias) else { return "这里像是写了完整卡号，换成一个认得出的名字" }
        return nil
    }

    /// 分隔符和全角写法都躲不过去。13 位起就算，和服务端一致。
    static func hasCardNumber(_ text: String) -> Bool {
        text.precomposedStringWithCompatibilityMapping.unicodeScalars.filter { (48...57).contains($0.value) }.count >= 13
    }

    var json: JSONValue {
        let clean = normalized
        return .object(["amount": .string(clean.amount), "currency": .string(clean.currency), "paymentAlias": .string(clean.paymentAlias),
                        "settle": .string(clean.settle.rawValue), "mode": .string(clean.mode.rawValue)])
    }

    var amountText: String { Money.text(normalized.amount, normalized.currency) }
}

extension FolioItem {
    /// 有账单或者会重复的，才谈得上「已续费」。
    var isRenewable: Bool { !status.isClosed && (billing != nil || recurrenceRule != nil) }

    /// 这一期落在哪天：先看截止日期，再看提醒。
    func day(in zone: TimeZone) -> String? { CalendarDay.of(hardDeadlineAt, in: zone) ?? CalendarDay.of(remindAt, in: zone) }

    /// 今天会自动扣、又没有出现在今日里的有几项。`shown` 是已经列出来的。
    static func quietCharges(_ items: [FolioItem], shown: Set<String>, today: String, zone: TimeZone) -> Int {
        items.filter { $0.billing?.settle == .auto && !$0.status.isClosed && !shown.contains($0.id) && $0.day(in: zone) == today }.count
    }
}

extension BillingSettle {
    var label: String {
        switch self {
        case .auto: "自动扣"
        case .manual: "手动续"
        }
    }
}

extension BillingMode {
    var label: String {
        switch self {
        case .notify: "到期提醒我"
        case .forecastOnly: "只记账，不提醒"
        }
    }
}

/// 点了「已续费」以后，下一期落在哪天。
enum Renewal: Hashable, Sendable {
    /// 按条目自己的重复规则走。
    case byRule
    case months(Int)
    case on(String)
    case stop

    static let presets: [Renewal] = [.months(1), .months(3), .months(12)]

    func body(etag: String) -> JSONValue {
        var fields: [String: JSONValue] = ["ifMatchEtag": .string(etag)]
        switch self {
        case .byRule: break
        case .months(let count): fields["preset"] = .string(count == 12 ? "1y" : "\(count)m")
        case .on(let day): fields["nextDeadline"] = .string(day)
        case .stop: fields["stopRenewing"] = .bool(true)
        }
        return .object(fields)
    }

    /// 选之前先让人看到大概落在哪天，算法和服务端 `seriesSchedule` + `renewalSchedule` 一致：月底被压短过的，下一期恢复原来的日子。
    static func preview(_ item: FolioItem, months: Int, zone: TimeZone, now: Date = Date()) -> String {
        let schedule = item.schedule
        let effectiveZone = schedule.flatMap { TimeZone(identifier: $0.timeZone) } ?? zone
        let due = CalendarDay.of(item.hardDeadlineAt, in: zone)
        let remind = CalendarDay.of(item.remindAt, in: effectiveZone)
        let original = due ?? remind ?? schedule?.anchorDate ?? WireDate.dayString(from: now, calendar: .gregorian(in: effectiveZone))
        let parsedRule = RecurrenceRule(item.recurrenceRule)
        func matchesCalendar(_ rule: RecurrenceRule?, _ day: String) -> Bool {
            guard let rule, let wanted = rule.dayOfMonth else { return false }
            if case .yearly(let month, _) = rule, CalendarDay.month(day) != month { return false }
            return CalendarDay.shift(day, months: 0, day: wanted) == day
        }
        let isDeadlineBased: Bool
        if let schedule {
            isDeadlineBased = schedule.basis == .deadline
        } else if let due {
            isDeadlineBased = remind == nil || (matchesCalendar(parsedRule, due) && !matchesCalendar(parsedRule, remind!))
        } else {
            isDeadlineBased = false
        }
        var charge = original
        if let schedule {
            if schedule.basis == .deadline {
                charge = schedule.anchorDate
            } else if let lead = schedule.leadDays {
                charge = CalendarDay.shift(schedule.anchorDate, days: lead)
            }
        }
        var day = CalendarDay.dayOfMonth(charge)
        if isDeadlineBased, let ruled = parsedRule?.dayOfMonth, matchesCalendar(parsedRule, original) { day = ruled }
        if CalendarDay.shift(original, months: 0, day: day) != original { day = CalendarDay.dayOfMonth(original) }
        return CalendarDay.shift(original, months: months, day: day)
    }
}

/// `yyyy-MM-dd` 的日历运算，和手机时区无关。
enum CalendarDay {
    private static let calendar = Calendar.gregorian(in: .gmt)

    private static func date(_ day: String) -> Date? {
        let parts = day.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    /// 服务端的日期可能只有日子，也可能是带时区的时刻，后一种按工作区时区算日子。
    static func of(_ raw: String?, in zone: TimeZone) -> String? {
        guard let raw, let moment = WireDate.parse(raw) else { return nil }
        return raw.utf8.count == 10 ? raw : WireDate.dayString(from: moment, calendar: .gregorian(in: zone))
    }

    static func today(in zone: TimeZone, now: Date = Date()) -> String { WireDate.dayString(from: now, calendar: .gregorian(in: zone)) }

    static func weekday(_ day: String) -> String {
        guard let moment = date(day) else { return "" }
        return ["日", "一", "二", "三", "四", "五", "六"][calendar.component(.weekday, from: moment) - 1]
    }

    static func month(_ day: String) -> Int { Int(day.prefix(7).suffix(2)) ?? 1 }

    static func dayOfMonth(_ day: String) -> Int { Int(day.prefix(10).suffix(2)) ?? 1 }

    static func shift(_ day: String, days: Int) -> String {
        guard let start = date(day), let end = calendar.date(byAdding: .day, value: days, to: start) else { return day }
        return WireDate.dayString(from: end, calendar: calendar)
    }

    /// 落到目标月份的指定日，那个月没有这一天就取月底。
    static func shift(_ day: String, months: Int, day wanted: Int) -> String {
        guard let start = date(String(day.prefix(8)) + "01"), let month = calendar.date(byAdding: .month, value: months, to: start),
              let length = calendar.range(of: .day, in: .month, for: month)?.count,
              let end = calendar.date(byAdding: .day, value: min(max(1, wanted), length) - 1, to: month) else { return day }
        return WireDate.dayString(from: end, calendar: calendar)
    }

    static func distance(from start: String, to end: String) -> Int {
        guard let start = date(start), let end = date(end) else { return 0 }
        return calendar.dateComponents([.day], from: start, to: end).day ?? 0
    }
}
