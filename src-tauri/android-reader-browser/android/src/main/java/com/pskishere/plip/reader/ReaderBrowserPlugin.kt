package com.pskishere.plip.reader

import android.animation.ObjectAnimator
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.LinearInterpolator
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.net.URI
import org.json.JSONArray
import org.json.JSONObject

/**
 * The embedded "original web page" browser & offscreen collector for the reader.
 *
 * Tauri's Android runtime does not expose a child WebView API, so the browser
 * lives in a FrameLayout added to the activity's content view. Its frame is
 * kept in sync with the placeholder element rendered by the reader.
 */
@InvokeArg
internal class ShowArgs {
    var url: String = ""
    var x: Double = 0.0
    var y: Double = 0.0
    var width: Double = 0.0
    var height: Double = 0.0
    var reload: Boolean = false
    var desktopMode: Boolean = false
}

@InvokeArg
internal class BoundsArgs {
    var x: Double = 0.0
    var y: Double = 0.0
    var width: Double = 0.0
    var height: Double = 0.0
}

@InvokeArg
internal class HideArgs {
    var destroy: Boolean = false
}

@InvokeArg
internal class CaptureArgs {
    var script: String = ""
}

@InvokeArg
internal class ScrapeArgs {
    var url: String = ""
    var script: String = ""
    var desktopMode: Boolean = false
}

@InvokeArg
internal class DesktopModeArgs {
    var desktopMode: Boolean = false
}

@InvokeArg
internal class EvalArgs {
    var script: String = ""
}

@InvokeArg
internal class CookieArgs {
    var url: String = ""
}

@InvokeArg
internal class SyncBarArgs {
    var visible: Boolean = false
    var url: String = ""
    var placeholder: String = ""
    var loading: Boolean = false
    var submitting: Boolean = false
    var readerLabel: String = ""
    var sourceLabel: String = ""
    var reloadTooltip: String = ""
    var externalTooltip: String = ""
    var dismissTooltip: String = ""
    var showExtract: Boolean = false
    var extractLabel: String = ""
    var extractTooltip: String = ""
    var theme: String = "light"
    var accentColor: String = "#1b88ee"
    var topOffset: Double = 12.0
    var bannerPhase: String = "idle"
    var bannerText: String = ""
    var bannerDismissible: Boolean = false
}

@TauriPlugin
class ReaderBrowserPlugin(private val host: Activity) : Plugin(host) {
    private var hostWebView: WebView? = null
    private var overlay: FrameLayout? = null
    private var webView: WebView? = null
    private var currentUrl: String? = null
    private var currentLoading: Boolean = false
    private var desktopUaEnabled: Boolean = false
    private val scrapeWebViews = mutableListOf<WebView>()

    // Native floating URL pill + optional status banner rendered above `webView` inside `overlay`.
    private var barPill: LinearLayout? = null
    private var barUrlInput: EditText? = null
    private var barReloadIcon: ImageView? = null
    private var barReloadAnim: ObjectAnimator? = null
    private var barExtractBtn: LinearLayout? = null
    private var barExtractIcon: ImageView? = null
    private var barExtractLabel: TextView? = null
    private var barSegmentTrack: LinearLayout? = null
    private var barReaderBtn: TextView? = null
    private var barSourceChip: TextView? = null
    private var barExternalIcon: ImageView? = null
    private var barBannerPill: LinearLayout? = null
    private var barBannerSpinner: ProgressBar? = null
    private var barBannerText: TextView? = null
    private var barBannerClose: ImageView? = null
    private var latestBarConfig: SyncBarArgs? = null
    private var lastSyncedBarUrl: String = ""
    private var lastWebLeftPx: Int = 0
    private var lastWebTopPx: Int = 0
    private var lastWebWidthPx: Int = 0

    init {
        active = this
    }

    override fun load(webView: WebView) {
        super.load(webView)
        hostWebView = webView
    }

    /** Go back inside the embedded browser; returns true if it handled the press. */
    private fun navigateBack(): Boolean {
        val web = webView?.takeIf { it.visibility == View.VISIBLE } ?: return false
        if (!web.canGoBack()) return false
        web.goBack()
        return true
    }

    @Command
    fun show(invoke: Invoke) {
        val args = invoke.parseArgs(ShowArgs::class.java)
        val url = validateUrl(args.url)
        host.runOnUiThread {
            try {
                val web = ensureWebView()
                if (args.desktopMode != desktopUaEnabled) {
                    desktopUaEnabled = args.desktopMode
                    web.settings.userAgentString = if (desktopUaEnabled) DESKTOP_USER_AGENT else MOBILE_USER_AGENT
                }
                applyBounds(args.x, args.y, args.width, args.height)
                overlay?.visibility = View.VISIBLE
                web.visibility = View.VISIBLE
                web.onResume()
                applyBarState()
                if (args.reload || currentUrl != url) {
                    currentUrl = url
                    web.loadUrl(url)
                }
                invoke.resolve()
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Failed to show embedded browser")
            }
        }
    }

    @Command
    fun updateBounds(invoke: Invoke) {
        val args = invoke.parseArgs(BoundsArgs::class.java)
        host.runOnUiThread {
            applyBounds(args.x, args.y, args.width, args.height)
            invoke.resolve()
        }
    }

    @Command
    fun hide(invoke: Invoke) {
        val args = invoke.parseArgs(HideArgs::class.java)
        host.runOnUiThread {
            hideFloatingBar()
            webView?.let { web ->
                web.evaluateJavascript(PAUSE_MEDIA_JS, null)
                web.onPause()
            }
            overlay?.visibility = View.GONE
            webView?.visibility = View.GONE
            if (args.destroy) {
                destroyWebView()
            }
            invoke.resolve()
        }
    }

    @Command
    fun syncBar(invoke: Invoke) {
        val args = invoke.parseArgs(SyncBarArgs::class.java)
        host.runOnUiThread {
            latestBarConfig = args
            applyBarState()
            invoke.resolve()
        }
    }

    @Command
    fun goBackNav(invoke: Invoke) {
        host.runOnUiThread {
            val web = webView
            if (web != null && web.canGoBack()) {
                web.goBack()
            }
            invoke.resolve()
        }
    }

    @Command
    fun goForwardNav(invoke: Invoke) {
        host.runOnUiThread {
            val web = webView
            if (web != null && web.canGoForward()) {
                web.goForward()
            }
            invoke.resolve()
        }
    }

