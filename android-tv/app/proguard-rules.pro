# The web interface calls these methods by name.
-keepclassmembers class app.oxas.tv.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
