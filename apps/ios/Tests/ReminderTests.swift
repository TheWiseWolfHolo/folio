import XCTest
@testable import Folio

private let home = "https://folio.example.com"
private let elsewhere = "https://other.example"

/// 只认绝对时间的服务端，记下收到的动作。
private actor ReminderServer: ReminderActing {
    private var stored: FolioItem
    private var failure: FolioAPIError?
    private var losesReply = false
    private var interruption: (@Sendable (inout FolioItem) -> Void)?
    private(set) var calls: [String] = []

    init(_ item: FolioItem) { stored = item }

    func fail(_ error: FolioAPIError?) { failure = error }
    func loseNextReply() { losesReply = true }
    func edit(_ change: @Sendable (inout FolioItem) -> Void) { change(&stored) }
    /// 在读完和写入之间插进一次别处的改动，那次写入得到 412。
    func interruptNextWrite(_ change: @escaping @Sendable (inout FolioItem) -> Void) { interruption = change }

    func item(_ id: String) throws -> FolioItem {
        if let failure { throw failure }
        return stored
    }

    func complete(_ item: FolioItem) throws -> FolioItem {
        if let failure { throw failure }
        if let interruption {
            interruption(&stored)
            stored.etag = "\"changed\""
            self.interruption = nil
        }
        guard item.etag == stored.etag else { throw FolioAPIError.server(status: 412, type: "precondition_failed", message: "") }
        calls.append("complete " + item.id)
        stored.status = .done
        return stored
    }

    func snooze(_ item: FolioItem, to remindAt: String) throws -> FolioItem {
        if let failure { throw failure }
        if let interruption {
            interruption(&stored)
            stored.etag = "\"changed\""
            self.interruption = nil
        }
        guard item.etag == stored.etag else { throw FolioAPIError.server(status: 412, type: "precondition_failed", message: "") }
        calls.append("snooze " + item.id)
        stored.remindAt = remindAt
        if losesReply {
            losesReply = false
            throw FolioAPIError.offline
        }
        return stored
    }
}

