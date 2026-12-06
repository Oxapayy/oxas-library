package app.oxas.tv

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.ComponentActivity
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors

/**
 * What the web interface can ask of Android, exposed to the page as `OxaNative`.
 *
 * - `request` performs one HTTP request for the provider code (no browser cross-origin limits,
 *   plain HTTP allowed). Redirects are returned to the page, which applies the same address
 *   policy as the desktop app before following them.
 * - `play` opens the native player; its progress comes back through [playbackEvent].
 *   When Android restarted only the player, or the page is still loading, reports wait until
 *   the library page is ready.
 * - The player asks the page for the next episode ([requestNext]) and for another server after
 *   a media error ([playbackFailed]); the page answers with `play` or `playerMessage`.
 */
class NativeBridge private constructor(private val activity: ComponentActivity, private val web: WebView) {
    private val pool = Executors.newFixedThreadPool(6)
    private val main = Handler(Looper.getMainLooper())
    /** False while the page loads: its scripts are not there to receive events yet. */
    @Volatile private var pageReady = false

    companion object {
        private const val DEFAULT_LIMIT = 16L * 1024 * 1024
        private const val MAX_LIMIT = 64L * 1024 * 1024
        private var current: NativeBridge? = null

        fun attach(activity: ComponentActivity, web: WebView) {
            val bridge = NativeBridge(activity, web)
            current = bridge
            web.addJavascriptInterface(bridge, "OxaNative")
        }

        fun detach(web: WebView) {
            if (current?.web === web) { current?.pool?.shutdownNow(); current = null }
        }

        fun pageStarted(web: WebView) {
            current?.takeIf { it.web === web }?.pageReady = false
        }

        /** The page has loaded: events go straight to it again, and the ones kept meanwhile go in now. */
        fun pageFinished(context: Context, web: WebView) {
            current?.takeIf { it.web === web }?.pageReady = true
            replayPending(context)
        }

        private fun ready() = current?.takeIf { it.pageReady }

        /**
         * The player's open question to the page ([requestNext] or [playbackFailed]). The page
         * echoes its token with the answer; an answer to an older question, or one that arrives
         * after the asking player closed, is dropped instead of reaching a newer, unrelated player.
         */
        private class Pending(val token: String, val player: WeakReference<PlayerActivity>)
        private val lock = Any()
        private var pending: Pending? = null
        private var requests = 0L

        private const val REPORTS = "playback-reports"

        /** Reports playback position from the native player to the library (resume and sync). */
        fun playbackEvent(context: Context, event: JSONObject) {
            val bridge = ready()
            if (bridge != null) { bridge.evaluate("window.__oxaPlayback && window.__oxaPlayback($event)"); return }
            // No library page yet (Android restarted only the player, or it is loading): keep the latest report per title.
            val reports = context.getSharedPreferences(REPORTS, Context.MODE_PRIVATE)
            val id = event.optString("id").takeIf { it.isNotEmpty() } ?: return
            val stored = reports.getString(id, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
            if (stored?.optBoolean("ended") == true && !event.optBoolean("ended")) return
            reports.edit().putString(id, event.toString()).apply()
        }

        /** Sends the reports kept while the library page was gone, once it has loaded again. */
        fun replayPending(context: Context) {
            val bridge = ready() ?: return
            val reports = context.getSharedPreferences(REPORTS, Context.MODE_PRIVATE)
            val events = reports.all.values.mapNotNull { (it as? String)?.let { raw -> runCatching { JSONObject(raw) }.getOrNull() } }
            if (events.isEmpty()) return
            reports.edit().clear().apply()
            for (event in events) bridge.evaluate("window.__oxaPlayback && window.__oxaPlayback(${event.put("replayed", true)})")
        }

        /**
         * Asks the page for the next episode after [id]. Without a ready page, [unavailable] runs
         * instead, and the player closes as before; the queued ended report still goes in.
         */
        fun requestNext(player: PlayerActivity, id: String, unavailable: () -> Unit) =
            ask(player, "window.__oxaNext", JSONObject.quote(id), unavailable)

        /** Asks the page to play [id] from another server, at [seconds]. */
        fun playbackFailed(player: PlayerActivity, id: String, seconds: Double, unavailable: () -> Unit) =
            ask(player, "window.__oxaPlaybackFailed", "${JSONObject.quote(id)}, ${if (seconds.isFinite()) seconds else 0.0}", unavailable)

        /** Called on the main thread when [player] closes or plays something else: its question is void. */
        fun stopAwaiting(player: PlayerActivity) = synchronized(lock) {
            if (pending?.player?.get() === player) pending = null
        }

        private fun ask(player: PlayerActivity, function: String, arguments: String, unavailable: () -> Unit) {
            val bridge = ready()
            if (bridge == null) { unavailable(); return }
            val token = synchronized(lock) { (++requests).toString().also { pending = Pending(it, WeakReference(player)) } }
            bridge.main.post {
                bridge.web.evaluateJavascript("typeof $function === 'function' ? ($function($arguments, ${JSONObject.quote(token)}), true) : false") { started ->
                    if (started != "true" && claim(token) != null) unavailable()
                }
            }
        }

        /** Takes the answer to [token]: the player that asked, if it is still the open one and waiting. */
        private fun claim(token: String): PlayerActivity? = synchronized(lock) {
            val asked = pending?.takeIf { token.isNotEmpty() && it.token == token } ?: return null
            pending = null
            asked.player.get()?.takeIf { !it.isFinishing && !it.isDestroyed && it === PlayerActivity.running() }
        }
    }

    @JavascriptInterface
    fun version(): String = BuildConfigCompat.versionName(activity)

    @JavascriptInterface
    fun request(id: String, url: String, options: String) {
        pool.execute {
            val result = try {
                perform(url, JSONObject(options))
            } catch (e: ResponseTooLarge) {
                JSONObject().put("error", "The server response exceeds the size limit.").put("limit", true)
            } catch (e: DisallowedAddress) {
                JSONObject().put("error", "This request resolves to a disallowed network address.")
            } catch (e: Exception) {
                JSONObject().put("error", "Could not connect to this source. Check its address and network access.")
            }
            evaluate("window.__oxaNet && window.__oxaNet.done(${JSONObject.quote(id)}, $result)")
        }
    }

    /** Opens an https link (privacy policy, support pages) in the device's browser, if it has one. */
    @JavascriptInterface
    fun openExternal(url: String) {
        if (!url.startsWith("https://")) return
        main.post {
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) { /* No browser on this device (common on TVs). */ }
        }
    }

