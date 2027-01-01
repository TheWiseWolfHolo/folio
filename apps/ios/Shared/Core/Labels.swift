import Foundation

extension Horizon {
    var label: String {
        switch self {
        case .now: "现在"
        case .today: "今日"
        case .evening: "今晚"
        case .soon: "近期"
        case .someday: "以后"
        case .vault: "资料库"
        }
    }
}

extension ItemKind {
    var label: String {
        switch self {
        case .task: "任务"
        case .idea: "灵感"
        case .reference: "资料"
        case .waitingFor: "跟进"
        case .project: "项目"
        }
    }
}

extension CaptureKind {
    var label: String {
        switch self {
        case .text: "文本"
        case .voice: "语音"
        case .link: "链接"
        case .image: "图片"
        case .file: "文件"
        case .clip: "剪藏"
        }
    }

    var symbol: String {
        switch self {
        case .text: "text.alignleft"
        case .voice: "waveform"
        case .link: "link"
        case .image: "photo"
        case .file: "doc"
        case .clip: "paperclip"
        }
    }
}

extension TriageState {
    var label: String {
        switch self {
        case .raw: "待整理"
        case .proposed: "待确认"
        case .triaged: "已整理"
        case .parked: "已归档"
        }
    }
}

extension ItemStatus {
    var label: String {
        switch self {
        case .inbox: "收件箱"
        case .open: "待处理"
        case .active: "进行中"
        case .blocked: "受阻"
        case .done: "已完成"
        case .wontDo: "不做"
        case .archived: "已归档"
        }
    }
}

extension EnergyLevel {
    var label: String {
        switch self {
        case .low: "低"
        case .medium: "中"
        case .high: "高"
        }
    }
}

extension FocusMode {
    var label: String {
        switch self {
        case .standard: "标准"
        case .floor: "精简"
        case .rescue: "专注"
        }
    }
}

extension RemindTier {
    var label: String {
        switch self {
        case .passive: "静默"
        case .standard: "提醒"
        case .alarm: "闹钟"
        }
    }

    var detail: String {
        switch self {
        case .passive: "不响铃，仅入通知中心"
        case .standard: "到点弹窗提醒"
        case .alarm: "静音或专注模式下也会响铃，贪睡后在灵动岛倒计时 10 分钟"
        }
    }
}

extension BriefingChannel {
    var label: String {
        switch self {
        case .telegram: "Telegram"
        case .ios: "iPhone"
        case .both: "两端"
        case .off: "关闭"
        }
    }
}

extension WriteMode {
    var label: String {
        switch self {
        case .directFull: "全权直写"
        case .directSafe: "直接整理"
        case .proposeOnly: "需确认"
        case .readOnly: "只读"
        }
    }
}

extension TokenKind {
    var label: String {
        switch self {
        case .cap: "快捷指令"
        case .ro: "只读"
        case .agt: "Agent"
        case .pat: "个人设备"
        }
    }
}

enum Labels {
    /// 自带分组的中文名，以及早期数据库里的英文原名。
    private static let defaultLists: [String: (name: String, legacy: String)] = [
        "inbox": ("收件箱", "Inbox"), "focus": ("主线", "Focus"), "deploy": ("发布与运维", "Deploy"),
        "ai": ("AI 与工具", "AI"), "fixes": ("修补与琐事", "Fixes"), "reading": ("阅读与资料", "Reading"),
        "concepts": ("灵感与构想", "Concepts"), "people": ("人际与跟进", "People"), "health": ("健康与作息", "Health"),
        "private": ("私密", "Private Vault")
    ]

    /// 改过名的以改后的为准，还是英文原名时才换成中文。
    static func list(_ slug: String, in lists: [ListBucket] = []) -> String {
        guard let name = lists.first(where: { $0.slug == slug })?.name else { return defaultLists[slug]?.name ?? slug }
        if let known = defaultLists[slug], name == known.legacy { return known.name }
        return name
    }

