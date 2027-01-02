package com.pskishere.plip

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileInputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject

/**
 * Keeps a local video's audio going after the activity leaves the foreground.
 *
 * The WebView player is paused with the activity. This service plays the same
 * file from the last reported position and publishes a media session, which is
 * what shows on the lock screen. Returning to the app hands the playhead back
 * to the page.
 */
object VideoBackground {
    private const val CHANNEL = "plip.video.playback"
    private const val NOTIFICATION = 7101

    private val main = Handler(Looper.getMainLooper())
    private val gate = Any()

    private var armed: Arm? = null
    private var player: MediaPlayer? = null
    private var source: FileInputStream? = null
    private var standbyPlayer: MediaPlayer? = null
    private var standbySource: FileInputStream? = null
    private var standbyPath: String? = null
    @Volatile private var standbyReady = false
    @Volatile private var standbySeekedMs = -1
    private var session: MediaSession? = null
    private var host: Service? = null
    private var focusRequest: AudioFocusRequest? = null
    private var focusListener: AudioManager.OnAudioFocusChangeListener? = null
    private var noisyReceiver: BroadcastReceiver? = null
    private var noisyContext: Context? = null
    private var extractedArtworkPath: String? = null
    private var extractedArtwork: Bitmap? = null
    private var handoff: String? = null
    private var nativeActive = false
    private var ready = false
    private var resumed = true
    /// The reader has closed. Playback continues in the foreground, and
    /// resuming the activity must not hand it back to a page that is gone.
    private var detached = false
    private var appContext: Context? = null

    fun remember(context: Context) {
        appContext = context.applicationContext
    }

    fun isNativeActive(): Boolean = synchronized(gate) { nativeActive }

    fun arm(json: String): Boolean {
        val next = parseArm(json) ?: return false
        synchronized(gate) {
            armed = next
            detached = false
        }
        appContext?.let { ctx ->
            main.post { prepareStandbyOnMain(ctx, next.path) }
            if (next.cover.isNullOrEmpty()) extractFallbackArtwork(ctx, next.path, next.position)
        }
        if (next.playing) continueIfBackground()
        return true
    }

    fun sync(json: String) {
        val update = try {
            JSONObject(json)
        } catch (_: Throwable) {
            return
        }
        val sessionId = update.optLong("session", -1)
        val (isPlaying, targetMs) = synchronized(gate) {
            val current = armed ?: return
            if (sessionId != current.session) return
            current.position = update.optDouble("position", current.position).coerceAtLeast(0.0)
            current.positionUpdatedAtMs = SystemClock.elapsedRealtime()
            current.rate = update.optDouble("rate", current.rate.toDouble()).toFloat()
            current.duration = update.optDouble("duration", current.duration).coerceAtLeast(0.0)
            current.playing = update.optBoolean("playing", current.playing)
            if (update.has("subtitle")) current.subtitle = update.optString("subtitle")
            val nextTitle = update.optString("title")
            if (nextTitle.isNotEmpty()) current.title = nextTitle
            if (update.has("author")) current.author = update.optString("author")
            current.playing to (current.position * 1000.0).toInt().coerceAtLeast(0)
        }
        if (nativeActive) {
            main.post { applyToLivePlayer() }
        } else if (isPlaying) {
            continueIfNeeded()
            if (standbyReady && (standbySeekedMs < 0 || kotlin.math.abs(targetMs - standbySeekedMs) >= 4000)) {
                main.post { warmSeekStandbyOnMain(force = false) }
            }
        }
    }