final class ReminderTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private var folder: URL!
    private var outbox: ReminderActionOutbox!

    override func setUp() {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        outbox = ReminderActionOutbox(directory: folder)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func time(_ seconds: TimeInterval) -> String { WireDate.string(from: now.addingTimeInterval(seconds)) }

    private func entry(_ id: String, after seconds: TimeInterval, title: String = "交房租", workspace: String = home) -> ReminderPlan.Entry {
        ReminderPlan.Entry(workspace: workspace, itemId: id, remindAt: time(seconds), date: now.addingTimeInterval(seconds), title: title,
                           body: "", isPrivate: false)
    }

    private func tap(_ action: ReminderTap.Action, in workspace: String = home) -> ReminderTap {
        ReminderTap(action: action, shown: ReminderCenter.Pending(entry("itm_1", after: 0, workspace: workspace), zone: "Asia/Shanghai"))
    }

    private func upcoming(_ id: String, after seconds: TimeInterval, title: String = "交房租", visibility: Visibility = .standard,
                          list: String = "inbox", rule: String? = nil) -> UpcomingReminderItem {
        UpcomingReminderItem(id: id, title: title, visibility: visibility, remindAt: WireDate.string(from: now.addingTimeInterval(seconds)),
                             remindOrigin: .human, recurrenceRule: rule, listSlug: list, etag: "\"\(id):v1\"",
                             deliverySummary: .init(iosScheduled: false, telegramState: nil, telegramError: nil), remindTier: nil, firstStep: nil)
    }

    // MARK: 排期

    func testKeepsOnlyTheEarliestSixty() {
        let items = (1...64).map { upcoming(String(format: "itm_%02d", $0), after: Double($0) * 60) }
        let plan = ReminderPlan(items.shuffled(), workspace: home, now: now)
        XCTAssertEqual(plan.entries.count, 58)
        XCTAssertEqual(plan.entries.map(\.itemId), items.prefix(58).map(\.id))
        XCTAssertEqual(plan.entries.first?.id, ReminderPlan.identifier(for: "itm_01", workspace: home))
    }

    func testSkipsPastAndUnreadableTimes() {
        let broken = UpcomingReminderItem(id: "itm_x", title: "坏", visibility: .standard, remindAt: "someday", remindOrigin: nil,
                                          recurrenceRule: nil, listSlug: "inbox", etag: "\"x\"",
                                          deliverySummary: .init(iosScheduled: false, telegramState: nil, telegramError: nil), remindTier: nil, firstStep: nil)
        let plan = ReminderPlan([upcoming("itm_old", after: -60), broken, upcoming("itm_new", after: 60)], workspace: home, now: now)
        XCTAssertEqual(plan.entries.map(\.itemId), ["itm_new"])
    }

    func testPrivateNotificationSaysNothingElse() {
        let secret = upcoming("itm_a", after: 60, title: "约体检", visibility: .restricted, list: "health", rule: "daily")
        let misfiled = upcoming("itm_b", after: 120, title: "银行卡", list: "private")
        let unknown = upcoming("itm_c", after: 180, title: "看不懂的可见性", visibility: .restricted)
        let plan = ReminderPlan([secret, misfiled, unknown], workspace: home, now: now)
        XCTAssertEqual(plan.entries.count, 3)
        for entry in plan.entries {
            XCTAssertEqual(entry.title, "有一项私密提醒到了时间")
            XCTAssertEqual(entry.body, "")
            XCTAssertEqual(entry.category, ReminderPlan.Category.restricted)
        }
    }

    func testStandardNotificationShowsTitleAndDetails() throws {
        let lists = try Fixture.decode(WorkspaceSnapshot.self, "snapshot").lists
        let entry = try XCTUnwrap(ReminderPlan([upcoming("itm_a", after: 60, list: "deploy", rule: "weekly:2,5")], workspace: home, lists: lists, now: now).entries.first)
        XCTAssertEqual(entry.title, "交房租")
        XCTAssertTrue(entry.body.hasSuffix("每周二、五"), entry.body)
        XCTAssertEqual(entry.category, ReminderPlan.Category.standard)
        XCTAssertEqual(entry.ack.itemId, "itm_a")
    }

    /// 服务端名单被过点的条目占满时，用本机快照补上后面的。
    func testKnownItemsFillWhatTheServerCutOff() throws {
        let known = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00Z" }
        let closed = try Fixture.item {
            $0.remindAt = "2030-01-01T12:00:00Z"
            $0.status = .done
        }
        let overdue = (1...64).map { upcoming("itm_old\($0)", after: -Double($0)) }
        XCTAssertEqual(ReminderPlan(overdue, workspace: home, known: [known], now: now).entries.map(\.itemId), [known.id])
        XCTAssertTrue(ReminderPlan(overdue, workspace: home, known: [closed], now: now).entries.isEmpty)
        XCTAssertEqual(ReminderPlan([upcoming(known.id, after: 60)], workspace: home, known: [known], now: now).entries.count, 1, "同一条不排两次")
    }

    func testPresetsFollowWorkspaceTimezone() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai"))
        let afternoon = try XCTUnwrap(WireDate.parse("2026-12-30T15:00:00+08:00"))
        let late = try XCTUnwrap(WireDate.parse("2026-12-30T21:00:00+08:00"))
        XCTAssertEqual(ReminderPreset.oneHour.date(from: afternoon, in: zone), afternoon.addingTimeInterval(3600))
        XCTAssertEqual(ReminderPreset.tonight.date(from: afternoon, in: zone), WireDate.parse("2026-12-30T21:00:00+08:00"))
        XCTAssertEqual(ReminderPreset.tonight.date(from: late, in: zone), WireDate.parse("2026-12-31T21:00:00+08:00"))
        XCTAssertEqual(ReminderPreset.tomorrowMorning.date(from: late, in: zone), WireDate.parse("2026-12-31T09:00:00+08:00"))
        XCTAssertEqual(ReminderSnooze.preset(.tomorrowMorning).body, .object(["preset": .string("tomorrow_9am")]))
    }

    func testAssuranceNamesWhoWillRemind() throws {
        let calendar = Calendar.gregorian(in: try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai")))
        let today = try XCTUnwrap(WireDate.parse("2026-12-30T15:00:00+08:00"))
        func text(_ state: String?, phone: Bool, secret: Bool = false) -> String {
            ReminderAssurance.text(remindAt: "2026-12-31T09:00:00+08:00",
                                   delivery: .init(iosScheduled: false, telegramState: state, telegramError: nil),
                                   isOnPhone: phone, isPrivate: secret, now: today, calendar: calendar)
        }
        XCTAssertEqual(text(nil, phone: true), "明天 09:00 · 手机已排好")
        XCTAssertEqual(text(nil, phone: false), "明天 09:00 · Telegram 兜底")
        XCTAssertEqual(text("failed", phone: false), "明天 09:00 · Telegram 发送失败")
        XCTAssertEqual(text(nil, phone: true, secret: true), "明天 09:00 · 手机已排好 · 私密脱敏")
    }

    // MARK: 旧通知的撤回

    func testChangesThatMustWithdrawTheOldNotification() throws {
        let old = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00.000Z" }
        func withdraws(_ change: (inout FolioItem) -> Void) -> Bool {
            var new = old
            change(&new)
            return ReminderPlan.mustWithdraw(from: old, to: new)
        }
        XCTAssertTrue(withdraws { $0.visibility = .restricted })
        XCTAssertTrue(withdraws { $0.listSlug = "private" })
        for status in [ItemStatus.done, .archived, .wontDo] { XCTAssertTrue(withdraws { $0.status = status }) }
        XCTAssertTrue(withdraws { $0.remindAt = "2030-01-01T13:00:00.000Z" })
        XCTAssertTrue(withdraws { $0.remindAt = nil })
        XCTAssertFalse(withdraws { $0.remindAt = "2030-01-01T20:00:00+08:00" }, "同一时刻换了写法")
        XCTAssertFalse(withdraws { $0.bodyMd = "只改了备注" })
    }

    func testNotificationsThatNoLongerMatchAreStale() throws {
        let item = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00.000Z" }
        func isStale(_ remindAt: String, masked: Bool = false, snoozes: [QueuedReminderAction] = [], _ change: (inout FolioItem) -> Void = { _ in }) -> Bool {
            var current = item
            change(&current)
            return ReminderPlan.isStale(remindAt: remindAt, isPrivate: masked, for: current, snoozes: snoozes)
        }
        XCTAssertFalse(isStale("2030-01-01T12:00:00Z"))
        XCTAssertTrue(isStale("2030-01-01T11:00:00Z"))
        XCTAssertTrue(isStale("2030-01-01T12:00:00Z") { $0.status = .done })
        XCTAssertTrue(isStale("2030-01-01T12:00:00Z") { $0.visibility = .restricted }, "标题还是公开时的")
        XCTAssertFalse(isStale("2030-01-01T12:00:00Z", masked: true) { $0.visibility = .restricted })
        let target = try XCTUnwrap(WireDate.parse("2030-01-01T14:00:00Z"))
        let snooze = QueuedReminderAction.snooze(item.id, to: target, workspace: home, sourceRemindAt: item.remindAt, now: now)
        XCTAssertFalse(isStale("2030-01-01T14:00:00Z", snoozes: [snooze]), "推迟还没送到，本机排的那条要留着")
        XCTAssertTrue(isStale("2030-01-01T14:00:00Z", snoozes: [snooze]) { $0.remindAt = "2030-02-01T12:00:00Z" })
    }

    /// 提前撤了通知、改动却没存成时，靠它照原样排回去。
    func testEntryFromLocalItem() throws {
        let item = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00.000Z" }
        let restored = try XCTUnwrap(ReminderPlan.entry(for: item, workspace: home, lists: [], snoozes: [], now: now))
        XCTAssertEqual(restored.title, item.title)
        XCTAssertFalse(restored.isAwaiting)
        var secret = item
        secret.visibility = .restricted
        XCTAssertEqual(ReminderPlan.entry(for: secret, workspace: home, lists: [], snoozes: [], now: now)?.title, ReminderPlan.privateTitle)
        var closed = item
        closed.status = .done
        XCTAssertNil(ReminderPlan.entry(for: closed, workspace: home, lists: [], snoozes: [], now: now))
    }

    // MARK: 工作区

    func testTapsFromAnotherWorkspaceDoNothing() {
        for action in [ReminderTap.Action.open, .done, .oneHour, .tomorrow] {
            XCTAssertEqual(tap(action, in: elsewhere).outcome(in: home, now: now), .ignore)
            XCTAssertEqual(tap(action, in: home).outcome(in: nil, now: now), .ignore, "已经解除配对")
            XCTAssertNotEqual(tap(action, in: home).outcome(in: home, now: now), .ignore)
        }
        XCTAssertEqual(tap(.open).outcome(in: home, now: now), .open("itm_1"))
    }

    func testTapCarriesWhatTheNotificationShowed() {
        guard case .queue(let done) = tap(.done).outcome(in: home, now: now) else { return XCTFail("应当进队列") }
        XCTAssertEqual(done.kind, .complete)
        XCTAssertEqual(done.workspace, home)
        XCTAssertEqual(done.sourceRemindAt, time(0))
        let late = tap(.oneHour)
        guard case .queue(let snooze) = late.outcome(in: home, now: now) else { return XCTFail("应当进队列") }
        XCTAssertEqual(snooze.remindAt, time(3600))
        XCTAssertEqual(late.entry(for: snooze)?.isAwaiting, true)
        XCTAssertEqual(late.entry(for: snooze)?.remindAt, time(3600))
        XCTAssertNil(late.entry(for: done))
    }

    func testIdentifiersAreBoundToTheWorkspace() {
        let mine = ReminderPlan.identifier(for: "itm_1", workspace: home), theirs = ReminderPlan.identifier(for: "itm_1", workspace: elsewhere)
        XCTAssertNotEqual(mine, theirs)
        XCTAssertTrue(mine.hasPrefix(ReminderPlan.prefix) && theirs.hasPrefix(ReminderPlan.prefix), "清空时按前缀找")
        XCTAssertFalse(mine.contains("folio.example.com"), "编号里不写工作区地址")
    }

    // MARK: 推迟和 58 条上限

    func testPendingSnoozeSharesTheCapAndKeepsItsTarget() {
        let items = (1...60).map { upcoming(String(format: "itm_%02d", $0), after: Double($0) * 60) }
        let snooze = QueuedReminderAction.snooze("itm_01", to: now.addingTimeInterval(90), workspace: home, sourceRemindAt: time(60), now: now)
        let plan = ReminderPlan(items, workspace: home, snoozes: [snooze], now: now)
        XCTAssertEqual(plan.entries.count, 58)
        let moved = plan.entries.first { $0.itemId == "itm_01" }
        XCTAssertEqual(moved?.remindAt, time(90), "普通同步不能把它改回原来的时间")
        XCTAssertEqual(moved?.isAwaiting, true)
        XCTAssertEqual(plan.confirmed.count, 57, "服务器还不知道的推迟不报成已排好")
        XCTAssertFalse(plan.confirmed.contains { $0.itemId == "itm_01" })
    }

    func testSnoozeOfAnOverdueReminderIsStillPlanned() {
        let snooze = QueuedReminderAction.snooze("itm_1", to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: time(-60), now: now)
        let plan = ReminderPlan([upcoming("itm_1", after: -60)], workspace: home, snoozes: [snooze], now: now)
        XCTAssertEqual(plan.entries.map(\.remindAt), [time(3600)])
        XCTAssertTrue(plan.confirmed.isEmpty)
    }

    func testServerChangeWinsOverPendingSnooze() {
        let snooze = QueuedReminderAction.snooze("itm_1", to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: time(-60), now: now)
        let plan = ReminderPlan([upcoming("itm_1", after: 7200)], workspace: home, snoozes: [snooze], now: now)
        XCTAssertEqual(plan.entries.map(\.remindAt), [time(7200)])
        XCTAssertEqual(plan.confirmed.count, 1)
    }

    func testLocalPrivacyAndClosureWinOverTheServerList() throws {
        let secret = try Fixture.item { $0.visibility = .restricted }
        let masked = ReminderPlan([upcoming(secret.id, after: 60)], workspace: home, known: [secret], now: now)
        XCTAssertEqual(masked.entries.map(\.title), [ReminderPlan.privateTitle])
        let closed = try Fixture.item { $0.status = .done }
        XCTAssertTrue(ReminderPlan([upcoming(closed.id, after: 60)], workspace: home, known: [closed], now: now).entries.isEmpty)
    }

    func testPlacingOneMoreDropsTheLatest() {
        let scheduled = (1...60).map { entry(String(format: "itm_%02d", $0), after: Double($0) * 60) }
        let added = ReminderPlan.placing(entry("itm_new", after: 30), among: scheduled)
        XCTAssertEqual(added.count, 58)
        XCTAssertEqual(added.first?.itemId, "itm_new")
        XCTAssertFalse(added.contains { $0.itemId == "itm_60" })
        XCTAssertEqual(added.last?.itemId, "itm_57")
        let moved = ReminderPlan.placing(entry("itm_01", after: 90), among: scheduled)
        XCTAssertEqual(moved.count, 58)
        XCTAssertEqual(moved.filter { $0.itemId == "itm_01" }.map(\.remindAt), [time(90)])
        XCTAssertFalse(ReminderPlan.placing(entry("itm_far", after: 99_999), among: scheduled).contains { $0.itemId == "itm_far" })
    }

    // MARK: 通知按钮的离线队列

    func testActionsSurviveReloadAndStayWithTheirWorkspace() throws {
        let mine = QueuedReminderAction.complete("itm_1", workspace: home, sourceRemindAt: nil, now: now)
        let later = QueuedReminderAction.snooze("itm_2", to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: nil,
                                                now: now.addingTimeInterval(1))
        let theirs = QueuedReminderAction.complete("itm_3", workspace: elsewhere, sourceRemindAt: nil, now: now)
        for action in [later, theirs, mine] { try outbox.enqueue(action) }
        let reopened = ReminderActionOutbox(directory: folder)
        XCTAssertEqual(reopened.pending(for: home), [mine, later])
        XCTAssertEqual(reopened.pending(for: elsewhere), [theirs])
    }

    func testOfflineTapIsKeptThenApplied() async throws {
        let item = try Fixture.item()
        let server = ReminderServer(item)
        let action = QueuedReminderAction.complete(item.id, workspace: home, sourceRemindAt: nil, now: now)
        try outbox.enqueue(action)
        await server.fail(.offline)
        let first = await outbox.flush(using: server, workspace: home, now: now)
        XCTAssertEqual(first.stoppedBy, .offline)
        XCTAssertTrue(first.settled.isEmpty, "没送到就不能报成功")
        XCTAssertEqual(outbox.pending(for: home), [action])

        await server.fail(nil)
        let ignored = await outbox.flush(using: server, workspace: elsewhere, now: now)
        XCTAssertTrue(ignored.settled.isEmpty)
        let second = await outbox.flush(using: server, workspace: home, now: now)
        let calls = await server.calls
        XCTAssertEqual(second.settled, [action.id: .applied])
        XCTAssertEqual(calls, ["complete " + item.id])
        XCTAssertTrue(outbox.pending(for: home).isEmpty)
    }

    func testLostReplyDoesNotSnoozeTwice() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let server = ReminderServer(item)
        try outbox.enqueue(.snooze(item.id, to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: item.remindAt, now: now))
        await server.loseNextReply()
        let first = await outbox.flush(using: server, workspace: home, now: now)
        XCTAssertEqual(first.stoppedBy, .offline)
        let second = await outbox.flush(using: server, workspace: home, now: now)
        let calls = await server.calls
        XCTAssertEqual(Array(second.settled.values), [.applied])
        XCTAssertEqual(calls, ["snooze " + item.id])
    }

    func testLateSnoozeNeverOverwritesNewerChanges() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let changes: [@Sendable (inout FolioItem) -> Void] = [
            { $0.remindAt = "2027-02-01T08:00:00.000Z" }, { $0.remindAt = nil }, { $0.status = .done }
        ]
        for change in changes {
            let server = ReminderServer(item)
            await server.edit(change)
            try outbox.enqueue(.snooze(item.id, to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: item.remindAt, now: now))
            let report = await outbox.flush(using: server, workspace: home, now: now)
            let calls = await server.calls
            XCTAssertEqual(report.settled.count, 1)
            XCTAssertNotEqual(report.settled.values.first, .applied)
            XCTAssertEqual(calls, [])
            XCTAssertTrue(outbox.pending(for: home).isEmpty)
        }
    }

    func testExpiredSnoozeIsDropped() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let server = ReminderServer(item)
        try outbox.enqueue(.snooze(item.id, to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: item.remindAt, now: now))
        let report = await outbox.flush(using: server, workspace: home, now: now.addingTimeInterval(7200))
        let calls = await server.calls
        XCTAssertEqual(report.settled.values.first, .dropped("推迟到的时间已经过了"))
        XCTAssertEqual(calls, [])
    }

    /// 离线点了完成，联网前条目又变了，不能拿最新版本硬完成。
    func testLateCompleteNeverClosesAChangedItem() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let changes: [@Sendable (inout FolioItem) -> Void] = [
            { $0.remindAt = "2027-02-01T08:00:00.000Z" }, { $0.remindAt = nil }, { $0.visibility = .restricted }, { $0.status = .archived }
        ]
        for change in changes {
            let server = ReminderServer(item)
            await server.edit(change)
            try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: item.remindAt, now: now))
            let report = await outbox.flush(using: server, workspace: home, now: now)
            let calls = await server.calls
            XCTAssertEqual(report.settled.count, 1)
            XCTAssertNotEqual(report.settled.values.first, .applied, "没执行就不能记成已生效")
            XCTAssertEqual(calls, [])
            XCTAssertTrue(outbox.pending(for: home).isEmpty)
        }
    }

    func testCompleteAcceptsTheSameMomentWrittenDifferently() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T16:00:00+08:00" }
        let server = ReminderServer(item)
        try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: "2027-01-15T08:00:00.000Z", now: now))
        let report = await outbox.flush(using: server, workspace: home, now: now)
        XCTAssertEqual(Array(report.settled.values), [.applied])
    }

    func testConflictWhileCompletingIsCheckedAgain() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let harmless = ReminderServer(item)
        await harmless.interruptNextWrite { $0.bodyMd = "别处加了备注" }
        try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: item.remindAt, now: now))
        let first = await outbox.flush(using: harmless, workspace: home, now: now)
        XCTAssertEqual(Array(first.settled.values), [.applied])

        let moved = ReminderServer(item)
        await moved.interruptNextWrite { $0.remindAt = "2027-02-01T08:00:00.000Z" }
        try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: item.remindAt, now: now))
        let second = await outbox.flush(using: moved, workspace: home, now: now)
        let calls = await moved.calls
        XCTAssertEqual(Array(second.settled.values), [.dropped("提醒时间在别处改过")])
        XCTAssertEqual(calls, [])
    }

    // MARK: 离线连续推迟

    /// 八点的提醒推到九点，九点又推到十点，全程没网。
    func testTwoOfflineSnoozesBecomeOne() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let nine = now.addingTimeInterval(3600), ten = now.addingTimeInterval(7200)
        try outbox.enqueue(.snooze(item.id, to: nine, workspace: home, sourceRemindAt: item.remindAt, now: now))
        try outbox.enqueue(.snooze(item.id, to: ten, workspace: home, sourceRemindAt: WireDate.string(from: nine), now: nine))
        let waiting = outbox.pending(for: home)
        XCTAssertEqual(waiting.count, 1)
        XCTAssertEqual(waiting.first?.sourceRemindAt, item.remindAt, "服务器上还是八点")
        XCTAssertEqual(waiting.first?.remindAt, WireDate.string(from: ten))

        let server = ReminderServer(item)
        let report = await outbox.flush(using: server, workspace: home, now: nine)
        let saved = try await server.item(item.id), calls = await server.calls
        XCTAssertEqual(Array(report.settled.values), [.applied])
        XCTAssertEqual(calls, ["snooze " + item.id])
        XCTAssertEqual(WireDate.parse(saved.remindAt), ten)
    }

    /// 第一次推迟其实送到了，只是没等到回应，服务器已经停在九点。
    func testSecondSnoozeSurvivesALostReply() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let nine = now.addingTimeInterval(3600), ten = now.addingTimeInterval(7200)
        let server = ReminderServer(item)
        try outbox.enqueue(.snooze(item.id, to: nine, workspace: home, sourceRemindAt: item.remindAt, now: now))
        await server.loseNextReply()
        _ = await outbox.flush(using: server, workspace: home, now: now)
        try outbox.enqueue(.snooze(item.id, to: ten, workspace: home, sourceRemindAt: WireDate.string(from: nine), now: nine))
        let report = await outbox.flush(using: server, workspace: home, now: nine)
        let saved = try await server.item(item.id)
        XCTAssertEqual(Array(report.settled.values), [.applied])
        XCTAssertEqual(WireDate.parse(saved.remindAt), ten)
    }

    func testCompleteAfterOfflineSnoozeStillApplies() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let nine = now.addingTimeInterval(3600)
        try outbox.enqueue(.snooze(item.id, to: nine, workspace: home, sourceRemindAt: item.remindAt, now: now))
        try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: WireDate.string(from: nine), now: nine))
        let server = ReminderServer(item)
        let report = await outbox.flush(using: server, workspace: home, now: nine)
        let calls = await server.calls
        XCTAssertEqual(Array(report.settled.values), [.applied])
        XCTAssertEqual(calls, ["complete " + item.id])
    }

    func testSnoozesOfOtherItemsAndWorkspacesStaySeparate() throws {
        for (id, workspace) in [("itm_1", home), ("itm_2", home), ("itm_1", elsewhere)] {
            try outbox.enqueue(.snooze(id, to: now.addingTimeInterval(3600), workspace: workspace, sourceRemindAt: time(0), now: now))
        }
        XCTAssertEqual(Set(outbox.pending(for: home).map(\.itemId)), ["itm_1", "itm_2"])
        XCTAssertEqual(outbox.pending(for: elsewhere).count, 1)
    }

    // MARK: 审计回归

    func testSubSecondRescheduleRejectsStaleOfflineComplete() async throws {
        XCTAssertFalse(QueuedReminderAction.isSame("2027-01-15T08:00:00.000Z", "2027-01-15T08:00:00.900Z"))
        XCTAssertTrue(QueuedReminderAction.isSame("2027-01-15T08:00:00.000Z", "2027-01-15T16:00:00+08:00"))
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.900Z" }
        let server = ReminderServer(item)
        try outbox.enqueue(.complete(item.id, workspace: home, sourceRemindAt: "2027-01-15T08:00:00.000Z", now: now))
        let report = await outbox.flush(using: server, workspace: home, now: now)
        let calls = await server.calls
        XCTAssertEqual(Array(report.settled.values), [.dropped("提醒时间在别处改过")])
        XCTAssertEqual(calls, [])
    }

    func testConflictWhileSnoozingDropsStaleActionInsteadOfOverwriting() async throws {
        let item = try Fixture.item { $0.remindAt = "2027-01-15T08:00:00.000Z" }
        let server = ReminderServer(item)
        await server.interruptNextWrite { $0.remindAt = "2027-01-15T11:00:00.000Z" }
        try outbox.enqueue(.snooze(item.id, to: now.addingTimeInterval(3600), workspace: home, sourceRemindAt: item.remindAt, now: now))
        let report = await outbox.flush(using: server, workspace: home, now: now)
        let saved = try await server.item(item.id), calls = await server.calls
        XCTAssertEqual(Array(report.settled.values), [.dropped("提醒时间在别处改过")])
        XCTAssertEqual(calls, [])
        XCTAssertEqual(saved.remindAt, "2027-01-15T11:00:00.000Z")
    }

    func testMayRestoreRefusesAmbiguousErrorsAndPrivacySwitches() {
        var makePrivate = ItemPatch()
        makePrivate[.visibility] = .string("private")
        XCTAssertFalse(ReminderPlan.mayRestore(patch: makePrivate, after: FolioAPIError.offline))
        XCTAssertFalse(ReminderPlan.mayRestore(patch: makePrivate, after: FolioAPIError.server(status: 400, type: "validation_error", message: "")))

        var movePrivate = ItemPatch()
        movePrivate[.listSlug] = .string("private")
        XCTAssertFalse(ReminderPlan.mayRestore(patch: movePrivate, after: FolioAPIError.server(status: 400, type: "validation_error", message: "")))

        let close = ItemPatch(status: .done)
        XCTAssertFalse(ReminderPlan.mayRestore(patch: close, after: FolioAPIError.offline))
        XCTAssertFalse(ReminderPlan.mayRestore(patch: close, after: FolioAPIError.server(status: 503, type: "internal_error", message: "")))
        XCTAssertFalse(ReminderPlan.mayRestore(patch: close, after: FolioAPIError.server(status: 412, type: "etag_mismatch", message: "")))
        XCTAssertFalse(ReminderPlan.mayRestore(patch: close, after: FolioAPIError.server(status: 404, type: "not_found", message: "")))
        XCTAssertTrue(ReminderPlan.mayRestore(patch: close, after: FolioAPIError.server(status: 400, type: "validation_error", message: "")))
    }

    func testWidgetCompletionWithdrawsLocalReminder() async throws {
        actor WidgetEditor: ItemEditing {
            var stored: FolioItem
            init(_ item: FolioItem) { stored = item }
            func item(_ id: String) async throws -> FolioItem { stored }
            func updateItem(_ id: String, patch: ItemPatch, etag: String) async throws -> FolioItem {
                if patch[.status] == .string("done") { stored.status = .done }
                return stored
            }
        }
        final class Box { var ids: [String] = [] }
        let item = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00.000Z" }
        let box = Box()
        let updated = try await HeadlessActions.completeFromWidget(done: true, itemId: item.id, workspace: home,
                                                                   using: WidgetEditor(item)) { box.ids.append($0) }
        XCTAssertEqual(updated.status, .done)
        XCTAssertEqual(box.ids, [ReminderPlan.identifier(for: item.id, workspace: home)])
    }

    func testEntriesKeepingPreservedRespectsSixtyCap() {
        let items = (1...60).map { entry(String(format: "itm_%02d", $0), after: Double($0) * 60) }
        let kept = ReminderPlan.entriesKeepingPreserved(from: items, excludedItemIds: ["itm_01"], preservedCount: 2)
        XCTAssertEqual(kept.count, 56)
        XCTAssertFalse(kept.contains { $0.itemId == "itm_01" })
        XCTAssertEqual(kept.first?.itemId, "itm_02")
    }

    func testUnverifiedItemIsNotResurrectedFromTruncatedKnownFallback() throws {
        let known = try Fixture.item { $0.remindAt = "2030-01-01T12:00:00Z" }
        let overdue = (1...64).map { upcoming("itm_old\($0)", after: -Double($0)) }
        let plan = ReminderPlan(overdue, workspace: home, known: [known], excludedFromFallback: [known.id], now: now)
        XCTAssertTrue(plan.entries.isEmpty, "超时撤回后未核实的条目绝不能从旧快照补排")
    }

    func testMatchesNotificationIgnoresAwaitingFlag() {
        var awaiting = entry("itm_1", after: 600)
        awaiting.isAwaiting = true
        let roundTripped = entry("itm_1", after: 600)
        let moved = entry("itm_1", after: 1200)
        XCTAssertTrue(awaiting.matchesNotification(roundTripped))
        XCTAssertFalse(awaiting.matchesNotification(moved))
    }
}
