package com.pskishere.plip.google

import android.accounts.Account
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.result.ActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.auth.api.identity.RevokeAccessRequest
import com.google.android.gms.common.api.Scope
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

@InvokeArg
internal class SignInArgs {
    lateinit var clientId: String
    lateinit var nonce: String
}

@InvokeArg
internal class CloudAuthorizationArgs {
    var email: String? = null
    var interactive: Boolean = false
    var scope: String? = null
}

@InvokeArg
internal class OpenAuthBrowserArgs {
    var url: String = ""
}

@InvokeArg
internal class DropboxAuthorizeArgs {
    var url: String = ""
    var scheme: String = ""
}

@TauriPlugin
class GoogleSignInPlugin(private val host: Activity) : Plugin(host) {
    private class DropboxAuthPrompt(val invoke: Invoke, val scheme: String)

    companion object {
        private val mainHandler = Handler(Looper.getMainLooper())
        @Volatile
        private var pendingDropbox: DropboxAuthPrompt? = null
        private var resumeCancelRunnable: Runnable? = null

        @JvmStatic
        fun handleOAuthCallback(uri: Uri): Boolean {
            val prompt = pendingDropbox ?: return false
            val scheme = uri.scheme ?: return false
            if (!scheme.equals(prompt.scheme, ignoreCase = true)) return false
            pendingDropbox = null
            resumeCancelRunnable?.let { mainHandler.removeCallbacks(it) }
            resumeCancelRunnable = null
            prompt.invoke.resolve(JSObject().put("callbackUrl", uri.toString()))
            return true
        }

        @JvmStatic
        fun onHostResumed() {
            val prompt = pendingDropbox ?: return
            resumeCancelRunnable?.let { mainHandler.removeCallbacks(it) }
            val task = Runnable {
                if (pendingDropbox === prompt) {
                    pendingDropbox = null
                    resumeCancelRunnable = null
                    prompt.invoke.resolve(JSObject().put("cancelled", true))
                }
            }
            resumeCancelRunnable = task
            // Give Android ~1.5s to deliver onNewIntent if the user just approved in Custom Tabs;
            // if they simply backed out of Custom Tabs, unlock the UI automatically instead of hanging.
            mainHandler.postDelayed(task, 1500L)
        }
    }

    private class CloudPrompt(val invoke: Invoke, val scope: Scope) {
        var launched = false
        var cancelled = false
    }

    private val manager = CredentialManager.create(host)
    private val cloudScope = Scope("https://www.googleapis.com/auth/cloud-platform")
    private var cloudPrompt: CloudPrompt? = null

    @Command
    fun authorizeCloud(invoke: Invoke) {
        CoroutineScope(Dispatchers.Main).launch {
            try {
                val args = invoke.parseArgs(CloudAuthorizationArgs::class.java)
                val requestedScope = Scope(args.scope?.takeIf { it.isNotBlank() } ?: cloudScope.scopeUri)
                val client = Identity.getAuthorizationClient(host)
                val request = AuthorizationRequest.builder().setOptOutIncludingGrantedScopes(true)
                val prompt = if (args.interactive) CloudPrompt(invoke, requestedScope) else null
                if (args.interactive) {
                    if (cloudPrompt != null) {
                        invoke.resolve(JSObject().put("busy", true))
                        return@launch
                    }
                    request.setRequestedScopes(listOf(
                        requestedScope, Scope("openid"), Scope("https://www.googleapis.com/auth/userinfo.email")
                    ))
                    request.setPrompt(AuthorizationRequest.Prompt.SELECT_ACCOUNT)
                } else {
                    val email = args.email
                    if (email.isNullOrEmpty()) {
                        invoke.reject("geminiReconnect")
                        return@launch
                    }
                    request.setRequestedScopes(listOf(requestedScope))
                    request.setAccount(Account(email, "com.google"))
                }
                if (prompt != null) cloudPrompt = prompt
                client.authorize(request.build())
                    .addOnSuccessListener { result ->
                        if (prompt != null && cloudPrompt !== prompt) return@addOnSuccessListener
                        val resolution = result.pendingIntent
                        if (resolution == null) {
                            if (prompt != null) cloudPrompt = null
                            completeCloud(invoke, result, requestedScope)
                        } else if (prompt != null) {
                            try {
                                prompt.launched = true
                                startIntentSenderForResult(
                                    invoke, IntentSenderRequest.Builder(resolution).build(), "onCloudAuthorization"
                                )
                            } catch (_: Exception) {
                                rejectCloud(invoke)
                            }
                        } else {
                            invoke.resolve(JSObject().put("reconnect", true))
                        }
                    }
                    .addOnFailureListener {
                        if (prompt == null || cloudPrompt === prompt) rejectCloud(invoke)
                    }
            } catch (_: Exception) {
                rejectCloud(invoke)
            }
        }
    }

    @Command
    fun cancelCloud(invoke: Invoke) {
        CoroutineScope(Dispatchers.Main).launch {
            cloudPrompt?.let { prompt ->
                if (prompt.launched) {
                    prompt.cancelled = true
                } else {
                    cloudPrompt = null
                    prompt.invoke.resolve(JSObject().put("cancelled", true))
                }
            }
            invoke.resolve()
        }
    }

    @ActivityCallback
    fun onCloudAuthorization(invoke: Invoke, result: ActivityResult) {
        val prompt = cloudPrompt ?: return
        if (prompt.invoke !== invoke) return
        cloudPrompt = null
        if (prompt.cancelled || result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolve(JSObject().put("cancelled", true))
            return
        }
        try {
            val authorization = Identity.getAuthorizationClient(host).getAuthorizationResultFromIntent(result.data)
            completeCloud(invoke, authorization, prompt.scope)
        } catch (_: Exception) {
            invoke.reject("geminiUnavailable")
        }
    }

