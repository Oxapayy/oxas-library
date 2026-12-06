package app.oxas.tv

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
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
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import org.json.JSONObject

/** Full-screen native playback (HLS, MP4, MPEG-TS and plain HTTP), controlled with the TV remote. */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
class PlayerActivity : ComponentActivity() {
    companion object { const val EXTRA = "playback" }

    private lateinit var player: ExoPlayer
    private lateinit var playback: JSONObject
    private lateinit var message: TextView
    private val ticker = Handler(Looper.getMainLooper())
    private var finished = false

    private val tick = object : Runnable {
        override fun run() {
            report(false)
            ticker.postDelayed(this, 5_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        playback = JSONObject(intent.getStringExtra(EXTRA) ?: "{}")
        val url = playback.optString("url")
        if (url.isEmpty()) { finish(); return }

        val headers = mutableMapOf<String, String>()
        playback.optJSONObject("headers")?.let { h -> for (k in h.keys()) h.optString(k).takeIf { it.isNotEmpty() }?.let { headers[k] = it } }
        val http = DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(20_000)
            .setReadTimeoutMs(30_000)
            .setDefaultRequestProperties(headers)
        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(this, http)))
            .build()

        val item = MediaItem.Builder().setUri(url)
        val format = playback.optString("format").lowercase()
        if (format == "hls" || url.substringBefore('?').endsWith(".m3u8", ignoreCase = true)) item.setMimeType(MimeTypes.APPLICATION_M3U8)
        playback.optString("caption").takeIf { it.startsWith("http") }?.let {
            item.setSubtitleConfigurations(listOf(
                MediaItem.SubtitleConfiguration.Builder(Uri.parse(it))
                    .setMimeType(MimeTypes.TEXT_VTT).setSelectionFlags(C.SELECTION_FLAG_DEFAULT).build()
            ))
        }
        player.setMediaItem(item.build())
        val resume = playback.optDouble("resume", 0.0)
        if (resume > 5) player.seekTo((resume * 1000).toLong())
        player.playWhenReady = true
        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) message.visibility = View.GONE
                if (state == Player.STATE_ENDED) { report(true); finished = true; finish() }
            }
            override fun onPlayerError(error: PlaybackException) {
                message.text = "This video can’t be played (${error.errorCodeName.removePrefix("ERROR_CODE_").lowercase().replace('_', ' ')}). Press Back and choose another server."
                message.visibility = View.VISIBLE
            }
        })
        player.prepare()

        setContentView(layout())
        ticker.postDelayed(tick, 5_000)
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
        NativeBridge.playbackEvent(
            JSONObject()
                .put("id", playback.optString("id"))
                .put("seconds", player.currentPosition / 1000.0)
                .put("duration", duration / 1000.0)
                .put("ended", ended)
        )
    }

    override fun onStop() {
        if (::player.isInitialized && !finished) { report(false); player.pause() }
        super.onStop()
    }

    override fun onDestroy() {
        ticker.removeCallbacks(tick)
        if (::player.isInitialized) player.release()
        super.onDestroy()
    }
}
