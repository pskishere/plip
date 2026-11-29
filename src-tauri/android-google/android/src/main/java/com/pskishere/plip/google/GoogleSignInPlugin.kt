package com.pskishere.plip.google

import android.app.Activity
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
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

@TauriPlugin
class GoogleSignInPlugin(private val host: Activity) : Plugin(host) {
    private val manager = CredentialManager.create(host)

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
