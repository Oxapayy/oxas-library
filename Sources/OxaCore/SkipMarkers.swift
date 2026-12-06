import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// Intro and end-credits times for episodes, and the order in which servers are
// tried for the next episode. A port of desktop/src/markers.ts with the same rules.
//
// Times come from public, keyless databases that are called from this device,
// never through a central server (TheIntroDB's terms require that):
//   - anime: AniSkip (api.aniskip.com), keyed by MyAnimeList id, found through
//     the ARM id mapping (arm.haglund.dev) from the TMDB or IMDb id
//   - other shows: TheIntroDB (api.theintrodb.org), keyed by TMDB or IMDb id
// A source's own markers (an addon's resolve output, Plex, Jellyfin, Emby) are
// exact for the file being played and always win over these.

/// Times in seconds. `length` is the length of the release the credits time was measured on.
struct SkipMarkers: Codable, Hashable, Sendable {
    var introStart: Double?
    var introEnd: Double?
    var creditsStart: Double?
    var length: Double?
    var source: String?
}
/// The times that apply to the video being played.
struct AppliedMarkers: Equatable, Sendable {
    var introStart: Double?
    var introEnd: Double?
    var creditsStart: Double?
}
struct EpisodeRef: Hashable, Sendable {
    var tmdb: String?
    var imdb: String?
    var season: Int
    var episode: Int
    /// Episode number counted across all seasons, when the season sizes are known.
    var absolute: Int?
}

extension SkipMarkers {
    /// Returns the response body, or nil when the request fails or the status is not 2xx.
    typealias FetchJSON = @Sendable (URL) async -> Data?
    /// How many servers autoplay tries before it shows the server list.
    static let maxServerAttempts = 6

    static func finite(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber else { return nil }
        let double = number.doubleValue
        return double.isFinite ? double : nil
    }
    static func positiveInt(_ value: Any?) -> Int? {
        let number: Double?
        if let text = value as? String { number = !text.isEmpty && text.allSatisfy(\.isASCII) && text.allSatisfy(\.isNumber) ? Double(text) : nil }
        else { number = finite(value) }
        guard let number, number.rounded() == number, number > 0, number <= 100_000 else { return nil }
        return Int(number)
    }
    /// Episode number across seasons, when every earlier season's size is known.
    static func absoluteEpisode(_ seasons: [WebsiteSeason]?, season: Int, episode: Int) -> Int? {
        if season == 1 { return episode }
        guard let seasons else { return nil }
        var total = 0
        for number in stride(from: 1, to: season, by: 1) {
            guard let count = seasons.first(where: { $0.number == number })?.count, count > 0 else { return nil }
            total += count
        }
        // Some catalogs number episodes across the whole show inside each season
        // (TMDB's Naruto has season 3 starting at episode 105); keep those as they are.
        let own = seasons.first(where: { $0.number == season })?.count.flatMap { $0 > 0 ? $0 : nil }
        if episode > total, own.map({ episode > $0 }) ?? true, episode <= total + (own ?? episode) { return episode }
        return total + episode
    }

    // MARK: Lookup

    private static let arm = "https://arm.haglund.dev/api/v2"
    private static let aniSkipBase = "https://api.aniskip.com/v2/skip-times"
    private static let introDB = "https://api.theintrodb.org/v4/media"

    private static func object(_ data: Data?) -> Any? { data.flatMap { try? JSONSerialization.jsonObject(with: $0) } }

