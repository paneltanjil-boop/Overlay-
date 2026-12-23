package com.etour.app

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.provider.Settings
import android.webkit.JavascriptInterface

/**
 * JS ব্রিজ। প্রতিটি মেথড চালানোর আগে যাচাই হয় WebView এখন শুধু আমাদের নিজস্ব
 * https://appassets.androidplatform.net পেজেই আছে কিনা (trusted() = MainActivity.isTrustedPage()).
 */
class OverlayBridge(private val ctx: Context, private val trusted: () -> Boolean) {

    /**
     * হালকা, মসৃণ হ্যাপটিক। kind: "tap" (বাটন), "tick" (ট্যাব/সিলেক্ট), "ok" (সফল), "warn" (ভুল/সতর্কতা)।
     * সিস্টেমের নিজস্ব হ্যাপটিক ব্যবহার করে, তাই ফোনের Touch feedback বন্ধ থাকলে চলবে না।
     * পুরোনো ফোনে Vibrator-এ ছোট স্পন্দন দেয়।
     */
    @JavascriptInterface
    fun haptic(kind: String) {
        if (!trusted()) return
        try {
            val vib: android.os.Vibrator? =
                if (Build.VERSION.SDK_INT >= 31)
                    (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as android.os.VibratorManager).defaultVibrator
                else @Suppress("DEPRECATION") (ctx.getSystemService(Context.VIBRATOR_SERVICE) as android.os.Vibrator)
            if (vib == null || !vib.hasVibrator()) return
            if (Build.VERSION.SDK_INT >= 29) {
                val id = when (kind) {
                    "tick" -> android.os.VibrationEffect.EFFECT_TICK
                    "ok" -> android.os.VibrationEffect.EFFECT_CLICK
                    "warn" -> android.os.VibrationEffect.EFFECT_DOUBLE_CLICK
                    else -> android.os.VibrationEffect.EFFECT_TICK
                }
                vib.vibrate(android.os.VibrationEffect.createPredefined(id))
            } else if (Build.VERSION.SDK_INT >= 26) {
                val ms = when (kind) { "warn" -> 38L; "ok" -> 26L; else -> 18L }
                vib.vibrate(android.os.VibrationEffect.createOneShot(ms, 90))
            } else {
                @Suppress("DEPRECATION") vib.vibrate(if (kind == "warn") 38L else 20L)
            }
        } catch (e: Exception) { /* হ্যাপটিক না পেলেও অ্যাপ চলবে */ }
    }

    @JavascriptInterface
    fun canDraw(): Boolean = trusted() && Settings.canDrawOverlays(ctx)

    @JavascriptInterface
    fun requestPermission() {
        if (!trusted()) return
        ctx.startActivity(
            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + ctx.packageName))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }

    @JavascriptInterface
    fun show(json: String): Boolean {
        if (!trusted() || json.length > 8192) return false
        if (!Settings.canDrawOverlays(ctx)) { requestPermission(); return false }
        val i = Intent(ctx, OverlayService::class.java).putExtra(OverlayService.EXTRA_JSON, json)
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        return true
    }

    @JavascriptInterface
    fun update(json: String) {
        if (OverlayService.running && trusted()) show(json)
    }

    /** নোটিফিকেশন চালু আছে কিনা (Android 13+ পারমিশন + সেটিংস দুটোই)। */
    @JavascriptInterface
    fun notifEnabled(): Boolean = try {
        androidx.core.app.NotificationManagerCompat.from(ctx).areNotificationsEnabled()
    } catch (e: Exception) { true }

    /**
     * "অ্যালাউ করুন" বাটন: সিস্টেম ডায়ালগ আবার দেখানো গেলে সেটা, নইলে অ্যাপের নোটিফিকেশন সেটিংস পেজ খোলে।
     */
    @JavascriptInterface
    fun requestNotif() {
        if (!trusted()) return
        val a = ctx as? android.app.Activity ?: return
        a.runOnUiThread {
            try {
                val perm = android.Manifest.permission.POST_NOTIFICATIONS
                if (Build.VERSION.SDK_INT >= 33 && a.shouldShowRequestPermissionRationale(perm)) {
                    a.requestPermissions(arrayOf(perm), 1)
                } else {
                    val i = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, a.packageName)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    a.startActivity(i)
                }
            } catch (e: Exception) {}
        }
    }

    @JavascriptInterface
    fun googleSignIn() {
        if (!trusted()) return
        (ctx as? MainActivity)?.let { a -> a.runOnUiThread { a.startGoogle() } }
    }

    @JavascriptInterface
    fun readClipboard(): String {
        if (!trusted()) return ""
        return try {
            val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
            val clip = cm.primaryClip
            if (clip != null && clip.itemCount > 0) clip.getItemAt(0).coerceToText(ctx).toString().take(2000) else ""
        } catch (e: Exception) { "" }
    }

    @JavascriptInterface
    fun copyText(text: String): Boolean {
        if (!trusted() || text.length > 2000) return false
        return try {
            val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
            val clip = ClipData.newPlainText("etour", text)
            // পাসওয়ার্ড/Room ID যেন ক্লিপবোর্ড প্রিভিউতে না দেখায় (Android 13+)
            if (Build.VERSION.SDK_INT >= 33) clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
            cm.setPrimaryClip(clip)
            true
        } catch (e: Exception) { false }
    }

    // এখানে আসা আইডি এখন UID নয়, সার্ভারের বানানো গোপন push-id (getPushId ফাংশন)
    @JavascriptInterface
    fun setExternalId(id: String) {
        if (!trusted() || !Regex("^[A-Za-z0-9]{16,64}$").matches(id)) return
        try { com.onesignal.OneSignal.login(id) } catch (e: Exception) {}
    }

    @JavascriptInterface
    fun clearExternalId() {
        if (!trusted()) return
        try { com.onesignal.OneSignal.logout() } catch (e: Exception) {}
    }

    // ফোনের স্থায়ী আইডির SHA-256 (ফোন ব্যান চেনার জন্য; আসল ANDROID_ID বাইরে যায় না)
    @JavascriptInterface
    fun deviceId(): String {
        if (!trusted()) return ""
        return try {
            val id = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID) ?: ""
            if (id.isBlank()) "" else java.security.MessageDigest.getInstance("SHA-256")
                .digest(("etour|" + id).toByteArray()).joinToString("") { "%02x".format(it) }
        } catch (e: Exception) { "" }
    }

    @JavascriptInterface
    fun hide() { if (trusted()) ctx.stopService(Intent(ctx, OverlayService::class.java)) }
}
