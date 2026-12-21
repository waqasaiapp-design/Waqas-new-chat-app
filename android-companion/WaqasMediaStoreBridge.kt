package com.waqaspos.waqaschat.media

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import android.webkit.JavascriptInterface
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * WAQAS CHAT — Native Android MediaStore, Documents, PackageManager & Streaming Bridge
 * Developer: WAQAS POS SOFTWARE
 *
 * Inject into your WebView as:
 *   webView.addJavascriptInterface(WaqasMediaStoreBridge(activity), "WaqasAndroidMediaBridge")
 */
class WaqasMediaStoreBridge(
    private val activity: Activity,
    private val contentHostPrefix: String = "https://appassets.androidplatform.net/waqas-media"
) {

    companion object {
        const val REQ_MEDIA_PERMISSIONS = 4091
        const val REQ_SAF_TREE = 4093
        private const val PREFS_SAF_URIS = "waqas_share_saf_uris"
        private const val KEY_SAF_TREE_SET = "tree_uris"
    }

    private data class PendingReceiveOutput(
        val uri: Uri?,
        val file: File?,
        val stream: OutputStream
    )

    private val pendingReceiveStreams = ConcurrentHashMap<String, PendingReceiveOutput>()

    @JavascriptInterface
    fun getPermissionStatus(): Boolean {
        val perms = requiredPermissions()
        val allGranted = perms.all {
            ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED
        }
        if (allGranted) return true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val visualSelected = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            ) == PackageManager.PERMISSION_GRANTED
            val audioGranted = ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.READ_MEDIA_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
            if (visualSelected || audioGranted) return true
        }
        return false
    }

    @JavascriptInterface
    fun requestMediaPermissions(): Boolean {
        if (getPermissionStatus()) return true
        ActivityCompat.requestPermissions(activity, requiredPermissions().toTypedArray(), REQ_MEDIA_PERMISSIONS)
        return false
    }

    @JavascriptInterface
    fun getStorageStatsJson(): String {
        return try {
            val stat = StatFs(Environment.getDataDirectory().path)
            val availableBytes = stat.availableBytes
            val totalBytes = stat.totalBytes
            JSONObject().apply {
                put("availableBytes", availableBytes)
                put("totalBytes", totalBytes)
            }.toString()
        } catch (_: Exception) {
            JSONObject().apply {
                put("availableBytes", -1L)
                put("totalBytes", -1L)
            }.toString()
        }
    }

    @JavascriptInterface
    fun requestSafFolderAccess(): Boolean {
        return try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or
                        Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                        Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
                )
            }
            activity.runOnUiThread {
                activity.startActivityForResult(intent, REQ_SAF_TREE)
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    fun onSafTreeSelected(treeUri: Uri) {
        try {
            activity.contentResolver.takePersistableUriPermission(
                treeUri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: Exception) {
            // Some SAF providers do not persist flags, store best-effort URI
        }
        val prefs = activity.getSharedPreferences(PREFS_SAF_URIS, Context.MODE_PRIVATE)
        val existing = prefs.getStringSet(KEY_SAF_TREE_SET, emptySet())?.toMutableSet() ?: mutableSetOf()
        existing.add(treeUri.toString())
        prefs.edit().putStringSet(KEY_SAF_TREE_SET, existing).apply()
    }

    @JavascriptInterface
    fun scanSafFoldersJson(): String {
        val root = JSONObject()
        val docs = JSONArray()
        val prefs = activity.getSharedPreferences(PREFS_SAF_URIS, Context.MODE_PRIVATE)
        val savedUris = prefs.getStringSet(KEY_SAF_TREE_SET, emptySet()) ?: emptySet()
        root.put("permissionGranted", savedUris.isNotEmpty())

        for (rawTreeUri in savedUris) {
            try {
                val treeUri = Uri.parse(rawTreeUri)
                val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
                val rootName = rootDocId.substringAfterLast(':').substringAfterLast('/').ifEmpty { "Selected Folder" }
                walkSafDirectory(treeUri, rootDocId, rootName, docs, 0)
            } catch (_: Exception) {
                // Ignore revoked or invalid SAF tree
            }
        }
        root.put("documents", docs)
        return root.toString()
    }

    private fun walkSafDirectory(
        treeUri: Uri,
        parentDocId: String,
        currentPath: String,
        out: JSONArray,
        depth: Int
    ) {
        if (depth > 8 || out.length() >= 4000) return
        val pathLower = currentPath.lowercase()
        if (pathLower.contains("/android/data") || pathLower.contains("/android/obb") || pathLower.contains("/.thumbnails")) {
            return
        }
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )
        activity.contentResolver.query(childrenUri, projection, null, null, null)?.use { c ->
            val idCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_SIZE)
            val modCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_LAST_MODIFIED)

            while (c.moveToNext()) {
                val docId = c.getString(idCol) ?: continue
                val name = c.getString(nameCol) ?: continue
                if (name.startsWith(".")) continue
                val mime = c.getString(mimeCol) ?: "application/octet-stream"
                val relPath = if (currentPath.isEmpty()) name else "$currentPath/$name"
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    walkSafDirectory(treeUri, docId, relPath, out, depth + 1)
                } else {
                    val size = c.getLong(sizeCol)
                    if (size <= 0L) continue
                    val modMs = c.getLong(modCol).let { if (it > 0) it else System.currentTimeMillis() }
                    val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId).toString()
                    val folderName = currentPath.substringAfterLast('/').ifEmpty { "Folder" }
                    out.put(JSONObject().apply {
                        put("id", "saf_${docId.hashCode().toUInt()}")
                        put("fileName", name)
                        put("folderName", folderName)
                        put("folderPath", currentPath)
                        put("mimeType", mime)
                        put("sizeBytes", size)
                        put("modifiedAtMs", modMs)
                        put("contentUri", docUri)
                        put("playUri", docUri)
                    })
                }
            }
        }
    }

    @JavascriptInterface
    fun scanAllMediaJson(): String {
        val root = JSONObject()
        val granted = getPermissionStatus()
        root.put("permissionGranted", granted)
        if (!granted) {
            root.put("videos", JSONArray())
            root.put("photos", JSONArray())
            root.put("audio", JSONArray())
            return root.toString()
        }

        root.put("videos", queryVideos())
        root.put("photos", queryPhotos())
        root.put("audio", queryAudio())
        return root.toString()
    }

    @JavascriptInterface
    fun scanDocumentsAndApksJson(): String {
        val root = JSONObject()
        val granted = getPermissionStatus()
        root.put("permissionGranted", granted)
        if (!granted) {
            root.put("documents", JSONArray())
            return root.toString()
        }
        root.put("documents", queryDocumentsAndApks())
        return root.toString()
    }

    @JavascriptInterface
    fun scanInstalledAppsJson(): String {
        val root = JSONObject()
        val arr = JSONArray()
        val pm = activity.packageManager
        try {
            val apps = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                pm.getInstalledApplications(0)
            }

            for (info in apps) {
                val isSystem = (info.flags and ApplicationInfo.FLAG_SYSTEM) != 0 &&
                    (info.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0
                if (isSystem) continue

                val pkgName = info.packageName ?: continue
                val appLabel = try {
                    pm.getApplicationLabel(info)?.toString() ?: pkgName
                } catch (_: Exception) {
                    pkgName
                }
                val pkgInfo = try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        pm.getPackageInfo(pkgName, PackageManager.PackageInfoFlags.of(0L))
                    } else {
                        @Suppress("DEPRECATION")
                        pm.getPackageInfo(pkgName, 0)
                    }
                } catch (_: Exception) {
                    null
                }

                val versionName = pkgInfo?.versionName ?: "1.0"
                val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    pkgInfo?.longVersionCode ?: 1L
                } else {
                    @Suppress("DEPRECATION")
                    (pkgInfo?.versionCode ?: 1).toLong()
                }
                val updatedAtMs = pkgInfo?.lastUpdateTime ?: System.currentTimeMillis()
                val isGame = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && info.category == ApplicationInfo.CATEGORY_GAME) ||
                    ((info.flags and ApplicationInfo.FLAG_IS_GAME) != 0)

                val apkPath = info.publicSourceDir ?: info.sourceDir ?: ""
                val apkFile = if (apkPath.isNotEmpty()) File(apkPath) else null
                val hasReadableApk = apkFile != null && apkFile.exists() && apkFile.canRead()
                val isSplitApk = !info.splitSourceDirs.isNullOrEmpty()
                val canShareBinary = hasReadableApk && !isSplitApk
                val restrictionReason = when {
                    isSplitApk -> "Split APK app bundle: base+config splits cannot be transferred as a single standalone APK file without bundle installation."
                    !hasReadableApk -> "OS restricted direct read access to this package APK path."
                    else -> ""
                }
                val sizeBytes = if (apkFile != null && apkFile.exists()) apkFile.length() else 0L
                val iconDataUrl = try {
                    drawableToIconBase64(pm.getApplicationIcon(info))
                } catch (_: Exception) {
                    ""
                }

                arr.put(JSONObject().apply {
                    put("packageName", pkgName)
                    put("appName", appLabel)
                    put("versionName", versionName)
                    put("versionCode", versionCode)
                    put("isGame", isGame)
                    put("isSystemApp", false)
                    put("isSplitApk", isSplitApk)
                    put("canShareBinary", canShareBinary)
                    put("shareRestrictionReason", restrictionReason)
                    put("apkPath", apkPath)
                    put("sizeBytes", sizeBytes)
                    put("updatedAtMs", updatedAtMs)
                    put("iconDataUrl", iconDataUrl)
                })
            }
        } catch (_: Exception) {
            // PackageManager query restricted
        }
        root.put("apps", arr)
        return root.toString()
    }

    /**
     * Streams a single slice [offset, offset + length) from any readable Android content:// URI or APK file path
     * without loading the entire file into memory.
     */
    @JavascriptInterface
    fun readFileChunkBase64(uriOrPath: String, offset: Long, length: Int): String {
        if (length <= 0 || offset < 0) return ""
        val safeLen = minOf(length, 512 * 1024)
        return try {
            if (uriOrPath.startsWith("content://")) {
                val uri = Uri.parse(uriOrPath)
                activity.contentResolver.openInputStream(uri)?.use { stream ->
                    var skipped = 0L
                    while (skipped < offset) {
                        val s = stream.skip(offset - skipped)
                        if (s <= 0) {
                            if (stream.read() == -1) return ""
                            skipped += 1
                        } else {
                            skipped += s
                        }
                    }
                    val buf = ByteArray(safeLen)
                    var totalRead = 0
                    while (totalRead < safeLen) {
                        val n = stream.read(buf, totalRead, safeLen - totalRead)
                        if (n <= 0) break
                        totalRead += n
                    }
                    if (totalRead <= 0) "" else Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP)
                } ?: ""
            } else {
                val file = File(uriOrPath)
                if (!file.exists() || !file.canRead() || offset >= file.length()) return ""
                RandomAccessFile(file, "r").use { raf ->
                    raf.seek(offset)
                    val toRead = minOf(safeLen.toLong(), file.length() - offset).toInt()
                    val buf = ByteArray(toRead)
                    var totalRead = 0
                    while (totalRead < toRead) {
                        val n = raf.read(buf, totalRead, toRead - totalRead)
                        if (n <= 0) break
                        totalRead += n
                    }
                    if (totalRead <= 0) "" else Base64.encodeToString(buf, 0, totalRead, Base64.NO_WRAP)
                }
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun beginSaveReceivedFile(fileName: String, categoryFolder: String, mimeType: String): String {
        val cleanName = fileName.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "waqas_received_file" }
        val cleanCategory = categoryFolder.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "Files" }
        val token = UUID.randomUUID().toString()
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, cleanName)
                    put(MediaStore.Downloads.MIME_TYPE, mimeType.ifEmpty { "application/octet-stream" })
                    put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/WAQAS SHARE/$cleanCategory")
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: return ""
                val out = activity.contentResolver.openOutputStream(uri) ?: return ""
                pendingReceiveStreams[token] = PendingReceiveOutput(uri, null, out)
                token
            } else {
                @Suppress("DEPRECATION")
                val dir = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    "WAQAS SHARE/$cleanCategory"
                )
                if (!dir.exists()) dir.mkdirs()
                val outFile = File(dir, cleanName)
                val out = outFile.outputStream()
                pendingReceiveStreams[token] = PendingReceiveOutput(null, outFile, out)
                token
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun beginSaveVideoToGallery(fileName: String, mimeType: String): String {
        val cleanName = fileName.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "waqas_downloaded_video.mp4" }
        val token = UUID.randomUUID().toString()
        val safeMime = if (mimeType.startsWith("video/")) mimeType else "video/mp4"
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Video.Media.DISPLAY_NAME, cleanName)
                    put(MediaStore.Video.Media.MIME_TYPE, safeMime)
                    put(MediaStore.Video.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MOVIES}/WAQAS CHAT")
                    put(MediaStore.Video.Media.IS_PENDING, 1)
                }
                val uri = activity.contentResolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values)
                    ?: return ""
                val out = activity.contentResolver.openOutputStream(uri) ?: return ""
                pendingReceiveStreams[token] = PendingReceiveOutput(uri, null, out)
                token
            } else {
                @Suppress("DEPRECATION")
                val dir = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES),
                    "WAQAS CHAT"
                )
                if (!dir.exists()) dir.mkdirs()
                val outFile = File(dir, cleanName)
                val out = outFile.outputStream()
                pendingReceiveStreams[token] = PendingReceiveOutput(null, outFile, out)
                token
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun appendReceivedChunkBase64(token: String, base64Chunk: String): Boolean {
        val target = pendingReceiveStreams[token] ?: return false
        return try {
            val bytes = Base64.decode(base64Chunk, Base64.DEFAULT)
            target.stream.write(bytes)
            true
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun finalizeReceivedFile(token: String): String {
        val target = pendingReceiveStreams.remove(token) ?: return ""
        return try {
            target.stream.flush()
            target.stream.close()
            if (target.uri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val cv = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                activity.contentResolver.update(target.uri, cv, null, null)
                target.uri.toString()
            } else {
                val file = target.file
                if (file != null) {
                    android.media.MediaScannerConnection.scanFile(
                        activity.applicationContext,
                        arrayOf(file.absolutePath),
                        null,
                        null
                    )
                    file.absolutePath
                } else {
                    ""
                }
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun deleteMediaUri(mediaType: String, mediaId: String): Boolean {
        val idLong = mediaId.toLongOrNull() ?: return false
        val baseUri = when (mediaType) {
            "video" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            "photo" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            "audio" -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
            "file" -> MediaStore.Files.getContentUri("external")
            else -> return false
        }
        val targetUri = ContentUris.withAppendedId(baseUri, idLong)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val pi = MediaStore.createDeleteRequest(activity.contentResolver, listOf(targetUri))
                activity.startIntentSenderForResult(pi.intentSender, 4092, null, 0, 0, 0)
                true
            } else {
                activity.contentResolver.delete(targetUri, null, null) > 0
            }
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun shareMediaUri(mediaType: String, mediaId: String): Boolean {
        val idLong = mediaId.toLongOrNull() ?: return false
        val (baseUri, mime) = when (mediaType) {
            "video" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI to "video/*"
            "photo" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI to "image/*"
            "audio" -> MediaStore.Audio.Media.EXTERNAL_CONTENT_URI to "audio/*"
            "file" -> MediaStore.Files.getContentUri("external") to "*/*"
            else -> return false
        }
        val uri = ContentUris.withAppendedId(baseUri, idLong)
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = mime
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(Intent.createChooser(shareIntent, "Share via WAQAS CHAT"))
        return true
    }

    private fun requiredPermissions(): List<String> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            listOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.READ_MEDIA_AUDIO
            )
        } else {
            listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    private fun queryDocumentsAndApks(): JSONArray {
        val arr = JSONArray()
        val seenKeys = HashSet<String>()
        val allowedExts = setOf(
            "pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "csv", "ods",
            "ppt", "pptx", "odp", "zip", "rar", "7z", "tar", "gz", "bz2", "xz",
            "txt", "md", "log", "json", "xml", "epub", "apk", "xapk", "apks", "apkm", "aab"
        )

        fun queryUriCollection(collectionUri: Uri, isDownloadsCollection: Boolean) {
            val cols = mutableListOf(
                MediaStore.Files.FileColumns._ID,
                MediaStore.Files.FileColumns.DISPLAY_NAME,
                MediaStore.Files.FileColumns.MIME_TYPE,
                MediaStore.Files.FileColumns.SIZE,
                MediaStore.Files.FileColumns.DATE_MODIFIED
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cols.add(MediaStore.Files.FileColumns.RELATIVE_PATH)
            } else {
                @Suppress("DEPRECATION")
                cols.add(MediaStore.Files.FileColumns.DATA)
            }

            try {
                activity.contentResolver.query(
                    collectionUri,
                    cols.toTypedArray(),
                    "${MediaStore.Files.FileColumns.SIZE} > 0",
                    null,
                    "${MediaStore.Files.FileColumns.DATE_MODIFIED} DESC"
                )?.use { c ->
                    val idCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                    val nameCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DISPLAY_NAME)
                    val mimeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MIME_TYPE)
                    val sizeCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.SIZE)
                    val modCol = c.getColumnIndexOrThrow(MediaStore.Files.FileColumns.DATE_MODIFIED)
                    val relCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        c.getColumnIndex(MediaStore.Files.FileColumns.RELATIVE_PATH)
                    } else {
                        @Suppress("DEPRECATION")
                        c.getColumnIndex(MediaStore.Files.FileColumns.DATA)
                    }

                    while (c.moveToNext()) {
                        val name = c.getString(nameCol) ?: continue
                        val ext = name.substringAfterLast('.', "").lowercase()
                        if (!isDownloadsCollection && ext !in allowedExts) continue

                        val rawPath = if (relCol >= 0) (c.getString(relCol) ?: "") else ""
                        val pathLower = rawPath.lowercase()
                        if (pathLower.contains("/android/data") || pathLower.contains("/android/obb") || pathLower.contains("/.thumbnails")) continue

                        val id = c.getLong(idCol)
                        val size = c.getLong(sizeCol)
                        val dedupeKey = "${name.lowercase()}:$size"
                        if (!seenKeys.add(dedupeKey)) continue

                        val contentUri = ContentUris.withAppendedId(collectionUri, id).toString()
                        val defaultFolder = if (isDownloadsCollection) "Download" else "Documents"
                        val folderPath = rawPath.trimEnd('/')
                        val folderName = folderPath.substringAfterLast('/').ifEmpty { defaultFolder }

                        arr.put(JSONObject().apply {
                            put("id", id.toString())
                            put("fileName", name)
                            put("folderName", folderName)
                            put("folderPath", folderPath.ifEmpty { folderName })
                            put("mimeType", c.getString(mimeCol) ?: "application/octet-stream")
                            put("sizeBytes", size)
                            put("modifiedAtMs", c.getLong(modCol) * 1000L)
                            put("contentUri", contentUri)
                            put("playUri", "$contentHostPrefix/file/$id")
                        })
                    }
                }
            } catch (_: Exception) {
                // Query restricted
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            queryUriCollection(MediaStore.Downloads.EXTERNAL_CONTENT_URI, true)
        }
        queryUriCollection(MediaStore.Files.getContentUri("external"), false)
        return arr
    }

    private fun queryVideos(): JSONArray {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Video.Media._ID,
            MediaStore.Video.Media.DISPLAY_NAME,
            MediaStore.Video.Media.TITLE,
            MediaStore.Video.Media.BUCKET_DISPLAY_NAME,
            MediaStore.Video.Media.MIME_TYPE,
            MediaStore.Video.Media.SIZE,
            MediaStore.Video.Media.DURATION,
            MediaStore.Video.Media.WIDTH,
            MediaStore.Video.Media.HEIGHT,
            MediaStore.Video.Media.DATE_MODIFIED
        )
        activity.contentResolver.query(
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            "${MediaStore.Video.Media.DATE_MODIFIED} DESC"
        )?.use { c ->
            val idCol = c.getColumnIndexOrThrow(MediaStore.Video.Media._ID)
            val nameCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.DISPLAY_NAME)
            val titleCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.TITLE)
            val folderCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.BUCKET_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.MIME_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.SIZE)
            val durCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.DURATION)
            val wCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.WIDTH)
            val hCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.HEIGHT)
            val modCol = c.getColumnIndexOrThrow(MediaStore.Video.Media.DATE_MODIFIED)

            while (c.moveToNext()) {
                val id = c.getLong(idCol)
                val contentUri = ContentUris.withAppendedId(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, id)
                val thumbDataUrl = loadThumbnailBase64(activity, contentUri, 320, 180)
                arr.put(JSONObject().apply {
                    put("id", id.toString())
                    put("title", c.getString(titleCol) ?: c.getString(nameCol) ?: "Video")
                    put("fileName", c.getString(nameCol) ?: "video_$id.mp4")
                    put("folderName", c.getString(folderCol) ?: "Movies")
                    put("mimeType", c.getString(mimeCol) ?: "video/mp4")
                    put("sizeBytes", c.getLong(sizeCol))
                    put("durationSec", c.getLong(durCol) / 1000.0)
                    put("width", c.getInt(wCol))
                    put("height", c.getInt(hCol))
                    put("modifiedAtMs", c.getLong(modCol) * 1000L)
                    put("playUri", "$contentHostPrefix/video/$id")
                    put("contentUri", contentUri.toString())
                    put("thumbnailDataUrl", thumbDataUrl)
                })
            }
        }
        return arr
    }

    private fun queryPhotos(): JSONArray {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Images.Media._ID,
            MediaStore.Images.Media.DISPLAY_NAME,
            MediaStore.Images.Media.BUCKET_DISPLAY_NAME,
            MediaStore.Images.Media.MIME_TYPE,
            MediaStore.Images.Media.SIZE,
            MediaStore.Images.Media.WIDTH,
            MediaStore.Images.Media.HEIGHT,
            MediaStore.Images.Media.DATE_TAKEN,
            MediaStore.Images.Media.DATE_MODIFIED
        )
        activity.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            "${MediaStore.Images.Media.DATE_MODIFIED} DESC"
        )?.use { c ->
            val idCol = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val nameCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME)
            val folderCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.BUCKET_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.MIME_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.SIZE)
            val wCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.WIDTH)
            val hCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.HEIGHT)
            val takenCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_TAKEN)
            val modCol = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_MODIFIED)

            while (c.moveToNext()) {
                val id = c.getLong(idCol)
                val name = c.getString(nameCol) ?: "photo_$id.jpg"
                val contentUri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
                val thumbDataUrl = loadThumbnailBase64(activity, contentUri, 320, 320)
                val takenMs = c.getLong(takenCol).let { if (it > 0) it else c.getLong(modCol) * 1000L }
                arr.put(JSONObject().apply {
                    put("id", id.toString())
                    put("title", name.substringBeforeLast('.'))
                    put("fileName", name)
                    put("folderName", c.getString(folderCol) ?: "Camera")
                    put("mimeType", c.getString(mimeCol) ?: "image/jpeg")
                    put("sizeBytes", c.getLong(sizeCol))
                    put("width", c.getInt(wCol))
                    put("height", c.getInt(hCol))
                    put("takenAtMs", takenMs)
                    put("photoUri", "$contentHostPrefix/photo/$id")
                    put("contentUri", contentUri.toString())
                    put("thumbnailDataUrl", thumbDataUrl)
                })
            }
        }
        return arr
    }

    private fun queryAudio(): JSONArray {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.TITLE,
            MediaStore.Audio.Media.ARTIST,
            MediaStore.Audio.Media.ALBUM,
            MediaStore.Audio.Media.BUCKET_DISPLAY_NAME,
            MediaStore.Audio.Media.MIME_TYPE,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.DATE_MODIFIED
        )
        activity.contentResolver.query(
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            projection,
            "${MediaStore.Audio.Media.IS_MUSIC} != 0 OR ${MediaStore.Audio.Media.DURATION} > 2000",
            null,
            "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"
        )?.use { c ->
            val idCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
            val nameCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)
            val titleCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.TITLE)
            val artistCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.ARTIST)
            val albumCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.ALBUM)
            val folderCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.BUCKET_DISPLAY_NAME)
            val mimeCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.MIME_TYPE)
            val sizeCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
            val durCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
            val modCol = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)

            while (c.moveToNext()) {
                val id = c.getLong(idCol)
                val name = c.getString(nameCol) ?: "audio_$id.mp3"
                val contentUri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
                arr.put(JSONObject().apply {
                    put("id", id.toString())
                    put("title", c.getString(titleCol) ?: name.substringBeforeLast('.'))
                    put("fileName", name)
                    put("artist", c.getString(artistCol) ?: "Unknown Artist")
                    put("album", c.getString(albumCol) ?: "Unknown Album")
                    put("folderName", c.getString(folderCol) ?: "Music")
                    put("mimeType", c.getString(mimeCol) ?: "audio/mpeg")
                    put("sizeBytes", c.getLong(sizeCol))
                    put("durationSec", c.getLong(durCol) / 1000.0)
                    put("modifiedAtMs", c.getLong(modCol) * 1000L)
                    put("playUri", "$contentHostPrefix/audio/$id")
                    put("contentUri", contentUri.toString())
                    put("artworkDataUrl", "")
                })
            }
        }
        return arr
    }

    private fun loadThumbnailBase64(context: Context, uri: Uri, w: Int, h: Int): String {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val bmp = context.contentResolver.loadThumbnail(uri, Size(w, h), null)
                val bos = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 76, bos)
                "data:image/jpeg;base64,${Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP)}"
            } else {
                ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    private fun drawableToIconBase64(drawable: Drawable): String {
        return try {
            val bmp = if (drawable is BitmapDrawable && drawable.bitmap != null) {
                Bitmap.createScaledBitmap(drawable.bitmap, 96, 96, true)
            } else {
                val created = Bitmap.createBitmap(96, 96, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(created)
                drawable.setBounds(0, 0, canvas.width, canvas.height)
                drawable.draw(canvas)
                created
            }
            val bos = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 85, bos)
            "data:image/png;base64,${Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP)}"
        } catch (_: Exception) {
            ""
        }
    }
}
