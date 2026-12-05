import XCTest
@testable import OxasLibrary

final class RemindersTests: XCTestCase {
    private let source = UUID()
    private var calendar: Calendar { var c = Calendar(identifier: .gregorian); c.timeZone = TimeZone(identifier: "Europe/Zurich")!; return c }
    private var now: Date { calendar.date(from: DateComponents(year: 2026, month: 12, day: 5, hour: 18, minute: 30))! }

    private func episode(_ id: String, _ number: Int) -> Media {
        var item = Media(id: id, sourceID: source, providerID: id, title: "Episode \(number)", kind: .episode, seriesID: "show", seriesTitle: "Naruto Shippuden", season: 2, episode: number)
        item.duration = 1_400
        return item
    }

    func testPlansContinueTwoTitlesThenANewEpisodeThenAWeeklyNudge() {
        let first = episode("e14", 14), second = Media(id: "film", sourceID: source, providerID: "film", title: "Spider-Man: No Way Home", kind: .movie)
        let plans = Reminders.plans(continueWatching: [first, second], newEpisodes: [episode("e15", 15)], progress: ["e14": WatchProgress(seconds: 680, duration: 1_400, playedAt: now)], now: now, calendar: calendar)
        XCTAssertEqual(plans.map(\.id), ["continue-0", "continue-1", "new-episode", "come-back"])
        XCTAssertEqual(plans[0].title, "Continue watching")
        XCTAssertEqual(plans[0].body, "Naruto Shippuden · S2 · E14 “Episode 14”. 12 min left.")
        XCTAssertEqual(plans[1].body, "Spider-Man: No Way Home is waiting where you left off.")
        XCTAssertEqual(plans[2].body, "Naruto Shippuden · S2 · E15 “Episode 15” is ready to watch.")
        XCTAssertEqual(plans[3].body, "Pick up Naruto Shippuden where you left off.")
        let days = plans.map { calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: $0.date)).day }
        XCTAssertEqual(days, [1, 2, 3, 7])
        XCTAssertTrue(plans.allSatisfy { calendar.component(.hour, from: $0.date) == 19 })
    }

    func testAnEmptyLibraryOnlyGetsTheComeBackReminder() {
        let plans = Reminders.plans(continueWatching: [], newEpisodes: [], progress: [:], now: now, calendar: calendar)
        XCTAssertEqual(plans.map(\.id), ["come-back"])
        XCTAssertEqual(plans[0].body, "Your films and series are waiting for you.")
    }

    func testSyncedSeriesIDsMatchTheHashUsedBySync() {
        var item = episode("e1", 1)
        item.cloudIdentity = nil
        XCTAssertEqual(item.cloudMetadata.seriesID, AppStore.syncedID("show"))
    }
}
