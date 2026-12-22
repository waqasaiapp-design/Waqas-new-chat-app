package com.waqaspos.waqaschat.media

import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Rational
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * WAQAS CHAT — WebView Bridge for Native Foreground MediaService & Picture-in-Picture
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
        return try {
            val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_UPDATE
                putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, channel)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_IS_PLAYING, isPlaying)
                putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong().coerceAtLeast(0L))
                putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong().coerceAtLeast(0L))
            }
            activity.startService(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun stopBackgroundPlay(): Boolean {
        return try {
            val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
                action = WaqasYouTubeBackgroundService.ACTION_STOP
            }
            activity.startService(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun enterPictureInPicture(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        return try {
            activity.runOnUiThread {
                try {
                    val params = PictureInPictureParams.Builder()
                        .setAspectRatio(Rational(16, 9))
                        .build()
                    activity.enterPictureInPictureMode(params)
                } catch (_: Exception) {
                    // Keep foreground media service active even if PiP is unavailable
                }
            }
            true
        } catch (_: Exception) {
            false
        }
    }
}
