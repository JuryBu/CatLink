package io.github.jurybu.catlink

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class MainActivity : ComponentActivity() {

    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private lateinit var store: RelayConfigStore
    @Volatile
    private lateinit var assetLoader: WebViewAssetLoader
    @Volatile
    private var activeWebOtaVersion: String = ""
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    @Volatile
    private var isActivityResumed: Boolean = false
    @Volatile
    private var isWebPageLoaded: Boolean = false
    private var isPickingExternalFile: Boolean = false
    private var hasPendingFileChooserResult: Boolean = false
    private var pendingFileChooserUris: Array<Uri>? = null
    private var pendingCameraCaptureUri: Uri? = null
    private var pendingCameraCaptureFile: File? = null
    private var pendingWebPermRequest: PermissionRequest? = null
    private var pendingWebPermResources: List<String> = emptyList()
    private var pendingTargetEntity: String? = null
    private var pendingPairingUri: String? = null
    private var safeTopDp: Int = 0
    private var safeBottomDp: Int = 0
    private var imeBottomDp: Int = 0
    private var lastImeVisible: Boolean? = null
    private var lastImeBottomPx: Int = -1
    private var lastEnsureServiceAtMs: Long = 0L
    // WebView foreground/background gating & buffering is enforced atomically inside
    // RelayPushService.foregroundSyncLock, eliminating pause-window drop races.
    private val realtimeEventListener: (String) -> Unit = { rawJson ->
        emitToJs(rawJson)
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.GetMultipleContents()
    ) { uris ->
        isPickingExternalFile = false
        val normalized = CatLinkNativeHelpers.normalizeFileChooserUris(uris)?.toTypedArray()
        pendingFileChooserUris = normalized
        hasPendingFileChooserResult = true
        if (isActivityResumed) {
            deliverPendingFileChooserResult()
        }
    }

    private val cameraCaptureLauncher = registerForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { success ->
        isPickingExternalFile = false
        val uri = pendingCameraCaptureUri
        val file = pendingCameraCaptureFile
        pendingCameraCaptureUri = null
        pendingCameraCaptureFile = null
        if (success && uri != null && file != null && file.isFile && file.length() > 0L) {
            pendingFileChooserUris = arrayOf(uri)
        } else {
            try {
                file?.delete()
            } catch (_: Throwable) {
            }
            pendingFileChooserUris = null
        }
        hasPendingFileChooserResult = true
        if (isActivityResumed) {
            deliverPendingFileChooserResult()
        }
    }

    private val cameraPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            if (!launchNativeCameraCapture()) {
                isPickingExternalFile = false
                pendingFileChooserUris = null
                hasPendingFileChooserResult = true
                if (isActivityResumed) {
                    deliverPendingFileChooserResult()
                }
            }
        } else {
            isPickingExternalFile = false
            pendingFileChooserUris = null
            hasPendingFileChooserResult = true
            Toast.makeText(this, "未授予相机权限，无法打开拍照", Toast.LENGTH_SHORT).show()
            if (isActivityResumed) {
                deliverPendingFileChooserResult()
            }
        }
    }

    private fun launchNativeCameraCapture(): Boolean {
        return try {
            val dir = File(cacheDir, "camera_captures")
            if (!dir.exists()) dir.mkdirs()
            val outFile = File(dir, "photo_${System.currentTimeMillis()}.jpg")
            val contentUri = FileProvider.getUriForFile(
                this,
                "${packageName}.fileprovider",
                outFile
            )
            pendingCameraCaptureFile = outFile
            pendingCameraCaptureUri = contentUri
            isPickingExternalFile = true
            cameraCaptureLauncher.launch(contentUri)
            true
        } catch (err: Throwable) {
            CatLinkDiagLogger.log("WARN", "MainActivity", "launchNativeCameraCapture failed: ${err.message}")
            try {
                pendingCameraCaptureFile?.delete()
            } catch (_: Throwable) {
            }
            pendingCameraCaptureFile = null
            pendingCameraCaptureUri = null
            isPickingExternalFile = false
            Toast.makeText(this, "未能拉起系统相机，请稍后重试", Toast.LENGTH_SHORT).show()
            false
        }
    }

    private fun cleanupStaleCameraCapturesAsync() {
        val dir = File(cacheDir, "camera_captures")
        Thread({
            try {
                if (!dir.isDirectory) return@Thread
                val cutoff = System.currentTimeMillis() - 60L * 60L * 1000L
                dir.listFiles()?.forEach { f ->
                    if (f.isFile && f.lastModified() < cutoff) {
                        try {
                            f.delete()
                        } catch (_: Throwable) {
                        }
                    }
                }
            } catch (_: Throwable) {
            }
        }, "catlink-camera-gc").apply { isDaemon = true }.start()
    }

    private fun deliverPendingFileChooserResult() {
        if (!hasPendingFileChooserResult) return
        val callback = filePathCallback
        val result = pendingFileChooserUris
        hasPendingFileChooserResult = false
        pendingFileChooserUris = null
        filePathCallback = null
        if (callback != null) {
            try {
                callback.onReceiveValue(result)
            } catch (_: Throwable) {
            }
        }
    }

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ -> }

    private val nativeVoiceRecorder = io.github.jurybu.catlink.voice.NativeVoiceRecorder()

    private val voicePermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val payload = JSONObject()
            .put("type", "voice_permission_result")
            .put("data", JSONObject().put("granted", granted))
            .toString()
        emitToJs(payload)
    }

    private val webPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val req = pendingWebPermRequest
        val resources = pendingWebPermResources
        pendingWebPermRequest = null
        pendingWebPermResources = emptyList()
        if (req != null) {
            try {
                val grantedResources = resources.filter { res ->
                    when (res) {
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED ||
                                results[Manifest.permission.RECORD_AUDIO] == true
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED ||
                                results[Manifest.permission.CAMERA] == true
                        else -> false
                    }
                }
                if (grantedResources.isNotEmpty()) {
                    req.grant(grantedResources.toTypedArray())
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
        CatLinkDiagLogger.init(this)
        CatLinkDiagLogger.log(
            "INFO",
            "MainActivity",
            "onCreate version=${BuildConfig.VERSION_NAME}(${BuildConfig.VERSION_CODE}) sdk=${Build.VERSION.SDK_INT}"
        )
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        store = RelayConfigStore(this)
        AppSelfUpdater.cleanupOldUpdateFilesAsync(applicationContext.cacheDir)
        io.github.jurybu.catlink.files.IncomingShareManager.cleanupStaleInboxAsync(applicationContext.cacheDir)
        io.github.jurybu.catlink.files.CatLinkAttachmentManager.cleanupLegacyAndSocialTempCachesAsync(applicationContext)
        cleanupStaleCameraCapturesAsync()
        pendingTargetEntity = intent?.getStringExtra(RelayPushService.EXTRA_TARGET_ENTITY)
        intent?.dataString?.takeIf { CatLinkNativeHelpers.isSupportedPairingUri(it) }?.let {
            pendingPairingUri = it
        }
        if (savedInstanceState == null &&
            (intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE)
        ) {
            io.github.jurybu.catlink.files.IncomingShareManager.handleIncomingIntent(this, intent)
            intent?.action = null
        }

        ensureForegroundService()
        requestNotificationPermissionIfNeeded()

        val initialEntryUrl = rebuildAssetLoader()
        isWebPageLoaded = false
        RelayPushService.setWebReadyState(false)

        webView = object : WebView(this) {
            override fun overScrollBy(
                deltaX: Int,
                deltaY: Int,
                scrollX: Int,
                scrollY: Int,
                scrollRangeX: Int,
                scrollRangeY: Int,
                maxOverScrollX: Int,
                maxOverScrollY: Int,
                isTouchEvent: Boolean,
            ): Boolean {
                // Root SPA manages scrolling strictly inside inner containers; lock WebView root viewport at (0,0)
                // so upward swipes on the fixed bottom navigation bar never pull the page up and expose dark backdrop.
                return false
            }

            override fun scrollTo(x: Int, y: Int) {
                super.scrollTo(0, 0)
            }
        }.apply {
            setBackgroundColor(Color.parseColor("#16181D"))
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            isNestedScrollingEnabled = false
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
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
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
                    val uriStr = u.toString()
                    if (CatLinkNativeHelpers.isSupportedPairingUri(uriStr)) {
                        emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(uriStr)}}}""")
                        return true
                    }
                    if (u.scheme.equals("catlink", ignoreCase = true)) {
                        return true
                    }
                    if (CatLinkNativeHelpers.isLocalBridgeFileUrl(uriStr, RelayPushService.localBridgePort)) {
                        downloadLocalBridgeFileSecurely(uriStr, null, null)
                        return true
                    }
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    if (scheme != "http" && scheme != "https") {
                        return true
                    }
                    if (CatLinkNativeHelpers.isLoopbackHost(u.host) && u.getQueryParameter("token") != null) {
                        CatLinkDiagLogger.log("WARN", "MainActivity", "Blocked external handoff of loopback URL with token")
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
                    isWebPageLoaded = true
                    injectSafeAreaCss()
                    if (::rootLayout.isInitialized) {
                        ViewCompat.requestApplyInsets(rootLayout)
                    }
                    if (lastImeVisible == true && lastImeBottomPx > 0) {
                        val payload = JSONObject()
                            .put("type", "ime_changed")
                            .put(
                                "data",
                                JSONObject()
                                    .put("visible", true)
                                    .put("height_dp", imeBottomDp)
                            )
                            .toString()
                        emitToJs(payload)
                    }
                    if (RelayPushService.localBridgePort <= 0) {
                        ensureForegroundService()
                    }
                    val drained = RelayPushService.markWebReadyAndDrainIfForeground()
                    RelayPushService.replayStatusToUi()
                    if (drained.events.isNotEmpty()) {
                        CatLinkDiagLogger.log(
                            "INFO",
                            "MainActivity",
                            "onPageFinished replaying ${drained.events.size} buffered bg events (overflow=${drained.overflowed})"
                        )
                        for (ev in drained.events) {
                            emitToJs(ev)
                        }
                    }
                    deliverPendingIntentTargets()
                    io.github.jurybu.catlink.files.IncomingShareManager.replayPendingToUi()
                    if (isActivityResumed && (drained.events.isNotEmpty() || drained.overflowed || drained.needsDirectoryRefresh)) {
                        emitAppResumedEvent(drained)
                    }
                }
            }
            setDownloadListener { url, _, contentDisposition, mimeType, _ ->
                val socialBundleId = CatLinkNativeHelpers.extractSocialMediaBundleId(url)
                if (socialBundleId != null) {
                    saveSocialMediaFileSecurely(url, socialBundleId, contentDisposition, mimeType)
                    return@setDownloadListener
                }
                if (CatLinkNativeHelpers.isLocalBridgeFileUrl(url, RelayPushService.localBridgePort)) {
                    downloadLocalBridgeFileSecurely(url, contentDisposition, mimeType)
                    return@setDownloadListener
                }
                val parsed = try {
                    Uri.parse(url)
                } catch (_: Exception) {
                    null
                }
                val scheme = parsed?.scheme?.lowercase(Locale.ROOT).orEmpty()
                if (parsed != null &&
                    (scheme == "http" || scheme == "https") &&
                    !(CatLinkNativeHelpers.isLoopbackHost(parsed.host) && parsed.getQueryParameter("token") != null)
                ) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, parsed))
                    } catch (_: Exception) {
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest?) {
                    val req = request ?: return
                    val requested = req.resources ?: emptyArray()
                    val supportedResources = requested.filter {
                        it == PermissionRequest.RESOURCE_AUDIO_CAPTURE ||
                            it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
                    }
                    if (supportedResources.isEmpty()) {
                        try { req.deny() } catch (_: Exception) {}
                        return
                    }
                    runOnUiThread {
                        if (isFinishing || isDestroyed) {
                            try { req.deny() } catch (_: Exception) {}
                            return@runOnUiThread
                        }
                        val neededPerms = mutableListOf<String>()
                        if (supportedResources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) &&
                            ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED
                        ) {
                            neededPerms.add(Manifest.permission.RECORD_AUDIO)
                        }
                        if (supportedResources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE) &&
                            ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA)
                            != PackageManager.PERMISSION_GRANTED
                        ) {
                            neededPerms.add(Manifest.permission.CAMERA)
                        }
                        if (neededPerms.isEmpty()) {
                            try { req.grant(supportedResources.toTypedArray()) } catch (_: Exception) {}
                        } else {
                            try { pendingWebPermRequest?.deny() } catch (_: Exception) {}
                            pendingWebPermRequest = req
                            pendingWebPermResources = supportedResources
                            webPermLauncher.launch(neededPerms.toTypedArray())
                        }
                    }
                }

                override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                    if (request != null && pendingWebPermRequest === request) {
                        pendingWebPermRequest = null
                        pendingWebPermResources = emptyList()
                    }
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    callback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    try {
                        filePathCallback?.onReceiveValue(null)
                    } catch (_: Exception) {
                    }
                    filePathCallback = callback
                    hasPendingFileChooserResult = false
                    pendingFileChooserUris = null
                    val accept = fileChooserParams?.acceptTypes?.firstOrNull { it.isNotBlank() } ?: "*/*"
                    val wantsCameraCapture =
                        fileChooserParams?.isCaptureEnabled == true &&
                            accept.startsWith("image/", ignoreCase = true)
                    // Hide soft keyboard cleanly before opening system gallery/document/camera picker
                    // so IME insets do not linger as a blank half-screen gap upon return.
                    try {
                        val imm = getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager
                        imm?.hideSoftInputFromWindow((webView ?: rootLayout).windowToken, 0)
                    } catch (_: Throwable) {
                    }
                    if (wantsCameraCapture) {
                        val hasCamPerm = ContextCompat.checkSelfPermission(
                            this@MainActivity,
                            Manifest.permission.CAMERA
                        ) == PackageManager.PERMISSION_GRANTED
                        return if (hasCamPerm) {
                            if (launchNativeCameraCapture()) {
                                true
                            } else {
                                filePathCallback = null
                                false
                            }
                        } else {
                            try {
                                isPickingExternalFile = true
                                cameraPermLauncher.launch(Manifest.permission.CAMERA)
                                true
                            } catch (_: Exception) {
                                isPickingExternalFile = false
                                filePathCallback = null
                                false
                            }
                        }
                    }
                    isPickingExternalFile = true
                    return try {
                        fileChooserLauncher.launch(accept)
                        true
                    } catch (_: Exception) {
                        isPickingExternalFile = false
                        filePathCallback = null
                        false
                    }
                }
            }
        }

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#16181D"))
            overScrollMode = View.OVER_SCROLL_NEVER
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            addView(
                webView,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
        }

        setContentView(rootLayout)

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val imeBars = insets.getInsets(WindowInsetsCompat.Type.ime())
            val imeReportedVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
            val state = CatLinkNativeHelpers.computeViewportInsets(
                sysTopPx = sysBars.top,
                sysBottomPx = sysBars.bottom,
                imeBottomPx = imeBars.bottom,
                imeReportedVisible = imeReportedVisible,
                density = resources.displayMetrics.density,
            )

            safeTopDp = state.safeTopDp
            safeBottomDp = state.safeBottomDp
            imeBottomDp = state.imeBottomDp

            val lp = webView.layoutParams as? FrameLayout.LayoutParams
            if (lp != null && lp.bottomMargin != state.webViewBottomMarginPx) {
                lp.bottomMargin = state.webViewBottomMarginPx
                webView.layoutParams = lp
            }

            injectSafeAreaCss()

            val imeChanged = (lastImeVisible != state.imeVisible) ||
                (lastImeBottomPx != state.webViewBottomMarginPx)
            if (imeChanged) {
                lastImeVisible = state.imeVisible
                lastImeBottomPx = state.webViewBottomMarginPx
                val payload = JSONObject()
                    .put("type", "ime_changed")
                    .put(
                        "data",
                        JSONObject()
                            .put("visible", state.imeVisible)
                            .put("height_dp", state.imeBottomDp)
                    )
                    .toString()
                emitToJs(payload)
            }
            insets
        }
        ViewCompat.requestApplyInsets(rootLayout)

        RelayPushService.registerWebRealtimeListener(realtimeEventListener)

        var lastUnreadyBackPressAtMs = 0L
        val backUiHandler = Handler(Looper.getMainLooper())
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (isFinishing || isDestroyed) return
                val settled = java.util.concurrent.atomic.AtomicBoolean(false)
                val fallbackEscape = Runnable {
                    if (settled.compareAndSet(false, true) && !isFinishing && !isDestroyed) {
                        moveTaskToBack(true)
                    }
                }
                backUiHandler.postDelayed(fallbackEscape, 350L)
                webView.evaluateJavascript(
                    "(window.__catlinkHandleBack && window.__catlinkHandleBack()) ? 'handled' : (window.__catlinkHandleBack ? 'exit' : 'unready')"
                ) { result ->
                    backUiHandler.removeCallbacks(fallbackEscape)
                    if (!settled.compareAndSet(false, true)) return@evaluateJavascript
                    if (isFinishing || isDestroyed) return@evaluateJavascript
                    when (result) {
                        "\"handled\"" -> {
                            lastUnreadyBackPressAtMs = 0L
                        }
                        "\"unready\"" -> {
                            // WebView still booting / refreshing OTA bundle: allow 2s double-back escape so user can never be trapped
                            val nowMs = android.os.SystemClock.elapsedRealtime()
                            if (webView.progress >= 100 || (lastUnreadyBackPressAtMs > 0L && nowMs - lastUnreadyBackPressAtMs <= 2_000L)) {
                                lastUnreadyBackPressAtMs = 0L
                                moveTaskToBack(true)
                            } else {
                                lastUnreadyBackPressAtMs = nowMs
                            }
                        }
                        else -> {
                            lastUnreadyBackPressAtMs = 0L
                            moveTaskToBack(true)
                        }
                    }
                }
            }
        })

        webView.loadUrl(initialEntryUrl)
    }

    private fun sanitizeOutboxVaultResponseMime(rawMime: String?): Pair<String, Boolean> {
        val clean = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val isSafePassiveImage = clean == "image/png" ||
            clean == "image/jpeg" ||
            clean == "image/webp" ||
            clean == "image/gif" ||
            clean == "image/bmp" ||
            clean == "image/avif" ||
            clean == "image/heic" ||
            clean == "image/heif"
        val isSafePassiveAv = (clean.startsWith("audio/") || clean.startsWith("video/")) &&
            !clean.contains("svg") &&
            !clean.contains("html") &&
            !clean.contains("xml") &&
            !clean.contains("script")
        return if (isSafePassiveImage || isSafePassiveAv) {
            clean to true
        } else {
            "application/octet-stream" to false
        }
    }

    private fun buildOutboxVaultNotFoundResponse(): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Not Found",
            hashMapOf(
                "Cache-Control" to "no-store",
                "X-Content-Type-Options" to "nosniff",
                "Content-Security-Policy" to "default-src 'none'; sandbox",
            ),
            ByteArrayInputStream(ByteArray(0)),
        )
    }

    private fun createOutboxVaultAssetPathHandler(): WebViewAssetLoader.PathHandler {
        val appCtx = applicationContext
        return WebViewAssetLoader.PathHandler { relPath ->
            val cleanId = relPath.trimStart('/')
            if (!io.github.jurybu.catlink.files.NativeOutboxFileVault.isValidVaultId(cleanId)) {
                return@PathHandler buildOutboxVaultNotFoundResponse()
            }
            val vault = RelayPushService.getOutboxVault(appCtx)
            val meta = vault.getMeta(cleanId) ?: return@PathHandler buildOutboxVaultNotFoundResponse()
            val dataFile = vault.resolveDataFile(cleanId) ?: return@PathHandler buildOutboxVaultNotFoundResponse()
            if (!dataFile.isFile) return@PathHandler buildOutboxVaultNotFoundResponse()
            try {
                val (safeMime, allowInline) = sanitizeOutboxVaultResponseMime(meta.mimeType)
                val headers = hashMapOf(
                    "Cache-Control" to "no-store",
                    "Content-Length" to dataFile.length().toString(),
                    "X-Content-Type-Options" to "nosniff",
                    "Content-Security-Policy" to "default-src 'none'; sandbox",
                )
                if (!allowInline) {
                    headers["Content-Disposition"] = "attachment"
                }
                WebResourceResponse(
                    safeMime,
                    null,
                    200,
                    "OK",
                    headers,
                    FileInputStream(dataFile),
                )
            } catch (_: Throwable) {
                buildOutboxVaultNotFoundResponse()
            }
        }
    }

    private fun rebuildAssetLoader(): String {
        val ota = WebOtaManager.resolveActiveWebDir(
            context = this,
            apkVersionName = BuildConfig.VERSION_NAME,
            apkVersionCode = BuildConfig.VERSION_CODE,
        )
        if (ota != null) {
            try {
                assetLoader = WebViewAssetLoader.Builder()
                    .addPathHandler(
                        io.github.jurybu.catlink.files.IncomingShareProtocol.SHARED_ASSET_PATH_PREFIX,
                        io.github.jurybu.catlink.files.IncomingShareManager.createAssetPathHandler(),
                    )
                    .addPathHandler(
                        OUTBOX_VAULT_ASSET_PATH_PREFIX,
                        createOutboxVaultAssetPathHandler(),
                    )
                    .addPathHandler(
                        io.github.jurybu.catlink.social.SocialManager.SOCIAL_MEDIA_PATH_PREFIX,
                        io.github.jurybu.catlink.social.SocialManager.createMediaAssetPathHandler(applicationContext),
                    )
                    .addPathHandler("/", WebViewAssetLoader.InternalStoragePathHandler(this, ota.dir))
                    .build()
                activeWebOtaVersion = ota.version
                CatLinkDiagLogger.log(
                    "INFO",
                    "WebOTA",
                    "Activated Web OTA slot=${ota.slot} version=${ota.version}"
                )
                return "https://appassets.androidplatform.net/index.html"
            } catch (t: Throwable) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "WebOTA",
                    "InternalStoragePathHandler failed, fallback to APK assets: ${t.javaClass.simpleName}: ${t.message}"
                )
            }
        }
        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler(
                io.github.jurybu.catlink.files.IncomingShareProtocol.SHARED_ASSET_PATH_PREFIX,
                io.github.jurybu.catlink.files.IncomingShareManager.createAssetPathHandler(),
            )
            .addPathHandler(
                OUTBOX_VAULT_ASSET_PATH_PREFIX,
                createOutboxVaultAssetPathHandler(),
            )
            .addPathHandler(
                io.github.jurybu.catlink.social.SocialManager.SOCIAL_MEDIA_PATH_PREFIX,
                io.github.jurybu.catlink.social.SocialManager.createMediaAssetPathHandler(applicationContext),
            )
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        activeWebOtaVersion = ""
        return "https://appassets.androidplatform.net/assets/web/index.html"
    }

    private fun deliverPendingIntentTargets() {
        pendingTargetEntity?.let { entity ->
            if (entity.isNotBlank()) {
                emitToJs("""{"type":"open_entity","data":{"entity_id":${JSONObject.quote(entity)}}}""")
            }
            pendingTargetEntity = null
        }
        pendingPairingUri?.let { uriStr ->
            if (uriStr.isNotBlank()) {
                emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(uriStr)}}}""")
            }
            pendingPairingUri = null
        }
    }

    private fun emitAppResumedEvent(drained: BackgroundEventBuffer.DrainResult) {
        val data = JSONObject()
            .put("ts_ms", System.currentTimeMillis())
            .put("replayed_count", drained.events.size)
            .put("has_missed_events", drained.overflowed)
            .put("needs_directory_refresh", drained.needsDirectoryRefresh)
            .put("last_net_transition_ms", RelayPushService.lastNetworkTransitionAtMs)
        emitToJs(
            JSONObject()
                .put("type", "app_resumed")
                .put("data", data)
                .toString()
        )
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val canEmitNow = isActivityResumed && isWebPageLoaded && ::webView.isInitialized
        val entity = intent.getStringExtra(RelayPushService.EXTRA_TARGET_ENTITY)
        if (!entity.isNullOrBlank()) {
            if (canEmitNow) {
                emitToJs("""{"type":"open_entity","data":{"entity_id":${JSONObject.quote(entity)}}}""")
            } else {
                // Defer until onResume()/onPageFinished() after webView.onResume() and buffered replay.
                pendingTargetEntity = entity
            }
        }
        intent.dataString?.takeIf { CatLinkNativeHelpers.isSupportedPairingUri(it) }?.let { uriStr ->
            if (canEmitNow) {
                emitToJs("""{"type":"open_pairing_uri","data":{"uri":${JSONObject.quote(uriStr)}}}""")
            } else {
                pendingPairingUri = uriStr
            }
        }
        if (intent.getBooleanExtra(io.github.jurybu.catlink.adb.AdbAuthorizationManager.EXTRA_OPEN_ADB_PROMPT, false)) {
            if (canEmitNow) {
                RelayPushService.replayStatusToUi()
            }
        }
        if (intent.getBooleanExtra(EXTRA_FROM_SHARE_INGRESS, false)) {
            intent.removeExtra(EXTRA_FROM_SHARE_INGRESS)
            if (canEmitNow) {
                io.github.jurybu.catlink.files.IncomingShareManager.replayPendingToUi()
            }
        } else if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            io.github.jurybu.catlink.files.IncomingShareManager.handleIncomingIntent(this, intent)
        }
    }

    private fun injectSafeAreaCss() {
        val js = """
            document.documentElement.style.setProperty('--safe-top', '${safeTopDp}px');
            document.documentElement.style.setProperty('--safe-bottom', '${safeBottomDp}px');
            document.documentElement.style.setProperty('--ime-bottom', '${imeBottomDp}px');
        """.trimIndent()
        if (::webView.isInitialized) {
            webView.post { webView.evaluateJavascript(js, null) }
        }
    }

    override fun onResume() {
        super.onResume()
        isActivityResumed = true
        isPickingExternalFile = false
        if (::webView.isInitialized) {
            webView.onResume()
            if (hasPendingFileChooserResult) {
                webView.post { deliverPendingFileChooserResult() }
            } else if (filePathCallback != null) {
                // Defensive release in case an external picker was cleared by FLAG_ACTIVITY_CLEAR_TOP
                // without returning an ActivityResult; wait briefly so normal ActivityResult runs first.
                webView.postDelayed({
                    if (!isFinishing && !isDestroyed && isActivityResumed &&
                        !isPickingExternalFile && !hasPendingFileChooserResult && filePathCallback != null
                    ) {
                        val stale = filePathCallback
                        filePathCallback = null
                        try {
                            stale?.onReceiveValue(null)
                        } catch (_: Exception) {
                        }
                    }
                }, 450L)
            }
        } else if (hasPendingFileChooserResult) {
            deliverPendingFileChooserResult()
        }
        if (::rootLayout.isInitialized) {
            ViewCompat.requestApplyInsets(rootLayout)
            rootLayout.postDelayed({
                if (!isFinishing && !isDestroyed && ::rootLayout.isInitialized) {
                    ViewCompat.requestApplyInsets(rootLayout)
                }
            }, 150L)
        }
        val drained = RelayPushService.enterForegroundAndDrain(this)
        if (RelayPushService.localBridgePort <= 0) {
            ensureForegroundService()
        }
        if (isWebPageLoaded) {
            RelayPushService.replayStatusToUi()
            if (drained.events.isNotEmpty()) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "MainActivity",
                    "onResume replaying ${drained.events.size} buffered bg events (overflow=${drained.overflowed} needsDir=${drained.needsDirectoryRefresh})"
                )
                for (ev in drained.events) {
                    emitToJs(ev)
                }
            }
            deliverPendingIntentTargets()
            io.github.jurybu.catlink.files.IncomingShareManager.replayPendingToUi()
            if (io.github.jurybu.catlink.adb.AdbAuthorizationManager.isPendingApproval()) {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.refreshDiscoveryAsync(applicationContext)
            }
            emitAppResumedEvent(drained)
        } else {
            if (io.github.jurybu.catlink.adb.AdbAuthorizationManager.isPendingApproval()) {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.refreshDiscoveryAsync(applicationContext)
            }
        }
        try {
            val nativeGesturePrefs = io.github.jurybu.catlink.remote.RemoteGesturePrefs
                .load(applicationContext)
                .toJson()
            if (nativeGesturePrefs.optLong("updated_at_ms", 0L) > 0L) {
                val prefsEvent = JSONObject()
                    .put("type", "remote_gesture_prefs_changed")
                    .put("data", nativeGesturePrefs)
                    .toString()
                emitToJs(prefsEvent)
            }
        } catch (_: Throwable) {
        }
        if (AppSelfUpdater.hasPendingInstall() && AppSelfUpdater.canInstallPackages(this)) {
            AppSelfUpdater.resumePendingInstall(this) { progress ->
                emitUpdateProgress(progress)
            }
        }
    }

    override fun onPause() {
        super.onPause()
        // Flip service foreground state BEFORE pausing WebView so incoming events buffer atomically.
        RelayPushService.setAppForegroundState(this, false)
        io.github.jurybu.catlink.files.CatLinkAttachmentManager.cancelActivePrefetch()
        isActivityResumed = false
        if (::webView.isInitialized && CatLinkNativeHelpers.shouldPauseWebViewOnPause(isPickingExternalFile)) {
            webView.onPause()
        }
    }

    override fun onStop() {
        super.onStop()
        isActivityResumed = false
        nativeVoiceRecorder.cancel()
        if (::webView.isInitialized) {
            webView.onPause()
        }
    }

    override fun onDestroy() {
        nativeVoiceRecorder.cancel()
        try { pendingWebPermRequest?.deny() } catch (_: Exception) {}
        pendingWebPermRequest = null
        pendingWebPermResources = emptyList()
        try { filePathCallback?.onReceiveValue(null) } catch (_: Exception) {}
        filePathCallback = null
        RelayPushService.setWebReadyState(false)
        RelayPushService.unregisterWebRealtimeListener(realtimeEventListener)
        if (::rootLayout.isInitialized) {
            rootLayout.removeAllViews()
        }
        if (::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun ensureForegroundService() {
        val nowMs = System.currentTimeMillis()
        if (RelayPushService.localBridgePort <= 0 &&
            CatLinkNativeHelpers.shouldThrottleServiceStart(nowMs, lastEnsureServiceAtMs)
        ) {
            return
        }
        lastEnsureServiceAtMs = nowMs
        try {
            val intent = Intent(this, RelayPushService::class.java)
            ContextCompat.startForegroundService(this, intent)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log(
                "WARN",
                "MainActivity",
                "ensureForegroundService failed: ${t.javaClass.simpleName}: ${t.message}"
            )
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
        if (isFinishing || isDestroyed) return
        val quoted = JSONObject.quote(rawJson)
        runOnUiThread {
            if (::webView.isInitialized && !isFinishing && !isDestroyed) {
                webView.evaluateJavascript(
                    "(function(raw){if(window.__catlinkNativeEvent){window.__catlinkNativeEvent(raw);}else{window.__catlinkPendingEvents=window.__catlinkPendingEvents||[];window.__catlinkPendingEvents.push(raw);}})($quoted);",
                    null
                )
            }
        }
    }

    private fun showAppToast(message: String, duration: Int = Toast.LENGTH_SHORT) {
        val appCtx = applicationContext
        Handler(Looper.getMainLooper()).post {
            try {
                Toast.makeText(appCtx, message, duration).show()
            } catch (_: Exception) {
            }
        }
    }

    private fun saveSocialMediaFileSecurely(
        rawUrl: String,
        bundleId: String,
        contentDisposition: String?,
        hintMimeType: String?,
    ) {
        val appCtx = applicationContext
        localDownloadExecutor.execute {
            try {
                val (cachedName, cachedMime) = io.github.jurybu.catlink.social.SocialManager
                    .lookupMediaCacheMeta(appCtx, bundleId)
                val resolvedMime = cachedMime
                    ?: hintMimeType?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() }
                    ?: "application/octet-stream"
                val fileName = cachedName?.takeIf { it.isNotBlank() }
                    ?: CatLinkNativeHelpers.resolveDownloadFileName(
                        contentDisposition = contentDisposition,
                        urlPath = "/social-media/$bundleId",
                        mimeType = resolvedMime,
                    )
                io.github.jurybu.catlink.files.CatLinkAttachmentManager.saveToDownloadsAsync(
                    context = this@MainActivity,
                    rawUrl = rawUrl,
                    fileName = fileName,
                    mimeHint = resolvedMime,
                )
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log("WARN", "Download", "Social media save failed: ${t.javaClass.simpleName}: ${t.message}")
                showAppToast("保存社交附件失败：${t.message ?: "请稍后重试"}", Toast.LENGTH_SHORT)
            }
        }
    }

    private fun downloadLocalBridgeFileSecurely(
        rawUrl: String,
        contentDisposition: String?,
        hintMimeType: String?,
    ) {
        val bridgePort = RelayPushService.localBridgePort
        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        if (!CatLinkNativeHelpers.isLocalBridgeFileUrl(cleanUrl, bridgePort)) {
            CatLinkDiagLogger.log("WARN", "Download", "Rejected non-local bridge download URL")
            return
        }
        val bearerToken = store.loadConnectionConfig().authToken.trim()
            .ifBlank { CatLinkNativeHelpers.extractQueryToken(rawUrl) }
        val appCtx = applicationContext
        showAppToast("正在下载文件...", Toast.LENGTH_SHORT)

        localDownloadExecutor.execute {
            try {
                val reqBuilder = Request.Builder()
                    .url(cleanUrl)
                    .get()
                if (bearerToken.isNotEmpty()) {
                    reqBuilder.header("Authorization", "Bearer $bearerToken")
                }
                localDownloadClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        val snippet = try {
                            resp.body?.byteStream()?.use { input ->
                                val buf = ByteArray(4096)
                                var total = 0
                                while (total < buf.size) {
                                    val n = input.read(buf, total, buf.size - total)
                                    if (n <= 0) break
                                    total += n
                                }
                                if (total > 0) String(buf, 0, total, Charsets.UTF_8) else ""
                            }.orEmpty()
                        } catch (_: Throwable) {
                            ""
                        }
                        throw IOException(io.github.jurybu.catlink.files.AttachmentFileHelpers.formatDownloadHttpError(resp.code, snippet))
                    }
                    val body = resp.body ?: throw IOException("响应体为空")
                    val resolvedMime = resp.header("Content-Type")
                        ?.substringBefore(';')
                        ?.trim()
                        ?.takeIf { it.isNotBlank() }
                        ?: hintMimeType?.substringBefore(';')?.trim()?.takeIf { it.isNotBlank() }
                        ?: "application/octet-stream"
                    val headerDisposition = resp.header("Content-Disposition") ?: contentDisposition
                    val urlPath = try {
                        Uri.parse(cleanUrl).path
                    } catch (_: Exception) {
                        null
                    }
                    val fileName = CatLinkNativeHelpers.resolveDownloadFileName(
                        contentDisposition = headerDisposition,
                        urlPath = urlPath,
                        mimeType = resolvedMime,
                    )

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val resolver = appCtx.contentResolver
                        val values = ContentValues().apply {
                            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
                            put(MediaStore.Downloads.MIME_TYPE, resolvedMime)
                            put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/CatLink")
                            put(MediaStore.Downloads.IS_PENDING, 1)
                        }
                        val itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                            ?: throw IOException("无法创建系统下载条目")
                        try {
                            resolver.openOutputStream(itemUri)?.use { out ->
                                body.byteStream().use { input ->
                                    copyStreamBounded(input, out, MAX_LOCAL_DOWNLOAD_BYTES)
                                }
                                out.flush()
                            } ?: throw IOException("无法打开下载输出流")
                            val readyValues = ContentValues().apply {
                                put(MediaStore.Downloads.IS_PENDING, 0)
                            }
                            resolver.update(itemUri, readyValues, null, null)
                        } catch (t: Throwable) {
                            try {
                                resolver.delete(itemUri, null, null)
                            } catch (_: Exception) {
                            }
                            throw t
                        }
                        CatLinkDiagLogger.log("INFO", "Download", "Saved file via MediaStore: $fileName")
                        showAppToast("已保存到 Downloads/CatLink/$fileName", Toast.LENGTH_LONG)
                    } else {
                        val dlDir = File(appCtx.cacheDir, "downloads")
                        if (!dlDir.exists()) {
                            dlDir.mkdirs()
                        }
                        val outFile = resolveUniqueFile(dlDir, fileName)
                        var ok = false
                        try {
                            FileOutputStream(outFile, false).use { fos ->
                                body.byteStream().use { input ->
                                    copyStreamBounded(input, fos, MAX_LOCAL_DOWNLOAD_BYTES)
                                }
                                fos.flush()
                            }
                            ok = true
                        } finally {
                            if (!ok) {
                                try {
                                    if (outFile.exists()) outFile.delete()
                                } catch (_: Exception) {
                                }
                            }
                        }
                        val contentUri = FileProvider.getUriForFile(
                            appCtx,
                            "${appCtx.packageName}.fileprovider",
                            outFile,
                        )
                        CatLinkDiagLogger.log("INFO", "Download", "Saved file to cache/FileProvider: ${outFile.name}")
                        showAppToast("已下载: ${outFile.name}", Toast.LENGTH_SHORT)
                        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                            setDataAndType(contentUri, resolvedMime)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        try {
                            appCtx.startActivity(viewIntent)
                        } catch (_: Exception) {
                            try {
                                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                                    type = resolvedMime
                                    putExtra(Intent.EXTRA_STREAM, contentUri)
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                }
                                val chooser = Intent.createChooser(shareIntent, "打开或保存文件").apply {
                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                }
                                appCtx.startActivity(chooser)
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                CatLinkDiagLogger.log(
                    "WARN",
                    "Download",
                    "Local file download failed: ${t.javaClass.simpleName}: ${t.message ?: "error"}"
                )
                showAppToast("下载失败: ${t.message ?: "请稍后重试"}", Toast.LENGTH_SHORT)
            }
        }
    }

    private fun copyStreamBounded(input: InputStream, output: OutputStream, maxBytes: Long): Long {
        val buf = ByteArray(65_536)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (n > 0) {
                total += n.toLong()
                if (total > maxBytes) {
                    throw IOException("文件大小超过安全下载上限")
                }
                output.write(buf, 0, n)
            }
        }
        return total
    }

    private fun resolveUniqueFile(dir: File, desiredName: String): File {
        val candidate = File(dir, desiredName)
        if (!candidate.exists()) return candidate
        val dot = desiredName.lastIndexOf('.')
        val stem = if (dot > 0) desiredName.substring(0, dot) else desiredName
        val ext = if (dot > 0) desiredName.substring(dot) else ""
        return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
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
        fun getLocalBridgeUrl(): String = getLocalBridgeBaseUrl()

        @JavascriptInterface
        fun getConnectionConfig(): String = store.loadConnectionConfig().toJsonString()

        @JavascriptInterface
        fun saveConnectionConfig(json: String): String {
            val previous = store.loadConnectionConfig()
            val saved = store.saveConnectionConfig(json)
            val changed = hasTransportConfigChanged(previous, saved)
            val prevScope = previous.computeAttachmentCacheScope()
            val nextScope = saved.computeAttachmentCacheScope()
            if (prevScope.isNotEmpty() && prevScope != nextScope) {
                io.github.jurybu.catlink.files.CatLinkAttachmentManager.clearPersistentAttachmentCache(applicationContext)
            }
            CatLinkDiagLogger.log("INFO", "JsBridge", "saveConnectionConfig changed=$changed")
            if (changed) {
                try {
                    val intent = Intent(this@MainActivity, RelayPushService::class.java).apply {
                        action = RelayPushService.ACTION_RELOAD_CONFIG
                    }
                    ContextCompat.startForegroundService(this@MainActivity, intent)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "JsBridge",
                        "saveConnectionConfig startForegroundService failed: ${t.javaClass.simpleName}: ${t.message}"
                    )
                }
            }
            return saved.toJsonString()
        }

        @JavascriptInterface
        fun getBackgroundKeepAlive(): Boolean = store.loadBackgroundKeepAlive()

        @JavascriptInterface
        fun setBackgroundKeepAlive(enabled: Boolean): Boolean {
            val saved = store.saveBackgroundKeepAlive(enabled)
            CatLinkDiagLogger.log("INFO", "JsBridge", "setBackgroundKeepAlive=$saved")
            if (RelayPushService.localBridgePort > 0) {
                try {
                    val intent = Intent(this@MainActivity, RelayPushService::class.java).apply {
                        action = RelayPushService.ACTION_SYNC_KEEP_ALIVE
                    }
                    startService(intent)
                } catch (_: Throwable) {
                }
            }
            return saved
        }

        @JavascriptInterface
        fun getConnectionStateJson(): String = RelayPushService.getConnectionStateJson()

        @JavascriptInterface
        fun forceReconnect(reason: String?): Boolean {
            val cleanReason = reason?.trim().orEmpty().ifBlank { "js_manual" }
            CatLinkDiagLogger.log("INFO", "JsBridge", "forceReconnect requested: $cleanReason")
            return try {
                val intent = Intent(this@MainActivity, RelayPushService::class.java).apply {
                    action = RelayPushService.ACTION_FORCE_RECONNECT
                    putExtra(RelayPushService.EXTRA_RECONNECT_REASON, cleanReason)
                }
                ContextCompat.startForegroundService(this@MainActivity, intent)
                true
            } catch (t: Throwable) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "JsBridge",
                    "forceReconnect failed: ${t.javaClass.simpleName}: ${t.message}"
                )
                false
            }
        }

        @JavascriptInterface
        fun getDiagnosticReportJson(reason: String?): String {
            val cleanReason = reason?.trim().orEmpty().ifBlank { "manual" }
            val deviceId = CatLinkDiagLogger.resolveDeviceId(this@MainActivity)
            return CatLinkDiagLogger.buildReportJson(
                reason = cleanReason,
                versionName = BuildConfig.VERSION_NAME,
                versionCode = BuildConfig.VERSION_CODE,
                sdkInt = Build.VERSION.SDK_INT,
                model = Build.MODEL ?: "unknown",
                deviceId = deviceId,
            )
        }

        @JavascriptInterface
        fun markCrashReportUploaded(): Boolean = CatLinkDiagLogger.markCrashUploaded()

        @JavascriptInterface
        fun appendClientLog(level: String?, tag: String?, message: String?) {
            CatLinkDiagLogger.log(level.orEmpty(), tag.orEmpty(), message.orEmpty())
        }

        private fun hasTransportConfigChanged(prev: ConnectionConfig, next: ConnectionConfig): Boolean =
            prev.hasTransportConfigChanged(next)

        @JavascriptInterface
        fun loadUiPrefs(): String = store.loadUiPrefs()

        @JavascriptInterface
        fun saveUiPrefs(json: String) {
            store.saveUiPrefs(json)
        }

        @JavascriptInterface
        fun setActiveEntity(entityId: String) {
            val clean = entityId.trim()
            RelayPushService.activeEntityInUi = clean
            if (clean.isNotEmpty()) {
                RelayPushService.clearNotificationsForEntity(this@MainActivity, clean)
            }
        }

        @JavascriptInterface
        fun setStatusBarLight(isLight: Boolean) {
            io.github.jurybu.catlink.files.CatLinkAttachmentManager.lastUiDarkTheme = !isLight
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
            val otaVersion = activeWebOtaVersion
            val obj = JSONObject()
            obj.put("platform", "android")
            obj.put("version", otaVersion.ifBlank { BuildConfig.VERSION_NAME })
            obj.put("version_code", BuildConfig.VERSION_CODE)
            obj.put("native_version", BuildConfig.VERSION_NAME)
            obj.put("web_ota_version", otaVersion)
            obj.put("supports_web_ota", true)
            obj.put("supports_multi_url_update", true)
            obj.put("supports_remote_desktop", true)
            obj.put("supports_native_attachment_viewer", true)
            obj.put("supports_wireless_adb", true)
            obj.put("supports_phone_diag_probe", true)
            obj.put("supports_incoming_share", true)
            obj.put("supports_social_v2", true)
            obj.put("supports_logical_array_v3", true)
            obj.put("supports_native_bg_upload", true)
            obj.put("sdk", Build.VERSION.SDK_INT)
            obj.put("model", Build.MODEL)
            return obj.toString()
        }

        @JavascriptInterface
        fun canInstallPackages(): Boolean = AppSelfUpdater.canInstallPackages(this@MainActivity)

        @JavascriptInterface
        fun fetchHttpsText(urlsJson: String): String {
            val urls = AppSelfUpdater.parseHttpsUrlList(urlsJson)
            val plan = AppSelfUpdater.partitionCandidatesForNetwork(
                candidateUrls = urls,
                vpnActive = AppSelfUpdater.isProcessRoutedThroughVpn(this@MainActivity),
            )
            return AppSelfUpdater.fetchHttpsText(plan.primaryCandidates + plan.deferredFallbackCandidates).toString()
        }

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
        fun startSelfUpdateMulti(downloadUrlsJson: String, expectedSha256: String, versionTag: String): String {
            val urls = AppSelfUpdater.parseHttpsUrlList(downloadUrlsJson)
            return AppSelfUpdater.startDownloadAndInstallMulti(
                context = this@MainActivity,
                downloadUrls = urls,
                expectedSha256 = expectedSha256,
                versionTag = versionTag,
            ) { progress ->
                emitUpdateProgress(progress)
            }.toString()
        }

        @JavascriptInterface
        fun startWebOtaUpdate(downloadUrlsJson: String, expectedSha256: String, versionTag: String): String {
            val urls = AppSelfUpdater.parseHttpsUrlList(downloadUrlsJson)
            return AppSelfUpdater.startWebOtaUpdate(
                context = this@MainActivity,
                downloadUrls = urls,
                expectedSha256 = expectedSha256,
                versionTag = versionTag,
                apkVersionCode = BuildConfig.VERSION_CODE,
                onProgress = { progress ->
                    emitUpdateProgress(progress)
                },
                onReloadRequired = {
                    runOnUiThread {
                        if (isFinishing || isDestroyed || !::webView.isInitialized) return@runOnUiThread
                        Handler(Looper.getMainLooper()).postDelayed(
                            Runnable {
                                if (isFinishing || isDestroyed || !::webView.isInitialized) return@Runnable
                                val targetUrl = rebuildAssetLoader()
                                isWebPageLoaded = false
                                RelayPushService.setWebReadyState(false)
                                webView.clearCache(true)
                                webView.loadUrl(targetUrl)
                            },
                            350L,
                        )
                    }
                },
            ).toString()
        }

        @JavascriptInterface
        fun markWebOtaBootHealthy(): Boolean = WebOtaManager.markBootHealthy(this@MainActivity)

        @JavascriptInterface
        fun getWebOtaStatusJson(): String = WebOtaManager.getStatusJson(this@MainActivity).toString()

        @JavascriptInterface
        fun resumePendingApkInstall(): String {
            return AppSelfUpdater.resumePendingInstall(this@MainActivity) { progress ->
                emitUpdateProgress(progress)
            }.toString()
        }

        @JavascriptInterface
        fun readClipboardText(): String {
            if (isDestroyed) return ""
            val readAction: () -> String = {
                try {
                    val cm = getSystemService(CLIPBOARD_SERVICE) as? ClipboardManager
                    val clip = cm?.primaryClip
                    if (clip != null && clip.itemCount > 0) {
                        clip.getItemAt(0)?.coerceToText(this@MainActivity)?.toString().orEmpty()
                    } else {
                        ""
                    }
                } catch (_: Exception) {
                    ""
                }
            }
            if (Looper.myLooper() == Looper.getMainLooper()) {
                return readAction()
            }
            val result = AtomicReference("")
            val latch = CountDownLatch(1)
            runOnUiThread {
                try {
                    result.set(readAction())
                } finally {
                    latch.countDown()
                }
            }
            try {
                latch.await(1500L, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
            return result.get().orEmpty()
        }

        @JavascriptInterface
        fun getNotificationSoundStyle(): String = store.loadSoundStyle()

        @JavascriptInterface
        fun getNotificationAudioStatusJson(): String =
            RelayPushService.getNotificationAudioStatusJson(this@MainActivity, store)

        @JavascriptInterface
        fun setNotificationSoundStyle(style: String): String {
            val saved = if (CatLinkNativeHelpers.isValidSoundStyle(style)) {
                store.saveSoundStyle(style)
            } else {
                store.loadSoundStyle()
            }
            try {
                RelayPushService.ensureNotificationChannels(this@MainActivity)
            } catch (_: Exception) {
            }
            return saved
        }

        @JavascriptInterface
        fun launchRemoteSession(specJson: String): String {
            io.github.jurybu.catlink.remote.RemoteSessionConfig.parseLaunchSpec(specJson)
                ?: return JSONObject()
                    .put("ok", false)
                    .put("error", "远控会话参数不完整（缺少主机地址）")
                    .toString()
            return try {
                runOnUiThread {
                    val intent = io.github.jurybu.catlink.remote.RemoteSessionActivity.createLaunchIntent(
                        this@MainActivity,
                        specJson,
                    )
                    startActivity(intent)
                }
                JSONObject().put("ok", true).toString()
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("ERROR", "JsBridge", "launchRemoteSession failed: ${t.message}")
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "启动远程桌面失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun getNativeRemoteGesturePrefs(): String {
            return try {
                io.github.jurybu.catlink.remote.RemoteGesturePrefs
                    .load(applicationContext)
                    .toJson()
                    .toString()
            } catch (_: Throwable) {
                "{}"
            }
        }

        @JavascriptInterface
        fun saveNativeRemoteGesturePrefs(json: String): Boolean {
            return try {
                io.github.jurybu.catlink.remote.RemoteGesturePrefs.saveFromJson(applicationContext, json)
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun getRemoteCapabilities(): String {
            return JSONObject()
                .put("native_moonlight", true)
                .put("max_fps", 144)
                .put("max_lan_bitrate_kbps", io.github.jurybu.catlink.remote.RemoteSessionConfig.MAX_LAN_BITRATE_KBPS)
                .put("hevc_supported", true)
                .put("anti_misclick_rail", true)
                .put("full_pc_keyboard", true)
                .put("virtual_mouse_zero_drift", true)
                .put("idle_auto_disconnect", true)
                .toString()
        }

        @JavascriptInterface
        fun openInlineHtmlWidget(
            htmlText: String,
            title: String,
            fileName: String,
            allowExternalHttps: Boolean,
        ): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.launchInlineHtmlWidget(
                context = this@MainActivity,
                htmlText = htmlText,
                displayTitle = title,
                fileName = fileName,
                allowExternalHttps = allowExternalHttps,
            ).toString()
        }

        @JavascriptInterface
        fun openAttachmentInApp(
            rawUrl: String,
            fileName: String,
            mimeHint: String?,
            expectedBytes: Long,
        ): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.launchInAppViewer(
                context = this@MainActivity,
                rawUrl = rawUrl,
                fileName = fileName,
                mimeHint = mimeHint,
                expectedBytes = expectedBytes,
            ).toString()
        }

        @JavascriptInterface
        fun openAttachmentExternal(
            rawUrl: String,
            fileName: String,
            mimeHint: String?,
        ): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.openExternalAsync(
                context = this@MainActivity,
                rawUrl = rawUrl,
                fileName = fileName,
                mimeHint = mimeHint,
            ) { progress ->
                emitToJs(progress.toEventJson())
            }.toString()
        }

        @JavascriptInterface
        fun saveAttachmentToDownloads(
            rawUrl: String,
            fileName: String,
            mimeHint: String?,
        ): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.saveToDownloadsAsync(
                context = this@MainActivity,
                rawUrl = rawUrl,
                fileName = fileName,
                mimeHint = mimeHint,
            ) { progress ->
                emitToJs(progress.toEventJson())
            }.toString()
        }

        @JavascriptInterface
        fun shareAttachment(
            rawUrl: String,
            fileName: String,
            mimeHint: String?,
        ): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.shareAsync(
                context = this@MainActivity,
                rawUrl = rawUrl,
                fileName = fileName,
                mimeHint = mimeHint,
            ) { progress ->
                emitToJs(progress.toEventJson())
            }.toString()
        }

        @JavascriptInterface
        fun getAttachmentCacheStatusJson(itemsJson: String): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.queryCacheStatusMapJson(
                context = this@MainActivity,
                itemsJson = itemsJson,
            )
        }

        @JavascriptInterface
        fun prefetchAttachmentsJson(itemsJson: String): Boolean {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.prefetchAttachmentsAsync(
                context = this@MainActivity,
                itemsJson = itemsJson,
            ) { eventJson ->
                emitToJs(eventJson)
            }
        }

        @JavascriptInterface
        fun getAttachmentCacheStatsJson(): String {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.getPersistentCacheStatsJson(
                context = applicationContext,
            )
        }

        @JavascriptInterface
        fun clearAttachmentCache(): Boolean {
            return io.github.jurybu.catlink.files.CatLinkAttachmentManager.clearPersistentAttachmentCache(
                context = applicationContext,
            )
        }

        @JavascriptInterface
        fun openNotificationChannelSettings() {
            runOnUiThread {
                try {
                    RelayPushService.ensureNotificationChannels(this@MainActivity)
                    val channelId = CatLinkNativeHelpers.channelIdForSoundStyle(store.loadSoundStyle())
                    val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                    try {
                        val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        }
                        startActivity(fallback)
                    } catch (_: Exception) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun requestIpGeoLocation(requestId: String?): Boolean {
            val cleanReqId = SolarIpGeoLocator.normalizeValidRequestId(requestId) ?: return false
            if (isFinishing || isDestroyed) return false
            return dispatchIpGeoRequest(WeakReference(this@MainActivity), cleanReqId)
        }

        @JavascriptInterface
        fun getWirelessAdbStateJson(): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.getStateJson(applicationContext)
            } catch (_: Throwable) {
                """{"status":"idle","pending_request":null,"active_session":null,"discovery":null,"last_error":null,"updated_at_ms":0}"""
            }
        }

        @JavascriptInterface
        fun refreshWirelessAdbDiscovery(): Boolean {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.refreshDiscoveryAsync(
                    context = applicationContext,
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                )
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun approveWirelessAdb(sessionId: String?, connectPort: Int, pairPort: Int): String {
            return approveWirelessAdbWithCode(sessionId, connectPort, pairPort, "")
        }

        @JavascriptInterface
        fun approveWirelessAdbWithCode(
            sessionId: String?,
            connectPort: Int,
            pairPort: Int,
            pairCode: String?,
        ): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.approvePendingSessionAsync(
                    context = applicationContext,
                    sessionId = sessionId.orEmpty().trim(),
                    overrideConnectPort = connectPort,
                    overridePairPort = pairPort,
                    pairCode = pairCode.orEmpty().trim(),
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "批准无线调试失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun startWirelessAdbPairAssist(sessionId: String?): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.startPairModeAssistAsync(
                    context = this@MainActivity,
                    sessionId = sessionId.orEmpty().trim(),
                    openSettings = true,
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "启动配对监听失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun upgradeWirelessAdbToPair(sessionId: String?): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.upgradeActiveSessionToPairAsync(
                    context = this@MainActivity,
                    sessionId = sessionId.orEmpty().trim(),
                    autoArmAndOpenSettings = true,
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "切换无线配对失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun denyWirelessAdb(sessionId: String?): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.denyPendingSessionAsync(
                    context = applicationContext,
                    sessionId = sessionId.orEmpty().trim(),
                    reason = "user_denied",
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "拒绝无线调试失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun revokeWirelessAdb(sessionId: String?): String {
            return try {
                io.github.jurybu.catlink.adb.AdbAuthorizationManager.revokeActiveSessionAsync(
                    context = applicationContext,
                    sessionId = sessionId.orEmpty().trim(),
                    reason = "revoked_by_phone",
                    notifyGateway = true,
                    emitEvent = { raw -> RelayPushService.broadcastRealtimeEvent(raw) },
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "断开无线调试失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun openWirelessDebuggingSettings(): Boolean {
            return try {
                io.github.jurybu.catlink.adb.WirelessAdbDiscovery.openWirelessDebuggingSettings(this@MainActivity)
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun startPhoneDiagnosticProbeAsync(requestId: String?): Boolean {
            val cleanReqId = requestId.orEmpty().trim().ifBlank { "self_${System.currentTimeMillis()}" }
            val appCtx = applicationContext
            return try {
                Thread({
                    val payload = JSONObject().put("request_id", cleanReqId)
                    try {
                        val rawProbe = io.github.jurybu.catlink.diag.PhoneDiagnosticProbe.collectProbeSnapshotJson(
                            context = appCtx,
                            fromMachine = "self",
                            requestId = cleanReqId,
                        )
                        payload.put("ok", true).put("probe", JSONObject(rawProbe))
                    } catch (t: Throwable) {
                        payload.put("ok", false).put("error", t.message ?: "本机网络探针采集失败")
                    }
                    RelayPushService.broadcastRealtimeEvent(
                        JSONObject()
                            .put("type", "phone_diag_result")
                            .put("data", payload)
                            .toString()
                    )
                }, "catlink-self-diag-probe").apply {
                    isDaemon = true
                    start()
                }
                true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun runPhoneDiagnosticProbeJson(): String {
            return try {
                io.github.jurybu.catlink.diag.PhoneDiagnosticProbe.collectProbeSnapshotJson(
                    context = applicationContext,
                    fromMachine = "self",
                    requestId = "",
                )
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "本机网络探针采集失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun getPendingShareJson(): String {
            return try {
                io.github.jurybu.catlink.files.IncomingShareManager.getPendingShareJson()
            } catch (_: Throwable) {
                ""
            }
        }

        @JavascriptInterface
        fun consumePendingShare(batchId: String?): Boolean {
            return try {
                io.github.jurybu.catlink.files.IncomingShareManager.consumePendingShare(batchId)
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun hasNativeVoiceRecorder(): Boolean = true

        @JavascriptInterface
        fun startNativeVoiceRecording(): String {
            return try {
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                    != PackageManager.PERMISSION_GRANTED
                ) {
                    runOnUiThread {
                        if (!isFinishing && !isDestroyed) {
                            voicePermLauncher.launch(Manifest.permission.RECORD_AUDIO)
                        }
                    }
                    JSONObject()
                        .put("ok", false)
                        .put("code", "PERMISSION_REQUESTING")
                        .put("error", "正在请求麦克风权限")
                        .toString()
                } else {
                    nativeVoiceRecorder.start(applicationContext).toString()
                }
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("code", "START_FAILED")
                    .put("error", t.message ?: "原生录音启动失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun stopNativeVoiceRecording(): String {
            return try {
                nativeVoiceRecorder.stop().toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("code", "STOP_FAILED")
                    .put("error", t.message ?: "停止原生录音失败")
                    .toString()
            }
        }

        @JavascriptInterface
        fun cancelNativeVoiceRecording(): Boolean {
            return try {
                nativeVoiceRecorder.cancel()
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun socialInvoke(method: String, paramsJson: String): String {
            return io.github.jurybu.catlink.social.SocialManager.invoke(
                context = applicationContext,
                method = method,
                paramsJson = paramsJson,
            )
        }

        @JavascriptInterface
        fun socialInvokeAsync(reqId: String, method: String, paramsJson: String) {
            val cleanReqId = reqId.trim()
            val appCtx = applicationContext
            val activityRef = WeakReference(this@MainActivity)
            socialInvokeExecutor.execute {
                val rawResult = try {
                    io.github.jurybu.catlink.social.SocialManager.invoke(
                        context = appCtx,
                        method = method,
                        paramsJson = paramsJson,
                    )
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    JSONObject()
                        .put("ok", false)
                        .put("error", t.message?.takeIf { it.isNotBlank() } ?: "社交操作 $method 失败")
                        .toString()
                }
                val payload = JSONObject()
                    .put("type", "social_invoke_result")
                    .put(
                        "data",
                        JSONObject()
                            .put("req_id", cleanReqId)
                            .put("result", rawResult)
                    )
                    .toString()
                val act = activityRef.get()
                if (act != null && !act.isFinishing && !act.isDestroyed) {
                    act.emitToJs(payload)
                }
            }
        }

        @JavascriptInterface
        fun getLocalBridgeSecret(): String = RelayPushService.localBridgeSecret

        @JavascriptInterface
        fun getOnlineMachinesJson(): String {
            return try {
                RelayPushService.getOnlineMachinesJson()
            } catch (_: Throwable) {
                """{"authoritative":false,"source":"cloud_5g","online_machines":[],"online_peers":[],"observed_at_ms":0}"""
            }
        }

        @JavascriptInterface
        fun adoptIncomingShareToOutboxVault(batchId: String?, keptFileIdsJson: String?): String {
            return try {
                val keptIds = LinkedHashSet<String>()
                val rawJson = keptFileIdsJson?.trim().orEmpty()
                if (rawJson.startsWith("[")) {
                    val arr = JSONArray(rawJson)
                    for (i in 0 until arr.length()) {
                        val id = arr.optString(i, "").trim()
                        if (id.isNotEmpty()) keptIds.add(id)
                    }
                }
                val vault = RelayPushService.getOutboxVault(applicationContext)
                io.github.jurybu.catlink.files.IncomingShareManager.adoptBatchFilesToOutboxVault(
                    cacheDir = applicationContext.cacheDir,
                    batchId = batchId.orEmpty().trim(),
                    keptFileIds = keptIds,
                    vault = vault,
                ).toString()
            } catch (t: Throwable) {
                JSONObject()
                    .put("ok", false)
                    .put("error", t.message ?: "ADOPT_FAILED")
                    .toString()
            }
        }

        @JavascriptInterface
        fun deleteOutboxVaultFile(vaultId: String?): Boolean {
            val clean = vaultId?.trim().orEmpty()
            if (clean.isEmpty()) return false
            if (RelayPushService.getActiveRunningOutboxVaultIds().contains(clean)) {
                return false
            }
            return try {
                RelayPushService.getOutboxVault(applicationContext).delete(clean)
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun reconcileOutboxVault(activeVaultIdsJson: String?): Int {
            return try {
                val activeIds = LinkedHashSet<String>()
                val rawJson = activeVaultIdsJson?.trim().orEmpty()
                if (rawJson.startsWith("[")) {
                    val arr = JSONArray(rawJson)
                    for (i in 0 until arr.length()) {
                        val id = arr.optString(i, "").trim()
                        if (id.isNotEmpty()) activeIds.add(id)
                    }
                }
                activeIds.addAll(RelayPushService.getProtectedOutboxVaultIds())
                RelayPushService.getOutboxVault(applicationContext).reconcileOrphans(activeIds)
            } catch (_: Throwable) {
                0
            }
        }

        @JavascriptInterface
        fun getOutboxVaultStatsJson(): String {
            return try {
                val vault = RelayPushService.getOutboxVault(applicationContext)
                JSONObject()
                    .put("total_bytes", vault.totalBytes())
                    .put("file_count", vault.listIds().size)
                    .toString()
            } catch (_: Throwable) {
                """{"total_bytes":0,"file_count":0}"""
            }
        }

        @JavascriptInterface
        fun getSocialLocalBaseUrl(): String = ""
    }

    companion object {
        const val EXTRA_FROM_SHARE_INGRESS = "io.github.jurybu.catlink.EXTRA_FROM_SHARE_INGRESS"
        private const val OUTBOX_VAULT_ASSET_PATH_PREFIX = "/outbox-vault/"
        private const val MAX_LOCAL_DOWNLOAD_BYTES = 4L * 1024L * 1024L * 1024L

        private fun dispatchIpGeoRequest(
            activityRef: WeakReference<MainActivity>,
            cleanReqId: String,
        ): Boolean {
            return SolarIpGeoLocator.fetchLocationAsync(cleanReqId) { resolvedReqId, result ->
                val activity = activityRef.get() ?: return@fetchLocationAsync
                if (activity.isFinishing || activity.isDestroyed) return@fetchLocationAsync
                val payload = JSONObject()
                    .put("type", "ip_geo_result")
                    .put("request_id", resolvedReqId)
                    .put("data", result.toJson())
                    .toString()
                activity.emitToJs(payload)
            }
        }

        private val localDownloadExecutor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "catlink-local-download").apply {
                isDaemon = true
            }
        }

        private val socialInvokeExecutor = Executors.newFixedThreadPool(3) { runnable ->
            Thread(runnable, "catlink-social-js-invoke").apply {
                isDaemon = true
            }
        }

        private val localDownloadClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .followRedirects(false)
                .followSslRedirects(false)
                .build()
        }
    }
}
