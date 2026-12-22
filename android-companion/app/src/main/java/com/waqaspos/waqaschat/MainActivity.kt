package com.waqaspos.waqaschat

import android.Manifest
import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.util.Rational
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.waqaspos.waqaschat.media.WaqasAndroidMediaPlaybackBridge
import com.waqaspos.waqaschat.media.WaqasMediaStoreBridge
import com.waqaspos.waqaschat.media.WaqasYouTubeBackgroundService
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * Custom WebView that keeps Chromium media timers & JS active while the Activity goes
 * into the background or the screen locks — strictly when WaqasYouTubeBackgroundService
 * reports an active session.
 */
class BackgroundAwareWebView(context: Context) : WebView(context) {
    override fun onWindowVisibilityChanged(visibility: Int) {
        if (visibility != View.VISIBLE && WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
            super.onWindowVisibilityChanged(View.VISIBLE)
        } else {
            super.onWindowVisibilityChanged(visibility)
        }
    }

    override fun onVisibilityChanged(changedView: View, visibility: Int) {
        if (visibility != View.VISIBLE && WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
            super.onVisibilityChanged(changedView, View.VISIBLE)
        } else {
            super.onVisibilityChanged(changedView, visibility)
        }
    }
}

/**
 * WAQAS CHAT — Native Android Companion Entry Activity
 * Developer: WAQAS POS SOFTWARE
 *
 * Loads the live Railway production deployment directly while exposing native Android
 * MediaStore access, Foreground MediaSession controls, and Picture-in-Picture support.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: BackgroundAwareWebView
    private lateinit var mediaBridge: WaqasMediaStoreBridge
    private lateinit var backgroundMediaBridge: WaqasAndroidMediaPlaybackBridge

    // Railway production URL (injected from BuildConfig)
    private val appUrl: String = BuildConfig.WAQAS_CHAT_PRODUCTION_URL
    private val productionHost: String? = Uri.parse(appUrl).host?.lowercase()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = BackgroundAwareWebView(this)
        setContentView(webView)

        mediaBridge = WaqasMediaStoreBridge(this)
        backgroundMediaBridge = WaqasAndroidMediaPlaybackBridge(this, webView)

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        webView.addJavascriptInterface(mediaBridge, "WaqasAndroidMediaBridge")
        webView.addJavascriptInterface(backgroundMediaBridge, "WaqasAndroidMediaPlaybackBridge")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4103)
        }

        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme == "http" || scheme == "https") {
                    val host = uri.host?.lowercase() ?: return false
                    if (isAllowedInAppHost(host)) {
                        return false
                    }
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: Exception) {
                        false
                    }
                }
                return false
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val url = request?.url?.toString() ?: return null
                if (!url.startsWith("https://appassets.androidplatform.net/waqas-media/")) {
                    return super.shouldInterceptRequest(view, request)
                }
                return serveMediaStoreUri(url, request.requestHeaders["Range"])
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else if (WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
                    // Move app to background instead of destroying the playing WebView
                    moveTaskToBack(true)
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (!mediaBridge.getPermissionStatus()) {
            mediaBridge.requestMediaPermissions()
        }

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(appUrl)
        }
    }

    private fun isAllowedInAppHost(host: String): Boolean {
        if (productionHost != null && host == productionHost) return true
        if (host == "appassets.androidplatform.net") return true
        val allowedSuffixes = listOf(
            "youtube.com",
            "youtube-nocookie.com",
            "googlevideo.com",
            "ytimg.com",
            "accounts.google.com",
            "firebaseapp.com",
            "firebaseio.com",
            "googleapis.com",
            "cloudinary.com"
        )
        return allowedSuffixes.any { host == it || host.endsWith(".$it") }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // Never reload WebView when user taps the media notification to return to WAQAS CHAT
        keepWebViewAlive()
    }

    private fun keepWebViewAlive() {
        webView.onResume()
        webView.resumeTimers()
    }

    private fun dispatchNativeServiceSnapshot() {
        val snapshot = WaqasYouTubeBackgroundService.snapshotJson()
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('waqas:native-service-state',{detail:$snapshot}));",
                null
            )
        }
    }

    override fun onResume() {
        super.onResume()
        backgroundMediaBridge.attachListeners()
        keepWebViewAlive()
        dispatchNativeServiceSnapshot()
    }

    override fun onPause() {
        super.onPause()
        if (WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
            // Keep WebView JS & official YouTube IFrame timers alive during screen-off / app switch
            keepWebViewAlive()
        } else {
            webView.onPause()
        }
    }

    override fun onStop() {
        super.onStop()
        if (WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
            keepWebViewAlive()
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            WaqasYouTubeBackgroundService.isBackgroundSessionActive &&
            WaqasYouTubeBackgroundService.isPlaybackCurrentlyPlaying
        ) {
            try {
                val params = PictureInPictureParams.Builder()
                    .setAspectRatio(Rational(16, 9))
                    .build()
                enterPictureInPictureMode(params)
            } catch (_: Exception) {
                // Keep foreground media service active even if PiP is unavailable
            }
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        if (WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
            keepWebViewAlive()
        }
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('waqas:native-pip-changed',{detail:{active:$isInPictureInPictureMode}}));",
                null
            )
        }
    }

    override fun onDestroy() {
        if (isFinishing) {
            backgroundMediaBridge.detachListeners()
            if (WaqasYouTubeBackgroundService.isBackgroundSessionActive) {
                backgroundMediaBridge.stopBackgroundPlay()
            }
        }
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == WaqasMediaStoreBridge.REQ_MEDIA_PERMISSIONS &&
            grantResults.any { it == PackageManager.PERMISSION_GRANTED }
        ) {
            webView.post {
                webView.evaluateJavascript("window.dispatchEvent(new Event('focus'));", null)
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == WaqasMediaStoreBridge.REQ_SAF_TREE && resultCode == RESULT_OK) {
            val treeUri = data?.data
            if (treeUri != null) {
                mediaBridge.onSafTreeSelected(treeUri)
                webView.post {
                    webView.evaluateJavascript("window.dispatchEvent(new Event('focus'));", null)
                }
            }
        }
    }

    private fun serveMediaStoreUri(url: String, rangeHeader: String?): WebResourceResponse {
        val tail = url.removePrefix("https://appassets.androidplatform.net/waqas-media/")
        val parts = tail.split("/")
        if (parts.size < 2) return empty404()

        val type = parts[0]
        val mediaId = parts[1].toLongOrNull() ?: return empty404()
        val baseUri: Uri = when (type) {
            "video" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            "photo" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            "audio" -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
            "file" -> MediaStore.Files.getContentUri("external")
            else -> return empty404()
        }
        val contentUri = ContentUris.withAppendedId(baseUri, mediaId)
        val mimeType = contentResolver.getType(contentUri) ?: when (type) {
            "video" -> "video/mp4"
            "photo" -> "image/jpeg"
            "audio" -> "audio/mpeg"
            else -> "application/octet-stream"
        }

        return try {
            val afd = contentResolver.openAssetFileDescriptor(contentUri, "r") ?: return empty404()
            val totalLength = afd.length
            afd.close()

            val stream: InputStream = contentResolver.openInputStream(contentUri) ?: return empty404()
            val headers = mutableMapOf(
                "Access-Control-Allow-Origin" to "*",
                "Accept-Ranges" to "bytes"
            )

            if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalLength > 0) {
                val rangeParts = rangeHeader.removePrefix("bytes=").split("-")
                val start = rangeParts[0].toLongOrNull() ?: 0L
                val end = if (rangeParts.size > 1 && rangeParts[1].isNotEmpty()) {
                    rangeParts[1].toLongOrNull() ?: (totalLength - 1)
                } else {
                    totalLength - 1
                }
                val safeEnd = minOf(end, totalLength - 1)
                if (start > 0) {
                    var skipped = 0L
                    while (skipped < start) {
                        val s = stream.skip(start - skipped)
                        if (s <= 0) break
                        skipped += s
                    }
                }
                headers["Content-Range"] = "bytes $start-$safeEnd/$totalLength"
                headers["Content-Length"] = ((safeEnd - start) + 1).toString()
                WebResourceResponse(mimeType, null, 206, "Partial Content", headers, stream)
            } else {
                if (totalLength > 0) headers["Content-Length"] = totalLength.toString()
                WebResourceResponse(mimeType, null, 200, "OK", headers, stream)
            }
        } catch (_: Exception) {
            empty404()
        }
    }

    private fun empty404(): WebResourceResponse {
        return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", mapOf(), ByteArrayInputStream(ByteArray(0)))
    }
}
