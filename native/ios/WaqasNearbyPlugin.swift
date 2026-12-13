import Foundation
import Capacitor
import MultipeerConnectivity
import CoreBluetooth

@objc(WaqasNearbyPlugin)
public class WaqasNearbyPlugin: CAPPlugin,
    MCSessionDelegate,
    MCNearbyServiceAdvertiserDelegate,
    MCNearbyServiceBrowserDelegate,
    CBCentralManagerDelegate,
    CBPeripheralManagerDelegate,
    CBPeripheralDelegate {

    private let serviceType = "waqas-nearby"
    private let bleServiceUUID = CBUUID(string: "77617161-7363-6861-742d-6e6561720001")
    private let bleIdentityCharUUID = CBUUID(string: "77617161-7363-6861-742d-6e6561720002")
    private let bleTxCharUUID = CBUUID(string: "77617161-7363-6861-742d-6e6561720003")
    private let bleRxCharUUID = CBUUID(string: "77617161-7363-6861-742d-6e6561720004")

    private var myPeerID: MCPeerID?
    private var mcSession: MCSession?
    private var advertiser: MCNearbyServiceAdvertiser?
    private var browser: MCNearbyServiceBrowser?

    private var discoveredMCPeers: [String: MCPeerID] = [:]
    private var pendingInvitations: [String: (Bool, MCSession?) -> Void] = [:]

    // Cross-platform CoreBluetooth for iPhone <-> Android BLE discovery & messaging
    private var centralManager: CBCentralManager?
    private var peripheralManager: CBPeripheralManager?
    private var localIdentityJson: String = "{}"
    private var discoveredPeripherals: [String: CBPeripheral] = [:]
    private var bleTxChars: [String: CBCharacteristic] = [:]
    private var rxGattChar: CBMutableCharacteristic?
    private var subscribedCentrals: [CBCentral] = []

    @objc func getPlatformInfo(_ call: CAPPluginCall) {
        call.resolve([
            "platform": "ios",
            "supportsNearbyConnections": false,
            "supportsWifiDirect": false,
            "supportsMultipeer": true,
            "supportsBleGatt": true
        ])
    }

    @objc func checkPermissions(_ call: CAPPluginCall) {
        let btState: String
        if #available(iOS 13.1, *) {
            switch CBManager.authorization {
            case .allowedAlways: btState = "granted"
            case .denied, .restricted: btState = "denied"
            default: btState = "prompt"
            }
        } else {
            btState = "granted"
        }
        call.resolve([
            "bluetooth": btState,
            "nearbyWifi": "prompt"
        ])
    }

    @objc func requestPermissions(_ call: CAPPluginCall) {
        // Initializing CoreBluetooth triggers iOS NSBluetoothAlwaysUsageDescription prompt if undetermined
        if centralManager == nil {
            centralManager = CBCentralManager(delegate: self, queue: nil)
        }
        if peripheralManager == nil {
            peripheralManager = CBPeripheralManager(delegate: self, queue: nil)
        }
        checkPermissions(call)
    }

    @objc func startDiscovery(_ call: CAPPluginCall) {
        let identity = call.getObject("identity") ?? [:]
        if let jsonData = try? JSONSerialization.data(withJSONObject: identity),
           let jsonStr = String(data: jsonData, encoding: .utf8) {
            localIdentityJson = jsonStr
        }
        let invisible = call.getBool("invisibleMode") ?? false
        let displayName = (identity["displayName"] as? String) ?? UIDevice.current.name
        let username = (identity["username"] as? String) ?? "waqas_user"

        let peer = MCPeerID(displayName: "\(displayName)|\(username)")
        myPeerID = peer
        let session = MCSession(peer: peer, securityIdentity: nil, encryptionPreference: .required)
        session.delegate = self
        mcSession = session

        if !invisible {
            advertiser = MCNearbyServiceAdvertiser(
                peer: peer,
                discoveryInfo: ["username": username, "platform": "ios"],
                serviceType: serviceType
            )
            advertiser?.delegate = self
            advertiser?.startAdvertisingPeer()
        } else {
            advertiser?.stopAdvertisingPeer()
        }

        browser = MCNearbyServiceBrowser(peer: peer, serviceType: serviceType)
        browser?.delegate = self
        browser?.startBrowsingForPeers()

        if centralManager == nil {
            centralManager = CBCentralManager(delegate: self, queue: nil)
        } else if centralManager?.state == .poweredOn {
            centralManager?.scanForPeripherals(withServices: [bleServiceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        }

        if !invisible {
            if peripheralManager == nil {
                peripheralManager = CBPeripheralManager(delegate: self, queue: nil)
            } else if peripheralManager?.state == .poweredOn {
                startCoreBluetoothPeripheral()
            }
        }

        call.resolve()
    }

    @objc func stopDiscovery(_ call: CAPPluginCall) {
        advertiser?.stopAdvertisingPeer()
        browser?.stopBrowsingForPeers()
        centralManager?.stopScan()
        peripheralManager?.stopAdvertising()
        call.resolve()
    }

    @objc func sendConnectionRequest(_ call: CAPPluginCall) {
        guard let peerId = call.getString("peerId"), let session = mcSession else {
            call.reject("peerId and active session required")
            return
        }
        if let mcPeer = discoveredMCPeers[peerId] {
            browser?.invitePeer(mcPeer, to: session, withContext: nil, timeout: 30)
            call.resolve()
            return
        }
        if let peripheral = discoveredPeripherals[peerId] {
            centralManager?.connect(peripheral, options: nil)
            call.resolve()
            return
        }
        call.reject("Discovered peer not available.")
    }

    @objc func acceptConnection(_ call: CAPPluginCall) {
        guard let reqId = call.getString("requestId"),
              let handler = pendingInvitations.removeValue(forKey: reqId),
              let session = mcSession else {
            call.reject("Pending Multipeer invitation not found")
            return
        }
        handler(true, session)
        call.resolve()
    }

    @objc func rejectConnection(_ call: CAPPluginCall) {
        guard let reqId = call.getString("requestId"),
              let handler = pendingInvitations.removeValue(forKey: reqId) else {
            call.resolve()
            return
        }
        handler(false, nil)
        call.resolve()
    }

    @objc func sendPayload(_ call: CAPPluginCall) {
        guard let peerId = call.getString("peerId"),
              let payload = call.getString("payload"),
              let data = payload.data(using: .utf8) else {
            call.reject("Invalid sendPayload parameters")
            return
        }

        if let mcPeer = discoveredMCPeers[peerId], let session = mcSession, session.connectedPeers.contains(mcPeer) {
            do {
                try session.send(data, toPeers: [mcPeer], with: .reliable)
                call.resolve()
            } catch {
                call.reject("Multipeer send error: \(error.localizedDescription)")
            }
            return
        }

        if let peripheral = discoveredPeripherals[peerId], let txChar = bleTxChars[peerId] {
            let framed = (payload + "\n").data(using: .utf8) ?? data
            var offset = 0
            while offset < framed.count {
                let end = min(offset + 160, framed.count)
                peripheral.writeValue(framed.subdata(in: offset..<end), for: txChar, type: .withResponse)
                offset = end
            }
            call.resolve()
            return
        }

        call.reject("Peer is disconnected.")
    }

    @objc func disconnectPeer(_ call: CAPPluginCall) {
        mcSession?.disconnect()
        if let peerId = call.getString("peerId"), let peripheral = discoveredPeripherals[peerId] {
            centralManager?.cancelPeripheralConnection(peripheral)
        }
        call.resolve()
    }

    @objc func reconnectPeer(_ call: CAPPluginCall) {
        sendConnectionRequest(call)
    }

    // MARK: - MCNearbyServiceBrowserDelegate
    public func browser(_ browser: MCNearbyServiceBrowser, foundPeer peerID: MCPeerID, withDiscoveryInfo info: [String: String]?) {
        let key = "mc_\(peerID.displayName)"
        discoveredMCPeers[key] = peerID
        let parts = peerID.displayName.split(separator: "|", maxSplits: 1)
        let display = String(parts.first ?? Substring(peerID.displayName))
        let username = info?["username"] ?? (parts.count > 1 ? String(parts[1]) : "waqas_ios")

        notifyListeners("peerFound", data: [
            "peerId": key,
            "deviceName": display,
            "displayName": display,
            "username": username,
            "platform": "ios",
            "transport": "multipeer-connectivity"
        ])
    }

    public func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
        let key = "mc_\(peerID.displayName)"
        notifyListeners("connectionStateChanged", data: [
            "peerId": key,
            "state": "disconnected",
            "transport": "multipeer-connectivity"
        ])
    }

    // MARK: - MCNearbyServiceAdvertiserDelegate
    public func advertiser(_ advertiser: MCNearbyServiceAdvertiser,
                           didReceiveInvitationFromPeer peerID: MCPeerID,
                           withContext context: Data?,
                           invitationHandler: @escaping (Bool, MCSession?) -> Void) {
        let key = "mc_\(peerID.displayName)"
        let reqId = "\(key)_\(Int(Date().timeIntervalSince1970))"
        discoveredMCPeers[key] = peerID
        pendingInvitations[reqId] = invitationHandler

        let parts = peerID.displayName.split(separator: "|", maxSplits: 1)
        let display = String(parts.first ?? Substring(peerID.displayName))
        let username = parts.count > 1 ? String(parts[1]) : "waqas_ios"

        notifyListeners("connectionRequested", data: [
            "requestId": reqId,
            "peerId": key,
            "deviceName": display,
            "displayName": display,
            "username": username,
            "platform": "ios",
            "transport": "multipeer-connectivity"
        ])
    }

    // MARK: - MCSessionDelegate
    public func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
        let key = "mc_\(peerID.displayName)"
        let stateStr: String
        switch state {
        case .connected: stateStr = "connected"
        case .connecting: stateStr = "connecting"
        default: stateStr = "disconnected"
        }
        notifyListeners("connectionStateChanged", data: [
            "peerId": key,
            "state": stateStr,
            "transport": "multipeer-connectivity"
        ])
    }

    public func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
        guard let str = String(data: data, encoding: .utf8) else { return }
        let key = "mc_\(peerID.displayName)"
        notifyListeners("payloadReceived", data: [
            "peerId": key,
            "payload": str,
            "transport": "multipeer-connectivity"
        ])
    }

    public func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) {}
    public func session(_ session: MCSession, didStartReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, with progress: Progress) {}
    public func session(_ session: MCSession, didFinishReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, at localURL: URL?, withError error: Error?) {}

    // MARK: - CoreBluetooth Central (Discovers Android BLE GATT + other iOS BLE)
    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state == .poweredOn {
            central.scanForPeripherals(withServices: [bleServiceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        }
    }

    public func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let key = "ble_\(peripheral.identifier.uuidString)"
        discoveredPeripherals[key] = peripheral
        peripheral.delegate = self
        let name = peripheral.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? "WAQAS BLE Peer"
        notifyListeners("peerFound", data: [
            "peerId": key,
            "deviceName": name,
            "displayName": name,
            "username": "ble_peer",
            "platform": "android",
            "transport": "ble-gatt",
            "rssi": RSSI.intValue
        ])
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        peripheral.discoverServices([bleServiceUUID])
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let service = peripheral.services?.first(where: { $0.uuid == bleServiceUUID }) else { return }
        peripheral.discoverCharacteristics([bleIdentityCharUUID, bleTxCharUUID, bleRxCharUUID], for: service)
    }

    public func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        let key = "ble_\(peripheral.identifier.uuidString)"
        service.characteristics?.forEach { char in
            if char.uuid == bleTxCharUUID {
                bleTxChars[key] = char
            } else if char.uuid == bleRxCharUUID {
                peripheral.setNotifyValue(true, for: char)
            } else if char.uuid == bleIdentityCharUUID {
                peripheral.readValue(for: char)
            }
        }
        notifyListeners("connectionStateChanged", data: [
            "peerId": key,
            "state": "connected",
            "transport": "ble-gatt"
        ])
    }

    public func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let data = characteristic.value, let str = String(data: data, encoding: .utf8) else { return }
        let key = "ble_\(peripheral.identifier.uuidString)"
        notifyListeners("payloadReceived", data: [
            "peerId": key,
            "payload": str.trimmingCharacters(in: .whitespacesAndNewlines),
            "transport": "ble-gatt"
        ])
    }

    // MARK: - CoreBluetooth Peripheral
    public func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        if peripheral.state == .poweredOn {
            startCoreBluetoothPeripheral()
        }
    }

    private func startCoreBluetoothPeripheral() {
        guard let pm = peripheralManager, pm.state == .poweredOn else { return }
        let idChar = CBMutableCharacteristic(type: bleIdentityCharUUID, properties: .read, value: localIdentityJson.data(using: .utf8), permissions: .readable)
        let txChar = CBMutableCharacteristic(type: bleTxCharUUID, properties: [.write, .writeWithoutResponse], value: nil, permissions: .writeable)
        let rxChar = CBMutableCharacteristic(type: bleRxCharUUID, properties: .notify, value: nil, permissions: .readable)
        rxGattChar = rxChar

        let service = CBMutableService(type: bleServiceUUID, primary: true)
        service.characteristics = [idChar, txChar, rxChar]
        pm.removeAllServices()
        pm.add(service)
        pm.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [bleServiceUUID]])
    }

    public func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        for req in requests {
            if let data = req.value, let str = String(data: data, encoding: .utf8) {
                notifyListeners("payloadReceived", data: [
                    "peerId": "ble_\(req.central.identifier.uuidString)",
                    "payload": str.trimmingCharacters(in: .whitespacesAndNewlines),
                    "transport": "ble-gatt"
                ])
            }
            peripheral.respond(to: req, withResult: .success)
        }
    }
}
