# WAQAS CHAT — Android Background Playback & Picture-in-Picture Guide

Developer: **WAQAS POS SOFTWARE**

## Architecture Summary
WAQAS CHAT is a **hybrid Railway-hosted React + Express PWA** with a native Android companion wrapper (`android-companion/`).

- **Web / PWA (Railway):** Uses the official **YouTube Data API v3** (server-side `YOUTUBE_API_KEY`) and **YouTube IFrame Player API**, plus `navigator.mediaSession` lock-screen/Bluetooth controls, in-app **Floating Mini-Player**, and **Document Picture-in-Picture** (where supported by the browser).
- **Native Android APK (`android-companion/`):** Adds `WaqasYouTubeBackgroundService` (`foregroundServiceType="mediaPlayback"`), `MediaSessionCompat` lock-screen/notification controls (**Play, Pause, Previous, Next, Stop, Title, Channel, Progress**), `AudioManager` audio focus (pauses during phone calls), `PowerManager.PARTIAL_WAKE_LOCK`, and native **Android Picture-in-Picture** (`PictureInPictureParams` on Android 8.0+).

> **Policy Notice:** Neither the PWA nor the Android companion ever extracts, downloads, proxies, or bypasses YouTube audio streams or advertisements. Continuous screen-off YouTube playback inside mobile browsers/WebViews still depends on official YouTube rules (such as YouTube Premium) and Android battery optimization settings. No playback survives an explicit Android **Force Stop**.

## Required Gradle Dependencies (`app/build.gradle`)
```gradle
dependencies {
    implementation "androidx.appcompat:appcompat:1.7.0"
    implementation "androidx.core:core-ktx:1.13.1"
    implementation "androidx.media:media:1.7.0"
}
```

## Required Android Permissions (Included in `android-companion/AndroidManifest.xml`)
- `android.permission.INTERNET`
- `android.permission.FOREGROUND_SERVICE`
- `android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK` (Android 14+ requirement)
- `android.permission.POST_NOTIFICATIONS` (runtime prompt on Android 13+)
- `android.permission.WAKE_LOCK`
- `android:supportsPictureInPicture="true"` on `.MainActivity`

## Files in `android-companion/`
- `AndroidManifest.xml` — permissions, PiP flag, `WaqasYouTubeBackgroundService` registration
- `MainActivity.kt` — registers `window.WaqasAndroidMediaPlaybackBridge`, requests `POST_NOTIFICATIONS`, handles `onUserLeaveHint()` auto-PiP and `onPictureInPictureModeChanged()`
- `WaqasYouTubeBackgroundService.kt` — Foreground `Service`, `MediaSessionCompat`, `NotificationCompat.MediaStyle`, audio focus, wake lock
- `WaqasBackgroundMediaBridge.kt` — JavaScript bridge (`startBackgroundPlay`, `updateMetadata`, `stopBackgroundPlay`, `enterPictureInPicture`)

## Required Real Android Device Verification Checklist
1. Build APK in Android Studio using the `android-companion/` files and install on a real Android phone.
2. Search real English, Urdu, and Roman Urdu queries (requires `YOUTUBE_API_KEY` set on the Railway backend).
3. Play a video and tap **Background Play** (allow Notifications when prompted).
4. Verify the **WAQAS CHAT** media notification appears with title, channel, Previous, Play/Pause, Next, and Stop.
5. Minimize WAQAS CHAT / open WhatsApp — verify PiP window (if enabled) and notification controls.
6. Lock the screen and test Play/Pause/Next/Previous from the Android lock screen.
7. Return to WAQAS CHAT and tap **Stop Background Play** — verify the notification disappears and playback stops cleanly.
