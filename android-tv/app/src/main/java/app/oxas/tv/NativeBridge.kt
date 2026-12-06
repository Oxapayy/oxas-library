package app.oxas.tv

import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.ComponentActivity
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URL
import java.util.concurrent.Executors

/**
 * What the web interface can ask of Android, exposed to the page as `OxaNative`.
 *
 * - `request` performs one HTTP request for the provider code (no browser cross-origin limits,
 *   plain HTTP allowed). Redirects are returned to the page, which applies the same address
 *   policy as the desktop app before following them.
 * - `play` opens the native player; its progress comes back through [playbackEvent].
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

        /** Reports playback position from the native player to the library (resume and sync). */
        fun playbackEvent(event: JSONObject) {
            current?.evaluate("window.__oxaPlayback && window.__oxaPlayback($event)")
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

    @JavascriptInterface
    fun play(playback: String) {
        main.post {
            activity.startActivity(Intent(activity, PlayerActivity::class.java).putExtra(PlayerActivity.EXTRA, playback))
        }
    }

    private fun evaluate(script: String) = main.post { web.evaluateJavascript(script, null) }

    private class ResponseTooLarge : IOException()
    private class DisallowedAddress : IOException()

    private fun perform(raw: String, options: JSONObject): JSONObject {
        val url = URL(raw)
        if (url.protocol != "http" && url.protocol != "https") throw IOException("Unsupported address")
        val addresses = InetAddress.getAllByName(url.host)
        if (addresses.isEmpty() || addresses.any { it.hostAddress == "169.254.169.254" }) throw DisallowedAddress()
        if (options.optBoolean("publicOnly") && addresses.any { !isPublic(it) }) throw DisallowedAddress()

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

    private fun isPublic(address: InetAddress): Boolean {
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
            address.isSiteLocalAddress || address.isMulticastAddress) return false
        val b = address.address
        if (address is Inet4Address) {
            val first = b[0].toInt() and 0xff
            val second = b[1].toInt() and 0xff
            if (first == 0 || first >= 224 || (first == 100 && second in 64..127) || (first == 198 && second in 18..19)) return false
        }
        if (address is Inet6Address && ((b[0].toInt() and 0xfe) == 0xfc)) return false   // unique local fc00::/7
        return true
    }
}
