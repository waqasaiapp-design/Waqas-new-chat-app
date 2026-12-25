package com.waqaspos.waqaschat.media

import android.Manifest
import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Rational
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * WAQAS CHAT — WebView Bridge for Native Foreground MediaService, Media3 ExoPlayer
 * (legally permitted direct audio), and Picture-in-Picture.
 * Exposed to JavaScript as: window.WaqasAndroidMediaPlaybackBridge
 */
class WaqasAndroidMediaPlaybackBridge(
    private val activity: AppCompatActivity,
    private val webView: WebView
) {
    init {
        attachListeners()
    }

    fun attachListeners() {
        WaqasYouTubeBackgroundService.commandListener = { command, seekMs ->
            val detail = JSONObject().apply {
                put("action", command)
                if (seekMs != null) put("seekMs", seekMs)
            }.toString()
            val jsPayload = "window.dispatchEvent(new CustomEvent('waqas:native-yt-control',{detail:$detail}));"
            webView.post {
                webView.evaluateJavascript(jsPayload, null)
            }
        }

        WaqasYouTubeBackgroundService.stateListener = { snapshotJson ->
            val jsPayload = "window.dispatchEvent(new CustomEvent('waqas:native-service-state',{detail:$snapshotJson}));"
            webView.post {
                webView.evaluateJavascript(jsPayload, null)
            }
        }
    }

    fun detachListeners() {
        WaqasYouTubeBackgroundService.commandListener = null
        WaqasYouTubeBackgroundService.stateListener = null
    }

    @JavascriptInterface
    fun isNativeBackgroundSupported(): Boolean = true

    @JavascriptInterface
    fun isDirectAudioBackgroundSupported(): Boolean = true

    @JavascriptInterface
    fun isBackgroundSessionActive(): Boolean = WaqasYouTubeBackgroundService.isBackgroundSessionActive

    @JavascriptInterface
    fun isPlaybackPlaying(): Boolean = WaqasYouTubeBackgroundService.isPlaybackCurrentlyPlaying

    @JavascriptInterface
    fun getServiceStateJson(): String = WaqasYouTubeBackgroundService.snapshotJson()

    @JavascriptInterface
    fun isPictureInPictureSupported(): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
    }

    @JavascriptInterface
    fun isBatteryOptimizationIgnored(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(activity.packageName)
    }

    @JavascriptInterface
    fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    @JavascriptInterface
    fun requestBatteryOptimizationExemption(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        return try {
            val pm = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
            if (pm.isIgnoringBatteryOptimizations(activity.packageName)) return true
            activity.runOnUiThread {
                try {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:${activity.packageName}")
                    }
                    activity.startActivity(intent)
                } catch (_: Exception) {
                    try {
                        activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Exception) {
                        // Device does not expose battery optimization settings
                    }
                }
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Start companion foreground service + MediaSession for official YouTube IFrame playback.
     */
    @JavascriptInterface
    fun startBackgroundPlay(
        title: String,
        channel: String,
        isPlaying: Boolean,
        positionSec: Double,
        durationSec: Double
    ): Boolean {
        return try {
            val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_START
                putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, channel)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_IS_PLAYING, isPlaying)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong().coerceAtLeast(0L))
                putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong().coerceAtLeast(0L))
            }
            ContextCompat.startForegroundService(activity, intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun updateMetadata(
        title: String,
        channel: String,
        isPlaying: Boolean,
        positionSec: Double,
        durationSec: Double
    ): Boolean {
        if (!WaqasYouTubeBackgroundService.isBackgroundSessionActive) return false
        if (WaqasYouTubeBackgroundService.currentModeSnapshot != WaqasYouTubeBackgroundService.MODE_YOUTUBE_IFRAME) {
            return false
        }
        return sendServiceCommand(
            Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_UPDATE
                putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, channel)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_IS_PLAYING, isPlaying)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong().coerceAtLeast(0L))
                putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong().coerceAtLeast(0L))
            }
        )
    }

    @JavascriptInterface
    fun stopBackgroundPlay(): Boolean {
        return try {
            activity.stopService(Intent(activity, WaqasYouTubeBackgroundService::class.java))
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Start native AndroidX Media3 ExoPlayer playback inside the foreground service
     * strictly for LEGALLY PERMITTED direct audio (local MediaStore / content:// / non-YouTube HTTPS).
     */
    @JavascriptInterface
    fun startDirectAudio(
        uri: String,
        title: String,
        artist: String,
        positionSec: Double,
        durationSec: Double
    ): Boolean {
        return startDirectAudioWithArtwork(uri, title, artist, "", positionSec, durationSec)
    }

    /**
     * Start native AndroidX Media3 ExoPlayer playback with optional HTTPS album artwork
     * for notification and lock-screen MediaSession controls.
     */
    @JavascriptInterface
    fun startDirectAudioWithArtwork(
        uri: String,
        title: String,
        artist: String,
        artworkUrl: String,
        positionSec: Double,
        durationSec: Double
    ): Boolean {
        if (!WaqasYouTubeBackgroundService.isPermittedDirectAudioUri(uri)) {
            return false
        }
        return try {
            val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_START_DIRECT_AUDIO
                putExtra(WaqasYouTubeBackgroundService.EXTRA_AUDIO_URI, uri)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, artist)
                if (artworkUrl.isNotBlank()) {
                    putExtra(WaqasYouTubeBackgroundService.EXTRA_ARTWORK_URL, artworkUrl)
                }
                putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong().coerceAtLeast(0L))
                putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong().coerceAtLeast(0L))
            }
            ContextCompat.startForegroundService(activity, intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun pauseDirectAudio(): Boolean {
        if (!WaqasYouTubeBackgroundService.isBackgroundSessionActive) return false
        return sendServiceCommand(
            Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_PAUSE_DIRECT_AUDIO
            }
        )
    }

    @JavascriptInterface
    fun resumeDirectAudio(): Boolean {
        if (!WaqasYouTubeBackgroundService.isBackgroundSessionActive) return false
        return sendServiceCommand(
            Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_RESUME_DIRECT_AUDIO
            }
        )
    }

    @JavascriptInterface
    fun seekDirectAudio(positionSec: Double): Boolean {
        if (!WaqasYouTubeBackgroundService.isBackgroundSessionActive) return false
        return sendServiceCommand(
            Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_SEEK_DIRECT_AUDIO
                putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong().coerceAtLeast(0L))
            }
        )
    }

    @JavascriptInterface
    fun stopDirectAudio(): Boolean {
        return stopBackgroundPlay()
    }

    private fun sendServiceCommand(intent: Intent): Boolean {
        return try {
            activity.startService(intent)
            true
        } catch (_: IllegalStateException) {
            try {
                ContextCompat.startForegroundService(activity, intent)
                true
            } catch (_: Exception) {
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun setEmbeddedVideoPipState(active: Boolean, aspectW: Int, aspectH: Int): Boolean {
        com.waqaspos.waqaschat.MainActivity.isEmbeddedVideoPipActive = active
        if (aspectW > 0 && aspectH > 0) {
            com.waqaspos.waqaschat.MainActivity.embeddedVideoAspectW = aspectW
            com.waqaspos.waqaschat.MainActivity.embeddedVideoAspectH = aspectH
        }
        activity.runOnUiThread {
            (activity as? com.waqaspos.waqaschat.MainActivity)?.refreshPipParams()
        }
        return true
    }

    @JavascriptInterface
    fun enterPictureInPictureWithAspect(aspectW: Int, aspectH: Int): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        val safeW = aspectW.coerceAtLeast(1)
        val safeH = aspectH.coerceAtLeast(1)
        val enterBlock = {
            try {
                val params = PictureInPictureParams.Builder()
                    .setAspectRatio(Rational(safeW, safeH))
                    .build()
                activity.enterPictureInPictureMode(params)
            } catch (_: Exception) {
                false
            }
        }
        return if (Looper.myLooper() == Looper.getMainLooper()) {
            enterBlock()
        } else {
            val result = AtomicBoolean(false)
            val latch = CountDownLatch(1)
            activity.runOnUiThread {
                result.set(enterBlock())
                latch.countDown()
            }
            try {
                latch.await(1200, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                return false
            }
            result.get()
        }
    }

    @JavascriptInterface
    fun enterPictureInPicture(): Boolean {
        return enterPictureInPictureWithAspect(16, 9)
    }
}
