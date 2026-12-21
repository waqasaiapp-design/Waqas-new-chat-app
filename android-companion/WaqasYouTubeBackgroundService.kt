package com.waqaspos.waqaschat.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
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
import androidx.media.app.NotificationCompat.MediaStyle
import com.waqaspos.waqaschat.MainActivity

/**
 * WAQAS CHAT — Android Foreground Media Playback Service
 * Developer: WAQAS POS SOFTWARE
 *
 * Provides real Android MediaSession, lock-screen controls, notification media
 * actions (Play, Pause, Previous, Next, Stop), audio focus handling (calls/interruptions),
 * and playback progress state for the official embedded YouTube player inside MainActivity.
 *
 * POLICY COMPLIANCE:
 * This service NEVER extracts, downloads, proxies, or bypasses YouTube audio streams
 * or advertisements. It strictly controls the official WebView/IFrame player via MainActivity.
 */
class WaqasYouTubeBackgroundService : Service() {

    companion object {
        const val CHANNEL_ID = "waqas_youtube_playback"
        const val NOTIFICATION_ID = 4102

        const val ACTION_START = "com.waqaspos.waqaschat.yt.START"
        const val ACTION_UPDATE = "com.waqaspos.waqaschat.yt.UPDATE"
        const val ACTION_PLAY = "com.waqaspos.waqaschat.yt.PLAY"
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
        var isBackgroundSessionActive: Boolean = false
            private set
    }

    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var audioManager: AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private var currentTitle: String = "WAQAS CHAT"
    private var currentChannel: String = "YouTube Playback Video"
    private var currentIsPlaying: Boolean = false
    private var currentPositionMs: Long = 0L
    private var currentDurationMs: Long = 0L

    private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                if (currentIsPlaying) {
                    currentIsPlaying = false
                    updateSessionAndNotification()
                    commandListener?.invoke("pause", null)
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                // Keep manual resume predictable unless system explicitly triggers play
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

        mediaSession = MediaSessionCompat(this, "WaqasYouTubeMediaSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    requestAudioFocus()
                    currentIsPlaying = true
                    updateSessionAndNotification()
                    commandListener?.invoke("play", null)
                }

                override fun onPause() {
                    currentIsPlaying = false
                    updateSessionAndNotification()
                    commandListener?.invoke("pause", null)
                }

                override fun onSkipToNext() {
                    commandListener?.invoke("next", null)
                }

                override fun onSkipToPrevious() {
                    commandListener?.invoke("previous", null)
                }

                override fun onSeekTo(pos: Long) {
                    currentPositionMs = pos.coerceAtLeast(0L)
                    updateSessionAndNotification()
                    commandListener?.invoke("seekTo", currentPositionMs)
                }

                override fun onStop() {
                    stopPlaybackService()
                }
            })
            isActive = true
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                applyExtras(intent)
                isBackgroundSessionActive = true
                requestAudioFocus()
                acquireWakeLock()
                startForeground(NOTIFICATION_ID, buildNotification())
                updateSessionAndNotification()
            }
            ACTION_UPDATE -> {
                if (!isBackgroundSessionActive) return START_NOT_STICKY
                applyExtras(intent)
                updateSessionAndNotification()
            }
            ACTION_PLAY -> {
                requestAudioFocus()
                currentIsPlaying = true
                updateSessionAndNotification()
                commandListener?.invoke("play", null)
            }
            ACTION_PAUSE -> {
                currentIsPlaying = false
                updateSessionAndNotification()
                commandListener?.invoke("pause", null)
            }
            ACTION_PREV -> commandListener?.invoke("previous", null)
            ACTION_NEXT -> commandListener?.invoke("next", null)
            ACTION_STOP -> stopPlaybackService()
        }
        return START_NOT_STICKY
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

    private fun updateSessionAndNotification() {
        val metadata = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentChannel)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "WAQAS CHAT · Connect Without Limits")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs)
            .build()
        mediaSession.setMetadata(metadata)

        val state = if (currentIsPlaying) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED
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

        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification())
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
            val i = Intent(this, WaqasYouTubeBackgroundService::class.java).apply { this.action = action }
            return PendingIntent.getService(
                this,
                reqCode,
                i,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val playPauseAction = if (currentIsPlaying) {
            NotificationCompat.Action(
                android.R.drawable.ic_media_pause,
                "Pause",
                serviceAction(ACTION_PAUSE, 2)
            )
        } else {
            NotificationCompat.Action(
                android.R.drawable.ic_media_play,
                "Play",
                serviceAction(ACTION_PLAY, 2)
            )
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(currentTitle)
            .setContentText("$currentChannel · ${if (currentIsPlaying) "Playing" else "Paused"}")
            .setSubText("WAQAS CHAT")
            .setContentIntent(openPending)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(currentIsPlaying)
            .setOnlyAlertOnce(true)
            .addAction(android.R.drawable.ic_media_previous, "Previous", serviceAction(ACTION_PREV, 1))
            .addAction(playPauseAction)
            .addAction(android.R.drawable.ic_media_next, "Next", serviceAction(ACTION_NEXT, 3))
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", serviceAction(ACTION_STOP, 4))
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun stopPlaybackService() {
        isBackgroundSessionActive = false
        currentIsPlaying = false
        commandListener?.invoke("stop", null)
        releaseWakeLock()
        abandonAudioFocus()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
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
        if (wakeLock?.isHeld == false) {
            wakeLock?.acquire(60 * 60 * 1000L) // Max 1 hour safety window
        }
    }

    private fun releaseWakeLock() {
        if (wakeLock?.isHeld == true) {
            wakeLock?.release()
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "WAQAS CHAT Media Playback",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Lock-screen and notification controls for YouTube Playback Video"
                setShowBadge(false)
            }
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
    }

    override fun onDestroy() {
        isBackgroundSessionActive = false
        releaseWakeLock()
        abandonAudioFocus()
        mediaSession.isActive = false
        mediaSession.release()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
