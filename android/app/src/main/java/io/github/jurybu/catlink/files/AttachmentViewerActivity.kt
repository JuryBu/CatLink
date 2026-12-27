package io.github.jurybu.catlink.files

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ClipDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.graphics.pdf.PdfRenderer
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.ParcelFileDescriptor
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.MediaController
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import android.widget.VideoView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.github.jurybu.catlink.BuildConfig
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.WebOtaManager
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Dedicated full-screen native attachment viewer supporting:
 * - Standalone offline 3D WebGL2 HTML showcases (isolated hardware-accelerated WebView, zero JS bridge,
 *   touch zoom unlocked for Three.js OrbitControls, strict zero-http / zero-internal-host sandbox)
 * - Offline virtual-host reader for Markdown, plain text / formatted JSON, OOXML (.docx / .xlsx / .pptx),
 *   LaTeX / BibTeX, RFC4180 CSV / TSV, sandboxed SVG, and zero-extraction ZIP archive manifests
 * - Native Android VideoView + MediaController video playback and MediaPlayer audio playback
 * - Native Android PdfRenderer multi-page viewer with debounced viewport scheduling & bounded RAM (<= 48 MiB)
 * - Bottom action sheet: Open with external apps, Save to Downloads/CatLink, Forward / Share
 */
class AttachmentViewerActivity : ComponentActivity() {

    private val workerExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-viewer-worker").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val destroyed = AtomicBoolean(false)
    private val loadGeneration = AtomicInteger(0)

    @Volatile
    private var activeDownloadHandle: CatLinkAttachmentManager.DownloadAttachHandle? = null

    @Volatile
    private var explicitCancelRequested: Boolean = false

    private lateinit var rootFrame: FrameLayout
    private lateinit var topBar: LinearLayout
    private lateinit var titleView: TextView
    private lateinit var subtitleView: TextView
    private lateinit var contentHost: FrameLayout
    private lateinit var loadingContainer: LinearLayout
    private lateinit var loadingTitleView: TextView
    private lateinit var loadingProgressBar: ProgressBar
    private lateinit var loadingStatusText: TextView
    private var loadingActionsRow: LinearLayout? = null
    private lateinit var fullscreenExitPill: TextView
    private lateinit var sheetScrim: FrameLayout
    private lateinit var sheetPanel: LinearLayout
    private var fullscreenTileTitleView: TextView? = null

    private var viewerWebView: WebView? = null
    private var videoContainer: FrameLayout? = null
    private var videoView: VideoView? = null
    private var videoMediaController: MediaController? = null
    private var videoResumePositionMs: Int = 0
    private var videoPrepared: Boolean = false
    private var videoShouldAutoPlay: Boolean = true
    private var videoPendingShowControllerAfterLayout: Boolean = false

    private var audioPlayer: MediaPlayer? = null
    private var audioPrepared: Boolean = false
    private var audioShouldAutoPlay: Boolean = false
    private var audioUserSeeking: Boolean = false
    private var audioSeekBar: SeekBar? = null
    private var audioCurrentTimeView: TextView? = null
    private var audioTotalTimeView: TextView? = null
    private var audioPlayPauseBtn: TextView? = null
    private var audioStatusView: TextView? = null
    private var audioFocusRequest: AudioFocusRequest? = null

    @Volatile
    private var isActivityResumed: Boolean = false

    private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (destroyed.get()) return@OnAudioFocusChangeListener
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            runOnUiThread {
                if (destroyed.get()) return@runOnUiThread
                val mp = audioPlayer
                if (mp != null && audioPrepared) {
                    try {
                        if (mp.isPlaying) {
                            mp.pause()
                            mainHandler.removeCallbacks(audioProgressTickRunnable)
                            audioPlayPauseBtn?.text = "▶ 播放"
                            audioStatusView?.text = "已暂停"
                        }
                    } catch (_: Exception) {
                    }
                }
                val vv = videoView
                if (vv != null) {
                    try {
                        if (vv.isPlaying) {
                            videoResumePositionMs = vv.currentPosition.coerceAtLeast(0)
                            videoShouldAutoPlay = false
                            vv.pause()
                        }
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    private fun requestMediaAudioFocus() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
            val existing = audioFocusRequest
            if (existing != null) {
                am.requestAudioFocus(existing)
                return
            }
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build()
                )
                .setOnAudioFocusChangeListener(audioFocusChangeListener, mainHandler)
                .build()
            audioFocusRequest = req
            am.requestAudioFocus(req)
        } catch (_: Exception) {
        }
    }

