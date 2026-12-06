import Foundation

enum PlaybackPolicy {
    static func nextEpisodePrompt(at seconds: Double, duration: Double, creditsStart: Double?) -> Bool {
        guard seconds.isFinite, duration.isFinite, duration > 5, seconds >= 0 else { return false }
        return seconds >= SkipMarkers.upNextAt(duration: duration, credits: creditsStart)
    }
    /// The countdown starts at the credits as they apply to this video (shifted for a
    /// release of a different length, dropped when they cannot be right), else near the end.
    static func nextEpisodePrompt(at seconds: Double, duration: Double, markers: SkipMarkers?) -> Bool {
        nextEpisodePrompt(at: seconds, duration: duration, creditsStart: markers?.apply(duration: duration).creditsStart)
    }
}
