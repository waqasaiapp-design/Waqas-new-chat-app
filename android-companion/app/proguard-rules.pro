# Keep JavaScriptInterface methods exposed to WAQAS CHAT WebView
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes *Annotation*
-keepattributes JavascriptInterface
-keep class com.waqaspos.waqaschat.media.** { *; }
-keep class androidx.media3.** { *; }