    @JavascriptInterface
    fun play(playback: String) {
        val details = try { JSONObject(playback) } catch (_: Exception) { return }
        // An answer to the player's question; dropped when that player closed or asked something else since.
        val request = details.optString("request")
        if (request.isNotEmpty() && claim(request) == null) return
        details.remove("request")
        // Subtitles go to a file: the text can be larger than an activity's launch data may be.
        // Files, not cache: Android may clear the cache while a paused player still needs it.
        val caption = details.optString("captionText")
        details.remove("captionText")
        val folder = File(activity.filesDir, "captions")
        var kept: File? = null
        if (caption.isNotEmpty()) try {
            folder.mkdirs()
            val file = File(folder, UUID.randomUUID().toString() + ".vtt")
            file.writeText(caption)
            details.put("captionFile", file.absolutePath)
            kept = file
        } catch (_: Exception) { /* Play without subtitles. */ }
        // This video replaces whatever played before, so only its own subtitles stay.
        folder.listFiles()?.forEach { if (it != kept) it.delete() }
        main.post {
            // A running player swaps the video in place (onNewIntent); the library does not show in between.
            activity.startActivity(
                Intent(activity, PlayerActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra(PlayerActivity.EXTRA, details.toString())
            )
        }
    }

    /**
     * Shows the page's answer in the player: no next episode, no other server, or an error.
     * With [finish], the player closes after a moment. [request] is the token of the question it
     * answers; returns false, showing nothing, when the asking player is gone or asked again since.
     */
    @JavascriptInterface
    fun playerMessage(text: String, finish: Boolean, request: String): Boolean {
        val player = claim(request) ?: return false
        main.post { if (!player.isFinishing) player.showMessage(text.take(300), finish) }
        return true
    }

    private fun evaluate(script: String) = main.post { web.evaluateJavascript(script, null) }

    private class ResponseTooLarge : IOException()
    private class DisallowedAddress : IOException()

    private fun perform(raw: String, options: JSONObject): JSONObject {
        val url = URL(raw)
        if (url.protocol != "http" && url.protocol != "https") throw IOException("Unsupported address")
        val addresses = InetAddress.getAllByName(url.host)
        if (addresses.isEmpty() || addresses.any { NetworkPolicy.isMetadataService(it) }) throw DisallowedAddress()
        if (options.optBoolean("publicOnly") && addresses.any { !NetworkPolicy.isPublic(it) }) throw DisallowedAddress()

        val connection = url.openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 20_000
        connection.readTimeout = 30_000
        connection.requestMethod = options.optString("method", "GET").uppercase()
        options.optJSONObject("headers")?.let { headers ->
            for (name in headers.keys()) {
                val value = headers.optString(name)
                if (value.isNotEmpty() && !value.contains('\r') && !value.contains('\n')) connection.setRequestProperty(name, value)
            }
        }
        if (options.has("body")) {
            connection.doOutput = true
            connection.outputStream.use { it.write(options.getString("body").toByteArray()) }
        }
        try {
            val status = connection.responseCode
            val limit = options.optLong("limit", DEFAULT_LIMIT).coerceIn(1, MAX_LIMIT)
            val body = if (connection.requestMethod == "HEAD") ByteArray(0) else readLimited(
                (if (status >= 400) connection.errorStream else connection.inputStream), limit
            )
            val headers = JSONObject()
            for ((name, values) in connection.headerFields) {
                if (name != null && values != null) headers.put(name.lowercase(), values.joinToString(", "))
            }
            return JSONObject()
                .put("status", status)
                .put("url", url.toString())
                .put("headers", headers)
                .put("body", Base64.encodeToString(body, Base64.NO_WRAP))
        } finally {
            connection.disconnect()
        }
    }

    private fun readLimited(stream: java.io.InputStream?, limit: Long): ByteArray {
        if (stream == null) return ByteArray(0)
        stream.use { input ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                total += n
                if (total > limit) throw ResponseTooLarge()
                out.write(buffer, 0, n)
            }
            return out.toByteArray()
        }
    }
}
