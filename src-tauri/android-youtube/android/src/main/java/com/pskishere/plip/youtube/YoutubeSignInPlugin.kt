package com.pskishere.plip.youtube

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class SignInArgs {
    var loginUrl: String? = null
    var cookieUrls: List<String>? = null
    var signedInCookies: List<String>? = null
    var title: String? = null
}

/**
 * Opens an embedded WebView sign-in window for any `webview-cookies` plugin
 * (defaulting to YouTube when called without args) and returns captured cookies.
 */
@TauriPlugin
class YoutubeSignInPlugin(private val host: Activity) : Plugin(host) {
    @Command
    fun signIn(invoke: Invoke) {
        try {
            val args = try {
                invoke.parseArgs(SignInArgs::class.java)
            } catch (_: Exception) {
                null
            }
            val intent = Intent(host, YoutubeLoginActivity::class.java)
            args?.loginUrl?.takeIf { it.startsWith("https://") }?.let {
                intent.putExtra(YoutubeLoginActivity.EXTRA_LOGIN_URL, it)
            }
            args?.cookieUrls?.filter { it.startsWith("https://") }?.takeIf { it.isNotEmpty() }?.let {
                intent.putStringArrayListExtra(YoutubeLoginActivity.EXTRA_COOKIE_URLS, ArrayList(it))
            }
            args?.signedInCookies?.filter { it.isNotBlank() }?.takeIf { it.isNotEmpty() }?.let {
                intent.putStringArrayListExtra(
                    YoutubeLoginActivity.EXTRA_SIGNED_IN_COOKIES,
                    ArrayList(it),
                )
            }
            args?.title?.takeIf { it.isNotBlank() }?.let {
                intent.putExtra(YoutubeLoginActivity.EXTRA_TITLE, it)
            }
            // The command arrives on the plugin's own thread, but an
            // activity is only allowed to start on the thread of the window.
            host.runOnUiThread {
                try {
                    startActivityForResult(invoke, intent, "onSignInResult")
                } catch (error: Exception) {
                    invoke.reject("无法打开登录窗口：${error.message}")
                }
            }
        } catch (error: Exception) {
            invoke.reject("无法打开登录窗口：${error.message}")
        }
    }

    @ActivityCallback
    fun onSignInResult(invoke: Invoke, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            invoke.reject("已取消登录")
            return
        }
        val cookies = data.getStringExtra(YoutubeLoginActivity.EXTRA_COOKIES)
        if (cookies.isNullOrBlank()) {
            invoke.reject("登录窗口里没有拿到登录信息")
            return
        }
        invoke.resolveObject(cookies)
    }
}
