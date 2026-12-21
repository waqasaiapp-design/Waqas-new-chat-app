package com.waqaspos.waqaschat

import android.Manifest
import android.annotation.SuppressLint
import android.app.PictureInPictureParams
import android.content.ContentUris
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.util.Rational
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.waqaspos.waqaschat.media.WaqasBackgroundMediaBridge
import com.waqaspos.waqaschat.media.WaqasMediaStoreBridge
import com.waqaspos.waqaschat.media.WaqasYouTubeBackgroundService
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * WAQAS CHAT — Android Native APK Entry Activity
 * Developer: WAQAS POS SOFTWARE
 *
 * Automatically grants MediaStore access (Photos, Videos, Audio) so WAQAS CHAT
 * loads the entire device gallery without any manual "Add" button clicks.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var mediaBridge: WaqasMediaStoreBridge
    private lateinit var backgroundMediaBridge: WaqasBackgroundMediaBridge

    // Production WAQAS CHAT URL
    private val appUrl = "https://ais-pre-ruqcwanf2nwg26roxtczqc-148177276087.asia-southeast1.run.app"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)

        mediaBridge = WaqasMediaStoreBridge(this)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = true
        }

        webView.addJavascriptInterface(mediaBridge, "WaqasAndroidMediaBridge")
        backgroundMediaBridge = WaqasBackgroundMediaBridge(this, webView)
        webView.addJavascriptInterface(backgroundMediaBridge, "WaqasAndroidMediaPlaybackBridge")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 4103)
        }

        webView.webViewClient = object : WebViewClient() {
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

        // Request OS storage permissions immediately on launch if not yet granted
        if (!mediaBridge.getPermissionStatus()) {
            mediaBridge.requestMediaPermissions()
        }

        webView.loadUrl(appUrl)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            WaqasYouTubeBackgroundService.isBackgroundSessionActive
        ) {
            try {
                val params = PictureInPictureParams.Builder()
                    .setAspectRatio(Rational(16, 9))
                    .build()
                enterPictureInPictureMode(params)
            } catch (_: Exception) {
                // Keep foreground media service running even if PiP is declined
            }
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: android.content.res.Configuration
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('waqas:native-pip-changed',{detail:{active:$isInPictureInPictureMode}}));",
                null
            )
        }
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
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: android.content.Intent?) {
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
