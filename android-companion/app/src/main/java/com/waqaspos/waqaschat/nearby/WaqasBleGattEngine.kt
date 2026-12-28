package com.waqaspos.waqaschat.nearby

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * WAQAS CHAT — Real Native Android Bluetooth Low Energy (BLE) Discovery & GATT Chat Engine
 *
 * Uses the exact same 128-bit UUIDs as src/lib/nearbyProtocol.ts so Android <-> Android
 * and Android <-> Chromium Web Bluetooth peers discover and exchange real offline messages
 * with zero internet required.
 *
 * Never fakes discovered peers or connection state.
 */
class WaqasBleGattEngine(
    private val context: Context,
    private val onPeerDiscovered: (deviceAddress: String, deviceName: String, rssi: Int) -> Unit,
    private val onConnectionStateChanged: (deviceAddress: String, deviceName: String, state: String, reason: String?) -> Unit,
    private val onMessageReceived: (deviceAddress: String, messageJson: String) -> Unit,
    private val onMessageAck: (deviceAddress: String, messageId: String) -> Unit
) {
    companion object {
        val SERVICE_UUID: UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720001")
        val IDENTITY_CHAR_UUID: UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720002")
        val TX_CHAR_UUID: UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720003")
        val RX_CHAR_UUID: UUID = UUID.fromString("77617161-7363-6861-742d-6e6561720004")
        val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        private const val DEFAULT_MTU_PAYLOAD = 18
        private const val REQUESTED_MTU = 512
        private const val RECONNECT_BASE_MS = 2_500L
        private const val RECONNECT_MAX_MS = 30_000L
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val bluetoothManager: BluetoothManager? by lazy {
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    }
    private val adapter: BluetoothAdapter?
        get() = bluetoothManager?.adapter

    private var scanner: BluetoothLeScanner? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var gattServer: BluetoothGattServer? = null
    private var txCharacteristic: BluetoothGattCharacteristic? = null

    private var isScanning = false
    private var isAdvertising = false
    private var localIdentityJson: String = JSONObject().apply {
        put("deviceName", Build.MODEL ?: "Android Device")
        put("platform", "android")
    }.toString()

    // Connected GATT client sessions (when this phone acts as Central)
    private val clientGatts = ConcurrentHashMap<String, BluetoothGatt>()
    private val clientRxChars = ConcurrentHashMap<String, BluetoothGattCharacteristic>()
    private val peerNames = ConcurrentHashMap<String, String>()
    private val peerMtus = ConcurrentHashMap<String, Int>()
    private val rxBuffers = ConcurrentHashMap<String, StringBuilder>()

    // Connected central devices subscribed to our GATT Server (when this phone acts as Peripheral)
    private val serverSubscribedDevices = ConcurrentHashMap<String, BluetoothDevice>()

    // Track manually disconnected peers so we auto-reconnect only when unexpected
    private val manualDisconnects = ConcurrentHashMap<String, Boolean>()
    private val reconnectAttempts = ConcurrentHashMap<String, Int>()

    // ---- Hardware & Permission Probing (100% real, never faked) ----

    fun isBleHardwareSupported(): Boolean {
        val hasFeature = context.packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH_LE)
        return hasFeature && adapter != null
    }

    fun isBluetoothEnabled(): Boolean {
        return try {
            adapter?.isEnabled == true
        } catch (_: SecurityException) {
            false
        }
    }

    fun isPeripheralAdvertisingSupported(): Boolean {
        return try {
            adapter?.isMultipleAdvertisementSupported == true && adapter?.bluetoothLeAdvertiser != null
        } catch (_: SecurityException) {
            false
        }
    }

    fun hasScanPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        }
    }

    fun hasConnectPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun hasAdvertisePermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADVERTISE) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun setLocalIdentity(identityJson: String) {
        if (identityJson.isNotBlank()) {
            localIdentityJson = identityJson
        }
    }

    fun isPeerConnected(deviceAddress: String): Boolean {
        return clientRxChars.containsKey(deviceAddress) || serverSubscribedDevices.containsKey(deviceAddress)
    }

    fun getHardwareStatus(): JSONObject {
        return JSONObject().apply {
            put("bluetoothSupported", isBleHardwareSupported())
            put("bluetoothEnabled", isBluetoothEnabled())
            put("blePeripheralSupported", isPeripheralAdvertisingSupported())
            put("isScanning", isScanning)
            put("isAdvertising", isAdvertising)
            put("connectedPeersCount", (clientRxChars.keys + serverSubscribedDevices.keys).toSet().size)
        }
    }

    // ---- Start / Stop Discovery (Scan + Advertise + GATT Server) ----

    @SuppressLint("MissingPermission")
    fun startDiscoveryAndAdvertising(): Boolean {
        val btAdapter = adapter ?: return false
        if (!isBleHardwareSupported() || !isBluetoothEnabled()) return false

        var startedAny = false
        if (hasConnectPermission()) {
            ensureGattServer()
            startedAny = true
        }
        if (hasAdvertisePermission() && hasConnectPermission()) {
            startAdvertising(btAdapter)
            startedAny = true
        }
        if (hasScanPermission()) {
            startScanning(btAdapter)
            startedAny = true
        }
        return startedAny
    }

    @SuppressLint("MissingPermission")
    private fun startScanning(btAdapter: BluetoothAdapter) {
        if (isScanning) return
        val leScanner = btAdapter.bluetoothLeScanner ?: return
        scanner = leScanner

        val filter = ScanFilter.Builder()
            .setServiceUuid(ParcelUuid(SERVICE_UUID))
            .build()
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()

        try {
            leScanner.startScan(listOf(filter), settings, scanCallback)
            isScanning = true
        } catch (_: Exception) {
            isScanning = false
        }
    }

    @SuppressLint("MissingPermission")
    private fun startAdvertising(btAdapter: BluetoothAdapter) {
        if (isAdvertising) return
        val leAdvertiser = btAdapter.bluetoothLeAdvertiser ?: return
        advertiser = leAdvertiser

        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build()

        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(true)
            .addServiceUuid(ParcelUuid(SERVICE_UUID))
            .build()

        try {
            leAdvertiser.startAdvertising(settings, data, advertiseCallback)
        } catch (_: Exception) {
            isAdvertising = false
        }
    }

    @SuppressLint("MissingPermission")
    fun stopDiscovery() {
        if (isScanning && hasScanPermission()) {
            try {
                scanner?.stopScan(scanCallback)
            } catch (_: Exception) { }
        }
        isScanning = false

        if (isAdvertising && hasAdvertisePermission()) {
            try {
                advertiser?.stopAdvertising(advertiseCallback)
            } catch (_: Exception) { }
        }
        isAdvertising = false
    }

    // ---- GATT Server (Peripheral role — lets other phones connect to this phone) ----

    @SuppressLint("MissingPermission")
    private fun ensureGattServer() {
        if (gattServer != null) return
        val mgr = bluetoothManager ?: return
        if (!hasConnectPermission()) return

        val server = mgr.openGattServer(context, gattServerCallback) ?: return
        val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)

        val identityChar = BluetoothGattCharacteristic(
            IDENTITY_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ
        )

        val txChar = BluetoothGattCharacteristic(
            TX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_NOTIFY or BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        val cccd = BluetoothGattDescriptor(
            CCCD_UUID,
            BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE
        )
        txChar.addDescriptor(cccd)
        txCharacteristic = txChar

        val rxChar = BluetoothGattCharacteristic(
            RX_CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )

        service.addCharacteristic(identityChar)
        service.addCharacteristic(txChar)
        service.addCharacteristic(rxChar)
        server.addService(service)
        gattServer = server
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {
            isAdvertising = true
        }

        override fun onStartFailure(errorCode: Int) {
            isAdvertising = false
        }
    }

    private val scanCallback = object : ScanCallback() {
        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val device = result.device ?: return
            val address = device.address ?: return
            val safeName = try {
                if (hasConnectPermission()) device.name ?: result.scanRecord?.deviceName ?: "WAQAS BLE Device"
                else result.scanRecord?.deviceName ?: "WAQAS BLE Device"
            } catch (_: SecurityException) {
                "WAQAS BLE Device"
            }
            peerNames[address] = safeName
            onPeerDiscovered(address, safeName, result.rssi)

            // Auto-reconnect if previously paired peer re-enters range and was NOT manually disconnected
            if (manualDisconnects[address] == false && !isPeerConnected(address) && !clientGatts.containsKey(address)) {
                connectToPeer(address)
            }
        }
    }

    // ---- GATT Client (Central role — connects to a discovered peer) ----

    @SuppressLint("MissingPermission")
    fun connectToPeer(deviceAddress: String): Boolean {
        val btAdapter = adapter ?: return false
        if (!isBluetoothEnabled() || !hasConnectPermission()) return false
        val device = try {
            btAdapter.getRemoteDevice(deviceAddress)
        } catch (_: IllegalArgumentException) {
            return false
        }

        manualDisconnects[deviceAddress] = false
        val name = peerNames[deviceAddress] ?: try {
            device.name ?: "WAQAS BLE Device"
        } catch (_: SecurityException) {
            "WAQAS BLE Device"
        }
        peerNames[deviceAddress] = name

        // Close stale client handle before opening a new one
        clientGatts.remove(deviceAddress)?.let {
            try { it.close() } catch (_: Exception) { }
        }

        onConnectionStateChanged(deviceAddress, name, "connecting", null)
        val gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            device.connectGatt(context, false, gattClientCallback, BluetoothDevice.TRANSPORT_LE)
        } else {
            device.connectGatt(context, false, gattClientCallback)
        }
        if (gatt == null) {
            onConnectionStateChanged(deviceAddress, name, "temporarily_disconnected", "BLE connect failed")
            return false
        }
        clientGatts[deviceAddress] = gatt
        return true
    }

    @SuppressLint("MissingPermission")
    fun disconnectPeer(deviceAddress: String): Boolean {
        manualDisconnects[deviceAddress] = true
        reconnectAttempts.remove(deviceAddress)
        clientRxChars.remove(deviceAddress)
        serverSubscribedDevices.remove(deviceAddress)
        rxBuffers.remove(deviceAddress)

        clientGatts.remove(deviceAddress)?.let { gatt ->
            try {
                gatt.disconnect()
                gatt.close()
            } catch (_: Exception) { }
        }

        val name = peerNames[deviceAddress] ?: "WAQAS BLE Device"
        onConnectionStateChanged(deviceAddress, name, "manually_disconnected", "Disconnected manually")
        return true
    }

    // ---- Real Chunked Offline Text Sending ----

    @SuppressLint("MissingPermission")
    fun sendTextPayload(deviceAddress: String, rawJson: String): Boolean {
        if (!hasConnectPermission() || !isBluetoothEnabled()) return false
        val payloadBytes = "$rawJson\n".toByteArray(Charsets.UTF_8)
        val chunkSize = ((peerMtus[deviceAddress] ?: 23) - 3).coerceIn(DEFAULT_MTU_PAYLOAD, 240)

        // Path 1: Send as Central via peer's RX characteristic
        val clientGatt = clientGatts[deviceAddress]
        val rxChar = clientRxChars[deviceAddress]
        if (clientGatt != null && rxChar != null) {
            return try {
                var offset = 0
                while (offset < payloadBytes.size) {
                    val end = minOf(offset + chunkSize, payloadBytes.size)
                    val slice = payloadBytes.copyOfRange(offset, end)
                    val wrote = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        clientGatt.writeCharacteristic(
                            rxChar,
                            slice,
                            BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                        ) == BluetoothGatt.GATT_SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        rxChar.value = slice
                        @Suppress("DEPRECATION")
                        rxChar.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                        @Suppress("DEPRECATION")
                        clientGatt.writeCharacteristic(rxChar)
                    }
                    if (!wrote) return false
                    offset = end
                    if (offset < payloadBytes.size) {
                        Thread.sleep(18L)
                    }
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        // Path 2: Send as Peripheral via TX characteristic notification
        val server = gattServer
        val txChar = txCharacteristic
        val centralDevice = serverSubscribedDevices[deviceAddress]
        if (server != null && txChar != null && centralDevice != null) {
            return try {
                var offset = 0
                while (offset < payloadBytes.size) {
                    val end = minOf(offset + chunkSize, payloadBytes.size)
                    val slice = payloadBytes.copyOfRange(offset, end)
                    val notified = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        server.notifyCharacteristicChanged(centralDevice, txChar, false, slice) == BluetoothGatt.GATT_SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        txChar.value = slice
                        @Suppress("DEPRECATION")
                        server.notifyCharacteristicChanged(centralDevice, txChar, false)
                    }
                    if (!notified) return false
                    offset = end
                    if (offset < payloadBytes.size) {
                        Thread.sleep(18L)
                    }
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        return false
    }

    private fun handleIncomingChunk(deviceAddress: String, chunk: ByteArray) {
        val text = String(chunk, Charsets.UTF_8)
        val buf = rxBuffers.getOrPut(deviceAddress) { StringBuilder() }
        buf.append(text)
        while (true) {
            val nl = buf.indexOf("\n")
            if (nl < 0) break
            val frame = buf.substring(0, nl).trim()
            buf.delete(0, nl + 1)
            if (frame.isEmpty()) continue
            if (frame.startsWith("MSG_ACK:")) {
                onMessageAck(deviceAddress, frame.removePrefix("MSG_ACK:").trim())
            } else {
                onMessageReceived(deviceAddress, frame)
                // Send real delivery ACK if payload contains a messageId
                try {
                    val obj = JSONObject(frame)
                    val msgId = obj.optString("id", obj.optString("messageId", ""))
                    if (msgId.isNotBlank()) {
                        Thread {
                            sendTextPayload(deviceAddress, "MSG_ACK:$msgId")
                        }.start()
                    }
                } catch (_: Exception) {
                    // Non-JSON payload safely ignored
                }
            }
        }
    }

    private fun scheduleReconnect(deviceAddress: String) {
        if (manualDisconnects[deviceAddress] == true) return
        val attempt = (reconnectAttempts[deviceAddress] ?: 0) + 1
        reconnectAttempts[deviceAddress] = attempt
        val exp = minOf(attempt - 1, 4)
        val delay = minOf(RECONNECT_BASE_MS * (1L shl exp), RECONNECT_MAX_MS)
        val name = peerNames[deviceAddress] ?: "WAQAS BLE Device"
        onConnectionStateChanged(deviceAddress, name, "reconnecting", null)
        mainHandler.postDelayed({
            if (manualDisconnects[deviceAddress] != true && !isPeerConnected(deviceAddress)) {
                connectToPeer(deviceAddress)
            }
        }, delay)
    }

    private val gattClientCallback = object : BluetoothGattCallback() {
        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            val address = gatt.device?.address ?: return
            val name = peerNames[address] ?: "WAQAS BLE Device"
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                reconnectAttempts.remove(address)
                gatt.requestMtu(REQUESTED_MTU)
                gatt.discoverServices()
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                clientRxChars.remove(address)
                clientGatts.remove(address)
                try { gatt.close() } catch (_: Exception) { }
                if (manualDisconnects[address] == true) {
                    onConnectionStateChanged(address, name, "manually_disconnected", "Disconnected manually")
                } else {
                    onConnectionStateChanged(address, name, "temporarily_disconnected", "BLE link interrupted ($status)")
                    scheduleReconnect(address)
                }
            }
        }

        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            val address = gatt.device?.address ?: return
            if (status == BluetoothGatt.GATT_SUCCESS) {
                peerMtus[address] = mtu
            }
        }

        @SuppressLint("MissingPermission")
        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            val address = gatt.device?.address ?: return
            val name = peerNames[address] ?: "WAQAS BLE Device"
            if (status != BluetoothGatt.GATT_SUCCESS) {
                onConnectionStateChanged(address, name, "temporarily_disconnected", "Service discovery failed ($status)")
                return
            }
            val service = gatt.getService(SERVICE_UUID) ?: run {
                onConnectionStateChanged(address, name, "temporarily_disconnected", "WAQAS BLE service not found")
                return
            }
            val rxChar = service.getCharacteristic(RX_CHAR_UUID)
            val txChar = service.getCharacteristic(TX_CHAR_UUID)
            if (rxChar == null || txChar == null) {
                onConnectionStateChanged(address, name, "temporarily_disconnected", "WAQAS BLE characteristics missing")
                return
            }
            clientRxChars[address] = rxChar
            gatt.setCharacteristicNotification(txChar, true)
            val cccd = txChar.getDescriptor(CCCD_UUID)
            if (cccd != null) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                } else {
                    @Suppress("DEPRECATION")
                    cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    @Suppress("DEPRECATION")
                    gatt.writeDescriptor(cccd)
                }
            }
            onConnectionStateChanged(address, name, "connected", null)
        }

        @Deprecated("Deprecated in API 33")
        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            if (characteristic.uuid != TX_CHAR_UUID) return
            val address = gatt.device?.address ?: return
            @Suppress("DEPRECATION")
            val bytes = characteristic.value ?: return
            handleIncomingChunk(address, bytes)
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            value: ByteArray
        ) {
            if (characteristic.uuid != TX_CHAR_UUID) return
            val address = gatt.device?.address ?: return
            handleIncomingChunk(address, value)
        }
    }

    private val gattServerCallback = object : BluetoothGattServerCallback() {
        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            val address = device.address ?: return
            val name = peerNames[address] ?: try {
                device.name ?: "WAQAS BLE Device"
            } catch (_: SecurityException) {
                "WAQAS BLE Device"
            }
            peerNames[address] = name
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                serverSubscribedDevices[address] = device
                onConnectionStateChanged(address, name, "connected", null)
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                serverSubscribedDevices.remove(address)
                rxBuffers.remove(address)
                if (manualDisconnects[address] != true) {
                    onConnectionStateChanged(address, name, "temporarily_disconnected", "Peer disconnected")
                }
            }
        }

        override fun onMtuChanged(device: BluetoothDevice, mtu: Int) {
            device.address?.let { peerMtus[it] = mtu }
        }

        @SuppressLint("MissingPermission")
        override fun onCharacteristicReadRequest(
            device: BluetoothDevice,
            requestId: Int,
            offset: Int,
            characteristic: BluetoothGattCharacteristic
        ) {
            val data = when (characteristic.uuid) {
                IDENTITY_CHAR_UUID -> localIdentityJson.toByteArray(Charsets.UTF_8)
                else -> ByteArray(0)
            }
            val slice = if (offset < data.size) data.copyOfRange(offset, data.size) else ByteArray(0)
            gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, slice)
        }

        @SuppressLint("MissingPermission")
        override fun onDescriptorWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray?
        ) {
            if (descriptor.uuid == CCCD_UUID && device.address != null) {
                serverSubscribedDevices[device.address] = device
            }
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
            }
        }

        @SuppressLint("MissingPermission")
        override fun onCharacteristicWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            characteristic: BluetoothGattCharacteristic,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray?
        ) {
            if (characteristic.uuid == RX_CHAR_UUID && value != null && device.address != null) {
                handleIncomingChunk(device.address, value)
            }
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun release() {
        stopDiscovery()
        clientGatts.values.forEach { gatt ->
            try {
                gatt.disconnect()
                gatt.close()
            } catch (_: Exception) { }
        }
        clientGatts.clear()
        clientRxChars.clear()
        serverSubscribedDevices.clear()
        rxBuffers.clear()
        try {
            gattServer?.close()
        } catch (_: Exception) { }
        gattServer = null
    }
}
