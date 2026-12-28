package com.waqaspos.waqaschat.nearby

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.ParcelUuid
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.*
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@CapacitorPlugin(
    name = "WaqasNearby",
    permissions = [
        Permission(strings = [Manifest.permission.BLUETOOTH_SCAN], alias = "btScan"),
        Permission(strings = [Manifest.permission.BLUETOOTH_CONNECT], alias = "btConnect"),
        Permission(strings = [Manifest.permission.BLUETOOTH_ADVERTISE], alias = "btAdvertise"),
        Permission(strings = [Manifest.permission.NEARBY_WIFI_DEVICES], alias = "nearbyWifi"),
        Permission(strings = [Manifest.permission.ACCESS_FINE_LOCATION], alias = "location"),
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "audio"),
        Permission(strings = [Manifest.permission.CAMERA], alias = "camera"),
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")
    ]
)
class WaqasNearbyPlugin : Plugin() {

    companion object {
        private const val SERVICE_ID = "com.waqaspos.waqaschat.nearby"
        private const val NSD_SERVICE_TYPE = "_waqaschat._tcp."
        private val BLE_SERVICE_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720001")
        private val BLE_IDENTITY_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720002")
        private val BLE_TX_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720003")
        private val BLE_RX_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720004")

        private const val MAX_RECONNECT_ATTEMPTS = 10
        private const val INITIAL_RECONNECT_DELAY_MS = 1500L
        private const val MAX_RECONNECT_DELAY_MS = 30000L
    }

    private data class ActiveOfflineInvitation(
        val inviteId: String,
        val pairingCode: String,
        val hostIdentity: JSONObject,
        val offerSdp: JSONObject,
        val expiresAt: Long,
        @Volatile var status: String = "waiting" // waiting | accepted | rejected | cancelled | used
    )

    private lateinit var connectionsClient: ConnectionsClient
    private var bluetoothManager: BluetoothManager? = null
    private var bluetoothAdapter: BluetoothAdapter? = null
    private var bleScanner: BluetoothLeScanner? = null
    private var bleAdvertiser: BluetoothLeAdvertiser? = null
    private var gattServer: BluetoothGattServer? = null
    private var rxCharacteristic: BluetoothGattCharacteristic? = null

    private var nsdManager: NsdManager? = null
    private var wifiManager: WifiManager? = null
    private var audioManager: AudioManager? = null
    private var previousAudioMode: Int? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private val ioExecutor = Executors.newCachedThreadPool()

    private var localServerSocket: ServerSocket? = null
    private var localServerPort: Int = 0
    @Volatile private var localServerRunning = false
    private var registeredNsdListener: NsdManager.RegistrationListener? = null
    private val activeInvitations = ConcurrentHashMap<String, ActiveOfflineInvitation>()
    private val codeToInviteId = ConcurrentHashMap<String, String>()

    private var localIdentityJson: String = "{}"
    @Volatile private var localEndpointName: String = "WAQAS User|user"
    @Volatile private var isNearbyAdvertising = false
    @Volatile private var isNearbyDiscovering = false
    @Volatile private var isBlePeripheralRunning = false
    @Volatile private var isBleScanning = false

    private val discoveredEndpoints = ConcurrentHashMap<String, JSONObject>()
    private val connectedEndpoints = ConcurrentHashMap<String, String>()
    private val bleConnectedDevices = ConcurrentHashMap<String, BluetoothDevice>()
    private val manualDisconnectPeers = ConcurrentHashMap.newKeySet<String>()
    private val inFlightRequests = ConcurrentHashMap.newKeySet<String>()
    private val pendingReconnectTasks = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val reconnectAttemptCounts = ConcurrentHashMap<String, Int>()
    private val reconnectExecutor = Executors.newSingleThreadScheduledExecutor()
    private var btStateReceiverRegistered = false

