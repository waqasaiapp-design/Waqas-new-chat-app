# WAQAS CHAT — Android Studio Gradle Project & APK Build Guide

Developer: **WAQAS POS SOFTWARE**  
Production Railway URL: `https://waqas-new-chat-app-production-ee394337.up.railway.app`

## Included Android Gradle Project Structure (`android-companion/`)
- `settings.gradle.kts`
- `build.gradle.kts` (AGP `8.7.2`, Kotlin `2.0.21`)
- `gradle.properties`
- `gradle/wrapper/gradle-wrapper.properties` (Gradle `8.10.2`)
- `app/build.gradle.kts` (`minSdk = 24`, `targetSdk = 35`, `compileSdk = 35`, **AndroidX Media3 ExoPlayer `1.5.1`**, debug + release builds)
- `app/proguard-rules.pro`
- `app/src/main/AndroidManifest.xml` (`FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `POST_NOTIFICATIONS`, `WAKE_LOCK`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `supportsPictureInPicture="true"`, `foregroundServiceType="mediaPlayback"`)
- `app/src/main/java/com/waqaspos/waqaschat/MainActivity.kt` (Railway URL via `BuildConfig.WAQAS_CHAT_PRODUCTION_URL`, `BackgroundAwareWebView`, PiP, `POST_NOTIFICATIONS` callback)
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasMediaStoreBridge.kt`
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasYouTubeBackgroundService.kt` (Dual-mode Foreground Service: **Media3 ExoPlayer** for legally permitted direct audio + **MediaSessionCompat** companion controls for official YouTube IFrame playback)
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasAndroidMediaPlaybackBridge.kt` (JS bridge for both modes + accurate PiP return value + Battery Optimization settings)
- `app/src/main/res/values/strings.xml`, `themes.xml`, `drawable/ic_media_notif.xml`

## How to Build the Debug APK
> Note: The Gradle wrapper binary (`gradlew` / `gradle-wrapper.jar`) is not committed in this repo, and the AI Studio web container does not include Java/Android SDK. Build the APK in **Android Studio** or with local Gradle/JDK 17.

1. Open **Android Studio** (Koala/Ladybug or newer with JDK 17).
2. Click **File → Open** and select the **`android-companion/`** folder.
3. Let Gradle sync all dependencies (including `androidx.media3:media3-exoplayer:1.5.1`).
4. Build the debug APK:
   - Menu: **Build → Build Bundle(s) / APK(s) → Build APK(s)**, **OR**
   - From terminal inside `android-companion/` (if Gradle 8.10+ is installed, or after Android Studio generates `gradlew`):
     ```bash
     gradle assembleDebug
     # or after wrapper generation:
     ./gradlew assembleDebug
     ```
5. Output APK path:
   ```
   android-companion/app/build/outputs/apk/debug/app-debug.apk
   ```

## Two Strictly Separated Playback Modes
1. **Legally Permitted Direct Audio (`mode: "direct-audio"`)**:
   - Local phone songs (`content://` / MediaStore bridge), chat voice notes, or direct non-YouTube HTTPS audio URLs.
   - Played natively by **AndroidX Media3 ExoPlayer** inside the `mediaPlayback` foreground service.
   - Continues playing reliably when switching apps or locking the screen (subject to OS battery policies and explicit Force Stop).
2. **Official YouTube IFrame Playback (`mode: "youtube-iframe"`)**:
   - Uses only the official YouTube IFrame Player API — **never** extracts, downloads, proxies, or bypasses YouTube audio streams, ads, or Premium checks.
   - `WaqasYouTubeBackgroundService` provides `MediaSessionCompat`, notification/lock-screen controls, AudioFocus, WakeLock, and PiP support, while `BackgroundAwareWebView` avoids prematurely pausing WebView timers.
   - Continuous screen-off YouTube audio inside an embedded player still obeys official YouTube rules (such as **YouTube Premium** on supported official clients/platforms) and Android OS restrictions.
