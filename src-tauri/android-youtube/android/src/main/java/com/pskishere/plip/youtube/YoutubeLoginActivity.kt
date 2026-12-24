package com.pskishere.plip.youtube

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Toast

/**
 * The window the user signs in to YouTube with.
 *
 * A phone cannot read the cookies of its browser, so the sign-in has to
 * happen inside the app: this window is a WebView, and the session it ends
 * up with is handed back to the app as a cookie header.
 */
class YoutubeLoginActivity : Activity() {
    private var webView: WebView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this)
        root.orientation = LinearLayout.VERTICAL
        root.layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )

        val web = WebView(this)
        web.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            0,
            1f,
        )
        // The frame around the sign-in page follows the system theme, so a
        // dark phone does not get a bright white band around it.
        val night = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
            Configuration.UI_MODE_NIGHT_YES
        val background = if (night) Color.parseColor("#121212") else Color.WHITE
        root.setBackgroundColor(background)
        web.setBackgroundColor(background)
        val settings = web.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.setSupportMultipleWindows(false)
        // Google's sign-in refuses to run in a WebView unless it does not
        // look like one, so the window borrows a plain mobile browser's
        // name. It is the same trick every other app that has to sign in on
        // Android uses.
        settings.userAgentString = USER_AGENT
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true)
        web.webViewClient = object : WebViewClient() {}
        webView = web
        root.addView(web)

        val buttons = LinearLayout(this)
        buttons.orientation = LinearLayout.HORIZONTAL
        buttons.layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        )

        val done = Button(this)
        done.text = "完成登录"
        done.setOnClickListener { finishWithSession() }
        buttons.addView(
            done,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )

        val cancel = Button(this)
        cancel.text = "取消"
        cancel.setOnClickListener { finishCancelled() }
        buttons.addView(
            cancel,
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
        )
        root.addView(buttons)

        // Respect status bar, display cutout, navigation bar, and IME insets so
        // the action buttons are never obscured on Android 15+ edge-to-edge devices.
        root.setOnApplyWindowInsetsListener { view, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars()
                        or WindowInsets.Type.displayCutout()
                        or WindowInsets.Type.ime()
                )
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                WindowInsets.CONSUMED
            } else {
                @Suppress("DEPRECATION")
                view.setPadding(
                    insets.systemWindowInsetLeft,
                    insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight,
                    insets.systemWindowInsetBottom,
                )
                insets
            }
        }

        setContentView(root)
        web.loadUrl(LOGIN_URL)
    }

    /**
     * Hand the session of the window back to the app.
     *
     * Flush the cookie store first and merge both `www.youtube.com` and
     * `m.youtube.com` so mobile sign-in cookies are never missed.
     */
    private fun finishWithSession() {
        val manager = CookieManager.getInstance()
        manager.flush()
        val merged = linkedMapOf<String, String>()
        for (url in listOf(MOBILE_COOKIE_URL, COOKIE_URL)) {
            val raw = manager.getCookie(url) ?: continue
            for (pair in raw.split(';')) {
                val idx = pair.indexOf('=')
                if (idx <= 0) continue
                val name = pair.substring(0, idx).trim()
                val value = pair.substring(idx + 1).trim()
                if (name.isNotEmpty() && value.isNotEmpty()) {
                    merged[name] = value
                }
            }
        }
        val cookies = merged.entries.joinToString("; ") { "${it.key}=${it.value}" }
        if (cookies.isBlank()) {
            Toast.makeText(
                this,
                "还没有登录：请先在这个窗口里登录 YouTube",
                Toast.LENGTH_LONG,
            ).show()
            return
        }
        val intent = Intent()
        intent.putExtra(EXTRA_COOKIES, cookies)
        setResult(RESULT_OK, intent)
        finish()
    }

    private fun finishCancelled() {
        setResult(RESULT_CANCELED)
        finish()
    }

    override fun onDestroy() {
        webView?.let { web ->
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
        }
        webView = null
        super.onDestroy()
    }

    @Deprecated("The system still calls this on the platforms the app runs on")
    override fun onBackPressed() {
        if (webView?.canGoBack() == true) {
            webView?.goBack()
            return
        }
        finishCancelled()
    }

    companion object {
        /** The extra the window hands the cookies back in. */
        const val EXTRA_COOKIES = "com.pskishere.plip.youtube.COOKIES"

        /** Where the sign-in starts. */
        private const val LOGIN_URL =
            "https://accounts.google.com/ServiceLogin" +
                "?continue=https%3A%2F%2Fm.youtube.com%2F&service=youtube"

        /** The sites whose cookies hold the YouTube session. */
        private const val COOKIE_URL = "https://www.youtube.com"
        private const val MOBILE_COOKIE_URL = "https://m.youtube.com"

        /** A plain mobile browser's name, without the WebView marker. */
        private const val USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
    }
}