    @Command
    fun getNavState(invoke: Invoke) {
        host.runOnUiThread {
            val web = webView
            if (web == null) {
                invoke.reject("Embedded browser is not open")
                return@runOnUiThread
            }
            invoke.resolve(
                JSObject()
                    .put("url", web.url ?: currentUrl ?: "")
                    .put("title", web.title ?: "")
                    .put("loading", currentLoading)
                    .put("canGoBack", web.canGoBack())
                    .put("canGoForward", web.canGoForward()),
            )
        }
    }

    @Command
    fun setDesktopMode(invoke: Invoke) {
        val args = invoke.parseArgs(DesktopModeArgs::class.java)
        host.runOnUiThread {
            desktopUaEnabled = args.desktopMode
            webView?.let { web ->
                web.settings.userAgentString = if (desktopUaEnabled) DESKTOP_USER_AGENT else MOBILE_USER_AGENT
                web.reload()
            }
            invoke.resolve()
        }
    }

    @Command
    fun evalScript(invoke: Invoke) {
        val args = invoke.parseArgs(EvalArgs::class.java)
        host.runOnUiThread {
            val web = webView
            if (web == null) {
                invoke.reject("Embedded browser is not open")
                return@runOnUiThread
            }
            if (!eval(web, args.script) { raw ->
                invoke.resolve(JSObject().put("result", jsResult(raw) ?: ""))
            }) {
                invoke.reject("Embedded browser eval failed")
            }
        }
    }

    @Command
    fun getCookies(invoke: Invoke) {
        val args = invoke.parseArgs(CookieArgs::class.java)
        val url = try {
            validateUrl(args.url)
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Invalid URL")
            return
        }
        val cookie = CookieManager.getInstance().getCookie(url) ?: ""
        invoke.resolve(JSObject().put("cookie", cookie))
    }

    @Command
    fun capture(invoke: Invoke) {
        val args = invoke.parseArgs(CaptureArgs::class.java)
        val prepJs = buildSnapshotPrepScript(args.script)
        host.runOnUiThread {
            val web = webView
            if (web == null) {
                invoke.reject("Embedded browser is not open")
                return@runOnUiThread
            }
            snapshot(web, prepJs, CAPTURE_TIMEOUT_MS) { result ->
                deliver(invoke, result, "Embedded browser capture failed")
            }
        }
    }

