package app.oxas.tv

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit

/** Full-screen native playback (HLS, MP4, MPEG-TS and plain HTTP), controlled by touch or the TV remote. */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class PlayerActivity : ComponentActivity() {
    companion object {
        const val EXTRA = "playback"
        private const val POSITION = "position"
        /** Request headers the player passes on; the same list the desktop app allows. */
        private val ALLOWED_HEADERS = setOf("accept", "user-agent", "referer", "origin", "accept-language")
        /** Source credentials, sent only to the server the video comes from. */
        private val CREDENTIAL_HEADERS = setOf("authorization", "x-emby-token", "x-plex-token", "x-emby-authorization")
    }

    private lateinit var player: ExoPlayer
    private lateinit var playback: JSONObject
    private lateinit var message: TextView
    private val ticker = Handler(Looper.getMainLooper())
    private var finished = false
    private var lastReported = -1L

    private val tick = object : Runnable {
        override fun run() {
            // A paused video is not reported again and again; that would rewrite "last watched" every time.
            if (player.isPlaying || player.currentPosition != lastReported) report(false)
            ticker.postDelayed(this, 5_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        playback = JSONObject(intent.getStringExtra(EXTRA) ?: "{}")
        val url = playback.optString("url")
        if (url.isEmpty()) { finish(); return }

        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(this, network(url))))
            // Pause for calls and other apps' audio, and when headphones are unplugged.
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        val item = MediaItem.Builder().setUri(url)
        val format = playback.optString("format").lowercase()
        if (format == "hls" || url.substringBefore('?').endsWith(".m3u8", ignoreCase = true)) item.setMimeType(MimeTypes.APPLICATION_M3U8)
        playback.optString("captionFile").takeIf { it.isNotEmpty() && File(it).isFile }?.let {
            item.setSubtitleConfigurations(listOf(
                MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(File(it)))
                    .setMimeType(MimeTypes.TEXT_VTT).setSelectionFlags(C.SELECTION_FLAG_DEFAULT).build()
            ))
        }
        player.setMediaItem(item.build())
        // After Android recreated the player, continue where it was, not where the video was first opened.
        val saved = savedInstanceState?.getLong(POSITION, -1L) ?: -1L
        val resume = playback.optDouble("resume", 0.0)
        if (saved >= 0) player.seekTo(saved) else if (resume > 5) player.seekTo((resume * 1000).toLong())
        player.playWhenReady = savedInstanceState == null
        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) message.visibility = View.GONE
                if (state == Player.STATE_ENDED && !finished) { report(true); finished = true; finish() }
            }
            override fun onPlayerError(error: PlaybackException) {
                message.text = "This video can’t be played (${error.errorCodeName.removePrefix("ERROR_CODE_").lowercase().replace('_', ' ')}). Press Back and choose another server."
                message.visibility = View.VISIBLE
            }
        })

        setContentView(layout())
        fullScreen()
    }

    /**
     * Network access for the player. Source credentials go only to the server the video comes from,
     * never to a redirect target or a segment on another host. A source on the internet may not
     * lead the player to an address in the local network. Both checks run on every request,
     * including each redirect and every HLS segment, through a network interceptor.
     */
    private fun network(url: String): DataSource.Factory {
        val origin = url.toHttpUrlOrNull()
        val publicOnly = playback.optBoolean("publicOnly", true)
        val headers = mutableMapOf<String, String>()
        playback.optJSONObject("headers")?.let { h ->
            for (name in h.keys()) {
                val value = h.optString(name)
                val key = name.lowercase()
                if (value.isEmpty() || value.length > 16_384 || value.contains('\r') || value.contains('\n')) continue
                if (key in ALLOWED_HEADERS || key in CREDENTIAL_HEADERS) headers[name] = value
            }
        }
        val client = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .addNetworkInterceptor { chain ->
                val route = chain.connection()?.route()
                val address = route?.socketAddress?.address
                if (route?.proxy?.type() == Proxy.Type.DIRECT && address != null &&
                    (NetworkPolicy.isMetadataService(address) || (publicOnly && !NetworkPolicy.isPublic(address)))
                ) throw IOException("This stream leads to a local network address.")
                val request = chain.request()
                val sameServer = origin != null && request.url.scheme == origin.scheme &&
                    request.url.host == origin.host && request.url.port == origin.port
                chain.proceed(
                    if (sameServer) request
                    else request.newBuilder().apply { CREDENTIAL_HEADERS.forEach { removeHeader(it) } }.build()
                )
            }
            .build()
        val factory = OkHttpDataSource.Factory(client).setDefaultRequestProperties(headers)
        // Keep the user agent Android's own HTTP stack sent before, unless the source sets one.
        if (headers.keys.none { it.equals("user-agent", ignoreCase = true) }) System.getProperty("http.agent")?.let { factory.setUserAgent(it) }
        return factory
    }

    /** Video fills the screen; on phones the system bars come back with a swipe from the edge. */
    private fun fullScreen() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            window.attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        hideSystemBars()
    }

    private fun hideSystemBars() {
        WindowInsetsControllerCompat(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }

    // Android 10 and earlier show the bars again after the user leaves the app; hide them on return.
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && ::player.isInitialized) hideSystemBars()
    }

    private fun layout(): View {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        val view = PlayerView(this).apply {
            player = this@PlayerActivity.player
            useController = true
            controllerShowTimeoutMs = 3_500
            setShowNextButton(false)
            setShowPreviousButton(false)
            keepScreenOn = true
        }
        root.addView(view, FrameLayout.LayoutParams(-1, -1))

        val title = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(48), dp(32), dp(48), dp(48))
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xCC000000.toInt(), 0x00000000))
            addView(text(playback.optString("title"), 26f, true))
            playback.optString("subtitle").takeIf { it.isNotEmpty() }?.let { addView(text(it, 18f, false)) }
        }
        root.addView(title, FrameLayout.LayoutParams(-1, -2, Gravity.TOP))
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility -> title.visibility = visibility })

        message = text("Loading…", 20f, false).apply {
            gravity = Gravity.CENTER
            setPadding(dp(64), 0, dp(64), 0)
        }
        root.addView(message, FrameLayout.LayoutParams(-1, -2, Gravity.CENTER))
        return root
    }

    private fun text(value: String, size: Float, bold: Boolean) = TextView(this).apply {
        text = value
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
        setShadowLayer(8f, 0f, 2f, Color.BLACK)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun report(ended: Boolean) {
        if (!::player.isInitialized) return
        val duration = player.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: 0L
        lastReported = player.currentPosition
        NativeBridge.playbackEvent(
            this,
            JSONObject()
                .put("id", playback.optString("id"))
                .put("seconds", player.currentPosition / 1000.0)
                .put("duration", duration / 1000.0)
                .put("ended", ended)
        )
    }

    override fun onStart() {
        super.onStart()
        if (!::player.isInitialized || finished) return
        if (player.playbackState == Player.STATE_IDLE) {
            // A live channel continues at the live edge, not where it was left.
            if (player.isCurrentMediaItemLive) player.seekToDefaultPosition()
            player.prepare()
        }
        ticker.removeCallbacks(tick)
        ticker.postDelayed(tick, 5_000)
    }

    override fun onStop() {
        ticker.removeCallbacks(tick)
        if (::player.isInitialized && !finished) {
            report(false)
            player.pause()
            // Frees the decoders for other apps; the title and position are kept for onStart.
            player.stop()
        }
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::player.isInitialized) outState.putLong(POSITION, player.currentPosition)
    }

    override fun onDestroy() {
        ticker.removeCallbacks(tick)
        if (::player.isInitialized) player.release()
        super.onDestroy()
    }
}
