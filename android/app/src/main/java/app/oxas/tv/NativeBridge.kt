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
 *   When Android restarted only the player, reports wait until the library page is back.
 */
class NativeBridge private constructor(private val activity: ComponentActivity, private val web: WebView) {
    private val pool = Executors.newFixedThreadPool(6)
    private val main = Handler(Looper.getMainLooper())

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

        private const val REPORTS = "playback-reports"

        /** Reports playback position from the native player to the library (resume and sync). */
        fun playbackEvent(context: Context, event: JSONObject) {
            val bridge = current
            if (bridge != null) { bridge.evaluate("window.__oxaPlayback && window.__oxaPlayback($event)"); return }
            // No library page (Android restarted only the player): keep the latest report per title.
            val reports = context.getSharedPreferences(REPORTS, Context.MODE_PRIVATE)
            val id = event.optString("id").takeIf { it.isNotEmpty() } ?: return
            val stored = reports.getString(id, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
            if (stored?.optBoolean("ended") == true && !event.optBoolean("ended")) return
            reports.edit().putString(id, event.toString()).apply()
        }

        /** Sends the reports kept while the library page was gone, once it has loaded again. */
        fun replayPending(context: Context) {
            val bridge = current ?: return
            val reports = context.getSharedPreferences(REPORTS, Context.MODE_PRIVATE)
            val events = reports.all.values.mapNotNull { (it as? String)?.let { raw -> runCatching { JSONObject(raw) }.getOrNull() } }
            if (events.isEmpty()) return
            reports.edit().clear().apply()
            for (event in events) bridge.evaluate("window.__oxaPlayback && window.__oxaPlayback(${event.put("replayed", true)})")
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
        // Subtitles go to a file: the text can be larger than an activity's launch data may be.
        val caption = details.optString("captionText")
        details.remove("captionText")
        val folder = File(activity.cacheDir, "captions")
        folder.listFiles()?.forEach { it.delete() }
        if (caption.isNotEmpty()) try {
            folder.mkdirs()
            val file = File(folder, UUID.randomUUID().toString() + ".vtt")
            file.writeText(caption)
            details.put("captionFile", file.absolutePath)
        } catch (_: Exception) { /* Play without subtitles. */ }
        main.post {
            activity.startActivity(Intent(activity, PlayerActivity::class.java).putExtra(PlayerActivity.EXTRA, details.toString()))
        }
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
