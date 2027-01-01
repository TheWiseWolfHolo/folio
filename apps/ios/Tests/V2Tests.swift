import Foundation
import XCTest
@testable import Folio

final class V2Tests: XCTestCase {
    private struct Replies: Decodable {
        struct Groups: Decodable { let groups: [ListGroup] }
        struct Updated: Decodable { let group: ListGroup }
        struct Deleted: Decodable { let deleted: Bool }

        let snapshot: WorkspaceSnapshot
        let agenda: AgendaResponse
        let billing: BillingSummaryResponse
        let renewed: RenewResponse
        let renewedLast: RenewResponse
        let groups: Groups
        let groupPatched: Updated
        let reordered: ListOrder
        let groupDeleted: Deleted
        let search: SearchResult
    }

    private func replies() throws -> Replies { try Fixture.decode(Replies.self, "v2") }

    private func item(_ title: String, in snapshot: WorkspaceSnapshot) throws -> FolioItem {
        try XCTUnwrap(snapshot.allItems.first { $0.title == title })
    }

    func testSnapshotAndTodayReasons() throws {
        let snapshot = try replies().snapshot
        XCTAssertEqual(snapshot.rev, 14)
        XCTAssertEqual(snapshot.workspaceDate, "2026-12-30")
        XCTAssertEqual(snapshot.nextDayAt, "2026-12-30T16:00:00.000Z")
        XCTAssertEqual(snapshot.settings.timezone, "Asia/Shanghai")
        XCTAssertEqual(snapshot.allItems.count, 8)
        XCTAssertEqual(snapshot.dueTodayItems?.map(\.title), ["私人诊所年费", "续域名", "取快递"])
        let reasons = try XCTUnwrap(snapshot.todayReasonsById)
        XCTAssertEqual(reasons.count, 4)
        for (title, reason) in ["今天要做的": TodayReason.planned, "续域名": .dueToday, "私人诊所年费": .duePast, "取快递": .reminderToday] {
            let row = try item(title, in: snapshot)
            XCTAssertEqual(reasons[row.id], [reason])
        }
        XCTAssertEqual(TodayReason.main([.planned, .reminderToday, .dueToday]), .dueToday)
    }

    func testLegacySnapshotOmitsNewFields() throws {
        let snapshot = try Fixture.decode(WorkspaceSnapshot.self, "snapshot")
        XCTAssertNil(snapshot.workspaceDate)
        XCTAssertNil(snapshot.nextDayAt)
        XCTAssertNil(snapshot.todayReasonsById)
        XCTAssertNil(snapshot.dueTodayItems)
        XCTAssertNil(snapshot.listGroups)
        XCTAssertTrue(snapshot.allItems.allSatisfy { $0.schedule == nil && $0.billing == nil })
        XCTAssertTrue(TodayPlan.due(snapshot, among: snapshot.mergedItems()).isEmpty)
        XCTAssertEqual(ListDirectory(lists: snapshot.lists, groups: []).loose, snapshot.lists.filter { !$0.isArchived })
    }

    func testGroupsAndReorderWireFormat() throws {
        let data = try replies()
        let groups = try XCTUnwrap(data.snapshot.listGroups)
        XCTAssertEqual(groups, data.groups.groups)
        XCTAssertEqual(groups.map(\.name), ["生活", "工作"])
        let first = try XCTUnwrap(groups.first)
        XCTAssertEqual(first.createdAt, "2026-12-30T04:00:00.016Z")
        XCTAssertEqual(data.groupPatched.group.id, first.id)
        XCTAssertEqual(data.groupPatched.group.version, 2)
        XCTAssertEqual(data.reordered.groups.map(\.name), ["工作", "日子"])
        XCTAssertTrue(data.groupDeleted.deleted)
        let directory = ListDirectory(lists: data.snapshot.lists, groups: groups)
        XCTAssertEqual(directory.shelves.map { $0.lists.map(\.slug) }, [["health"], ["deploy"]])
        let order = ListReorder(groupIds: groups.reversed().map(\.id), moves: [.init(slug: "deploy", groupId: nil)])
        XCTAssertEqual(order.applied(to: groups).map(\.id), data.reordered.groups.map(\.id))
        XCTAssertNil(order.applied(to: data.snapshot.lists).first { $0.slug == "deploy" }?.groupId)
        XCTAssertEqual(order.body, .object([
            "orderedGroupIds": .array(order.groupIds.map(JSONValue.string)),
            "moves": .array([.object(["slug": .string("deploy"), "groupId": .null])])
        ]))
        XCTAssertTrue(data.search.items.isEmpty)
    }

