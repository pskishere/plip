package com.pskishere.plip

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.pskishere.plip.reader.ReaderBrowserPlugin
import java.io.File
import java.io.FileOutputStream
import java.net.URLDecoder
import java.util.Locale
import java.util.UUID
import kotlin.math.ceil

class MainActivity : TauriActivity() {
  private var customBarColor: Int? = null
  private var customDarkBars: Boolean? = null
  private var safeTopInsetPx: Int = 0
  private var safeBottomInsetPx: Int = 0
  private var activeWebView: WebView? = null
  private var pendingAudioPermissionRequest: PermissionRequest? = null
  @Volatile private var volumePageTurnEnabled: Boolean = false
  private var keepScreenOnEnabled: Boolean = false
  private var statusBarHidden: Boolean = false

  private val recordAudioPermissionLauncher =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val request = pendingAudioPermissionRequest
      pendingAudioPermissionRequest = null
      if (request != null) {
        if (granted) {
          request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else {
          request.deny()
        }
      }
    }

  private val backCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      if (ReaderBrowserPlugin.goBack()) return
      val webView = activeWebView
      if (webView == null) {
        moveTaskToBack(true)
        return
      }
      webView.evaluateJavascript(
        "(function(){try{return window.__plipHandleAndroidBack?Boolean(window.__plipHandleAndroidBack()):false}catch(_){return false}})()"
      ) { result ->
        if (result != "true") {
          runOnUiThread { moveTaskToBack(true) }
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      }
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    onBackPressedDispatcher.addCallback(this, backCallback)
    applySystemBarAppearance()
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val systemBars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars()
          or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      val tappable = insets.getInsets(WindowInsetsCompat.Type.tappableElement())
      // Render edge-to-edge behind the transparent status bar & cutout (top = 0) so ambient
      // Radiant/Accent backgrounds and Reader cotton-paper textures extend seamlessly to y=0,
      // while CSS `--plip-android-safe-top` / `--plip-top-inset` pads interactive chrome.
      // Let gesture navigation render edge-to-edge behind floating bottom bars too; keep
      // native bottom padding when the IME is open or 3-button navigation is active.
      val nativeBottom = when {
        ime.bottom > 0 -> ime.bottom
        tappable.bottom > 0 -> tappable.bottom
        else -> 0
      }
      view.setPadding(systemBars.left, 0, systemBars.right, nativeBottom)

      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      val cssSafeTop = if (systemBars.top > 0) {
        ceil(systemBars.top / density).toInt()
      } else {
        0
      }
      val cssSafeBottom = if (nativeBottom == 0 && systemBars.bottom > 0) {
        ceil(systemBars.bottom / density).toInt()
      } else {
        0
      }
      updateSafeAreaInsets(cssSafeTop, cssSafeBottom)
      applySystemBarAppearance()
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
    handleIncomingIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  override fun onPause() {
    VideoBackground.onHostPause(this)
    super.onPause()
    BackgroundKeepalive.onHostPause(this, activeWebView)
  }

  override fun onResume() {
    BackgroundKeepalive.onHostResume(this)
    VideoBackground.beforeHostResume()
    super.onResume()
    applySystemBarAppearance()
    findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }
    try {
      com.pskishere.plip.google.GoogleSignInPlugin.onHostResumed()
    } catch (_: Throwable) {
      // ignore if plugin class is unavailable
    }
  }

