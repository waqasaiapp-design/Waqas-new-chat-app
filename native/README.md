# WAQAS NEARBY CHAT — Native Android & iOS Integration Guide

## 1. Platform Support Matrix (Honest Technical Architecture)

| Scenario | Browser / PWA Mode | Native Capacitor Wrapper (`android/` & `ios/`) |
|---|---|---|
| **Android ↔ Android (No Internet)** | Web Bluetooth GATT Client (receive/connect to GATT peripherals) + Local Hotspot WebRTC DataChannel | **Google Nearby Connections API** (`Strategy.P2P_CLUSTER`, auto-orchestrating BLE + Bluetooth + Wi-Fi Direct / Wi-Fi Aware) + BLE GATT |
| **iPhone ↔ iPhone (No Internet)** | Local Hotspot WebRTC DataChannel via QR/Code (iOS Safari lacks Web Bluetooth) | **Apple Multipeer Connectivity** (`MCSession` with `.required` encryption) + CoreBluetooth |
| **Android ↔ iPhone (No Internet)** | Local Wi-Fi Hotspot WebRTC DataChannel (zero internet, QR/code handshake) | **Cross-Platform BLE GATT** (shared 128-bit UUID `77617161-7363-6861-742d-6e6561720001` between Android `BluetoothLeScanner/GattServer` and iOS `CoreBluetooth`) + Local Wi-Fi Hotspot P2P for large media |

## 2. Why Native Plugins Are Provided Alongside the Web App

Standard mobile browsers (Chrome on Android, Safari on iOS) **cannot** access Android's `WifiP2pManager`, Google Nearby Connections API, BLE Peripheral advertising, or Apple's `MultipeerConnectivity` directly due to OS security sandboxes.

Therefore, this repository implements:
1. **Production Web/PWA Engine** (`src/lib/nearbyTransport.ts`, `src/lib/nearbyProtocol.ts`, `src/lib/nearbyStore.ts`):
   - Real Web Bluetooth GATT client where supported.
   - Real Offline WebRTC DataChannel (`iceServers: []`) with QR/Token pairing for cross-platform Android ↔ iPhone zero-internet messaging over local Wi-Fi/Hotspot.
   - End-to-End Encryption (`ECDH P-256 + AES-GCM-256`) + IndexedDB local storage.
2. **Native Capacitor Bridge** (`capacitor.config.ts`, `native/android/WaqasNearbyPlugin.kt`, `native/ios/WaqasNearbyPlugin.swift`):
   - Automatically picked up via `window.Capacitor.Plugins.WaqasNearby` when wrapped with Capacitor.

## 3. Packaging Native Android & iOS Builds

```bash
npm install @capacitor/core @capacitor/cli @capacitor/android @capacitor/ios
npm run build
npx cap add android
npx cap add ios
# Copy native/android/WaqasNearbyPlugin.kt into android/app/src/main/java/com/waqaspos/waqaschat/nearby/
# Register WaqasNearbyPlugin in MainActivity.java/kt and merge native/android/AndroidManifest.nearby.xml
# Copy native/ios/WaqasNearbyPlugin.swift into ios/App/App/ and merge native/ios/Info.nearby.plist
npx cap sync
```
