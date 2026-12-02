-keep class dev.starhive.app.** { *; }
-keepclassmembers class dev.starhive.app.** {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn org.bouncycastle.**
