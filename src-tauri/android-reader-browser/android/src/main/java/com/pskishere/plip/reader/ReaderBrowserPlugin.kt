package com.pskishere.plip.reader

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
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

@TauriPlugin
class ReaderBrowserPlugin(private val host: Activity) : Plugin(host) {
    private var overlay: FrameLayout? = null
    private var webView: WebView? = null
    private var currentUrl: String? = null
    private var currentLoading: Boolean = false
    private var desktopUaEnabled: Boolean = false
    private val scrapeWebViews = mutableListOf<WebView>()

    init {
        active = this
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
            overlay?.visibility = View.GONE
            webView?.visibility = View.GONE
            if (args.destroy) {
                destroyWebView()
            }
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
                                val readyComplete = (didFinish || rs == "complete") && !busy && quietTicks >= 2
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
            setBackgroundColor(Color.WHITE)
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
    }

    private fun destroyWebView() {
        val container = overlay ?: return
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

        private const val MOBILE_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        private const val DESKTOP_USER_AGENT =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
}