  override fun onDestroy() {
    BackgroundKeepalive.onHostDestroy(this)
    super.onDestroy()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    activeWebView = webView
    webView.addJavascriptInterface(
      object {
        @Suppress("unused")
        @JavascriptInterface
        fun syncSystemBars(r: Int, g: Int, b: Int, isDark: Boolean) {
          val color = Color.rgb(r.coerceIn(0, 255), g.coerceIn(0, 255), b.coerceIn(0, 255))
          runOnUiThread {
            customBarColor = color
            customDarkBars = isDark
            applySystemBarAppearance()
          }
        }

        @Suppress("unused")
        @JavascriptInterface
        fun getSafeAreaTop(): Int = safeTopInsetPx

        @Suppress("unused")
        @JavascriptInterface
        fun getSafeAreaBottom(): Int = safeBottomInsetPx
      },
      "__plipAndroidBars"
    )
    VideoBackground.remember(this)
    webView.addJavascriptInterface(VideoBackgroundBridge(), "__plipVideoBackground")
    webView.addJavascriptInterface(
      object {
        @Suppress("unused")
        @JavascriptInterface
        fun appReady() {
          // Reserved hook for Android startup readiness.
        }

        @Suppress("unused")
        @JavascriptInterface
        fun haptic(kind: String?) {
          if (kind.isNullOrEmpty()) return
          val feedback = when (kind) {
            "heavy", "impact" -> HapticFeedbackConstants.LONG_PRESS
            else -> HapticFeedbackConstants.KEYBOARD_TAP
          }
          runOnUiThread {
            activeWebView?.performHapticFeedback(feedback)
          }
        }

        @Suppress("unused")
        @JavascriptInterface
        fun setVolumePageTurn(enabled: Boolean) {
          volumePageTurnEnabled = enabled
        }

        @Suppress("unused")
        @JavascriptInterface
        fun setKeepScreenOn(enabled: Boolean) {
          runOnUiThread {
            keepScreenOnEnabled = enabled
            if (enabled) {
              window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
              window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
          }
        }

        @Suppress("unused")
        @JavascriptInterface
        fun setStatusBarHidden(hidden: Boolean) {
          runOnUiThread {
            statusBarHidden = hidden
            applyStatusBarVisibility()
          }
        }

        @Suppress("unused")
        @JavascriptInterface
        fun getDeviceName(): String {
          return resolveAndroidDeviceName()
        }

        @Suppress("unused")
        @JavascriptInterface
        fun setBackgroundKeepalive(enabled: Boolean, mediaPlayback: Boolean, reason: String?) {
          BackgroundKeepalive.update(applicationContext, enabled, mediaPlayback, reason)
        }
      },
      "__plipMobileNative"
    )
    applySystemBarAppearance()
    updateSafeAreaInsets(safeTopInsetPx, safeBottomInsetPx)
    findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }
    installAudioPermissionWebChromeClient(webView)
  }