    static func channel(_ raw: String) -> String {
        switch raw {
        case "ios": "iPhone"
        case "ios_voice": "iPhone 语音"
        case "ios_share": "分享"
        case "ios_shortcut": "快捷指令"
        case "web", "web_drop": "网页"
        case "web_voice": "网页语音"
        case "pwa_offline": "网页离线"
        case "mcp": "MCP"
        case "cli": "命令行"
        default: raw
        }
    }

    private static let fields: [String: String] = [
        "title": "标题", "bodyMd": "备注", "aiSummary": "Agent 摘要", "firstStep": "第一步", "status": "状态",
        "horizon": "时段", "listSlug": "清单", "hardDeadlineAt": "截止日期", "remindAt": "提醒", "remindTier": "提醒方式", "snoozedUntil": "推迟到",
        "waitingOn": "等待", "energyLevel": "精力", "effortMin": "用时", "visibility": "可见性", "tags": "标签",
        "aiTags": "Agent 标签", "kind": "类型", "wontDoReason": "不做的原因", "triageState": "整理状态",
        "rolloverCount": "顺延次数", "isDone": "完成", "acceptanceState": "采纳", "recurrenceRule": "重复",
        "name": "名称", "icon": "图标", "tone": "色调", "description": "说明", "pinned": "置顶", "archivedAt": "隐藏时间",
        "filename": "文件名", "billing": "续费账单", "schedule": "排期", "groupId": "所在分组"
    ]

    static func field(_ key: String) -> String { fields[key] ?? key }

    static func value(_ value: JSONValue?, for field: String, lists: [ListBucket] = []) -> String {
        guard let value else { return "空" }
        switch value {
        case .null: return "空"
        case .bool(let flag): return flag ? "是" : "否"
        case .number(let number):
            let text = number.rounded() == number ? String(Int(number)) : String(number)
            return field == "effortMin" ? text + " 分钟" : text
        case .array(let values):
            return values.isEmpty ? "空" : values.map { Labels.value($0, for: "", lists: lists) }.joined(separator: "、")
        case .object(let fields):
            if field == "billing", let amount = fields["amount"]?.stringValue, let currency = fields["currency"]?.stringValue {
                return [Money.text(amount, currency), fields["paymentAlias"]?.stringValue,
                        fields["settle"]?.stringValue.flatMap(BillingSettle.init(rawValue:))?.label].compactMap { $0 }.joined(separator: " · ")
            }
            if field == "schedule" {
                if fields["surfaceMode"]?.stringValue == "forecast_only" { return "仅入账页（不主动提醒）" }
                let basis = fields["basis"]?.stringValue == "reminder" ? "按提醒日" : "按截止日"
                let anchor = fields["anchorDate"]?.stringValue.map { " \($0)" } ?? ""
                let lead: String = if case .number(let days) = fields["leadDays"], days > 0 {
                    "提前 \(Int(days.rounded())) 天"
                } else {
                    "当天"
                }
                let time = fields["reminderLocalTime"]?.stringValue.map { " \($0) 提醒" } ?? "不设提醒"
                return "\(basis)\(anchor) · \(lead)\(time)"
            }
            return "一组数据"
        case .string(let raw):
            if raw.isEmpty { return "空" }
            if raw == "[private]" { return "私密内容" }
            switch field {
            case "horizon": return Horizon(rawValue: raw)?.label ?? raw
            case "status": return ItemStatus(rawValue: raw)?.label ?? raw
            case "kind": return ItemKind(rawValue: raw)?.label ?? raw
            case "energyLevel": return EnergyLevel(rawValue: raw)?.label ?? raw
            case "triageState": return TriageState(rawValue: raw)?.label ?? raw
            case "visibility": return raw == "private" ? "私密" : "常规"
            case "listSlug": return list(raw, in: lists)
            case "hardDeadlineAt": return String(raw.prefix(10))
            case "remindTier": return RemindTier(rawValue: raw)?.label ?? raw
            case "remindAt", "archivedAt": return WireDate.parse(raw).map { moment($0) } ?? raw
            case "recurrenceRule": return RecurrenceRule(raw)?.label ?? raw
            case "icon": return ListIcon(rawValue: raw)?.label ?? raw
            case "tone": return ListTone(rawValue: raw)?.label ?? raw
            default: return raw
            }
        }
    }