    func testScheduleAndBillingDecodeWithoutLosingPrecision() throws {
        let snapshot = try replies().snapshot
        let server = try item("云服务器", in: snapshot)
        XCTAssertEqual(server.schedule, ItemSchedule(basis: .deadline, anchorDate: "2026-12-30", timeZone: "Asia/Shanghai",
                                                    leadDays: nil, reminderLocalTime: nil, surfaceMode: .forecastOnly))
        XCTAssertEqual(server.billing, ItemBilling(amount: "12.3456", currency: "USD", paymentAlias: "储蓄卡", settle: .auto, mode: .forecastOnly))
        XCTAssertTrue(server.isForecastOnly)
        XCTAssertEqual(FolioItem.quietCharges(snapshot.allItems, shown: [], today: "2026-12-30", zone: snapshot.settings.zone), 1)
        let encoded = try JSONEncoder().encode(server)
        XCTAssertEqual(try JSONDecoder().decode(FolioItem.self, from: encoded), server)
    }

    func testAgendaKeepsProjectedOccurrencesSeparate() throws {
        let data = try replies(), agenda = data.agenda
        XCTAssertEqual(agenda.workspaceDate, data.snapshot.workspaceDate)
        XCTAssertEqual(agenda.nextDayAt, data.snapshot.nextDayAt)
        XCTAssertEqual(agenda.windowDays, 90)
        XCTAssertEqual(agenda.windowEndDate, "2027-03-31")
        XCTAssertEqual(agenda.todayItems.map(\.id), data.snapshot.todayItems.map(\.id))
        XCTAssertEqual(agenda.dueTodayItems.map(\.id), data.snapshot.dueTodayItems?.map(\.id))
        XCTAssertEqual(agenda.todayReasonsById, data.snapshot.todayReasonsById)
        let overdue = try ["私人诊所年费", "取快递"].map { try item($0, in: data.snapshot).id }
        XCTAssertEqual(agenda.overdueItems.map(\.id), overdue)
        let timeline = Upcoming(agenda: agenda, items: data.snapshot.mergedItems(), today: agenda.workspaceDate, zone: data.snapshot.settings.zone)
        XCTAssertEqual(timeline.entries.map(\.date), ["2027-01-05", "2027-01-15", "2027-02-15", "2027-03-15"])
        XCTAssertEqual(timeline.entries.map(\.isProjected), [false, false, true, true])
        XCTAssertEqual(timeline.stretches.map(\.count), [1, 1, 2])
        XCTAssertEqual(Set(timeline.entries.map(\.id)).count, 4)
    }

    func testRenewalResponsesAndConditionalBodies() throws {
        let data = try replies(), completed = data.renewed.completedItem
        let next = try XCTUnwrap(data.renewed.nextItem)
        XCTAssertEqual(completed.status, .done)
        XCTAssertEqual(next.status, .open)
        XCTAssertEqual(next.recurrenceSeq, 2)
        XCTAssertEqual(next.recurrenceSeriesId, completed.recurrenceSeriesId)
        XCTAssertEqual(next.billing, completed.billing)
        XCTAssertEqual(next.schedule?.anchorDate, "2027-12-30")
        XCTAssertNil(next.schedule?.surfaceMode)
        XCTAssertEqual(data.renewedLast.completedItem.id, next.id)
        XCTAssertNil(data.renewedLast.completedItem.recurrenceRule)
        XCTAssertNil(data.renewedLast.nextItem)
        XCTAssertEqual(Renewal.byRule.body(etag: "v1"), .object(["ifMatchEtag": .string("v1")]))
        for (count, code) in [1: "1m", 3: "3m", 12: "1y"] {
            XCTAssertEqual(Renewal.months(count).body(etag: "v1"), .object(["ifMatchEtag": .string("v1"), "preset": .string(code)]))
        }
        XCTAssertEqual(Renewal.stop.body(etag: "v2"), .object(["ifMatchEtag": .string("v2"), "stopRenewing": .bool(true)]))
        XCTAssertEqual(Renewal.on("2028-02-29").body(etag: "v3"), .object(["ifMatchEtag": .string("v3"), "nextDeadline": .string("2028-02-29")]))
    }

