package com.waqaspos.waqaschat.nearby

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pDevice
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * WAQAS CHAT — Android Wi-Fi Direct Persistent Connection Bridge (`window.WaqasWifiDirectBridge`)
 *
 * - Keeps offline Wi-Fi Direct connections alive until the user manually presses Disconnect.
 * - Persists paired/authorized devices in SharedPreferences (never forgotten automatically).
 * - Automatically rediscovers and reconnects on temporary Wi-Fi drops, screen locks, or range loss.
 * - Handles Android battery optimization exemption requests safely.
 * - Exposes 1 GB streaming file transfers via WaqasNearbyOfflineService (256 KB chunks, ECDH + AES-256-GCM).
 */
class WaqasWifiDirectBridge(
    private val activity: Activity,
    private val webView: WebView
) {
    companion object {
        const val REQ_NEARBY_PERMISSIONS = 4701
        const val REQ_PICK_OFFLINE_FILE = 4702

        private const val PREFS_NAME = "waqas_nearby_paired_prefs"
        private const val KEY_PAIRED_DEVICES = "paired_devices_json"
        private const val KEY_LAST_PEER_ADDRESS = "last_peer_address"
        private const val KEY_LAST_PEER_NAME = "last_peer_name"
        private const val KEY_MANUAL_DISCONNECT = "manual_disconnect_map"

        private const val FAST_RECONNECT_ATTEMPTS = 6
        private const val INITIAL_BACKOFF_MS = 2_000L
        private const val MAX_BACKOFF_MS = 30_000L
    }

    private val prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val manager: WifiP2pManager? by lazy {
        activity.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
    }
    private var channel: WifiP2pManager.Channel? = null
    private var receiver: BroadcastReceiver? = null
    private var isRegistered = false

    @Volatile
    private var connectedPeerAddress: String? = null

    @Volatile
    private var connectedPeerName: String? = null

    @Volatile
    private var groupOwnerIp: String? = null

    @Volatile
    private var currentConnState: String = "waiting_for_device"

    @Volatile
    private var pendingTransferId: String? = null

    @Volatile
    private var reconnectAttempt: Int = 0

    @Volatile
    private var isReconnectScheduled: Boolean = false

    private val discoveredDevices = mutableListOf<WifiP2pDevice>()

    private val reconnectRunnable = Runnable {
        isReconnectScheduled = false
        attemptAutoReconnect()
    }

    init {
        WaqasNearbyOfflineService.stateListener = { json ->
            dispatchEvent("waqas:nearby-native-transfer", json)
        }
        WaqasNearbyOfflineService.connectionHealthListener = { state, reason ->
            handleServiceHealthUpdate(state, reason)
        }
        WaqasNearbyOfflineService.manualDisconnectHandler = {
            handleManualDisconnectFromNotification()
        }
        // Restore remembered peer address on startup (do NOT auto-forget!)
        val lastAddr = prefs.getString(KEY_LAST_PEER_ADDRESS, null)
        if (!lastAddr.isNullOrBlank()) {
            connectedPeerAddress = lastAddr
            connectedPeerName = prefs.getString(KEY_LAST_PEER_NAME, "Nearby Device")
        }
    }

    private fun requiredPermissions(): Array<String> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            arrayOf(
                Manifest.permission.NEARBY_WIFI_DEVICES,
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_ADVERTISE,
            )
        } else {
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }
    }

    private fun hasAllPermissions(): Boolean {
        return requiredPermissions().all {
            ContextCompat.checkSelfPermission(activity, it) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun ensureChannel() {
        if (channel == null) {
            channel = manager?.initialize(activity, activity.mainLooper, null)
        }
    }

    private fun dispatchEvent(eventName: String, detailJson: String) {
        webView.post {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('$eventName',{detail:$detailJson}));",
                null
            )
        }
    }

    private fun emitConnectionStatus(
        state: String,
        deviceAddress: String? = connectedPeerAddress,
        isGroupOwner: Boolean = false,
        reason: String? = null
    ) {
        currentConnState = state
        val payload = JSONObject().apply {
            put("state", state)
            if (!deviceAddress.isNullOrBlank()) put("deviceAddress", deviceAddress)
            put("isGroupOwner", isGroupOwner)
            put("groupOwnerIp", groupOwnerIp ?: "")
            if (!reason.isNullOrBlank()) put("reason", reason)
        }.toString()
        dispatchEvent("waqas:nearby-native-status", payload)
    }

    private fun updateServiceState(state: String, statusText: String? = null) {
        try {
            val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
                action = WaqasNearbyOfflineService.ACTION_UPDATE_CONNECTION_STATE
                putExtra(WaqasNearbyOfflineService.EXTRA_CONN_STATE, state)
                putExtra(WaqasNearbyOfflineService.EXTRA_PEER_NAME, connectedPeerName ?: "Nearby Device")
                if (!statusText.isNullOrBlank()) {
                    putExtra(WaqasNearbyOfflineService.EXTRA_STATUS_TEXT, statusText)
                }
            }
            ContextCompat.startForegroundService(activity, intent)
        } catch (_: Exception) {
            // Safely ignore if OS momentarily blocks background start
        }
    }

    // ---- Paired Device Persistence (never auto-forgotten!) ----

    private fun loadPairedDevices(): JSONArray {
        val raw = prefs.getString(KEY_PAIRED_DEVICES, "[]") ?: "[]"
        return try {
            JSONArray(raw)
        } catch (_: Exception) {
            JSONArray()
        }
    }

    private fun savePairedDevice(address: String, name: String) {
        if (address.isBlank()) return
        val arr = loadPairedDevices()
        val updated = JSONArray()
        var found = false
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optString("deviceAddress") == address) {
                item.put("deviceName", name.ifBlank { item.optString("deviceName", "Nearby Device") })
                item.put("lastConnectedAt", System.currentTimeMillis())
                item.put("manuallyDisconnected", false)
                updated.put(item)
                found = true
            } else {
                updated.put(item)
            }
        }
        if (!found) {
            updated.put(JSONObject().apply {
                put("deviceAddress", address)
                put("deviceName", name.ifBlank { "Nearby Device" })
                put("pairedAt", System.currentTimeMillis())
                put("lastConnectedAt", System.currentTimeMillis())
                put("manuallyDisconnected", false)
            })
        }
        prefs.edit()
            .putString(KEY_PAIRED_DEVICES, updated.toString())
            .putString(KEY_LAST_PEER_ADDRESS, address)
            .putString(KEY_LAST_PEER_NAME, name.ifBlank { "Nearby Device" })
            .apply()
        setManualDisconnectFlag(address, false)
    }

    private fun loadManualDisconnectMap(): JSONObject {
        val raw = prefs.getString(KEY_MANUAL_DISCONNECT, "{}") ?: "{}"
        return try {
            JSONObject(raw)
        } catch (_: Exception) {
            JSONObject()
        }
    }

    private fun isManuallyDisconnected(address: String?): Boolean {
        if (address.isNullOrBlank()) return false
        return loadManualDisconnectMap().optBoolean(address, false)
    }

    private fun setManualDisconnectFlag(address: String?, manual: Boolean) {
        if (address.isNullOrBlank()) return
        val map = loadManualDisconnectMap()
        map.put(address, manual)
        prefs.edit().putString(KEY_MANUAL_DISCONNECT, map.toString()).apply()

        val arr = loadPairedDevices()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optString("deviceAddress") == address) {
                item.put("manuallyDisconnected", manual)
            }
        }
        prefs.edit().putString(KEY_PAIRED_DEVICES, arr.toString()).apply()
    }

    private fun handleServiceHealthUpdate(state: String, reason: String?) {
        if (isManuallyDisconnected(connectedPeerAddress)) return
        when (state) {
            "connected" -> {
                reconnectAttempt = 0
                cancelReconnectTimer()
                emitConnectionStatus("connected", connectedPeerAddress, reason = reason)
            }
            "temporarily_disconnected" -> {
                emitConnectionStatus("temporarily_disconnected", connectedPeerAddress, reason = reason)
                scheduleAutoReconnect()
            }
            "manually_disconnected" -> {
                val addr = connectedPeerAddress
                setManualDisconnectFlag(addr, true)
                cancelReconnectTimer()
                groupOwnerIp = null
                emitConnectionStatus("manually_disconnected", addr, reason = reason)
            }
        }
    }

    private fun handleManualDisconnectFromNotification() {
        val addr = connectedPeerAddress
        setManualDisconnectFlag(addr, true)
        cancelReconnectTimer()
        groupOwnerIp = null
        val ch = channel
        if (ch != null) {
            try {
                manager?.removeGroup(ch, null)
            } catch (_: Exception) { }
        }
        emitConnectionStatus("manually_disconnected", addr, reason = "Disconnected from notification")
    }

    private fun cancelReconnectTimer() {
        if (isReconnectScheduled) {
            mainHandler.removeCallbacks(reconnectRunnable)
            isReconnectScheduled = false
        }
    }

    private fun scheduleAutoReconnect() {
        val addr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null) ?: return
        if (isManuallyDisconnected(addr)) return
        if (isReconnectScheduled) return

        reconnectAttempt += 1
        val state = if (reconnectAttempt <= FAST_RECONNECT_ATTEMPTS) "reconnecting" else "waiting_for_device"
        val label = if (state == "reconnecting") "Reconnecting" else "Waiting for Device"
        emitConnectionStatus(state, addr)
        updateServiceState(state, label)

        val exp = minOf(reconnectAttempt - 1, 5)
        val delay = minOf(INITIAL_BACKOFF_MS * (1L shl exp), MAX_BACKOFF_MS)
        isReconnectScheduled = true
        mainHandler.postDelayed(reconnectRunnable, delay)
    }

    @SuppressLint("MissingPermission")
    private fun attemptAutoReconnect() {
        val addr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null) ?: return
        if (isManuallyDisconnected(addr)) return
        if (!groupOwnerIp.isNullOrBlank()) {
            reconnectAttempt = 0
            return
        }
        val mgr = manager ?: return
        if (!hasAllPermissions()) {
            scheduleAutoReconnect()
            return
        }
        ensureChannel()
        val ch = channel ?: return
        registerReceiver()

        // First trigger peer discovery so the remembered peer becomes visible again after range/Wi-Fi recovery
        mgr.discoverPeers(ch, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                val config = WifiP2pConfig().apply {
                    deviceAddress = addr
                }
                mgr.connect(ch, config, object : WifiP2pManager.ActionListener {
                    override fun onSuccess() {
                        emitConnectionStatus("reconnecting", addr)
                    }

                    override fun onFailure(reason: Int) {
                        scheduleAutoReconnect()
                    }
                })
            }

            override fun onFailure(reason: Int) {
                scheduleAutoReconnect()
            }
        })
    }

    /**
     * Called by MainActivity.onResume() when returning from background or unlocking screen.
     * Never disconnects; re-checks connection state and immediately retries if needed.
     */
    @SuppressLint("MissingPermission")
    fun onAppResumed() {
        val addr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null)
        if (addr.isNullOrBlank()) return
        if (isManuallyDisconnected(addr)) {
            emitConnectionStatus("manually_disconnected", addr)
            return
        }
        if (hasAllPermissions()) {
            ensureChannel()
            registerReceiver()
            val ch = channel
            if (ch != null) {
                manager?.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
                    if (info != null && info.groupFormed) {
                        groupOwnerIp = info.groupOwnerAddress?.hostAddress
                        reconnectAttempt = 0
                        cancelReconnectTimer()
                        emitConnectionStatus("connected", addr, info.isGroupOwner)
                    } else {
                        groupOwnerIp = null
                        attemptAutoReconnect()
                    }
                }
                return
            }
        }
        emitConnectionStatus(currentConnState, addr)
    }

    // ---- JavascriptInterface Methods ----

    @JavascriptInterface
    fun getPlatformInfoJson(): String {
        return JSONObject().apply {
            put("platform", "android")
            put("supportsWifiDirect", manager != null)
            put("supportsNearbyConnections", false)
            put("supportsBleGatt", true)
            put("maxFileBytes", WaqasNearbyOfflineService.MAX_FILE_BYTES)
            put("chunkSizeBytes", WaqasNearbyOfflineService.CHUNK_SIZE_BYTES)
            put("permissionsGranted", hasAllPermissions())
            put("connectedIp", groupOwnerIp ?: JSONObject.NULL)
            put("ignoringBatteryOptimizations", isIgnoringBatteryOptimizations())
            put("connectionState", currentConnState)
        }.toString()
    }

    @JavascriptInterface
    fun getConnectionStateJson(): String {
        return JSONObject().apply {
            put("state", currentConnState)
            put("deviceAddress", connectedPeerAddress ?: JSONObject.NULL)
            put("deviceName", connectedPeerName ?: JSONObject.NULL)
            put("connectedIp", groupOwnerIp ?: JSONObject.NULL)
            put("manuallyDisconnected", isManuallyDisconnected(connectedPeerAddress))
        }.toString()
    }

    @JavascriptInterface
    fun getSavedPairedPeersJson(): String = loadPairedDevices().toString()

    @JavascriptInterface
    fun isIgnoringBatteryOptimizations(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        val pm = activity.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(activity.packageName)
    }

    @SuppressLint("BatteryLife")
    @JavascriptInterface
    fun requestIgnoreBatteryOptimizations(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        if (isIgnoringBatteryOptimizations()) return true
        return try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${activity.packageName}")
            }
            activity.startActivity(intent)
            true
        } catch (_: Exception) {
            try {
                activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    @JavascriptInterface
    fun hasPermissions(): Boolean = hasAllPermissions()

    @JavascriptInterface
    fun requestPermissions(): Boolean {
        if (hasAllPermissions()) return true
        ActivityCompat.requestPermissions(activity, requiredPermissions(), REQ_NEARBY_PERMISSIONS)
        return false
    }

    @JavascriptInterface
    fun startPersistentKeepAlive(): Boolean {
        ensureChannel()
        registerReceiver()
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_START_SERVER
        }
        ContextCompat.startForegroundService(activity, intent)
        return true
    }

    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun startDiscovery(): Boolean {
        val mgr = manager ?: return false
        if (!hasAllPermissions()) {
            requestPermissions()
            return false
        }
        ensureChannel()
        val ch = channel ?: return false
        registerReceiver()

        startPersistentKeepAlive()

        mgr.discoverPeers(ch, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                dispatchEvent("waqas:nearby-native-status", JSONObject().apply {
                    put("state", "discovering")
                }.toString())
            }

            override fun onFailure(reason: Int) {
                dispatchEvent("waqas:nearby-native-status", JSONObject().apply {
                    put("state", "discovery_failed")
                    put("reasonCode", reason)
                }.toString())
            }
        })
        return true
    }

    @JavascriptInterface
    fun stopDiscovery(): Boolean {
        val ch = channel ?: return false
        manager?.stopPeerDiscovery(ch, null)
        return true
    }

    @SuppressLint("MissingPermission")
    @JavascriptInterface
    fun connectWifiDirectPeer(deviceAddress: String): Boolean {
        val mgr = manager ?: return false
        if (!hasAllPermissions()) {
            requestPermissions()
            return false
        }
        ensureChannel()
        val ch = channel ?: return false
        registerReceiver()

        connectedPeerAddress = deviceAddress
        val matchedName = discoveredDevices.firstOrNull { it.deviceAddress == deviceAddress }?.deviceName
            ?: connectedPeerName
            ?: "Nearby Device"
        connectedPeerName = matchedName
        setManualDisconnectFlag(deviceAddress, false)
        savePairedDevice(deviceAddress, matchedName)
        cancelReconnectTimer()
        reconnectAttempt = 0

        val config = WifiP2pConfig().apply {
            this.deviceAddress = deviceAddress
        }
        mgr.connect(ch, config, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                emitConnectionStatus("connecting", deviceAddress)
                updateServiceState("reconnecting", "Reconnecting")
            }

            override fun onFailure(reason: Int) {
                emitConnectionStatus("connect_failed", deviceAddress, reason = "Wi-Fi Direct error $reason")
                scheduleAutoReconnect()
            }
        })
        return true
    }

    @JavascriptInterface
    fun reconnectSavedPeer(deviceAddress: String): Boolean {
        val addr = deviceAddress.ifBlank { prefs.getString(KEY_LAST_PEER_ADDRESS, "") ?: "" }
        if (addr.isBlank()) return false
        connectedPeerAddress = addr
        setManualDisconnectFlag(addr, false)
        reconnectAttempt = 0
        cancelReconnectTimer()
        return connectWifiDirectPeer(addr)
    }

    @JavascriptInterface
    fun disconnectPeer(): Boolean {
        val addr = connectedPeerAddress
        setManualDisconnectFlag(addr, true)
        cancelReconnectTimer()
        reconnectAttempt = 0
        groupOwnerIp = null

        val ch = channel
        if (ch != null) {
            try {
                manager?.removeGroup(ch, null)
            } catch (_: Exception) { }
        }
        updateServiceState("manually_disconnected", "Manually Disconnected")
        emitConnectionStatus("manually_disconnected", addr, reason = "Disconnected manually")
        return true
    }

    @JavascriptInterface
    fun forgetPairedPeer(deviceAddress: String): Boolean {
        val arr = loadPairedDevices()
        val kept = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            if (item.optString("deviceAddress") != deviceAddress) {
                kept.put(item)
            }
        }
        prefs.edit().putString(KEY_PAIRED_DEVICES, kept.toString()).apply()
        if (prefs.getString(KEY_LAST_PEER_ADDRESS, null) == deviceAddress) {
            prefs.edit().remove(KEY_LAST_PEER_ADDRESS).remove(KEY_LAST_PEER_NAME).apply()
            connectedPeerAddress = null
            connectedPeerName = null
        }
        cancelReconnectTimer()
        return true
    }

    @JavascriptInterface
    fun pickAndSendLargeFile(transferId: String): Boolean {
        val ip = groupOwnerIp ?: return false
        pendingTransferId = transferId.ifBlank { "nxfer_${System.currentTimeMillis()}" }
        activity.runOnUiThread {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            @Suppress("DEPRECATION")
            activity.startActivityForResult(intent, REQ_PICK_OFFLINE_FILE)
        }
        return ip.isNotBlank()
    }

    fun onFilePicked(uri: Uri) {
        val ip = groupOwnerIp ?: return
        val tid = pendingTransferId ?: "nxfer_${System.currentTimeMillis()}"
        pendingTransferId = null
        try {
            activity.contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION
            )
        } catch (_: Exception) {
            // Optional persistent grant
        }
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_SEND_FILE
            putExtra(WaqasNearbyOfflineService.EXTRA_TRANSFER_ID, tid)
            putExtra(WaqasNearbyOfflineService.EXTRA_FILE_URI, uri.toString())
            putExtra(WaqasNearbyOfflineService.EXTRA_HOST_IP, ip)
        }
        ContextCompat.startForegroundService(activity, intent)
    }

    @JavascriptInterface
    fun pauseTransfer(transferId: String): Boolean {
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_PAUSE
            putExtra(WaqasNearbyOfflineService.EXTRA_TRANSFER_ID, transferId)
        }
        activity.startService(intent)
        return true
    }

    @JavascriptInterface
    fun resumeTransfer(transferId: String): Boolean {
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_RESUME
            putExtra(WaqasNearbyOfflineService.EXTRA_TRANSFER_ID, transferId)
        }
        ContextCompat.startForegroundService(activity, intent)
        return true
    }

    @JavascriptInterface
    fun cancelTransfer(transferId: String): Boolean {
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_CANCEL
            putExtra(WaqasNearbyOfflineService.EXTRA_TRANSFER_ID, transferId)
        }
        activity.startService(intent)
        return true
    }

    @JavascriptInterface
    fun retryTransfer(transferId: String): Boolean {
        val intent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
            action = WaqasNearbyOfflineService.ACTION_RETRY
            putExtra(WaqasNearbyOfflineService.EXTRA_TRANSFER_ID, transferId)
        }
        ContextCompat.startForegroundService(activity, intent)
        return true
    }

    @JavascriptInterface
    fun getTransferStatusJson(): String = WaqasNearbyOfflineService.latestStatusJson

    @SuppressLint("MissingPermission")
    private fun registerReceiver() {
        if (isRegistered) return
        val filter = IntentFilter().apply {
            addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
        }
        receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                when (intent?.action) {
                    WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION -> {
                        val state = intent.getIntExtra(WifiP2pManager.EXTRA_WIFI_STATE, -1)
                        val addr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null)
                        if (state == WifiP2pManager.WIFI_P2P_STATE_ENABLED) {
                            if (!addr.isNullOrBlank() && !isManuallyDisconnected(addr) && groupOwnerIp.isNullOrBlank()) {
                                attemptAutoReconnect()
                            }
                        } else if (!addr.isNullOrBlank() && !isManuallyDisconnected(addr)) {
                            groupOwnerIp = null
                            emitConnectionStatus("temporarily_disconnected", addr, reason = "Wi-Fi turned off")
                            updateServiceState("temporarily_disconnected", "Temporarily Disconnected")
                        }
                    }
                    WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                        val ch = channel ?: return
                        if (!hasAllPermissions()) return
                        manager?.requestPeers(ch) { peers ->
                            discoveredDevices.clear()
                            discoveredDevices.addAll(peers.deviceList)
                            val arr = JSONArray()
                            discoveredDevices.forEach { d ->
                                arr.put(JSONObject().apply {
                                    put("deviceName", d.deviceName)
                                    put("deviceAddress", d.deviceAddress)
                                    put("status", d.status)
                                })
                            }
                            dispatchEvent("waqas:nearby-native-peers", arr.toString())

                            // Automatically reconnect immediately when a remembered peer re-enters range
                            val targetAddr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null)
                            if (
                                !targetAddr.isNullOrBlank() &&
                                !isManuallyDisconnected(targetAddr) &&
                                groupOwnerIp.isNullOrBlank() &&
                                discoveredDevices.any { it.deviceAddress == targetAddr }
                            ) {
                                connectWifiDirectPeer(targetAddr)
                            }
                        }
                    }
                    WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                        val ch = channel ?: return
                        manager?.requestConnectionInfo(ch) { info: WifiP2pInfo? ->
                            val addr = connectedPeerAddress ?: prefs.getString(KEY_LAST_PEER_ADDRESS, null)
                            if (info != null && info.groupFormed) {
                                groupOwnerIp = info.groupOwnerAddress?.hostAddress
                                reconnectAttempt = 0
                                cancelReconnectTimer()
                                if (!addr.isNullOrBlank()) {
                                    savePairedDevice(addr, connectedPeerName ?: "Nearby Device")
                                }
                                val keepAliveIntent = Intent(activity, WaqasNearbyOfflineService::class.java).apply {
                                    action = WaqasNearbyOfflineService.ACTION_START_CONNECTION_KEEPALIVE
                                    putExtra(WaqasNearbyOfflineService.EXTRA_HOST_IP, groupOwnerIp ?: "")
                                    putExtra(WaqasNearbyOfflineService.EXTRA_IS_GROUP_OWNER, info.isGroupOwner)
                                    putExtra(WaqasNearbyOfflineService.EXTRA_PEER_NAME, connectedPeerName ?: "Nearby Device")
                                }
                                ContextCompat.startForegroundService(activity, keepAliveIntent)
                                emitConnectionStatus("connected", addr, info.isGroupOwner)
                            } else {
                                groupOwnerIp = null
                                if (isManuallyDisconnected(addr)) {
                                    emitConnectionStatus("manually_disconnected", addr)
                                } else if (!addr.isNullOrBlank()) {
                                    // Keep paired peer remembered and start automatic recovery!
                                    emitConnectionStatus("temporarily_disconnected", addr, reason = "Wi-Fi Direct link interrupted")
                                    scheduleAutoReconnect()
                                } else {
                                    emitConnectionStatus("waiting_for_device", null)
                                }
                            }
                        }
                    }
                }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            activity.registerReceiver(receiver, filter)
        }
        isRegistered = true
    }

    fun release() {
        // Detach WebView listeners ONLY; do NOT stop the persistent foreground offline service!
        cancelReconnectTimer()
        WaqasNearbyOfflineService.stateListener = null
        WaqasNearbyOfflineService.connectionHealthListener = null
        if (isRegistered) {
            try {
                activity.unregisterReceiver(receiver)
            } catch (_: Exception) { }
            isRegistered = false
        }
    }
}
