package com.pskishere.plip.youtube

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

/**
 * Opens the YouTube sign-in window and hands back its cookies.
 *
 * The window is a plain activity: the user signs in there, and the cookies
 * of the window are read straight out of the WebView's cookie store.
 */
@TauriPlugin
class YoutubeSignInPlugin(private val host: Activity) : Plugin(host) {
    @Command
    fun signIn(invoke: Invoke) {
        try {
            val intent = Intent(host, YoutubeLoginActivity::class.java)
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
            invoke.reject("登录窗口里没有拿到 YouTube 的登录信息")
            return
        }
        invoke.resolveObject(cookies)
    }
}
