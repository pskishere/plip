package com.pskishere.plip.updates

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

@InvokeArg
internal class DownloadArgs {
    lateinit var url: String
    lateinit var sha256: String
    var build: Long = 0
}

@InvokeArg
internal class InstallArgs {
    lateinit var sha256: String
    var build: Long = 0
}

class UpdateFileProvider : FileProvider()

@TauriPlugin
class AndroidUpdatePlugin(private val host: Activity) : Plugin(host) {
    companion object {
        private const val ORIGIN = "https://plip.ycheung.cn"
        private const val RELEASE_URL = "$ORIGIN/api/releases/latest"
        private const val GITHUB_LATEST = "https://github.com/pskishere/plip/releases/latest/download/plip.json"
        private val ALLOWED_HOSTS = setOf(
            "plip.ycheung.cn",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
        )
        private val githubApkPath = Regex("/pskishere/plip/releases/download/[^/]+/[A-Za-z0-9][A-Za-z0-9._-]*\\.apk")
        private const val MAX_REDIRECTS = 5
        private const val ARCHIVE_MIME = "application/vnd.android.package-archive"
        private const val MAX_RELEASE_BYTES = 1L * 1024 * 1024
        private const val MAX_APK_BYTES = 512L * 1024 * 1024
        private const val MAX_DOWNLOAD_TIME = 5L * 60 * 1000
        private const val CACHE_TTL = 24L * 60 * 60 * 1000
        private const val MAX_ANDROID_BUILD = 2_100_000_000L
        private val versionPattern = Regex("(?:0|[1-9]\\d{0,8})(?:\\.(?:0|[1-9]\\d{0,8})){2}")
        private val digestPattern = Regex("[0-9a-fA-F]{64}")
        private val pathPattern = Regex("/downloads/[A-Za-z0-9][A-Za-z0-9._-]*\\.apk")
        private val worker = Executors.newSingleThreadExecutor()
    }

    private val packageManager = host.packageManager
    private val cacheDirectory = File(host.cacheDir, "plip-updates")

    @Command
    fun info(invoke: Invoke) = work(invoke, "updateCheckFailed") {
        val installed = installedPackage()
        invoke.resolve(JSObject()
            .put("version", installed.versionName.orEmpty())
            .put("build", buildCode(installed))
            .put("canUpdate", canUpdate()))
    }

    @Command
    fun check(invoke: Invoke) = work(invoke, "updateCheckFailed") {
        if (!canUpdate()) {
            invoke.resolve()
            return@work
        }
        val manifest = fetchManifest()
        if (manifest.isNull("android")) {
            invoke.resolve()
            return@work
        }
        val artifact = manifest.getJSONObject("android")
        val build = artifact.get("build").toString().toLongOrNull() ?: error("Invalid build")
        require(build in 1..MAX_ANDROID_BUILD)
        if (build <= buildCode(installedPackage())) {
            invoke.resolve()
            return@work
        }
        val version = manifest.getString("version").substringBefore('+')
        require(versionPattern.matches(version))
        val digest = artifact.getString("sha256")
        require(digestPattern.matches(digest))
        val url = apkUrl(artifact.getString("url"))
        invoke.resolve(JSObject()
            .put("version", version)
            .put("build", build)
            .put("url", url.toExternalForm())
            .put("sha256", digest.lowercase())
            .put("notes", manifest.optString("notes", "")))
    }

    private fun fetchManifest(): JSONObject {
        val sources = listOf(RELEASE_URL, GITHUB_LATEST)
        var lastError: Exception? = null
        for (source in sources) {
            try {
                val body = ByteArrayOutputStream()
                readResponse(URL(source), MAX_RELEASE_BYTES, 15_000) { input, length, deadline ->
                    copyChecked(input, body, MAX_RELEASE_BYTES, length, deadline)
                }
                val parsed = JSONObject(body.toString(Charsets.UTF_8.name()))
                if (!parsed.isNull("android")) return parsed
            } catch (error: Exception) {
                lastError = error
            }
        }
        if (lastError != null) throw lastError
        return JSONObject()
    }

    @Command
    fun download(invoke: Invoke) = work(invoke, "updateDownloadFailed") {
        val args = invoke.parseArgs(DownloadArgs::class.java)
        val installed = installedPackage()
        require(canUpdate() && args.build > buildCode(installed))
        val url = apkUrl(args.url)
        val file = cacheFile(args.build, args.sha256)
        if (!verifyApk(file, args.sha256, args.build, installed)) {
            require(cacheDirectory.isDirectory || cacheDirectory.mkdirs())
            val temporary = File.createTempFile("update-", ".apk", cacheDirectory)
            try {
                readResponse(url, MAX_APK_BYTES, MAX_DOWNLOAD_TIME) { input, length, deadline ->
                    temporary.outputStream().buffered().use { output ->
                        copyChecked(input, output, MAX_APK_BYTES, length, deadline)
                    }
                }
                require(verifyApk(temporary, args.sha256, args.build, installed))
                require(temporary.renameTo(file))
            } finally {
                temporary.delete()
            }
        }
        val cutoff = System.currentTimeMillis() - CACHE_TTL
        cacheDirectory.listFiles()?.filter { it != file && it.lastModified() < cutoff }?.forEach { it.delete() }
        invoke.resolve()
    }