    func testRenewalRestoresOriginalEndOfMonth() throws {
        var row = try XCTUnwrap(replies().renewed.nextItem)
        row.hardDeadlineAt = "2027-02-28"
        row.schedule?.anchorDate = "2027-02-28"
        row.recurrenceRule = "monthly:31"
        XCTAssertEqual(Renewal.preview(row, months: 1, zone: .gmt), "2027-03-31")
        XCTAssertEqual(CalendarDay.shift("2028-02-29", months: 12, day: 29), "2029-02-28")
    }

    func testAmountsStaySeparateByCardCurrencyAndSettlement() throws {
        let summary = try replies().billing
        XCTAssertEqual(summary.workspaceDate, "2026-12-30")
        XCTAssertEqual(summary.windowDays, 30)
        XCTAssertEqual(summary.windowEndDate, "2027-01-29")
        XCTAssertEqual(summary.byCard.count, 2)
        XCTAssertEqual(summary.todayAutoCount, 1)
        XCTAssertEqual(summary.unscheduledCount, 1)
        XCTAssertEqual(summary.silentReferences.first?.monthlyCost, "12.3456")
        XCTAssertEqual(summary.silentReferences.first?.mode, .forecastOnly)
        for card in summary.byCard {
            XCTAssertTrue(card.items.allSatisfy { $0.paymentAlias == card.paymentAlias })
            let lines = MoneyLine.lines(card.items)
            XCTAssertEqual(lines.count, card.totals.count)
            for line in lines {
                XCTAssertEqual(line.auto, Money.decimal(card.autoTotals[line.currency] ?? "0"))
                XCTAssertEqual(line.manual, Money.decimal(card.manualTotals[line.currency] ?? "0"))
                XCTAssertEqual(line.total, Money.decimal(try XCTUnwrap(card.totals[line.currency])))
            }
        }
        let blue = try XCTUnwrap(summary.byCard.first { $0.paymentAlias == "蓝卡" })
        let usd = try XCTUnwrap(MoneyLine.lines(blue.items).first { $0.currency == "USD" })
        XCTAssertEqual(usd.total, Decimal(3) / Decimal(10))
        let overall = MoneyLine.lines(summary.byCard.flatMap(\.items))
        XCTAssertEqual(overall.map(\.currency), ["CNY", "USD"])
        XCTAssertEqual(overall.map(\.total), [Decimal(299), Decimal(126456) / Decimal(10000)])
        XCTAssertEqual(summary.overallTotals, ["CNY": "299.00", "USD": "12.6456"])
    }

    func testBillingSessionWipesAndRejectsLateResponses() throws {
        let summary = try replies().billing
        var session = BillingSession()
        let first = session.begin(days: 30)
        session.receive(.success(summary), for: first)
        XCTAssertEqual(session.summary, summary)
        let pending = session.begin(days: 30)
        session.clear()
        XCTAssertNil(session.summary)
        XCTAssertNil(session.problem)
        XCTAssertEqual(session.wipes, 1)
        let afterUnlock = session.begin(days: 30)
        session.receive(.success(summary), for: pending)
        session.receive(.failure(FolioAPIError.offline), for: pending)
        XCTAssertNil(session.summary)
        XCTAssertNil(session.problem)
        session.receive(.success(summary), for: afterUnlock)
        XCTAssertEqual(session.summary, summary)
        let longer = session.begin(days: 90)
        XCTAssertNil(session.summary)
        session.receive(.failure(FolioAPIError.offline), for: longer)
        XCTAssertNotNil(session.problem)
        session.clear()
        XCTAssertNil(session.problem)
    }

