# Keep JavaScript interface methods callable from WebView
-keepclassmembers class com.andy.darkchess.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