    static func operation(_ op: String) -> String {
        switch op {
        case "item.create": "新增"
        case "item.update": "更新"
        case "item.annotate": "补充备注"
        case "item.complete": "完成"
        case "capture.append": "记录"
        case "capture.triage_state": "整理记录"
        case "step.create": "新增步骤"
        case "step.update": "更新步骤"
        case "proposal.create": "提交修改建议"
        case "proposal.approve": "确认修改"
        case "proposal.reject": "拒绝修改"
        case "run.revert": "撤销批次"
        case "settings.update": "更新设置"
        case "list.create": "新建清单"
        case "list.update": "更新清单"
        case "group.create": "新建分组"
        case "group.update": "重命名分组"
        case "group.delete": "解散分组"
        case "group.reorder": "调整清单顺序"
        case "attachment.create": "添加附件"
        case "attachment.delete": "删除附件"
        default: op
        }
    }

    static func relative(_ raw: String, now: Date = Date()) -> String {
        guard let date = WireDate.parse(raw) else { return String(raw.prefix(16)) }
        let minutes = Int(now.timeIntervalSince(date) / 60)
        if minutes < 1 { return "刚刚" }
        if minutes < 60 { return "\(minutes) 分钟前" }
        if minutes < 24 * 60 { return "\(minutes / 60) 小时前" }
        return moment(date, now: now)
    }

    private static let chinese = Locale(identifier: "zh_CN")

    /// 不在今年的带上年份，跨年的提醒和截止才不会看错。
    static func moment(_ date: Date, now: Date = Date()) -> String {
        let style = Date.FormatStyle.dateTime.month(.abbreviated).day().hour().minute().locale(chinese)
        return date.formatted(isSameYear(date, now) ? style : style.year())
    }

    static func day(_ date: Date, now: Date = Date()) -> String {
        let style = Date.FormatStyle.dateTime.month(.abbreviated).day().locale(chinese)
        return date.formatted(isSameYear(date, now) ? style : style.year())
    }

    private static func isSameYear(_ date: Date, _ now: Date) -> Bool {
        Calendar.current.isDate(date, equalTo: now, toGranularity: .year)
    }

    static func reminder(_ raw: String?, now: Date = Date(), calendar: Calendar = .current) -> (text: String, isPast: Bool)? {
        guard let date = WireDate.parse(raw) else { return nil }
        let past = date <= now
        let time = ReminderAssurance.moment(date, now: now, calendar: calendar)
        return (time + (past ? " 已到点" : ""), past)
    }

    static func deadline(_ raw: String, now: Date = Date()) -> String {
        guard let date = WireDate.parse(raw) else { return "截止 " + String(raw.prefix(10)) }
        let calendar = Calendar.current
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        switch days {
        case 0: return "今天截止"
        case 1: return "明天截止"
        case 2...6: return "\(days) 天后截止"
        default: return day(date, now: now) + " 截止"
        }
    }
}

extension TodayReason {
    /// 一条可能有好几个理由，挑最具体的说。
    static func main(_ reasons: [TodayReason]) -> TodayReason? {
        let order: [TodayReason] = [.dueToday, .duePast, .reminderToday, .unknown]
        return order.first { reasons.contains($0) }
    }

    /// 只说事实，不催。
    var label: String {
        switch self {
        case .planned: "排在今日"
        case .reminderToday: "今天提醒"
        case .dueToday: "今天到期"
        case .duePast: "日子到过了"
        case .unknown: "到日子了"
        }
    }
}
