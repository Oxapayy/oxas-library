package app.oxas.tv

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader

/**
 * The library interface is the same web client that runs on oxapay.cc/web, bundled into the app
 * and served from a secure local origin. Provider requests and playback go through [NativeBridge].
 * The TV app runs full screen for the remote; the phone and tablet app keeps the system bars.
 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private val isTv by lazy { resources.getBoolean(R.bool.tv) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The app icon opened while the app already runs (first started from the installer):
        // bring back the running library, and any video playing on top of it, instead of a second copy.
        if (!isTaskRoot && intent?.action == Intent.ACTION_MAIN &&
            (intent.hasCategory(Intent.CATEGORY_LAUNCHER) || intent.hasCategory(Intent.CATEGORY_LEANBACK_LAUNCHER))) { finish(); return }
        // Test builds can be inspected from a computer (chrome://inspect); release builds cannot.
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            isFocusable = true
            isFocusableInTouchMode = true
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            // Artwork may come from plain-HTTP servers; the page itself is a secure local origin.
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            // The page's viewport decides the layout: a fixed width on TV, the device width on phones.
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.userAgentString = settings.userAgentString +
                (if (isTv) " OxaTV/" else " OxaAndroid/") + BuildConfigCompat.versionName(this@MainActivity)
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    assets.shouldInterceptRequest(request.url)

                // The app never navigates away from its own page.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    request.url.host != WebViewAssetLoader.DEFAULT_DOMAIN

                // Until the page has loaded, the player's reports wait (see NativeBridge.playbackEvent).
                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = NativeBridge.pageStarted(view)

                // Progress the player saved while Android had closed the library, or while the page loaded, goes in now.
                override fun onPageFinished(view: WebView, url: String) = NativeBridge.pageFinished(this@MainActivity, view)
            }
        }
        NativeBridge.attach(this, web)

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(web, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        }
        setContentView(root)
        if (isTv) hideSystemBars() else keepContentClearOfSystemBars(root)

        web.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/web/index.html")
        web.requestFocus()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // The page closes its dialog or returns to the library first; otherwise leave the app.
                web.evaluateJavascript("window.__oxaBack ? window.__oxaBack() : false") { handled ->
                    if (handled != "true") moveTaskToBack(true)
                }
            }
        })
    }

    /**
     * Android 15 draws apps edge to edge. The library keeps clear of the status bar, the navigation
     * bar, display cutouts and the on-screen keyboard by padding its container with their insets.
     */
    private fun keepContentClearOfSystemBars(root: View) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    override fun onResume() {
        super.onResume()
        if (!::web.isInitialized) return
        if (isTv) hideSystemBars()
        web.onResume()
    }

    override fun onPause() {
        if (::web.isInitialized) web.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        if (::web.isInitialized) {
            NativeBridge.detach(web)
            web.destroy()
        }
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun hideSystemBars() {
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_FULLSCREEN or
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
    }
}

internal object BuildConfigCompat {
    fun versionName(activity: ComponentActivity): String = try {
        activity.packageManager.getPackageInfo(activity.packageName, 0).versionName ?: "1.0"
    } catch (_: Exception) { "1.0" }
}