    private fun abandonMediaAudioFocus() {
        val req = audioFocusRequest ?: return
        audioFocusRequest = null
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            am?.abandonAudioFocusRequest(req)
        } catch (_: Exception) {
        }
    }

    private val audioProgressTickRunnable = object : Runnable {
        override fun run() {
            if (destroyed.get()) return
            val mp = audioPlayer ?: return
            if (!audioPrepared) return
            try {
                val pos = mp.currentPosition.coerceAtLeast(0)
                if (!audioUserSeeking) {
                    audioSeekBar?.progress = pos
                    audioCurrentTimeView?.text = AttachmentFileHelpers.formatMediaDurationMs(pos.toLong())
                }
                if (mp.isPlaying) {
                    mainHandler.postDelayed(this, 250L)
                }
            } catch (_: Exception) {
            }
        }
    }

    private var pdfScrollView: ScrollView? = null
    private var pdfContainer: LinearLayout? = null
    private var pdfControlsRow: LinearLayout? = null
    private var pdfPagePill: TextView? = null
    private var pdfZoomButton: TextView? = null

    private val pdfLock = Any()
    private var pdfPfd: ParcelFileDescriptor? = null
    private var pdfRenderer: PdfRenderer? = null
    private var pdfPageCount: Int = 0
    private var pdfZoomScale: Float = 1.0f
    private val pdfPageViews = mutableListOf<ImageView>()
    private val pdfPageAspects = mutableMapOf<Int, Float>()
    private val pdfRenderedBitmaps = LinkedHashMap<Int, Bitmap>(8, 0.75f, true)
    private val pdfLoadingPages = mutableSetOf<Int>()

    @Volatile
    private var pdfVisibleMin: Int = 0

    @Volatile
    private var pdfVisibleMax: Int = 2

    private val pdfScrollDebounceRunnable = Runnable {
        if (!destroyed.get()) {
            updateVisiblePdfPages()
        }
    }

    private var rawUrl: String = ""
    private var inlineTempFilePath: String = ""
    private var displayTitleOverride: String = ""
    private var fileName: String = "file"
    private var mimeType: String = "application/octet-stream"
    private var expectedBytes: Long = 0L
    private var bucketId: String = ""
    private var isSocialMediaPreview: Boolean = false
    private var sourceEntityId: String = ""

    @Volatile
    private var allowExternalHttps: Boolean = false

    @Volatile
    private var blockedExternalCount: Int = 0
    private var externalCdnRowView: TextView? = null
    @Volatile
    private var lastMarkdownText: String? = null

    @Volatile
    private var cachedFile: File? = null
    private var isFullscreen: Boolean = false
    private var isDarkMode: Boolean = true
    private var safeLeftPx: Int = 0
    private var safeTopPx: Int = 0
    private var safeRightPx: Int = 0
    private var safeBottomPx: Int = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        isDarkMode = CatLinkAttachmentManager.lastUiDarkTheme
            ?: ((resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)

        rawUrl = intent.getStringExtra(EXTRA_URL).orEmpty().trim()
        inlineTempFilePath = intent.getStringExtra(EXTRA_INLINE_LOCAL_PATH).orEmpty().trim()
        displayTitleOverride = intent.getStringExtra(EXTRA_DISPLAY_TITLE).orEmpty().trim()
        allowExternalHttps = intent.getBooleanExtra(EXTRA_ALLOW_EXTERNAL_HTTPS, false)
        fileName = AttachmentFileHelpers.sanitizeAttachmentFileName(
            intent.getStringExtra(EXTRA_NAME).orEmpty().ifBlank { "catlink_file" }
        )
        mimeType = AttachmentFileHelpers.resolveMimeType(fileName, intent.getStringExtra(EXTRA_MIME))
        expectedBytes = intent.getLongExtra(EXTRA_BYTES, 0L).coerceAtLeast(0L)
        sourceEntityId = io.github.jurybu.catlink.RelayPushService.activeEntityInUi.trim()

        isSocialMediaPreview = AttachmentFileHelpers.canonicalizeCacheUrl(rawUrl)?.startsWith("/social-media/") == true
        bucketId = if (inlineTempFilePath.isNotBlank()) {
            "inline_widgets"
        } else {
            CatLinkAttachmentManager.resolveBucketId(applicationContext, rawUrl, fileName)
        }
        CatLinkAttachmentManager.markBucketActive(bucketId)

        buildUi()
        applyWindowInsets()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (sheetScrim.visibility == View.VISIBLE) {
                    hideActionSheet()
                    return
                }
                if (isFullscreen) {
                    setImmersiveFullscreen(false)
                    return
                }
                val wv = viewerWebView
                if (wv != null && wv.canGoBack()) {
                    wv.goBack()
                    return
                }
                handleViewerCloseRequested()
            }
        })

        if (inlineTempFilePath.isNotBlank()) {
            val inlineFile = resolveValidatedInlineFile(inlineTempFilePath)
            if (inlineFile == null || !inlineFile.isFile) {
                showErrorCard("内联交互网页缓存不可用，请返回后重试")
                return
            }
            cachedFile = inlineFile
            expectedBytes = inlineFile.length()
            renderStandaloneHtmlWebGl(inlineFile)
            return
        }

        if (rawUrl.isBlank()) {
            showErrorCard("文件链接无效，无法打开")
            return
        }
        // Mark viewer foreground BEFORE starting the download so the MainActivity.onPause ->
        // AttachmentViewerActivity.onCreate -> onResume handoff never posts a stale 1%
        // "downloading in background" notification that then gets frozen during foreground viewing.
        setViewerForegroundActive(true)
        startLoadAndRender(forceRedownload = false)
    }

    private fun setViewerForegroundActive(active: Boolean) {
        if (active) {
            if (!isActivityResumed && !destroyed.get() && !isFinishing) {
                isActivityResumed = true
                CatLinkAttachmentManager.onViewerResumed()
            }
        } else {
            if (isActivityResumed) {
                isActivityResumed = false
                CatLinkAttachmentManager.onViewerPaused()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val nextRawUrl = intent.getStringExtra(EXTRA_URL).orEmpty().trim()
        val nextInlinePath = intent.getStringExtra(EXTRA_INLINE_LOCAL_PATH).orEmpty().trim()
        val nextDisplayTitle = intent.getStringExtra(EXTRA_DISPLAY_TITLE).orEmpty().trim()
        val nextAllowExternal = intent.getBooleanExtra(EXTRA_ALLOW_EXTERNAL_HTTPS, false)
        val nextFileName = AttachmentFileHelpers.sanitizeAttachmentFileName(
            intent.getStringExtra(EXTRA_NAME).orEmpty().ifBlank { "catlink_file" }
        )
        val nextMime = AttachmentFileHelpers.resolveMimeType(nextFileName, intent.getStringExtra(EXTRA_MIME))
        val nextBytes = intent.getLongExtra(EXTRA_BYTES, 0L).coerceAtLeast(0L)

        // If tapping the notification for the exact file already open or loading here, stay put cleanly.
        if (nextInlinePath.isBlank() &&
            inlineTempFilePath.isBlank() &&
            nextRawUrl.isNotEmpty() &&
            nextRawUrl == rawUrl &&
            nextFileName == fileName &&
            (cachedFile != null || activeDownloadHandle?.isRunning() == true)
        ) {
            return
        }

        val prevHandle = activeDownloadHandle
        activeDownloadHandle = null
        if (prevHandle != null) {
            if (isSocialMediaPreview) {
                prevHandle.cancelDownload()
            } else {
                prevHandle.detachToBackground()
            }
        }
        if (bucketId.isNotBlank()) {
            CatLinkAttachmentManager.unmarkBucketActive(bucketId)
            if (isSocialMediaPreview) {
                CatLinkAttachmentManager.cleanupSocialPreviewBucket(applicationContext, bucketId)
            }
        }

        rawUrl = nextRawUrl
        inlineTempFilePath = nextInlinePath
        displayTitleOverride = nextDisplayTitle
        allowExternalHttps = nextAllowExternal
        fileName = nextFileName
        mimeType = nextMime
        expectedBytes = nextBytes
        cachedFile = null
        lastMarkdownText = null
        isSocialMediaPreview = AttachmentFileHelpers.canonicalizeCacheUrl(rawUrl)?.startsWith("/social-media/") == true
        bucketId = if (inlineTempFilePath.isNotBlank()) {
            "inline_widgets"
        } else {
            CatLinkAttachmentManager.resolveBucketId(applicationContext, rawUrl, fileName)
        }
        CatLinkAttachmentManager.markBucketActive(bucketId)

        titleView.text = displayTitleOverride.ifBlank { fileName }
        loadingTitleView.text = fileName
        subtitleView.text = buildSubtitle(expectedBytes, "准备打开...")

        if (inlineTempFilePath.isNotBlank()) {
            val inlineFile = resolveValidatedInlineFile(inlineTempFilePath)
            if (inlineFile == null || !inlineFile.isFile) {
                showErrorCard("内联交互网页缓存不可用，请返回后重试")
                return
            }
            cachedFile = inlineFile
            expectedBytes = inlineFile.length()
            renderStandaloneHtmlWebGl(inlineFile)
            return
        }
        if (rawUrl.isBlank()) {
            showErrorCard("文件链接无效，无法打开")
            return
        }
        // Mark viewer foreground BEFORE starting the download so onNewIntent -> onResume
        // never posts or keeps a stale background notification for the active foreground file.
        setViewerForegroundActive(true)
        startLoadAndRender(forceRedownload = false)
    }

    override fun onResume() {
        super.onResume()
        setViewerForegroundActive(true)
        try {
            viewerWebView?.onResume()
        } catch (_: Exception) {
        }
        val vv = videoView
        if (vv != null && videoPrepared && videoShouldAutoPlay) {
            try {
                if (!vv.isPlaying) {
                    if (videoResumePositionMs > 0) {
                        vv.seekTo(videoResumePositionMs)
                    }
                    requestMediaAudioFocus()
                    vv.start()
                }
            } catch (_: Exception) {
            }
        }
        val mp = audioPlayer
        if (mp != null && audioPrepared && audioShouldAutoPlay) {
            try {
                if (!mp.isPlaying) {
                    requestMediaAudioFocus()
                    mp.start()
                    audioPlayPauseBtn?.text = "❚❚ 暂停"
                    val cachedBytes = cachedFile?.length() ?: 0L
                    audioStatusView?.text = if (cachedBytes > 0L) {
                        "正在播放 · ${AttachmentFileHelpers.formatBytesReadable(cachedBytes)}"
                    } else {
                        "正在播放"
                    }
                    mainHandler.removeCallbacks(audioProgressTickRunnable)
                    mainHandler.post(audioProgressTickRunnable)
                }
            } catch (_: Exception) {
                abandonMediaAudioFocus()
                audioShouldAutoPlay = false
                audioPlayPauseBtn?.text = "▶ 播放"
                audioStatusView?.text = "已就绪 · 点击播放"
            }
        }
    }

    override fun onPause() {
        setViewerForegroundActive(false)
        try {
            viewerWebView?.onPause()
        } catch (_: Exception) {
        }
        val vv = videoView
        if (vv != null) {
            try {
                videoResumePositionMs = vv.currentPosition.coerceAtLeast(0)
                videoShouldAutoPlay = vv.isPlaying
                if (vv.isPlaying) {
                    vv.pause()
                }
            } catch (_: Exception) {
            }
            try {
                videoMediaController?.hide()
            } catch (_: Exception) {
            }
            abandonMediaAudioFocus()
        }
        val mp = audioPlayer
        if (mp != null && audioPrepared) {
            audioShouldAutoPlay = false
            mainHandler.removeCallbacks(audioProgressTickRunnable)
            try {
                if (mp.isPlaying) {
                    mp.pause()
                    audioPlayPauseBtn?.text = "▶ 播放"
                    audioStatusView?.text = "已暂停"
                }
            } catch (_: Exception) {
            }
            abandonMediaAudioFocus()
        }
        super.onPause()
    }

    override fun onStop() {
        setViewerForegroundActive(false)
        super.onStop()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        ViewCompat.requestApplyInsets(rootFrame)
        if (pdfPageCount > 0 && pdfPageViews.isNotEmpty()) {
            val dispW = (resources.displayMetrics.widthPixels - safeLeftPx - safeRightPx - dp(20)).coerceAtLeast(300)
            for (i in pdfPageViews.indices) {
                val aspect = pdfPageAspects[i] ?: 1.414f
                val pf = pdfPageViews[i].parent as? ViewGroup
                val lp = pf?.layoutParams as? LinearLayout.LayoutParams
                if (pf != null && lp != null) {
                    lp.height = (dispW * aspect).toInt().coerceAtLeast(dp(180))
                    pf.layoutParams = lp
                }
            }
            loadGeneration.incrementAndGet()
            clearPdfBitmapCache()
            pdfScrollView?.post { updateVisiblePdfPages() }
        }
    }

    override fun onDestroy() {
        destroyed.set(true)
        setViewerForegroundActive(false)
        lastMarkdownText = null
        loadGeneration.incrementAndGet()
        val dlHandle = activeDownloadHandle
        activeDownloadHandle = null
        if (dlHandle != null) {
            if (isSocialMediaPreview || explicitCancelRequested) {
                dlHandle.cancelDownload()
            } else {
                dlHandle.detachToBackground()
            }
        }
        mainHandler.removeCallbacksAndMessages(null)
        CatLinkAttachmentManager.unmarkBucketActive(bucketId)
        if (isSocialMediaPreview && bucketId.isNotBlank()) {
            CatLinkAttachmentManager.cleanupSocialPreviewBucket(applicationContext, bucketId)
        }
        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        workerExecutor.shutdownNow()
        if (inlineTempFilePath.isNotBlank()) {
            try {
                resolveValidatedInlineFile(inlineTempFilePath)?.delete()
            } catch (_: Exception) {
            }
        }
        super.onDestroy()
    }

    private fun resolveValidatedInlineFile(path: String): File? {
        return try {
            val inlineRoot = File(CatLinkAttachmentManager.cacheRootDir(applicationContext), "inline_widgets").canonicalFile
            val candidate = File(path).canonicalFile
            if (candidate.path.startsWith(inlineRoot.path + File.separator)) candidate else null
        } catch (_: Exception) {
            null
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun buildUi() {
        val bgColor = if (isDarkMode) Color.parseColor("#11151d") else Color.parseColor("#f4f7fb")
        val barColor = if (isDarkMode) Color.parseColor("#E6161b26") else Color.parseColor("#F2ffffff")
        val fgColor = if (isDarkMode) Color.parseColor("#f1f5f9") else Color.parseColor("#0f172a")
        val mutedColor = if (isDarkMode) Color.parseColor("#94a3b8") else Color.parseColor("#64748b")

        rootFrame = FrameLayout(this).apply {
            setBackgroundColor(bgColor)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val mainColumn = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        // Clean QQ-aligned top bar: [<-] Title/Subtitle [compact fullscreen icon for HTML] [外部] [...]
        topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(barColor)
            setPadding(dp(6), dp(8), dp(6), dp(8))
            elevation = dp(4).toFloat()
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

        val backBtn = makeTopBarButton("←", fgColor, "返回") {
            handleViewerCloseRequested()
        }
        topBar.addView(backBtn)

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(4), 0, dp(6), 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        titleView = TextView(this).apply {
            text = displayTitleOverride.ifBlank { fileName }
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.MIDDLE
        }
        subtitleView = TextView(this).apply {
            text = buildSubtitle(expectedBytes, "准备打开...")
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        titleCol.addView(titleView)
        titleCol.addView(subtitleView)
        topBar.addView(titleCol)

        val viewerMode = AttachmentFileHelpers.resolveViewerMode(fileName, mimeType)
        if (viewerMode == AttachmentFileHelpers.ViewerMode.HTML_WEBGL ||
            viewerMode == AttachmentFileHelpers.ViewerMode.VIDEO
        ) {
            val fsIconBtn = makeTopBarPill("⛶", fgColor, isDarkMode) {
                setImmersiveFullscreen(!isFullscreen)
            }.apply {
                contentDescription = "切换全屏"
            }
            topBar.addView(fsIconBtn)
        }

        val forwardColor = if (isDarkMode) Color.parseColor("#34d399") else Color.parseColor("#047857")
        val forwardQuickBtn = makeTopBarPill("转发", forwardColor, isDarkMode) {
            triggerInAppForward()
        }
        topBar.addView(forwardQuickBtn)

        val externalColor = if (isDarkMode) Color.parseColor("#38bdf8") else Color.parseColor("#0369a1")
        val externalQuickBtn = makeTopBarPill("外部", externalColor, isDarkMode) {
            val file = cachedFile
            if (file != null && file.isFile) {
                CatLinkAttachmentManager.openLocalFileWithExternalApp(this, file, mimeType)
            } else {
                CatLinkAttachmentManager.openExternalAsync(this, rawUrl, fileName, mimeType)
            }
        }
        topBar.addView(externalQuickBtn)

        val moreBtn = makeTopBarButton("···", fgColor, "更多操作") {
            showActionSheet()
        }
        topBar.addView(moreBtn)

        mainColumn.addView(topBar)

        contentHost = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
        }

        loadingContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        loadingTitleView = TextView(this).apply {
            text = fileName
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.MIDDLE
        }
        val trackBg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(5).toFloat()
            setColor(if (isDarkMode) Color.parseColor("#2A3446") else Color.parseColor("#DDE4EE"))
        }
        val fillGradient = GradientDrawable(
            GradientDrawable.Orientation.LEFT_RIGHT,
            if (isDarkMode) {
                intArrayOf(Color.parseColor("#0EA5E9"), Color.parseColor("#38BDF8"))
            } else {
                intArrayOf(Color.parseColor("#0284C7"), Color.parseColor("#38BDF8"))
            },
        ).apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(5).toFloat()
        }
        val progressClip = ClipDrawable(fillGradient, Gravity.START, ClipDrawable.HORIZONTAL)
        val barDrawable = LayerDrawable(arrayOf(trackBg, progressClip)).apply {
            setId(0, android.R.id.background)
            setId(1, android.R.id.progress)
        }
        loadingProgressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            progress = 20
            isIndeterminate = false
            progressDrawable = barDrawable
            layoutParams = LinearLayout.LayoutParams(dp(260), dp(10)).apply {
                topMargin = dp(18)
            }
        }
        loadingStatusText = TextView(this).apply {
            text = "正在拉取文件..."
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = dp(10)
            }
        }
        loadingContainer.addView(loadingTitleView)
        loadingContainer.addView(loadingProgressBar)
        loadingContainer.addView(loadingStatusText)

        if (!isSocialMediaPreview && inlineTempFilePath.isBlank()) {
            val actionsRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    topMargin = dp(20)
                }
            }
            val bgBtn = TextView(this).apply {
                text = "后台继续下载"
                setTextColor(if (isDarkMode) Color.parseColor("#38bdf8") else Color.parseColor("#0284c7"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(dp(16), dp(9), dp(16), dp(9))
                background = GradientDrawable().apply {
                    setColor(if (isDarkMode) Color.parseColor("#2638bdf8") else Color.parseColor("#1a0284c7"))
                    cornerRadius = dp(18).toFloat()
                    setStroke(dp(1), if (isDarkMode) Color.parseColor("#5538bdf8") else Color.parseColor("#440284c7"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    marginEnd = dp(10)
                }
                setOnClickListener { moveDownloadToBackgroundAndFinish() }
            }
            val cancelBtn = TextView(this).apply {
                text = "取消下载"
                setTextColor(if (isDarkMode) Color.parseColor("#fca5a5") else Color.parseColor("#b91c1c"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(dp(16), dp(9), dp(16), dp(9))
                background = GradientDrawable().apply {
                    setColor(if (isDarkMode) Color.parseColor("#24ef4444") else Color.parseColor("#14dc2626"))
                    cornerRadius = dp(18).toFloat()
                    setStroke(dp(1), if (isDarkMode) Color.parseColor("#44ef4444") else Color.parseColor("#33dc2626"))
                }
                setOnClickListener { explicitCancelAndFinish() }
            }
            actionsRow.addView(bgBtn)
            actionsRow.addView(cancelBtn)
            loadingActionsRow = actionsRow
            loadingContainer.addView(actionsRow)
        }
        contentHost.addView(loadingContainer)

        mainColumn.addView(contentHost)
        rootFrame.addView(mainColumn)

        fullscreenExitPill = TextView(this).apply {
            text = "退出全屏 · 菜单"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(12), dp(7), dp(12), dp(7))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#AA0f172a"))
                cornerRadius = dp(20).toFloat()
                setStroke(dp(1), Color.parseColor("#55ffffff"))
            }
            visibility = View.GONE
            setOnClickListener { setImmersiveFullscreen(false) }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.END,
            ).apply {
                topMargin = dp(14)
                marginEnd = dp(14)
            }
        }
        rootFrame.addView(fullscreenExitPill)

        buildBottomActionSheet()
        rootFrame.addView(sheetScrim)

        setContentView(rootFrame)

        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDarkMode
        controller.isAppearanceLightNavigationBars = !isDarkMode
    }

    private fun makeTopBarButton(label: String, color: Int, desc: String, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = label
            contentDescription = desc
            setTextColor(color)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            minWidth = dp(38)
            minHeight = dp(38)
            setPadding(dp(6), dp(4), dp(6), dp(4))
            setOnClickListener { onClick() }
        }
    }

    private fun makeTopBarPill(label: String, textColor: Int, dark: Boolean, onClick: () -> Unit): TextView {
        return TextView(this).apply {
            text = label
            setTextColor(textColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(9), dp(5), dp(9), dp(5))
            background = GradientDrawable().apply {
                setColor(if (dark) Color.parseColor("#26ffffff") else Color.parseColor("#140284c7"))
                cornerRadius = dp(16).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginEnd = dp(5)
            }
            setOnClickListener { onClick() }
        }
    }

    private fun buildBottomActionSheet() {
        val panelBg = if (isDarkMode) Color.parseColor("#1c2230") else Color.parseColor("#ffffff")
        val cardBg = if (isDarkMode) Color.parseColor("#262f42") else Color.parseColor("#f1f5f9")
        val fgColor = if (isDarkMode) Color.parseColor("#f8fafc") else Color.parseColor("#0f172a")
        val mutedColor = if (isDarkMode) Color.parseColor("#94a3b8") else Color.parseColor("#64748b")

        sheetScrim = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#88000000"))
            visibility = View.GONE
            isClickable = true
            setOnClickListener { hideActionSheet() }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        sheetPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isClickable = true
            setPadding(dp(16), dp(14), dp(16), dp(20))
            background = GradientDrawable().apply {
                setColor(panelBg)
                val r = dp(22).toFloat()
                cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            )
        }

        val hdr = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(14)
            }
        }
        val hdrTitle = TextView(this).apply {
            text = "文件操作 · $fileName"
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.MIDDLE
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val closeBtn = TextView(this).apply {
            text = "✕"
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setPadding(dp(10), dp(4), dp(4), dp(4))
            setOnClickListener { hideActionSheet() }
        }
        hdr.addView(hdrTitle)
        hdr.addView(closeBtn)
        sheetPanel.addView(hdr)

        val row1 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(10)
            }
        }
        val externalShortHint = AttachmentFileHelpers.resolveExternalAppShortHint(fileName, mimeType)
        row1.addView(makeSheetActionTile("↪", "转发到对话", "猫猫连线内转发", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            triggerInAppForward()
        })
        row1.addView(makeSheetActionTile("↗", "其他应用", externalShortHint, cardBg, fgColor, mutedColor) {
            hideActionSheet()
            val f = cachedFile
            if (f != null && f.isFile) {
                CatLinkAttachmentManager.openLocalFileWithExternalApp(this, f, mimeType)
            } else {
                CatLinkAttachmentManager.openExternalAsync(this, rawUrl, fileName, mimeType)
            }
        })
        row1.addView(makeSheetActionTile("↓", "保存到手机", "手机下载目录", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            val f = cachedFile
            if (f != null && f.isFile) {
                CatLinkAttachmentManager.saveLocalFileToDownloadsAsync(this, f, fileName, mimeType)
            } else {
                CatLinkAttachmentManager.saveToDownloadsAsync(this, rawUrl, fileName, mimeType)
            }
        })
        sheetPanel.addView(row1)

        val row2 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                bottomMargin = dp(10)
            }
        }
        row2.addView(makeSheetActionTile("⇄", "分享到外部", "微信 / QQ 等应用", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            val f = cachedFile
            if (f != null && f.isFile) {
                CatLinkAttachmentManager.shareLocalFileToApps(this, f, mimeType)
            } else {
                CatLinkAttachmentManager.shareAsync(this, rawUrl, fileName, mimeType)
            }
        })
        val fsSubLabel = when (AttachmentFileHelpers.resolveViewerMode(fileName, mimeType)) {
            AttachmentFileHelpers.ViewerMode.HTML_WEBGL -> "纯净看展台"
            AttachmentFileHelpers.ViewerMode.VIDEO -> "沉浸看视频"
            else -> "隐藏顶部栏"
        }
        val fsTile = makeSheetActionTile(
            "⛶",
            if (isFullscreen) "退出全屏" else "沉浸全屏",
            fsSubLabel,
            cardBg,
            fgColor,
            mutedColor,
            onTitleCreated = { fullscreenTileTitleView = it },
        ) {
            hideActionSheet()
            setImmersiveFullscreen(!isFullscreen)
        }
        row2.addView(fsTile)
        row2.addView(
            makeSheetActionTile(
                "↻",
                if (inlineTempFilePath.isNotBlank()) "刷新画布" else "重新下载",
                if (inlineTempFilePath.isNotBlank()) "重载交互视图" else "刷新最新文件",
                cardBg,
                fgColor,
                mutedColor,
            ) {
                hideActionSheet()
                if (inlineTempFilePath.isNotBlank()) {
                    cachedFile?.takeIf { it.isFile }?.let { renderStandaloneHtmlWebGl(it) }
                } else {
                    startLoadAndRender(forceRedownload = true)
                }
            }
        )
        sheetPanel.addView(row2)

        if (AttachmentFileHelpers.resolveViewerMode(fileName, mimeType) == AttachmentFileHelpers.ViewerMode.HTML_WEBGL) {
            val cdnToggleRow = TextView(this).apply {
                text = if (allowExternalHttps) "🛡  切回严格离线沙盒" else "🌐  允许外部脚本并重载"
                setTextColor(if (isDarkMode) Color.parseColor("#fcd34d") else Color.parseColor("#b45309"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(dp(14), dp(11), dp(14), dp(11))
                background = GradientDrawable().apply {
                    setColor(if (isDarkMode) Color.parseColor("#33f59e0b") else Color.parseColor("#1ef59e0b"))
                    cornerRadius = dp(14).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    marginStart = dp(4)
                    marginEnd = dp(4)
                    bottomMargin = dp(8)
                }
                setOnClickListener {
                    hideActionSheet()
                    allowExternalHttps = !allowExternalHttps
                    externalCdnRowView?.text =
                        if (allowExternalHttps) "🛡  切回严格离线沙盒" else "🌐  允许外部脚本并重载"
                    val f = cachedFile
                    if (f != null && f.isFile) {
                        renderStandaloneHtmlWebGl(f)
                        Toast.makeText(
                            this@AttachmentViewerActivity,
                            if (allowExternalHttps) "已允许外部 HTTPS 脚本并重载画布" else "已切回严格离线沙盒",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            }
            externalCdnRowView = cdnToggleRow
            sheetPanel.addView(cdnToggleRow)
        }

        if (AttachmentFileHelpers.resolveViewerMode(fileName, mimeType) == AttachmentFileHelpers.ViewerMode.MARKDOWN) {
            val copyContentRow = TextView(this).apply {
                text = "📋  复制 Markdown 全文"
                setTextColor(fgColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(dp(14), dp(11), dp(14), dp(11))
                background = GradientDrawable().apply {
                    setColor(cardBg)
                    cornerRadius = dp(14).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    marginStart = dp(4)
                    marginEnd = dp(4)
                    bottomMargin = dp(8)
                }
                setOnClickListener {
                    hideActionSheet()
                    val full = lastMarkdownText
                    if (full == null) {
                        Toast.makeText(this@AttachmentViewerActivity, "文档尚未加载完成，请稍后再试", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    if (full.isEmpty()) {
                        Toast.makeText(this@AttachmentViewerActivity, "文档内容为空", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    try {
                        // Guard Android Binder 1 MiB IPC ceiling to avoid TransactionTooLargeException
                        val maxCopyChars = 240_000
                        val clipText = if (full.length > maxCopyChars) full.substring(0, maxCopyChars) else full
                        val cm = getSystemService(CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText(fileName, clipText))
                        val tip = if (full.length > maxCopyChars) "文档较长，已复制前 24 万字" else "已复制 Markdown 全文"
                        Toast.makeText(this@AttachmentViewerActivity, tip, Toast.LENGTH_SHORT).show()
                    } catch (_: Throwable) {
                        Toast.makeText(this@AttachmentViewerActivity, "复制失败，文档内容过大", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            sheetPanel.addView(copyContentRow)
        }

        val copyNameRow = TextView(this).apply {
            text = "⧉  复制文件名"
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(14), dp(11), dp(14), dp(11))
            background = GradientDrawable().apply {
                setColor(cardBg)
                cornerRadius = dp(14).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(4)
                marginEnd = dp(4)
            }
            setOnClickListener {
                hideActionSheet()
                try {
                    val cm = getSystemService(CLIPBOARD_SERVICE) as? ClipboardManager
                    cm?.setPrimaryClip(ClipData.newPlainText("filename", fileName))
                    Toast.makeText(this@AttachmentViewerActivity, "已复制文件名", Toast.LENGTH_SHORT).show()
                } catch (_: Exception) {
                }
            }
        }
        sheetPanel.addView(copyNameRow)

        sheetScrim.addView(sheetPanel)
    }

    private fun triggerInAppForward() {
        val staged = IncomingShareManager.stageInAppForwardFromViewer(
            context = this,
            rawUrl = rawUrl,
            displayName = fileName,
            mimeType = mimeType,
            expectedBytes = cachedFile?.length() ?: expectedBytes,
            cachedFile = cachedFile,
            sourceEntityId = sourceEntityId.ifBlank { null },
        )
        if (!staged) {
            Toast.makeText(this, "当前文件暂不支持应用内转发，请等待加载完成", Toast.LENGTH_SHORT).show()
            return
        }
        val launchMain = Intent(this, io.github.jurybu.catlink.MainActivity::class.java).apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            )
            putExtra(io.github.jurybu.catlink.MainActivity.EXTRA_FROM_SHARE_INGRESS, true)
        }
        try {
            startActivity(launchMain)
        } catch (_: Throwable) {
        }
        finish()
    }

    private fun makeSheetActionTile(
        iconGlyph: String,
        title: String,
        sub: String,
        bgColor: Int,
        fgColor: Int,
        mutedColor: Int,
        onTitleCreated: ((TextView) -> Unit)? = null,
        onClick: () -> Unit,
    ): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(8), dp(12), dp(8), dp(12))
            background = GradientDrawable().apply {
                setColor(bgColor)
                cornerRadius = dp(16).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(4)
                marginEnd = dp(4)
            }
            setOnClickListener { onClick() }

            addView(TextView(this@AttachmentViewerActivity).apply {
                text = iconGlyph
                setTextColor(Color.parseColor("#38bdf8"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
            })
            val titleTv = TextView(this@AttachmentViewerActivity).apply {
                text = title
                setTextColor(fgColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(4) }
            }
            onTitleCreated?.invoke(titleTv)
            addView(titleTv)
            addView(TextView(this@AttachmentViewerActivity).apply {
                text = sub
                setTextColor(mutedColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                gravity = Gravity.CENTER
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(2) }
            })
        }
    }

    private fun showActionSheet() {
        fullscreenTileTitleView?.text = if (isFullscreen) "退出全屏" else "沉浸全屏"
        sheetScrim.visibility = View.VISIBLE
    }

    private fun hideActionSheet() {
        sheetScrim.visibility = View.GONE
    }

    private fun setImmersiveFullscreen(enable: Boolean) {
        isFullscreen = enable
        fullscreenTileTitleView?.text = if (enable) "退出全屏" else "沉浸全屏"
        topBar.visibility = if (enable) View.GONE else View.VISIBLE
        fullscreenExitPill.visibility = if (enable) View.VISIBLE else View.GONE
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (enable) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
        try {
            videoMediaController?.hide()
        } catch (_: Exception) {
        }
        updateContentHostInsets()
        ViewCompat.requestApplyInsets(rootFrame)
        if (videoView != null) {
            videoPendingShowControllerAfterLayout = !enable
            reanchorVideoControllerAfterLayout(showAfter = !enable)
        }
    }

    private fun reanchorVideoControllerAfterLayout(showAfter: Boolean) {
        val container = videoContainer ?: return
        val controller = videoMediaController ?: return
        val vv = videoView ?: return
        container.postDelayed({
            if (destroyed.get() || isFinishing || isDestroyed || videoView !== vv || videoContainer !== container) {
                return@postDelayed
            }
            try {
                controller.setAnchorView(container)
                if (showAfter) {
                    controller.show(3200)
                }
            } catch (_: Exception) {
            }
        }, 90L)
    }

    private fun updateContentHostInsets() {
        if (isFullscreen) {
            contentHost.setPadding(0, 0, 0, 0)
        } else {
            contentHost.setPadding(safeLeftPx, 0, safeRightPx, safeBottomPx)
        }
        if (videoView != null && videoContainer != null) {
            val shouldShow = videoPendingShowControllerAfterLayout
            videoPendingShowControllerAfterLayout = false
            reanchorVideoControllerAfterLayout(showAfter = shouldShow)
        }
    }

    private fun applyWindowInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootFrame) { _, insets ->
            val navBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            val sysLeft = maxOf(navBars.left, cutout.left)
            val sysTop = maxOf(navBars.top, cutout.top)
            val sysRight = maxOf(navBars.right, cutout.right)
            val sysBottom = maxOf(navBars.bottom, cutout.bottom)
            safeLeftPx = sysLeft
            safeTopPx = sysTop
            safeRightPx = sysRight
            safeBottomPx = sysBottom
            topBar.setPadding(dp(6) + sysLeft, dp(8) + sysTop, dp(6) + sysRight, dp(8))
            sheetPanel.setPadding(dp(16) + sysLeft, dp(14), dp(16) + sysRight, dp(20) + sysBottom)
            (fullscreenExitPill.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
                lp.topMargin = dp(12) + sysTop
                lp.marginEnd = dp(12) + sysRight
                fullscreenExitPill.layoutParams = lp
            }
            updateContentHostInsets()
            // contentHost already absorbs safeLeft/safeRight/safeBottom in non-fullscreen mode;
            // keep PDF container/controls margins fixed so bottom padding is never doubled.
            pdfContainer?.setPadding(dp(10), dp(12), dp(10), dp(64))
            (pdfControlsRow?.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
                lp.bottomMargin = dp(16)
                pdfControlsRow?.layoutParams = lp
            }
            insets
        }
        ViewCompat.requestApplyInsets(rootFrame)
    }

    private fun buildSubtitle(bytes: Long, status: String): String {
        val ext = AttachmentFileHelpers.extractExtension(fileName).uppercase(Locale.ROOT)
        val sizePart = if (bytes > 0L) AttachmentFileHelpers.formatBytesReadable(bytes) else ""
        return listOf(ext.ifBlank { null }, sizePart.ifBlank { null }, status.ifBlank { null })
            .filterNotNull()
            .joinToString(" · ")
    }

    private fun handleViewerCloseRequested() {
        val handle = activeDownloadHandle
        if (cachedFile == null && !isSocialMediaPreview && handle != null && handle.isRunning()) {
            moveDownloadToBackgroundAndFinish()
            return
        }
        finish()
    }

    private fun moveDownloadToBackgroundAndFinish() {
        val handle = activeDownloadHandle
        activeDownloadHandle = null
        val keptInBackground = handle?.detachToBackground() == true
        if (keptInBackground) {
            Toast.makeText(
                applicationContext,
                "已转入后台继续下载，可在聊天和通知栏查看进度",
                Toast.LENGTH_SHORT,
            ).show()
        }
        finish()
    }

    private fun explicitCancelAndFinish() {
        explicitCancelRequested = true
        val handle = activeDownloadHandle
        activeDownloadHandle = null
        handle?.cancelDownload()
        Toast.makeText(applicationContext, "已取消下载", Toast.LENGTH_SHORT).show()
        finish()
    }

    private fun startLoadAndRender(forceRedownload: Boolean) {
        val gen = loadGeneration.incrementAndGet()
        explicitCancelRequested = false
        val prevHandle = activeDownloadHandle
        activeDownloadHandle = null
        if (prevHandle != null) {
            if (forceRedownload || isSocialMediaPreview) {
                prevHandle.cancelDownload()
            } else {
                prevHandle.detachToBackground()
            }
        }
        if (forceRedownload) {
            cachedFile = null
        }
        lastMarkdownText = null

        runOnUiThread {
            closePdfRendererAsync()
            releaseVideoPlayer()
            releaseAudioPlayer()
            destroyViewerWebView()
            contentHost.removeAllViews()
            loadingProgressBar.progress = 20
            loadingStatusText.text = if (forceRedownload) "正在重新下载文件..." else "正在准备文件..."
            loadingActionsRow?.visibility = if (isSocialMediaPreview) View.GONE else View.VISIBLE
            contentHost.addView(loadingContainer)
            subtitleView.text = buildSubtitle(expectedBytes, "加载中...")
        }

        val appCtx = applicationContext
        val weakSelf = WeakReference(this)
        val urlCopy = rawUrl
        val nameCopy = fileName
        val mimeCopy = mimeType
        val bytesCopy = expectedBytes
        val darkCopy = isDarkMode

        val observer = object : CatLinkAttachmentManager.DownloadObserver {
            // UI-thread monotonic guards prevent out-of-order runOnUiThread deliveries from
            // pulling the visual progress bar or percentage text backwards within a load generation.
            private var uiHighWaterPermille = 0
            private var uiHighWaterPct = 0
            private var uiHighWaterBytes = 0L

            override fun onProgress(progress: CatLinkAttachmentManager.DownloadProgress) {
                val act = weakSelf.get() ?: return
                if (act.destroyed.get() || gen != act.loadGeneration.get()) return
                act.runOnUiThread {
                    if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                    val isTerminalReady = progress.phase == "ready" || progress.phase == "saved"
                    val effTotal = if (progress.totalBytes > 0L) progress.totalBytes else bytesCopy
                    val incomingBytes = progress.downloadedBytes.coerceAtLeast(0L).let {
                        if (effTotal > 0L) it.coerceAtMost(effTotal) else it
                    }
                    if (!isTerminalReady && incomingBytes < uiHighWaterBytes && progress.percent <= uiHighWaterPct) {
                        return@runOnUiThread
                    }
                    val effBytes = if (isTerminalReady) incomingBytes else maxOf(uiHighWaterBytes, incomingBytes)
                    val effPct = if (isTerminalReady) {
                        100
                    } else {
                        maxOf(uiHighWaterPct, progress.percent.coerceIn(1, 99))
                    }
                    val rawPermille = AttachmentFileHelpers.computeViewerProgressPermille(
                        percent = effPct,
                        downloadedBytes = effBytes,
                        totalBytes = effTotal,
                        phase = progress.phase,
                    )
                    val effPermille = if (isTerminalReady) 1000 else maxOf(uiHighWaterPermille, rawPermille)
                    uiHighWaterBytes = effBytes
                    uiHighWaterPct = effPct
                    uiHighWaterPermille = effPermille

                    act.loadingProgressBar.progress = effPermille
                    val displayMessage = if (
                        progress.phase == "downloading" &&
                        effBytes > incomingBytes &&
                        effTotal > 0L &&
                        progress.message.startsWith("正在下载 ")
                    ) {
                        "正在下载 ${AttachmentFileHelpers.formatBytesReadable(effBytes)} / ${AttachmentFileHelpers.formatBytesReadable(effTotal)}"
                    } else {
                        progress.message
                    }
                    val statusMsg = if (progress.phase == "downloading" && !displayMessage.contains("%")) {
                        "${effPct}% · $displayMessage"
                    } else {
                        displayMessage
                    }
                    act.loadingStatusText.text = statusMsg
                    act.subtitleView.text = act.buildSubtitle(
                        effTotal,
                        if (progress.phase == "downloading") "下载中 ${effPct}%" else "渲染中...",
                    )
                }
            }

            override fun onComplete(file: File) {
                val act = weakSelf.get() ?: return
                if (act.destroyed.get() || gen != act.loadGeneration.get()) return
                act.activeDownloadHandle = null
                act.workerExecutor.execute {
                    try {
                        act.renderLoadedFileOnWorker(appCtx, file, mimeCopy, darkCopy, gen)
                    } catch (t: Throwable) {
                        if (t is OutOfMemoryError) throw t
                        if (act.destroyed.get() || gen != act.loadGeneration.get()) return@execute
                        CatLinkDiagLogger.log("WARN", "AttachmentViewer", "Render failed: ${t.javaClass.simpleName}: ${t.message}")
                        act.runOnUiThread {
                            if (!act.destroyed.get() && gen == act.loadGeneration.get()) {
                                act.showErrorCard(t.message ?: "解析或预览文件失败，请稍后重试")
                            }
                        }
                    }
                }
            }

            override fun onError(error: Throwable, cancelled: Boolean) {
                val act = weakSelf.get() ?: return
                if (cancelled || act.destroyed.get() || gen != act.loadGeneration.get()) return
                act.activeDownloadHandle = null
                CatLinkDiagLogger.log("WARN", "AttachmentViewer", "Load failed: ${error.javaClass.simpleName}: ${error.message}")
                act.runOnUiThread {
                    if (!act.destroyed.get() && gen == act.loadGeneration.get()) {
                        act.showErrorCard(error.message ?: "下载或打开文件失败，请检查网络后重试")
                    }
                }
            }
        }

        activeDownloadHandle = CatLinkAttachmentManager.startOrAttachViewerDownload(
            context = appCtx,
            rawUrl = urlCopy,
            fileName = nameCopy,
            mimeType = mimeCopy,
            expectedBytes = bytesCopy,
            forceRedownload = forceRedownload,
            observer = observer,
        )
    }

    private fun renderLoadedFileOnWorker(
        appCtx: Context,
        file: File,
        mimeCopy: String,
        darkCopy: Boolean,
        gen: Int,
    ) {
        val act = this
        if (act.destroyed.get() || gen != act.loadGeneration.get()) return
        act.cachedFile = file
        val mode = AttachmentFileHelpers.resolveViewerMode(file.name, mimeCopy)
        val ext = AttachmentFileHelpers.extractExtension(file.name).ifBlank { "none" }
        CatLinkDiagLogger.log(
            "INFO",
            "AttachmentViewer",
            "Render start mode=$mode ext=$ext bytes=${file.length()} expected=$expectedBytes"
        )
        when (mode) {
                    AttachmentFileHelpers.ViewerMode.HTML_WEBGL -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderStandaloneHtmlWebGl(file)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.PDF -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderPdfDocument(file)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.VIDEO -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderVideoPlayer(file)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.AUDIO -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderAudioPlayer(file)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.MARKDOWN -> {
                        val decoded = FileInputStream(file).use { AttachmentFileHelpers.readBoundedTextWithFallback(it) }
                        val richBundle = loadOfflineMarkdownReaderBundle(appCtx)
                        if (richBundle != null) {
                            val payloadBytes = JSONObject()
                                .put("title", file.name)
                                .put("markdown", decoded.text)
                                .put("darkTheme", darkCopy)
                                .put("truncated", decoded.truncated)
                                .put(
                                    "truncatedHint",
                                    "文件较大，当前展示前 ${AttachmentFileHelpers.formatBytesReadable(AttachmentFileHelpers.MAX_TEXT_PREVIEW_BYTES.toLong())} 内容；可点右上角「外部」用其他应用查看全文。",
                                )
                                .put("encoding", decoded.charsetName)
                                .put("bytes", file.length())
                                .toString()
                                .toByteArray(Charsets.UTF_8)
                            act.lastMarkdownText = decoded.text
                            act.runOnUiThread {
                                if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                                act.renderMarkdownRichReader(
                                    file = file,
                                    markdownText = decoded.text,
                                    darkTheme = darkCopy,
                                    readerHtmlBytes = richBundle.htmlBytes,
                                    payloadJsonBytes = payloadBytes,
                                    otaWebDir = richBundle.otaWebDir,
                                )
                            }
                        } else {
                            act.lastMarkdownText = decoded.text
                            val htmlDoc = AttachmentFileHelpers.renderMarkdownToHtmlDocument(file.name, decoded.text, darkCopy)
                            act.runOnUiThread {
                                if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                                act.renderReaderHtml(file, htmlDoc, "Markdown 预览")
                            }
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.DOCX,
                    AttachmentFileHelpers.ViewerMode.XLSX,
                    AttachmentFileHelpers.ViewerMode.PPTX -> {
                        val office = AttachmentFileHelpers.parseOfficeToHtml(file, mode, darkCopy)
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, office.htmlDocument, office.summary)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.LATEX -> {
                        val decoded = FileInputStream(file).use { AttachmentFileHelpers.readBoundedTextWithFallback(it) }
                        val htmlDoc = AttachmentExtraRenderers.renderLatexToHtmlDocument(
                            title = file.name,
                            content = decoded.text,
                            darkTheme = darkCopy,
                            truncated = decoded.truncated,
                            encodingLabel = decoded.charsetName,
                        )
                        val label = if (AttachmentFileHelpers.extractExtension(file.name) == "bib") "BibTeX 文献" else "LaTeX 源码"
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, htmlDoc, label)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.CSV -> {
                        val decoded = FileInputStream(file).use { AttachmentFileHelpers.readBoundedTextWithFallback(it) }
                        val isTsv = AttachmentFileHelpers.extractExtension(file.name) == "tsv"
                        val htmlDoc = AttachmentExtraRenderers.renderCsvToHtmlDocument(
                            title = file.name,
                            content = decoded.text,
                            isTsv = isTsv,
                            darkTheme = darkCopy,
                            sourceTruncated = decoded.truncated,
                            encodingLabel = decoded.charsetName,
                        )
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, htmlDoc, if (isTsv) "TSV 表格" else "CSV 表格")
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.SVG -> {
                        val (rawBytes, svgTruncated) = FileInputStream(file).use {
                            AttachmentFileHelpers.readBoundedBytes(it, AttachmentFileHelpers.MAX_TEXT_PREVIEW_BYTES)
                        }
                        if (svgTruncated) {
                            act.runOnUiThread {
                                if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                                act.renderUnsupportedCard(file, "该 SVG 文件超过应用内安全预览上限，建议使用浏览器或其他矢量图应用打开。")
                            }
                        } else {
                            val svgRes = AttachmentExtraRenderers.prepareSvgPreview(
                                title = file.name,
                                rawBytes = rawBytes,
                                darkTheme = darkCopy,
                                assetUrl = AttachmentFileHelpers.READER_SVG_ASSET_URL,
                            )
                            act.runOnUiThread {
                                if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                                if (svgRes.ok) {
                                    act.renderReaderHtml(
                                        file = file,
                                        htmlDocument = svgRes.htmlDocument,
                                        label = svgRes.summary,
                                        extraAssetPath = AttachmentFileHelpers.READER_SVG_ASSET_PATH,
                                        extraAssetMime = "image/svg+xml",
                                        extraAssetBytes = svgRes.normalizedSvgBytes,
                                    )
                                } else {
                                    act.renderUnsupportedCard(file, "${svgRes.summary}，请使用外部应用打开查看。")
                                }
                            }
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.ARCHIVE_ZIP -> {
                        val zipRes = AttachmentExtraRenderers.renderZipArchiveToHtml(file, darkCopy)
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            if (zipRes.ok) {
                                act.renderReaderHtml(file, zipRes.htmlDocument, zipRes.summary)
                            } else {
                                act.renderUnsupportedCard(
                                    file,
                                    "压缩包可能已加密或结构受限，建议使用外部解压应用打开查看。",
                                    allowRedownload = true,
                                )
                            }
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.TEXT_CODE -> {
                        val decoded = FileInputStream(file).use { AttachmentFileHelpers.readBoundedTextWithFallback(it) }
                        val ext = AttachmentFileHelpers.extractExtension(file.name)
                        val (displayText, jsonFormatted) = if (ext == "json" && !decoded.truncated) {
                            AttachmentExtraRenderers.formatJsonBounded(decoded.text)
                        } else {
                            Pair(decoded.text, false)
                        }
                        val lineCount = displayText.split('\n').size
                        val subtitleOverride = if (jsonFormatted) "JSON（已格式化）· 共 $lineCount 行" else null
                        val htmlDoc = AttachmentFileHelpers.renderPlainTextToHtmlDocument(
                            title = file.name,
                            content = displayText,
                            darkTheme = darkCopy,
                            truncated = decoded.truncated,
                            subtitleOverride = subtitleOverride,
                            encodingLabel = decoded.charsetName,
                        )
                        val label = if (jsonFormatted) "JSON 预览" else "代码 / 文本"
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, htmlDoc, label)
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.UNSUPPORTED -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderUnsupportedCard(file)
                        }
                    }
                }
    }

    private fun isTextualMime(mime: String): Boolean {
        val m = mime.lowercase(Locale.ROOT)
        return m.startsWith("text/") ||
            m == "application/json" ||
            m == "application/xml" ||
            m == "application/xhtml+xml" ||
            m == "application/javascript" ||
            m == "image/svg+xml" ||
            m == "model/gltf+json"
    }

    private fun forbiddenResponse(): WebResourceResponse =
        WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    @SuppressLint("SetJavaScriptEnabled")
    private fun renderStandaloneHtmlWebGl(file: File) {
        val bucketDir = file.parentFile ?: return showErrorCard("无法定位缓存目录")
        val canonicalBucket = try {
            bucketDir.canonicalFile
        } catch (_: Exception) {
            bucketDir
        }
        val entryVirtualPath = "${AttachmentFileHelpers.VIEWER_PATH_PREFIX}index.html"
        val entryUrl = "https://${AttachmentFileHelpers.VIEWER_HOST}$entryVirtualPath"
        val allowExtSnapshot = allowExternalHttps
        blockedExternalCount = 0

        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val htmlCsp = if (allowExtSnapshot) {
            "default-src 'self' https: data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob: data:; style-src 'self' 'unsafe-inline' https: data: blob:; img-src 'self' https: data: blob:; font-src 'self' https: data: blob:; media-src 'self' https: data: blob:; connect-src https: data: blob:; worker-src blob: data:; object-src 'none'; base-uri 'none'; form-action 'none';"
        } else {
            "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src data: blob:; worker-src blob: data:; object-src 'none'; base-uri 'none'; form-action 'none';"
        }

        val wv = WebView(this).apply {
            setBackgroundColor(if (isDarkMode) Color.parseColor("#0d1117") else Color.WHITE)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = false
                allowFileAccess = false
                allowContentAccess = false
                useWideViewPort = true
                loadWithOverviewMode = true
                // Disable WebView pinch-zoom so Three.js OrbitControls owns 2-finger dolly/pan cleanly
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(true)
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_NO_CACHE
            }
            // Deliberately ZERO addJavascriptInterface — strict sandbox isolation!
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val u = request.url ?: return forbiddenResponse()
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    val host = u.host?.lowercase(Locale.ROOT).orEmpty()
                    val path = u.path.orEmpty()

                    // Allow inline data:/blob: resources untouched (self-contained 3D textures/workers)
                    if (scheme == "data" || scheme == "blob") {
                        return null
                    }
                    // Strictly block ALL cleartext http:// and non-https schemes (defeats *.localhost / LAN probing)
                    if (scheme != "https") {
                        return forbiddenResponse()
                    }
                    if (AttachmentFileHelpers.isBlockedInternalHost(host)) {
                        return forbiddenResponse()
                    }

                    if (host == AttachmentFileHelpers.VIEWER_HOST) {
                        if (path == entryVirtualPath) {
                            return try {
                                val headers = mapOf(
                                    "Cache-Control" to "no-store",
                                    "X-Content-Type-Options" to "nosniff",
                                    "Referrer-Policy" to "no-referrer",
                                    "Cross-Origin-Opener-Policy" to "same-origin",
                                    "Content-Security-Policy" to htmlCsp,
                                )
                                WebResourceResponse("text/html", "utf-8", 200, "OK", headers, FileInputStream(file))
                            } catch (_: Exception) {
                                WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                            }
                        }
                        if (path.startsWith(AttachmentFileHelpers.VIEWER_PATH_PREFIX)) {
                            val rel = path.removePrefix(AttachmentFileHelpers.VIEWER_PATH_PREFIX)
                            if (rel.isNotEmpty() && !rel.contains("..") && !rel.contains('\\')) {
                                val candidate = File(canonicalBucket, rel)
                                val candCanonical = try {
                                    candidate.canonicalFile
                                } catch (_: Exception) {
                                    null
                                }
                                if (candCanonical != null &&
                                    candCanonical.path.startsWith(canonicalBucket.path + File.separator) &&
                                    candCanonical.isFile
                                ) {
                                    val cMime = AttachmentFileHelpers.resolveMimeType(candCanonical.name)
                                    val cEnc = if (isTextualMime(cMime)) "utf-8" else null
                                    return try {
                                        WebResourceResponse(cMime, cEnc, 200, "OK", mapOf("Cache-Control" to "no-store"), FileInputStream(candCanonical))
                                    } catch (_: Exception) {
                                        null
                                    }
                                }
                            }
                        }
                        return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                    }
                    // Default strict offline sandbox: block external HTTPS CDNs/beacons unless explicitly opted in
                    if (!allowExtSnapshot) {
                        val prev = blockedExternalCount
                        blockedExternalCount = prev + 1
                        if (prev == 0) {
                            runOnUiThread {
                                if (!destroyed.get()) {
                                    subtitleView.text = buildSubtitle(file.length(), "离线沙盒已拦外链 · 点···可放行")
                                }
                            }
                        }
                        return forbiddenResponse()
                    }
                    return null
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val req = request ?: return true
                    val u = req.url ?: return true
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    val host = u.host?.lowercase(Locale.ROOT).orEmpty()
                    if (AttachmentFileHelpers.isViewerNavigationAllowed(scheme, host, u.path)) {
                        return false
                    }
                    // Only permit explicit user-gesture navigation to non-internal HTTPS external pages
                    if (req.hasGesture() && scheme == "https" && !AttachmentFileHelpers.isBlockedInternalHost(host)) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, u))
                        } catch (_: Exception) {
                        }
                    }
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?,
                ): Boolean = false

                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    if (consoleMessage != null && consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        CatLinkDiagLogger.log("WARN", "HtmlViewerJS", consoleMessage.message().take(240))
                    }
                    return super.onConsoleMessage(consoleMessage)
                }
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        viewerWebView = wv
        contentHost.addView(wv)
        subtitleView.text = buildSubtitle(
            file.length(),
            if (allowExtSnapshot) "互动网页 / 3D（已允许外链）" else "互动网页 / 3D（离线沙盒）",
        )
        wv.loadUrl(entryUrl)
    }

    private data class OfflineMarkdownReaderBundle(
        val htmlBytes: ByteArray,
        val otaWebDir: File?,
    )

    private fun validateOtaMarkdownReaderAssets(otaDir: File, htmlBytes: ByteArray): Boolean {
        val assetsDir = try {
            File(otaDir, "assets").canonicalFile
        } catch (_: Exception) {
            return false
        }
        if (!assetsDir.isDirectory) return false
        val htmlText = String(htmlBytes, Charsets.UTF_8)
        val refRegex = Regex("""\./assets/([A-Za-z0-9._-]+)""")
        var checked = 0
        for (m in refRegex.findAll(htmlText)) {
            val assetName = m.groupValues[1]
            if (!AttachmentFileHelpers.isSafeReaderStaticAssetName(assetName)) return false
            val cand = try {
                File(assetsDir, assetName).canonicalFile
            } catch (_: Exception) {
                return false
            }
            if (!cand.path.startsWith(assetsDir.path + File.separator) || !cand.isFile || cand.length() <= 0L) {
                return false
            }
            checked++
        }
        return checked > 0
    }

    private fun loadOfflineMarkdownReaderBundle(appCtx: Context): OfflineMarkdownReaderBundle? {
        try {
            val otaDir = WebOtaManager.peekHealthyActiveWebDir(
                context = appCtx,
                apkVersionName = BuildConfig.VERSION_NAME,
                apkVersionCode = BuildConfig.VERSION_CODE,
                requiredFileName = "markdown-reader.html",
            )
            if (otaDir != null) {
                val htmlFile = File(otaDir, "markdown-reader.html")
                if (htmlFile.isFile && htmlFile.length() in 1L..262_144L) {
                    val bytes = htmlFile.readBytes()
                    if (validateOtaMarkdownReaderAssets(otaDir, bytes)) {
                        return OfflineMarkdownReaderBundle(bytes, otaDir)
                    }
                }
            }
        } catch (_: Throwable) {
        }
        return try {
            val bytes = appCtx.assets.open("web/markdown-reader.html").use { it.readBytes() }
            if (bytes.isNotEmpty()) OfflineMarkdownReaderBundle(bytes, null) else null
        } catch (_: Throwable) {
            null
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun renderMarkdownRichReader(
        file: File,
        markdownText: String,
        darkTheme: Boolean,
        readerHtmlBytes: ByteArray,
        payloadJsonBytes: ByteArray,
        otaWebDir: File?,
    ) {
        val otaAssetsRoot = if (otaWebDir != null) {
            try {
                File(otaWebDir, "assets").canonicalFile.takeIf { it.isDirectory }
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        // Never mix OTA markdown-reader.html with APK built-in assets on hash/dir mismatch
        if (otaWebDir != null && otaAssetsRoot == null) {
            val fallbackHtml = AttachmentFileHelpers.renderMarkdownToHtmlDocument(file.name, markdownText, darkTheme)
            renderReaderHtml(file, fallbackHtml, "Markdown 预览")
            return
        }

        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val appCtx = applicationContext
        val fallbackTriggered = AtomicBoolean(false)
        fun fallbackToStaticReader(reason: String) {
            if (!fallbackTriggered.compareAndSet(false, true)) return
            CatLinkDiagLogger.log("WARN", "MdViewer", "Fallback to static reader: $reason")
            runOnUiThread {
                if (destroyed.get() || isFinishing || isDestroyed) return@runOnUiThread
                val fallbackHtml = AttachmentFileHelpers.renderMarkdownToHtmlDocument(file.name, markdownText, darkTheme)
                renderReaderHtml(file, fallbackHtml, "Markdown 预览")
            }
        }

        val viewerOrigin = "https://${AttachmentFileHelpers.VIEWER_HOST}"
        // Strictly lock the isolated Markdown+KaTeX reader to self-hosted bundled scripts/fonts & in-memory payload.json
        val readerCsp =
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none';"

        val wv = WebView(this).apply {
            setBackgroundColor(if (darkTheme) Color.parseColor("#11151d") else Color.parseColor("#f7f9fc"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = false
                databaseEnabled = false
                allowFileAccess = false
                allowContentAccess = false
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(true)
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_NO_CACHE
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            // Deliberately ZERO addJavascriptInterface — strict sandbox isolation!
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val u = request.url ?: return forbiddenResponse()
                    return when (
                        AttachmentFileHelpers.classifyReaderRequest(
                            rawUrl = u.toString(),
                            scheme = u.scheme,
                            host = u.host,
                            path = u.path,
                            allowMarkdownReaderAssets = true,
                        )
                    ) {
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_HTML -> WebResourceResponse(
                            "text/html",
                            "utf-8",
                            200,
                            "OK",
                            mapOf(
                                "Cache-Control" to "no-store",
                                "X-Content-Type-Options" to "nosniff",
                                "Referrer-Policy" to "no-referrer",
                                "Cross-Origin-Opener-Policy" to "same-origin",
                                "Content-Security-Policy" to readerCsp,
                            ),
                            ByteArrayInputStream(readerHtmlBytes),
                        )
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_PAYLOAD_JSON -> WebResourceResponse(
                            "application/json",
                            "utf-8",
                            200,
                            "OK",
                            mapOf(
                                "Cache-Control" to "no-store",
                                "X-Content-Type-Options" to "nosniff",
                                "Access-Control-Allow-Origin" to viewerOrigin,
                            ),
                            ByteArrayInputStream(payloadJsonBytes),
                        )
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_READER_STATIC_ASSET -> {
                            val assetName = u.path.orEmpty().removePrefix(AttachmentFileHelpers.READER_ASSETS_PREFIX)
                            if (!AttachmentFileHelpers.isSafeReaderStaticAssetName(assetName)) {
                                return forbiddenResponse()
                            }
                            val (mime, encoding) = AttachmentFileHelpers.resolveReaderStaticAssetMime(assetName)
                            val headers = mapOf(
                                "Cache-Control" to "no-store",
                                "X-Content-Type-Options" to "nosniff",
                                "Access-Control-Allow-Origin" to viewerOrigin,
                            )
                            val stream = try {
                                if (otaAssetsRoot != null) {
                                    val cand = File(otaAssetsRoot, assetName).canonicalFile
                                    if (cand.path.startsWith(otaAssetsRoot.path + File.separator) && cand.isFile) {
                                        FileInputStream(cand)
                                    } else {
                                        null
                                    }
                                } else {
                                    appCtx.assets.open("web/assets/$assetName")
                                }
                            } catch (_: Exception) {
                                null
                            }
                            if (stream != null) {
                                WebResourceResponse(mime, encoding, 200, "OK", headers, stream)
                            } else {
                                WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                            }
                        }
                        AttachmentFileHelpers.ReaderRequestAction.ALLOW_INLINE_IMAGE -> null
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_EXTRA_ASSET,
                        AttachmentFileHelpers.ReaderRequestAction.FORBID -> forbiddenResponse()
                    }
                }

                override fun onReceivedHttpError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    errorResponse: WebResourceResponse?,
                ) {
                    val path = request?.url?.path.orEmpty()
                    val code = errorResponse?.statusCode ?: 0
                    if (code >= 400 && (path == AttachmentFileHelpers.READER_MD_PAYLOAD_PATH || (path.startsWith(AttachmentFileHelpers.READER_ASSETS_PREFIX) && path.endsWith(".js")))) {
                        fallbackToStaticReader("HTTP $code on $path")
                    }
                }

                override fun onRenderProcessGone(
                    view: WebView?,
                    detail: RenderProcessGoneDetail?,
                ): Boolean {
                    fallbackToStaticReader("renderProcessGone didCrash=${detail?.didCrash()}")
                    return true
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val req = request ?: return true
                    val u = req.url ?: return true
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    if (AttachmentFileHelpers.isReaderEntryUrl(scheme, u.host, u.path)) {
                        return false
                    }
                    if (req.hasGesture() && scheme == "https" && !AttachmentFileHelpers.isBlockedInternalHost(u.host)) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, u))
                        } catch (_: Exception) {
                        }
                    }
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?,
                ): Boolean = false

                override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    if (consoleMessage != null && consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        CatLinkDiagLogger.log("WARN", "MdViewerJS", consoleMessage.message().take(240))
                    }
                    return super.onConsoleMessage(consoleMessage)
                }
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        viewerWebView = wv
        contentHost.addView(wv)
        subtitleView.text = buildSubtitle(file.length(), "Markdown 渲染预览")
        wv.loadUrl(AttachmentFileHelpers.READER_ENTRY_URL)
    }

    private fun renderReaderHtml(
        file: File,
        htmlDocument: String,
        label: String,
        extraAssetPath: String? = null,
        extraAssetMime: String? = null,
        extraAssetBytes: ByteArray? = null,
    ) {
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val htmlBytes = htmlDocument.toByteArray(Charsets.UTF_8)

        val wv = WebView(this).apply {
            setBackgroundColor(if (isDarkMode) Color.parseColor("#14171f") else Color.parseColor("#f7f9fc"))
            settings.apply {
                javaScriptEnabled = false
                domStorageEnabled = false
                databaseEnabled = false
                allowFileAccess = false
                allowContentAccess = false
                javaScriptCanOpenWindowsAutomatically = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_NO_CACHE
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val u = request.url ?: return forbiddenResponse()
                    return when (
                        AttachmentFileHelpers.classifyReaderRequest(
                            rawUrl = u.toString(),
                            scheme = u.scheme,
                            host = u.host,
                            path = u.path,
                            allowedExtraAssetPath = extraAssetPath,
                        )
                    ) {
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_HTML -> WebResourceResponse(
                            "text/html",
                            "utf-8",
                            200,
                            "OK",
                            mapOf("Cache-Control" to "no-store"),
                            ByteArrayInputStream(htmlBytes),
                        )
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_EXTRA_ASSET -> {
                            val bytes = extraAssetBytes
                            val mime = extraAssetMime
                            if (bytes != null && !mime.isNullOrBlank()) {
                                WebResourceResponse(
                                    mime,
                                    "utf-8",
                                    200,
                                    "OK",
                                    mapOf(
                                        "Cache-Control" to "no-store",
                                        "Content-Security-Policy" to "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
                                    ),
                                    ByteArrayInputStream(bytes),
                                )
                            } else {
                                forbiddenResponse()
                            }
                        }
                        AttachmentFileHelpers.ReaderRequestAction.ALLOW_INLINE_IMAGE -> null
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_PAYLOAD_JSON,
                        AttachmentFileHelpers.ReaderRequestAction.SERVE_READER_STATIC_ASSET,
                        AttachmentFileHelpers.ReaderRequestAction.FORBID -> forbiddenResponse()
                    }
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val req = request ?: return true
                    val u = req.url ?: return true
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    if (AttachmentFileHelpers.isReaderEntryUrl(scheme, u.host, u.path)) {
                        return false
                    }
                    if (req.hasGesture() && scheme == "https" && !AttachmentFileHelpers.isBlockedInternalHost(u.host)) {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, u))
                        } catch (_: Exception) {
                        }
                    }
                    return true
                }
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        viewerWebView = wv
        contentHost.addView(wv)
        subtitleView.text = buildSubtitle(file.length(), label)
        wv.loadUrl(AttachmentFileHelpers.READER_ENTRY_URL)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun renderVideoPlayer(file: File) {
        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val spinner = ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            )
        }

        val vv = VideoView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            )
        }

        val controller = MediaController(this)
        vv.setMediaController(controller)

        // Single tap toggles playback controls; double tap toggles immersive fullscreen
        var downX = 0f
        var downY = 0f
        var downTime = 0L
        var lastTapUpTime = 0L
        var lastTapUpX = 0f
        var lastTapUpY = 0f
        val tapSlop = dp(12).toFloat()
        val doubleTapDist = dp(40).toFloat()
        val tapListener = View.OnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.x
                    downY = event.y
                    downTime = System.currentTimeMillis()
                    true
                }
                MotionEvent.ACTION_UP -> {
                    val now = System.currentTimeMillis()
                    val dt = now - downTime
                    val dx = abs(event.x - downX)
                    val dy = abs(event.y - downY)
                    if (dt < 380L && dx <= tapSlop && dy <= tapSlop) {
                        val isDoubleTap = (now - lastTapUpTime) <= 320L &&
                            abs(event.x - lastTapUpX) <= doubleTapDist &&
                            abs(event.y - lastTapUpY) <= doubleTapDist
                        if (isDoubleTap) {
                            lastTapUpTime = 0L
                            setImmersiveFullscreen(!isFullscreen)
                        } else {
                            lastTapUpTime = now
                            lastTapUpX = event.x
                            lastTapUpY = event.y
                            try {
                                if (controller.isShowing) {
                                    controller.hide()
                                } else if (!destroyed.get() && !isFinishing && !isDestroyed && videoView === vv) {
                                    controller.setAnchorView(container)
                                    controller.show(3500)
                                }
                            } catch (_: Exception) {
                            }
                        }
                    }
                    true
                }
                else -> false
            }
        }
        container.setOnTouchListener(tapListener)
        vv.setOnTouchListener(tapListener)

        vv.setOnPreparedListener { mp ->
            if (destroyed.get() || videoView !== vv) return@setOnPreparedListener
            videoPrepared = true
            spinner.visibility = View.GONE
            val durationMs = mp.duration.toLong().coerceAtLeast(0L)
            val vw = mp.videoWidth
            val vh = mp.videoHeight
            val info = buildList {
                if (vw > 0 && vh > 0) add("${vw}×${vh}")
                if (durationMs > 0L) add(AttachmentFileHelpers.formatMediaDurationMs(durationMs))
            }.joinToString(" · ").ifBlank { "视频播放" }
            subtitleView.text = buildSubtitle(file.length(), info)
            try {
                controller.setAnchorView(container)
                if (videoResumePositionMs > 0) {
                    vv.seekTo(videoResumePositionMs)
                }
                if (isActivityResumed && videoShouldAutoPlay) {
                    requestMediaAudioFocus()
                    vv.start()
                }
                if (isActivityResumed && !isFinishing && !isDestroyed) {
                    reanchorVideoControllerAfterLayout(showAfter = true)
                }
            } catch (_: Exception) {
            }
        }

        vv.setOnCompletionListener {
            if (destroyed.get() || videoView !== vv) return@setOnCompletionListener
            videoResumePositionMs = 0
            videoShouldAutoPlay = false
            abandonMediaAudioFocus()
            subtitleView.text = buildSubtitle(file.length(), "播放完成")
            try {
                if (isActivityResumed && !isFinishing && !isDestroyed) {
                    controller.show(3000)
                }
            } catch (_: Exception) {
            }
        }

        vv.setOnErrorListener { _, what, extra ->
            if (destroyed.get() || videoView !== vv) return@setOnErrorListener true
            CatLinkDiagLogger.log("WARN", "AttachmentViewer", "VideoView error what=$what extra=$extra bytes=${file.length()}")
            releaseVideoPlayer()
            renderUnsupportedCard(
                file,
                "当前视频未能应用内解码（what=$what），可点「重新下载」刷新缓存或切换系统播放器打开。",
                allowRedownload = true,
            )
            true
        }

        container.addView(vv)
        container.addView(spinner)

        videoContainer = container
        videoView = vv
        videoMediaController = controller
        videoResumePositionMs = 0
        videoPrepared = false
        videoShouldAutoPlay = true
        videoPendingShowControllerAfterLayout = false

        contentHost.addView(container)
        subtitleView.text = buildSubtitle(file.length(), "正在加载视频...")
        try {
            // Use Uri.fromFile so filenames containing #, %, or ? are percent-encoded properly
            // instead of being truncated as URI fragments by VideoView.setVideoPath(Uri.parse).
            vv.setVideoURI(Uri.fromFile(file))
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AttachmentViewer", "setVideoURI failed: ${t.javaClass.simpleName}: ${t.message}")
            releaseVideoPlayer()
            renderUnsupportedCard(
                file,
                "无法初始化视频播放器，可尝试重新下载或使用外部播放器打开。",
                allowRedownload = true,
            )
        }
    }

    private fun releaseVideoPlayer() {
        val controller = videoMediaController
        val vv = videoView
        val container = videoContainer
        videoMediaController = null
        videoView = null
        videoContainer = null
        videoResumePositionMs = 0
        videoPrepared = false
        videoShouldAutoPlay = false
        videoPendingShowControllerAfterLayout = false
        abandonMediaAudioFocus()
        try {
            controller?.hide()
        } catch (_: Exception) {
        }
        if (vv != null) {
            try {
                vv.setOnPreparedListener(null)
                vv.setOnCompletionListener(null)
                vv.setOnErrorListener(null)
                vv.setOnTouchListener(null)
                vv.setMediaController(null)
                vv.stopPlayback()
            } catch (_: Exception) {
            }
        }
        if (container != null) {
            try {
                container.setOnTouchListener(null)
                (container.parent as? ViewGroup)?.removeView(container)
            } catch (_: Exception) {
            }
        }
    }

    private fun renderAudioPlayer(file: File) {
        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val cardBg = if (isDarkMode) Color.parseColor("#1b2230") else Color.parseColor("#ffffff")
        val secondaryBtnBg = if (isDarkMode) Color.parseColor("#263042") else Color.parseColor("#e2e8f0")
        val fgColor = if (isDarkMode) Color.parseColor("#f1f5f9") else Color.parseColor("#0f172a")
        val mutedColor = if (isDarkMode) Color.parseColor("#94a3b8") else Color.parseColor("#64748b")
        val accentColor = Color.parseColor("#0ea5e9")
        val ext = AttachmentFileHelpers.extractExtension(file.name).uppercase(Locale.ROOT).ifBlank { "AUDIO" }

        val scroll = ScrollView(this).apply {
            isFillViewport = true
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val outer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(22), dp(24), dp(22), dp(24))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(22), dp(28), dp(22), dp(24))
            background = GradientDrawable().apply {
                setColor(cardBg)
                cornerRadius = dp(22).toFloat()
                setStroke(dp(1), if (isDarkMode) Color.parseColor("#1fffffff") else Color.parseColor("#140f172a"))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

        val badgeCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#0284c7"))
                cornerRadius = dp(24).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(dp(88), dp(88))
        }
        badgeCol.addView(TextView(this).apply {
            text = "♪"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        })
        badgeCol.addView(TextView(this).apply {
            text = ext.take(6)
            setTextColor(Color.parseColor("#e0f2fe"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
        })

        val nameTv = TextView(this).apply {
            text = file.name
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.MIDDLE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(18) }
        }

        val statusTv = TextView(this).apply {
            text = "正在加载音频..."
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(6) }
        }

        val seekBar = SeekBar(this).apply {
            max = 0
            progress = 0
            isEnabled = false
            val accentColor = if (isDarkMode) Color.parseColor("#38BDF8") else Color.parseColor("#0284C7")
            val bgTrackColor = if (isDarkMode) Color.parseColor("#334155") else Color.parseColor("#CBD5E1")
            progressTintList = ColorStateList.valueOf(accentColor)
            thumbTintList = ColorStateList.valueOf(accentColor)
            progressBackgroundTintList = ColorStateList.valueOf(bgTrackColor)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(24) }
        }

        val timeRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(4) }
        }
        val curTimeTv = TextView(this).apply {
            text = "00:00"
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val totalTimeTv = TextView(this).apply {
            text = "00:00"
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            gravity = Gravity.END
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        timeRow.addView(curTimeTv)
        timeRow.addView(totalTimeTv)

        val controlsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(22) }
        }

        fun makeAudioCtrlPill(label: String, bg: Int, fg: Int, minW: Int, onClick: () -> Unit): TextView {
            return TextView(this).apply {
                text = label
                setTextColor(fg)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                minWidth = dp(minW)
                setPadding(dp(16), dp(11), dp(16), dp(11))
                background = GradientDrawable().apply {
                    setColor(bg)
                    cornerRadius = dp(22).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    marginStart = dp(6)
                    marginEnd = dp(6)
                }
                setOnClickListener { onClick() }
            }
        }

        val rewindBtn = makeAudioCtrlPill("-15s", secondaryBtnBg, fgColor, 68) {
            val mp = audioPlayer ?: return@makeAudioCtrlPill
            if (!audioPrepared) return@makeAudioCtrlPill
            try {
                val target = (mp.currentPosition - 15_000).coerceAtLeast(0)
                mp.seekTo(target)
                seekBar.progress = target
                curTimeTv.text = AttachmentFileHelpers.formatMediaDurationMs(target.toLong())
            } catch (_: Exception) {
            }
        }

        val playPauseBtn = makeAudioCtrlPill("▶ 播放", accentColor, Color.WHITE, 118) {
            val mp = audioPlayer ?: return@makeAudioCtrlPill
            if (!audioPrepared) return@makeAudioCtrlPill
            try {
                if (mp.isPlaying) {
                    audioShouldAutoPlay = false
                    mp.pause()
                    abandonMediaAudioFocus()
                    mainHandler.removeCallbacks(audioProgressTickRunnable)
                    audioPlayPauseBtn?.text = "▶ 播放"
                    audioStatusView?.text = "已暂停"
                } else {
                    if (mp.duration > 0 && mp.currentPosition >= mp.duration - 250) {
                        mp.seekTo(0)
                    }
                    audioShouldAutoPlay = true
                    requestMediaAudioFocus()
                    mp.start()
                    audioPlayPauseBtn?.text = "❚❚ 暂停"
                    audioStatusView?.text = "正在播放 · ${AttachmentFileHelpers.formatBytesReadable(file.length())}"
                    mainHandler.removeCallbacks(audioProgressTickRunnable)
                    mainHandler.post(audioProgressTickRunnable)
                }
            } catch (_: Exception) {
            }
        }

        val forwardBtn = makeAudioCtrlPill("+15s", secondaryBtnBg, fgColor, 68) {
            val mp = audioPlayer ?: return@makeAudioCtrlPill
            if (!audioPrepared) return@makeAudioCtrlPill
            try {
                val dur = mp.duration.coerceAtLeast(0)
                val target = (mp.currentPosition + 15_000).coerceAtMost(dur)
                mp.seekTo(target)
                seekBar.progress = target
                curTimeTv.text = AttachmentFileHelpers.formatMediaDurationMs(target.toLong())
            } catch (_: Exception) {
            }
        }

        controlsRow.addView(rewindBtn)
        controlsRow.addView(playPauseBtn)
        controlsRow.addView(forwardBtn)

        val extraHint = AttachmentFileHelpers.resolveExternalAppHint(file.name, mimeType)
        val openExtBtn = makeActionButton("使用其他应用打开（$extraHint）", secondaryBtnBg, fgColor) {
            CatLinkAttachmentManager.openLocalFileWithExternalApp(this, file, mimeType)
        }

        card.addView(badgeCol)
        card.addView(nameTv)
        card.addView(statusTv)
        card.addView(seekBar)
        card.addView(timeRow)
        card.addView(controlsRow)
        outer.addView(card)
        outer.addView(openExtBtn)
        scroll.addView(outer)

        audioSeekBar = seekBar
        audioCurrentTimeView = curTimeTv
        audioTotalTimeView = totalTimeTv
        audioPlayPauseBtn = playPauseBtn
        audioStatusView = statusTv

        seekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(bar: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser) {
                    curTimeTv.text = AttachmentFileHelpers.formatMediaDurationMs(progress.toLong())
                }
            }

            override fun onStartTrackingTouch(bar: SeekBar?) {
                audioUserSeeking = true
            }

            override fun onStopTrackingTouch(bar: SeekBar?) {
                val mp = audioPlayer
                val pos = bar?.progress ?: 0
                audioUserSeeking = false
                if (mp != null && audioPrepared) {
                    try {
                        mp.seekTo(pos)
                    } catch (_: Exception) {
                    }
                }
            }
        })

        contentHost.addView(scroll)
        subtitleView.text = buildSubtitle(file.length(), "音频准备中...")

        val mp = MediaPlayer()
        audioPlayer = mp
        audioPrepared = false
        audioShouldAutoPlay = true
        try {
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            mp.setOnPreparedListener { player ->
                if (destroyed.get() || audioPlayer !== player) return@setOnPreparedListener
                audioPrepared = true
                val dur = player.duration.coerceAtLeast(0)
                seekBar.max = dur
                seekBar.isEnabled = dur > 0
                totalTimeTv.text = AttachmentFileHelpers.formatMediaDurationMs(dur.toLong())
                subtitleView.text = buildSubtitle(
                    file.length(),
                    if (dur > 0) "音频 · ${AttachmentFileHelpers.formatMediaDurationMs(dur.toLong())}" else "音频播放",
                )
                if (isActivityResumed && audioShouldAutoPlay && !destroyed.get()) {
                    try {
                        requestMediaAudioFocus()
                        player.start()
                        playPauseBtn.text = "❚❚ 暂停"
                        statusTv.text = "正在播放 · ${AttachmentFileHelpers.formatBytesReadable(file.length())}"
                        mainHandler.removeCallbacks(audioProgressTickRunnable)
                        mainHandler.post(audioProgressTickRunnable)
                    } catch (_: Exception) {
                        abandonMediaAudioFocus()
                        audioShouldAutoPlay = false
                        playPauseBtn.text = "▶ 播放"
                        statusTv.text = "已就绪 · 点击播放"
                    }
                } else {
                    playPauseBtn.text = "▶ 播放"
                    statusTv.text = "已就绪 · 点击播放"
                }
            }
            mp.setOnCompletionListener { player ->
                if (destroyed.get() || audioPlayer !== player) return@setOnCompletionListener
                audioShouldAutoPlay = false
                mainHandler.removeCallbacks(audioProgressTickRunnable)
                abandonMediaAudioFocus()
                val dur = try {
                    player.duration.coerceAtLeast(0)
                } catch (_: Exception) {
                    0
                }
                seekBar.progress = dur
                curTimeTv.text = AttachmentFileHelpers.formatMediaDurationMs(dur.toLong())
                playPauseBtn.text = "▶ 重播"
                statusTv.text = "播放完成"
            }
            mp.setOnErrorListener { player, what, extra ->
                if (destroyed.get() || audioPlayer !== player) return@setOnErrorListener true
                CatLinkDiagLogger.log("WARN", "AttachmentViewer", "MediaPlayer error what=$what extra=$extra bytes=${file.length()}")
                releaseAudioPlayer()
                renderUnsupportedCard(
                    file,
                    "当前音频未能应用内解码（what=$what），可点「重新下载」刷新缓存或切换外部播放器打开。",
                    allowRedownload = true,
                )
                true
            }
            // Prefer FileDescriptor data source to bypass path/URI encoding quirks in OEM MediaPlayer
            FileInputStream(file).use { fis ->
                mp.setDataSource(fis.fd)
            }
            mp.prepareAsync()
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AttachmentViewer", "Audio MediaPlayer init failed: ${t.javaClass.simpleName}: ${t.message}")
            releaseAudioPlayer()
            renderUnsupportedCard(
                file,
                "无法初始化音频播放器，可尝试重新下载或使用外部应用打开。",
                allowRedownload = true,
            )
        }
    }

    private fun releaseAudioPlayer() {
        mainHandler.removeCallbacks(audioProgressTickRunnable)
        abandonMediaAudioFocus()
        val mp = audioPlayer
        audioPlayer = null
        audioPrepared = false
        audioShouldAutoPlay = false
        audioUserSeeking = false
        audioSeekBar = null
        audioCurrentTimeView = null
        audioTotalTimeView = null
        audioPlayPauseBtn = null
        audioStatusView = null
        if (mp != null) {
            try {
                mp.setOnPreparedListener(null)
                mp.setOnCompletionListener(null)
                mp.setOnErrorListener(null)
            } catch (_: Exception) {
            }
            try {
                if (mp.isPlaying) {
                    mp.stop()
                }
            } catch (_: Exception) {
            }
            try {
                mp.reset()
            } catch (_: Exception) {
            }
            try {
                mp.release()
            } catch (_: Exception) {
            }
        }
    }

    private fun renderPdfDocument(file: File) {
        closePdfRendererAsync()
        releaseVideoPlayer()
        releaseAudioPlayer()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val pfd: ParcelFileDescriptor
        val renderer: PdfRenderer
        try {
            pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            renderer = PdfRenderer(pfd)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log(
                "WARN",
                "AttachmentViewer",
                "PdfRenderer open failed (bytes=${file.length()}): ${t.javaClass.simpleName}: ${t.message}"
            )
            renderUnsupportedCard(
                file,
                "该 PDF 缓存可能已损坏、已加密或格式受限（${t.message ?: "无法解码"}），可点「重新下载」或用外部应用打开。",
                allowRedownload = true,
            )
            return
        }

        synchronized(pdfLock) {
            pdfPfd = pfd
            pdfRenderer = renderer
            pdfPageCount = renderer.pageCount
            pdfPageViews.clear()
            pdfPageAspects.clear()
            pdfRenderedBitmaps.clear()
            pdfLoadingPages.clear()
        }

        if (pdfPageCount <= 0) {
            closePdfRendererAsync()
            renderUnsupportedCard(file, "PDF 文档无有效页面，请尝试用外部应用打开。")
            return
        }

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(10), dp(12), dp(10), dp(64))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

        val screenW = (resources.displayMetrics.widthPixels - safeLeftPx - safeRightPx - dp(20)).coerceAtLeast(300)
        val placeholderHeight = (screenW * 1.414f).toInt().coerceAtLeast(dp(360))
        for (i in 0 until pdfPageCount) {
            val pageFrame = FrameLayout(this).apply {
                setBackgroundColor(Color.WHITE)
                elevation = dp(2).toFloat()
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    placeholderHeight,
                ).apply {
                    bottomMargin = dp(12)
                }
            }
            val iv = ImageView(this).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                adjustViewBounds = true
                layoutParams = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                )
            }
            pageFrame.addView(iv)
            container.addView(pageFrame)
            pdfPageViews.add(iv)
        }

        val scroll = ScrollView(this).apply {
            isFillViewport = false
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            addView(container)
        }

        val controlsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(6), dp(12), dp(6))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#CC0f172a"))
                cornerRadius = dp(20).toFloat()
            }
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            ).apply {
                bottomMargin = dp(16)
            }
        }
        val pageLabel = TextView(this).apply {
            text = "第 1 / $pdfPageCount 页"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.DEFAULT_BOLD
        }
        val zoomBtn = TextView(this).apply {
            text = "清晰度 1.0x"
            setTextColor(Color.parseColor("#38bdf8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(14), dp(2), dp(2), dp(2))
            setOnClickListener {
                pdfZoomScale = when {
                    pdfZoomScale < 1.3f -> 1.5f
                    else -> 1.0f
                }
                text = String.format(Locale.ROOT, "清晰度 %.1fx", pdfZoomScale)
                loadGeneration.incrementAndGet()
                clearPdfBitmapCache()
                updateVisiblePdfPages()
            }
        }
        controlsRow.addView(pageLabel)
        controlsRow.addView(zoomBtn)

        pdfScrollView = scroll
        pdfContainer = container
        pdfControlsRow = controlsRow
        pdfPagePill = pageLabel
        pdfZoomButton = zoomBtn

        scroll.setOnScrollChangeListener { _, _, _, _, _ ->
            mainHandler.removeCallbacks(pdfScrollDebounceRunnable)
            mainHandler.postDelayed(pdfScrollDebounceRunnable, 60L)
        }

        contentHost.addView(scroll)
        contentHost.addView(controlsRow)
        subtitleView.text = buildSubtitle(file.length(), "PDF · 共 $pdfPageCount 页")
        scroll.post { updateVisiblePdfPages() }
    }

    private fun updateVisiblePdfPages() {
        val scroll = pdfScrollView ?: return
        val container = pdfContainer ?: return
        if (pdfPageCount <= 0 || pdfPageViews.isEmpty()) return

        val scrollY = scroll.scrollY
        val viewH = scroll.height.coerceAtLeast(1)
        var firstVisible = 0
        val toRender = mutableListOf<Int>()

        for (i in 0 until container.childCount) {
            val child = container.getChildAt(i)
            val top = child.top
            val bottom = child.bottom
            if (bottom >= scrollY && top <= scrollY + viewH) {
                if (toRender.isEmpty()) firstVisible = i
                toRender.add(i)
            }
        }
        if (toRender.isEmpty()) toRender.add(0)
        val minIdx = (toRender.first() - 1).coerceAtLeast(0)
        val maxIdx = (toRender.last() + 1).coerceAtMost(pdfPageCount - 1)
        pdfVisibleMin = minIdx
        pdfVisibleMax = maxIdx
        pdfPagePill?.text = "第 ${firstVisible + 1} / $pdfPageCount 页"

        for (idx in minIdx..maxIdx) {
            requestRenderPdfPage(idx)
        }
        evictDistantPdfPages(minIdx, maxIdx)
    }

    private fun requestRenderPdfPage(pageIndex: Int) {
        synchronized(pdfLock) {
            if (pdfRenderedBitmaps.containsKey(pageIndex) || pdfLoadingPages.contains(pageIndex)) return
            if (pdfRenderer == null || pageIndex !in 0 until pdfPageCount) return
            pdfLoadingPages.add(pageIndex)
        }
        val targetWidth = ((resources.displayMetrics.widthPixels - safeLeftPx - safeRightPx - dp(20)) * pdfZoomScale)
            .toInt()
            .coerceIn(600, 1600)
        val gen = loadGeneration.get()
        val maxPixels = 1600L * 2400L

        workerExecutor.execute {
            if (destroyed.get() || gen != loadGeneration.get() || pageIndex < pdfVisibleMin - 1 || pageIndex > pdfVisibleMax + 1) {
                synchronized(pdfLock) {
                    pdfLoadingPages.remove(pageIndex)
                }
                return@execute
            }
            var bmp: Bitmap? = null
            var pageAspect = 1.414f
            var oomHit = false
            try {
                synchronized(pdfLock) {
                    val renderer = pdfRenderer ?: return@execute
                    if (destroyed.get() || gen != loadGeneration.get() || pageIndex !in 0 until renderer.pageCount) {
                        return@execute
                    }
                    renderer.openPage(pageIndex).use { page ->
                        val pw = page.width.coerceAtLeast(1)
                        val ph = page.height.coerceAtLeast(1)
                        pageAspect = ph.toFloat() / pw.toFloat()
                        var outW = targetWidth
                        var outH = (outW * pageAspect).toInt().coerceIn(200, 2400)
                        val pixels = outW.toLong() * outH.toLong()
                        if (pixels > maxPixels) {
                            val factor = sqrt(maxPixels.toDouble() / pixels.toDouble())
                            outW = (outW * factor).toInt().coerceAtLeast(480)
                            outH = (outH * factor).toInt().coerceAtLeast(200)
                        }
                        val created = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
                        created.eraseColor(Color.WHITE)
                        page.render(created, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        bmp = created
                    }
                }
            } catch (_: OutOfMemoryError) {
                bmp?.recycle()
                bmp = null
                oomHit = true
            } catch (_: Throwable) {
                bmp?.recycle()
                bmp = null
            } finally {
                synchronized(pdfLock) {
                    pdfLoadingPages.remove(pageIndex)
                }
            }

            if (oomHit) {
                runOnUiThread {
                    if (destroyed.get()) return@runOnUiThread
                    pdfZoomScale = 1.0f
                    pdfZoomButton?.text = "清晰度 1.0x"
                    clearPdfBitmapCache()
                    Toast.makeText(this, "内存较紧，已自动调回标准清晰度", Toast.LENGTH_SHORT).show()
                }
                return@execute
            }

            val readyBmp = bmp ?: return@execute
            runOnUiThread {
                if (destroyed.get() || gen != loadGeneration.get() || pageIndex !in pdfPageViews.indices) {
                    readyBmp.recycle()
                    return@runOnUiThread
                }
                pdfPageAspects[pageIndex] = pageAspect
                val iv = pdfPageViews[pageIndex]
                val pf = iv.parent as? ViewGroup
                val dispW = (resources.displayMetrics.widthPixels - safeLeftPx - safeRightPx - dp(20)).coerceAtLeast(300)
                val targetH = (dispW * pageAspect).toInt().coerceAtLeast(dp(180))
                val lp = pf?.layoutParams as? LinearLayout.LayoutParams
                if (pf != null && lp != null && lp.height != targetH) {
                    lp.height = targetH
                    pf.layoutParams = lp
                }
                // Bind new bitmap to ImageView FIRST, then replace cache reference (never sync-recycle bound bitmaps on API 26+)
                iv.setImageBitmap(readyBmp)
                synchronized(pdfLock) {
                    pdfRenderedBitmaps[pageIndex] = readyBmp
                }
                evictDistantPdfPages(pdfVisibleMin, pdfVisibleMax)
            }
        }
    }

    private fun evictDistantPdfPages(keepMin: Int, keepMax: Int) {
        val toEvict = mutableListOf<Int>()
        synchronized(pdfLock) {
            var totalBytes = 0L
            for (b in pdfRenderedBitmaps.values) {
                totalBytes += b.allocationByteCount.toLong()
            }
            val maxPages = 4
            val maxBytes = 48L * 1024L * 1024L
            if (pdfRenderedBitmaps.size <= maxPages && totalBytes <= maxBytes) return
            for ((k, b) in pdfRenderedBitmaps) {
                val outside = k < keepMin - 1 || k > keepMax + 1
                if (outside || pdfRenderedBitmaps.size - toEvict.size > maxPages || totalBytes > maxBytes) {
                    if (k in keepMin..keepMax && totalBytes <= maxBytes) continue
                    toEvict.add(k)
                    totalBytes -= b.allocationByteCount.toLong()
                    if (pdfRenderedBitmaps.size - toEvict.size <= maxPages && totalBytes <= maxBytes) break
                }
            }
        }
        for (idx in toEvict) {
            if (idx in pdfPageViews.indices) {
                pdfPageViews[idx].setImageBitmap(null)
            }
            synchronized(pdfLock) {
                pdfRenderedBitmaps.remove(idx)
            }
        }
    }

    private fun clearPdfBitmapCache() {
        for (iv in pdfPageViews) {
            iv.setImageBitmap(null)
        }
        synchronized(pdfLock) {
            pdfRenderedBitmaps.clear()
            pdfLoadingPages.clear()
        }
    }

    private fun closePdfRendererAsync() {
        mainHandler.removeCallbacks(pdfScrollDebounceRunnable)
        clearPdfBitmapCache()
        val oldRenderer: PdfRenderer?
        val oldPfd: ParcelFileDescriptor?
        synchronized(pdfLock) {
            oldRenderer = pdfRenderer
            oldPfd = pdfPfd
            pdfRenderer = null
            pdfPfd = null
            pdfPageCount = 0
            pdfPageViews.clear()
            pdfPageAspects.clear()
        }
        pdfScrollView = null
        pdfContainer = null
        pdfControlsRow = null
        pdfPagePill = null
        pdfZoomButton = null
        if (oldRenderer != null || oldPfd != null) {
            Thread({
                synchronized(pdfLock) {
                    try {
                        oldRenderer?.close()
                    } catch (_: Exception) {
                    }
                    try {
                        oldPfd?.close()
                    } catch (_: Exception) {
                    }
                }
            }, "catlink-pdf-close").apply {
                isDaemon = true
                start()
            }
        }
    }

    private fun destroyViewerWebView() {
        val wv = viewerWebView ?: return
        viewerWebView = null
        try {
            (wv.parent as? ViewGroup)?.removeView(wv)
            wv.stopLoading()
            wv.webViewClient = WebViewClient()
            wv.webChromeClient = null
            wv.loadUrl("about:blank")
            wv.destroy()
        } catch (_: Exception) {
        }
    }

    private fun renderUnsupportedCard(
        file: File,
        customHint: String? = null,
        allowRedownload: Boolean = false,
    ) {
        CatLinkDiagLogger.log(
            "INFO",
            "AttachmentViewer",
            "Unsupported/fallback card shown ext=${AttachmentFileHelpers.extractExtension(file.name)} bytes=${file.length()} redownload=$allowRedownload"
        )
        contentHost.removeAllViews()
        subtitleView.text = buildSubtitle(file.length(), if (allowRedownload) "应用内解码受限" else "已下载缓存")

        val fgColor = if (isDarkMode) Color.parseColor("#f1f5f9") else Color.parseColor("#0f172a")
        val mutedColor = if (isDarkMode) Color.parseColor("#94a3b8") else Color.parseColor("#64748b")
        val ext = AttachmentFileHelpers.extractExtension(file.name).uppercase(Locale.ROOT).ifBlank { "FILE" }

        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        val extLower = AttachmentFileHelpers.extractExtension(file.name)
        val badgeColor = when {
            extLower in setOf("mp4", "webm", "mov", "mkv", "m4v", "3gp", "avi", "flv", "wmv") -> Color.parseColor("#6366f1")
            extLower in setOf("mp3", "wav", "ogg", "m4a", "flac", "aac", "opus") -> Color.parseColor("#0d9488")
            extLower in setOf("zip", "7z", "rar", "tar", "gz", "jar", "whl", "epub", "iso") -> Color.parseColor("#d97706")
            extLower in setOf("apk", "aab", "xapk") -> Color.parseColor("#16a34a")
            else -> Color.parseColor("#0284c7")
        }

        val badge = TextView(this).apply {
            text = ext.take(6)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                setColor(badgeColor)
                cornerRadius = dp(20).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(dp(76), dp(76))
        }
        val nameTv = TextView(this).apply {
            text = file.name
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(16) }
        }
        val infoTv = TextView(this).apply {
            text = customHint ?: "${AttachmentFileHelpers.formatBytesReadable(file.length())} · 建议使用手机上已安装的对应应用打开或转发"
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }

        val externalAppHint = AttachmentFileHelpers.resolveExternalAppHint(file.name, mimeType)
        val forwardInAppBtn = makeActionButton("转发到猫猫连线其他对话", Color.parseColor("#059669"), Color.WHITE) {
            triggerInAppForward()
        }
        val primaryBtn = makeActionButton("使用其他应用打开（$externalAppHint）", Color.parseColor("#0284c7"), Color.WHITE) {
            CatLinkAttachmentManager.openLocalFileWithExternalApp(this, file, mimeType)
        }
        val saveBtn = makeActionButton("保存到手机（Downloads/CatLink）", if (isDarkMode) Color.parseColor("#263042") else Color.parseColor("#e2e8f0"), fgColor) {
            CatLinkAttachmentManager.saveLocalFileToDownloadsAsync(this, file, fileName, mimeType)
        }
        val shareBtn = makeActionButton("分享到外部（微信 / QQ 等应用）", if (isDarkMode) Color.parseColor("#263042") else Color.parseColor("#e2e8f0"), fgColor) {
            CatLinkAttachmentManager.shareLocalFileToApps(this, file, mimeType)
        }

        box.addView(badge)
        box.addView(nameTv)
        box.addView(infoTv)
        if (allowRedownload && inlineTempFilePath.isBlank() && rawUrl.isNotBlank()) {
            val redownloadBtn = makeActionButton("重新下载并打开", Color.parseColor("#f59e0b"), Color.WHITE) {
                startLoadAndRender(forceRedownload = true)
            }
            box.addView(redownloadBtn)
        }
        box.addView(forwardInAppBtn)
        box.addView(primaryBtn)
        box.addView(saveBtn)
        box.addView(shareBtn)
        contentHost.addView(box)
    }

    private fun showErrorCard(message: String) {
        CatLinkDiagLogger.log("WARN", "AttachmentViewer", "Error card shown: ${message.take(120)}")
        contentHost.removeAllViews()
        val isOfflineErr = message.contains("离线")
        val isTimeoutErr = !isOfflineErr && message.contains("超时")
        val isRetryableErr = isOfflineErr || isTimeoutErr
        val subtitleStatus = when {
            isOfflineErr -> "电脑当前离线"
            isTimeoutErr -> "请求超时"
            else -> "打开失败"
        }
        subtitleView.text = buildSubtitle(expectedBytes, subtitleStatus)
        val fgColor = if (isDarkMode) Color.parseColor("#f1f5f9") else Color.parseColor("#0f172a")
        val mutedColor = if (isDarkMode) Color.parseColor("#94a3b8") else Color.parseColor("#64748b")

        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        box.addView(TextView(this).apply {
            text = when {
                isOfflineErr -> "来源电脑当前离线"
                isTimeoutErr -> "拉取文件超时"
                else -> "暂时无法预览该文件"
            }
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            typeface = Typeface.DEFAULT_BOLD
        })
        box.addView(TextView(this).apply {
            text = message
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        })
        box.addView(makeActionButton(if (isRetryableErr) "重试打开" else "重新下载并打开", Color.parseColor("#0284c7"), Color.WHITE) {
            startLoadAndRender(forceRedownload = !isRetryableErr)
        })
        contentHost.addView(box)
    }

    private fun makeActionButton(label: String, bgColor: Int, fgColor: Int, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply {
                setColor(bgColor)
                cornerRadius = dp(14).toFloat()
            }
            setPadding(dp(16), dp(12), dp(16), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = dp(12)
                marginStart = dp(12)
                marginEnd = dp(12)
            }
            setOnClickListener { onClick() }
        }
    }

    companion object {
        private const val EXTRA_URL = "extra_url"
        private const val EXTRA_NAME = "extra_name"
        private const val EXTRA_MIME = "extra_mime"
        private const val EXTRA_BYTES = "extra_bytes"
        private const val EXTRA_INLINE_LOCAL_PATH = "extra_inline_local_path"
        private const val EXTRA_DISPLAY_TITLE = "extra_display_title"
        private const val EXTRA_ALLOW_EXTERNAL_HTTPS = "extra_allow_external_https"

        fun createLaunchIntent(
            context: Context,
            rawUrl: String,
            fileName: String,
            mimeType: String,
            expectedBytes: Long,
            allowExternalHttps: Boolean = false,
        ): Intent = Intent(context, AttachmentViewerActivity::class.java).apply {
            putExtra(EXTRA_URL, rawUrl)
            putExtra(EXTRA_NAME, fileName)
            putExtra(EXTRA_MIME, mimeType)
            putExtra(EXTRA_BYTES, expectedBytes)
            putExtra(EXTRA_ALLOW_EXTERNAL_HTTPS, allowExternalHttps)
        }

        fun createInlineHtmlIntent(
            context: Context,
            localFilePath: String,
            displayTitle: String,
            fileName: String,
            allowExternalHttps: Boolean = false,
        ): Intent = Intent(context, AttachmentViewerActivity::class.java).apply {
            putExtra(EXTRA_INLINE_LOCAL_PATH, localFilePath)
            putExtra(EXTRA_DISPLAY_TITLE, displayTitle)
            putExtra(EXTRA_NAME, fileName)
            putExtra(EXTRA_MIME, "text/html")
            putExtra(EXTRA_ALLOW_EXTERNAL_HTTPS, allowExternalHttps)
        }
    }
}
