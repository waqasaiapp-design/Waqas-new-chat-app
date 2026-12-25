package com.waqaspos.waqaschat.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.app.NotificationCompat.MediaStyle
import androidx.media3.common.AudioAttributes as Media3AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import com.waqaspos.waqaschat.MainActivity
import com.waqaspos.waqaschat.R
import org.json.JSONObject

/**
 * WAQAS CHAT — Android Foreground Media Playback Service
 * Developer: WAQAS POS SOFTWARE
 *
 * Supports two strictly separated, policy-compliant modes:
 *
 * 1. MODE_DIRECT_AUDIO ("direct-audio"):
 *    Native AndroidX Media3 ExoPlayer running directly inside this foreground service
 *    for LEGALLY PERMITTED audio (local MediaStore audio files, chat voice notes, or
 *    direct non-YouTube HTTPS audio streams). Continues reliably when switching apps
 *    or locking the phone screen.
 *
 * 2. MODE_YOUTUBE_IFRAME ("youtube-iframe"):
 *    Companion foreground service + MediaSessionCompat + lock-screen/notification controls
 *    + AudioFocus + WakeLock strictly mirroring the official YouTube IFrame Player hosted
 *    inside MainActivity's WebView. Never extracts, downloads, proxies, or bypasses YouTube
 *    streams, ads, or YouTube Premium background restrictions.
 */
class WaqasYouTubeBackgroundService : Service() {