    /** The reader closed. Start now if it was playing; a paused session stays
     *  in the bar until play, without a notification. */
    fun detach(json: String) {
        val update = try {
            JSONObject(json)
        } catch (_: Throwable) {
            return
        }
        val sessionId = update.optLong("session", -1)
        val playNow = synchronized(gate) {
            val current = armed ?: return
            if (sessionId != current.session) return
            current.position = update.optDouble("position", current.position).coerceAtLeast(0.0)
            current.positionUpdatedAtMs = SystemClock.elapsedRealtime()
            current.rate = update.optDouble("rate", current.rate.toDouble()).toFloat().coerceIn(0.5f, 2.5f)
            current.duration = update.optDouble("duration", current.duration).coerceAtLeast(0.0)
            current.playing = update.optBoolean("playing", current.playing)
            if (update.has("subtitle")) current.subtitle = update.optString("subtitle")
            val nextTitle = update.optString("title")
            if (nextTitle.isNotEmpty()) current.title = nextTitle
            if (update.has("author")) current.author = update.optString("author")
            detached = true
            current.playing
        }
        if (!playNow) return
        val context = appContext ?: return
        main.post { maybeStart(context) }
    }

    private fun continueIfBackground() {
        continueIfNeeded()
    }

    private fun continueIfNeeded() {
        val context = appContext ?: return
        main.post {
            if (!resumed || detached) maybeStart(context)
        }
    }

    fun disarm(sessionId: Int) {
        val stop = synchronized(gate) {
            val current = armed
            if (current != null && current.session == sessionId.toLong()) {
                current.playing = false
                detached = false
                true
            } else {
                false
            }
        }
        if (stop) {
            main.post {
                if (nativeActive || player != null) releasePlayback(keepHandoff = false)
                else releaseStandby()
            }
        }
    }

    fun onHostPause(context: Context) {
        appContext = context.applicationContext
        resumed = false
        maybeStart(context)
    }

    private fun maybeStart(context: Context) {
        val arm = synchronized(gate) {
            val current = armed
            if (current != null && current.playing && !nativeActive) current else null
        } ?: return
        if (!allowed(context, arm.path)) return
        // Promote and start the pre-warmed player immediately without waiting for
        // ForegroundService startup IPC, then bind the service for notification + MediaSession.
        begin(context, arm)
        if (!nativeActive) return
        val intent = Intent(context, VideoBackgroundService::class.java)
        ContextCompat.startForegroundService(context, intent)
    }

