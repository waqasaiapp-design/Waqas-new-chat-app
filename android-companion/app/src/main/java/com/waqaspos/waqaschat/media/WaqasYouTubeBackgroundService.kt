package com.waqaspos.waqaschat.media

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
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.app.NotificationCompat.MediaStyle
import com.waqaspos.waqaschat.MainActivity
import com.waqaspos.waqaschat.R
import org.json.JSONObject

/**
 * WAQAS CHAT — Android Foreground Media Playback Service
 * Developer: WAQAS POS SOFTWARE
 *
 * Provides a real Android Foreground Service (mediaPlayback), MediaSessionCompat,
 * persistent lock-screen & notification controls (Previous, Play/Pause, Next, Stop),
 * AudioFocus + headset-disconnect handling, and live state snapshots synced back to JS.
 *
 * POLICY COMPLIANCE:
 * Never extracts, downloads, proxies, or bypasses YouTube streams or advertisements.
 * Controls only the official YouTube IFrame Player hosted inside MainActivity.
 */
class WaqasYouTubeBackgroundService : Service() {

    companion object {
        const val CHANNEL_ID = "waqas_youtube_playback"
        const val NOTIFICATION_ID = 4102

        const val ACTION_START = "com.waqaspos.waqaschat.yt.START"
        const val ACTION_UPDATE = "com.waqaspos.waqaschat.yt.UPDATE"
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

        fun snapshotJson(): String {
            return JSONObject().apply {
                put("active", isBackgroundSessionActive)
                put("playing", isPlaybackCurrentlyPlaying)
                put("title", currentTitleSnapshot)
                put("channel", currentChannelSnapshot)
                put("positionMs", currentPositionMsSnapshot)
                put("durationMs", currentDurationMsSnapshot)
            }.toString()
        }

        private fun emitSnapshot() {
            stateListener?.invoke(snapshotJson())
        }
    }

    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var audioManager: AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var noisyReceiverRegistered: Boolean = false
    private var resumeOnAudioFocusGain: Boolean = false

    private var currentTitle: String = "WAQAS CHAT"
    private var currentChannel: String = "YouTube Playback Video"
    private var currentIsPlaying: Boolean = false
    private var currentPositionMs: Long = 0L
    private var currentDurationMs: Long = 0L

    private val becomingNoisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY && currentIsPlaying) {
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
                // Keep playback running silently/ducked by system audio focus policy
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
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "WaqasChat:YouTubeBgPlayback").apply {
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

        mediaSession = MediaSessionCompat(this, "WaqasYouTubeMediaSession").apply {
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
                    currentPositionMs = pos.coerceAtLeast(0L)
                    syncSnapshots()
                    updateSessionAndNotification()
                    commandListener?.invoke("seekTo", currentPositionMs)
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

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                applyExtras(intent)
                isBackgroundSessionActive = true
                syncSnapshots()
                if (currentIsPlaying) {
                    requestAudioFocus()
                    acquireWakeLock()
                } else {
                    releaseWakeLock()
                }
                startForegroundCompat()
                updateSessionAndNotification()
                emitSnapshot()
            }
            ACTION_UPDATE -> {
                if (!isBackgroundSessionActive) return START_NOT_STICKY
                applyExtras(intent)
                syncSnapshots()
                if (currentIsPlaying) {
                    acquireWakeLock()
                } else {
                    releaseWakeLock()
                }
                updateSessionAndNotification()
                emitSnapshot()
            }
            ACTION_PLAY, ACTION_RESUME -> {
                if (!isBackgroundSessionActive) {
                    isBackgroundSessionActive = true
                    startForegroundCompat()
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
        isPlaybackCurrentlyPlaying = currentIsPlaying && isBackgroundSessionActive
        currentTitleSnapshot = currentTitle
        currentChannelSnapshot = currentChannel
        currentPositionMsSnapshot = currentPositionMs
        currentDurationMsSnapshot = currentDurationMs
    }

    private fun startForegroundCompat() {
        val notification = buildNotification()
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
    }

    private fun updateSessionAndNotification() {
        val metadata = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentChannel)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "WAQAS CHAT · YouTube Playback")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs)
            .build()
        mediaSession.setMetadata(metadata)

        val state = if (currentIsPlaying) {
            PlaybackStateCompat.STATE_PLAYING
        } else if (isBackgroundSessionActive) {
            PlaybackStateCompat.STATE_PAUSED
        } else {
            PlaybackStateCompat.STATE_STOPPED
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
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, buildNotification())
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

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_media_notif)
            .setContentTitle(currentTitle)
            .setContentText("$currentChannel · ${if (currentIsPlaying) "Playing" else "Paused"}")
            .setSubText("WAQAS CHAT")
            .setContentIntent(openPending)
            .setDeleteIntent(stopPending)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(currentIsPlaying)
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
            .build()
    }

    private fun stopPlaybackService(notifyJs: Boolean) {
        resumeOnAudioFocusGain = false
        isBackgroundSessionActive = false
        currentIsPlaying = false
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
        // WebView cannot output YouTube audio once its Activity task is removed from memory;
        // stop cleanly so no stale notification stays stuck.
        stopPlaybackService(notifyJs = false)
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isBackgroundSessionActive = false
        currentIsPlaying = false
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