    private fun completeCloud(invoke: Invoke, result: AuthorizationResult, requiredScope: Scope) {
        val token = result.accessToken
        val scopeGranted = result.grantedScopes.orEmpty().contains(requiredScope.scopeUri)
        if (!scopeGranted || token.isNullOrEmpty()) {
            invoke.resolve(JSObject().put("reconnect", true))
            return
        }
        invoke.resolve(JSObject().put("token", token))
    }

    private fun rejectCloud(invoke: Invoke) {
        if (cloudPrompt?.invoke === invoke) cloudPrompt = null
        invoke.reject("geminiUnavailable")
    }

    @Command
    fun revokeCloud(invoke: Invoke) {
        CoroutineScope(Dispatchers.Main).launch {
            try {
                val email = invoke.parseArgs(CloudAuthorizationArgs::class.java).email
                if (email.isNullOrEmpty()) {
                    invoke.reject("geminiRevocationUnconfirmed")
                    return@launch
                }
                val request = RevokeAccessRequest.builder()
                    .setAccount(Account(email, "com.google"))
                    .setScopes(listOf(cloudScope))
                    .build()
                Identity.getAuthorizationClient(host).revokeAccess(request)
                    .addOnSuccessListener { invoke.resolve() }
                    .addOnFailureListener { invoke.reject("geminiRevocationUnconfirmed") }
            } catch (_: Exception) {
                invoke.reject("geminiRevocationUnconfirmed")
            }
        }
    }

    @Command
    fun signIn(invoke: Invoke) {
        CoroutineScope(Dispatchers.Main).launch {
            try {
                val args = invoke.parseArgs(SignInArgs::class.java)
                val option = GetSignInWithGoogleOption.Builder(args.clientId)
                    .setNonce(args.nonce)
                    .build()
                val request = GetCredentialRequest.Builder()
                    .addCredentialOption(option)
                    .build()
                val credential = manager.getCredential(host, request).credential
                if (credential !is CustomCredential ||
                    credential.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
                ) {
                    invoke.reject("googleSignInFailed")
                    return@launch
                }
                val token = GoogleIdTokenCredential.createFrom(credential.data).idToken
                invoke.resolve(JSObject().put("token", token))
            } catch (_: GetCredentialCancellationException) {
                invoke.resolve(JSObject().put("cancelled", true))
            } catch (_: Exception) {
                invoke.reject("googleSignInFailed")
            }
        }
    }

    private fun launchCustomTab(uri: Uri) {
        // Prefer Chrome Custom Tabs over OEM default browsers so OAuth sign-ins
        // (e.g. Dropbox / ChatGPT -> Continue with Google) inherit the user's
        // existing Google / Passkey session instead of prompting for email & password.
        val preferredPackages = listOf(
            "com.android.chrome",
            "com.chrome.beta",
            "com.chrome.dev",
        )
        val customTabsPackage =
            CustomTabsClient.getPackageName(host, preferredPackages, true)
                ?: CustomTabsClient.getPackageName(host, null)
        if (customTabsPackage != null) {
            val customTabsIntent = CustomTabsIntent.Builder()
                .setShowTitle(true)
                .build()
            customTabsIntent.intent.setPackage(customTabsPackage)
            customTabsIntent.launchUrl(host, uri)
        } else {
            val viewIntent = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            host.startActivity(viewIntent)
        }
    }

    @Command
    fun authorizeDropbox(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(DropboxAuthorizeArgs::class.java)
            val rawUrl = args.url.trim()
            val scheme = args.scheme.trim()
            if (rawUrl.isEmpty() || scheme.isEmpty()) {
                invoke.reject("dropboxSignInFailed")
                return
            }
            val uri = Uri.parse(rawUrl)
            host.runOnUiThread {
                try {
                    resumeCancelRunnable?.let { mainHandler.removeCallbacks(it) }
                    resumeCancelRunnable = null
                    pendingDropbox?.invoke?.resolve(JSObject().put("cancelled", true))
                    val prompt = DropboxAuthPrompt(invoke, scheme)
                    pendingDropbox = prompt
                    launchCustomTab(uri)
                } catch (ex: Exception) {
                    if (pendingDropbox?.invoke === invoke) pendingDropbox = null
                    invoke.reject(ex.message ?: "dropboxSignInFailed")
                }
            }
        } catch (ex: Exception) {
            invoke.reject(ex.message ?: "dropboxSignInFailed")
        }
    }

    @Command
    fun cancelDropbox(invoke: Invoke) {
        host.runOnUiThread {
            resumeCancelRunnable?.let { mainHandler.removeCallbacks(it) }
            resumeCancelRunnable = null
            val previous = pendingDropbox
            pendingDropbox = null
            previous?.invoke?.resolve(JSObject().put("cancelled", true))
            invoke.resolve()
        }
    }

    @Command
    fun openAuthBrowser(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(OpenAuthBrowserArgs::class.java)
            val rawUrl = args.url.trim()
            if (rawUrl.isEmpty()) {
                invoke.reject("emptyUrl")
                return
            }
            val uri = Uri.parse(rawUrl)
            host.runOnUiThread {
                try {
                    launchCustomTab(uri)
                    invoke.resolve()
                } catch (ex: Exception) {
                    invoke.reject(ex.message ?: "browserUnavailable")
                }
            }
        } catch (ex: Exception) {
            invoke.reject(ex.message ?: "browserUnavailable")
        }
    }

    @Command
    fun clearCredential(invoke: Invoke) {
        CoroutineScope(Dispatchers.Main).launch {
            try {
                manager.clearCredentialState(ClearCredentialStateRequest())
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("googleSignInFailed")
            }
        }
    }
}
