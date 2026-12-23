-keep class dev.starhive.app.** { *; }
-keep class dev.starhive.app.tsnet.** { *; }
-keep class go.** { *; }
-keepclassmembers class dev.starhive.app.** {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn org.bouncycastle.**
-dontwarn go.**
