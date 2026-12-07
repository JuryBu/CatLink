-keepclassmembers class io.github.jurybu.catlink.MainActivity$CatLinkJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.limelight.nvstream.jni.MoonBridge { *; }
-keep class com.limelight.nvstream.jni.MoonBridge$* { *; }
-keep class com.limelight.nvstream.** { *; }
-keep class com.limelight.LimeLog { *; }
-keep class com.limelight.BuildConfig { *; }
-keep class io.github.jurybu.catlink.remote.** { *; }
-keep class io.github.jurybu.catlink.files.** { *; }
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.bouncycastle.**
-dontwarn javax.naming.**