    /// The MyAnimeList entry and episode number for an episode, if it is anime.
    private static func animeEpisode(_ ref: EpisodeRef, fetch: FetchJSON) async -> (mal: Int, episode: Int)? {
        let address = ref.tmdb.map { "\(arm)/themoviedb?id=\($0)" } ?? ref.imdb.map { "\(arm)/imdb?id=\($0)" }
        guard let address, let url = URL(string: address), let rows = object(await fetch(url)) as? [Any] else { return nil }
        let tv = rows.compactMap { $0 as? [String: Any] }.filter { row in
            let media = row["media"] == nil || row["media"] is NSNull ? "TV" : (row["media"] as? String).map { $0.isEmpty ? "TV" : $0 } ?? ""
            return positiveInt(row["myanimelist"]) != nil && ["TV", "ONA", "OVA"].contains(media.uppercased())
        }
        // One MyAnimeList entry per TMDB season: the episode number stays.
        if let row = tv.first(where: { finite($0["themoviedb-season"]) == Double(ref.season) }), let mal = positiveInt(row["myanimelist"]) { return (mal, ref.episode) }
        // One entry for the whole show: episodes are counted across seasons.
        if let row = tv.first(where: { $0["themoviedb-season"] == nil || $0["themoviedb-season"] is NSNull }), let mal = positiveInt(row["myanimelist"]), let absolute = ref.absolute { return (mal, absolute) }
        return nil
    }
    private static func aniSkip(_ ref: EpisodeRef, fetch: FetchJSON) async -> SkipMarkers? {
        guard let anime = await animeEpisode(ref, fetch: fetch),
              let url = URL(string: "\(aniSkipBase)/\(anime.mal)/\(anime.episode)?types%5B%5D=op&types%5B%5D=ed&types%5B%5D=mixed-op&types%5B%5D=mixed-ed&episodeLength=0") else { return nil }
        let body = object(await fetch(url)) as? [String: Any]
        let results = (body?["results"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
        func pick(_ types: String...) -> [String: Any]? { types.lazy.compactMap { type in results.first { $0["skipType"] as? String == type } }.first }
        let op = pick("op", "mixed-op"), ed = pick("ed", "mixed-ed")
        var out = SkipMarkers(source: "AniSkip")
        let opInterval = op?["interval"] as? [String: Any], edInterval = ed?["interval"] as? [String: Any]
        if let start = finite(opInterval?["startTime"]), let end = finite(opInterval?["endTime"]) { out.introStart = start; out.introEnd = end }
        if let start = finite(edInterval?["startTime"]) { out.creditsStart = start; out.length = finite(ed?["episodeLength"]) }
        return out.introEnd != nil || out.creditsStart != nil ? out : nil
    }
    private static func theIntroDB(_ ref: EpisodeRef, fetch: FetchJSON) async -> SkipMarkers? {
        let id = ref.tmdb.map { "tmdb_id=\($0)" } ?? ref.imdb.map { "imdb_id=\($0)" }
        guard let id, let url = URL(string: "\(introDB)?\(id)&season=\(ref.season)&episode=\(ref.episode)"),
              let body = object(await fetch(url)) as? [String: Any] else { return nil }
        // A 0/0 entry means "no segment"; low-confidence entries are guesses.
        func usable(_ row: [String: Any]) -> Bool {
            !(finite(row["start_ms"]) == 0 && finite(row["end_ms"]) == 0) && !((finite(row["confidence"]) ?? 1) < 0.6)
        }
        func first(_ key: String) -> [String: Any]? { (body[key] as? [Any] ?? []).compactMap { $0 as? [String: Any] }.first(where: usable) }
        let intro = first("intro"), credits = first("credits")
        var out = SkipMarkers(source: "TheIntroDB")
        if let intro, let end = finite(intro["end_ms"]) { out.introStart = (finite(intro["start_ms"]) ?? 0) / 1000; out.introEnd = end / 1000 }
        if let start = finite(credits?["start_ms"]), start != 0 {
            out.creditsStart = start / 1000
            if let group = finite(body["group_duration_ms"]), group != 0 { out.length = group / 1000 }
        }
        return out.introEnd != nil || out.creditsStart != nil ? out : nil
    }
    /// Looks up intro and credits times without the cache. Unknown episodes give nil.
    static func find(_ ref: EpisodeRef, fetch: FetchJSON) async -> SkipMarkers? {
        let anime = await aniSkip(ref, fetch: fetch)
        if let anime, anime.introEnd != nil, anime.creditsStart != nil { return anime }
        return merge(anime, await theIntroDB(ref, fetch: fetch))
    }
    /// Looks up intro and credits times, keeping answers for the rest of the session.
    static func lookup(_ ref: EpisodeRef?, fetch: @escaping FetchJSON = SkipMarkers.fetchJSON) async -> SkipMarkers? {
        guard let ref else { return nil }
        let key = "\(ref.tmdb ?? ref.imdb ?? ""):\(ref.season):\(ref.episode):\(ref.absolute.map(String.init) ?? "")"
        return await MarkerCache.shared.value(key) { await find(ref, fetch: fetch) }
    }
    /// The lookup, but never waiting longer than `seconds`; a late answer is still cached.
    static func lookup(_ ref: EpisodeRef?, within seconds: Double, fetch: @escaping FetchJSON = SkipMarkers.fetchJSON) async -> SkipMarkers? {
        guard let ref else { return nil }
        return await within(seconds) { await lookup(ref, fetch: fetch) }
    }
    /// Runs `work` but gives up waiting after `seconds`; the work itself is not cancelled.
    static func within(_ seconds: Double, _ work: @escaping @Sendable () async -> SkipMarkers?) async -> SkipMarkers? {
        await withCheckedContinuation { continuation in
            let once = Once(continuation)
            Task { once.resume(await work()) }
            Task { try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000)); once.resume(nil) }
        }
    }
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 6; config.timeoutIntervalForResource = 6
        config.httpShouldSetCookies = false; config.httpCookieAcceptPolicy = .never; config.urlCache = nil; config.urlCredentialStorage = nil
        return URLSession(configuration: config)
    }()
    /// A credential-free GET that accepts JSON only, with a 6 s timeout.
    static let fetchJSON: FetchJSON = { url in
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: request), let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode), data.count <= 2 * 1024 * 1024 else { return nil }
        return data
    }

    // MARK: Rules

    /// Fills each missing field from the next set; the first set wins.
    static func merge(_ sets: SkipMarkers?...) -> SkipMarkers? {
        var out = SkipMarkers()
        for set in sets {
            guard let set else { continue }
            if out.introEnd == nil, let end = set.introEnd { out.introStart = set.introStart ?? 0; out.introEnd = end }
            if out.creditsStart == nil, let credits = set.creditsStart { out.creditsStart = credits; out.length = set.length }
            if out.source == nil { out.source = set.source }
        }
        return out.introEnd != nil || out.creditsStart != nil ? out : nil
    }
    /// The times that apply to the video being played. Credits measured on a release
    /// of a different length move with the end of the video; times that cannot be
    /// right for this video (an intro in the second half, credits in the first) are dropped.
    func apply(duration: Double) -> AppliedMarkers {
        var out = AppliedMarkers()
        let known = duration.isFinite && duration > 0
        let start = max(0, introStart.flatMap { $0.isFinite ? $0 : nil } ?? 0)
        if let end = introEnd, end.isFinite, end - start >= 10, !known || (end < duration * 0.5 && end < duration - 10) {
            out.introStart = start; out.introEnd = end
        }
        if var credits = creditsStart, credits.isFinite, known {
            // A longer release moves the credits later; a shorter one usually only lacks the
            // preview after them, so the time stays unless it no longer fits.
            let shift = length.flatMap { $0.isFinite && $0 != 0 && abs(duration - $0) <= 90 ? duration - $0 : nil } ?? 0
            if shift > 0 || (shift < 0 && credits >= duration - 10) { credits += shift }
            if credits > duration * 0.5 && credits < duration - 3 { out.creditsStart = credits }
        }
        return out
    }
    /// When the next-episode countdown starts: at the credits, else near the end.
    static func upNextAt(duration: Double, credits: Double?) -> Double {
        if let credits, credits.isFinite, credits > duration / 2, credits < duration { return credits }
        return max(0, duration - max(5, min(30, duration * 0.02)))
    }
    /// Whether the "Skip Intro" button shows at this position.
    static func inIntro(_ position: Double, _ intro: AppliedMarkers) -> Bool {
        guard let end = intro.introEnd else { return false }
        return position >= (intro.introStart ?? 0) && position < end - 1
    }
    /// Servers for the next episode, best first: the same server as before (name,
    /// quality and languages), then the same server in another quality, then servers
    /// in the same languages, then the same main language, then everything else.
    /// Within a tier the same host comes first. Website links, which cannot play in
    /// the app, are left out.
    static func rankChoices(_ choices: [WebsiteStream], prior: WebsiteStream?) -> [WebsiteStream] {
        let playable = choices.filter { $0.kind != "website" }
        guard let prior else { return playable }
        let languages = prior.languages ?? [], main = prior.languages?.first, priorHost = prior.url.host ?? ""
        func tier(_ choice: WebsiteStream) -> Int {
            let sameLanguages = (choice.languages ?? []) == languages
            if choice.name == prior.name && sameLanguages && choice.quality == prior.quality { return 0 }
            if choice.name == prior.name && sameLanguages { return 1 }
            if sameLanguages && choice.quality == prior.quality { return 2 }
            if sameLanguages { return 3 }
            if let main, choice.languages?.first == main { return 4 }
            return 5
        }
        return playable.enumerated()
            .map { (choice: $0.element, index: $0.offset, tier: tier($0.element), host: ($0.element.url.host ?? "") == priorHost ? 0 : 1) }
            .sorted { ($0.tier, $0.host, $0.index) < ($1.tier, $1.host, $1.index) }
            .map(\.choice)
    }

    // MARK: Media-server markers

    /// Plex `library/metadata/{id}?includeMarkers=1`: offsets in milliseconds.
    static func plex(_ body: [String: Any]) -> SkipMarkers? {
        let metadata = ((body["MediaContainer"] as? [String: Any])?["Metadata"] as? [Any])?.first as? [String: Any]
        let markers = (metadata?["Marker"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
        var out = SkipMarkers(source: "Plex")
        if let intro = markers.first(where: { $0["type"] as? String == "intro" }), let end = finite(intro["endTimeOffset"]) {
            out.introStart = (finite(intro["startTimeOffset"]) ?? 0) / 1000; out.introEnd = end / 1000
        }
        if let credits = markers.first(where: { $0["type"] as? String == "credits" }), let start = finite(credits["startTimeOffset"]) { out.creditsStart = start / 1000 }
        return merge(out)
    }
    /// Jellyfin 10.10+ `MediaSegments/{id}`: ticks of 100 ns.
    static func jellyfin(_ body: [String: Any]) -> SkipMarkers? {
        let segments = (body["Items"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
        var out = SkipMarkers(source: "Jellyfin")
        if let intro = segments.first(where: { $0["Type"] as? String == "Intro" }), let end = finite(intro["EndTicks"]) {
            out.introStart = (finite(intro["StartTicks"]) ?? 0) / 10_000_000; out.introEnd = end / 10_000_000
        }
        if let outro = segments.first(where: { $0["Type"] as? String == "Outro" }), let start = finite(outro["StartTicks"]) { out.creditsStart = start / 10_000_000 }
        return merge(out)
    }
    /// Emby item chapters with a `MarkerType`: ticks of 100 ns.
    static func emby(_ body: [String: Any]) -> SkipMarkers? {
        let chapters = (body["Chapters"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
        func time(_ type: String) -> Double? { chapters.first { $0["MarkerType"] as? String == type }.flatMap { finite($0["StartPositionTicks"]) }.map { $0 / 10_000_000 } }
        var out = SkipMarkers(source: "Emby")
        if let end = time("IntroEnd") { out.introStart = time("IntroStart") ?? 0; out.introEnd = end }
        out.creditsStart = time("CreditsStart")
        return merge(out)
    }
}

extension EpisodeRef {
    /// The ids and numbers needed to look up an episode, from the episode itself and,
    /// when it has them, its series (for the season sizes and missing ids).
    init?(media: Media, series: Media? = nil) {
        guard media.kind == .episode, let season = media.season, let episode = media.episode, season > 0, episode > 0, season <= 100_000, episode <= 100_000 else { return nil }
        let own = media.websiteItem?.ids ?? [:], parent = series?.websiteItem?.ids ?? [:]
        func id(_ key: String, _ pattern: String) -> String? {
            Self.head(own[key], pattern) ?? Self.head(parent[key], pattern)
        }
        let tmdb = id("tmdb", "^[0-9]{1,9}$"), imdb = id("imdb", "^tt[0-9]{5,10}$")
        guard tmdb != nil || imdb != nil else { return nil }
        self.init(tmdb: tmdb, imdb: imdb, season: season, episode: episode, absolute: SkipMarkers.absoluteEpisode(series?.websiteItem?.seasons, season: season, episode: episode))
    }
    /// The series part of an addon id such as "46260:1:5" or "tt0409591:1:5".
    private static func head(_ value: String?, _ pattern: String) -> String? {
        guard let value, let head = value.split(separator: ":", omittingEmptySubsequences: false).first else { return nil }
        let trimmed = head.trimmingCharacters(in: .whitespaces)
        return trimmed.range(of: pattern, options: .regularExpression) != nil ? trimmed : nil
    }
}

extension Media {
    /// The raw markers kept with the title; apply them to the actual video duration.
    var markers: SkipMarkers? {
        get { SkipMarkers.merge(SkipMarkers(introStart: introStart, introEnd: introEnd, creditsStart: creditsStart, length: markersLength)) }
        set { introStart = newValue?.introEnd == nil ? nil : newValue?.introStart; introEnd = newValue?.introEnd; creditsStart = newValue?.creditsStart; markersLength = newValue?.creditsStart == nil ? nil : newValue?.length }
    }
}

private actor MarkerCache {
    static let shared = MarkerCache()
    private var entries: [String: Task<SkipMarkers?, Never>] = [:]
    private var order: [String] = []
    func value(_ key: String, make: @escaping @Sendable () async -> SkipMarkers?) async -> SkipMarkers? {
        if let pending = entries[key] { return await pending.value }
        let task = Task { await make() }
        entries[key] = task; order.append(key)
        if order.count > 500 { entries[order.removeFirst()] = nil }
        let result = await task.value
        // A failed lookup may work later; only keep answers.
        if result == nil, entries[key] == task { entries[key] = nil; order.removeAll { $0 == key } }
        return result
    }
}
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<SkipMarkers?, Never>?
    init(_ continuation: CheckedContinuation<SkipMarkers?, Never>) { self.continuation = continuation }
    func resume(_ value: SkipMarkers?) {
        lock.lock(); let pending = continuation; continuation = nil; lock.unlock()
        pending?.resume(returning: value)
    }
}
