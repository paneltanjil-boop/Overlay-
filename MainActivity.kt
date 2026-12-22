package com.etour.app

import android.app.Activity
import android.app.DownloadManager
import android.app.ProgressDialog
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.net.Uri
import android.os.Environment
import android.os.Handler
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import android.os.Looper
import android.widget.Toast
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import org.json.JSONObject
import android.webkit.JavascriptInterface
import androidx.webkit.WebViewAssetLoader
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInOptions
import com.google.android.gms.common.api.ApiException

class MainActivity : Activity() {
    private lateinit var web: WebView
    private var filePathCb: ValueCallback<Array<android.net.Uri>>? = null
    private var downloadId: Long = -1L
    private var progressDialog: ProgressDialog? = null
    private var pendingInstallUri: Uri? = null
    private val handler = Handler(Looper.getMainLooper())
    private var receiverRegistered = false
    private var expectedSha = ""

    private val downloadReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val id = intent?.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L) ?: -1L
            if (id != downloadId) return
            handler.removeCallbacks(progressRunnable)
            progressDialog?.dismiss()
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val uri = manager.getUriForDownloadedFile(downloadId)
            if (uri == null) {
                Toast.makeText(this@MainActivity, "APK ডাউনলোড সম্পন্ন হয়নি। আবার চেষ্টা করুন।", Toast.LENGTH_LONG).show()
                return
            }
            verifyThenInstall(uri)
        }
    }

    private val progressRunnable = object : Runnable {
        override fun run() {
            if (downloadId < 0) return
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val cursor = manager.query(DownloadManager.Query().setFilterById(downloadId))
            if (cursor != null) {
                if (cursor.moveToFirst()) {
                    val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                    val total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES))
                    val done = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
                    if (total > 0) {
                        val percent = ((done * 100L) / total).toInt().coerceIn(0, 100)
                        progressDialog?.progress = percent
                        progressDialog?.setMessage("ETOUR আপডেট ডাউনলোড হচ্ছে... $percent%")
                    }
                    if (status == DownloadManager.STATUS_FAILED) {
                        handler.removeCallbacks(this)
                        progressDialog?.dismiss()
                        Toast.makeText(this@MainActivity, "ডাউনলোড ব্যর্থ হয়েছে। ইন্টারনেট ও লিংক পরীক্ষা করুন।", Toast.LENGTH_LONG).show()
                        downloadId = -1L
                        cursor.close()
                        return
                    }
                }
                cursor.close()
            }
            handler.postDelayed(this, 500)
        }
    }

    private val webClientId = "162957967049-dsn3n0pprcmfp84v33qfvbe70889730e.apps.googleusercontent.com"

    // নেটিভ Google লগইন (WebView তে Google পপআপ লগইন কাজ করে না)
    fun startGoogle() {
        try {
            val gso = GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
                .requestIdToken(webClientId)
                .requestEmail()
                .build()
            val client = GoogleSignIn.getClient(this, gso)
            // Clear only the cached Google chooser session, then launch the account picker.
            client.signOut().addOnCompleteListener {
                try {
                    startActivityForResult(client.signInIntent, 9001)
                } catch (e: Exception) {
                    sendToJs(null, "launch_failed: " + (e.message ?: e.javaClass.simpleName))
                }
            }
        } catch (e: Exception) {
            sendToJs(null, "setup_failed: " + (e.message ?: e.javaClass.simpleName))
        }
    }

    private fun sendToJs(tok: String?, err: String?) {
        val a = if (tok == null) "null" else JSONObject.quote(tok)
        val b = if (err == null) "null" else JSONObject.quote(err)
        web.evaluateJavascript("window.onNativeGoogleToken && window.onNativeGoogleToken(" + a + "," + b + ")", null)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 9002) {
            filePathCb?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            filePathCb = null
            return
        }
        if (requestCode != 9001) return
        try {
            val acc = GoogleSignIn.getSignedInAccountFromIntent(data).getResult(ApiException::class.java)
            sendToJs(acc.idToken, null)
        } catch (e: ApiException) {
            val status = e.status
            val detail = if (e.statusCode == 12501) {
                "cancel"
            } else {
                "code " + e.statusCode + (status?.statusMessage?.let { ": " + it } ?: "")
            }
            sendToJs(null, detail)
        } catch (e: Exception) {
            sendToJs(null, "sign_in_failed: " + (e.message ?: e.javaClass.simpleName))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        web.layoutParams = ViewGroup.LayoutParams(-1, -1)
        // 60fps: GPU layer, no white flash, no overscroll glow/scrollbars
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(Color.parseColor("#07110E")))
        web.setBackgroundColor(Color.parseColor("#07110E"))
        web.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        web.overScrollMode = View.OVER_SCROLL_NEVER
        web.isVerticalScrollBarEnabled = false
        web.isHorizontalScrollBarEnabled = false
        setContentView(web)
        requestSmoothDisplay()

        val s = web.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.mediaPlaybackRequiresUserGesture = false
        s.setSupportMultipleWindows(true)
        s.javaScriptCanOpenWindowsAutomatically = true
        s.cacheMode = WebSettings.LOAD_DEFAULT
        s.allowFileAccess = false
        s.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        WebView.setWebContentsDebuggingEnabled(false)

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(r.url)

            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                if (r.url.scheme == "https" && r.url.host == "appassets.androidplatform.net") return false
                openExternal(r.url)
                return true
            }
        }
        // window.open() লিংক বাইরের ব্রাউজারে খুলবে
        web.webChromeClient = object : WebChromeClient() {
            // ছবি/ফাইল আপলোড (প্রোফাইল ছবি, স্ক্রিনশট ইত্যাদি)
            override fun onShowFileChooser(v: WebView, cb: ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean {
                filePathCb?.onReceiveValue(null)
                filePathCb = cb
                return try {
                    startActivityForResult(params.createIntent(), 9002); true
                } catch (e: Exception) { filePathCb = null; false }
            }
            override fun onCreateWindow(v: WebView, isDialog: Boolean, isUserGesture: Boolean, msg: android.os.Message): Boolean {
                val t = WebView(this@MainActivity)
                t.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(x: WebView, r: WebResourceRequest): Boolean {
                        openExternal(r.url)
                        return true
                    }
                }
                (msg.obj as WebView.WebViewTransport).webView = t
                msg.sendToTarget()
                return true
            }
        }
        web.addJavascriptInterface(OverlayBridge(this) { isTrustedPage() }, "EtourOverlay")
        web.addJavascriptInterface(UpdateBridge(), "EtourUpdate")

        val filter = IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(downloadReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else registerReceiver(downloadReceiver, filter)
        receiverRegistered = true

        // নোটিফিকেশন পারমিশন (OneSignal নিজে থেকে এটা ধরে নেবে)
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1)

        if (savedInstanceState == null) web.loadUrl("https://appassets.androidplatform.net/assets/index.html")
        else web.restoreState(savedInstanceState)
    }

    // Ask the display for its highest refresh-rate mode (same resolution) so the UI never drops below 60Hz
    @Suppress("DEPRECATION")
    private fun requestSmoothDisplay() {
        try {
            val d = windowManager.defaultDisplay
            val cur = d.mode
            val best = d.supportedModes
                .filter { it.physicalWidth == cur.physicalWidth && it.physicalHeight == cur.physicalHeight }
                .maxByOrNull { it.refreshRate } ?: return
            if (best.refreshRate > cur.refreshRate + 1f) {
                val lp = window.attributes
                lp.preferredDisplayModeId = best.modeId
                window.attributes = lp
            }
        } catch (_: Throwable) {}
    }

    private inner class UpdateBridge {
        @JavascriptInterface
        fun downloadApk(rawUrl: String, sha256: String?) {
            if (!isTrustedPage()) return
            runOnUiThread {
                try {
                    val uri = Uri.parse(rawUrl)
                    require(uri.scheme == "https" && !uri.host.isNullOrBlank()) { "Invalid download URL" }
                    val sha = (sha256 ?: "").trim().lowercase()
                    require(Regex("^[0-9a-f]{64}$").matches(sha)) { "আপডেটের SHA-256 কোড নেই — অ্যাডমিনকে জানান" }
                    expectedSha = sha
                    val request = DownloadManager.Request(uri)
                        .setTitle("ETOUR Update")
                        .setDescription("নতুন ETOUR ভার্সন ডাউনলোড হচ্ছে")
                        .setMimeType("application/vnd.android.package-archive")
                        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "ETOUR-update.apk")
                    val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                    if (downloadId >= 0) manager.remove(downloadId)
                    downloadId = manager.enqueue(request)
                    progressDialog = ProgressDialog(this@MainActivity).apply {
                        setTitle("ETOUR Update")
                        setMessage("আপডেট ডাউনলোড শুরু হচ্ছে...")
                        setProgressStyle(ProgressDialog.STYLE_HORIZONTAL)
                        max = 100
                        progress = 0
                        setCancelable(false)
                        show()
                    }
                    handler.removeCallbacks(progressRunnable)
                    handler.post(progressRunnable)
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "ডাউনলোড শুরু করা যায়নি: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun openExternal(u: Uri?) {
        val scheme = u?.scheme?.lowercase() ?: return
        if (scheme != "https" && scheme != "http" && scheme != "mailto" && scheme != "tel") return
        try { startActivity(Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (_: Exception) {}
    }

    private fun checkUrl(): Boolean = try {
        val u = Uri.parse(web.url ?: "")
        u.scheme == "https" && u.host == "appassets.androidplatform.net"
    } catch (_: Exception) { false }

    // JS ব্রিজ যেকোনো থ্রেড থেকে ডাকা হয়; মেইন থ্রেডে WebView-এর বর্তমান URL যাচাই করি
    fun isTrustedPage(): Boolean {
        if (Looper.myLooper() == Looper.getMainLooper()) return checkUrl()
        val latch = CountDownLatch(1)
        var ok = false
        runOnUiThread { ok = checkUrl(); latch.countDown() }
        return latch.await(1, TimeUnit.SECONDS) && ok
    }

    // ডাউনলোড করা APK-র SHA-256 অ্যাডমিনের দেওয়া কোডের সাথে না মিললে ইনস্টল হবে না
    private fun verifyThenInstall(uri: Uri) {
        val expected = expectedSha
        Thread {
            val ok = try {
                val md = MessageDigest.getInstance("SHA-256")
                contentResolver.openInputStream(uri)!!.use { s ->
                    val buf = ByteArray(65536)
                    while (true) { val n = s.read(buf); if (n < 0) break; md.update(buf, 0, n) }
                }
                md.digest().joinToString("") { "%02x".format(it) } == expected
            } catch (e: Exception) { false }
            runOnUiThread {
                if (ok) { pendingInstallUri = uri; installDownloadedApk() }
                else {
                    pendingInstallUri = null
                    try { (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).remove(downloadId) } catch (_: Exception) {}
                    Toast.makeText(this, "আপডেট ফাইল যাচাই ব্যর্থ — ইনস্টল বন্ধ করা হলো।", Toast.LENGTH_LONG).show()
                }
            }
        }.start()
    }

    private fun installDownloadedApk() {
        val uri = pendingInstallUri ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            Toast.makeText(this, "ETOUR আপডেট ইনস্টল করার অনুমতি দিন।", Toast.LENGTH_LONG).show()
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
            return
        }
        try {
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(installIntent)
            pendingInstallUri = null
        } catch (e: Exception) {
            Toast.makeText(this, "APK ইনস্টল স্ক্রিন খোলা যায়নি।", Toast.LENGTH_LONG).show()
        }
    }

    override fun onResume() {
        super.onResume()
        if (pendingInstallUri != null && (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls())) installDownloadedApk()
    }

    override fun onDestroy() {
        handler.removeCallbacks(progressRunnable)
        progressDialog?.dismiss()
        if (receiverRegistered) try { unregisterReceiver(downloadReceiver) } catch (_: Exception) {}
        super.onDestroy()
    }

    override fun onSaveInstanceState(out: Bundle) { super.onSaveInstanceState(out); web.saveState(out) }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() { if (web.canGoBack()) web.goBack() else super.onBackPressed() }
}
