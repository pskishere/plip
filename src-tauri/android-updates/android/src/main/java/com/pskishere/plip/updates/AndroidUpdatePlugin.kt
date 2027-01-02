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
import app.tauri.plugin.Channel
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
import java.util.jar.JarFile
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

@InvokeArg
internal class CheckArgs {
    var channel: String? = null
}

@InvokeArg
internal class DownloadArgs {
    lateinit var url: String
    lateinit var sha256: String
    var build: Long = 0
    var mirrors: Array<String>? = null
    var route: String? = null
    var onProgress: Channel? = null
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
            "www.modelscope.cn",
            "modelscope.cn",
        )
        private val modelScopeCdnHost = Regex("cdn-lfs-[a-z0-9-]+\\.modelscope\\.cn")
        private val githubApkPath = Regex("/pskishere/plip/releases/download/[^/]+/[A-Za-z0-9][A-Za-z0-9._-]*\\.apk")
        private val modelScopeApkPath = Regex("/(?:models|datasets)/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/resolve/[A-Za-z0-9._/-]+/[A-Za-z0-9][A-Za-z0-9._-]*\\.apk")
        private const val MAX_REDIRECTS = 5
        private const val ARCHIVE_MIME = "application/vnd.android.package-archive"
        private const val MAX_RELEASE_BYTES = 1L * 1024 * 1024
        private const val MAX_APK_BYTES = 512L * 1024 * 1024
        private const val MAX_DOWNLOAD_TIME = 10L * 60 * 1000
        private const val PROBE_TIMEOUT_MS = 3_500
        private const val CACHE_TTL = 24L * 60 * 60 * 1000
        private const val MAX_ANDROID_BUILD = 2_100_000_000L
        private val versionPattern = Regex("(?:0|[1-9]\\d{0,8})(?:\\.(?:0|[1-9]\\d{0,8})){2}")
        private val digestPattern = Regex("[0-9a-fA-F]{64}")
        private val pathPattern = Regex("/downloads/[A-Za-z0-9][A-Za-z0-9._-]*\\.apk")
        private val worker = Executors.newSingleThreadExecutor()
        private val probePool = Executors.newFixedThreadPool(2)
    }

    private val packageManager = host.packageManager
    private val cacheDirectory = File(host.cacheDir, "plip-updates")

    private enum class ApkVerifyStatus {
        VALID,
        INVALID,
        SIGNATURE_MISMATCH,
    }

    private class SignatureMismatchException : IllegalStateException("updateSignatureMismatch")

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
        val rawChannel = try {
            invoke.getArgs().optString("channel", "").takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
        val channel = rawChannel ?: try {
            invoke.parseArgs(CheckArgs::class.java).channel
        } catch (_: Exception) {
            null
        }
        val artifactKey = if (channel == "eink") "android_eink" else "android"
        val manifest = fetchManifest(artifactKey)
        if (manifest.isNull(artifactKey)) {
            invoke.resolve()
            return@work
        }
        val artifact = manifest.getJSONObject(artifactKey)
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
        val mirrorsJson = app.tauri.plugin.JSArray()
        val rawMirrors = artifact.optJSONArray("mirrors")
        if (rawMirrors != null) {
            for (i in 0 until rawMirrors.length()) {
                val candidate = rawMirrors.optString(i, "")
                if (candidate.isNotEmpty()) {
                    try {
                        mirrorsJson.put(apkUrl(candidate).toExternalForm())
                    } catch (_: Exception) {
                        // Skip disallowed mirror entries without failing the update check.
                    }
                }
            }
        }
        invoke.resolve(JSObject()
            .put("version", version)
            .put("build", build)
            .put("url", url.toExternalForm())
            .put("mirrors", mirrorsJson)
            .put("sha256", digest.lowercase())
            .put("notes", manifest.optString("notes", "")))
    }

    private fun fetchManifest(artifactKey: String): JSONObject {
        val sources = listOf(RELEASE_URL, GITHUB_LATEST)
        var lastError: Exception? = null
        for (source in sources) {
            try {
                val body = ByteArrayOutputStream()
                readResponse(URL(source), MAX_RELEASE_BYTES, 15_000) { input, length, deadline ->
                    copyChecked(input, body, MAX_RELEASE_BYTES, length, deadline)
                }
                val parsed = JSONObject(body.toString(Charsets.UTF_8.name()))
                if (!parsed.isNull(artifactKey)) return parsed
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
        val rawUrls = LinkedHashSet<String>()
        rawUrls.add(apkUrl(args.url).toExternalForm())
        args.mirrors?.forEach { item ->
            try {
                rawUrls.add(apkUrl(item).toExternalForm())
            } catch (_: Exception) {
                // Ignore invalid mirror entry.
            }
        }
        val candidates = orderCandidateUrls(rawUrls.map { URL(it) }, args.route ?: "auto")
        val file = cacheFile(args.build, args.sha256)
        when (verifyApkStatus(file, args.sha256, args.build, installed)) {
            ApkVerifyStatus.VALID -> Unit
            ApkVerifyStatus.SIGNATURE_MISMATCH -> {
                file.delete()
                throw SignatureMismatchException()
            }
            ApkVerifyStatus.INVALID -> {
                require(cacheDirectory.isDirectory || cacheDirectory.mkdirs())
                val partial = File(cacheDirectory, "plip-${args.build}-${args.sha256.lowercase()}.part")
                var downloaded = false
                var lastError: Exception? = null
                for (candidate in candidates) {
                    try {
                        downloadResumable(candidate, partial, MAX_APK_BYTES, MAX_DOWNLOAD_TIME, args.onProgress)
                        when (verifyApkStatus(partial, args.sha256, args.build, installed)) {
                            ApkVerifyStatus.VALID -> {
                                if (file.exists()) file.delete()
                                require(partial.renameTo(file))
                                downloaded = true
                                break
                            }
                            ApkVerifyStatus.SIGNATURE_MISMATCH -> {
                                partial.delete()
                                throw SignatureMismatchException()
                            }
                            ApkVerifyStatus.INVALID -> {
                                partial.delete()
                            }
                        }
                    } catch (error: SignatureMismatchException) {
                        throw error
                    } catch (error: Exception) {
                        lastError = error
                    }
                }
                if (!downloaded) {
                    throw lastError ?: IllegalStateException("APK download failed")
                }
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
        when (verifyApkStatus(file, args.sha256, args.build, installed)) {
            ApkVerifyStatus.VALID -> Unit
            ApkVerifyStatus.SIGNATURE_MISMATCH -> throw SignatureMismatchException()
            ApkVerifyStatus.INVALID -> error("Invalid cached APK")
        }

        host.runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                    val permIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${host.packageName}"),
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    if (permIntent.resolveActivity(packageManager) != null) {
                        try {
                            host.startActivity(permIntent)
                            invoke.resolveObject("permission")
                            return@runOnUiThread
                        } catch (_: Exception) {
                            // Fall through to launch the installer directly on stripped e-ink ROMs (e.g. SmartOS).
                        }
                    }
                }
                val uri = FileProvider.getUriForFile(host, "${host.packageName}.plip-update-files", file)
                if (launchPackageInstaller(uri)) {
                    invoke.resolveObject("installer")
                } else {
                    invoke.reject("updateInstallFailed")
                }
            } catch (_: Exception) {
                invoke.reject("updateInstallFailed")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun launchPackageInstaller(uri: Uri): Boolean {
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, ARCHIVE_MIME)
            clipData = ClipData.newRawUri("Plip update", uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            if (viewIntent.resolveActivity(packageManager) != null) {
                host.startActivity(viewIntent)
                return true
            }
        } catch (_: Exception) {
            // Try ACTION_INSTALL_PACKAGE below.
        }
        val installIntent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
            data = uri
            clipData = ClipData.newRawUri("Plip update", uri)
            putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return try {
            host.startActivity(installIntent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun work(invoke: Invoke, failure: String, block: () -> Unit) {
        worker.execute {
            try {
                block()
            } catch (error: SignatureMismatchException) {
                invoke.reject(error.message ?: "updateSignatureMismatch")
            } catch (_: Exception) {
                invoke.reject(failure)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun canUpdate(): Boolean = try {
        val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            packageManager.getInstallSourceInfo(host.packageName).installingPackageName
        } else {
            packageManager.getInstallerPackageName(host.packageName)
        }
        installer != "com.android.vending"
    } catch (_: Exception) {
        true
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
    private fun extractSignatureDigests(info: PackageInfo?): Set<String> {
        if (info == null) return emptySet()
        val raw: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo
            val modern = signingInfo?.apkContentsSigners?.takeIf { it.isNotEmpty() }
                ?: signingInfo?.signingCertificateHistory?.takeIf { it.isNotEmpty() }
            modern ?: info.signatures
        } else {
            info.signatures
        }
        if (raw.isNullOrEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        return raw.map { sig ->
            digest.reset()
            digest.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }.toSet()
    }

    @Suppress("DEPRECATION")
    private fun installedSignatureDigests(installed: PackageInfo): Set<String> {
        val primary = extractSignatureDigests(installed)
        if (primary.isNotEmpty()) return primary
        return try {
            extractSignatureDigests(packageManager.getPackageInfo(host.packageName, PackageManager.GET_SIGNATURES))
        } catch (_: Exception) {
            emptySet()
        }
    }

    @Suppress("DEPRECATION")
    private fun archiveSignatureDigests(file: File, archive: PackageInfo): Set<String> {
        val primary = extractSignatureDigests(archive)
        if (primary.isNotEmpty()) return primary
        // Android 9-11 framework bug: getPackageArchiveInfo(..., GET_SIGNING_CERTIFICATES) often leaves signingInfo null.
        val legacy = try {
            extractSignatureDigests(packageManager.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES))
        } catch (_: Exception) {
            emptySet()
        }
        if (legacy.isNotEmpty()) return legacy
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            JarFile(file, true).use { jar ->
                val entry = jar.getJarEntry("AndroidManifest.xml") ?: return@use emptySet()
                jar.getInputStream(entry).use { input ->
                    val buffer = ByteArray(16 * 1024)
                    while (input.read(buffer) != -1) {
                        // Drain entry so JarFile populates verified certificates.
                    }
                }
                val certs = entry.certificates ?: return@use emptySet()
                certs.map { cert ->
                    digest.reset()
                    digest.digest(cert.encoded).joinToString("") { "%02x".format(it) }
                }.toSet()
            }
        } catch (_: Exception) {
            emptySet()
        }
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
    private fun verifyApkStatus(file: File, sha256: String, build: Long, installed: PackageInfo): ApkVerifyStatus {
        if (!file.isFile || file.length() !in 1..MAX_APK_BYTES) return ApkVerifyStatus.INVALID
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
        if (!actual.equals(sha256, ignoreCase = true)) return ApkVerifyStatus.INVALID
        val archive = packageManager.getPackageArchiveInfo(file.path, signerFlags())
            ?: packageManager.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES)
            ?: return ApkVerifyStatus.INVALID
        if (archive.packageName != host.packageName || buildCode(archive) != build) {
            return ApkVerifyStatus.INVALID
        }
        val installedSigs = installedSignatureDigests(installed)
        val archiveSigs = archiveSignatureDigests(file, archive)
        if (installedSigs.isEmpty() || archiveSigs.isEmpty()) {
            // SHA-256 already matched the pinned release manifest; Android PackageInstaller enforces signer equality.
            return ApkVerifyStatus.VALID
        }
        return if (archiveSigs == installedSigs) {
            ApkVerifyStatus.VALID
        } else {
            ApkVerifyStatus.SIGNATURE_MISMATCH
        }
    }

    private fun isAllowedRedirectHost(host: String?): Boolean {
        if (host == null) return false
        return host in ALLOWED_HOSTS || modelScopeCdnHost.matches(host)
    }

    private fun isDomesticHost(url: URL): Boolean {
        val host = url.host.lowercase()
        return host == "plip.ycheung.cn" || host == "www.modelscope.cn" || host == "modelscope.cn"
    }

    private fun probeUrlMs(url: URL): Long? {
        val start = SystemClock.elapsedRealtime()
        var current = url
        for (hop in 0..MAX_REDIRECTS) {
            val connection = current.openConnection() as HttpsURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.useCaches = false
                connection.setRequestProperty("Range", "bytes=0-0")
                connection.connectTimeout = PROBE_TIMEOUT_MS
                connection.readTimeout = PROBE_TIMEOUT_MS
                val status = connection.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    if (hop >= MAX_REDIRECTS) return null
                    val location = connection.getHeaderField("Location") ?: return null
                    val nextUri = current.toURI().resolve(location)
                    if (nextUri.scheme != "https" || !isAllowedRedirectHost(nextUri.host) || nextUri.port != -1 || nextUri.userInfo != null) {
                        return null
                    }
                    current = nextUri.toURL()
                    continue
                }
                return if (status == 200 || status == 206) {
                    maxOf(1L, SystemClock.elapsedRealtime() - start)
                } else {
                    null
                }
            } catch (_: Exception) {
                return null
            } finally {
                connection.disconnect()
            }
        }
        return null
    }

    private fun orderCandidateUrls(urls: List<URL>, route: String): List<URL> {
        if (urls.size <= 1) return urls
        val domestic = urls.filter { isDomesticHost(it) }
        val official = urls.filter { !isDomesticHost(it) }
        if (domestic.isEmpty() || official.isEmpty()) return urls
        val preferDomestic = when (route.lowercase()) {
            "cn" -> true
            "official" -> false
            else -> {
                val dFuture = probePool.submit<Long?> { probeUrlMs(domestic.first()) }
                val oFuture = probePool.submit<Long?> { probeUrlMs(official.first()) }
                val dMs = try { dFuture.get() } catch (_: Exception) { null }
                val oMs = try { oFuture.get() } catch (_: Exception) { null }
                when {
                    dMs != null && oMs != null -> dMs <= oMs
                    dMs != null -> true
                    oMs != null -> false
                    else -> true
                }
            }
        }
        return if (preferDomestic) domestic + official else official + domestic
    }

    private fun apkUrl(value: String): URL {
        require(value.length <= 2048)
        val uri = URI(value)
        require(uri.scheme == "https" && uri.host in ALLOWED_HOSTS && uri.port == -1 && uri.userInfo == null)
        require(uri.rawQuery == null && uri.rawFragment == null)
        val path = uri.rawPath.orEmpty()
        require(!path.contains(".."))
        require(uri.host == "plip.ycheung.cn" && pathPattern.matches(path)
            || uri.host == "github.com" && githubApkPath.matches(path)
            || (uri.host == "www.modelscope.cn" || uri.host == "modelscope.cn") && modelScopeApkPath.matches(path)
            || uri.host == "objects.githubusercontent.com"
            || uri.host == "release-assets.githubusercontent.com")
        return uri.toURL()
    }

    private fun emitProgress(channel: Channel?, received: Long, total: Long) {
        if (channel == null || total <= 0L) return
        val percent = ((received * 100L) / total).coerceIn(0L, 100L).toInt()
        channel.send(JSObject().put("percent", percent))
    }

    private fun downloadResumable(url: URL, target: File, limit: Long, duration: Long, channel: Channel?) {
        val deadline = SystemClock.elapsedRealtime() + duration
        var existing = if (target.isFile) target.length() else 0L
        if (existing < 0L || existing >= limit) {
            target.delete()
            existing = 0L
        }
        var current = url
        for (hop in 0..MAX_REDIRECTS) {
            val connection = current.openConnection() as HttpsURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.useCaches = false
                connection.setRequestProperty("Cache-Control", "no-cache")
                if (existing > 0L) {
                    connection.setRequestProperty("Range", "bytes=$existing-")
                }
                connection.connectTimeout = 10_000
                connection.readTimeout = 20_000
                val status = connection.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    require(hop < MAX_REDIRECTS)
                    val location = connection.getHeaderField("Location") ?: error("Missing redirect location")
                    val nextUri = current.toURI().resolve(location)
                    require(nextUri.scheme == "https" && isAllowedRedirectHost(nextUri.host) && nextUri.port == -1 && nextUri.userInfo == null)
                    current = nextUri.toURL()
                    continue
                }
                if (status == 416 && existing > 0L) {
                    target.delete()
                    existing = 0L
                    current = url
                    continue
                }
                val append = status == 206 && existing > 0L
                require(status == 200 || append)
                val bodyLength = connection.contentLengthLong
                val totalExpected = if (append && bodyLength > 0L) existing + bodyLength else bodyLength
                require(totalExpected <= limit)
                if (!append) existing = 0L
                var written = existing
                var lastPct = -1
                java.io.FileOutputStream(target, append).buffered().use { output ->
                    connection.inputStream.use { input ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            require(SystemClock.elapsedRealtime() <= deadline)
                            val count = input.read(buffer)
                            if (count == -1) break
                            written += count
                            require(written <= limit)
                            output.write(buffer, 0, count)
                            if (totalExpected > 0L) {
                                val pct = ((written * 100L) / totalExpected).coerceIn(0L, 100L).toInt()
                                if (pct != lastPct) {
                                    lastPct = pct
                                    emitProgress(channel, written, totalExpected)
                                }
                            }
                        }
                    }
                }
                require(written > 0L && (totalExpected < 0L || written == totalExpected))
                return
            } finally {
                connection.disconnect()
            }
        }
        error("Too many redirects")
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
                    require(nextUri.scheme == "https" && isAllowedRedirectHost(nextUri.host) && nextUri.port == -1 && nextUri.userInfo == null)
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
