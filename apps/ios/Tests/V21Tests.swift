import Foundation
import UserNotifications
import XCTest
@testable import Folio

final class V21Tests: XCTestCase {
    private let workspace = "https://workspace.example"
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func settings() throws -> WorkspaceSettings {
        try Fixture.decode(WorkspaceSnapshot.self, "snapshot").settings
    }

    private func item(_ id: String, title: String) throws -> FolioItem {
        let source = try Fixture.item()
        let data = try JSONEncoder().encode(source)
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        object["id"] = id
        object["title"] = title
        return try JSONDecoder().decode(FolioItem.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func testOldCacheDefaultsAndUnknownValues() throws {
        let settings = try settings()
        XCTAssertEqual(settings.startClock, "11:00")
        XCTAssertEqual(settings.eveningClock, "21:00")
        XCTAssertTrue(settings.morningEnabled && settings.eveningEnabled)
        XCTAssertEqual(settings.channel, .both)
        XCTAssertEqual(try Fixture.item().remindTier, .standard)
        let unknown = Data(#""later""#.utf8)
        XCTAssertEqual(try JSONDecoder().decode(RemindTier.self, from: unknown), .standard)
        XCTAssertEqual(try JSONDecoder().decode(BriefingChannel.self, from: unknown), .both)
        XCTAssertEqual(try JSONDecoder().decode(WriteMode.self, from: unknown), .readOnly)
    }

    func testDirectFullRoundTripAndTokenPatch() throws {
        let data = Data(#""direct_full""#.utf8)
        let mode = try JSONDecoder().decode(WriteMode.self, from: data)
        XCTAssertEqual(mode, .directFull)
        XCTAssertEqual(mode.label, "全权直写")
        XCTAssertEqual(try JSONEncoder().encode(mode), data)
        XCTAssertEqual(WriteMode.allCases.map(\.rawValue), ["direct_full", "direct_safe", "propose_only", "read_only"])
        let preset = try XCTUnwrap(TokenPreset.all.first { $0.writeMode == mode })
        XCTAssertTrue(preset.scopes.isDisjoint(with: AgentScope.billing))
        struct Reply: Decodable { let tokens: [CapabilityTokenRecord] }
        let tokens = try Fixture.decode(Reply.self, "tokens").tokens
        let agent = try XCTUnwrap(tokens.first { $0.kind == .agt })
        var draft = TokenDraft(agent)
        draft.adopt(preset)
        XCTAssertEqual(draft.changes(from: agent)["writeMode"], .string("direct_full"))
    }

    func testTierRebaseAndConflictResolution() throws {
        var item = try Fixture.item()
        var draft = ItemDraft(item)
        draft.remindTier = .alarm
        XCTAssertEqual(draft.patch.fields, ["remindTier": .string("alarm")])
        item.remindTier = .passive
        XCTAssertEqual(draft.rebase(onto: item), [.remindTier])
        XCTAssertEqual(draft.remindTier, .alarm)
        draft.acceptTheirs([.remindTier])
        XCTAssertFalse(draft.isDirty)
        XCTAssertEqual(draft.remindTier, .passive)
        let data = try JSONEncoder().encode(item)
        XCTAssertEqual(try JSONDecoder().decode(FolioItem.self, from: data).remindTier, .passive)
    }

    func testNextStartUsesTodayAtHalfPastTwo() throws {
        var settings = try settings()
        let early = try XCTUnwrap(WireDate.parse("2027-01-01T02:30:00+08:00"))
        let start = try XCTUnwrap(WireDate.parse("2027-01-01T11:00:00+08:00"))
        XCTAssertEqual(ReminderPreset.nextStart.date(from: early, in: settings.zone, settings: settings), start)
        XCTAssertEqual(ReminderPreset.nextStart.date(from: start, in: settings.zone, settings: settings),
                       WireDate.parse("2027-01-02T11:00:00+08:00"))
        settings.dayStartTime = "08:45"
        settings.eveningTime = "23:15"
        XCTAssertEqual(ReminderPreset.nextStart.label(settings: settings), "下次开盘 08:45")
        XCTAssertEqual(ReminderPreset.nextStart.date(from: early, in: settings.zone, settings: settings),
                       WireDate.parse("2027-01-01T08:45:00+08:00"))
        XCTAssertEqual(ReminderPreset.tonight.date(from: early, in: settings.zone, settings: settings),
                       WireDate.parse("2027-01-01T23:15:00+08:00"))
        XCTAssertEqual(ReminderPreset.fifteenMin.date(from: early, in: settings.zone), early.addingTimeInterval(900))
    }

    func testNotificationActionsKeepLegacyTomorrowAndDynamicStartDistinct() throws {
        let early = try XCTUnwrap(WireDate.parse("2027-01-01T02:30:00+08:00"))
        let entry = ReminderPlan.Entry(workspace: workspace, itemId: "a", remindAt: WireDate.string(from: early),
                                       date: early, title: "甲", body: "", isPrivate: false, tier: .passive)
        let shown = ReminderCenter.Pending(entry, zone: "Asia/Shanghai")
        func target(_ action: ReminderTap.Action) -> Date? {
            let tap = ReminderTap(action: action, shown: shown)
            guard case .queue(let queued) = tap.outcome(in: workspace, now: early, dayStartTime: "10:15") else { return nil }
            XCTAssertEqual(tap.entry(for: queued)?.tier, .passive)
            return WireDate.parse(queued.remindAt)
        }
        XCTAssertEqual(target(.fifteenMin), early.addingTimeInterval(900))
        XCTAssertEqual(target(.nextStart), WireDate.parse("2027-01-01T10:15:00+08:00"))
        XCTAssertEqual(target(.tomorrow), WireDate.parse("2027-01-02T09:00:00+08:00"))
    }

    func testUpcomingIncludesTierAndMasksFirstStep() throws {
        let sample = """
        {"id":"a","title":"公开标题","visibility":"standard","remindAt":"2099-01-01T01:00:00Z",
        "listSlug":"inbox","etag":"v1","deliverySummary":{"iosScheduled":false},"remindTier":"alarm","firstStep":"步骤"}
        """
        let row = try JSONDecoder().decode(UpcomingReminderItem.self, from: Data(sample.utf8))
        let normal = try XCTUnwrap(ReminderPlan([row], workspace: workspace, now: now).entries.first)
        XCTAssertEqual(normal.tier, .alarm)
        XCTAssertEqual(normal.firstStep, "步骤")
        let masked = try XCTUnwrap(ReminderPlan([row], workspace: workspace, sealed: ["a"], now: now).entries.first)
        XCTAssertEqual(masked.title, ReminderPlan.privateTitle)
        XCTAssertNil(masked.firstStep)
        XCTAssertTrue(masked.isPrivate)
    }

    func testAlarmAssuranceDoesNotTreatRemoteAckAsLocalSuccess() {
        let time = WireDate.string(from: now.addingTimeInterval(600))
        func label(_ phone: Bool, _ alarm: Bool) -> String {
            ReminderAssurance.text(remindAt: time, delivery: .init(iosScheduled: true, telegramState: nil, telegramError: nil),
                                   isOnPhone: phone, isPrivate: false, tier: .alarm, alarmScheduled: alarm, now: now)
        }
        XCTAssertTrue(label(true, true).contains("闹钟已排好"))
        XCTAssertTrue(label(true, false).contains("降级为普通提醒"))
        XCTAssertTrue(label(false, false).contains("本机未排好"))
    }

    func testTierPlanningAndNotificationRoundTrip() throws {
        let date = WireDate.string(from: now.addingTimeInterval(3600))
        for tier in RemindTier.allCases {
            let item = try Fixture.item { $0.remindAt = date; $0.remindTier = tier }
            let entry = try XCTUnwrap(ReminderPlan.entry(for: item, workspace: workspace, lists: [], snoozes: [], now: now))
            XCTAssertEqual(entry.tier, tier)
            XCTAssertEqual(entry.interruptionLevel, tier == .passive ? .passive : .active)
            XCTAssertEqual(ReminderCenter.Pending(entry, zone: "UTC").entry?.tier, tier)
            let secret = try Fixture.item { $0.remindAt = date; $0.remindTier = tier; $0.visibility = .restricted }
            let masked = try XCTUnwrap(ReminderPlan.entry(for: secret, workspace: workspace, lists: [], snoozes: [], now: now))
            XCTAssertEqual(masked.title, ReminderPlan.privateTitle)
            XCTAssertTrue(masked.body.isEmpty)
            XCTAssertNil(masked.firstStep)
            XCTAssertEqual(masked.tier, tier)
        }
    }

    func testAlarmMetadataAndStableIdentity() throws {
        #if canImport(AlarmKit)
        let date = now.addingTimeInterval(60)
        let time = WireDate.string(from: date)
        let unsafe = ReminderPlan.Entry(workspace: workspace, itemId: "one", remindAt: time, date: date, title: "私人标题",
                                        body: "", isPrivate: true, tier: .alarm, firstStep: "私人步骤")
        let metadata = FolioAlarmMetadata(unsafe)
        XCTAssertEqual(metadata.title, "私密提醒")
        XCTAssertNil(metadata.firstStep)
        let id = FolioAlarmMetadata.identifier(workspace: workspace, itemId: "one", remindAt: time)
        XCTAssertEqual(id, FolioAlarmMetadata.identifier(workspace: workspace, itemId: "one", remindAt: time))
        XCTAssertNotEqual(id, FolioAlarmMetadata.identifier(workspace: "another", itemId: "one", remindAt: time))
        XCTAssertNotEqual(id, FolioAlarmMetadata.identifier(workspace: workspace, itemId: "two", remindAt: time))
        XCTAssertNotEqual(id, FolioAlarmMetadata.identifier(workspace: workspace, itemId: "one", remindAt: "later"))
        #endif
    }

    func testPrivateItemRejectedInReminderActionOutbox() throws {
        var item = try Fixture.item { $0.remindAt = WireDate.string(from: now); $0.remindTier = .alarm }
        let action = QueuedReminderAction.complete(item.id, workspace: workspace, sourceRemindAt: item.remindAt, now: now)
        XCTAssertNil(action.settled(by: item, now: now))
        item.visibility = .restricted
        XCTAssertNotNil(action.settled(by: item, now: now))
    }

    func testPassiveReminderAssuranceNeverClaimsTelegramFallback() {
        let time = WireDate.string(from: now.addingTimeInterval(600))
        let off = ReminderAssurance.text(remindAt: time, delivery: nil, isOnPhone: false, isPrivate: false,
                                         tier: .passive, alarmScheduled: false, now: now)
        XCTAssertFalse(off.contains("Telegram"))
        XCTAssertTrue(off.contains("手机通知未开启"))
        let on = ReminderAssurance.text(remindAt: time, delivery: nil, isOnPhone: true, isPrivate: true,
                                        tier: .passive, alarmScheduled: false, now: now)
        XCTAssertTrue(on.contains("静默已排好"))
        XCTAssertTrue(on.contains("私密脱敏"))
    }

    func testPreservedSnoozingAlarmAckKeepsTelegramDeferred() throws {
        let sample = """
        {"id":"a","title":"吃药","visibility":"standard","remindAt":"2027-01-01T01:00:00Z",
        "listSlug":"inbox","etag":"v1","deliverySummary":{"iosScheduled":true},"remindTier":"alarm","firstStep":null}
        """
        let row = try JSONDecoder().decode(UpcomingReminderItem.self, from: Data(sample.utf8))
        let ack = AlarmScheduler.preservedAck(recordItem: "a", recordTime: "2027-01-01T01:00:00.000Z",
                                              masked: false, upcoming: ["a": row], withdrawn: [])
        XCTAssertEqual(ack, ReminderAck(itemId: "a", remindAt: "2027-01-01T01:00:00Z"))
        XCTAssertNil(AlarmScheduler.preservedAck(recordItem: "a", recordTime: "2027-01-01T01:00:00.000Z",
                                                 masked: false, upcoming: ["a": row], withdrawn: ["a"]))
    }

    func testMayRestoreRejectsMovingToAiHiddenList() throws {
        let baseList = try XCTUnwrap(Fixture.decode(WorkspaceSnapshot.self, "snapshot").lists.first)
        let data = try JSONEncoder().encode(baseList)
        var obj = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        obj["slug"] = "secret-list"
        obj["aiHidden"] = true
        let hidden = try JSONDecoder().decode(ListBucket.self, from: JSONSerialization.data(withJSONObject: obj))
        let error = FolioAPIError.server(status: 422, type: "invalid", message: "bad")
        var moveHidden = ItemPatch()
        moveHidden[.listSlug] = .string("secret-list")
        var moveInbox = ItemPatch()
        moveInbox[.listSlug] = .string("inbox")
        XCTAssertFalse(ReminderPlan.mayRestore(patch: moveHidden, after: error, lists: [hidden]))
        XCTAssertTrue(ReminderPlan.mayRestore(patch: moveInbox, after: error, lists: [hidden]))
    }

    func testPinHidesPrivateContentAndTargetWithoutTimer() throws {
        var item = try Fixture.item { $0.remindAt = "2027-01-01T02:48:00Z" }
        let pin = FocusController.Session.pinned(item, workspace: workspace, zone: .gmt)
        XCTAssertTrue(pin.isPinnedOnly)
        XCTAssertFalse(pin.clock.isRunning)
        XCTAssertEqual(pin.targetClock, "02:48")
        item.visibility = .restricted
        let masked = pin.verified(against: item)
        XCTAssertEqual(masked.title, "私密事项")
        XCTAssertNil(masked.firstStep)
        XCTAssertNil(masked.targetClock)
        XCTAssertEqual(masked.id, pin.id)
    }

    func testPinCyclesOnlyThroughOtherOpenPublicTasks() throws {
        let a = try item("a", title: "甲")
        var b = try item("b", title: "乙")
        b.visibility = .restricted
        var c = try item("c", title: "丙")
        c.status = .done
        let d = try item("d", title: "丁")
        let tasks = [a, b, c, d]
        XCTAssertEqual(FocusController.Session.nextPublic(after: "a", items: tasks, sealed: [])?.id, "d")
        XCTAssertEqual(FocusController.Session.nextPublic(after: "d", items: tasks, sealed: [])?.id, "a")
        XCTAssertNil(FocusController.Session.nextPublic(after: "a", items: tasks, sealed: ["d"]))
    }

    func testLegacyFocusStateStillDecodes() throws {
        let state = FolioFocusAttributes.ContentState(title: "标题", firstStep: nil, clock: FocusClock(minutes: 25), isDone: false)
        let data = try JSONEncoder().encode(state)
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        old["isPinnedOnly"] = nil
        let decoded = try JSONDecoder().decode(FolioFocusAttributes.ContentState.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertFalse(decoded.isPinnedOnly)
        XCTAssertNil(decoded.targetClock)
    }

    func testBriefingsLimitTitlesAndHidePrivateContent() throws {
        var settings = try settings()
        var secret = try item("s", title: "私人内容")
        secret.visibility = .restricted
        let tasks = try [item("a", title: "甲"), secret, item("b", title: "乙"), item("c", title: "丙")]
        let plan = BriefingPlan.upcoming(workspace: workspace, settings: settings, items: tasks, sealed: [], now: now)
        XCTAssertEqual(plan.map(\.id), BriefingPlan.ids(workspace: workspace))
        XCTAssertEqual(plan.count, 2)
        for entry in plan {
            XCTAssertTrue(entry.isPassive)
            XCTAssertEqual(entry.body, "甲 · 乙 · 私密 1 项")
            XCTAssertGreaterThan(entry.date, now)
        }
        settings.briefingChannel = .ios
        settings.eveningBriefingEnabled = false
        let morning = BriefingPlan.upcoming(workspace: workspace, settings: settings, items: tasks, sealed: ["a"], now: now)
        XCTAssertEqual(morning.map(\.isPassive), [false])
        XCTAssertEqual(morning.first?.body, "乙 · 丙 · 私密 2 项")
    }

    func testBriefingsSkipEmptyDisabledAndFutureDays() throws {
        var settings = try settings()
        var task = try Fixture.item { $0.horizon = .soon; $0.hardDeadlineAt = "2099-01-01" }
        func plan() -> [BriefingPlan] {
            BriefingPlan.upcoming(workspace: workspace, settings: settings, items: [task], sealed: [], now: now)
        }
        XCTAssertTrue(plan().isEmpty)
        task.hardDeadlineAt = "2020-01-01"
        XCTAssertEqual(plan().count, 2)
        task.status = .done
        XCTAssertTrue(plan().isEmpty)
        task.status = .open
        settings.briefingChannel = .off
        XCTAssertTrue(plan().isEmpty)
        settings.briefingChannel = .telegram
        XCTAssertTrue(plan().isEmpty)
    }

    func testBriefingAndSettingsRoutes() async throws {
        let data = try Fixture.data("snapshot")
        let api = StubServer.api { request in
            if request.httpMethod == "PATCH" { return .init(data: data) }
            return .init(data: Data(#"{"ok":true}"#.utf8))
        }
        _ = try await api.updateSettings(["dayStartTime": .string("09:30")])
        try await api.sendTestBriefing(kind: "morning")
        let requests = StubServer.requests(for: api)
        XCTAssertEqual(requests.map(\.httpMethod), ["PATCH", "POST"])
        XCTAssertEqual(requests.map { $0.url?.path }, ["/api/v1/settings", "/api/v1/push/briefing/test"])
    }

    func testPushHistoryAndRhythmDecode() throws {
        let data = Data("""
        {"telegramConfigured":true,"telegramChatBound":true,"webhookConfigured":false,"recentDeliveries":[],
         "rhythm":{"dayStartTime":"09:30","eveningTime":"22:10","morningBriefingEnabled":true,
         "eveningBriefingEnabled":false,"briefingChannel":"ios"},
         "recentBriefings":[{"workspaceDate":"2027-01-01","kind":"morning","channel":"telegram",
         "state":"sent","attempts":1,"lastError":null,"updatedAt":"2027-01-01T11:00:00Z"}]}
        """.utf8)
        let status = try JSONDecoder().decode(PushStatusResponse.self, from: data)
        XCTAssertEqual(status.rhythm?.dayStartTime, "09:30")
        XCTAssertEqual(status.rhythm?.briefingChannel, .ios)
        XCTAssertEqual(status.recentBriefings?.first?.state, "sent")
    }

    func testInterruptedDownloadResumesWithNewestData() async throws {
        let point = ResumePoint()
        let key = ResumePoint.Key(server: try XCTUnwrap(URL(string: workspace)), token: "test", sha256: "one")
        let (ticket, saved) = try point.begin(key)
        var waits: [Int] = [], attempts: [Data?] = []
        try await PackageRetry.run(point: point, ticket: ticket, saved: saved, wait: { waits.append($0) }) { data in
            attempts.append(data)
            if attempts.count <= 3 {
                point.keep(Data([UInt8(attempts.count)]), ticket: ticket)
                throw URLError(.networkConnectionLost)
            }
        }
        XCTAssertEqual(attempts, [nil, Data([1]), Data([2]), Data([3])])
        XCTAssertEqual(waits, [1, 2, 4])
        XCTAssertNil(try point.saved(ticket: ticket))
    }

    func testInterruptedDownloadStopsAtLimitAndRejectsOldEpoch() async throws {
        let point = ResumePoint()
        let key = ResumePoint.Key(server: try XCTUnwrap(URL(string: workspace)), token: "test", sha256: "one")
        let (ticket, _) = try point.begin(key)
        var attempts = 0
        do {
            try await PackageRetry.run(point: point, ticket: ticket, saved: Data([1]), wait: { _ in }) { _ in
                attempts += 1
                throw URLError(.timedOut)
            }
            XCTFail("重试次数超限")
        } catch { XCTAssertEqual(error as? UpdateFailure, .interrupted) }
        XCTAssertEqual(attempts, 4)
        do {
            try await PackageRetry.run(point: point, ticket: ticket, saved: Data([1]), wait: { _ in point.clear() }) { _ in
                attempts += 1
                throw URLError(.networkConnectionLost)
            }
            XCTFail("工作区已切换")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(attempts, 5)
    }

    func testCancellationDuringRetryDoesNotStartAnotherTransfer() async throws {
        let point = ResumePoint()
        let key = ResumePoint.Key(server: try XCTUnwrap(URL(string: workspace)), token: "test", sha256: "one")
        let (ticket, _) = try point.begin(key)
        var attempts = 0
        do {
            try await PackageRetry.run(point: point, ticket: ticket, saved: nil, wait: { _ in throw CancellationError() }) { _ in
                attempts += 1
                point.keep(Data([7]), ticket: ticket)
                throw URLError(.networkConnectionLost)
            }
            XCTFail("取消后不应继续")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(attempts, 1)
        XCTAssertEqual(try point.saved(ticket: ticket), Data([7]))
        XCTAssertFalse(PackageRetry.canRetry(.cancelled))
        XCTAssertFalse(PackageRetry.canRetry(.badServerResponse))
    }

    @MainActor
    func testProgressCannotResetDuringResumeOrVerification() {
        let progress = PackageProgress()
        XCTAssertTrue(progress.accept(.init(receivedBytes: 20, totalBytes: 100)))
        XCTAssertFalse(progress.accept(.init(receivedBytes: 0, totalBytes: 100)))
        XCTAssertTrue(progress.accept(.init(receivedBytes: 100, totalBytes: 100, isVerifying: true)))
        XCTAssertFalse(progress.accept(.init(receivedBytes: 100, totalBytes: 100)))
    }
}