  private fun resolveAndroidDeviceName(): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
      try {
        val globalName = Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)?.trim()
        if (!globalName.isNullOrEmpty() && !globalName.equals("unknown", ignoreCase = true)) {
          return globalName
        }
      } catch (_: Exception) {}
    }
    try {
      val btName = Settings.Secure.getString(contentResolver, "bluetooth_name")?.trim()
      if (!btName.isNullOrEmpty() && !btName.equals("unknown", ignoreCase = true)) {
        return btName
      }
    } catch (_: Exception) {}
    val model = Build.MODEL?.trim().orEmpty()
    val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
    if (model.isNotEmpty()) {
      if (manufacturer.isNotEmpty() && !model.startsWith(manufacturer, ignoreCase = true)) {
        val brand = manufacturer.replaceFirstChar { it.titlecase(Locale.US) }
        return "$brand $model"
      }
      return model
    }
    return ""
  }

  /**
   * Forward WebView microphone permission requests (used by voice cloning
   * recording via `getUserMedia`) to Android's runtime `RECORD_AUDIO` prompt,
   * while delegating all other WebChromeClient hooks to Tauri's default client.
   */
  private fun installAudioPermissionWebChromeClient(webView: WebView) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val delegate = webView.webChromeClient ?: return
    webView.webChromeClient = object : WebChromeClient() {
      override fun onPermissionRequest(request: PermissionRequest) {
        val origin = request.origin
        val isAppOrigin = origin != null && (
          (origin.scheme == "http" || origin.scheme == "https") &&
            (origin.host == "tauri.localhost" || origin.host == "localhost" || origin.host == "127.0.0.1")
          || origin.scheme == "tauri"
        )
        val asksAudio = request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
        if (!isAppOrigin || !asksAudio) {
          delegate.onPermissionRequest(request)
          return
        }
        runOnUiThread {
          if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
          ) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
          } else {
            pendingAudioPermissionRequest?.deny()
            pendingAudioPermissionRequest = request
            recordAudioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
          }
        }
      }

      override fun onPermissionRequestCanceled(request: PermissionRequest) {
        if (pendingAudioPermissionRequest === request) {
          pendingAudioPermissionRequest = null
        }
        delegate.onPermissionRequestCanceled(request)
      }

      override fun onShowFileChooser(
        webView: WebView?,
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: FileChooserParams?,
      ): Boolean = delegate.onShowFileChooser(webView, filePathCallback, fileChooserParams)

      override fun onShowCustomView(view: View?, callback: CustomViewCallback?) =
        delegate.onShowCustomView(view, callback)

      override fun onHideCustomView() = delegate.onHideCustomView()

      override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean =
        delegate.onConsoleMessage(consoleMessage)

      override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean =
        delegate.onJsAlert(view, url, message, result)

      override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean =
        delegate.onJsConfirm(view, url, message, result)

      override fun onJsPrompt(
        view: WebView?,
        url: String?,
        message: String?,
        defaultValue: String?,
        result: JsPromptResult?,
      ): Boolean = delegate.onJsPrompt(view, url, message, defaultValue, result)

      override fun onProgressChanged(view: WebView?, newProgress: Int) =
        delegate.onProgressChanged(view, newProgress)

      override fun onReceivedTitle(view: WebView?, title: String?) =
        delegate.onReceivedTitle(view, title)

      override fun onGeolocationPermissionsShowPrompt(
        origin: String?,
        callback: GeolocationPermissions.Callback?,
      ) = delegate.onGeolocationPermissionsShowPrompt(origin, callback)

      override fun onCreateWindow(
        view: WebView?,
        isDialog: Boolean,
        isUserGesture: Boolean,
        resultMsg: Message?,
      ): Boolean = delegate.onCreateWindow(view, isDialog, isUserGesture, resultMsg)

      override fun onCloseWindow(window: WebView?) = delegate.onCloseWindow(window)

      override fun getDefaultVideoPoster(): Bitmap? = delegate.defaultVideoPoster

      override fun getVideoLoadingProgressView(): View? = delegate.videoLoadingProgressView
    }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (volumePageTurnEnabled) {
      val direction = when (event.keyCode) {
        KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_PAGE_UP -> "prev"
        KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_PAGE_DOWN -> "next"
        else -> null
      }
      if (direction != null) {
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
          val webView = activeWebView
          webView?.post {
            webView.evaluateJavascript(
              "window.dispatchEvent(new CustomEvent('plip:volume-key',{detail:{direction:'${direction}'}}));",
              null
            )
          }
        }
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }

  private fun applyStatusBarVisibility() {
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    if (statusBarHidden) {
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.statusBars())
    } else {
      controller.show(WindowInsetsCompat.Type.statusBars())
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applySystemBarAppearance(newConfig)
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    @Suppress("DEPRECATION")
    val underPressure = level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
      level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN
    if (!underPressure) return
    val webView = activeWebView ?: return
    webView.post {
      webView.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('plip:memory-pressure',{detail:{level:${level}}}));",
        null
      )
    }
  }

  private fun updateSafeAreaInsets(topCssPx: Int, bottomCssPx: Int) {
    safeTopInsetPx = topCssPx
    safeBottomInsetPx = bottomCssPx
    val webView = activeWebView ?: return
    webView.post {
      webView.evaluateJavascript(
        "(function(){var r=document.documentElement;if(!r)return;r.dataset.androidNative='';r.style.setProperty('--plip-android-safe-top','${topCssPx}px');r.style.setProperty('--plip-android-safe-bottom','${bottomCssPx}px');window.dispatchEvent(new Event('plip:safe-area-change'));})();",
        null
      )
    }
  }

  private fun applySystemBarAppearance(config: Configuration = resources.configuration) {
    val systemDark = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val dark = customDarkBars ?: systemDark
    val bg = customBarColor ?: if (dark) Color.parseColor("#141414") else Color.WHITE
    window.decorView.setBackgroundColor(bg)
    findViewById<View>(android.R.id.content)?.setBackgroundColor(bg)
    activeWebView?.setBackgroundColor(bg)
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.isAppearanceLightStatusBars = !dark
    controller.isAppearanceLightNavigationBars = !dark
    applyStatusBarVisibility()
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
    if (intent.getBooleanExtra(EXTRA_INTENT_HANDLED, false)) return

    val action = intent.action ?: return
    if (action == Intent.ACTION_VIEW) {
      val data = intent.data
      if (data != null && data.scheme?.startsWith("db-", ignoreCase = true) == true) {
        intent.putExtra(EXTRA_INTENT_HANDLED, true)
        try {
          com.pskishere.plip.google.GoogleSignInPlugin.handleOAuthCallback(data)
        } catch (_: Throwable) {
          // ignore
        }
        return
      }
    }
    val uris = LinkedHashSet<Uri>()
    when (action) {
      Intent.ACTION_VIEW -> {
        intent.data?.let { uris.add(it) }
        collectClipDataUris(intent, uris)
      }
      Intent.ACTION_SEND -> {
        IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { uris.add(it) }
        collectClipDataUris(intent, uris)
      }
      Intent.ACTION_SEND_MULTIPLE -> {
        IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.forEach { uri ->
          if (uri != null) uris.add(uri)
        }
        collectClipDataUris(intent, uris)
      }
      else -> return
    }

    val sharedText = if (uris.isEmpty() && action == Intent.ACTION_SEND && intent.type?.startsWith("text/") == true) {
      intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()?.takeIf { it.isNotEmpty() }
    } else {
      null
    }
    val sharedSubject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim()

    if (uris.isEmpty() && sharedText == null) return
    intent.putExtra(EXTRA_INTENT_HANDLED, true)

    val openAfterImport = action == Intent.ACTION_VIEW || (action == Intent.ACTION_SEND && uris.size <= 1)
    val uriList = uris.toList()
    val inboxRoot = File(applicationInfo.dataDir, "ImportInbox")
    val appContext = applicationContext

    Thread {
      var stagedAny = false
      var failedAny = false
      for (uri in uriList) {
        if (stageIncomingUri(appContext, inboxRoot, uri, openAfterImport)) {
          stagedAny = true
        } else {
          failedAny = true
        }
      }
      if (sharedText != null) {
        if (stageSharedText(inboxRoot, sharedSubject, sharedText, openAfterImport)) {
          stagedAny = true
        } else {
          failedAny = true
        }
      }
      if (stagedAny) notifyDocumentImport(false)
      if (failedAny) notifyDocumentImport(true)
    }.start()
  }

  private fun collectClipDataUris(intent: Intent, out: MutableSet<Uri>) {
    val clip = intent.clipData ?: return
    for (i in 0 until clip.itemCount) {
      clip.getItemAt(i)?.uri?.let { out.add(it) }
    }
  }

  private fun notifyDocumentImport(failed: Boolean) {
    val webView = activeWebView ?: return
    webView.post {
      webView.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('plip:document-import',{detail:{failed:${failed}}}));",
        null
      )
    }
  }

  private fun stageIncomingUri(
    context: android.content.Context,
    inboxRoot: File,
    uri: Uri,
    openAfterImport: Boolean,
  ): Boolean {
    val scheme = uri.scheme?.lowercase(Locale.US)
    if (scheme != "content" && scheme != "file") return false

    val fileName = resolveIncomingFileName(context, uri) ?: return false
    if (!isSupportedBookName(fileName)) return false

    val id = UUID.randomUUID().toString()
    val pending = File(inboxRoot, ".$id")
    val finalDir = File(inboxRoot, id)
    return try {
      if (!inboxRoot.exists()) inboxRoot.mkdirs()
      if (!pending.mkdirs()) return false
      val target = File(pending, fileName)
      val input = if (scheme == "file") {
        val path = uri.path ?: return false
        File(path).inputStream()
      } else {
        context.contentResolver.openInputStream(uri) ?: return false
      }
      input.use { stream ->
        FileOutputStream(target).use { out ->
          val buffer = ByteArray(64 * 1024)
          var total = 0L
          while (true) {
            val read = stream.read(buffer)
            if (read <= 0) break
            total += read
            if (total > MAX_IMPORT_BYTES) {
              throw IllegalStateException("File too large")
            }
            out.write(buffer, 0, read)
          }
          out.flush()
        }
      }
      if (openAfterImport) {
        File(pending, ".open").createNewFile()
      }
      if (!pending.renameTo(finalDir)) {
        pending.deleteRecursively()
        return false
      }
      true
    } catch (_: Throwable) {
      pending.deleteRecursively()
      false
    }
  }

  private fun stageSharedText(
    inboxRoot: File,
    subject: String?,
    text: String,
    openAfterImport: Boolean,
  ): Boolean {
    val rawTitle = subject?.takeIf { it.isNotEmpty() }
      ?: text.lineSequence().firstOrNull { it.isNotBlank() }?.trim()?.take(36)
      ?: "分享文章"
    val base = sanitizeFileName(rawTitle).ifEmpty { "分享文章" }.take(64)
    val fileName = if (isSupportedBookName(base)) base else "$base.txt"
    val id = UUID.randomUUID().toString()
    val pending = File(inboxRoot, ".$id")
    val finalDir = File(inboxRoot, id)
    return try {
      if (!inboxRoot.exists()) inboxRoot.mkdirs()
      if (!pending.mkdirs()) return false
      File(pending, fileName).writeText(text, Charsets.UTF_8)
      if (openAfterImport) {
        File(pending, ".open").createNewFile()
      }
      if (!pending.renameTo(finalDir)) {
        pending.deleteRecursively()
        return false
      }
      true
    } catch (_: Throwable) {
      pending.deleteRecursively()
      false
    }
  }

  private fun resolveIncomingFileName(context: android.content.Context, uri: Uri): String? {
    var name: String? = null
    if (uri.scheme.equals("content", ignoreCase = true)) {
      try {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) name = cursor.getString(idx)
          }
        }
      } catch (_: Throwable) {
        // Fall back to URI path segment below.
      }
    }
    if (name.isNullOrBlank()) {
      val segment = uri.lastPathSegment ?: uri.path ?: return null
      val decoded = try {
        URLDecoder.decode(segment, "UTF-8")
      } catch (_: Throwable) {
        segment
      }
      name = decoded.substringAfterLast('/').substringAfterLast(':')
    }
    var clean = sanitizeFileName(name ?: "").trim()
    if (clean.isEmpty()) clean = "book"
    if (!isSupportedBookName(clean)) {
      val mime = try {
        context.contentResolver.getType(uri)?.lowercase(Locale.US)?.substringBefore(';')?.trim()
      } catch (_: Throwable) {
        null
      }
      val ext = mime?.let { MIME_TO_EXT[it] }
      if (ext != null) {
        clean = "$clean.$ext"
      }
    }
    return clean
  }

  private fun sanitizeFileName(raw: String): String {
    return raw.replace(Regex("[/\\\\:*?\"<>|\\u0000-\\u001F]"), "_").trim().trim('.')
  }

  private fun isSupportedBookName(name: String): Boolean {
    val lower = name.lowercase(Locale.US)
    return SUPPORTED_EXTENSIONS.any { ext ->
      lower.endsWith(".$ext") && lower.length > ext.length + 1
    }
  }

  companion object {
    private const val EXTRA_INTENT_HANDLED = "com.pskishere.plip.INTENT_HANDLED"
    private const val MAX_IMPORT_BYTES = 512L * 1024L * 1024L

    private val SUPPORTED_EXTENSIONS = listOf(
      "fb2.zip",
      "epub", "kepub", "pdf", "txt", "md", "markdown",
      "mobi", "azw", "azw3", "kf8", "prc",
      "fb2", "fbz", "djvu", "djv",
      "cbz", "zip", "cbr", "cb7", "cbt",
      "html", "htm", "xhtml",
      "docx", "rtf", "doc", "odt",
      "kfx", "azw4", "chm", "htmlz", "lit", "lrf",
      "pdb", "pml", "pmlz", "rb", "snb", "tcr", "txtz", "cbc",
    )

    private val MIME_TO_EXT = mapOf(
      "application/epub+zip" to "epub",
      "application/pdf" to "pdf",
      "text/plain" to "txt",
      "text/markdown" to "md",
      "text/x-markdown" to "md",
      "text/html" to "html",
      "application/xhtml+xml" to "xhtml",
      "application/x-mobipocket-ebook" to "mobi",
      "application/vnd.amazon.ebook" to "azw3",
      "application/vnd.amazon.mobi8-ebook" to "azw3",
      "application/x-fictionbook+xml" to "fb2",
      "application/x-zip-compressed-fb2" to "fbz",
      "image/vnd.djvu" to "djvu",
      "image/x-djvu" to "djvu",
      "application/vnd.comicbook+zip" to "cbz",
      "application/x-cbz" to "cbz",
      "application/vnd.comicbook-rar" to "cbr",
      "application/x-cbr" to "cbr",
      "application/x-cb7" to "cb7",
      "application/x-cbt" to "cbt",
      "application/zip" to "zip",
      "application/x-zip-compressed" to "zip",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
      "application/rtf" to "rtf",
      "text/rtf" to "rtf",
      "application/msword" to "doc",
      "application/vnd.oasis.opendocument.text" to "odt",
    )
  }
}

