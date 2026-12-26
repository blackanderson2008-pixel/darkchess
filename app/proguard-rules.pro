# Keep JavaScript interface methods callable from WebView
-keepclassmembers class com.jchuang1977.darkchess.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
