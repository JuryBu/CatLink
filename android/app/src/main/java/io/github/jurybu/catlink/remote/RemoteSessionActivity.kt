package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.limelight.nvstream.input.MouseButtonPacket
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayPushService
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/**
 * Full-screen landscape hardware-accelerated remote desktop Activity.
 *
 * Implements all 5 core user-experience guarantees:
 * 1. Native MediaCodec zero-copy SurfaceView decoding up to 120/144Hz (zero VIP paywall)
 * 2. Three-layer exact coordinate mapping (pillarbox/letterbox removal + focal pinch-zoom & pan inverse)
 * 3. Live WindowInsets detection of Android 3-button nav bar -> auto-docks modular rail on OPPOSITE side
 *    with a strict max(48dp, actualNavInset) zero-button dead zone next to Back/Home/Recents
 * 4. Full PC Keyboard + Screenshot/Custom Shortcuts + Phone IME top bar + real locked modifier holds
 * 5. Zero-drift 4-corner adaptive virtual mouse + drag-select Copy/Paste bubble + realtime clipboard sync
 */
class RemoteSessionActivity : ComponentActivity() {

    private lateinit var spec: RemoteSessionConfig.SessionLaunchSpec
    private lateinit var store: RelayConfigStore
    private lateinit var cryptoProvider: RemoteCryptoProvider
    private lateinit var clipboardBridge: RemoteClipboardBridge
    private val tunnelProxy = RemoteTunnelProxy()