/**
 * Keeps the Android WebView and Rust runtime active in the background when
 * Plip is maintaining an online device-bus session, calling remote desktop
 * models, or playing audiobook audio.
 *
 * WryActivity.onPause() pauses the WebView by default, which halts HTML audio
 * and throttles WebSockets/fetches, while Android's Cached Apps Freezer stops
 * the process shortly after onStop(). Starting a silent foreground service on
 * background entry and resuming the WebView keeps desktop-model calls and
 * presence alive until the user returns to the app or ends the activity.
 */
object BackgroundKeepalive {
  private const val CHANNEL_ID = "plip.background.keepalive"
  private const val NOTIFICATION_ID = 7102

  private val main = Handler(Looper.getMainLooper())
  private val lock = Any()

  private var enabled = false
  private var mediaPlayback = false
  private var reason = ""
  private var hostResumed = true
  private var service: Service? = null

  fun update(context: Context, isEnabled: Boolean, isMediaPlayback: Boolean, label: String?) {
    val cleanLabel = label?.trim().orEmpty().take(80)
    val shouldStop: Boolean
    val shouldRefresh: Boolean
    synchronized(lock) {
      enabled = isEnabled
      mediaPlayback = isMediaPlayback
      reason = cleanLabel
      shouldStop = !enabled && !mediaPlayback
      shouldRefresh = !shouldStop && !hostResumed && service != null
    }
    val appCtx = context.applicationContext
    main.post {
      if (shouldStop) {
        stopServiceQuietly(appCtx)
      } else if (shouldRefresh) {
        val current = synchronized(lock) { service }
        if (current != null) {
          promoteForeground(current)
        }
      }
    }
  }

