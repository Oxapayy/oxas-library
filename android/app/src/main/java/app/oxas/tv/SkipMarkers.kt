package app.oxas.tv

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Intro and credits times fitted to the video being played. The same rules as applyMarkers,
 * upNextAt and inIntro in desktop/src/markers.ts; keep them in step. All times in seconds.
 */
internal object SkipMarkers {
    data class Applied(val introStart: Double? = null, val introEnd: Double? = null, val creditsStart: Double? = null)

    private fun Double?.finite() = this?.takeIf { it.isFinite() }

    /**
     * Credits measured on a release of a different length move with the end of the video; an intro
     * in the second half, or credits in the first, cannot be right for this video and are dropped.
     */
    fun apply(introStart: Double?, introEnd: Double?, creditsStart: Double?, length: Double?, duration: Double): Applied {
        val known = duration.isFinite() && duration > 0
        val start = max(0.0, introStart.finite() ?: 0.0)
        val end = introEnd.finite()
        val intro = end != null && end - start >= 10 && (!known || (end < duration * 0.5 && end < duration - 10))
        var credits = creditsStart.finite()
        var kept: Double? = null
        if (credits != null && known) {
            val measured = length.finite()
            // A longer release moves the credits later; a shorter one usually only lacks the
            // preview after them, so the time stays unless it no longer fits.
            val shift = if (measured != null && measured != 0.0 && abs(duration - measured) <= 90) duration - measured else 0.0
            if (shift > 0 || (shift < 0 && credits >= duration - 10)) credits += shift
            if (credits > duration * 0.5 && credits < duration - 3) kept = credits
        }
        return Applied(if (intro) start else null, if (intro) end else null, kept)
    }

    /** When the next-episode countdown starts: at the credits, else near the end. */
    fun upNextAt(duration: Double, credits: Double?): Double =
        if (credits != null && credits.isFinite() && credits > duration / 2 && credits < duration) credits
        else max(0.0, duration - max(5.0, min(30.0, duration * 0.02)))

    /** Whether the Skip Intro button shows at this position. */
    fun inIntro(position: Double, applied: Applied): Boolean {
        val end = applied.introEnd ?: return false
        return position >= (applied.introStart ?: 0.0) && position < end - 1
    }
}