    private val mainHandler = Handler(Looper.getMainLooper())
    private val bgExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-remote-bg").apply { isDaemon = true }
    }
    private val sessionLifecycleExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-remote-lifecycle").apply { isDaemon = true }
    }

    @Volatile
    private var engine: RemoteMoonlightEngine? = null
    private val sessionGeneration = AtomicLong(0L)
    private var surfaceReady = false
    private val released = AtomicBoolean(false)
    private val lanAutoFallbackAttempted = AtomicBoolean(false)

    // Viewport & exact coordinate state
    private var stageWidthPx = 0f
    private var stageHeightPx = 0f
    private var streamWidth = 2560
    private var streamHeight = 1600
    private var viewportTransform = RemoteCoordinateMapper.ViewportTransform()
    private var navSide = RemoteAntiMisclickLayout.SystemNavSide.NONE
    private var effectiveDeadZonePx = 0f
    private var navBottomInsetPx = 0

    // Interactive views
    private lateinit var rootLayout: FrameLayout
    private lateinit var videoStage: FrameLayout
    private lateinit var surfaceView: SurfaceView
    private lateinit var statusPill: TextView
    private lateinit var antiMisclickRail: RemoteAntiMisclickRail
    private lateinit var virtualMouseView: RemoteVirtualMouseView
    private lateinit var keyboardPanel: RemoteKeyboardPanel
    private var qualityDrawer: RemoteQualityDrawer? = null
    private var selectionBubble: LinearLayout? = null

    private var keyboardVisible = false
    private var lastSelectionAnchor = RemoteCoordinateMapper.ViewPoint(0f, 0f)

    // Touch & gesture state
    private lateinit var scaleDetector: ScaleGestureDetector
    private var scalePrevFocusX = 0f
    private var scalePrevFocusY = 0f
    private var touchSlopPx = 18f
    private var isMultiTouchGesture = false
    private var twoFingerStartMidX = 0f
    private var twoFingerStartMidY = 0f
    private var twoFingerLastMidX = 0f
    private var twoFingerLastMidY = 0f
    private var twoFingerMoved = false
    private var singleDownX = 0f
    private var singleDownY = 0f
    private var singleLastX = 0f
    private var singleLastY = 0f
    private var singleMoved = false
    private var singleDragSelectActive = false
    private var longPressRunnable: Runnable? = null

    private val density by lazy { resources.displayMetrics.density }
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    // Fallback clipboard sync polling (realtime pushes handle immediate updates with 0 delay)
    private val clipboardPollRunnable = object : Runnable {
        override fun run() {
            if (released.get() || isFinishing || isDestroyed) return
            if (spec.clipboardAutoSync && engine?.isConnected() == true) {
                submitBgSafe { clipboardBridge.pullPcClipboardToPhone() }
            }
            mainHandler.postDelayed(this, 8000L)
        }
    }

    // Real-time host clipboard push listener directly from RelayPushService (LAN & 5G)
    private val realtimeEventListener: (String) -> Unit = { rawJson ->
        if (!released.get() && spec.clipboardAutoSync) {
            try {
                val root = JSONObject(rawJson)
                if (root.optString("type") == "remote_clipboard") {
                    val data = root.optJSONObject("data")
                    val text = data?.optString("text", "").orEmpty()
                    val origin = data?.optString("origin_device_id", "").orEmpty()
                    if (text.isNotEmpty() && clipboardBridge.applyRealtimeHostClipboard(text, origin)) {
                        CatLinkDiagLogger.log("INFO", "RemoteClip", "Applied realtime host clipboard (${text.length} chars)")
                    }
                }
            } catch (_: Exception) {
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CatLinkDiagLogger.init(this)

        val rawSpec = intent?.getStringExtra(EXTRA_LAUNCH_SPEC_JSON).orEmpty()
        val parsed = RemoteSessionConfig.parseLaunchSpec(rawSpec)
        if (parsed == null) {
            Toast.makeText(this, "远控参数无效，请重新从设备页进入", Toast.LENGTH_SHORT).show()
            finish()
            return
        }
        spec = parsed
        lanAutoFallbackAttempted.set(false)
        streamWidth = spec.width
        streamHeight = spec.height
        effectiveDeadZonePx = dp(RemoteAntiMisclickLayout.NAV_DEAD_ZONE_DP.toFloat())
        store = RelayConfigStore(this)
        cryptoProvider = RemoteCryptoProvider(this)
        clipboardBridge = RemoteClipboardBridge(
            context = this,
            authTokenProvider = { store.loadConnectionConfig().authToken },
            deviceId = CatLinkDiagLogger.resolveDeviceId(this),
        )
        touchSlopPx = ViewConfiguration.get(this).scaledTouchSlop.toFloat().coerceAtLeast(dp(8f))

        RelayPushService.registerRealtimeListener(realtimeEventListener)
        configureImmersiveHighRefreshWindow()
        buildUiHierarchy()
        setupTouchAndGestures()
        setupBackHandler()

        CatLinkDiagLogger.log(
            "INFO",
            "RemoteActivity",
            "Launching remote session device=${spec.deviceId} ${spec.width}x${spec.height}@${spec.fps}Hz bitrate=${spec.effectiveBitrateKbps()}kbps"
        )
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val rawSpec = intent.getStringExtra(EXTRA_LAUNCH_SPEC_JSON).orEmpty()
        val parsed = RemoteSessionConfig.parseLaunchSpec(rawSpec) ?: return
        val prevSid = spec.sessionId
        if (parsed.deviceId == spec.deviceId && parsed.sessionId == spec.sessionId && engine != null) {
            return
        }
        CatLinkDiagLogger.log("INFO", "RemoteActivity", "onNewIntent switching remote session -> device=${parsed.deviceId}")
        if (prevSid.isNotBlank() && prevSid != parsed.sessionId) {
            submitBgSafe { clipboardBridge.notifyAllSessionsStopped(prevSid, immediate = false) }
        }
        if (parsed.deviceId != spec.deviceId || parsed.transport != spec.transport) {
            submitLifecycleSafe { tunnelProxy.close() }
        }
        closeQualityDrawer()
        dismissSelectionBubble()
        setKeyboardPanelVisible(false)
        virtualMouseView.resetInteractionState()

        spec = parsed
        lanAutoFallbackAttempted.set(false)
        streamWidth = spec.width
        streamHeight = spec.height
        viewportTransform = RemoteCoordinateMapper.ViewportTransform()
        statusPill.text = "正在连接 ${spec.deviceName}..."
        virtualMouseView.visibility = if (spec.virtualMouseEnabled && !spec.viewOnly) View.VISIBLE else View.GONE
        antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
        applySurfaceGeometry()
        startOrRestartEngine()
    }

    private fun configureImmersiveHighRefreshWindow() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        // Request highest display refresh rate (e.g. 120Hz/144Hz on high-refresh devices)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val curDisplay = display
                val curMode = curDisplay?.mode
                val bestMode = curDisplay?.supportedModes
                    ?.filter { it.physicalWidth == curMode?.physicalWidth && it.physicalHeight == curMode?.physicalHeight }
                    ?.maxByOrNull { it.refreshRate }
                if (bestMode != null) {
                    window.attributes = window.attributes.apply {
                        preferredDisplayModeId = bestMode.modeId
                    }
                }
            } catch (_: Exception) {
            }
        }
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun buildUiHierarchy() {
        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        // 1. Video rendering stage (exact mathematical fit-center SurfaceView + GPU zoom/pan)
        videoStage = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            clipChildren = true
        }
        surfaceView = SurfaceView(this).apply {
            holder.addCallback(object : SurfaceHolder.Callback {
                override fun surfaceCreated(holder: SurfaceHolder) {
                    surfaceReady = true
                    startOrRestartEngine()
                }

                override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}

                override fun surfaceDestroyed(holder: SurfaceHolder) {
                    surfaceReady = false
                    stopEngineSerializedForSurfaceLoss()
                }
            })
        }
        videoStage.addView(
            surfaceView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            )
        )
        videoStage.addOnLayoutChangeListener { _, left, top, right, bottom, _, _, _, _ ->
            val w = (right - left).toFloat()
            val h = (bottom - top).toFloat()
            if (w > 0f && h > 0f && (abs(w - stageWidthPx) > 0.5f || abs(h - stageHeightPx) > 0.5f)) {
                stageWidthPx = w
                stageHeightPx = h
                applySurfaceGeometry()
                virtualMouseView.post { virtualMouseView.clampIntoSafeBounds() }
            }
        }
        rootLayout.addView(
            videoStage,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        )

        // 2. Top lightweight telemetry/status pill (auto-fades subtle once connected)
        statusPill = TextView(this).apply {
            text = "正在连接 ${spec.deviceName}..."
            textSize = 11f
            setTextColor(Color.parseColor("#E2E8F0"))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(14f)
                setColor(Color.parseColor("#990F172A"))
                setStroke(dpInt(1f), Color.parseColor("#4494A3B8"))
            }
            setPadding(dpInt(12f), dpInt(4f), dpInt(12f), dpInt(4f))
            setOnClickListener { openQualityDrawer() }
        }
        rootLayout.addView(
            statusPill,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            ).apply { topMargin = dpInt(8f) }
        )

        // 3. Zero-drift 4-corner adaptive floating virtual mouse overlay
        virtualMouseView = RemoteVirtualMouseView(this, object : RemoteVirtualMouseView.Listener {
            override fun onTipMoved(tipViewX: Float, tipViewY: Float) {
                if (spec.viewOnly) return
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendAbsoluteMousePosition(mapped)
            }

            override fun onLeftButton(down: Boolean, tipViewX: Float, tipViewY: Float) {
                if (spec.viewOnly) return
                dismissSelectionBubble()
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendAbsoluteMousePosition(mapped)
                engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down)
            }

            override fun onRightClick(tipViewX: Float, tipViewY: Float) {
                if (spec.viewOnly) return
                dismissSelectionBubble()
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendRightClickAt(mapped)
            }

            override fun onScrollVertical(wheelDelta: Short) {
                if (spec.viewOnly) return
                engine?.sendHighResScroll(wheelDelta)
            }

            override fun onDragSelectionReleased(tipViewX: Float, tipViewY: Float) {
                showSelectionBubbleNear(tipViewX, tipViewY)
            }

            override fun onRequestViewportSize(): Pair<Float, Float> =
                stageWidthPx.coerceAtLeast(dp(320f)) to stageHeightPx.coerceAtLeast(dp(200f))

            override fun onRequestSafeBounds(widgetW: Float, widgetH: Float): RemoteAntiMisclickLayout.SafeBounds {
                return RemoteAntiMisclickLayout.computeSafeFloatingBounds(
                    viewWidthPx = stageWidthPx.coerceAtLeast(dp(320f)),
                    viewHeightPx = stageHeightPx.coerceAtLeast(dp(200f)),
                    widgetWidthPx = widgetW,
                    widgetHeightPx = widgetH,
                    navSide = navSide,
                    deadZonePx = effectiveDeadZonePx,
                    edgeMarginPx = dp(8f),
                )
            }
        }).apply {
            visibility = if (spec.virtualMouseEnabled && !spec.viewOnly) View.VISIBLE else View.GONE
            x = dp(90f)
            y = dp(120f)
        }
        rootLayout.addView(
            virtualMouseView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        )

        // 4. Modular anti-misclick dockable toolbar rail (strictly opposite system 3-button nav bar)
        antiMisclickRail = RemoteAntiMisclickRail(this, object : RemoteAntiMisclickRail.Listener {
            override fun onOpenSettings() {
                openQualityDrawer()
            }

            override fun onToggleKeyboard() {
                if (!spec.viewOnly) {
                    setKeyboardPanelVisible(!keyboardVisible)
                } else {
                    showShortToast("当前为仅观看模式，可在操控面板解除")
                }
            }

            override fun onToggleVirtualMouse() {
                if (spec.viewOnly) {
                    showShortToast("当前为仅观看模式")
                    return
                }
                val next = virtualMouseView.visibility != View.VISIBLE
                if (!next) {
                    virtualMouseView.resetInteractionState()
                }
                spec = spec.copy(virtualMouseEnabled = next)
                virtualMouseView.visibility = if (next) View.VISIBLE else View.GONE
                if (next) virtualMouseView.setExpanded(true)
            }

            override fun onPastePhoneClipboard() {
                if (!spec.viewOnly) {
                    pastePhoneClipboardToPc()
                }
            }

            override fun onScreenshot() {
                if (!spec.viewOnly) {
                    val snip = RemoteKeyboardLayout.defaultShortcuts().first { it.id == "snip" }
                    engine?.sendShortcutCombo(snip)
                    showShortToast("已触发电脑区域截图 (Win+Shift+S)")
                }
            }

            override fun onShowDesktop() {
                if (!spec.viewOnly) {
                    val winD = RemoteKeyboardLayout.defaultShortcuts().first { it.id == "win_d" }
                    engine?.sendShortcutCombo(winD)
                }
            }

            override fun onDisconnect() {
                disconnectAndFinish(releaseGpuImmediately = false)
            }

            override fun onExpandedStateChanged(
                expanded: Boolean,
                effectiveDock: RemoteAntiMisclickLayout.EffectiveRailDock,
            ) {
                // Keep status pill legible while expanded TOP rail sits cleanly below it
                statusPill.alpha = if (expanded && effectiveDock == RemoteAntiMisclickLayout.EffectiveRailDock.TOP) {
                    0.55f
                } else if (engine?.isConnected() == true) {
                    0.72f
                } else {
                    0.96f
                }
            }

            override fun onRequestSafeBounds(widgetW: Float, widgetH: Float): RemoteAntiMisclickLayout.SafeBounds {
                return RemoteAntiMisclickLayout.computeSafeFloatingBounds(
                    viewWidthPx = stageWidthPx.coerceAtLeast(dp(320f)),
                    viewHeightPx = stageHeightPx.coerceAtLeast(dp(200f)),
                    widgetWidthPx = widgetW,
                    widgetHeightPx = widgetH,
                    navSide = navSide,
                    deadZonePx = effectiveDeadZonePx,
                    edgeMarginPx = dp(8f),
                )
            }
        })
        rootLayout.addView(
            antiMisclickRail,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        )

        // 5. Three-tab PC Keyboard & Shortcuts & Phone IME panel
        keyboardPanel = RemoteKeyboardPanel(this, object : RemoteKeyboardPanel.Listener {
            override fun onSendKey(vkCode: Int, modifiers: Byte) {
                if (spec.viewOnly) return
                engine?.sendKeyTap(vkCode, modifiers)
            }

            override fun onModifierHoldChanged(modBit: Byte, down: Boolean, activeMask: Byte) {
                if (spec.viewOnly) return
                engine?.sendModifierHold(modBit, down, activeMask)
            }

            override fun onSendShortcut(combo: RemoteKeyboardLayout.ShortcutCombo) {
                if (spec.viewOnly) return
                engine?.sendShortcutCombo(combo)
                if (combo.id == "copy" || combo.id == "cut" || combo.id == "ime_copy") {
                    schedulePullPcClipboardToast()
                }
            }

            override fun onSendUtf8Text(text: String) {
                if (spec.viewOnly) return
                engine?.sendUtf8Text(text)
            }

            override fun onPastePhoneClipboard() {
                if (spec.viewOnly) return
                pastePhoneClipboardToPc()
            }

            override fun onDismissPanel() {
                setKeyboardPanelVisible(false)
            }
        }).apply {
            visibility = View.GONE
        }
        rootLayout.addView(
            keyboardPanel,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            )
        )

        setContentView(rootLayout)

        // Live WindowInsets listener: detect Android 3-button nav bar side & true pixel thickness
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val navBars = insets.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.navigationBars())
            val isLand = resources.displayMetrics.widthPixels >= resources.displayMetrics.heightPixels
            val detected = RemoteAntiMisclickLayout.detectSystemNavSide(
                navInsetLeftPx = navBars.left,
                navInsetRightPx = navBars.right,
                navInsetBottomPx = navBars.bottom,
                isLandscape = isLand,
            )
            val rawSideInset = when (detected) {
                RemoteAntiMisclickLayout.SystemNavSide.LEFT -> navBars.left.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.RIGHT -> navBars.right.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.BOTTOM -> navBars.bottom.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.NONE -> 0f
            }
            val nextDeadZone = maxOf(dp(RemoteAntiMisclickLayout.NAV_DEAD_ZONE_DP.toFloat()), rawSideInset)
            val changed = detected != navSide ||
                abs(nextDeadZone - effectiveDeadZonePx) > 1f ||
                navBars.bottom != navBottomInsetPx ||
                antiMisclickRail.childCount == 0
            if (changed) {
                navSide = detected
                effectiveDeadZonePx = nextDeadZone
                navBottomInsetPx = navBars.bottom
                antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
                keyboardPanel.updateSafeInsets(navSide, effectiveDeadZonePx.roundToInt(), navBottomInsetPx)
                virtualMouseView.post { virtualMouseView.clampIntoSafeBounds() }
            }
            insets
        }
        ViewCompat.requestApplyInsets(rootLayout)
        antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
        keyboardPanel.updateSafeInsets(navSide, effectiveDeadZonePx.roundToInt(), navBottomInsetPx)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupTouchAndGestures() {
        scaleDetector = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
                scalePrevFocusX = detector.focusX
                scalePrevFocusY = detector.focusY
                return true
            }

            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val dPanX = detector.focusX - scalePrevFocusX
                val dPanY = detector.focusY - scalePrevFocusY
                scalePrevFocusX = detector.focusX
                scalePrevFocusY = detector.focusY
                viewportTransform = RemoteCoordinateMapper.applyPinchZoom(
                    prev = viewportTransform,
                    focusX = detector.focusX,
                    focusY = detector.focusY,
                    scaleFactor = detector.scaleFactor,
                    viewWidth = stageWidthPx,
                    viewHeight = stageHeightPx,
                    streamWidth = streamWidth,
                    streamHeight = streamHeight,
                    deltaPanX = dPanX,
                    deltaPanY = dPanY,
                )
                applySurfaceGeometry()
                twoFingerMoved = true
                return true
            }
        })

        videoStage.setOnTouchListener { _, ev ->
            scaleDetector.onTouchEvent(ev)
            handleStageTouch(ev)
            true
        }
    }

    private fun isInsideNavDeadZone(xPx: Float, yPx: Float): Boolean =
        RemoteAntiMisclickLayout.isInsideNavDeadZone(
            xPx = xPx,
            yPx = yPx,
            viewWidthPx = stageWidthPx,
            viewHeightPx = stageHeightPx,
            navSide = navSide,
            deadZonePx = effectiveDeadZonePx,
        )

    private fun handleStageTouch(ev: MotionEvent) {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                dismissSelectionBubble()
                isMultiTouchGesture = false
                singleMoved = false
                singleDragSelectActive = false
                singleDownX = ev.x
                singleDownY = ev.y
                singleLastX = ev.x
                singleLastY = ev.y
                cancelPendingLongPress()

                if (!spec.viewOnly && !isInsideNavDeadZone(ev.x, ev.y)) {
                    val downX = ev.x
                    val downY = ev.y
                    val lpTask = Runnable {
                        if (!isMultiTouchGesture && !singleMoved && !spec.viewOnly) {
                            val pt = mapStagePointToStream(downX, downY)
                            if (!pt.insideContent) return@Runnable
                            singleDragSelectActive = true
                            videoStage.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
                            engine?.sendAbsoluteMousePosition(pt)
                            engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
                            showShortToast("划选模式：拖动选中文字，松手自动弹复制菜单")
                        }
                    }
                    longPressRunnable = lpTask
                    mainHandler.postDelayed(lpTask, 380L)
                }
            }

            MotionEvent.ACTION_POINTER_DOWN -> {
                cancelPendingLongPress()
                if (singleDragSelectActive) {
                    engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
                    singleDragSelectActive = false
                }
                isMultiTouchGesture = true
                twoFingerMoved = false
                if (ev.pointerCount >= 2) {
                    twoFingerStartMidX = (ev.getX(0) + ev.getX(1)) * 0.5f
                    twoFingerStartMidY = (ev.getY(0) + ev.getY(1)) * 0.5f
                    twoFingerLastMidX = twoFingerStartMidX
                    twoFingerLastMidY = twoFingerStartMidY
                }
            }

            MotionEvent.ACTION_MOVE -> {
                if (isMultiTouchGesture && ev.pointerCount >= 2) {
                    val midX = (ev.getX(0) + ev.getX(1)) * 0.5f
                    val midY = (ev.getY(0) + ev.getY(1)) * 0.5f
                    val dx = midX - twoFingerLastMidX
                    val dy = midY - twoFingerLastMidY
                    twoFingerLastMidX = midX
                    twoFingerLastMidY = midY

                    if (hypot(midX - twoFingerStartMidX, midY - twoFingerStartMidY) > touchSlopPx) {
                        twoFingerMoved = true
                    }
                    if (!scaleDetector.isInProgress) {
                        if (viewportTransform.scale > 1.02f) {
                            viewportTransform = RemoteCoordinateMapper.clampTransform(
                                scale = viewportTransform.scale,
                                panX = viewportTransform.panX + dx,
                                panY = viewportTransform.panY + dy,
                                viewWidth = stageWidthPx,
                                viewHeight = stageHeightPx,
                                streamWidth = streamWidth,
                                streamHeight = streamHeight,
                            )
                            applySurfaceGeometry()
                        } else if (!spec.viewOnly && abs(dy) >= 2f) {
                            // Two-finger vertical drag at 1x -> smooth high-res Windows scroll wheel
                            val scrollDelta = (dy * 1.8f).roundToInt().coerceIn(-360, 360).toShort()
                            engine?.sendHighResScroll(scrollDelta)
                        }
                    }
                    return
                }

                if (!isMultiTouchGesture) {
                    val dx = ev.x - singleLastX
                    val dy = ev.y - singleLastY
                    singleLastX = ev.x
                    singleLastY = ev.y
                    if (hypot(ev.x - singleDownX, ev.y - singleDownY) > touchSlopPx) {
                        if (!singleDragSelectActive) {
                            singleMoved = true
                            cancelPendingLongPress()
                        }
                    }
                    if (spec.viewOnly) {
                        if (viewportTransform.scale > 1.02f) {
                            viewportTransform = RemoteCoordinateMapper.clampTransform(
                                scale = viewportTransform.scale,
                                panX = viewportTransform.panX + dx,
                                panY = viewportTransform.panY + dy,
                                viewWidth = stageWidthPx,
                                viewHeight = stageHeightPx,
                                streamWidth = streamWidth,
                                streamHeight = streamHeight,
                            )
                            applySurfaceGeometry()
                        }
                        return
                    }
                    if (singleDragSelectActive) {
                        val pt = mapStagePointToStream(ev.x, ev.y)
                        engine?.sendAbsoluteMousePosition(pt)
                    } else if (singleMoved) {
                        if (spec.touchMode == RemoteSessionConfig.TouchControlMode.TRACKPAD) {
                            engine?.sendRelativeMouseMove(dx * 1.35f, dy * 1.35f)
                        } else {
                            val pt = mapStagePointToStream(ev.x, ev.y)
                            engine?.sendAbsoluteMousePosition(pt)
                        }
                    }
                }
            }

            MotionEvent.ACTION_POINTER_UP -> {
                if (isMultiTouchGesture && ev.pointerCount == 2 && !twoFingerMoved && !spec.viewOnly) {
                    if (!isInsideNavDeadZone(twoFingerStartMidX, twoFingerStartMidY)) {
                        val pt = mapStagePointToStream(twoFingerStartMidX, twoFingerStartMidY)
                        if (pt.insideContent) {
                            engine?.sendRightClickAt(pt)
                        }
                    }
                }
            }

            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                cancelPendingLongPress()
                if (singleDragSelectActive) {
                    val pt = mapStagePointToStream(ev.x, ev.y)
                    engine?.sendAbsoluteMousePosition(pt)
                    engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
                    singleDragSelectActive = false
                    if (ev.actionMasked == MotionEvent.ACTION_UP) {
                        showSelectionBubbleNear(ev.x, ev.y)
                    }
                } else if (!isMultiTouchGesture && !singleMoved && !spec.viewOnly && ev.actionMasked == MotionEvent.ACTION_UP) {
                    if (!isInsideNavDeadZone(ev.x, ev.y)) {
                        if (spec.touchMode == RemoteSessionConfig.TouchControlMode.DIRECT) {
                            val pt = mapStagePointToStream(ev.x, ev.y)
                            if (pt.insideContent) {
                                engine?.sendLeftClickAt(pt)
                            }
                        } else {
                            engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
                            engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
                        }
                    }
                }
                isMultiTouchGesture = false
                singleMoved = false
            }
        }
    }

    private fun cancelPendingLongPress() {
        longPressRunnable?.let { mainHandler.removeCallbacks(it) }
        longPressRunnable = null
    }

    private fun applySurfaceGeometry() {
        if (stageWidthPx <= 0f || stageHeightPx <= 0f) return
        // Re-clamp viewport transform on every layout or stream resolution transition to eliminate drift
        viewportTransform = RemoteCoordinateMapper.clampTransform(
            scale = viewportTransform.scale,
            panX = viewportTransform.panX,
            panY = viewportTransform.panY,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val base = RemoteCoordinateMapper.computeBaseFitRect(
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val lp = surfaceView.layoutParams as? FrameLayout.LayoutParams ?: return
        val targetW = base.width.roundToInt().coerceAtLeast(1)
        val targetH = base.height.roundToInt().coerceAtLeast(1)
        if (lp.width != targetW || lp.height != targetH) {
            lp.width = targetW
            lp.height = targetH
            lp.gravity = Gravity.CENTER
            surfaceView.layoutParams = lp
        }
        surfaceView.scaleX = viewportTransform.scale
        surfaceView.scaleY = viewportTransform.scale
        surfaceView.translationX = viewportTransform.panX
        surfaceView.translationY = viewportTransform.panY
    }

    private fun mapStagePointToStream(viewX: Float, viewY: Float): RemoteCoordinateMapper.StreamPoint {
        val contentRect = RemoteCoordinateMapper.computeVideoContentRect(
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
            transform = viewportTransform,
        )
        return RemoteCoordinateMapper.mapViewPointToStream(
            viewX = viewX,
            viewY = viewY,
            contentRect = contentRect,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
    }

    private fun showSelectionBubbleNear(anchorX: Float, anchorY: Float) {
        dismissSelectionBubble()
        if (spec.viewOnly) return
        lastSelectionAnchor = RemoteCoordinateMapper.ViewPoint(anchorX, anchorY)

        val bubble = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.INVISIBLE
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(16f)
                setColor(Color.parseColor("#E60F172A"))
                setStroke(dpInt(1.2f), Color.parseColor("#8838BDF8"))
            }
            elevation = dp(14f)
            setPadding(dpInt(6f), dpInt(5f), dpInt(6f), dpInt(5f))
        }

        for ((idx, action) in RemoteKeyboardLayout.SelectionBubbleAction.values().withIndex()) {
            val btn = TextView(this).apply {
                text = action.label
                textSize = 11.5f
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(10f)
                    setColor(
                        if (action == RemoteKeyboardLayout.SelectionBubbleAction.COPY ||
                            action == RemoteKeyboardLayout.SelectionBubbleAction.PASTE
                        ) Color.parseColor("#660EA5E9") else Color.parseColor("#44334155")
                    )
                }
                setPadding(dpInt(9f), dpInt(6f), dpInt(9f), dpInt(6f))
                setOnClickListener { handleSelectionBubbleAction(action) }
            }
            bubble.addView(
                btn,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply {
                    if (idx < RemoteKeyboardLayout.SelectionBubbleAction.values().lastIndex) marginEnd = dpInt(5f)
                }
            )
        }

        selectionBubble = bubble
        rootLayout.addView(
            bubble,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        )
        bubble.post {
            if (selectionBubble !== bubble) return@post
            val actualW = bubble.width.toFloat().coerceAtLeast(dp(220f))
            val actualH = bubble.height.toFloat().coerceAtLeast(dp(40f))
            val viewW = stageWidthPx.coerceAtLeast(dp(320f))
            val viewH = stageHeightPx.coerceAtLeast(dp(200f))
            val pos = RemoteCoordinateMapper.computeSelectionBubblePosition(
                anchorViewX = anchorX,
                anchorViewY = anchorY,
                bubbleWidthPx = actualW,
                bubbleHeightPx = actualH,
                viewWidth = viewW,
                viewHeight = viewH,
                marginPx = dp(14f),
            )
            val safe = RemoteAntiMisclickLayout.computeSafeFloatingBounds(
                viewWidthPx = viewW,
                viewHeightPx = viewH,
                widgetWidthPx = actualW,
                widgetHeightPx = actualH,
                navSide = navSide,
                deadZonePx = effectiveDeadZonePx,
                edgeMarginPx = dp(10f),
            )
            bubble.x = pos.x.coerceIn(safe.minX, safe.maxX)
            bubble.y = pos.y.coerceIn(safe.minY, safe.maxY)
            bubble.visibility = View.VISIBLE
        }
    }

    private fun handleSelectionBubbleAction(action: RemoteKeyboardLayout.SelectionBubbleAction) {
        when (action) {
            RemoteKeyboardLayout.SelectionBubbleAction.COPY -> {
                engine?.sendKeyTap('C'.code, RemoteKeyboardLayout.MOD_CTRL)
                dismissSelectionBubble()
                schedulePullPcClipboardToast()
            }
            RemoteKeyboardLayout.SelectionBubbleAction.PASTE -> {
                dismissSelectionBubble()
                pastePhoneClipboardToPc()
            }
            RemoteKeyboardLayout.SelectionBubbleAction.SELECT_ALL -> {
                engine?.sendKeyTap('A'.code, RemoteKeyboardLayout.MOD_CTRL)
                showShortToast("已全选，可点复制")
            }
            RemoteKeyboardLayout.SelectionBubbleAction.CUT -> {
                engine?.sendKeyTap('X'.code, RemoteKeyboardLayout.MOD_CTRL)
                dismissSelectionBubble()
                schedulePullPcClipboardToast()
            }
            RemoteKeyboardLayout.SelectionBubbleAction.RIGHT_CLICK -> {
                val pt = mapStagePointToStream(lastSelectionAnchor.x, lastSelectionAnchor.y)
                engine?.sendRightClickAt(pt)
                dismissSelectionBubble()
            }
        }
    }

    private fun dismissSelectionBubble() {
        selectionBubble?.let { rootLayout.removeView(it) }
        selectionBubble = null
    }

    private fun pastePhoneClipboardToPc() {
        val text = clipboardBridge.readPhoneClipboardText()
        if (text.isEmpty()) {
            engine?.sendKeyTap('V'.code, RemoteKeyboardLayout.MOD_CTRL)
            return
        }
        submitBgSafe {
            val pushed = clipboardBridge.pushPhoneClipboardToPc(text)
            mainHandler.post {
                if (released.get()) return@post
                if (pushed) {
                    mainHandler.postDelayed({
                        if (!released.get()) {
                            engine?.sendKeyTap('V'.code, RemoteKeyboardLayout.MOD_CTRL)
                        }
                    }, 90L)
                    showShortToast("已同步并粘贴手机剪贴板")
                } else {
                    // Fallback: direct UTF-8 injection if clipboard endpoint is offline
                    engine?.sendUtf8Text(text)
                    showShortToast("已直传输入手机剪贴板文本")
                }
            }
        }
    }

    private fun schedulePullPcClipboardToast() {
        if (!spec.clipboardAutoSync) return
        val notified = AtomicBoolean(false)
        val delays = longArrayOf(250L, 700L)
        for (delay in delays) {
            mainHandler.postDelayed({
                if (released.get() || notified.get()) return@postDelayed
                submitBgSafe {
                    val copied = clipboardBridge.pullPcClipboardToPhone()
                    if (!copied.isNullOrEmpty() && notified.compareAndSet(false, true)) {
                        mainHandler.post {
                            if (!released.get()) {
                                showShortToast("已同步电脑复制内容到手机剪贴板")
                            }
                        }
                    }
                }
            }, delay)
        }
    }

    private fun setKeyboardPanelVisible(visible: Boolean) {
        keyboardVisible = visible
        keyboardPanel.visibility = if (visible) View.VISIBLE else View.GONE
        if (!visible) {
            keyboardPanel.releaseModifiersAndHideIme()
        }
    }

    private fun openQualityDrawer() {
        closeQualityDrawer()
        val drawer = RemoteQualityDrawer(
            context = this,
            initialSpec = spec,
            navSide = navSide,
            listener = object : RemoteQualityDrawer.Listener {
                override fun onApplyStreamRestart(nextSpec: RemoteSessionConfig.SessionLaunchSpec) {
                    spec = nextSpec
                    streamWidth = nextSpec.width
                    streamHeight = nextSpec.height
                    closeQualityDrawer()
                    startOrRestartEngine()
                }

                override fun onTouchModeChanged(mode: RemoteSessionConfig.TouchControlMode) {
                    spec = spec.copy(touchMode = mode)
                }

                override fun onVirtualMouseToggled(enabled: Boolean) {
                    if (!enabled) {
                        virtualMouseView.resetInteractionState()
                    }
                    spec = spec.copy(virtualMouseEnabled = enabled)
                    virtualMouseView.visibility = if (enabled && !spec.viewOnly) View.VISIBLE else View.GONE
                }

                override fun onAudioToggled(enabled: Boolean) {
                    spec = spec.copy(audioEnabled = enabled)
                    engine?.setAudioEnabled(enabled)
                }

                override fun onViewOnlyToggled(viewOnly: Boolean) {
                    if (viewOnly) {
                        virtualMouseView.resetInteractionState()
                        setKeyboardPanelVisible(false)
                    }
                    spec = spec.copy(viewOnly = viewOnly)
                    virtualMouseView.visibility = if (!viewOnly && spec.virtualMouseEnabled) View.VISIBLE else View.GONE
                }

                override fun onClipboardSyncToggled(enabled: Boolean) {
                    spec = spec.copy(clipboardAutoSync = enabled)
                }

                override fun onRailDockChanged(pref: RemoteAntiMisclickLayout.RailDockPreference) {
                    spec = spec.copy(railDock = pref)
                    antiMisclickRail.updatePlacement(pref, navSide, effectiveDeadZonePx)
                }

                override fun onResetZoom() {
                    viewportTransform = RemoteCoordinateMapper.ViewportTransform()
                    applySurfaceGeometry()
                }

                override fun onPastePhoneClipboardNow() {
                    pastePhoneClipboardToPc()
                }

                override fun onDisconnect(releaseGpuImmediately: Boolean) {
                    disconnectAndFinish(releaseGpuImmediately)
                }

                override fun onCloseDrawer() {
                    closeQualityDrawer()
                }
            },
        )
        qualityDrawer = drawer
        val lp = FrameLayout.LayoutParams(
            dpInt(360f),
            ViewGroup.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER,
        ).apply {
            topMargin = dpInt(20f)
            bottomMargin = dpInt(20f)
        }
        rootLayout.addView(drawer, lp)
    }

    private fun closeQualityDrawer() {
        qualityDrawer?.let { rootLayout.removeView(it) }
        qualityDrawer = null
    }

    /**
     * Strictly serialized session restart on sessionLifecycleExecutor:
     * guarantees previous MediaCodec/Surface/MoonBridge instance is 100% stopped before launching next.
     */
    private fun startOrRestartEngine() {
        if (!surfaceReady || released.get()) return
        val surface = surfaceView.holder.surface
        if (surface == null || !surface.isValid) return
        val gen = sessionGeneration.incrementAndGet()
        val launchSpec = spec

        submitLifecycleSafe {
            val prev = engine
            engine = null
            if (prev != null) {
                try {
                    prev.stopAndRelease()
                } catch (_: Throwable) {
                }
            }
            if (released.get() || gen != sessionGeneration.get() || !surface.isValid) return@submitLifecycleSafe

            if (launchSpec.transport != RemoteSessionConfig.TransportKind.LAN) {
                mainHandler.post {
                    if (gen == sessionGeneration.get() && !released.get()) {
                        statusPill.text = "正在建立双云 443 加密隧道..."
                        statusPill.alpha = 0.96f
                    }
                }
            }

            val resolved = try {
                tunnelProxy.resolveOrStart(launchSpec) { oldSpec ->
                    clipboardBridge.prepareFreshRelaySession(oldSpec)
                }
            } catch (t: Throwable) {
                val msg = t.message?.takeIf { it.isNotBlank() } ?: "双云 443 远控隧道建立失败"
                CatLinkDiagLogger.log("ERROR", "RemoteTunnel", "resolveOrStart failed: $msg")
                mainHandler.post {
                    if (gen == sessionGeneration.get() && !released.get()) {
                        statusPill.text = msg
                        statusPill.alpha = 1.0f
                        showShortToast(msg)
                    }
                }
                return@submitLifecycleSafe
            }
            if (released.get() || gen != sessionGeneration.get() || !surface.isValid) {
                if (released.get()) {
                    tunnelProxy.close()
                }
                return@submitLifecycleSafe
            }
            // Write refreshed relay ticket/node/sessionId back to spec so subsequent restarts stay aligned
            spec = resolved.effectiveSpec

            val newEngine = RemoteMoonlightEngine(
                appContext = applicationContext,
                cryptoProvider = cryptoProvider,
                clipboardBridge = clipboardBridge,
                callbacks = object : RemoteMoonlightEngine.EngineCallbacks {
                    override fun onStatusChanged(stageText: String, isConnected: Boolean) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            statusPill.text = stageText
                            statusPill.alpha = if (isConnected) 0.72f else 0.96f
                        }
                    }

                    override fun onStreamSizeReady(width: Int, height: Int) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            if (width > 0 && height > 0) {
                                streamWidth = width
                                streamHeight = height
                                applySurfaceGeometry()
                            }
                        }
                    }

                    override fun onStatsUpdated(fps: Int, decodeMs: Double, rttMs: Int) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            val displayRtt = if (rttMs >= 0) rttMs else tunnelProxy.lastTunnelRttMs()
                            val rttStr = if (displayRtt >= 0) "${displayRtt}ms" else "--"
                            statusPill.text = "${resolved.effectiveTransport.label} · ${fps}fps · 延迟 $rttStr"
                            qualityDrawer?.updateLiveTelemetry(fps, decodeMs, displayRtt)
                        }
                    }

                    override fun onError(message: String, fatal: Boolean) {
                        if (fatal &&
                            resolved.effectiveTransport == RemoteSessionConfig.TransportKind.LAN &&
                            engine?.isConnected() != true &&
                            isLanReachabilityError(message) &&
                            lanAutoFallbackAttempted.compareAndSet(false, true)
                        ) {
                            CatLinkDiagLogger.log(
                                "WARN",
                                "RemoteActivity",
                                "LAN direct connect blocked ($message), auto-falling back to TCP 443 relay"
                            )
                            mainHandler.post {
                                if (gen != sessionGeneration.get() || released.get()) return@post
                                statusPill.text = "局域网直连受阻，正在自动切换 443 加密通道..."
                                statusPill.alpha = 1.0f
                                showShortToast("局域网端口受阻，正在自动切换双云 443 通道...")
                            }
                            submitBgSafe {
                                val fallbackReq = resolved.effectiveSpec.copy(
                                    transport = RemoteSessionConfig.TransportKind.RELAY_443,
                                    bitrateKbps = RemoteSessionConfig.clampBitrateForTransport(
                                        resolved.effectiveSpec.bitrateKbps,
                                        RemoteSessionConfig.TransportKind.RELAY_443,
                                    ),
                                )
                                val relaySpec = clipboardBridge.prepareFreshRelaySession(fallbackReq)
                                mainHandler.post {
                                    if (gen != sessionGeneration.get() || released.get()) return@post
                                    if (relaySpec != null) {
                                        spec = relaySpec
                                        startOrRestartEngine()
                                    } else {
                                        val hint = "$message（请放行电脑 47989 局域网防火墙，或确认双云 443 中继在线）"
                                        statusPill.text = hint
                                        statusPill.alpha = 1.0f
                                        showShortToast(hint)
                                    }
                                }
                            }
                            return
                        }
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            statusPill.text = message
                            statusPill.alpha = 1.0f
                            showShortToast(message)
                        }
                    }

                    override fun onSessionTerminated(errorCode: Int) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            if (!isFinishing) {
                                showShortToast("远控连接已结束（代码 $errorCode）")
                                disconnectAndFinish(releaseGpuImmediately = false)
                            }
                        }
                    }
                },
            )
            if (released.get() || gen != sessionGeneration.get()) {
                newEngine.stopAndRelease()
                if (released.get()) tunnelProxy.close()
                return@submitLifecycleSafe
            }
            engine = newEngine
            newEngine.startSession(
                spec = resolved.effectiveSpec,
                endpointHost = resolved.host,
                endpointHttpPort = resolved.httpPort,
                endpointHttpsPort = resolved.httpsPort,
                surface = surface,
            )
            mainHandler.post {
                if (gen == sessionGeneration.get() && !released.get()) {
                    mainHandler.removeCallbacks(clipboardPollRunnable)
                    mainHandler.postDelayed(clipboardPollRunnable, 8000L)
                }
            }
        }
    }

    private fun stopEngineSerializedForSurfaceLoss() {
        sessionGeneration.incrementAndGet()
        submitLifecycleSafe {
            val prev = engine
            engine = null
            try {
                prev?.stopAndRelease()
            } catch (_: Throwable) {
            }
        }
    }

    private fun submitBgSafe(block: () -> Unit) {
        if (released.get() || bgExecutor.isShutdown) return
        try {
            bgExecutor.execute(block)
        } catch (_: Exception) {
        }
    }

    private fun submitLifecycleSafe(block: () -> Unit) {
        if (released.get() || sessionLifecycleExecutor.isShutdown) return
        try {
            sessionLifecycleExecutor.execute(block)
        } catch (_: Exception) {
        }
    }

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    qualityDrawer != null -> closeQualityDrawer()
                    keyboardVisible -> setKeyboardPanelVisible(false)
                    selectionBubble != null -> dismissSelectionBubble()
                    else -> disconnectAndFinish(releaseGpuImmediately = false)
                }
            }
        })
    }

    private fun disconnectAndFinish(releaseGpuImmediately: Boolean) {
        releaseAllResources(releaseGpuImmediately)
        if (!isFinishing) {
            finish()
        }
    }

    private fun releaseAllResources(releaseGpuImmediately: Boolean) {
        if (!released.compareAndSet(false, true)) return
        sessionGeneration.incrementAndGet()
        RelayPushService.unregisterRealtimeListener(realtimeEventListener)
        cancelPendingLongPress()
        mainHandler.removeCallbacksAndMessages(null)
        if (::virtualMouseView.isInitialized) {
            virtualMouseView.resetInteractionState()
        }
        if (::keyboardPanel.isInitialized) {
            keyboardPanel.releaseModifiersAndHideIme()
        }

        val activeEngine = engine
        engine = null
        val sid = if (::spec.isInitialized) spec.sessionId else ""

        Thread({
            // Close tunnel FIRST so any in-flight handshake unblocks and loopback ports free immediately
            try {
                tunnelProxy.close()
            } catch (_: Throwable) {
            }
            try {
                activeEngine?.stopAndRelease()
            } catch (_: Throwable) {
            }
            if (::clipboardBridge.isInitialized) {
                try {
                    clipboardBridge.notifyAllSessionsStopped(sid, immediate = releaseGpuImmediately)
                } catch (_: Throwable) {
                }
                try {
                    clipboardBridge.shutdown()
                } catch (_: Throwable) {
                }
            }
        }, "catlink-remote-teardown").apply {
            isDaemon = true
            start()
        }
        sessionLifecycleExecutor.shutdownNow()
        bgExecutor.shutdownNow()
    }

    override fun onResume() {
        super.onResume()
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && !released.get() && ::spec.isInitialized && spec.clipboardAutoSync && engine?.isConnected() == true) {
            submitBgSafe { clipboardBridge.pushPhoneClipboardToPc() }
        }
    }

    override fun onDestroy() {
        releaseAllResources(releaseGpuImmediately = false)
        super.onDestroy()
    }

    private fun isLanReachabilityError(message: String): Boolean {
        val lower = message.lowercase()
        return lower.contains("failed to connect") ||
            lower.contains("timed out") ||
            lower.contains("timeout") ||
            lower.contains("econnrefused") ||
            lower.contains("ehostunreach") ||
            lower.contains("enetunreach") ||
            lower.contains("connectexception") ||
            lower.contains("sockettimeoutexception") ||
            lower.contains("port 47989") ||
            lower.contains("port 47984") ||
            message.contains("建立通路") ||
            message.contains("失败（错误码")
    }

    private fun showShortToast(msg: String) {
        Toast.makeText(applicationContext, msg, Toast.LENGTH_SHORT).show()
    }

    companion object {
        const val EXTRA_LAUNCH_SPEC_JSON = "catlink.remote.launch_spec_json"

        fun createLaunchIntent(context: Context, specJson: String): Intent =
            Intent(context, RemoteSessionActivity::class.java).apply {
                putExtra(EXTRA_LAUNCH_SPEC_JSON, specJson)
            }
    }
}
