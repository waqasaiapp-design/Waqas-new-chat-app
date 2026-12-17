# Native Android MediaStore Integration Plan — WAQAS CHAT

Developer: **WAQAS POS SOFTWARE** · Application: **WAQAS CHAT**

## Why a Native Android Bridge is Needed for Zero-Prompt Full Storage Access
In Android browsers (Chrome, Samsung Internet, standard PWAs), Android's OS security sandbox blocks web pages from reading `/storage/emulated/0/DCIM`, `Pictures`, `Movies`, and `Music` silently without user picker prompts, and `window.showDirectoryPicker()` is disabled on most Android Chromium builds while `<input webkitdirectory>` frequently degrades to a single-file picker.

To give **VIDEO GALLERY**, **PHOTO GALLERY**, and **AUDIO PLAYER** instant access to every photo, video, and song on an Android phone automatically:

## 1. Required Android Manifest Permissions (`AndroidManifest.xml`)
```xml
<!-- Android 13 (API 33+) -->
<uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />
<uses-permission android:name="android.permission.READ_MEDIA_VIDEO" />
<uses-permission android:name="android.permission.READ_MEDIA_AUDIO" />

<!-- Android 12 and lower (API <= 32) -->
<uses-permission
    android:name="android.permission.READ_EXTERNAL_STORAGE"
    android:maxSdkVersion="32" />
```

## 2. Attach `WaqasMediaStoreBridge.kt` & Content Stream Handler
1. Add `android-companion/WaqasMediaStoreBridge.kt` into your Android wrapper project (`MainActivity` or Capacitor plugin).
2. Register the Javascript bridge on your `WebView`:
   ```kotlin
   webView.settings.javaScriptEnabled = true
   webView.settings.domStorageEnabled = true
   webView.addJavascriptInterface(
       WaqasMediaStoreBridge(this),
       "WaqasAndroidMediaBridge"
   )
   ```
3. Handle `https://appassets.androidplatform.net/waqas-media/{video|photo|audio}/{id}` inside `WebViewClient.shouldInterceptRequest`:
   - Parse the `{type}` and `{id}` from the URL.
   - Open `contentResolver.openInputStream(ContentUris.withAppendedId(...))` and return `WebResourceResponse(mimeType, null, inputStream)` with HTTP `206` range-request headers for smooth video/audio seeking!

## 3. Refresh Web Library When Permission Callback Completes
In `MainActivity.onRequestPermissionsResult(...)`, once permissions are granted:
```kotlin
webView.evaluateJavascript("window.dispatchEvent(new Event('focus'));", null)
```
WAQAS CHAT (`src/lib/nativeAndroidMediaBridge.ts` + `src/lib/deviceMediaAccess.ts`) detects `window.WaqasAndroidMediaBridge` automatically and hydrates all Android MediaStore videos, photos, and audio tracks into the three separate tabs without duplicating or resetting any existing chat data.
