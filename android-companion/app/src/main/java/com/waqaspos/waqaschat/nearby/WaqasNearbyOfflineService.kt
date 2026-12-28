package com.waqaspos.waqaschat.nearby

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import androidx.core.app.NotificationCompat
import com.waqaspos.waqaschat.MainActivity
import com.waqaspos.waqaschat.R
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.spec.ECGenParameterSpec
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * WAQAS CHAT — Native Android Offline Wi-Fi Direct Persistent Connection & Transfer Service
 *
 * Maintains:
 * 1) Continuous offline Wi-Fi Direct keep-alive heartbeat loop (port 47822) — NEVER drops on idle timer.
 *    Persistent notification shows accurate state (Connected, Reconnecting, Temporarily Disconnected,
 *    Waiting for Device, Manually Disconnected) and provides a one-tap manual Disconnect action.
 * 2) Direct Wi-Fi Direct 1 GB streaming file transfer server/client (port 47821, 256 KB chunks, ECDH + AES-256-GCM).
 * 3) Auto-renewing PARTIAL_WAKE_LOCK + WIFI_MODE_FULL_LOW_LATENCY lock (no silent 1-hour expiry).
 */
class WaqasNearbyOfflineService : Service() {

    companion object {
        const val CHANNEL_ID = "waqas_nearby_offline_transfer"
        const val CHANNEL_CONNECTION_ID = "waqas_nearby_persistent_connection"
        const val NOTIFICATION_ID = 4782
        const val CONNECTION_NOTIFICATION_ID = 4783
        const val TRANSFER_PORT = 47821
        const val KEEPALIVE_PORT = 47822
        const val CHUNK_SIZE_BYTES = 256 * 1024 // 256 KB
        const val MAX_FILE_BYTES = 1024L * 1024L * 1024L // 1 GB

        private const val WAKELOCK_SLICE_MS = 30 * 60 * 1000L
        private const val WAKELOCK_RENEW_INTERVAL_MS = 20 * 60 * 1000L
        private const val KEEPALIVE_INTERVAL_MS = 10_000L
        private const val KEEPALIVE_SO_TIMEOUT_MS = 35_000

        const val ACTION_START_SERVER = "com.waqaspos.waqaschat.nearby.START_SERVER"
        const val ACTION_START_CONNECTION_KEEPALIVE = "com.waqaspos.waqaschat.nearby.START_KEEPALIVE"
        const val ACTION_UPDATE_CONNECTION_STATE = "com.waqaspos.waqaschat.nearby.UPDATE_CONN_STATE"
        const val ACTION_MANUAL_DISCONNECT = "com.waqaspos.waqaschat.nearby.MANUAL_DISCONNECT"
        const val ACTION_SEND_FILE = "com.waqaspos.waqaschat.nearby.SEND_FILE"
        const val ACTION_SEND_TEXT = "com.waqaspos.waqaschat.nearby.SEND_TEXT"
        const val ACTION_PAUSE = "com.waqaspos.waqaschat.nearby.PAUSE"
        const val ACTION_RESUME = "com.waqaspos.waqaschat.nearby.RESUME"
        const val ACTION_CANCEL = "com.waqaspos.waqaschat.nearby.CANCEL"
        const val ACTION_RETRY = "com.waqaspos.waqaschat.nearby.RETRY"
        const val ACTION_STOP_ALL = "com.waqaspos.waqaschat.nearby.STOP_ALL"

        const val EXTRA_TRANSFER_ID = "transfer_id"
        const val EXTRA_FILE_URI = "file_uri"
        const val EXTRA_HOST_IP = "host_ip"
        const val EXTRA_IS_GROUP_OWNER = "is_group_owner"
        const val EXTRA_PEER_NAME = "peer_name"
        const val EXTRA_CONN_STATE = "conn_state"
        const val EXTRA_STATUS_TEXT = "status_text"
        const val EXTRA_MESSAGE_JSON = "message_json"

        private const val FRAME_CHUNK: Byte = 1
        private const val FRAME_COMPLETE: Byte = 2
        private const val FRAME_PAUSE: Byte = 3
        private const val FRAME_CANCEL: Byte = 4

        @Volatile
        var stateListener: ((String) -> Unit)? = null

        @Volatile
        var connectionHealthListener: ((String, String?) -> Unit)? = null

        @Volatile
        var incomingMessageListener: ((String) -> Unit)? = null

        @Volatile
        var incomingAckListener: ((String) -> Unit)? = null

        @Volatile
        var manualDisconnectHandler: (() -> Unit)? = null

        @Volatile
        var isPersistentConnectionDesired: Boolean = false

        @Volatile
        var latestConnectionState: String = "waiting_for_device"

        @Volatile
        var latestStatusJson: String = "{}"

        @Volatile
        private var activeControlWriter: BufferedWriter? = null

        private val controlWriteLock = Any()

        /**
         * Sends a real zero-internet text frame over the live Wi-Fi Direct TCP socket.
         * Returns false when no live socket exists (never fakes delivery).
         */
        fun sendOfflineTextNow(rawJson: String): Boolean {
            val writer = activeControlWriter ?: return false
            return try {
                val encoded = Base64.encodeToString(rawJson.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
                synchronized(controlWriteLock) {
                    writer.write("MSG:$encoded\n")
                    writer.flush()
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        private val pausedTransfers = ConcurrentHashMap<String, Boolean>()
        private val cancelledTransfers = ConcurrentHashMap<String, Boolean>()
        private val retryRegistry = ConcurrentHashMap<String, Pair<Uri, String>>()
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newCachedThreadPool()
    private var serverSocket: ServerSocket? = null
    private var keepAliveServerSocket: ServerSocket? = null
    private var activeKeepAliveSocket: Socket? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    @Volatile
    private var isServerRunning = false

    @Volatile
    private var isKeepAliveActive = false

    @Volatile
    private var activePeerName: String = "Nearby Device"

    @Volatile
    private var activeHostIp: String? = null

    @Volatile
    private var isGroupOwner: Boolean = false

    @Volatile
    private var isManuallyDisconnected: Boolean = false

    private val wakeLockRenewRunnable = object : Runnable {
        override fun run() {
            if (!isManuallyDisconnected && (isPersistentConnectionDesired || isKeepAliveActive)) {
                renewWakeLock()
                mainHandler.postDelayed(this, WAKELOCK_RENEW_INTERVAL_MS)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannels()
        acquireLocks()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START_SERVER -> {
                isManuallyDisconnected = false
                isPersistentConnectionDesired = true
                startForeground(
                    CONNECTION_NOTIFICATION_ID,
                    buildConnectionNotification(humanLabelForState(latestConnectionState), activePeerName)
                )
                acquireLocks()
                scheduleWakeLockRenewal()
                startReceiveServer()
                startKeepAliveServer()
            }
            ACTION_START_CONNECTION_KEEPALIVE -> {
                isManuallyDisconnected = false
                isPersistentConnectionDesired = true
                activeHostIp = intent.getStringExtra(EXTRA_HOST_IP)
                isGroupOwner = intent.getBooleanExtra(EXTRA_IS_GROUP_OWNER, false)
                intent.getStringExtra(EXTRA_PEER_NAME)?.takeIf { it.isNotBlank() }?.let {
                    activePeerName = it
                }
                latestConnectionState = "connected"
                startForeground(
                    CONNECTION_NOTIFICATION_ID,
                    buildConnectionNotification("Connected", activePeerName)
                )
                acquireLocks()
                scheduleWakeLockRenewal()
                startReceiveServer()
                startKeepAliveLoop()
            }
            ACTION_UPDATE_CONNECTION_STATE -> {
                val state = intent.getStringExtra(EXTRA_CONN_STATE) ?: "waiting_for_device"
                val peerName = intent.getStringExtra(EXTRA_PEER_NAME)?.takeIf { it.isNotBlank() }
                if (peerName != null) activePeerName = peerName
                val customText = intent.getStringExtra(EXTRA_STATUS_TEXT)
                latestConnectionState = state
                if (state == "manually_disconnected") {
                    isManuallyDisconnected = true
                    isPersistentConnectionDesired = false
                    stopKeepAlive()
                } else {
                    isManuallyDisconnected = false
                    isPersistentConnectionDesired = true
                    acquireLocks()
                    scheduleWakeLockRenewal()
                }
                val label = customText ?: humanLabelForState(state)
                startForeground(
                    CONNECTION_NOTIFICATION_ID,
                    buildConnectionNotification(label, activePeerName)
                )
            }
            ACTION_MANUAL_DISCONNECT -> {
                isManuallyDisconnected = true
                isPersistentConnectionDesired = false
                latestConnectionState = "manually_disconnected"
                stopKeepAlive()
                stopReceiveServer()
                mainHandler.removeCallbacks(wakeLockRenewRunnable)
                manualDisconnectHandler?.invoke()
                releaseLocks()
                updateConnectionNotification("Manually Disconnected", activePeerName)
                stopForeground(STOP_FOREGROUND_DETACH)
                stopSelf()
            }
            ACTION_SEND_FILE -> {
                val transferId = intent.getStringExtra(EXTRA_TRANSFER_ID)
                    ?: "nxfer_${System.currentTimeMillis()}"
                val uriStr = intent.getStringExtra(EXTRA_FILE_URI)
                val hostIp = intent.getStringExtra(EXTRA_HOST_IP)
                if (!uriStr.isNullOrBlank() && !hostIp.isNullOrBlank()) {
                    val fileUri = Uri.parse(uriStr)
                    retryRegistry[transferId] = Pair(fileUri, hostIp)
                    pausedTransfers[transferId] = false
                    cancelledTransfers[transferId] = false
                    acquireLocks()
                    startForeground(
                        CONNECTION_NOTIFICATION_ID,
                        buildConnectionNotification(humanLabelForState(latestConnectionState), activePeerName)
                    )
                    updateTransferNotification("Preparing offline transfer...", 0, true)
                    executor.execute { sendFileStreaming(transferId, fileUri, hostIp) }
                }
            }
            ACTION_SEND_TEXT -> {
                val payload = intent.getStringExtra(EXTRA_MESSAGE_JSON)
                if (!payload.isNullOrBlank()) {
                    executor.execute { sendOfflineTextNow(payload) }
                }
            }
            ACTION_PAUSE -> {
                val id = intent.getStringExtra(EXTRA_TRANSFER_ID) ?: return START_STICKY
                pausedTransfers[id] = true
            }
            ACTION_RESUME -> {
                val id = intent.getStringExtra(EXTRA_TRANSFER_ID) ?: return START_STICKY
                val target = retryRegistry[id]
                if (target != null) {
                    pausedTransfers[id] = false
                    cancelledTransfers[id] = false
                    executor.execute { sendFileStreaming(id, target.first, target.second) }
                }
            }
            ACTION_RETRY -> {
                val id = intent.getStringExtra(EXTRA_TRANSFER_ID) ?: return START_STICKY
                val target = retryRegistry[id]
                if (target != null) {
                    pausedTransfers[id] = false
                    cancelledTransfers[id] = false
                    executor.execute { sendFileStreaming(id, target.first, target.second) }
                }
            }
            ACTION_CANCEL -> {
                val id = intent.getStringExtra(EXTRA_TRANSFER_ID) ?: return START_STICKY
                cancelledTransfers[id] = true
                pausedTransfers[id] = false
            }
            ACTION_STOP_ALL -> {
                isManuallyDisconnected = true
                isPersistentConnectionDesired = false
                stopKeepAlive()
                stopReceiveServer()
                mainHandler.removeCallbacks(wakeLockRenewRunnable)
                releaseLocks()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            null -> {
                // Restarted by START_STICKY after OEM memory kill — restore listeners if not manually disconnected
                if (isPersistentConnectionDesired && !isManuallyDisconnected) {
                    startForeground(
                        CONNECTION_NOTIFICATION_ID,
                        buildConnectionNotification("Waiting for Device", activePeerName)
                    )
                    acquireLocks()
                    scheduleWakeLockRenewal()
                    startReceiveServer()
                    startKeepAliveServer()
                }
            }
        }
        return if (isManuallyDisconnected) START_NOT_STICKY else START_STICKY
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(wakeLockRenewRunnable)
        stopKeepAlive()
        stopReceiveServer()
        releaseLocks()
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(NotificationManager::class.java) ?: return
            val transferChannel = NotificationChannel(
                CHANNEL_ID,
                "WAQAS CHAT Offline Transfers",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows progress for direct Wi-Fi Direct offline file transfers"
                setShowBadge(false)
            }
            val connChannel = NotificationChannel(
                CHANNEL_CONNECTION_ID,
                "WAQAS CHAT Offline Connection",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Maintains persistent offline Nearby Chat connection until manually disconnected"
                setShowBadge(false)
            }
            mgr.createNotificationChannel(transferChannel)
            mgr.createNotificationChannel(connChannel)
        }
    }

    private fun humanLabelForState(state: String): String {
        return when (state) {
            "connected" -> "Connected"
            "reconnecting", "connecting" -> "Reconnecting"
            "temporarily_disconnected" -> "Temporarily Disconnected"
            "waiting_for_device" -> "Waiting for Device"
            "manually_disconnected" -> "Manually Disconnected"
            else -> "Waiting for Device"
        }
    }

    private fun scheduleWakeLockRenewal() {
        mainHandler.removeCallbacks(wakeLockRenewRunnable)
        mainHandler.postDelayed(wakeLockRenewRunnable, WAKELOCK_RENEW_INTERVAL_MS)
    }

    private fun renewWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            if (wakeLock == null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "waqaschat:nearby_persistent").apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.acquire(WAKELOCK_SLICE_MS)
        } catch (_: Exception) {
            // OEM restriction fallback
        }
    }

    private fun acquireLocks() {
        renewWakeLock()
        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            if (wifiLock == null) {
                wifiLock = wm?.createWifiLock(mode, "waqaschat:nearby_wifi")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld != true) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {
            // Keep running safely if lock is restricted by OEM policy
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) { }
        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Exception) { }
        wakeLock = null
        wifiLock = null
    }

    private fun buildConnectionNotification(stateLabel: String, peerName: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPi = PendingIntent.getActivity(
            this,
            10,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val disconnectIntent = Intent(this, WaqasNearbyOfflineService::class.java).apply {
            action = ACTION_MANUAL_DISCONNECT
        }
        val disconnectPi = PendingIntent.getService(
            this,
            11,
            disconnectIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val isManual = stateLabel.equals("Manually Disconnected", ignoreCase = true)
        val builder = NotificationCompat.Builder(this, CHANNEL_CONNECTION_ID)
            .setSmallIcon(R.drawable.ic_media_notif)
            .setContentTitle("WAQAS Nearby · $stateLabel")
            .setContentText(
                if (isManual) "$peerName disconnected manually"
                else "$peerName · Stays connected until you disconnect"
            )
            .setContentIntent(openPi)
            .setOngoing(!isManual)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)

        if (!isManual) {
            builder.addAction(0, "Disconnect", disconnectPi)
        }
        return builder.build()
    }

    private fun updateConnectionNotification(stateLabel: String, peerName: String) {
        val mgr = getSystemService(NotificationManager::class.java) ?: return
        mgr.notify(CONNECTION_NOTIFICATION_ID, buildConnectionNotification(stateLabel, peerName))
    }

    private fun buildTransferNotification(text: String, percent: Int, active: Boolean): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_media_notif)
            .setContentTitle("WAQAS Offline Transfer")
            .setContentText(text)
            .setContentIntent(pi)
            .setOngoing(active)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent.coerceIn(0, 100), false)
            .build()
    }

    private fun updateTransferNotification(text: String, percent: Int, active: Boolean) {
        val mgr = getSystemService(NotificationManager::class.java) ?: return
        mgr.notify(NOTIFICATION_ID, buildTransferNotification(text, percent, active))
    }

    private fun startKeepAliveLoop() {
        isKeepAliveActive = true
        if (isGroupOwner) {
            startKeepAliveServer()
        } else {
            val host = activeHostIp ?: return
            executor.execute { runKeepAliveClient(host) }
        }
    }

    private fun startKeepAliveServer() {
        if (keepAliveServerSocket != null && keepAliveServerSocket?.isClosed == false) return
        executor.execute {
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress(KEEPALIVE_PORT))
                keepAliveServerSocket = ss
                while (!isManuallyDisconnected && !ss.isClosed) {
                    val client = ss.accept()
                    executor.execute { handleKeepAliveSocket(client, isClient = false) }
                }
            } catch (_: Exception) {
                // Socket closed or restarted
            }
        }
    }

    private fun runKeepAliveClient(hostIp: String) {
        while (isKeepAliveActive && !isManuallyDisconnected && isPersistentConnectionDesired) {
            try {
                val socket = Socket()
                socket.tcpNoDelay = true
                socket.keepAlive = true
                socket.soTimeout = KEEPALIVE_SO_TIMEOUT_MS
                socket.connect(InetSocketAddress(hostIp, KEEPALIVE_PORT), 10_000)
                activeKeepAliveSocket = socket
                latestConnectionState = "connected"
                updateConnectionNotification("Connected", activePeerName)
                connectionHealthListener?.invoke("connected", null)
                handleKeepAliveSocket(socket, isClient = true)
            } catch (e: Exception) {
                if (isManuallyDisconnected || !isPersistentConnectionDesired) break
                latestConnectionState = "temporarily_disconnected"
                updateConnectionNotification("Reconnecting", activePeerName)
                connectionHealthListener?.invoke("temporarily_disconnected", e.message)
                try {
                    Thread.sleep(4_000L)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
    }

    private fun handleKeepAliveSocket(socket: Socket, isClient: Boolean) {
        try {
            socket.use { s ->
                s.tcpNoDelay = true
                s.keepAlive = true
                s.soTimeout = KEEPALIVE_SO_TIMEOUT_MS
                val reader = BufferedReader(InputStreamReader(s.getInputStream(), Charsets.UTF_8))
                val writer = BufferedWriter(OutputStreamWriter(s.getOutputStream(), Charsets.UTF_8))
                activeKeepAliveSocket = s
                activeControlWriter = writer

                if (!isClient) {
                    latestConnectionState = "connected"
                    updateConnectionNotification("Connected", activePeerName)
                    connectionHealthListener?.invoke("connected", null)
                }

                var lastPingAt = 0L
                while (!isManuallyDisconnected && !s.isClosed) {
                    val now = System.currentTimeMillis()
                    if (isClient && now - lastPingAt >= KEEPALIVE_INTERVAL_MS) {
                        synchronized(controlWriteLock) {
                            writer.write("PING:$now\n")
                            writer.flush()
                        }
                        lastPingAt = now
                    }
                    if (reader.ready() || !isClient) {
                        val line = reader.readLine() ?: break
                        when {
                            line.startsWith("PING:") -> {
                                synchronized(controlWriteLock) {
                                    writer.write("PONG:${line.removePrefix("PING:")}\n")
                                    writer.flush()
                                }
                            }
                            line.startsWith("MSG:") -> {
                                val b64 = line.removePrefix("MSG:")
                                try {
                                    val decodedJson = String(Base64.decode(b64, Base64.NO_WRAP), Charsets.UTF_8)
                                    incomingMessageListener?.invoke(decodedJson)
                                    val parsed = JSONObject(decodedJson)
                                    val msgId = parsed.optString("id", parsed.optString("messageId", ""))
                                    if (msgId.isNotBlank()) {
                                        synchronized(controlWriteLock) {
                                            writer.write("MSG_ACK:$msgId\n")
                                            writer.flush()
                                        }
                                    }
                                } catch (_: Exception) {
                                    // Malformed frame safely ignored
                                }
                            }
                            line.startsWith("MSG_ACK:") -> {
                                val msgId = line.removePrefix("MSG_ACK:").trim()
                                if (msgId.isNotBlank()) {
                                    incomingAckListener?.invoke(msgId)
                                }
                            }
                            line == "MANUAL_DISCONNECT" -> {
                                isManuallyDisconnected = true
                                isPersistentConnectionDesired = false
                                latestConnectionState = "manually_disconnected"
                                updateConnectionNotification("Manually Disconnected", activePeerName)
                                connectionHealthListener?.invoke("manually_disconnected", "Peer disconnected manually")
                                return
                            }
                        }
                    } else {
                        Thread.sleep(250L)
                    }
                }
            }
        } catch (e: Exception) {
            if (!isManuallyDisconnected && isPersistentConnectionDesired) {
                latestConnectionState = "temporarily_disconnected"
                updateConnectionNotification("Temporarily Disconnected", activePeerName)
                connectionHealthListener?.invoke("temporarily_disconnected", e.message)
            }
        } finally {
            activeControlWriter = null
        }
    }

    private fun stopKeepAlive() {
        isKeepAliveActive = false
        activeControlWriter = null
        try {
            activeKeepAliveSocket?.close()
        } catch (_: Exception) { }
        activeKeepAliveSocket = null
        try {
            keepAliveServerSocket?.close()
        } catch (_: Exception) { }
        keepAliveServerSocket = null
    }

    private fun emitStatus(
        transferId: String,
        direction: String,
        mediaName: String,
        bytesTransferred: Long,
        totalBytes: Long,
        status: String,
        speedBytesPerSec: Long = 0L,
        etaSeconds: Long = 0L,
        sha256Verified: Boolean = false,
        savedPath: String? = null,
        errorReason: String? = null
    ) {
        val percent = if (totalBytes > 0L) {
            ((bytesTransferred * 100L) / totalBytes).toInt().coerceIn(0, 100)
        } else {
            0
        }
        val json = JSONObject().apply {
            put("transferId", transferId)
            put("direction", direction)
            put("mediaName", mediaName)
            put("bytesTransferred", bytesTransferred)
            put("totalBytes", totalBytes)
            put("percent", percent)
            put("speedBytesPerSec", speedBytesPerSec)
            put("etaSeconds", etaSeconds)
            put("status", status)
            put("sha256Verified", sha256Verified)
            put("transport", "wifi-direct")
            if (savedPath != null) put("savedPath", savedPath)
            if (errorReason != null) put("errorReason", errorReason)
            put("updatedAt", System.currentTimeMillis())
        }.toString()
        latestStatusJson = json
        stateListener?.invoke(json)
    }

    private fun startReceiveServer() {
        if (isServerRunning) return
        isServerRunning = true
        executor.execute {
            try {
                val ss = ServerSocket()
                ss.reuseAddress = true
                ss.bind(InetSocketAddress(TRANSFER_PORT))
                serverSocket = ss
                while (isServerRunning && !ss.isClosed) {
                    val client = ss.accept()
                    executor.execute { handleIncomingConnection(client) }
                }
            } catch (_: Exception) {
                isServerRunning = false
            }
        }
    }

    private fun stopReceiveServer() {
        isServerRunning = false
        try {
            serverSocket?.close()
        } catch (_: Exception) { }
        serverSocket = null
    }

    private fun performEcdhKeyAgreement(
        input: DataInputStream,
        output: DataOutputStream
    ): SecretKey {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val myPair = kpg.generateKeyPair()
        val myPubBytes = myPair.public.encoded

        output.writeInt(myPubBytes.size)
        output.write(myPubBytes)
        output.flush()

        val peerLen = input.readInt()
        require(peerLen in 32..256) { "Invalid ECDH peer key size." }
        val peerBytes = ByteArray(peerLen)
        input.readFully(peerBytes)

        val peerKey = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(peerBytes))
        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(myPair.private)
        ka.doPhase(peerKey, true)
        val sharedSecret = ka.generateSecret()
        val keyBytes = MessageDigest.getInstance("SHA-256").digest(sharedSecret)
        return SecretKeySpec(keyBytes, "AES")
    }

    private fun encryptChunk(
        aesKey: SecretKey,
        plain: ByteArray,
        length: Int,
        transferId: String,
        chunkIndex: Long
    ): Pair<ByteArray, ByteArray> {
        val iv = ByteArray(12)
        SecureRandom().nextBytes(iv)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, aesKey, GCMParameterSpec(128, iv))
        cipher.updateAAD("$transferId:$chunkIndex".toByteArray(Charsets.UTF_8))
        val encrypted = cipher.doFinal(plain, 0, length)
        return Pair(iv, encrypted)
    }

    private fun decryptChunk(
        aesKey: SecretKey,
        iv: ByteArray,
        cipherBytes: ByteArray,
        transferId: String,
        chunkIndex: Long
    ): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, aesKey, GCMParameterSpec(128, iv))
        cipher.updateAAD("$transferId:$chunkIndex".toByteArray(Charsets.UTF_8))
        return cipher.doFinal(cipherBytes)
    }

    private fun sanitizeFilename(raw: String?): String {
        val base = (raw ?: "file").replace('\\', '/').substringAfterLast('/')
        val cleaned = base.replace(Regex("[\\u0000-\\u001f\\u007f<>:\"|?*]"), "_")
            .trimStart('.')
            .trim()
            .take(140)
        return if (cleaned.isNotEmpty()) cleaned else "waqas_${System.currentTimeMillis()}"
    }

    private fun resolveFileMeta(uri: Uri): Triple<String, String, Long> {
        var name = "waqas_file_${System.currentTimeMillis()}"
        var size = -1L
        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0) name = cursor.getString(nameIdx) ?: name
                if (sizeIdx >= 0) size = cursor.getLong(sizeIdx)
            }
        }
        val mime = contentResolver.getType(uri) ?: "application/octet-stream"
        return Triple(sanitizeFilename(name), mime, size)
    }

    private fun sendFileStreaming(transferId: String, fileUri: Uri, hostIp: String) {
        val (fileName, mimeType, fileSize) = resolveFileMeta(fileUri)
        if (fileSize <= 0L) {
            emitStatus(
                transferId, "send", fileName, 0L, 0L, "failed",
                errorReason = "Could not read file size."
            )
            return
        }
        if (fileSize > MAX_FILE_BYTES) {
            emitStatus(
                transferId, "send", fileName, 0L, fileSize, "failed",
                errorReason = "File exceeds 1 GB offline transfer limit."
            )
            return
        }

        try {
            Socket().use { socket ->
                socket.tcpNoDelay = true
                socket.soTimeout = 30_000
                socket.connect(InetSocketAddress(hostIp, TRANSFER_PORT), 15_000)

                val input = DataInputStream(BufferedInputStream(socket.getInputStream(), CHUNK_SIZE_BYTES))
                val output = DataOutputStream(BufferedOutputStream(socket.getOutputStream(), CHUNK_SIZE_BYTES))

                val aesKey = performEcdhKeyAgreement(input, output)

                val header = JSONObject().apply {
                    put("transferId", transferId)
                    put("fileName", fileName)
                    put("mimeType", mimeType)
                    put("fileSize", fileSize)
                    put("chunkSize", CHUNK_SIZE_BYTES)
                }.toString().toByteArray(Charsets.UTF_8)
                output.writeInt(header.size)
                output.write(header)
                output.flush()

                val resumeOffset = input.readLong().coerceIn(0L, fileSize)
                val sha = MessageDigest.getInstance("SHA-256")
                val buffer = ByteArray(CHUNK_SIZE_BYTES)
                var sentBytes = 0L
                var chunkIndex = 0L
                val startMs = System.currentTimeMillis()
                var lastEmitMs = 0L

                contentResolver.openInputStream(fileUri)?.use { rawStream ->
                    BufferedInputStream(rawStream, CHUNK_SIZE_BYTES).use { stream ->
                        while (sentBytes < resumeOffset) {
                            val need = minOf(CHUNK_SIZE_BYTES.toLong(), resumeOffset - sentBytes).toInt()
                            val n = stream.read(buffer, 0, need)
                            if (n <= 0) break
                            sha.update(buffer, 0, n)
                            sentBytes += n
                            chunkIndex += 1
                        }

                        while (sentBytes < fileSize) {
                            if (cancelledTransfers[transferId] == true) {
                                output.writeByte(FRAME_CANCEL.toInt())
                                output.flush()
                                emitStatus(transferId, "send", fileName, sentBytes, fileSize, "cancelled")
                                updateTransferNotification("Transfer cancelled", 0, false)
                                return
                            }
                            if (pausedTransfers[transferId] == true) {
                                output.writeByte(FRAME_PAUSE.toInt())
                                output.flush()
                                emitStatus(transferId, "send", fileName, sentBytes, fileSize, "paused")
                                updateTransferNotification("Paused: $fileName", ((sentBytes * 100L) / fileSize).toInt(), false)
                                return
                            }

                            val n = stream.read(buffer)
                            if (n <= 0) break
                            sha.update(buffer, 0, n)

                            val (iv, encrypted) = encryptChunk(aesKey, buffer, n, transferId, chunkIndex)
                            output.writeByte(FRAME_CHUNK.toInt())
                            output.writeLong(chunkIndex)
                            output.writeInt(iv.size)
                            output.write(iv)
                            output.writeInt(encrypted.size)
                            output.write(encrypted)

                            sentBytes += n
                            chunkIndex += 1

                            val now = System.currentTimeMillis()
                            if (now - lastEmitMs >= 250L || sentBytes == fileSize) {
                                output.flush()
                                lastEmitMs = now
                                val elapsedSec = maxOf(0.1, (now - startMs) / 1000.0)
                                val sessionBytes = maxOf(0L, sentBytes - resumeOffset)
                                val speed = (sessionBytes / elapsedSec).toLong()
                                val eta = if (speed > 0L) (fileSize - sentBytes) / speed else 0L
                                val pct = ((sentBytes * 100L) / fileSize).toInt().coerceIn(0, 99)
                                emitStatus(transferId, "send", fileName, sentBytes, fileSize, "transferring", speed, eta)
                                updateTransferNotification("Sending $fileName ($pct%)", pct, true)
                            }
                        }
                    }
                } ?: throw IllegalStateException("Cannot open selected file.")

                val digestHex = sha.digest().joinToString("") { "%02x".format(it) }
                val digestBytes = digestHex.toByteArray(Charsets.UTF_8)
                output.writeByte(FRAME_COMPLETE.toInt())
                output.writeInt(digestBytes.size)
                output.write(digestBytes)
                output.flush()

                val verified = input.readBoolean()
                if (verified) {
                    emitStatus(
                        transferId, "send", fileName, fileSize, fileSize, "completed",
                        sha256Verified = true
                    )
                    updateTransferNotification("Sent $fileName (Verified)", 100, false)
                    retryRegistry.remove(transferId)
                } else {
                    emitStatus(
                        transferId, "send", fileName, sentBytes, fileSize, "failed",
                        errorReason = "Receiver SHA-256 verification failed."
                    )
                    updateTransferNotification("Verification failed: $fileName", 0, false)
                }
            }
        } catch (e: Exception) {
            emitStatus(
                transferId, "send", fileName, 0L, fileSize, "failed",
                errorReason = e.message ?: "Offline Wi-Fi Direct transfer interrupted. Tap Retry."
            )
            updateTransferNotification("Transfer paused/failed: $fileName", 0, false)
        }
    }

    private fun handleIncomingConnection(socket: Socket) {
        var transferId = "rx_${System.currentTimeMillis()}"
        var fileName = "received_file"
        var fileSize = 0L
        try {
            socket.use { s ->
                s.tcpNoDelay = true
                s.soTimeout = 30_000
                val input = DataInputStream(BufferedInputStream(s.getInputStream(), CHUNK_SIZE_BYTES))
                val output = DataOutputStream(BufferedOutputStream(s.getOutputStream(), CHUNK_SIZE_BYTES))

                val aesKey = performEcdhKeyAgreement(input, output)

                val headerLen = input.readInt()
                require(headerLen in 2..8192) { "Invalid header length." }
                val headerBytes = ByteArray(headerLen)
                input.readFully(headerBytes)
                val header = JSONObject(String(headerBytes, Charsets.UTF_8))

                transferId = header.getString("transferId").replace(Regex("[^A-Za-z0-9_-]"), "")
                fileName = sanitizeFilename(header.getString("fileName"))
                val mimeType = header.optString("mimeType", "application/octet-stream")
                fileSize = header.getLong("fileSize")
                require(fileSize in 1..MAX_FILE_BYTES) { "File exceeds 1 GB limit." }

                val partDir = File(filesDir, "nearby_parts").apply { mkdirs() }
                val partFile = File(partDir, "$transferId.part")
                val existingBytes = if (partFile.exists()) partFile.length().coerceIn(0L, fileSize) else 0L

                output.writeLong(existingBytes)
                output.flush()

                var receivedBytes = existingBytes
                val startMs = System.currentTimeMillis()
                var lastEmitMs = 0L
                val sha = MessageDigest.getInstance("SHA-256")

                FileOutputStream(partFile, existingBytes > 0L).use { rawOut ->
                    BufferedOutputStream(rawOut, CHUNK_SIZE_BYTES).use { out ->
                        while (true) {
                            val frameType = input.readByte()
                            if (frameType == FRAME_CANCEL) {
                                out.flush()
                                partFile.delete()
                                emitStatus(transferId, "receive", fileName, receivedBytes, fileSize, "cancelled")
                                updateTransferNotification("Transfer cancelled", 0, false)
                                return
                            }
                            if (frameType == FRAME_PAUSE) {
                                out.flush()
                                emitStatus(transferId, "receive", fileName, receivedBytes, fileSize, "paused")
                                updateTransferNotification("Paused: $fileName", ((receivedBytes * 100L) / fileSize).toInt(), false)
                                return
                            }
                            if (frameType == FRAME_COMPLETE) {
                                out.flush()
                                break
                            }
                            require(frameType == FRAME_CHUNK) { "Unknown frame type." }

                            val chunkIndex = input.readLong()
                            val ivLen = input.readInt()
                            require(ivLen == 12) { "Invalid IV length." }
                            val iv = ByteArray(ivLen)
                            input.readFully(iv)
                            val cipherLen = input.readInt()
                            require(cipherLen in 16..(CHUNK_SIZE_BYTES + 128)) { "Invalid chunk length." }
                            val cipherBytes = ByteArray(cipherLen)
                            input.readFully(cipherBytes)

                            val plain = decryptChunk(aesKey, iv, cipherBytes, transferId, chunkIndex)
                            out.write(plain)
                            receivedBytes += plain.size

                            val now = System.currentTimeMillis()
                            if (now - lastEmitMs >= 250L || receivedBytes == fileSize) {
                                lastEmitMs = now
                                val elapsedSec = maxOf(0.1, (now - startMs) / 1000.0)
                                val sessionBytes = maxOf(0L, receivedBytes - existingBytes)
                                val speed = (sessionBytes / elapsedSec).toLong()
                                val eta = if (speed > 0L) (fileSize - receivedBytes) / speed else 0L
                                val pct = ((receivedBytes * 100L) / fileSize).toInt().coerceIn(0, 99)
                                emitStatus(transferId, "receive", fileName, receivedBytes, fileSize, "transferring", speed, eta)
                                updateTransferNotification("Receiving $fileName ($pct%)", pct, true)
                            }
                        }
                    }
                }

                val expectedLen = input.readInt()
                val expectedBytes = ByteArray(expectedLen)
                input.readFully(expectedBytes)
                val expectedHex = String(expectedBytes, Charsets.UTF_8)

                val buf = ByteArray(CHUNK_SIZE_BYTES)
                FileInputStream(partFile).use { fis ->
                    BufferedInputStream(fis, CHUNK_SIZE_BYTES).use { bis ->
                        while (true) {
                            val n = bis.read(buf)
                            if (n <= 0) break
                            sha.update(buf, 0, n)
                        }
                    }
                }
                val actualHex = sha.digest().joinToString("") { "%02x".format(it) }
                val ok = (actualHex == expectedHex && partFile.length() == fileSize)
                output.writeBoolean(ok)
                output.flush()

                if (!ok) {
                    emitStatus(
                        transferId, "receive", fileName, receivedBytes, fileSize, "failed",
                        sha256Verified = false,
                        errorReason = "SHA-256 verification failed on received file."
                    )
                    partFile.delete()
                    return
                }

                val savedPath = commitToDownloads(partFile, fileName, mimeType)
                partFile.delete()
                emitStatus(
                    transferId, "receive", fileName, fileSize, fileSize, "completed",
                    sha256Verified = true,
                    savedPath = savedPath
                )
                updateTransferNotification("Saved $fileName", 100, false)
            }
        } catch (e: Exception) {
            emitStatus(
                transferId, "receive", fileName, 0L, fileSize, "failed",
                errorReason = e.message ?: "Offline receive interrupted. Reconnect to resume."
            )
        }
    }

    private fun commitToDownloads(partFile: File, fileName: String, mimeType: String): String {
        val buf = ByteArray(CHUNK_SIZE_BYTES)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/WAQAS_CHAT_NEARBY")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Could not create destination file in Downloads.")
            contentResolver.openOutputStream(uri)?.use { out ->
                FileInputStream(partFile).use { fis ->
                    BufferedInputStream(fis, CHUNK_SIZE_BYTES).use { bis ->
                        while (true) {
                            val n = bis.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                        }
                    }
                }
            }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            contentResolver.update(uri, values, null, null)
            return "Downloads/WAQAS_CHAT_NEARBY/$fileName"
        } else {
            @Suppress("DEPRECATION")
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "WAQAS_CHAT_NEARBY"
            ).apply { mkdirs() }
            val dest = File(dir, fileName)
            FileInputStream(partFile).use { fis ->
                FileOutputStream(dest).use { fos ->
                    while (true) {
                        val n = fis.read(buf)
                        if (n <= 0) break
                        fos.write(buf, 0, n)
                    }
                }
            }
            return dest.absolutePath
        }
    }
}
