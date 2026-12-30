import XCTest
@testable import Folio

final class RecurrenceTests: XCTestCase {
    func testAcceptsServerFormats() {
        XCTAssertEqual(RecurrenceRule("daily"), .daily)
        XCTAssertEqual(RecurrenceRule("weekdays"), .weekdays)
        XCTAssertEqual(RecurrenceRule("weekly:1"), .weekly([1]))
        XCTAssertEqual(RecurrenceRule("monthly:31"), .monthly(31))
        XCTAssertEqual(RecurrenceRule("after_done:365"), .afterDone(365))
    }

    func testWeekdaysAreSortedAndDeduplicated() {
        XCTAssertEqual(RecurrenceRule("weekly:5,2,2,7")?.raw, "weekly:2,5,7")
        XCTAssertEqual(RecurrenceRule.weekly([4, 1, 4]).raw, "weekly:1,4")
    }

    func testRejectsAnythingElse() {
        let bad = ["", "Daily", "daily:1", "weekly", "weekly:", "weekly:0", "weekly:8", "weekly:1,", "weekly:1, 2", "weekly:01",
                   "monthly:0", "monthly:32", "monthly:+5", "after_done:0", "after_done:366", "after_done:-1", "yearly:1"]
        for raw in bad { XCTAssertNil(RecurrenceRule(raw), raw) }
        XCTAssertNil(RecurrenceRule(nil))
    }

    func testRawSurvivesRoundTrip() {
        for raw in ["daily", "weekdays", "weekly:1,3,5", "monthly:9", "after_done:14"] { XCTAssertEqual(RecurrenceRule(raw)?.raw, raw) }
    }

    func testLabels() {
        XCTAssertEqual(RecurrenceRule("weekly:1,7")?.label, "每周一、日")
        XCTAssertEqual(RecurrenceRule("weekly:1,2,3")?.compactLabel, "每周3天")
        XCTAssertEqual(RecurrenceRule("monthly:15")?.label, "每月 15 日")
        XCTAssertEqual(RecurrenceRule("after_done:3")?.compactLabel, "隔3天")
    }

    func testDraftSendsReminderAndRuleOnlyWhenChanged() throws {
        var draft = ItemDraft(try Fixture.item())
        XCTAssertTrue(draft.patch.isEmpty)
        draft.remindAt = "2030-01-01T12:00:00.000Z"
        draft.recurrenceRule = "daily"
        draft.title = "还没想好"
        XCTAssertEqual(draft.keeping(only: [.remindAt, .recurrenceRule]).patch.fields,
                       ["remindAt": .string("2030-01-01T12:00:00.000Z"), "recurrenceRule": .string("daily")])

        var clearing = ItemDraft(try Fixture.item { $0.remindAt = "2030-01-01T12:00:00.000Z" })
        clearing.remindAt = nil
        XCTAssertEqual(clearing.patch.fields, ["remindAt": .null], "清除要明确发空值")
    }
}