    @Command
    fun scrape(invoke: Invoke) {
        val args = invoke.parseArgs(ScrapeArgs::class.java)
        val url = try {
            validateUrl(args.url)
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Invalid article URL")
            return
        }
        val prepJs = buildSnapshotPrepScript(args.script)
        host.runOnUiThread {
            val content = host.findViewById<ViewGroup>(android.R.id.content)
            if (content == null) {
                invoke.reject("Activity content view is unavailable")
                return@runOnUiThread
            }
            val web = createScrapeWebView(args.desktopMode)
            content.addView(web)
            scrapeWebViews.add(web)
            val handler = Handler(Looper.getMainLooper())
            var settled = false
            var snapshotStarted = false
            var didFinish = false
            var lastTextLen = -1
            var quietTicks = 0
            lateinit var pollRunnable: Runnable
            lateinit var fallback: Runnable
            lateinit var timeout: Runnable

            fun finish(block: () -> Unit) {
                if (settled) return
                settled = true
                handler.removeCallbacks(pollRunnable)
                handler.removeCallbacks(fallback)
                handler.removeCallbacks(timeout)
                destroyScrapeWebView(web)
                block()
            }

            fun runSnapshot() {
                if (settled) return
                snapshot(web, prepJs, CAPTURE_TIMEOUT_MS) { result ->
                    finish { deliver(invoke, result, "WebView scraper failed") }
                }
            }

            fun beginSnapshot(hasLazy: Boolean) {
                if (settled || snapshotStarted) return
                snapshotStarted = true
                handler.removeCallbacks(pollRunnable)
                if (!hasLazy) {
                    runSnapshot()
                    return
                }
                eval(web, SCROLL_HYDRATE_JS) { _ ->
                    handler.postDelayed({ runSnapshot() }, 520L)
                }
            }

            pollRunnable = object : Runnable {
                override fun run() {
                    if (settled || snapshotStarted) return
                    eval(web, READINESS_PROBE_JS) { raw ->
                        if (settled || snapshotStarted) return@eval
                        val jsonStr = jsResult(raw)
                        if (jsonStr != null) {
                            try {
                                val obj = JSONObject(jsonStr)
                                val rs = obj.optString("rs")
                                val textLen = obj.optInt("textLen", 0)
                                val busy = obj.optBoolean("busy", false)
                                val hasLazy = obj.optBoolean("hasLazy", false)
                                if (textLen == lastTextLen) {
                                    quietTicks += 1
                                } else {
                                    lastTextLen = textLen
                                    quietTicks = 0
                                }
                                val readyRich = textLen >= 300 && !busy && quietTicks >= 2
                                val readyComplete = (didFinish || rs == "complete") && !busy && ((textLen >= 120 && quietTicks >= 2) || quietTicks >= 12)
                                if (readyRich || readyComplete) {
                                    beginSnapshot(hasLazy)
                                    return@eval
                                }
                            } catch (_: Exception) {
                                // Ignore probe parse error and retry on next tick.
                            }
                        }
                        if (!settled && !snapshotStarted) {
                            handler.postDelayed(this, 260L)
                        }
                    }
                }
            }

            fallback = Runnable { beginSnapshot(false) }
            timeout = Runnable { finish { invoke.reject("WebView scraper timed out") } }
            handler.postDelayed(pollRunnable, 300L)
            handler.postDelayed(fallback, SCRAPE_FALLBACK_MS)
            handler.postDelayed(timeout, SCRAPE_TIMEOUT_MS)

            web.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                    val scheme = try {
                        URI(url ?: return true).scheme?.lowercase()
                    } catch (_: Exception) {
                        return true
                    }
                    return scheme != "http" && scheme != "https"
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    didFinish = true
                }
            }
            web.loadUrl(url)
        }
    }

    override fun onPause(activity: AppCompatActivity) {
        webView?.onPause()
    }

    override fun onResume(activity: AppCompatActivity) {
        webView?.onResume()
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (active === this) active = null
        destroyWebView()
        scrapeWebViews.toList().forEach { destroyScrapeWebView(it) }
    }

    private fun configureBrowser(web: WebView, desktopMode: Boolean) {
        val settings = web.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.setSupportMultipleWindows(false)
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.mediaPlaybackRequiresUserGesture = true
        settings.userAgentString = if (desktopMode) DESKTOP_USER_AGENT else MOBILE_USER_AGENT
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
    }

    private fun createScrapeWebView(desktopMode: Boolean): WebView {
        val density = host.resources.displayMetrics.density.coerceAtLeast(1f)
        val width = (1280 * density).toInt()
        val height = (900 * density).toInt()
        return WebView(host).apply {
            layoutParams = FrameLayout.LayoutParams(width, height, Gravity.TOP or Gravity.START)
            translationX = -(width + 100).toFloat()
            isFocusable = false
            isClickable = false
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            configureBrowser(this, desktopMode)
            webChromeClient = WebChromeClient()
        }
    }

    private fun destroyScrapeWebView(web: WebView) {
        scrapeWebViews.remove(web)
        web.stopLoading()
        web.webViewClient = WebViewClient()
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
    }

    private fun buildSnapshotPrepScript(collectorScript: String): String {
        val expr = collectorScript.trim()
        if (expr.isEmpty()) return FALLBACK_SNAPSHOT_PREP_JS
        return """
            (function(){
              try {
                var raw = ($expr);
                if (typeof raw !== 'string' || !raw) return 'ERR:Empty snapshot';
                if (raw.indexOf('ERR:') === 0) return raw;
                window.__plipSnap = raw;
                return String(raw.length);
              } catch (err) {
                return 'ERR:' + String(err && err.message ? err.message : err);
              }
            })()
        """
    }

    /**
     * Read the rendered page back in slices to stay safely under Binder's 1MB transaction limit.
     */
    private fun snapshot(web: WebView, prepJs: String, timeoutMs: Long, done: (Result<String>) -> Unit) {
        var settled = false
        val handler = Handler(Looper.getMainLooper())
        val timeout = Runnable {
            if (settled) return@Runnable
            settled = true
            clearSnapshot(web)
            done(Result.failure(IllegalStateException("Embedded browser capture timed out")))
        }
        fun finish(result: Result<String>) {
            if (settled) return
            settled = true
            handler.removeCallbacks(timeout)
            clearSnapshot(web)
            done(result)
        }
        handler.postDelayed(timeout, timeoutMs)
        val failed = Result.failure<String>(IllegalStateException("Embedded browser capture failed"))
        if (!eval(web, prepJs) { raw ->
            val value = jsResult(raw)
            if (value == null) {
                finish(failed)
                return@eval
            }
            if (value.startsWith("ERR:")) {
                finish(Result.failure(IllegalStateException(value.removePrefix("ERR:"))))
                return@eval
            }
            val length = value.toIntOrNull()
            if (length == null || length <= 0 || length > MAX_PAYLOAD_CHARS) {
                finish(failed)
                return@eval
            }
            val parts = arrayOfNulls<String>((length + SNAPSHOT_CHUNK - 1) / SNAPSHOT_CHUNK)
            fun next(index: Int) {
                if (settled) return
                if (index >= parts.size) {
                    finish(Result.success(parts.joinToString("")))
                    return
                }
                val start = index * SNAPSHOT_CHUNK
                val end = (start + SNAPSHOT_CHUNK).coerceAtMost(length)
                val script = "(function(){var s=window.__plipSnap||'';return s.slice($start,$end);})()"
                if (!eval(web, script) { part ->
                    val text = jsResult(part)
                    if (text == null) {
                        finish(failed)
                        return@eval
                    }
                    parts[index] = text
                    next(index + 1)
                }) {
                    finish(failed)
                }
            }
            next(0)
        }) {
            finish(failed)
        }
    }

    private fun eval(web: WebView, script: String, callback: (String?) -> Unit): Boolean {
        return try {
            web.evaluateJavascript(script, callback)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun clearSnapshot(web: WebView) {
        try {
            web.evaluateJavascript("window.__plipSnap=undefined;", null)
        } catch (_: Exception) {
            // The page may already be gone.
        }
    }

    private fun deliver(invoke: Invoke, result: Result<String>, fallback: String) {
        result.fold(
            onSuccess = { payload ->
                try {
                    val json = JSONObject(payload)
                    val html = json.optString("html")
                    if (html.isEmpty()) {
                        invoke.reject("Embedded browser captured an empty page")
                        return@fold
                    }
                    invoke.resolve(JSObject().put("payload", payload))
                } catch (error: Exception) {
                    invoke.reject(error.message ?: fallback)
                }
            },
            onFailure = { error -> invoke.reject(error.message ?: fallback) },
        )
    }

    private fun jsResult(raw: String?): String? {
        if (raw.isNullOrBlank() || raw == "null") return null
        return try {
            val value = JSONArray("[$raw]").get(0)
            if (value == null || value == JSONObject.NULL) null else value.toString()
        } catch (_: Exception) {
            null
        }
    }

    private fun ensureWebView(): WebView {
        webView?.let { return it }

        val container = FrameLayout(host).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            visibility = View.GONE
            setBackgroundColor(Color.TRANSPARENT)
            isFocusable = false
            isClickable = false
        }
        val web = WebView(host).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.START,
            )
            visibility = View.GONE
            setBackgroundColor(Color.WHITE)
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        configureBrowser(web, desktopUaEnabled)
        web.addJavascriptInterface(
            object {
                @JavascriptInterface
                fun onMediaPlay() {
                    hostWebView?.post {
                        hostWebView?.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('plip-reader-webview-media-play'));",
                            null,
                        )
                    }
                }
            },
            "__plipReaderMedia",
        )
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                if (url == null) return true
                return try {
                    val scheme = URI(url).scheme?.lowercase()
                    if (scheme == "http" || scheme == "https") {
                        false
                    } else {
                        try {
                            host.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                        } catch (_: Exception) {
                            // Ignore unhandled schemes.
                        }
                        true
                    }
                } catch (_: Exception) {
                    true
                }
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                currentLoading = true
                if (!url.isNullOrBlank()) currentUrl = url
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                currentLoading = false
                if (!url.isNullOrBlank()) currentUrl = url
                view?.evaluateJavascript(INSTALL_MEDIA_WATCHER_JS, null)
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                if (!url.isNullOrBlank()) currentUrl = url
            }
        }
        web.webChromeClient = WebChromeClient()

        container.addView(web)
        val content = host.findViewById<ViewGroup>(android.R.id.content)
            ?: throw IllegalStateException("Activity content view is unavailable")
        content.addView(container)
        container.bringToFront()
        overlay = container
        webView = web
        return web
    }

    private fun applyBounds(x: Double, y: Double, width: Double, height: Double) {
        val density = host.resources.displayMetrics.density.coerceAtLeast(1f)
        val content = host.findViewById<ViewGroup>(android.R.id.content)
        val left = (x * density).toInt().coerceAtLeast(0) + (content?.paddingLeft ?: 0)
        val top = (y * density).toInt().coerceAtLeast(0) + (content?.paddingTop ?: 0)
        val w = (width * density).toInt().coerceAtLeast(1)
        val h = (height * density).toInt().coerceAtLeast(1)
        val web = webView ?: return
        val params = web.layoutParams as FrameLayout.LayoutParams
        params.leftMargin = left
        params.topMargin = top
        params.width = w
        params.height = h
        web.layoutParams = params
        lastWebLeftPx = left
        lastWebTopPx = top
        lastWebWidthPx = w
        layoutFloatingBar()
    }

    private fun destroyWebView() {
        hideFloatingBar()
        val container = overlay ?: return
        barPill?.let { (it.parent as? ViewGroup)?.removeView(it) }
        barBannerPill?.let { (it.parent as? ViewGroup)?.removeView(it) }
        barPill = null
        barUrlInput = null
        barReloadIcon = null
        barReloadAnim = null
        barExtractBtn = null
        barExtractIcon = null
        barExtractLabel = null
        barSegmentTrack = null
        barReaderBtn = null
        barSourceChip = null
        barExternalIcon = null
        barBannerPill = null
        barBannerSpinner = null
        barBannerText = null
        barBannerClose = null
        latestBarConfig = null
        webView?.let { web ->
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
        }
        (container.parent as? ViewGroup)?.removeView(container)
        webView = null
        overlay = null
        currentUrl = null
        currentLoading = false
    }

    private fun dp(value: Float): Int {
        val density = host.resources.displayMetrics.density.coerceAtLeast(1f)
        return (value * density).toInt()
    }

    private fun parseHexOrRgbColor(raw: String, fallback: Int): Int {
        val trimmed = raw.trim()
        try {
            if (trimmed.startsWith("#")) {
                return Color.parseColor(trimmed)
            }
            if (trimmed.lowercase().startsWith("rgb")) {
                val start = trimmed.indexOf('(')
                val end = trimmed.lastIndexOf(')')
                if (start in 0 until end) {
                    val parts = trimmed.substring(start + 1, end)
                        .replace("/", ",")
                        .split(",", " ")
                        .mapNotNull { it.trim().toDoubleOrNull() }
                    if (parts.size >= 3) {
                        val r = parts[0].toInt().coerceIn(0, 255)
                        val g = parts[1].toInt().coerceIn(0, 255)
                        val b = parts[2].toInt().coerceIn(0, 255)
                        val a = if (parts.size >= 4) (parts[3] * 255.0).toInt().coerceIn(0, 255) else 255
                        return Color.argb(a, r, g, b)
                    }
                }
            }
        } catch (_: Exception) {
            // fall through to fallback
        }
        return fallback
    }

    private fun emitBarAction(action: String, url: String? = null) {
        val payload = JSONObject().put("action", action)
        if (!url.isNullOrBlank()) {
            payload.put("url", url)
        }
        val quoted = JSONObject.quote(payload.toString())
        val js = "window.dispatchEvent(new CustomEvent('plip-reader-bar-action',{detail:JSON.parse($quoted)}));"
        hostWebView?.post {
            hostWebView?.evaluateJavascript(js, null)
        }
    }

    private fun hideKeyboard(view: View?) {
        if (view == null) return
        view.clearFocus()
        val imm = host.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(view.windowToken, 0)
    }

    private fun ensureFloatingBarViews() {
        if (barPill != null) return
        val container = overlay ?: return

        val pill = LinearLayout(host).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            isFocusable = false
            elevation = dp(8f).toFloat()
            setPadding(dp(10f), dp(4f), dp(4f), dp(4f))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(36f),
                Gravity.TOP or Gravity.START,
            )
        }

        val input = EditText(host).apply {
            background = null
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setSingleLine(true)
            ellipsize = TextUtils.TruncateAt.END
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_EXTRACT_UI
            setPadding(0, 0, dp(4f), 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f)
            setOnEditorActionListener { v, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                    val trimmed = text?.toString()?.trim().orEmpty()
                    hideKeyboard(v)
                    if (trimmed.isNotEmpty()) {
                        lastSyncedBarUrl = trimmed
                        emitBarAction("navigate", trimmed)
                    }
                    true
                } else {
                    false
                }
            }
            setOnFocusChangeListener { _, hasFocus ->
                if (!hasFocus && text?.toString() != lastSyncedBarUrl) {
                    setText(lastSyncedBarUrl)
                }
            }
        }
        pill.addView(input)

        val reload = ImageView(host).apply {
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            isClickable = true
            isFocusable = true
            setPadding(dp(7f), dp(7f), dp(7f), dp(7f))
            layoutParams = LinearLayout.LayoutParams(dp(28f), dp(28f)).apply {
                marginEnd = dp(2f)
            }
            setOnClickListener {
                val trimmed = barUrlInput?.text?.toString()?.trim().orEmpty()
                val target = trimmed.ifEmpty { lastSyncedBarUrl }
                if (target.isNotEmpty()) lastSyncedBarUrl = target
                hideKeyboard(barUrlInput)
                emitBarAction("reload", target)
            }
        }
        pill.addView(reload)

        val extractBtn = LinearLayout(host).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            isClickable = true
            isFocusable = true
            visibility = View.GONE
            elevation = dp(1f).toFloat()
            setPadding(dp(8f), 0, dp(8f), 0)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(24f),
            ).apply {
                marginEnd = dp(3f)
            }
            setOnClickListener {
                hideKeyboard(barUrlInput)
                emitBarAction("extract", lastSyncedBarUrl)
            }
        }

        val extractIcon = ImageView(host).apply {
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            layoutParams = LinearLayout.LayoutParams(dp(11f), dp(11f))
        }
        extractBtn.addView(extractIcon)

        val extractLabel = TextView(host).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
            setTextColor(Color.WHITE)
            setSingleLine(true)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(3f)
            }
        }
        extractBtn.addView(extractLabel)
        pill.addView(extractBtn)

        val segTrack = LinearLayout(host).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(2f), dp(2f), dp(2f), dp(2f))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(28f),
            ).apply {
                marginEnd = dp(2f)
            }
        }

        val readerBtn = TextView(host).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
            gravity = Gravity.CENTER
            setSingleLine(true)
            setPadding(dp(8f), 0, dp(8f), 0)
            isClickable = true
            isFocusable = true
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setOnClickListener {
                hideKeyboard(barUrlInput)
                emitBarAction("switch_reader")
            }
        }
        segTrack.addView(readerBtn)

        val sourceChip = TextView(host).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
            setSingleLine(true)
            setPadding(dp(8f), 0, dp(8f), 0)
            elevation = dp(1f).toFloat()
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        segTrack.addView(sourceChip)
        pill.addView(segTrack)

        val external = ImageView(host).apply {
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            isClickable = true
            isFocusable = true
            setPadding(dp(6f), dp(6f), dp(6f), dp(6f))
            layoutParams = LinearLayout.LayoutParams(dp(28f), dp(28f))
            setOnClickListener {
                hideKeyboard(barUrlInput)
                emitBarAction("open_external", lastSyncedBarUrl)
            }
        }
        pill.addView(external)

        // Optional status banner pill 6dp below URL pill
        val banner = LinearLayout(host).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            elevation = dp(6f).toFloat()
            setPadding(dp(12f), dp(4f), dp(12f), dp(4f))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(26f),
                Gravity.TOP or Gravity.START,
            )
        }

        val spinner = ProgressBar(host, null, android.R.attr.progressBarStyleSmall).apply {
            isIndeterminate = true
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(12f), dp(12f)).apply {
                marginEnd = dp(6f)
            }
        }
        banner.addView(spinner)

        val bannerText = TextView(host).apply {
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setSingleLine(true)
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(
                0,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                1f,
            )
        }
        banner.addView(bannerText)

        val bannerClose = ImageView(host).apply {
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            isClickable = true
            isFocusable = true
            visibility = View.GONE
            setPadding(dp(3f), dp(3f), dp(3f), dp(3f))
            layoutParams = LinearLayout.LayoutParams(dp(18f), dp(18f)).apply {
                marginStart = dp(4f)
            }
            setOnClickListener { emitBarAction("dismiss_banner") }
        }
        banner.addView(bannerClose)

        container.addView(pill)
        container.addView(banner)
        pill.bringToFront()
        banner.bringToFront()

        barPill = pill
        barUrlInput = input
        barReloadIcon = reload
        barExtractBtn = extractBtn
        barExtractIcon = extractIcon
        barExtractLabel = extractLabel
        barSegmentTrack = segTrack
        barReaderBtn = readerBtn
        barSourceChip = sourceChip
        barExternalIcon = external
        barBannerPill = banner
        barBannerSpinner = spinner
        barBannerText = bannerText
        barBannerClose = bannerClose
    }

    private fun applyBarState() {
        val cfg = latestBarConfig
        val web = webView
        if (cfg == null || !cfg.visible || web == null || web.visibility != View.VISIBLE) {
            hideFloatingBar()
            return
        }
        ensureFloatingBarViews()
        val pill = barPill ?: return
        lastSyncedBarUrl = cfg.url

        val isDark = cfg.theme == "dark"
        val isSepia = cfg.theme == "sepia"
        val paperBg = when {
            isDark -> Color.argb(232, 32, 32, 32)
            isSepia -> Color.argb(238, 245, 241, 232)
            else -> Color.argb(236, 255, 255, 255)
        }
        val surfaceBg = when {
            isDark -> Color.rgb(36, 36, 36)
            isSepia -> Color.rgb(251, 248, 241)
            else -> Color.WHITE
        }
        val mutedBg = when {
            isDark -> Color.rgb(28, 28, 28)
            isSepia -> Color.rgb(239, 233, 220)
            else -> Color.rgb(245, 245, 245)
        }
        val inkColor = when {
            isDark -> Color.rgb(184, 188, 196)
            isSepia -> Color.rgb(55, 52, 46)
            else -> Color.rgb(33, 40, 50)
        }
        val inkSoft = when {
            isDark -> Color.rgb(138, 144, 156)
            else -> Color.rgb(93, 100, 110)
        }
        val inkMuted = when {
            isDark -> Color.rgb(101, 107, 118)
            else -> Color.rgb(138, 145, 156)
        }
        val borderColor = when {
            isDark -> Color.argb(30, 255, 255, 255)
            isSepia -> Color.argb(30, 55, 52, 46)
            else -> Color.argb(24, 33, 40, 50)
        }
        val defaultAccent = if (isDark) Color.rgb(51, 151, 245) else Color.rgb(27, 136, 238)
        val accentColor = parseHexOrRgbColor(cfg.accentColor, defaultAccent)

        pill.background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(18f).toFloat()
            setColor(paperBg)
            setStroke(maxOf(1, dp(0.5f)), borderColor)
        }

        barUrlInput?.let { input ->
            if (!input.hasFocus() && input.text?.toString() != cfg.url) {
                input.setText(cfg.url)
            }
            input.hint = cfg.placeholder
            input.setTextColor(inkColor)
            input.setHintTextColor(inkMuted)
        }

        barReloadIcon?.let { reload ->
            reload.contentDescription = cfg.reloadTooltip
            reload.isEnabled = !cfg.submitting
            reload.alpha = if (cfg.submitting) 0.45f else 1f
            reload.setImageDrawable(RefreshIconDrawable(inkSoft))
            setReloadSpinning(cfg.loading || cfg.submitting)
        }

        val showExtract = cfg.showExtract && cfg.extractLabel.isNotEmpty()
        barExtractBtn?.let { btn ->
            btn.visibility = if (showExtract) View.VISIBLE else View.GONE
            if (showExtract) {
                val extractEnabled = !cfg.submitting && cfg.bannerPhase != "extracting"
                btn.isEnabled = extractEnabled
                btn.alpha = if (extractEnabled) 1f else 0.45f
                btn.contentDescription = cfg.extractTooltip.ifBlank { cfg.extractLabel }
                btn.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(12f).toFloat()
                    setColor(accentColor)
                }
                barExtractIcon?.setImageDrawable(SparklesIconDrawable(Color.WHITE))
                barExtractLabel?.text = cfg.extractLabel
            }
        }

        barSegmentTrack?.background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(14f).toFloat()
            setColor(mutedBg)
        }
        barReaderBtn?.let { btn ->
            btn.text = cfg.readerLabel
            btn.setTextColor(inkSoft)
        }
        barSourceChip?.let { chip ->
            chip.text = cfg.sourceLabel
            chip.setTextColor(accentColor)
            chip.background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(12f).toFloat()
                setColor(surfaceBg)
            }
        }
        barExternalIcon?.let { ext ->
            ext.contentDescription = cfg.externalTooltip
            ext.setImageDrawable(ExternalIconDrawable(inkSoft))
        }

        pill.visibility = View.VISIBLE
        pill.bringToFront()

        val banner = barBannerPill
        val showBanner = cfg.bannerPhase != "idle" && cfg.bannerText.isNotEmpty()
        if (banner != null) {
            if (!showBanner) {
                banner.visibility = View.GONE
            } else {
                val isBusy = cfg.bannerPhase == "waiting" || cfg.bannerPhase == "extracting"
                banner.background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(13f).toFloat()
                    if (isBusy) {
                        setColor(paperBg)
                        setStroke(maxOf(1, dp(0.5f)), borderColor)
                    } else {
                        setColor(accentColor)
                    }
                }
                barBannerSpinner?.visibility = if (isBusy) View.VISIBLE else View.GONE
                barBannerText?.let { tv ->
                    tv.text = cfg.bannerText
                    tv.setTextColor(if (isBusy) inkSoft else Color.WHITE)
                }
                barBannerClose?.let { close ->
                    close.contentDescription = cfg.dismissTooltip
                    close.visibility = if (cfg.bannerDismissible) View.VISIBLE else View.GONE
                    close.setImageDrawable(CloseIconDrawable(Color.argb(215, 255, 255, 255)))
                }
                banner.visibility = View.VISIBLE
                banner.bringToFront()
            }
        }

        layoutFloatingBar()
    }

    private fun layoutFloatingBar() {
        val pill = barPill ?: return
        val cfg = latestBarConfig ?: return
        if (pill.visibility != View.VISIBLE || lastWebWidthPx <= 0) return

        val density = host.resources.displayMetrics.density.coerceAtLeast(1f)
        val widthDp = lastWebWidthPx / density
        val hPadPx = dp(if (widthDp < 640f) 12f else 24f)
        val maxPillPx = dp(768f)
        val pillW = (lastWebWidthPx - hPadPx * 2).coerceIn(dp(200f), maxPillPx)
        val pillH = dp(36f)
        val pillLeft = lastWebLeftPx + ((lastWebWidthPx - pillW) / 2).coerceAtLeast(0)
        val pillTop = lastWebTopPx + dp(cfg.topOffset.toFloat().coerceAtLeast(4f))

        val pillParams = pill.layoutParams as FrameLayout.LayoutParams
        pillParams.leftMargin = pillLeft
        pillParams.topMargin = pillTop
        pillParams.width = pillW
        pillParams.height = pillH
        pill.layoutParams = pillParams

        barExtractBtn?.let { btn ->
            if (btn.visibility == View.VISIBLE) {
                val labelView = barExtractLabel
                val labelW = labelView?.paint?.measureText(cfg.extractLabel) ?: 0f
                val showLabel = widthDp >= 360f && (pillW - dp(196f) - labelW.toInt()) >= dp(56f)
                labelView?.visibility = if (showLabel) View.VISIBLE else View.GONE
                val hPad = if (showLabel) dp(8f) else dp(6.5f)
                btn.setPadding(hPad, 0, hPad, 0)
            }
        }

        val banner = barBannerPill ?: return
        if (banner.visibility == View.VISIBLE) {
            banner.measure(
                View.MeasureSpec.makeMeasureSpec(pillW, View.MeasureSpec.AT_MOST),
                View.MeasureSpec.makeMeasureSpec(dp(26f), View.MeasureSpec.EXACTLY),
            )
            val bannerW = banner.measuredWidth.coerceIn(dp(96f), pillW)
            val bannerLeft = lastWebLeftPx + ((lastWebWidthPx - bannerW) / 2).coerceAtLeast(0)
            val bannerParams = banner.layoutParams as FrameLayout.LayoutParams
            bannerParams.leftMargin = bannerLeft
            bannerParams.topMargin = pillTop + pillH + dp(6f)
            bannerParams.width = bannerW
            bannerParams.height = dp(26f)
            banner.layoutParams = bannerParams
        }
    }

    private fun setReloadSpinning(spin: Boolean) {
        val icon = barReloadIcon ?: return
        if (spin) {
            if (barReloadAnim == null) {
                barReloadAnim = ObjectAnimator.ofFloat(icon, View.ROTATION, 0f, 360f).apply {
                    duration = 850L
                    repeatCount = ObjectAnimator.INFINITE
                    interpolator = LinearInterpolator()
                }
            }
            if (barReloadAnim?.isStarted != true) {
                barReloadAnim?.start()
            }
        } else {
            barReloadAnim?.cancel()
            icon.rotation = 0f
        }
    }

    private fun hideFloatingBar() {
        hideKeyboard(barUrlInput)
        setReloadSpinning(false)
        barPill?.visibility = View.GONE
        barBannerPill?.visibility = View.GONE
    }

    private class RefreshIconDrawable(color: Int) : Drawable() {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.FILL
        }

        override fun draw(canvas: Canvas) {
            val b = bounds
            val s = minOf(b.width(), b.height()).toFloat()
            if (s <= 0f) return
            val scale = s / 1208f
            canvas.save()
            canvas.translate(b.exactCenterX(), b.exactCenterY())
            canvas.scale(scale, scale)
            canvas.translate(-512f, -512f)
            canvas.drawPath(REFRESH_CW_PATH, paint)
            canvas.restore()
        }

        override fun setAlpha(alpha: Int) { paint.alpha = alpha }
        override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }

    private class SparklesIconDrawable(color: Int) : Drawable() {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.FILL
        }

        override fun draw(canvas: Canvas) {
            val b = bounds
            val s = minOf(b.width(), b.height()).toFloat()
            if (s <= 0f) return
            val scale = s / 24f
            canvas.save()
            canvas.translate(b.exactCenterX() - 12f * scale, b.exactCenterY() - 12f * scale)
            canvas.scale(scale, scale)
            canvas.drawPath(SPARKLES_PATH, paint)
            canvas.restore()
        }

        override fun setAlpha(alpha: Int) { paint.alpha = alpha }
        override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }

    private class ExternalIconDrawable(color: Int) : Drawable() {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }

        override fun draw(canvas: Canvas) {
            val b = bounds
            val s = minOf(b.width(), b.height()).toFloat()
            if (s <= 0f) return
            paint.strokeWidth = (s * 0.11f).coerceAtLeast(1.5f)
            val l = b.left + s * 0.16f
            val t = b.top + s * 0.18f
            val r = b.right - s * 0.16f
            val bt = b.bottom - s * 0.18f
            val midY = (t + bt) / 2f
            val boxR = l + (r - l) * 0.56f
            canvas.drawLine(boxR, t, l, t, paint)
            canvas.drawLine(l, t, l, bt, paint)
            canvas.drawLine(l, bt, boxR, bt, paint)
            val arrowStartX = l + (r - l) * 0.36f
            canvas.drawLine(arrowStartX, midY, r, midY, paint)
            val head = s * 0.18f
            canvas.drawLine(r, midY, r - head, midY - head, paint)
            canvas.drawLine(r, midY, r - head, midY + head, paint)
        }

        override fun setAlpha(alpha: Int) { paint.alpha = alpha }
        override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }

    private class CloseIconDrawable(color: Int) : Drawable() {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = color
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
        }

        override fun draw(canvas: Canvas) {
            val b = bounds
            val s = minOf(b.width(), b.height()).toFloat()
            if (s <= 0f) return
            paint.strokeWidth = (s * 0.15f).coerceAtLeast(1.5f)
            val p = s * 0.24f
            canvas.drawLine(b.left + p, b.top + p, b.right - p, b.bottom - p, paint)
            canvas.drawLine(b.right - p, b.top + p, b.left + p, b.bottom - p, paint)
        }

        override fun setAlpha(alpha: Int) { paint.alpha = alpha }
        override fun setColorFilter(colorFilter: ColorFilter?) { paint.colorFilter = colorFilter }
        @Deprecated("Deprecated in Java")
        override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
    }

    private fun validateUrl(raw: String): String {
        require(raw.length <= 2048) { "Invalid article URL" }
        val uri = URI(raw.trim())
        val scheme = uri.scheme?.lowercase()
        require((scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()) {
            "Invalid article URL"
        }
        return uri.toString()
    }

    companion object {
        @Volatile
        private var active: ReaderBrowserPlugin? = null

        /** Back inside the embedded page, if one is showing. The activity calls this on back. */
        @JvmStatic
        fun goBack(): Boolean = active?.navigateBack() == true

        // Exact Ant Design `sync` (RefreshCw) geometry from IconfontIcons.tsx (optical viewBox "-92 -92 1208 1208").
        private val REFRESH_CW_PATH: Path = Path().apply {
            moveTo(168.0f, 504.2f)
            cubicTo(169.0f, 460.5f, 178.0f, 418.1f, 194.9f, 378.2f)
            cubicTo(212.2f, 337.2f, 237.0f, 300.5f, 268.6f, 268.8f)
            cubicTo(300.2f, 237.1f, 337.0f, 212.3f, 378.0f, 195.0f)
            cubicTo(420.4f, 177.1f, 465.4f, 168.0f, 511.9f, 168.0f)
            cubicTo(558.4f, 168.0f, 603.4f, 177.1f, 645.7f, 195.0f)
            cubicTo(686.6f, 212.3f, 723.4f, 237.1f, 755.0f, 268.8f)
            cubicTo(764.9f, 278.7f, 774.2f, 289.2f, 782.8f, 300.2f)
            lineTo(722.6f, 347.2f)
            cubicTo(717.3f, 351.3f, 719.1f, 359.7f, 725.6f, 361.3f)
            lineTo(901.3f, 404.3f)
            cubicTo(906.3f, 405.5f, 911.2f, 401.7f, 911.2f, 396.6f)
            lineTo(912.0f, 215.7f)
            cubicTo(912.0f, 209.0f, 904.3f, 205.2f, 899.1f, 209.4f)
            lineTo(842.7f, 253.5f)
            cubicTo(765.8f, 155.1f, 646.2f, 92.0f, 511.8f, 92.0f)
            cubicTo(282.7f, 92.0f, 96.3f, 275.6f, 92.0f, 503.8f)
            cubicTo(91.9f, 508.3f, 95.5f, 512.0f, 100.0f, 512.0f)
            lineTo(160.0f, 512.0f)
            cubicTo(164.4f, 512.0f, 167.9f, 508.5f, 168.0f, 504.2f)
            close()

            moveTo(924.0f, 512.0f)
            lineTo(864.0f, 512.0f)
            cubicTo(859.6f, 512.0f, 856.1f, 515.5f, 856.0f, 519.8f)
            cubicTo(855.0f, 563.5f, 846.0f, 605.9f, 829.1f, 645.8f)
            cubicTo(811.8f, 686.8f, 787.0f, 723.6f, 755.4f, 755.2f)
            cubicTo(723.8f, 786.8f, 687.0f, 811.7f, 646.0f, 829.0f)
            cubicTo(603.6f, 846.9f, 558.6f, 856.0f, 512.1f, 856.0f)
            cubicTo(465.6f, 856.0f, 420.6f, 846.9f, 378.2f, 829.0f)
            cubicTo(337.3f, 811.7f, 300.5f, 786.9f, 268.9f, 755.2f)
            cubicTo(259.0f, 745.3f, 249.7f, 734.8f, 241.1f, 723.8f)
            lineTo(301.3f, 676.8f)
            cubicTo(306.6f, 672.7f, 304.8f, 664.3f, 298.3f, 662.7f)
            lineTo(122.6f, 619.7f)
            cubicTo(117.6f, 618.5f, 112.7f, 622.3f, 112.7f, 627.4f)
            lineTo(112.0f, 808.4f)
            cubicTo(112.0f, 815.1f, 119.7f, 818.9f, 124.9f, 814.7f)
            lineTo(181.3f, 770.6f)
            cubicTo(258.2f, 868.9f, 377.8f, 932.0f, 512.2f, 932.0f)
            cubicTo(741.4f, 932.0f, 927.7f, 748.3f, 932.0f, 520.2f)
            cubicTo(932.1f, 515.7f, 928.5f, 512.0f, 924.0f, 512.0f)
            close()
        }

        // Crisp 4-point sparkles icon on a 24x24 grid for the "提取当前页" accent pill.
        private val SPARKLES_PATH: Path = Path().apply {
            // Main 4-point sparkle
            moveTo(10.0f, 2.5f)
            quadTo(10.6f, 9.4f, 17.5f, 10.0f)
            quadTo(10.6f, 10.6f, 10.0f, 17.5f)
            quadTo(9.4f, 10.6f, 2.5f, 10.0f)
            quadTo(9.4f, 9.4f, 10.0f, 2.5f)
            close()
            // Top-right accent sparkle
            moveTo(18.5f, 2.0f)
            quadTo(18.8f, 4.7f, 21.5f, 5.0f)
            quadTo(18.8f, 5.3f, 18.5f, 8.0f)
            quadTo(18.2f, 5.3f, 15.5f, 5.0f)
            quadTo(18.2f, 4.7f, 18.5f, 2.0f)
            close()
            // Bottom-right accent sparkle
            moveTo(17.5f, 15.0f)
            quadTo(17.8f, 17.7f, 20.5f, 18.0f)
            quadTo(17.8f, 18.3f, 17.5f, 21.0f)
            quadTo(17.2f, 18.3f, 14.5f, 18.0f)
            quadTo(17.2f, 17.7f, 17.5f, 15.0f)
            close()
        }

        private const val SNAPSHOT_CHUNK = 32000
        private const val MAX_PAYLOAD_CHARS = 4_000_000
        private const val CAPTURE_TIMEOUT_MS = 6_000L
        private const val SCRAPE_FALLBACK_MS = 6_000L
        private const val SCRAPE_TIMEOUT_MS = 12_000L

        private const val READINESS_PROBE_JS = """
            (function(){
              try {
                var rs = document.readyState || '';
                var body = document.body;
                var textLen = body ? (body.innerText || '').replace(/\s+/g, ' ').trim().length : 0;
                var busy = !!document.querySelector('[aria-busy="true"], .skeleton, .loading-spinner, [data-testid="loading"]');
                var imgs = document.querySelectorAll('img[data-src], img[data-lazy-src], img[data-original], img[data-actualsrc], img[loading="lazy"]');
                var scrollH = Math.max(body ? body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
                return JSON.stringify({
                  rs: rs,
                  textLen: textLen,
                  busy: busy,
                  hasLazy: imgs.length > 0 && scrollH > (window.innerHeight || 800) * 1.15
                });
              } catch (_) {
                return '{"rs":"complete","textLen":0,"busy":false,"hasLazy":false}';
              }
            })()
        """

        private const val SCROLL_HYDRATE_JS = """
            (function(){
              var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
              window.scrollTo(0, Math.round(h * 0.35));
              setTimeout(function(){ window.scrollTo(0, Math.round(h * 0.72)); }, 110);
              setTimeout(function(){ window.scrollTo(0, Math.max(0, h - (window.innerHeight || 844))); }, 220);
              setTimeout(function(){ window.scrollTo(0, 0); }, 340);
              return 'ok';
            })()
        """

        private const val FALLBACK_SNAPSHOT_PREP_JS = """
            (function(){
              try {
                var raw = (document.documentElement ? document.documentElement.outerHTML : '').slice(0, 1500000);
                window.__plipSnap = JSON.stringify({url: location.href, title: document.title || '', html: raw});
                return String(window.__plipSnap.length);
              } catch (err) {
                return 'ERR:' + String(err && err.message ? err.message : err);
              }
            })()
        """

        private const val PAUSE_MEDIA_JS = """
            (function(){
              try {
                var p = function(r) {
                  if (!r) return;
                  var m = r.querySelectorAll('video, audio');
                  for (var i = 0; i < m.length; i++) {
                    try { if (!m[i].paused) m[i].pause(); } catch (_) {}
                  }
                  var a = r.querySelectorAll('*');
                  for (var k = 0; k < a.length; k++) {
                    if (a[k].shadowRoot) p(a[k].shadowRoot);
                  }
                  var f = r.querySelectorAll('iframe');
                  for (var j = 0; j < f.length; j++) {
                    try { if (f[j].contentDocument) p(f[j].contentDocument); } catch (_) {}
                    try {
                      if (f[j].contentWindow) {
                        f[j].contentWindow.postMessage('{"event":"command","func":"pauseVideo","args":""}', '*');
                      }
                    } catch (_) {}
                  }
                };
                p(document);
                if (window.speechSynthesis && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
                  window.speechSynthesis.cancel();
                }
              } catch (_) {}
            })()
        """

        private const val INSTALL_MEDIA_WATCHER_JS = """
            (function(){
              if (window.__plipMediaPlayHookInstalled) return;
              window.__plipMediaPlayHookInstalled = true;
              var last = 0;
              var notify = function() {
                var now = Date.now();
                if (now - last < 180) return;
                last = now;
                try {
                  if (window.__plipReaderMedia && typeof window.__plipReaderMedia.onMediaPlay === 'function') {
                    window.__plipReaderMedia.onMediaPlay();
                  }
                } catch (_) {}
              };
              document.addEventListener('play', function(ev) {
                var t = ev && ev.target;
                if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) notify();
              }, true);
              document.addEventListener('playing', function(ev) {
                var t = ev && ev.target;
                if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) notify();
              }, true);
              try {
                var list = document.querySelectorAll('video, audio');
                for (var i = 0; i < list.length; i++) {
                  if (!list[i].paused && !list[i].ended && list[i].readyState > 1) {
                    notify();
                    break;
                  }
                }
              } catch (_) {}
            })()
        """

        private const val MOBILE_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        private const val DESKTOP_USER_AGENT =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
}
