package com.waqaspos.waqaschat.nearby

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.ParcelUuid
import androidx.core.content.ContextCompat
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.*
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@CapacitorPlugin(
    name = "WaqasNearby",
    permissions = [
        Permission(strings = [Manifest.permission.BLUETOOTH_SCAN], alias = "btScan"),
        Permission(strings = [Manifest.permission.BLUETOOTH_CONNECT], alias = "btConnect"),
        Permission(strings = [Manifest.permission.BLUETOOTH_ADVERTISE], alias = "btAdvertise"),
        Permission(strings = [Manifest.permission.NEARBY_WIFI_DEVICES], alias = "nearbyWifi"),
        Permission(strings = [Manifest.permission.ACCESS_FINE_LOCATION], alias = "location")
    ]
)
class WaqasNearbyPlugin : Plugin() {

    companion object {
        private const val SERVICE_ID = "com.waqaspos.waqaschat.nearby"
        private val BLE_SERVICE_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720001")
        private val BLE_IDENTITY_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720002")
        private val BLE_TX_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720003")
        private val BLE_RX_CHAR_UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720004")
    }

    private lateinit var connectionsClient: ConnectionsClient
    private var bluetoothManager: BluetoothManager? = null
    private var bluetoothAdapter: BluetoothAdapter? = null
    private var bleScanner: BluetoothLeScanner? = null
    private var bleAdvertiser: BluetoothLeAdvertiser? = null
    private var gattServer: BluetoothGattServer? = null
    private var rxCharacteristic: BluetoothGattCharacteristic? = null

    private var localIdentityJson: String = "{}"
    private val discoveredEndpoints = ConcurrentHashMap<String, JSONObject>()
    private val connectedEndpoints = ConcurrentHashMap<String, String>()
    private val bleConnectedDevices = ConcurrentHashMap<String, BluetoothDevice>()