    func testBillingValidationAndNormalization() {
        var bill = ItemBilling(amount: "１２,３４", currency: " usd ", paymentAlias: " 蓝卡 1234 ", settle: .manual, mode: .notify)
        XCTAssertNil(bill.problem)
        XCTAssertEqual(bill.normalized.amount, "12.34")
        XCTAssertEqual(bill.normalized.currency, "USD")
        XCTAssertEqual(bill.normalized.paymentAlias, "蓝卡 1234")
        for invalid in ["0", "01", "-1", "1,234", "0.00001", "1e2", "12345678901", "1.2x"] {
            bill.amount = invalid
            XCTAssertNotNil(bill.problem, invalid)
        }
        bill.amount = "0.0001"
        for count in 13...19 {
            for separator in ["", " ", "-"] {
                bill.paymentAlias = "卡 " + Array(repeating: "1", count: count).joined(separator: separator)
                XCTAssertNotNil(bill.problem)
            }
        }
        XCTAssertTrue(ItemBilling.hasCardNumber("１２３４－５６７８－９０１２－３"))
        XCTAssertFalse(ItemBilling.hasCardNumber("1234-5678-9012"))
        XCTAssertTrue(TokenPreset.all.allSatisfy { $0.scopes.isDisjoint(with: AgentScope.billing) })
    }

    func testBillingEditsUseStringAmountsAndExplicitDeletion() throws {
        let snapshot = try replies().snapshot
        var draft = ItemDraft(try item("续域名", in: snapshot))
        XCTAssertTrue(draft.patch.isEmpty)
        draft.billing?.amount = "0.1001"
        XCTAssertEqual(draft.patch[.billing], .object(["amount": .string("0.1001"), "currency": .string("USD"),
                                                     "paymentAlias": .string("蓝卡"), "settle": .string("manual"), "mode": .string("notify")]))
        var latest = draft.base
        latest.billing?.amount = "0.21"
        XCTAssertEqual(draft.rebase(onto: latest), [.billing])
        XCTAssertEqual(draft.billing?.amount, "0.1001")
        draft.billing = nil
        XCTAssertEqual(draft.patch[.billing], .null)
    }