    @Command
    fun install(invoke: Invoke) = work(invoke, "updateInstallFailed") {
        val args = invoke.parseArgs(InstallArgs::class.java)
        val installed = installedPackage()
        require(canUpdate() && args.build > buildCode(installed))
        val file = cacheFile(args.build, args.sha256)
        require(verifyApk(file, args.sha256, args.build, installed))

        host.runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                    host.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${host.packageName}")))
                    invoke.resolveObject("permission")
                } else {
                    val uri = FileProvider.getUriForFile(host, "${host.packageName}.plip-update-files", file)
                    host.startActivity(Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(uri, ARCHIVE_MIME)
                        clipData = ClipData.newRawUri("Plip update", uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    })
                    invoke.resolveObject("installer")
                }
            } catch (_: Exception) {
                invoke.reject("updateInstallFailed")
            }
        }
    }

    private fun work(invoke: Invoke, failure: String, block: () -> Unit) {
        worker.execute {
            try {
                block()
            } catch (_: Exception) {
                invoke.reject(failure)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun canUpdate(): Boolean {
        val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            packageManager.getInstallSourceInfo(host.packageName).installingPackageName
        } else {
            packageManager.getInstallerPackageName(host.packageName)
        }
        return installer != "com.android.vending"
    }

    @Suppress("DEPRECATION")
    private fun installedPackage(): PackageInfo = packageManager.getPackageInfo(host.packageName, signerFlags())

    @Suppress("DEPRECATION")
    private fun signerFlags(): Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        PackageManager.GET_SIGNING_CERTIFICATES
    } else {
        PackageManager.GET_SIGNATURES
    }

    @Suppress("DEPRECATION")
    private fun signatures(info: PackageInfo): Set<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        info.signingInfo?.apkContentsSigners.orEmpty().toSet()
    } else {
        info.signatures.orEmpty().toSet()
    }

    @Suppress("DEPRECATION")
    private fun buildCode(info: PackageInfo): Long = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        info.longVersionCode
    } else {
        info.versionCode.toLong()
    }

    private fun cacheFile(build: Long, sha256: String): File {
        require(build in 1..MAX_ANDROID_BUILD && digestPattern.matches(sha256))
        return File(cacheDirectory, "plip-$build-${sha256.lowercase()}.apk")
    }

    @Suppress("DEPRECATION")
    private fun verifyApk(file: File, sha256: String, build: Long, installed: PackageInfo): Boolean {
        if (!file.isFile || file.length() !in 1..MAX_APK_BYTES) return false
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count == -1) break
                digest.update(buffer, 0, count)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (!actual.equals(sha256, ignoreCase = true)) return false
        val archive = packageManager.getPackageArchiveInfo(file.path, signerFlags()) ?: return false
        val installedSignatures = signatures(installed)
        return archive.packageName == host.packageName && buildCode(archive) == build &&
            installedSignatures.isNotEmpty() && signatures(archive) == installedSignatures
    }

    private fun apkUrl(value: String): URL {
        require(value.length <= 2048)
        val uri = URI(value)
        require(uri.scheme == "https" && uri.host in ALLOWED_HOSTS && uri.port == -1 && uri.userInfo == null)
        require(uri.rawQuery == null && uri.rawFragment == null)
        require(uri.host == "plip.ycheung.cn" && pathPattern.matches(uri.rawPath.orEmpty())
            || uri.host == "github.com" && githubApkPath.matches(uri.rawPath.orEmpty())
            || uri.host == "objects.githubusercontent.com"
            || uri.host == "release-assets.githubusercontent.com")
        return uri.toURL()
    }

    private fun readResponse(url: URL, limit: Long, duration: Long, read: (InputStream, Long, Long) -> Unit) {
        val deadline = SystemClock.elapsedRealtime() + duration
        var current = url
        for (hop in 0..MAX_REDIRECTS) {
            val connection = current.openConnection() as HttpsURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.useCaches = false
                connection.setRequestProperty("Cache-Control", "no-cache")
                connection.connectTimeout = 10_000
                connection.readTimeout = minOf(duration.toInt(), 20_000)
                val status = connection.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    require(hop < MAX_REDIRECTS)
                    val location = connection.getHeaderField("Location") ?: error("Missing redirect location")
                    val nextUri = current.toURI().resolve(location)
                    require(nextUri.scheme == "https" && nextUri.host in ALLOWED_HOSTS && nextUri.port == -1 && nextUri.userInfo == null)
                    current = nextUri.toURL()
                    continue
                }
                require(status == 200)
                val length = connection.contentLengthLong
                require(length <= limit)
                connection.inputStream.use { read(it, length, deadline) }
                return
            } finally {
                connection.disconnect()
            }
        }
        error("Too many redirects")
    }

    private fun copyChecked(input: InputStream, output: OutputStream, limit: Long, length: Long, deadline: Long) {
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            require(SystemClock.elapsedRealtime() <= deadline)
            val count = input.read(buffer)
            if (count == -1) break
            total += count
            require(total <= limit)
            output.write(buffer, 0, count)
        }
        require(total > 0 && (length < 0 || total == length))
    }
}