    override fun load() {
        connectionsClient = Nearby.getConnectionsClient(context)
        bluetoothManager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        bluetoothAdapter = bluetoothManager?.adapter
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
        }
        call.resolve(ret)
    }

    private fun checkBtPermissionState(): String {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            hasPerm(Manifest.permission.BLUETOOTH_SCAN) &&
                hasPerm(Manifest.permission.BLUETOOTH_CONNECT) &&
                hasPerm(Manifest.permission.BLUETOOTH_ADVERTISE)
        } else {
            hasPerm(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        return if (granted) "granted" else "prompt"
    }

    private fun checkWifiPermissionState(): String {
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            hasPerm(Manifest.permission.NEARBY_WIFI_DEVICES)
        } else {
            hasPerm(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        return if (granted) "granted" else "prompt"
    }

    private fun hasPerm(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    }

    @PluginMethod
    fun checkPermissions(call: PluginCall) {
        call.resolve(JSObject().apply {
            put("bluetooth", checkBtPermissionState())
            put("nearbyWifi", checkWifiPermissionState())
        })
    }

    @PluginMethod
    fun requestPermissions(call: PluginCall) {
        val aliases = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            aliases.addAll(listOf("btScan", "btConnect", "btAdvertise"))
        } else {
            aliases.add("location")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            aliases.add("nearbyWifi")
        }
        requestPermissionForAliases(aliases.toTypedArray(), call, "permissionsCallback")
    }

    @PermissionCallback
    private fun permissionsCallback(call: PluginCall) {
        val bt = checkBtPermissionState()
        val wifi = checkWifiPermissionState()
        val msg = if (bt == "granted" && wifi == "granted") {
            "Bluetooth and Nearby Wi-Fi permissions granted."
        } else {
            "Some wireless permissions were denied. Enable Bluetooth and Nearby Devices in Android Settings."
        }
        call.resolve(JSObject().apply {
            put("bluetooth", if (bt == "granted") "granted" else "denied")
            put("nearbyWifi", if (wifi == "granted") "granted" else "denied")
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

        if (!invisible) {
            val advOptions = AdvertisingOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build()
            connectionsClient.startAdvertising(endpointName, SERVICE_ID, connectionLifecycleCallback, advOptions)
            startBlePeripheral(identityObj)
        } else {
            connectionsClient.stopAdvertising()
            stopBlePeripheral()
        }

        val discOptions = DiscoveryOptions.Builder().setStrategy(Strategy.P2P_CLUSTER).build()
        connectionsClient.startDiscovery(SERVICE_ID, endpointDiscoveryCallback, discOptions)
            .addOnSuccessListener {
                startBleScan()
                call.resolve()
            }
            .addOnFailureListener { e ->
                call.reject("Failed to start Google Nearby discovery: ${e.localizedMessage}")
            }
    }

    @SuppressLint("MissingPermission")
    @PluginMethod
    fun stopDiscovery(call: PluginCall) {
        connectionsClient.stopDiscovery()
        connectionsClient.stopAdvertising()
        stopBleScan()
        stopBlePeripheral()
        call.resolve()
    }

    @PluginMethod
    fun sendConnectionRequest(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        val identityObj = call.getObject("identity") ?: JSObject()
        val localName = "${identityObj.getString("displayName") ?: "WAQAS User"}|${identityObj.getString("username") ?: "user"}"
        connectionsClient.requestConnection(localName, peerId, connectionLifecycleCallback)
            .addOnSuccessListener { call.resolve() }
            .addOnFailureListener { e -> call.reject("Connection request failed: ${e.localizedMessage}") }
    }

    @PluginMethod
    fun acceptConnection(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
        connectionsClient.acceptConnection(peerId, payloadCallback)
            .addOnSuccessListener { call.resolve() }
            .addOnFailureListener { e -> call.reject("Accept connection failed: ${e.localizedMessage}") }
    }

    @PluginMethod
    fun rejectConnection(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run {
            call.reject("peerId required")
            return
        }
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
            connectionsClient.disconnectFromEndpoint(peerId)
            connectedEndpoints.remove(peerId)
            bleConnectedDevices.remove(peerId)
        }
        call.resolve()
    }

    @PluginMethod
    fun reconnectPeer(call: PluginCall) {
        sendConnectionRequest(call)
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
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", endpointId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
        }
    }

    private val connectionLifecycleCallback = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(endpointId: String, info: ConnectionInfo) {
            val parts = info.endpointName.split("|")
            val displayName = parts.getOrNull(0) ?: info.endpointName
            val username = parts.getOrNull(1) ?: "nearby_user"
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
            if (result.status.isSuccess) {
                connectedEndpoints[endpointId] = "nearby-connections"
                notifyListeners("connectionStateChanged", JSObject().apply {
                    put("peerId", endpointId)
                    put("state", "connected")
                    put("transport", "nearby-connections")
                })
            } else {
                notifyListeners("connectionStateChanged", JSObject().apply {
                    put("peerId", endpointId)
                    put("state", "rejected")
                    put("transport", "nearby-connections")
                })
            }
        }

        override fun onDisconnected(endpointId: String) {
            connectedEndpoints.remove(endpointId)
            notifyListeners("connectionStateChanged", JSObject().apply {
                put("peerId", endpointId)
                put("state", "disconnected")
                put("transport", "nearby-connections")
            })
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

        val server = manager.openGattServer(context, object : BluetoothGattServerCallback() {
            override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
                val peerKey = "ble_${device.address}"
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    bleConnectedDevices[peerKey] = device
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    bleConnectedDevices.remove(peerKey)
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

        bleAdvertiser = adapter.bluetoothLeAdvertiser
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setConnectable(true)
            .build()
        val data = AdvertiseData.Builder()
            .addServiceUuid(ParcelUuid(BLE_SERVICE_UUID))
            .setIncludeDeviceName(true)
            .build()
        bleAdvertiser?.startAdvertising(settings, data, advertiseCallback)
    }

    @SuppressLint("MissingPermission")
    private fun stopBlePeripheral() {
        bleAdvertiser?.stopAdvertising(advertiseCallback)
        gattServer?.close()
        gattServer = null
    }

    @SuppressLint("MissingPermission")
    private fun startBleScan() {
        val adapter = bluetoothAdapter ?: return
        if (!adapter.isEnabled) return
        bleScanner = adapter.bluetoothLeScanner
        val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(BLE_SERVICE_UUID)).build()
        val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build()
        bleScanner?.startScan(listOf(filter), settings, bleScanCallback)
    }

    @SuppressLint("MissingPermission")
    private fun stopBleScan() {
        bleScanner?.stopScan(bleScanCallback)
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
