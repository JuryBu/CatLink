package io.github.jurybu.catlink.files

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.pdf.PdfRenderer
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.ParcelFileDescriptor
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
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
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.sqrt

/**
 * Dedicated full-screen native attachment viewer supporting:
 * - Standalone offline 3D WebGL2 HTML showcases (isolated hardware-accelerated WebView, zero JS bridge,
 *   touch zoom unlocked for Three.js OrbitControls, strict zero-http / zero-internal-host sandbox)
 * - Markdown, plain text / source code, and OOXML (.docx / .xlsx / .pptx) offline reader
 * - Native Android PdfRenderer multi-page viewer with debounced viewport scheduling & bounded RAM (<= 48 MiB)
 * - QQ-style bottom action sheet: Open with external apps, Save to Downloads/CatLink, Forward / Share
 */
class AttachmentViewerActivity : ComponentActivity() {

    private val workerExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-viewer-worker").apply { isDaemon = true }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val destroyed = AtomicBoolean(false)
    private val loadGeneration = AtomicInteger(0)

    @Volatile
    private var activeCancelHandle: CatLinkAttachmentManager.DownloadCancelHandle? = null

    private lateinit var rootFrame: FrameLayout
    private lateinit var topBar: LinearLayout
    private lateinit var titleView: TextView
    private lateinit var subtitleView: TextView
    private lateinit var contentHost: FrameLayout
    private lateinit var loadingContainer: LinearLayout
    private lateinit var loadingProgressBar: ProgressBar
    private lateinit var loadingStatusText: TextView
    private lateinit var fullscreenExitPill: TextView
    private lateinit var sheetScrim: FrameLayout
    private lateinit var sheetPanel: LinearLayout
    private var fullscreenTileTitleView: TextView? = null

    private var viewerWebView: WebView? = null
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
    private var fileName: String = "file"
    private var mimeType: String = "application/octet-stream"
    private var expectedBytes: Long = 0L
    private var bucketId: String = ""