    private val bluetoothStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context?, intent: Intent?) {
            if (intent?.action != BluetoothAdapter.ACTION_STATE_CHANGED) return
            val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
            if (state == BluetoothAdapter.STATE_OFF || state == BluetoothAdapter.STATE_TURNING_OFF) {
                // Bluetooth radio was turned off — connection is genuinely impossible until re-enabled.
                cancelAllReconnects()
                val activeNearby = connectedEndpoints.keys.toList()
                val activeBle = bleConnectedDevices.keys.toList()
                connectedEndpoints.clear()
                bleConnectedDevices.clear()
                inFlightRequests.clear()
                isNearbyAdvertising = false
                isNearbyDiscovering = false
                isBlePeripheralRunning = false
                isBleScanning = false
                activeNearby.forEach { peerId ->
                    notifyListeners("connectionStateChanged", JSObject().apply {
                        put("peerId", peerId)
                        put("state", "disconnected")
                        put("transport", "nearby-connections")
                    })
                }
                activeBle.forEach { peerId ->
                    notifyListeners("connectionStateChanged", JSObject().apply {
                        put("peerId", peerId)
                        put("state", "disconnected")
                        put("transport", "ble-gatt")
                    })
                }
                syncConnectionServiceState()
            }
        }
    }

    override fun load() {
        connectionsClient = Nearby.getConnectionsClient(context)
        bluetoothManager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        bluetoothAdapter = bluetoothManager?.adapter
        nsdManager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
        wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        audioManager = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

        WaqasOfflineConnectionService.onManualDisconnectAll = {
            disconnectAllPeersManually()
        }

        if (!btStateReceiverRegistered) {
            try {
                context.applicationContext.registerReceiver(
                    bluetoothStateReceiver,
                    IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)
                )
                btStateReceiverRegistered = true
            } catch (_: Exception) {
            }
        }
    }

    private fun hasActiveConnectionsOrRetries(): Boolean {
        return connectedEndpoints.isNotEmpty() ||
            bleConnectedDevices.isNotEmpty() ||
            pendingReconnectTasks.isNotEmpty()
    }

    private fun syncConnectionServiceState() {
        val connectedCount = connectedEndpoints.size + bleConnectedDevices.size
        val reconnectingCount = pendingReconnectTasks.size
        if (connectedCount <= 0 && reconnectingCount <= 0) {
            WaqasOfflineConnectionService.stop(context.applicationContext)
            return
        }
        val firstPeerId = connectedEndpoints.keys.firstOrNull()
            ?: bleConnectedDevices.keys.firstOrNull()
            ?: pendingReconnectTasks.keys.firstOrNull()
            ?: ""
        val peerName = discoveredEndpoints[firstPeerId]?.optString("displayName").orEmpty()
        WaqasOfflineConnectionService.startOrUpdate(
            context.applicationContext,
            connectedCount,
            reconnectingCount,
            peerName
        )
    }

    private fun computeReconnectDelayMs(attempt: Int): Long {
        val exp = (attempt - 1).coerceIn(0, 6)
        val raw = INITIAL_RECONNECT_DELAY_MS * (1L shl exp)
        return minOf(raw, MAX_RECONNECT_DELAY_MS)
    }

    private fun cancelReconnect(peerId: String) {
        pendingReconnectTasks.remove(peerId)?.cancel(false)
        reconnectAttemptCounts.remove(peerId)
    }

    private fun cancelAllReconnects() {
        pendingReconnectTasks.keys.toList().forEach { cancelReconnect(it) }
    }

    private fun scheduleReconnect(endpointId: String) {
        if (manualDisconnectPeers.contains(endpointId)) return
        if (connectedEndpoints.containsKey(endpointId)) {
            cancelReconnect(endpointId)
            return
        }
        if (bluetoothAdapter?.isEnabled == false) {
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", endpointId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
            syncConnectionServiceState()
            return
        }
        val nextAttempt = (reconnectAttemptCounts[endpointId] ?: 0) + 1
        if (nextAttempt > MAX_RECONNECT_ATTEMPTS) {
            cancelReconnect(endpointId)
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", endpointId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
            syncConnectionServiceState()
            return
        }
        reconnectAttemptCounts[endpointId] = nextAttempt
        pendingReconnectTasks.remove(endpointId)?.cancel(false)

        val delayMs = computeReconnectDelayMs(nextAttempt)
        notifyListeners("connectionStateChanged", JSObject().apply {
            put("peerId", endpointId)
            put("state", "reconnecting")
            put("transport", "nearby-connections")
        })

        val future = reconnectExecutor.schedule({
            pendingReconnectTasks.remove(endpointId)
            if (manualDisconnectPeers.contains(endpointId) || connectedEndpoints.containsKey(endpointId)) {
                syncConnectionServiceState()
                return@schedule
            }
            if (inFlightRequests.contains(endpointId)) {
                syncConnectionServiceState()
                return@schedule
            }
            inFlightRequests.add(endpointId)
            connectionsClient.requestConnection(localEndpointName, endpointId, connectionLifecycleCallback)
                .addOnFailureListener {
                    inFlightRequests.remove(endpointId)
                    if (!manualDisconnectPeers.contains(endpointId) && !connectedEndpoints.containsKey(endpointId)) {
                        scheduleReconnect(endpointId)
                    }
                }
        }, delayMs, TimeUnit.MILLISECONDS)

        pendingReconnectTasks[endpointId] = future
        syncConnectionServiceState()
    }

    @SuppressLint("MissingPermission")
    private fun disconnectAllPeersManually() {
        val nearbyPeers = (connectedEndpoints.keys + pendingReconnectTasks.keys + inFlightRequests).toSet()
        val blePeers = bleConnectedDevices.keys.toList()
        cancelAllReconnects()
        inFlightRequests.clear()

        nearbyPeers.forEach { peerId ->
            manualDisconnectPeers.add(peerId)
            try { connectionsClient.disconnectFromEndpoint(peerId) } catch (_: Exception) {}
            connectedEndpoints.remove(peerId)
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", peerId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
        }

        blePeers.forEach { peerKey ->
            manualDisconnectPeers.add(peerKey)
            bleConnectedDevices.remove(peerKey)?.let { dev ->
                try { gattServer?.cancelConnection(dev) } catch (_: Exception) {}
            }
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", peerKey)
                put("state", "disconnected")
                put("transport", "ble-gatt")
            })
        }

        syncConnectionServiceState()
    }

    @PluginMethod
    fun isBatteryOptimizationIgnored(call: PluginCall) {
        val ignored = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(context.packageName) ?: true
        } else {
            true
        }
        call.resolve(JSObject().put("ignored", ignored))
    }

    @PluginMethod
    fun requestBatteryOptimizationExemption(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                if (pm?.isIgnoringBatteryOptimizations(context.packageName) == false) {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:${context.packageName}")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(intent)
                }
            } catch (_: Exception) {
            }
        }
        call.resolve(JSObject().put("ok", true))
    }

    @PluginMethod
    fun getPlatformInfo(call: PluginCall) {
        val wifiP2pSupported = context.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT)
        val bleSupported = context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
        val ret = JSObject().apply {
            put("platform", "android")
            put("supportsNearbyConnections", true)
            put("supportsWifiDirect", wifiP2pSupported)
            put("supportsMultipeer", false)
            put("supportsBleGatt", bleSupported)
            put("supportsLocalLanSignaling", true)
        }
        call.resolve(ret)
    }

    // =========================================================================
    // ZERO-INTERNET LOCAL WIFI / HOTSPOT SIGNALING + ANDROID NSD (mDNS)
    // =========================================================================

    private fun resolveDeviceLanIpv4(): String? {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            var fallbackIp: String? = null
            while (interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val hostAddress = addr.hostAddress ?: continue
                        val name = iface.name.lowercase()
                        if (name.contains("wlan") || name.contains("ap") || name.contains("softap") || hostAddress.startsWith("192.168.")) {
                            return hostAddress
                        }
                        if (fallbackIp == null) fallbackIp = hostAddress
                    }
                }
            }
            return fallbackIp
        } catch (_: Exception) {
            return null
        }
    }

    private fun ensureLocalSignalingServer(): Int {
        val existing = localServerSocket
        if (existing != null && !existing.isClosed && localServerRunning && localServerPort > 0) {
            return localServerPort
        }
        val socket = ServerSocket(0)
        localServerSocket = socket
        localServerPort = socket.localPort
        localServerRunning = true

        ioExecutor.execute {
            while (localServerRunning && !socket.isClosed) {
                try {
                    val client = socket.accept()
                    ioExecutor.execute { handleLocalHttpClient(client) }
                } catch (_: Exception) {
                    if (!localServerRunning) break
                }
            }
        }
        return localServerPort
    }

    private fun handleLocalHttpClient(client: Socket) {
        client.use { sock ->
            sock.soTimeout = 5000
            val input = BufferedInputStream(sock.getInputStream())
            val reader = BufferedReader(InputStreamReader(input, StandardCharsets.UTF_8))
            val requestLine = reader.readLine() ?: return
            val tokens = requestLine.split(" ")
            if (tokens.size < 2) return
            val method = tokens[0].uppercase()
            val path = tokens[1].substringBefore("?")

            var contentLength = 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                if (line.lowercase().startsWith("content-length:")) {
                    contentLength = line.substringAfter(":").trim().toIntOrNull() ?: 0
                }
            }

            if (method == "OPTIONS") {
                sendHttpJson(sock, 204, "")
                return
            }

            var bodyStr = ""
            if (contentLength in 1..262144) {
                val buf = CharArray(contentLength)
                var readTotal = 0
                while (readTotal < contentLength) {
                    val n = reader.read(buf, readTotal, contentLength - readTotal)
                    if (n <= 0) break
                    readTotal += n
                }
                bodyStr = String(buf, 0, readTotal)
            }

            if (method == "GET" && path.startsWith("/nearby-invite/")) {
                val key = path.removePrefix("/nearby-invite/").trim()
                val inv = resolveActiveInvite(key)
                if (inv == null) {
                    sendHttpJson(sock, 404, JSONObject().apply {
                        put("error", "Offer unavailable. Invalid pairing code or invitation not found.")
                        put("code", "INVITE_NOT_FOUND")
                    }.toString())
                    return
                }
                if (inv.status == "cancelled") {
                    sendHttpJson(sock, 410, JSONObject().apply {
                        put("error", "This invitation was cancelled by the host.")
                        put("code", "INVITE_CANCELLED")
                    }.toString())
                    return
                }
                if (System.currentTimeMillis() > inv.expiresAt) {
                    sendHttpJson(sock, 410, JSONObject().apply {
                        put("error", "This invitation has expired.")
                        put("code", "INVITE_EXPIRED")
                    }.toString())
                    return
                }
                if (inv.status == "accepted" || inv.status == "used") {
                    sendHttpJson(sock, 409, JSONObject().apply {
                        put("error", "This pairing code has already been used.")
                        put("code", "INVITE_ALREADY_USED")
                    }.toString())
                    return
                }
                sendHttpJson(sock, 200, JSONObject().apply {
                    put("ok", true)
                    put("inviteId", inv.inviteId)
                    put("pairingCode", inv.pairingCode)
                    put("expiresAt", inv.expiresAt)
                    put("hostIdentity", inv.hostIdentity)
                    put("offerSdp", inv.offerSdp)
                }.toString())
                return
            }

            if (method == "POST" && path.startsWith("/nearby-invite/") && path.endsWith("/accept")) {
                val key = path.removePrefix("/nearby-invite/").removeSuffix("/accept").trim()
                val inv = resolveActiveInvite(key)
                if (inv == null || inv.status == "cancelled") {
                    sendHttpJson(sock, 410, JSONObject().put("error", "Invitation unavailable or cancelled.").toString())
                    return
                }
                if (System.currentTimeMillis() > inv.expiresAt) {
                    sendHttpJson(sock, 410, JSONObject().put("error", "Invitation expired.").toString())
                    return
                }
                synchronized(inv) {
                    if (inv.status != "waiting") {
                        sendHttpJson(sock, 409, JSONObject().put("error", "Invitation already used.").toString())
                        return
                    }
                    inv.status = "accepted"
                }
                val body = JSONObject(bodyStr.ifBlank { "{}" })
                notifyListeners("invitationAccepted", JSObject().apply {
                    put("inviteId", inv.inviteId)
                    put("pairingCode", inv.pairingCode)
                    put("peerIdentity", JSObject(body.optJSONObject("peerIdentity")?.toString() ?: "{}"))
                    put("answerSdp", JSObject(body.optJSONObject("answerSdp")?.toString() ?: "{}"))
                })
                inv.status = "used"
                sendHttpJson(sock, 200, JSONObject().put("ok", true).put("status", "accepted").toString())
                return
            }

            if (method == "POST" && path.startsWith("/nearby-invite/") && path.endsWith("/reject")) {
                val key = path.removePrefix("/nearby-invite/").removeSuffix("/reject").trim()
                val inv = resolveActiveInvite(key)
                if (inv != null && inv.status == "waiting") {
                    inv.status = "rejected"
                    notifyListeners("invitationRejected", JSObject().put("inviteId", inv.inviteId))
                }
                sendHttpJson(sock, 200, JSONObject().put("ok", true).toString())
                return
            }

            sendHttpJson(sock, 404, JSONObject().put("error", "Not found").toString())
        }
    }

    private fun resolveActiveInvite(key: String): ActiveOfflineInvitation? {
        val clean = key.replace(" ", "").replace("-", "").trim()
        return activeInvitations[key] ?: codeToInviteId[clean]?.let { activeInvitations[it] }
    }

    private fun sendHttpJson(sock: Socket, status: Int, jsonBody: String) {
        val statusText = when (status) {
            200 -> "OK"
            204 -> "No Content"
            404 -> "Not Found"
            409 -> "Conflict"
            410 -> "Gone"
            else -> "Bad Request"
        }
        val bodyBytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 $status $statusText\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
            append("Access-Control-Allow-Headers: Content-Type\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ${bodyBytes.size}\r\n")
            append("Connection: close\r\n\r\n")
        }
        val out = sock.getOutputStream()
        out.write(headers.toByteArray(StandardCharsets.US_ASCII))
        if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
        out.flush()
    }

    private fun unregisterNsdInvitation() {
        val listener = registeredNsdListener ?: return
        try {
            nsdManager?.unregisterService(listener)
        } catch (_: Exception) {
        }
        registeredNsdListener = null
    }

    private fun registerNsdInvitation(pairingCode: String, port: Int) {
        unregisterNsdInvitation()
        val mgr = nsdManager ?: return
        val info = NsdServiceInfo().apply {
            serviceName = "WAQAS-$pairingCode"
            serviceType = NSD_SERVICE_TYPE
            setPort(port)
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {}
            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {}
            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
        }
        registeredNsdListener = listener
        try {
            mgr.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: Exception) {
        }
    }

    @PluginMethod
    fun createOfflineInvitation(call: PluginCall) {
        val inviteId = call.getString("inviteId") ?: run {
            call.reject("inviteId required")
            return
        }
        val pairingCode = call.getString("pairingCode")?.replace(" ", "")?.trim() ?: run {
            call.reject("pairingCode required")
            return
        }
        val hostIdentity = call.getObject("hostIdentity") ?: JSObject()
        val offerSdp = call.getObject("offerSdp") ?: run {
            call.reject("offerSdp required")
            return
        }
        val expiresAt = call.getLong("expiresAt") ?: (System.currentTimeMillis() + 300_000L)

        ioExecutor.execute {
            try {
                val port = ensureLocalSignalingServer()
                val inv = ActiveOfflineInvitation(
                    inviteId = inviteId,
                    pairingCode = pairingCode,
                    hostIdentity = JSONObject(hostIdentity.toString()),
                    offerSdp = JSONObject(offerSdp.toString()),
                    expiresAt = expiresAt
                )
                activeInvitations[inviteId] = inv
                codeToInviteId[pairingCode] = inviteId
                registerNsdInvitation(pairingCode, port)

                val ip = resolveDeviceLanIpv4()
                val localHostUrl = if (ip != null) "http://$ip:$port" else null
                call.resolve(JSObject().apply {
                    put("ok", true)
                    put("ip", ip)
                    put("port", port)
                    put("localHostUrl", localHostUrl)
                })
            } catch (e: Exception) {
                call.reject("Failed to start local offline invitation host: ${e.localizedMessage}")
            }
        }
    }

    @PluginMethod
    fun resolveOfflineInvitation(call: PluginCall) {
        val pairingCode = call.getString("pairingCode")?.replace(" ", "")?.replace("-", "")?.trim() ?: ""
        val inviteId = call.getString("inviteId")?.trim() ?: ""
        val hostHint = call.getString("hostHint")?.trim() ?: ""

        ioExecutor.execute {
            try {
                var targetOrigin = hostHint
                if (targetOrigin.isBlank() && pairingCode.isNotBlank()) {
                    targetOrigin = discoverNsdHostByPairingCode(pairingCode) ?: ""
                }
                if (targetOrigin.isBlank()) {
                    call.reject("Could not locate host device on local Wi-Fi / Hotspot. Make sure both phones are on the same hotspot or Wi-Fi.")
                    return@execute
                }
                val lookupKey = pairingCode.ifBlank { inviteId }
                val url = URL("${targetOrigin.trimEnd('/')}/nearby-invite/$lookupKey")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3500
                    readTimeout = 3500
                    requestMethod = "GET"
                }
                val status = conn.responseCode
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val raw = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() } ?: "{}"
                val parsed = JSONObject(raw)
                if (status !in 200..299) {
                    call.reject(parsed.optString("error", "Offer unavailable ($status)."))
                    return@execute
                }
                val result = JSObject(parsed.toString())
                result.put("resolvedHostOrigin", targetOrigin)
                call.resolve(result)
            } catch (e: Exception) {
                call.reject("Unable to reach host device over local Wi-Fi: ${e.localizedMessage}")
            }
        }
    }

    @PluginMethod
    fun submitOfflineAnswer(call: PluginCall) {
        val pairingCode = call.getString("pairingCode")?.replace(" ", "")?.replace("-", "")?.trim() ?: ""
        val inviteId = call.getString("inviteId")?.trim() ?: ""
        val hostHint = call.getString("hostHint")?.trim() ?: ""
        val peerIdentity = call.getObject("peerIdentity") ?: JSObject()
        val answerSdp = call.getObject("answerSdp") ?: run {
            call.reject("answerSdp required")
            return
        }

        ioExecutor.execute {
            try {
                var targetOrigin = hostHint
                if (targetOrigin.isBlank() && pairingCode.isNotBlank()) {
                    targetOrigin = discoverNsdHostByPairingCode(pairingCode) ?: ""
                }
                if (targetOrigin.isBlank()) {
                    call.reject("Host device address unavailable over local Wi-Fi.")
                    return@execute
                }
                val lookupKey = pairingCode.ifBlank { inviteId }
                val url = URL("${targetOrigin.trimEnd('/')}/nearby-invite/$lookupKey/accept")
                val payload = JSONObject().apply {
                    put("peerIdentity", JSONObject(peerIdentity.toString()))
                    put("answerSdp", JSONObject(answerSdp.toString()))
                }.toString().toByteArray(StandardCharsets.UTF_8)

                val conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3500
                    readTimeout = 3500
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
                conn.outputStream.use { it.write(payload) }
                val status = conn.responseCode
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val raw = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() } ?: "{}"
                val parsed = JSONObject(raw)
                if (status !in 200..299) {
                    call.reject(parsed.optString("error", "Failed to accept connection ($status)."))
                    return@execute
                }
                call.resolve(JSObject(parsed.toString()))
            } catch (e: Exception) {
                call.reject("Failed to deliver connection approval over local Wi-Fi: ${e.localizedMessage}")
            }
        }
    }

    @PluginMethod
    fun cancelOfflineInvitation(call: PluginCall) {
        val inviteId = call.getString("inviteId")?.trim() ?: ""
        val pairingCode = call.getString("pairingCode")?.replace(" ", "")?.trim() ?: ""
        val targetId = inviteId.ifBlank { codeToInviteId[pairingCode] ?: "" }
        activeInvitations[targetId]?.let { inv ->
            inv.status = "cancelled"
            codeToInviteId.remove(inv.pairingCode)
        }
        unregisterNsdInvitation()
        call.resolve(JSObject().put("ok", true))
    }

    private fun discoverNsdHostByPairingCode(pairingCode: String): String? {
        val mgr = nsdManager ?: return null
        val targetName = "WAQAS-$pairingCode"
        val resolvedOrigin = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)

        val lock = try {
            wifiManager?.createMulticastLock("waqas_nsd_lock")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            null
        }

        val discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (serviceInfo.serviceName.equals(targetName, ignoreCase = true)) {
                    mgr.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
                        override fun onServiceResolved(info: NsdServiceInfo) {
                            val host = info.host?.hostAddress ?: return
                            resolvedOrigin.set("http://$host:${info.port}")
                            latch.countDown()
                        }
                    })
                }
            }
            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { latch.countDown() }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }

        try {
            mgr.discoverServices(NSD_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, discoveryListener)
            latch.await(4500, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
        } finally {
            try { mgr.stopServiceDiscovery(discoveryListener) } catch (_: Exception) {}
            try { lock?.let { if (it.isHeld) it.release() } } catch (_: Exception) {}
        }
        return resolvedOrigin.get()
    }

    private fun permPrefs() =
        context.getSharedPreferences("waqas_nearby_perm_prefs", Context.MODE_PRIVATE)

    private fun checkBtPermissionState(): String {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            hasPerm(Manifest.permission.BLUETOOTH_SCAN) &&
                hasPerm(Manifest.permission.BLUETOOTH_CONNECT) &&
                hasPerm(Manifest.permission.BLUETOOTH_ADVERTISE)
        } else {
            hasPerm(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (granted) return "granted"
        return if (permPrefs().getBoolean("requested_once", false)) "denied" else "prompt"
    }

    private fun checkWifiPermissionState(): String {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            hasPerm(Manifest.permission.NEARBY_WIFI_DEVICES)
        } else {
            hasPerm(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (granted) return "granted"
        return if (permPrefs().getBoolean("requested_once", false)) "denied" else "prompt"
    }

    private fun checkSinglePermState(permission: String): String {
        if (hasPerm(permission)) return "granted"
        return if (permPrefs().getBoolean("requested_once", false)) "denied" else "prompt"
    }

    private fun hasPerm(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }

    @PluginMethod
    fun checkPermissions(call: PluginCall) {
        val notifState = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            checkSinglePermState(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            "granted"
        }
        call.resolve(JSObject().apply {
            put("bluetooth", checkBtPermissionState())
            put("nearbyWifi", checkWifiPermissionState())
            put("audio", checkSinglePermState(Manifest.permission.RECORD_AUDIO))
            put("camera", checkSinglePermState(Manifest.permission.CAMERA))
            put("notifications", notifState)
            put("canOpenSettings", true)
        })
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        try {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            call.reject("Could not open Android App Settings: ${e.localizedMessage}")
        }
    }

    @PluginMethod
    fun requestCallPermissions(call: PluginCall) {
        val includeVideo = call.getBoolean("video") ?: false
        val aliases = if (includeVideo) arrayOf("audio", "camera") else arrayOf("audio")
        requestPermissionForAliases(aliases, call, "callPermissionsCallback")
    }

    @PermissionCallback
    private fun callPermissionsCallback(call: PluginCall) {
        val audioGranted = hasPerm(Manifest.permission.RECORD_AUDIO)
        val cameraGranted = hasPerm(Manifest.permission.CAMERA)
        call.resolve(JSObject().apply {
            put("audio", if (audioGranted) "granted" else "denied")
            put("camera", if (cameraGranted) "granted" else "denied")
        })
    }

    @PluginMethod
    fun requestPermissions(call: PluginCall) {
        permPrefs().edit().putBoolean("requested_once", true).apply()
        val aliases = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            aliases.addAll(listOf("btScan", "btConnect", "btAdvertise", "nearbyWifi", "notifications"))
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            aliases.addAll(listOf("btScan", "btConnect", "btAdvertise", "location"))
        } else {
            aliases.add("location")
        }
        aliases.add("camera")
        requestPermissionForAliases(aliases.toTypedArray(), call, "permissionsCallback")
    }

    @PermissionCallback
    private fun permissionsCallback(call: PluginCall) {
        val bt = checkBtPermissionState()
        val wifi = checkWifiPermissionState()
        val cam = checkSinglePermState(Manifest.permission.CAMERA)
        val notif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            checkSinglePermState(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            "granted"
        }
        val msg = when {
            bt == "granted" && wifi == "granted" && cam == "granted" ->
                "Bluetooth, Nearby Wi-Fi, and Camera permissions granted."
            bt == "granted" && wifi == "granted" ->
                "Bluetooth and Nearby Wi-Fi granted. Enable Camera permission for QR scanning."
            else ->
                "Some wireless or camera permissions were denied. Tap Open App Settings to enable them."
        }
        call.resolve(JSObject().apply {
            put("bluetooth", if (bt == "granted") "granted" else "denied")
            put("nearbyWifi", if (wifi == "granted") "granted" else "denied")
            put("camera", if (cam == "granted") "granted" else "denied")
            put("notifications", if (notif == "granted") "granted" else "denied")
            put("canOpenSettings", true)
            put("message", msg)
        })
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun startDiscovery(call: PluginCall) {
        if (checkBtPermissionState() != "granted") {
            call.reject("Bluetooth / Nearby permissions are not granted.")
            return
        }
        val identityObj = call.getObject("identity") ?: JSObject()
        localIdentityJson = identityObj.toString()
        val invisible = call.getBoolean("invisibleMode") ?: false
        val endpointName = "${identityObj.getString("displayName") ?: "WAQAS User"}|${identityObj.getString("username") ?: "user"}"
        localEndpointName = endpointName

        if (!invisible) {
            if (!isNearbyAdvertising) {
                val advOptions = AdvertisingOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build()
                connectionsClient.startAdvertising(endpointName, SERVICE_ID, connectionLifecycleCallback, advOptions)
                    .addOnSuccessListener { isNearbyAdvertising = true }
                    .addOnFailureListener { isNearbyAdvertising = false }
            }
            if (!isBlePeripheralRunning) {
                startBlePeripheral(identityObj)
            }
        } else {
            if (isNearbyAdvertising) {
                connectionsClient.stopAdvertising()
                isNearbyAdvertising = false
            }
            stopBlePeripheral()
        }

        if (isNearbyDiscovering) {
            if (!isBleScanning) startBleScan()
            call.resolve()
            return
        }

        val discOptions = DiscoveryOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build()
        connectionsClient.startDiscovery(SERVICE_ID, endpointDiscoveryCallback, discOptions)
            .addOnSuccessListener {
                isNearbyDiscovering = true
                if (!isBleScanning) startBleScan()
                call.resolve()
            }
            .addOnFailureListener { e ->
                isNearbyDiscovering = false
                call.reject("Failed to start Google Nearby discovery: ${e.localizedMessage}")
            }
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun stopDiscovery(call: PluginCall) {
        if (isNearbyDiscovering) {
            connectionsClient.stopDiscovery()
            isNearbyDiscovering = false
        }
        if (isNearbyAdvertising) {
            connectionsClient.stopAdvertising()
            isNearbyAdvertising = false
        }
        stopBleScan()
        // Keep BLE GATT server alive if any BLE peer is actively connected.
        if (bleConnectedDevices.isEmpty()) {
            stopBlePeripheral()
        }
        call.resolve()
    }

    @PluginMethod
    fun sendConnectionRequest(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        // Prevent duplicate connection requests to already-connected or in-flight peers.
        if (connectedEndpoints.containsKey(peerId) || inFlightRequests.contains(peerId)) {
            call.resolve()
            return
        }
        manualDisconnectPeers.remove(peerId)
        cancelReconnect(peerId)

        val identityObj = call.getObject("identity") ?: JSObject()
        val localName = "${identityObj.getString("displayName") ?: "WAQAS User"}|${identityObj.getString("username") ?: "user"}"
        localEndpointName = localName
        inFlightRequests.add(peerId)
        connectionsClient.requestConnection(localName, peerId, connectionLifecycleCallback)
            .addOnSuccessListener {
                call.resolve()
            }
            .addOnFailureListener { e ->
                inFlightRequests.remove(peerId)
                call.reject("Connection request failed: ${e.localizedMessage}")
            }
    }

    @PluginMethod
    fun acceptConnection(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        manualDisconnectPeers.remove(peerId)
        cancelReconnect(peerId)
        connectionsClient.acceptConnection(peerId, payloadCallback)
            .addOnSuccessListener { call.resolve() }
            .addOnFailureListener { e ->
                inFlightRequests.remove(peerId)
                call.reject("Accept connection failed: ${e.localizedMessage}")
            }
    }

    @PluginMethod
    fun rejectConnection(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        inFlightRequests.remove(peerId)
        connectionsClient.rejectConnection(peerId)
            .addOnSuccessListener { call.resolve() }
            .addOnFailureListener { e -> call.reject("Reject failed: ${e.localizedMessage}") }
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun sendPayload(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        val payloadStr = call.getString("payload") ?: run {
            call.reject("payload required")
            return
        }
        val bytes = payloadStr.toByteArray(StandardCharsets.UTF_8)

        if (connectedEndpoints.containsKey(peerId)) {
            connectionsClient.sendPayload(peerId, Payload.fromBytes(bytes))
                .addOnSuccessListener { call.resolve() }
                .addOnFailureListener { e -> call.reject("Send payload failed: ${e.localizedMessage}") }
            return
        }

        val bleDevice = bleConnectedDevices[peerId]
        val rx = rxCharacteristic
        if (bleDevice != null && rx != null && gattServer != null) {
            val framed = "$payloadStr\n".toByteArray(StandardCharsets.UTF_8)
            var offset = 0
            while (offset < framed.size) {
                val end = minOf(offset + 180, framed.size)
                rx.value = framed.copyOfRange(offset, end)
                gattServer?.notifyCharacteristicChanged(bleDevice, rx, false)
                offset = end
            }
            call.resolve()
            return
        }

        call.reject("Peer is not currently connected on Nearby or BLE.")
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun disconnectPeer(call: PluginCall) {
        val peerId = call.getString("peerId") ?: ""
        if (peerId.isNotEmpty()) {
            manualDisconnectPeers.add(peerId)
            cancelReconnect(peerId)
            inFlightRequests.remove(peerId)
            connectionsClient.disconnectFromEndpoint(peerId)
            connectedEndpoints.remove(peerId)
            bleConnectedDevices.remove(peerId)?.let { dev ->
                try { gattServer?.cancelConnection(dev) } catch (_: Exception) {}
            }
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", peerId)
                put("state", "disconnected")
                put("transport", if (peerId.startsWith("ble_")) "ble-gatt" else "nearby-connections")
            })
            syncConnectionServiceState()
        }
        call.resolve()
    }

    @PluginMethod
    fun reconnectPeer(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        manualDisconnectPeers.remove(peerId)
        cancelReconnect(peerId)
        sendConnectionRequest(call)
    }

    @PluginMethod
    fun setAudioRoute(call: PluginCall) {
        val speaker = call.getBoolean("speaker") ?: true
        val am = audioManager ?: run {
            call.reject("AudioManager unavailable on this device.")
            return
        }
        try {
            if (previousAudioMode == null) {
                previousAudioMode = am.mode
            }
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val targetType = if (speaker) {
                    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                } else {
                    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
                }
                val device = am.availableCommunicationDevices.firstOrNull { it.type == targetType }
                if (device != null) {
                    val ok = am.setCommunicationDevice(device)
                    call.resolve(JSObject().put("ok", ok).put("speaker", speaker))
                    return
                }
                // Fallback if no matching communication device is reported
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = speaker
                call.resolve(JSObject().put("ok", true).put("speaker", speaker))
            } else {
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = speaker
                call.resolve(JSObject().put("ok", true).put("speaker", speaker))
            }
        } catch (e: Exception) {
            call.reject("Failed to switch audio route: ${e.localizedMessage}")
        }
    }

    @PluginMethod
    fun resetAudioRoute(call: PluginCall) {
        resetAudioRouteInternal()
        call.resolve(JSObject().put("ok", true))
    }

    private fun resetAudioRouteInternal() {
        val am = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                am.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = false
            }
            previousAudioMode?.let { am.mode = it }
            previousAudioMode = null
        } catch (_: Exception) {
        }
    }

    override fun handleOnPause() {
        // Never disconnect active offline peers when screen locks or user switches apps.
        super.handleOnPause()
    }

    override fun handleOnStop() {
        // Keep foreground connectedDevice service and Nearby sockets alive in background.
        if (hasActiveConnectionsOrRetries()) {
            syncConnectionServiceState()
        }
        super.handleOnStop()
    }

    override fun handleOnDestroy() {
        resetAudioRouteInternal()
        // Do NOT drop active offline connections during Activity recreation/backgrounding.
        if (!hasActiveConnectionsOrRetries()) {
            unregisterNsdInvitation()
            localServerRunning = false
            try { localServerSocket?.close() } catch (_: Exception) {}
            if (btStateReceiverRegistered) {
                try {
                    context.applicationContext.unregisterReceiver(bluetoothStateReceiver)
                } catch (_: Exception) {
                }
                btStateReceiverRegistered = false
            }
            stopBlePeripheral()
            stopBleScan()
        }
        super.handleOnDestroy()
    }

    private val endpointDiscoveryCallback = object : EndpointDiscoveryCallback() {
        override fun onEndpointFound(endpointId: String, info: DiscoveredEndpointInfo) {
            val parts = info.endpointName.split("|")
            val displayName = parts.getOrNull(0) ?: info.endpointName
            val username = parts.getOrNull(1) ?: "nearby_user"
            discoveredEndpoints[endpointId] = JSONObject().apply {
                put("displayName", displayName)
                put("username", username)
            }
            notifyListeners("peerFound", JSObject().apply {
                put("peerId", endpointId)
                put("deviceName", displayName)
                put("displayName", displayName)
                put("username", username)
                put("platform", "android")
                put("transport", "nearby-connections")
            })
        }

        override fun onEndpointLost(endpointId: String) {
            // CRITICAL: In Google Nearby P2P_CLUSTER, advertising often stops after connecting
            // or during screen lock, firing onEndpointLost on a HEALTHY connected peer.
            // Never mark an active, in-flight, or reconnecting peer as disconnected here.
            if (
                connectedEndpoints.containsKey(endpointId) ||
                inFlightRequests.contains(endpointId) ||
                pendingReconnectTasks.containsKey(endpointId)
            ) {
                return
            }
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", endpointId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
        }
    }

    private val connectionLifecycleCallback = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(endpointId: String, info: ConnectionInfo) {
            // Ignore duplicate initiation if already connected to this exact endpoint.
            if (connectedEndpoints.containsKey(endpointId)) {
                return
            }
            val parts = info.endpointName.split("|")
            val displayName = parts.getOrNull(0) ?: info.endpointName
            val username = parts.getOrNull(1) ?: "nearby_user"
            discoveredEndpoints[endpointId] = JSONObject().apply {
                put("displayName", displayName)
                put("username", username)
            }
            // If we are actively auto-reconnecting to a previously approved peer, accept immediately.
            if (reconnectAttemptCounts.containsKey(endpointId) && !manualDisconnectPeers.contains(endpointId)) {
                connectionsClient.acceptConnection(endpointId, payloadCallback)
                    .addOnFailureListener {
                        inFlightRequests.remove(endpointId)
                        scheduleReconnect(endpointId)
                    }
                return
            }
            notifyListeners("connectionRequested", JSObject().apply {
                put("requestId", endpointId)
                put("peerId", endpointId)
                put("deviceName", displayName)
                put("displayName", displayName)
                put("username", username)
                put("platform", "android")
                put("transport", "nearby-connections")
            })
        }

        override fun onConnectionResult(endpointId: String, result: ConnectionResolution) {
            inFlightRequests.remove(endpointId)
            if (result.status.isSuccess) {
                manualDisconnectPeers.remove(endpointId)
                cancelReconnect(endpointId)
                connectedEndpoints[endpointId] = "nearby-connections"
                notifyListeners("connectionStateChanged", JSObject().apply {
                    put("peerId", endpointId)
                    put("state", "connected")
                    put("transport", "nearby-connections")
                })
                syncConnectionServiceState()
            } else {
                if (reconnectAttemptCounts.containsKey(endpointId) && !manualDisconnectPeers.contains(endpointId)) {
                    scheduleReconnect(endpointId)
                } else {
                    notifyListeners("connectionStateChanged", JSObject().apply {
                        put("peerId", endpointId)
                        put("state", "rejected")
                        put("transport", "nearby-connections")
                    })
                    syncConnectionServiceState()
                }
            }
        }

        override fun onDisconnected(endpointId: String) {
            inFlightRequests.remove(endpointId)
            val wasConnected = connectedEndpoints.remove(endpointId) != null
            if (manualDisconnectPeers.contains(endpointId)) {
                manualDisconnectPeers.remove(endpointId)
                cancelReconnect(endpointId)
                notifyListeners("connectionStateChanged", JSObject().apply {
                    put("peerId", endpointId)
                    put("state", "disconnected")
                    put("transport", "nearby-connections")
                })
                syncConnectionServiceState()
                return
            }
            if (wasConnected || reconnectAttemptCounts.containsKey(endpointId)) {
                // Temporary drop (radio hiccup / brief interference) — keep foreground service alive and auto-reconnect.
                scheduleReconnect(endpointId)
            } else {
                notifyListeners("connectionStateChanged", JSObject().apply {
                    put("peerId", endpointId)
                    put("state", "disconnected")
                    put("transport", "nearby-connections")
                })
                syncConnectionServiceState()
            }
        }
    }

    private val payloadCallback = object : PayloadCallback() {
        override fun onPayloadReceived(endpointId: String, payload: Payload) {
            if (payload.type == Payload.Type.BYTES) {
                val raw = payload.asBytes()?.toString(StandardCharsets.UTF_8) ?: return
                notifyListeners("payloadReceived", JSObject().apply {
                    put("peerId", endpointId)
                    put("payload", raw)
                    put("transport", "nearby-connections")
                })
            }
        }

        override fun onPayloadTransferUpdate(endpointId: String, update: PayloadTransferUpdate) {
            // Delivery status updates handled via explicit wire ACKs
        }
    }

    // Cross-platform BLE GATT Peripheral + Scanner (enables Android <-> iPhone & Web Bluetooth)
    @SuppressLint("MissingPermission")
    private fun startBlePeripheral(identity: JSObject) {
        val manager = bluetoothManager ?: return
        val adapter = bluetoothAdapter ?: return
        if (!adapter.isEnabled) return
        if (isBlePeripheralRunning && gattServer != null) return

        // Close any stale GATT server before opening a fresh one to prevent slot leaks.
        stopBlePeripheral()

        val server = manager.openGattServer(context, object : BluetoothGattServerCallback() {
            override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
                val peerKey = "ble_${device.address}"
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    manualDisconnectPeers.remove(peerKey)
                    bleConnectedDevices[peerKey] = device
                    notifyListeners("connectionStateChanged", JSObject().apply {
                        put("peerId", peerKey)
                        put("state", "connected")
                        put("transport", "ble-gatt")
                    })
                    syncConnectionServiceState()
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    bleConnectedDevices.remove(peerKey)
                    val isManual = manualDisconnectPeers.remove(peerKey)
                    notifyListeners("connectionStateChanged", JSObject().apply {
                        put("peerId", peerKey)
                        put("state", if (isManual) "disconnected" else "reconnecting")
                        put("transport", "ble-gatt")
                    })
                    syncConnectionServiceState()
                }
            }

            override fun onCharacteristicReadRequest(
                device: BluetoothDevice,
                requestId: Int,
                offset: Int,
                characteristic: BluetoothGattCharacteristic
            ) {
                if (characteristic.uuid == BLE_IDENTITY_CHAR_UUID) {
                    val bytes = localIdentityJson.toByteArray(StandardCharsets.UTF_8)
                    val slice = if (offset < bytes.size) bytes.copyOfRange(offset, bytes.size) else ByteArray(0)
                    gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, slice)
                } else {
                    gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_FAILURE, 0, null)
                }
            }

            override fun onCharacteristicWriteRequest(
                device: BluetoothDevice,
                requestId: Int,
                characteristic: BluetoothGattCharacteristic,
                preparedWrite: Boolean,
                responseNeeded: Boolean,
                offset: Int,
                value: ByteArray?
            ) {
                if (characteristic.uuid == BLE_TX_CHAR_UUID && value != null) {
                    val text = String(value, StandardCharsets.UTF_8)
                    notifyListeners("payloadReceived", JSObject().apply {
                        put("peerId", "ble_${device.address}")
                        put("payload", text.trim())
                        put("transport", "ble-gatt")
                    })
                }
                if (responseNeeded) {
                    gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
                }
            }
        })

        val service = BluetoothGattService(BLE_SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        val idChar = BluetoothGattCharacteristic(
            BLE_IDENTITY_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        val txChar = BluetoothGattCharacteristic(
            BLE_TX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )
        val rxChar = BluetoothGattCharacteristic(
            BLE_RX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        service.addCharacteristic(idChar)
        service.addCharacteristic(txChar)
        service.addCharacteristic(rxChar)
        server?.addService(service)
        gattServer = server
        rxCharacteristic = rxChar
        isBlePeripheralRunning = server != null

        bleAdvertiser = adapter.bluetoothLeAdvertiser
        if (bleAdvertiser != null) {
            val settings = AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setConnectable(true)
                .build()
            val data = AdvertiseData.Builder()
                .addServiceUuid(ParcelUuid(BLE_SERVICE_UUID))
                .setIncludeDeviceName(true)
                .build()
            try {
                bleAdvertiser?.startAdvertising(settings, data, advertiseCallback)
            } catch (_: Exception) {
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun stopBlePeripheral() {
        try { bleAdvertiser?.stopAdvertising(advertiseCallback) } catch (_: Exception) {}
        try { gattServer?.close() } catch (_: Exception) {}
        gattServer = null
        rxCharacteristic = null
        isBlePeripheralRunning = false
    }

    @SuppressLint("MissingPermission")
    private fun startBleScan() {
        val adapter = bluetoothAdapter ?: return
        if (!adapter.isEnabled || isBleScanning) return
        bleScanner = adapter.bluetoothLeScanner ?: return
        val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(BLE_SERVICE_UUID)).build()
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        try {
            bleScanner?.startScan(listOf(filter), settings, bleScanCallback)
            isBleScanning = true
        } catch (_: Exception) {
            isBleScanning = false
        }
    }

    @SuppressLint("MissingPermission")
    private fun stopBleScan() {
        if (!isBleScanning) return
        try { bleScanner?.stopScan(bleScanCallback) } catch (_: Exception) {}
        isBleScanning = false
    }

    private val advertiseCallback = object : AdvertiseCallback() {}

    private val bleScanCallback = object : ScanCallback() {
        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val device = result.device ?: return
            val peerKey = "ble_${device.address}"
            notifyListeners("peerFound", JSObject().apply {
                put("peerId", peerKey)
                put("deviceName", device.name ?: "WAQAS BLE Peer")
                put("displayName", device.name ?: "WAQAS BLE Peer")
                put("username", "ble_peer")
                put("platform", "ios")
                put("transport", "ble-gatt")
                put("rssi", result.rssi)
            })
        }
    }
}
