import XCTest
@testable import Folio

final class FocusTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    func testCountdownSurvivesPauseAndBackground() {
        var clock = FocusClock(minutes: 25)
        clock.start(at: start)
        XCTAssertEqual(clock.remaining(at: start.addingTimeInterval(300)), 1200)
        clock.pause(at: start.addingTimeInterval(300))
        XCTAssertEqual(clock.remaining(at: start.addingTimeInterval(9000)), 1200)
        clock.start(at: start.addingTimeInterval(9000))
        XCTAssertEqual(clock.progress(at: start.addingTimeInterval(9600)), 0.6, accuracy: 0.001)
        XCTAssertTrue(clock.isFinished(at: start.addingTimeInterval(99_999)))
        XCTAssertEqual(clock.remaining(at: start.addingTimeInterval(99_999)), 0)
        clock.pause(at: start.addingTimeInterval(99_999))
        clock.start(at: start)
        XCTAssertEqual(clock.remaining(at: start), 1500, "走完后再开始是新的一轮")
        XCTAssertEqual(FocusClock(minutes: 500).minutes, 60)
        XCTAssertEqual(FocusClock.text(59.2), "01:00")
    }

    func testSessionFollowsItemVisibility() throws {
        typealias Session = FocusController.Session
        let item = try Fixture.item()
        let session = Session(workspace: "https://folio.example.com", itemId: item.id, title: "旧标题", firstStep: "旧的一步", clock: FocusClock(minutes: 25))
        XCTAssertEqual(session.verified(against: item).title, item.title)
        XCTAssertEqual(session.verified(against: item).firstStep, item.firstStep)

        let secret = try Fixture.item { $0.visibility = .restricted }
        for hidden in [session.verified(against: secret), session.verified(against: nil)] {
            XCTAssertEqual(hidden.title, Session.hiddenTitle)
            XCTAssertNil(hidden.firstStep)
            XCTAssertEqual(hidden.clock, session.clock, "只遮内容，计时照走")
            XCTAssertEqual(hidden.verified(against: item).title, item.title, "核对过又是公开的就恢复")
        }
        let free = Session(workspace: "https://folio.example.com", itemId: nil, title: "专注一会儿", firstStep: nil, clock: FocusClock(minutes: 25))
        XCTAssertEqual(free.verified(against: nil), free)
    }

    func testDialGeometryAndWrap() {
        XCTAssertEqual(FocusDial.minutes(dx: 1, dy: 0), 15, accuracy: 0.001)
        XCTAssertEqual(FocusDial.minutes(dx: 0, dy: 1), 30, accuracy: 0.001)
        XCTAssertEqual(FocusDial.minutes(dx: -1, dy: 0), 45, accuracy: 0.001)
        XCTAssertEqual(FocusDial.scrub(from: 59, to: 1), 60, "顺时针越过 12 点停在 60")
        XCTAssertEqual(FocusDial.scrub(from: 2, to: 58), 1, "逆时针越过 12 点停在 1")
        XCTAssertEqual(FocusDial.scrub(from: 20, to: 24), 24)
        XCTAssertEqual(FocusDial.vernier(from: 25, translation: -50), 30)
        XCTAssertEqual(FocusDial.vernier(from: 25, translation: 5000), 1)
    }

    func testCapacityAndDayProgress() throws {
        XCTAssertEqual(DayCapacity.fraction(planned: 3, limit: 5), 0.6, accuracy: 0.001)
        XCTAssertEqual(DayCapacity.fraction(planned: 9, limit: 5), 1)
        XCTAssertEqual(DayCapacity.fraction(planned: 1, limit: 0), 0)
        XCTAssertTrue(DayCapacity.isOver(planned: 6, limit: 5))
        let calendar = Calendar.gregorian(in: try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai")))
        let noon = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 30, hour: 12)))
        XCTAssertEqual(DayCapacity.dayProgress(at: noon, calendar: calendar), 0.5, accuracy: 0.001)
    }

    func testEssentialsPreferCurrentThenLowEnergy() throws {
        func make(_ id: String, _ horizon: Horizon, _ energy: EnergyLevel?) throws -> FolioItem {
            let source = try Fixture.item()
            var json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(source)) as? [String: Any])
            json["id"] = id
            var item = try JSONDecoder().decode(FolioItem.self, from: JSONSerialization.data(withJSONObject: json))
            item.horizon = horizon
            item.energyLevel = energy
            return item
        }
        let items = [try make("a", .today, .high), try make("b", .today, .low), try make("c", .now, .high), try make("d", .today, nil)]
        XCTAssertEqual(TodayPlan.essentials(TodayPlan.open(items)).map(\.id), ["c", "b", "a"])
    }
}
