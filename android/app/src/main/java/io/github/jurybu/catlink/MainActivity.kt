package io.github.jurybu.catlink

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView
    private lateinit var store: RelayConfigStore
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingAudioPermRequest: PermissionRequest? = null
    private var pendingTargetEntity: String? = null
    private var pendingPairingUri: String? = null
    private var safeTopDp: Int = 0
    private var safeBottomDp: Int = 0

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.GetMultipleContents()
    ) { uris ->
        filePathCallback?.onReceiveValue(uris.toTypedArray())
        filePathCallback = null
    }

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> }

    private val audioPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingAudioPermRequest
        pendingAudioPermRequest = null
        if (req != null) {
            try {
                if (granted) {
                    req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                } else {
                    req.deny()
                }
            } catch (_: Exception) {
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        store = RelayConfigStore(this)
        AppSelfUpdater.cleanupOldUpdateFilesAsync(applicationContext.cacheDir)
        pendingTargetEntity = intent?.getStringExtra(RelayPushService.EXTRA_TARGET_ENTITY)
        intent?.dataString?.takeIf { it.startsWith("catlink://pair", ignoreCase = true) }?.let {
            pendingPairingUri = it
        }

        ensureForegroundService()
        requestNotificationPermissionIfNeeded()

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#16181D"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                mediaPlaybackRequiresUserGesture = false
                useWideViewPort = true
                loadWithOverviewMode = true
                cacheMode = WebSettings.LOAD_DEFAULT
            }
            addJavascriptInterface(CatLinkJsBridge(), "CatLinkAndroid")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest
                ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val u = request?.url ?: return false
                    if (u.host == "appassets.androidplatform.net") return false
                    if (u.scheme.equals("catlink", ignoreCase = true)) {
                        emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(u.toString())}}}""")
                        return true
                    }
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, u))
                        true
                    } catch (_: Exception) {
                        true
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    injectSafeAreaCss()
                    ViewCompat.requestApplyInsets(webView)
                    pendingTargetEntity?.let { entity ->
                        if (entity.isNotBlank()) {
                            emitToJs("""{"type":"open_entity","data":{"entity_id":${JSONObject.quote(entity)}}}""")
                        }
                        pendingTargetEntity = null
                    }
                    pendingPairingUri?.let { uriStr ->
                        emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(uriStr)}}}""")
                        pendingPairingUri = null
                    }
                }
            }
            setDownloadListener { url, _, _, _, _ ->
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Exception) {
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest?) {
                    val req = request ?: return
                    val wantsAudio = req.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
                    if (!wantsAudio) {
                        try { req.deny() } catch (_: Exception) {}
                        return
                    }
                    runOnUiThread {
                        if (isFinishing || isDestroyed) {
                            try { req.deny() } catch (_: Exception) {}
                            return@runOnUiThread
                        }
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                            == PackageManager.PERMISSION_GRANTED
                        ) {
                            try { req.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) } catch (_: Exception) {}
                        } else {
                            try { pendingAudioPermRequest?.deny() } catch (_: Exception) {}
                            pendingAudioPermRequest = req
                            audioPermLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        }
                    }
                }

                override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                    if (request != null && pendingAudioPermRequest === request) {
                        pendingAudioPermRequest = null
                    }
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    callback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    filePathCallback?.onReceiveValue(null)
                    filePathCallback = callback
                    val accept = fileChooserParams?.acceptTypes?.firstOrNull { it.isNotBlank() } ?: "*/*"
                    return try {
                        fileChooserLauncher.launch(accept)
                        true
                    } catch (_: Exception) {
                        filePathCallback = null
                        false
                    }
                }
            }
        }

        setContentView(webView)

        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val density = resources.displayMetrics.density
            safeTopDp = (bars.top / density).toInt()
            safeBottomDp = (bars.bottom / density).toInt()
            injectSafeAreaCss()
            insets
        }

        RelayPushService.onRealtimeEvent = { rawJson ->
            emitToJs(rawJson)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(window.__catlinkHandleBack && window.__catlinkHandleBack()) ? 'handled' : 'exit'"
                ) { result ->
                    if (result != "\"handled\"") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        webView.loadUrl("https://appassets.androidplatform.net/assets/web/index.html")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val entity = intent.getStringExtra(RelayPushService.EXTRA_TARGET_ENTITY)
        if (!entity.isNullOrBlank()) {
            emitToJs("""{"type":"open_entity","data":{"entity_id":${JSONObject.quote(entity)}}}""")
        }
        intent.dataString?.takeIf { it.startsWith("catlink://pair", ignoreCase = true) }?.let { uriStr ->
            emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(uriStr)}}}""")
        }
    }

    private fun injectSafeAreaCss() {
        val js = """
            document.documentElement.style.setProperty('--safe-top', '${safeTopDp}px');
            document.documentElement.style.setProperty('--safe-bottom', '${safeBottomDp}px');
        """.trimIndent()
        if (::webView.isInitialized) {
            webView.post { webView.evaluateJavascript(js, null) }
        }
    }

    override fun onResume() {
        super.onResume()
        RelayPushService.isAppForeground = true
        if (AppSelfUpdater.hasPendingInstall() && AppSelfUpdater.canInstallPackages(this)) {
            AppSelfUpdater.resumePendingInstall(this) { progress ->
                emitUpdateProgress(progress)
            }
        }
    }

    override fun onPause() {
        super.onPause()
        RelayPushService.isAppForeground = false
    }

    override fun onDestroy() {
        try { pendingAudioPermRequest?.deny() } catch (_: Exception) {}
        pendingAudioPermRequest = null
        try { filePathCallback?.onReceiveValue(null) } catch (_: Exception) {}
        filePathCallback = null
        RelayPushService.onRealtimeEvent = null
        webView.destroy()
        super.onDestroy()
    }

    private fun ensureForegroundService() {
        try {
            val intent = Intent(this, RelayPushService::class.java)
            ContextCompat.startForegroundService(this, intent)
        } catch (_: Exception) {
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private fun emitToJs(rawJson: String) {
        val quoted = JSONObject.quote(rawJson)
        runOnUiThread {
            if (::webView.isInitialized && !isDestroyed) {
                webView.evaluateJavascript(
                    "window.__catlinkNativeEvent && window.__catlinkNativeEvent($quoted);",
                    null
                )
            }
        }
    }

    private fun emitUpdateProgress(progress: JSONObject) {
        val envelope = JSONObject()
        envelope.put("type", "update_progress")
        envelope.put("data", progress)
        emitToJs(envelope.toString())
    }

    inner class CatLinkJsBridge {
        @JavascriptInterface
        fun getLocalBridgeBaseUrl(): String {
            val port = RelayPushService.localBridgePort
            return if (port > 0) "http://127.0.0.1:$port" else ""
        }

        @JavascriptInterface
        fun getConnectionConfig(): String = store.loadConnectionConfig().toJsonString()

        @JavascriptInterface
        fun saveConnectionConfig(json: String): String {
            val previous = store.loadConnectionConfig()
            val saved = store.saveConnectionConfig(json)
            if (hasTransportConfigChanged(previous, saved)) {
                try {
                    val reload = Intent(this@MainActivity, RelayPushService::class.java).apply {
                        action = RelayPushService.ACTION_RELOAD_CONFIG
                    }
                    ContextCompat.startForegroundService(this@MainActivity, reload)
                } catch (_: Exception) {
                }
            }
            return saved.toJsonString()
        }

        private fun hasTransportConfigChanged(prev: ConnectionConfig, next: ConnectionConfig): Boolean {
            if (prev.authToken != next.authToken) return true
            if (prev.clusterSecret != next.clusterSecret) return true
            if (prev.ownerPeerId != next.ownerPeerId) return true
            if (prev.endpoints.size != next.endpoints.size) return true
            for (i in prev.endpoints.indices) {
                val a = prev.endpoints[i]
                val b = next.endpoints[i]
                if (a.url != b.url || a.sni != b.sni || a.certSha256 != b.certSha256 || a.mode != b.mode) {
                    return true
                }
            }
            return false
        }

        @JavascriptInterface
        fun loadUiPrefs(): String = store.loadUiPrefs()

        @JavascriptInterface
        fun saveUiPrefs(json: String) {
            store.saveUiPrefs(json)
        }

        @JavascriptInterface
        fun setActiveEntity(entityId: String) {
            RelayPushService.activeEntityInUi = entityId
        }

        @JavascriptInterface
        fun setStatusBarLight(isLight: Boolean) {
            runOnUiThread {
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = isLight
                controller.isAppearanceLightNavigationBars = isLight
            }
        }

        @JavascriptInterface
        fun isIgnoringBatteryOptimizations(): Boolean {
            val pm = getSystemService(POWER_SERVICE) as PowerManager
            return pm.isIgnoringBatteryOptimizations(packageName)
        }

        @JavascriptInterface
        fun openBatteryOptimizationSettings() {
            runOnUiThread {
                try {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Exception) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun getPlatformInfo(): String {
            val obj = JSONObject()
            obj.put("platform", "android")
            obj.put("version", BuildConfig.VERSION_NAME)
            obj.put("version_code", BuildConfig.VERSION_CODE)
            obj.put("sdk", Build.VERSION.SDK_INT)
            obj.put("model", Build.MODEL)
            return obj.toString()
        }

        @JavascriptInterface
        fun canInstallPackages(): Boolean = AppSelfUpdater.canInstallPackages(this@MainActivity)

        @JavascriptInterface
        fun startSelfUpdate(downloadUrl: String, expectedSha256: String, versionTag: String): String {
            return AppSelfUpdater.startDownloadAndInstall(
                context = this@MainActivity,
                downloadUrl = downloadUrl,
                expectedSha256 = expectedSha256,
                versionTag = versionTag,
            ) { progress ->
                emitUpdateProgress(progress)
            }.toString()
        }

        @JavascriptInterface
        fun resumePendingApkInstall(): String {
            return AppSelfUpdater.resumePendingInstall(this@MainActivity) { progress ->
                emitUpdateProgress(progress)
            }.toString()
        }
    }
}