    private func protectedSnapshot() throws -> WorkspaceSnapshot {
        var snapshot = try replies().snapshot
        let hidden = Data(#"{"id":"hidden","slug":"deploy","name":"隐藏清单","aiHidden":true}"#.utf8)
        let index = try XCTUnwrap(snapshot.lists.firstIndex { $0.slug == "deploy" })
        snapshot.lists[index] = try JSONDecoder().decode(ListBucket.self, from: hidden)
        let domain = try item("续域名", in: snapshot)
        let secret = try item("私人诊所年费", in: snapshot)
        let copies = [domain, secret]
        snapshot.todayItems += copies
        snapshot.eveningItems = copies
        snapshot.resurface.morningCarryover = copies
        snapshot.resurface.staleNudges = copies
        snapshot.resurface.forgottenGems = copies
        let fields: [String: JSONValue] = ["billing": try XCTUnwrap(secret.billing).json, "title": .string("保留标题")]
        let operation = ProposalOperation(op: "update_item", itemId: domain.id, ifMatchEtag: domain.etag, patch: fields, beforeSnapshot: fields)
        snapshot.pendingProposals = [ChangeProposal(id: "proposal", runId: "run", actorId: "agent", tokenId: nil, status: .pending,
                                                    serverDiffSummary: "修改", agentReason: nil, operations: [operation], createdAt: snapshot.serverTime, resolvedAt: nil)]
        let run = try XCTUnwrap(snapshot.runs.indices.first)
        let event = try XCTUnwrap(snapshot.runs[run].events.indices.first)
        snapshot.runs[run].events[event].before = fields
        snapshot.runs[run].events[event].after = ["operations": .array([.object(fields)])]
        return snapshot
    }

    func testLockStripsEveryProtectedCopyButRetainsPublicBilling() throws {
        let raw = try protectedSnapshot()
        let safe = raw.concealingAttachments()
        let sections = [safe.allItems, safe.todayItems, safe.eveningItems, try XCTUnwrap(safe.dueTodayItems),
                        safe.resurface.morningCarryover, safe.resurface.staleNudges, safe.resurface.forgottenGems]
        for section in sections {
            let sealed = section.filter { $0.isSealed(in: safe.hiddenSlugs) }
            XCTAssertEqual(sealed.count, 2)
            XCTAssertTrue(sealed.allSatisfy { $0.billing == nil })
        }
        XCTAssertEqual(try item("网盘会员", in: safe).billing?.amount, "0.2")
        XCTAssertEqual(try item("私人诊所年费", in: raw).billing?.paymentAlias, "私密副卡")
        let operation = try XCTUnwrap(safe.pendingProposals.first?.operations.first)
        XCTAssertNil(operation.patch["billing"])
        XCTAssertNil(operation.beforeSnapshot?["billing"])
        XCTAssertEqual(operation.patch["title"], .string("保留标题"))
        XCTAssertNil(safe.runs.first?.events.first?.before?["billing"])
        XCTAssertEqual(safe.concealingAttachments(), safe)
    }

    func testSnapshotFileStripsBillingFromExtraItemsAndNestedHistory() throws {
        let raw = try protectedSnapshot()
        let extra = [try item("私人诊所年费", in: raw), try item("续域名", in: raw)]
        let cache = CachedWorkspace(server: try PairingLink.origin("https://folio.example"), snapshot: raw, extraItems: extra, savedAt: Date())
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = SnapshotFile<CachedWorkspace>(file: directory.appending(path: "snapshot.json"), options: .atomic)
        try file.save(cache.concealingAttachments())
        let stored = try XCTUnwrap(file.load())
        XCTAssertEqual(stored.extraItems.map(\.id), extra.map(\.id))
        XCTAssertTrue(stored.extraItems.allSatisfy { $0.billing == nil })
        let text = String(decoding: try Data(contentsOf: file.file), as: UTF8.self)
        for forbidden in ["私密副卡", "8888.88", #""amount":"0.10""#, "overallTotals", "byCard", "silentReferences"] {
            XCTAssertFalse(text.contains(forbidden), forbidden)
        }
        XCTAssertTrue(text.contains("12.3456"))
    }

    func testProtectedExtraOverridesStalePublicCopy() throws {
        let snapshot = try replies().snapshot
        var newer = try item("续域名", in: snapshot)
        newer.visibility = .restricted
        let safe = snapshot.concealingAttachments(extraItems: [newer])
        XCTAssertNil(try item("续域名", in: safe).billing)
        XCTAssertNil(safe.dueTodayItems?.first { $0.id == newer.id }?.billing)
        XCTAssertFalse(Glance(snapshot, extra: [newer]).entries.contains { $0.id == newer.id })
    }

    func testLockDropsUnsavedPrivateAndHiddenBillingWithoutDeletingOnServer() throws {
        let snapshot = try protectedSnapshot()
        for title in ["私人诊所年费", "续域名"] {
            let original = try item(title, in: snapshot)
            var draft = ItemDraft(original)
            draft.billing?.paymentAlias = "临时输入"
            draft.bodyMd = "保留的草稿"
            XCTAssertTrue(draft.isSealed(in: snapshot.hiddenSlugs))
            draft.withholdBilling()
            XCTAssertNil(draft.billing)
            XCTAssertNil(draft.base.billing)
            XCTAssertNil(draft.patch[.billing])
            XCTAssertEqual(draft.rebase(onto: original), [])
            XCTAssertEqual(draft.billing, original.billing)
            XCTAssertEqual(draft.bodyMd, "保留的草稿")
        }
    }

    @MainActor
    func testInspectorLockClearsHiddenDraftEvenBeforeViewRefresh() async throws {
        let snapshot = try protectedSnapshot()
        let editor = InspectorDraft()
        let hidden = try item("续域名", in: snapshot)
        editor.draft = ItemDraft(hidden)
        editor.draft?.billing?.amount = "123"
        editor.conceal(in: snapshot, current: hidden)
        XCTAssertNil(editor.draft?.base.billing)
        XCTAssertNil(editor.draft?.billing)
        XCTAssertTrue(editor.discardedBilling)
        let open = try item("网盘会员", in: snapshot)
        editor.draft = ItemDraft(open)
        editor.conceal(in: snapshot, current: open)
        XCTAssertEqual(editor.draft?.billing, open.billing)
        var moved = open
        moved.visibility = .restricted
        editor.conceal(in: snapshot, current: moved)
        XCTAssertNil(editor.draft?.billing)
    }

    func testGlanceIncludesOnlyPublicDueRowsWithoutBillingData() throws {
        var snapshot = try replies().snapshot
        let domain = try item("续域名", in: snapshot)
        snapshot.dueTodayItems?.append(domain)
        let glance = Glance(snapshot)
        XCTAssertEqual(glance.entries.map(\.title), ["续域名", "取快递", "今天要做的"])
        XCTAssertEqual(glance.entries.filter { $0.isDue == true }.map(\.title), ["续域名", "取快递"])
        XCTAssertEqual(glance.openCount, 3)
        let encoded = String(decoding: try JSONEncoder().encode(glance), as: UTF8.self)
        for forbidden in ["私人诊所年费", "私密副卡", "8888.88", "蓝卡", "USD", "billing", "paymentAlias", "amount"] {
            XCTAssertFalse(encoded.contains(forbidden), forbidden)
        }
        let hidden = Glance(try protectedSnapshot())
        XCTAssertFalse(hidden.entries.contains { $0.id == domain.id })
    }

    func testDueRowsHonorLatestStatusAndAvoidDoubleCounting() throws {
        let snapshot = try replies().snapshot
        var latest = snapshot.mergedItems()
        for index in latest.indices {
            if latest[index].title == "续域名" { latest[index].status = .done }
            if latest[index].title == "取快递" { latest[index].horizon = .today }
        }
        XCTAssertEqual(TodayPlan.due(snapshot, among: latest).map(\.title), ["私人诊所年费"])
        XCTAssertEqual(TodayPlan.open(latest).map(\.title), ["今天要做的", "取快递"])
    }

    func testCaptureTimeSurvivesOfflineTriage() throws {
        let calendar = Calendar.gregorian(in: .gmt)
        let now = try XCTUnwrap(WireDate.parse("2026-12-31T18:00:00Z"))
        let raw = "寄快递 @18:30 15分钟 #家 #家 @私密"
        let hints = CaptureHints(raw, now: now, calendar: calendar)
        XCTAssertEqual(hints.text, "寄快递")
        XCTAssertEqual(hints.destination, .today)
        XCTAssertEqual(hints.remindAt, "2026-12-31T18:30:00.000Z")
        XCTAssertEqual(hints.tags, ["家"])
        XCTAssertEqual(hints.effortMin, 15)
        let queued = QueuedCapture(rawText: raw, sourceChannel: "ios_shortcut", target: hints.destination, hints: hints, capturedAt: now)
        let restored = try JSONDecoder().decode(QueuedCapture.self, from: JSONEncoder().encode(queued))
        XCTAssertEqual(restored.rawText, raw)
        XCTAssertEqual(restored.visibility, .restricted)
        guard case .object(let fields) = try XCTUnwrap(restored.triageItem) else { return XCTFail("缺少待办请求") }
        XCTAssertEqual(fields["remindAt"], .string("2026-12-31T18:30:00.000Z"))
        XCTAssertEqual(fields["listSlug"], .string("private"))
        XCTAssertEqual(fields["title"], .string("寄快递"))
    }

    func testTomorrowMorningAndExplicitHorizonAcrossYearBoundary() throws {
        let calendar = Calendar.gregorian(in: .gmt)
        let now = try XCTUnwrap(WireDate.parse("2026-12-31T19:00:00Z"))
        let morning = CaptureHints("买菜 @明早", now: now, calendar: calendar)
        XCTAssertEqual(morning.remindAt, "2027-01-01T09:00:00.000Z")
        XCTAssertEqual(morning.destination, .soon)
        XCTAssertEqual(morning.text, "买菜")
        let late = CaptureHints("散步 @18：30 @今晚 20min", now: now, calendar: calendar)
        XCTAssertEqual(late.remindAt, "2027-01-01T18:30:00.000Z")
        XCTAssertEqual(late.destination, .evening)
        XCTAssertEqual(late.effortMin, 20)
        XCTAssertEqual(late.text, "散步")
        XCTAssertNil(CaptureHints("发给 a@today.com @24:00").destination)
    }

    func testRecurrenceFormattingAndBounds() {
        XCTAssertEqual(RecurrenceRule("every_months:3:5")?.label, "每季 5 日")
        XCTAssertEqual(RecurrenceRule("every_months:3:5")?.compactLabel, "每季5日")
        XCTAssertEqual(RecurrenceRule("every_months:12:31")?.raw, "every_months:12:31")
        XCTAssertEqual(RecurrenceRule("yearly:02-09")?.raw, "yearly:02-09")
        XCTAssertEqual(RecurrenceRule("yearly:02-29")?.label, "每年 2 月 29 日")
        XCTAssertEqual(Labels.value(.string("every_months:6:2"), for: "recurrenceRule"), "每 6 月 2 日")
        for raw in ["every_months:1:5", "every_months:13:5", "every_months:2:05", "yearly:2-09", "yearly:12-32",
                    "weekly:" + Array(repeating: "1", count: 48).joined(separator: ",")] {
            XCTAssertNil(RecurrenceRule(raw), raw)
        }
    }

    func testCrossYearDatesAndOverdueReminderStayVisible() throws {
        let now = try XCTUnwrap(WireDate.parse("2027-01-15T12:00:00Z"))
        let raw = "2026-12-30T18:30:00Z"
        let past = try XCTUnwrap(WireDate.parse(raw))
        XCTAssertTrue(Labels.day(past, now: now).contains("2026"))
        XCTAssertTrue(Labels.moment(past, now: now).contains("2026"))
        XCTAssertTrue(Labels.deadline("2026-12-30", now: now).contains("2026"))
        let label = try XCTUnwrap(Labels.reminder(raw, now: now, calendar: .gregorian(in: .gmt)))
        XCTAssertEqual(label.text, "2026年12月30日 18:30 已到点")
        XCTAssertTrue(label.isPast)
        XCTAssertNil(Labels.reminder(nil))
    }

    func testReopening409DoesNotRetry() async throws {
        let old = try Fixture.item { $0.status = .done }
        let api = StubServer.api { _ in
            .init(status: 409, data: Data(#"{"error":{"type":"conflict","message":"conflict"}}"#.utf8))
        }
        do {
            _ = try await api.apply(ItemPatch(status: .open), to: old)
            XCTFail("不应重开")
        } catch let error as FolioAPIError {
            XCTAssertEqual(error.status, 409)
            XCTAssertTrue(error.message.contains("下一期"))
        }
        let requests = StubServer.requests(for: api)
        XCTAssertEqual(requests.map(\.httpMethod), ["PATCH"])
        XCTAssertEqual(requests.first?.value(forHTTPHeaderField: "If-Match"), old.etag)
    }

    func testRenewal412DoesNotOverwriteOrRetry() async throws {
        let api = StubServer.api { _ in
            .init(status: 412, data: Data(#"{"error":{"type":"etag_mismatch","message":"stale"}}"#.utf8))
        }
        do {
            _ = try await api.renew("item", .months(3), etag: "v1")
            XCTFail("不应续费")
        } catch let error as FolioAPIError {
            XCTAssertTrue(error.isConflict)
            XCTAssertTrue(error.renewalMessage.contains("没有续费"))
        }
        let requests = StubServer.requests(for: api)
        XCTAssertEqual(requests.map(\.httpMethod), ["POST"])
        XCTAssertEqual(requests.first?.url?.path, "/api/v1/items/item/renew")
    }

    @MainActor
    func testInFlightSaveAcrossLockDoesNotDeletePrivateBillingOnServer() throws {
        let snapshot = try replies().snapshot
        let clinic = try item("私人诊所年费", in: snapshot)
        let originalBilling = try XCTUnwrap(clinic.billing)
        let editor = InspectorDraft()
        editor.draft = ItemDraft(clinic)
        editor.draft?.bodyMd = "刚补充了一句备注"
        let sent = try XCTUnwrap(editor.draft?.keeping(only: [.bodyMd]))
        let concealBefore = editor.concealCount

        // 保存请求发出后、返回前发生退后台/上锁，触发编辑稿账单脱敏。
        editor.conceal(in: snapshot, current: clinic)
        XCTAssertNil(editor.draft?.billing)
        XCTAssertEqual(editor.concealCount, concealBefore + 1)

        // 回到前台后旧 PATCH 返回了服务端完整条目：不能把锁屏脱敏误判成删除账单。
        var saved = clinic
        saved.bodyMd = "刚补充了一句备注"
        saved.etag = "v-after-notes"
        editor.settleSave(sent: sent, saved: saved, concealBefore: concealBefore)
        XCTAssertEqual(editor.draft?.billing, originalBilling)
        XCTAssertNil(editor.draft?.patch[.billing])
    }

    func testRenewalPreviewMatchesLegacyMonthEndAndYearlyMonthCheck() throws {
        let gmt = TimeZone(secondsFromGMT: 0)!
        var legacyMonthly = try Fixture.item {
            $0.hardDeadlineAt = "2027-02-28"
            $0.recurrenceRule = "monthly:31"
            $0.schedule = nil
        }
        XCTAssertEqual(Renewal.preview(legacyMonthly, months: 1, zone: gmt), "2027-03-31")
        legacyMonthly.recurrenceRule = "yearly:01-31"
        XCTAssertEqual(Renewal.preview(legacyMonthly, months: 12, zone: gmt), "2028-02-28")
        legacyMonthly.recurrenceRule = "yearly:02-29"
        legacyMonthly.hardDeadlineAt = "2027-02-28"
        XCTAssertEqual(Renewal.preview(legacyMonthly, months: 12, zone: gmt), "2028-02-29")
    }

    func testScheduleAndCustomListLabelsFormatHumanChinese() throws {
        let schedule: JSONValue = .object([
            "basis": .string("deadline"),
            "anchorDate": .string("2027-03-24"),
            "leadDays": .number(7),
            "reminderLocalTime": .string("09:00"),
            "surfaceMode": .string("normal"),
        ])
        XCTAssertEqual(Labels.value(schedule, for: "schedule"), "按截止日 2027-03-24 · 提前 7 天 09:00 提醒")

        let silent: JSONValue = .object([
            "basis": .string("deadline"),
            "anchorDate": .string("2027-03-24"),
            "surfaceMode": .string("forecast_only"),
        ])
        XCTAssertEqual(Labels.value(silent, for: "schedule"), "仅入账页（不主动提醒）")

        let customListJSON = Data(#"{"id":"lst_subs","slug":"subs-ai","name":"AI 与会员订阅","aiHidden":false,"icon":"wallet","tone":"plum","kind":"area"}"#.utf8)
        let customList = try JSONDecoder().decode(ListBucket.self, from: customListJSON)
        XCTAssertEqual(Labels.value(.string("subs-ai"), for: "listSlug", lists: [customList]), "AI 与会员订阅")
    }
}
