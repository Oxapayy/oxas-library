package app.oxas.tv

import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.lifecycle.Lifecycle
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
import java.lang.ref.WeakReference
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.math.ceil

/**
 * Full-screen native playback (HLS, MP4, MPEG-TS and plain HTTP), controlled by touch or the TV remote.
 * Episodes get a Skip Intro button and, with autoplay on, an Up Next countdown at the credits. The next
 * episode, or another server after a media error, replaces the video in place (singleTop, onNewIntent).
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class PlayerActivity : ComponentActivity() {
    companion object {
        const val EXTRA = "playback"
        private const val POSITION = "position"
        /** Request headers the player passes on; the same list the desktop app allows. */
        private val ALLOWED_HEADERS = setOf("accept", "user-agent", "referer", "origin", "accept-language")
        /** Source credentials, sent only to the server the video comes from. */
        private val CREDENTIAL_HEADERS = setOf("authorization", "x-emby-token", "x-plex-token", "x-emby-authorization")
        private const val COUNTDOWN_MS = 5_000L
        private const val WATCH_MS = 500L
        private const val ACCENT = 0xFF65BBDB.toInt()

        @Volatile private var instance: WeakReference<PlayerActivity>? = null

        /** The open player, for the library page's answers (see [NativeBridge]). */
        fun running(): PlayerActivity? = instance?.get()
    }

    private lateinit var player: ExoPlayer
    private lateinit var playback: JSONObject
    private lateinit var playerView: PlayerView
    private lateinit var message: TextView
    private lateinit var titleText: TextView
    private lateinit var subtitleText: TextView
    private lateinit var skipIntro: TextView
    private lateinit var upNext: LinearLayout
    private lateinit var upNextLabel: TextView
    private lateinit var playNow: TextView
    private lateinit var cancelNext: TextView
    private val ticker = Handler(Looper.getMainLooper())
    /** Ended reported, or handed over to the next episode: no more reports for this video. */
    private var finished = false
    private var lastReported = -1L
    private var captionsAttached = false
    private var applied = SkipMarkers.Applied()
    private var appliedFor = Double.NaN
    /** Time left on the Up Next countdown, or -1 while it is not shown. */
    private var countdownLeft = -1L
    /** Cancel on the Up Next card holds for the rest of this episode. */
    private var countdownCanceled = false
    private var failing = false

    private val backCancelsCountdown = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() = cancelCountdown()
    }
    private val closeAfterMessage = Runnable { finish() }

    private val tick = object : Runnable {
        override fun run() {
            // A paused video is not reported again and again; that would rewrite "last watched" every time.
            if (!finished && (player.isPlaying || player.currentPosition != lastReported)) report(false)
            ticker.postDelayed(this, 5_000)
        }
    }

    private val watch = object : Runnable {
        override fun run() {
            update()
            ticker.postDelayed(this, WATCH_MS)
        }
    }

    private val listener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_READY && !finished) message.visibility = View.GONE
            if (state == Player.STATE_ENDED && !finished) {
                if (autoplays() && !countdownCanceled) playNext()
                else { report(true); finished = true; finish() }
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            if (finished || failing) return
            val reason = "This video can’t be played (${error.errorCodeName.removePrefix("ERROR_CODE_").lowercase().replace('_', ' ')}). Press Back and choose another server."
            if (playback.optInt("alternatives", 0) <= 0) { showMessage(reason, false); return }
            // An automatically chosen server failed: the page tries the next one at the same position.
            failing = true
            val server = playback.optString("server")
            showMessage(if (server.isNotEmpty()) "$server didn’t work. Trying another server…" else "Trying another server…", false)
            NativeBridge.playbackFailed(this@PlayerActivity, playback.optString("id"), player.currentPosition / 1000.0) {
                failing = false
                showMessage(reason, false)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        playback = JSONObject(intent.getStringExtra(EXTRA) ?: "{}")
        if (playback.optString("url").isEmpty()) { finish(); return }
        instance = WeakReference(this)

        setContentView(layout())
        onBackPressedDispatcher.addCallback(this, backCancelsCountdown)
        // After Android recreated the player, continue where it was, not where the video was first opened.
        start(savedInstanceState?.getLong(POSITION, -1L) ?: -1L, savedInstanceState == null)
        fullScreen()
    }

    /** Builds the player for [playback]. It is prepared in onStart, or right away when swapping videos. */
    private fun start(saved: Long, play: Boolean) {
        val url = playback.optString("url")
        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(this, network(url))))
            // Pause for calls and other apps' audio, and when headphones are unplugged.
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .build()
        player.setMediaItem(mediaItem(true))
        val resume = playback.optDouble("resume", 0.0)
        if (saved >= 0) player.seekTo(saved) else if (resume > 5) player.seekTo((resume * 1000).toLong())
        player.playWhenReady = play
        player.addListener(listener)
        playerView.player = player
    }

    private fun captionFile() = playback.optString("captionFile").takeIf { it.isNotEmpty() }?.let { File(it) }

    private fun mediaItem(withCaptions: Boolean): MediaItem {
        val url = playback.optString("url")
        val item = MediaItem.Builder().setUri(url)
        val format = playback.optString("format").lowercase()
        if (format == "hls" || url.substringBefore('?').endsWith(".m3u8", ignoreCase = true)) item.setMimeType(MimeTypes.APPLICATION_M3U8)
        val caption = captionFile()?.takeIf { withCaptions && it.isFile }
        captionsAttached = caption != null
        caption?.let {
            item.setSubtitleConfigurations(listOf(
                MediaItem.SubtitleConfiguration.Builder(Uri.fromFile(it))
                    .setMimeType(MimeTypes.TEXT_VTT).setSelectionFlags(C.SELECTION_FLAG_DEFAULT).build()
            ))
        }
        return item.build()
    }

    /** Prepares a stopped or new player. A lost subtitle file only drops the subtitles, not the video. */
    private fun prepare() {
        if (player.playbackState != Player.STATE_IDLE) return
        if (captionsAttached && captionFile()?.isFile != true) player.setMediaItem(mediaItem(false), false)
        // A live channel continues at the live edge, not where it was left.
        if (player.isCurrentMediaItemLive) player.seekToDefaultPosition()
        player.prepare()
    }

    /** The next episode or another server, played in place of the current video. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val next = runCatching { JSONObject(intent.getStringExtra(EXTRA) ?: "") }.getOrNull() ?: return
        if (next.optString("url").isEmpty()) return
        // A server that never loaded has no position worth saving.
        if (!finished && player.duration != C.TIME_UNSET) report(false)
        setIntent(intent)
        NativeBridge.stopAwaiting(this)
        ticker.removeCallbacks(closeAfterMessage)
        player.removeListener(listener)
        player.release()

        playback = next
        finished = false
        lastReported = -1L
        failing = false
        countdownCanceled = false
        applied = SkipMarkers.Applied()
        appliedFor = Double.NaN
        hideUpNext()
        skipIntro.visibility = View.GONE
        showTitles()
        showMessage("Loading…", false)

        start(-1L, true)
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) { prepare(); watchPlayback() }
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
        playerView = PlayerView(this).apply {
            useController = true
            controllerShowTimeoutMs = 3_500
            setShowNextButton(false)
            setShowPreviousButton(false)
            keepScreenOn = true
        }
        root.addView(playerView, FrameLayout.LayoutParams(-1, -1))

        titleText = text("", 26f, true)
        subtitleText = text("", 18f, false)
        val title = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(48), dp(32), dp(48), dp(48))
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xCC000000.toInt(), 0x00000000))
            addView(titleText)
            addView(subtitleText)
        }
        showTitles()
        root.addView(title, FrameLayout.LayoutParams(-1, -2, Gravity.TOP))
        playerView.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility -> title.visibility = visibility })

        message = text("Loading…", 20f, false).apply {
            gravity = Gravity.CENTER
            setPadding(dp(64), 0, dp(64), 0)
        }
        root.addView(message, FrameLayout.LayoutParams(-1, -2, Gravity.CENTER))

        // Above the video and its controls, and shown whether or not the controls are.
        skipIntro = button("Skip Intro", false, 18f).apply {
            visibility = View.GONE
            setOnClickListener { skip() }
        }
        root.addView(skipIntro, corner())

        // Screen readers announce the countdown as it appears and changes.
        upNextLabel = text("", 18f, true).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
        playNow = button("Play Now", true, 16f).apply { setOnClickListener { playNext() } }
        cancelNext = button("Cancel", false, 16f).apply { setOnClickListener { cancelCountdown() } }
        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(14), 0, 0)
            addView(playNow)
            addView(cancelNext, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(12) })
        }
        upNext = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(20))
            background = GradientDrawable().apply { cornerRadius = dp(16).toFloat(); setColor(0xE6161616.toInt()) }
            visibility = View.GONE
            addView(upNextLabel)
            addView(actions)
        }
        root.addView(upNext, corner())
        return root
    }

    /** Bottom right, clear of the seek bar. */
    private fun corner() = FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.END).apply {
        marginEnd = dp(48)
        bottomMargin = dp(112)
    }

    private fun showTitles() {
        titleText.text = playback.optString("title")
        val subtitle = playback.optString("subtitle")
        subtitleText.text = subtitle
        subtitleText.visibility = if (subtitle.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun text(value: String, size: Float, bold: Boolean) = TextView(this).apply {
        text = value
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        if (bold) setTypeface(typeface, android.graphics.Typeface.BOLD)
        setShadowLayer(8f, 0f, 2f, Color.BLACK)
    }

    /**
     * A pill button for the remote and for touch. Focus (remote only; touch clicks straight away)
     * turns it white, so the selected one is clear from across the room.
     */
    private fun button(label: String, primary: Boolean, size: Float) = TextView(this).apply {
        text = label
        isFocusable = true
        isClickable = true
        gravity = Gravity.CENTER
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        setTypeface(typeface, android.graphics.Typeface.BOLD)
        setPadding(dp(22), dp(11), dp(22), dp(11))
        val focused = intArrayOf(android.R.attr.state_focused)
        val pressed = intArrayOf(android.R.attr.state_pressed)
        background = StateListDrawable().apply {
            addState(focused, pill(Color.WHITE, 0))
            addState(pressed, pill(0xFFDDDDDD.toInt(), 0))
            addState(intArrayOf(), if (primary) pill(ACCENT, 0) else pill(0x40000000, 0xB3FFFFFF.toInt()))
        }
        setTextColor(ColorStateList(arrayOf(focused, pressed, intArrayOf()), intArrayOf(Color.BLACK, Color.BLACK, if (primary) Color.BLACK else Color.WHITE)))
        // Read out as a button, not as text.
        ViewCompat.setAccessibilityDelegate(this, object : AccessibilityDelegateCompat() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfoCompat) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                info.className = Button::class.java.name
            }
        })
    }

    private fun pill(fill: Int, stroke: Int) = GradientDrawable().apply {
        cornerRadius = dp(24).toFloat()
        setColor(fill)
        if (stroke != 0) setStroke(dp(1), stroke)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun autoplays() = playback.optBoolean("episode") && playback.optBoolean("autoplay")

    private fun optSeconds(name: String) = playback.optDouble(name, Double.NaN).takeIf { it.isFinite() }

    /** Every half second: the Skip Intro button and the Up Next countdown follow the position. */
    private fun update() {
        if (!::player.isInitialized || finished || player.isCurrentMediaItemLive || player.playerError != null) {
            skipIntro.visibility = View.GONE
            // A failed video does not count down to the next episode; Back leaves as usual.
            if (countdownLeft >= 0) hideUpNext()
            return
        }
        val durationMs = player.duration
        if (durationMs == C.TIME_UNSET || durationMs <= 0) return
        val duration = durationMs / 1000.0
        val position = player.currentPosition / 1000.0
        if (duration != appliedFor) {
            applied = SkipMarkers.apply(optSeconds("introStart"), optSeconds("introEnd"), optSeconds("creditsStart"), optSeconds("markersLength"), duration)
            appliedFor = duration
        }

        val intro = SkipMarkers.inIntro(position, applied)
        if (intro != (skipIntro.visibility == View.VISIBLE)) {
            skipIntro.visibility = if (intro) View.VISIBLE else View.GONE
            // On the TV the remote can press it at once; touch screens keep their own focus.
            if (intro && !skipIntro.isInTouchMode) skipIntro.requestFocus()
        }

        if (!autoplays() || countdownCanceled || duration < 20) return
        if (position < SkipMarkers.upNextAt(duration, applied.creditsStart)) {
            // Seeking back before the credits takes the card away, but it comes back at the credits.
            if (countdownLeft >= 0) hideUpNext()
            return
        }
        if (countdownLeft < 0) { showUpNext(); return }
        // The countdown waits while the video is paused.
        if (player.isPlaying) countdownLeft -= WATCH_MS
        if (countdownLeft <= 0) playNext() else drawCountdown()
    }

    private fun skip() {
        val end = applied.introEnd ?: return
        skipIntro.visibility = View.GONE
        player.seekTo((end * 1000).toLong())
    }

    private fun showUpNext() {
        countdownLeft = COUNTDOWN_MS
        // Visible first: a live region only speaks for text set while it is shown.
        upNext.visibility = View.VISIBLE
        drawCountdown()
        backCancelsCountdown.isEnabled = true
        if (!playNow.isInTouchMode) playNow.requestFocus()
    }

    private fun drawCountdown() {
        val label = "Next episode in ${ceil(countdownLeft / 1000.0).toInt()}…"
        // Only a new number counts as a change, so the live region speaks once per second at most.
        if (upNextLabel.text.toString() != label) upNextLabel.text = label
    }

    private fun hideUpNext() {
        countdownLeft = -1L
        upNext.visibility = View.GONE
        upNextLabel.text = ""
        backCancelsCountdown.isEnabled = false
    }

    private fun cancelCountdown() {
        countdownCanceled = true
        hideUpNext()
    }

    /** Countdown over, Play Now, or the episode ended: the page finds the next episode and its server. */
    private fun playNext() {
        if (finished) return
        hideUpNext()
        skipIntro.visibility = View.GONE
        // Ending at the credits is before the page's own "watched" window, so say so.
        report(true)
        finished = true
        player.pause()
        showMessage("Loading next episode…", false)
        NativeBridge.requestNext(this, playback.optString("id")) { finish() }
    }

    /** Shows the page's answer, or a status, over the video. With [close], the player closes after a moment. */
    fun showMessage(text: String, close: Boolean) {
        message.text = text
        message.visibility = View.VISIBLE
        ticker.removeCallbacks(closeAfterMessage)
        if (close) ticker.postDelayed(closeAfterMessage, 2_500)
    }

    /**
     * On the remote, left and right move between Play Now and Cancel while the Up Next card shows;
     * other keys still reach the player's controls. Back cancels the countdown (backCancelsCountdown).
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val key = event.keyCode
        if (key == KeyEvent.KEYCODE_BACK || !::upNext.isInitialized) return super.dispatchKeyEvent(event)
        val select = key == KeyEvent.KEYCODE_DPAD_CENTER || key == KeyEvent.KEYCODE_ENTER ||
            key == KeyEvent.KEYCODE_NUMPAD_ENTER || key == KeyEvent.KEYCODE_BUTTON_A
        if (upNext.visibility == View.VISIBLE) {
            if (key == KeyEvent.KEYCODE_DPAD_LEFT || key == KeyEvent.KEYCODE_DPAD_RIGHT) {
                if (event.action == KeyEvent.ACTION_DOWN) (if (key == KeyEvent.KEYCODE_DPAD_LEFT) playNow else cancelNext).requestFocus()
                return true
            }
            if (select && (playNow.isFocused || cancelNext.isFocused)) return super.dispatchKeyEvent(event)
            return playerView.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)
        }
        // OK presses Skip Intro; the other keys show and move through the controls as usual.
        if (skipIntro.isFocused && !select) return playerView.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)
        return super.dispatchKeyEvent(event)
    }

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
        prepare()
        watchPlayback()
    }

    private fun watchPlayback() {
        ticker.removeCallbacks(tick)
        ticker.postDelayed(tick, 5_000)
        ticker.removeCallbacks(watch)
        ticker.post(watch)
    }

    override fun onStop() {
        ticker.removeCallbacks(tick)
        ticker.removeCallbacks(watch)
        if (::player.isInitialized) {
            if (!finished) report(false)
            player.pause()
            // Frees the decoders for other apps, also while the next episode loads; the title and
            // position are kept for onStart, and a swap (onNewIntent) builds a new player anyway.
            player.stop()
        }
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::player.isInitialized) outState.putLong(POSITION, player.currentPosition)
    }

    override fun onDestroy() {
        ticker.removeCallbacksAndMessages(null)
        if (instance?.get() === this) instance = null
        NativeBridge.stopAwaiting(this)
        if (::player.isInitialized) player.release()
        super.onDestroy()
    }
}