    fun beforeHostResume() {
        resumed = true
        if (detached) return
        if (!nativeActive && player == null) return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            stashAndStop()
        } else {
            main.post { stashAndStop() }
        }
    }

    fun takeover(): String {
        if (Looper.myLooper() == Looper.getMainLooper()) return takeoverOnMain()
        val box = AtomicReference("""{"active":false}""")
        val latch = CountDownLatch(1)
        main.post {
            box.set(takeoverOnMain())
            latch.countDown()
        }
        latch.await(1500, TimeUnit.MILLISECONDS)
        return box.get()
    }

    fun onServiceStart(service: Service) {
        host = service
        val arm = synchronized(gate) { armed }
        val notification = notification(service, arm)
        startInForeground(service, notification)
        if (resumed && !detached) {
            releasePlayback(keepHandoff = true)
            return
        }
        if (arm == null || !arm.playing || !allowed(service, arm.path)) {
            releasePlayback(keepHandoff = false)
            return
        }
        if (nativeActive && player != null) {
            publish(service, arm)
            return
        }
        begin(service, arm)
    }

    fun onServiceDestroyed() {
        // Resume already stashed the playhead and cleared the service. A second
        // release from onDestroy must not throw that handoff away.
        if (host == null && player == null) return
        releasePlayback(keepHandoff = true)
    }

    private fun stashAndStop() {
        handoff = snapshot(active = true)
        releasePlayback(keepHandoff = true)
    }

    private fun takeoverOnMain(): String {
        val wasDetached = detached
        detached = false
        if (!wasDetached) {
            handoff?.let {
                handoff = null
                return it
            }
        } else {
            handoff = null
        }
        if (!nativeActive && player == null && !wasDetached) return """{"active":false}"""
        val snap = snapshot(active = true)
        if (nativeActive || player != null) releasePlayback(keepHandoff = false)
        return snap
    }

    fun status(): String {
        val report = synchronized(gate) { armed != null && (nativeActive || detached) }
        if (!report) return """{"active":false}"""
        if (Looper.myLooper() == Looper.getMainLooper()) return snapshot(active = true)
        val box = AtomicReference("""{"active":false}""")
        val latch = CountDownLatch(1)
        main.post {
            box.set(snapshot(active = true))
            latch.countDown()
        }
        latch.await(500, TimeUnit.MILLISECONDS)
        return box.get()
    }

    private fun prepareStandbyOnMain(context: Context, path: String) {
        if (nativeActive || !allowed(context, path)) return
        if (standbyPath == path && standbyPlayer != null) return
        releaseStandby()
        val file = File(path)
        if (!file.isFile) return
        val stream = try {
            FileInputStream(file)
        } catch (_: Throwable) {
            return
        }
        val created = MediaPlayer()
        standbyPlayer = created
        standbySource = stream
        standbyPath = path
        standbyReady = false
        try {
            created.setAudioAttributes(audioAttributes())
            created.setDataSource(stream.fd)
            created.setOnPreparedListener {
                if (standbyPlayer === created) {
                    standbyReady = true
                    warmSeekStandbyOnMain(force = true)
                }
            }
            created.setOnErrorListener { _, _, _ ->
                if (standbyPlayer === created) releaseStandby()
                true
            }
            created.prepareAsync()
        } catch (_: Throwable) {
            releaseStandby()
        }
    }

    private fun warmSeekStandbyOnMain(force: Boolean = false) {
        if (nativeActive || !standbyReady) return
        val standby = standbyPlayer ?: return
        val targetMs = synchronized(gate) {
            val current = armed ?: return
            if (standbyPath != current.path) return
            val sec = if (current.duration > 0.0) {
                current.position.coerceIn(0.0, current.duration)
            } else {
                current.position.coerceAtLeast(0.0)
            }
            (sec * 1000.0).toInt().coerceAtLeast(0)
        }
        if (!force && standbySeekedMs >= 0 && kotlin.math.abs(targetMs - standbySeekedMs) < 4000) return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                standby.seekTo(targetMs.toLong(), MediaPlayer.SEEK_CLOSEST_SYNC)
            } else {
                standby.seekTo(targetMs)
            }
            standbySeekedMs = targetMs
        } catch (_: Throwable) {
            // ignore standby pre-seek failures
        }
    }

    private fun releaseStandby() {
        standbyReady = false
        standbySeekedMs = -1
        standbyPath = null
        try {
            standbyPlayer?.reset()
        } catch (_: Throwable) {
            // ignore
        }
        try {
            standbyPlayer?.release()
        } catch (_: Throwable) {
            // ignore
        }
        standbyPlayer = null
        try {
            standbySource?.close()
        } catch (_: Throwable) {
            // ignore
        }
        standbySource = null
    }

    private fun startPrepared(created: MediaPlayer, arm: Arm, preSeekedMs: Int = -1) {
        val (ms, playing, rate) = synchronized(gate) {
            val elapsedSec = if (arm.playing && arm.positionUpdatedAtMs > 0L) {
                ((SystemClock.elapsedRealtime() - arm.positionUpdatedAtMs).coerceAtLeast(0L) / 1000.0).coerceAtMost(1.5)
            } else {
                0.0
            }
            val projected = arm.position + elapsedSec * arm.rate.toDouble()
            val clamped = if (arm.duration > 0.0) projected.coerceAtMost(arm.duration) else projected
            arm.position = clamped
            arm.positionUpdatedAtMs = SystemClock.elapsedRealtime()
            Triple((clamped * 1000.0).toInt().coerceAtLeast(0), arm.playing, arm.rate)
        }
        val alreadyAligned = preSeekedMs >= 0 && kotlin.math.abs(ms - preSeekedMs) <= 350
        if (ms > 0 && !alreadyAligned) created.seekTo(ms)
        if (playing) {
            created.start()
            applyRate(created, rate)
        }
    }

    private fun publishOnHost(arm: Arm) {
        val service = host ?: return
        publish(service, arm)
    }

    private fun begin(context: Context, arm: Arm) {
        releasePlayerOnly()
        val warmed = standbyPlayer?.takeIf { standbyPath == arm.path }
        val warmedStream = if (warmed != null) standbySource else null
        val warmedReady = if (warmed != null) standbyReady else false
        val warmedSeekedMs = if (warmed != null && warmedReady) standbySeekedMs else -1
        if (warmed != null) {
            standbyPlayer = null
            standbySource = null
            standbyPath = null
            standbyReady = false
            standbySeekedMs = -1
        } else {
            releaseStandby()
        }

        val stream: FileInputStream
        val created: MediaPlayer
        if (warmed != null && warmedStream != null) {
            stream = warmedStream
            created = warmed
        } else {
            val file = File(arm.path)
            if (!file.isFile) {
                releasePlayback(keepHandoff = false)
                return
            }
            stream = try {
                FileInputStream(file)
            } catch (_: Throwable) {
                releasePlayback(keepHandoff = false)
                return
            }
            created = MediaPlayer()
        }
        source = stream
        player = created
        ready = warmedReady
        nativeActive = true
        try {
            val attributes = audioAttributes()
            if (warmed == null) {
                created.setAudioAttributes(attributes)
                created.setDataSource(stream.fd)
            }
            requestFocus(context, attributes)
            registerNoisyReceiver(context)
            created.setOnCompletionListener {
                synchronized(gate) { arm.playing = false }
                publishOnHost(arm)
            }
            created.setOnErrorListener { _, _, _ ->
                synchronized(gate) { arm.playing = false }
                releasePlayback(keepHandoff = false)
                true
            }
            if (warmedReady) {
                startPrepared(created, arm, warmedSeekedMs)
                publishOnHost(arm)
            } else {
                created.setOnPreparedListener {
                    if (player !== created) return@setOnPreparedListener
                    ready = true
                    startPrepared(created, arm)
                    publishOnHost(arm)
                }
                if (warmed == null) created.prepareAsync()
                publishOnHost(arm)
            }
        } catch (_: Throwable) {
            releasePlayback(keepHandoff = false)
        }
    }

    private fun applyToLivePlayer() {
        val arm = synchronized(gate) { armed } ?: return
        val created = player ?: return
        if (!ready) return
        val target = (arm.position * 1000.0).toInt().coerceAtLeast(0)
        if (kotlin.math.abs(positionMs(created) - target) > 400) created.seekTo(target)
        val playing = playingNow(created)
        if (arm.playing && !playing) {
            created.start()
            applyRate(created, arm.rate)
        } else if (!arm.playing && playing) {
            created.pause()
        } else if (playing) {
            applyRate(created, arm.rate)
        }
        host?.let { publish(it, arm) }
    }

    private fun applyRate(created: MediaPlayer, rate: Float) {
        val speed = rate.coerceIn(0.5f, 2.5f)
        try {
            val current = created.playbackParams.speed
            if (kotlin.math.abs(current - speed) < 0.01f) return
            created.playbackParams = created.playbackParams.setSpeed(speed)
        } catch (_: Throwable) {
            // Some devices reject a speed change until playback has really started.
        }
    }

    private fun publish(context: Context, arm: Arm) {
        val created = session ?: MediaSession(context, "plip.video").also { opened ->
            opened.setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    synchronized(gate) { armed?.playing = true }
                    player?.let {
                        if (!it.isPlaying) it.start()
                        applyRate(it, synchronized(gate) { armed?.rate ?: 1f })
                    }
                    host?.let { service ->
                        val current = synchronized(gate) { armed }
                        if (current != null) publish(service, current)
                    }
                }

                override fun onPause() {
                    synchronized(gate) { armed?.playing = false }
                    if (player?.isPlaying == true) player?.pause()
                    host?.let { service ->
                        val current = synchronized(gate) { armed }
                        if (current != null) publish(service, current)
                    }
                }

                override fun onSeekTo(pos: Long) {
                    player?.seekTo(pos.toInt().coerceAtLeast(0))
                    synchronized(gate) { armed?.position = pos / 1000.0 }
                    host?.let { service ->
                        val current = synchronized(gate) { armed }
                        if (current != null) publish(service, current)
                    }
                }

                override fun onSkipToNext() = skip(15_000)
                override fun onSkipToPrevious() = skip(-15_000)
            }, main)
            session = opened
        }
        val playing = synchronized(gate) { armed?.playing == true } && player?.let { playingNow(it) } == true
        val position = player?.takeIf { ready }?.let { positionMs(it).toLong() } ?: (arm.position * 1000.0).toLong()
        val speed = if (playing) synchronized(gate) { armed?.rate ?: 1f } else 0f
        val state = PlaybackState.Builder()
            .setActions(
                PlaybackState.ACTION_PLAY or
                    PlaybackState.ACTION_PAUSE or
                    PlaybackState.ACTION_PLAY_PAUSE or
                    PlaybackState.ACTION_SEEK_TO or
                    PlaybackState.ACTION_SKIP_TO_NEXT or
                    PlaybackState.ACTION_SKIP_TO_PREVIOUS
            )
            .setState(if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, position, speed)
            .build()
        created.setPlaybackState(state)
        created.setMetadata(metadata(arm))
        created.isActive = true
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION, notification(context, arm, created.sessionToken))
    }

    private fun skip(deltaMs: Int) {
        val created = player ?: return
        if (!ready) return
        val duration = created.duration.takeIf { it > 0 } ?: Int.MAX_VALUE
        val target = (created.currentPosition + deltaMs).coerceIn(0, duration)
        created.seekTo(target)
        synchronized(gate) { armed?.position = target / 1000.0 }
        host?.let { service ->
            val current = synchronized(gate) { armed }
            if (current != null) publish(service, current)
        }
    }

    private fun metadata(arm: Arm): android.media.MediaMetadata {
        val builder = android.media.MediaMetadata.Builder()
            .putString(android.media.MediaMetadata.METADATA_KEY_TITLE, arm.title)
            .putString(android.media.MediaMetadata.METADATA_KEY_ARTIST, arm.subtitle.ifEmpty { arm.author })
            .putString(android.media.MediaMetadata.METADATA_KEY_ALBUM, arm.author)
            .putLong(android.media.MediaMetadata.METADATA_KEY_DURATION, (arm.duration * 1000.0).toLong())
        val coverBitmap = artwork(arm.cover)
            ?: synchronized(gate) { extractedArtwork?.takeIf { extractedArtworkPath == arm.path } }
        coverBitmap?.let { builder.putBitmap(android.media.MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
        return builder.build()
    }

    private fun snapshot(active: Boolean): String {
        val arm = synchronized(gate) { armed }
        val time = player?.takeIf { ready }?.let { positionMs(it) / 1000.0 } ?: arm?.position ?: 0.0
        val playing = synchronized(gate) { armed?.playing == true }
        val rate = synchronized(gate) { armed?.rate ?: 1f }
        val duration = player?.takeIf { ready }?.let { created ->
            try {
                created.duration.takeIf { it > 0 }?.div(1000.0)
            } catch (_: Throwable) {
                null
            }
        } ?: arm?.duration ?: 0.0
        return JSONObject()
            .put("active", active)
            .put("playing", playing)
            .put("time", time)
            .put("rate", rate.toDouble())
            .put("duration", duration)
            .toString()
    }

    private fun releasePlayback(keepHandoff: Boolean) {
        nativeActive = false
        ready = false
        releasePlayerOnly()
        session?.isActive = false
        session?.release()
        session = null
        val service = host
        val focusContext = service ?: appContext
        if (focusContext != null) abandonFocus(focusContext)
        unregisterNoisyReceiver()
        host = null
        if (!keepHandoff) {
            handoff = null
            if (!detached) releaseStandby()
        } else {
            val ctx = appContext
            val path = synchronized(gate) { armed?.path }
            if (ctx != null && !path.isNullOrEmpty()) prepareStandbyOnMain(ctx, path)
        }
        service?.stopForeground(Service.STOP_FOREGROUND_REMOVE)
        service?.stopSelf()
    }

    private fun releasePlayerOnly() {
        player?.reset()
        player?.release()
        player = null
        try {
            source?.close()
        } catch (_: Throwable) {
            // The descriptor is already closed with the player.
        }
        source = null
    }

    private fun notification(
        context: Context,
        arm: Arm?,
        mediaToken: MediaSession.Token? = session?.sessionToken,
    ): Notification {
        ensureChannel(context)
        val open = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }
        builder
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(arm?.title?.takeIf { it.isNotEmpty() } ?: arm?.subtitle?.takeIf { it.isNotEmpty() } ?: "")
            .setContentText(arm?.let { it.subtitle.ifEmpty { it.author } })
            .setOngoing(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setContentIntent(open)
        if (mediaToken != null) {
            builder.setStyle(Notification.MediaStyle().setMediaSession(mediaToken))
        }
        return builder.build()
    }

    private fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL) != null) return
        val channel = NotificationChannel(CHANNEL, "Plip", NotificationManager.IMPORTANCE_LOW)
        channel.setSound(null, null)
        manager.createNotificationChannel(channel)
    }

    private fun startInForeground(service: Service, notification: android.app.Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            service.startForeground(NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            service.startForeground(NOTIFICATION, notification)
        }
    }

    private fun audioAttributes(): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
            .build()

    private fun requestFocus(context: Context, attributes: AudioAttributes) {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val listener = AudioManager.OnAudioFocusChangeListener { change ->
            main.post {
                when (change) {
                    AudioManager.AUDIOFOCUS_LOSS -> {
                        synchronized(gate) { armed?.playing = false }
                        val created = player
                        if (created != null && playingNow(created)) created.pause()
                    }
                    AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                        val created = player
                        if (created != null && playingNow(created)) created.pause()
                    }
                    AudioManager.AUDIOFOCUS_GAIN -> {
                        val resume = synchronized(gate) { armed?.playing == true }
                        val created = player
                        if (resume && created != null && ready && !playingNow(created)) created.start()
                    }
                }
            }
        }
        focusListener = listener
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener(listener)
                .build()
            focusRequest = request
            manager.requestAudioFocus(request)
        } else {
            @Suppress("DEPRECATION")
            manager.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
        }
    }

    private fun playingNow(created: MediaPlayer): Boolean =
        try {
            created.isPlaying
        } catch (_: Throwable) {
            false
        }

    private fun positionMs(created: MediaPlayer): Int =
        try {
            created.currentPosition
        } catch (_: Throwable) {
            0
        }

    private fun abandonFocus(context: Context) {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { manager.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            focusListener?.let { manager.abandonAudioFocus(it) }
        }
        focusRequest = null
        focusListener = null
    }

    private fun registerNoisyReceiver(context: Context) {
        if (noisyReceiver != null) return
        val app = context.applicationContext
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                if (intent?.action != AudioManager.ACTION_AUDIO_BECOMING_NOISY) return
                main.post {
                    synchronized(gate) { armed?.playing = false }
                    val created = player
                    if (created != null && playingNow(created)) created.pause()
                    val current = synchronized(gate) { armed }
                    if (current != null) publishOnHost(current)
                }
            }
        }
        try {
            ContextCompat.registerReceiver(
                app,
                receiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            noisyReceiver = receiver
            noisyContext = app
        } catch (_: Throwable) {
            // ignore registration failures on restricted contexts
        }
    }

    private fun unregisterNoisyReceiver() {
        val receiver = noisyReceiver ?: return
        val ctx = noisyContext
        noisyReceiver = null
        noisyContext = null
        try {
            ctx?.unregisterReceiver(receiver)
        } catch (_: Throwable) {
            // already unregistered
        }
    }

    private fun extractFallbackArtwork(context: Context, path: String, seconds: Double) {
        val already = synchronized(gate) { extractedArtworkPath == path }
        if (already || !allowed(context, path)) return
        synchronized(gate) {
            extractedArtworkPath = path
            extractedArtwork = null
        }
        Thread {
            val retriever = MediaMetadataRetriever()
            try {
                retriever.setDataSource(path)
                val targetUs = ((if (seconds > 0.3) seconds else 1.0) * 1_000_000.0).toLong()
                val raw = retriever.getFrameAtTime(targetUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: return@Thread
                val longest = maxOf(raw.width, raw.height)
                val scaled = if (longest > 512) {
                    val scale = 512f / longest.toFloat()
                    val w = (raw.width * scale).toInt().coerceAtLeast(1)
                    val h = (raw.height * scale).toInt().coerceAtLeast(1)
                    Bitmap.createScaledBitmap(raw, w, h, true).also {
                        if (it !== raw) raw.recycle()
                    }
                } else {
                    raw
                }
                val stillMatches = synchronized(gate) {
                    if (extractedArtworkPath == path) {
                        extractedArtwork = scaled
                        true
                    } else {
                        false
                    }
                }
                if (!stillMatches) {
                    scaled.recycle()
                    return@Thread
                }
                main.post {
                    val current = synchronized(gate) { armed }
                    if (nativeActive && current != null && current.path == path) {
                        publishOnHost(current)
                    }
                }
            } catch (_: Throwable) {
                // Leave default icon when frame extraction is unsupported.
            } finally {
                try {
                    retriever.release()
                } catch (_: Throwable) {
                    // ignore
                }
            }
        }.apply {
            isDaemon = true
            start()
        }
    }

    private fun artwork(cover: String?): Bitmap? {
        if (cover.isNullOrEmpty() || !cover.startsWith("data:image/") || cover.length > 2_000_000) return null
        val comma = cover.indexOf(',')
        if (comma < 0) return null
        return try {
            val bytes = Base64.decode(cover.substring(comma + 1), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        } catch (_: Throwable) {
            null
        }
    }

    private fun allowed(context: Context, path: String): Boolean {
        return try {
            val file = File(path).canonicalFile
            val roots = listOfNotNull(
                context.applicationInfo?.dataDir,
                context.filesDir?.path,
                context.getExternalFilesDir(null)?.path,
            )
            file.isFile && roots.any { root ->
                val base = File(root).canonicalPath
                file.path == base || file.path.startsWith(base + File.separator)
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun parseArm(json: String): Arm? {
        return try {
            val payload = JSONObject(json)
            val path = payload.optString("path")
            if (path.isEmpty()) return null
            Arm(
                session = payload.optLong("session"),
                path = path,
                position = payload.optDouble("position").coerceAtLeast(0.0),
                rate = payload.optDouble("rate", 1.0).toFloat().coerceIn(0.5f, 2.5f),
                duration = payload.optDouble("duration").coerceAtLeast(0.0),
                title = payload.optString("title").ifEmpty { payload.optString("subtitle") },
                author = payload.optString("author"),
                subtitle = payload.optString("subtitle"),
                cover = payload.optString("coverDataUrl").ifEmpty { null },
                playing = payload.optBoolean("playing"),
            )
        } catch (_: Throwable) {
            null
        }
    }

    private class Arm(
        val session: Long,
        val path: String,
        var position: Double,
        var rate: Float,
        var duration: Double,
        var title: String,
        var author: String,
        var subtitle: String,
        val cover: String?,
        var playing: Boolean,
        var positionUpdatedAtMs: Long = SystemClock.elapsedRealtime(),
    )
}

class VideoBackgroundBridge {
    @JavascriptInterface
    fun arm(json: String): Boolean = VideoBackground.arm(json)

    @JavascriptInterface
    fun sync(json: String) {
        VideoBackground.sync(json)
    }

    @JavascriptInterface
    fun detach(json: String) {
        VideoBackground.detach(json)
    }

    @JavascriptInterface
    fun disarm(session: Int) {
        VideoBackground.disarm(session)
    }

    @JavascriptInterface
    fun takeover(): String = VideoBackground.takeover()

    @JavascriptInterface
    fun status(): String = VideoBackground.status()
}

class VideoBackgroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        VideoBackground.onServiceStart(this)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        VideoBackground.onServiceDestroyed()
        super.onDestroy()
    }
}
