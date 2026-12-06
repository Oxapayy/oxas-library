import SwiftUI
import AVKit
import Observation

@MainActor @Observable final class PlayerSession {
    let player = AVPlayer()
    var current: Media
    var failure: String?
    var subtitle = ""
    var externalCaptions = true
    var captionCues: [CaptionCue] = []
    var hasCaptions = false
    var completed = false
    var seconds: Double = 0
    var duration: Double = 0
    var isPlaying = false
    var countdown: Int?
    var nextCancelled = false
    var switchingEpisode = false
    /// Whether the "Loading next episode…" card shows; its Cancel stops `nextTask`.
    var loadingNext = false
    private var nextTask: Task<Void, Never>?
    /// Set when an automatic next episode failed or ended at the server list, so the
    /// countdown does not re-arm (and refetch) for the rest of these credits.
    private var nextHeld = false
    /// Whether the Skip Intro button shows; it hides after use until the position leaves the intro.
    var skipIntroVisible = false
    private var introDismissed = false
    var showsSkipIntro: Bool { skipIntroVisible && failure == nil }
    /// A short message over the video, such as a server switch.
    var notice: String?
    private var noticeTask: Task<Void, Never>?
    /// Where a server switch continues the same episode.
    private var resumeAt: (id: String, seconds: Double)?
    var audioOptions: [AVMediaSelectionOption] = []
    var subtitleOptions: [AVMediaSelectionOption] = []
    var audioGroup: AVMediaSelectionGroup?
    var subtitleGroup: AVMediaSelectionGroup?
    var pip: AVPictureInPictureController?
    private var countdownTask: Task<Void, Never>?
    var hasNextEpisode: Bool { store?.nextEpisode(current) != nil }
    weak var store: AppStore?
    private var observer: Any?
    private var statusObserver: NSKeyValueObservation?
    private var controlObserver: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var stallObserver: NSObjectProtocol?
    private var loadEpoch = UUID()
    private var closed = false
    private var lastSaved: Double = -10
    private var setupTask: Task<Void, Never>?
    init(playback: Playback, store: AppStore) {
        current = playback.media; self.store = store
        setupTask = Task { await load(playback.media, url: playback.url) }
    }
    func load(_ media: Media, url: URL) async {
        guard !closed else { return }; let token = UUID(); loadEpoch = token
        countdownTask?.cancel(); countdown = nil; nextCancelled = false; nextHeld = false; skipIntroVisible = false; introDismissed = false; seconds = 0; duration = 0; audioOptions = []; subtitleOptions = []; audioGroup = nil; subtitleGroup = nil
        stopObserving(); externalCaptions = store?.state.preferences.subtitleLanguage != "off"; current = media; subtitle = ""; captionCues = []; failure = nil; completed = false; hasCaptions = false; lastSaved = -10
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
            try AVAudioSession.sharedInstance().setActive(true)
            var options: [String: Any] = [:]
            if !url.isFileURL, let api = try? store?.api(media.sourceID), URLPolicy.sameOrigin(api.base, url), api.source.kind == .webdav {
                options["AVURLAssetHTTPHeaderFieldsKey"] = api.authHeaders
            }
            if !url.isFileURL, let headers = media.playbackHeaders, !headers.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = headers }
            let asset = AVURLAsset(url: url, options: options)
            let item = AVPlayerItem(asset: asset)
            player.replaceCurrentItem(with: item)
            controlObserver = player.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
                Task { @MainActor in self?.isPlaying = player.timeControlStatus == .playing; if player.timeControlStatus == .paused { self?.save(force: true) } }
            }
            statusObserver = item.observe(\.status, options: [.new]) { [weak self] item, _ in
                if item.status == .failed { Task { @MainActor in await self?.itemFailed(token) } }
            }
            observer = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main) { [weak self] time in
                Task { @MainActor in self?.tick(time.seconds) }
            }
            endObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in Task { @MainActor in await self?.ended() } }
            stallObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { [weak self] _ in Task { @MainActor in self?.failure = "Playback was interrupted. Check your connection and tap Retry." } }
            let resume = resumeAt; resumeAt = nil
            if let resume, resume.id == media.id, resume.seconds > 0 {
                await player.seek(to: CMTime(seconds: resume.seconds, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            } else if let saved = store?.state.progress[media.id], !saved.completed, saved.seconds > 0, media.kind != .channel {
                await player.seek(to: CMTime(seconds: saved.seconds, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            }
            // Start immediately; track/subtitle discovery must not delay playback.
            guard token == loadEpoch, !closed, !Task.isCancelled else { return }
            player.play()
            if let store {
                if let group = try? await asset.loadMediaSelectionGroup(for: .audible) {
                    audioGroup = group; audioOptions = group.options
                    let options = AVMediaSelectionGroup.mediaSelectionOptions(from: group.options, with: Locale(identifier: store.state.preferences.audioLanguage))
                    guard token == loadEpoch, !closed else { return }
                    if let option = options.first { item.select(option, in: group) }
                }
                if let group = try? await asset.loadMediaSelectionGroup(for: .legible) {
                    subtitleGroup = group; subtitleOptions = group.options
                    if store.state.preferences.subtitleLanguage == "off" { item.select(nil, in: group) }
                    else {
                        let options = AVMediaSelectionGroup.mediaSelectionOptions(from: group.options, with: Locale(identifier: store.state.preferences.subtitleLanguage))
                        guard token == loadEpoch, !closed else { return }
                    if let option = options.first { item.select(option, in: group) }
                    }
                }
                if let path = media.subtitlePath, let root = store.disk?.mediaRoot, let local = URLPolicy.relativeFile(path, root: root), let text = try? String(contentsOf: local, encoding: .utf8) {
                    captionCues = CaptionParser.parse(text)
                } else if !url.isFileURL, store.state.preferences.subtitleLanguage != "off", let api = try? store.api(media.sourceID),
                          let captionURL = try? await api.captionURL(media, language: store.state.preferences.subtitleLanguage),
                          let data = try? await HTTPClient.shared.data(captionURL, source: api.source), let text = String(data: data, encoding: .utf8) {
                    captionCues = CaptionParser.parse(text)
                }
                guard token == loadEpoch, !closed else { return }
                hasCaptions = !captionCues.isEmpty
                if hasCaptions, let group = try? await asset.loadMediaSelectionGroup(for: .legible) { item.select(nil, in: group) }
            }
        } catch { failure = "The player could not start. Close it and try this title again." }
    }
    func tick(_ seconds: Double) {
        guard seconds.isFinite else { return }
        self.seconds = seconds
        let actual = player.currentItem?.duration.seconds ?? current.duration
        duration = actual.isFinite && actual > 0 ? actual : current.duration
        isPlaying = player.timeControlStatus == .playing
        let applied = current.markers?.apply(duration: duration) ?? AppliedMarkers()
        let prompt = PlaybackPolicy.nextEpisodePrompt(at: seconds, duration: duration, creditsStart: applied.creditsStart)
        if !prompt { nextHeld = false }
        if current.kind == .episode, store?.state.preferences.autoplay == true, hasNextEpisode, !nextCancelled, !nextHeld, countdown == nil, prompt { beginCountdown() }
        if !prompt, countdown != nil { cancelCountdown(permanently: false) }
        let intro = SkipMarkers.inIntro(seconds, applied)
        if !intro { introDismissed = false }
        skipIntroVisible = intro && !introDismissed && countdown == nil
        let at = seconds + current.subtitleDelay
        subtitle = externalCaptions ? captionCues.first { $0.start <= at && $0.end > at }?.text ?? "" : ""
        if abs(seconds - lastSaved) >= 5 { save(); lastSaved = seconds }
    }
    func save(force: Bool = false) {
        let seconds = player.currentTime().seconds
        guard player.currentItem != nil, seconds.isFinite, !completed else { return }
        store?.record(current, seconds: seconds, duration: player.currentItem?.duration.seconds ?? current.duration, force: force)
    }
    func skip(_ seconds: Double) {
        let current = player.currentTime().seconds
        guard current.isFinite else { return }
        let duration = player.currentItem?.duration.seconds ?? .infinity
        player.seek(to: CMTime(seconds: min(duration.isFinite ? duration : .infinity, max(0, current + seconds)), preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }
    func skipIntro() {
        guard failure == nil, let end = current.markers?.apply(duration: duration).introEnd else { return }
        introDismissed = true; skipIntroVisible = false
        player.seek(to: CMTime(seconds: end, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    }
    func showNotice(_ text: String) {
        notice = text; noticeTask?.cancel()
        UIAccessibility.post(notification: .announcement, argument: text)
        noticeTask = Task { try? await Task.sleep(for: .seconds(4)); if !Task.isCancelled { notice = nil } }
    }
    private func itemFailed(_ token: UUID) async {
        guard token == loadEpoch, !closed else { return }
        skipIntroVisible = false
        if await playAlternate(token) { return }
        guard token == loadEpoch, !closed else { return }
        failure = current.websiteItem == nil ? "This video could not be played. Check the connection and your server’s compatible playback formats." : "This server’s stream could not be played. Try another server or retry with a fresh stream."
    }
    /// After the stream of an episode that autoplay started fails, tries the servers
    /// that were ranked after it, continuing at the same position.
    private func playAlternate(_ token: UUID) async -> Bool {
        guard let store, var active = store.playback, active.autoStarted, !active.alternatives.isEmpty, active.media.id == current.id, current.websiteItem != nil, !switchingEpisode else { return false }
        switchingEpisode = true; defer { switchingEpisode = false }
        let position = player.currentTime().seconds
        var failed = active.selectedSource
        var base = active.media; base.subtitleURL = nil; base.subtitleLanguage = nil
        guard let api = try? store.api(base.sourceID), let connection = try? await clientConnection(api) else { return false }
        let client = WebsiteLibrary(source: api.source, endpoint: api.base), series = store.seriesItem(for: base)
        var attempts = 0
        while !active.alternatives.isEmpty, attempts < SkipMarkers.maxServerAttempts {
            let choice = active.alternatives.removeFirst(); attempts += 1
            showNotice("\(failed.map { Self.label($0, beside: choice) } ?? "This server") didn’t work. Trying \(Self.label(choice, beside: failed))…")
            let prepared = try? await client.playable(base, connection: connection, subtitleLanguage: store.state.preferences.subtitleLanguage, selected: choice, series: series)
            guard token == loadEpoch, !closed else { return true }
            guard let prepared, let url = prepared.stream else { failed = choice; continue }
            if position.isFinite, position > 0 { resumeAt = (prepared.id, position) }
            store.playback = Playback(id: active.id, selectedSource: choice, media: prepared, url: url, alternatives: active.alternatives, autoStarted: true)
            return true
        }
        if store.playback?.id == active.id { store.playback?.alternatives = active.alternatives }
        notice = nil
        return false
    }
    /// huhu lists one server name per language and quality ("Server B1" in German and in
    /// Japanese), so a name shared with the other server gets its quality and languages.
    private static func label(_ server: WebsiteStream, beside other: WebsiteStream?) -> String {
        guard let other, other.name == server.name else { return server.name }
        let languages = server.languages?.map { Locale(identifier: "en").localizedString(forLanguageCode: $0) ?? $0 }.joined(separator: ", ")
        let details = [server.quality, languages].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return details.isEmpty ? server.name : "\(server.name) (\(details))"
    }
    private func ended() async {
        guard let store else { return }
        let duration = player.currentItem?.duration.seconds ?? current.duration
        store.record(current, seconds: duration.isFinite ? duration : player.currentTime().seconds, duration: duration, ended: true); completed = true
        guard store.state.preferences.autoplay, !nextCancelled else { return }
        nextHeld = false
        await findNextSeason()
        if hasNextEpisode { beginCountdown() }
    }
    private func findNextSeason() async {
        guard let store else { return }
        if store.nextEpisode(current) == nil, current.websiteItem != nil, let parentID = current.seriesID,
           let series = store.catalog.first(where: { $0.sourceID == current.sourceID && $0.providerID == parentID && $0.kind == .series }),
           let season = series.websiteItem?.seasons.filter({ $0.number > (current.season ?? 0) }).min(by: { $0.number < $1.number }) {
            await store.loadWebsiteSeason(series, number: season.number)
        }
    }
    func beginCountdown() {
        guard countdown == nil, !nextCancelled, !switchingEpisode else { return }
        countdown = 3
        let token = loadEpoch
        countdownTask = Task {
            while !Task.isCancelled, token == loadEpoch, !closed, let value = countdown, value > 0 {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, token == loadEpoch, !closed else { return }
                if player.timeControlStatus == .playing || completed { countdown = value - 1 }
            }
            guard !Task.isCancelled, token == loadEpoch, !closed, countdown == 0 else { return }
            startNext()
        }
    }
    func cancelCountdown(permanently: Bool = true) { countdownTask?.cancel(); countdown = nil; if permanently { nextCancelled = true } }
    func seek(to value: Double) { guard value.isFinite else { return }; player.seek(to: CMTime(seconds: min(max(0, value), duration), preferredTimescale: 600)) }
    func togglePlayback() { if player.timeControlStatus == .playing { player.pause() } else { player.play() } }
    func startNext() {
        guard !closed, !switchingEpisode else { return }
        countdownTask?.cancel()
        nextTask = Task { await playNext() }
    }
    /// Stops loading the next episode; the countdown can come back after a seek before the credits.
    func cancelNext() { nextTask?.cancel(); nextTask = nil; loadingNext = false; nextHeld = true }
    private func playNext() async {
        guard let store, !closed, !switchingEpisode else { return }
        switchingEpisode = true; loadingNext = true
        defer { switchingEpisode = false; loadingNext = false }
        let token = loadEpoch, revision = store.playback?.revision
        // Up to six servers can take a while; a source change, retry, close or Cancel meanwhile wins.
        func stale() -> Bool { closed || Task.isCancelled || token != loadEpoch || store.playback?.revision != revision }
        if !completed {
            let position = player.currentTime().seconds, total = player.currentItem?.duration.seconds ?? current.duration
            // Leaving at the credits finishes the episode (record() alone only counts the last 30 s),
            // and `completed` stops later saves from overwriting that while the next one loads.
            if countdown != nil || PlaybackPolicy.nextEpisodePrompt(at: position, duration: total, markers: current.markers) {
                let length = total.isFinite && total > 0 ? total : position
                store.record(current, seconds: length, duration: length, ended: true); completed = true
            } else { save() }
        }
        countdown = nil
        await findNextSeason()
        guard !stale(), let next = store.nextEpisode(current) else { return }
        do {
            var url: URL?
            var prepared = next, chosen: WebsiteStream?, alternatives: [WebsiteStream] = []
            if let local = store.localURL(next) { url = local }
            else {
                let api = try store.api(next.sourceID)
                if next.websiteItem != nil {
                    let client = WebsiteLibrary(source: api.source, endpoint: api.base), connection = try await clientConnection(api)
                    let (detailed, choices) = try await client.sources(next, connection: connection)
                    guard !stale() else { return }
                    // The same server first (servers differ in language), then the closest others.
                    let ranked = store.playback?.selectedSource.map { SkipMarkers.rankChoices(choices, prior: $0) } ?? []
                    let series = store.seriesItem(for: next)
                    for (index, choice) in ranked.prefix(SkipMarkers.maxServerAttempts).enumerated() {
                        let resolved = try? await client.playable(detailed, connection: connection, subtitleLanguage: store.state.preferences.subtitleLanguage, selected: choice, series: series)
                        guard !stale() else { return }
                        guard let resolved, let stream = resolved.stream else { continue }
                        prepared = resolved; url = stream; chosen = choice; alternatives = Array(ranked.dropFirst(index + 1))
                        break
                    }
                    guard url != nil else {
                        // No server resolved: let the viewer choose one for the next episode.
                        player.pause(); nextHeld = true
                        store.sourceSelection = SourceSelection(media: detailed, choices: choices)
                        return
                    }
                } else { prepared = try await api.preparePlayback(next, subtitleLanguage: store.state.preferences.subtitleLanguage); url = try await api.playbackURL(prepared) }
            }
            guard let url, !stale() else { return }
            if let active = store.playback { store.playback = Playback(id: active.id, selectedSource: chosen, media: prepared, url: url, alternatives: alternatives, autoStarted: chosen != nil) } else { await load(prepared, url: url) }
        }
        catch is CancellationError { }
        // The error must not land on the episode that is still showing, whose Retry would replay it.
        catch { if !stale() { nextHeld = true; showNotice("The next episode could not be loaded. Your progress has been saved.") } }
    }
    private func stopObserving() {
        if let observer { player.removeTimeObserver(observer); self.observer = nil }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver); self.endObserver = nil }
        if let stallObserver { NotificationCenter.default.removeObserver(stallObserver); self.stallObserver = nil }
        statusObserver = nil; controlObserver = nil
    }
    private func clientConnection(_ api: MediaAPI) async throws -> WebsiteConnection { try await WebsiteLibrary(source: api.source, endpoint: api.base).discover() }
    func close() { countdownTask?.cancel(); nextTask?.cancel(); noticeTask?.cancel(); pip?.stopPictureInPicture(); closed = true; loadEpoch = UUID(); setupTask?.cancel(); save(force: true); player.pause(); stopObserving(); player.replaceCurrentItem(with: nil) }
}
final class VideoSurface: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var videoLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}
struct NativePlayer: UIViewRepresentable {
    let session: PlayerSession
    let fill: Bool
    func makeUIView(context: Context) -> VideoSurface {
        let surface = VideoSurface(); surface.backgroundColor = .black; surface.videoLayer.player = session.player
        if AVPictureInPictureController.isPictureInPictureSupported() {
            let pip = AVPictureInPictureController(playerLayer: surface.videoLayer)
            pip?.canStartPictureInPictureAutomaticallyFromInline = true; session.pip = pip
        }
        return surface
    }
    func updateUIView(_ surface: VideoSurface, context: Context) {
        surface.videoLayer.player = session.player; surface.videoLayer.videoGravity = fill ? .resizeAspectFill : .resizeAspect
    }
}
struct PlaybackScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    let playback: Playback
    @State private var session: PlayerSession?
    @State private var retrying = false
    @State private var retryTask: Task<Void, Never>?
    @State private var fill = false
    @State private var controls = true
    @State private var resumeAfterSource = false
    var body: some View {
        GeometryReader { geometry in
            if let session {
                ZStack {
                    Color.black
                    NativePlayer(session: session, fill: fill).ignoresSafeArea().onTapGesture { withAnimation(OxaTheme.motion(reduceMotion, duration: 0.15)) { controls.toggle() } }.accessibilityIdentifier("video-surface")
                    if controls {
                        // Soft scrims keep the chrome readable over bright video; taps pass through to the surface.
                        VStack(spacing: 0) {
                            LinearGradient(stops: [.init(color: .black.opacity(contrast == .increased ? 0.92 : 0.78), location: 0), .init(color: .black.opacity(contrast == .increased ? 0.85 : 0.66), location: 0.6), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom).frame(height: max(geometry.safeAreaInsets.top, 8) + 120)
                            Spacer(minLength: 0)
                            LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black.opacity(contrast == .increased ? 0.88 : 0.7), location: 0.35), .init(color: .black.opacity(contrast == .increased ? 0.94 : 0.82), location: 1)], startPoint: .top, endPoint: .bottom).frame(height: max(geometry.safeAreaInsets.bottom, 8) + 220)
                        }.allowsHitTesting(false).accessibilityHidden(true)
                        VStack(spacing: 12) {
                            HStack(spacing: 12) {
                                Button { session.close(); dismiss() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }.accessibilityLabel("Close player")
                                VStack(alignment: .leading, spacing: 3) { Text(session.current.displayTitle).font(.headline).lineLimit(1); if session.current.kind == .episode { Text("\(session.current.episodeLabel) · \(session.current.title)").font(.caption).lineLimit(1) } }
                                Spacer(minLength: 0)
                                AirPlayRoute().frame(width: 44, height: 44).accessibilityLabel("AirPlay")
                                Button { fill.toggle() } label: { Image(systemName: fill ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right").frame(width: 44, height: 44) }.accessibilityLabel(fill ? "Fit video" : "Fill screen")
                            }.padding(.horizontal, 8).contentShape(Rectangle())
                            Spacer(minLength: 0)
                            if session.failure == nil {
                                HStack(spacing: 36) {
                                    Button { session.skip(-10) } label: { Image(systemName: "gobackward.10").font(.title).frame(width: 48, height: 48) }.accessibilityLabel("Back 10 seconds")
                                    Button { session.togglePlayback() } label: { Image(systemName: session.isPlaying ? "pause.fill" : "play.fill").font(.largeTitle).frame(width: 64, height: 64).glassPill(Circle()) }.accessibilityLabel(session.isPlaying ? "Pause" : "Play video")
                                    Button { session.skip(10) } label: { Image(systemName: "goforward.10").font(.title).frame(width: 48, height: 48) }.accessibilityLabel("Forward 10 seconds")
                                }
                            }
                            Spacer(minLength: 0)
                            VStack(spacing: 6) {
                                if session.current.kind != .channel {
                                    Slider(value: Binding(get: { min(session.seconds, max(1, session.duration)) }, set: { session.seek(to: $0) }), in: 0...max(1, session.duration)).tint(.white).accessibilityLabel("Playback position")
                                    HStack { Text(session.seconds.clock); Spacer(); Text("−" + max(0, session.duration - session.seconds).clock) }.font(.caption).monospacedDigit()
                                }
                                HStack(spacing: 14) {
                                    if session.current.websiteItem != nil { Button { changeSource(session) } label: { Image(systemName: "list.bullet.rectangle").frame(width: 44, height: 44) }.accessibilityLabel("Change source") }
                                    Menu {
                                        if session.hasCaptions { Button(session.externalCaptions ? "Turn subtitles off" : "Turn subtitles on") { session.externalCaptions.toggle() } }
                                        ForEach(Array(session.audioOptions.enumerated()), id: \.offset) { _, option in Button("Audio: " + option.displayName) { if let group = session.audioGroup { session.player.currentItem?.select(option, in: group) } } }
                                        ForEach(Array(session.subtitleOptions.enumerated()), id: \.offset) { _, option in Button("Subtitles: " + option.displayName) { if let group = session.subtitleGroup { session.externalCaptions = false; session.player.currentItem?.select(option, in: group) } } }
                                        Button("Subtitles off") { session.externalCaptions = false; if let group = session.subtitleGroup { session.player.currentItem?.select(nil, in: group) } }
                                    } label: { Image(systemName: "captions.bubble").frame(width: 44, height: 44) }.accessibilityLabel("Audio and subtitles")
                                    Menu { ForEach([0.75, 1, 1.25, 1.5, 2], id: \.self) { speed in Button("\(speed.formatted())×") { session.player.rate = Float(speed) } } } label: { Image(systemName: "speedometer").frame(width: 44, height: 44) }.accessibilityLabel("Playback speed")
                                    if let pip = session.pip { Button { pip.startPictureInPicture() } label: { Image(systemName: "pip.enter").frame(width: 44, height: 44) }.accessibilityLabel("Picture in Picture") }
                                    Spacer(minLength: 0)
                                    if session.hasNextEpisode { Button { session.startNext() } label: { Label(session.switchingEpisode ? "Loading…" : "Next episode", systemImage: "forward.end.fill") }.disabled(session.switchingEpisode).accessibilityIdentifier("next-episode") }
                                }.font(.subheadline.weight(.medium))
                            }.padding(.horizontal, 20).contentShape(Rectangle())
                        }.padding(.top, max(geometry.safeAreaInsets.top, 8)).padding(.bottom, max(geometry.safeAreaInsets.bottom, 8))
                    }
                    if !session.subtitle.isEmpty || session.showsSkipIntro {
                        // One column, so Skip Intro sits above a caption instead of covering it; it stays when the controls hide.
                        VStack(spacing: 12) {
                            Spacer()
                            if session.showsSkipIntro {
                                HStack {
                                    Spacer()
                                    Button { session.skipIntro() } label: { Label("Skip Intro", systemImage: "forward.end.fill").font(.headline).padding(.horizontal, 18).frame(minHeight: 44).background(.black.opacity(0.9), in: RoundedRectangle(cornerRadius: 14)) }
                                        .accessibilityLabel("Skip intro").accessibilityIdentifier("skip-intro")
                                }
                            }
                            if !session.subtitle.isEmpty { Text(session.subtitle).font(.system(size: 19, weight: .medium)).multilineTextAlignment(.center).padding(8).background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 5)).accessibilityIdentifier("playback-caption") }
                        }.padding(.bottom, controls ? 150 : 36).padding(.horizontal, 24)
                    }
                    if let notice = session.notice {
                        VStack { Text(notice).font(.subheadline.weight(.medium)).multilineTextAlignment(.center).padding(.horizontal, 16).padding(.vertical, 10).background(.black.opacity(0.9), in: Capsule()).accessibilityIdentifier("player-notice"); Spacer() }
                            .padding(.top, max(geometry.safeAreaInsets.top, 8) + (controls ? 60 : 8)).padding(.horizontal, 24).allowsHitTesting(false)
                    }
                    if let value = session.countdown {
                        VStack { Spacer(); HStack { Spacer(); VStack(alignment: .leading, spacing: 12) { Text("Next episode in \(value)…").font(.headline).accessibilityIdentifier("next-countdown"); HStack { Button("Play now") { session.startNext() }; Button("Cancel") { session.cancelCountdown() } } }.padding(20).background(.black.opacity(0.9), in: RoundedRectangle(cornerRadius: 18)).padding(.bottom, controls ? 150 : 36) } }.padding(.horizontal, 20)
                    }
                    if session.loadingNext, session.countdown == nil {
                        VStack { Spacer(); HStack { Spacer(); VStack(alignment: .leading, spacing: 12) { Text("Loading next episode…").font(.headline).accessibilityIdentifier("next-loading"); Button("Cancel") { session.cancelNext() }.accessibilityIdentifier("cancel-next") }.padding(20).background(.black.opacity(0.9), in: RoundedRectangle(cornerRadius: 18)).padding(.bottom, controls ? 150 : 36) } }.padding(.horizontal, 20)
                    }
                    if let error = session.failure { VStack(spacing: 16) { Text(error).multilineTextAlignment(.center); Button(retrying ? "Resolving…" : "Retry") { retrying = true; retryTask = Task { do { let fresh = try await store.retryPlayback(store.playback ?? playback); try Task.checkCancellation(); await session.load(fresh.media, url: fresh.url) } catch { session.failure = store.safeMessage(error) }; retrying = false } }.disabled(retrying).buttonStyle(.borderedProminent); if session.current.websiteItem != nil { Button("Try another server") { changeSource(session) } } }.padding(24).background(OxaTheme.surface, in: RoundedRectangle(cornerRadius: 16)).frame(maxWidth: 480).padding(20) }
                }.frame(width: geometry.size.width, height: geometry.size.height)
            } else { ProgressView("Opening player…").frame(maxWidth: .infinity, maxHeight: .infinity) }
        }.ignoresSafeArea().background(OxaTheme.ground).foregroundStyle(.white).statusBarHidden().onAppear { if session == nil { session = PlayerSession(playback: playback, store: store) } }.onDisappear { retryTask?.cancel(); session?.close() }
            .sheet(item: Binding(get: { store.sourceSelection }, set: { store.sourceSelection = $0 }), onDismiss: { if resumeAfterSource, session?.failure == nil { session?.player.play() }; resumeAfterSource = false }) { SourcePicker(selection: $0).environment(store) }
            .onChange(of: store.playback?.revision) { _, _ in if let next = store.playback { Task { await session?.load(next.media, url: next.url) } } }
            .onChange(of: scenePhase) { _, phase in if phase != .active { session?.save(force: true) } }
    }
    private func changeSource(_ session: PlayerSession) {
        resumeAfterSource = session.isPlaying; session.save(); session.player.pause()
        Task { do { try await store.requestSources(session.current) } catch { session.failure = store.safeMessage(error) } }
    }
}
struct AirPlayRoute: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView { let view = AVRoutePickerView(); view.tintColor = .white; view.activeTintColor = .white; view.prioritizesVideoDevices = true; return view }
    func updateUIView(_ uiView: AVRoutePickerView, context: Context) { }
}
