import XCTest
@testable import OxasLibrary

@MainActor final class SyncedTitlesTests: XCTestCase {
    private var folder: URL!
    override func setUp() { folder = FileManager.default.temporaryDirectory.appendingPathComponent("synced-\(UUID().uuidString)", isDirectory: true) }
    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func store() throws -> AppStore {
        let vault = { (name: String) in Vault(directory: self.folder.appendingPathComponent(name)) }
        let disk = try EncryptedDisk(root: folder.appendingPathComponent("state"), mediaRoot: folder.appendingPathComponent("media"), vault: vault("disk"))
        return AppStore(disk: disk, vault: vault("sources"), identityVault: vault("identity"), startServices: false)
    }
    private func episode(_ id: String, source: UUID) -> Media {
        Media(id: id, sourceID: source, providerID: "aot-3-9", title: "Ruler of the Walls", kind: .episode, seriesID: "attack-on-titan", seriesTitle: "Attack on Titan", season: 3, episode: 9)
    }

    /// After a reinstall the source can come back under a new ID, so the synced
    /// record's key no longer matches; series, season and number still do.
    func testASyncedEpisodeBecomesTheRealEpisodeAndKeepsItsPosition() async throws {
        let store = try store()
        let placeholder = episode("before-reinstall", source: UUID()).cloudMetadata
        let real = episode("after-reinstall", source: UUID())
        store.state.media = [real, placeholder]
        store.state.progress[placeholder.id] = WatchProgress(seconds: 1_150, duration: 2_580, playedAt: .now)
        store.state.favorites = [placeholder.id]
        XCTAssertEqual(store.continueWatching.map(\.id), [placeholder.id])

        await store.restoreSynced()

        XCTAssertNil(store.media(placeholder.id))
        XCTAssertEqual(store.state.progress[real.id]?.seconds, 1_150)
        XCTAssertEqual(store.state.favorites, [real.id])
        XCTAssertEqual(store.continueWatching.map(\.id), [real.id])
    }

    func testANewerPositionOnTheRealEpisodeWins() throws {
        let store = try store()
        let placeholder = episode("synced", source: UUID()).cloudMetadata, real = episode("local", source: UUID())
        store.state.media = [real, placeholder]
        store.state.progress[placeholder.id] = WatchProgress(seconds: 100, duration: 2_580, playedAt: .now.addingTimeInterval(-3_600))
        store.state.progress[real.id] = WatchProgress(seconds: 900, duration: 2_580, playedAt: .now)
        store.adopt(placeholder, into: real)
        XCTAssertEqual(store.state.progress[real.id]?.seconds, 900)
        XCTAssertNil(store.state.progress[placeholder.id])
    }
}
