package com.waqaspos.waqaschat.media

import android.app.PictureInPictureParams
import android.content.Intent
import android.os.Build
import android.util.Rational
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

/**
 * WAQAS CHAT — WebView Bridge for Native Background Media Controls & Picture-in-Picture
 * Exposed to JavaScript as: window.WaqasAndroidMediaPlaybackBridge
 */
class WaqasBackgroundMediaBridge(
    private val activity: AppCompatActivity,
    private val webView: WebView
) {
    init {
        WaqasYouTubeBackgroundService.commandListener = { command, seekMs ->
            val jsPayload = if (seekMs != null) {
                "window.dispatchEvent(new CustomEvent('waqas:native-yt-control',{detail:{action:'$command',seekMs:$seekMs}}));"
            } else {
                "window.dispatchEvent(new CustomEvent('waqas:native-yt-control',{detail:{action:'$command'}}));"
            }
            webView.post {
                webView.evaluateJavascript(jsPayload, null)
            }
        }
    }

    @JavascriptInterface
    fun isNativeBackgroundSupported(): Boolean = true

    @JavascriptInterface
    fun isPictureInPictureSupported(): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
    }

    @JavascriptInterface
    fun startBackgroundPlay(
        title: String,
        channel: String,
        isPlaying: Boolean,
        positionSec: Double,
        durationSec: Double
    ) {
        val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
            action = WaqasYouTubeBackgroundService.ACTION_START
            putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, channel)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_IS_PLAYING, isPlaying)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong())
            putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong())
        }
        ContextCompat.startForegroundService(activity, intent)
    }

    @JavascriptInterface
    fun updateMetadata(
        title: String,
        channel: String,
        isPlaying: Boolean,
        positionSec: Double,
        durationSec: Double
    ) {
        if (!WaqasYouTubeBackgroundService.isBackgroundSessionActive) return
        val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
            action = WaqasYouTubeBackgroundService.ACTION_UPDATE
            putExtra(WaqasYouTubeBackgroundService.EXTRA_TITLE, title)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_CHANNEL, channel)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_IS_PLAYING, isPlaying)
            putExtra(WaqasYouTubeBackgroundService.EXTRA_POSITION_MS, (positionSec * 1000).toLong())
            putExtra(WaqasYouTubeBackgroundService.EXTRA_DURATION_MS, (durationSec * 1000).toLong())
        }
        activity.startService(intent)
    }

    @JavascriptInterface
    fun stopBackgroundPlay() {
        val intent = Intent(activity, WaqasYouTubeBackgroundService::class.java).apply {
            action = WaqasYouTubeBackgroundService.ACTION_STOP
        }
        activity.startService(intent)
    }

    @JavascriptInterface
    fun enterPictureInPicture(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        var entered = false
        activity.runOnUiThread {
            try {
                val params = PictureInPictureParams.Builder()
                    .setAspectRatio(Rational(16, 9))
                    .build()
                entered = activity.enterPictureInPictureMode(params)
            } catch (_: Exception) {
                entered = false
            }
        }
        return entered
    }
}