    companion object {
        const val CHANNEL_ID = "waqas_youtube_playback"
        const val NOTIFICATION_ID = 4102

        const val MODE_YOUTUBE_IFRAME = "youtube-iframe"
        const val MODE_DIRECT_AUDIO = "direct-audio"

        const val ACTION_START = "com.waqaspos.waqaschat.yt.START"
        const val ACTION_UPDATE = "com.waqaspos.waqaschat.yt.UPDATE"
        const val ACTION_START_DIRECT_AUDIO = "com.waqaspos.waqaschat.audio.START"
        const val ACTION_PAUSE_DIRECT_AUDIO = "com.waqaspos.waqaschat.audio.PAUSE"
        const val ACTION_RESUME_DIRECT_AUDIO = "com.waqaspos.waqaschat.audio.RESUME"
        const val ACTION_SEEK_DIRECT_AUDIO = "com.waqaspos.waqaschat.audio.SEEK"
        const val ACTION_PLAY = "com.waqaspos.waqaschat.yt.PLAY"
        const val ACTION_RESUME = "com.waqaspos.waqaschat.yt.RESUME"
        const val ACTION_PAUSE = "com.waqaspos.waqaschat.yt.PAUSE"
        const val ACTION_PREV = "com.waqaspos.waqaschat.yt.PREV"
        const val ACTION_NEXT = "com.waqaspos.waqaschat.yt.NEXT"
        const val ACTION_STOP = "com.waqaspos.waqaschat.yt.STOP"

        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_CHANNEL = "extra_channel"
        const val EXTRA_IS_PLAYING = "extra_is_playing"
        const val EXTRA_POSITION_MS = "extra_position_ms"
        const val EXTRA_DURATION_MS = "extra_duration_ms"
        const val EXTRA_AUDIO_URI = "extra_audio_uri"
        const val EXTRA_ARTWORK_URL = "extra_artwork_url"

        private const val MAX_DIRECT_AUDIO_RETRIES = 3
        private const val MAX_ARTWORK_BYTES = 2 * 1024 * 1024

        private const val MEDIA_STORE_AUDIO_PREFIX =
            "https://appassets.androidplatform.net/waqas-media/audio/"

        private val BLOCKED_YOUTUBE_HOSTS = listOf(
            "youtube.com",
            "youtu.be",
            "youtube-nocookie.com",
            "googlevideo.com",
            "ytimg.com"
        )

        @Volatile
        var commandListener: ((command: String, seekMs: Long?) -> Unit)? = null

        @Volatile
        var stateListener: ((jsonSnapshot: String) -> Unit)? = null

        @Volatile
        var isBackgroundSessionActive: Boolean = false
            private set

        @Volatile
        var isPlaybackCurrentlyPlaying: Boolean = false
            private set

        @Volatile
        var currentModeSnapshot: String = MODE_YOUTUBE_IFRAME
            private set

        @Volatile
        var isExoPlayerActiveSnapshot: Boolean = false
            private set

        @Volatile
        var currentTitleSnapshot: String = "WAQAS CHAT"
            private set

        @Volatile
        var currentChannelSnapshot: String = "YouTube Playback Video"
            private set

        @Volatile
        var currentPositionMsSnapshot: Long = 0L
            private set

        @Volatile
        var currentDurationMsSnapshot: Long = 0L
            private set

        /**
         * Strictly allow only legally permitted direct audio sources:
         * - Android content:// URIs (MediaStore / SAF)
         * - WAQAS CHAT MediaStore bridge audio URLs
         * - Direct non-YouTube https:// audio URLs
         */
        fun isPermittedDirectAudioUri(rawUri: String?): Boolean {
            val trimmed = rawUri?.trim().orEmpty()
            if (trimmed.isEmpty()) return false
            val parsed = try {
                Uri.parse(trimmed)
            } catch (_: Exception) {
                return false
            }
            val scheme = parsed.scheme?.lowercase() ?: return false
            if (scheme == "content") return true
            if (scheme != "https") return false
            val host = parsed.host?.lowercase() ?: return false
            if (BLOCKED_YOUTUBE_HOSTS.any { host == it || host.endsWith(".$it") }) {
                return false
            }
            return true
        }

        fun resolvePlayableDirectUri(rawUri: String): Uri? {
            if (!isPermittedDirectAudioUri(rawUri)) return null
            val trimmed = rawUri.trim()
            if (trimmed.startsWith(MEDIA_STORE_AUDIO_PREFIX)) {
                val idPart = trimmed
                    .removePrefix(MEDIA_STORE_AUDIO_PREFIX)
                    .substringBefore("/")
                    .substringBefore("?")
                val id = idPart.toLongOrNull() ?: return null
                return ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
            }
            return Uri.parse(trimmed)
        }

        @Volatile
        var currentErrorSnapshot: String? = null
            private set

        @Volatile
        var isBufferingSnapshot: Boolean = false
            private set

        fun snapshotJson(): String {
            return JSONObject().apply {
                put("active", isBackgroundSessionActive)
                put("playing", isPlaybackCurrentlyPlaying)
                put("buffering", isBufferingSnapshot)
                put("mode", currentModeSnapshot)
                put("exoPlayerActive", isExoPlayerActiveSnapshot)
                put("title", currentTitleSnapshot)
                put("channel", currentChannelSnapshot)
                put("positionMs", currentPositionMsSnapshot)
                put("durationMs", currentDurationMsSnapshot)
                if (currentErrorSnapshot != null) {
                    put("error", currentErrorSnapshot)
                }
            }.toString()
        }

        private fun emitSnapshot() {
            stateListener?.invoke(snapshotJson())
        }
    }

    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var audioManager: AudioManager
    private var exoPlayer: ExoPlayer? = null
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var noisyReceiverRegistered: Boolean = false
    private var resumeOnAudioFocusGain: Boolean = false

    private var currentMode: String = MODE_YOUTUBE_IFRAME
    private var currentTitle: String = "WAQAS CHAT"
    private var currentChannel: String = "YouTube Playback Video"
    private var currentIsPlaying: Boolean = false
    private var currentPositionMs: Long = 0L
    private var currentDurationMs: Long = 0L
    private var lastErrorMessage: String? = null
    private var isBuffering: Boolean = false
    private var currentArtworkUrl: String? = null
    private var currentArtworkBitmap: Bitmap? = null
    private var activeDirectPlayUri: Uri? = null
    private var directAudioRetryCount: Int = 0
    private var directAudioRetryRunnable: Runnable? = null
    private val artworkExecutor = Executors.newSingleThreadExecutor()