  fun onHostPause(context: Context, webView: WebView?) {
    val active: Boolean
    synchronized(lock) {
      hostResumed = false
      active = enabled || mediaPlayback
    }
    if (!active) return
    if (VideoBackground.isNativeActive()) return

    try {
      webView?.onResume()
      webView?.resumeTimers()
    } catch (_: Throwable) {
      // ignore WebView resume failure
    }
    try {
      val intent = Intent(context.applicationContext, BackgroundKeepaliveService::class.java)
      ContextCompat.startForegroundService(context.applicationContext, intent)
    } catch (_: Throwable) {
      // Android 12+ OEM battery rules may occasionally block FGS launch; keep WebView resumed anyway.
    }
  }

  fun onHostResume(context: Context) {
    synchronized(lock) {
      hostResumed = true
    }
    stopServiceQuietly(context.applicationContext)
  }

  fun onHostDestroy(context: Context) {
    synchronized(lock) {
      hostResumed = false
      enabled = false
      mediaPlayback = false
    }
    stopServiceQuietly(context.applicationContext)
  }

  fun onServiceStart(svc: Service) {
    synchronized(lock) {
      service = svc
    }
    val ok = promoteForeground(svc)
    val shouldStopNow = synchronized(lock) {
      !ok || hostResumed || (!enabled && !mediaPlayback) || VideoBackground.isNativeActive()
    }
    if (shouldStopNow) {
      try {
        svc.stopSelf()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  fun onServiceDestroyed(svc: Service) {
    synchronized(lock) {
      if (service === svc) service = null
    }
  }

  private fun stopServiceQuietly(context: Context) {
    try {
      context.stopService(Intent(context, BackgroundKeepaliveService::class.java))
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun promoteForeground(svc: Service): Boolean {
    val (isMedia, label) = synchronized(lock) { mediaPlayback to reason }
    val notification = buildNotification(svc, isMedia, label)
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val fgsType = if (isMedia) {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        } else {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        }
        svc.startForeground(NOTIFICATION_ID, notification, fgsType)
      } else {
        svc.startForeground(NOTIFICATION_ID, notification)
      }
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Plip Background",
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(context: Context, isMedia: Boolean, label: String): Notification {
    ensureChannel(context)
    val openIntent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
    val openPending = PendingIntent.getActivity(context, 1, openIntent, pendingFlags)
    val text = label.ifEmpty {
      if (isMedia) "Playing audiobook in background" else "Keeping desktop connection online"
    }
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }
    return builder
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle("Plip")
      .setContentText(text)
      .setContentIntent(openPending)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(if (isMedia) Notification.CATEGORY_TRANSPORT else Notification.CATEGORY_SERVICE)
      .build()
  }
}

class BackgroundKeepaliveService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    BackgroundKeepalive.onServiceStart(this)
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf(startId)
  }

  override fun onDestroy() {
    BackgroundKeepalive.onServiceDestroyed(this)
    super.onDestroy()
  }
}
