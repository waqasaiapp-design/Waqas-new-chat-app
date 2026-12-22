# WAQAS CHAT — Android Studio Gradle Project & APK Build Guide

Developer: **WAQAS POS SOFTWARE**  
Production Railway URL: `https://waqas-new-chat-app-production-ee394337.up.railway.app`

## Included Complete Gradle Project Structure (`android-companion/`)
- `settings.gradle.kts`
- `build.gradle.kts`
- `gradle.properties`
- `app/build.gradle.kts` (`minSdk = 24`, `targetSdk = 35`, `compileSdk = 35`, debug + release builds)
- `app/proguard-rules.pro`
- `app/src/main/AndroidManifest.xml` (`FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `POST_NOTIFICATIONS`, `WAKE_LOCK`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `supportsPictureInPicture="true"`)
- `app/src/main/java/com/waqaspos/waqaschat/MainActivity.kt` (Railway URL via `BuildConfig.WAQAS_CHAT_PRODUCTION_URL`)
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasMediaStoreBridge.kt`
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasYouTubeBackgroundService.kt` (Foreground Service + `MediaSessionCompat` + Play/Pause/Prev/Next/Stop notification + AudioFocus + WakeLock)
- `app/src/main/java/com/waqaspos/waqaschat/media/WaqasAndroidMediaPlaybackBridge.kt` (JS bridge + PiP + Battery Optimization settings)
- `app/src/main/res/values/strings.xml`, `themes.xml`, `drawable/ic_media_notif.xml`

## How to Build the Debug APK in Android Studio
> Note: The web container does **not** include Java/Gradle/Android SDK, so compile the APK locally in Android Studio.

1. Open **Android Studio** (Koala/Ladybug or newer with JDK 17).
2. Click **File → Open** and select the **`android-companion/`** folder.
3. Let Gradle sync all dependencies (`androidx.core:core-ktx`, `androidx.appcompat`, `androidx.activity:activity-ktx`, `androidx.media:media`, `material`).
4. Build the debug APK:
   - Menu: **Build → Build Bundle(s) / APK(s) → Build APK(s)**, **OR**
   - Terminal inside `android-companion/`:
     ```bash
     ./gradlew assembleDebug
     ```
5. Output APK path:
   ```
   android-companion/app/build/outputs/apk/debug/app-debug.apk
   ```

## Installing on Your Android Phone
1. Copy `app-debug.apk` to your phone (USB cable, Drive, or WhatsApp).
2. Tap the APK file and enable **Install from unknown sources** if prompted.
3. Open **WAQAS CHAT**, allow **Notifications** (Android 13+), and allow **Media** permissions if you use Gallery/Share.
4. For best background reliability: tap **App Info → Battery → Unrestricted**.

## Important YouTube Policy Notice
- Uses only official YouTube APIs and the embedded YouTube IFrame Player API — **never** extracts, downloads, or bypasses YouTube audio streams or ads.
- Continuous screen-off YouTube playback inside an embedded WebView/browser still obeys official YouTube rules (such as YouTube Premium) and Android OS battery limits. No playback can survive an explicit Android **Force Stop**.