    private val mainHandler = Handler(Looper.getMainLooper())
    private val directProgressTicker = object : Runnable {
        override fun run() {
            val player = exoPlayer
            if (currentMode == MODE_DIRECT_AUDIO && player != null && isBackgroundSessionActive) {
                currentPositionMs = player.currentPosition.coerceAtLeast(0L)
                val dur = player.duration
                if (dur != C.TIME_UNSET && dur > 0L) {
                    currentDurationMs = dur
                }
                currentIsPlaying = player.isPlaying
                syncSnapshots()
                updateSessionAndNotification()
                emitSnapshot()
                if (player.isPlaying) {
                    mainHandler.postDelayed(this, 1000L)
                }
            }
        }
    }

    private val becomingNoisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY &&
                currentMode == MODE_YOUTUBE_IFRAME &&
                currentIsPlaying
            ) {
                currentIsPlaying = false
                resumeOnAudioFocusGain = false
                syncSnapshots()
                releaseWakeLock()
                updateSessionAndNotification()
                commandListener?.invoke("pause", null)
                emitSnapshot()
            }
        }
    }

    private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        if (currentMode != MODE_YOUTUBE_IFRAME) return@OnAudioFocusChangeListener
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                resumeOnAudioFocusGain = false
                if (currentIsPlaying) {
                    currentIsPlaying = false
                    syncSnapshots()
                    releaseWakeLock()
                    updateSessionAndNotification()
                    commandListener?.invoke("pause", null)
                    emitSnapshot()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                resumeOnAudioFocusGain = currentIsPlaying
                if (currentIsPlaying) {
                    currentIsPlaying = false
                    syncSnapshots()
                    releaseWakeLock()
                    updateSessionAndNotification()
                    commandListener?.invoke("pause", null)
                    emitSnapshot()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                // System ducks audio output smoothly
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (resumeOnAudioFocusGain && isBackgroundSessionActive) {
                    resumeOnAudioFocusGain = false
                    currentIsPlaying = true
                    syncSnapshots()
                    acquireWakeLock()
                    updateSessionAndNotification()
                    commandListener?.invoke("play", null)
                    emitSnapshot()
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        createNotificationChannel()

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaqasChat:MediaBgPlayback").apply {
            setReferenceCounted(false)
        }

        val sessionActivityIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        mediaSession = MediaSessionCompat(this, "WaqasMediaPlaybackSession").apply {
            setSessionActivity(sessionActivityIntent)
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    handlePlayAction()
                }

                override fun onPause() {
                    handlePauseAction()
                }

                override fun onSkipToNext() {
                    commandListener?.invoke("next", null)
                }

                override fun onSkipToPrevious() {
                    commandListener?.invoke("previous", null)
                }

                override fun onSeekTo(pos: Long) {
                    val safePos = pos.coerceAtLeast(0L)
                    currentPositionMs = safePos
                    if (currentMode == MODE_DIRECT_AUDIO) {
                        exoPlayer?.seekTo(safePos)
                    } else {
                        commandListener?.invoke("seekTo", safePos)
                    }
                    syncSnapshots()
                    updateSessionAndNotification()
                    emitSnapshot()
                }

                override fun onStop() {
                    stopPlaybackService(notifyJs = true)
                }
            })
            isActive = true
        }

        try {
            ContextCompat.registerReceiver(
                this,
                becomingNoisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            noisyReceiverRegistered = true
        } catch (_: Exception) {
            noisyReceiverRegistered = false
        }
    }

    private fun ensureExoPlayer(): ExoPlayer {
        exoPlayer?.let { return it }
        val attrs = Media3AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()
        return ExoPlayer.Builder(this)
            .setAudioAttributes(attrs, true)
            .setHandleAudioBecomingNoisy(true)
            .build()
            .apply {
                setWakeMode(C.WAKE_MODE_NETWORK)
                addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        if (currentMode != MODE_DIRECT_AUDIO) return
                        currentIsPlaying = isPlaying
                        if (isPlaying) {
                            directAudioRetryCount = 0
                            lastErrorMessage = null
                        }
                        currentPositionMs = currentPosition.coerceAtLeast(0L)
                        syncSnapshots()
                        updateSessionAndNotification()
                        emitSnapshot()
                        mainHandler.removeCallbacks(directProgressTicker)
                        if (isPlaying) {
                            mainHandler.postDelayed(directProgressTicker, 1000L)
                        }
                    }

                    override fun onPlaybackStateChanged(playbackState: Int) {
                        if (currentMode != MODE_DIRECT_AUDIO) return
                        isBuffering = playbackState == Player.STATE_BUFFERING
                        val dur = duration
                        if (dur != C.TIME_UNSET && dur > 0L) {
                            currentDurationMs = dur
                        }
                        if (playbackState == Player.STATE_READY) {
                            directAudioRetryCount = 0
                            lastErrorMessage = null
                        }
                        if (playbackState == Player.STATE_ENDED) {
                            cancelDirectAudioRetry()
                            currentIsPlaying = false
                            isBuffering = false
                            currentPositionMs = currentDurationMs
                            syncSnapshots()
                            updateSessionAndNotification()
                            commandListener?.invoke("ended", null)
                            emitSnapshot()
                            return
                        }
                        syncSnapshots()
                        updateSessionAndNotification()
                        emitSnapshot()
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        if (currentMode != MODE_DIRECT_AUDIO) return
                        val pos = currentPosition.coerceAtLeast(0L)
                        if (pos > 0L) {
                            currentPositionMs = pos
                        }
                        val retryUri = activeDirectPlayUri
                        val isRetryableNetwork = isRetryableExoPlaybackError(error)
                        if (isRetryableNetwork && retryUri != null && directAudioRetryCount < MAX_DIRECT_AUDIO_RETRIES) {
                            directAudioRetryCount += 1
                            val attempt = directAudioRetryCount
                            val delayMs = 1500L * (1L shl (attempt - 1)) // 1.5s, 3s, 6s
                            currentIsPlaying = false
                            isBuffering = true
                            lastErrorMessage = "Network interrupted — reconnecting ($attempt/$MAX_DIRECT_AUDIO_RETRIES)..."
                            syncSnapshots()
                            updateSessionAndNotification()
                            emitSnapshot()
                            cancelDirectAudioRetry()
                            val runnable = Runnable {
                                if (currentMode != MODE_DIRECT_AUDIO || !isBackgroundSessionActive) return@Runnable
                                val activePlayer = exoPlayer ?: return@Runnable
                                try {
                                    val requiredWakeMode = if (retryUri.scheme?.lowercase() == "https") {
                                        C.WAKE_MODE_NETWORK
                                    } else {
                                        C.WAKE_MODE_LOCAL
                                    }
                                    activePlayer.setWakeMode(requiredWakeMode)
                                    activePlayer.setMediaItem(MediaItem.fromUri(retryUri), currentPositionMs.coerceAtLeast(0L))
                                    activePlayer.prepare()
                                    activePlayer.play()
                                } catch (e: Exception) {
                                    isBuffering = false
                                    lastErrorMessage = e.message ?: "Reconnection failed."
                                    syncSnapshots()
                                    updateSessionAndNotification()
                                    commandListener?.invoke("error", null)
                                    emitSnapshot()
                                }
                            }
                            directAudioRetryRunnable = runnable
                            mainHandler.postDelayed(runnable, delayMs)
                            return
                        }
                        cancelDirectAudioRetry()
                        currentIsPlaying = false
                        isBuffering = false
                        lastErrorMessage = error.message ?: "Audio playback failed."
                        syncSnapshots()
                        updateSessionAndNotification()
                        commandListener?.invoke("error", null)
                        emitSnapshot()
                    }
                })
                exoPlayer = this
            }
    }

    private fun isRetryableExoPlaybackError(error: PlaybackException): Boolean {
        return when (error.errorCode) {
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
            PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
            PlaybackException.ERROR_CODE_TIMEOUT -> true
            else -> false
        }
    }

    private fun cancelDirectAudioRetry() {
        directAudioRetryRunnable?.let { mainHandler.removeCallbacks(it) }
        directAudioRetryRunnable = null
    }

    private fun loadArtworkAsync(rawArtworkUrl: String?) {
        val cleaned = rawArtworkUrl?.trim().orEmpty()
        if (cleaned.isEmpty()) {
            currentArtworkUrl = null
            currentArtworkBitmap = null
            return
        }
        val parsed = try {
            Uri.parse(cleaned)
        } catch (_: Exception) {
            currentArtworkUrl = null
            currentArtworkBitmap = null
            return
        }
        if (parsed.scheme?.lowercase() != "https" || parsed.host.isNullOrBlank()) {
            currentArtworkUrl = null
            currentArtworkBitmap = null
            return
        }
        if (cleaned == currentArtworkUrl && currentArtworkBitmap != null) {
            return
        }
        currentArtworkUrl = cleaned
        currentArtworkBitmap = null
        artworkExecutor.execute {
            var connection: HttpURLConnection? = null
            try {
                connection = (URL(cleaned).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 6000
                    readTimeout = 6000
                    instanceFollowRedirects = true
                }
                if (connection.responseCode !in 200..299) return@execute
                val bytes = connection.inputStream.use { input ->
                    val buffer = ByteArray(8192)
                    val out = java.io.ByteArrayOutputStream()
                    var total = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        total += read
                        if (total > MAX_ARTWORK_BYTES) return@execute
                        out.write(buffer, 0, read)
                    }
                    out.toByteArray()
                }
                val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return@execute
                val scaled = if (decoded.width > 512 || decoded.height > 512) {
                    val ratio = Math.min(512f / decoded.width, 512f / decoded.height)
                    val targetW = Math.max(1, (decoded.width * ratio).toInt())
                    val targetH = Math.max(1, (decoded.height * ratio).toInt())
                    Bitmap.createScaledBitmap(decoded, targetW, targetH, true).also {
                        if (it !== decoded) decoded.recycle()
                    }
                } else {
                    decoded
                }
                mainHandler.post {
                    if (currentArtworkUrl == cleaned && isBackgroundSessionActive) {
                        currentArtworkBitmap = scaled
                        updateSessionAndNotification()
                    } else {
                        scaled.recycle()
                    }
                }
            } catch (_: Exception) {
                // Keep playback running even if artwork fails to load
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Exception) {
                    // Ignore
                }
            }
        }
    }

    private fun releaseExoPlayer() {
        cancelDirectAudioRetry()
        activeDirectPlayUri = null
        directAudioRetryCount = 0
        isBuffering = false
        mainHandler.removeCallbacks(directProgressTicker)
        exoPlayer?.let { player ->
            try {
                player.stop()
                player.release()
            } catch (_: Exception) {
                // Ignore release errors
            }
        }
        exoPlayer = null
        isExoPlayerActiveSnapshot = false
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                releaseExoPlayer()
                currentMode = MODE_YOUTUBE_IFRAME
                lastErrorMessage = null
                applyExtras(intent)
                val promoted = startForegroundCompat()
                isBackgroundSessionActive = promoted
                if (!promoted) {
                    currentIsPlaying = false
                    syncSnapshots()
                    emitSnapshot()
                    stopSelf()
                    return START_NOT_STICKY
                }
                syncSnapshots()
                if (currentIsPlaying) {
                    requestAudioFocus()
                    acquireWakeLock()
                } else {
                    releaseWakeLock()
                }
                updateSessionAndNotification()
                emitSnapshot()
            }
            ACTION_START_DIRECT_AUDIO -> {
                val rawUri = intent.getStringExtra(EXTRA_AUDIO_URI).orEmpty()
                val playableUri = resolvePlayableDirectUri(rawUri)
                if (playableUri == null) {
                    commandListener?.invoke("error", null)
                    emitSnapshot()
                    return START_NOT_STICKY
                }
                abandonAudioFocus()
                releaseWakeLock()
                cancelDirectAudioRetry()
                directAudioRetryCount = 0
                activeDirectPlayUri = playableUri
                currentMode = MODE_DIRECT_AUDIO
                lastErrorMessage = null
                isBuffering = true
                applyExtras(intent)
                loadArtworkAsync(intent.getStringExtra(EXTRA_ARTWORK_URL))
                currentIsPlaying = true
                val promoted = startForegroundCompat()
                isBackgroundSessionActive = promoted
                if (!promoted) {
                    currentIsPlaying = false
                    isBuffering = false
                    lastErrorMessage = "Foreground media service could not start (check notification/battery settings)."
                    syncSnapshots()
                    commandListener?.invoke("error", null)
                    emitSnapshot()
                    stopSelf()
                    return START_NOT_STICKY
                }
                val player = ensureExoPlayer()
                // Use WAKE_MODE_NETWORK for HTTPS streams so Android does not drop Wi-Fi on screen lock;
                // use WAKE_MODE_LOCAL for local MediaStore content:// audio files.
                val requiredWakeMode = if (playableUri.scheme?.lowercase() == "https") {
                    C.WAKE_MODE_NETWORK
                } else {
                    C.WAKE_MODE_LOCAL
                }
                player.setWakeMode(requiredWakeMode)
                val item = MediaItem.fromUri(playableUri)
                player.setMediaItem(item, currentPositionMs.coerceAtLeast(0L))
                player.prepare()
                player.play()
                isExoPlayerActiveSnapshot = true
                syncSnapshots()
                updateSessionAndNotification()
                emitSnapshot()
                mainHandler.removeCallbacks(directProgressTicker)
                mainHandler.postDelayed(directProgressTicker, 1000L)
            }
            ACTION_PAUSE_DIRECT_AUDIO -> {
                if (currentMode == MODE_DIRECT_AUDIO) {
                    handlePauseAction()
                }
            }
            ACTION_RESUME_DIRECT_AUDIO -> {
                if (currentMode == MODE_DIRECT_AUDIO && exoPlayer != null) {
                    handlePlayAction()
                }
            }
            ACTION_SEEK_DIRECT_AUDIO -> {
                if (currentMode == MODE_DIRECT_AUDIO && exoPlayer != null) {
                    val posMs = intent.getLongExtra(EXTRA_POSITION_MS, 0L).coerceAtLeast(0L)
                    currentPositionMs = posMs
                    exoPlayer?.seekTo(posMs)
                    syncSnapshots()
                    updateSessionAndNotification()
                    emitSnapshot()
                }
            }
            ACTION_UPDATE -> {
                if (!isBackgroundSessionActive || currentMode != MODE_YOUTUBE_IFRAME) {
                    return START_NOT_STICKY
                }
                val wasPlaying = currentIsPlaying
                applyExtras(intent)
                syncSnapshots()
                if (currentIsPlaying && !wasPlaying) {
                    requestAudioFocus()
                    acquireWakeLock()
                } else if (currentIsPlaying) {
                    acquireWakeLock()
                } else {
                    releaseWakeLock()
                }
                updateSessionAndNotification()
                emitSnapshot()
            }
            ACTION_PLAY, ACTION_RESUME -> {
                if (!isBackgroundSessionActive) {
                    val promoted = startForegroundCompat()
                    if (!promoted) return START_NOT_STICKY
                    isBackgroundSessionActive = true
                }
                handlePlayAction()
            }
            ACTION_PAUSE -> {
                handlePauseAction()
            }
            ACTION_PREV -> commandListener?.invoke("previous", null)
            ACTION_NEXT -> commandListener?.invoke("next", null)
            ACTION_STOP -> stopPlaybackService(notifyJs = true)
        }
        return START_NOT_STICKY
    }

    private fun handlePlayAction() {
        resumeOnAudioFocusGain = false
        if (currentMode == MODE_DIRECT_AUDIO) {
            exoPlayer?.play()
            currentIsPlaying = exoPlayer?.isPlaying ?: false
            syncSnapshots()
            updateSessionAndNotification()
            emitSnapshot()
            return
        }
        requestAudioFocus()
        currentIsPlaying = true
        syncSnapshots()
        acquireWakeLock()
        updateSessionAndNotification()
        commandListener?.invoke("play", null)
        emitSnapshot()
    }

    private fun handlePauseAction() {
        resumeOnAudioFocusGain = false
        if (currentMode == MODE_DIRECT_AUDIO) {
            cancelDirectAudioRetry()
            isBuffering = false
            exoPlayer?.pause()
            currentIsPlaying = false
            syncSnapshots()
            updateSessionAndNotification()
            emitSnapshot()
            return
        }
        currentIsPlaying = false
        syncSnapshots()
        releaseWakeLock()
        updateSessionAndNotification()
        commandListener?.invoke("pause", null)
        emitSnapshot()
    }

    private fun applyExtras(intent: Intent) {
        intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }?.let { currentTitle = it }
        intent.getStringExtra(EXTRA_CHANNEL)?.takeIf { it.isNotBlank() }?.let { currentChannel = it }
        if (intent.hasExtra(EXTRA_IS_PLAYING)) {
            currentIsPlaying = intent.getBooleanExtra(EXTRA_IS_PLAYING, currentIsPlaying)
        }
        if (intent.hasExtra(EXTRA_POSITION_MS)) {
            currentPositionMs = intent.getLongExtra(EXTRA_POSITION_MS, currentPositionMs).coerceAtLeast(0L)
        }
        if (intent.hasExtra(EXTRA_DURATION_MS)) {
            currentDurationMs = intent.getLongExtra(EXTRA_DURATION_MS, currentDurationMs).coerceAtLeast(0L)
        }
    }

    private fun syncSnapshots() {
        currentModeSnapshot = currentMode
        isExoPlayerActiveSnapshot = currentMode == MODE_DIRECT_AUDIO && exoPlayer != null
        isPlaybackCurrentlyPlaying = currentIsPlaying && isBackgroundSessionActive
        isBufferingSnapshot = isBuffering && isBackgroundSessionActive
        currentTitleSnapshot = currentTitle
        currentChannelSnapshot = currentChannel
        currentPositionMsSnapshot = currentPositionMs
        currentDurationMsSnapshot = currentDurationMs
        currentErrorSnapshot = lastErrorMessage
    }

    private fun startForegroundCompat(): Boolean {
        return try {
            val notification = buildNotification()
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            } else {
                0
            }
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
            true
        } catch (_: Exception) {
            // Android 12+ ForegroundServiceStartNotAllowedException or missing permission
            false
        }
    }

    private fun updateSessionAndNotification() {
        val albumLabel = if (currentMode == MODE_DIRECT_AUDIO) {
            "WAQAS CHAT · Music Player"
        } else {
            "WAQAS CHAT · YouTube Companion"
        }
        val metadataBuilder = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentChannel)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, albumLabel)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs)
        currentArtworkBitmap?.let { art ->
            metadataBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art)
        }
        mediaSession.setMetadata(metadataBuilder.build())

        val state = when {
            isBuffering && isBackgroundSessionActive -> PlaybackStateCompat.STATE_BUFFERING
            currentIsPlaying -> PlaybackStateCompat.STATE_PLAYING
            isBackgroundSessionActive -> PlaybackStateCompat.STATE_PAUSED
            else -> PlaybackStateCompat.STATE_STOPPED
        }
        val actions = PlaybackStateCompat.ACTION_PLAY or
            PlaybackStateCompat.ACTION_PAUSE or
            PlaybackStateCompat.ACTION_PLAY_PAUSE or
            PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
            PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
            PlaybackStateCompat.ACTION_SEEK_TO or
            PlaybackStateCompat.ACTION_STOP

        mediaSession.setPlaybackState(
            PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(state, currentPositionMs, if (currentIsPlaying) 1.0f else 0.0f)
                .build()
        )

        if (isBackgroundSessionActive) {
            try {
                val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                manager.notify(NOTIFICATION_ID, buildNotification())
            } catch (_: Exception) {
                // Do not let OEM notification throttling or permission exceptions kill audio playback
            }
        }
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        fun serviceAction(action: String, reqCode: Int): PendingIntent {
            val i = Intent(this, WaqasYouTubeBackgroundService::class.java).apply {
                this.action = action
            }
            return PendingIntent.getService(
                this,
                reqCode,
                i,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val stopPending = serviceAction(ACTION_STOP, 4)

        val playPauseAction = if (currentIsPlaying) {
            NotificationCompat.Action(
                android.R.drawable.ic_media_pause,
                "Pause",
                serviceAction(ACTION_PAUSE, 2)
            )
        } else {
            NotificationCompat.Action(
                android.R.drawable.ic_media_play,
                "Resume",
                serviceAction(ACTION_RESUME, 2)
            )
        }

        val statusText = when {
            lastErrorMessage != null -> lastErrorMessage!!
            isBuffering -> "Buffering..."
            currentIsPlaying -> "Playing"
            else -> "Paused"
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_media_notif)
            .setContentTitle(currentTitle)
            .setContentText("$currentChannel · $statusText")
            .setSubText(if (currentMode == MODE_DIRECT_AUDIO) "WAQAS Music" else "WAQAS CHAT")
            .setContentIntent(openPending)
            .setDeleteIntent(stopPending)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(currentIsPlaying || isBuffering)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .addAction(android.R.drawable.ic_media_previous, "Previous", serviceAction(ACTION_PREV, 1))
            .addAction(playPauseAction)
            .addAction(android.R.drawable.ic_media_next, "Next", serviceAction(ACTION_NEXT, 3))
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopPending)
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
                    .setShowCancelButton(true)
                    .setCancelButtonIntent(stopPending)
            )
        currentArtworkBitmap?.let { art ->
            builder.setLargeIcon(art)
        }
        return builder.build()
    }

    private fun stopPlaybackService(notifyJs: Boolean) {
        resumeOnAudioFocusGain = false
        isBackgroundSessionActive = false
        currentIsPlaying = false
        releaseExoPlayer()
        syncSnapshots()
        if (notifyJs) {
            commandListener?.invoke("stop", null)
        }
        emitSnapshot()
        releaseWakeLock()
        abandonAudioFocus()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun requestAudioFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build()
            focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attrs)
                .setAcceptsDelayedFocusGain(true)
                .setOnAudioFocusChangeListener(audioFocusChangeListener)
                .build()
            focusRequest?.let { audioManager.requestAudioFocus(it) }
        } else {
            @Suppress("DEPRECATION")
            audioManager.requestAudioFocus(
                audioFocusChangeListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN
            )
        }
    }

    private fun abandonAudioFocus() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        } else {
            @Suppress("DEPRECATION")
            audioManager.abandonAudioFocus(audioFocusChangeListener)
        }
    }

    private fun acquireWakeLock() {
        try {
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(60 * 60 * 1000L) // Max 1 hour safety window
            }
        } catch (_: Exception) {
            // Ignore WakeLock restrictions on specific OEM ROMs
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
            // Ignore
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notification_channel_playback),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.notification_channel_playback_desc)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Direct ExoPlayer audio can continue playing cleanly while active.
        // YouTube IFrame WebView dies with the Activity task, so stop cleanly to avoid stale notifications.
        if (currentMode != MODE_DIRECT_AUDIO || !currentIsPlaying) {
            stopPlaybackService(notifyJs = false)
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isBackgroundSessionActive = false
        currentIsPlaying = false
        currentArtworkUrl = null
        currentArtworkBitmap = null
        releaseExoPlayer()
        artworkExecutor.shutdownNow()
        syncSnapshots()
        emitSnapshot()
        if (noisyReceiverRegistered) {
            try {
                unregisterReceiver(becomingNoisyReceiver)
            } catch (_: Exception) {
                // Ignore
            }
            noisyReceiverRegistered = false
        }
        releaseWakeLock()
        abandonAudioFocus()
        mediaSession.isActive = false
        mediaSession.release()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
