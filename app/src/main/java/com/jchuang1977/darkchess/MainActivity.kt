package com.jchuang1977.darkchess

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var assetHandler: LocalWebAssetHandler
    private var pageLoaded = false
    private var pendingDeepLink: Pair<String, String?>? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, true)
        assetHandler = LocalWebAssetHandler(assets)

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#14100D"))
            overScrollMode = WebView.OVER_SCROLL_NEVER

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                builtInZoomControls = false
                displayZoomControls = false
                setSupportZoom(false)
            }

            addJavascriptInterface(AndroidBridge(this@MainActivity), "AndroidBridge")

            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    return super.onConsoleMessage(consoleMessage)
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?
                ): WebResourceResponse? {
                    return assetHandler.shouldIntercept(request?.url)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.host == LocalWebAssetHandler.VIRTUAL_HOST) {
                        return false
                    }
                    // Open external links in system browser
                    runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                    }
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    pageLoaded = true
                    flushPendingDeepLink()
                }
            }
        }

        // Apply system bar padding cleanly across Android 15+ edge-to-edge enforcement
        ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        setContentView(webView)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return window.__banqiBackPressed ? window.__banqiBackPressed() : false; })()"
                ) { result ->
                    if (result != "true") {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            }
        })

        val initialUrl = buildInitialUrl(intent)
        webView.loadUrl(initialUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val link = extractDeepLink(intent) ?: return
        pendingDeepLink = link
        if (pageLoaded) {
            flushPendingDeepLink()
        }
    }

    override fun onDestroy() {
        webView.destroy()
        super.onDestroy()
    }

    private fun buildInitialUrl(intent: Intent?): String {
        val base = "${LocalWebAssetHandler.VIRTUAL_ORIGIN}/index.html"
        val link = extractDeepLink(intent) ?: return base
        val builder = Uri.parse(base).buildUpon()
            .appendQueryParameter("room", link.first)
        if (!link.second.isNullOrBlank()) {
            builder.appendQueryParameter("broker", link.second)
        }
        return builder.build().toString()
    }

    private fun extractDeepLink(intent: Intent?): Pair<String, String?>? {
        val data = intent?.data ?: return null
        if (data.scheme != "darkchess") return null
        val room = data.getQueryParameter("room")?.trim()?.uppercase()
        if (room.isNullOrEmpty()) return null
        val broker = data.getQueryParameter("broker")?.trim()
        return Pair(room, broker)
    }

    private fun flushPendingDeepLink() {
        val link = pendingDeepLink ?: return
        pendingDeepLink = null
        val roomJson = JSONObject.quote(link.first)
        val brokerJson = if (link.second != null) JSONObject.quote(link.second) else "undefined"
        webView.evaluateJavascript(
            "window.__banqiOpenRoom && window.__banqiOpenRoom($roomJson, $brokerJson);",
            null
        )
    }

    private class AndroidBridge(private val activity: ComponentActivity) {
        @JavascriptInterface
        fun copyText(text: String) {
            activity.runOnUiThread {
                val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("暗棋房號", text))
            }
        }

        @JavascriptInterface
        fun shareText(title: String, text: String) {
            activity.runOnUiThread {
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title)
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                activity.startActivity(Intent.createChooser(sendIntent, title))
            }
        }

        @JavascriptInterface
        fun setOrientation(mode: String) {
            activity.runOnUiThread {
                activity.requestedOrientation = when (mode) {
                    "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                    else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                }
            }
        }

        @JavascriptInterface
        fun setFullscreen(enabled: Boolean) {
            activity.runOnUiThread {
                val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                if (enabled) {
                    WindowCompat.setDecorFitsSystemWindows(activity.window, false)
                    controller.systemBarsBehavior =
                        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    controller.hide(WindowInsetsCompat.Type.systemBars())
                } else {
                    WindowCompat.setDecorFitsSystemWindows(activity.window, true)
                    controller.show(WindowInsetsCompat.Type.systemBars())
                }
            }
        }
    }
}