    @Volatile
    private var cachedFile: File? = null
    private var isFullscreen: Boolean = false
    private var isDarkMode: Boolean = true
    private var safeTopPx: Int = 0
    private var safeBottomPx: Int = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        isDarkMode = CatLinkAttachmentManager.lastUiDarkTheme
            ?: ((resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES)

        rawUrl = intent.getStringExtra(EXTRA_URL).orEmpty().trim()
        fileName = AttachmentFileHelpers.sanitizeAttachmentFileName(
            intent.getStringExtra(EXTRA_NAME).orEmpty().ifBlank { "catlink_file" }
        )
        mimeType = AttachmentFileHelpers.resolveMimeType(fileName, intent.getStringExtra(EXTRA_MIME))
        expectedBytes = intent.getLongExtra(EXTRA_BYTES, 0L).coerceAtLeast(0L)

        val cleanUrl = CatLinkNativeHelpers.stripTokenQueryParam(rawUrl)
        bucketId = AttachmentFileHelpers.computeCacheBucketId(cleanUrl, fileName)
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
                finish()
            }
        })

        if (rawUrl.isBlank()) {
            showErrorCard("文件链接无效，无法打开")
            return
        }
        startLoadAndRender(forceRedownload = false)
    }

    override fun onResume() {
        super.onResume()
        try {
            viewerWebView?.onResume()
        } catch (_: Exception) {
        }
    }

    override fun onPause() {
        try {
            viewerWebView?.onPause()
        } catch (_: Exception) {
        }
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        ViewCompat.requestApplyInsets(rootFrame)
        if (pdfPageCount > 0 && pdfPageViews.isNotEmpty()) {
            val dispW = (resources.displayMetrics.widthPixels - dp(20)).coerceAtLeast(300)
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
        loadGeneration.incrementAndGet()
        activeCancelHandle?.cancel()
        activeCancelHandle = null
        mainHandler.removeCallbacksAndMessages(null)
        CatLinkAttachmentManager.unmarkBucketActive(bucketId)
        closePdfRendererAsync()
        destroyViewerWebView()
        workerExecutor.shutdownNow()
        super.onDestroy()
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
            finish()
        }
        topBar.addView(backBtn)

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(4), 0, dp(6), 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        titleView = TextView(this).apply {
            text = fileName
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
        if (viewerMode == AttachmentFileHelpers.ViewerMode.HTML_WEBGL) {
            val fsIconBtn = makeTopBarPill("⛶", fgColor, isDarkMode) {
                setImmersiveFullscreen(!isFullscreen)
            }.apply {
                contentDescription = "切换全屏"
            }
            topBar.addView(fsIconBtn)
        }

        val externalQuickBtn = makeTopBarPill("外部", Color.parseColor("#38bdf8"), isDarkMode) {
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
        val loadingTitle = TextView(this).apply {
            text = fileName
            setTextColor(fgColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.MIDDLE
        }
        loadingProgressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 10
            isIndeterminate = false
            layoutParams = LinearLayout.LayoutParams(dp(240), dp(12)).apply {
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
        loadingContainer.addView(loadingTitle)
        loadingContainer.addView(loadingProgressBar)
        loadingContainer.addView(loadingStatusText)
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
        row1.addView(makeSheetActionTile("↗", "其他应用", "Chrome / WPS", cardBg, fgColor, mutedColor) {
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
        row1.addView(makeSheetActionTile("⇄", "转发分享", "微信 / QQ 好友", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            val f = cachedFile
            if (f != null && f.isFile) {
                CatLinkAttachmentManager.shareLocalFileToApps(this, f, mimeType)
            } else {
                CatLinkAttachmentManager.shareAsync(this, rawUrl, fileName, mimeType)
            }
        })
        sheetPanel.addView(row1)

        val row2 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }
        val fsTile = makeSheetActionTile(
            "⛶",
            if (isFullscreen) "退出全屏" else "沉浸全屏",
            "纯净看展台",
            cardBg,
            fgColor,
            mutedColor,
            onTitleCreated = { fullscreenTileTitleView = it },
        ) {
            hideActionSheet()
            setImmersiveFullscreen(!isFullscreen)
        }
        row2.addView(fsTile)
        row2.addView(makeSheetActionTile("↻", "重新下载", "刷新最新文件", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            startLoadAndRender(forceRedownload = true)
        })
        row2.addView(makeSheetActionTile("⧉", "复制文件名", "复制到剪贴板", cardBg, fgColor, mutedColor) {
            hideActionSheet()
            try {
                val cm = getSystemService(CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("filename", fileName))
                Toast.makeText(this, "已复制文件名", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
            }
        })
        sheetPanel.addView(row2)

        sheetScrim.addView(sheetPanel)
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
    }

    private fun applyWindowInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootFrame) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            safeTopPx = sys.top
            safeBottomPx = sys.bottom
            topBar.setPadding(dp(6) + sys.left, dp(8) + sys.top, dp(6) + sys.right, dp(8))
            sheetPanel.setPadding(dp(16) + sys.left, dp(14), dp(16) + sys.right, dp(20) + sys.bottom)
            (fullscreenExitPill.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
                lp.topMargin = dp(12) + sys.top
                lp.marginEnd = dp(12) + sys.right
                fullscreenExitPill.layoutParams = lp
            }
            pdfContainer?.setPadding(dp(10) + sys.left, dp(12), dp(10) + sys.right, dp(64) + sys.bottom)
            (pdfControlsRow?.layoutParams as? FrameLayout.LayoutParams)?.let { lp ->
                lp.bottomMargin = dp(16) + sys.bottom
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

    private fun startLoadAndRender(forceRedownload: Boolean) {
        val gen = loadGeneration.incrementAndGet()
        activeCancelHandle?.cancel()
        val cancelHandle = CatLinkAttachmentManager.DownloadCancelHandle()
        activeCancelHandle = cancelHandle
        if (forceRedownload) {
            cachedFile = null
        }

        runOnUiThread {
            closePdfRendererAsync()
            destroyViewerWebView()
            contentHost.removeAllViews()
            loadingProgressBar.progress = 4
            loadingStatusText.text = if (forceRedownload) "正在重新下载文件..." else "正在准备文件..."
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

        workerExecutor.execute {
            try {
                val file = CatLinkAttachmentManager.ensureCachedBlocking(
                    context = appCtx,
                    rawUrl = urlCopy,
                    fileName = nameCopy,
                    expectedBytes = bytesCopy,
                    forceRedownload = forceRedownload,
                    cancelHandle = cancelHandle,
                ) { prog ->
                    val act = weakSelf.get() ?: return@ensureCachedBlocking
                    if (act.destroyed.get() || gen != act.loadGeneration.get()) return@ensureCachedBlocking
                    act.runOnUiThread {
                        if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                        act.loadingProgressBar.progress = prog.percent.coerceIn(1, 100)
                        act.loadingStatusText.text = prog.message
                        act.subtitleView.text = act.buildSubtitle(
                            if (prog.totalBytes > 0L) prog.totalBytes else bytesCopy,
                            if (prog.phase == "downloading") "下载中 ${prog.percent}%" else "渲染中...",
                        )
                    }
                }
                val act = weakSelf.get() ?: return@execute
                if (act.destroyed.get() || gen != act.loadGeneration.get()) return@execute
                act.cachedFile = file
                val mode = AttachmentFileHelpers.resolveViewerMode(file.name, mimeCopy)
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
                    AttachmentFileHelpers.ViewerMode.MARKDOWN -> {
                        val (rawText, _) = FileInputStream(file).use { AttachmentFileHelpers.readBoundedUtf8Text(it) }
                        val htmlDoc = AttachmentFileHelpers.renderMarkdownToHtmlDocument(file.name, rawText, darkCopy)
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, htmlDoc, "Markdown 预览")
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
                    AttachmentFileHelpers.ViewerMode.TEXT_CODE -> {
                        val (rawText, truncated) = FileInputStream(file).use { AttachmentFileHelpers.readBoundedUtf8Text(it) }
                        val htmlDoc = AttachmentFileHelpers.renderPlainTextToHtmlDocument(file.name, rawText, darkCopy, truncated)
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderReaderHtml(file, htmlDoc, "代码 / 文本")
                        }
                    }
                    AttachmentFileHelpers.ViewerMode.UNSUPPORTED -> {
                        act.runOnUiThread {
                            if (act.destroyed.get() || gen != act.loadGeneration.get()) return@runOnUiThread
                            act.renderUnsupportedCard(file)
                        }
                    }
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                val act = weakSelf.get() ?: return@execute
                if (cancelHandle.isCancelled() || act.destroyed.get() || gen != act.loadGeneration.get()) {
                    return@execute
                }
                CatLinkDiagLogger.log("WARN", "AttachmentViewer", "Load failed: ${t.javaClass.simpleName}: ${t.message}")
                act.runOnUiThread {
                    if (!act.destroyed.get() && gen == act.loadGeneration.get()) {
                        act.showErrorCard(t.message ?: "下载或打开文件失败，请检查网络后重试")
                    }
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

        destroyViewerWebView()
        contentHost.removeAllViews()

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
                                    "Cross-Origin-Opener-Policy" to "same-origin",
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
        subtitleView.text = buildSubtitle(file.length(), "互动网页 / 3D 展台")
        wv.loadUrl(entryUrl)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun renderReaderHtml(file: File, htmlDocument: String, label: String) {
        destroyViewerWebView()
        contentHost.removeAllViews()

        val wv = WebView(this).apply {
            setBackgroundColor(if (isDarkMode) Color.parseColor("#14171f") else Color.parseColor("#f7f9fc"))
            settings.apply {
                javaScriptEnabled = false
                domStorageEnabled = false
                allowFileAccess = false
                allowContentAccess = false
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
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
                    val host = u.host?.lowercase(Locale.ROOT).orEmpty()
                    if (scheme == "https" && host == AttachmentFileHelpers.VIEWER_HOST) {
                        return null
                    }
                    // Strictly offline reader: zero external tracking pixels / network probes
                    return forbiddenResponse()
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val req = request ?: return true
                    val u = req.url ?: return true
                    val scheme = u.scheme?.lowercase(Locale.ROOT).orEmpty()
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
        wv.loadDataWithBaseURL("https://${AttachmentFileHelpers.VIEWER_HOST}/reader/", htmlDocument, "text/html", "UTF-8", null)
    }

    private fun renderPdfDocument(file: File) {
        closePdfRendererAsync()
        destroyViewerWebView()
        contentHost.removeAllViews()

        val pfd: ParcelFileDescriptor
        val renderer: PdfRenderer
        try {
            pfd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            renderer = PdfRenderer(pfd)
        } catch (t: Throwable) {
            renderUnsupportedCard(file, "该 PDF 可能已加密或格式受限（${t.message ?: "无法解码"}），建议点击下方用外部应用打开。")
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
            setPadding(dp(10), dp(12), dp(10), dp(64) + safeBottomPx)
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

        val screenW = (resources.displayMetrics.widthPixels - dp(20)).coerceAtLeast(300)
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
                bottomMargin = dp(16) + safeBottomPx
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
        val targetWidth = ((resources.displayMetrics.widthPixels - dp(20)) * pdfZoomScale)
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
                val dispW = (resources.displayMetrics.widthPixels - dp(20)).coerceAtLeast(300)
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
            wv.loadUrl("about:blank")
            wv.destroy()
        } catch (_: Exception) {
        }
    }

    private fun renderUnsupportedCard(file: File, customHint: String? = null) {
        contentHost.removeAllViews()
        subtitleView.text = buildSubtitle(file.length(), "已下载缓存")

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

        val badge = TextView(this).apply {
            text = ext.take(6)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#0284c7"))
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

        val primaryBtn = makeActionButton("使用其他应用打开（Chrome / WPS 等）", Color.parseColor("#0284c7"), Color.WHITE) {
            CatLinkAttachmentManager.openLocalFileWithExternalApp(this, file, mimeType)
        }
        val saveBtn = makeActionButton("保存到手机（Downloads/CatLink）", if (isDarkMode) Color.parseColor("#263042") else Color.parseColor("#e2e8f0"), fgColor) {
            CatLinkAttachmentManager.saveLocalFileToDownloadsAsync(this, file, fileName, mimeType)
        }
        val shareBtn = makeActionButton("转发 / 分享给微信或 QQ 好友", if (isDarkMode) Color.parseColor("#263042") else Color.parseColor("#e2e8f0"), fgColor) {
            CatLinkAttachmentManager.shareLocalFileToApps(this, file, mimeType)
        }

        box.addView(badge)
        box.addView(nameTv)
        box.addView(infoTv)
        box.addView(primaryBtn)
        box.addView(saveBtn)
        box.addView(shareBtn)
        contentHost.addView(box)
    }

    private fun showErrorCard(message: String) {
        contentHost.removeAllViews()
        subtitleView.text = buildSubtitle(expectedBytes, "打开失败")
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
            text = "暂时无法预览该文件"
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
        box.addView(makeActionButton("重新下载并打开", Color.parseColor("#0284c7"), Color.WHITE) {
            startLoadAndRender(forceRedownload = true)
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

        fun createLaunchIntent(
            context: Context,
            rawUrl: String,
            fileName: String,
            mimeType: String,
            expectedBytes: Long,
        ): Intent = Intent(context, AttachmentViewerActivity::class.java).apply {
            putExtra(EXTRA_URL, rawUrl)
            putExtra(EXTRA_NAME, fileName)
            putExtra(EXTRA_MIME, mimeType)
            putExtra(EXTRA_BYTES, expectedBytes)
        }
    }
}
